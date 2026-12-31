use super::{executable, Word};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    Read,
    GeneralHelp,
    Mutation,
    Invalid,
}

pub(super) enum Invocation<'a> {
    Known(&'a [Word]),
    Gate(&'a [Word]),
    Candidate(Vec<&'a [Word]>),
    Classified(Kind),
}

fn native_launcher(name: &str) -> bool {
    matches!(
        name,
        "awb-linux-x64"
            | "awb-linux-arm64"
            | "awb-darwin-arm64"
            | "awb-darwin-x64"
            | "awb-win32-x64"
    )
}

pub(super) fn launcher(word: &str) -> bool {
    let name = executable(word);
    native_launcher(&name)
        || (name == "native.mjs" && word.replace('\\', "/").ends_with("bin/native.mjs"))
        || matches!(
            name.as_str(),
            "awb" | "agent-workbench" | "awb.mjs" | "workbench.mjs" | "workbench.py"
        )
}

fn source_path(word: &str) -> bool {
    word.starts_with("file:")
        || matches!(word, "." | "..")
        || ["./", "../", ".\\", "..\\"]
            .iter()
            .any(|prefix| word.starts_with(*prefix))
        || word.starts_with(['/', '\\'])
        || matches!(word.as_bytes(), [letter, b':', b'/' | b'\\', ..] if letter.is_ascii_alphabetic())
}

fn archive_name(word: &str) -> Option<&str> {
    let path = word.split(['?', '#']).next()?.rsplit(['/', '\\']).next()?;
    [".tar.gz", ".tgz", ".zip"]
        .iter()
        .find_map(|suffix| path.strip_suffix(*suffix))
}

fn source_spec(word: &str) -> bool {
    source_path(word) || archive_name(word).is_some()
}

fn package_spec(word: &str) -> bool {
    let word = word.to_ascii_lowercase();
    let package = word
        .split_once("@npm:")
        .map_or(word.as_str(), |(_, package)| package);
    if let Some(spec) = package.strip_prefix("@onsager/") {
        let (name, version) = spec
            .split_once('@')
            .map_or((spec, None), |(name, v)| (name, Some(v)));
        if (name == "awb" || native_launcher(name))
            && version.is_none_or(|v| !v.is_empty() && !v.contains(char::is_whitespace))
        {
            return true;
        }
    }
    let repository = word.split('#').next().unwrap_or(&word);
    for prefix in [
        "",
        "github:",
        "git@github.com:",
        "https://github.com/",
        "git+https://github.com/",
        "http://github.com/",
        "git+http://github.com/",
        "git://github.com/",
        "git+git://github.com/",
        "ssh://github.com/",
        "ssh://git@github.com/",
        "git+ssh://github.com/",
        "git+ssh://git@github.com/",
    ] {
        if repository.strip_prefix(prefix).is_some_and(|path| {
            matches!(
                path,
                "onsager-ai/agent-workbench" | "onsager-ai/agent-workbench.git"
            )
        }) {
            return true;
        }
    }
    if ["archive/", "tarball/", "zipball/"].iter().any(|suffix| {
        word.starts_with(&format!(
            "https://github.com/onsager-ai/agent-workbench/{suffix}"
        ))
    }) || ["tar.gz/", "zip/", "legacy.tar.gz/", "legacy.zip/"]
        .iter()
        .any(|suffix| {
            word.starts_with(&format!(
                "https://codeload.github.com/onsager-ai/agent-workbench/{suffix}"
            ))
        })
    {
        return true;
    }
    archive_name(word.trim_start_matches("file:")).is_some_and(|name| {
        let native_name = name.strip_prefix("onsager-").unwrap_or(name);
        name == "awb-native-package"
            || native_launcher(native_name)
            || native_name.match_indices('-').any(|(i, _)| {
                native_launcher(&native_name[..i])
                    && native_name[i + 1..].starts_with(|c: char| c.is_ascii_digit())
            })
            || ["onsager-awb", "awb", "agent-workbench"]
                .iter()
                .any(|prefix| {
                    name == *prefix
                        || name
                            .strip_prefix(*prefix)
                            .and_then(|version| version.strip_prefix('-'))
                            .is_some_and(|version| {
                                version
                                    .trim_start_matches('v')
                                    .starts_with(|c: char| c.is_ascii_digit())
                            })
                })
    }) || (source_path(&word)
        && matches!(
            executable(word.trim_end_matches(['/', '\\'])).as_str(),
            "awb" | "agent-workbench"
        ))
}

pub(super) fn mentions(source: &str) -> bool {
    source
        .split(|c: char| c.is_whitespace() || ";'\"`|&()=<>".contains(c))
        .any(|word| {
            launcher(word)
                || package_spec(word)
                || word.split(['@', ':']).any(|part| launcher(part))
        })
}

const NPM_BOOLEAN: &[&str] = &[
    "--yes",
    "-y",
    "--no",
    "--offline",
    "--prefer-offline",
    "--global",
    "-g",
    "--json",
    "--audit",
    "--fund",
    "--ignore-scripts",
    "--dry-run",
    "--silent",
    "--quiet",
    "--parseable",
    "--workspaces",
];
const NPM_VALUE: &[&str] = &[
    "--package",
    "--call",
    "-c",
    "--cache",
    "--prefix",
    "--registry",
    "--userconfig",
    "--globalconfig",
    "--loglevel",
    "--workspace",
    "-w",
];
const NPM_OTHER: &[&str] = &[
    "view",
    "info",
    "show",
    "v",
    "list",
    "ls",
    "outdated",
    "search",
    "explain",
    "why",
    "pack",
    "run",
    "run-script",
    "test",
    "t",
];
const NPM_MUTATION: &[&str] = &[
    "install",
    "i",
    "add",
    "install-test",
    "it",
    "install-ci-test",
    "cit",
    "update",
    "up",
    "upgrade",
    "uninstall",
    "remove",
    "rm",
    "un",
    "r",
    "link",
    "ln",
    "unlink",
];

pub(super) fn option(word: &str) -> (&str, Option<&str>) {
    word.split_once('=')
        .map_or((word, None), |(flag, value)| (flag, Some(value)))
}

fn arg(words: &[Word], index: usize) -> &str {
    words.get(index).map_or("", |word| word.text.as_str())
}

struct NpmArgs<'a> {
    positions: Vec<usize>,
    packages: Vec<&'a str>,
    call: Option<&'a str>,
}

fn npm_args(args: &[Word], npx: bool) -> Option<NpmArgs<'_>> {
    let mut result = NpmArgs {
        positions: Vec::new(),
        packages: Vec::new(),
        call: None,
    };
    let mut index = 0;
    while index < args.len() {
        let word = arg(args, index);
        if word == "--" || (npx && !word.starts_with('-')) {
            result
                .positions
                .extend(index + usize::from(word == "--")..args.len());
            break;
        }
        if !word.starts_with('-') {
            result.positions.push(index);
            index += 1;
            continue;
        }
        let (flag, inline) = option(word);
        if NPM_BOOLEAN.contains(&flag)
            || flag
                .strip_prefix("--no-")
                .is_some_and(|rest| NPM_BOOLEAN.contains(&format!("--{rest}").as_str()))
            || (!npx && flag == "-p")
        {
            if inline.is_some_and(|value| !matches!(value, "true" | "false")) {
                return None;
            }
            if inline.is_none() && matches!(arg(args, index + 1), "true" | "false") {
                if npx {
                    return None;
                }
                index += 1;
            }
        } else {
            if !(NPM_VALUE.contains(&flag) || (npx && flag == "-p")) {
                return None;
            }
            let value = inline.unwrap_or_else(|| {
                index += 1;
                arg(args, index)
            });
            if value.is_empty() || value.starts_with('-') {
                return None;
            }
            match flag {
                "--package" | "-p" => result.packages.push(value),
                "--call" | "-c" => result.call = Some(value),
                _ => {}
            }
        }
        index += 1;
    }
    Some(result)
}

