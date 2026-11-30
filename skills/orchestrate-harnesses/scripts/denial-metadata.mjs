import path from "node:path";

const MODEL_PREFIXES = [
  "claude-", "gpt-", "gemini-", "o1", "o3", "o4", "codex/", "onsager/", "anthropic/",
  "openai/", "google/", "openrouter/", "deepseek", "qwen", "llama", "mistral", "cursor/",
];
const MODEL_SEGMENT = /^[a-z0-9][a-z0-9._-]{0,39}$/i;

export function denialModel(raw, effectiveWorkers) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const segments = trimmed.split("/");
  if (trimmed.length > 80 || trimmed.includes("..") || segments.length > 3 ||
      !segments.every((segment) => MODEL_SEGMENT.test(segment))) return null;

  const model = trimmed.toLowerCase();
  if (MODEL_PREFIXES.some((prefix) => model.startsWith(prefix))) return model;

  const policy = effectiveWorkers?.policy;
  const configured = [
    ...Object.values(effectiveWorkers?.tiers ?? {}).map((tier) => tier.model),
    ...(policy?.manager_models ?? []),
    ...(policy?.manager_model_pairs ?? []).map((pair) => pair.model),
    ...(policy?.context?.manager_models ?? []),
  ];
  return configured.some((value) => typeof value === "string" && value.toLowerCase() === model) ? model : null;
}

export function denialLane(cwd, homeDir) {
  if (typeof cwd !== "string" || !cwd) return null;
  const directory = path.resolve(cwd);
  if (directory === path.parse(directory).root || directory === path.resolve(homeDir)) return null;

  return path.basename(directory).toLowerCase().replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "").slice(0, 64).replace(/[^a-z0-9]+$/, "") || null;
}
