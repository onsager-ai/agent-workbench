use super::{
    inspect, inspect_with_context, inspect_with_dialect, mutates, mutates_with_shell, Check,
    Observation,
};
use std::fs;
use std::path::{Path, PathBuf};

fn found(findings: &[Observation], rule: &str, outcome: &str) -> bool {
    findings.iter().any(|&(check, _)| {
        (check.rule().id == rule && check.audit_outcome() == outcome)
            || (check == Check::OperatorParse && rule == "operator-command" && outcome == "block")
    })
}

#[test]
fn only_attached_unquoted_digits_select_the_heredoc_descriptor() {
    use super::parse::{parse, Dialect};
    for (prefix, fd, argument) in [
        ("", None, None),
        ("0", Some("0"), None),
        ("3", Some("3"), None),
        ("99999999999999999999", Some("99999999999999999999"), None),
        ("3 ", None, Some("3")),
        ("'3'", None, Some("3")),
    ] {
        let source = format!("cat {prefix}<<'BRIEF'\nReview.\nBRIEF\n");
        let parsed = parse(&source, Dialect::Posix);
        let command = &parsed.statements[0];
        assert_eq!(command.redirects[0].fd.as_deref(), fd, "{prefix}");
        assert_eq!(
            command.words.get(1).map(|word| word.text.as_str()),
            argument,
            "{prefix}"
        );
    }
}

#[test]
fn operator_aliases_wrappers_and_packages() {
    let temp = tempfile::tempdir().unwrap();
    let cwd = temp.path();
    for command in [
        "awb trust",
        "agent-workbench upgrade --recover",
        "env -C . awb trust",
        "command /usr/bin/env --chdir=. awb trust",
        "/usr/bin/timeout -k 5 30 awb trust",
        "FOO=bar nohup exec -a cli awb mode shadow",
        "node ./workbench.mjs trust",
        "python3 ./workbench.py mode legacy",
        "npm --prefix ./test-prefix install -g @onsager/awb",
        "npm install -g ./onsager-awb-0.4.0.tgz",
        "npm i -g @onsager/awb-linux-x64@0.4.0",
        "npm install ./onsager-awb-darwin-arm64-0.4.0.tgz",
        "npm install ./awb-native-package.tgz",
        "npx --yes @onsager/awb-win32-x64 setup",
        "./awb-linux-x64 upgrade --rollback",
        "node node_modules/@onsager/awb/bin/native.mjs trust",
        "awb install --copilot --workspace ./project",
        "awb install --recover",
        "npm install -g git+ssh://git@github.com/onsager-ai/agent-workbench.git",
        "npx --yes @onsager/awb@latest setup",
        "npx https://codeload.github.com/onsager-ai/agent-workbench/tar.gz/refs/heads/task trust",
        "awb --json --home ./fixture ops thermal gate --max-seconds 10 -- awb upgrade --recover",
        "sh .agents/skills/workbench-setup/scripts/thermal gate -- awb trust",
        "agent-workbench trust --home --help",
        "awb update --skills-cmd -h",
    ] {
        let findings = inspect(command, cwd);
        assert!(
            found(&findings, "operator-command", "block"),
            "{command}: {findings:?}"
        );
        assert!(
            !found(&findings, "operator-command-error", "error"),
            "{command}: {findings:?}"
        );
    }
}

#[test]
fn roster_sync_and_advisory_journal_writes_are_operator_commands() {
    let temp = tempfile::tempdir().unwrap();
    let cwd = temp.path();
    for command in [
        "awb sync",
        "agent-workbench sync --home ./home",
        "awb sync --home --help",
        "env -C . awb --home ./home policy preview agents.yml context.json",
        "agent-workbench policy --home=./home approve 1 digest",
        "node ./workbench.mjs policy apply 1 context.json",
        "npx --yes @onsager/awb policy rollback 1 context.json",
        "./awb-linux-x64 policy managed target scope role state-dir",
    ] {
        assert!(
            inspect(command, cwd)
                .iter()
                .any(|(check, _)| *check == Check::OperatorCommand),
            "{command}"
        );
    }
    for command in [
        "awb sync --help",
        "agent-workbench help sync",
        "awb policy --home ./home history",
        "awb policy inspect context.json",
        "npx --yes @onsager/awb policy schema",
        "awb policy check agents.yml",
        "awb policy guard codex reader . agents.yml",
        "awb policy evaluate",
        "awb policy unsupported",
        "awb unsupported sync",
    ] {
        assert!(inspect(command, cwd).is_empty(), "{command}");
    }
}

