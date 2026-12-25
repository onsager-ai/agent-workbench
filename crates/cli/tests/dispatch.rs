use serde_json::{json, Value};
use std::{fs, process::Command};

fn awb(args: &[&str]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_awb"))
        .args(args)
        .output()
        .unwrap()
}

#[test]
fn version_is_the_package_version_embedded_at_build_time() {
    let package: Value = serde_json::from_str(include_str!("../../../package.json")).unwrap();
    for args in [["version"], ["--version"]] {
        let result = awb(&args);
        assert!(result.status.success());
        assert_eq!(
            String::from_utf8(result.stdout).unwrap().trim(),
            package["version"].as_str().unwrap()
        );
    }
}

#[test]
fn help_lists_the_native_command_surface() {
    let result = awb(&["help"]);
    assert!(result.status.success());
    let output = String::from_utf8(result.stdout).unwrap();
    for command in ["setup", "lanes", "ops", "policy", "share", "sync", "triage"] {
        assert!(output.contains(command), "help omitted {command}");
    }
}

#[test]
fn unknown_commands_fail_with_usage() {
    let result = awb(&["not-a-command"]);
    assert_eq!(result.status.code(), Some(2));
    let error = String::from_utf8(result.stderr).unwrap();
    assert!(error.contains("unknown command"));
    assert!(error.contains("Usage: awb"));
}

#[test]
fn command_help_works_with_a_selected_home() {
    for (args, expected) in [
        (vec!["--home=.", "help", "setup"], "Usage: awb setup"),
        (vec!["--workspace", ".", "--help"], "Usage: awb <command>"),
        (vec!["status", "--home", ".", "--help"], "Usage: awb status"),
        (vec!["help", "policy"], "awb policy preview"),
        (vec!["help", "rules", "test"], "Usage: awb rules test"),
        (vec!["rules", "list", "--help"], "Usage: awb rules list"),
        (
            vec!["ops", "thermal", "--home=.", "--help"],
            "Usage: awb ops thermal",
        ),
        (vec!["share", "-h"], "Usage: awb share put"),
    ] {
        let result = awb(&args);
        assert!(result.status.success(), "{args:?}");
        assert!(String::from_utf8_lossy(&result.stdout).contains(expected));
    }
}

#[test]
fn invalid_global_options_and_arguments_fail() {
    for (args, expected) in [
        (vec!["--home"], "--home requires a path"),
        (vec!["policy", "--home="], "--home requires a path"),
        (
            vec!["--skills-cmd=", "setup"],
            "--skills-cmd requires a command",
        ),
        (vec!["version", "extra"], "version takes no arguments"),
        (vec!["help", "missing"], "unknown help topic"),
    ] {
        let result = awb(&args);
        assert_eq!(result.status.code(), Some(2), "{args:?}");
        assert!(String::from_utf8_lossy(&result.stderr).contains(expected));
    }
}

#[test]
fn policy_history_uses_the_selected_home() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().to_str().unwrap();
    let conflicting = temp.path().join("other");
    let inline = format!("--home={home}");
    for args in [
        vec!["--home", home, "policy", "history"],
        vec!["policy", "history", &inline],
    ] {
        let result = Command::new(env!("CARGO_BIN_EXE_awb"))
            .env("AWB_HOME", &conflicting)
            .args(args)
            .output()
            .unwrap();
        assert!(result.status.success(), "{:?}", result.stderr);
        let value: Value = serde_json::from_slice(&result.stdout).unwrap();
        assert_eq!(value, json!({"applied": 0, "history": []}));
    }
    assert!(temp
        .path()
        .join(".awb/advisories/local/policy.lock")
        .is_file());
    assert!(!conflicting.exists());
}

#[test]
fn policy_preview_accepts_a_literal_help_argument_as_a_path() {
    let temp = tempfile::tempdir().unwrap();
    fs::write(
        temp.path().join("--help"),
        include_str!("../fixtures/rules.yml"),
    )
    .unwrap();
    fs::write(
        temp.path().join("facts.json"),
        include_str!("../fixtures/observations.json"),
    )
    .unwrap();

    let result = Command::new(env!("CARGO_BIN_EXE_awb"))
        .current_dir(temp.path())
        .env("AWB_HOME", temp.path())
        .args(["policy", "preview", "--help", "facts.json"])
        .output()
        .unwrap();
    assert!(result.status.success(), "{:?}", result.stderr);
    let value: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(value["revision"], 1);
    assert!(!value["findings"].as_array().unwrap().is_empty());
}

#[test]
fn invalid_policy_evaluation_arguments_fail_with_policy_usage() {
    let result = awb(&["policy", "evaluate", "extra"]);
    assert_eq!(result.status.code(), Some(1));
    assert!(result.stdout.is_empty());
    assert!(String::from_utf8_lossy(&result.stderr).contains("awb policy evaluate"));
}

#[test]
fn status_includes_the_selected_homes_roster_without_setup() {
    let temp = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let unrelated = outside.path().join("agent-workbench");
    fs::create_dir(&unrelated).unwrap();
    fs::write(unrelated.join("exceptions.yml"), "unrelated").unwrap();
    let result = Command::new(env!("CARGO_BIN_EXE_awb"))
        .args(["status", "--json", "--home"])
        .arg(temp.path())
        .env("HOME", temp.path())
        .env("USERPROFILE", temp.path())
        .env("XDG_CONFIG_HOME", outside.path())
        .env_remove("AGENT_WORKBENCH_STATE_HOME")
        .env_remove("XDG_STATE_HOME")
        .output()
        .unwrap();
    let report: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(report["setup_state"], "missing");
    assert_eq!(report["roster"]["state"], "missing");
    assert_eq!(report["identity_mode"], "legacy");
    assert!(report.get("policy_exceptions").is_none());
    assert!(temp.path().read_dir().unwrap().next().is_none());
}

#[test]
fn global_home_applies_to_hook_recovery_checks() {
    use std::io::Write;
    use std::process::Stdio;

    let temp = tempfile::tempdir().unwrap();
    let state = temp.path().join("selected/.local/state/agent-workbench");
    fs::create_dir_all(&state).unwrap();
    fs::write(state.join("rust-install.pending.json"), b"{}").unwrap();
    let mut hook = Command::new(env!("CARGO_BIN_EXE_awb"))
        .current_dir(temp.path())
        .env("HOME", temp.path())
        .env("USERPROFILE", temp.path())
        .args(["--home", "selected", "hook", "codex"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    hook.stdin.take().unwrap().write_all(
        br#"{"hook_event_name":"PreToolUse","tool_name":"exec_command","tool_input":{"cmd":"pwd"}}"#
    ).unwrap();
    let output = hook.wait_with_output().unwrap();
    assert!(output.status.success());
    let response: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(response["hookSpecificOutput"]["permissionDecision"], "deny");
    assert!(response["hookSpecificOutput"]["permissionDecisionReason"]
        .as_str()
        .unwrap()
        .contains("interrupted"));
}
