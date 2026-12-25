use std::collections::VecDeque;
use std::ffi::OsString;
use std::fs;
use std::path::{Component, Path, PathBuf};

use super::{expand_home, home, operator::option, parse::Redirect, Finding, Word};

const CONFIG: Finding = (
    "protected-config-write",
    "block",
    "Agent tools cannot change installed credentials, grants, or trusted harness configuration.",
);
const JOBS: Finding = (
    "one-shot-state",
    "block",
    "Agent tools cannot change the installed one-shot job policy, registry, or claims.",
);
const EXCEPTIONS: Finding = (
    "exception-state",
    "block",
    "Agent tools cannot change the AWB exception configuration or claims.",
);

const PERSONAL_NAMES: &[&str] = &[
    "config.yml",
    "config.d",
    "workers.yml",
    "workers.d",
    "automations.yml",
    "automations.d",
];

fn normalize(path: &Path) -> PathBuf {
    let mut result = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                result.pop();
            }
            _ => result.push(component),
        }
    }
    result
}

pub(super) fn resolved(path: &Path) -> Option<PathBuf> {
    let mut result = PathBuf::new();
    let mut pending: VecDeque<OsString> = path
        .components()
        .map(|component| component.as_os_str().into())
        .collect();
    let mut hops = 0;
    while let Some(component) = pending.pop_front() {
        let path = Path::new(&component);
        if component == ".." {
            result.pop();
        } else if path.has_root() || matches!(path.components().next(), Some(Component::Prefix(_)))
        {
            result.push(path);
        } else if component != "." {
            result.push(path);
            match fs::symlink_metadata(&result) {
                Ok(metadata) if metadata.file_type().is_symlink() => {
                    if hops == 40 {
                        return None;
                    }
                    hops += 1;
                    let target = fs::read_link(&result).ok()?;
                    if target.is_absolute() {
                        result.clear();
                    } else {
                        result.pop();
                    }
                    for component in target.components().rev() {
                        pending.push_front(component.as_os_str().into());
                    }
                }
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => return None,
                _ => {}
            }
        }
    }
    Some(result)
}

fn key(path: &Path) -> PathBuf {
    if cfg!(any(windows, target_os = "macos")) {
        PathBuf::from(path.to_string_lossy().to_lowercase())
    } else {
        path.to_path_buf()
    }
}

fn variants(path: &Path) -> impl Iterator<Item = PathBuf> {
    let lexical = normalize(path);
    let actual = resolved(if cfg!(windows) { &lexical } else { path });
    [Some(key(&lexical)), actual.as_deref().map(key)]
        .into_iter()
        .flatten()
}

fn glob_component(pattern: &str, value: &str) -> bool {
    let input: Vec<_> = value.chars().collect();
    let mut reachable = vec![false; input.len() + 1];
    reachable[0] = true;
    let mut pattern = pattern.chars().peekable();
    while let Some(character) = pattern.next() {
        if character == '*' {
            for index in 0..input.len() {
                reachable[index + 1] |= reachable[index];
            }
            continue;
        }
        let mut class = Vec::new();
        if character == '[' && pattern.clone().any(|c| c == ']') {
            while let Some(next) = pattern.next_if(|next| *next != ']') {
                class.push(next);
            }
            pattern.next();
        }
        for (index, actual) in input.iter().enumerate().rev() {
            let matches = if class.is_empty() {
                character == '?' || character == *actual
            } else {
                let negative = class.first().is_some_and(|c| matches!(c, '!' | '^'));
                let chars = &class[usize::from(negative)..];
                let mut offset = 0;
                let mut matched = false;
                while offset < chars.len() {
                    if offset + 2 < chars.len() && chars[offset + 1] == '-' {
                        matched |= (chars[offset]..=chars[offset + 2]).contains(actual);
                        offset += 3;
                    } else {
                        matched |= chars[offset] == *actual;
                        offset += 1;
                    }
                }
                matched != negative
            };
            reachable[index + 1] = reachable[index] && matches;
        }
        reachable[0] = false;
    }
    reachable[input.len()]
}

