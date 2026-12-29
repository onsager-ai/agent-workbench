use super::{status_code, usage};
use std::ffi::OsStr;
use std::fs;
use std::io::{self, Write};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub(super) fn run(command: &str, args: &[String], home: &Path) -> i32 {
    match command {
        "gate" => gate_command(args, home),
        "now" if args.is_empty() => thermal_now(),
        "status" if args.is_empty() => thermal_status(home),
        "install" if args.is_empty() => thermal_install(home),
        "uninstall" if args.is_empty() => thermal_uninstall(home),
        "watch" if args.is_empty() => thermal_watch(home),
        _ => usage(&format!("usage: awb ops thermal {command}")),
    }
}

fn sysfs() -> PathBuf {
    std::env::var_os("THERMAL_SYSFS")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/sys"))
}

fn thermal_state(home: &Path) -> PathBuf {
    std::env::var_os("XDG_STATE_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local/state"))
        .join("thermal-guard")
}

fn sensor(base: &Path) -> Option<PathBuf> {
    let thermal = base.join("class/thermal");
    if let Ok(entries) = fs::read_dir(thermal) {
        let mut entries = entries.flatten().collect::<Vec<_>>();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let zone = entry.path();
            if zone
                .file_name()?
                .to_string_lossy()
                .starts_with("thermal_zone")
                && fs::read_to_string(zone.join("type"))
                    .ok()
                    .is_some_and(|s| s.trim() == "x86_pkg_temp")
                && zone.join("temp").is_file()
            {
                return Some(zone.join("temp"));
            }
        }
    }
    let hwmon = base.join("class/hwmon");
    let mut devices = fs::read_dir(hwmon).ok()?.flatten().collect::<Vec<_>>();
    devices.sort_by_key(|e| e.file_name());
    for device in devices {
        let Ok(entries) = fs::read_dir(device.path()) else {
            continue;
        };
        let mut inputs = entries.flatten().collect::<Vec<_>>();
        inputs.sort_by_key(|e| e.file_name());
        for input in inputs {
            let name = input.file_name().to_string_lossy().into_owned();
            if !name.starts_with("temp") || !name.ends_with("_input") {
                continue;
            }
            let label = input
                .path()
                .with_file_name(format!("{}_label", name.trim_end_matches("_input")));
            if fs::read_to_string(label)
                .ok()
                .is_some_and(|s| matches!(s.trim(), "Package id 0" | "Tctl"))
            {
                return Some(input.path());
            }
        }
    }
    None
}

fn read_temp(path: &Path) -> Option<i64> {
    let raw = fs::read_to_string(path).ok()?;
    let value = raw.trim();
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    value.parse::<i64>().ok().map(|m| m / 1000)
}

fn thermal_now() -> i32 {
    let Some(path) = sensor(&sysfs()) else {
        eprintln!(
            "thermal guard unsupported on this machine: no Intel package or AMD Tctl sensor found"
        );
        return 69;
    };
    let Some(mut value) = read_temp(&path) else {
        eprintln!(
            "thermal: sensor exists but cannot be read: {}",
            path.display()
        );
        return 75;
    };
    if (85..88).contains(&value) {
        std::thread::sleep(Duration::from_secs(2));
        let Some(second) = read_temp(&path) else {
            eprintln!(
                "thermal: sensor exists but cannot be read: {}",
                path.display()
            );
            return 75;
        };
        value = second;
    }
    println!("{value}C sensor={}", path.display());
    if value < 85 {
        0
    } else {
        75
    }
}

fn gate_command(mut args: &[String], home: &Path) -> i32 {
    let mut max = 600;
    loop {
        match args {
            [flag, value, rest @ ..] if flag == "--max-seconds" => {
                let Ok(seconds) = value.parse::<u64>() else {
                    return usage("thermal: --max-seconds takes whole seconds");
                };
                if !value.bytes().all(|b| b.is_ascii_digit()) {
                    return usage("thermal: --max-seconds takes whole seconds");
                }
                max = seconds;
                args = rest;
            }
            [separator, argv @ ..] if separator == "--" => {
                if argv.first().is_none_or(String::is_empty) {
                    return usage("thermal: no command given");
                }
                return gate(home, max, argv, None);
            }
            [] => return usage("thermal: no command given"),
            _ => {
                return usage(
                    "thermal: usage: awb ops thermal gate [--max-seconds N] -- <command...>",
                )
            }
        }
    }
}

