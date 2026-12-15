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


export function delegateTier(readWorkers, event, { model, providerInstanceId, driverKind }, requireTier) {
  try {
    const { config } = selectWorkerProfile(readWorkers(), event);
    const entries = Object.entries(config.tiers);
    const providerTiers = entries.filter(([, tier]) => tier.provider);
    const providers = new Set(providerTiers.map(([, tier]) => tier.provider));
    if (providers.has(providerInstanceId)) {
      const match = providerTiers.find(([, tier]) => tier.provider === providerInstanceId && tier.model === model);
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
      db.exec("BEGIN");
      let threadId = id;
      if (sessionDriver) {
        const mapping = db.prepare(`
          SELECT min(thread_id) AS threadId, count(DISTINCT thread_id) AS matchCount
          FROM orchestration_v2_projection_provider_threads
          WHERE driver = ? AND owner_node_id IS NULL
            AND json_extract(payload_json, '$.nativeThreadRef.nativeId') = ?
        `).get(sessionDriver, id);
        if (!mapping || mapping.matchCount === 0) return undefined;
        if (mapping.matchCount > 1) return { ambiguous: true };
        threadId = mapping.threadId;
      }

      let row;
      try {
        const hasRuns = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get("orchestration_v2_projection_runs");
        const activeRun = hasRuns ? `(SELECT min(run_id) FROM orchestration_v2_projection_runs
          WHERE thread_id = thread.thread_id
            AND status = 'running'
          HAVING count(*) = 1)` : "NULL";
        const lookup = db.prepare(`
          SELECT thread.thread_id AS threadId,
                 1 AS matchCount,
                 ${activeRun} AS activeRunId,
                 json_type(thread.payload_json, '$.lineage') AS lineage,
                 json_type(thread.payload_json, '$.lineage.relationshipToParent') AS relationshipType,
                 json_extract(thread.payload_json, '$.lineage.relationshipToParent') AS relationship,
                 json_extract(thread.payload_json, '$.lineage.parentThreadId') AS parentThreadId,
                 json_extract(thread.payload_json, '$.projectId') AS projectId,
                 json_extract(thread.payload_json, '$.providerInstanceId') AS providerInstanceId,
                 json_extract(thread.payload_json, '$.modelSelection.model') AS model
          FROM orchestration_v2_projection_threads AS thread
          WHERE thread.thread_id = ?
          LIMIT 1
        `);
        row = lookup.get(threadId);
      } catch {
        // Once a native session is mapped, a broken projection must not make
        // that enrolled legacy session look standalone.
        return sessionDriver ? { unresolved: true } : undefined;
      }
      if (!row) return sessionDriver ? { unresolved: true } : undefined;
      if (!row.threadId) return sessionDriver ? { unresolved: true } : undefined;
      return row;
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

// Read the native state from T3's ScheduledTaskService and v2 projections. Compare
// prompts inside SQLite and return cadence and binding metadata only.
export async function t3ScheduleSnapshot(threadId, { projectId, taskId, prompt, createKey } = {}) {
  try {
    const db = await openT3State();
    if (!db) return undefined;
    try {
      db.exec("BEGIN");
      const { scheduledRun, overlappingRun } = db.prepare(`
        WITH unfinished AS (
          SELECT run_id, status, json_extract(payload_json, '$.userMessageId') AS userMessageId
          FROM orchestration_v2_projection_runs
          WHERE thread_id = ? AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        ), scheduled_messages AS (
          SELECT run.status, message.payload_json FROM unfinished AS run
          CROSS JOIN orchestration_v2_projection_messages AS message ON message.message_id = run.userMessageId
          UNION ALL
          -- A queued scheduled message can be promoted to a steer in an existing run.
          SELECT run.status, message.payload_json FROM unfinished AS run
          CROSS JOIN orchestration_v2_projection_messages AS message ON message.run_id = run.run_id
        )
        SELECT COALESCE(MAX(status IN ('preparing', 'starting', 'running')), 0) AS scheduledRun,
               COALESCE(MAX(json_extract(payload_json, '$.scheduledTaskId') = ?), 0) AS overlappingRun
        FROM scheduled_messages
        WHERE json_type(payload_json, '$.scheduledTaskId') = 'text'
      `).get(threadId, taskId ?? null);
      if (projectId === undefined) return { scheduledRun };

      const cadence = `CASE json_extract(schedule_json, '$.type') WHEN 'webhook' THEN '{"type":"webhook"}' ELSE schedule_json END`;
      const task = taskId === undefined ? undefined : db.prepare(`
        SELECT project_id AS projectId, thread_id AS threadId, ${cadence} AS cadence,
               enabled, thread_mode = 'fresh_session' AS freshSession, last_run_status AS lastRunStatus,
               pending_outcome_message_id IS NOT NULL AS pendingOutcome,
               prompt IS NOT COALESCE(?, prompt) AS promptChanged
        FROM scheduled_tasks WHERE task_id = ?
      `).get(prompt ?? null, taskId);
      // T3 scopes a create to the provider session and can overwrite a replayed row.
      // Check only the AWB key, which already includes the original project and thread.
      // Check its current binding even if the task has since been moved or unbound.
      const suffix = createKey && `:schedule-task:${createKey}`;
      const replays = !suffix ? [] : db.prepare(`
        SELECT project_id AS projectId, thread_id AS threadId FROM scheduled_tasks
        WHERE task_id GLOB 'scheduled-task:command:mcp:*:schedule-task:*'
          AND substr(task_id, -length(?)) = ?
      `).all(suffix, suffix);
      const matching = db.prepare(`
        SELECT task_id AS id, ${cadence} AS cadence, enabled, thread_mode = 'fresh_session' AS freshSession
        FROM scheduled_tasks WHERE project_id = ? AND thread_id = ?
          AND task_id IS NOT ?
          AND prompt = COALESCE(?, (SELECT prompt FROM scheduled_tasks WHERE task_id = ?))
      `).all(projectId, threadId, taskId ?? null, prompt ?? null, taskId ?? null);
      return { scheduledRun, overlappingRun, task, replays, matching };
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

export async function t3HasActiveBackgroundWork(threadId) {
  if (!threadId) return undefined;
  try {
    const db = await openT3State();
    if (!db) return undefined;
    try {
      // thread_id is the parent on app-owned delegate rows. T3 calls queued delegates "pending".
      // The thread-read summary can omit pending work during an active run.
      // Use the payload state because older T3 v2 databases lack the derived delivery-state column.
      // A claim reserves a notice. It can still steer unless it already started the running turn.
      const row = db.prepare(`
        SELECT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_subagents AS task
          WHERE task.thread_id = caller.thread_id AND task.origin = 'app_owned'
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
          SELECT 1 FROM json_each(caller.payload_json, '$.pullRequests') AS link
          WHERE json_type(link.value, '$.watch') = 'object'
            AND json_extract(link.value, '$.source') IS NOT 'stack-dismissed'
            AND json_extract(link.value, '$.snapshot.state') IS NOT 'merged'
            AND json_extract(link.value, '$.snapshot.state') IS NOT 'closed'
        ) AS active
        FROM orchestration_v2_projection_threads AS caller WHERE caller.thread_id = ?
      `).get(threadId);
      return row && row.active === 1;
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

export const topLevelT3Thread = (row) => row?.lineage === "object" && row.relationshipType === "null";

export function t3WorkerTier(readWorkers, event, row) {
  if (row?.relationship !== "subagent" || typeof row.model !== "string" || !row.model.trim()) return undefined;
  return delegateTier(readWorkers, event, row, false).tier;
}
