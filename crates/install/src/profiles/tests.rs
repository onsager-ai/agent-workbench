use super::*;
use serde_json::json;

const REVIEW: &str = ".claude/agents/reviewer.md";
const GATEWAY: &str = ".claude/agents/gateway.md";
const OBSOLETE: &str = ".claude/agents/obsolete.md";

fn fixture() -> (tempfile::TempDir, Scope) {
    let home = tempfile::tempdir().unwrap();
    let scope = Scope {
        home: canonical_dir(home.path()).unwrap(),
        workspace: None,
    };
    (home, scope)
}

fn bundle() -> Value {
    json!({
        "base": {
            "policy": {"context": {"worker_window": 123456}},
            "tiers": {"reviewer": {"harness": "claude", "model": "haiku", "effort": "low", "access": "read-only"}}
        },
        "profiles": {
            "other": {
                "policy": {"context": {"worker_window": 321000}},
                "tiers": {
                    "gateway": {"harness": "codex", "model": "gpt-test", "claude_route": "gateway/gpt-test", "effort": "medium"},
                    "unrouted": {"harness": "codex", "model": "gpt-test", "effort": "low"},
                    "provider": {"harness": "claude", "model": "sonnet", "provider": "external", "effort": "high"}
                }
            }
        },
        "profile": null,
        "select": [],
        "personalPolicyPaths": []
    })
}

fn write(scope: &Scope, target: &str, bytes: &[u8]) {
    publish(&scope.path(target).unwrap(), &Snapshot::file(bytes, 0o600)).unwrap();
}