fn npm_invocation(args: &[Word], npx: bool) -> Option<Invocation<'_>> {
    if !npx && NPM_OTHER.contains(&arg(args, 0)) {
        return None;
    }
    let invalid = Invocation::Classified(Kind::Invalid);
    let Some(parsed) = npm_args(args, npx) else {
        if args.iter().any(|word| mentions(&word.text)) {
            return Some(invalid);
        }
        if npx
            || args
                .iter()
                .any(|word| matches!(word.text.as_str(), "exec" | "x"))
        {
            let candidates: Vec<_> = args
                .iter()
                .enumerate()
                .filter_map(|(index, word)| source_spec(&word.text).then_some(&args[index + 1..]))
                .collect();
            return (!candidates.is_empty()).then_some(Invocation::Candidate(candidates));
        }
        return None;
    };
    let mut positions = parsed.positions.into_iter();
    let operation = if npx {
        "exec"
    } else {
        arg(args, positions.next()?)
    };
    if !matches!(operation, "exec" | "x") {
        return (NPM_MUTATION.contains(&operation)
            && positions.any(|index| package_spec(arg(args, index))))
        .then_some(Invocation::Classified(Kind::Mutation));
    }
    let includes_awb = parsed.packages.iter().any(|word| package_spec(word));
    if let Some(call) = parsed.call {
        return (includes_awb || mentions(call)).then_some(invalid);
    }
    let Some(index) = positions.next() else {
        return includes_awb.then_some(invalid);
    };
    let program = arg(args, index);
    let argv = &args[index + 1..];
    // A post-launch flag parsed by npm is ambiguous without the argv delimiter.
    let contiguous = positions.eq(index + 1..args.len());
    if launcher(program) {
        return Some(
            if !contiguous || parsed.packages.iter().any(|word| !package_spec(word)) {
                invalid
            } else {
                Invocation::Known(argv)
            },
        );
    }
    if package_spec(program) {
        return Some(if contiguous && parsed.packages.is_empty() {
            Invocation::Known(argv)
        } else {
            invalid
        });
    }
    if includes_awb {
        return Some(invalid);
    }
    (source_spec(program) && !argv.is_empty()).then_some(Invocation::Candidate(vec![argv]))
}