pub(super) fn gate(
    home: &Path,
    max: u64,
    argv: &[impl AsRef<OsStr>],
    registered_cwd: Option<&Path>,
) -> i32 {
    // Registered jobs always use the host sensor and the standard settle time.
    let sysfs = if registered_cwd.is_some() {
        PathBuf::from("/sys")
    } else {
        sysfs()
    };
    let Some(sensor) = sensor(&sysfs) else {
        eprintln!(
            "thermal guard unsupported on this machine: no Intel package or AMD Tctl sensor found"
        );
        return 69;
    };
    if read_temp(&sensor).is_none() {
        eprintln!(
            "thermal: sensor exists but cannot be read: {}; use CI for this",
            sensor.display()
        );
        return 75;
    }
    let state = thermal_state(home);
    if fs::create_dir_all(&state).is_err() {
        eprintln!("thermal: cannot create state directory");
        return 1;
    }
    let lock_path = state.join("gate.lock");
    let lock = match fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&lock_path)
    {
        Ok(f) => f,
        Err(_) => {
            eprintln!("thermal: cannot open {}", lock_path.display());
            return 64;
        }
    };
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX) } != 0 {
        eprintln!("thermal: cannot lock {}", lock_path.display());
        return 64;
    }
    let started_wait = std::time::Instant::now();
    loop {
        let Some(value) = read_temp(&sensor) else {
            eprintln!("thermal: the sensor stopped answering; use CI for this");
            return 75;
        };
        if value < 75 {
            break;
        }
        if started_wait.elapsed() >= Duration::from_secs(300) {
            eprintln!("thermal: still {value}C after 5 min; use CI for this");
            return 75;
        }
        std::thread::sleep(Duration::from_secs(5));
    }
    let command = argv
        .iter()
        .map(|arg| arg.as_ref().to_string_lossy())
        .collect::<Vec<_>>()
        .join(" ");
    let mut child_command = Command::new("setsid");
    child_command
        .args(["nice", "-n", "19", "--"])
        .args(argv)
        .env("HOME", home)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    if let Some(cwd) = registered_cwd {
        child_command
            .current_dir(cwd)
            .env_remove("THERMAL_SYSFS")
            .env_remove("THERMAL_SETTLE_SECONDS");
    }
    let mut child = match child_command.spawn() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("thermal: cannot start command: {e}");
            return 1;
        }
    };
    SIGNALLED.store(0, std::sync::atomic::Ordering::SeqCst);
    unsafe {
        libc::signal(libc::SIGINT, signal_handler as libc::sighandler_t);
        libc::signal(libc::SIGTERM, signal_handler as libc::sighandler_t);
        libc::signal(libc::SIGHUP, signal_handler as libc::sighandler_t);
    }
    let settle = if registered_cwd.is_some() {
        30
    } else {
        std::env::var("THERMAL_SETTLE_SECONDS")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(30)
    };
    let started = std::time::Instant::now();
    let mut locked = true;
    let mut hot = 0;
    loop {
        if SIGNALLED.load(std::sync::atomic::Ordering::SeqCst) != 0 {
            stop_group(&mut child);
            return 130;
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                let _ = unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_UN) };
                return status_code(status);
            }
            Err(e) => {
                eprintln!("thermal: cannot wait for command: {e}");
                kill_group(child.id(), libc::SIGKILL);
                let _ = child.wait();
                return 1;
            }
            _ => {}
        }
        if locked && started.elapsed() >= Duration::from_secs(settle) {
            let _ = unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_UN) };
            locked = false;
        }
        let Some(value) = read_temp(&sensor) else {
            return heat_stop(
                &mut child,
                &state,
                &command,
                "reading=none",
                "the sensor stopped answering",
            );
        };
        if value >= 88 {
            return heat_stop(
                &mut child,
                &state,
                &command,
                &format!("reading={value}C"),
                &format!("stopped at {value}C"),
            );
        }
        if value >= 85 {
            hot += 1;
        } else {
            hot = 0;
        }
        if hot >= 2 {
            return heat_stop(
                &mut child,
                &state,
                &command,
                &format!("reading={value}C(2x>=85)"),
                &format!("stopped at {value}C (twice at 85C or more)"),
            );
        }
        if started.elapsed() >= Duration::from_secs(max) {
            stop_group(&mut child);
            eprintln!("thermal: stopped after {max}s");
            return 124;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

static SIGNALLED: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(0);
extern "C" fn signal_handler(signal: libc::c_int) {
    SIGNALLED.store(signal, std::sync::atomic::Ordering::SeqCst);
}
fn kill_group(pid: u32, signal: i32) {
    unsafe {
        libc::kill(-(pid as i32), signal);
    }
}
fn stop_group(child: &mut std::process::Child) {
    kill_group(child.id(), libc::SIGTERM);
    std::thread::sleep(Duration::from_secs(2));
    kill_group(child.id(), libc::SIGKILL);
    let _ = child.wait();
}
fn heat_stop(
    child: &mut std::process::Child,
    state: &Path,
    command: &str,
    reading: &str,
    message: &str,
) -> i32 {
    kill_group(child.id(), libc::SIGKILL);
    let _ = child.wait();
    if let Ok(mut f) = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(state.join("gate-kills.log"))
    {
        let _ = writeln!(f, "{} {} cmd={} exit=75", utc_now(), reading, command);
    }
    eprintln!("thermal: {message}; use CI for this");
    75
}

fn utc_now() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_else(|_| "unknown".into())
}

