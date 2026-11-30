import path from "node:path";

const MODEL_SEGMENT = /^[a-z0-9][a-z0-9._-]{0,39}$/i;
const MODEL_PROVIDER = "(?:(?:onsager/)?(?:codex|claude|anthropic|openai|google)|openrouter/(?:deepseek|anthropic|openai|google))";
const MODEL_FAMILIES = [
  String.raw`claude-(?:opus|sonnet|haiku)-[0-9]+(?:[.-][0-9]+)*(?:-[0-9]{8})?`,
  String.raw`gpt-[0-9]+(?:\.[0-9]+)?(?:-(?:luna|sol|astra|terra|mini|nano|turbo|codex|pro|preview|latest|[0-9]{4}-[0-9]{2}-[0-9]{2}))*`,
  String.raw`gemini-[0-9]+(?:\.[0-9]+)?(?:-(?:neon|hydrogen|carbon|pro|flash|ultra|lite|preview|exp|latest|[0-9]{2,8}))*`,
  String.raw`o[134](?:-(?:mini|pro|preview|[0-9]{4}-[0-9]{2}-[0-9]{2}))*`,
  String.raw`deepseek-(?:r[0-9]+|v[0-9]+(?:\.[0-9]+)?|chat|reasoner)(?:-(?:flash|pro|lite|instruct|base|[0-9]{4}))*`,
];
const KNOWN_MODEL_ID = new RegExp(`^(?:${MODEL_PROVIDER}/)?(?:${MODEL_FAMILIES.join("|")})$`);

export function denialModel(raw, effectiveWorkers) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const segments = trimmed.split("/");
  if (trimmed.length > 80 || trimmed.includes("..") || segments.length > 3 ||
      !segments.every((segment) => MODEL_SEGMENT.test(segment))) return null;

  const model = trimmed.toLowerCase();
  if (KNOWN_MODEL_ID.test(model)) return model;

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