pub(super) fn invocation(words: &[Word]) -> Option<Invocation<'_>> {
    let program = arg(words, 0);
    if launcher(program) {
        return Some(Invocation::Known(&words[1..]));
    }
    let name = executable(program);
    if matches!(name.as_str(), "npm" | "npx") {
        return npm_invocation(&words[1..], name == "npx");
    }
    let script = if name == "sh" {
        1 + usize::from(arg(words, 1) == "--")
    } else {
        0
    };
    let thermal = arg(words, script).to_ascii_lowercase().replace('\\', "/");
    if (thermal == "workbench-setup/scripts/thermal"
        || thermal.ends_with("/workbench-setup/scripts/thermal"))
        && arg(words, script + 1) == "gate"
    {
        return Some(Invocation::Gate(&words[script + 1..]));
    }
    if !matches!(
        name.as_str(),
        "node" | "nodejs" | "python" | "python3" | "py"
    ) {
        return None;
    }
    let mut index = 1;
    while matches!(arg(words, index), "--no-warnings" | "--") {
        index += 1;
        if arg(words, index - 1) == "--" {
            break;
        }
    }
    if launcher(arg(words, index)) {
        return Some(Invocation::Known(&words[index + 1..]));
    }
    (arg(words, index).starts_with('-') && words[index..].iter().any(|word| launcher(&word.text)))
        .then_some(Invocation::Classified(Kind::Invalid))
}

