use std::process::Command;

fn awb() -> Command {
    Command::new(env!("CARGO_BIN_EXE_awb"))
}

#[test]
fn run_once_rejects_malformed_ids_and_extra_arguments() {
    let long_id = "x".repeat(65);
    for args in [
        vec![],
        vec!["-bad"],
        vec!["A"],
        vec!["a/../b"],
        vec![long_id.as_str()],
        vec!["once-1", "extra"],
    ] {
        let output = awb().args(["ops", "run-once"]).args(args).output().unwrap();
        assert_eq!(output.status.code(), Some(64));
        assert!(String::from_utf8_lossy(&output.stderr).contains("Usage: awb ops run-once"));
    }
}

#[cfg(not(target_os = "linux"))]
#[test]
fn ops_report_the_linux_requirement_for_valid_commands() {
    for args in [["thermal", "now"], ["run-once", "once-1"]] {
        let output = awb().arg("ops").args(args).output().unwrap();
        assert_eq!(output.status.code(), Some(69));
        assert!(String::from_utf8_lossy(&output.stderr).contains("requires Linux"));
    }
}

#[cfg(target_os = "linux")]
#[test]
fn executor_rejects_malformed_invocations_without_a_claim() {
    let home = tempfile::tempdir().unwrap();
    for (args, error) in [
        (vec!["--plain"], "invalid internal arguments"),
        (vec!["--unknown", "e30"], "invalid internal arguments"),
        (
            vec!["--after-thermal", "e30", "extra"],
            "invalid internal arguments",
        ),
        (vec!["--thermal", "e30="], "invalid registered job encoding"),
        (vec!["--plain", "e31"], "invalid registered job encoding"),
        (vec!["--plain", "e30"], "registered job is invalid"),
    ] {
        let output = awb()
            .args(["ops", "--home"])
            .arg(home.path())
            .arg("run-once-internal")
            .args(args)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(1));
        assert!(String::from_utf8_lossy(&output.stderr).contains(error));
    }
    assert!(home.path().read_dir().unwrap().next().is_none());
}

#[cfg(target_os = "linux")]
#[test]
fn thermal_gate_uses_the_selected_home_and_argv_separator() {
    use std::fs;

    let temp = tempfile::tempdir().unwrap();
    let zone = temp.path().join("sys/class/thermal/thermal_zone0");
    let ambient_home = temp.path().join("ambient");
    let selected_home = temp.path().join("selected");
    fs::create_dir_all(&zone).unwrap();
    fs::create_dir(&ambient_home).unwrap();
    fs::create_dir(&selected_home).unwrap();
    fs::write(zone.join("type"), "x86_pkg_temp\n").unwrap();
    fs::write(zone.join("temp"), "41000\n").unwrap();

    let command = || {
        let mut cmd = awb();
        cmd.args(["ops", "--home"])
            .arg(&selected_home)
            .args(["thermal", "gate"])
            .env("HOME", &ambient_home)
            .env("THERMAL_SYSFS", temp.path().join("sys"))
            .env_remove("XDG_STATE_HOME");
        cmd
    };

    let malformed = command()
        .args(["--max-seconds", "1", "printenv", "HOME"])
        .output()
        .unwrap();
    assert_eq!(malformed.status.code(), Some(64));
    assert!(!selected_home.join(".local").exists());

    let output = command().args(["--", "printenv", "HOME"]).output().unwrap();
    assert!(output.status.success(), "{:?}", output);
    assert_eq!(
        String::from_utf8_lossy(&output.stdout).trim(),
        selected_home.to_str().unwrap()
    );
    assert!(selected_home
        .join(".local/state/thermal-guard/gate.lock")
        .is_file());
    assert!(!ambient_home.join(".local").exists());
}
