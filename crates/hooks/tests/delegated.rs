#![cfg(target_os = "linux")]

use hooks::{
    contained::{self, ContainedHost, ContainedIoError},
    delegated::{self, CurrentDelegation, DelegatedHost, NativeSession, NativeTransaction},
    workspace::{WorkspaceDenial, WorkspaceHarness, WorkspaceInvocation},
};
use policy::{
    engine::{AuthorizationAudit, AuthorizationCheck, AuthorizationPhase, Effect},
    Access, BoundDelegation, ConfirmedRun, DelegationApproval, DelegationRequest, Evidence,
    HeldChild, LayeredPolicy, Operation, OperationBinding, PolicyLayer, PreparedDelegation, Scope,
    TaskBinding,
};
use serde_json::{json, Value};
use std::{
    cell::{Cell, RefCell},
    fs::{self, File},
    path::Path,
    sync::{Mutex, MutexGuard},
};

const BASE: &str = r#"
resources:
  docs: {type: filesystem.file, root: '$task.workspace', path: 'docs/**'}
  private-docs: {type: filesystem.file, root: '$task.workspace', path: 'docs/private/**'}
agents:
  manager:
    can:
    - {action: delegate, resource: '$task.assignment', role: writer}
    - {action: delegate, resource: '$task.assignment', role: reviewer}
    deny:
    - {action: write, resource: private-docs}
  writer:
    run: {harness: claude, model: test-writer}
    defaults: [{resource: filesystem.file, action: write, effect: allow}]
  reviewer:
    access: read-only
    run: {harness: claude, model: test-reviewer}
    can:
    - {action: read, resource: docs}
"#;

#[derive(Clone)]
struct Snapshot {
    policy: LayeredPolicy,
    dispatch: Operation,
    child: HeldChild,
    event: Value,
}

struct Host {
    root: File,
    parent: TaskBinding,
    initial: Snapshot,
    before_effect: Snapshot,
    rechecked: Cell<bool>,
    native_denied: bool,
}

impl Host {
    fn snapshot(&self) -> &Snapshot {
        if self.rechecked.get() {
            &self.before_effect
        } else {
            &self.initial
        }
    }

    fn execute(
        &self,
        bound: &BoundDelegation,
    ) -> Result<Result<(), ContainedIoError>, WorkspaceDenial> {
        self.rechecked.set(false);
        delegated::execute(self, bound)
    }

    fn set_event(&mut self, path: &str) {
        self.initial.event = edit(path);
        self.before_effect = self.initial.clone();
    }
}

impl ContainedHost for Host {
    fn authenticated_invocation(&self) -> Option<WorkspaceInvocation<'_>> {
        let state = self.snapshot();
        Some(WorkspaceInvocation {
            harness: WorkspaceHarness::Claude,
            event: state.event.as_object().unwrap(),
            cwd: &self.parent.workspace,
            task: &state.child.task,
            policy: &state.policy,
        })
    }

    fn isolated_root(&self) -> Option<&File> {
        Some(&self.root)
    }

    fn revalidate(&self, _: &WorkspaceInvocation<'_>) -> Result<(), WorkspaceDenial> {
        self.rechecked.set(true);
        if self.native_denied {
            return Err(WorkspaceDenial::Policy(
                "native guard denied the edit".into(),
            ));
        }
        Ok(())
    }
}

impl DelegatedHost for Host {
    fn current_delegation(&self) -> Option<CurrentDelegation<'_>> {
        let state = self.snapshot();
        Some(CurrentDelegation {
            parent: &self.parent,
            dispatch: &state.dispatch,
            child: &state.child,
        })
    }
}

fn edit(path: &str) -> Value {
    json!({
        "hook_event_name": "PreToolUse",
        "tool_name": "Edit",
        "tool_input": {"file_path": path, "old_string": "before", "new_string": "after"},
        "session_id": "writer-session",
        "role": "writer"
    })
}

