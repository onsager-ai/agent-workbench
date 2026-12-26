use policy::{
    Access, Actor, Decision, Evidence, Identity, LayeredPolicy, Observation, Operation,
    OperationBinding, Outcome, PolicyLayer, Resource, ResponsibilitySource, Scope, Source,
    TaskBinding, TaskTarget, TrustedConnection,
};
use std::collections::BTreeMap;

const BASE: &str = r#"
connections:
  planning:
    expect: {host: planning.example, scope: delivery}
resources:
  objectives: {type: tracker.board, connection: planning, id: objectives-42}
  same-board: {type: tracker.board, connection: planning, id: objectives-42}
agents:
  manager: {}
  coordinator:
    rules:
      late-work:
        resource: objectives
        when: [open, overdue]
        warn: "Check {id}."
  maintainer:
    rules:
      interrupted-build:
        resource: $task.build
        when: [failed, runner-lost]
        warn: "Check the replacement attempt."
"#;

const DENIED: &str = "Read access denied.";

fn policy(restrictions: &[&str]) -> LayeredPolicy {
    LayeredPolicy::new(
        PolicyLayer::from_yaml(BASE).unwrap(),
        restrictions
            .iter()
            .map(|yaml| PolicyLayer::from_yaml(yaml).unwrap())
            .collect(),
    )
    .unwrap()
}

fn object(type_name: &str, host: &str, scope: &str, id: &str) -> TaskTarget {
    TaskTarget {
        resource: Resource {
            type_name: type_name.into(),
            identity: Identity::Object {
                connection: TrustedConnection {
                    host: host.into(),
                    scope: scope.into(),
                    canonical_id: format!("{host}/{scope}"),
                },
                id: id.into(),
                base: None,
            },
        },
        revision: None,
        digest: None,
    }
}

fn assignment(role: &str) -> TaskBinding {
    let board = object(
        "tracker.board",
        "planning.example",
        "delivery",
        "objectives-42",
    );
    let Identity::Object { connection, .. } = board.resource.identity else {
        unreachable!();
    };
    TaskBinding {
        authority: "assignment-service".into(),
        task_id: "task-1".into(),
        session_id: "session-1".into(),
        assignment_tree: "tree-1".into(),
        principal: "viewer-1".into(),
        role: role.into(),
        scope: "delivery".into(),
        workspace: "/work".into(),
        connections: BTreeMap::from([("planning".into(), connection)]),
        selectors: BTreeMap::new(),
        ancestors: vec!["manager".into()],
        ceiling: Vec::new(),
        native_read_only: false,
    }
}

fn observation(resource: &str, id: &str, facts: &[(&str, bool)]) -> Observation {
    Observation {
        resource: resource.into(),
        id: id.into(),
        current: true,
        held: false,
        facts: facts
            .iter()
            .map(|&(name, value)| (name.into(), value))
            .collect(),
    }
}

fn visible<'a>(
    assignment: &'a TaskBinding,
    target: &'a TaskTarget,
    supported_facts: &'a [String],
    observations: &'a [Observation],
) -> ResponsibilitySource<'a> {
    ResponsibilitySource::Visible {
        assignment,
        target,
        supported_facts,
        observations,
    }
}

#[test]
fn named_board_assesses_visible_items_without_a_read_grant() {
    let policy = policy(&[]);
    let task = assignment("coordinator");
    let board = object(
        "tracker.board",
        "planning.example",
        "delivery",
        "objectives-42",
    );
    let supported = ["open".into(), "overdue".into()];
    let late = |id| observation("objectives", id, &[("open", true), ("overdue", true)]);
    let items = [
        late("matched"),
        Observation {
            held: true,
            ..late("held")
        },
        Observation {
            current: false,
            ..late("stale")
        },
        observation("objectives", "missing", &[("open", true)]),
        observation("objectives", "clear", &[("open", true), ("overdue", false)]),
        Observation {
            current: false,
            ..late("conflicting")
        },
        late("conflicting"),
    ];
    let sources = BTreeMap::from([(
        "objectives".into(),
        visible(&task, &board, &supported, &items),
    )]);
    let findings = policy.evaluate_responsibilities(&task, &sources).unwrap();
    assert_eq!(
        findings
            .iter()
            .map(|result| (
                result.finding.id.as_str(),
                result.finding.outcome,
                result.stale,
                result.finding.warning.as_deref(),
            ))
            .collect::<Vec<_>>(),
        [
            ("clear", Outcome::Clear, false, None),
            ("conflicting", Outcome::Unknown, false, None),
            ("held", Outcome::Held, false, None),
            ("matched", Outcome::Matched, false, Some("Check {id}.")),
            ("missing", Outcome::Unknown, false, None),
            ("stale", Outcome::Unknown, true, None),
        ]
    );
}

