#![cfg(unix)]

use serde_json::{json, Value};
use std::{fs, path::Path, process::Command};

#[test]
fn installer_child() {
    let Some(mode) = std::env::var_os("AWB_TEST_INSTALL_MODE") else {
        return;
    };
    let mut args = if mode == "status" {
        vec!["status".into(), "--json".into()]
    } else {
        vec!["setup".into()]
    };
    if let Ok(home) = std::env::var("AWB_TEST_EXPLICIT_HOME") {
        args.extend(["--home".into(), home]);
    }
    if mode == "status" {
        assert_eq!(
            install::status(&args, |home| Ok(json!({"fixture_roster_home": home}))),
            1
        );
    } else {
        assert_eq!(install::run(&args), 1);
    }
}

fn installer(home: &Path, config: &Path, mode: &str) -> Command {
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args(["--exact", "installer_child", "--nocapture"])
        .env_clear()
        .env("HOME", home)
        .env("AWB_HOME", config)
        .env("AWB_TEST_INSTALL_MODE", mode);
    command
}

#[test]
fn status_and_roster_use_the_user_home_with_a_config_override() {
    let directory = tempfile::tempdir().unwrap();
    let home = directory.path().canonicalize().unwrap().join("home");
    let config = home.with_file_name("configuration");
    let explicit = home.with_file_name("explicit home");
    for path in [&home, &config, &explicit] {
        fs::create_dir(path).unwrap();
    }
    let outputs = [
        (installer(&home, &config, "status").output().unwrap(), &home),
        (
            installer(&home, Path::new("relative-config"), "status")
                .env("AWB_TEST_EXPLICIT_HOME", &explicit)
                .output()
                .unwrap(),
            &explicit,
        ),
    ];
    for (output, expected) in outputs {
        assert!(output.status.success());
        let stdout = String::from_utf8(output.stdout).unwrap();
        let report: Value =
            serde_json::from_str(stdout.lines().find(|line| line.starts_with('{')).unwrap())
                .unwrap();
        assert_eq!(report["fixture_roster_home"], json!(expected));
        assert_eq!(
            report["state_file"],
            json!(expected.join(".local/state/agent-workbench/rust-install.json"))
        );
    }
}

#[test]
fn external_migration_rejects_writes_before_setup_and_explicit_home_takes_precedence() {
    let directory = tempfile::tempdir().unwrap();
    let home = directory.path().canonicalize().unwrap().join("home");
    let custom = home.with_file_name("configuration");
    let legacy_dir = home.join(".config/agent-workbench");
    fs::create_dir_all(&legacy_dir).unwrap();
    fs::create_dir(&custom).unwrap();
    fs::write(
        legacy_dir.join("workers.yml"),
        b"version: 2\ndefaults: {timeout_s: 900}\n",
    )
    .unwrap();

    let output = installer(&home, &custom, "setup").output().unwrap();
    assert!(output.status.success());
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(
        stderr.contains("outside the authorized configuration targets"),
        "{stderr}"
    );
    assert!(
        stderr.contains(custom.join("config.yml").to_str().unwrap()),
        "{stderr}"
    );
    assert!(!home.join(".local").exists());
    assert!(!home.join(".awb").exists());
    assert_eq!(fs::read_dir(&custom).unwrap().count(), 0);

    fs::create_dir(home.join(".awb")).unwrap();
    fs::write(
        home.join(".awb/config.yml"),
        b"version: 3\ndefaults: {timeout_s: 800}\n",
    )
    .unwrap();
    let output = installer(&home, Path::new("relative-config"), "setup")
        .env("AWB_TEST_EXPLICIT_HOME", &home)
        .output()
        .unwrap();
    assert!(output.status.success());
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(
        stderr.contains("conflicting setting defaults.timeout_s"),
        "{stderr}"
    );
}