const GLOBAL_VALUE: &[&str] = &["--home", "--skills-cmd", "--cwd", "--workspace"];
const GLOBAL_BOOLEAN: &[&str] = &["--json", "--verbose", "--antigravity"];
const SETUP: &[&str] = &["setup", "install", "update", "uninstall", "trust"];

fn help(word: &str) -> bool {
    matches!(word, "--help" | "-h")
}

fn protected(word: &str) -> bool {
    matches!(word, "rules" | "mode" | "upgrade" | "sync") || SETUP.contains(&word)
}

pub(super) fn thermal_args(args: &[Word]) -> Option<&[Word]> {
    let mut index = 0;
    while index < args.len() {
        let word = arg(args, index);
        if word == "ops" && arg(args, index + 1) == "thermal" {
            return Some(&args[index + 2..]);
        }
        let (flag, inline) = option(word);
        if GLOBAL_VALUE.contains(&flag) {
            index += 1 + usize::from(inline.is_none());
        } else if GLOBAL_BOOLEAN.contains(&word) {
            index += 1;
        } else {
            return None;
        }
    }
    None
}

pub(super) fn gate(args: &[Word]) -> Option<&[Word]> {
    if arg(args, 0) != "gate" {
        return None;
    }
    let mut index = 1;
    while arg(args, index) == "--max-seconds" {
        index += 2;
    }
    (arg(args, index) == "--" && args.len() > index + 1).then(|| &args[index + 1..])
}

fn rules_test(args: &[Word]) -> bool {
    let mut options = std::collections::HashMap::new();
    let mut index = 0;
    while index < args.len() {
        let flag = arg(args, index);
        if !matches!(
            flag,
            "--action" | "--fixture" | "--repo" | "--facts" | "--show-origin"
        ) || options.contains_key(flag)
        {
            return false;
        }
        index += 1;
        if flag == "--show-origin" {
            options.insert(flag, "");
            continue;
        }
        let value = arg(args, index);
        if value.is_empty() || value.starts_with("--") {
            return false;
        }
        options.insert(flag, value);
        index += 1;
    }
    options.contains_key("--action")
        && options.contains_key("--repo")
        && options.get("--fixture").is_none_or(|fixture| {
            *fixture == "demo"
                && !options.contains_key("--facts")
                && !options.contains_key("--show-origin")
        })
        && options.get("--facts").is_none_or(|facts| {
            serde_json::from_str::<serde_json::Value>(facts).is_ok_and(|value| value.is_object())
        })
}

fn rules(args: &[Word]) -> Kind {
    let operation = arg(args, 0);
    if args.is_empty() || (args.len() == 1 && (operation == "help" || help(operation))) {
        return Kind::Read;
    }
    let rest = &args[1..];
    if operation == "test" {
        return if (rest.len() == 1 && help(arg(rest, 0))) || rules_test(rest) {
            Kind::Read
        } else {
            Kind::Invalid
        };
    }
    if !matches!(operation, "list" | "show") {
        return Kind::Invalid;
    }
    let help_count = rest.iter().filter(|word| help(&word.text)).count();
    let json_count = rest.iter().filter(|word| word.text == "--json").count();
    let mut positional = rest
        .iter()
        .filter(|word| !help(&word.text) && word.text != "--json");
    let id = positional.next();
    if help_count > 1
        || json_count > 1
        || positional.next().is_some()
        || id.is_some_and(|word| {
            operation == "list" || word.text.is_empty() || word.text.starts_with('-')
        })
        || (operation == "show" && id.is_none() && help_count == 0)
    {
        Kind::Invalid
    } else {
        Kind::Read
    }
}

