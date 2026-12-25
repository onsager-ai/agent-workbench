use cli::{ManagedConsumer, Publication};
use policy::Observation;
use serde_json::{json, Value};
use std::fs;
use std::io::{Seek, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

fn timestamp(value: &str) -> OffsetDateTime {
    OffsetDateTime::parse(value, &Rfc3339).unwrap()
}

fn consumer() -> ManagedConsumer {
    ManagedConsumer::new(
        "example".to_owned(),
        "coordinator".to_owned(),
        serde_json::from_value(json!({ "objectives": ["open", "overdue"] })).unwrap(),
    )
}

fn publication_json(revision: u64, warning: &str) -> Value {
    json!({
        "scope": "example",
        "revision": revision,
        "base": revision - 1,
        "publishedAt": "2030-01-02T11:30:00Z",
        "effectiveAt": "2030-01-02T12:00:00Z",
        "agents": {
            "coordinator": {"rules": {
                "late-work": {
                    "resource": "objectives",
                    "when": ["open", "overdue"],
                    "warn": warning
                }
            }}
        }
    })
}

fn publication(revision: u64, warning: &str) -> Publication {
    serde_json::from_value(publication_json(revision, warning)).unwrap()
}

fn observations() -> Vec<Observation> {
    serde_json::from_value(json!([{
        "id": "A",
        "resource": "objectives",
        "current": true,
        "held": false,
        "facts": {"open": true, "overdue": true}
    }]))
    .unwrap()
}

#[test]
fn offline_retains_r1_and_reloading_preserves_the_first_apply_time() {
    let mut consumer = consumer();
    let r1 = publication(1, "Check what is blocking delivery.");
    let first = timestamp("2030-01-02T12:05:00.1259Z");
    let later = timestamp("2030-01-02T12:06:00Z");
    let mut observations = observations();

    assert_eq!(consumer.stale_revision(), None);
    let applied = consumer
        .load_authenticated(&r1, first, &observations, &[])
        .unwrap();
    assert_eq!(
        serde_json::to_value(&applied.receipt).unwrap(),
        json!({
            "scope": "example",
            "revision": 1,
            "appliedAt": "2030-01-02T12:05:00.1259Z",
            "result": "applied"
        })
    );
    assert_eq!(consumer.stale_revision(), Some(1));

    observations[0].held = true;
    let reapplied = consumer
        .load_authenticated(&r1, later, &observations, &[])
        .unwrap();
    assert_eq!(reapplied.receipt.applied_at, first);
    assert_eq!(reapplied.findings.len(), 1);
    assert!(reapplied.findings[0].warning.is_none());
}

#[test]
fn a_new_consumer_can_load_r2_when_both_dates_have_arrived() {
    let early = timestamp("2030-01-02T11:30:00Z");
    let late = timestamp("2030-01-02T12:00:00.500Z");
    let before = timestamp("2030-01-02T12:00:00.499Z");
    let observations = observations();

    for (published_at, effective_at) in [(early, late), (late, early)] {
        let mut consumer = consumer();
        let r2 = Publication {
            published_at,
            effective_at,
            ..publication(2, "Check what is blocking delivery.")
        };
        assert!(consumer
            .load_authenticated(&r2, before, &observations, &[])
            .is_err());
        assert_eq!(consumer.stale_revision(), None);

        let applied = consumer
            .load_authenticated(&r2, late, &observations, &[])
            .unwrap();
        assert_eq!(applied.receipt.revision, 2);
        assert_eq!(applied.receipt.applied_at, late);
    }
}

#[test]
fn rejects_wrong_scope_conflict_invalid_base_and_replay() {
    let mut consumer = consumer();
    let now = timestamp("2030-01-02T12:05:00Z");
    let observations = observations();
    let r2 = publication(2, "Check what is blocking delivery.");
    consumer
        .load_authenticated(&r2, now, &observations, &[])
        .unwrap();

    let wrong_scope = Publication {
        scope: "another-scope".to_owned(),
        ..publication(3, "Find the dependency.")
    };
    let invalid_base = Publication {
        base: 1,
        ..publication(3, "Find the dependency.")
    };
    let conflicting_policy = publication(2, "Different warning.");
    let conflicting_date = Publication {
        effective_at: timestamp("2030-01-02T12:01:00Z"),
        ..publication(2, "Check what is blocking delivery.")
    };

    for rejected in [
        wrong_scope,
        invalid_base,
        conflicting_policy,
        conflicting_date,
        publication(1, "Older warning."),
    ] {
        assert!(consumer
            .load_authenticated(&rejected, now, &observations, &[])
            .is_err());
        assert_eq!(consumer.stale_revision(), Some(2));
    }
}

#[test]
fn denied_view_cannot_disclose_items_or_advance_a_target() {
    let mut target = consumer();
    let result = target.load_authenticated(
        &publication(2, "Private reminder"),
        timestamp("2030-01-02T12:05:00Z"),
        &observations(),
        &["objectives".to_owned()],
    );
    assert_eq!(
        result.err().unwrap(),
        "read denied; advisory details withheld"
    );
    assert_eq!(target.stale_revision(), None);
}

#[test]
fn r3_can_restore_r1_intent_with_a_fresh_receipt() {
    let mut skipped = consumer();
    let mut consumer = consumer();
    let observations = observations();

    for (revision, warning, now) in [
        (1, "Find the dependency.", "2030-01-02T12:05:00Z"),
        (2, "Review the deadline.", "2030-01-02T12:06:00Z"),
        (3, "Find the dependency.", "2030-01-02T12:07:00Z"),
    ] {
        let now = timestamp(now);
        let applied = consumer
            .load_authenticated(&publication(revision, warning), now, &observations, &[])
            .unwrap();
        assert_eq!(applied.receipt.revision, revision);
        assert_eq!(applied.receipt.applied_at, now);
        assert_eq!(applied.findings[0].warning.as_deref(), Some(warning));
        if revision != 2 {
            let applied = skipped
                .load_authenticated(&publication(revision, warning), now, &observations, &[])
                .unwrap();
            assert_eq!(applied.receipt.revision, revision);
            assert_eq!(applied.receipt.applied_at, now);
            assert_eq!(applied.findings[0].warning.as_deref(), Some(warning));
        }
    }
}

#[test]
fn invalid_policy_or_observations_leave_the_previous_revision_intact() {
    let mut consumer = consumer();
    let now = timestamp("2030-01-02T12:05:00Z");
    let later = timestamp("2030-01-02T12:06:00Z");
    let r1 = publication(1, "Check what is blocking delivery.");
    let r2 = publication(2, "Find the dependency.");
    let observations = observations();
    consumer
        .load_authenticated(&r1, now, &observations, &[])
        .unwrap();

    let mut invalid_policy = publication_json(2, "Find the dependency.");
    invalid_policy["agents"]["coordinator"]["rules"]["late-work"]["when"] = json!(["missing"]);
    let invalid_policy = serde_json::from_value(invalid_policy).unwrap();
    assert!(consumer
        .load_authenticated(&invalid_policy, later, &observations, &[])
        .is_err());

    let mut invalid_observation = Observation {
        id: "A".to_owned(),
        resource: "objectives".to_owned(),
        current: true,
        held: false,
        facts: Default::default(),
    };
    invalid_observation.facts.insert("missing".to_owned(), true);
    assert!(consumer
        .load_authenticated(&r2, later, &[invalid_observation], &[])
        .is_err());
    assert_eq!(consumer.stale_revision(), Some(1));

    let reloaded = consumer
        .load_authenticated(&r1, later, &observations, &[])
        .unwrap();
    assert_eq!(reloaded.receipt.applied_at, now);
    let applied = consumer
        .load_authenticated(&r2, later, &observations, &[])
        .unwrap();
    assert_eq!(applied.receipt.applied_at, later);
}

#[test]
fn a_reader_needs_only_its_own_sources() {
    let mut data = publication_json(2, "Review the deadline.");
    data["agents"]["maintainer"] = json!({"rules": {"lost-runner": {
        "resource": "$task.build", "when": ["runner-lost"], "warn": "Check CI."
    }}});
    let publication = serde_json::from_value(data).unwrap();
    let now = timestamp("2030-01-02T12:05:00Z");
    let applied = consumer()
        .load_authenticated(&publication, now, &observations(), &[])
        .unwrap();
    assert_eq!(applied.findings.len(), 1);
    assert_eq!(applied.findings[0].rule, "late-work");
}

#[test]
fn rejects_duplicate_roles_in_a_publication() {
    let duplicate_roles = r#"{
        "scope": "example",
        "revision": 2,
        "base": 1,
        "publishedAt": "2030-01-02T11:30:00Z",
        "effectiveAt": "2030-01-02T12:00:00Z",
        "agents": {"coordinator": {"rules": {}}, "coordinator": {"rules": {}}}
    }"#;
    assert!(serde_json::from_str::<Publication>(duplicate_roles).is_err());
}

