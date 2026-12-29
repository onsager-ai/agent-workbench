use super::{inspect, inspect_at, state::Paths, Observation};
use serde_json::{json, Map, Value};
use std::{fs, path::Path};
use tempfile::TempDir;

struct Fixture {
    _temp: TempDir,
    paths: Paths,
}

impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().canonicalize().unwrap();
        let state = home.join("state/agent-workbench");
        let t3 = home.join("t3/userdata");
        fs::create_dir_all(&state).unwrap();
        fs::create_dir_all(&t3).unwrap();
        fs::write(t3.join("environment-id"), "env").unwrap();
        let paths = Paths {
            home,
            state,
            t3,
            ambient: None,
        };
        let fixture = Self { _temp: temp, paths };
        fixture.config(json!({}));
        fixture
    }

    fn config(&self, policy: Value) {
        self.write("workers.json", &json!({
            "profile": null, "profiles": {}, "select": [],
            "base": {
                "tiers": {
                    "sol": {"model": "worker-sol", "harness": "codex", "effort": "medium"},
                    "reader": {"model": "worker-reader", "provider": "native-agy", "access": "read-only", "isolation": ["shared"]},
                    "reviewer": {"model": "worker-review", "harness": "codex", "access": "read-only"},
                    "writer": {"model": "worker-writer", "provider": "native-agy", "access": "write"},
                    "deep": {"model": "reserved-deep", "harness": "codex"},
                },
                "ladder": [
                    {"level": "L1", "tiers": ["reader", "reviewer", "writer"]},
                    {"level": "L2", "tiers": ["sol"]},
                    {"level": "L3", "tiers": ["deep"], "approval": "required"},
                ],
                "policy": policy,
            }
        }));
    }

    fn write(&self, relative: &str, value: &Value) {
        let path = self.paths.state.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, value.to_string()).unwrap();
    }

    fn database(&self) -> super::sqlite::Database {
        let path = self.paths.t3.join("statev2.sqlite");
        let db = super::sqlite::Database::create(&path).unwrap();
        for sql in [
            "CREATE TABLE IF NOT EXISTS orchestration_v2_projection_threads (
                thread_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL)",
            "CREATE TABLE IF NOT EXISTS orchestration_v2_projection_provider_threads (
                thread_id TEXT NOT NULL, driver TEXT NOT NULL, owner_node_id TEXT, payload_json TEXT NOT NULL)",
            "CREATE TABLE IF NOT EXISTS orchestration_v2_projection_runs (
                run_id TEXT PRIMARY KEY, thread_id TEXT, status TEXT, payload_json TEXT)",
            "CREATE TABLE IF NOT EXISTS orchestration_v2_projection_messages (
                message_id TEXT PRIMARY KEY, run_id TEXT, payload_json TEXT)",
            "CREATE TABLE IF NOT EXISTS orchestration_v2_projection_subagents (
                subagent_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, origin TEXT, status TEXT, payload_json TEXT)",
            "CREATE TABLE IF NOT EXISTS scheduled_tasks (
                task_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, thread_id TEXT, prompt TEXT NOT NULL,
                schedule_json TEXT NOT NULL, enabled INTEGER NOT NULL, thread_mode TEXT NOT NULL,
                last_run_status TEXT, pending_outcome_message_id TEXT)",
        ] {
            db.query(sql, &[], 0).unwrap();
        }
        db
    }

    fn thread(&self, id: &str, provider: &str, model: &str, parent: Value) {
        let relation = if parent.is_null() {
            Value::Null
        } else {
            json!("subagent")
        };
        let payload = json!({
            "lineage": {"relationshipToParent": relation, "parentThreadId": parent},
            "providerInstanceId": provider, "modelSelection": {"model": model}, "projectId": "project",
        }).to_string();
        self.database()
            .query(
                "INSERT INTO orchestration_v2_projection_threads VALUES (?1, ?2)",
                &[Some(id), Some(&payload)],
                0,
            )
            .unwrap();
    }

    fn map(&self, native: &str, id: &str, driver: &str, owner: Option<&str>) {
        self.database()
            .query(
                "INSERT INTO orchestration_v2_projection_provider_threads VALUES (?1, ?2, ?3, ?4)",
                &[
                    Some(id),
                    Some(driver),
                    owner,
                    Some(&json!({"nativeThreadRef": {"nativeId": native}}).to_string()),
                ],
                0,
            )
            .unwrap();
    }

    fn call(&self, harness: &str, event: Value, tool: &str, input: Value) -> Vec<Observation> {
        inspect_at(
            harness,
            event.as_object().unwrap(),
            tool,
            &input,
            &self.paths,
        )
    }

    fn pretool(&self, event: Value, tool: &str, input: Value) -> super::Inspection {
        let cwd = &self.paths.home;
        let ctx = super::Context::new(
            "codex",
            event.as_object().unwrap(),
            &self.paths,
            None,
            Some(cwd),
        );
        super::inspect_with_context(&ctx, tool, &input, (&[], false, cwd))
    }

    fn live_pretool(&self, mut event: Value, tool: &str, input: Value) -> super::Inspection {
        let cwd = &self.paths.home;
        event["cwd"] = json!(cwd);
        let event = event.as_object().unwrap();
        let ctx = super::Context::load(
            "codex",
            event,
            &self.paths,
            None,
            Some(cwd),
            super::pretool_event(event),
        );
        super::inspect_with_context(&ctx, tool, &input, (&[], false, cwd))
    }
}

fn event() -> Value {
    json!({"session_id": "native"})
}

fn pinned_worker(harness: &str, driver: &str) -> (Fixture, policy::RunChoice) {
    let fixture = Fixture::new();
    fixture.thread("parent", "manager-instance", "manager-model", Value::Null);
    fixture.thread("worker", "worker-instance", "worker-model", json!("parent"));
    let db = fixture.database();
    let session = json!({
        "id": "provider-thread", "providerInstanceId": "worker-instance",
        "nativeThreadRef": {"nativeId": "native", "driver": driver, "strength": "strong"},
    });
    db.query(
        "INSERT INTO orchestration_v2_projection_provider_threads VALUES ('worker', ?1, NULL, ?2)",
        &[Some(driver), Some(&session.to_string())],
        0,
    )
    .unwrap();
    let run = json!({
        "providerThreadId": "provider-thread", "providerInstanceId": "worker-instance",
        "modelSelection": {"instanceId": "worker-instance", "model": "worker-model"},
    });
    db.query(
        "INSERT INTO orchestration_v2_projection_runs VALUES ('run', 'worker', 'running', ?1)",
        &[Some(&run.to_string())],
        0,
    )
    .unwrap();
    let choice = serde_json::from_value(json!({
        "harness": harness, "instance": "worker-instance", "via": "t3", "model": "worker-model",
    }))
    .unwrap();
    (fixture, choice)
}

#[test]
fn run_pin_uses_native_session_and_rejects_conflicting_identity() {
    for (harness, driver) in [("claude", "claudeAgent"), ("codex", "codex")] {
        let (mut fixture, choice) = pinned_worker(harness, driver);
        let verify = |fixture: &Fixture, event: Value, run| {
            super::verify_t3_run_at(event.as_object().unwrap(), &fixture.paths, run, &choice)
        };
        assert_eq!(verify(&fixture, event(), "run"), Some(()));
        assert_eq!(verify(&fixture, event(), "old-run"), None);
        assert_eq!(
            verify(
                &fixture,
                json!({"agent_id": "nested", "session_id": "native"}),
                "run"
            ),
            None
        );
        fixture.paths.ambient = Some("worker".into());
        assert_eq!(
            verify(&fixture, json!({"role": "writer", "run_id": "run"}), "run"),
            None
        );
        fixture.paths.ambient = Some("parent".into());
        assert_eq!(verify(&fixture, event(), "run"), None);
    }
}