fn prepare(
    workspace: &Path,
    role: &str,
    native_read_only: bool,
) -> (PreparedDelegation, TaskBinding, Snapshot) {
    let layer = PolicyLayer::from_yaml(BASE).unwrap();
    let run = ConfirmedRun {
        settings: policy::RunChoice {
            llm_provider: Some("test-provider".into()),
            ..layer.agents[role].run.clone().unwrap()
        },
        isolated_hold: true,
        native_read_only,
    };
    let policy = LayeredPolicy::new(layer, vec![]).unwrap();
    let access = Access {
        action: if native_read_only { "read" } else { "write" }.into(),
        target: Scope::Workspace {
            type_name: "filesystem.file".into(),
            root: workspace.to_path_buf(),
            pattern: "docs/**".into(),
        },
    };
    let mut parent = TaskBinding {
        authority: "assignment-service".into(),
        task_id: "task".into(),
        session_id: "manager-session".into(),
        assignment_tree: "tree".into(),
        principal: "manager-principal".into(),
        role: "manager".into(),
        scope: "project".into(),
        workspace: workspace.to_path_buf(),
        connections: Default::default(),
        selectors: Default::default(),
        ancestors: Vec::new(),
        ceiling: vec![access.clone()],
        native_read_only: false,
    };
    let assignment = parent.assignment();
    parent.ceiling.push(Access {
        action: "delegate".into(),
        target: Scope::Exact(assignment.clone()),
    });
    let dispatch = Operation {
        selector: None,
        binding: OperationBinding {
            action: "delegate".into(),
            target: assignment,
            digest: None,
            source: None,
        },
        workspace_proof: None,
        child: Some(DelegationRequest {
            role: role.into(),
            scope: parent.scope.clone(),
            workspace: parent.workspace.clone(),
            ceiling: vec![access.clone()],
            isolated_launch_supported: false,
            native_read_only_supported: false,
        }),
        evidence: Evidence {
            delegation: Some(DelegationApproval {
                authority: parent.authority.clone(),
                task_id: parent.task_id.clone(),
                parent_role: parent.role.clone(),
                parent_session: parent.session_id.clone(),
                role: role.into(),
                scope: parent.scope.clone(),
                workspace: parent.workspace.clone(),
                ceiling: vec![access],
                current_user_approval: true,
            }),
            ..Default::default()
        },
    };
    let prepared = policy.prepare_delegation(&parent, &dispatch, &run).unwrap();
    let child = HeldChild {
        held: true,
        parent_session: parent.session_id.clone(),
        task: TaskBinding {
            session_id: format!("{role}-session"),
            principal: format!("{role}-principal"),
            role: prepared.child().role.clone(),
            ancestors: prepared.child().ancestors.clone(),
            ceiling: prepared.child().ceiling.clone(),
            native_read_only,
            ..parent.clone()
        },
        run,
    };
    let initial = Snapshot {
        policy,
        dispatch,
        child,
        event: edit("docs/allowed.md"),
    };
    (prepared, parent, initial)
}

fn launch(workspace: &Path) -> (Host, BoundDelegation) {
    let (prepared, parent, initial) = prepare(workspace, "writer", false);
    let bound = initial
        .policy
        .bind_delegation(prepared, &parent, &initial.dispatch, initial.child.clone())
        .unwrap();
    let host = Host {
        root: File::open(workspace).unwrap(),
        parent,
        before_effect: initial.clone(),
        initial,
        rechecked: Cell::new(false),
        native_denied: false,
    };
    (host, bound)
}

fn assert_policy_denial(
    result: Result<Result<(), ContainedIoError>, WorkspaceDenial>,
    reason: &str,
) {
    assert!(
        matches!(&result, Err(WorkspaceDenial::Policy(message)) if message.contains(reason)),
        "{result:?}"
    );
}

