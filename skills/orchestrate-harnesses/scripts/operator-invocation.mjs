import path from "node:path";

const basename = (word = "") => path.win32.basename(word).toLowerCase();
const executable = (word) => basename(word).replace(/\.(?:bat|cmd|exe|ps1)$/, "");
const launcher = (word) => /^(?:awb|agent-workbench|awb\.mjs|workbench\.mjs|workbench\.py)$/.test(executable(word));
const thermalScript = /(?:^|[\\/])workbench-setup[\\/]scripts[\\/]thermal$/i;
const sourceSpec = (word = "") => /^(?:file:|\.{1,2}(?:$|[\\/])|[/\\]|[a-z]:[\\/])/i.test(word) ||
  /\.(?:tgz|tar\.gz|zip)(?:[?#].*)?$/i.test(word);
const packageSpec = (word = "") => /^(?:[^\s]+@npm:)?@onsager\/awb(?:@[^\s]+)?$/i.test(word) ||
  /^(?:(?:git\+)?(?:https?|ssh|git):\/\/(?:git@)?github\.com\/|git@github\.com:|github:)?onsager-ai\/agent-workbench(?:\.git)?(?:#[^\s]+)?$/i.test(word) ||
  /^https?:\/\/(?:github\.com\/onsager-ai\/agent-workbench\/(?:archive|tarball|zipball)\/|codeload\.github\.com\/onsager-ai\/agent-workbench\/(?:legacy\.)?(?:tar\.gz|zip)\/)[^\s]+$/i.test(word) ||
  /^(?:file:)?(?:.*[\\/])?(?:onsager-awb|awb|agent-workbench)(?:-v?\d[\w.-]*)?\.(?:tgz|tar\.gz|zip)(?:[?#].*)?$/i.test(word) ||
  (/^(?:file:|\.{1,2}[\\/]|[/\\]|[a-z]:[\\/])/i.test(word) &&
    /^(?:agent-workbench|awb)$/.test(basename(word.replace(/[/\\]+$/, ""))));

export const mentionsWorkbenchInvocation = (source) =>
  /(?:^|[\s;'"\x60|&()=\\/:])(?:awb|agent-workbench|awb\.mjs|workbench\.(?:mjs|py)|@onsager\/awb|(?:onsager-awb|awb|agent-workbench)(?:-v?\d[\w.-]*)?\.(?:tgz|tar\.gz|zip))(?=$|[\s;'"\x60|&()@./?#])/i.test(source);

// Interpret only documented npm config options used for these launch forms.
// Unknown options have no assigned arity. npx stops at its first positional,
// while npm exec requires `--` to give flags to the launched command.
const npmBooleans = new Set(["--yes", "-y", "--no", "--offline", "--prefer-offline", "--global", "-g", "--json",
  "--audit", "--fund", "--ignore-scripts", "--dry-run", "--silent", "--quiet", "--parseable", "--workspaces"]);
const npmValues = new Set(["--package", "--call", "-c", "--cache", "--prefix", "--registry", "--userconfig",
  "--globalconfig", "--loglevel", "--workspace", "-w"]);
const npmMutations = new Set(["install", "i", "add", "install-test", "it", "install-ci-test", "cit", "update", "up",
  "upgrade", "uninstall", "remove", "rm", "un", "r", "link", "ln", "unlink"]);
const npmOtherCommands = new Set(["view", "info", "show", "v", "list", "ls", "outdated", "search", "explain", "why", "pack",
  "run", "run-script", "test", "t"]);
const ambiguous = { kind: "invalid" };

function npmArguments(args, npx) {
  const positional = [];
  const packages = [];
  let call;
  for (let index = 0; index < args.length; index++) {
    const word = args[index];
    if (word === "--" || (npx && !word.startsWith("-"))) {
      positional.push(...args.slice(index + (word === "--" ? 1 : 0)));
      break;
    }
    if (!word.startsWith("-")) {
      positional.push(word);
      continue;
    }
    const equals = word.indexOf("=");
    const flag = equals === -1 ? word : word.slice(0, equals);
    const inline = equals === -1 ? undefined : word.slice(equals + 1);
    if (npmBooleans.has(flag) || (flag.startsWith("--no-") && npmBooleans.has("--" + flag.slice(5))) ||
        (!npx && flag === "-p")) {
      if (inline !== undefined && !["true", "false"].includes(inline)) return null;
      if (inline === undefined && ["true", "false"].includes(args[index + 1])) {
        // npm's option parser accepts a separate boolean. npx can insert its
        // own -- at that word before npm gets to parse the flags.
        if (npx) return null;
        index++;
      }
      continue;
    }
    if (!npmValues.has(flag) && !(npx && flag === "-p")) return null;
    const value = inline ?? args[++index];
    if (!value || value.startsWith("-")) return null;
    if (flag === "--package" || flag === "-p") packages.push(value);
    if (flag === "--call" || flag === "-c") call = value;
  }
  return { positional, packages, call };
}

function npmInvocation(program, args) {
  const npx = program === "npx";
  if (!npx && npmOtherCommands.has(args[0])) return null;
  const parsed = npmArguments(args, npx);
  if (!parsed) {
    if (args.some((word) => launcher(word) || packageSpec(word) || mentionsWorkbenchInvocation(word))) return ambiguous;
    if (!npx && !args.some((word) => word === "exec" || word === "x")) return null;
    // Match evidence of a launch without assigning arity to an unknown flag.
    const candidates = args.flatMap((word, index) => sourceSpec(word) ? [args.slice(index + 1)] : []);
    return candidates.length ? { candidates } : null;
  }
  const { positional, packages, call } = parsed;
  const operation = npx ? "exec" : positional.shift();
  if (npmOtherCommands.has(operation)) return null;
  const includesAwb = packages.some(packageSpec);
  if (operation !== "exec" && operation !== "x") {
    if (npmMutations.has(operation) && positional.some(packageSpec)) return { kind: "mutation" };
    return null;
  }
  if (call !== undefined) return includesAwb || mentionsWorkbenchInvocation(call) ? ambiguous : null;
  const [programOrPackage, ...argv] = positional;
  if (launcher(programOrPackage)) {
    // A different package may supply the binary in an explicit package context.
    return packages.some((word) => !packageSpec(word)) ? ambiguous : { argv };
  }
  if (packageSpec(programOrPackage)) return packages.length ? ambiguous : { argv };
  if (includesAwb) return ambiguous;
  return sourceSpec(programOrPackage) && argv.length ? { candidates: [argv] } : null;
}

export function workbenchInvocation(words) {
  const [program, ...args] = words;
  const name = executable(program);
  if (launcher(program)) return { argv: args };
  if (name === "npm" || name === "npx") return npmInvocation(name, args);
  const script = name === "sh" ? (args[0] === "--" ? 2 : 1) : 0;
  if (thermalScript.test(words[script] ?? "") && words[script + 1] === "gate") return { gate: words.slice(script + 1) };
  if (!["node", "nodejs", "python", "python3", "py"].includes(name)) return null;
  while (["--no-warnings", "--"].includes(args[0])) {
    if (args.shift() === "--") break;
  }
  if (launcher(args[0])) return { argv: args.slice(1) };
  return args[0]?.startsWith("-") && args.some(launcher) ? ambiguous : null;
}

export function thermalGateCommand(argv = []) {
  if (argv[0] !== "gate") return;
  let separator = 1;
  while (argv[separator] === "--max-seconds") separator += 2;
  if (argv[separator] === "--" && argv.length > separator + 1) return argv.slice(separator + 1);
}