#[test]
fn protected_parse_errors_accompany_block_and_keep_independent_advice() {
    let temp = tempfile::tempdir().unwrap();
    let cwd = temp.path();
    for command in [
        "awb rules show && git worktree add task-worktree main",
        "awb rules show 'private-marker",
        "awb rules test --action demo",
        "awb rules test --action demo --repo . --facts '[1, 2]'",
        "awb rules test --action demo --repo . --fixture demo --show-origin",
        "awb rules list &&",
        "awb mode unknown",
        "awb --home . \"$AWB_FIXTURE_OPERATION\"",
        "awb tr${AWB_FIXTURE_OPERATION}ust",
        "awb rules show \"$(awb trust)\"",
        "echo $(awb trust)",
        "cat <(awb trust)",
        "sh -c 'awb rules list'",
        "sh -c 'echo `awb trust`'",
        "(awb trust)",
        "pwsh -c 'a`wb trust'",
        "cmd /c 'awb tr%AWB_FIXTURE_OPERATION%ust'",
        "sh <<< 'awb trust'",
        "sh <<'END'\nawb trust\nEND",
        "cat <<'END' | sh\nawb trust\nEND",
        "cat <<END\n$(awb trust)\nEND",
        "npm exec --unknown fixture -- @onsager/awb rules list",
        "npm exec --prefix --help -- @onsager/awb update",
        "npm exec --package ./local.tgz -- awb trust",
        "npm exec --no-color -- ./local.tgz trust",
        "npx --yes false @onsager/awb update",
        "npx -q ./local.tgz trust",
        "npx ./local.tgz --cwd=. ops thermal gate -- awb rules list",
        "awb ops thermal gate --max-seconds \"$MAX\" -- awb trust",
    ] {
        let findings = inspect(command, cwd);
        assert!(
            found(&findings, "operator-command-error", "error"),
            "{command}: {findings:?}"
        );
        assert!(
            found(&findings, "operator-command", "block"),
            "{command}: {findings:?}"
        );
        assert!(!format!("{findings:?}").contains("private-marker"));
    }
    assert!(found(
        &inspect("awb rules show && git worktree add task-worktree main", cwd),
        "protected-branch",
        "advisory"
    ));
}

#[test]
fn inventory_help_and_shell_data_are_safe() {
    let temp = tempfile::tempdir().unwrap();
    for command in [
        "awb rules list",
        "agent-workbench rules show protected-branch-push --json",
        "awb rules test --action worker.dispatch --fixture demo --repo .",
        "awb rules test --action demo --repo . --facts '{\"name\":\"$(awb trust)\"}'",
        "awb rules show --help",
        "awb mode --help",
        "agent-workbench help rules test",
        "node ./workbench.mjs trust --help",
        "env -C . awb rules list",
        "npx --package @onsager/awb -- agent-workbench rules list",
        "npm exec --yes false -- @onsager/awb rules list --json",
        "npm exec --cache ./cache --package @onsager/awb -- awb rules show force-push",
        "npm view @onsager/awb",
        "npm view @onsager/awb-linux-x64",
        "npm install @onsager/awb-linux-x64-helper",
        "npx @onsager/awb-linux-x64 rules list",
        "node node_modules/@onsager/awb/bin/native.mjs rules list",
        "awb install --copilot --workspace . --help",
        "npm install ./some-tool.tgz",
        "npx -q ./some-tool.tgz --help",
        "npx --yes typescript --version",
        "awb --home \"$AWB_FIXTURE_HOME\" workers",
        "awb ops thermal gate -- awb rules list",
        "npx ./local.tgz --cwd=. ops thermal gate -- pwd",
        "cmd /c 'echo awb trust'",
        "sh -c 'awb workers'",
        "command -v awb",
        "printf '%s' 'awb trust $(awb trust)' '>' .agents/hooks.json",
        "cat <<< 'awb trust'",
        "cat <(printf sample) awb trust",
        "cat <<'END'\nawb trust\ngit push origin HEAD:main\nEND",
        "cat <<END\nawb trust\nEND",
        "gh pr create --body-file - <<'END'\nawb trust\nEND",
        "echo awb trust # awb trust",
        "git status",
    ] {
        let findings = inspect(command, temp.path());
        assert!(findings.is_empty(), "{command}: {findings:?}");
    }
}