fn thermal_status(home: &Path) -> i32 {
    let Some(path) = sensor(&sysfs()) else {
        println!("sensor=unsupported reason=no-package-temperature-sensor");
        return 0;
    };
    let value = read_temp(&path)
        .map(|v| format!("{v}C"))
        .unwrap_or_else(|| "unreadableC".into());
    println!("sensor={} temperature={value}", path.display());
    let service = systemctl(home, &["--user", "is-active", "host-ops-thermal.service"])
        .ok()
        .map(|s| String::from_utf8_lossy(&s.stdout).trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "unavailable".into());
    println!("service={service}");
    let state = thermal_state(home).join("temps.log");
    if let Ok(meta) = fs::metadata(state) {
        let age = SystemTime::now()
            .duration_since(meta.modified().unwrap_or(UNIX_EPOCH))
            .unwrap_or_default()
            .as_secs();
        println!("last_log_age={age}s");
    } else {
        println!("last_log_age=missing");
    }
    let uid = unsafe { libc::getuid() }.to_string();
    let linger = Command::new("loginctl")
        .env("HOME", home)
        .args(["show-user", uid.as_str(), "-p", "Linger", "--value"])
        .output()
        .ok()
        .map(|x| String::from_utf8_lossy(&x.stdout).trim() == "yes")
        .unwrap_or(false);
    if linger {
        println!("linger=enabled");
    } else {
        println!("linger=disabled; run loginctl enable-linger to keep the service after logout");
    }
    0
}

fn thermal_install(home: &Path) -> i32 {
    if sensor(&sysfs()).is_none() {
        println!(
            "thermal guard unsupported on this machine: no Intel package or AMD Tctl sensor found"
        );
        return 0;
    }
    if !systemctl(home, &["--user", "show-environment"]).is_ok_and(|o| o.status.success()) {
        println!("systemctl --user is unavailable, service not installed");
        return 0;
    }
    let executable = match std::env::current_exe() {
        Ok(p) => p,
        Err(_) => {
            eprintln!("thermal: cannot locate awb executable");
            return 1;
        }
    };
    let path = home.join(".config/systemd/user/host-ops-thermal.service");
    let wanted = thermal_service_text(&executable);
    if path.exists() || fs::symlink_metadata(&path).is_ok() {
        if !path.symlink_metadata().is_ok_and(|meta| meta.is_file())
            || fs::read_to_string(&path).ok().as_deref() != Some(wanted.as_str())
        {
            eprintln!("thermal: foreign service: {}", path.display());
            return 1;
        }
    } else {
        if fs::create_dir_all(path.parent().unwrap()).is_err() || fs::write(&path, wanted).is_err()
        {
            eprintln!("thermal: cannot write service");
            return 1;
        }
    }
    if systemctl(home, &["--user", "daemon-reload"]).is_ok_and(|o| o.status.success())
        && systemctl(
            home,
            &["--user", "enable", "--now", "host-ops-thermal.service"],
        )
        .is_ok_and(|o| o.status.success())
    {
        println!("thermal service installed");
        0
    } else {
        eprintln!("thermal: could not enable host-ops-thermal.service");
        1
    }
}

