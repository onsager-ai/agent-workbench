//! Codex launch policy using invocations identified by the shell traversal.

use policy::builtins::Check;

use super::{dispatch, signal, Context, Effects, Observations};
use crate::shell::parse::{Dialect, Parsed, Statement, Word};
use serde_json::Value;
use std::path::{Path, PathBuf};

const FEATURES: [&str; 3] = ["apps", "plugins", "skill_mcp_dependency_install"];
const EXEC_SUBCOMMANDS: &[&str] = &["resume", "fork", "review", "help"];
const ROOT_SUBCOMMANDS: &[&str] = &[
    "review",
    "resume",
    "fork",
    "mcp",
    "mcp-server",
    "app-server",
    "sandbox",
    "features",
    "login",
    "logout",
    "completion",
    "apply",
];
const EXPLICIT_MODEL: &str =
    "Set an explicit Worker model with standalone codex exec -m <model> before the brief.";
const SANDBOX: &str = "Codex exec sandbox policy denies unsafe sandbox or approval flags. Use --sandbox read-only or workspace-write.";
const READ_ONLY: &str =
    "Read-only Workers cannot edit files or run shell commands that change files or state.";
const READ_ONLY_AGY: &str = "Read-only Workers cannot edit files or run shell commands that change files or state. The hook cannot verify that this Codex launch disables MCP. Ask your Manager to dispatch a read-only reviewer.";

#[derive(Default)]
pub(crate) struct Command {
    calls: Vec<Invocation>,
}

#[derive(Default)]
pub(super) struct Invocation {
    dispatch: bool,
    info: bool,
    standalone_help: bool,
    review: bool,
    unsafe_sandbox: bool,
    uncertain: bool,
    pub(super) model: Option<String>,
    pub(super) brief: Option<String>,
    pub(super) sandbox: Option<String>,
    pub(super) effort: Option<String>,
    cwd: Option<PathBuf>,
    cli_cwd: Option<String>,
}

impl Command {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn observe(
        &mut self,
        source: &str,
        dialect: Dialect,
        parsed: &Parsed,
        index: usize,
        words: &[Word],
        cwd: Option<&Path>,
        depth: usize,
    ) {
        let Some((program, args)) = words.split_first() else {
            return;
        };
        if !is_codex(&program.text) {
            // The shell traversal leaves a timeout with unresolved options wrapped.
            if executable(&program.text).eq_ignore_ascii_case("timeout")
                && args.iter().any(|word| is_codex(&word.text))
            {
                self.calls.push(Invocation {
                    dispatch: args.iter().any(|word| is_exec(&word.text)),
                    uncertain: true,
                    cwd: cwd.map(Path::to_owned),
                    ..Invocation::default()
                });
            }
            return;
        }
        let statement = &parsed.statements[index];
        let root = Flags::read(args);
        let mut call = Invocation {
            cwd: cwd.map(Path::to_owned),
            unsafe_sandbox: root.unsafe_sandbox,
            ..Invocation::default()
        };
        let standalone = depth == 0 && standalone_shape(parsed, index, dialect);
        if root.rest.first().is_some_and(|word| is_exec(&word.text)) {
            let child = Flags::read(&root.rest[1..]);
            let prompt = if text(child.rest, 0) == "--" {
                &child.rest[1..]
            } else {
                child.rest
            };
            let document = match statement.redirects.as_slice() {
                [redirect]
                    if redirect.op == "<<"
                        && redirect.target.literal
                        && text(prompt, 0) == "-"
                        && redirect
                            .fd
                            .as_deref()
                            .is_none_or(|fd| fd.bytes().all(|byte| byte == b'0')) =>
                {
                    redirect.document.as_deref()
                }
                _ => None,
            };
            call.dispatch = true;
            call.info = root.info || child.information(EXEC_SUBCOMMANDS);
            call.model = child
                .model
                .or(root.model)
                .or(child.config_model)
                .or(root.config_model)
                .map(str::to_owned);
            call.brief = document
                .or_else(|| prompt.first().map(|word| word.text.as_str()))
                .map(str::to_owned);
            call.effort = child.effort.or(root.effort).map(str::to_owned);
            call.cli_cwd = child.cwd.or(root.cwd).map(str::to_owned);
            call.sandbox = child.sandbox.or(root.sandbox).map(str::to_owned);
            call.unsafe_sandbox |= child.unsafe_sandbox
                || root
                    .sandbox
                    .zip(child.sandbox)
                    .is_some_and(|(root, child)| root != child);
            call.uncertain = root.uncertain
                || child.uncertain
                || prompt.len() > 1
                || parsed.incomplete
                || statement
                    .redirects
                    .iter()
                    .any(|redirect| redirect.document.is_some() && !redirect.target.literal);
            call.review = standalone
                && cwd.is_some()
                && !call.info
                && !call.unsafe_sandbox
                && !call.uncertain
                && call.sandbox.as_deref() == Some("read-only")
                && call
                    .brief
                    .as_deref()
                    .is_some_and(|brief| !brief.trim().is_empty())
                && direct(statement, words)
                && text(args, 0) == "exec"
                && child.clean
                && child.disabled.iter().all(|disabled| *disabled)
                && review_source(source, dialect, statement, text(prompt, 0), document);
        } else {
            call.info = root.information(ROOT_SUBCOMMANDS);
            call.dispatch = (root.uncertain || root.unsafe_sandbox)
                && args.iter().any(|word| is_exec(&word.text));
            call.uncertain = call.dispatch;
        }
        call.standalone_help = standalone
            && call.info
            && statement.redirects.is_empty()
            && statement.words.iter().all(|word| !word.dynamic)
            && statement.words[..statement.words.len() - words.len()]
                .iter()
                .all(|word| {
                    !["sudo", "nohup", "time"]
                        .iter()
                        .any(|name| executable(&word.text).eq_ignore_ascii_case(name))
                });
        self.calls.push(call);
    }
}