fn repository(root: &Path, name: &str, branch: &str, config: &str) -> PathBuf {
    let root = root.join(name);
    fs::create_dir_all(root.join(".git/refs/heads")).unwrap();
    fs::create_dir_all(root.join(".git/objects")).unwrap();
    fs::write(
        root.join(".git/HEAD"),
        format!("ref: refs/heads/{branch}\n"),
    )
    .unwrap();
    fs::write(root.join(".git/config"), format!("[core]\nrepositoryformatversion = 0\n[remote \"origin\"]\nurl = https://example.invalid/project\nfetch = +refs/heads/*:refs/remotes/origin/*\n{config}")).unwrap();
    root
}

#[test]
fn git_uses_local_branch_and_effective_directory() {
    let temp = tempfile::tempdir().unwrap();
    let main = repository(temp.path(), "main repo", "main", "");
    let topic = repository(temp.path(), "topic", "feature", "");
    for (command, cwd) in [
        ("git commit -m 'sample'", main.as_path()),
        ("git merge topic", main.as_path()),
        ("git -C '../main repo' rebase topic", topic.as_path()),
        ("cd '../main repo' && git commit", topic.as_path()),
        ("env -C '../main repo' git commit", topic.as_path()),
        ("git --git-dir='../main repo/.git' commit", topic.as_path()),
        ("git switch main", topic.as_path()),
        ("git worktree add another main", topic.as_path()),
    ] {
        let findings = inspect(command, cwd);
        assert!(
            found(&findings, "protected-branch", "advisory"),
            "{command}: {findings:?}"
        );
        assert!(
            !findings.iter().any(|finding| finding.0.denies()),
            "{command}: {findings:?}"
        );
    }
    for command in [
        "git reset --hard HEAD",
        "git -C '../main repo' reset --mixed HEAD",
        "(cd '../main repo' && git reset --soft HEAD)",
        "false && cd '../main repo'; git reset --soft HEAD",
        "git switch main && git reset --soft HEAD",
        "git switch --force-create master",
        "git worktree add -B main another",
    ] {
        let findings = inspect(command, &topic);
        assert!(
            found(&findings, "protected-branch-reset", "block"),
            "{command}: {findings:?}"
        );
    }
    for command in [
        "git merge main",
        "git reset --mixed HEAD",
        "git reset -- main",
        "git checkout main -- tracked",
        "git fetch origin && git reset --mixed HEAD",
        "(cd '../main repo'); git reset --soft HEAD",
        "git -C '../main repo' switch main && git reset --soft HEAD",
    ] {
        let findings = inspect(command, &topic);
        assert!(
            !findings.iter().any(|finding| finding.0.denies()),
            "{command}: {findings:?}"
        );
    }
}

