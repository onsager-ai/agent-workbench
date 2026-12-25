//! Recognize admission-sensitive shell commands without evaluating shell expansions.

use super::{arg, executable, Finding, Word};
use crate::{resolve_links, ProtectedPaths};
use serde_json::Value;
use std::{fs, io, path::Path};

pub(crate) const ONE_SHOT_REASON: &str =
    "Use a standalone `agent-workbench ops run-once <job-id>` call in the foreground from an eligible T3 Worker for an unexpired job registered to this host and parent thread.";
pub(crate) const SHARE_COMMAND_REASON: &str =
    "Use one canonical standalone `awb share put|get` command with literal arguments.";

#[derive(Default)]
pub(crate) struct Commands {
    pub(crate) codex: crate::identity::codex::Command,
    pub(crate) one_shot: bool,
    pub(crate) share: bool,
    pub(crate) automation: bool,
    pub(crate) host_job: bool,
}

impl Commands {
    pub(super) fn observe(&mut self, words: &[Word], program: &str, args: &[Word]) {
        for (index, word) in words.iter().enumerate() {
            let launcher = executable(&word.text);
            let launcher = launcher
                .split_once('@')
                .map_or(launcher.as_str(), |(name, _)| name);
            if matches!(
                launcher,
                "agent-workbench" | "awb" | "awb.mjs" | "workbench.mjs" | "workbench.py"
            ) {
                let tail = &words[index + 1..];
                self.one_shot |= tail.iter().any(|word| is_job_operation(&word.text));
                self.share |= !matches!(launcher, "workbench.py")
                    && tail.windows(2).any(|pair| {
                        pair[0].text == "share" && matches!(pair[1].text.as_str(), "put" | "get")
                    });
            }
        }

        if matches!(arg(args, 0), "--help" | "--version") {
            return;
        }
        let mut options = args.iter().take_while(|word| word.text != "--");
        let persistent = match program {
            "crontab" => !options.any(|word| matches!(word.text.as_str(), "-l" | "-r" | "-T")),
            "at" | "batch" => {
                !options.any(|word| matches!(word.text.as_str(), "-l" | "-r" | "-d" | "-c" | "-V"))
            }
            "systemctl" => systemctl_starts(args),
            "systemd-run" => {
                self.host_job = true;
                true
            }
            "daemonize" | "setsid" => true,
            _ => false,
        };
        self.automation |= persistent;
    }

    pub(super) fn incomplete(&mut self, source: &str) {
        let mut tokens =
            source.split(|c: char| !c.is_ascii_alphanumeric() && !matches!(c, '-' | '.'));
        self.one_shot |= tokens.by_ref().any(|word| {
            matches!(
                word,
                "agent-workbench" | "awb" | "workbench.mjs" | "workbench.py" | "awb.mjs"
            )
        }) && tokens.any(is_job_operation);
    }
}

fn is_job_operation(word: &str) -> bool {
    matches!(word, "run-once" | "run-once-internal")
}

pub(crate) fn one_shot_id(source: &str) -> Option<&str> {
    let mut words = split_horizontal(source).filter(|word| !word.is_empty());
    if words.next()? != "agent-workbench" || words.next()? != "ops" || words.next()? != "run-once" {
        return None;
    }
    let id = words.next()?;
    (words.next().is_none()
        && id.len() <= 64
        && id.as_bytes()[0].is_ascii_lowercase()
        && id
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-'))
    .then_some(id)
}

fn split_horizontal(source: &str) -> impl Iterator<Item = &str> {
    source.split([' ', '\t'])
}

pub(crate) fn share_help(source: &str) -> bool {
    let mut words = split_horizontal(source).filter(|word| !word.is_empty());
    if !matches!(words.next(), Some("agent-workbench" | "awb")) {
        return false;
    }
    match (words.next(), words.next(), words.next(), words.next()) {
        (Some("share"), Some("put" | "get"), Some("--help"), None)
        | (Some("share"), None | Some("help" | "--help" | "-h"), None, None)
        | (Some("help"), Some("share"), None, None) => true,
        _ => false,
    }
}

pub(crate) enum Share<'a> {
    Put(&'a str),
    Get {
        source: &'a str,
        destination: Option<&'a str>,
    },
}

pub(crate) fn standalone_share(source: &str) -> Option<Share<'_>> {
    let mut source = source.trim_matches([' ', '\t']);
    let mut prefix = split_horizontal(source).filter(|word| !word.is_empty());
    if !matches!(prefix.next(), Some("awb" | "agent-workbench")) || prefix.next() != Some("share") {
        return None;
    }
    let mut words = Vec::new();
    while !source.is_empty() {
        let first = source.as_bytes()[0];
        let (word, rest) = if matches!(first, b'\'' | b'"') {
            let (word, rest) = source[1..].split_once(char::from(first))?;
            if word.contains(['\\', '\r', '\n', '\0'])
                || (first == b'"' && word.contains(['$', '`', '!']))
            {
                return None;
            }
            (word, rest)
        } else {
            let end = source.find([' ', '\t']).unwrap_or(source.len());
            let (word, rest) = source.split_at(end);
            let bare = word.strip_prefix('~').unwrap_or(word);
            let bare_chars = |byte: u8| byte.is_ascii_alphanumeric() || b"_./+@-".contains(&byte);
            if !bare
                .as_bytes()
                .first()
                .is_some_and(|byte| bare_chars(*byte))
                || !bare.bytes().all(|byte| bare_chars(byte) || byte == b'=')
            {
                return None;
            }
            (word, rest)
        };
        if !rest.is_empty() && !rest.starts_with([' ', '\t']) {
            return None;
        }
        words.push(word);
        source = rest.trim_start_matches([' ', '\t']);
    }
    match words.as_slice() {
        ["awb" | "agent-workbench", "share", "put", path] if !path.is_empty() => {
            Some(Share::Put(path))
        }
        ["awb" | "agent-workbench", "share", "get", source] if !source.is_empty() => {
            Some(Share::Get {
                source,
                destination: None,
            })
        }
        ["awb" | "agent-workbench", "share", "get", source, "--out", path]
            if !source.is_empty() && !path.is_empty() =>
        {
            Some(Share::Get {
                source,
                destination: Some(path),
            })
        }
        _ => None,
    }
}

