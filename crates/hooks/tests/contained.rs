#![cfg(target_os = "linux")]

use hooks::{
    contained::{self, ContainedHost, ContainedIoError},
    workspace::{WorkspaceDenial, WorkspaceHarness, WorkspaceInvocation},
};
use policy::{
    engine::{AuthorizationAudit, AuthorizationCheck, AuthorizationPhase, Effect},
    Access, Identity, LayeredPolicy, OperationBinding, PolicyLayer, Resource, Scope, TaskBinding,
};
use resources::workspace::PathError;
use serde_json::{json, Value};
use std::{
    cell::{Cell, RefCell},
    fs::{self, File},
    path::PathBuf,
};

const POLICY: &str = r#"
resources:
  docs:
    type: filesystem.file
    root: $task.workspace
    path: docs/**
  directories:
    type: filesystem.directory
    root: $task.workspace
    path: docs/**
agents:
  writer:
    can:
    - {resource: docs, action: write}
    - {resource: docs, action: delete}
    - {resource: directories, action: create}
"#;

struct Host {
    harness: WorkspaceHarness,
    temp: tempfile::TempDir,
    root: PathBuf,
    descriptor: Option<File>,
    isolation_revoked: Cell<bool>,
    cwd: PathBuf,
    event: Value,
    assignment: Option<TaskBinding>,
    policy: LayeredPolicy,
    commit_policy: Option<LayeredPolicy>,
    rechecked: Cell<bool>,
    audit: RefCell<Vec<Audit>>,
    recheck: fn(&Host) -> Result<(), WorkspaceDenial>,
}

#[derive(Debug, PartialEq, Eq)]
enum Audit {
    Finding(AuthorizationPhase, AuthorizationCheck, Effect, String),
    Changed(AuthorizationPhase),
    PolicyChanged(AuthorizationPhase),
}

impl Host {
    fn new(event: Value) -> Self {
        let temp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(temp.path()).unwrap().join("workspace");
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::write(root.join("docs/old.md"), "original text\n").unwrap();
        fs::write(root.join("README"), "outside scope\n").unwrap();
        let assignment = TaskBinding {
            authority: "assignment service".into(),
            task_id: "test task".into(),
            session_id: "test session".into(),
            assignment_tree: "test tree".into(),
            principal: "test principal".into(),
            role: "writer".into(),
            scope: "test scope".into(),
            workspace: root.clone(),
            connections: Default::default(),
            selectors: Default::default(),
            ancestors: Vec::new(),
            ceiling: [
                ("write", "filesystem.file"),
                ("delete", "filesystem.file"),
                ("create", "filesystem.directory"),
            ]
            .into_iter()
            .map(|(action, type_name)| Access {
                action: action.into(),
                target: Scope::Workspace {
                    type_name: type_name.into(),
                    root: root.clone(),
                    pattern: "docs/**".into(),
                },
            })
            .collect(),
            native_read_only: false,
        };
        Self {
            harness: WorkspaceHarness::Claude,
            temp: temp,
            descriptor: Some(File::open(&root).unwrap()),
            isolation_revoked: Cell::new(false),
            cwd: root.clone(),
            root,
            event,
            assignment: Some(assignment),
            policy: LayeredPolicy::new(PolicyLayer::from_yaml(POLICY).unwrap(), vec![]).unwrap(),
            commit_policy: None,
            rechecked: Cell::new(false),
            audit: RefCell::default(),
            recheck: |_| Ok(()),
        }
    }

    fn execute(&self) -> Result<Result<(), ContainedIoError>, WorkspaceDenial> {
        self.rechecked.set(false);
        contained::execute(self)
    }

    fn read(&self, name: &str) -> String {
        fs::read_to_string(self.root.join(name)).unwrap()
    }
}

impl ContainedHost for Host {
    fn authenticated_invocation(&self) -> Option<WorkspaceInvocation<'_>> {
        let policy = if self.rechecked.get() {
            self.commit_policy.as_ref().unwrap_or(&self.policy)
        } else {
            &self.policy
        };
        Some(WorkspaceInvocation {
            harness: self.harness,
            event: self.event.as_object().unwrap(),
            cwd: &self.cwd,
            task: self.assignment.as_ref()?,
            policy,
        })
    }

    fn isolated_root(&self) -> Option<&File> {
        self.descriptor
            .as_ref()
            .filter(|_| !self.isolation_revoked.get())
    }

    fn revalidate(&self, _: &WorkspaceInvocation<'_>) -> Result<(), WorkspaceDenial> {
        self.rechecked.set(true);
        (self.recheck)(self)
    }

    fn audit_authorization(&self, event: AuthorizationAudit<'_>) {
        self.audit.borrow_mut().push(match event {
            AuthorizationAudit::Finding {
                phase,
                check,
                finding,
            } => Audit::Finding(phase, check, finding.effect, finding.source.clone()),
            AuthorizationAudit::Changed { phase } => Audit::Changed(phase),
            AuthorizationAudit::PolicyChanged { phase } => Audit::PolicyChanged(phase),
        });
    }
}

fn request(tool: &str, input: Value) -> Value {
    json!({"hook_event_name":"PreToolUse", "tool_name":tool, "tool_input":input})
}

fn write(path: &str, content: &str) -> Value {
    request("Write", json!({"file_path":path, "content":content}))
}

fn edit(path: &str, old: &str, new: &str) -> Value {
    request(
        "Edit",
        json!({"file_path":path, "old_string":old, "new_string":new}),
    )
}

fn batch(requests: &[Value]) -> Value {
    let calls: Vec<_> = requests
        .iter()
        .map(|event| json!({"name":event["tool_name"], "input":event["tool_input"]}))
        .collect();
    request("batch", json!({"calls":calls}))
}

#[test]
fn assigned_default_can_write_only_through_containment() {
    let mut host = Host::new(write("docs/old.md", "replaced\n"));
    let binding = OperationBinding {
        action: "write".into(),
        target: Resource {
            type_name: "filesystem.file".into(),
            identity: Identity::Workspace {
                root: host.root.clone(),
                path: host.root.join("docs/old.md"),
            },
        },
        digest: None,
        source: None,
    };
    host.policy = LayeredPolicy::new(
        PolicyLayer::from_yaml(
            "agents: {writer: {defaults: [{resource: filesystem.file, action: write, effect: allow}]}}",
        )
        .unwrap(),
        vec![],
    )
    .unwrap();
    host.assignment.as_mut().unwrap().ceiling = vec![Access {
        action: binding.action.clone(),
        target: Scope::Exact(binding.target.clone()),
    }];

    assert!(host.policy.restrict_workspace("writer", &binding).is_err());
    assert_eq!(host.read("docs/old.md"), "original text\n");
    host.execute().unwrap().unwrap();
    assert_eq!(host.read("docs/old.md"), "replaced\n");
    host.event = write("docs/new.md", "outside assignment");
    assert!(matches!(
        host.execute(),
        Err(WorkspaceDenial::Policy(reason)) if reason.contains("outside the authenticated assignment")
    ));
    assert!(!host.root.join("docs/new.md").exists());
}

#[test]
fn writes_existing_and_new_files_and_edits_from_host_cwd() {
    let mut host = Host::new(batch(&[
        write("new.md", "created\n"),
        edit("old.md", "original text", "edited"),
    ]));
    host.cwd = host.root.join("docs");
    host.event["cwd"] = json!(host.root);
    host.event["role"] = json!("forged role");
    host.execute().unwrap().unwrap();
    assert_eq!(host.read("docs/new.md"), "created\n");
    assert_eq!(host.read("docs/old.md"), "edited\n");
    assert!(!host.root.join("new.md").exists());

    host.event = write("old.md", "a");
    host.execute().unwrap().unwrap();
    assert_eq!(host.read("docs/old.md"), "a");
}

#[test]
fn denied_parent_or_child_prevents_every_effect() {
    let mut host = Host::new(batch(&[
        write("docs/old.md", "changed"),
        write("docs/new/file.md", "created"),
    ]));
    host.assignment
        .as_mut()
        .unwrap()
        .ceiling
        .retain(|access| access.action != "create");
    assert!(matches!(host.execute(), Err(WorkspaceDenial::Policy(_))));
    assert!(matches!(
        host.audit.get_mut().as_slice(),
        [
            Audit::Finding(AuthorizationPhase::Initial, AuthorizationCheck::Operation(0), Effect::Allow, grant),
            Audit::Finding(AuthorizationPhase::Initial, AuthorizationCheck::Operation(1), Effect::Deny, refusal),
        ] if grant == "layer[0].agents.writer.can" && refusal == "operation.binding"
    ));
    assert!(!host.root.join("docs/new").exists());
    assert_eq!(host.read("docs/old.md"), "original text\n");

    host.event = batch(&[write("docs/new.md", "created"), write("README", "changed")]);
    assert!(matches!(host.execute(), Err(WorkspaceDenial::Policy(_))));
    assert!(!host.root.join("docs/new.md").exists());
    assert_eq!(host.read("README"), "outside scope\n");
}

#[test]
fn workspace_audits_commit_and_withholds_the_batch_on_policy_drift() {
    use AuthorizationPhase::{Commit, Initial};
    let mut host = Host::new(batch(&[
        write("docs/old.md", "changed"),
        write("docs/new.md", "created"),
    ]));
    host.commit_policy = Some(
        LayeredPolicy::new(
            PolicyLayer::from_yaml(POLICY).unwrap(),
            vec![PolicyLayer::from_yaml("agents: {writer: {deny: [write]}}").unwrap()],
        )
        .unwrap(),
    );
    let allow = |phase, index| {
        Audit::Finding(
            phase,
            AuthorizationCheck::Operation(index),
            Effect::Allow,
            "layer[0].agents.writer.can".into(),
        )
    };
    assert_eq!(
        host.execute().unwrap_err(),
        WorkspaceDenial::MissingAssignment
    );
    assert_eq!(
        host.audit.get_mut().as_slice(),
        &[
            allow(Initial, 0),
            allow(Initial, 1),
            Audit::PolicyChanged(Commit)
        ]
    );
    assert_eq!(host.read("docs/old.md"), "original text\n");
    assert!(!host.root.join("docs/new.md").exists());

    host.commit_policy = None;
    host.audit.get_mut().clear();
    host.execute().unwrap().unwrap();
    assert_eq!(
        host.audit.get_mut().as_slice(),
        &[
            allow(Initial, 0),
            allow(Initial, 1),
            allow(Commit, 0),
            allow(Commit, 1)
        ]
    );
    assert_eq!(host.read("docs/old.md"), "changed");
    assert_eq!(host.read("docs/new.md"), "created");
}

#[test]
fn unsupported_members_or_edit_conflicts_leave_allowed_members_untouched() {
    let mut host = Host::new(batch(&[
        write("docs/new.md", "created"),
        request(
            "NotebookEdit",
            json!({"notebook_path":"docs/old.md", "new_source":"changed"}),
        ),
    ]));
    assert!(matches!(
        host.execute(),
        Err(WorkspaceDenial::UnsupportedRequest)
    ));
    assert!(!host.root.join("docs/new.md").exists());

    host.event = batch(&[
        write("docs/new.md", "created"),
        edit("docs/old.md", "stale expected text", "changed"),
    ]);
    assert_eq!(host.execute().unwrap().unwrap_err().completed, 0);
    assert!(!host.root.join("docs/new.md").exists());
    assert_eq!(host.read("docs/old.md"), "original text\n");
}

#[test]
fn changed_file_and_parent_are_rejected_before_writing_the_batch() {
    let mut host = Host::new(batch(&[
        write("docs/new.md", "created"),
        write("docs/old.md", "changed"),
    ]));
    host.recheck = |host| {
        fs::rename(
            host.root.join("docs/old.md"),
            host.root.join("docs/previous.md"),
        )
        .unwrap();
        fs::write(host.root.join("docs/old.md"), "replacement\n").unwrap();
        Ok(())
    };
    assert!(matches!(
        host.execute(),
        Err(WorkspaceDenial::MissingContainment)
    ));
    assert!(!host.root.join("docs/new.md").exists());
    assert_eq!(host.read("docs/old.md"), "replacement\n");
    assert_eq!(host.read("docs/previous.md"), "original text\n");

    host.recheck = |host| {
        fs::rename(host.root.join("docs"), host.root.join("previous")).unwrap();
        fs::create_dir(host.root.join("docs")).unwrap();
        Ok(())
    };
    assert!(matches!(
        host.execute(),
        Err(WorkspaceDenial::MissingContainment)
    ));
    assert!(!host.root.join("docs/new.md").exists());
    assert!(!host.root.join("previous/new.md").exists());
    assert_eq!(host.read("previous/old.md"), "replacement\n");
}

#[test]
fn links_never_receive_file_effects() {
    use std::os::unix::fs::symlink;

    let mut host = Host::new(write("docs/alias.md", "changed"));
    let alias = host.root.join("docs/alias.md");
    let target = host.temp.path().join("outside.md");
    fs::write(&target, "outside checkout\n").unwrap();
    symlink(&target, &alias).unwrap();
    assert!(matches!(
        host.execute(),
        Err(WorkspaceDenial::InvalidPath(PathError::UnsafePath))
    ));
    fs::remove_file(&alias).unwrap();
    fs::hard_link(&target, &alias).unwrap();
    assert!(matches!(
        host.execute(),
        Err(WorkspaceDenial::InvalidPath(PathError::UnsafePath))
    ));

    host.event = write("docs/old.md", "changed");
    host.recheck = |host| {
        fs::rename(
            host.root.join("docs/old.md"),
            host.root.join("docs/previous.md"),
        )
        .unwrap();
        symlink(
            host.temp.path().join("outside.md"),
            host.root.join("docs/old.md"),
        )
        .unwrap();
        Ok(())
    };
    assert!(matches!(
        host.execute(),
        Err(WorkspaceDenial::InvalidPath(PathError::UnsafePath))
    ));
    assert_eq!(fs::read_to_string(&target).unwrap(), "outside checkout\n");
    assert_eq!(host.read("docs/previous.md"), "original text\n");
}

#[test]
fn protected_metadata_refuses_the_entire_contained_batch() {
    let host = Host::new(batch(&[
        write("docs/old.md", "changed"),
        write("docs/.codex/auth.json", "fixture"),
    ]));
    assert!(matches!(
        host.execute(),
        Err(WorkspaceDenial::InvalidPath(PathError::UnsafePath))
    ));
    assert_eq!(host.read("docs/old.md"), "original text\n");
    assert!(!host.root.join("docs/.codex").exists());
}

#[test]
fn missing_isolation_and_stale_or_revoked_assignments_refuse_effects() {
    let mut host = Host::new(write("docs/old.md", "changed"));
    host.event["contained"] = json!(true);
    host.event["session_id"] = json!("test session");
    let descriptor = host.descriptor.take();
    assert!(matches!(
        host.execute(),
        Err(WorkspaceDenial::MissingContainment)
    ));
    host.descriptor = descriptor;

    let assignment = host.assignment.take();
    assert!(matches!(
        host.execute(),
        Err(WorkspaceDenial::MissingAssignment)
    ));
    host.assignment = assignment;

    host.recheck = |_| Err(WorkspaceDenial::MissingAssignment);
    assert!(matches!(
        host.execute(),
        Err(WorkspaceDenial::MissingAssignment)
    ));
    host.recheck = |_| Err(WorkspaceDenial::Policy("Native permission revoked.".into()));
    assert!(matches!(host.execute(), Err(WorkspaceDenial::Policy(_))));
    host.recheck = |host| {
        host.isolation_revoked.set(true);
        Ok(())
    };
    assert!(matches!(
        host.execute(),
        Err(WorkspaceDenial::MissingContainment)
    ));
    assert_eq!(host.read("docs/old.md"), "original text\n");
}

#[test]
fn wrong_checkout_descriptor_and_unimplemented_directory_creation_refuse_effects() {
    let mut host = Host::new(write("docs/old.md", "changed"));
    let descriptor = host
        .descriptor
        .replace(File::open(host.cwd.join("docs")).unwrap());
    assert!(matches!(
        host.execute(),
        Err(WorkspaceDenial::MissingContainment)
    ));
    assert_eq!(host.read("docs/old.md"), "original text\n");

    host.descriptor = descriptor;
    host.event = write("docs/new/file.md", "changed");
    assert!(matches!(
        host.execute(),
        Err(WorkspaceDenial::UnsupportedRequest)
    ));
    assert!(!host.root.join("docs/new").exists());
}

fn codex_patch(input: Value) -> Value {
    request("apply_patch", input)
}

fn agy_write(args: Value) -> Value {
    json!({"toolCall": {"name": "write_to_file", "args": args}})
}

#[test]
fn codex_applies_exact_adds_and_ordered_updates_from_the_host_directory() {
    let mut host = Host::new(codex_patch(json!({"command": concat!(
        "*** Begin Patch\n",
        "*** Add File: new.md\n+first\n+\n+  last  \n",
        "*** Update File: old.md\n@@\n keep\n-original text\n+edited\n",
        "@@\n-last\n+end\n*** End of File\n",
        "*** End Patch\n",
    )})));
    host.harness = WorkspaceHarness::Codex;
    host.cwd = host.root.join("docs");
    host.event["cwd"] = json!(host.root);
    fs::write(
        host.cwd.join("old.md"),
        "keep\noriginal text\nmiddle\nlast\n",
    )
    .unwrap();

    host.execute().unwrap().unwrap();
    assert_eq!(host.read("docs/new.md"), "first\n\n  last  \n");
    assert_eq!(host.read("docs/old.md"), "keep\nedited\nmiddle\nend\n");
    assert!(!host.root.join("new.md").exists());

    host.event = codex_patch(json!(concat!(
        "*** Begin Patch\n*** Update File: old.md\n-edited\n+changed\n*** End Patch",
    )));
    host.execute().unwrap().unwrap();
    assert_eq!(host.read("docs/old.md"), "keep\nchanged\nmiddle\nend\n");
}

#[test]
fn codex_prepares_all_updates_before_creating_any_file() {
    let mut host = Host::new(Value::Null);
    host.harness = WorkspaceHarness::Codex;
    for (current, update) in [
        ("old\nold\n", "@@\n-old\n+new\n"),
        ("old\n", "@@\n-missing\n+new\n"),
        ("old\nother\n", "@@\n-old\n+new\n*** End of File\n"),
        ("old\nother\n", "@@\n-other\n+new\n@@\n-old\n+new\n"),
        ("old\nother\n", "@@\n-old\n+new\n other\n@@\n-other\n+new\n"),
        ("old\r\n", "@@\n-old\n+new\n"),
        ("old", "@@\n-old\n+new\n"),
    ] {
        fs::write(host.root.join("docs/old.md"), current).unwrap();
        host.event = codex_patch(json!(format!(
            "*** Begin Patch\n*** Add File: docs/new.md\n+added\n*** Update File: docs/old.md\n{update}*** End Patch"
        )));
        assert_eq!(host.execute().unwrap().unwrap_err().completed, 0);
        assert_eq!(host.read("docs/old.md"), current);
        assert!(!host.root.join("docs/new.md").exists());
    }
}

#[test]
fn codex_rejects_unsupported_effects_and_duplicate_bindings_before_any_write() {
    let mut host = Host::new(Value::Null);
    host.harness = WorkspaceHarness::Codex;
    for change in [
        "*** Add File: docs/old.md\n+overwritten\n",
        "*** Add File: docs/new.md\n+duplicate\n",
        "*** Add File: docs/dir/file\n+extra directory\n",
        "*** Delete File: docs/old.md\n",
        "*** Update File: docs/old.md\n*** Move to: docs/moved.md\n@@\n-original text\n+after\n",
        "*** Update File: docs/old.md\n@@ named\n-original text\n+after\n",
        "*** Update File: docs/old.md\n@@\n+unanchored\n",
        "*** Update File: docs/old.md\n@@\n-original text\n+original text\n",
    ] {
        host.event = codex_patch(json!(format!(
            "*** Begin Patch\n*** Add File: docs/new.md\n+added\n{change}*** End Patch"
        )));
        assert_eq!(
            host.execute().unwrap_err(),
            WorkspaceDenial::UnsupportedRequest,
            "{change}"
        );
        assert_eq!(host.read("docs/old.md"), "original text\n");
        assert!(!host.root.join("docs/new.md").exists());
        assert!(!host.root.join("docs/moved.md").exists());
        assert!(!host.root.join("docs/dir").exists());
    }

    host.event = codex_patch(json!(concat!(
        "*** Begin Patch\n*** Add File: docs/new.md\n+allowed\n",
        "*** Update File: README\n-outside scope\n+denied\n*** End Patch",
    )));
    assert!(matches!(host.execute(), Err(WorkspaceDenial::Policy(_))));
    assert_eq!(host.read("README"), "outside scope\n");
    assert!(!host.root.join("docs/new.md").exists());
}

#[test]
fn codex_rejects_files_changed_during_revalidation() {
    let mut host = Host::new(codex_patch(json!(concat!(
        "*** Begin Patch\n*** Add File: docs/new.md\n+added\n",
        "*** Update File: docs/old.md\n-original text\n+edited\n*** End Patch",
    ))));
    host.harness = WorkspaceHarness::Codex;
    host.recheck = |host| {
        fs::write(host.root.join("docs/old.md"), "changed before commit\n").unwrap();
        Ok(())
    };
    assert_eq!(
        host.execute().unwrap_err(),
        WorkspaceDenial::MissingContainment
    );
    assert_eq!(host.read("docs/old.md"), "changed before commit\n");
    assert!(!host.root.join("docs/new.md").exists());

    host.recheck = |host| {
        fs::write(host.root.join("docs/new.md"), "appeared before commit\n").unwrap();
        Ok(())
    };
    assert_eq!(
        host.execute().unwrap_err(),
        WorkspaceDenial::MissingContainment
    );
    assert_eq!(host.read("docs/new.md"), "appeared before commit\n");
}

#[test]
fn antigravity_writes_require_explicit_overwrite_and_empty_intent() {
    let mut host = Host::new(agy_write(json!({
        "TargetFile":"new.md", "CodeContent":"new text"
    })));
    host.harness = WorkspaceHarness::Antigravity;
    host.cwd = host.root.join("docs");
    host.event["cwd"] = json!(host.root);
    host.execute().unwrap().unwrap();
    assert_eq!(host.read("docs/new.md"), "new text");

    for args in [
        json!({"TargetFile":"old.md", "CodeContent":"next", "Overwrite":false}),
        json!({"TargetFile":"old.md", "CodeContent":"next"}),
        json!({"TargetFile":"old.md", "CodeContent":"next", "EmptyFile":true, "Overwrite":true}),
        json!({"TargetFile":"old.md", "CodeContent":"", "Overwrite":true}),
    ] {
        host.event = agy_write(args);
        assert_eq!(
            host.execute().unwrap_err(),
            WorkspaceDenial::UnsupportedRequest
        );
        assert_eq!(host.read("docs/old.md"), "original text\n");
    }

    host.event = agy_write(json!({
        "TargetFile":"old.md", "CodeContent":"short", "Overwrite":true
    }));
    host.execute().unwrap().unwrap();
    assert_eq!(host.read("docs/old.md"), "short");
    assert_eq!(host.execute().unwrap().unwrap_err().completed, 0);

    for (path, overwrite) in [("old.md", true), ("empty.md", false)] {
        host.event = agy_write(json!({
            "TargetFile":path, "CodeContent":"", "EmptyFile":true, "Overwrite":overwrite
        }));
        host.execute().unwrap().unwrap();
        assert_eq!(host.read(&format!("docs/{path}")), "");
    }
}