#[test]
fn delegated_edit_requires_live_host_authority_through_the_effect() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = fs::canonicalize(temp.path()).unwrap();
    fs::create_dir_all(workspace.join("docs/private")).unwrap();
    let read = |path| fs::read_to_string(workspace.join(path)).unwrap();
    for path in ["docs/allowed.md", "docs/private/notes.md", "README"] {
        fs::write(workspace.join(path), "before\n").unwrap();
    }
    let (mut host, bound) = launch(&workspace);

    let writer = host.initial.child.task.clone();
    host.initial.child.task = host.parent.clone();
    assert_policy_denial(contained::execute(&host), "no effective grant");
    assert_eq!(read("docs/allowed.md"), "before\n");
    host.initial.child.task = writer;

    // Even the direct (non-delegated) executor must notice a changed
    // assignment or policy after the host refreshes its native permissions.
    host.before_effect.child.task.session_id = "other".into();
    assert!(matches!(
        contained::execute(&host),
        Err(WorkspaceDenial::MissingAssignment)
    ));
    host.rechecked.set(false);
    host.set_event("docs/allowed.md");
    host.before_effect.policy = LayeredPolicy::new(
        PolicyLayer::from_yaml(BASE).unwrap(),
        vec![PolicyLayer::from_yaml("agents: {writer: {deny: [write]}}").unwrap()],
    )
    .unwrap();
    assert!(matches!(
        contained::execute(&host),
        Err(WorkspaceDenial::MissingAssignment)
    ));
    assert_eq!(read("docs/allowed.md"), "before\n");
    host.rechecked.set(false);
    host.set_event("docs/allowed.md");

    // The event still claims the bound writer, but the host observes a sibling.
    host.initial.child.task.session_id = "sibling-session".into();
    assert_policy_denial(host.execute(&bound), "differs from its bound session");
    assert_eq!(read("docs/allowed.md"), "before\n");
    host.initial.child.task = bound.task().clone();

    host.set_event("docs/allowed.md");
    host.before_effect
        .dispatch
        .evidence
        .delegation
        .as_mut()
        .unwrap()
        .current_user_approval = false;
    assert_policy_denial(host.execute(&bound), "not independently authorized");
    assert!(host.rechecked.get());
    assert_eq!(read("docs/allowed.md"), "before\n");

    host.set_event("docs/allowed.md");
    host.before_effect.child.run.settings.model = "different-model".into();
    assert_policy_denial(host.execute(&bound), "differs from the configured");
    assert_eq!(read("docs/allowed.md"), "before\n");

    host.set_event("docs/allowed.md");
    host.before_effect.event = edit("README");
    assert!(matches!(
        host.execute(&bound),
        Err(WorkspaceDenial::MissingContainment)
    ));
    assert_eq!(read("docs/allowed.md"), "before\n");
    assert_eq!(read("README"), "before\n");

    host.set_event("docs/allowed.md");
    host.before_effect.policy = LayeredPolicy::new(
        PolicyLayer::from_yaml(BASE).unwrap(),
        vec![PolicyLayer::from_yaml("agents: {manager: {deny: [delegate]}}").unwrap()],
    )
    .unwrap();
    assert_policy_denial(host.execute(&bound), "explicitly denied");
    assert_eq!(read("docs/allowed.md"), "before\n");

    host.set_event("docs/private/notes.md");
    assert_policy_denial(host.execute(&bound), "explicitly denied");
    assert_eq!(read("docs/private/notes.md"), "before\n");
    host.set_event("README");
    assert_policy_denial(host.execute(&bound), "outside the authenticated assignment");
    assert_eq!(read("README"), "before\n");

    host.set_event("docs/allowed.md");
    host.native_denied = true;
    assert_policy_denial(host.execute(&bound), "native guard denied");
    assert_eq!(read("docs/allowed.md"), "before\n");

    host.native_denied = false;
    host.execute(&bound).unwrap().unwrap();
    assert_eq!(read("docs/allowed.md"), "after\n");
}

struct NativeState {
    parent: TaskBinding,
    current: Snapshot,
    native_denied: bool,
    guard_checks: Cell<usize>,
    audit: RefCell<Vec<(AuthorizationPhase, AuthorizationCheck, Effect, String)>>,
}

struct Transaction<'a>(MutexGuard<'a, NativeState>);

impl NativeTransaction for Transaction<'_> {
    fn audit_authorization(&self, event: AuthorizationAudit<'_>) {
        if let AuthorizationAudit::Finding {
            phase,
            check,
            finding,
        } = event
        {
            self.0
                .audit
                .borrow_mut()
                .push((phase, check, finding.effect, finding.source.clone()));
        }
    }

    fn policy(&self) -> &LayeredPolicy {
        &self.0.current.policy
    }

    fn current_delegation(&self) -> Option<CurrentDelegation<'_>> {
        Some(CurrentDelegation {
            parent: &self.0.parent,
            dispatch: &self.0.current.dispatch,
            child: &self.0.current.child,
        })
    }

    fn pending_invocation(&self) -> Option<WorkspaceInvocation<'_>> {
        Some(WorkspaceInvocation {
            harness: WorkspaceHarness::Claude,
            event: self.0.current.event.as_object().unwrap(),
            cwd: &self.0.parent.workspace,
            task: &self.0.current.child.task,
            policy: self.policy(),
        })
    }

    fn revalidate_pending(&self, _: &WorkspaceInvocation<'_>) -> Result<(), WorkspaceDenial> {
        self.0.guard_checks.set(self.0.guard_checks.get() + 1);
        if self.0.native_denied {
            return Err(WorkspaceDenial::Policy(
                "native guard denied the edit".into(),
            ));
        }
        Ok(())
    }
}