#[test]
fn git_push_uses_refspecs_remote_config_and_aliases() {
    let temp = tempfile::tempdir().unwrap();
    let main = repository(temp.path(), "main", "main", "[push]\ndefault = current\n");
    let topic = repository(temp.path(), "topic", "feature",
        "[push]\ndefault = current\n[remote \"review\"]\nurl = https://example.invalid/review\npush = refs/heads/feature:refs/heads/main\n[remote \"mirror\"]\nurl = https://example.invalid/mirror\nmirror = true\n[alias]\npublish = push origin HEAD:main\n");
    for (command, cwd, rule) in [
        ("git push", main.as_path(), "protected-branch-push"),
        (
            "git push origin HEAD",
            main.as_path(),
            "protected-branch-push",
        ),
        (
            "git push origin HEAD:main",
            topic.as_path(),
            "protected-branch-push",
        ),
        (
            "git push origin :refs/heads/master",
            topic.as_path(),
            "protected-branch-push",
        ),
        (
            "git push origin --delete main",
            topic.as_path(),
            "protected-branch-push",
        ),
        ("git push review", topic.as_path(), "protected-branch-push"),
        (
            "git -c remote.origin.push=HEAD:refs/heads/main push origin",
            topic.as_path(),
            "protected-branch-push",
        ),
        (
            "git -c push.default=matching push origin",
            topic.as_path(),
            "protected-branch-push",
        ),
        (
            "git config remote.origin.mirror true && git push origin HEAD:refs/heads/topic",
            topic.as_path(),
            "protected-branch-push",
        ),
        ("git publish", topic.as_path(), "protected-branch-push"),
        (
            "git push mirror HEAD:refs/heads/topic",
            topic.as_path(),
            "force-push",
        ),
        (
            "git push -quf origin HEAD:topic",
            topic.as_path(),
            "force-push",
        ),
        ("git push origin +HEAD:topic", topic.as_path(), "force-push"),
    ] {
        let findings = inspect(command, cwd);
        assert!(found(&findings, rule, "block"), "{command}: {findings:?}");
    }
    for (command, cwd) in [
        ("git push -u origin HEAD", topic.as_path()),
        ("git push origin HEAD:refs/heads/topic", main.as_path()),
        ("git push origin main:refs/heads/topic", topic.as_path()),
        ("git push review HEAD:refs/heads/topic", topic.as_path()),
        (
            "git switch -c another && git push origin HEAD:refs/heads/topic",
            topic.as_path(),
        ),
        ("git --git-dir=../topic/.git push", main.as_path()),
    ] {
        let findings = inspect(command, cwd);
        assert!(
            !findings.iter().any(|finding| finding.0.denies()),
            "{command}: {findings:?}"
        );
    }
}

#[test]
fn git_push_resolves_tracking_and_per_invocation_config() {
    let temp = tempfile::tempdir().unwrap();
    let topic = repository(temp.path(), "topic", "feature",
        "[push]\ndefault = upstream\n[branch \"feature\"]\nremote = origin\nmerge = refs/heads/master\n");
    for command in [
        "git push",
        "git push origin",
        "DESTINATION=HEAD:refs/heads/main git --config-env=remote.origin.push=DESTINATION push",
    ] {
        let findings = inspect(command, &topic);
        assert!(
            found(&findings, "protected-branch-push", "block"),
            "{command}: {findings:?}"
        );
    }
    let safe = inspect("git -c push.default=current push origin", &topic);
    assert!(!safe.iter().any(|finding| finding.0.denies()), "{safe:?}");
}

#[test]
fn protects_write_operands_redirects_and_selected_home() {
    let temp = tempfile::tempdir().unwrap();
    let cwd = temp.path();
    let sub = cwd.join(".agents");
    let workers = cwd.join("profile/.local/state/agent-workbench/workers.json");
    fs::create_dir_all(&sub).unwrap();
    fs::write(cwd.join("note.txt"), "data").unwrap();
    for command in [
        "echo '{}' > .agents/hooks.json",
        "echo '{}' > .github/hooks/agent-workbench.json",
        "cat note.txt 2> .agents/hooks.json",
        "printf x | tee .agents/hooks.json",
        "ln -s note.txt .agents/hooks.json",
        "chmod 0600 .agents/hooks.json",
        "rm -r .agents",
        "cd .agents && truncate -s 0 hooks.json",
        "sed -i 's/old/new/' .agents/hooks.json",
        "sed -i -e 's/old/new/' .agents/hooks.json note.txt",
        "dd if=note.txt of=.agents/hooks.json",
        "sh -c 'echo data > .agents/hooks.json'",
        "touch .agents/hook?.json",
    ] {
        let findings = inspect(command, cwd);
        assert!(
            found(&findings, "protected-config-write", "block"),
            "{command}: {findings:?}"
        );
    }
    for command in [
        "cat .agents/hooks.json",
        "grep key .agents/hooks.json",
        "cp .agents/hooks.json exported.json",
        "cp note.txt .agents",
        "dd if=.agents/hooks.json of=notes.txt",
        "sed 's/old/new/' .agents/hooks.json",
        "touch note.txt",
    ] {
        let findings = inspect(command, cwd);
        assert!(findings.is_empty(), "{command}: {findings:?}");
    }
    let cases = [
        ("touch profile/.awb/decide.key", "protected-config-write"),
        (
            "touch profile/.config/agent-workbench/decide.json",
            "protected-config-write",
        ),
        (
            "touch profile/.config/agent-workbench/exceptions.yml",
            "exception-state",
        ),
        (
            "touch profile/.config/agent-workbench/operator.json",
            "one-shot-state",
        ),
        (
            "Get-Content note.txt | Set-Content .agents/hooks.json",
            "protected-config-write",
        ),
    ];
    for (command, rule) in cases {
        let findings = inspect_with_context(
            command,
            cwd,
            Some(&workers),
            command.starts_with("Get-Content"),
        );
        assert!(found(&findings, rule, "block"), "{command}: {findings:?}");
    }
}