pub(crate) fn share_paths(
    share: Share<'_>,
    home: &Path,
    cwd: &Path,
    paths: &ProtectedPaths,
) -> Vec<Finding> {
    const TILDE: Finding = (
        "manager-share-path",
        "advisory",
        "Use a literal absolute path or a path relative to the shell working directory.",
    );
    const STAGING: Finding = (
        "manager-share-path",
        "advisory",
        "Prefer the private share staging directory for transfers.",
    );
    const UNVERIFIED: Finding = (
        "share-safety",
        "block",
        "Could not verify the share source or destination.",
    );
    const OVERWRITE: Finding = (
        "share-safety",
        "block",
        "Share downloads cannot overwrite an existing path.",
    );
    let mut findings = Vec::new();
    let (source, destination) = match share {
        Share::Put(source) => (source, None),
        Share::Get {
            source,
            destination,
        } => (source, destination),
    };
    if source.starts_with('~') || destination.is_some_and(|path| path.starts_with('~')) {
        findings.push(TILDE);
    }
    let Ok(home) = fs::canonicalize(home) else {
        findings.push(UNVERIFIED);
        return findings;
    };
    let root = home.join(".local/share/agent-workbench/share");
    if matches!(share, Share::Put(_)) {
        let file = paths.path(source, cwd);
        let stat = metadata(&file, |path| fs::metadata(path));
        if paths.matches(3, source, cwd, false)
            || stat
                .as_ref()
                .ok()
                .and_then(Option::as_ref)
                .is_some_and(|stat| credential_alias(stat, paths))
        {
            findings.push((
                "share-safety",
                "block",
                "Share uploads cannot include credential files.",
            ));
        } else if stat.is_err() {
            findings.push(UNVERIFIED);
        } else {
            match resolve_links(&file) {
                Some(path) if !path.starts_with(root) => findings.push(STAGING),
                None => findings.push(UNVERIFIED),
                _ => {}
            }
        }
        return findings;
    }

    let file = if let Some(destination) = destination {
        paths.path(destination, cwd)
    } else {
        let id = source
            .split('?')
            .next()
            .unwrap_or_default()
            .rsplit('/')
            .next()
            .unwrap_or_default();
        if !uuid::Uuid::parse_str(id).is_ok_and(|value| {
            value.get_version_num() == 4
                && value.get_variant() == uuid::Variant::RFC4122
                && value.hyphenated().to_string() == id
        }) {
            findings.push(("manager-share-path", "advisory", ""));
            return findings;
        }
        let mut directory = home.clone();
        for part in [".local", "share", "agent-workbench", "share"] {
            directory.push(part);
            if !metadata(&directory, |path| fs::symlink_metadata(path))
                .is_ok_and(|entry| entry.is_none_or(|entry| entry.is_dir()))
            {
                findings.push(UNVERIFIED);
                return findings;
            }
        }
        root.join(id)
    };
    let Some(target) = destination.or_else(|| file.to_str()) else {
        findings.push(UNVERIFIED);
        return findings;
    };
    for (kind, rule, reason) in [
        (
            0,
            "exception-state",
            "Agent tools cannot change the AWB exception configuration or claims.",
        ),
        (
            1,
            "one-shot-state",
            "Share downloads cannot change the installed one-shot job policy or claims.",
        ),
        (
            2,
            "protected-config-write",
            "Share downloads cannot change trusted configuration.",
        ),
    ] {
        if paths.matches(kind, target, cwd, false) {
            findings.push((rule, "block", reason));
            return findings;
        }
    }
    match metadata(&file, |path| fs::symlink_metadata(path)) {
        Ok(Some(_)) => findings.push(OVERWRITE),
        Err(_) => findings.push(UNVERIFIED),
        Ok(None) if destination.is_some() => match resolve_links(&file) {
            Some(path) if !path.starts_with(root) => findings.push(STAGING),
            None => findings.push(UNVERIFIED),
            _ => {}
        },
        Ok(None) => {}
    }
    findings
}

