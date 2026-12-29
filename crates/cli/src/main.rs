use std::{env, path, process::ExitCode};

mod decide;
mod ops;
mod report;
mod repository;
mod roster;
use install::settings;
mod share;
#[cfg(target_os = "linux")]
mod stable;

const VERSION: &str = env!("AWB_PACKAGE_VERSION");
const USAGE: &str = "Usage: awb <command> [options]

Commands:
  setup      Install Agent Workbench skills and apply global setup
  install    Apply or refresh global setup
  update     Update installed skills and setup
  upgrade    Review and apply a pinned operator upgrade
  request-upgrade  Queue the independently verified stable release on an enrolled Linux host
  status     Show setup status
  lanes      Show open PRs and local worktrees
  trust      Trust installed Codex policy hooks
  uninstall  Remove managed setup
  workers    Show effective Worker configuration
  prune      Remove local worktrees and branches with merged PRs
  ops        Run host operations
  escalate   Prepare an escalation for the Coordinator or Chief PM
  share      Transfer files through a private R2 bucket
  rules      List, inspect, or dry-run policy rules
  policy     Inspect agent policies and manage advisory revisions
  decide     Evaluate an advisory decision from JSON on stdin
  sync       Fetch and validate the Ostrom lane roster snapshot
  mode       Set lane identity mode (legacy or shadow)
  triage     Report local Claude prompt triage
  version    Show the effective awb version
  help       Show this help";

fn usage_error(message: &str) -> i32 {
    eprintln!("awb: {message}\n\n{USAGE}");
    2
}

fn help(args: &[&str]) -> i32 {
    let text = match args {
        [] | ["help"] => USAGE,
        ["version" | "--version"] => "Usage: awb version\n\nPrint the effective awb version.",
        ["setup" | "install" | "update"] => {
            println!("Usage: awb {} [--home HOME] [--antigravity] [--copilot] [--workspace PATH] [--recover]\n\nApply the bundled skills, instructions and hooks. Verified managed Codex hooks are trusted automatically. Use --recover to restore an interrupted setup without applying another change.", args[0]);
            return 0;
        }
        ["upgrade"] => return install::run(&["upgrade".into(), "--help".into()]),
        ["request-upgrade"] => "Usage: awb request-upgrade\n\nQueue a stable upgrade for an enrolled Linux host's next maintenance window. Accepts no inputs.",
        ["status"] => "Usage: awb status [--json] [--verbose] [--home HOME]\n\nCheck setup status.",
        ["lanes"] => "Usage: awb lanes [--cwd CWD] [--json] [--home HOME]\n\nShow open PRs and local worktrees.",
        ["trust"] => "Usage: awb trust [--home HOME]\n\nTrust installed Codex policy hooks.",
        ["uninstall"] => "Usage: awb uninstall [--antigravity] [--copilot] [--workspace PATH] [--home HOME] [--recover]\n\nRemove managed setup while keeping private files.",
        ["workers"] => "Usage: awb workers [--cwd CWD] [--home HOME]\n\nShow effective Worker configuration.",
        ["ops"] => "Usage: awb ops thermal <command> [arguments]\n       awb ops run-once <job-id>",
        ["rules"] => "Usage: awb rules list [--json]\n       awb rules show <id> [--json]\n       awb rules test --action <name> --repo <path> [options]\n\nList local policy rules or inspect one by ID. Add --json for structured output.\nUse awb rules test --help for dry-run options.",
        ["rules", "test"] => {
            return settings::run(&["rules".into(), "test".into(), "--help".into()]);
        }
        ["decide"] => "Usage: awb decide [--home HOME]\n\nRead one JSON item or an array from stdin and print advisory choices as JSON.",
        ["sync"] => "Usage: awb sync [--home HOME]\n\nFetch a validated roster snapshot using ostrom roster snapshot.",
        ["mode"] => "Usage: awb mode <legacy|shadow> [--home HOME]",
        ["hook" | "--hook"] => "Usage: awb hook <claude|codex|antigravity|copilot> [--home HOME]",
        ["policy"] => return cli::run_policy(&["--help".into()]),
        ["prune"] => return repository::run(&["prune".into(), "--help".into()]),
        ["escalate" | "triage"] => return report::run(&[args[0].into(), "--help".into()]),
        ["share"] => return share::run(&["share".into(), "--help".into()]),
        [topic] => return usage_error(&format!("unknown help topic '{topic}'")),
        _ => return usage_error("help accepts one command topic or 'rules test'"),
    };
    println!("{text}");
    0
}

fn is_help(arg: &str) -> bool {
    matches!(arg, "--help" | "-h")
}

fn takes_value(command: &str, option: &str) -> bool {
    match command {
        "lanes" | "workers" => option == "--cwd",
        "setup" | "install" | "update" | "uninstall" => option == "--workspace",
        "upgrade" => matches!(
            option,
            "--npm-prefix"
                | "--package"
                | "--manifest"
                | "--sha256"
                | "--public"
                | "--personal"
                | "--previous-package"
                | "--previous-public"
                | "--previous-personal"
        ),
        "prune" => option == "--repo",
        "ops" => option == "--max-seconds",
        "rules" => matches!(option, "--action" | "--repo" | "--facts" | "--fixture"),
        "share" => option == "--out",
        "escalate" => matches!(
            option,
            "--kind"
                | "--summary"
                | "--option"
                | "--deadline"
                | "--lane"
                | "--source-thread"
                | "--re"
                | "--to"
                | "--reason"
        ),
        _ => false,
    }
}