pub(super) fn check(
    ctx: &Context<'_>,
    commands: &[&Command],
    default_shell: bool,
    cwd: &Path,
    findings: &mut Observations,
    effects: &mut Effects,
) {
    let single = match commands {
        [command] if default_shell => match command.calls.as_slice() {
            [call] => Some(call),
            _ => None,
        },
        _ => None,
    };
    let review = single.is_some_and(|call| call.review);
    effects.codex_shell_read = review || single.is_some_and(|call| call.standalone_help);
    let launches = commands
        .iter()
        .flat_map(|command| &command.calls)
        .any(|call| !call.info && (ctx.harness == "antigravity" || (call.dispatch && !review)));
    if launches && ctx.read_only() {
        signal(
            findings,
            Check::ReadOnlyWorker,
            if ctx.harness == "antigravity" && review {
                READ_ONLY_AGY
            } else {
                READ_ONLY
            },
        );
    }
    let mut common = Vec::new();
    for (index, command) in commands.iter().enumerate() {
        let mut approvals = Vec::new();
        for call in command
            .calls
            .iter()
            .filter(|call| call.dispatch && !call.info)
        {
            if call.unsafe_sandbox {
                signal(findings, Check::WorkerSandbox, SANDBOX);
                continue;
            }
            if call.uncertain {
                signal(findings, Check::InheritedModel, EXPLICIT_MODEL);
            }
            let base = call.cwd.as_deref().unwrap_or(cwd);
            let directory = call.cli_cwd.as_deref().filter(|value| {
                !value.is_empty()
                    && *value != "-"
                    && !value.contains(['$', '~', '*', '?', '[', '`'])
            });
            let directory = directory.map(|directory| crate::lexical(&base.join(directory)));
            dispatch::codex_shell(
                ctx,
                call,
                directory.as_deref().unwrap_or(base),
                findings,
                &mut approvals,
            );
        }
        if index == 0 {
            common = approvals;
            if commands.len() > 1 {
                common
                    .retain(|approval| approval.get("decision_ref").is_some_and(Value::is_string));
            }
        } else {
            common.retain(|approval| approvals.contains(approval));
        }
    }
    effects.approvals_used.extend(common);
}

fn executable(word: &str) -> &str {
    word.rsplit(['/', '\\']).next().unwrap_or_default()
}

fn is_codex(word: &str) -> bool {
    ["codex", "codex.exe", "codex.cmd"]
        .iter()
        .any(|name| executable(word).eq_ignore_ascii_case(name))
}

fn is_exec(word: &str) -> bool {
    matches!(word, "exec" | "e")
}

fn text(words: &[Word], index: usize) -> &str {
    words.get(index).map_or("", |word| word.text.as_str())
}

