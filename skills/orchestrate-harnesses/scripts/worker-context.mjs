import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CONFIG_MISSING = "Worker policy configuration is missing or unreadable; rerun agent-workbench install before dispatching Workers.";

// Follow symlinks for the portion of a path that already exists.
export function resolvePath(target) {
  const absolute = path.resolve(target);
  let existing = absolute;
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(existing), ...rest);
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return absolute;
      rest.unshift(path.basename(existing));
      existing = parent;
    }
  }
}


function isRelativeTo(child, parent) {
  const relative = path.relative(parent, child);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

export function selectWorkerProfile(bundle, event) {
  const cwd = resolvePath(event.cwd || process.cwd());
  const rule = bundle.select.find((entry) => isRelativeTo(cwd, entry.path));
  const profile = rule?.profile ?? bundle.profile;
  const config = profile ? bundle.profiles[profile] : bundle.base;
  return { config, profile, cwd };
}


export const workerIsolation = (tier) => tier?.isolation ?? (tier?.access === "read-only" ? ["shared"] : ["shared", "worktree"]);

export function workerOptionsMatch(tier, options) {
  if (!tier?.options) return true;
  const requested = Array.isArray(options) ? new Map(options.map((option) => [option?.id, option?.value]))
    : new Map(Object.entries(options ?? {}));
  return (!Array.isArray(options) || requested.size === options.length) &&
    Object.entries(tier.options).every(([id, value]) => requested.get(id) === value);
}

export function delegateTier(file, event, { model, providerInstanceId, driverKind }, requireTier, isolation) {
  try {
    const { config } = selectWorkerProfile(JSON.parse(fs.readFileSync(file, "utf8")), event);
    const entries = Object.entries(config.tiers);
    const providerTiers = entries.filter(([, tier]) => tier.provider);
    const providers = new Set(providerTiers.map(([, tier]) => tier.provider));
    if (providers.has(providerInstanceId)) {
      const matches = providerTiers.filter(([, tier]) => tier.provider === providerInstanceId && tier.model === model);
      const eligible = isolation === undefined ? matches : matches.filter(([, tier]) => workerIsolation(tier).includes(isolation));
      if (isolation !== undefined && eligible.length > 1) return { denial: "More than one Worker tier matches this provider, model, and isolation in the active profile." };
      if (matches.length && !eligible.length) {
        const allowed = [...new Set(matches.flatMap(([, tier]) => workerIsolation(tier)))];
        return { isolationDenial: `Worker ${matches.map(([name]) => name).join(", ")} does not allow ${isolation} isolation; use ${allowed.join(" or ")}.` };
      }
      const [match] = eligible;
      if (match) return { name: match[0], tier: match[1] };
      return { denial: "For this provider, target.model must exactly match a configured Worker model in the active profile." };
    }
    if (providers.has(driverKind) || (!providerInstanceId && providerTiers.some(([, tier]) => tier.model === model))) {
      return { denial: "Set target.providerInstanceId to the provider of the configured Worker tier in the active profile." };
    }
    // Non-provider tiers match tier names, model IDs and routes, ignoring provider instance IDs and normalizing model strings.
    const full = String(model).replace(/\[[^\]]*\]$/, "");
    const short = full.split("/").pop();
    for (const [name, tier] of entries) {
      if (!tier.provider && (name === full || [tier.model, tier.claude_route].some((value) => value === full || value === short))) {
        return { name, tier };
      }
    }
  } catch {
    if (requireTier) return { denial: CONFIG_MISSING };
  }
  return requireTier
    ? { denial: "Set target.model and target.providerInstanceId (for provider tiers) to match a configured Worker tier in the active profile." }
    : {};
}


async function openT3State() {
  const home = process.env.T3CODE_HOME || path.join(os.homedir(), ".t3");
  const file = path.join(home, "userdata", "statev2.sqlite");
  if (!fs.existsSync(file)) return undefined;
  const { DatabaseSync } = await import("node:sqlite");
  return new DatabaseSync(file, { readOnly: true, timeout: 1000 });
}

