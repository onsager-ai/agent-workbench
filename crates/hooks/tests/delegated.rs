#![cfg(target_os = "linux")]

use hooks::{
    contained::{self, ContainedHost, ContainedIoError},
    delegated::{self, CurrentDelegation, DelegatedHost},
    workspace::{WorkspaceDenial, WorkspaceHarness, WorkspaceInvocation},
};
use policy::{
    Access, BoundDelegation, ConfirmedRun, DelegationApproval, DelegationRequest, Evidence,
    HeldChild, LayeredPolicy, Operation, OperationBinding, PolicyLayer, Scope, TaskBinding,
};
use serde_json::{json, Value};
use std::{
    cell::Cell,
    fs::{self, File},
    path::Path,
};

const BASE: &str = r#"
resources:
  docs: {type: filesystem.file, root: '$task.workspace', path: 'docs/**'}
  private-docs: {type: filesystem.file, root: '$task.workspace', path: 'docs/private/**'}
agents:
  manager:
    can:
    - {action: delegate, resource: '$task.assignment', role: writer}
    deny:
    - {action: write, resource: private-docs}
  writer:
    run: {harness: claude, model: test-writer}
    can:
    - {action: write, resource: docs}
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

fn launch(workspace: &Path) -> (Host, BoundDelegation) {
    let layer = PolicyLayer::from_yaml(BASE).unwrap();
    let run = ConfirmedRun {
        settings: policy::RunChoice {
            llm_provider: Some("test-provider".into()),
            ..layer.agents["writer"].run.clone().unwrap()
        },
        isolated_hold: true,
        native_read_only: false,
    };
    let policy = LayeredPolicy::new(layer, vec![]).unwrap();
    let write = Access {
        action: "write".into(),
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
        ceiling: vec![write.clone()],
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
            role: "writer".into(),
            scope: parent.scope.clone(),
            workspace: parent.workspace.clone(),
            ceiling: vec![write.clone()],
            isolated_launch_supported: false,
            native_read_only_supported: false,
        }),
        evidence: Evidence {
            delegation: Some(DelegationApproval {
                authority: parent.authority.clone(),
                task_id: parent.task_id.clone(),
                parent_role: parent.role.clone(),
                parent_session: parent.session_id.clone(),
                role: "writer".into(),
                scope: parent.scope.clone(),
                workspace: parent.workspace.clone(),
                ceiling: vec![write],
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
            session_id: "writer-session".into(),
            principal: "writer-principal".into(),
            role: prepared.child().role.clone(),
            ancestors: prepared.child().ancestors.clone(),
            ceiling: prepared.child().ceiling.clone(),
            ..parent.clone()
        },
        run,
    };
    let bound = policy
        .bind_delegation(prepared, &parent, &dispatch, child.clone())
        .unwrap();
    let initial = Snapshot {
        policy,
        dispatch,
        child,
        event: edit("docs/allowed.md"),
    };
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
