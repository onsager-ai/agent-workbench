#![cfg(target_os = "linux")]

use hooks::{
    contained::{self, ContainedHost, ContainedIoError},
    workspace::{WorkspaceDenial, WorkspaceHarness, WorkspaceInvocation},
};
use policy::{Access, LayeredPolicy, PolicyLayer, Scope, TaskBinding};
use resources::workspace::PathError;
use serde_json::{json, Value};
use std::{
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
    - {resource: directories, action: create}
"#;

struct Host {
    temp: tempfile::TempDir,
    root: PathBuf,
    descriptor: Option<File>,
    cwd: PathBuf,
    event: Value,
    assignment: Option<TaskBinding>,
    policy: LayeredPolicy,
    recheck: fn(&Host) -> Result<(), WorkspaceDenial>,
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
            temp: temp,
            descriptor: Some(File::open(&root).unwrap()),
            cwd: root.clone(),
            root,
            event,
            assignment: Some(assignment),
            policy: LayeredPolicy::new(PolicyLayer::from_yaml(POLICY).unwrap(), vec![]).unwrap(),
            recheck: |_| Ok(()),
        }
    }

    fn execute(&self) -> Result<Result<(), ContainedIoError>, WorkspaceDenial> {
        contained::execute(self)
    }

    fn read(&self, name: &str) -> String {
        fs::read_to_string(self.root.join(name)).unwrap()
    }
}

impl ContainedHost for Host {
    fn authenticated_invocation(&self) -> Option<WorkspaceInvocation<'_>> {
        Some(WorkspaceInvocation {
            harness: WorkspaceHarness::Claude,
            event: self.event.as_object().unwrap(),
            cwd: &self.cwd,
            task: self.assignment.as_ref()?,
            policy: &self.policy,
        })
    }

    fn isolated_root(&self) -> Option<&File> {
        self.descriptor.as_ref()
    }

    fn revalidate(&self, _: &WorkspaceInvocation<'_>) -> Result<(), WorkspaceDenial> {
        (self.recheck)(self)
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
    assert!(!host.root.join("docs/new").exists());
    assert_eq!(host.read("docs/old.md"), "original text\n");

    host.event = batch(&[write("docs/new.md", "created"), write("README", "changed")]);
    assert!(matches!(host.execute(), Err(WorkspaceDenial::Policy(_))));
    assert!(!host.root.join("docs/new.md").exists());
    assert_eq!(host.read("README"), "outside scope\n");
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