fn cli_command(dir: &Path, args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_awb"));
    command
        .current_dir(dir)
        .env("AWB_HOME", dir.join("awb-home"))
        .arg("policy")
        .args(args);
    command
}

fn run_raw_cli(dir: &Path, args: &[&str], input: &str) -> Output {
    let mut stdin = tempfile::tempfile().unwrap();
    stdin.write_all(input.as_bytes()).unwrap();
    stdin.rewind().unwrap();
    cli_command(dir, args)
        .stdin(Stdio::from(stdin))
        .output()
        .unwrap()
}

fn run_cli(dir: &Path, args: &[&str], input: &Value) -> Output {
    run_raw_cli(dir, args, &input.to_string())
}

fn result(output: Output) -> Value {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

fn reject(output: Output) -> String {
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    String::from_utf8(output.stderr).unwrap()
}

fn envelope(revision: u64, warning: &str) -> Value {
    json!({
        "scope": "example",
        "role": "coordinator",
        "sources": {"objectives": ["open", "overdue"]},
        "publication": publication_json(revision, warning),
        "observations": observations(),
        "now": "2030-01-02T13:05:00.1259+01:00"
    })
}

fn evaluation_input() -> Value {
    let input = envelope(1, "Check the deadline.");
    json!({
        "role": input["role"],
        "sources": input["sources"],
        "agents": input["publication"]["agents"],
        "observations": input["observations"],
    })
}

const MANAGED: &[&str] = &[
    "managed",
    "../example-target",
    "example",
    "coordinator",
    "state",
];

fn journal(dir: &Path) -> PathBuf {
    let files: Vec<_> = fs::read_dir(dir.join("state"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
        .collect();
    assert_eq!(files.len(), 1);
    files.into_iter().next().unwrap()
}

#[test]
fn evaluate_cli_returns_only_findings_without_creating_state() {
    let dir = tempfile::tempdir().unwrap();
    let output = result(run_cli(dir.path(), &["evaluate"], &evaluation_input()));
    assert_eq!(
        output,
        json!({"findings": [{
            "id": "A", "rule": "late-work", "outcome": "matched", "warning": "Check the deadline."
        }]})
    );
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
}

#[test]
fn malformed_stdin_command_arity_reports_usage_without_opening_awb_home() {
    let dir = tempfile::tempdir().unwrap();
    let mut extra_managed = MANAGED.to_vec();
    extra_managed.push("extra");
    for home in [dir.path().join("awb-home"), PathBuf::from("relative-home")] {
        for args in [
            &["evaluate", "extra"][..],
            &["managed"],
            &MANAGED[..4],
            extra_managed.as_slice(),
        ] {
            let output = cli_command(dir.path(), args)
                .env("AWB_HOME", &home)
                .output()
                .unwrap();
            let error = reject(output);
            assert!(error.contains("Usage: awb policy"), "{error}");
            assert!(!error.contains("absolute AWB home"), "{error}");
        }
    }
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
}

#[test]
fn stdin_commands_reject_malformed_json_unknown_fields_and_duplicate_sources() {
    let dir = tempfile::tempdir().unwrap();
    for (args, input, error) in [
        (
            &["evaluate"][..],
            evaluation_input(),
            "invalid evaluation input",
        ),
        (
            MANAGED,
            envelope(1, "Check the deadline."),
            "invalid managed input",
        ),
    ] {
        let raw = input.to_string();
        let duplicate = raw.replacen(r#""sources":{"#, r#""sources":{"objectives":[],"#, 1);
        let mut unknown = input;
        unknown["unexpected"] = json!(true);
        for raw in ["{".to_owned(), duplicate, unknown.to_string()] {
            assert!(reject(run_raw_cli(dir.path(), args, &raw)).contains(error));
        }
    }
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
}

#[test]
fn evaluate_cli_rejects_invalid_rules_and_observations() {
    let dir = tempfile::tempdir().unwrap();
    let mut invalid_rule = evaluation_input();
    invalid_rule["agents"]["coordinator"]["rules"]["late-work"]["when"] = json!(["missing"]);
    let mut invalid_facts = evaluation_input();
    invalid_facts["observations"][0]["facts"]["unsupported"] = json!(true);
    for input in [invalid_rule, invalid_facts] {
        reject(run_cli(dir.path(), &["evaluate"], &input));
    }
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
}

#[test]
fn managed_cli_rejects_whitespace_identities_before_reading_input() {
    let dir = tempfile::tempdir().unwrap();
    for index in 1..=3 {
        let mut args = MANAGED.to_vec();
        args[index] = " \t";
        let error = reject(cli_command(dir.path(), &args).output().unwrap());
        assert!(error.contains("managed target, scope, and role are required"));
    }
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
}

#[test]
fn managed_cli_reuses_the_first_receipt_and_evaluates_fresh_facts_after_restart() {
    let dir = tempfile::tempdir().unwrap();
    let mut input = envelope(1, "Check the deadline.");
    input["publication"]["effectiveAt"] = json!("2030-01-02T12:05:00.1259Z");
    let first = result(run_cli(dir.path(), MANAGED, &input));
    assert_eq!(
        first["receipt"],
        json!({
            "scope": "example", "revision": 1, "appliedAt": "2030-01-02T12:05:00.125Z",
            "result": "applied"
        })
    );
    assert_eq!(first["findings"][0]["warning"], "Check the deadline.");

    let file = journal(dir.path());
    let saved = fs::read_to_string(&file).unwrap();
    let saved_json: Value = serde_json::from_str(&saved).unwrap();
    assert_eq!(
        saved_json["loaded"]["appliedAt"],
        first["receipt"]["appliedAt"]
    );
    assert!(!saved.contains("observations"));
    assert!(!saved.contains("findings"));
    assert!(!saved.contains("\"A\""));

    input["now"] = json!("2030-01-02T12:06:00Z");
    input["observations"][0]["held"] = json!(true);
    let held = result(run_cli(dir.path(), MANAGED, &input));
    assert_eq!(held["receipt"], first["receipt"]);
    assert_eq!(held["findings"][0]["outcome"], "held");
    assert!(held["findings"][0]["warning"].is_null());

    input["observations"][0]["held"] = json!(false);
    input["observations"][0]["current"] = json!(false);
    let stale = result(run_cli(dir.path(), MANAGED, &input));
    assert_eq!(stale["receipt"], first["receipt"]);
    assert_eq!(stale["findings"][0]["outcome"], "unknown");
    assert!(stale["findings"][0]["warning"].is_null());
    assert_eq!(fs::read_to_string(&file).unwrap(), saved);

    let mut another_target = MANAGED.to_vec();
    another_target[1] = "another-target";
    let independent = result(run_cli(dir.path(), &another_target, &input));
    assert_eq!(independent["receipt"]["appliedAt"], "2030-01-02T12:06:00Z");
}

#[test]
fn managed_cli_rejects_invalid_updates_without_overwriting_the_journal() {
    let dir = tempfile::tempdir().unwrap();
    let approved = envelope(2, "Review the deadline.");
    result(run_cli(dir.path(), MANAGED, &approved));
    let file = journal(dir.path());
    let saved = fs::read(&file).unwrap();

    let mut obsolete = envelope(4, "New warning.");
    obsolete["publication"]["base"] = json!(1);
    let mut future = envelope(3, "New warning.");
    future["publication"]["effectiveAt"] = json!("2030-01-02T12:05:00.12595Z");
    let mut wrong_role = approved.clone();
    wrong_role["role"] = json!("maintainer");
    let mut wrong_scope = approved.clone();
    wrong_scope["scope"] = json!("another-example");
    let mut wrong_publication_scope = approved.clone();
    wrong_publication_scope["publication"]["scope"] = json!("another-example");
    let mut invalid_facts = envelope(3, "New warning.");
    invalid_facts["observations"][0]["facts"]["unsupported"] = json!(true);
    for rejected in [
        envelope(2, "Conflicting warning."),
        envelope(1, "Older warning."),
        obsolete,
        future,
        wrong_role,
        wrong_scope,
        wrong_publication_scope,
        invalid_facts,
    ] {
        reject(run_cli(dir.path(), MANAGED, &rejected));
        assert_eq!(fs::read(&file).unwrap(), saved);
    }

    let mut restore = envelope(3, "Older warning.");
    restore["now"] = json!("2030-01-02T12:06:00Z");
    let restored = result(run_cli(dir.path(), MANAGED, &restore));
    assert_eq!(restored["receipt"]["revision"], 3);
    assert_eq!(restored["receipt"]["appliedAt"], "2030-01-02T12:06:00Z");
    assert_eq!(restored["findings"][0]["warning"], "Older warning.");

    let restored_journal = fs::read(&file).unwrap();
    let truncated = &restored_journal[..restored_journal.len() / 2];
    fs::write(&file, truncated).unwrap();
    let error = reject(run_cli(dir.path(), MANAGED, &restore));
    assert!(error.contains("invalid managed journal"));
    assert_eq!(fs::read(&file).unwrap(), truncated);

    let mut corrupt: Value = serde_json::from_slice(&restored_journal).unwrap();
    corrupt["loaded"]["revision"] = json!(4);
    let corrupt = serde_json::to_vec(&corrupt).unwrap();
    fs::write(&file, &corrupt).unwrap();
    reject(run_cli(dir.path(), MANAGED, &restore));
    assert_eq!(fs::read(&file).unwrap(), corrupt);
}

#[test]
fn managed_cli_leaves_the_journal_intact_when_a_sibling_lock_is_held() {
    let dir = tempfile::tempdir().unwrap();
    let approved = envelope(1, "Check the deadline.");
    result(run_cli(dir.path(), MANAGED, &approved));
    let file = journal(dir.path());
    let saved = fs::read(&file).unwrap();
    let lock = fs::File::options()
        .read(true)
        .write(true)
        .open(file.with_extension("lock"))
        .unwrap();
    lock.try_lock().unwrap();

    let update = envelope(2, "Review the deadline.");
    reject(run_cli(dir.path(), MANAGED, &update));
    assert_eq!(fs::read(&file).unwrap(), saved);

    drop(lock);
    let updated = result(run_cli(dir.path(), MANAGED, &update));
    assert_eq!(updated["receipt"]["revision"], 2);
}

#[test]
fn managed_cli_keeps_separate_scope_and_role_journals_for_the_same_target() {
    let dir = tempfile::tempdir().unwrap();
    let original = envelope(2, "Check the deadline.");
    let first = result(run_cli(dir.path(), MANAGED, &original));
    let file = journal(dir.path());
    let saved = fs::read(&file).unwrap();

    let mut another_scope = envelope(1, "Check another scope.");
    another_scope["scope"] = json!("another-example");
    another_scope["publication"]["scope"] = json!("another-example");
    let mut scope_args = MANAGED.to_vec();
    scope_args[2] = "another-example";
    let scoped = result(run_cli(dir.path(), &scope_args, &another_scope));
    assert_eq!(scoped["receipt"]["scope"], "another-example");
    assert_eq!(scoped["receipt"]["revision"], 1);

    let mut another_role = envelope(1, "Check another role.");
    another_role["role"] = json!("maintainer");
    let agent = another_role["publication"]["agents"]["coordinator"].take();
    another_role["publication"]["agents"] = json!({"maintainer": agent});
    let mut role_args = MANAGED.to_vec();
    role_args[3] = "maintainer";
    let role = result(run_cli(dir.path(), &role_args, &another_role));
    assert_eq!(role["receipt"]["revision"], 1);
    assert_eq!(role["findings"][0]["warning"], "Check another role.");

    assert_eq!(result(run_cli(dir.path(), MANAGED, &original)), first);
    assert_eq!(fs::read(&file).unwrap(), saved);
}
