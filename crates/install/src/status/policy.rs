//! Advisory status derived from the installed Worker policy and local exception metadata.
mod exceptions;

use super::*;
use std::ffi::OsStr;
use time::OffsetDateTime;

const WORKERS: &str = ".local/state/agent-workbench/workers.json";

pub(super) struct Diagnostics {
    warnings: Vec<Value>,
    exceptions: Option<Vec<Value>>,
}

impl Diagnostics {
    pub(super) fn read(
        scope: &Scope,
        options: &Options,
        state: Option<&State>,
        legacy: Option<&Value>,
    ) -> Self {
        let installed = installed_policy(scope, state, legacy).unwrap_or(Value::Null);
        let warnings =
            dependency_warnings(&installed, ostrom_available(env::var_os("PATH").as_deref()));
        // Explicit --home owns both sides of the exception lookup.
        let default_home = options.home.is_none()
            && env::home_dir()
                .is_some_and(|home| fs::canonicalize(home).is_ok_and(|path| path == scope.home));
        let override_path = |name: &str| {
            if !default_home {
                return None;
            }
            env::var_os(name)
                .map(PathBuf::from)
                .filter(|path| path.is_absolute())
        };
        let config = override_path("XDG_CONFIG_HOME")
            .unwrap_or_else(|| scope.home.join(".config"))
            .join("agent-workbench/exceptions.yml");
        let claims_state = ["AGENT_WORKBENCH_STATE_HOME", "XDG_STATE_HOME"]
            .into_iter()
            .find_map(override_path)
            .unwrap_or_else(|| scope.home.join(".local/state"))
            .join("agent-workbench");
        let exceptions = exceptions::report(
            &config,
            &claims_state,
            &rule_ids(&installed).unwrap_or_default(),
            hostname().as_deref(),
            OffsetDateTime::now_utc(),
        );
        Self {
            warnings,
            exceptions,
        }
    }

    pub(super) fn add_to(&self, output: &mut Value) {
        output["policy_rule_dependency_warnings"] = json!(self.warnings);
        if let Some(rows) = &self.exceptions {
            output["policy_exceptions"] = json!(rows);
        }
    }

    pub(super) fn print(&self) {
        for warning in &self.warnings {
            println!(
                "warning  Policy rule dependency: {} ({}) references {}, which is unavailable on PATH",
                warning["action"].as_str().unwrap(),
                warning["rule"].as_str().unwrap(),
                warning["tool"].as_str().unwrap(),
            );
        }
        for row in self.exceptions.iter().flatten() {
            exceptions::print(row);
        }
    }
}

fn installed_policy(scope: &Scope, state: Option<&State>, legacy: Option<&Value>) -> Option<Value> {
    let native_record = state.and_then(|state| state.artifacts.get(WORKERS));
    let legacy_hash = legacy.and_then(|state| state["workers_hash"].as_str());
    if native_record.is_none() && legacy_hash.is_none() {
        return None;
    }
    let snapshot = scope.snapshot(WORKERS).ok()?;
    let bytes = snapshot.bytes().ok()??;
    let verified = match native_record {
        Some(record) => record.matches(&snapshot),
        None => legacy_hash.is_some_and(|digest| digest == hash(&bytes)),
    };
    if !verified {
        return None;
    }
    let mut installed = registration::checked_json(&bytes, WORKERS).ok()?;
    installed
        .get_mut("base")?
        .get_mut("policy")
        .map(Value::take)
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::String(value) => !value.is_empty(),
        Value::Number(value) => value.as_f64().is_some_and(|number| number != 0.0),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn dependency_warnings(policy: &Value, available: bool) -> Vec<Value> {
    if available {
        return Vec::new();
    }
    [
        (
            "policy.manager_result_checkpoint",
            policy["manager_result_checkpoint"] == "ostrom",
        ),
        (
            "policy.inbox_intake",
            truthy(&policy["inbox_intake"]["coordinator"]),
        ),
    ]
    .into_iter()
    .filter(|(_, enabled)| *enabled)
    .map(|(rule, _)| json!({"action":"inbox.send", "rule":rule, "tool":"ostrom"}))
    .collect()
}

fn ostrom_available(path: Option<&OsStr>) -> bool {
    let Some(path) = path.filter(|path| !path.is_empty()) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::{ffi::CString, os::unix::ffi::OsStrExt};
        env::split_paths(path).any(|directory| {
            let executable = directory.join("ostrom");
            executable.is_file()
                && CString::new(executable.as_os_str().as_bytes()).is_ok_and(|path| {
                    // The C string is terminated and valid for the duration of access.
                    unsafe { libc::access(path.as_ptr(), libc::X_OK) == 0 }
                })
        })
    }
    #[cfg(windows)]
    {
        let extensions = env::var("PATHEXT")
            .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into())
            .to_ascii_lowercase();
        env::split_paths(path).any(|directory| {
            extensions
                .split(';')
                .filter(|ext| !ext.is_empty())
                .any(|ext| directory.join(format!("ostrom{ext}")).is_file())
        })
    }
    #[cfg(not(any(unix, windows)))]
    {
        env::split_paths(path).any(|directory| directory.join("ostrom").is_file())
    }
}

