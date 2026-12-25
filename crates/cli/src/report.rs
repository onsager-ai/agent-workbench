//! Native implementations of the local reporting commands.

use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use time::{Date, Duration, OffsetDateTime};

const ESCALATE_HELP: &str = "Usage: awb escalate --kind <decision|blocker|alert> --summary <text> [options]\n\nOptions:\n  --option <label>       Repeat 2–5 times, up to 40 characters each (first is recommended)\n  --deadline <time>      Optional UTC deadline as YYYY-MM-DDTHH:MM:SSZ\n  --lane <name>          Lane name (defaults to the current directory name)\n  --source-thread <id>   Sender thread (defaults to T3CODE_THREAD_ID, then T3_THREAD_ID)\n  --re <id>              Related WB_MSG ID (defaults to \"none\")\n  --to chief             Select Chief PM explicitly\n  --failover             Mark an intentional audited failover to Chief PM\n  --reason <text>        Required with --failover (one line, up to 300 characters)\n  --home <path>          Use a selected home directory for formatting\n  --json                 Print the target, payload and message as JSON\n  --help, -h             Show command help\n\nThe summary must contain 1–300 characters. Summaries and labels must be\nsingle-line text without control characters. Decisions require options.\nUse the configured Coordinator by default for routine and non-routine requests.\nWithout a Coordinator the default is the configured Chief PM. Selecting --to chief\ngrants no send authority. For audited failover use --to chief --failover --reason <text>.\nUse --json and pass target.environmentId, target.threadId, and message to MCP t3_thread_send.";
const TRIAGE_HELP: &str = "Usage: awb triage report\n\nShow today's UTC summary and the last seven UTC days ranked by sender.";
const FAILOVER_PREFIX: &str = "AWB Chief failover: ";

#[derive(Default)]
struct Flags {
    values: BTreeMap<String, String>,
    options: Vec<String>,
    failover: bool,
    json: bool,
    help: bool,
}

fn error(command: &str, message: impl std::fmt::Display) -> i32 {
    eprintln!("awb {command}: {message}");
    1
}

fn control(s: &str) -> bool {
    s.chars().any(|c| {
        c <= '\u{1f}' || ('\u{7f}'..='\u{9f}').contains(&c) || c == '\u{2028}' || c == '\u{2029}'
    })
}

fn flag_parse(args: &[String]) -> Result<(Flags, PathBuf), String> {
    if args
        .iter()
        .any(|arg| arg == "--send" || arg.starts_with("--send="))
    {
        return Err("--send is no longer supported. Use awb escalate --json and pass target.environmentId, target.threadId, and message to MCP t3_thread_send.".into());
    }
    let mut flags = Flags::default();
    let mut home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_default();
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--help" || arg == "-h" {
            flags.help = true;
            i += 1;
            continue;
        }
        if arg == "--json" {
            flags.json = true;
            i += 1;
            continue;
        }
        if arg == "--failover" {
            flags.failover = true;
            i += 1;
            continue;
        }
        let (name, inline) = arg
            .split_once('=')
            .map_or((arg.as_str(), None), |(n, v)| (n, Some(v.to_owned())));
        let value_flag = matches!(
            name,
            "--kind"
                | "--summary"
                | "--option"
                | "--deadline"
                | "--lane"
                | "--source-thread"
                | "--re"
                | "--to"
                | "--reason"
                | "--home"
        );
        if !value_flag {
            return Err(format!("Unexpected argument: {arg}"));
        }
        let value = if let Some(value) = inline {
            value
        } else {
            i += 1;
            args.get(i)
                .ok_or_else(|| format!("{name} requires a value"))?
                .clone()
        };
        if name == "--option" {
            flags.options.push(value);
        } else if name == "--home" {
            if value.is_empty() {
                return Err("--home requires a path".into());
            }
            home = PathBuf::from(value);
        } else if flags.values.insert(name.to_owned(), value).is_some() {
            return Err(format!("{name} may only be supplied once"));
        }
        i += 1;
    }
    Ok((flags, home))
}

fn field<'a>(flags: &'a Flags, name: &str) -> Option<&'a str> {
    flags.values.get(name).map(String::as_str)
}
fn token(s: &str) -> bool {
    !s.is_empty() && !s.chars().any(char::is_whitespace) && !control(s)
}
fn chars(s: &str) -> usize {
    s.chars().count()
}
fn json_string<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key)?.as_str()
}