#[test]
fn renders_the_legacy_frontmatter_from_the_union_of_profiles() {
    let files = desired(&json_bytes(&bundle()).unwrap()).unwrap();
    assert_eq!(
        files.keys().map(String::as_str).collect::<Vec<_>>(),
        vec![GATEWAY, REVIEW, WORKERS]
    );
    let gateway = String::from_utf8(files[GATEWAY].bytes().unwrap().unwrap()).unwrap();
    assert_eq!(gateway, format!(concat!(
        "---\nname: gateway\ndescription: \"Agent Workbench Worker (gpt-test via configured gateway)\"\n",
        "model: \"gateway/gpt-test\"\neffort: \"medium\"\n",
        "disallowedTools: AskUserQuestion\nautoCompactWindow: 123456\n",
        "---\n<!-- Managed by agent-workbench; ownership is recorded in state.json. -->\n\n{}"
    ), BODY));
    let reviewer = String::from_utf8(files[REVIEW].bytes().unwrap().unwrap()).unwrap();
    assert!(reviewer.contains("model: \"haiku\"\neffort: \"low\"\n"));
    assert!(reviewer.contains(REVIEWER_TOOLS));
    assert!(reviewer.contains(
        "disallowedTools: AskUserQuestion, Bash, Write, Edit, NotebookEdit, MultiEdit\n"
    ));
    assert_eq!(quote("é😀\"\n"), r#""\u00e9\ud83d\ude00\"\n""#);
}

#[test]
fn conflicting_tiers_fail_even_without_a_claude_route() {
    let mut config = bundle();
    config["profiles"]["other"]["tiers"]["reviewer"] = config["base"]["tiers"]["reviewer"].clone();
    config["profiles"]["other"]["tiers"]["reviewer"]["access"] = json!("write");
    assert!(desired(&json_bytes(&config).unwrap())
        .unwrap_err()
        .contains("reviewer"));
    config["profiles"]["other"]["tiers"]
        .as_object_mut()
        .unwrap()
        .remove("reviewer");
    config["base"]["tiers"]["unrouted"] = config["profiles"]["other"]["tiers"]["unrouted"].clone();
    config["base"]["tiers"]["unrouted"]["effort"] = json!("high");
    assert!(desired(&json_bytes(&config).unwrap())
        .unwrap_err()
        .contains("unrouted"));
}

#[test]
fn install_and_refresh_plan_managed_artifacts_under_the_existing_transaction() {
    let (_home, scope) = fixture();
    let mut state = State::default();
    let mut changes = Vec::new();
    let mut config = bundle();
    let bytes = json_bytes(&config).unwrap();
    let unrelated = ".claude/agents/private.md";
    write(&scope, unrelated, b"unrelated");
    plan_bundle(&scope, &mut state, None, &mut changes, &bytes).unwrap();
    assert_eq!(scope.snapshot(WORKERS).unwrap(), Snapshot::Missing);
    transact(&scope, std::mem::take(&mut changes)).unwrap();
    assert_eq!(
        scope.snapshot(WORKERS).unwrap().bytes().unwrap(),
        Some(bytes.clone())
    );
    assert!(state.artifacts[REVIEW].matches(&scope.snapshot(REVIEW).unwrap()));

    plan_bundle(&scope, &mut state, None, &mut changes, &bytes).unwrap();
    assert!(changes.iter().all(|change| change.before == change.after));
    changes.clear();
    config["profiles"]["other"]["tiers"]["gateway"]["claude_route"] = Value::Null;
    let updated = json_bytes(&config).unwrap();
    plan_bundle(&scope, &mut state, None, &mut changes, &updated).unwrap();
    assert!(!state.artifacts.contains_key(GATEWAY));
    transact(&scope, changes).unwrap();
    assert_eq!(scope.snapshot(GATEWAY).unwrap(), Snapshot::Missing);
    assert_eq!(
        scope
            .snapshot(unrelated)
            .unwrap()
            .bytes()
            .unwrap()
            .as_deref(),
        Some(b"unrelated".as_slice())
    );
}

#[test]
fn setup_compiles_authored_routes_and_uninstall_retains_edited_profiles() {
    let (_home, scope) = fixture();
    let binary = scope.home.join("fixture-awb");
    fs::write(&binary, b"native release fixture").unwrap();
    fs::create_dir(scope.home.join(".awb")).unwrap();
    fs::write(
        scope.home.join(".awb/config.yml"),
        b"profiles:\n  codex:\n    tiers:\n      luna:\n        claude_route: gateway/test-luna\n",
    )
    .unwrap();
    let options = Options::default();
    install_state(
        &scope,
        &scope.home.join(migration::CONFIG),
        &binary,
        None,
        &options,
        false,
    )
    .unwrap();
    let state = load_state(&scope).unwrap().unwrap();
    let luna = ".claude/agents/luna.md";
    let reviewer = ".claude/agents/haiku-review.md";
    let local = ".claude/agents/local.md";
    let model = document(&scope.snapshot(WORKERS).unwrap(), WORKERS).unwrap();
    assert_eq!(
        model["profiles"]["codex"]["tiers"]["luna"]["claude_route"],
        "gateway/test-luna"
    );
    let agent = scope.snapshot(luna).unwrap().bytes().unwrap().unwrap();
    assert!(String::from_utf8(agent)
        .unwrap()
        .contains("model: \"gateway/test-luna\"\n"));
    write(&scope, luna, b"edited");
    write(&scope, local, b"independent");

    let retained = uninstall_state(&scope, state, &options).unwrap();
    assert_eq!(
        retained,
        vec![scope.path(luna).unwrap().display().to_string()]
    );
    assert_eq!(scope.snapshot(WORKERS).unwrap(), Snapshot::Missing);
    assert_eq!(scope.snapshot(reviewer).unwrap(), Snapshot::Missing);
    assert_eq!(
        scope.snapshot(luna).unwrap(),
        Snapshot::file(b"edited", 0o600)
    );
    assert_eq!(
        scope.snapshot(local).unwrap(),
        Snapshot::file(b"independent", 0o600)
    );
}

#[test]
fn migration_requires_the_exact_path_and_digest_of_evidence_from_legacy_state() {
    let (_home, scope) = fixture();
    let bytes = json_bytes(&bundle()).unwrap();
    let old_bundle = b"{\"legacy\":true}";
    let old_agent = b"owned predecessor";
    let old_path = if cfg!(windows) {
        OBSOLETE.replace('/', "\\")
    } else {
        OBSOLETE.into()
    };
    write(&scope, WORKERS, old_bundle);
    write(&scope, OBSOLETE, old_agent);
    let mut legacy = json!({
        "workers_hash": hash(old_bundle),
        "agents": {"obsolete": {"path": old_path, "hash": hash(old_agent)}}
    });
    let mut state = State::default();
    let mut changes = Vec::new();
    legacy["agents"]["obsolete"]["path"] = json!(".claude/agents/private.md");
    assert!(
        plan_bundle(&scope, &mut state, Some(&legacy), &mut changes, &bytes)
            .unwrap_err()
            .contains("path")
    );
    legacy["agents"]["obsolete"]["path"] = json!(old_path);
    legacy["agents"]["obsolete"]["hash"] = json!(hash(b"different"));
    assert!(
        plan_bundle(&scope, &mut state, Some(&legacy), &mut changes, &bytes)
            .unwrap_err()
            .contains("edited")
    );
    assert!(state.artifacts.is_empty() && changes.is_empty());

    legacy["agents"]["obsolete"]["hash"] = json!(hash(old_agent));
    plan_bundle(&scope, &mut state, Some(&legacy), &mut changes, &bytes).unwrap();
    transact(&scope, changes).unwrap();
    assert_eq!(scope.snapshot(OBSOLETE).unwrap(), Snapshot::Missing);
    assert_eq!(
        scope.snapshot(WORKERS).unwrap().bytes().unwrap(),
        Some(bytes)
    );
}

#[test]
fn an_identical_foreign_file_or_an_edited_owned_file_blocks_setup() {
    let (_home, scope) = fixture();
    let bytes = json_bytes(&bundle()).unwrap();
    let expected = desired(&bytes).unwrap()[REVIEW].bytes().unwrap().unwrap();
    let mut state = State::default();
    let mut changes = Vec::new();
    write(&scope, REVIEW, &expected);
    assert!(plan_bundle(&scope, &mut state, None, &mut changes, &bytes)
        .unwrap_err()
        .contains("foreign"));
    assert!(state.artifacts.is_empty() && changes.is_empty());

    state.artifacts.insert(
        REVIEW.into(),
        scope.snapshot(REVIEW).unwrap().fingerprint().unwrap(),
    );
    write(&scope, REVIEW, b"edited");
    assert!(plan_bundle(&scope, &mut state, None, &mut changes, &bytes)
        .unwrap_err()
        .contains("edited"));
    assert_eq!(
        scope.snapshot(REVIEW).unwrap(),
        Snapshot::file(b"edited", 0o600)
    );
}

#[test]
fn allowed_targets_accept_only_the_bundle_and_single_worker_files() {
    assert!(is_target(WORKERS) && is_target(REVIEW) && is_target(".claude/agents/tier-2.md"));
    for target in [
        ".claude/agents/../settings.json",
        ".claude/agents/sub/agent.md",
        ".claude/agents//reviewer.md",
        ".claude/agents/.md",
        ".claude/agents/0tier.md",
        ".claude/agents/Reviewer.md",
        ".claude/agents/private_notes.md",
        ".claude/agents/worker.markdown",
        ".claude/agents/thing:other.md",
        ".local/state/agent-workbench/./workers.json",
        ".local/state/agent-workbench/workers.json.extra",
    ] {
        assert!(!is_target(target), "{target}");
    }
}