fn glob_pattern(pattern: &Path, value: &Path) -> bool {
    let input: Vec<_> = value.components().collect();
    let mut reachable = vec![false; input.len() + 1];
    reachable[0] = true;
    for component in pattern.components() {
        let text = component.as_os_str().to_string_lossy();
        if text == "**" {
            for index in 0..input.len() {
                reachable[index + 1] |= reachable[index];
            }
        } else {
            for (index, actual) in input.iter().enumerate().rev() {
                reachable[index + 1] = reachable[index]
                    && glob_component(&text, &actual.as_os_str().to_string_lossy());
            }
            reachable[0] = false;
        }
    }
    reachable[input.len()]
}

fn glob(pattern: &Path, value: &Path, depth: usize) -> bool {
    let pattern_text = pattern.to_string_lossy();
    if depth < 8 {
        if let Some((prefix, rest)) = pattern_text.split_once('{') {
            if let Some((choices, suffix)) = rest.split_once('}') {
                if choices.contains(',') {
                    return choices.split(',').any(|choice| {
                        glob(
                            Path::new(&format!("{prefix}{choice}{suffix}")),
                            value,
                            depth + 1,
                        )
                    });
                }
            }
        }
    }
    glob_pattern(pattern, value)
}

#[derive(Default)]
struct Group(Vec<PathBuf>);

impl Group {
    fn add(&mut self, path: PathBuf) {
        self.0.extend(variants(&path));
    }

    fn matches(&self, raw: &str, cwd: &Path, ancestors: bool) -> bool {
        if raw.is_empty() || raw.contains('\0') {
            return false;
        }
        let target = cwd.join(expand_home(raw));
        let wildcard = raw.contains(['*', '?', '[', '{']);
        variants(&target).any(|target| {
            self.0.iter().any(|entry| {
                target.starts_with(entry)
                    || (ancestors && entry.starts_with(&target))
                    || (wildcard
                        && if ancestors {
                            entry.ancestors().any(|parent| glob(&target, parent, 0))
                        } else {
                            glob(&target, entry, 0)
                        })
            })
        })
    }
}

#[derive(Default)]
pub(super) struct Protected {
    config: Group,
    jobs: Group,
    exceptions: Group,
}

