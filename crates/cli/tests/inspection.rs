use policy::LayeredPolicy;
use schema::PolicyLayer;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

const ZONES: &str = include_str!("../../policy/tests/fixtures/control-zones.yml");
const RESTRICT: &str = include_str!("../../policy/tests/fixtures/restrict.yml");
const DELEGATION: &str = include_str!("../../policy/tests/fixtures/delegation.yml");

fn awb(home: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_awb"))
        .env("AWB_HOME", home)
        .args(args)
        .output()
        .unwrap()
}

fn json_output(output: Output) -> Value {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../policy/tests/fixtures")
        .join(name)
}

#[test]
fn schema_command_prints_the_bundled_schema_without_accessing_home() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("absent");
    let schema = json_output(awb(&home, &["policy", "schema"]));
    assert_eq!(schema, schema::agent_schema().unwrap());
    assert!(!home.exists());

    let help = awb(&home, &["policy", "--help"]);
    assert!(help.status.success());
    let help = String::from_utf8(help.stdout).unwrap();
    for command in ["schema", "check", "guard", "preview", "managed"] {
        assert!(help.contains(&format!("awb policy {command}")));
    }
}

#[test]
fn check_uses_advisory_home_and_leaves_state_untouched() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join(".awb");
    fs::create_dir(&home).unwrap();
    let draft = home.join("agents.yml");
    fs::write(&draft, DELEGATION).unwrap();
    let legacy_state = home.join("advisories");
    fs::write(&legacy_state, "untouched").unwrap();

    let draft_summary = json_output(awb(&home, &["policy", "check"]));
    assert_eq!(draft_summary["status"], "draft-only");
    assert!(draft_summary["runs"]["reviewer"].is_null());
    assert_eq!(draft_summary["file"], draft.to_str().unwrap());
    assert_eq!(
        draft_summary["roles"],
        json!(["manager", "migration", "reviewer"])
    );
    assert_eq!(
        draft_summary["targets"]["named"]["source"],
        "filesystem.file"
    );
    assert_eq!(
        draft_summary["targets"]["taskSelectors"],
        json!([
            "$task.assignment",
            "$task.branch",
            "$task.build",
            "$task.pull-request"
        ])
    );

    let selected = json_output(awb(
        &temp.path().join("different-home"),
        &["policy", "--home", temp.path().to_str().unwrap(), "check"],
    ));
    assert_eq!(selected, draft_summary);
    let fallback = Command::new(env!("CARGO_BIN_EXE_awb"))
        .env_remove("AWB_HOME")
        .env("HOME", temp.path())
        .env("USERPROFILE", temp.path())
        .args(["policy", "check"])
        .output()
        .unwrap();
    assert_eq!(json_output(fallback), draft_summary);
    assert_eq!(fs::read_to_string(draft).unwrap(), DELEGATION);
    assert_eq!(fs::read_to_string(legacy_state).unwrap(), "untouched");
    assert_eq!(fs::read_dir(home).unwrap().count(), 2);
}

#[test]
fn check_shows_whole_run_choices_without_echoing_provider_options() {
    let temp = tempfile::tempdir().unwrap();
    fs::write(
        temp.path().join("agents.yml"),
        r#"
defaults:
  run: { harness: claude, model: general, options: { profile: private-value } }
agents:
  manager: {}
  author: {}
  reviewer:
    access: read-only
    run: { via: t3, instance: review, harness: codex, model: reviewer }
"#,
    )
    .unwrap();
    let result = json_output(awb(temp.path(), &["policy", "check"]));
    assert!(!result.to_string().contains("private-value"));
    let runs = &result["runs"];
    assert_eq!(runs.get("manager"), Some(&Value::Null));
    assert_eq!(runs["author"]["via"], "native");
    assert_eq!(runs["author"]["optionNames"], json!(["profile"]));
    assert_eq!(
        runs["reviewer"],
        json!({
            "via": "t3", "instance": "review", "harness": "codex",
            "llmProvider": null, "model": "reviewer", "optionNames": []
        })
    );
}

#[test]
fn check_compiles_the_supplied_base_and_restriction() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("absent");
    let base = fixture("control-zones.yml");
    let restriction = fixture("restrict.yml");
    let base = base.to_str().unwrap();
    let restriction = restriction.to_str().unwrap();
    let unrestricted = json_output(awb(&home, &["policy", "check", base]));
    let restricted = json_output(awb(&home, &["policy", "check", base, restriction]));
    let expected = LayeredPolicy::new(
        PolicyLayer::from_yaml(ZONES).unwrap(),
        vec![PolicyLayer::from_yaml(RESTRICT).unwrap()],
    )
    .unwrap()
    .digest()
    .unwrap();
    assert_eq!(restricted["digest"], expected);
    assert_ne!(restricted["digest"], unrestricted["digest"]);
    assert_eq!(restricted["restrictions"], json!([restriction]));
    assert_eq!(
        restricted["targets"]["named"]["staging"],
        "release.environment"
    );
    assert!(!home.exists());
}

#[test]
fn check_reports_paths_for_invalid_inputs() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("absent");
    let base = fixture("control-zones.yml");
    let invalid_base = temp.path().join("invalid.yml");
    let invalid_restriction = fixture("team.yml");
    let missing = temp.path().join("missing.yml");
    let oversized = temp.path().join("oversized.yml");
    fs::write(
        &invalid_base,
        ZONES.replace("action: upgrade", "action: pretend"),
    )
    .unwrap();
    fs::File::create(&oversized)
        .unwrap()
        .set_len(1024 * 1024 + 1)
        .unwrap();

    for (path, rest, message) in [
        (invalid_base.as_path(), None, "unknown action pretend"),
        (
            base.as_path(),
            Some(invalid_restriction.as_path()),
            "restrictive layers",
        ),
        (missing.as_path(), None, "missing.yml"),
        (oversized.as_path(), None, "1 MiB"),
        (temp.path(), None, "regular file"),
    ] {
        let mut args = vec!["policy", "check", path.to_str().unwrap()];
        if let Some(file) = rest {
            args.push(file.to_str().unwrap());
        }
        let result = awb(&home, &args);
        assert_eq!(result.status.code(), Some(1));
        assert!(result.stdout.is_empty());
        let error = String::from_utf8(result.stderr).unwrap();
        assert!(error.contains(path.to_str().unwrap()), "{error}");
        if let Some(file) = rest {
            assert!(error.contains(file.to_str().unwrap()), "{error}");
        }
        assert!(error.contains(message), "{error}");
    }

    fs::write(&invalid_base, ZONES.replace("  manager:", "  manager: [")).unwrap();
    let result = awb(
        &home,
        &[
            "policy",
            "check",
            base.to_str().unwrap(),
            invalid_base.to_str().unwrap(),
        ],
    );
    assert_eq!(result.status.code(), Some(1));
    assert!(String::from_utf8(result.stderr)
        .unwrap()
        .contains("invalid.yml"));
    assert!(!home.exists());
}
