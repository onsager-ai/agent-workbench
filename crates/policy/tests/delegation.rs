use std::path::PathBuf;

use policy::{
    Access, ConfirmedRun, Decision, DelegationApproval, DelegationRequest, Evidence, HeldChild,
    Identity, LayeredPolicy, Operation, OperationBinding, PolicyLayer, PreparedDelegation,
    Resource, RunChoice, Scope, TaskBinding, WorkspaceProof,
};

const BASE: &str = "
defaults:
  run:
    harness: codex
    model: worker/default-v1
    options: {reasoningEffort: medium}
resources:
  source: {type: filesystem.file, root: '$task.workspace', path: 'src/**'}
  private-source: {type: filesystem.file, root: '$task.workspace', path: 'src/private/**'}
agents:
  manager:
    can:
      - {action: delegate, resource: '$task.assignment', role: writer}
      - {action: delegate, resource: '$task.assignment', role: reviewer}
  writer:
    can:
      - {action: write, resource: source}
      - {action: delegate, resource: '$task.assignment', role: specialist}
    run:
      harness: claude
      via: t3
      instance: claude-agent-team
      llm_provider: openrouter
      model: team/writer-v2
      options: {effort: high, extended: true}
  specialist:
    can:
      - {action: write, resource: source}
  reviewer:
    access: read-only
    can:
      - {action: read, resource: source}
";

fn policy(restrictions: &[&str]) -> LayeredPolicy {
    LayeredPolicy::new(
        PolicyLayer::from_yaml(BASE).unwrap(),
        restrictions
            .iter()
            .map(|layer| PolicyLayer::from_yaml(layer).unwrap())
            .collect(),
    )
    .unwrap()
}

fn workspace() -> PathBuf {
    if cfg!(windows) {
        PathBuf::from(r"C:\work\demo")
    } else {
        PathBuf::from("/work/demo")
    }
}

fn file(path: &str) -> Resource {
    Resource {
        type_name: "filesystem.file".into(),
        identity: Identity::Workspace {
            root: workspace(),
            path: workspace().join(path.replace('/', std::path::MAIN_SEPARATOR_STR)),
        },
    }
}

fn exact(action: &str, target: Resource) -> Access {
    Access {
        action: action.into(),
        target: Scope::Exact(target),
    }
}

fn operation(action: &str, target: Resource) -> Operation {
    Operation {
        selector: None,
        binding: OperationBinding {
            action: action.into(),
            target,
            digest: None,
            source: None,
        },
        workspace_proof: None,
        child: None,
        evidence: Evidence::default(),
    }
}

fn file_operation(action: &str, path: &str) -> Operation {
    let mut operation = operation(action, file(path));
    operation.workspace_proof = Some(WorkspaceProof {
        absolute_request: workspace().join(path.replace('/', std::path::MAIN_SEPARATOR_STR)),
        verified: true,
    });
    operation
}

fn manager() -> TaskBinding {
    let mut parent = TaskBinding {
        authority: "assignment-service".into(),
        task_id: "task-1".into(),
        session_id: "manager-session".into(),
        assignment_tree: "task-tree".into(),
        principal: "manager-principal".into(),
        role: "manager".into(),
        scope: "repo-734".into(),
        workspace: workspace(),
        connections: Default::default(),
        selectors: Default::default(),
        ancestors: Vec::new(),
        ceiling: Vec::new(),
        native_read_only: false,
    };
    parent.ceiling = vec![
        exact("delegate", parent.assignment()),
        exact("write", file("src/storage.rs")),
    ];
    parent
}

fn dispatch(parent: &TaskBinding, role: &str, ceiling: Vec<Access>) -> Operation {
    let mut op = operation("delegate", parent.assignment());
    op.child = Some(DelegationRequest {
        role: role.into(),
        scope: parent.scope.clone(),
        workspace: parent.workspace.clone(),
        ceiling: ceiling.clone(),
        isolated_launch_supported: false,
        native_read_only_supported: false,
    });
    op.evidence.delegation = Some(DelegationApproval {
        authority: parent.authority.clone(),
        task_id: parent.task_id.clone(),
        parent_session: parent.session_id.clone(),
        parent_role: parent.role.clone(),
        role: role.into(),
        scope: parent.scope.clone(),
        workspace: parent.workspace.clone(),
        ceiling,
        current_user_approval: true,
    });
    op
}

