use policy::builtins::{protected_branch, Check};
use std::collections::HashMap;
use std::ffi::OsString;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

use super::{expand_home, operator::option, Observation, Word};

const BRANCH: Observation = (
    Check::ProtectedBranchAdvisory,
    "Prefer a task branch based on origin/main.",
);
const RESET: Observation = (
    Check::ProtectedBranchReset,
    "This Git operation could discard work or rewrite protected history.",
);
const PUSH: Observation = (
    Check::ProtectedBranchPush,
    "Push changes to a task branch and use the repository's merge process.",
);
const FORCE: Observation = (
    Check::ForcePush,
    "Remote history rewrites require the repository's authorization path.",
);
const CONTEXT: Observation = (
    Check::PolicyError,
    "Could not determine Git's repository or branch after an earlier shell command.",
);

const CONFIG: u8 = 1;
const REFS: u8 = 2;
const UPSTREAM: u8 = 4;
const TRACKING: u8 = 8;

pub(super) fn context_variable(key: &str) -> bool {
    matches!(
        key,
        "HOME"
            | "USERPROFILE"
            | "XDG_CONFIG_HOME"
            | "GIT_DIR"
            | "GIT_WORK_TREE"
            | "GIT_COMMON_DIR"
            | "GIT_NAMESPACE"
            | "GIT_CEILING_DIRECTORIES"
            | "GIT_DISCOVERY_ACROSS_FILESYSTEM"
            | "GIT_CONFIG_SYSTEM"
            | "GIT_CONFIG_GLOBAL"
            | "GIT_CONFIG_NOSYSTEM"
            | "GIT_CONFIG_COUNT"
            | "GIT_CONFIG_PARAMETERS"
    ) || ["GIT_CONFIG_KEY_", "GIT_CONFIG_VALUE_"]
        .iter()
        .any(|prefix| {
            key.strip_prefix(*prefix).is_some_and(|suffix| {
                !suffix.is_empty() && suffix.bytes().all(|byte| byte.is_ascii_digit())
            })
        })
}

fn executable(directory: &Path) -> Option<PathBuf> {
    let cwd = std::env::current_dir().ok()?.canonicalize().ok()?;
    let repository = directory.canonicalize().ok()?;
    for entry in std::env::split_paths(&std::env::var_os("PATH")?) {
        if !entry.is_absolute() {
            continue;
        }
        let Ok(entry) = entry.canonicalize() else {
            continue;
        };
        if entry.starts_with(&repository) || entry == cwd {
            continue;
        }
        let git = entry.join(if cfg!(windows) { "git.exe" } else { "git" });
        let Ok(git) = git.canonicalize() else {
            continue;
        };
        if git.is_file() && !git.starts_with(&repository) {
            return Some(git);
        }
    }
    None
}

struct Git {
    directory: PathBuf,
    executable: PathBuf,
    options: Vec<String>,
    environment: Vec<(OsString, OsString)>,
}

