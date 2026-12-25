use cli::{ManagedConsumer, Publication};
use policy::Observation;
use serde_json::{json, Value};
use std::fs;
use std::io::Write;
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
    let first = timestamp("2030-01-02T12:05:00.125Z");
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
            "appliedAt": "2030-01-02T12:05:00.125Z",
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

fn run_cli(dir: &Path, args: &[&str], input: &Value) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_awb"))
        .current_dir(dir)
        .env("AWB_HOME", "unused-relative-home")
        .arg("policy")
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(input.to_string().as_bytes()).unwrap();
    drop(stdin);
    child.wait_with_output().unwrap()
}

fn result(output: Output) -> Value {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

fn reject(output: Output) {
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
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
    let input = envelope(1, "Check the deadline.");
    let evaluation = json!({
        "role": input["role"],
        "sources": input["sources"],
        "agents": input["publication"]["agents"],
        "observations": input["observations"],
    });
    let output = result(run_cli(dir.path(), &["evaluate"], &evaluation));
    assert_eq!(
        output,
        json!({"findings": [{
            "id": "A", "rule": "late-work", "outcome": "matched", "warning": "Check the deadline."
        }]})
    );
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
}

#[test]
fn managed_cli_reuses_the_first_receipt_and_evaluates_fresh_facts_after_restart() {
    let dir = tempfile::tempdir().unwrap();
    let mut input = envelope(1, "Check the deadline.");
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
    future["publication"]["effectiveAt"] = json!("2030-01-03T12:00:00Z");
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

    let mut corrupt: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    corrupt["loaded"]["revision"] = json!(4);
    let corrupt = serde_json::to_vec(&corrupt).unwrap();
    fs::write(&file, &corrupt).unwrap();
    reject(run_cli(dir.path(), MANAGED, &restore));
    assert_eq!(fs::read(&file).unwrap(), corrupt);
}
