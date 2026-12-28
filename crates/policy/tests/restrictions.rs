use policy::engine::Effect as Disposition;
use policy::{Identity, LayeredPolicy, OperationBinding, PolicyLayer, Resource};
use std::path::PathBuf;

const BASE: &str = "
resources:
  source: {type: filesystem.file, root: '$task.workspace', path: 'src/**'}
  local: {type: filesystem.file, root: '$task.workspace', path: 'src/local.rs'}
  docs: {type: filesystem.file, root: '$task.workspace', path: 'docs/*'}
  source-dirs: {type: filesystem.directory, root: '$task.workspace', path: 'src/**'}
agents:
  editor:
    can:
    - {action: read, resource: [source, docs]}
    - {action: read, resource: '$task.pull-request'}
    - {action: write, resource: source}
    - {action: delete, resource: source}
    - {action: list, resource: source-dirs}
    - {action: create, resource: source-dirs}
  observer: {}
";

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

fn workspace() -> PathBuf {
    if cfg!(windows) {
        r"C:\work".into()
    } else {
        "/work".into()
    }
}

fn operation(kind: &str, action: &str, relative: &str) -> OperationBinding {
    let root = workspace();
    let path = root.join(relative.replace('/', std::path::MAIN_SEPARATOR_STR));
    OperationBinding {
        action: action.into(),
        target: Resource {
            type_name: format!("filesystem.{kind}"),
            identity: Identity::Workspace { root, path },
        },
        digest: None,
        source: None,
    }
}

#[test]
fn workspace_restrictions_intersect_the_base_and_each_explicit_list() {
    let source = operation("file", "read", "src/main.rs");
    let local = operation("file", "read", "src/local.rs");
    let docs = operation("file", "read", "docs/guide.md");
    let policy_without_layers = policy(&["agents: {editor: {}}"]);
    for binding in [&source, &local, &docs] {
        assert_eq!(
            policy_without_layers.restrict_workspace("editor", binding),
            Ok(())
        );
    }
    assert!(policy_without_layers
        .restrict_workspace("observer", &source)
        .is_err());
    assert!(policy_without_layers
        .restrict_workspace("unknown", &source)
        .is_err());

    let source_only = "agents: {editor: {can: [{action: read, resource: source}]}}";
    let local_and_docs = "agents: {editor: {can: [{action: read, resource: [local, docs]}]}}";
    let narrowed = policy(&[source_only, local_and_docs]);
    assert_eq!(narrowed.restrict_workspace("editor", &local), Ok(()));
    assert!(narrowed.restrict_workspace("editor", &source).is_err());
    assert!(narrowed.restrict_workspace("editor", &docs).is_err());

    let empty = policy(&["agents: {editor: {can: []}}"]);
    assert!(empty.restrict_workspace("editor", &source).is_err());
    let task_only =
        policy(&["agents: {editor: {can: [{action: read, resource: '$task.pull-request'}]}}"]);
    assert!(task_only.restrict_workspace("editor", &source).is_err());
    let missing_base = policy(&["agents: {observer: {can: [{action: read, resource: source}]}}"]);
    assert!(missing_base
        .restrict_workspace("observer", &source)
        .is_err());
}

#[test]
fn workspace_restrictions_apply_scoped_action_and_effect_denials() {
    let scoped = "agents: {editor: {deny: [{action: write, resource: local}, {action: read, resource: '$task.pull-request'}]}}";
    let actions = "agents: {editor: {deny: [create, {effect: deletes}]}}";
    let policy = policy(&[scoped, actions]);
    for (kind, action, path) in [
        ("file", "write", "src/local.rs"),
        ("file", "delete", "src/main.rs"),
        ("directory", "create", "src/new"),
    ] {
        assert!(policy
            .restrict_workspace("editor", &operation(kind, action, path))
            .unwrap_err()
            .contains("explicitly denied"));
    }
    for (kind, action, path) in [
        ("file", "read", "src/local.rs"),
        ("file", "write", "src/main.rs"),
        ("directory", "list", "src/nested"),
    ] {
        assert_eq!(
            policy.restrict_workspace("editor", &operation(kind, action, path)),
            Ok(())
        );
    }
}