fn route(role: &str) -> ConfirmedRun {
    let layer = PolicyLayer::from_yaml(BASE).unwrap();
    let mut settings: RunChoice = layer.agents[role]
        .run
        .clone()
        .or(layer.defaults.run)
        .unwrap();
    if settings.llm_provider.is_none() {
        settings.llm_provider = Some("openai".into());
        settings.via = Some("native".into());
    }
    ConfirmedRun {
        settings,
        isolated_hold: true,
        native_read_only: true,
    }
}

fn held(prepared: &PreparedDelegation, parent: &TaskBinding, run: ConfirmedRun) -> HeldChild {
    let approved = prepared.child();
    let mut task = parent.clone();
    task.role.clone_from(&approved.role);
    task.session_id = format!("{}-session", approved.role);
    task.principal = format!("{}-principal", approved.role);
    task.ancestors.clone_from(&approved.ancestors);
    task.ceiling.clone_from(&approved.ceiling);
    task.native_read_only = approved.read_only;
    HeldChild {
        held: true,
        parent_session: parent.session_id.clone(),
        task,
        run,
    }
}

fn assert_denied(decision: Decision, expected: &str) {
    let Decision::Deny(reason) = decision else {
        panic!("unexpected authorization: {decision:?}");
    };
    assert!(reason.contains(expected), "{reason}");
}

#[test]
fn binds_a_separately_authorized_writer_to_the_exact_run() {
    let policy = policy(&[]);
    let mut parent = manager();
    let write = file_operation("write", "src/storage.rs");
    assert_denied(policy.authorize(&parent, &write), "no effective grant");
    parent.ceiling.retain(|access| access.action == "delegate");
    let dispatch = dispatch(
        &parent,
        "writer",
        vec![exact("write", write.binding.target.clone())],
    );
    let run = route("writer");
    let mut other_parent = parent.clone();
    other_parent.task_id = "other-task".into();
    let mut wrong_assignment = dispatch.clone();
    wrong_assignment.binding.target = other_parent.assignment();
    let mut wider_parent = parent.clone();
    wider_parent
        .ceiling
        .push(exact("delegate", other_parent.assignment()));
    assert!(policy
        .prepare_delegation(&wider_parent, &wrong_assignment, &run)
        .is_err());
    let prepared = policy.prepare_delegation(&parent, &dispatch, &run).unwrap();
    assert_eq!(prepared.run(), &run.settings);
    let worker = held(&prepared, &parent, run);
    let bound = policy
        .bind_delegation(prepared, &parent, &dispatch, worker.clone())
        .unwrap();
    assert!(matches!(
        policy.authorize(bound.task(), &write),
        Decision::Allow(_)
    ));
    assert_denied(
        policy.authorize(bound.task(), &file_operation("write", "src/other.rs")),
        "outside the authenticated assignment",
    );
    policy
        .resume_delegation(&bound, &parent, &dispatch, &worker)
        .unwrap();

    let mut sibling = worker.clone();
    sibling.task.session_id = "another-session".into();
    assert!(policy
        .resume_delegation(&bound, &parent, &dispatch, &sibling)
        .is_err());
    let mut reassigned = worker;
    reassigned.task.principal = "another-principal".into();
    assert!(policy
        .resume_delegation(&bound, &parent, &dispatch, &reassigned)
        .is_err());
}

#[test]
fn independent_assignment_does_not_supply_the_writers_own_grant() {
    let mut ungranted = PolicyLayer::from_yaml(BASE).unwrap();
    ungranted.agents.get_mut("writer").unwrap().can = None;
    let policy = LayeredPolicy::new(ungranted, vec![]).unwrap();
    let parent = manager();
    let write = file_operation("write", "src/storage.rs");
    let request = dispatch(
        &parent,
        "writer",
        vec![exact("write", write.binding.target.clone())],
    );
    let run = route("writer");
    let prepared = policy.prepare_delegation(&parent, &request, &run).unwrap();
    let worker = held(&prepared, &parent, run);
    let bound = policy
        .bind_delegation(prepared, &parent, &request, worker)
        .unwrap();
    assert_denied(policy.authorize(bound.task(), &write), "no effective grant");
}