fn native_launch(
    workspace: &Path,
    role: &str,
    read_only: bool,
) -> (PreparedDelegation, Mutex<NativeState>) {
    let (prepared, parent, current) = prepare(workspace, role, read_only);
    (
        prepared,
        Mutex::new(NativeState {
            parent,
            current,
            native_denied: false,
            guard_checks: Cell::new(0),
            audit: RefCell::default(),
        }),
    )
}

#[test]
fn native_session_edits_and_resumes_after_review() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = fs::canonicalize(temp.path()).unwrap();
    let target = workspace.join("docs/allowed.md");
    fs::create_dir(workspace.join("docs")).unwrap();
    fs::write(&target, "before\n").unwrap();
    let (prepared, host) = native_launch(&workspace, "writer", false);
    let session = NativeSession::bind(
        prepared,
        File::open(&workspace).unwrap(),
        &mut Transaction(host.lock().unwrap()),
    )
    .unwrap();
    assert_eq!(
        session.binding().task(),
        &host.lock().unwrap().current.child.task
    );

    session
        .execute(&mut Transaction(host.lock().unwrap()))
        .unwrap()
        .unwrap();
    assert_eq!(fs::read_to_string(&target).unwrap(), "after\n");
    let expected = |phase| {
        [
            (
                phase,
                AuthorizationCheck::Delegation,
                Effect::Allow,
                String::from("layer[0].agents.manager.can"),
            ),
            (
                phase,
                AuthorizationCheck::Operation(0),
                Effect::Allow,
                String::from("layer[0].agents.writer.defaults"),
            ),
        ]
    };
    assert_eq!(
        host.lock().unwrap().audit.get_mut().as_slice(),
        &[
            expected(AuthorizationPhase::Initial),
            expected(AuthorizationPhase::Commit)
        ]
        .concat()
    );

    // A review finding arrives between requests. The host holds the same
    // child again and checks fresh authority before resuming the assignment.
    host.lock().unwrap().current.child.held = false;
    assert!(matches!(
        session.resume(&mut Transaction(host.lock().unwrap())),
        Err(WorkspaceDenial::Policy(message)) if message.contains("not held")
    ));
    {
        let mut transaction = Transaction(host.lock().unwrap());
        transaction.0.current.child.held = true;
        session.resume(&mut transaction).unwrap();
        transaction.0.current.event["tool_input"]["old_string"] = json!("after");
        transaction.0.current.event["tool_input"]["new_string"] = json!("corrected");
        transaction.0.current.child.held = false;
    }
    {
        let mut transaction = Transaction(host.lock().unwrap());
        transaction.0.current.child.held = true;
        session.execute(&mut transaction).unwrap().unwrap();
    }
    assert_eq!(fs::read_to_string(&target).unwrap(), "corrected\n");
    assert_eq!(host.lock().unwrap().guard_checks.get(), 2);

    let mut transaction = Transaction(host.lock().unwrap());
    transaction.0.current.event["tool_input"]["old_string"] = json!("corrected");
    transaction.0.current.event["tool_input"]["new_string"] = json!("revoked");
    transaction
        .0
        .current
        .dispatch
        .evidence
        .delegation
        .as_mut()
        .unwrap()
        .current_user_approval = false;
    assert!(matches!(
        session.resume(&mut transaction),
        Err(WorkspaceDenial::Policy(_))
    ));
    transaction.0.audit.get_mut().clear();
    assert_policy_denial(
        session.execute(&mut transaction),
        "not independently authorized",
    );
    assert_eq!(fs::read_to_string(&target).unwrap(), "corrected\n");
    assert_eq!(transaction.0.guard_checks.get(), 2);
    assert_eq!(
        transaction.0.audit.get_mut().as_slice(),
        &[(
            AuthorizationPhase::Initial,
            AuthorizationCheck::Delegation,
            Effect::Deny,
            String::from("delegation.approval")
        )]
    );
}