fn thermal_uninstall(home: &Path) -> i32 {
    let path = home.join(".config/systemd/user/host-ops-thermal.service");
    if path.exists() || fs::symlink_metadata(&path).is_ok() {
        let executable = match std::env::current_exe() {
            Ok(p) => p,
            Err(_) => {
                eprintln!("thermal: cannot locate awb executable");
                return 1;
            }
        };
        if !path.symlink_metadata().is_ok_and(|meta| meta.is_file())
            || !fs::read_to_string(&path).is_ok_and(|text| owned_service(&text, &executable))
        {
            eprintln!("thermal: foreign service: {}", path.display());
            return 1;
        }
        let _ = systemctl(
            home,
            &["--user", "disable", "--now", "host-ops-thermal.service"],
        );
        if fs::remove_file(&path).is_err() {
            eprintln!("thermal: cannot remove service");
            return 1;
        }
        let _ = systemctl(home, &["--user", "daemon-reload"]);
    }
    println!("thermal guard uninstalled");
    0
}

fn thermal_service_text(executable: &Path) -> String {
    service_unit(&format!(
        r#""{}" ops --home "%h" thermal watch"#,
        executable.display()
    ))
}

fn service_unit(command: &str) -> String {
    format!("[Unit]\nDescription=Host Ops thermal logger\n\n[Service]\nExecStart={command}\nRestart=always\nRestartSec=5\nNice=19\n\n[Install]\nWantedBy=default.target\n")
}

// Only an explicit uninstall can remove the old script-backed unit.
// Never adopt it in place or execute a command read from the unit.
fn owned_service(text: &str, executable: &Path) -> bool {
    text == thermal_service_text(executable)
        || text
            == service_unit(r#"/bin/sh "%h/.agents/skills/workbench-setup/scripts/thermal" watch"#)
}

#[test]
fn uninstall_recognizes_only_exact_owned_units() {
    let awb = Path::new("/opt/awb");
    let legacy = "[Unit]\nDescription=Host Ops thermal logger\n\n[Service]\nExecStart=/bin/sh \"%h/.agents/skills/workbench-setup/scripts/thermal\" watch\nRestart=always\nRestartSec=5\nNice=19\n\n[Install]\nWantedBy=default.target\n";
    assert!(owned_service(legacy, awb));
    assert!(owned_service(&thermal_service_text(awb), awb));
    assert!(!owned_service(&legacy.replace("Nice=19", "Nice=10"), awb));
    assert!(!owned_service(&legacy.replace("thermal\"", "other\""), awb));
    assert!(!owned_service(
        &thermal_service_text(Path::new("/other/awb")),
        awb
    ));
}

fn thermal_watch(home: &Path) -> i32 {
    let Some(path) = sensor(&sysfs()) else {
        eprintln!(
            "thermal guard unsupported on this machine: no Intel package or AMD Tctl sensor found"
        );
        return 69;
    };
    let state = thermal_state(home);
    if fs::create_dir_all(&state).is_err() {
        eprintln!("thermal: cannot create state directory");
        return 1;
    }
    let log = state.join("temps.log");
    let alerts = state.join("alerts.log");
    let mut hot = 0;
    loop {
        let Some(value) = read_temp(&path) else {
            eprintln!(
                "thermal: sensor exists but cannot be read: {}",
                path.display()
            );
            return 75;
        };
        if fs::metadata(&log).is_ok_and(|m| m.len() > 5_242_880) {
            let _ = fs::rename(&log, state.join("temps.log.1"));
            let _ = fs::write(&log, b"");
        }
        let load = fs::read_to_string("/proc/loadavg")
            .ok()
            .and_then(|s| s.split_whitespace().next().map(str::to_owned))
            .unwrap_or_else(|| "unknown".into());
        let top = Command::new("ps")
            .env("HOME", home)
            .args(["-eo", "pcpu=,pid=,comm=", "--sort=-pcpu"])
            .output()
            .ok()
            .map(|o| {
                String::from_utf8_lossy(&o.stdout)
                    .lines()
                    .take(3)
                    .map(str::trim)
                    .collect::<Vec<_>>()
                    .join(";")
            })
            .unwrap_or_default();
        if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(&log) {
            let _ = writeln!(
                f,
                "{} pkg={}C load={} top=[{}]",
                utc_now(),
                value,
                load,
                top
            );
        }
        if value >= 90 {
            hot += 1;
        } else {
            hot = 0;
        }
        if hot == 3 {
            if let Ok(mut f) = fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&alerts)
            {
                let _ = writeln!(f, "{} pkg={}C consecutive=3", utc_now(), value);
            }
        }
        std::thread::sleep(Duration::from_secs(10));
    }
}

fn systemctl(home: &Path, args: &[&str]) -> io::Result<std::process::Output> {
    Command::new("systemctl")
        .args(args)
        .env("HOME", home)
        .output()
}
