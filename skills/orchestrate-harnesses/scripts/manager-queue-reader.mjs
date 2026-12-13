// This process is bounded by the prompt hook. Keep all added filesystem and
// synchronous SQLite work here so a stalled read cannot hold the hook open.
import fs from "node:fs";
import { antigravityEnrolled, openT3State, readT3Environment, registeredManagerThread, selectWorkerProfile,
  t3Thread, topLevelT3Thread } from "./worker-context.mjs";

async function readQueue(threadId) {
  const db = await openT3State();
  if (!db) return;
  try {
    // Match T3's canStartQueuedRun candidate set. Held entries require an
    // explicit resume and are excluded from both the count and oldest age.
    const row = db.prepare(`
      SELECT count(*) AS queueSize, min(run.requested_at) AS oldest
      FROM orchestration_v2_projection_runs AS run
      WHERE run.thread_id = ? AND run.status = 'queued'
        AND json_extract(run.payload_json, '$.queueHeld') IS NOT 1
    `).get(threadId);
    if (!row.queueSize) return { queueSize: 0 };
    const oldest = Date.parse(row.oldest);
    if (!Number.isFinite(oldest)) return;
    return { queueSize: row.queueSize, oldestAgeSeconds: Math.max(0, Math.floor((Date.now() - oldest) / 1000)) };
  } catch {
    // Send only a missing summary, never a driver error, path or SQL value.
  } finally {
    db.close();
  }
}

async function readClaudeQueue(threadId, sessionId, stateFile, workersFile, cwd) {
  let previous;
  try {
    previous = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") return;
  }
  if (previous?.worker) return { skipped: true };
  const bundle = JSON.parse(fs.readFileSync(workersFile, "utf8"));
  const { config } = selectWorkerProfile(bundle, { cwd });
  if (!registeredManagerThread(config.policy, threadId, readT3Environment())) return { skipped: true };
  const row = await t3Thread(sessionId, { sessionDriver: "claudeAgent" });
  if (row?.threadId && !topLevelT3Thread(row)) return { skipped: true };
  if (!topLevelT3Thread(row) || row.threadId !== threadId || !row.activeRunId) return;
  if (previous?.queueReminderRun === row.activeRunId) return { skipped: true };
  return { runId: row.activeRunId, summary: await readQueue(threadId) };
}

async function readAntigravityQueue(threadId, conversationId, stateDirectory) {
  if (!antigravityEnrolled(threadId, stateDirectory)) return { skipped: true };
  // T3's Antigravity ACP adapter stores the conversation's session ID as nativeThreadRef.nativeId.
  const row = await t3Thread(conversationId, { sessionDriver: "antigravity" });
  if (!row?.threadId || row.threadId !== threadId) return;
  if (!topLevelT3Thread(row)) return { skipped: true };
  return { threadId: row.threadId, summary: await readQueue(row.threadId) };
}

const [host, threadId, ...args] = process.argv.slice(2);
let result;
try {
  if (host === "claude") result = await readClaudeQueue(threadId, ...args);
  if (host === "antigravity") result = await readAntigravityQueue(threadId, ...args);
  if (host === "codex") result = { summary: await readQueue(threadId) };
} catch {
  // The parent records unavailable without including lookup errors.
}
process.send?.(result ?? {});