#[test]
fn build_observations_need_complete_revision_and_digest_even_when_the_assignment_agrees() {
    let policy = policy(&[]);
    let supported = ["failed".into(), "runner-lost".into()];
    let digest = format!("sha256:{}", "a".repeat(64));
    for (revision, digest) in [
        (None, Some(digest.as_str())),
        (Some(" "), Some(digest.as_str())),
        (Some("r1"), None),
        (Some("r1"), Some("bad-digest")),
    ] {
        let mut task = assignment("maintainer");
        let mut job = object("ci.job", "ci.example", "delivery", "attempt-1");
        job.revision = revision.map(str::to_owned);
        job.digest = digest.map(str::to_owned);
        task.selectors.insert("$task.build".into(), job.clone());
        let sources =
            BTreeMap::from([("$task.build".into(), visible(&task, &job, &supported, &[]))]);
        assert_eq!(
            policy.evaluate_responsibilities(&task, &sources),
            Err(DENIED.into())
        );
    }
}

#[test]
fn compiled_names_survive_evaluation_and_named_jobs_cannot_bypass_the_assigned_revision() {
    let yaml = r#"
connections:
  planning: {expect: {host: planning.example, scope: delivery}}
resources:
  Build.Main: {type: ci.job, connection: planning, id: attempt-1}
agents:
  manager: {}
  TeamLead:
    rules:
      Check.CI:
        resource: Build.Main
        when: [failed]
        warn: Check the failure.
"#;
    let policy = LayeredPolicy::new(PolicyLayer::from_yaml(yaml).unwrap(), vec![]).unwrap();
    let mut task = assignment("TeamLead");
    let mut job = object("ci.job", "planning.example", "delivery", "attempt-1");
    job.revision = Some("r1".into());
    job.digest = Some(format!("sha256:{}", "a".repeat(64)));
    task.selectors.insert("$task.build".into(), job.clone());
    let supported = ["failed".into()];
    let items = [observation("Build.Main", "attempt-1", &[("failed", true)])];
    let evaluate = |job: &TaskTarget| {
        let sources =
            BTreeMap::from([("Build.Main".into(), visible(&task, job, &supported, &items))]);
        policy.evaluate_responsibilities(&task, &sources)
    };
    let findings = evaluate(&job).unwrap();
    assert_eq!(findings[0].finding.rule, "Check.CI");
    assert_eq!(findings[0].finding.outcome, Outcome::Matched);
    job.revision = Some("r2".into());
    assert_eq!(evaluate(&job), Err(DENIED.into()));
    job.revision = Some("r1".into());
    job.digest = Some(format!("sha256:{}", "b".repeat(64)));
    assert_eq!(evaluate(&job), Err(DENIED.into()));
}