impl Git {
    fn read(&self, args: &[&str]) -> Option<Output> {
        let mut child = Command::new(&self.executable)
            .current_dir(&self.directory)
            .env_clear()
            .envs(self.environment.iter().map(|(key, value)| (key, value)))
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(Stdio::piped())
            .args(&self.options)
            .args(args)
            .spawn()
            .ok()?;
        let stdout = child.stdout.take()?;
        // Read concurrently so an extensive ref list cannot fill the pipe
        // before Git exits. An incomplete metadata response is unusable.
        const MAX_OUTPUT: u64 = 2 * 1024 * 1024;
        let reader = std::thread::spawn(move || {
            let mut bytes = Vec::new();
            stdout.take(MAX_OUTPUT + 1).read_to_end(&mut bytes).ok()?;
            (bytes.len() as u64 <= MAX_OUTPUT).then_some(bytes)
        });
        let deadline = Instant::now() + Duration::from_secs(2);
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(5))
                }
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
            }
        };
        Some(Output {
            status,
            stdout: reader.join().ok()??,
            stderr: Vec::new(),
        })
    }

    fn branch(&self) -> Option<String> {
        let result = self.read(&["symbolic-ref", "--quiet", "HEAD"])?;
        match result.status.code() {
            Some(1) => Some(String::new()),
            Some(0) => {
                let stdout = String::from_utf8(result.stdout).ok()?;
                let reference = stdout.trim_end();
                reference
                    .starts_with("refs/heads/")
                    .then(|| reference.to_owned())
            }
            _ => None,
        }
    }

    fn repository(&self) -> Option<PathBuf> {
        let result = self.read(&["rev-parse", "--path-format=absolute", "--git-common-dir"])?;
        if !result.status.success() {
            return None;
        }
        Path::new(
            String::from_utf8(result.stdout)
                .ok()?
                .trim_end_matches(['\r', '\n']),
        )
        .canonicalize()
        .ok()
    }

    // Git starts shell aliases at the current worktree's top level. The
    // common metadata directory may belong to a different worktree.
    fn worktree(&self) -> Option<PathBuf> {
        let output = self.read(&["rev-parse", "--show-toplevel"])?;
        if !output.status.success() {
            return None;
        }
        let text = String::from_utf8(output.stdout).ok()?;
        let root = Path::new(text.trim_end_matches(['\r', '\n']));
        root.is_absolute().then(|| root.to_path_buf())
    }

    fn config(&self) -> Option<Config> {
        let result = self.read(&["config", "--null", "--includes", "--get-regexp",
            "^(alias\\..*|branch\\..*\\.(remote|pushremote|merge)|remotes?\\..*|push\\.(default|autosetupremote)|includeif\\.onbranch:.*\\.path)$"])?;
        if !matches!(result.status.code(), Some(0 | 1)) {
            return None;
        }
        let mut config = Config::default();
        let stdout = String::from_utf8(result.stdout).ok()?;
        for entry in stdout.split('\0').filter(|entry| !entry.is_empty()) {
            let (key, value) = entry.split_once('\n').unwrap_or((entry, ""));
            config.0.entry(key.into()).or_default().push(value.into());
        }
        Some(config)
    }

    fn legacy_remote(&self, remote: &str) -> bool {
        if matches!(remote, "" | "." | "..") || remote.contains(['/', '\\']) {
            return false;
        }
        let paths = [format!("remotes/{remote}"), format!("branches/{remote}")];
        let Some(output) = self.read(&[
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            &paths[0],
            "--git-path",
            &paths[1],
        ]) else {
            return true;
        };
        let Ok(stdout) = String::from_utf8(output.stdout) else {
            return true;
        };
        !output.status.success()
            || stdout.lines().count() != 2
            || stdout
                .lines()
                .any(|path| Path::new(path).try_exists().unwrap_or(true))
    }

    fn local_ref(&self, source: &str) -> Option<Option<(String, String)>> {
        let mut candidates = vec![
            source.to_owned(),
            format!("refs/{source}"),
            format!("refs/tags/{source}"),
            format!("refs/heads/{source}"),
            format!("refs/remotes/{source}"),
            format!("refs/remotes/{source}/HEAD"),
        ];
        candidates.retain(|value| {
            value
                .strip_prefix("refs/")
                .is_some_and(|part| part.contains('/'))
        });
        let mut args = vec!["for-each-ref", "--format=%(refname)%00%(symref)", "--"];
        args.extend(candidates.iter().map(String::as_str));
        let output = self.read(&args)?;
        if !output.status.success() {
            return None;
        }
        let stdout = String::from_utf8(output.stdout).ok()?;
        let mut matches: Vec<_> = stdout
            .lines()
            .filter_map(|line| line.split_once('\0'))
            .filter(|(name, _)| candidates.iter().any(|candidate| candidate == *name))
            .collect();
        let direct = format!("refs/{source}");
        let strong = |name: &str| {
            name == source
                || name == direct
                || name.starts_with("refs/heads/")
                || name.starts_with("refs/tags/")
        };
        if matches.iter().any(|(name, _)| strong(name)) {
            matches.retain(|(name, _)| strong(name));
        }
        match &matches[..] {
            [] => Some(None),
            [(name, symbolic)] => Some(Some(((*name).to_owned(), (*symbolic).to_owned()))),
            _ => None,
        }
    }
}