fn metadata(
    path: &Path,
    read: impl FnOnce(&Path) -> io::Result<fs::Metadata>,
) -> io::Result<Option<fs::Metadata>> {
    match read(path) {
        Ok(entry) => Ok(Some(entry)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

#[cfg(unix)]
fn credential_alias(stat: &fs::Metadata, paths: &ProtectedPaths) -> bool {
    use std::os::unix::fs::MetadataExt;
    paths
        .secrets
        .iter()
        .filter_map(|path| fs::metadata(path).ok())
        .any(|entry| (entry.dev(), entry.ino()) == (stat.dev(), stat.ino()))
}

#[cfg(not(unix))]
fn credential_alias(_: &fs::Metadata, _: &ProtectedPaths) -> bool {
    false
}

pub(crate) fn has_host_job(bundle: &Value) -> bool {
    let Some(jobs) = bundle["base"]["policy"]["one_shot_jobs"].as_array() else {
        return false;
    };
    short_host().is_some_and(|host| {
        jobs.iter()
            .any(|job| job["host"].as_str() == Some(host.as_str()))
    })
}

fn short_host() -> Option<String> {
    #[cfg(unix)]
    let hostname = {
        let mut buffer = [0u8; 256];
        // gethostname writes at most the supplied buffer length.
        if unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len()) } != 0 {
            return None;
        }
        let end = buffer.iter().position(|&byte| byte == 0)?;
        String::from_utf8(buffer[..end].to_vec()).ok()?
    };
    #[cfg(not(unix))]
    let hostname = std::env::var("COMPUTERNAME").ok()?;
    let host = hostname.split('.').next()?;
    (!host.is_empty()).then(|| host.to_owned())
}

const SYSTEMCTL_VALUES: &[&str] = &[
    "--boot-loader-entry",
    "--boot-loader-menu",
    "--capsule",
    "--check-inhibitors",
    "--drop-in",
    "--host",
    "--image",
    "--image-policy",
    "--job-mode",
    "--kill-subgroup",
    "--kill-value",
    "--kill-who",
    "--kill-whom",
    "--legend",
    "--lines",
    "--machine",
    "--message",
    "--output",
    "--preset-mode",
    "--property",
    "--reboot-argument",
    "--root",
    "--signal",
    "--state",
    "--timestamp",
    "--type",
    "--what",
    "--when",
];
const SYSTEMCTL_SWITCHES: &[&str] = &[
    "--after",
    "--all",
    "--before",
    "--dry-run",
    "--fail",
    "--failed",
    "--firmware-setup",
    "--force",
    "--full",
    "--global",
    "--help",
    "--ignore-dependencies",
    "--ignore-inhibitors",
    "--irreversible",
    "--marked",
    "--mkdir",
    "--no-ask-password",
    "--no-block",
    "--no-legend",
    "--no-pager",
    "--no-reload",
    "--no-wall",
    "--no-warn",
    "--now",
    "--plain",
    "--quiet",
    "--read-only",
    "--recursive",
    "--reverse",
    "--runtime",
    "--show-transaction",
    "--show-types",
    "--stdin",
    "--system",
    "--user",
    "--value",
    "--verbose",
    "--version",
    "--wait",
    "--with-dependencies",
];

fn persistent_verb(word: &str) -> bool {
    matches!(
        word,
        "enable"
            | "reenable"
            | "start"
            | "restart"
            | "reload-or-restart"
            | "try-restart"
            | "try-reload-or-restart"
            | "reload-or-try-restart"
            | "force-reload"
            | "condrestart"
            | "daemon-reload"
    )
}

fn systemctl_starts(args: &[Word]) -> bool {
    // Unknown and ambiguous options may either consume a value or leave it as the verb.
    let mut next = false;
    let mut after_value = false;
    for (index, word) in args.iter().enumerate().rev() {
        let option = word.text.as_str();
        let starts = if option == "--" {
            persistent_verb(arg(args, index + 1))
        } else if option.starts_with("--") {
            if SYSTEMCTL_VALUES.contains(&option) {
                after_value
            } else if option.contains('=') || SYSTEMCTL_SWITCHES.contains(&option) {
                next
            } else {
                let value = SYSTEMCTL_VALUES
                    .iter()
                    .any(|candidate| candidate.starts_with(option));
                let switch = SYSTEMCTL_SWITCHES
                    .iter()
                    .any(|candidate| candidate.starts_with(option));
                match (value, switch) {
                    (true, false) => after_value,
                    (false, true) => next,
                    _ => next || after_value,
                }
            }
        } else if let Some(flags) = option.strip_prefix('-').filter(|flags| !flags.is_empty()) {
            match flags.bytes().position(|byte| b"CHMnopPst.".contains(&byte)) {
                Some(index) if index + 1 == flags.len() && flags.as_bytes()[index] != b'.' => {
                    after_value
                }
                _ => next,
            }
        } else {
            persistent_verb(option)
        };
        after_value = next;
        next = starts;
    }
    next
}