#[test]
fn build_advice_uses_the_assigned_attempt_and_grants_no_retry() {
    let policy = policy(&[]);
    let mut task = assignment("maintainer");
    let mut job = object("ci.job", "ci.example", "delivery", "attempt-1");
    job.revision = Some("revision-1".into());
    job.digest = Some(format!("sha256:{}", "a".repeat(64)));
    task.selectors.insert("$task.build".into(), job.clone());
    task.ceiling.push(Access {
        action: "retry".into(),
        target: Scope::Exact(job.resource.clone()),
    });

    let supported = ["failed".into(), "runner-lost".into()];
    let items = [observation(
        "$task.build",
        "attempt-1",
        &[("failed", true), ("runner-lost", true)],
    )];
    let sources = BTreeMap::from([(
        "$task.build".into(),
        visible(&task, &job, &supported, &items),
    )]);
    let before = policy.digest().unwrap();
    assert_eq!(
        policy.evaluate_responsibilities(&task, &sources).unwrap()[0]
            .finding
            .outcome,
        Outcome::Matched
    );
    assert_eq!(policy.digest().unwrap(), before);
    let Identity::Object { connection, .. } = &job.resource.identity else {
        unreachable!();
    };
    assert_eq!(
        policy.authorize(
            &task,
            &Operation {
                selector: None,
                binding: OperationBinding {
                    action: "retry".into(),
                    target: job.resource.clone(),
                    digest: job.digest.clone(),
                    source: Some(Source {
                        repository: connection.clone(),
                        revision: "revision-1".into(),
                        base: "refs/heads/main".into(),
                        base_revision: "base-revision".into(),
                        author: Actor {
                            principal: task.principal.clone(),
                            assignment_tree: task.assignment_tree.clone(),
                        },
                    }),
                },
                workspace_proof: None,
                child: None,
                evidence: Evidence::default(),
            }
        ),
        Decision::Deny("no effective grant for the observed target".into()),
    );

    let mut changed = job.clone();
    changed.revision = Some("revision-2".into());
    let sources = BTreeMap::from([(
        "$task.build".into(),
        visible(&task, &changed, &supported, &items),
    )]);
    assert_eq!(
        policy.evaluate_responsibilities(&task, &sources),
        Err(DENIED.into())
    );

    let more_items = [
        items[0].clone(),
        observation("$task.build", "other-attempt", &[]),
    ];
    let sources = BTreeMap::from([(
        "$task.build".into(),
        visible(&task, &job, &supported, &more_items),
    )]);
    assert!(policy.evaluate_responsibilities(&task, &sources).is_err());
}

#[test]
fn native_and_inherited_denials_hide_all_observation_details() {
    let task = assignment("coordinator");
    let board = object(
        "tracker.board",
        "planning.example",
        "delivery",
        "objectives-42",
    );
    let hidden = BTreeMap::from([("objectives".into(), ResponsibilitySource::Denied)]);
    assert_eq!(
        policy(&[]).evaluate_responsibilities(&task, &hidden),
        Err(DENIED.into())
    );

    let unexpected = [observation(
        "objectives",
        "private-id",
        &[("unsupported", true)],
    )];
    let sources = BTreeMap::from([(
        "objectives".into(),
        visible(&task, &board, &[], &unexpected),
    )]);
    for denial in [
        "agents: {manager: {deny: [read]}}",
        "agents: {manager: {deny: [{action: read, resource: same-board}]}}",
    ] {
        assert_eq!(
            policy(&[denial]).evaluate_responsibilities(&task, &sources),
            Err(DENIED.into())
        );
    }
}

#[test]
fn checks_source_target_viewer_and_fact_contract() {
    let policy = policy(&[]);
    let task = assignment("coordinator");
    let board = object(
        "tracker.board",
        "planning.example",
        "delivery",
        "objectives-42",
    );
    let different_board = object(
        "tracker.board",
        "planning.example",
        "delivery",
        "objectives-43",
    );
    let mut different_connection = board.clone();
    let Identity::Object { connection, .. } = &mut different_connection.resource.identity else {
        unreachable!();
    };
    connection.canonical_id = "rebound-connection".into();
    let mut other_viewer = task.clone();
    other_viewer.principal = "other-viewer".into();
    let observations = [observation(
        "objectives",
        "item-1",
        &[("open", true), ("overdue", true)],
    )];
    let supported = ["open".into(), "overdue".into()];
    for source in [
        visible(&other_viewer, &board, &supported, &observations),
        visible(&task, &different_board, &supported, &observations),
        visible(&task, &different_connection, &supported, &observations),
    ] {
        let sources = BTreeMap::from([("objectives".into(), source)]);
        assert_eq!(
            policy.evaluate_responsibilities(&task, &sources),
            Err(DENIED.into())
        );
    }
    let wrong_type_facts = ["failed".into(), "runner-lost".into()];
    let invalid_contract = BTreeMap::from([(
        "objectives".into(),
        visible(&task, &board, &wrong_type_facts, &[]),
    )]);
    let error = policy
        .evaluate_responsibilities(&task, &invalid_contract)
        .unwrap_err();
    assert!(error.contains("agents.coordinator.rules.late-work.when[0]"));
}