#[derive(Default)]
struct Config(HashMap<String, Vec<String>>);

impl Config {
    fn values(&self, key: &str) -> &[String] {
        self.0.get(key).map_or(&[], Vec::as_slice)
    }

    fn value(&self, key: &str) -> Option<&str> {
        self.values(key).last().map(String::as_str)
    }

    fn remote(&self, repository: Option<&str>, branch: &str) -> String {
        let mut remotes: Vec<_> = self
            .0
            .keys()
            .filter_map(|key| {
                key.strip_prefix("remote.")?
                    .rsplit_once('.')
                    .map(|(remote, _)| remote)
            })
            .collect();
        remotes.sort_unstable();
        remotes.dedup();
        repository
            .or_else(|| self.value(&branch_key(branch, "pushremote")))
            .or_else(|| self.value("remote.pushdefault"))
            .or_else(|| self.value(&branch_key(branch, "remote")))
            .or_else(|| {
                if let [remote] = remotes.as_slice() {
                    Some(*remote)
                } else {
                    None
                }
            })
            .unwrap_or("origin")
            .to_owned()
    }
}

fn branch_key(branch: &str, key: &str) -> String {
    format!(
        "branch.{}.{key}",
        branch.strip_prefix("refs/heads/").unwrap_or(branch)
    )
}

fn boolean_true(value: &str) -> bool {
    matches!(
        value.to_ascii_lowercase().as_str(),
        "true" | "yes" | "on" | "1"
    )
}

fn destination(target: &str) -> Result<(), Observation> {
    if target.is_empty()
        || protected_branch(target.strip_prefix("heads/").unwrap_or(target))
        || matches!(target, "HEAD" | "@")
        || target.contains(|c: char| c.is_whitespace() || "$`*?[]{}^~\\:".contains(c))
    {
        Err(PUSH)
    } else {
        Ok(())
    }
}

fn refspec(value: &str) -> Result<(), Observation> {
    if value.starts_with('+') {
        return Err(FORCE);
    }
    if value.starts_with('^') {
        return Err(PUSH);
    }
    destination(value.split_once(':').map_or(value, |(_, target)| target))
}

fn mapping(pattern: &str, source: &str, target: &str) -> Option<String> {
    let Some((prefix, suffix)) = pattern.split_once('*') else {
        return (pattern == source).then(|| target.to_owned());
    };
    let name = source.strip_prefix(prefix)?.strip_suffix(suffix)?;
    Some(target.replacen('*', name, 1))
}

fn configured_mapping(specs: &[String], source: &str) -> Option<(bool, String)> {
    let positives: Vec<_> = specs
        .iter()
        .filter(|spec| !spec.starts_with('^'))
        .map(|spec| {
            let (forced, value) = spec
                .strip_prefix('+')
                .map_or((false, spec.as_str()), |value| (true, value));
            let (pattern, target) = value
                .split_once(':')
                .map_or((value, None), |(pattern, target)| (pattern, Some(target)));
            (
                forced,
                if pattern == "@" { "HEAD" } else { pattern },
                target,
            )
        })
        .collect();
    let mut negatives = specs.iter().filter_map(|spec| spec.strip_prefix('^'));
    if negatives.any(|excluded| {
        positives.iter().any(|(_, pattern, target)| {
            let reversed = if *pattern == "" && *target == Some("") {
                Some(source.to_owned())
            } else {
                let destination_pattern = target
                    .filter(|dest| !dest.is_empty() && pattern.contains('*'))
                    .unwrap_or(pattern);
                mapping(destination_pattern, source, pattern)
            };
            reversed.is_some_and(|reversed| mapping(excluded, &reversed, excluded).is_some())
        })
    }) {
        return None;
    }
    positives.into_iter().find_map(|(forced, pattern, target)| {
        mapping(pattern, source, target?).map(|target| (forced, target))
    })
}

fn unmapped(
    name: &str,
    matched: Option<(String, String)>,
    current: &str,
) -> Result<(), Observation> {
    match matched {
        None if matches!(name, "HEAD" | "@") => destination(current),
        Some((reference, symbolic)) if symbolic.is_empty() => destination(&reference),
        Some((_, symbolic)) if symbolic.starts_with("refs/heads/") => destination(&symbolic),
        _ => Err(PUSH),
    }
}