fn env_path(key: &str) -> Option<PathBuf> {
    std::env::var_os(key)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

impl Protected {
    pub(super) fn new(cwd: &Path, workers: Option<&Path>) -> Self {
        let mut policy = Self::default();
        for file in crate::WORKSPACE_CONFIG {
            policy.config.add(cwd.join(file));
        }
        let real_home = home();
        let installed_suffix = Path::new(".local/state/agent-workbench/workers.json");
        let selected = workers.and_then(|workers| {
            workers.ancestors().find(|prefix| {
                workers
                    .strip_prefix(prefix)
                    .is_ok_and(|suffix| suffix == installed_suffix)
            })
        });
        let home = selected.or(real_home.as_deref());
        let Some(home) = home else { return policy };
        let installed = home.join(".local/state/agent-workbench");
        let default_config = home.join(".config/agent-workbench");
        let custom_config = env_path("XDG_CONFIG_HOME")
            .filter(|path| path.is_absolute())
            .map(|path| path.join("agent-workbench"));
        let runtime = env_path("AGENT_WORKBENCH_STATE_HOME")
            .or_else(|| env_path("XDG_STATE_HOME"))
            .map_or_else(|| installed.clone(), |path| path.join("agent-workbench"));
        let skills = home.join(".agents/skills");
        let codex = env_path("CODEX_HOME").unwrap_or_else(|| home.join(".codex"));
        let claude = env_path("CLAUDE_CONFIG_DIR").unwrap_or_else(|| home.join(".claude"));
        let t3 = env_path("T3CODE_HOME").unwrap_or_else(|| home.join(".t3"));
        let awb = env_path("AWB_HOME").unwrap_or_else(|| home.join(".awb"));
        let gh = env_path("GH_CONFIG_DIR").unwrap_or_else(|| home.join(".config/gh"));
        for path in crate::decision_credentials(home) {
            policy.config.add(path);
        }
        for path in [
            default_config.join("share.json"),
            gh.join("hosts.yml"),
            codex.join("auth.json"),
            claude.join(".credentials.json"),
            home.join(".ssh"),
            home.join(".aws/credentials"),
            codex.join("hooks.json"),
            codex.join("config.toml"),
            claude.join("settings.json"),
            claude.join("agents"),
            t3.join("userdata/statev2.sqlite"),
            t3.join("userdata/statev2.sqlite-wal"),
            t3.join("userdata/statev2.sqlite-shm"),
            t3.join("userdata/statev2.sqlite-journal"),
            t3.join("userdata/environment-id"),
            awb.join("config.yml"),
            skills.join("orchestrate-harnesses/scripts"),
            skills.join("workbench-setup/scripts"),
            home.join(".agents/.skill-lock.json"),
        ] {
            policy.config.add(path);
        }
        for file in [
            "codex-managers.json",
            "antigravity-managers.json",
            "manager-turns",
            "wbmsg",
            "workers.json",
            "one-shot-claims",
            "identity-mode.json",
            "upgrade",
            "roster-shadow.jsonl",
            "roster-shadow.jsonl.lock",
            "rust-install.json",
            "rust-install.pending.json",
            "rust-install.lock",
            "state.json",
            "state.pre-native.json",
        ] {
            policy.config.add(installed.join(file));
            policy.config.add(runtime.join(file));
        }
        for path in [
            installed.join("workers.json"),
            installed.join("one-shot-claims"),
            skills.join("orchestrate-harnesses/config.yml"),
            skills.join("orchestrate-harnesses/workers.yml"),
            default_config.join("operator.json"),
            default_config.join("workers.yml"),
        ] {
            policy.jobs.add(path);
        }
        policy.exceptions.add(default_config.join("exceptions.yml"));
        policy.exceptions.add(installed.join("exception-claims"));
        for root in ["XDG_STATE_HOME", "AGENT_WORKBENCH_STATE_HOME"]
            .into_iter()
            .filter_map(env_path)
            .filter(|path| path.is_absolute())
        {
            policy
                .exceptions
                .add(root.join("agent-workbench/exception-claims"));
        }
        if let Some(config) = custom_config {
            policy.exceptions.add(config.join("exceptions.yml"));
            policy.config.add(config.join("share.json"));
            if Some(home) == real_home.as_deref() {
                policy.jobs.add(config.join("workers.yml"));
            }
        }
        let installed_workers = installed.join("workers.json");
        let workers = workers.unwrap_or(&installed_workers);
        policy.jobs.add(workers.to_path_buf());
        let personal = fs::read(workers)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
            .and_then(|value| {
                value
                    .get("personalPolicyPaths")?
                    .as_array()?
                    .iter()
                    .map(|value| {
                        value
                            .as_str()
                            .map(PathBuf::from)
                            .filter(|path| path.is_absolute())
                    })
                    .collect::<Option<Vec<_>>>()
            });
        let roots: Vec<_> = if let Some(personal) = personal {
            let mut roots = Vec::new();
            for file in personal {
                if let (Some(name), Some(parent)) = (
                    file.file_name().and_then(|name| name.to_str()),
                    file.parent(),
                ) {
                    if PERSONAL_NAMES.contains(&name) {
                        roots.push(parent.to_path_buf());
                    }
                }
                policy.jobs.add(file);
            }
            roots
        } else {
            fs::read_dir(skills)
                .into_iter()
                .flatten()
                .flatten()
                .filter_map(|entry| {
                    let kind = entry.file_type().ok()?;
                    (kind.is_dir() || kind.is_symlink()).then(|| entry.path())
                })
                .collect()
        };
        for root in roots {
            for name in PERSONAL_NAMES {
                policy.jobs.add(root.join(name));
            }
        }
        policy
    }

    pub(super) fn inspect(
        &self,
        name: &str,
        args: &[Word],
        redirects: &[Redirect],
        cwd: &Path,
        findings: &mut Vec<Finding>,
    ) {
        let writes = |matcher: &Group| {
            redirects.iter().any(|redirect| {
                matches!(
                    redirect.op.as_str(),
                    ">" | ">>" | ">&" | ">|" | "&>" | "&>>" | "<>"
                ) && matcher.matches(&redirect.target.text, cwd, false)
            }) || writes_operand(matcher, name, args, cwd)
        };
        for (group, finding) in [
            (&self.exceptions, EXCEPTIONS),
            (&self.jobs, JOBS),
            (&self.config, CONFIG),
        ] {
            if writes(group) {
                findings.push(finding);
                break;
            }
        }
    }
}

fn writes_operand(matcher: &Group, name: &str, args: &[Word], cwd: &Path) -> bool {
    let argv: Vec<_> = args.iter().map(|word| word.text.as_str()).collect();
    if matches!(name, "cp" | "install" | "ln" | "copy-item") {
        let target_flag = argv.iter().enumerate().find_map(|(index, arg)| {
            let (flag, inline) = option(arg);
            matches!(flag, "-t" | "--target-directory" | "-destination")
                .then(|| inline.or_else(|| argv.get(index + 1).copied()))
                .flatten()
        });
        let Some(target) = target_flag.or_else(|| argv.last().copied()) else {
            return false;
        };
        if !matcher.matches(target, cwd, true) {
            return false;
        }
        if name == "cp" {
            if let [source, directory] = &argv[..] {
                if [source, directory].iter().all(|word| {
                    !word.starts_with('-')
                        && !word.contains(['*', '?', '[', ']', '{', '}', '$', '`', '%', '\n', '\r'])
                }) {
                    let source = cwd.join(expand_home(source));
                    let directory = cwd.join(expand_home(directory));
                    if source.is_file() && directory.is_dir() {
                        if let Some(file) = source.file_name() {
                            return matcher.matches(
                                &directory.join(file).to_string_lossy(),
                                cwd,
                                true,
                            );
                        }
                    }
                }
            }
        }
        return true;
    }
    if name == "dd" {
        return argv
            .iter()
            .filter_map(|arg| arg.strip_prefix("of="))
            .any(|file| matcher.matches(file, cwd, false));
    }
    let ancestor = matches!(
        name,
        "mv" | "rm" | "rmdir" | "move-item" | "remove-item" | "rename-item"
    );
    let mutation = ancestor
        || matches!(
            name,
            "chmod"
                | "chown"
                | "chgrp"
                | "mkdir"
                | "tee"
                | "touch"
                | "truncate"
                | "unlink"
                | "add-content"
                | "clear-content"
                | "new-item"
                | "out-file"
                | "set-acl"
                | "set-content"
        );
    if name == "sed" {
        let options_end = argv
            .iter()
            .position(|arg| *arg == "--")
            .unwrap_or(argv.len());
        let options = &argv[..options_end];
        if !options
            .iter()
            .any(|arg| arg.starts_with("-i") || arg.starts_with("--in-place"))
        {
            return false;
        }
        let mut explicit_script = false;
        let mut paths = Vec::new();
        let mut options = options.iter().copied();
        while let Some(arg) = options.next() {
            if matches!(arg, "-e" | "--expression" | "-f" | "--file") {
                explicit_script = true;
                options.next();
            } else if arg.starts_with("-e")
                || arg.starts_with("-f")
                || arg.starts_with("--expression=")
                || arg.starts_with("--file=")
            {
                explicit_script = true;
            } else if !arg.starts_with('-') {
                paths.push(arg);
            }
        }
        paths.extend(argv.iter().copied().skip(options_end + 1));
        return paths
            .into_iter()
            .skip(usize::from(!explicit_script))
            .any(|file| matcher.matches(file, cwd, false));
    }
    if !mutation {
        return false;
    }
    if matches!(name, "chmod" | "chown" | "chgrp")
        && !argv.iter().any(|arg| arg.starts_with("--reference="))
    {
        return argv
            .iter()
            .copied()
            .filter(|arg| !arg.starts_with('-'))
            .skip(1)
            .any(|file| matcher.matches(file, cwd, ancestor));
    }
    argv.iter()
        .copied()
        .filter(|arg| !arg.starts_with('-'))
        .any(|file| matcher.matches(file, cwd, ancestor))
}