#[test]
fn native_session_rejects_changed_state_and_read_only_edits() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = fs::canonicalize(temp.path()).unwrap();
    let target = workspace.join("docs/allowed.md");
    fs::create_dir(workspace.join("docs")).unwrap();
    fs::write(&target, "before\n").unwrap();
    let (prepared, host) = native_launch(&workspace, "writer", false);
    let session = NativeSession::bind(
        prepared,
        File::open(&workspace).unwrap(),
        &mut Transaction(host.lock().unwrap()),
    )
    .unwrap();
    let mut transaction = Transaction(host.lock().unwrap());
    let original = transaction.0.current.clone();

    transaction.0.current.child.task.session_id = "sibling-session".into();
    assert_policy_denial(
        session.execute(&mut transaction),
        "differs from its bound session",
    );
    transaction.0.current = original.clone();
    transaction.0.current.child.run.native_read_only = true;
    assert_policy_denial(session.execute(&mut transaction), "capabilities differ");
    transaction.0.current = original.clone();
    transaction.0.current.child.task.ceiling.clear();
    assert_policy_denial(session.execute(&mut transaction), "inherited assignment");

    transaction.0.current = original;
    transaction.0.native_denied = true;
    assert_policy_denial(
        session.execute(&mut transaction),
        "native guard denied the edit",
    );
    assert_eq!(transaction.0.guard_checks.get(), 1);
    drop(transaction);

    let (prepared, reviewer) = native_launch(&workspace, "reviewer", true);
    let mut review = Transaction(reviewer.lock().unwrap());
    let session =
        NativeSession::bind(prepared, File::open(&workspace).unwrap(), &mut review).unwrap();
    // The pending event still claims a writer session and role.
    assert_policy_denial(session.execute(&mut review), "Native session is read-only");
    assert!(matches!(
        review.0.audit.get_mut().last(),
        Some((AuthorizationPhase::Initial, AuthorizationCheck::Invocation, Effect::Deny, source))
            if source == "assignment.native_read_only"
    ));

    assert_eq!(fs::read_to_string(&target).unwrap(), "before\n");
}

#[test]
fn native_session_requires_the_original_workspace_root() {
    let temp = tempfile::tempdir().unwrap();
    let base = fs::canonicalize(temp.path()).unwrap();
    let workspace = base.join("workspace");
    let other = base.join("other");
    for root in [&workspace, &other] {
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::write(root.join("docs/allowed.md"), "before\n").unwrap();
    }
    let (prepared, host) = native_launch(&workspace, "writer", false);
    assert!(matches!(
        NativeSession::bind(
            prepared,
            File::open(&other).unwrap(),
            &mut Transaction(host.lock().unwrap()),
        ),
        Err(WorkspaceDenial::MissingContainment)
    ));
    let (prepared, host) = native_launch(&workspace, "writer", false);
    let session = NativeSession::bind(
        prepared,
        File::open(&workspace).unwrap(),
        &mut Transaction(host.lock().unwrap()),
    )
    .unwrap();
    session
        .execute(&mut Transaction(host.lock().unwrap()))
        .unwrap()
        .unwrap();
    let moved = base.join("moved");
    fs::rename(&workspace, &moved).unwrap();
    // Resolving to the original inode through a new link is still unsafe.
    std::os::unix::fs::symlink(&moved, &workspace).unwrap();
    assert!(session
        .resume(&mut Transaction(host.lock().unwrap()))
        .is_err());
    fs::remove_file(&workspace).unwrap();
    fs::rename(&other, &workspace).unwrap();
    let mut transaction = Transaction(host.lock().unwrap());
    transaction.0.current.event["tool_input"]["new_string"] = json!("unexpected");
    assert_eq!(
        session.resume(&mut transaction),
        Err(WorkspaceDenial::MissingContainment)
    );
    assert!(matches!(
        session.execute(&mut transaction),
        Err(WorkspaceDenial::MissingContainment)
    ));
    for (root, expected) in [(&workspace, "before\n"), (&moved, "after\n")] {
        assert_eq!(
            fs::read_to_string(root.join("docs/allowed.md")).unwrap(),
            expected
        );
    }
}
