use serde_json::{json, Value};
use std::fs;
use std::process::{Command, Output};
use tempfile::TempDir;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

struct Local(TempDir);

impl Local {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        for (name, content) in [
            ("rules.yml", include_str!("../fixtures/rules.yml")),
            ("facts.json", include_str!("../fixtures/observations.json")),
            ("empty.yml", "agents: {coordinator: {rules: {}}}"),
        ] {
            fs::write(dir.path().join(name), content).unwrap();
        }
        Self(dir)
    }

    fn run(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_awb"))
            .current_dir(self.0.path())
            .env("AWB_HOME", self.0.path())
            .arg("policy")
            .args(args)
            .output()
            .unwrap()
    }

    fn ok(&self, args: &[&str]) -> Value {
        let out = self.run(args);
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        serde_json::from_slice(&out.stdout).unwrap()
    }

    fn activate(&self, preview: &Value) -> Value {
        let id = preview["revision"].to_string();
        self.ok(&["approve", &id, preview["digest"].as_str().unwrap()]);
        self.ok(&["apply", &id, "facts.json"])
    }
}

#[test]
fn rollback_is_a_new_approved_revision() {
    let local = Local::new();
    let first = local.ok(&["preview", "empty.yml", "facts.json"]);
    assert!(!local.run(&["apply", "1", "facts.json"]).status.success());
    assert!(!local.run(&["approve", "1", "wrong"]).status.success());
    local.activate(&first);
    let second = local.ok(&["preview", "rules.yml", "facts.json"]);
    assert_eq!(second["permissionChanges"], json!([]));
    assert_eq!(local.ok(&["inspect", "facts.json"])["revision"], 1);
    let applied = local.activate(&second);
    assert_eq!(applied["findings"], second["findings"]);
    let third = local.ok(&["rollback", "1", "facts.json"]);
    assert_eq!(third["base"], 2);
    assert_eq!(third["revision"], 3);
    assert_eq!(local.ok(&["inspect", "facts.json"])["revision"], 2);
    assert_eq!(local.activate(&third)["findings"], json!([]));
    let history = local.ok(&["history"]);
    assert_eq!(history["history"].as_array().unwrap().len(), 3);
    assert_eq!(history["applied"], 3);
    assert!(!history.to_string().contains("observations"));
}

#[test]
fn stale_candidates_cannot_replace_an_applied_revision() {
    let local = Local::new();
    let stale = local.ok(&["preview", "empty.yml", "facts.json"]);
    local.ok(&["approve", "1", stale["digest"].as_str().unwrap()]);
    local.activate(&local.ok(&["preview", "rules.yml", "facts.json"]));
    assert!(!local.run(&["apply", "1", "facts.json"]).status.success());
    assert_eq!(local.ok(&["history"])["applied"], 2);
}

#[test]
fn check_current_visibility_and_source_before_display() {
    let local = Local::new();
    let pending = local.ok(&["preview", "rules.yml", "facts.json"]);
    let applied = local.activate(&pending);
    let cases = applied["findings"].as_array().unwrap();
    let outcomes: Vec<_> = cases
        .iter()
        .map(|row| row["outcome"].as_str().unwrap())
        .collect();
    assert_eq!(
        outcomes,
        ["matched", "held", "clear", "clear", "unknown", "unknown", "unknown"]
    );
    assert!(cases[1..].iter().all(|row| row["warning"].is_null()));
    for (field, value) in [
        ("denied", json!(["objectives"])),
        ("scope", json!("another-view")),
        ("role", json!("manager")),
        ("sources", json!({"objectives": ["open"]})),
    ] {
        let mut view: Value =
            serde_json::from_str(include_str!("../fixtures/observations.json")).unwrap();
        view[field] = value;
        fs::write(local.0.path().join("other.json"), view.to_string()).unwrap();
        let output = local.run(&["inspect", "other.json"]);
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
    }
}

#[test]
fn local_preview_adopts_only_the_selected_role() {
    let local = Local::new();
    let rules = include_str!("../fixtures/rules.yml");
    let other = r#"
  maintainer:
    rules:
      lost-runner:
        resource: $task.build
        when: [runner-lost]
        warn: Check CI.
"#;
    let file = local.0.path().join("team.yml");
    fs::write(file, format!("{rules}{other}")).unwrap();
    let first = local.ok(&["preview", "team.yml", "facts.json"]);
    let agents = &first["candidate"]["policy"]["agents"];
    assert_eq!(agents.as_object().unwrap().len(), 1);
    assert!(agents["coordinator"]["rules"]["late-work"].is_object());
    local.activate(&first);
    local.activate(&local.ok(&["preview", "empty.yml", "facts.json"]));
    let restored = local.ok(&["rollback", "1", "facts.json"]);
    assert_eq!(local.activate(&restored)["findings"], first["findings"]);
}

