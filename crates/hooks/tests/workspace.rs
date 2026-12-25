#![cfg(unix)]

use hooks::{
    execute_workspace,
    workspace::{
        AuthorizedWorkspaceInvocation, WorkspaceDenial, WorkspaceExecutor, WorkspaceHarness,
        WorkspaceInvocation,
    },
};
use policy::{Access, Identity, LayeredPolicy, PolicyLayer, Scope, TaskBinding};
use resources::workspace::PathError;
use serde_json::{json, Map, Value};
use std::{
    cell::RefCell,
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

const BASE: &str = r#"
resources:
  docs:
    type: filesystem.file
    root: $task.workspace
    path: docs/**
  docs-dirs:
    type: filesystem.directory
    root: $task.workspace
    path: docs/**
agents:
  manager:
    can:
    - {resource: $task.assignment, action: delegate, role: writer}
  lead: {}
  writer:
    can:
    - {resource: docs, action: write}
    - {resource: docs, action: delete}
    - {resource: docs-dirs, action: create}
  reviewer:
    access: read-only
    can:
    - {resource: docs, action: read}
"#;

struct Fixture {
    _temp: tempfile::TempDir,
    root: PathBuf,
    outside: PathBuf,
    task: TaskBinding,
}

impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let parent = fs::canonicalize(temp.path()).unwrap();
        let root = parent.join("work");
        let outside = parent.join("outside.txt");
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::write(root.join("docs/a.md"), "old\n").unwrap();
        fs::write(root.join("docs/b.md"), "old\n").unwrap();
        fs::write(root.join("README"), "leave alone\n").unwrap();
        fs::write(&outside, "outside\n").unwrap();
        let task = TaskBinding {
            authority: "test assignment service".into(),
            task_id: "test task".into(),
            session_id: "test session".into(),
            assignment_tree: "test tree".into(),
            principal: "test principal".into(),
            role: "writer".into(),
            scope: "test scope".into(),
            workspace: root.clone(),
            connections: BTreeMap::new(),
            selectors: BTreeMap::new(),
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
                    pattern: "**".into(),
                },
            })
            .collect(),
            native_read_only: false,
        };
        Self {
            _temp: temp,
            root,
            outside,
            task,
        }
    }

    fn check(
        &self,
        harness: WorkspaceHarness,
        event: Value,
        cwd: &Path,
        host: Option<&TestHost>,
    ) -> Result<(), WorkspaceDenial> {
        execute_workspace(&TestExecutor {
            harness,
            event: event.as_object().unwrap(),
            cwd,
            task: Some(&self.task),
            policy: &policy(&[]),
            host,
        })
    }
}

fn policy(layers: &[&str]) -> LayeredPolicy {
    LayeredPolicy::new(
        PolicyLayer::from_yaml(BASE).unwrap(),
        layers
            .iter()
            .map(|input| PolicyLayer::from_yaml(input).unwrap())
            .collect(),
    )
    .unwrap()
}

#[derive(Default)]
struct TestHost(RefCell<Vec<(String, PathBuf)>>);

struct TestExecutor<'a> {
    harness: WorkspaceHarness,
    event: &'a Map<String, Value>,
    cwd: &'a Path,
    task: Option<&'a TaskBinding>,
    policy: &'a LayeredPolicy,
    host: Option<&'a TestHost>,
}

impl WorkspaceExecutor for TestExecutor<'_> {
    type Output = ();

    fn authenticated_invocation(&self) -> Option<WorkspaceInvocation<'_>> {
        Some(WorkspaceInvocation {
            harness: self.harness,
            event: self.event,
            cwd: self.cwd,
            task: self.task?,
            policy: self.policy,
        })
    }

    fn execute_contained(
        &self,
        approved: AuthorizedWorkspaceInvocation<'_>,
    ) -> Result<Self::Output, WorkspaceDenial> {
        let host = self.host.ok_or(WorkspaceDenial::MissingContainment)?;
        *host.0.borrow_mut() = approved
            .operations()
            .iter()
            .map(|operation| {
                let Identity::Workspace { path, .. } = &operation.target.identity else {
                    panic!("expected workspace target")
                };
                (operation.action.clone(), path.clone())
            })
            .collect();
        Ok(())
    }
}

fn claude_write(path: impl AsRef<Path>) -> Value {
    json!({"hook_event_name": "PreToolUse", "tool_name": "Write",
        "tool_input": {"file_path": path.as_ref(), "content": ""}})
}

fn codex_patch(input: Value) -> Value {
    json!({"hook_event_name": "PreToolUse", "tool_name": "apply_patch", "tool_input": input})
}

#[test]
fn writer_uses_trusted_cwd_and_may_create_a_file_without_writing_it_in_the_hook() {
    let fixture = Fixture::new();
    let cwd = fixture.root.join("docs");
    let mut event = claude_write("new.md");
    event["cwd"] = json!(fixture.root);
    event["role"] = json!("reviewer");
    let host = TestHost::default();
    assert_eq!(
        fixture.check(WorkspaceHarness::Claude, event, &cwd, Some(&host)),
        Ok(())
    );
    assert_eq!(*host.0.borrow(), [("write".to_owned(), cwd.join("new.md"))]);
    assert!(!cwd.join("new.md").exists());
}

#[test]
fn patch_checks_create_delete_and_move_endpoints_as_one_request() {
    let fixture = Fixture::new();
    let host = TestHost::default();
    let patch = json!({"command": concat!(
        "*** Begin Patch\n",
        "*** Add File: docs/new/add.md\n+added\n",
        "*** Delete File: docs/b.md\n",
        "*** Update File: docs/a.md\n*** Move to: docs/moved.md\n@@\n-old\n+new\n",
        "*** End Patch",
    )});
    assert_eq!(
        fixture.check(
            WorkspaceHarness::Codex,
            codex_patch(patch.clone()),
            &fixture.root,
            Some(&host)
        ),
        Ok(())
    );
    assert_eq!(
        *host.0.borrow(),
        [
            ("create".to_owned(), fixture.root.join("docs/new")),
            ("write".to_owned(), fixture.root.join("docs/new/add.md")),
            ("delete".to_owned(), fixture.root.join("docs/b.md")),
            ("delete".to_owned(), fixture.root.join("docs/a.md")),
            ("write".to_owned(), fixture.root.join("docs/moved.md")),
        ]
    );

    let mixed = patch["command"]
        .as_str()
        .unwrap()
        .replace("docs/moved.md", "moved.md");
    assert!(matches!(
        fixture.check(
            WorkspaceHarness::Codex,
            codex_patch(json!(mixed)),
            &fixture.root,
            Some(&host)
        ),
        Err(WorkspaceDenial::Policy(_))
    ));

    let restricted = policy(&["agents:\n  writer:\n    deny: [{effect: deletes}]"]);
    assert!(matches!(
        execute_workspace(&TestExecutor {
            harness: WorkspaceHarness::Codex,
            event: codex_patch(patch).as_object().unwrap(),
            cwd: &fixture.root,
            task: Some(&fixture.task),
            policy: &restricted,
            host: Some(&host),
        }),
        Err(WorkspaceDenial::Policy(_))
    ));
    assert_eq!(
        fs::read_to_string(fixture.root.join("docs/a.md")).unwrap(),
        "old\n"
    );
    assert!(fixture.root.join("docs/b.md").is_file());
    assert!(!fixture.root.join("docs/new").exists());
    assert!(!fixture.root.join("moved.md").exists());
}

#[test]
fn parent_creation_needs_its_own_permission() {
    let mut fixture = Fixture::new();
    fixture.task.ceiling.retain(|entry| entry.action == "write");
    assert!(matches!(
        fixture.check(
            WorkspaceHarness::Claude,
            claude_write("docs/new/file.md"),
            &fixture.root,
            Some(&TestHost::default())
        ),
        Err(WorkspaceDenial::Policy(_))
    ));
    assert!(!fixture.root.join("docs/new").exists());
}

#[test]
fn rejects_links_path_aliases_protected_metadata_and_wrong_checkout() {
    use std::os::unix::fs::symlink;

    let fixture = Fixture::new();
    let dir = fixture.root.join("docs");
    symlink(&fixture.outside, dir.join("linked.md")).unwrap();
    symlink(dir.join("absent"), dir.join("dangling.md")).unwrap();
    symlink(&dir, fixture.root.join("alias")).unwrap();
    fs::hard_link(&fixture.outside, dir.join("hard.md")).unwrap();
    let host = TestHost::default();
    for path in [
        "docs/linked.md",
        "docs/hard.md",
        "docs/dangling.md",
        "alias/a.md",
        "docs/../README",
        "docs/./a.md",
        "docs//a.md",
        "docs/.GIT/config",
        "docs/.agents/hooks.json",
        "docs/.awb/policy",
        ".github/HOOKS/agent-workbench.json",
    ] {
        assert_eq!(
            fixture.check(
                WorkspaceHarness::Claude,
                claude_write(path),
                &fixture.root,
                Some(&host)
            ),
            Err(WorkspaceDenial::InvalidPath(PathError::UnsafePath)),
            "{path}"
        );
    }
    assert_eq!(
        fixture.check(
            WorkspaceHarness::Claude,
            claude_write(&fixture.outside),
            &fixture.root,
            Some(&host)
        ),
        Err(WorkspaceDenial::InvalidPath(PathError::OutsideWorkspace))
    );
    assert_eq!(
        fixture.check(
            WorkspaceHarness::Claude,
            claude_write(dir.join("a.md")),
            fixture.outside.parent().unwrap(),
            Some(&host)
        ),
        Err(WorkspaceDenial::InvalidPath(PathError::OutsideWorkspace))
    );
    assert_eq!(fs::read_to_string(&fixture.outside).unwrap(), "outside\n");
}

#[test]
fn trusts_neither_an_uncontained_route_nor_a_payload_claim() {
    let mut fixture = Fixture::new();
    let mut event = claude_write("docs/a.md");
    event["session_id"] = json!("test session");
    event["role"] = json!("writer");
    event["host_contained"] = json!(true);
    assert_eq!(
        fixture.check(WorkspaceHarness::Claude, event.clone(), &fixture.root, None),
        Err(WorkspaceDenial::MissingContainment)
    );
    let host = TestHost::default();
    assert_eq!(
        execute_workspace(&TestExecutor {
            harness: WorkspaceHarness::Claude,
            event: event.as_object().unwrap(),
            cwd: &fixture.root,
            task: None,
            policy: &policy(&[]),
            host: Some(&host),
        }),
        Err(WorkspaceDenial::MissingAssignment)
    );
    assert!(host.0.borrow().is_empty());
    fixture.task.role = "reviewer".into();
    fixture.task.native_read_only = true;
    assert!(matches!(
        fixture.check(WorkspaceHarness::Claude, event, &fixture.root, Some(&TestHost::default())),
        Err(WorkspaceDenial::Policy(reason)) if reason.contains("read-only")
    ));
}

#[test]
fn writer_authority_is_separate_from_manager_and_inherits_ancestor_denials() {
    let mut fixture = Fixture::new();
    let mut event = claude_write("docs/a.md");
    event["role"] = json!("writer");
    event["session_id"] = json!("writer session");
    let host = TestHost::default();

    fixture.task.role = "manager".into();
    assert!(matches!(
        fixture.check(WorkspaceHarness::Claude, event.clone(), &fixture.root, Some(&host)),
        Err(WorkspaceDenial::Policy(reason)) if reason.contains("no effective grant")
    ));
    assert!(host.0.borrow().is_empty());

    fixture.task.role = "writer".into();
    fixture.task.session_id = "writer session".into();
    fixture.task.ancestors = vec!["manager".into(), "lead".into()];
    assert_eq!(
        fixture.check(
            WorkspaceHarness::Claude,
            event.clone(),
            &fixture.root,
            Some(&host)
        ),
        Ok(())
    );
    host.0.borrow_mut().clear();

    let restricted = policy(&["agents: {manager: {deny: [{action: write, resource: docs}]}}"]);
    assert!(matches!(
        execute_workspace(&TestExecutor {
            harness: WorkspaceHarness::Claude,
            event: event.as_object().unwrap(),
            cwd: &fixture.root,
            task: Some(&fixture.task),
            policy: &restricted,
            host: Some(&host),
        }),
        Err(WorkspaceDenial::Policy(reason)) if reason.contains("explicitly denied")
    ));
    assert!(host.0.borrow().is_empty());

    fixture.task.native_read_only = true;
    assert!(matches!(
        fixture.check(WorkspaceHarness::Claude, event, &fixture.root, Some(&host)),
        Err(WorkspaceDenial::Policy(reason)) if reason.contains("read-only")
    ));
    assert!(host.0.borrow().is_empty());
}

#[test]
fn executor_performs_the_checked_write_and_can_refuse_at_the_point_of_effect() {
    use std::os::unix::fs::FileExt;

    // Models a dispatcher with one pinned file in an isolated test checkout.
    struct SingleWrite<'a> {
        invocation: WorkspaceInvocation<'a>,
        target: &'a Path,
        file: Option<fs::File>,
    }

    impl WorkspaceExecutor for SingleWrite<'_> {
        type Output = std::io::Result<usize>;

        fn authenticated_invocation(&self) -> Option<WorkspaceInvocation<'_>> {
            Some(self.invocation)
        }

        fn execute_contained(
            &self,
            approved: AuthorizedWorkspaceInvocation<'_>,
        ) -> Result<Self::Output, WorkspaceDenial> {
            let file = self
                .file
                .as_ref()
                .ok_or(WorkspaceDenial::MissingContainment)?;
            let invocation = approved.invocation();
            assert!(std::ptr::eq(invocation.task, self.invocation.task));
            assert!(std::ptr::eq(invocation.event, self.invocation.event));
            assert_eq!(invocation.cwd, self.invocation.cwd);
            let [binding] = approved.operations() else {
                return Err(WorkspaceDenial::MissingContainment);
            };
            let Identity::Workspace { root, path } = &binding.target.identity else {
                return Err(WorkspaceDenial::MissingContainment);
            };
            if binding.action != "write"
                || root != &invocation.task.workspace
                || path.as_path() != self.target
            {
                return Err(WorkspaceDenial::MissingContainment);
            }
            let content = invocation
                .event
                .get("tool_input")
                .and_then(|input| input.get("content"))
                .and_then(Value::as_str)
                .unwrap();
            Ok(file.write_at(content.as_bytes(), 0))
        }
    }

    let fixture = Fixture::new();
    let target = fixture.root.join("docs/a.md");
    let mut event = claude_write("docs/a.md");
    event["tool_input"]["content"] = json!("new\n");
    let policy = policy(&[]);
    let mut executor = SingleWrite {
        invocation: WorkspaceInvocation {
            harness: WorkspaceHarness::Claude,
            event: event.as_object().unwrap(),
            cwd: &fixture.root,
            task: &fixture.task,
            policy: &policy,
        },
        target: &target,
        file: None,
    };
    assert!(matches!(
        execute_workspace(&executor),
        Err(WorkspaceDenial::MissingContainment)
    ));
    assert_eq!(fs::read_to_string(&target).unwrap(), "old\n");
    executor.target = &fixture.outside;
    executor.file = Some(
        fs::OpenOptions::new()
            .write(true)
            .open(executor.target)
            .unwrap(),
    );
    assert!(matches!(
        execute_workspace(&executor),
        Err(WorkspaceDenial::MissingContainment)
    ));
    assert_eq!(fs::read_to_string(&fixture.outside).unwrap(), "outside\n");
    executor.target = &target;
    executor.file = Some(fs::OpenOptions::new().write(true).open(&target).unwrap());
    assert_eq!(execute_workspace(&executor).unwrap().unwrap(), 4);
    assert_eq!(fs::read_to_string(&target).unwrap(), "new\n");
}

#[test]
fn antigravity_reads_native_args_and_rejects_ambiguous_paths() {
    let fixture = Fixture::new();
    let host = TestHost::default();
    let agy = |name: &str, args: Value| json!({"toolCall": {"name": name, "args": args}});
    assert_eq!(
        fixture.check(
            WorkspaceHarness::Antigravity,
            agy(
                "write_to_file",
                json!({"TargetFile": "docs/new.md", "CodeContent": "content", "Overwrite": false})
            ),
            &fixture.root,
            Some(&host),
        ),
        Ok(())
    );
    assert_eq!(
        fixture.check(
            WorkspaceHarness::Antigravity,
            agy(
                "delete_file",
                json!({"Path": "docs/b.md", "TargetFile": "README"})
            ),
            &fixture.root,
            Some(&host),
        ),
        Err(WorkspaceDenial::MalformedRequest)
    );
}

#[test]
fn a_native_edit_batch_needs_permission_for_every_child() {
    let fixture = Fixture::new();
    let host = TestHost::default();
    let mut event = json!({
        "tool_name": "multi_tool_use.parallel",
        "tool_input": {"tool_uses": [
            {"recipient_name": "functions.MultiEdit", "parameters": {"file_path": "docs/a.md", "edits": [
                {"old_string": "old", "new_string": "new"},
                {"old_string": "new", "new_string": "newer", "replace_all": true},
            ]}},
            {"recipient_name": "functions.Write", "parameters": {"file_path": "docs/new.md", "content": "other"}},
        ]},
    });
    assert_eq!(
        fixture.check(
            WorkspaceHarness::Claude,
            event.clone(),
            &fixture.root,
            Some(&host)
        ),
        Ok(())
    );
    host.0.borrow_mut().clear();
    event["tool_input"]["tool_uses"][1]["parameters"]["file_path"] = json!("README");
    assert!(matches!(
        fixture.check(
            WorkspaceHarness::Claude,
            event.clone(),
            &fixture.root,
            Some(&host)
        ),
        Err(WorkspaceDenial::Policy(_))
    ));
    assert!(host.0.borrow().is_empty());
    assert_eq!(
        fs::read_to_string(fixture.root.join("docs/a.md")).unwrap(),
        "old\n"
    );
    event["tool_input"]["tool_uses"][1]["parameters"]["file_path"] = json!("docs/new.md");
    event["tool_input"]["tool_uses"][1]["cwd"] = json!(fixture.outside.parent().unwrap());
    assert_eq!(
        fixture.check(WorkspaceHarness::Claude, event, &fixture.root, Some(&host)),
        Err(WorkspaceDenial::MalformedRequest)
    );
    assert!(host.0.borrow().is_empty());
}

#[test]
fn malformed_and_unsupported_requests_never_reach_the_host_check() {
    let fixture = Fixture::new();
    let host = TestHost::default();
    for input in [
        json!("*** Begin Patch\n*** End Patch"),
        json!("*** Begin Patch\n*** Update File: docs/a.md\n@@\n*** End Patch"),
        json!("*** Begin Patch\n*** Add File: docs/a.md\n+ok\n*** Move to: README\n*** End Patch"),
        json!("*** Begin Patch\n*** Environment ID: remote\n*** Add File: docs/new.md\n+ok\n*** End Patch"),
    ] {
        assert!(fixture.check(WorkspaceHarness::Codex, codex_patch(input), &fixture.root, Some(&host)).is_err());
    }
    assert_eq!(
        fixture.check(
            WorkspaceHarness::Claude,
            json!({
                "tool_name": "MultiEdit", "tool_input": {"file_path": "docs/a.md", "edits": []},
            }),
            &fixture.root,
            Some(&host)
        ),
        Err(WorkspaceDenial::MalformedRequest)
    );
    assert_eq!(
        fixture.check(
            WorkspaceHarness::Copilot,
            claude_write("docs/a.md"),
            &fixture.root,
            Some(&host)
        ),
        Err(WorkspaceDenial::UnsupportedRequest)
    );
    assert!(host.0.borrow().is_empty());
}

#[test]
fn shell_and_wrapped_invocations_cannot_enter_the_assigned_write_executor() {
    let fixture = Fixture::new();
    let host = TestHost::default();
    for event in [
        json!({"tool_name": "Bash", "tool_input": {"command": "touch docs/new.md"}}),
        json!({
            "tool_name": "mcp__t3_code__tool_call",
            "tool_input": {"name": "Write", "arguments": {"file_path": "docs/new.md", "content": ""}},
        }),
        json!({
            "tool_name": "mcp__other__batch",
            "tool_input": {"calls": [{"tool": "Write", "input": {"file_path": "docs/new.md", "content": ""}}]},
        }),
    ] {
        assert_eq!(
            fixture.check(WorkspaceHarness::Claude, event, &fixture.root, Some(&host)),
            Err(WorkspaceDenial::UnsupportedRequest)
        );
    }
    assert!(host.0.borrow().is_empty());
    assert!(!fixture.root.join("docs/new.md").exists());
}
