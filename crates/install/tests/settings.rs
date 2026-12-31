use install::settings::apply_repository_policy;
use serde_json::{json, Value};
use std::{fs, path::Path};

fn write(path: &Path, source: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, source).unwrap();
}

fn compiled_policy() -> Value {
    json!({
        "rule_mode": "enforce",
        "thread_limits": {"read_limit": 5},
        "max_auto_rework": 1,
        "rules": [
            {
                "id": "personal",
                "action": "schedule.write",
                "when": {"senderRole": "worker"},
                "decide": "ask",
                "reason": "Trusted personal rule"
            },
            {
                "id": "repository-rule-1",
                "action": "schedule.write",
                "when": {"senderRole": "manager"},
                "decide": "allow",
                "reason": "Trusted rule with a colliding ID"
            }
        ]
    })
}

#[test]
fn live_policy_tightens_existing_rules_and_caps_and_sanitizes_new_rules() {
    let directory = tempfile::tempdir().unwrap();
    let repo = directory.path().join("repo");
    let cwd = repo.join("src");
    fs::create_dir_all(&cwd).unwrap();
    write(&repo.join(".git"), "gitdir: linked-worktree-marker\n");
    let file = repo.join(".awb/config.yml");
    let source = r#"version: 3
policy:
  thread_limits: {read_limit: 3, list_limit: 4}
  max_auto_rework: 0
  rules:
    - {id: personal, decide: deny}
    - {id: repository-rule-1, decide: ask}
    - {id: private-id, action: inbox.send, when: {toChief: true}, decide: deny, reason: Private rationale}
"#;
    write(&file, source);

    let mut policy = compiled_policy();
    apply_repository_policy(&mut policy, &cwd, directory.path(), None).unwrap();
    assert_eq!(policy["rules"][0]["decide"], "deny");
    assert_eq!(policy["rules"][0]["reason"], "Trusted personal rule");
    assert_eq!(policy["rules"][1]["decide"], "ask");
    assert_eq!(policy["rules"][2]["id"], "repository-rule-2");
    assert_eq!(policy["rules"][2]["when"], json!({"toChief": true}));
    assert_eq!(policy["rules"][2]["decide"], "deny");
    assert!(!policy.to_string().contains("private-id"));
    assert!(!policy.to_string().contains("Private rationale"));
    assert_eq!(
        policy["thread_limits"],
        json!({"read_limit": 3, "list_limit": 4})
    );
    assert_eq!(policy["max_auto_rework"], 1);
    assert_eq!(fs::read_to_string(file).unwrap(), source);
}

#[test]
fn invalid_repository_policy_is_atomic_and_errors_contain_no_source_text() {
    let directory = tempfile::tempdir().unwrap();
    let repo = directory.path().join("private-repo");
    fs::create_dir_all(repo.join(".git")).unwrap();
    let file = repo.join(".awb/config.yml");
    let original = compiled_policy();
    for invalid in [
        "policy: [private-yaml",
        "policy: {rule_mode: enforce}",
        "policy: {rules: [{id: personal, decide: allow}]}",
        "policy: {rules: [{id: private, action: inbox.send, when: {toChief: true}, decide: ask, reason: Private}]}",
        "policy: {rules: [{id: personal, decide: deny}], thread_limits: {read_limit: 6}}",
    ] {
        write(&file, &format!("version: 3\n{invalid}\n"));
        let mut policy = original.clone();
        let error = apply_repository_policy(&mut policy, &repo, directory.path(), None).unwrap_err();
        assert_eq!(error, "repository policy is invalid or unsafe");
        assert_eq!(policy, original);
    }

    fs::write(&file, vec![b' '; 64 * 1024 + 1]).unwrap();
    let mut policy = original.clone();
    assert!(apply_repository_policy(&mut policy, &repo, directory.path(), None).is_err());
    assert_eq!(policy, original);
}

#[test]
fn nearest_boundary_and_selected_home_exclude_other_policy_sources() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("repo");
    let nested = root.join("nested");
    fs::create_dir_all(root.join(".git")).unwrap();
    fs::create_dir_all(nested.join(".git")).unwrap();
    write(
        &root.join(".awb/config.yml"),
        "version: 3\npolicy: {rules: [{id: personal, decide: deny}]}\n",
    );

    let original = compiled_policy();
    let mut policy = original.clone();
    apply_repository_policy(&mut policy, &nested, directory.path(), None).unwrap();
    apply_repository_policy(&mut policy, directory.path(), directory.path(), None).unwrap();
    assert_eq!(policy, original);

    let user_file = nested.join(".awb/config.yml");
    write(&user_file, "version: 3\npolicy: {rule_mode: enforce}\n");
    fs::hard_link(&user_file, nested.join(".awb.yml")).unwrap();
    apply_repository_policy(&mut policy, &nested, &nested, None).unwrap();
    assert_eq!(policy, original);
}

