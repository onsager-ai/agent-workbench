//! Native host operations.

use std::path::{Path, PathBuf};
#[cfg(target_os = "linux")]
use std::{os::unix::process::ExitStatusExt, process::ExitStatus};

#[cfg(target_os = "linux")]
mod one_shot;
#[cfg(target_os = "linux")]
mod thermal;

#[cfg(target_os = "linux")]
pub fn hook_job_admitted(id: &str, home: &Path, workers: &Path) -> bool {
    one_shot::hook_job_admitted(id, home, workers)
}

const OPS_HELP: &str = "Usage: awb ops thermal <command> [arguments]";
const RUN_ONCE_HELP: &str = "Usage: awb ops run-once <job-id>";
const THERMAL_HELP: &str = "Usage: awb ops thermal <command>\n\nCommands:\n  now                           Check CPU package temperature and recheck near the limit\n  gate [--max-seconds N] -- CMD  Run a command with thermal limits\n  status                        Show sensor and logger status\n  install                       Enable the optional user logger\n  uninstall                     Remove the user logger and retain logs";

pub fn run(args: &[String]) -> i32 {
    let mut words = args;
    if words.first().is_some_and(|s| s == "ops") {
        words = &words[1..];
    }
    let home = if words.first().is_some_and(|s| s == "--home") {
        if words.len() < 3 {
            eprintln!("awb ops: --home requires a path followed by an operation");
            return 64;
        }
        let h = PathBuf::from(&words[1]);
        words = &words[2..];
        h
    } else {
        std::env::home_dir().unwrap_or_else(|| PathBuf::from("/"))
    };
    let Some(group) = words.first().map(String::as_str) else {
        println!("{OPS_HELP}");
        return 0;
    };
    if matches!(group, "help" | "--help" | "-h") {
        println!("{OPS_HELP}");
        return 0;
    }
    let tail = &words[1..];
    match group {
        "thermal" => thermal_command(tail, &home),
        "run-once" => run_once_command(tail, &home),
        #[cfg(target_os = "linux")]
        "run-once-internal" => one_shot::run_internal(tail, &home),
        _ => {
            eprintln!("awb ops: unknown operation '{group}'\n{OPS_HELP}");
            64
        }
    }
}

fn thermal_command(args: &[String], home: &Path) -> i32 {
    let Some(command) = args.first().map(String::as_str) else {
        println!("{THERMAL_HELP}");
        return 0;
    };
    if matches!(command, "help" | "--help" | "-h") {
        println!("{THERMAL_HELP}");
        return 0;
    }
    if !matches!(
        command,
        "now" | "gate" | "status" | "install" | "uninstall" | "watch"
    ) {
        eprintln!("awb ops thermal: unknown command '{command}'\n{THERMAL_HELP}");
        return 64;
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (args, home);
        eprintln!("awb ops thermal requires Linux sensor interfaces such as /sys/class/hwmon, flock, setsid, and systemd for the optional logger. Use CI or an authorized Linux host.");
        return 69;
    }
    #[cfg(target_os = "linux")]
    {
        thermal::run(command, &args[1..], home)
    }
}

fn run_once_command(args: &[String], home: &Path) -> i32 {
    if args.first().is_some_and(|s| s == "--help" || s == "-h") {
        println!("{RUN_ONCE_HELP}");
        return 0;
    }
    if args.len() == 1 && valid_job_id(&args[0]) {
        #[cfg(not(target_os = "linux"))]
        {
            let _ = home;
            eprintln!("awb ops run-once requires Linux with user systemd and an enforced cgroup v2 CPU quota. Use CI or an authorized Linux host.");
            return 69;
        }
        #[cfg(target_os = "linux")]
        {
            return one_shot::run_registered_job(&args[0], home);
        }
    }
    eprintln!("{RUN_ONCE_HELP}");
    64
}

fn valid_job_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.as_bytes()[0].is_ascii_lowercase()
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

#[cfg(target_os = "linux")]
fn status_code(status: ExitStatus) -> i32 {
    status
        .code()
        .unwrap_or_else(|| 128 + status.signal().unwrap_or(0))
}

#[cfg(target_os = "linux")]
fn usage(message: &str) -> i32 {
    eprintln!("{message}");
    64
}