struct Push<'a> {
    repository: Option<&'a str>,
    sources: Vec<&'a str>,
    explicit: bool,
    set_upstream: bool,
}

fn push_arguments(args: &[Word]) -> Result<Push<'_>, Observation> {
    let mut index = 0;
    let mut options = true;
    let mut operands = Vec::new();
    let mut repo_option = None;
    let mut deleting = false;
    let mut tags = false;
    let mut set_upstream = false;
    while index < args.len() {
        let word = &args[index];
        let arg = word.text.as_str();
        index += 1;
        if options && arg == "--" {
            options = false;
        } else if !options || arg == "-" || !arg.starts_with('-') {
            if word.dynamic {
                return Err(PUSH);
            }
            operands.push(arg);
        } else if arg.starts_with("--") {
            let (name, inline) = option(arg);
            match name {
                "--force" | "--force-with-lease" | "--force-if-includes" | "--mirror" => {
                    return Err(FORCE)
                }
                "--all" | "--branches" | "--prune" => return Err(PUSH),
                "--recurse-submodules" => {
                    let mode = match inline {
                        Some(value) => value,
                        None => {
                            let value = &args.get(index).ok_or(PUSH)?.text;
                            index += 1;
                            value
                        }
                    };
                    if !matches!(mode, "check" | "no") {
                        return Err(PUSH);
                    }
                }
                "--repo" | "--receive-pack" | "--exec" | "--push-option" => {
                    let value = match inline {
                        Some(value) => value,
                        None => {
                            let word = args.get(index).ok_or(PUSH)?;
                            index += 1;
                            if word.dynamic && name == "--repo" {
                                return Err(PUSH);
                            }
                            &word.text
                        }
                    };
                    if name == "--repo" {
                        if word.dynamic || value.is_empty() {
                            return Err(PUSH);
                        }
                        repo_option = Some(value);
                    }
                }
                "--delete" | "--no-delete" => deleting = name == "--delete",
                "--tags" | "--no-tags" => tags = name == "--tags",
                "--set-upstream" | "--no-set-upstream" => set_upstream = name == "--set-upstream",
                "--atomic"
                | "--no-atomic"
                | "--dry-run"
                | "--no-dry-run"
                | "--follow-tags"
                | "--no-follow-tags"
                | "--ipv4"
                | "--ipv6"
                | "--no-verify"
                | "--verify"
                | "--porcelain"
                | "--no-porcelain"
                | "--progress"
                | "--no-progress"
                | "--quiet"
                | "--verbose"
                | "--signed"
                | "--no-signed"
                | "--thin"
                | "--no-thin"
                | "--no-all"
                | "--no-branches"
                | "--no-prune"
                | "--no-force"
                | "--no-force-with-lease"
                | "--no-force-if-includes"
                | "--no-mirror" => {}
                _ => return Err(PUSH),
            }
        } else {
            let (switches, push_option) = arg[1..]
                .split_once('o')
                .map_or((&arg[1..], None), |(a, b)| (a, Some(b)));
            if switches.contains('f') {
                return Err(FORCE);
            }
            if !switches.bytes().all(|flag| b"nquvd46".contains(&flag)) {
                return Err(PUSH);
            }
            deleting |= switches.contains('d');
            set_upstream |= switches.contains('u');
            if push_option == Some("") {
                args.get(index).ok_or(PUSH)?;
                index += 1;
            }
        }
    }
    let (repository, refs) = operands
        .split_first()
        .map_or((repo_option, &[][..]), |(repo, refs)| (Some(*repo), refs));
    if repo_option.is_some() && !operands.is_empty() && refs.is_empty() {
        return Err(PUSH);
    }
    let mut sources = Vec::new();
    let mut remaining = refs.iter();
    while let Some(reference) = remaining.next() {
        if *reference == "tag" {
            destination(&format!("refs/tags/{}", remaining.next().ok_or(PUSH)?))?;
        } else if deleting {
            destination(reference)?;
        } else if reference.contains(':') || reference.starts_with('+') {
            refspec(reference)?;
        } else {
            sources.push(*reference);
        }
    }
    let explicit = sources.is_empty() && (!refs.is_empty() || tags);
    Ok(Push {
        repository,
        sources,
        explicit,
        set_upstream,
    })
}

