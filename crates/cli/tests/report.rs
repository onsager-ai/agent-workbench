#[path = "../src/report.rs"]
mod report;

use std::fs;
use std::sync::Mutex;
use tempfile::tempdir;

static ENV_LOCK: Mutex<()> = Mutex::new(());

fn args(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_owned()).collect()
}

#[test]
fn triage_report_reads_only_private_synthetic_audit_files() {
    let _lock = ENV_LOCK.lock().unwrap();
    let home = tempdir().unwrap();
    let state = home.path().join("state/agent-workbench/prompt-triage");
    fs::create_dir_all(&state).unwrap();
    let today = time::OffsetDateTime::now_utc().date().to_string();
    let file = state.join(format!("{today}.jsonl"));
    fs::write(&file, "{\"action\":\"drop-candidate\",\"sender_thread_id\":\"sender-test\"}\n{\"action\":\"keep\",\"sender_thread_id\":null}\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
    }
    let old = std::env::var_os("AGENT_WORKBENCH_STATE_HOME");
    std::env::set_var("AGENT_WORKBENCH_STATE_HOME", home.path().join("state"));
    let result = report::run(&args(&["triage", "report", "--home", "/unused"]));
    if let Some(value) = old {
        std::env::set_var("AGENT_WORKBENCH_STATE_HOME", value);
    } else {
        std::env::remove_var("AGENT_WORKBENCH_STATE_HOME");
    }
    assert_eq!(result, 0);
}

#[test]
fn triage_rejects_non_private_audit_and_bad_subcommand() {
    let _lock = ENV_LOCK.lock().unwrap();
    let home = tempdir().unwrap();
    let state = home.path().join("state/agent-workbench/prompt-triage");
    fs::create_dir_all(&state).unwrap();
    let today = time::OffsetDateTime::now_utc().date().to_string();
    fs::write(state.join(format!("{today}.jsonl")), "{}\n").unwrap();
    let old = std::env::var_os("AGENT_WORKBENCH_STATE_HOME");
    std::env::set_var("AGENT_WORKBENCH_STATE_HOME", home.path().join("state"));
    assert_eq!(report::run(&args(&["triage", "report"])), 1);
    assert_eq!(report::run(&args(&["triage", "unknown"])), 2);
    if let Some(value) = old {
        std::env::set_var("AGENT_WORKBENCH_STATE_HOME", value);
    } else {
        std::env::remove_var("AGENT_WORKBENCH_STATE_HOME");
    }
}

#[test]
fn escalation_requires_config_and_never_sends() {
    let _lock = ENV_LOCK.lock().unwrap();
    let home = tempdir().unwrap();
    let old = std::env::var_os("AGENT_WORKBENCH_STATE_HOME");
    std::env::set_var(
        "AGENT_WORKBENCH_STATE_HOME",
        home.path().join("empty-state"),
    );
    let result = report::run(&args(&[
        "escalate",
        "--kind",
        "blocker",
        "--summary",
        "Example",
        "--home",
        home.path().to_str().unwrap(),
    ]));
    assert_eq!(result, 1);
    let result = report::run(&args(&["escalate", "--send", "--kind", "blocker"]));
    assert_eq!(result, 1);
    if let Some(value) = old {
        std::env::set_var("AGENT_WORKBENCH_STATE_HOME", value);
    } else {
        std::env::remove_var("AGENT_WORKBENCH_STATE_HOME");
    }
}

#[test]
fn escalation_builds_json_for_configured_coordinator_and_rejects_invalid_choices() {
    let _lock = ENV_LOCK.lock().unwrap();
    let home = tempdir().unwrap();
    let state = home.path().join("state/agent-workbench");
    fs::create_dir_all(&state).unwrap();
    fs::write(state.join("workers.json"), r#"{"base":{"policy":{"chief_pm":{"environment":"env-chief","thread":"thread-chief"},"inbox_intake":{"coordinator":{"environment":"env-coord","thread":"thread-coord"}}}}}"#).unwrap();
    let old = std::env::var_os("AGENT_WORKBENCH_STATE_HOME");
    let old_t3 = std::env::var_os("T3CODE_HOME");
    std::env::set_var("AGENT_WORKBENCH_STATE_HOME", home.path().join("state"));
    std::env::set_var("T3CODE_HOME", home.path());
    assert_eq!(
        report::run(&args(&[
            "escalate",
            "--kind",
            "decision",
            "--summary",
            "Pick",
            "--option",
            "A",
            "--option",
            "B",
            "--json"
        ])),
        0
    );
    assert_eq!(
        report::run(&args(&[
            "escalate",
            "--kind",
            "decision",
            "--summary",
            "Pick",
            "--option",
            "A"
        ])),
        1
    );
    assert_eq!(
        report::run(&args(&[
            "escalate",
            "--kind",
            "blocker",
            "--summary",
            "Coordinator issue",
            "--to",
            "chief",
            "--failover",
            "--reason",
            "Coordinator unavailable",
            "--json"
        ])),
        0
    );
    assert_eq!(
        report::run(&args(&[
            "escalate",
            "--kind",
            "blocker",
            "--summary",
            "Coordinator issue",
            "--failover",
            "--reason",
            "Missing --to chief"
        ])),
        1
    );
    if let Some(value) = old {
        std::env::set_var("AGENT_WORKBENCH_STATE_HOME", value);
    } else {
        std::env::remove_var("AGENT_WORKBENCH_STATE_HOME");
    }
    if let Some(value) = old_t3 {
        std::env::set_var("T3CODE_HOME", value);
    } else {
        std::env::remove_var("T3CODE_HOME");
    }
}