export async function t3Thread(id, { sessionDriver } = {}) {
  if (!id) return undefined;
  try {
    const db = await openT3State();
    if (!db) return undefined;
    try {
      const lookup = db.prepare(`
        SELECT thread_id AS threadId,
               json_type(payload_json, '$.lineage') AS lineage,
               json_type(payload_json, '$.lineage.relationshipToParent') AS relationshipType,
               json_extract(payload_json, '$.lineage.relationshipToParent') AS relationship,
               json_extract(payload_json, '$.lineage.parentThreadId') AS parentThreadId,
               json_extract(payload_json, '$.providerInstanceId') AS providerInstanceId,
               json_extract(payload_json, '$.modelSelection.model') AS model
        FROM orchestration_v2_projection_threads
        WHERE thread_id = ${sessionDriver ? `(
          SELECT min(thread_id) FROM orchestration_v2_projection_provider_threads
          WHERE driver = ? AND owner_node_id IS NULL
            AND json_extract(payload_json, '$.nativeThreadRef.nativeId') = ?
          HAVING count(DISTINCT thread_id) = 1
        )` : "?"}
        LIMIT 1
      `);
      return sessionDriver ? lookup.get(sessionDriver, id) : lookup.get(id);
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

export async function t3HasActiveBackgroundWork(threadId) {
  if (!threadId) return false;
  try {
    const db = await openT3State();
    if (!db) return false;
    try {
      // thread_id is the parent on app-owned delegate rows. T3 calls queued delegates "pending".
      // The thread-read summary can omit pending work during an active run.
      // Use the payload state because older T3 v2 databases lack the derived delivery-state column.
      // A claim reserves a notice. It can still steer unless it already started the running turn.
      return db.prepare(`
        SELECT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_subagents AS task
          WHERE task.thread_id = ? AND task.origin = 'app_owned'
            AND json_extract(task.payload_json, '$.completionWake') = 'always'
            AND (
              task.status IN ('pending', 'starting', 'running', 'waiting')
              OR json_extract(task.payload_json, '$.completionDelivery.state') = 'pending'
              OR (
                json_extract(task.payload_json, '$.completionDelivery.state') = 'claimed'
                AND EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs AS owner
                  WHERE owner.run_id = task.run_id
                    AND json_extract(owner.payload_json, '$.delegatedCompletion.disposition') = 'open'
                    AND EXISTS (
                      SELECT 1 FROM json_each(owner.payload_json, '$.delegatedCompletion.delivery.taskIds')
                      WHERE value = task.subagent_id
                    )
                    AND NOT EXISTS (
                      SELECT 1 FROM orchestration_v2_projection_messages AS message
                      JOIN orchestration_v2_projection_runs AS wake ON wake.run_id = message.run_id
                      WHERE message.message_id = json_extract(owner.payload_json, '$.delegatedCompletion.delivery.messageId')
                        AND wake.thread_id = task.thread_id AND wake.status = 'running'
                        AND json_extract(wake.payload_json, '$.userMessageId') = message.message_id
                    )
                )
              )
            )
        ) OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads AS thread,
            json_each(thread.payload_json, '$.pullRequests') AS link
          WHERE thread.thread_id = ?
            AND json_type(link.value, '$.watch') = 'object'
            AND json_extract(link.value, '$.source') IS NOT 'stack-dismissed'
            AND json_extract(link.value, '$.snapshot.state') IS NOT 'merged'
            AND json_extract(link.value, '$.snapshot.state') IS NOT 'closed'
        ) AS active
      `).get(threadId, threadId).active === 1;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

export const topLevelT3Thread = (row) => row?.lineage === "object" && row.relationshipType === "null";

export function t3WorkerTier(workers, event, row, isolation) {
  if (row?.relationship !== "subagent" || typeof row.model !== "string" || !row.model.trim()) return undefined;
  return delegateTier(workers, event, row, false, isolation).tier;
}

// T3 v0.1.13 shared children inherit branch/worktreePath. Only the first run of
// a delegate launched with a new checkout carries workspacePreparation.type.
export async function t3AntigravityWorktree(workers, row) {
  if (row?.relationship !== "subagent") return undefined;
  try {
    const db = await openT3State();
    if (!db) return undefined;
    try {
      const linked = db.prepare(`
        SELECT json_extract(child.payload_json, '$.worktreePath') AS worktree,
               json_extract(child.payload_json, '$.branch') AS branch,
               json_extract(initial.payload_json, '$.modelSelection.options') AS options,
               coalesce(json_extract(parent.payload_json, '$.worktreePath'), project.workspace_root) AS parentCwd,
               project.workspace_root AS projectRoot
        FROM orchestration_v2_projection_threads AS child
        JOIN orchestration_v2_projection_subagents AS task
          ON task.subagent_id = json_extract(child.payload_json, '$.forkedFrom.nodeId')
          AND task.child_thread_id = child.thread_id AND task.origin = 'app_owned'
          AND task.driver = 'antigravity' AND task.provider_instance_id = child.provider_instance_id
        JOIN orchestration_v2_projection_threads AS parent
          ON parent.thread_id = task.thread_id AND parent.project_id = child.project_id
          AND parent.thread_id = json_extract(child.payload_json, '$.lineage.parentThreadId')
        JOIN projection_projects AS project ON project.project_id = child.project_id AND project.deleted_at IS NULL
        JOIN orchestration_v2_projection_runs AS initial
          ON initial.run_id = (
            SELECT min(run_id) FROM orchestration_v2_projection_runs
            WHERE thread_id = child.thread_id AND ordinal = 1 HAVING count(*) = 1
          )
          AND initial.provider_instance_id = child.provider_instance_id
        WHERE child.thread_id = ? AND child.provider_instance_id = ? AND child.deleted_at IS NULL
          AND json_extract(child.payload_json, '$.lineage.relationshipToParent') = 'subagent'
          AND json_extract(child.payload_json, '$.forkedFrom.type') = 'node'
          AND json_extract(initial.payload_json, '$.workspacePreparation.type') = 'worktree'
          AND json_extract(initial.payload_json, '$.modelSelection.model') = ?
        LIMIT 2
      `).all(row.threadId, row.providerInstanceId, row.model);
      if (linked.length !== 1) return undefined;
      const { worktree, branch, options, parentCwd, projectRoot } = linked[0];
      if (![worktree, parentCwd, projectRoot].every((directory) => typeof directory === "string" && path.isAbsolute(directory))) return undefined;
      if (!fs.lstatSync(worktree).isDirectory()) return undefined;
      const root = fs.realpathSync.native(worktree);
      if (root === fs.realpathSync.native(parentCwd) || root === fs.realpathSync.native(projectRoot)) return undefined;
      const { tier } = delegateTier(workers, { cwd: parentCwd }, row, true, "worktree");
      if (tier?.access !== "write" || tier.isolation?.length !== 1 || !workerOptionsMatch(tier, JSON.parse(options))) return undefined;
      return { root, branch, projectRoot };
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}