fn push(
    args: &[Word],
    git: Option<&Git>,
    config: Option<&Config>,
    metadata: u8,
) -> Result<u8, Observation> {
    let push = push_arguments(args)?;
    let (git, config) = git.zip(config).ok_or(PUSH)?;
    let refs_changed = metadata & (REFS | TRACKING) != 0;
    let fully_specified = push.repository.is_some() && push.explicit;
    if metadata & CONFIG != 0 || (metadata & UPSTREAM != 0 && !fully_specified) {
        return Err(PUSH);
    }
    let current = if refs_changed { None } else { git.branch() };
    if current.is_none()
        && !(refs_changed
            && fully_specified
            && !config
                .0
                .keys()
                .any(|key| key.starts_with("includeif.onbranch:")))
    {
        return Err(PUSH);
    }
    let current = current.as_deref().unwrap_or_default();
    let remote = config.remote(push.repository, current);
    let remote_key = format!("remote.{remote}");
    if config.values(&format!("{remote_key}.url")).is_empty()
        && config.values(&format!("{remote_key}.pushurl")).is_empty()
        && git.legacy_remote(&remote)
    {
        return Err(PUSH);
    }
    if config
        .value(&format!("{remote_key}.mirror"))
        .is_some_and(|value| {
            !matches!(
                value.to_ascii_lowercase().as_str(),
                "false" | "no" | "off" | "0"
            )
        })
    {
        return Err(FORCE);
    }
    let autosetup = config
        .value("push.autosetupremote")
        .is_some_and(boolean_true);
    let change = if push.set_upstream || autosetup {
        UPSTREAM
    } else {
        0
    };
    if push.explicit {
        return Ok(change);
    }
    let mappings = config.values(&format!("{remote_key}.push"));
    let mode = config.value("push.default").unwrap_or("simple");
    let upstream = matches!(mode, "upstream" | "tracking");
    if push.sources.is_empty() {
        if !mappings.is_empty() {
            for spec in mappings {
                if spec.contains([':', '*']) || spec.starts_with(['+', '^']) {
                    refspec(spec)?;
                } else {
                    let name = if spec == "@" { "HEAD" } else { spec };
                    unmapped(name, git.local_ref(name).ok_or(PUSH)?, current)?;
                }
            }
        } else if current.is_empty()
            || !matches!(mode, "simple" | "current" | "upstream" | "tracking")
        {
            return Err(PUSH);
        } else if upstream {
            match config.values(&branch_key(current, "merge")) {
                [reference] => destination(reference)?,
                [] if autosetup => destination(current)?,
                _ => return Err(PUSH),
            }
        } else {
            destination(current)?;
        }
        return Ok(change);
    }
    for source in push.sources {
        let mut matched = git.local_ref(source).ok_or(PUSH)?;
        if let Some((reference, _)) = &matched {
            if let Some((forced, target)) = configured_mapping(mappings, reference) {
                if forced {
                    return Err(FORCE);
                }
                destination(&target)?;
                continue;
            }
            let branch = if reference == "refs/heads/HEAD" {
                current
            } else {
                reference
            };
            if upstream
                && branch.starts_with("refs/heads/")
                && config.value(&branch_key(branch, "remote")).is_some()
            {
                if let [reference] = config.values(&branch_key(branch, "merge")) {
                    destination(reference)?;
                    continue;
                }
            }
        }
        if source == "@" && matched.is_none() {
            matched = git.local_ref("HEAD").ok_or(PUSH)?;
        }
        unmapped(source, matched, current)?;
    }
    Ok(change)
}

pub(super) struct State {
    changes: HashMap<Option<PathBuf>, u8>,
    aliases: bool,
}

struct Invocation<'a> {
    args: &'a [Word],
    git: Option<Git>,
}