#[cfg(windows)]
#[test]
fn distinct_repository_policy_with_matching_personal_metadata_is_applied() {
    use std::{
        os::windows::fs::FileTimesExt,
        time::{Duration, UNIX_EPOCH},
    };

    let directory = tempfile::tempdir().unwrap();
    let home = directory.path();
    let repo = home.join("repo");
    fs::create_dir_all(repo.join(".git")).unwrap();
    let personal = home.join(".awb/config.yml");
    let repository = repo.join(".awb/config.yml");
    write(
        &personal,
        "version: 3\npolicy: {thread_limits: {read_limit: 5}}\n",
    );
    write(
        &repository,
        "version: 3\npolicy: {thread_limits: {read_limit: 3}}\n",
    );

    let timestamp = UNIX_EPOCH + Duration::from_secs(1_000_000_000);
    for path in [&personal, &repository] {
        fs::OpenOptions::new()
            .write(true)
            .open(path)
            .unwrap()
            .set_times(
                fs::FileTimes::new()
                    .set_created(timestamp)
                    .set_modified(timestamp),
            )
            .unwrap();
    }
    let personal = fs::metadata(personal).unwrap();
    let repository = fs::metadata(repository).unwrap();
    assert_eq!(personal.len(), repository.len());
    assert_eq!(personal.created().unwrap(), repository.created().unwrap());
    assert_eq!(personal.modified().unwrap(), repository.modified().unwrap());

    let mut policy = compiled_policy();
    apply_repository_policy(&mut policy, &repo, home, None).unwrap();
    assert_eq!(policy["thread_limits"]["read_limit"], 3);
}

#[cfg(unix)]
#[test]
fn workspace_discovery_uses_physical_cwd_and_rejects_symlink_sources() {
    use std::os::unix::fs::symlink;

    let directory = tempfile::tempdir().unwrap();
    let home = directory.path();
    let root = home.join("repo");
    fs::create_dir_all(root.join(".git")).unwrap();
    let alias = home.join("alias");
    symlink(&root, &alias).unwrap();
    let source = "version: 3\npolicy: {rules: [{id: personal, decide: deny}]}\n";
    let file = root.join(".awb/config.yml");
    write(&file, source);
    for cwd in [&alias, &alias.join("new/nested")] {
        let mut policy = compiled_policy();
        apply_repository_policy(&mut policy, cwd, home, None).unwrap();
        assert_eq!(policy["rules"][0]["decide"], "deny");
    }
    assert!(!root.join("new").exists());

    let original = compiled_policy();
    let mut policy = original.clone();
    let outside = home.join("outside/config.yml");
    write(&outside, source);
    fs::remove_file(&file).unwrap();
    symlink(&outside, &file).unwrap();
    assert!(apply_repository_policy(&mut policy, &alias, home, None).is_err());
    assert_eq!(policy, original);

    fs::remove_dir_all(root.join(".awb")).unwrap();
    symlink(outside.parent().unwrap(), root.join(".awb")).unwrap();
    assert!(apply_repository_policy(&mut policy, &alias, home, None).is_err());
    assert_eq!(policy, original);
}

#[cfg(unix)]
#[test]
fn prospective_workdir_rejects_ambiguous_boundaries() {
    use std::os::unix::fs::symlink;

    let directory = tempfile::tempdir().unwrap();
    let home = directory.path();
    let repo = home.join("repo");
    let nested = repo.join("nested");
    fs::create_dir_all(repo.join(".git")).unwrap();
    fs::create_dir(&nested).unwrap();
    symlink(repo.join(".git"), nested.join(".git")).unwrap();
    let dangling = repo.join("dangling");
    symlink(home.join("missing"), &dangling).unwrap();

    let original = compiled_policy();
    for cwd in [
        dangling.join("."),
        dangling.join("new"),
        repo.join("missing/../new"),
        nested.join("new"),
    ] {
        let mut policy = original.clone();
        let error = apply_repository_policy(&mut policy, &cwd, home, None).unwrap_err();
        assert_eq!(error, "could not locate repository policy safely");
        assert_eq!(policy, original);
    }
}