#[test]
fn run_pin_rejects_incomplete_or_ambiguous_projection() {
    for sql in [
        "UPDATE orchestration_v2_projection_runs SET status = 'completed'",
        "INSERT INTO orchestration_v2_projection_runs VALUES ('other', 'worker', 'running', '{}')",
        "UPDATE orchestration_v2_projection_runs SET payload_json = json_set(payload_json, '$.modelSelection.model', 'other')",
        "UPDATE orchestration_v2_projection_runs SET payload_json = json_set(payload_json, '$.providerInstanceId', 'other')",
        "UPDATE orchestration_v2_projection_runs SET payload_json = json_set(payload_json, '$.providerThreadId', 'other')",
        "UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.projectId', 'other') WHERE thread_id = 'parent'",
        "UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.lineage.relationshipToParent', 'fork') WHERE thread_id = 'worker'",
        "DELETE FROM orchestration_v2_projection_threads WHERE thread_id = 'parent'",
        "INSERT INTO orchestration_v2_projection_provider_threads SELECT 'parent', driver, NULL, payload_json FROM orchestration_v2_projection_provider_threads",
        "INSERT INTO orchestration_v2_projection_provider_threads SELECT thread_id, driver, 'native-subagent', payload_json FROM orchestration_v2_projection_provider_threads",
    ] {
        let (fixture, choice) = pinned_worker("codex", "codex");
        fixture.database().query(sql, &[], 0).unwrap();
        assert_eq!(
            super::verify_t3_run_at(event().as_object().unwrap(), &fixture.paths, "run", &choice),
            None,
            "{sql}"
        );
    }
}

fn outcome(findings: &[Observation], rule: &str, kind: &str) -> bool {
    findings
        .iter()
        .any(|finding| finding.0.rule().id == rule && finding.0.audit_outcome() == kind)
}

fn blocked(findings: &[Observation], rule: &str) {
    assert!(outcome(findings, rule, "block"), "{findings:?}");
}

fn allowed(findings: &[Observation]) {
    assert!(
        !findings.iter().any(|finding| finding.0.denies()),
        "{findings:?}"
    );
}

fn codex_shell(
    fixture: &Fixture,
    harness: &str,
    event: Value,
    sources: &[&str],
    default_shell: bool,
) -> (super::Observations, super::Effects) {
    let cwd = &fixture.paths.home;
    let ctx = super::Context::new(
        harness,
        event.as_object().unwrap(),
        &fixture.paths,
        None,
        Some(cwd),
    );
    let parsed: Vec<_> = sources
        .iter()
        .map(|source| crate::shell::inspect_with_admission(source, cwd, None, "posix").1)
        .collect();
    let commands: Vec<_> = parsed.iter().map(|command| &command.codex).collect();
    let mut effects = super::Effects::default();
    let findings = super::evaluate(
        &ctx,
        "exec_command",
        &json!({}),
        Some(&mut effects),
        (&commands, default_shell, cwd),
    );
    (findings, effects)
}

#[test]
fn codex_shell_checks_flag_precedence_and_nested_invocations() {
    let fixture = Fixture::new();
    let run = |source: &str| codex_shell(&fixture, "codex", event(), &[source], true).0;
    for source in [
        "codex --full-auto exec -m worker-sol 'Review.'",
        "codex -s workspace-write e -s read-only -m worker-sol 'Review.'",
        "codex exec -s=danger-full-access -s read-only -m worker-sol 'Review.'",
        "codex exec -c 'sandbox_mode=\"danger-full-access\"' -m worker-sol 'Review.'",
        "printf ok | codex exec -sdanger-full-access -m worker-sol 'Review.'",
        "sh -c 'codex --yolo exec -m worker-sol Review.'",
        "timeout --signal TERM 30 codex exec -s '' -m worker-sol 'Review.'",
    ] {
        blocked(&run(source), "worker-sandbox");
    }
    blocked(
        &run("codex exec -mworker-review 'Review.'"),
        "reviewer-isolation",
    );
    blocked(
        &run("printf ok; codex exec --model=org/auto-reserved-deep 'Inspect.'"),
        "l3-approval",
    );
    blocked(
        &run("sh -c 'codex exec -cmodel=claude-opus-5-5 Review.'"),
        "l3-approval",
    );
    allowed(&run("codex -m reserved-deep exec -m worker-sol 'Inspect.'"));
    allowed(&run(
        "codex exec -m worker-sol -c model=reserved-deep 'Inspect.'",
    ));
    allowed(&run("printf '%s' 'codex exec --yolo -m reserved-deep'"));
    allowed(&run(
        "cat <<'EXAMPLE'\ncodex exec --yolo -m reserved-deep\nEXAMPLE",
    ));
    assert!(outcome(
        &run("codex exec 'Inspect.'"),
        "inherited-model",
        "advisory"
    ));
    assert!(outcome(
        &run("codex exec --unknown -m worker-sol 'Inspect.'"),
        "inherited-model",
        "advisory"
    ));
    assert!(outcome(
        &run("codex exec -m unlisted 'Inspect.'"),
        "delegation-tier",
        "advisory"
    ));
    assert!(outcome(
        &run("codex exec -m worker-sol -c model_reasoning_effort=high 'Inspect.'"),
        "worker-effort",
        "advisory"
    ));
    let (findings, _) = codex_shell(
        &fixture,
        "codex",
        json!({"model": "reserved-deep"}),
        &["codex exec -m inherit 'Inspect.'"],
        true,
    );
    blocked(&findings, "l3-approval");
}

#[test]
fn only_a_standalone_literal_codex_review_can_use_the_read_exception() {
    let fixture = Fixture::new();
    fixture.thread("reviewer-child", "codex", "worker-review", json!("manager"));
    fixture.map("native", "reviewer-child", "codex", None);
    let base = "codex exec -m worker-review -s read-only --disable apps --disable plugins --disable skill_mcp_dependency_install";
    let review = format!("{base} 'Review.'");
    let document = format!("{base} - <<'BRIEF'\n$(git push origin main)\nBRIEF\n");
    let run = |harness: &str, source: &str, default_shell| {
        codex_shell(&fixture, harness, event(), &[source], default_shell)
    };
    for command in [
        &review,
        &document,
        &document.replace("<<", "0<<"),
        &format!("cd . && {review}"),
        &format!("timeout 30 {review}"),
    ] {
        let (findings, effects) = run("codex", command.as_str(), true);
        allowed(&findings);
        assert!(effects.codex_shell_read, "{command}");
    }
    for command in [
        format!("{base} \"$PROMPT\""),
        format!("{base} --add-dir . 'Review.'"),
        format!("{base} - <<BRIEF\nReview.\nBRIEF\n"),
        document.replace("<<", "3<<"),
        format!("{base} review"),
        format!("{review} > report"),
        format!("{review}; git status"),
        format!("{document}git status"),
        format!("command {review}"),
        format!("cd .; {review}"),
        format!("cd missing-directory && {review}"),
        review.replace("--disable plugins ", ""),
        review.replace("codex exec", "codex e"),
        review.replace("codex exec", "codex -m reserved-deep exec"),
    ] {
        let (findings, effects) = run("codex", &command, true);
        blocked(&findings, "read-only-worker");
        assert!(!effects.codex_shell_read, "{command}");
    }
    let (findings, effects) = run("codex", &review, false);
    blocked(&findings, "read-only-worker");
    assert!(!effects.codex_shell_read);
    let (findings, _) = run("antigravity", &review, true);
    blocked(&findings, "read-only-worker");
    assert!(findings
        .iter()
        .any(|(_, reason)| reason.contains("cannot verify that this Codex launch disables MCP")));
    blocked(
        &run("antigravity", "codex review --uncommitted", true).0,
        "read-only-worker",
    );
    let (findings, effects) = run("antigravity", "codex exec review -h", true);
    allowed(&findings);
    assert!(effects.codex_shell_read);
}

