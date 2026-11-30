import path from "node:path";

export const NOT_INSTALLED = "not installed; run awb setup (or npx @onsager/awb setup)";

export const workbenchStateDir = (home) => path.resolve(home, ".local/state/agent-workbench");