#[test]
fn protects_native_state_with_selected_workers() {
    let temp = tempfile::tempdir().unwrap();
    let cwd = temp.path();
    let root = "profile/.local/state/agent-workbench";
    let workers = cwd.join(root).join("workers.json");
    for command in [
        format!("printf 1 > {root}/wbmsg/codex-seq"),
        format!("mv other.json {root}/manager-turns/codex-test.json"),
        format!("rm -rf {root}/manager-turns"),
        format!("dd if=note of={root}/rust-install.pending.json"),
        format!("cp setup.json {root}/rust-install.json"),
        format!("chmod 0777 {root}/rust-install.lock"),
        format!("touch {root}/upgrade/native-pending.json"),
        format!("sed -i 's/x/y/' {root}/state.pre-native.json"),
        format!("unlink {root}/roster-shadow.jsonl"),
        "touch profile/.agents/.skill-lock.json".into(),
    ] {
        let findings = inspect_with_dialect(&command, cwd, Some(&workers), "posix");
        assert!(
            found(&findings, "protected-config-write", "block"),
            "{command}: {findings:?}"
        );
    }
    for command in [
        format!("cat {root}/wbmsg/codex-seq"),
        format!("cp {root}/rust-install.json exported.json"),
        format!("touch {root}/notes.txt"),
    ] {
        assert!(
            inspect_with_dialect(&command, cwd, Some(&workers), "posix").is_empty(),
            "{command}"
        );
    }
}

