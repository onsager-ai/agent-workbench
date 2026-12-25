// The mock gh command uses a POSIX shell and a symlink to the system Git.
#![cfg(unix)]

use std::{
    fs,
    os::unix::fs::{symlink, PermissionsExt},
    path::Path,
    process::Command,
};
use tempfile::tempdir;

fn git(repo: &Path, args: &[&str]) {
    let out = Command::new("git")
        .args(args)
        .current_dir(repo)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
}
fn awb(args: &[&str], path: &Path) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_awb"))
        .args(args)
        .env("PATH", path)
        .output()
        .unwrap()
}
fn mock(dir: &Path, name: &str, body: &str) {
    let p = dir.join(name);
    fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
    let mut m = fs::metadata(&p).unwrap().permissions();
    m.set_mode(0o755);
    fs::set_permissions(p, m).unwrap();
}
fn add_git(bin: &Path) {
    let path = Command::new("which").arg("git").output().unwrap();
    let executable = String::from_utf8(path.stdout).unwrap();
    symlink(executable.trim(), bin.join("git")).unwrap();
}

#[test]
fn prune_preview_lists_merged_branch_without_removing_it() {
    let temp = tempdir().unwrap();
    let repo = temp.path().join("repo");
    let bin = temp.path().join("bin");
    fs::create_dir(&repo).unwrap();
    fs::create_dir(&bin).unwrap();
    add_git(&bin);
    git(&repo, &["init", "-b", "main"]);
    git(&repo, &["config", "user.email", "test@example.com"]);
    git(&repo, &["config", "user.name", "Test"]);
    fs::write(repo.join("f"), "base").unwrap();
    git(&repo, &["add", "f"]);
    git(&repo, &["commit", "-m", "base"]);
    git(&repo, &["branch", "topic"]);
    git(
        &repo,
        &[
            "remote",
            "add",
            "origin",
            "https://example.invalid/repo.git",
        ],
    );
    git(
        &repo,
        &["update-ref", "refs/remotes/origin/main", "refs/heads/main"],
    );
    git(
        &repo,
        &[
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/main",
        ],
    );
    mock(&bin,"gh","tip=$(git rev-parse refs/heads/topic)\nprintf '[{\"headRefName\":\"topic\",\"headRefOid\":\"%s\",\"state\":\"MERGED\"}]' \"$tip\"");
    let out = awb(&["prune", "--repo", repo.to_str().unwrap(), "--json"], &bin);
    assert!(out.status.success());
    let text = String::from_utf8(out.stdout).unwrap();
    assert!(text.contains("merged PR and unchanged tip"));
    assert!(git_output(
        &repo,
        &["show-ref", "--verify", "refs/heads/topic"]
    ));
    mock(&bin, "gh", "printf '[{\"headRefName\":\"bad..name\",\"headRefOid\":\"0123456789012345678901234567890123456789\",\"state\":\"MERGED\"}]'");
    let out = awb(
        &["prune", "--repo", repo.to_str().unwrap(), "--apply"],
        &bin,
    );
    assert!(!out.status.success());
    assert!(git_output(
        &repo,
        &["show-ref", "--verify", "refs/heads/topic"]
    ));
}
fn git_output(repo: &Path, args: &[&str]) -> bool {
    Command::new("git")
        .args(args)
        .current_dir(repo)
        .status()
        .unwrap()
        .success()
}

#[test]
fn prune_refuses_to_act_when_gh_is_missing() {
    let temp = tempdir().unwrap();
    let repo = temp.path().join("repo");
    let bin = temp.path().join("empty-bin");
    fs::create_dir(&repo).unwrap();
    fs::create_dir(&bin).unwrap();
    add_git(&bin);
    git(&repo, &["init", "-b", "main"]);
    git(
        &repo,
        &[
            "remote",
            "add",
            "origin",
            "https://example.invalid/repo.git",
        ],
    );
    let out = awb(
        &["prune", "--repo", repo.to_str().unwrap(), "--apply"],
        &bin,
    );
    assert_eq!(out.status.code(), Some(1));
    assert!(String::from_utf8(out.stderr)
        .unwrap()
        .contains("Install the GitHub CLI"));
}

#[test]
fn lanes_preserves_public_pr_fields_and_ignores_forks_when_matching_branches() {
    let temp = tempdir().unwrap();
    let repo = temp.path().join("repo");
    let bin = temp.path().join("bin");
    fs::create_dir(&repo).unwrap();
    fs::create_dir(&bin).unwrap();
    add_git(&bin);
    git(&repo, &["init", "-b", "topic"]);
    mock(
        &bin,
        "gh",
        r#"printf '%s' '[
      {"number":17,"isDraft":true,"headRefName":"topic","isCrossRepository":false,
       "headRefOid":"0123456789","updatedAt":"2020-01-01T01:00:00Z",
       "statusCheckRollup":[{"workflowName":"CI","name":"native","status":"COMPLETED","conclusion":"SUCCESS"},{"context":"policy","state":"PENDING"}]},
      {"number":18,"headRefName":"topic","isCrossRepository":true}
    ]'"#,
    );
    let out = awb(&["lanes", "--cwd", repo.to_str().unwrap(), "--json"], &bin);
    assert!(out.status.success(), "{:?}", out.stderr);
    let report: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    let pr = &report["pullRequests"][0];
    assert_eq!(pr["draft"], true);
    assert_eq!(pr["branch"], "topic");
    assert_eq!(pr["head"], "0123456789");
    assert_eq!(pr["crossRepository"], false);
    assert_eq!(pr["checks"][0]["name"], "CI / native");
    assert_eq!(pr["checks"][0]["state"], "pass");
    assert_eq!(pr["checks"][1]["state"], "running");
    assert_eq!(report["worktrees"][0]["openPr"], 17);
}
