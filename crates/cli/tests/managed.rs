use cli::{ManagedConsumer, Publication};
use policy::Observation;
use serde_json::{json, Value};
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
