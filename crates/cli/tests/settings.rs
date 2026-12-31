use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Output},
};
use tempfile::{tempdir, TempDir};

struct Fixture {
    _temp: TempDir,
    root: PathBuf,
    home: PathBuf,
    repo: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let temp = tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let home = root.join("home");
        let repo = root.join("repo");
        fs::create_dir(&home).unwrap();
        fs::create_dir(&repo).unwrap();
        assert!(Command::new("git")
            .current_dir(&repo)
            .args(["init", "--quiet"])
            .status()
            .unwrap()
            .success());
        Self {
            _temp: temp,
            root,
            home,
            repo,
        }
    }

    fn awb(&self) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_awb"));
        command
            .current_dir(&self.repo)
            .env("HOME", &self.home)
            .env("USERPROFILE", &self.home);
        for variable in [
            "AWB_HOME",
            "XDG_CONFIG_HOME",
            "XDG_STATE_HOME",
            "AGENT_WORKBENCH_STATE_HOME",
        ] {
            command.env_remove(variable);
        }
        command
    }

    fn rules(&self, action: &str) -> Command {
        let mut command = self.awb();
        command
            .args(["rules", "test", "--action", action, "--repo"])
            .arg(&self.repo);
        command
    }
}

fn write(file: &Path, source: &str) {
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(file, source).unwrap();
}