#[test]
fn refuses_route_substitution_and_unconfirmed_capabilities() {
    let policy = policy(&[]);
    let parent = manager();
    let dispatch = dispatch(
        &parent,
        "writer",
        vec![exact("write", file("src/storage.rs"))],
    );
    let exact = route("writer");
    let edits: [fn(&mut ConfirmedRun); 7] = [
        |r| r.settings.harness = "codex".into(),
        |r| r.settings.instance = Some("other-instance".into()),
        |r| r.settings.via = Some("native".into()),
        |r| r.settings.model = "team/writer-v3".into(),
        |r| r.settings.llm_provider = Some("anthropic".into()),
        |r| {
            r.settings.options.remove("extended");
        },
        |r| r.isolated_hold = false,
    ];
    for edit in edits {
        let mut drift = exact.clone();
        edit(&mut drift);
        assert!(policy
            .prepare_delegation(&parent, &dispatch, &drift)
            .is_err());
        let prepared = policy
            .prepare_delegation(&parent, &dispatch, &exact)
            .unwrap();
        let child = held(&prepared, &parent, drift);
        assert!(policy
            .bind_delegation(prepared, &parent, &dispatch, child)
            .is_err());
    }
    assert!(policy
        .prepare_delegation(&parent, &dispatch, &route("reviewer"))
        .is_err());
}

#[test]
fn checks_fresh_approval_and_the_authenticated_parent_and_child() {
    let policy = policy(&[]);
    let parent = manager();
    let request = dispatch(
        &parent,
        "writer",
        vec![exact("write", file("src/storage.rs"))],
    );
    let run = route("writer");
    let mut revoked = request.clone();
    revoked
        .evidence
        .delegation
        .as_mut()
        .unwrap()
        .current_user_approval = false;
    let prepared = policy.prepare_delegation(&parent, &request, &run).unwrap();
    let worker = held(&prepared, &parent, run.clone());
    assert!(policy
        .bind_delegation(prepared, &parent, &revoked, worker.clone())
        .is_err());
    let prepared = policy.prepare_delegation(&parent, &request, &run).unwrap();
    let bound = policy
        .bind_delegation(prepared, &parent, &request, worker.clone())
        .unwrap();
    assert!(policy
        .resume_delegation(&bound, &parent, &revoked, &worker)
        .is_err());

    let edits: [fn(&mut HeldChild); 6] = [
        |c| c.held = false,
        |c| c.parent_session = "other-parent".into(),
        |c| c.task.role = "reviewer".into(),
        |c| c.task.ancestors.clear(),
        |c| c.task.workspace.push("other-checkout"),
        |c| c.task.ceiling.push(exact("write", file("src/other.rs"))),
    ];
    for edit in edits {
        let prepared = policy.prepare_delegation(&parent, &request, &run).unwrap();
        let mut impostor = worker.clone();
        edit(&mut impostor);
        assert!(policy
            .bind_delegation(prepared, &parent, &request, impostor)
            .is_err());
    }
    let mut switched_parent = parent.clone();
    switched_parent.principal = "different-principal".into();
    assert!(policy
        .resume_delegation(&bound, &switched_parent, &request, &worker)
        .is_err());
}

#[test]
fn withholds_launch_and_resume_when_the_policy_changes() {
    let baseline = policy(&[]);
    let parent = manager();
    let request = dispatch(
        &parent,
        "writer",
        vec![exact("write", file("src/storage.rs"))],
    );
    let run = route("writer");
    let prepared = baseline
        .prepare_delegation(&parent, &request, &run)
        .unwrap();
    let worker = held(&prepared, &parent, run.clone());
    let bound = baseline
        .bind_delegation(prepared, &parent, &request, worker.clone())
        .unwrap();
    let denied = policy(&["agents: {manager: {deny: [write]}}"]);
    assert!(denied
        .prepare_delegation(&parent, &request, &run)
        .unwrap_err()
        .contains("explicitly denied"));
    assert!(denied
        .resume_delegation(&bound, &parent, &request, &worker)
        .is_err());
    let category_denied = policy(&[
        "agents: {manager: {defaults: [{resource: filesystem.file, action: write, effect: deny}]}}",
    ]);
    assert!(category_denied
        .prepare_delegation(&parent, &request, &run)
        .unwrap_err()
        .contains("category is denied"));
    let pattern_request = dispatch(
        &parent,
        "writer",
        vec![Access {
            action: "write".into(),
            target: Scope::Workspace {
                type_name: "filesystem.file".into(),
                root: workspace(),
                pattern: "src/**".into(),
            },
        }],
    );
    assert!(category_denied
        .prepare_delegation(&parent, &pattern_request, &run)
        .unwrap_err()
        .contains("forbidden operation"));
    let changed = policy(&["agents: {manager: {deny: [merge]}}"]);
    assert!(changed.prepare_delegation(&parent, &request, &run).is_ok());
    assert!(changed
        .resume_delegation(&bound, &parent, &request, &worker)
        .unwrap_err()
        .contains("policy"));
    let read_only = policy(&["agents: {manager: {access: read-only}}"]);
    let mut parent = parent;
    parent.native_read_only = true;
    assert!(read_only
        .prepare_delegation(&parent, &request, &run)
        .unwrap_err()
        .contains("inherited read-only"));
}