#[test]
fn codex_shell_uses_the_effective_directory_and_protects_missing_policy() {
    let fixture = Fixture::new();
    let restricted = fixture.paths.home.join("restricted");
    fs::create_dir(&restricted).unwrap();
    let mut bundle = fixture.paths.json("workers.json", 65536).unwrap();
    bundle["profiles"]["restricted"] = bundle["base"].clone();
    bundle["profiles"]["restricted"]["ladder"][1]["approval"] = json!("required");
    bundle["select"] = json!([{"path": restricted, "profile": "restricted"}]);
    fixture.write("workers.json", &bundle);
    let run = |source: &str| codex_shell(&fixture, "codex", event(), &[source], true).0;
    allowed(&run("codex exec -m worker-sol 'Inspect.'"));
    for command in [
        "cd ./restricted && codex exec -m worker-sol 'Inspect.'",
        "cd ./restricted; codex exec -m worker-sol 'Inspect.'",
        "codex exec --cd=restricted -m worker-sol 'Inspect.'",
        "codex -C=restricted exec -m worker-sol 'Inspect.'",
    ] {
        blocked(&run(command), "l3-approval");
    }
    fs::remove_file(fixture.paths.state.join("workers.json")).unwrap();
    let unprotected = run("codex exec -s workspace-write -m worker-sol 'Inspect.'");
    allowed(&unprotected);
    assert!(outcome(
        &unprotected,
        "worker-config-unavailable",
        "advisory"
    ));
    blocked(
        &run("codex exec -s read-only -m worker-sol 'Inspect.'"),
        "worker-config",
    );
}

#[test]
fn codex_shell_receipts_match_only_common_references_across_command_fields() {
    let fixture = Fixture::new();
    let command = "codex exec -m reserved-deep 'L3 approval: decision:104'";
    let alternative = "codex e -m reserved-deep 'L3 approval: Decision #104'";
    let undocumented = "codex exec -m reserved-deep 'Inspect.'";
    let unrecognized = "codex exec -m reserved-deep 'L3 approval: https://example.test/private'";
    let run = |sources: &[&str]| codex_shell(&fixture, "codex", event(), sources, true);
    let (findings, effects) = run(&[command, alternative]);
    allowed(&findings);
    assert_eq!(
        effects.approvals_used,
        [json!({"rule": "l3-approval", "group": "hard", "decision_ref": "decision:104"})]
    );
    assert!(run(&[command, "pwd"]).1.approvals_used.is_empty());
    assert!(run(&[command, unrecognized]).1.approvals_used.is_empty());
    let (findings, effects) = run(&[unrecognized]);
    allowed(&findings);
    assert_eq!(
        effects.approvals_used,
        [json!({"rule": "l3-approval", "group": "hard", "decision_ref": null})]
    );
    let (findings, effects) = run(&[command, undocumented]);
    blocked(&findings, "l3-approval");
    assert!(effects.approvals_used.is_empty());
    let document = "codex exec -m reserved-deep - 0<<'BRIEF'\nL3 approval: decision:104\nBRIEF\n";
    allowed(&run(&[document]).0);
    blocked(&run(&[&document.replace("0<<", "3<<")]).0, "l3-approval");
}

#[test]
fn enrolled_standalone_codex_is_bound_to_the_trusted_state_argument() {
    let fixture = Fixture::new();
    let args = json!({});
    let mut native = Map::new();
    native.insert("session_id".into(), json!("native"));
    native.insert("role".into(), json!("Manager"));
    native.insert("state".into(), json!(fixture.paths.state));
    let other = Fixture::new();
    fixture.write("codex-managers.json", &json!({"sessions": ["native"]}));
    let check = |root: &Path| {
        inspect(
            "codex",
            &native,
            "request_secret",
            &args,
            &fixture.paths.home,
            root,
        )
    };
    allowed(&check(&fixture.paths.state));
    blocked(&check(&other.paths.state), "worker-secret");
    native.insert("agent_type".into(), json!("Manager"));
    blocked(
        &inspect(
            "codex",
            &native,
            "request_secret",
            &args,
            &fixture.paths.home,
            &fixture.paths.state,
        ),
        "worker-secret",
    );
}

#[test]
fn native_t3_mapping_rejects_children_ambiguity_and_missing_projection() {
    let fixture = Fixture::new();
    fixture.write(
        "codex-managers.json",
        &json!({"sessions": ["native"], "threads": ["owner"]}),
    );
    fixture.thread("owner", "codex", "worker-sol", Value::Null);
    fixture.thread("child", "codex", "worker-review", json!("owner"));
    let call = || fixture.call("codex", event(), "request_secret", json!({}));
    fixture.map("native", "owner", "codex", None);
    allowed(&call());
    fixture.map("native", "child", "claudeAgent", None);
    fixture.map("native", "child", "codex", Some("remote"));
    allowed(&call());
    fixture.map("native", "child", "codex", None);
    blocked(&call(), "worker-secret");

    fixture.map("unprojected", "gone", "codex", None);
    fixture.write("codex-managers.json", &json!({"sessions": ["unprojected"]}));
    blocked(
        &fixture.call(
            "codex",
            json!({"session_id": "unprojected"}),
            "request_secret",
            json!({}),
        ),
        "worker-secret",
    );
}

#[test]
fn mapped_read_only_tier_wins_over_native_markers_and_worker_sends_queue() {
    let fixture = Fixture::new();
    fixture.thread("parent", "codex", "worker-sol", Value::Null);
    fixture.thread("child", "codex", "worker-review", json!("parent"));
    fixture.map("native", "child", "codex", None);
    let misleading = json!({"session_id": "native", "agent_type": "sol", "model": "worker-sol"});
    blocked(
        &fixture.call("codex", misleading.clone(), "apply_patch", json!("patch")),
        "read-only-worker",
    );
    blocked(
        &fixture.call(
            "codex",
            misleading.clone(),
            "mcp__t3_code_direct__t3_thread_send",
            json!({"threadId": "parent", "message": "done", "mode": "steer"}),
        ),
        "worker-send-mode",
    );
    allowed(&fixture.call(
        "codex",
        misleading,
        "mcp__t3_code__t3_thread_send",
        json!({"threadId": "parent", "message": "done", "mode": "queue"}),
    ));
    allowed(&fixture.call("codex", event(), "t3_thread_send",
        json!({"threadId": "parent", "environmentId": "another-environment", "message": "done", "mode": "auto"})));
}

#[test]
fn antigravity_requires_enrollment_and_a_resolved_writer_tier() {
    let mut fixture = Fixture::new();
    fixture.write(
        "antigravity-managers.json",
        &json!({"threads": ["manager", "reader", "wrong-host"]}),
    );
    fixture.thread("manager", "native-agy", "worker-writer", Value::Null);
    fixture.thread("reader", "native-agy", "worker-reader", json!("manager"));
    fixture.thread("writer", "native-agy", "worker-writer", json!("manager"));
    fixture.thread("wrong-host", "codex", "worker-sol", Value::Null);
    for (id, allowed_edit) in [
        ("manager", true),
        ("reader", false),
        ("writer", true),
        ("wrong-host", false),
    ] {
        fixture.paths.ambient = Some(id.into());
        let result = fixture.call(
            "antigravity",
            json!({"conversationId": "manager"}),
            "write_to_file",
            json!({}),
        );
        if allowed_edit {
            allowed(&result);
        } else {
            blocked(&result, "read-only-worker");
        }
        let result = fixture.call(
            "antigravity",
            json!({"conversationId": "manager"}),
            "request_secret",
            json!({}),
        );
        if id == "manager" {
            allowed(&result);
        } else {
            blocked(&result, "worker-secret");
        }
    }
}

#[cfg(unix)]
#[test]
fn symlink_or_group_writable_enrollment_grants_no_authority() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let fixture = Fixture::new();
    let target = fixture.paths.state.join("other.json");
    let path = fixture.paths.state.join("codex-managers.json");
    fs::write(&target, br#"{"sessions":["native"]}"#).unwrap();
    symlink(target, &path).unwrap();
    blocked(
        &fixture.call("codex", event(), "request_secret", json!({})),
        "worker-secret",
    );
    fs::remove_file(&path).unwrap();
    fixture.write("codex-managers.json", &json!({"sessions": ["native"]}));
    fs::set_permissions(&path, fs::Permissions::from_mode(0o662)).unwrap();
    blocked(
        &fixture.call("codex", event(), "request_secret", json!({})),
        "worker-secret",
    );
}