fn standalone_shape(parsed: &Parsed, index: usize, dialect: Dialect) -> bool {
    if parsed.incomplete || index + 1 != parsed.statements.len() {
        return false;
    }
    let current = &parsed.statements[index];
    if !current.groups.is_empty()
        || current.conditional
        || !matches!(current.after.as_str(), "" | "\n")
    {
        return false;
    }
    match &parsed.statements[..index] {
        [] => {
            matches!(current.before.as_str(), "" | "\n")
                || (dialect == Dialect::PowerShell && current.before == "&")
        }
        [cd] => {
            cd.words.len() == 2
                && text(&cd.words, 0) == "cd"
                && !text(&cd.words, 1).starts_with('-')
                && !cd.words[1].dynamic
                && cd.redirects.is_empty()
                && cd.after == "&&"
                && current.before == "&&"
                && cd.groups.is_empty()
                && !cd.conditional
        }
        _ => false,
    }
}

fn direct(statement: &Statement, words: &[Word]) -> bool {
    let raw = &statement.words;
    let program = match raw.len().checked_sub(words.len()) {
        Some(0) => text(raw, 0),
        Some(2)
            if matches!(text(raw, 0), "timeout" | "/usr/bin/timeout") && duration(text(raw, 1)) =>
        {
            text(raw, 2)
        }
        _ => return false,
    };
    matches!(program, "codex" | "/usr/bin/codex" | "/usr/local/bin/codex")
        || (cfg!(windows)
            && ["codex", "codex.exe"]
                .iter()
                .any(|name| program.eq_ignore_ascii_case(name)))
}

fn duration(value: &str) -> bool {
    let value = value.strip_suffix(['s', 'm', 'h', 'd']).unwrap_or(value);
    value.bytes().any(|byte| byte.is_ascii_digit())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || byte == b'.')
        && value.bytes().filter(|byte| *byte == b'.').count() <= 1
}

fn review_source(
    source: &str,
    dialect: Dialect,
    statement: &Statement,
    prompt: &str,
    document: Option<&str>,
) -> bool {
    let source = source.trim_start_matches([' ', '\t', '\r', '\n']);
    let source = if dialect == Dialect::PowerShell {
        source
            .strip_prefix('&')
            .map_or(source, |source| source.trim_start_matches([' ', '\t']))
    } else {
        source
    };
    if let Some(body) = document {
        let delimiter = &statement.redirects[0].target.text;
        if !delimiter
            .as_bytes()
            .first()
            .is_some_and(|byte| byte.is_ascii_alphabetic() || *byte == b'_')
            || !delimiter
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
        {
            return false;
        }
        return source.match_indices("<<").any(|(offset, _)| {
            let (target, remainder) = source[offset + 2..].split_once('\n').unwrap_or_default();
            let target = target.trim_matches([' ', '\t']);
            target
                .strip_prefix('\'')
                .and_then(|target| target.strip_suffix('\''))
                == Some(delimiter.as_str())
                && remainder
                    .strip_prefix(body)
                    .and_then(|tail| tail.strip_prefix(delimiter.as_str()))
                    .is_some_and(|tail| {
                        tail.is_empty()
                            || tail
                                .strip_prefix('\n')
                                .is_some_and(|tail| tail.trim().is_empty())
                    })
                && literal_source(&source[..offset])
        });
    }
    let source = if dialect == Dialect::Posix {
        source.trim_end_matches('\n')
    } else {
        source.trim_end_matches(['\n', '\r'])
    };
    statement.redirects.is_empty()
        && prompt != "-"
        && !EXEC_SUBCOMMANDS.contains(&prompt)
        && literal_source(source)
}

fn literal_source(source: &str) -> bool {
    let mut bytes = source.bytes();
    while let Some(byte) = bytes.next() {
        if byte.is_ascii_alphanumeric() || b" \t_./:=+-".contains(&byte) {
            continue;
        }
        match byte {
            b'&' if bytes.next() == Some(b'&') => (),
            b'\'' | b'"' => loop {
                match bytes.next() {
                    Some(next) if next == byte => break,
                    Some(next) if byte == b'\'' || !b"$`\\!\r\n".contains(&next) => (),
                    _ => return false,
                }
            },
            _ => return false,
        }
    }
    true
}

struct Flags<'a> {
    model: Option<&'a str>,
    config_model: Option<&'a str>,
    cwd: Option<&'a str>,
    sandbox: Option<&'a str>,
    effort: Option<&'a str>,
    unsafe_sandbox: bool,
    uncertain: bool,
    clean: bool,
    info: bool,
    disabled: [bool; FEATURES.len()],
    rest: &'a [Word],
}

