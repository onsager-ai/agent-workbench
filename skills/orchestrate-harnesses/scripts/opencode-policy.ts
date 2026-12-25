import { Plugin } from "@opencode/plugin";
import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";

const UNAVAILABLE = "Agent Workbench could not verify this OpenCode tool call.";
const EDITS = new Set(["write", "edit", "patch"]);
const INPUT_LIMIT = 256 * 1024;

function definePolicy({ node, hook, reviewer }: { node: string; hook: string; reviewer: boolean }) {
  if (!isAbsolute(node) || !isAbsolute(hook)) throw new Error(UNAVAILABLE);
  const args = [hook, "--host", "opencode", ...(reviewer ? ["--reviewer"] : [])];

  function invoke(event: object): Promise<string> {
    const input = JSON.stringify(event);
    if (Buffer.byteLength(input) > INPUT_LIMIT) throw new Error(UNAVAILABLE);
    return new Promise((resolve, reject) => {
      const child = execFile(node, args, {
        shell: false, windowsHide: true, timeout: 3000, killSignal: "SIGKILL", maxBuffer: 16 * 1024,
      }, (error, stdout) => error ? reject(new Error(UNAVAILABLE)) : resolve(stdout));
      // A failed child can close stdin before consuming the event. execFile reports its failure.
      child.stdin?.on("error", () => {}).end(input);
    });
  }

  return Plugin.define({
    id: "agent-workbench.policy",
    async setup(ctx) {
      const metadata = (event: { tool: string; sessionID: string; id: string }, phase: string) => ({
        hook_event_name: phase,
        cwd: ctx.location.directory,
        tool_name: event.tool,
        session_id: event.sessionID,
        tool_use_id: event.id,
      });
      await ctx.tool.hook("execute.before", async (event) => {
        const shell = event.tool === "shell";
        if (!shell && !(reviewer && EDITS.has(event.tool))) return;
        let decision;
        try {
          // Only the local shell check needs arguments. Edit content stays in OpenCode.
          let toolInput;
          if (shell && !reviewer) {
            const input = event.input as { command?: unknown; workdir?: unknown } | null;
            if (typeof input?.command !== "string" || input.command.length > INPUT_LIMIT ||
                (input.workdir !== undefined && typeof input.workdir !== "string")) throw new Error(UNAVAILABLE);
            toolInput = { command: input.command, workdir: input.workdir };
          }
          decision = JSON.parse(await invoke({ ...metadata(event, "PreToolUse"), tool_input: toolInput }));
        } catch {
          throw new Error(UNAVAILABLE);
        }
        if (decision?.decision === "allow") return;
        if (decision?.decision === "deny" && typeof decision.reason === "string" && decision.reason) {
          throw new Error(decision.reason);
        }
        throw new Error(UNAVAILABLE);
      });
      await ctx.tool.hook("execute.after", async (event) => {
        try {
          await invoke(metadata(event, "PostToolUse"));
        } catch {
          // Observation must never replace OpenCode's result or error.
        }
      });
    },
  });
}