#[test]
fn delegation_enforces_opt_in_approval_read_only_isolation_and_model_tier() {
    let fixture = Fixture::new();
    let tool = "mcp__t3_code__delegate_task";
    let call = |input| fixture.call("claude", event(), tool, input);
    let worker = json!({"target": {"model": "worker-sol", "options": {"reasoningEffort": "high"}}});
    let result = call(worker);
    allowed(&result);
    assert!(outcome(&result, "worker-effort", "advisory"));
    blocked(
        &call(
            json!({"target": {"model": "worker-reader", "providerInstanceId": "native-agy"},
        "isolation": "worktree"}),
        ),
        "reviewer-isolation",
    );
    allowed(&call(
        json!({"target": {"model": "worker-reader", "providerInstanceId": "native-agy"},
        "isolation": "shared", "runtimeMode": "approval-required"}),
    ));
    blocked(
        &call(json!({"target": {"model": "worker-deep"}, "runtimeMode": "full-access"})),
        "worker-config",
    );
    blocked(
        &call(
            json!({"target": {"model": "reserved-deep"}, "task": "L3 approval: https://example.com"}),
        ),
        "l3-approval",
    );
    blocked(
        &call(json!({"target": {"model": "reserved-deep"},
        "task": "L3 approval: decision:13\nL3 approval: decision:14"})),
        "l3-approval",
    );
    allowed(&call(
        json!({"target": {"model": "reserved-deep"}, "task": "L3 approval: decision:13"}),
    ));
}

#[test]
fn batch_launch_checks_each_model_and_configure_uses_exact_local_pair() {
    let fixture = Fixture::new();
    fixture.write("codex-managers.json", &json!({"sessions": ["native"]}));
    fixture
        .config(json!({"manager_model_pairs": [{"thread": "managed", "model": "reserved-deep"}]}));
    let launch = |second_prompt| {
        fixture.call("codex", event(), "mcp__t3_code_direct__create_threads", json!({
        "threads": [
            {"target": {"environmentId": "env", "projectId": "project", "model": "reserved-deep"}, "prompt": "L3 approval: decision:1"},
            {"target": {"environmentId": "env", "projectId": "project", "model": "reserved-deep"}, "prompt": second_prompt}
        ],
    }))
    };
    blocked(&launch("Proceed."), "l3-approval");
    allowed(&launch("L3 approval: decision:2"));
    let configure = |environment| {
        fixture.call("codex", event(), "t3_thread_configure",
        json!({"threadId": "managed", "environmentId": environment, "modelSelection": {"model": "reserved-deep"}}))
    };
    allowed(&configure("env"));
    blocked(&configure("remote"), "l3-approval");
}

#[test]
fn legacy_turn_cap_and_stop_settings_do_not_activate_blocking() {
    let fixture = Fixture::new();
    fixture.write("codex-managers.json", &json!({"sessions": ["native"]}));
    fixture.config(json!({
        "manager_turn_cap_mode": "block",
        "stop_classifier": {"model": "fixture", "url": "https://example.invalid/classify"}
    }));
    let mut event = json!({
        "session_id": "native", "turn_id": "turn1",
        "hook_event_name": "UserPromptSubmit", "prompt": "Read the docs."
    });
    fixture.call("codex", event.clone(), "", Value::Null);
    event["hook_event_name"] = json!("PreToolUse");
    for count in 1..=6 {
        let findings = fixture.call(
            "codex",
            event.clone(),
            "Read",
            json!({"file_path": "README.md"}),
        );
        allowed(&findings);
        assert_eq!(
            outcome(&findings, "manager-work-limit", "advisory"),
            count > 5
        );
    }
    event["hook_event_name"] = json!("Stop");
    event["last_assistant_message"] = json!("Should I proceed?");
    assert!(fixture.call("codex", event, "", Value::Null).is_empty());
}

#[test]
fn native_browser_grant_is_private_current_and_bound_to_one_harness() {
    let fixture = Fixture::new();
    fixture.write("codex-managers.json", &json!({"sessions": ["native"]}));
    fixture
        .config(json!({"browser": {"profiles": {"bot": {"urls": ["https://example.com/root"]}}}}));
    let event = json!({"session_id": "native", "turn_id": "turn1"});
    let open =
        json!({"profileId": "bot", "reuseExistingTab": false, "url": "https://example.com/root/a"});
    let preview =
        |harness, event, input| fixture.call(harness, event, "mcp__t3_code__preview_open", input);
    blocked(
        &preview("codex", event.clone(), open.clone()),
        "browser-grant",
    );

    fixture.call("codex", json!({"hook_event_name": "UserPromptSubmit", "session_id": "native",
        "turn_id": "turn1", "prompt": "Manager work approval: decision:31\nBrowser task: bot https://example.com/root"}),
        "", Value::Null);
    allowed(&preview("codex", event.clone(), open.clone()));
    blocked(
        &preview("claude", event.clone(), open.clone()),
        "browser-grant",
    );
    blocked(
        &preview(
            "codex",
            json!({"session_id": "native", "turn_id": "turn2"}),
            open,
        ),
        "browser-grant",
    );
    blocked(
        &fixture.call(
            "codex",
            event.clone(),
            "mcp__t3_code__preview_navigate",
            json!({"url": "https://example.com/root/%2e%2e/private"}),
        ),
        "browser-url",
    );
    blocked(
        &fixture.call("codex", event, "mcp__t3_code__preview_evaluate", json!({})),
        "browser-evaluate",
    );
}