fn invocation<'a>(
    words: &'a [Word],
    mut directory: Option<PathBuf>,
    assignments: &[&Word],
    uncertain: bool,
) -> Invocation<'a> {
    let mut index = 1;
    let mut options = Vec::new();
    let mut trustworthy = !uncertain;
    while let Some(word) = words.get(index) {
        let (flag, inline) = option(&word.text);
        match flag {
            "-C" => {
                index += 1;
                if let Some(next) = words.get(index) {
                    if !next.text.is_empty() {
                        directory = super::directory_from(directory.as_deref(), next);
                    }
                }
            }
            "-c" | "--git-dir" | "--work-tree" | "--namespace" | "--config-env" => {
                if let Some(value) = inline {
                    options.push(format!("{flag}={value}"));
                } else {
                    index += 1;
                    if let Some(value) = words.get(index) {
                        trustworthy &= !value.dynamic;
                        options.push(flag.to_owned());
                        options.push(value.text.clone());
                    }
                }
                trustworthy &= !word.dynamic;
            }
            "--bare" => options.push("--bare".into()),
            "--no-pager"
            | "--paginate"
            | "--no-replace-objects"
            | "--literal-pathspecs"
            | "--glob-pathspecs"
            | "--noglob-pathspecs"
            | "--icase-pathspecs"
            | "-p"
            | "-P" => {}
            flag if flag.starts_with("--") => trustworthy = false,
            _ => break,
        }
        index += 1;
    }
    let args = words.get(index..).unwrap_or_default();
    let git = directory
        .filter(|_| trustworthy && !args.is_empty())
        .and_then(|directory| {
            let binary = executable(&directory)?;
            let mut environment: HashMap<_, _> = std::env::vars_os()
                .filter(|(key, _)| {
                    key.to_str().is_some_and(|key| {
                        context_variable(key)
                            || matches!(key, "SystemRoot" | "SYSTEMROOT" | "HOMEDRIVE" | "HOMEPATH")
                    })
                })
                .collect();
            for word in assignments {
                let Some((name, value)) = word.text.split_once('=') else {
                    continue;
                };
                if context_variable(name) {
                    if word.dynamic {
                        return None;
                    }
                    environment.insert(name.into(), expand_home(value).into_os_string());
                }
            }
            // Substitute arbitrary config-env values through inert names. Never
            // give a proposed command control over Git's process environment.
            let mut index = 0;
            while index < options.len() {
                let global = &options[index];
                let inline = global.strip_prefix("--config-env=");
                if global == "--config-env" || inline.is_some() {
                    let separate = inline.is_none();
                    index += usize::from(separate);
                    let setting = if separate {
                        options.get(index)?.as_str()
                    } else {
                        inline?
                    };
                    let (config_key, key) = setting.split_once('=')?;
                    let local = assignments.iter().rev().find(|word| {
                        word.text
                            .split_once('=')
                            .is_some_and(|(name, _)| name == key)
                    });
                    let value = if let Some(word) = local {
                        if word.dynamic {
                            return None;
                        }
                        word.text.split_once('=')?.1.into()
                    } else {
                        std::env::var_os(key)?
                    };
                    let safe_name = format!("AWB_HOOK_GIT_CONFIG_{index}");
                    environment.insert(safe_name.clone().into(), value);
                    options[index] = if separate {
                        format!("{config_key}={safe_name}")
                    } else {
                        format!("--config-env={config_key}={safe_name}")
                    };
                }
                index += 1;
            }
            Some(Git {
                directory,
                executable: binary,
                options,
                environment: environment.into_iter().collect(),
            })
        });
    Invocation { args, git }
}

pub(super) fn mutates(words: &[Word]) -> bool {
    let call = invocation(words, None, &[], false);
    matches!(
        call.args.first().map(|word| word.text.as_str()),
        Some(
            "commit"
                | "push"
                | "fetch"
                | "tag"
                | "merge"
                | "rebase"
                | "reset"
                | "checkout"
                | "switch"
                | "stash"
                | "add"
        )
    )
}

fn config_read(args: &[&str]) -> bool {
    args.iter().any(|arg| {
        matches!(
            *arg,
            "--get" | "--get-all" | "--get-regexp" | "--get-urlmatch" | "--list" | "-l"
        )
    }) || matches!(args.first().copied(), Some("get" | "list"))
}