fn hostname() -> Option<String> {
    #[cfg(unix)]
    {
        let mut buffer = [0u8; 256];
        // The buffer is writable for the full length passed to gethostname.
        if unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len()) } != 0 {
            return None;
        }
        let length = buffer.iter().position(|byte| *byte == 0)?;
        String::from_utf8(buffer[..length].to_vec()).ok()
    }
    #[cfg(windows)]
    {
        #[link(name = "kernel32")]
        extern "system" {
            fn GetComputerNameExW(name_type: i32, buffer: *mut u16, size: *mut u32) -> i32;
        }
        const COMPUTER_NAME_DNS_HOSTNAME: i32 = 1;
        let mut buffer = [0u16; 256];
        let mut length = buffer.len() as u32;
        // The buffer is writable for length UTF-16 units. On success length excludes the NUL.
        if unsafe {
            GetComputerNameExW(COMPUTER_NAME_DNS_HOSTNAME, buffer.as_mut_ptr(), &mut length)
        } == 0
        {
            return None;
        }
        String::from_utf16(&buffer[..length as usize]).ok()
    }
    #[cfg(not(any(unix, windows)))]
    {
        None
    }
}

fn rule_ids(policy: &Value) -> Option<BTreeSet<&str>> {
    let Some(rules) = policy.get("rules") else {
        return Some(BTreeSet::new());
    };
    let mut ids = BTreeSet::new();
    for rule in rules.as_array()? {
        let id = rule["id"].as_str()?;
        let action = rule["action"].as_str()?;
        let conditions = rule["when"].as_object()?;
        if rule.as_object()?.len() != 5
            || id.trim().is_empty()
            || !ids.insert(id)
            || !matches!(rule["decide"].as_str(), Some("allow" | "ask" | "deny"))
            || rule["reason"]
                .as_str()
                .is_none_or(|reason| reason.trim().is_empty())
            || conditions.is_empty()
            || !conditions.iter().all(|(fact, value)| {
                let choices = value
                    .as_array()
                    .map(Vec::as_slice)
                    .unwrap_or(std::slice::from_ref(value));
                !choices.is_empty() && choices.iter().all(|value| valid_fact(action, fact, value))
            })
        {
            return None;
        }
    }
    Some(ids)
}

fn valid_fact(action: &str, fact: &str, value: &Value) -> bool {
    match (action, fact) {
        (
            "inbox.send",
            "toChief" | "intakeEnabled" | "hasFinalFooter" | "hasChiefReference" | "hasValidEta",
        ) => value.is_boolean(),
        ("inbox.send", "messageKind") => matches!(
            value.as_str(),
            Some(
                "decision-request"
                    | "blocked"
                    | "alert"
                    | "result"
                    | "status"
                    | "eta"
                    | "progress"
                    | "ack"
                    | "other"
            )
        ),
        ("inbox.send" | "schedule.write", "senderRole") => {
            matches!(value.as_str(), Some("manager" | "worker"))
        }
        ("inbox.send", "sendMode") => {
            matches!(value.as_str(), Some("auto" | "queue" | "steer" | "restart"))
        }
        ("schedule.write", "scheduleOperation") => {
            matches!(value.as_str(), Some("create" | "update" | "pause"))
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests;