fn advisory_journal(args: &[Word]) -> Option<Kind> {
    // The native dispatcher extracts these options before forwarding to policy.
    let mut index = 0;
    while index < args.len() {
        let word = &args[index];
        let (flag, inline) = option(&word.text);
        if word.dynamic {
            return Some(Kind::Invalid);
        }
        if !matches!(flag, "--home" | "--skills-cmd") {
            return policy::builtins::mutates_policy_journal(&word.text).then_some(Kind::Mutation);
        }
        index += 1 + usize::from(inline.is_none());
    }
    None
}

pub(super) fn classify(args: &[Word]) -> Option<Kind> {
    let mut index = 0;
    let mut command = "";
    let mut mode = false;
    let mut wants_help = false;
    let mut workspace = false;
    let mut workspace_option = false;
    let mut json = false;
    while index < args.len() {
        let word = &args[index];
        let (flag, inline) = option(&word.text);
        if word.dynamic {
            return Some(Kind::Invalid);
        }
        if GLOBAL_VALUE.contains(&flag) {
            let value = inline.unwrap_or_else(|| {
                index += 1;
                arg(args, index)
            });
            if value.is_empty() {
                return Some(Kind::Invalid);
            }
            workspace |= flag == "--workspace";
        } else if help(flag) && inline.is_none() {
            wants_help = true;
        } else if GLOBAL_BOOLEAN.contains(&word.text.as_str()) {
            workspace_option |= flag == "--antigravity";
            json |= flag == "--json";
        } else if matches!(word.text.as_str(), "--copilot" | "--recover")
            && matches!(command, "install" | "uninstall" | "setup" | "update")
        {
            workspace_option = true;
        } else if word.text == "--from-setup" {
            if command != "install" {
                return Some(Kind::Invalid);
            }
        } else if !command.is_empty() {
            if command != "mode"
                || mode
                || !matches!(word.text.as_str(), "legacy" | "shadow" | "roster")
            {
                return Some(Kind::Invalid);
            }
            mode = true;
        } else if word.text == "help" {
            let rest = &args[index + 1..];
            return match rest {
                [] => Some(Kind::GeneralHelp),
                [topic, ..] if topic.dynamic => Some(Kind::Invalid),
                [topic, ..] if !protected(&topic.text) => None,
                [_] => Some(Kind::Read),
                [topic, subtopic] if topic.text == "rules" && subtopic.text == "test" => {
                    Some(Kind::Read)
                }
                _ => Some(Kind::Invalid),
            };
        } else if word.text == "rules" {
            return Some(if wants_help {
                if index + 1 == args.len() {
                    Kind::Read
                } else {
                    Kind::Invalid
                }
            } else {
                rules(&args[index + 1..])
            });
        } else if word.text == "policy" {
            return if wants_help {
                None
            } else {
                advisory_journal(&args[index + 1..])
            };
        } else if word.text == "upgrade" {
            let rest = &args[index + 1..];
            return Some(
                if json || workspace || workspace_option || rest.iter().any(|word| word.dynamic) {
                    Kind::Invalid
                } else if wants_help {
                    if rest.is_empty() {
                        Kind::Read
                    } else {
                        Kind::Invalid
                    }
                } else if rest.len() == 1 && help(arg(rest, 0)) {
                    Kind::Read
                } else {
                    Kind::Mutation
                },
            );
        } else if protected(&word.text) {
            command = &word.text;
        } else if word.text.starts_with('-') {
            return args[index + 1..]
                .iter()
                .any(|word| protected(&word.text) || word.dynamic)
                .then_some(Kind::Invalid);
        } else {
            return None;
        }
        index += 1;
    }
    if wants_help || args.is_empty() {
        return Some(if command.is_empty() {
            Kind::GeneralHelp
        } else {
            Kind::Read
        });
    }
    if (command == "mode" && !mode)
        || (!command.is_empty()
            && workspace
            && !(workspace_option
                && matches!(command, "install" | "uninstall" | "setup" | "update")))
    {
        return Some(Kind::Invalid);
    }
    (!command.is_empty()).then_some(Kind::Mutation)
}