#[test]
fn approval_cannot_cross_views_with_the_same_fact_names() {
    let local = Local::new();
    let preview = local.ok(&["preview", "rules.yml", "facts.json"]);
    local.ok(&["approve", "1", preview["digest"].as_str().unwrap()]);
    let mut view: Value =
        serde_json::from_str(include_str!("../fixtures/observations.json")).unwrap();
    view["scope"] = json!("another-view");
    fs::write(local.0.path().join("other.json"), view.to_string()).unwrap();
    assert!(!local.run(&["apply", "1", "other.json"]).status.success());
    assert_eq!(local.ok(&["history"])["applied"], 0);
}

#[test]
fn denial_precedes_parsing_private_fact_values() {
    let local = Local::new();
    let mut view: Value =
        serde_json::from_str(include_str!("../fixtures/observations.json")).unwrap();
    view["denied"] = json!(["objectives"]);
    view["observations"][0]["facts"]["open"] = json!("sensitive");
    fs::write(local.0.path().join("other.json"), view.to_string()).unwrap();
    let output = local.run(&["preview", "rules.yml", "other.json"]);
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    let error = String::from_utf8(output.stderr).unwrap();
    assert!(error.contains("read denied"));
    assert!(!error.contains("sensitive"));
    assert_eq!(local.ok(&["history"])["history"], json!([]));
}

#[test]
fn preview_rejects_duplicate_source_names() {
    let local = Local::new();
    let context = include_str!("../fixtures/observations.json");
    let duplicate = context.replacen(r#""sources": {"#, r#""sources": {"objectives": [], "#, 1);
    fs::write(local.0.path().join("facts.json"), duplicate).unwrap();

    let output = local.run(&["preview", "rules.yml", "facts.json"]);
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert!(String::from_utf8(output.stderr)
        .unwrap()
        .contains("invalid local context"));
    assert_eq!(local.ok(&["history"])["history"], json!([]));
}

#[test]
fn managed_and_local_evaluate_the_same_revision() {
    let local = Local::new();
    local.activate(&local.ok(&["preview", "empty.yml", "facts.json"]));
    let preview = local.ok(&["preview", "rules.yml", "facts.json"]);
    let applied = local.activate(&preview);
    let publication: cli::Publication =
        serde_json::from_str(include_str!("../fixtures/publication.json")).unwrap();
    let mut consumer = cli::ManagedConsumer::new(
        "example".into(),
        "coordinator".into(),
        serde_json::from_value(preview["candidate"]["sources"].clone()).unwrap(),
    );
    let context: Value =
        serde_json::from_str(include_str!("../fixtures/observations.json")).unwrap();
    let observations: Vec<policy::Observation> =
        serde_json::from_value(context["observations"].clone()).unwrap();
    let at = OffsetDateTime::parse("2030-01-02T12:05:00Z", &Rfc3339).unwrap();
    let managed = consumer
        .load_authenticated(&publication, at, &observations, &[])
        .unwrap();
    assert_eq!(applied["findings"], json!(managed.findings));
    assert_eq!(
        json!(managed.receipt),
        json!({"scope":"example","revision":2,"result":"applied","appliedAt":"2030-01-02T12:05:00Z"})
    );

    // Give G two contradictory current observations instead of a stale binding.
    let mut items = observations;
    items[6].current = true;
    let mut duplicate = items[6].clone();
    duplicate.facts.insert("open".into(), false);
    items.push(duplicate);
    let mut conflict = context;
    conflict["observations"] = json!(items);
    fs::write(local.0.path().join("facts.json"), conflict.to_string()).unwrap();
    let inspected = local.ok(&["inspect", "facts.json"]);
    let managed = consumer
        .load_authenticated(&publication, at, &items, &[])
        .unwrap();
    assert_eq!(inspected["findings"], json!(managed.findings));
    assert_eq!(inspected["findings"][6]["outcome"], "unknown");
    assert_eq!(inspected["findings"].as_array().unwrap().len(), 7);
}