impl<'a> Flags<'a> {
    fn read(args: &'a [Word]) -> Self {
        let mut flags = Self {
            model: None,
            config_model: None,
            cwd: None,
            sandbox: None,
            effort: None,
            unsafe_sandbox: false,
            uncertain: false,
            clean: true,
            info: false,
            disabled: [false; FEATURES.len()],
            rest: args,
        };
        while let Some((word, rest)) = flags.rest.split_first() {
            let arg = word.text.as_str();
            if !arg.starts_with('-') || matches!(arg, "-" | "--") {
                break;
            }
            flags.rest = rest;
            match arg {
                "-h" | "--help" | "-V" | "--version" => {
                    flags.info = true;
                    continue;
                }
                "--dangerously-bypass-approvals-and-sandbox" | "--yolo" | "--full-auto" => {
                    flags.unsafe_sandbox = true;
                    continue;
                }
                "--strict-config" | "--skip-git-repo-check" | "--ephemeral" | "--json" => continue,
                _ => (),
            }
            let (flag, inline) = if arg
                .as_bytes()
                .get(1)
                .is_some_and(|byte| b"mCsc".contains(byte))
                && arg.len() > 2
            {
                (
                    &arg[..2],
                    Some(arg[2..].strip_prefix('=').unwrap_or(&arg[2..])),
                )
            } else {
                arg.split_once('=')
                    .map_or((arg, None), |(flag, value)| (flag, Some(value)))
            };
            if !matches!(
                flag,
                "-m" | "--model"
                    | "-C"
                    | "--cd"
                    | "-s"
                    | "--sandbox"
                    | "-c"
                    | "--config"
                    | "-p"
                    | "--profile"
                    | "-o"
                    | "--output-last-message"
                    | "--add-dir"
                    | "--enable"
                    | "--disable"
                    | "-a"
                    | "--ask-for-approval"
            ) {
                flags.uncertain = true;
                continue;
            }
            let value = if let Some(value) = inline {
                value
            } else if let Some((value, rest)) = flags.rest.split_first() {
                flags.rest = rest;
                value.text.as_str()
            } else {
                ""
            };
            match flag {
                "-m" | "--model" => flags.model = Some(value),
                "-C" | "--cd" => flags.cwd = Some(value),
                "-s" | "--sandbox" => {
                    flags.unsafe_sandbox |= !allowed_sandbox(value)
                        || flags.sandbox.is_some_and(|sandbox| sandbox != value);
                    flags.sandbox = Some(value);
                }
                "-c" | "--config" => flags.config(value),
                "--disable" => {
                    if let Some(index) = FEATURES.iter().position(|feature| *feature == value) {
                        flags.disabled[index] = true;
                    } else {
                        flags.clean = false;
                    }
                }
                _ => flags.clean = false,
            }
            flags.uncertain |=
                value.is_empty() && !matches!(flag, "-m" | "--model" | "-C" | "--cd");
        }
        flags
    }

    fn information(&self, subcommands: &[&str]) -> bool {
        let next = text(self.rest, 0);
        self.info
            || next == "help"
            || (subcommands.contains(&next) && Flags::read(&self.rest[1..]).info)
    }

    fn config(&mut self, value: &'a str) {
        let (key, setting) = value.split_once('=').unwrap_or((value, value));
        let setting = setting.trim();
        let setting = ['"', '\'']
            .into_iter()
            .find_map(|quote| setting.strip_prefix(quote)?.strip_suffix(quote))
            .unwrap_or(setting);
        if key.trim() == "model_reasoning_effort" {
            self.effort = Some(setting);
            self.clean &= dispatch::EFFORTS.contains(&setting);
        } else {
            if key.trim() == "model" {
                self.config_model = Some(setting);
            }
            if key.trim() == "sandbox_mode" {
                self.unsafe_sandbox |= !allowed_sandbox(setting);
            }
            self.clean &= value
                .strip_prefix("mcp_servers.")
                .and_then(|value| value.strip_suffix(".enabled=false"))
                .is_some_and(|name| {
                    !name.is_empty()
                        && name
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
                });
        }
    }
}

fn allowed_sandbox(value: &str) -> bool {
    matches!(value, "read-only" | "workspace-write")
}