fn success(output: Output) -> String {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

fn rejected(output: Output) -> String {
    assert_eq!(
        output.status.code(),
        Some(2),
        "{}",
        String::from_utf8_lossy(&output.stdout)
    );
    assert!(output.stdout.is_empty());
    String::from_utf8(output.stderr).unwrap()
}

#[test]
fn inventory_reads_selected_compiled_policy_and_returns_real_metadata() {
    let fixture = Fixture::new();
    let selected = fixture.root.join("selected home");
    write(&selected.join(".awb/config.yml"), "policy: [");
    write(
        &selected.join(".local/state/agent-workbench/workers.json"),
        r#"{"base":{"policy":{}}}"#,
    );
    let listed = fixture
        .awb()
        .arg("--home")
        .arg(&selected)
        .args(["rules", "list", "--json"])
        .output()
        .unwrap();
    let inventory: Vec<Value> = serde_json::from_str(&success(listed)).unwrap();
    for (id, mode) in [
        ("configured-rule", "preview"),
        ("github-polling", "advisory"),
    ] {
        let item = inventory.iter().find(|rule| rule["id"] == id).unwrap();
        assert_eq!(item["checks"][0]["effectiveMode"], mode);
        assert_eq!(item["actualOutcome"], "unknown");
    }
    let inbox = inventory
        .iter()
        .find(|rule| rule["id"] == "chief-inbox")
        .unwrap();
    assert_eq!(inbox["checks"][0]["effectiveMode"], "inactive");
    assert_eq!(
        inbox["checks"][0]["modeSource"],
        "workers.json (base.policy)"
    );
    assert!(inbox["checks"][0].get("cause").is_none());
    assert_eq!(inbox["checks"][0]["supportedMode"], "advisory");
    assert_eq!(inbox["checks"][1]["supportedMode"], "deny");
    assert_eq!(inbox["checks"][1]["effectiveMode"], "deny");
    assert!(inbox["checks"][1].get("modeSource").is_none());
    let listed = inventory
        .iter()
        .find(|rule| rule["id"] == "worker-automation")
        .unwrap();
    assert_eq!(listed["checks"].as_array().unwrap().len(), 2);
    assert_eq!(listed["checks"][0]["scope"], "Persistent automation");
    assert_eq!(listed["checks"][1]["scope"], "Worker PR watches");
    let shown = fixture
        .awb()
        .args(["rules", "show", "--json", "protected-branch-push", "--home"])
        .arg(&selected)
        .output()
        .unwrap();
    let rule: Value = serde_json::from_str(&success(shown)).unwrap();
    assert_eq!(
        rule,
        json!({
            "id": "protected-branch-push",
            "origin": "policy::builtins",
            "checks": [{
                "scope": "Git pushes",
                "supportedMode": "deny",
                "effectiveMode": "deny",
                "expectedEffect": "Blocks pushes to protected branches or when their destination cannot be verified."
            }],
            "approval": "unknown",
            "actualOutcome": "unknown"
        })
    );
    assert_eq!(
        inventory
            .iter()
            .find(|row| row["id"] == "protected-branch-push"),
        Some(&rule)
    );
    let dry_run = fixture
        .rules("inbox.send")
        .arg("--home")
        .arg(&selected)
        .output()
        .unwrap();
    assert!(rejected(dry_run).contains("config.yml"));
}

#[test]
fn workers_resolves_selected_home_team_profile_and_inherited_tier_defaults() {
    let fixture = Fixture::new();
    let selected = fixture.root.join("selected");
    let external = fixture.root.join("external");
    write(&external.join("config.yml"), "version: 99");
    write(
        &selected.join(".awb/config.yml"),
        r#"version: 3
personal_skill: shared-team
defaults: {timeout_s: 420}
select: [{path: "~/working", profile: focused}]
profiles:
  focused:
    tiers:
      haiku: {effort: low}
    policy: {thread_limits: {read_limit: 3}}
"#,
    );
    write(
        &selected.join(".agents/skills/shared-team/config.yml"),
        "version: 3\ndefaults: {timeout_s: 500}\npolicy: {rule_mode: enforce}\n",
    );
    write(
        &selected.join(".agents/skills/shared-team/config.d/02.yml"),
        "version: 3\npolicy: {manager_threads: [second]}\n",
    );
    write(
        &selected.join(".agents/skills/shared-team/config.d/01.yml"),
        "version: 3\npolicy: {manager_threads: [first]}\n",
    );
    let cwd = selected.join("work/../working/subdir");
    let output = fixture
        .awb()
        .env("AWB_HOME", &external)
        .args(["workers", "--cwd"])
        .arg(&cwd)
        .arg("--home")
        .arg(&selected)
        .output()
        .unwrap();
    let config: Value = serde_json::from_str(&success(output)).unwrap();
    assert_eq!(config["profile"], "focused");
    assert_eq!(config["tiers"]["haiku"]["model"], "claude-haiku-5-5");
    assert_eq!(config["tiers"]["haiku"]["timeout_s"], 420);
    assert_eq!(config["tiers"]["haiku"]["effort"], "low");
    assert_eq!(config["policy"]["thread_limits"]["read_limit"], 3);
    assert_eq!(config["policy"]["rule_mode"], "enforce");
    assert_eq!(
        config["policy"]["manager_threads"],
        json!(["first", "second"])
    );
    assert!(config.get("personal_skill").is_none());

    let duplicate = fixture
        .awb()
        .args(["workers", "--cwd", ".", "--cwd", "."])
        .output()
        .unwrap();
    assert!(rejected(duplicate).contains("--cwd may be supplied only once"));

    write(
        &selected.join(".awb/config.yml"),
        "policy: {inbox_intake: {coordinator: {environment: e, thread: t}}}\n",
    );
    let invalid = fixture
        .awb()
        .args(["workers", "--home"])
        .arg(&selected)
        .output()
        .unwrap();
    assert!(rejected(invalid).contains("requires a policy.chief_pm address"));
}

#[test]
fn rule_mode_is_a_trusted_base_setting() {
    let fixture = Fixture::new();
    let user = fixture.home.join(".awb/config.yml");
    let workers = || fixture.awb().arg("workers").output().unwrap();
    write(&user, "policy: {rule_mode: preview}\n");
    let config: Value = serde_json::from_str(&success(workers())).unwrap();
    assert_eq!(config["policy"]["rule_mode"], "preview");

    write(&user, "policy: {rule_mode: invalid}\n");
    assert!(rejected(workers()).contains("rule_mode must be enforce or preview"));
    write(&user, "profiles: {codex: {policy: {rule_mode: enforce}}}\n");
    assert!(rejected(workers()).contains("policy.rule_mode belongs in the base policy"));

    fs::remove_file(user).unwrap();
    write(
        &fixture.repo.join(".awb/config.yml"),
        "version: 3\npolicy: {rule_mode: enforce}\n",
    );
    assert!(rejected(fixture.rules("schedule.write").output().unwrap())
        .contains("policy is not allowed in this scope"));
}

#[test]
fn updated_worker_path_precedence_and_migration_marker_are_read_only() {
    let fixture = Fixture::new();
    let xdg = fixture.root.join("xdg");
    let legacy = xdg.join("agent-workbench/workers.yml");
    write(&legacy, "version: 2\ndefaults: {timeout_s: 777}\n");
    let read = || {
        fixture
            .awb()
            .arg("workers")
            .env("XDG_CONFIG_HOME", &xdg)
            .output()
            .unwrap()
    };
    let output = read();
    let warnings = String::from_utf8_lossy(&output.stderr);
    assert!(warnings.contains("warning: reading legacy configuration at"));
    assert!(warnings.contains(legacy.to_str().unwrap()));
    let config: Value = serde_json::from_str(&success(output)).unwrap();
    assert_eq!(config["tiers"]["haiku"]["timeout_s"], 777);
    assert!(!fixture.home.join(".awb").exists());
    write(
        &fixture
            .home
            .join(".local/state/agent-workbench/config-v3-migrated"),
        "1\n",
    );
    let output = read();
    assert!(output.stderr.is_empty());
    let config: Value = serde_json::from_str(&success(output)).unwrap();
    assert_ne!(config["tiers"]["haiku"]["timeout_s"], 777);

    let external = fixture.root.join("external");
    write(
        &external.join("config.yml"),
        "version: 3\ndefaults: {timeout_s: 888}\n",
    );
    let output = fixture
        .awb()
        .arg("workers")
        .env("AWB_HOME", external)
        .output()
        .unwrap();
    let config: Value = serde_json::from_str(&success(output)).unwrap();
    assert_eq!(config["tiers"]["haiku"]["timeout_s"], 888);
}

#[test]
fn typed_rules_resolve_legacy_yaml_and_report_exact_shadowing_locations() {
    let fixture = Fixture::new();
    let distributed = fixture
        .home
        .join(".agents/skills/orchestrate-harnesses/workers.yml");
    let source = include_str!("../../../skills/orchestrate-harnesses/workers.yml")
        .replace("decide: deny", "decide: allow");
    let row = source
        .lines()
        .position(|line| line.contains("- id: chief-inbox"))
        .unwrap()
        + 1;
    write(&distributed, &source);
    let personal = fixture.home.join(".config/agent-workbench/workers.yml");
    write(&personal, &[
        "policy: {rules: invalid-earlier-policy}",
        "policy: &personal",
        "  rules: invalid-earlier-list",
        "  'rules':",
        "    - &chief {id: chief-inbox, action: inbox.send, when: {intakeEnabled: yes, messageKind: [ack, progress, eta, status]}, decide: ask, reason: Local triage}",
        "  rules: &effective [*chief]",
        "  rules: *effective",
        "policy: {!!str <<: *personal}",
        "",
    ].join("\r\n"));
    let repository = fixture.repo.join(".awb.yml");
    write(
        &repository,
        "version: 1\nrules:\n  - id: chief-inbox\n    decide: deny\n",
    );
    let run = || {
        let mut command = fixture.rules("inbox.send");
        command.args([
            "--facts",
            r#"{"intakeEnabled":true,"messageKind":"status"}"#,
        ]);
        command
    };
    let origins = success(run().arg("--show-origin").output().unwrap());
    assert_eq!(
        origins.lines().collect::<Vec<_>>(),
        [
            "Action: inbox.send".into(),
            "Decision: deny".into(),
            "Effect: deny".into(),
            "Rule: chief-inbox".into(),
            "Rationale: Local triage".into(),
            format!("Origin: repository {}:4:13", repository.display()),
            format!("Shadowed: ask from personal {}:6:22", personal.display()),
            format!(
                "Shadowed: allow from distributed {}:{row}:7",
                distributed.display()
            ),
            "Dry run only: this result does not authorize or enforce an action.".into(),
        ]
    );
    fs::remove_file(repository).unwrap();
    let ask = success(run().output().unwrap());
    assert!(ask.contains(
        "Decision: ask\nEffect: unenforced\nEffect reason: Human prompt delivery is unproven"
    ));
    assert!(!ask.contains("Origin:"));
    let missing = success(fixture.rules("inbox.send").output().unwrap());
    assert!(missing.contains(
        "Decision: allow\nEffect: unenforced\nEffect reason: Required facts are unavailable"
    ));
}

#[test]
fn repository_additions_and_caps_enforce_profile_restrictions() {
    let fixture = Fixture::new();
    write(
        &fixture.home.join(".awb/config.yml"),
        "profiles: {codex: {policy: {max_auto_rework: 1, thread_limits: {read_limit: 5}}}}\n",
    );
    let file = fixture.repo.join(".awb/config.yml");
    let rule = "  rules:\n    - id: repo-schedule\n      action: schedule.write\n      when: {senderRole: worker}\n      decide: deny\n      reason: Repository schedule restriction\n";
    write(
        &file,
        &format!("version: 3\npolicy:\n  max_auto_rework: 1\n{rule}"),
    );
    let run = || {
        fixture
            .rules("schedule.write")
            .args(["--facts", r#"{"senderRole":"worker"}"#, "--show-origin"])
            .output()
            .unwrap()
    };
    let output = success(run());
    assert!(output.contains(&format!(
        "Rationale: Repository schedule restriction\nOrigin: repository {}:5:11",
        file.display()
    )));
    write(
        &file,
        &format!("version: 3\npolicy:\n  max_auto_rework: 2\n{rule}"),
    );
    assert!(rejected(run()).contains("exceeds the effective cap of 1"));
    write(
        &file,
        "version: 3\npolicy: {thread_limits: {read_limit: 6}}\n",
    );
    assert!(rejected(run()).contains("exceeds the effective cap of 5"));
    write(
        &file,
        &format!(
            "version: 3\npolicy:\n{}",
            rule.replace("decide: deny", "decide: ask")
        ),
    );
    assert!(rejected(run()).contains("must be deny for a new repository rule"));
    write(
        &file,
        "version: 3\npolicy: {chief_pm: {environment: e, thread: t}}\n",
    );
    assert!(rejected(run()).contains("is not allowed in this scope"));
    write(&file, "version: 1\npolicy: {}\n");
    assert!(rejected(run()).contains("version must be 3"));
}

#[test]
fn demo_dry_run_matches_exact_action_and_handles_legacy_repository_configs() {
    let fixture = Fixture::new();
    let legacy = fixture.repo.join(".awb.yml");
    let modern = fixture.repo.join(".awb/config.yml");
    let demo = || {
        fixture
            .rules("worker.dispatch")
            .args(["--fixture", "demo"])
            .output()
            .unwrap()
    };
    assert!(success(demo())
        .contains("Decision: ask\nRule: demo-worker-dispatch\nRationale: user layer"));
    let unmatched = fixture
        .rules("worker.dispatch.extra")
        .args(["--fixture", "demo"])
        .output()
        .unwrap();
    assert!(success(unmatched).contains(r#"Unmatched action: "worker.dispatch.extra""#));

    write(
        &modern,
        "version: 3\npolicy:\n  rules:\n    - id: demo-worker-dispatch\n      decide: deny\n",
    );
    let output = success(demo());
    assert!(output.contains("Decision: deny\nRule: demo-worker-dispatch\nRationale: repository policy tightens ask to deny"));
    assert!(output.contains(&format!("Origin: {}:5:15", modern.display())));
    write(
        &legacy,
        "version: 1\nrules: [{id: demo-worker-dispatch, decide: deny}]\n",
    );
    let equivalent = demo();
    assert!(String::from_utf8_lossy(&equivalent.stderr)
        .contains("equivalent legacy repository configuration"));
    assert_eq!(success(equivalent), output);
    write(
        &legacy,
        "version: 1\nrules: [{id: demo-worker-dispatch, decide: ask}]\n",
    );
    assert!(rejected(demo()).contains("conflicting repository configuration"));
    fs::remove_file(modern).unwrap();
    write(
        &legacy,
        "version: 1\nrules:\n  - id: private-id\n    decide: deny\n",
    );
    let error = rejected(demo());
    assert!(error.contains(":3:9: unknown rule id"));
    assert!(!error.contains("private-id"));
    write(&legacy, "version: 1\nrules: \"\\Uprivate-yaml\"\n");
    let error = rejected(demo());
    assert!(error.contains(":2:9: invalid YAML"), "{error}");
    assert!(!error.contains("private-yaml"));
}

#[test]
fn selected_user_config_is_not_also_a_repository_layer() {
    let fixture = Fixture::new();
    let user_file = fixture.repo.join(".awb/config.yml");
    write(
        &user_file,
        "version: 3\npolicy: {chief_pm: {environment: example-env, thread: example-chief}}\n",
    );
    fs::hard_link(&user_file, fixture.repo.join(".awb.yml")).unwrap();
    let run = fixture
        .rules("inbox.send")
        .arg("--home")
        .arg(&fixture.repo)
        .args([
            "--facts",
            r#"{"intakeEnabled":true,"messageKind":"status"}"#,
        ])
        .output()
        .unwrap();
    assert!(
        run.stderr.is_empty(),
        "{}",
        String::from_utf8_lossy(&run.stderr)
    );
    assert!(success(run).contains("Decision: deny"));
    let demo = fixture
        .rules("worker.dispatch")
        .args(["--fixture", "demo"])
        .env("AWB_HOME", user_file.parent().unwrap())
        .output()
        .unwrap();
    assert!(success(demo).contains("Decision: ask"));
}

#[test]
fn rules_validate_arguments_without_changing_home_or_repository() {
    let fixture = Fixture::new();
    for (facts, expected) in [
        ("{private-fact-data", "--facts must contain a JSON object"),
        ("[]", "facts must be a record"),
        (
            r#"{"intakeEnabled":"true"}"#,
            "invalid value for fact intakeEnabled",
        ),
        (
            r#"{"scheduleOperation":"create"}"#,
            "unknown fact scheduleOperation",
        ),
    ] {
        let error = rejected(
            fixture
                .rules("inbox.send")
                .args(["--facts", facts])
                .output()
                .unwrap(),
        );
        assert!(error.contains(expected));
        assert!(!error.contains("private-fact-data"));
    }
    assert!(fs::read_dir(&fixture.home).unwrap().next().is_none());
    assert_eq!(fs::read_dir(&fixture.repo).unwrap().count(), 1);
}

#[test]
fn mode_uses_winning_absolute_state_directory_and_rejects_roster_authority() {
    let fixture = Fixture::new();
    let winning = fixture.root.join("state/agent-workbench");
    let rejected_mode = fixture
        .awb()
        .args(["mode", "roster"])
        .env("AGENT_WORKBENCH_STATE_HOME", &winning)
        .output()
        .unwrap();
    assert!(rejected(rejected_mode).contains("roster authority is disabled"));
    assert!(!winning.exists());
    let relative = fixture
        .awb()
        .args(["mode", "shadow"])
        .env("AGENT_WORKBENCH_STATE_HOME", "relative")
        .output()
        .unwrap();
    assert!(rejected(relative).contains("absolute"));
    for mode in ["shadow", "legacy"] {
        let output = fixture
            .awb()
            .args(["mode", mode])
            .env("AGENT_WORKBENCH_STATE_HOME", &winning)
            .env("XDG_STATE_HOME", "ignored")
            .output()
            .unwrap();
        assert!(success(output).contains(&format!("lane identity mode: {mode}")));
        let file = fs::read_to_string(winning.join("identity-mode.json")).unwrap();
        let state: Value = serde_json::from_str(&file).unwrap();
        assert_eq!(state["mode"], mode);
        assert!(state["updated_at"].as_str().unwrap().ends_with('Z'));
    }
}