#[test]
fn schedule_requires_current_manager_binding_and_rejects_equivalent_or_running_tasks() {
    let mut fixture = Fixture::new();
    fixture.thread("manager", "codex", "worker-sol", Value::Null);
    fixture.map("native", "manager", "codex", None);
    fixture.write("codex-managers.json", &json!({"threads": ["manager"]}));
    fixture.paths.ambient = Some("manager".into());
    let call = |tool, input| fixture.call("codex", event(), tool, input);
    let fresh = json!({"prompt": "same", "schedule": {"type": "interval", "everyMs": 40_000}});
    allowed(&call("schedule_task", fresh.clone()));
    blocked(
        &call(
            "schedule_task",
            json!({"projectId": "other", "schedule": {"type": "interval", "everyMs": 60_000}}),
        ),
        "schedule-scope",
    );
    let db = fixture.database();
    db.query(
        "INSERT INTO scheduled_tasks VALUES ('task', 'project', 'manager', 'same', ?1, 1,
        'current_thread', NULL, NULL)",
        &[Some(r#"{"type":"interval","everyMs":60000}"#)],
        0,
    )
    .unwrap();
    blocked(&call("schedule_task", fresh.clone()), "schedule-duplicate");
    allowed(&call(
        "schedule_task",
        json!({"enabled": false, "scheduledTaskId": "task"}),
    ));
    db.query(
        "INSERT INTO orchestration_v2_projection_runs VALUES ('run', 'manager', 'queued', ?1)",
        &[Some(r#"{"userMessageId":"msg"}"#)],
        0,
    )
    .unwrap();
    db.query(
        "INSERT INTO orchestration_v2_projection_messages VALUES ('msg', 'run', ?1)",
        &[Some(r#"{"scheduledTaskId":"task"}"#)],
        0,
    )
    .unwrap();
    blocked(
        &call("run_scheduled_task_now", json!({"taskId": "task"})),
        "schedule-overlap",
    );
    db.query(
        "UPDATE orchestration_v2_projection_runs SET status = 'running'",
        &[],
        0,
    )
    .unwrap();
    blocked(&call("schedule_task", fresh), "schedule-loop");
    allowed(&call(
        "delete_scheduled_task",
        json!({"scheduledTaskId": "task"}),
    ));
}

#[test]
fn inbox_and_thread_observation_advice_does_not_log_payload() {
    let fixture = Fixture::new();
    fixture.write("codex-managers.json", &json!({"sessions": ["native"]}));
    fixture.config(json!({
        "chief_pm": {"environment": "env", "thread": "chief"},
        "inbox_intake": {"coordinator": {"environment": "env", "thread": "inbox"}},
        "thread_limits": {"list_limit": 2, "read_limit": 3, "run_limit": 1}
    }));
    let result = fixture.call("codex", event(), "t3_thread_send",
        json!({"threadId": "chief", "mode": "queue", "message": "private context\n-- WB_MSG kind=progress re=none"}));
    allowed(&result);
    assert!(outcome(&result, "chief-inbox", "advisory"));
    assert!(!format!("{result:?}").contains("private context"));
    let result = fixture.call(
        "codex",
        event(),
        "mcp__t3-code__t3_thread_list",
        json!({"limit": 3, "settled": false}),
    );
    allowed(&result);
    assert!(outcome(&result, "thread-observation", "advisory"));
}

#[test]
fn shadow_roster_never_grants_privileges() {
    let fixture = Fixture::new();
    fixture.thread("roster-owned", "codex", "worker-sol", Value::Null);
    fixture.map("native", "roster-owned", "codex", None);
    fixture.write("identity-mode.json", &json!({"mode": "shadow"}));
    fixture.write("roster.json", &json!({
        "schema": "ostrom-roster/v1", "generation": 1,
        "generated_at": "2026-12-25T08:30:00Z", "as_of": "2026-12-25T08:30:00Z",
        "lanes": [{"id": "owner", "name": "Owner", "state": "active", "role": "lane", "host": "fixture",
            "env": "env", "thread": "roster-owned", "harness": "codex", "previous_threads": [], "paths": [], "repos": []}]
    }));
    blocked(
        &fixture.call("codex", event(), "request_secret", json!({})),
        "worker-secret",
    );
    let shadow = fs::read_to_string(fixture.paths.state.join("roster-shadow.jsonl")).unwrap();
    let shadow: Value = serde_json::from_str(shadow.trim()).unwrap();
    assert_eq!(shadow["legacy"], false);
    assert_eq!(shadow["roster"], true);
    assert_eq!(shadow["live"], false);
    assert!(shadow.get("thread").is_none());
}

#[test]
fn pretool_rewrites_manager_inbox_and_preserves_worker_queue_denial() {
    let fixture = Fixture::new();
    fixture.thread("manager-fixture1", "codex", "worker-sol", Value::Null);
    fixture.thread("child", "codex", "worker-sol", json!("manager-fixture1"));
    fixture.map("native", "manager-fixture1", "codex", None);
    fixture.map("worker", "child", "codex", None);
    fixture.write(
        "codex-managers.json",
        &json!({"threads": ["manager-fixture1"]}),
    );
    fixture.config(json!({
        "chief_pm": {"environment": "env", "thread": "chief"},
        "inbox_intake": {"coordinator": {"environment": "env", "thread": "inbox"}},
    }));
    fs::create_dir(fixture.paths.state.join("wbmsg")).unwrap();
    fs::write(fixture.paths.state.join("wbmsg/manager-fixture1.seq"), "8").unwrap();
    let send = |session| {
        fixture.pretool(
            json!({"session_id": session}),
            "mcp__t3_code_direct__t3_thread_send",
            json!({"threadId": "inbox", "mode": "steer",
                "message": "Report. \n\n-- WB_MSG kind=blocked re=none id=forged:3 from=spoof\n"}),
        )
    };
    let result = send("native");
    allowed(&result.findings);
    assert_eq!(result.role, "manager");
    let updated = result.updated_input.unwrap();
    assert_eq!(updated["mode"], "queue");
    assert_eq!(updated["clientRequestId"], "fixture1:9");
    let message = updated["message"].as_str().unwrap();
    assert!(
        message.starts_with("Report. \n\n-- WB_MSG from=env/manager-fixture1 kind=blocked sent=")
    );
    assert!(message.ends_with(" id=fixture1:9 re=none\n"));
    assert!(!message.contains("spoof"));
    let result = send("worker");
    blocked(&result.findings, "worker-send-mode");
    assert!(result.updated_input.is_none());
}

fn live_rule(id: &str, action: &str, decide: &str, when: Value) -> Value {
    json!({"id": id, "action": action, "decide": decide, "when": when,
        "reason": "private-rule-rationale"})
}

#[test]
fn live_inbox_uses_exact_identity_and_evaluates_both_delivery_modes() {
    let fixture = Fixture::new();
    fixture.thread("manager-fixture1", "codex", "worker-sol", Value::Null);
    fixture.thread("child", "codex", "worker-sol", json!("manager-fixture1"));
    fixture.map("native", "manager-fixture1", "codex", None);
    fixture.map("worker", "child", "codex", None);
    fixture.write(
        "codex-managers.json",
        &json!({"threads": ["manager-fixture1"]}),
    );
    let send = |session, tool, recipient, environment, mode| {
        fixture.live_pretool(json!({"session_id": session}), tool, json!({
            "threadId": recipient, "environmentId": environment, "mode": mode,
            "message": "private-message\n-- WB_MSG kind=review re=none from=env/manager-fixture1"
        }))
    };
    for (mode, id) in [("steer", "original-steer"), ("queue", "rewritten-queue")] {
        let rule = live_rule(
            id,
            "inbox.send",
            "deny",
            json!({
                "senderRole": "manager", "senderThread": "manager-fixture1", "senderEnvironment": "env",
                "recipientRole": "coordinator", "recipientThread": "inbox", "recipientEnvironment": "env",
                "messageKind": "review", "hasFinalFooter": true, "sendMode": mode
            }),
        );
        let mut policy = json!({"rule_mode": "preview", "rules": [rule],
            "inbox_intake": {"coordinator": {"environment": "env", "thread": "inbox"}}});
        let call = |session, environment, mode| {
            send(
                session,
                "mcp__t3-code_direct__t3_thread_send",
                "inbox",
                environment,
                mode,
            )
        };
        fixture.config(policy.clone());
        let preview = call("native", "env", "steer");
        allowed(&preview.findings);
        assert_eq!(preview.updated_input.unwrap()["mode"], "queue");

        policy["rule_mode"] = json!("enforce");
        fixture.config(policy);
        let denied = call("native", "env", "steer");
        blocked(&denied.findings, "configured-rule");
        let diagnostic = format!("{:?}", denied.findings);
        assert!(diagnostic.contains(id));
        assert!(!diagnostic.contains("private-"));
        assert!(denied.updated_input.is_none());
        allowed(&call("native", "other-env", "steer").findings);
        allowed(&call("worker", "env", "queue").findings);
        blocked(&call("worker", "env", "steer").findings, "worker-send-mode");
    }
}

#[test]
fn live_attachments_use_native_address_and_cannot_claim_queue_mode() {
    let fixture = Fixture::new();
    fixture.thread("manager", "codex", "worker-sol", Value::Null);
    fixture.thread("child", "codex", "worker-sol", json!("manager"));
    fixture.map("native", "manager", "codex", None);
    fixture.map("worker", "child", "codex", None);
    fixture.write("codex-managers.json", &json!({"threads": ["manager"]}));
    fixture.config(json!({"rule_mode": "enforce", "rules": [
        live_rule("no-self-send", "inbox.send", "deny", json!({
            "recipientThread": "manager", "recipientEnvironment": "env", "sendMode": "auto"
        })),
        live_rule("irrelevant-allow", "inbox.send", "allow", json!({"senderRole": "worker"}))
    ]}));
    let send = |session, input| {
        fixture.live_pretool(
            json!({"session_id": session}),
            "mcp_t3-code_t3_thread_send_attachments",
            input,
        )
    };
    for input in [
        json!({"attachments": []}),
        json!({"threadId": null, "attachments": []}),
    ] {
        let own = send("native", input);
        blocked(&own.findings, "configured-rule");
        assert!(format!("{:?}", own.findings).contains("no-self-send"));
    }
    let other = send("native", json!({"threadId": "other", "attachments": []}));
    allowed(&other.findings);
    assert!(other.updated_input.is_none());
    let parent = send(
        "worker",
        json!({"threadId": "manager", "mode": "queue", "attachments": []}),
    );
    blocked(&parent.findings, "worker-send-mode");
}

#[test]
fn live_inbox_checks_the_footer_produced_by_stamping() {
    let fixture = Fixture::new();
    fixture.thread("parent", "codex", "worker-sol", Value::Null);
    fixture.thread("child-worker01", "codex", "worker-sol", json!("parent"));
    fixture.map("native", "child-worker01", "codex", None);
    fixture.config(json!({"rule_mode": "enforce", "rules": [live_rule(
        "no-worker-decisions", "inbox.send", "deny", json!({
            "senderRole": "worker", "messageKind": "decision", "hasFinalFooter": true
        })
    )]}));
    let result = fixture.live_pretool(
        event(),
        "t3_thread_send",
        json!({
            "threadId": "peer", "message": "Update.\n-- WB_MSG kind= re=none", "mode": "queue"
        }),
    );
    blocked(&result.findings, "configured-rule");
    assert!(result.updated_input.is_none());
}

#[test]
fn live_queue_edit_and_promotion_use_actual_modes_and_available_facts() {
    let fixture = Fixture::new();
    fixture.config(json!({"rule_mode": "enforce", "rules": [
        live_rule("no-progress-delivery", "inbox.send", "deny", json!({
            "recipientThread": "restricted", "messageKind": "progress", "sendMode": ["queue", "steer"]
        }))
    ]}));
    let queue = |action, text| {
        fixture.live_pretool(
            event(),
            "mcp__t3_code__t3_queue",
            json!({
                "action": action, "threadId": "restricted", "queuedRunId": "run", "text": text
            }),
        )
    };
    blocked(
        &queue("edit", "Update.\n-- WB_MSG kind=progress re=none").findings,
        "configured-rule",
    );
    allowed(&queue("edit", "Result.\n-- WB_MSG kind=result re=none").findings);
    let promotion = queue("promote_to_steer", "Attempt to supply a result.");
    blocked(&promotion.findings, "configured-rule");
    assert!(format!("{:?}", promotion.findings).contains("required facts"));
    allowed(&queue("cancel", "").findings);
}

#[test]
fn built_in_inbox_guards_cover_non_text_delivery_in_default_and_preview_modes() {
    let fixture = Fixture::new();
    fixture.thread("manager", "codex", "worker-sol", Value::Null);
    fixture.thread("parent", "codex", "worker-sol", Value::Null);
    fixture.thread("child", "codex", "worker-sol", json!("parent"));
    fixture.map("native", "manager", "codex", None);
    fixture.map("worker", "child", "codex", None);
    fixture.write("codex-managers.json", &json!({"threads": ["manager"]}));
    let mut policy = json!({
        "chief_pm": {"environment": "env", "thread": "chief"},
        "inbox_intake": {"coordinator": {"environment": "env", "thread": "manager"}},
        "rules": [live_rule("deny-edit", "inbox.send", "deny", json!({"sendMode": "queue"}))]
    });
    let call =
        |session, tool, input| fixture.live_pretool(json!({"session_id": session}), tool, input);
    for rule_mode in [None, Some("preview")] {
        if let Some(mode) = rule_mode {
            policy["rule_mode"] = json!(mode);
        }
        fixture.config(policy.clone());
        let mut config = fixture.paths.json("workers.json", 65536).unwrap();
        config["base"]["routing"] =
            json!({"chief": {"allowed_senders": []}, "failover": {"audit": true}});
        fixture.write("workers.json", &config);

        let attachments = "t3_thread_send_attachments";
        let manager_attachment = call(
            "native",
            attachments,
            json!({
                "threadId": null, "environmentId": "remote", "mode": "queue", "attachments": []
            }),
        );
        blocked(&manager_attachment.findings, "chief-inbox");
        assert!(manager_attachment.updated_input.is_none());
        let worker_attachment = call(
            "worker",
            attachments,
            json!({
                "threadId": "parent", "attachments": []
            }),
        );
        blocked(&worker_attachment.findings, "worker-send-mode");

        for (session, thread, rule) in [
            ("native", Value::Null, "chief-inbox"),
            ("worker", json!("parent"), "worker-send-mode"),
        ] {
            let promotion = call(
                session,
                "t3_queue",
                json!({
                    "action": "promote_to_steer", "threadId": thread, "environmentId": null,
                    "queuedRunId": "run", "targetRunId": "active", "mode": "queue"
                }),
            );
            blocked(&promotion.findings, rule);
            assert!(promotion.updated_input.is_none());
        }
        let queued_edit = call(
            "native",
            "t3_queue",
            json!({
                "action": "edit", "environmentId": null, "queuedRunId": "run", "mode": "steer",
                "text": "Corrected fixture message."
            }),
        );
        allowed(&queued_edit.findings);
        assert!(!outcome(&queued_edit.findings, "wb-msg-footer", "advisory"));
        assert!(queued_edit.updated_input.is_none());

        let failover_edit = call(
            "native",
            "t3_queue",
            json!({
                "action": "edit", "environmentId": null, "threadId": "chief", "queuedRunId": "run",
                "text": "AWB Chief failover: Coordinator unavailable\nFixture.\n-- WB_MSG kind=alert re=none"
            }),
        );
        blocked(&failover_edit.findings, "chief-routing-failover");
        assert!(failover_edit.required_failover.is_none());
    }
}

#[test]
fn inbox_defaults_distinguish_null_from_malformed_or_ambiguous_routing() {
    let mut fixture = Fixture::new();
    fixture.thread("manager", "codex", "worker-sol", Value::Null);
    fixture.map("native", "manager", "codex", None);
    fixture.config(json!({"rule_mode": "enforce", "rules": [live_rule(
        "auto-here", "inbox.send", "deny", json!({
            "recipientThread": "peer", "recipientEnvironment": "env", "sendMode": "auto"
        })
    )]}));
    for input in [
        json!({"threadId": "peer", "message": "Fixture."}),
        json!({"threadId": "peer", "environmentId": null, "mode": null, "message": "Fixture."}),
    ] {
        let result = fixture.live_pretool(event(), "t3_thread_send", input);
        blocked(&result.findings, "configured-rule");
        assert!(format!("{:?}", result.findings).contains("auto-here"));
    }
    let malformed = [
        (
            "t3_thread_send",
            json!({"threadId": "peer", "mode": false, "message": "Fixture."}),
        ),
        (
            "t3_thread_send",
            json!({"threadId": null, "message": "Fixture."}),
        ),
        (
            "t3_queue",
            json!({"action": "edit", "threadId": null, "environmentId": "remote",
            "queuedRunId": "run", "text": "Fixture."}),
        ),
        (
            "t3_queue",
            json!({"action": "edit", "threadId": "peer", "environmentId": " env ",
            "queuedRunId": "run", "text": "Fixture."}),
        ),
        (
            "t3_thread_send_attachments",
            json!({"threadId": 42, "attachments": []}),
        ),
    ];
    fs::remove_file(fixture.paths.state.join("workers.json")).unwrap();
    for preview in [false, true] {
        if preview {
            fixture.config(json!({"rule_mode": "preview"}));
        }
        for (tool, input) in &malformed {
            let result = fixture.live_pretool(event(), tool, input.clone());
            blocked(&result.findings, "inbox-delivery");
            assert!(!outcome(&result.findings, "configured-rule", "block"));
            assert!(result.updated_input.is_none());
        }
    }
    fixture.paths.ambient = Some("other-thread".into());
    let ambiguous = fixture.live_pretool(
        event(),
        "t3_thread_send_attachments",
        json!({
            "attachments": []
        }),
    );
    blocked(&ambiguous.findings, "inbox-delivery");
}

#[test]
fn live_inbox_keeps_legacy_advice_and_fails_closed_when_facts_are_missing() {
    let fixture = Fixture::new();
    let mut policy = json!({"rule_mode": "enforce",
        "inbox_intake": {"coordinator": {"environment": "env", "thread": "inbox"}},
        "rules": [live_rule("chief-inbox", "inbox.send", "deny", json!({
            "intakeEnabled": true, "messageKind": "status"
        }))]
    });
    let send = || {
        fixture.live_pretool(
            event(),
            "t3_thread_send",
            json!({"threadId": "inbox",
        "mode": "queue", "message": "private-message\n-- WB_MSG kind=status re=none"}),
        )
    };

    fixture.config(policy.clone());
    let result = send();
    allowed(&result.findings);
    assert!(outcome(&result.findings, "chief-inbox", "advisory"));
    assert!(!format!("{:?}", result.findings).contains("private-"));

    policy["rules"].as_array_mut().unwrap().push(live_rule(
        "sender-check",
        "inbox.send",
        "ask",
        json!({
            "senderThread": "missing-sender", "recipientThread": "inbox"
        }),
    ));
    fixture.config(policy.clone());
    let result = send();
    blocked(&result.findings, "configured-rule");
    let diagnostic = format!("{:?}", result.findings);
    assert!(diagnostic.contains("sender-check") && diagnostic.contains("required facts"));

    policy["rules"] = json!("malformed");
    fixture.config(policy.clone());
    blocked(&send().findings, "configured-rule");
    policy["rule_mode"] = json!("preview");
    fixture.config(policy.clone());
    allowed(&send().findings);
    policy["rule_mode"] = Value::Null;
    fixture.config(policy);
    blocked(&send().findings, "configured-rule");
}

#[test]
fn live_schedule_rules_cover_writes_and_keep_maintenance_and_authority_checks() {
    let fixture = Fixture::new();
    fixture.thread("manager", "codex", "worker-sol", Value::Null);
    fixture.map("native", "manager", "codex", None);
    fixture.write("codex-managers.json", &json!({"threads": ["manager"]}));
    fixture
        .database()
        .query(
            "INSERT INTO scheduled_tasks VALUES ('task', 'project', 'manager', 'Fixture prompt',
        '{\"type\":\"interval\",\"everyMs\":60000}', 1, 'current_thread', NULL, NULL)",
            &[],
            0,
        )
        .unwrap();
    for (operation, tool, input) in [
        (
            "create",
            "schedule_task",
            json!({"prompt": "new prompt", "schedule": {"type": "interval", "everyMs": 60_000}}),
        ),
        (
            "create",
            "schedule_task",
            json!({"scheduledTaskId": null, "environmentId": null,
            "projectId": null, "bindToCurrentThread": null, "prompt": "new prompt",
            "schedule": {"type": "interval", "everyMs": 60_000}}),
        ),
        (
            "update",
            "schedule_task",
            json!({"scheduledTaskId": "task", "title": "update"}),
        ),
        (
            "pause",
            "schedule_task",
            json!({"scheduledTaskId": "task", "enabled": false}),
        ),
        (
            "run",
            "mcp__t3_code_direct__run_scheduled_task_now",
            json!({"taskId": "task"}),
        ),
        (
            "delete",
            "delete_scheduled_task",
            json!({"scheduledTaskId": "task"}),
        ),
        ("delete", "CronDelete", json!({"id": "task"})),
    ] {
        let mut policy = json!({"rule_mode": "enforce", "rules": [
            live_rule("manager-schedule-check", "schedule.write", "ask", json!({
                "senderThread": "manager", "senderEnvironment": "env", "scheduleOperation": operation
            }))
        ]});
        fixture.config(policy.clone());
        let result = fixture.live_pretool(event(), tool, input.clone());
        blocked(&result.findings, "configured-rule");
        assert!(format!("{:?}", result.findings).contains("approval is required"));
        assert!(result.updated_input.is_none());

        policy["rule_mode"] = json!("preview");
        fixture.config(policy);
        allowed(&fixture.live_pretool(event(), tool, input).findings);
    }

    fixture.config(json!({"rule_mode": "enforce", "rules": [
        live_rule("allow", "schedule.write", "allow", json!({"senderRole": "worker"}))
    ]}));
    let create = fixture.live_pretool(json!({"session_id": "worker"}), "schedule_task", json!({}));
    blocked(&create.findings, "worker-automation");
    let pause = fixture.live_pretool(
        json!({"session_id": "worker"}),
        "schedule_task",
        json!({"scheduledTaskId": "task", "enabled": false}),
    );
    allowed(&pause.findings);
}

#[test]
fn schedule_rejects_invalid_and_conflicting_ids_even_in_preview() {
    let fixture = Fixture::new();
    fixture.thread("manager", "codex", "worker-sol", Value::Null);
    fixture.map("native", "manager", "codex", None);
    fixture.write("codex-managers.json", &json!({"threads": ["manager"]}));
    fixture.config(json!({"rule_mode": "preview"}));
    for (tool, input) in [
        ("schedule_task", json!({"scheduledTaskId": " task "})),
        (
            "schedule_task",
            json!({"scheduledTaskId": "task", "taskId": "other"}),
        ),
        (
            "schedule_task",
            json!({"scheduledTaskId": "task", "enabled": false, "environmentId": true}),
        ),
        ("schedule_task", json!({"bindToCurrentThread": "true"})),
        ("run_scheduled_task_now", json!({"taskId": null})),
        ("delete_scheduled_task", json!({"scheduledTaskId": null})),
        (
            "delete_scheduled_task",
            json!({"scheduledTaskId": "task", "taskId": "other"}),
        ),
    ] {
        let result = fixture.live_pretool(event(), tool, input);
        blocked(&result.findings, "schedule-scope");
        assert!(result.updated_input.is_none());
    }
}

#[test]
fn configured_schedule_creation_uses_stable_idempotency_key() {
    let fixture = Fixture::new();
    fixture.thread("manager", "codex", "worker-sol", Value::Null);
    fixture.map("native", "manager", "codex", None);
    fixture.write("codex-managers.json", &json!({"threads": ["manager"]}));
    let call = |interval| {
        fixture.pretool(
            event(),
            "schedule_task",
            json!({"prompt": "Inspect logs.", "clientRequestId": "untrusted-key",
                "schedule": {"type": "interval", "everyMs": interval}}),
        )
    };
    let first = call(30_000);
    allowed(&first.findings);
    let recorded = first.updated_input.unwrap();
    let key = recorded["clientRequestId"].as_str().unwrap();
    assert!(key.starts_with("awb-"));
    assert_eq!(key.len(), 68);
    let second = call(60_000);
    assert_eq!(second.updated_input.unwrap()["clientRequestId"], key);
    let bound = format!("scheduled-task:command:mcp:scope:schedule-task:{key}");
    fixture
        .database()
        .query(
            "INSERT INTO scheduled_tasks VALUES (?1, 'project', 'manager', 'Inspect logs.',
        '{\"type\":\"interval\",\"everyMs\":60000}', 1, 'current_thread', NULL, NULL)",
            &[Some(&bound)],
            0,
        )
        .unwrap();
    let replay = call(60_000);
    blocked(&replay.findings, "schedule-duplicate");
    assert!(replay.updated_input.is_none());
}

#[test]
fn antigravity_question_checks_native_background_state() {
    let mut fixture = Fixture::new();
    fixture.thread("manager", "native-agy", "worker-writer", Value::Null);
    fixture.paths.ambient = Some("manager".into());
    fixture.write(
        "antigravity-managers.json",
        &json!({"threads": ["manager"]}),
    );
    let question = || fixture.call("antigravity", json!({}), "ask_question", json!({}));
    allowed(&question());
    let db = fixture.database();
    db.query(
        "INSERT INTO orchestration_v2_projection_subagents VALUES ('task', 'manager', 'owner',
        'app_owned', 'waiting', '{\"completionWake\":\"always\"}')",
        &[],
        0,
    )
    .unwrap();
    blocked(&question(), "antigravity-ask-question");
    db.query(
        "UPDATE orchestration_v2_projection_subagents SET status = 'completed'",
        &[],
        0,
    )
    .unwrap();
    allowed(&question());
}

#[test]
fn explicit_compiled_workers_and_tool_cwd_select_the_admission_profile() {
    let fixture = Fixture::new();
    let selected = fixture.paths.home.join("selected");
    let explicit = fixture.paths.state.join("explicit.json");
    fs::create_dir(&selected).unwrap();
    let mut compiled = fixture.paths.json("workers.json", 65536).unwrap();
    let mut restricted = compiled["base"].clone();
    restricted["policy"]["thread_limits"]["list_limit"] = json!(2);
    compiled["profiles"]["restricted"] = restricted;
    compiled["select"] = json!([{"path": selected, "profile": "restricted"}]);
    fs::write(&explicit, compiled.to_string()).unwrap();
    let native = event();
    let ctx = super::Context::new(
        "codex",
        native.as_object().unwrap(),
        &fixture.paths,
        Some(&explicit),
        Some(&selected),
    );
    let inspected = super::inspect_with_context(
        &ctx,
        "t3_thread_list",
        &json!({"limit": 3, "settled": false}),
        (&[], false, &selected),
    );
    allowed(&inspected.findings);
    assert!(outcome(
        &inspected.findings,
        "thread-observation",
        "advisory"
    ));
}

#[test]
fn chief_failover_receipt_requires_a_verified_stamped_queued_send() {
    let fixture = Fixture::new();
    fixture.thread("manager", "codex", "worker-sol", Value::Null);
    fixture.thread("worker", "codex", "worker-sol", json!("manager"));
    fixture.map("native-manager", "manager", "codex", None);
    fixture.map("native-worker", "worker", "codex", None);
    fixture.write("codex-managers.json", &json!({"threads": ["manager"]}));
    fixture.config(json!({
        "chief_pm": {"environment": "env", "thread": "chief"},
        "inbox_intake": {"coordinator": {"environment": "env", "thread": "inbox"}},
    }));
    let mut config = fixture.paths.json("workers.json", 65536).unwrap();
    config["base"]["routing"] =
        json!({"chief": {"allowed_senders": []}, "failover": {"audit": true}});
    fixture.write("workers.json", &config);
    let pretool = |session, mode| {
        fixture.pretool(
            json!({"session_id": session}),
            "t3_thread_send",
            json!({"threadId": "chief", "mode": mode,
                "message": "AWB Chief failover: private reason\nPrivate message.\n\n-- WB_MSG kind=alert re=none"}),
        )
    };
    let worker_steer = pretool("native-worker", "steer");
    blocked(&worker_steer.findings, "worker-send-mode");
    assert!(worker_steer.required_failover.is_none());
    for (session, original_mode) in [("native-worker", "queue"), ("native-manager", "steer")] {
        let result = pretool(session, original_mode);
        allowed(&result.findings);
        let update = result.updated_input.unwrap();
        assert_eq!(update["mode"], "queue");
        assert!(update["message"].as_str().unwrap().contains(" from=env/"));
        assert_eq!(
            result.required_failover.unwrap(),
            json!({
                "rule": "chief-routing-failover", "group": "default", "outcome": "override",
                "decision": "exception-used", "origin": "user", "scope": "host"
            })
        );
    }
    let unsupported = fixture.pretool(
        json!({"session_id": "native-manager"}),
        "t3_thread_send",
        json!({"threadId": "chief", "mode": "queue", "unexpected": true,
            "message": "AWB Chief failover: private reason\nPrivate message.\n\n-- WB_MSG kind=alert re=none"}),
    );
    blocked(&unsupported.findings, "chief-routing-failover");
    assert!(unsupported.updated_input.is_none());
    assert!(unsupported.required_failover.is_none());
    let counter = fixture
        .paths
        .state
        .join("wbmsg")
        .join(format!("{}.seq", super::sha256("manager")));
    fs::write(counter, "not-a-counter").unwrap();
    let unstamped = pretool("native-manager", "steer");
    blocked(&unstamped.findings, "chief-routing-failover");
    assert!(unstamped.updated_input.is_none());
    assert!(unstamped.required_failover.is_none());
}

#[cfg(unix)]
#[test]
fn shadow_signing_uses_the_existing_verified_binding_and_v1_envelope() {
    use base64::{
        engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
        Engine,
    };
    use ring::{
        rand::SystemRandom,
        signature::{self, KeyPair},
    };
    use std::os::unix::fs::PermissionsExt;

    let mut fixture = Fixture::new();
    fixture.thread("manager", "codex", "worker-sol", Value::Null);
    fixture.map("native", "manager", "codex", None);
    fixture.paths.ambient = Some("manager".into());
    fixture.write("codex-managers.json", &json!({"threads": ["manager"]}));
    let key_file = fixture.paths.home.join("synthetic-signing-key.pem");
    let key = signature::Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).unwrap();
    fs::write(
        &key_file,
        format!(
            "{}\n{}\n{}\n",
            super::signing::PKCS8_BEGIN,
            STANDARD.encode(key.as_ref()),
            super::signing::PKCS8_END
        ),
    )
    .unwrap();
    fs::set_permissions(&key_file, fs::Permissions::from_mode(0o600)).unwrap();
    fixture.write("wb-msg-signing.json", &json!({
        "version": 1, "enabled": true,
        "bindings": [{"harness": "codex", "environment": "env", "thread": "manager", "key_file": key_file}],
    }));
    let manifest = fixture.paths.state.join("wb-msg-signing.json");
    fs::set_permissions(&manifest, fs::Permissions::from_mode(0o600)).unwrap();

    let send = || {
        fixture.pretool(
            event(),
            "t3_thread_send",
            json!({"threadId": "peer", "environmentId": "env2", "message": "  Report.\n\n-- WB_MSG kind=result re=none\n"}),
        )
    };
    let output = send().updated_input.unwrap();
    let message = output["message"].as_str().unwrap().trim_end();
    let (footer, signature) = message.rsplit_once(" sig=").unwrap();
    assert!(footer.contains(" sig_v=1 kid=ed25519-"));
    let signed = format!("awb-wb-msg/v1\nenv2\npeer\n{}", footer.trim_start());
    let public_key = signature::Ed25519KeyPair::from_pkcs8(key.as_ref()).unwrap();
    let bytes = URL_SAFE_NO_PAD.decode(signature).unwrap();
    signature::UnparsedPublicKey::new(&signature::ED25519, public_key.public_key().as_ref())
        .verify(signed.as_bytes(), &bytes)
        .unwrap();

    fs::set_permissions(&manifest, fs::Permissions::from_mode(0o644)).unwrap();
    let output = send().updated_input.unwrap();
    assert!(!output["message"].as_str().unwrap().contains(" sig="));
}

#[test]
fn audit_exports_only_normalized_approval_and_verified_projection_fields() {
    let fixture = Fixture::new();
    fixture.thread("owner", "codex", "worker-sol", Value::Null);
    fixture.thread("other", "codex", "worker-sol", Value::Null);
    fixture.map("native", "owner", "codex", None);
    fixture.write("codex-managers.json", &json!({"threads": ["owner"]}));
    let native = json!({"session_id": "native", "turn_id": "t1", "hook_event_name": "UserPromptSubmit",
        "prompt": "Manager work approval: [Owner approval](Decision #51)\nRaw private content."});
    fixture.pretool(native, "", Value::Null);

    let pretool = || {
        fixture.pretool(
            json!({"session_id": "native", "turn_id": "t1", "projection": {"t3_thread_id": "untrusted"}}),
            "delegate_task",
            json!({"target": {"model": "reserved-deep"}, "task": "L3 approval: <decision:77>"}),
        )
    };
    let verified = pretool();
    assert_eq!(verified.approval_ref, Some(json!("decision:51")));
    assert_eq!(
        verified.approvals_used,
        [json!({"rule": "l3-approval", "group": "hard", "decision_ref": "decision:77"})]
    );
    let projection = verified.projection.unwrap();
    assert_eq!(projection["t3_thread_id"], "owner");
    assert_eq!(projection["t3_environment_id"], "env");
    assert_eq!(projection["ambiguous"], false);
    assert!(projection.get("t3_run_id").is_none());
    fixture.map("native", "other", "codex", None);
    let ambiguous = pretool();
    assert_eq!(ambiguous.approval_ref, None);
    let ambiguous = ambiguous.projection.unwrap();
    assert_eq!(ambiguous["ambiguous"], true);
    assert!(ambiguous["t3_thread_id"].is_null());
}