#[test]
fn workspace_restrictions_read_only_allows_reads_and_blocks_mutation() {
    let read_only = policy(&["agents: {editor: {access: read-only}}"]);
    for (kind, action, path) in [
        ("file", "read", "src/main.rs"),
        ("directory", "list", "src/nested"),
    ] {
        assert_eq!(
            read_only.restrict_workspace("editor", &operation(kind, action, path)),
            Ok(())
        );
    }
    for (kind, action, path) in [
        ("file", "write", "src/main.rs"),
        ("file", "delete", "src/main.rs"),
        ("directory", "create", "src/new"),
    ] {
        assert!(read_only
            .restrict_workspace("editor", &operation(kind, action, path))
            .unwrap_err()
            .contains("read-only"));
    }
}

#[test]
fn workspace_restrictions_require_a_supported_type_action_and_path() {
    let policy = policy(&[]);
    for (kind, action, path) in [
        ("file", "read", "../outside"),
        ("file", "read", "src/../local.rs"),
        ("file", "read", "src/.git/HEAD"),
        ("file", "read", "src//local.rs"),
        ("file", "list", "src/local.rs"),
        ("directory", "move", "src/nested"),
        ("directory", "delete", "src/nested"),
        ("symlink", "read", "src/alias"),
    ] {
        assert!(policy
            .restrict_workspace("editor", &operation(kind, action, path))
            .is_err());
    }
    for (kind, action, path) in [
        ("file", "delete", "src/main.rs"),
        ("directory", "create", "src/new"),
    ] {
        assert_eq!(
            policy.restrict_workspace("editor", &operation(kind, action, path)),
            Ok(())
        );
    }
    let mut with_digest = operation("file", "read", "src/main.rs");
    with_digest.digest = Some(format!("sha256:{}", "ab".repeat(32)));
    assert!(policy.restrict_workspace("editor", &with_digest).is_err());

    let mut binding = operation("file", "read", "src/main.rs");
    binding.target.identity = Identity::Assignment {
        authority: "assignment-service".into(),
        id: "unrelated-task".into(),
    };
    assert!(policy.restrict_workspace("editor", &binding).is_err());
}

#[test]
fn workspace_restrictions_reject_unavailable_conditions_and_limits() {
    for (clause, reason) in [
        ("when: [reviewed]", "unsupported additional fact"),
        ("limit: 1", "expected 0 or 1 for retry"),
    ] {
        let yaml =
            format!("agents: {{editor: {{can: [{{action: write, resource: source, {clause}}}]}}}}");
        assert!(PolicyLayer::from_yaml(&yaml).unwrap_err().contains(reason));
    }
}

#[test]
fn workspace_preflight_exposes_the_decisive_finding() {
    let read = operation("file", "read", "src/main.rs");
    let open = policy(&[]);
    let grant = open
        .restrict_workspace_with_finding("editor", &read)
        .unwrap();
    assert_eq!(grant.effect, Disposition::Allow);
    assert_eq!(grant.source, "layer[0].agents.editor.can");
    assert_eq!(open.restrict_workspace("editor", &read), Ok(()));

    let empty = "agents: {editor: {can: []}}";
    let no_rules = "agents: {editor: {}}";
    let first = policy(&[empty, no_rules]);
    let second = policy(&[no_rules, empty]);
    let a = first
        .restrict_workspace_with_finding("editor", &read)
        .unwrap_err();
    let b = second
        .restrict_workspace_with_finding("editor", &read)
        .unwrap_err();
    assert_eq!(a.effect, Disposition::Deny);
    assert_eq!(b.effect, Disposition::Deny);
    assert_eq!(a.reason, b.reason);
    assert_eq!(a.source, "layer[1].agents.editor.can");
    assert_eq!(b.source, "layer[2].agents.editor.can");
    assert_eq!(first.restrict_workspace("editor", &read), Err(a.reason));

    let unsupported = operation("file", "private-input-marker", "src/main.rs");
    let finding = open
        .restrict_workspace_with_finding("editor", &unsupported)
        .unwrap_err();
    assert_eq!(finding.effect, Disposition::Deny);
    assert_eq!(finding.source, "workspace.preflight");
    assert_eq!(
        finding.reason,
        "unsupported workspace restriction operation"
    );
}