fn local_t3_environment() -> Option<String> {
    let t3_home = std::env::var_os("T3CODE_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".t3")))?;
    let value = fs::read_to_string(t3_home.join("userdata/environment-id")).ok()?;
    let value = value.trim();
    token(value).then(|| value.to_owned())
}

fn target(home: &Path, chief: bool) -> Result<(String, String, &'static str), String> {
    let state = std::env::var_os("AGENT_WORKBENCH_STATE_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("XDG_STATE_HOME").map(PathBuf::from))
        .unwrap_or_else(|| home.join(".local/state"));
    let path = state.join("agent-workbench/workers.json");
    let bytes = fs::read(&path).map_err(|_| {
        "cannot read installed workers.json; configure an escalation address and run awb install"
    })?;
    let config: Value = serde_json::from_slice(&bytes).map_err(|_| {
        "cannot read installed workers.json; configure an escalation address and run awb install"
    })?;
    let policy = config.pointer("/base/policy");
    let intake = policy.and_then(|p| p.get("inbox_intake"));
    let coordinator = !chief && intake.is_some_and(|v| !v.is_null() && v != false);
    let (address, key, recipient) = if coordinator {
        (
            intake.and_then(|v| v.get("coordinator")),
            "policy.inbox_intake.coordinator",
            "Coordinator",
        )
    } else {
        (
            policy.and_then(|p| p.get("chief_pm")),
            "policy.chief_pm",
            "Chief PM",
        )
    };
    let environment = address.and_then(|v| json_string(v, "environment"));
    let thread = address.and_then(|v| json_string(v, "thread"));
    if !environment.is_some_and(token)
        || !thread.is_some_and(token)
        || thread.unwrap_or("").starts_with('-')
    {
        return Err(format!("{key} requires valid environment and thread IDs in installed workers.json; configure it and run awb install"));
    }
    Ok((
        environment.unwrap().to_owned(),
        thread.unwrap().to_owned(),
        recipient,
    ))
}

fn escalate(args: &[String]) -> i32 {
    let (flags, home) = match flag_parse(args) {
        Ok(x) => x,
        Err(e) => return error("escalate", e),
    };
    if flags.help {
        println!("{ESCALATE_HELP}");
        return 0;
    }
    let fail_reason = field(&flags, "--reason");
    if field(&flags, "--to").is_some_and(|v| v != "chief") {
        return error("escalate", "--to must be chief");
    }
    if flags.failover
        && (field(&flags, "--to") != Some("chief")
            || !fail_reason
                .is_some_and(|s| !s.trim().is_empty() && chars(s.trim()) <= 300 && !control(s)))
    {
        return error(
            "escalate",
            "--failover requires --to chief and a single-line --reason of 1–300 characters",
        );
    }
    if !flags.failover && fail_reason.is_some() {
        return error("escalate", "--reason requires --failover");
    }
    let kind = field(&flags, "--kind").unwrap_or("");
    if !matches!(kind, "decision" | "blocker" | "alert") {
        return error("escalate", "--kind must be decision, blocker or alert");
    }
    let raw_summary = field(&flags, "--summary").unwrap_or("");
    let summary = raw_summary.trim();
    if summary.is_empty() || chars(summary) > 300 || control(raw_summary) {
        return error(
            "escalate",
            "--summary must be single-line text of 1–300 characters without control characters",
        );
    }
    let options: Vec<String> = flags.options.iter().map(|s| s.trim().to_owned()).collect();
    if (kind == "decision" || !options.is_empty()) && !(2..=5).contains(&options.len()) {
        return error(
            "escalate",
            "--option must be supplied 2–5 times when required or provided",
        );
    }
    if flags
        .options
        .iter()
        .zip(&options)
        .any(|(raw, s)| s.is_empty() || chars(s) > 40 || control(raw))
    {
        return error("escalate", "each --option must be a single-line label of 1–40 characters without control characters");
    }
    let mut seen = Vec::new();
    for option in &options {
        let lower = option.to_lowercase();
        if seen.contains(&lower) {
            return error(
                "escalate",
                "--option labels must be unique (case-insensitive)",
            );
        }
        seen.push(lower);
    }
    let deadline = field(&flags, "--deadline");
    if let Some(d) = deadline {
        if d.len() != 20
            || !d.ends_with('Z')
            || time::PrimitiveDateTime::parse(
                d,
                &time::format_description::parse_borrowed::<1>(
                    "[year]-[month]-[day]T[hour]:[minute]:[second]Z",
                )
                .unwrap(),
            )
            .is_err()
        {
            return error(
                "escalate",
                "--deadline must be a valid UTC time as YYYY-MM-DDTHH:MM:SSZ",
            );
        }
    }
    let cwd_lane = std::env::current_dir()
        .ok()
        .and_then(|p| p.file_name().map(|v| v.to_string_lossy().into_owned()))
        .unwrap_or_else(|| "unknown".into());
    let lane = field(&flags, "--lane").unwrap_or(&cwd_lane);
    let source = field(&flags, "--source-thread")
        .map(str::to_owned)
        .or_else(|| {
            std::env::var("T3CODE_THREAD_ID")
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        })
        .or_else(|| std::env::var("T3_THREAD_ID").ok());
    if source.as_deref().is_some_and(|s| !token(s)) {
        return error("escalate", "--source-thread must be a nonblank ID");
    }
    let re = field(&flags, "--re").unwrap_or("none");
    if !token(re) {
        return error("escalate", "--re must be a nonblank WB_MSG ID or none");
    }
    let (environment, thread, recipient) =
        match target(&home, field(&flags, "--to") == Some("chief")) {
            Ok(t) => t,
            Err(e) => return error("escalate", e),
        };
    let now = OffsetDateTime::now_utc();
    let sent_format = time::format_description::parse_borrowed::<1>(
        "[year]-[month]-[day]T[hour]:[minute]:[second]Z",
    )
    .unwrap();
    let sent = now.format(&sent_format).unwrap_or_default();
    let source_thread = source.as_deref().unwrap_or("unknown");
    let mut nonce = [0u8; 6];
    #[cfg(unix)]
    {
        use std::io::Read;
        if let Ok(mut f) = fs::File::open("/dev/urandom") {
            let _ = f.read_exact(&mut nonce);
        }
    }
    #[cfg(not(unix))]
    {
        nonce.copy_from_slice(&(now.unix_timestamp_nanos() as u64).to_le_bytes()[..6]);
    }
    let number = u64::from_le_bytes([
        nonce[0], nonce[1], nonce[2], nonce[3], nonce[4], nonce[5], 0, 0,
    ])
    .max(1);
    let suffix: String = source_thread
        .chars()
        .rev()
        .take(8)
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    let id = format!("{suffix}:{number}");
    let sender_environment = local_t3_environment().unwrap_or_else(|| "unknown".into());
    let payload = json!({"schema":"awb-escalation/v1","requestId":id,"kind":kind,"summary":summary,"options":options,"deadline":deadline,"lane":lane,"sourceThreadId":source,"sentAt":sent});
    let footer_kind = match kind {
        "decision" => "decision-request",
        "blocker" => "blocked",
        _ => "alert",
    };
    let mut lines = Vec::new();
    if flags.failover {
        lines.extend([
            format!("{FAILOVER_PREFIX}{}", fail_reason.unwrap().trim()),
            String::new(),
        ]);
    }
    lines.extend([
        format!(
            "Escalation ({kind}) for {}",
            lane.chars()
                .map(|c| if c < ' ' || c == '\u{7f}' { ' ' } else { c })
                .collect::<String>()
        ),
        String::new(),
        format!("Summary: {summary}"),
    ]);
    for (i, opt) in options.iter().enumerate() {
        lines.push(format!(
            "{}. {}{}",
            i + 1,
            opt,
            if i == 0 { " (recommended)" } else { "" }
        ));
    }
    if let Some(d) = deadline {
        lines.push(format!("Deadline: {d}"));
    }
    lines.extend([String::new(),"```json".into(),serde_json::to_string_pretty(&payload).unwrap(),"```".into(),String::new(),format!("-- WB_MSG from={sender_environment}/{source_thread} kind={footer_kind} sent={sent} id={id} re={re}")]);
    let message = lines.join("\n");
    if flags.json {
        println!(
            "{}",
            json!({"target":{"environmentId":environment,"threadId":thread},"payload":payload,"message":message})
        );
    } else {
        println!("{recipient} target: environmentId={environment} threadId={thread}\n\n{message}");
    }
    0
}

#[derive(serde::Deserialize)]
struct Audit {
    action: String,
    #[serde(default)]
    sender_thread_id: Option<String>,
}
fn read_rows(state: &Path, day: Date) -> Result<Vec<Audit>, ()> {
    let path = state.join("prompt-triage").join(format!("{day}.jsonl"));
    let metadata = match fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(_) => return Err(()),
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if !metadata.file_type().is_file() || metadata.permissions().mode() & 0o777 != 0o600 {
            return Err(());
        }
    }
    #[cfg(not(unix))]
    {
        if !metadata.file_type().is_file() {
            return Err(());
        }
    }
    let text = fs::read_to_string(path).map_err(|_| ())?;
    text.lines()
        .filter(|l| !l.is_empty())
        .map(|l| serde_json::from_str(l).map_err(|_| ()))
        .collect()
}
fn triage(args: &[String], home: &Path) -> i32 {
    if args == ["--help"] || args == ["-h"] {
        println!("{TRIAGE_HELP}");
        return 0;
    }
    if args != ["report"] {
        eprintln!("{TRIAGE_HELP}");
        return 2;
    }
    let root = std::env::var_os("AGENT_WORKBENCH_STATE_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("XDG_STATE_HOME").map(PathBuf::from))
        .unwrap_or_else(|| home.join(".local/state"));
    let state = root.join("agent-workbench");
    let today = OffsetDateTime::now_utc().date();
    let mut all = Vec::new();
    let mut today_start = 0;
    for offset in (0..7).rev() {
        let day = today - Duration::days(offset);
        let rows = match read_rows(&state, day) {
            Ok(r) => r,
            Err(_) => {
                eprintln!("awb triage: could not read the private audit");
                return 1;
            }
        };
        if offset == 0 {
            today_start = all.len();
        }
        all.extend(rows);
    }
    let today_rows = &all[today_start..];
    let candidates_today = today_rows
        .iter()
        .filter(|r| r.action == "drop-candidate")
        .count();
    println!(
        "{} UTC · {} drop candidates · {} kept · {} audited",
        today,
        candidates_today,
        today_rows.len() - candidates_today,
        today_rows.len()
    );
    println!(
        "Drop candidates by sender · {} to {} UTC",
        today - Duration::days(6),
        today
    );
    let mut ranked: BTreeMap<String, usize> = BTreeMap::new();
    for row in all.iter().filter(|r| r.action == "drop-candidate") {
        let sender = row
            .sender_thread_id
            .as_deref()
            .filter(|s| {
                !s.is_empty()
                    && s.len() <= 160
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_:-".contains(&b))
            })
            .unwrap_or("unknown");
        *ranked.entry(sender.into()).or_default() += 1;
    }
    let mut sorted: Vec<_> = ranked.into_iter().collect();
    sorted.sort_by(|(a, x), (b, y)| y.cmp(x).then_with(|| a.cmp(b)));
    if sorted.is_empty() {
        println!("  No drop candidates");
    } else {
        for (sender, count) in sorted {
            println!("  {count}  {sender}");
        }
    }
    0
}

/// Run `escalate` or `triage report`; `--home PATH` may appear with either command.
pub fn run(args: &[String]) -> i32 {
    let Some(command) = args.first().map(String::as_str) else {
        eprintln!("Usage: awb <escalate|triage> [options]");
        return 2;
    };
    match command {
        "escalate" => escalate(&args[1..]),
        "triage" => {
            let (tail, home) = strip_home(&args[1..]);
            triage(&tail, &home)
        }
        _ => {
            eprintln!("Usage: awb <escalate|triage> [options]");
            2
        }
    }
}
fn strip_home(args: &[String]) -> (Vec<String>, PathBuf) {
    let mut out = Vec::new();
    let mut home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_default();
    let mut i = 0;
    while i < args.len() {
        if args[i] == "--home" {
            if let Some(v) = args.get(i + 1) {
                home = PathBuf::from(v);
                i += 2;
                continue;
            }
        }
        out.push(args[i].clone());
        i += 1;
    }
    (out, home)
}