#[test]
fn preserves_scoped_denials_and_limits_scope_across_a_second_handoff() {
    let deny = "agents: {manager: {deny: [{action: write, resource: private-source}]}}";
    let policy = policy(&[deny, "agents: {manager: {deny: []}}"]);
    let parent = manager();
    let scope = Access {
        action: "write".into(),
        target: Scope::Workspace {
            type_name: "filesystem.file".into(),
            root: workspace(),
            pattern: "src/**".into(),
        },
    };
    let handoff = dispatch(
        &parent,
        "writer",
        vec![scope, exact("delegate", parent.assignment())],
    );
    let run = route("writer");
    let prepared = policy.prepare_delegation(&parent, &handoff, &run).unwrap();
    let worker = held(&prepared, &parent, run);
    let bound = policy
        .bind_delegation(prepared, &parent, &handoff, worker)
        .unwrap();
    let writer = bound.task();
    assert_denied(
        policy.authorize(writer, &file_operation("write", "src/private/data.rs")),
        "explicitly denied",
    );

    let outside = dispatch(
        writer,
        "specialist",
        vec![exact("write", file("docs/unassigned.md"))],
    );
    let run = route("specialist");
    assert!(policy
        .prepare_delegation(writer, &outside, &run)
        .unwrap_err()
        .contains("ceiling exceeds"));
    let forbidden = dispatch(
        writer,
        "specialist",
        vec![
            exact("write", file("src/storage.rs")),
            exact("write", file("src/private/data.rs")),
        ],
    );
    assert!(policy
        .prepare_delegation(writer, &forbidden, &run)
        .unwrap_err()
        .contains("explicitly denied"));

    let assigned = file_operation("write", "src/storage.rs");
    let handoff = dispatch(
        writer,
        "specialist",
        vec![exact("write", assigned.binding.target.clone())],
    );
    let prepared = policy.prepare_delegation(writer, &handoff, &run).unwrap();
    let specialist = held(&prepared, writer, run);
    let bound = policy
        .bind_delegation(prepared, writer, &handoff, specialist.clone())
        .unwrap();
    policy
        .resume_delegation(&bound, writer, &handoff, &specialist)
        .unwrap();
    assert_denied(
        policy.authorize(bound.task(), &file_operation("write", "src/other.rs")),
        "outside the authenticated assignment",
    );
    assert!(matches!(
        policy.authorize(bound.task(), &assigned),
        Decision::Allow(_)
    ));
}

#[test]
fn reviewer_uses_the_default_run_and_native_read_only() {
    let policy = policy(&[]);
    let parent = manager();
    let target = file("src/storage.rs");
    let request = dispatch(&parent, "reviewer", vec![exact("read", target.clone())]);
    let run = route("reviewer");
    let mut unresolved = run.clone();
    unresolved.settings.llm_provider = None;
    assert!(policy
        .prepare_delegation(&parent, &request, &unresolved)
        .is_err());
    let mut unavailable = run.clone();
    unavailable.native_read_only = false;
    assert!(policy
        .prepare_delegation(&parent, &request, &unavailable)
        .is_err());
    let prepared = policy.prepare_delegation(&parent, &request, &run).unwrap();
    assert_eq!(prepared.run().model, "worker/default-v1");
    assert_eq!(prepared.run(), &run.settings);
    assert!(prepared.run().instance.is_none());
    let mut reviewer = held(&prepared, &parent, run.clone());
    reviewer.task.native_read_only = false;
    assert!(policy
        .bind_delegation(prepared, &parent, &request, reviewer)
        .is_err());
    let prepared = policy.prepare_delegation(&parent, &request, &run).unwrap();
    let reviewer = held(&prepared, &parent, run);
    let bound = policy
        .bind_delegation(prepared, &parent, &request, reviewer.clone())
        .unwrap();
    assert!(matches!(
        policy.authorize(bound.task(), &file_operation("read", "src/storage.rs")),
        Decision::Allow(_)
    ));
    assert_denied(
        policy.authorize(bound.task(), &file_operation("write", "src/storage.rs")),
        "outside the authenticated assignment",
    );
    let mut drift = reviewer;
    drift.run.settings.llm_provider = Some("another-provider".into());
    assert!(policy
        .resume_delegation(&bound, &parent, &request, &drift)
        .is_err());
}
