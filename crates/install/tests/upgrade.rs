#![cfg(target_os = "linux")]

use std::fs;
use std::process::{Command, Stdio};

#[test]
fn unattended_child() {
    let Some(home) = std::env::var_os("AWB_TEST_UNATTENDED_HOME") else {
        return;
    };
    let home = home.into_string().unwrap();
    assert_eq!(
        install::run(&["upgrade".into(), "--apply-stable".into()]),
        1
    );
    assert_eq!(
        install::run(&["upgrade".into(), "--home".into(), home, "--recover".into()]),
        1
    );
}

#[test]
fn unattended_recovery_cannot_mutate_a_selected_installation() {
    let home = tempfile::tempdir().unwrap();
    let state = home.path().join(".local/state/agent-workbench");
    let journal = state.join("upgrade/native-pending.json");
    fs::create_dir_all(journal.parent().unwrap()).unwrap();
    fs::write(&journal, "retain pending data").unwrap();
    let output = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "unattended_child", "--nocapture"])
        .env("AWB_TEST_UNATTENDED_HOME", home.path())
        .env("CODEX_THREAD_ID", "fixture-agent")
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(String::from_utf8_lossy(&output.stderr).contains("interactive operator terminal"));
    assert!(String::from_utf8_lossy(&output.stderr).contains("enrolled maintenance service"));
    assert_eq!(fs::read(&journal).unwrap(), b"retain pending data");
    assert!(!state.join("rust-install.lock").exists());
    assert!(!state.join("upgrade/lock").exists());
}

#[test]
fn nonexistent_enrollment_cannot_be_replaced_by_a_cli_option() {
    let home = tempfile::tempdir().unwrap();
    let args = [
        "upgrade".to_owned(),
        "--home".to_owned(),
        home.path().to_str().unwrap().to_owned(),
        "--unattended".to_owned(),
    ];
    assert_eq!(install::run(&args), 1);
    assert_eq!(fs::read_dir(home.path()).unwrap().count(), 0);
}