fn metadata_change(operation: &str, args: &[&str], resets: bool) -> u8 {
    let first = args.first().copied().unwrap_or("");
    match operation {
        "config" if !config_read(args) => CONFIG,
        "remote"
            if matches!(
                first,
                "add" | "remove" | "rm" | "rename" | "set-url" | "set-branches"
            ) =>
        {
            CONFIG
        }
        "init" | "clone" => CONFIG,
        "branch"
            if args.iter().any(|arg| {
                matches!(
                    option(arg).0,
                    "-u" | "--set-upstream-to" | "--unset-upstream"
                )
            }) =>
        {
            UPSTREAM
        }
        "branch"
            if args.iter().any(|arg| {
                matches!(
                    *arg,
                    "-m" | "-M" | "-c" | "-C" | "-d" | "-D" | "--move" | "--copy" | "--delete"
                )
            }) =>
        {
            REFS | UPSTREAM
        }
        "fetch" if args.contains(&"--set-upstream") => REFS | UPSTREAM,
        "switch" | "rebase" | "am" | "update-ref" | "fetch" | "pull" => REFS,
        "checkout" if !args.contains(&"--") || args.last() == Some(&"--") => REFS,
        "worktree" if matches!(first, "add" | "move" | "remove" | "repair") => REFS,
        "symbolic-ref"
            if args.contains(&"-d")
                || args.contains(&"--delete")
                || (args.contains(&"HEAD") && args.iter().any(|arg| arg.starts_with("refs/"))) =>
        {
            REFS
        }
        _ if resets => REFS,
        _ => 0,
    }
}

fn fetch_only_tracking(args: &[&str], config: &Config) -> bool {
    let [remote] = args else { return false };
    if remote.starts_with(['_', '-'])
        || !remote
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
    {
        return false;
    }
    let mapping = format!("refs/heads/*:refs/remotes/{remote}/*");
    !config
        .0
        .contains_key(&format!("remotes.{}", remote.to_ascii_lowercase()))
        && config
            .values(&format!("remote.{remote}.url"))
            .iter()
            .any(|url| !url.is_empty())
        && matches!(config.values(&format!("remote.{remote}.fetch")), [spec] if spec.trim_start_matches('+') == mapping)
}

fn force_branch(args: &[&str], flags: &[&str]) -> bool {
    args.iter().enumerate().any(|(index, arg)| {
        let (flag, inline) = option(arg);
        (flags.contains(&flag)
            && inline
                .or_else(|| args.get(index + 1).copied())
                .is_some_and(protected_branch))
            || flags
                .iter()
                .filter(|flag| flag.len() == 2)
                .any(|short| arg.strip_prefix(*short).is_some_and(protected_branch))
    })
}

impl State {
    pub(super) fn new(aliases: bool) -> Self {
        Self {
            changes: HashMap::new(),
            aliases,
        }
    }

    pub(super) fn inspect(
        &mut self,
        words: &[Word],
        directory: Option<PathBuf>,
        assignments: &[&Word],
        uncertain: bool,
        findings: &mut Vec<Observation>,
    ) -> Option<(String, Option<PathBuf>)> {
        let Invocation { args, git } = invocation(words, directory, assignments, uncertain);
        let (operation, rest) = args.split_first()?;
        self.operation(
            &operation.text,
            rest,
            git.as_ref(),
            uncertain,
            findings,
            self.aliases,
        )
    }