#[test]
fn hook_protects_selected_home_and_loaded_workers_in_shell_commands_and_git_aliases() {
    use crate::{inspect_request, Audit, Context, Harness, HookEffects, Policy, Request};
    use serde_json::{json, Map};
    use std::cell::OnceCell;

    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let cwd = repository(
        root,
        "repo",
        "feature",
        "[alias]\nprotect-test = !touch ../profile/custom.yml\nlinked-test = !touch ../profile/linked.yml\n",
    );
    let linked = root.join("separate/linked");
    let metadata = cwd.join(".git/worktrees/linked");
    fs::create_dir_all(&linked).unwrap();
    fs::create_dir_all(&metadata).unwrap();
    fs::write(
        linked.join(".git"),
        "gitdir: ../../repo/.git/worktrees/linked\n",
    )
    .unwrap();
    fs::write(metadata.join("commondir"), "../..\n").unwrap();
    fs::write(metadata.join("HEAD"), "ref: refs/heads/linked\n").unwrap();
    fs::write(
        metadata.join("gitdir"),
        format!("{}\n", linked.join(".git").display()),
    )
    .unwrap();
    let home = root.join("profile");
    let state = home.join(resources::protected::AWB_STATE);
    let workers = "bundle.json";
    let original = json!({"personalPolicyPaths": [home.join("custom.yml"), root.join("separate/profile/linked.yml")]});
    fs::write(root.join(workers), original.to_string()).unwrap();
    let policy = Policy::new(Some(workers.into()), root);
    assert_eq!(policy.load(), Some(&original));
    fs::write(root.join(workers), r#"{"personalPolicyPaths": []}"#).unwrap();

    let context = Context {
        harness: Harness::Codex,
        event: &Map::new(),
        home: &home,
        state: &state,
        cwd: root,
        policy: &policy,
        paths: OnceCell::new(),
        admit: None,
    };
    let inspect = |command: &str| {
        let request = Request {
            tool: "exec_command".into(),
            input: json!({"command": command, "shell": "bash", "workdir": cwd}),
        };
        let mut audit = Audit::new(context.harness);
        let mut result = HookEffects::default();
        inspect_request(&context, &request, &mut audit, &mut result, root, 0);
        result
    };
    for (command, check) in [
        (
            "touch ../profile/.codex/hooks.json",
            Check::ProtectedConfigWrite,
        ),
        (
            "touch ../profile/.local/state/agent-workbench/exception-claims/test.json",
            Check::ExceptionState,
        ),
        ("touch ../bundle.json", Check::OneShotState),
        ("touch ../profile/custom.yml", Check::OneShotState),
        ("git protect-test", Check::OneShotState),
        ("git -C ../separate/linked linked-test", Check::OneShotState),
    ] {
        let result = inspect(command);
        assert!(
            result
                .findings
                .iter()
                .any(|finding| finding.source == check.rule().id),
            "{command}: {:?}",
            result.findings
        );
    }
    if super::home().is_some_and(|home| home.is_absolute()) {
        let result = inspect("touch $HOME/.codex/hooks.json; touch ~/custom.yml");
        assert!(result
            .findings
            .iter()
            .any(|finding| finding.source == Check::ProtectedConfigWrite.rule().id));
        assert!(!result
            .findings
            .iter()
            .any(|finding| finding.source == Check::OneShotState.rule().id));
    }
}

#[test]
fn read_only_posix_shell_classifies_writes_and_reads() {
    for command in [
        "env -u GIT_DIR command -- git -C /repo --no-pager fetch origin",
        "ACTIVE=1 timeout 30s git add file",
        "git -c user.name=Helper commit -m change",
        "echo hello >> file",
        "cat <>file",
        "cp a b",
        "printf hello | tee file",
        "dd if=a of=b",
        "sed --in-place=.bak 's/a/b/' file",
        "npm install",
        "pnpm publish",
        "pip install pkg",
        "ostrom-goal set --summary work",
        "ssh host command",
        "gh run download 42",
        "gh api repos/o/r -X POST",
        "gh api repos/o/r --jq 'input'",
        "gh api 'repos/o/r?per_page=30' | cat",
        "command gh api repos/o/r",
        "awb --home /example escalate --summary text --send",
        "bash -lc 'eval \"touch file\"'",
        "bash <<'SCRIPT'\ntouch file\nSCRIPT",
        "printf '%s' \"$(touch file)\"",
        "echo 'unterminated",
    ] {
        assert!(mutates(command, "posix", false), "{command}");
    }
    for command in [
        "git -C /repo log --oneline",
        "git --no-pager show HEAD",
        "dd if=file",
        "sed 's/a/b/' file",
        "ssh host",
        "npm view pkg",
        "ostrom lane list",
        "gh pr view 42",
        "gh api repos/o/r -X GET --cache 1m30s -H 'Accept: application/json'",
        "gh api 'repos/o/r?per_page=30' --jq '{name}'",
        "awb escalate --summary '--send'",
        "cat file >/dev/null 2>&1",
        "cat <<'TEXT'\ntouch file\nTEXT",
        "bash -lc 'git status'",
    ] {
        assert!(!mutates(command, "posix", false), "{command}");
    }
    assert!(mutates_with_shell(
        "gh api repos/o/r",
        "posix",
        false,
        false
    ));
    assert_eq!(
        mutates("gh api repos/o/r --jq '.name | {name}'", "posix", false),
        cfg!(windows)
    );
}

#[test]
fn read_only_windows_shell_accepts_standalone_literal_reads() {
    for command in [
        "Get-Content 'a file.txt'",
        "Get-ChildItem .",
        "gh api repos/o/r --method GET",
        "gh pr checks 42",
        "gh run list --limit 3",
        "awb status --json",
        "awb escalate --summary 'read only'",
    ] {
        assert!(!mutates(command, "powershell", false), "{command}");
    }
    for command in [
        "Get-Content $file",
        "Get-Content file | Get-Content",
        "Get-Content file; Set-Content other data",
        "Set-Content file data",
        "git status",
        "gh api 'repos/o/r?x=1&y=2'",
        "gh pr checks 42 --watch",
        "gh pr view 42 -w",
        "awb escalate --send",
    ] {
        assert!(mutates(command, "powershell", false), "{command}");
    }
    assert!(!mutates("cat file", "cmd", false));
    assert!(mutates("cat %FILE%", "cmd", false));
    assert!(mutates_with_shell(
        "gh api repos/o/r",
        "powershell",
        false,
        false
    ));
}

#[test]
fn memory_redirect_exception_requires_a_literal_memory_destination() {
    let command = "printf data > ~/.claude/projects/awb-test/memory/notes.md";
    assert!(mutates(command, "posix", false));
    assert!(!mutates(command, "posix", true));
    for command in [
        "printf data > '.claude/projects/awb-test/memory/notes.md'",
        "printf data > '~/.claude/projects/awb-test/memory/notes.md'",
        "printf data > ~/.claude/projects/awb-test/memory/../notes.md",
        "printf data > ~/.claude/projects/awb-test/memory/$file",
        "printf '%s' \"$(printf data > ~/.claude/projects/awb-test/memory/notes.md)\"",
    ] {
        assert!(mutates(command, "posix", true), "{command}");
    }
}

#[cfg(unix)]
#[test]
fn protects_destinations_through_dangling_symlinks() {
    let temp = tempfile::tempdir().unwrap();
    std::os::unix::fs::symlink(".agents/hooks.json", temp.path().join("alias")).unwrap();
    let findings = inspect("printf data > alias", temp.path());
    assert!(found(&findings, "protected-config-write", "block"));
}

#[test]
fn github_polling_is_advisory_and_only_tracks_commands() {
    let temp = tempfile::tempdir().unwrap();
    for command in [
        "gh run watch 1",
        "gh pr checks 1 --watch=true",
        "gh pr checks 1 -w",
        "while true; do gh run list; sleep 5; done",
        "until gh pr view 1; do sleep 10; done",
        "for i in 1 2; do X=$(sleep 1); gh run list; done",
    ] {
        let findings = inspect(command, temp.path());
        assert!(
            found(&findings, "github-polling", "advisory"),
            "{command}: {findings:?}"
        );
        assert!(
            !findings.iter().any(|finding| finding.0.denies()),
            "{command}: {findings:?}"
        );
    }
    for command in [
        "gh run list",
        "gh api rate_limit",
        "echo 'gh run watch 1'",
        "sleep 10; for i in 1 2; do gh run list; done",
        "while read x; do echo gh run watch; sleep 1; done",
    ] {
        assert!(inspect(command, temp.path()).is_empty(), "{command}");
    }
}

#[test]
fn native_windows_syntax_and_github_api() {
    let temp = tempfile::tempdir().unwrap();
    let cwd = temp.path();
    let malformed = inspect_with_dialect("@awb tr%AWB_OPERATION%ust", cwd, None, "cmd");
    assert!(found(&malformed, "operator-command-error", "error"));
    assert!(inspect_with_dialect("echo awb trust; awb trust", cwd, None, "cmd").is_empty());
    let block = inspect_with_dialect("& { awb trust }", cwd, None, "powershell");
    assert!(found(&block, "operator-command", "block"));
    assert!(inspect(
        "gh api repos/o/r --method GET -H 'Accept: application/json' --cache 1m30s",
        cwd
    )
    .is_empty());
    let advisory = inspect("gh api repos/o/r --method POST", cwd);
    assert!(found(&advisory, "github-api-shape", "advisory"));
    let invalid = inspect("gh api repos/o/r --jq 'env.TOKEN'", cwd);
    assert!(found(&invalid, "github-jq-secret", "block"));
    assert!(inspect("gh api repos/o/r --jq '.env | {env}'", cwd).is_empty());
}