fn run(args: &[String]) -> i32 {
    #[cfg(target_os = "linux")]
    match args {
        [command] if command == "request-upgrade" => return stable::run(false),
        [command, flag] if command == "upgrade" && flag == "--stage-stable" => {
            return stable::run(true);
        }
        _ => {}
    }
    let mut words = args.iter().map(String::as_str);
    let mut command = None;
    let mut home = None;
    let mut skills_cmd = None;
    let mut tail = Vec::new();
    let mut help_flag = false;

    while let Some(word) = words.next() {
        if command.is_some() && word == "--" {
            tail.push(word);
            tail.extend(words);
            break;
        }

        let (option, inline) = match word.split_once('=') {
            Some((key, value)) => (key, Some(value)),
            None => (word, None),
        };
        if matches!(option, "--home" | "--skills-cmd") {
            let Some(value) = inline
                .or_else(|| words.next())
                .filter(|value| !value.is_empty())
            else {
                return usage_error(if option == "--home" {
                    "--home requires a path"
                } else {
                    "--skills-cmd requires a command"
                });
            };
            if option == "--home" {
                home = Some(value);
            } else {
                skills_cmd = Some(value);
            }
        } else if let Some(command) = command {
            tail.push(word);
            if inline.is_none() && takes_value(command, option) {
                // A flag-like value belongs to the command, not the dispatcher.
                tail.extend(words.next());
            } else if is_help(word) {
                help_flag = true;
            }
        } else {
            command = Some(word);
            if matches!(word, "hook" | "--hook") {
                let mut tail: Vec<String> = words.map(str::to_owned).collect();
                if matches!(tail.as_slice(), [flag] if is_help(flag)) {
                    return help(&["hook"]);
                }
                if let Some(selected) = home {
                    if tail
                        .iter()
                        .any(|arg| arg == "--home" || arg.starts_with("--home="))
                    {
                        return usage_error("hook --home can be supplied once");
                    }
                    let Ok(path) = path::absolute(selected) else {
                        return usage_error("could not resolve hook --home");
                    };
                    if tail.is_empty() {
                        return usage_error("hook requires a harness");
                    }
                    tail.splice(1..1, ["--home".into(), path.to_string_lossy().into_owned()]);
                }
                #[cfg(target_os = "linux")]
                return hooks::run_with_job_admission(&tail, ops::hook_job_admitted);
                #[cfg(not(target_os = "linux"))]
                return hooks::run(&tail);
            }
        }
    }

    let Some(command) = command else {
        return help(&[]);
    };
    if command == "request-upgrade" && !(tail.len() == 1 && help_flag) {
        return usage_error("request-upgrade requires Linux and accepts no options");
    }
    if command == "upgrade" && tail.contains(&"--apply-stable") && args.len() != 2 {
        return usage_error("--apply-stable accepts no additional arguments");
    }
    if command == "help" || is_help(command) {
        return help(&tail);
    }
    // The installed CLI also accepts a workspace before top-level help.
    if matches!((command, tail.as_slice()), ("--workspace", [_, flag]) if is_help(flag)) {
        return help(&[]);
    }
    if help_flag
        && (tail.len() == 1
            || matches!(
                command,
                "setup"
                    | "install"
                    | "update"
                    | "uninstall"
                    | "trust"
                    | "status"
                    | "lanes"
                    | "workers"
                    | "mode"
            ))
    {
        return help(&[command]);
    }
    match (command, tail.as_slice()) {
        ("ops" | "rules", [] | ["help"]) => return help(&[command]),
        ("rules", ["list" | "show", flag]) if is_help(flag) => {
            return help(&["rules"]);
        }
        ("rules", ["show", first, second])
            if (is_help(first) && !second.starts_with('-'))
                || (!first.starts_with('-') && is_help(second)) =>
        {
            return help(&["rules"]);
        }
        _ => {}
    }
    if matches!(command, "version" | "--version") {
        if !tail.is_empty() {
            return usage_error("version takes no arguments");
        }
        println!("{VERSION}");
        return 0;
    }

    let mut forwarded = vec![command.to_owned()];
    if let Some(home) = home {
        let home = match path::absolute(home) {
            Ok(home) => home,
            Err(error) => return usage_error(&format!("could not resolve --home: {error}")),
        };
        forwarded.extend(["--home".into(), home.to_string_lossy().into_owned()]);
    }
    let installer = matches!(
        command,
        "setup" | "install" | "update" | "upgrade" | "status" | "trust" | "uninstall"
    );
    if let Some(skills_cmd) = skills_cmd.filter(|_| installer) {
        forwarded.extend(["--skills-cmd".into(), skills_cmd.to_owned()]);
    }
    forwarded.extend(tail.into_iter().map(str::to_owned));

    match command {
        "policy" => cli::run_policy(&forwarded[1..]),
        "lanes" | "prune" => repository::run(&forwarded),
        "ops" => ops::run(&forwarded),
        "escalate" | "triage" => report::run(&forwarded),
        "share" => share::run(&forwarded),
        "decide" => decide::run(&forwarded),
        "sync" => roster::run(&forwarded),
        "status" => install::status(&forwarded, roster::roster_status),
        "workers" | "rules" | "mode" => settings::run(&forwarded),
        _ if installer => install::run(&forwarded),
        _ => usage_error(&format!("unknown command '{command}'")),
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    ExitCode::from(run(&args).clamp(0, 255) as u8)
}