    fn operation(
        &mut self,
        operation: &str,
        words: &[Word],
        git: Option<&Git>,
        uncertain: bool,
        findings: &mut Vec<Observation>,
        aliases: bool,
    ) -> Option<(String, Option<PathBuf>)> {
        let args: Vec<_> = words.iter().map(|word| word.text.as_str()).collect();
        let resets = operation == "reset" && (!args.contains(&"--") || args.last() == Some(&"--"));
        let writing = matches!(
            operation,
            "commit" | "merge" | "rebase" | "cherry-pick" | "revert" | "am"
        );
        let mut change = metadata_change(operation, &args, resets);
        let needs_metadata = writing || change != 0 || operation == "push";
        let repository = if needs_metadata {
            git.and_then(Git::repository)
        } else {
            None
        };
        let metadata = match &repository {
            Some(path) => {
                self.changes.get(&None).copied().unwrap_or(0)
                    | self.changes.get(&Some(path.clone())).copied().unwrap_or(0)
            }
            None => self
                .changes
                .values()
                .fold(0, |combined, value| combined | value),
        };
        let branch = |ignore_tracking| {
            let flags = CONFIG | REFS | if ignore_tracking { 0 } else { TRACKING };
            if metadata & flags == 0 {
                git.and_then(Git::branch)
            } else {
                None
            }
        };
        if operation == "fetch"
            && metadata & (CONFIG | REFS) == 0
            && git
                .and_then(Git::config)
                .is_some_and(|config| fetch_only_tracking(&args, &config))
        {
            change = TRACKING;
        }
        if operation == "push" {
            let config = git.and_then(Git::config);
            match push(words, git, config.as_ref(), metadata) {
                Ok(upstream) => change |= upstream,
                Err(finding) => findings.push(finding),
            }
        }
        let shared_config = operation == "config"
            && args.iter().any(|arg| {
                matches!(option(arg).0, "--global" | "--system" | "--file") || arg.starts_with("-f")
            });
        if change != 0 {
            *self
                .changes
                .entry(if shared_config {
                    None
                } else {
                    repository.clone()
                })
                .or_default() |= change;
        }
        let mixed_head = args == ["--mixed", "HEAD"];
        if (resets
            && (args.contains(&"--hard")
                || branch(mixed_head).as_deref().is_none_or(protected_branch)))
            || (matches!(operation, "checkout" | "switch")
                && force_branch(&args, &["-B", "-C", "--force-create"]))
            || (operation == "worktree"
                && args.first() == Some(&"add")
                && force_branch(&args, &["-B"]))
        {
            findings.push(RESET);
        } else {
            if writing && (uncertain || metadata & (CONFIG | REFS | TRACKING) != 0) {
                findings.push(CONTEXT);
            }
            let switching = matches!(operation, "checkout" | "switch")
                && !args
                    .iter()
                    .any(|arg| matches!(*arg, "-b" | "-c" | "--create" | "--"));
            let worktree =
                operation == "worktree" && args.first() == Some(&"add") && !args.contains(&"-b");
            if ((switching || worktree) && args.last().is_some_and(|arg| protected_branch(arg)))
                || (writing && branch(false).as_deref().is_some_and(protected_branch))
            {
                findings.push(BRANCH);
            }
        }
        // Built-ins take precedence over aliases. Static aliases use Git's argv quoting,
        // and shell aliases are evaluated by the same parser without launching Git.
        if aliases
            && !needs_metadata
            && !matches!(
                operation,
                "status"
                    | "log"
                    | "diff"
                    | "show"
                    | "config"
                    | "remote"
                    | "branch"
                    | "rev-parse"
                    | "ls-files"
                    | "for-each-ref"
                    | "show-ref"
                    | "grep"
                    | "blame"
                    | "tag"
                    | "add"
                    | "restore"
                    | "clean"
                    | "worktree"
                    | "symbolic-ref"
            )
        {
            let config = git.and_then(Git::config)?;
            if let Some(alias) = config.value(&format!("alias.{operation}")) {
                if let Some(body) = alias.strip_prefix('!') {
                    let directory = git.and_then(Git::worktree);
                    *self.changes.entry(None).or_default() |= CONFIG | REFS | UPSTREAM;
                    return Some((body.to_owned(), directory));
                } else {
                    let parsed = super::parse::parse(alias, super::Dialect::Posix);
                    if !parsed.incomplete && parsed.statements.len() == 1 {
                        let mut argv = parsed
                            .statements
                            .into_iter()
                            .next()
                            .unwrap_or_default()
                            .words;
                        if !argv.is_empty() {
                            let operation = argv.remove(0).text;
                            argv.extend_from_slice(words);
                            return self
                                .operation(&operation, &argv, git, uncertain, findings, false);
                        }
                    }
                }
            }
        }
        None
    }
}
