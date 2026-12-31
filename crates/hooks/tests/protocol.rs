use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    process::{self, Command, Output, Stdio},
};
use tempfile::TempDir;

struct Fixture {
    _root: TempDir,
    home: PathBuf,
    workspace: PathBuf,
    state_base: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let base = root.path().canonicalize().unwrap();
        let home = base.join("default-home");
        let workspace = base.join("project");
        let state_base = base.join("xdg-state");
        fs::create_dir(&home).unwrap();
        fs::create_dir(&workspace).unwrap();
        Self {
            _root: root,
            home,
            workspace,
            state_base,
        }
    }

    fn state(&self) -> PathBuf {
        self.state_base.join("agent-workbench")
    }

    fn invoke(&self, harness: &str, input: Value) -> Output {
        self.invoke_raw(harness, &[], &serde_json::to_vec(&input).unwrap())
    }

    fn invoke_raw(&self, harness: &str, args: &[&str], input: &[u8]) -> Output {
        self.invoke_in_environment(harness, args, input, &[])
    }

    fn invoke_in_environment(
        &self,
        harness: &str,
        args: &[&str],
        input: &[u8],
        extra: &[(&str, &str)],
    ) -> Output {
        let mut command = Command::new(env::current_exe().unwrap());
        command
            .args(["--fixture-hook", harness])
            .args(args)
            .current_dir(&self.workspace)
            .env("HOME", &self.home)
            .env("USERPROFILE", &self.home)
            .env("XDG_STATE_HOME", &self.state_base)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for key in [
            "AGENT_WORKBENCH_STATE_HOME",
            "T3CODE_HOME",
            "T3CODE_THREAD_ID",
            "CODEX_HOME",
            "CLAUDE_CONFIG_DIR",
            "XDG_CONFIG_HOME",
            "GH_CONFIG_DIR",
            "AWB_HOME",
            "AWB_FIXTURE_JOB",
        ] {
            command.env_remove(key);
        }
        command.envs(extra.iter().copied());
        let mut child = command.spawn().unwrap();
        child.stdin.take().unwrap().write_all(input).unwrap();
        child.wait_with_output().unwrap()
    }

    fn shell(&self, harness: &str, command: &str) -> Value {
        match harness {
            "antigravity" => json!({
                "cwd": self.workspace, "conversationId": "test-agy-session",
                "toolCall": {"id": "agy-call", "name": "run_command", "args": {"CommandLine": command}},
            }),
            "copilot" => json!({
                "cwd": self.workspace, "sessionId": "test-copilot-session", "toolName": "bash",
                "toolArgs": json!({"command": command}).to_string(),
            }),
            _ => json!({
                "cwd": self.workspace, "session_id": "test-native-session", "turn_id": "native-turn",
                "tool_use_id": "native-call", "parent_tool_use_id": "parent-call", "hook_event_name": "PreToolUse",
                "tool_name": if harness == "codex" { "exec_command" } else { "Bash" },
                "tool_input": {"command": command},
            }),
        }
    }
}

fn reply(output: Output) -> Value {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        output.stderr.is_empty(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    if output.stdout.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&output.stdout).unwrap()
    }
}

#[track_caller]
fn denied(harness: &str, output: Output) -> Value {
    let result = reply(output);
    let permission = match harness {
        "antigravity" => &result["decision"],
        "copilot" => &result["permissionDecision"],
        _ => &result["hookSpecificOutput"]["permissionDecision"],
    };
    assert_eq!(permission, "deny", "{harness}: {result}");
    result
}

fn receipts(root: &Path, kind: &str) -> Vec<Value> {
    let directory = root.join(kind);
    let Ok(files) = fs::read_dir(directory) else {
        return Vec::new();
    };
    let mut files: Vec<_> = files.map(|entry| entry.unwrap().path()).collect();
    files.sort();
    files
        .into_iter()
        .flat_map(|file| {
            fs::read_to_string(file)
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str::<Value>(line).unwrap())
                .collect::<Vec<_>>()
        })
        .collect()
}

fn permission_and_audit() {
    let fixture = Fixture::new();
    for harness in ["claude", "codex", "antigravity", "copilot"] {
        let allow = reply(fixture.invoke(harness, fixture.shell(harness, "git status --short")));
        assert_eq!(
            allow,
            if harness == "antigravity" {
                json!({"decision": "allow"})
            } else {
                Value::Null
            }
        );
        denied(
            harness,
            fixture.invoke(harness, fixture.shell(harness, "awb trust")),
        );
    }
    let invocations = receipts(&fixture.state(), "invocations");
    let rules = receipts(&fixture.state(), "denials");
    assert_eq!(invocations.len(), 8);
    assert_eq!(rules.len(), 4);
    for (invocation, rule) in invocations.chunks_exact(2).zip(&rules) {
        assert_eq!(invocation[0]["outcome"], "allow");
        assert_eq!(invocation[1]["outcome"], "block");
        assert_eq!(rule["invocation_id"], invocation[1]["invocation_id"]);
        assert_eq!(rule["time"], invocation[1]["time"]);
        assert_ne!(
            invocation[0]["invocation_id"],
            invocation[1]["invocation_id"]
        );
        assert_eq!(rule["rule"], "operator-command");
        assert_eq!(rule["group"], "hard");
        assert_eq!(rule["lane"], "project");
        assert_eq!(rule["schema"], "awb-hook/v1");
        assert_eq!(
            rule["provenance"]["invocation_id"]["linkage_status"],
            "verified"
        );
        assert!(uuid::Uuid::parse_str(rule["invocation_id"].as_str().unwrap()).is_ok());
    }
    assert_eq!(rules[1]["turn_id"], "native-turn");
    assert_eq!(rules[1]["parent_call_id"], "parent-call");
    assert_eq!(rules[2]["call_id"], "agy-call");
    assert!(rules[3]["call_id"].is_null());
}

fn operator_errors_and_redaction() {
    let fixture = Fixture::new();
    let mut event = fixture.shell(
        "codex",
        "awb rules show && git worktree add test-worktree main",
    );
    event["tool_input"]["description"] = json!("private-tool-fixture");
    event["session_id"] = json!("github_pat_private_id");
    event["tool_use_id"] = json!("eyJabc.eyJdef");
    event["model"] = json!("gpt-9-private-model-fixture");
    event["prompt"] = json!("private-prompt-fixture");
    let output = denied("codex", fixture.invoke("codex", event));
    assert_eq!(output["hookSpecificOutput"]["permissionDecisionReason"],
        "Could not verify the AWB command. Use literal AWB arguments and separate npm exec arguments with --.");
    let rows = receipts(&fixture.state(), "denials");
    assert_eq!(
        rows.iter()
            .map(|row| row["rule"].as_str().unwrap())
            .collect::<Vec<_>>(),
        [
            "operator-command-error",
            "protected-branch",
            "operator-command"
        ]
    );
    assert_eq!(rows[0]["outcome"], "error");
    assert!(rows[0].get("decision").is_none());
    assert_eq!(rows[1]["decision"], "would-deny");
    assert_eq!(rows[1]["outcome"], "override");
    for row in rows
        .iter()
        .chain(&receipts(&fixture.state(), "invocations"))
    {
        assert!(row["harness_session_id"].is_null());
        assert!(row["call_id"].is_null());
        let serialized = row.to_string();
        assert!(!serialized.contains("private-"), "{serialized}");
    }

    let ambiguous = json!({
        "tool_name": "exec_command", "tool_input": {"command": "pwd", "cmd": "awb trust"},
    });
    denied("codex", fixture.invoke("codex", ambiguous));
    let advisory = reply(fixture.invoke(
        "claude",
        fixture.shell("claude", "git worktree add test-worktree main"),
    ));
    assert!(advisory["hookSpecificOutput"]
        .get("permissionDecision")
        .is_none());
    assert_eq!(
        advisory["hookSpecificOutput"]["additionalContext"],
        "Prefer a task branch based on origin/main."
    );
}

fn nested_calls() {
    let fixture = Fixture::new();
    let wrapped = json!({
        "tool_name": "mcp__t3_code__tool_call",
        "tool_input": {"name": "exec_command", "arguments": {"command": "awb trust"}},
    });
    denied("codex", fixture.invoke("codex", wrapped));
    let direct_agy = json!({
        "toolCall": {"name": "call_mcp_tool", "args": {
            "ServerName": "t3-code", "ToolName": "tool_call",
            "Arguments": {"name": "request_secret", "arguments": {}},
        }},
    });
    denied("antigravity", fixture.invoke("antigravity", direct_agy));
    let batch = json!({
        "tool_name": "multi_tool_use.parallel",
        "tool_input": {"tool_uses": [
            {"recipient_name": "functions.exec_command", "parameters": {"command": "pwd"}},
            {"recipient_name": "functions.exec_command", "parameters": {"command": "awb trust"}},
        ]},
    });
    denied("codex", fixture.invoke("codex", batch));
    let ambiguous = json!({
        "tool_name": "mcp__t3_code__tool_call",
        "tool_input": {"name": "request_secret", "tool": "safe", "arguments": {}},
    });
    denied("codex", fixture.invoke("codex", ambiguous));
    assert_eq!(
        receipts(&fixture.state(), "invocations")[0]["tool_namespace"],
        "t3_code"
    );
}

fn registered_job_admission() {
    let fixture = Fixture::new();
    let job = "agent-workbench ops run-once fixture-job";
    for harness in ["claude", "codex", "antigravity", "copilot"] {
        denied(
            harness,
            fixture.invoke(harness, fixture.shell(harness, job)),
        );
    }
    if cfg!(windows) {
        return;
    }
    assert!(reply(fixture.invoke(
        "codex",
        fixture.shell("codex", &format!("grep '{job}' notes"))
    ))
    .is_null());

    let selected = fixture.home.with_file_name("one-shot-home");
    let state = selected.join(".local/state/agent-workbench");
    fs::create_dir_all(&state).unwrap();
    let mut compiled = json!({"select": [], "base": {
        "tiers": {"worker": {"model": "worker-model"}},
        "ladder": [{"level": "L1", "tiers": ["worker"]}],
        "policy": {}
    }});
    let workers = state.join("workers.json");
    fs::write(&workers, compiled.to_string()).unwrap();
    let run = |harness, event| {
        fixture.invoke_in_environment(
            harness,
            &["--home", selected.to_str().unwrap()],
            &serde_json::to_vec(&event).unwrap(),
            &[("AWB_FIXTURE_JOB", "enabled")],
        )
    };
    assert_eq!(
        reply(run("antigravity", fixture.shell("antigravity", job))),
        json!({"decision": "allow"})
    );
    assert!(reply(run(
        "codex",
        fixture.shell("codex", "	agent-workbench  ops run-once fixture-job ")
    ))
    .is_null());
    denied("copilot", run("copilot", fixture.shell("copilot", job)));
    for command in [
        format!("{job} && pwd"),
        format!("{job} >out"),
        format!("{job} &"),
        format!("sh -c '{job}'"),
        format!("echo $({job})"),
        format!("sh <<'SCRIPT'\n{job}\nSCRIPT"),
        job.replace("agent-workbench", "awb"),
        job.replace("run-once", "run-once-internal"),
        job.replace("fixture-job", "other-job"),
    ] {
        denied("codex", run("codex", fixture.shell("codex", &command)));
    }
    let mut event = fixture.shell("codex", job);
    event["tool_input"]["cmd"] = json!("pwd");
    denied("codex", run("codex", event));
    let mut event = fixture.shell("codex", job);
    event["tool_input"]["run_in_background"] = json!(true);
    denied("codex", run("codex", event));
    let mut event = fixture.shell("codex", job);
    event["agent_id"] = json!("native-child");
    denied("codex", run("codex", event));
    let mut event = fixture.shell("antigravity", job);
    event["toolCall"]["args"]["Blocking"] = json!(false);
    denied("antigravity", run("antigravity", event));
    denied(
        "codex",
        run(
            "codex",
            json!({
                "tool_name": "mcp__t3_code__tool_call",
                "tool_input": {"name": "exec_command", "arguments": {"command": job}},
            }),
        ),
    );
    denied(
        "codex",
        run(
            "codex",
            fixture.shell("codex", &format!("{job}; gh pr checks -w")),
        ),
    );
    let rules = receipts(&state, "denials");
    assert_eq!(rules[rules.len() - 2]["rule"], "github-polling");
    assert_eq!(rules[rules.len() - 2]["group"], "monitored");
    assert_eq!(rules[rules.len() - 1]["rule"], "one-shot-job");
    assert!(!state.join("one-shot-claims").exists());

    compiled["base"]["policy"] = json!({"rule_mode": "enforce", "rules": [{
        "id": "hold-shell", "action": "agent.tool.invoke",
        "when": {"toolFamily": "shell", "senderRole": "worker"},
        "decide": "deny", "reason": "Hold Worker shell jobs"
    }]});
    fs::write(&workers, compiled.to_string()).unwrap();
    for harness in ["codex", "antigravity"] {
        let blocked = denied(harness, run(harness, fixture.shell(harness, job)));
        assert!(blocked.to_string().contains("hold-shell"), "{blocked}");
        assert_eq!(
            receipts(&state, "denials").last().unwrap()["rule"],
            "configured-rule"
        );
    }
    compiled["base"]["policy"]["rule_mode"] = json!("preview");
    fs::write(&workers, compiled.to_string()).unwrap();
    assert!(reply(run("codex", fixture.shell("codex", job))).is_null());

    // The stub accepts the job even if the hook's policy snapshot is invalid.
    compiled["base"].as_object_mut().unwrap().remove("policy");
    for policy in [
        None,
        Some(Value::Null),
        Some(json!([])),
        Some(json!({"rule_mode": null})),
        Some(json!({"rule_mode": "enforce", "rules": false})),
    ] {
        if let Some(policy) = policy {
            compiled["base"]["policy"] = policy;
        }
        fs::write(&workers, compiled.to_string()).unwrap();
        let blocked = denied("codex", run("codex", fixture.shell("codex", job)));
        assert!(
            blocked
                .to_string()
                .contains("Could not verify enforced configured policy."),
            "{compiled}: {blocked}"
        );
        assert_eq!(
            receipts(&state, "denials").last().unwrap()["rule"],
            "configured-rule"
        );
    }
    assert!(!state.join("one-shot-claims").exists());
}

fn admit_fixture_job(id: &str, home: &Path, workers: &Path) -> bool {
    id == "fixture-job"
        && home.ends_with("one-shot-home")
        && workers
            == home
                .join(".local/state/agent-workbench/workers.json")
                .as_path()
        && workers.is_file()
}

#[cfg(unix)]
fn share_and_automation_admission() {
    use std::os::unix::fs::symlink;

    let fixture = Fixture::new();
    let state = fixture.state();
    fs::create_dir_all(&state).unwrap();
    let stages = fixture.home.join(".local/share/agent-workbench/share");
    fs::create_dir_all(&stages).unwrap();
    let auth = fixture.home.join(".codex/auth.json");
    fs::create_dir_all(auth.parent().unwrap()).unwrap();
    fs::write(&auth, "credential fixture").unwrap();
    fs::hard_link(&auth, fixture.workspace.join("linked")).unwrap();
    symlink(&auth, fixture.workspace.join("alias")).unwrap();
    for command in [
        "awb share put linked",
        "awb share put alias",
        "agent-workbench share put ~/.codex/auth.json",
    ] {
        denied(
            "codex",
            fixture.invoke("codex", fixture.shell("codex", command)),
        );
        assert_eq!(
            receipts(&state, "denials").last().unwrap()["rule"],
            "share-safety"
        );
    }

    let id = "d7ef19fa-96d7-4eec-90b3-8789277b23f0";
    let get = format!("awb share get {id}");
    for (destination, expected) in [
        (
            fixture.workspace.join(".agents/hooks.json"),
            "protected-config-write",
        ),
        (
            fixture.home.join(".config/agent-workbench/exceptions.yml"),
            "exception-state",
        ),
        (state.join("workers.json"), "one-shot-state"),
        (fixture.workspace.join("linked"), "share-safety"),
    ] {
        let command = format!("{get} --out '{}'", destination.display());
        denied(
            "codex",
            fixture.invoke("codex", fixture.shell("codex", &command)),
        );
        assert_eq!(
            receipts(&state, "denials").last().unwrap()["rule"],
            expected
        );
    }
    assert!(reply(fixture.invoke("codex", fixture.shell("codex", &get))).is_null());
    let explicit = format!("{get} --out '{}'", fixture.workspace.join("copy").display());
    let result = reply(fixture.invoke_in_environment(
        "codex",
        &[],
        &serde_json::to_vec(&fixture.shell("codex", &explicit)).unwrap(),
        &[
            ("CODEX_HOME", ""),
            ("CLAUDE_CONFIG_DIR", ""),
            ("T3CODE_HOME", ""),
        ],
    ));
    assert_eq!(
        result["hookSpecificOutput"]["additionalContext"],
        "Prefer the private share staging directory for transfers."
    );
    fs::write(stages.join(id), "existing fixture").unwrap();
    denied(
        "codex",
        fixture.invoke("codex", fixture.shell("codex", &get)),
    );
    assert_eq!(
        fs::read_to_string(stages.join(id)).unwrap(),
        "existing fixture"
    );
    fs::write(fixture.workspace.join("document.txt"), "shareable fixture").unwrap();
    let outside = reply(fixture.invoke(
        "codex",
        fixture.shell("codex", "awb share put document.txt"),
    ));
    assert_eq!(
        outside["hookSpecificOutput"]["additionalContext"],
        "Prefer the private share staging directory for transfers."
    );
    let compound = reply(fixture.invoke(
        "codex",
        fixture.shell("codex", "sh -c 'awb share put document.txt'"),
    ));
    assert_eq!(
        compound["hookSpecificOutput"]["additionalContext"],
        "Use one canonical standalone `awb share put|get` command with literal arguments."
    );

    fs::write(
        state.join("workers.json"),
        json!({
            "select": [],
            "base": {
                "tiers": {"fixture-reader": {"model": "fixture-model", "access": "read-only"}},
                "ladder": [{"level": "L1", "tiers": ["fixture-reader"]}],
                "policy": {},
            }
        })
        .to_string(),
    )
    .unwrap();
    let reader = |command| {
        let mut event = fixture.shell("codex", command);
        event["agent_type"] = json!("fixture-reader");
        fixture.invoke("codex", event)
    };
    assert!(reply(reader("awb share put --help")).is_null());
    denied("codex", reader("awb share put document.txt"));
    assert_eq!(
        receipts(&state, "denials").last().unwrap()["rule"],
        "read-only-worker"
    );
    assert!(reply(reader("codex review --help")).is_null());
    denied(
        "codex",
        reader("codex review --help && touch should-not-exist"),
    );
    assert_eq!(
        receipts(&state, "denials").last().unwrap()["rule"],
        "read-only-worker"
    );
    let review = "codex exec -m gpt-6-luna -s read-only --disable apps --disable plugins --disable skill_mcp_dependency_install 'Review.'";
    let agy = denied(
        "antigravity",
        fixture.invoke("antigravity", fixture.shell("antigravity", review)),
    );
    assert!(
        agy["reason"]
            .as_str()
            .unwrap()
            .contains("cannot verify that this Codex launch disables MCP"),
        "{agy}"
    );

    for command in [
        "crontab -e",
        "nohup true",
        "sudo -n -- /usr/bin/systemctl --user --job-mod fail restart app.timer",
        "sh -c 'systemctl --future-option status restart app.timer'",
        "sh <<'SCRIPT'\nsetsid true\nSCRIPT",
    ] {
        let mut event = fixture.shell("codex", command);
        event["agent_id"] = json!("fixture-worker");
        denied("codex", fixture.invoke("codex", event));
        let rules = receipts(&state, "denials");
        assert_eq!(
            rules[rules.len() - 2]["rule"],
            "worker-persistent-automation"
        );
        assert_eq!(rules[rules.len() - 2]["group"], "monitored");
        assert_eq!(rules[rules.len() - 1]["rule"], "worker-automation");
    }
    for command in [
        "systemctl --prop restart status enable",
        "systemctl -qprestart show app.timer",
        "crontab -r",
        "at -l",
        "systemd-run --help",
        "printf '%s' 'nohup true'",
    ] {
        assert!(
            reply(fixture.invoke("codex", fixture.shell("codex", command))).is_null(),
            "{command}"
        );
    }

    #[cfg(target_os = "linux")]
    {
        let hostname = fs::read_to_string("/proc/sys/kernel/hostname").unwrap();
        let host = hostname.trim().split('.').next().unwrap();
        fs::write(
            state.join("workers.json"),
            json!({
                "base": {"policy": {"one_shot_jobs": [{"host": host}]}}
            })
            .to_string(),
        )
        .unwrap();
        denied(
            "codex",
            fixture.invoke(
                "codex",
                fixture.shell("codex", "sh -c 'systemd-run --user --wait true'"),
            ),
        );
        assert_eq!(
            receipts(&state, "denials").last().unwrap()["rule"],
            "host-job-admission"
        );
    }
}

#[cfg(unix)]
fn shell_automation_manager_schedule() {
    let fixture = Fixture::new();
    let state = fixture.state();
    fs::create_dir_all(&state).unwrap();
    fs::write(
        state.join("codex-managers.json"),
        br#"{"sessions":["test-native-session"]}"#,
    )
    .unwrap();
    let native_state = fixture.home.join(".t3/userdata");
    fs::create_dir_all(&native_state).unwrap();
    let db = rusqlite::Connection::open(native_state.join("statev2.sqlite")).unwrap();
    db.execute_batch(
        "CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, payload_json TEXT);
         CREATE TABLE orchestration_v2_projection_provider_threads
           (thread_id TEXT, driver TEXT, owner_node_id TEXT, payload_json TEXT);
         CREATE TABLE orchestration_v2_projection_runs
           (run_id TEXT, thread_id TEXT, status TEXT, payload_json TEXT);
         CREATE TABLE orchestration_v2_projection_messages
           (message_id TEXT, run_id TEXT, payload_json TEXT);
         INSERT INTO orchestration_v2_projection_threads VALUES
           ('manager', '{\"lineage\":{\"relationshipToParent\":null},\"projectId\":\"fixture-project\"}');
         INSERT INTO orchestration_v2_projection_provider_threads VALUES
           ('manager', 'codex', NULL, '{\"nativeThreadRef\":{\"nativeId\":\"test-native-session\"}}');",
    ).unwrap();
    let shell = |command| fixture.invoke("codex", fixture.shell("codex", command));
    assert!(reply(shell("systemctl --user restart app.timer")).is_null());
    assert!(receipts(&state, "denials")
        .iter()
        .any(|row| row["rule"] == "schedule-authority"));
    db.execute_batch(
        "INSERT INTO orchestration_v2_projection_runs VALUES ('run', 'manager', 'running', '{}');
         INSERT INTO orchestration_v2_projection_messages VALUES
           ('message', 'run', '{\"scheduledTaskId\":\"fixture-schedule\"}');",
    )
    .unwrap();
    denied("codex", shell("systemctl --user restart app.timer"));
    assert_eq!(
        receipts(&state, "denials").last().unwrap()["rule"],
        "schedule-loop"
    );
    assert!(reply(shell("systemctl --user status app.timer")).is_null());
}

fn edit_and_patch() {
    let fixture = Fixture::new();
    let target = fixture.workspace.join(".agents/hooks.json");
    let read = json!({"tool_name": "Read", "tool_input": {"file_path": target}});
    assert!(reply(fixture.invoke("claude", read)).is_null());
    let ordinary = json!({"tool_name": "Write", "tool_input": {"file_path": "notes.md"}});
    assert!(reply(fixture.invoke("claude", ordinary)).is_null());
    let edit = json!({"tool_name": "Write", "tool_input": {"file_path": target}});
    denied("claude", fixture.invoke("claude", edit));
    let rows = receipts(&fixture.state(), "denials");
    assert_eq!(rows.len(), 2, "{rows:?}");
    assert_eq!(rows[0]["rule"], "manager-edit");
    assert_eq!(rows[0]["decision"], "would-deny");
    assert_eq!(rows[1]["rule"], "protected-config-write");
    assert_eq!(rows[1]["outcome"], "block");
    for (dir, file) in [
        (".", ".github/hooks/agent-workbench.json"),
        ("nested", ".github/hooks/agent-workbench.json"),
        ("nested", "../.agents/hooks.json"),
    ] {
        let edit = json!({
            "tool_name": "Write",
            "tool_input": {"workdir":dir, "file_path":file}
        });
        denied("claude", fixture.invoke("claude", edit));
    }
    for file in [".config/agent-workbench/decide.json", ".awb/decide.key"] {
        let edit =
            json!({"tool_name": "Write", "tool_input": {"file_path":fixture.home.join(file)}});
        denied("claude", fixture.invoke("claude", edit));
    }
    let patch = json!({
        "tool_name": "apply_patch",
        "tool_input": "*** Begin Patch\n*** Add File: src/okay.rs\n+data\n*** Update File: regular.txt\n*** Move to: .agents/hooks.json\n@@\n-new\n+old\n*** End Patch",
    });
    denied("codex", fixture.invoke("codex", patch));
    let shell = fixture.shell("codex", "printf x > .agents/hooks.json");
    denied("codex", fixture.invoke("codex", shell));
    assert!(!target.exists());
}

fn selected_home_and_rewrite() {
    let fixture = Fixture::new();
    let selected = fixture.home.with_file_name("selected-home");
    let selected = selected.to_str().unwrap();
    let arguments = ["--home", selected];
    let state = Path::new(selected).join(".local/state/agent-workbench");
    fs::create_dir_all(&state).unwrap();
    let policy = serde_json::to_vec(&json!({
        "select": [], "base": {"tiers": {
            "sol": {"harness": "codex", "model": "gpt-6.2-sol", "effort": "medium", "access": "write"},
            "reviewer": {"harness": "codex", "model": "gpt-6.2-luna", "access": "read-only"},
        }, "ladder": [{"level": "L2", "tiers": ["sol", "reviewer"]}], "policy": {}},
    })).unwrap();
    fs::write(state.join("workers.json"), &policy).unwrap();

    let event = json!({
        "session_id": "worker-session", "tool_name": "spawn_agent",
        "tool_input": {"model": "gpt-6.2-sol", "message": "synthetic brief"},
    });
    let updated =
        reply(fixture.invoke_raw("codex", &arguments, &serde_json::to_vec(&event).unwrap()));
    assert_eq!(
        updated["hookSpecificOutput"]["updatedInput"]["reasoning_effort"],
        "medium"
    );
    assert_eq!(updated["hookSpecificOutput"]["permissionDecision"], "allow");

    let member = |message| {
        json!({
            "recipient_name": "functions.spawn_agent",
            "parameters": {"model": "gpt-6.2-sol", "message": message},
        })
    };
    let batch = |members| {
        json!({
            "session_id": "worker-session",
            "tool_name": "multi_tool_use.parallel",
            "tool_input": {"tool_uses": members},
        })
    };
    let invoke = |event: Value| {
        fixture.invoke_raw("codex", &arguments, &serde_json::to_vec(&event).unwrap())
    };

    let rewritten = reply(invoke(batch(vec![member("first"), member("second")])));
    let members = &rewritten["hookSpecificOutput"]["updatedInput"]["tool_uses"];
    for (index, message) in ["first", "second"].into_iter().enumerate() {
        assert_eq!(members[index]["parameters"]["message"], message);
        assert_eq!(members[index]["parameters"]["reasoning_effort"], "medium");
    }

    let forbidden = json!({
        "recipient_name": "mcp__t3_code__request_secret",
        "parameters": {},
    });
    for members in [
        vec![member("synthetic brief"), forbidden.clone()],
        vec![forbidden, member("synthetic brief")],
    ] {
        let blocked = denied("codex", invoke(batch(members)));
        let output = &blocked["hookSpecificOutput"];
        assert!(output.get("updatedInput").is_none());
        assert_eq!(
            output["permissionDecisionReason"],
            "Only Managers can request secrets. Report which secret is needed to your Manager. This top-level Codex session is not enrolled as a Manager. To use Manager rules, ask the harness owner to enrol session worker-session."
        );
    }

    let mut read_only = fixture.shell("codex", "pwd");
    read_only["agent_type"] = json!("reviewer");
    assert!(reply(fixture.invoke_raw(
        "codex",
        &arguments,
        &serde_json::to_vec(&read_only).unwrap()
    ))
    .is_null());
    read_only["tool_input"]["command"] = json!("touch simulated-review-write.txt");
    let output = denied(
        "codex",
        fixture.invoke_raw(
            "codex",
            &arguments,
            &serde_json::to_vec(&read_only).unwrap(),
        ),
    );
    assert!(output["hookSpecificOutput"]["permissionDecisionReason"]
        .as_str()
        .unwrap()
        .contains("Read-only Workers"));

    fs::write(
        state.join("codex-managers.json"),
        br#"{"sessions":["manager-fixture"]}"#,
    )
    .unwrap();
    let prompt = json!({
        "hook_event_name": "UserPromptSubmit", "session_id": "manager-fixture",
        "turn_id": "fixture-manager-turn",
        "prompt": "Synthetic Manager fixture.\nManager work approval: Decision 42",
    });
    assert!(
        reply(fixture.invoke_raw("codex", &arguments, &serde_json::to_vec(&prompt).unwrap()))
            .is_null()
    );
    let turns: Vec<_> = fs::read_dir(state.join("manager-turns"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| {
            path.extension()
                .is_some_and(|extension| extension == "json")
        })
        .collect();
    assert_eq!(turns.len(), 1);
    let turn: Value = serde_json::from_slice(&fs::read(&turns[0]).unwrap()).unwrap();
    assert_eq!(turn["turn"], "fixture-manager-turn");
    assert_eq!(turn["approved"], true);

    let mut shell = fixture.shell("codex", "touch simulated-output.txt");
    shell["session_id"] = json!("manager-fixture");
    shell["turn_id"] = json!("fixture-manager-turn");
    assert!(
        reply(fixture.invoke_raw("codex", &arguments, &serde_json::to_vec(&shell).unwrap()))
            .is_null()
    );
    assert!(!fixture.workspace.join("simulated-output.txt").exists());
    assert!(receipts(&state, "denials").iter().any(|row| {
        row["rule"] == "manager-shell-write"
            && row["decision"] == "approval-used"
            && row["decision_ref"] == "decision:42"
    }));

    let stop = json!({
        "hook_event_name": "Stop", "session_id": "manager-fixture", "turn_id": "fixture-manager-turn",
        "last_assistant_message": "Fixture reply\n-- WB_MSG kind=result re=none",
    });
    let warning =
        reply(fixture.invoke_raw("codex", &arguments, &serde_json::to_vec(&stop).unwrap()));
    assert!(warning["systemMessage"]
        .as_str()
        .unwrap()
        .contains("t3_thread_send"));

    for protected in [
        "wbmsg/receipt",
        "manager-turns/forged.json",
        "upgrade/manifest.json",
    ] {
        let edit =
            json!({"tool_name": "Write", "tool_input": {"file_path": state.join(protected)}});
        denied(
            "claude",
            fixture.invoke_raw("claude", &arguments, &serde_json::to_vec(&edit).unwrap()),
        );
        assert!(!state.join(protected).exists());
    }
    fs::create_dir(state.join("upgrade")).unwrap();
    for marker in [
        "upgrade/native-pending.json",
        "upgrade/pending.json",
        "rust-install.pending.json",
    ] {
        fs::write(state.join(marker), b"{}").unwrap();
        let read = br#"{"tool_name":"Read","tool_input":{"file_path":"fixture.txt"}}"#;
        assert!(reply(fixture.invoke_raw("claude", &arguments, read)).is_null());
        let input = serde_json::to_vec(&fixture.shell("codex", "git status")).unwrap();
        let output = denied("codex", fixture.invoke_raw("codex", &arguments, &input));
        assert!(output["hookSpecificOutput"]["permissionDecisionReason"]
            .as_str()
            .unwrap()
            .contains("interrupted installation"));
        for action in [
            "edit",
            "promote_to_steer",
            "cancel",
            "reorder",
            "list",
            "read",
        ] {
            let queue = json!({"tool_name": "mcp__t3_code_direct__t3_queue",
                "tool_input": {"action": action, "threadId": "fixture"}});
            let output =
                fixture.invoke_raw("codex", &arguments, &serde_json::to_vec(&queue).unwrap());
            if matches!(action, "list" | "read") {
                assert!(reply(output).is_null());
            } else {
                assert!(denied("codex", output)
                    .to_string()
                    .contains("interrupted installation"));
            }
        }
        fs::remove_file(state.join(marker)).unwrap();
        assert!(reply(fixture.invoke_raw("codex", &arguments, &input)).is_null());
    }
    fs::remove_dir(state.join("upgrade")).unwrap();
    fs::write(state.join("upgrade"), b"uncheckable journal directory").unwrap();
    let input = serde_json::to_vec(&fixture.shell("codex", "git status")).unwrap();
    denied("codex", fixture.invoke_raw("codex", &arguments, &input));
    assert!(!fixture.state().exists());
    assert_eq!(
        receipts(&state, "invocations")[0]["policy_revision"],
        format!("{:x}", Sha256::digest(&policy))
    );
}

fn non_pretool_and_malformed() {
    let fixture = Fixture::new();
    let prompt = json!({"hook_event_name": "UserPromptSubmit", "session_id": "unregistered", "prompt": "fixture prompt"});
    assert!(reply(fixture.invoke("codex", prompt)).is_null());
    let stop =
        json!({"hook_event_name": "Stop", "session_id": "unregistered", "stop_hook_active": true});
    assert!(reply(fixture.invoke("codex", stop)).is_null());
    let event = json!({"hook_event_name": "Unexpected", "tool_name": "Bash"});
    assert!(reply(fixture.invoke("claude", event)).is_null());
    assert!(reply(fixture.invoke_raw("codex", &[], b"{malformed")).is_null());
    let output = fixture.invoke_raw("copilot", &[], b"{malformed");
    assert_eq!(output.status.code(), Some(2));
    assert!(output.stdout.is_empty());
    assert!(String::from_utf8(output.stderr)
        .unwrap()
        .contains("Could not evaluate the Copilot"));
    let rows = receipts(&fixture.state(), "invocations");
    assert_eq!(
        rows.iter()
            .map(|r| r["outcome"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["observed", "observed", "unknown", "error", "error"]
    );
    assert!(rows[0]["tool"].is_null());
    assert!(rows[4]["hook_event"].is_null());

    let policy = json!({
        "select": [], "base": {
            "tiers": {"fixture": {"model": "fixture-model"}}, "ladder": [{"tiers": ["fixture"]}],
            "policy": {"rule_mode": "enforce", "rules": []}
        }
    });
    let path = fixture.state().join("workers.json");
    for bundle in [
        policy.to_string(),
        "{malformed".into(),
        json!({"base":{"policy":{"rule_mode":null}}}).to_string(),
        json!({"base":{"policy":{"rule_mode":"invalid"}}}).to_string(),
    ] {
        fs::write(&path, bundle).unwrap();
        for input in [
            b"{malformed".as_slice(),
            b"{}",
            br#"{"tool_name":"bad name"}"#,
        ] {
            denied("codex", fixture.invoke_raw("codex", &[], input));
        }
    }
    fs::write(
        &path,
        json!({"base":{"policy":{"rule_mode":"preview"}}}).to_string(),
    )
    .unwrap();
    assert!(reply(fixture.invoke_raw("codex", &[], b"{malformed")).is_null());
    assert!(receipts(&fixture.state(), "denials")
        .iter()
        .any(|row| row["rule"] == "configured-rule" && row["outcome"] == "block"));
}

fn claude_prompt_triage() {
    let fixture = Fixture::new();
    let state = fixture.state();
    fs::create_dir_all(&state).unwrap();
    let policy = json!({
        "select": [], "base": {
            "tiers": {"fixture": {"model": "claude-sonnet-4", "harness": "claude"}},
            "ladder": [{"level": "L2", "tiers": ["fixture"]}],
            "policy": {"prompt_triage": true, "chief_pm": {"thread": "triage-chief", "environment": "triage-env"}},
        },
    });
    fs::write(state.join("workers.json"), policy.to_string()).unwrap();
    let sender = "fixture-sender";
    let id = format!("{}:1", &sender[sender.len() - 8..]);
    let mut event = json!({
        "hook_event_name": "UserPromptSubmit", "session_id": "triage-fixture",
        "prompt": format!("[T3 Code: the agent in T3 thread \"{sender}\" sent this message, not the user.]\n\nThanks.\n-- WB_MSG from=triage-env/{sender} kind=status id={id} re=none"),
    });
    let environment = [("T3CODE_THREAD_ID", "triage-chief")];
    let invoke = |event: &Value| {
        reply(fixture.invoke_in_environment(
            "claude",
            &[],
            &serde_json::to_vec(event).unwrap(),
            &environment,
        ))
    };
    assert_eq!(
        invoke(&event)["hookSpecificOutput"]["additionalContext"],
        "awb triage: drop-candidate"
    );
    event["prompt"] = json!("Synthetic owner prompt");
    assert_eq!(
        invoke(&event)["hookSpecificOutput"]["additionalContext"],
        "awb triage: keep (guard: owner/no-preamble)"
    );
    let rows = receipts(&state, "prompt-triage");
    assert_eq!(rows[0]["message_id"], id);
    assert_eq!(rows[0]["sender_thread_id"], sender);
    assert_eq!(rows[0]["action"], "drop-candidate");
    assert_eq!(rows[1]["action"], "keep");
    assert!(rows.iter().all(|row| row.get("prompt").is_none()));
}

fn worker_inbox_intake() {
    let fixture = Fixture::new();
    let state = fixture.state();
    fs::create_dir_all(&state).unwrap();
    let mut bundle = json!({
        "select": [],
        "base": {
            "tiers": {"sol": {"harness": "codex", "model": "gpt-6.2-sol"}},
            "ladder": [{"level": "L2", "tiers": ["sol"]}],
            "policy": {
                "chief_pm": {"environment": "fixture-env", "thread": "fixture-chief"},
                "inbox_intake": {"coordinator": {"environment": "fixture-env", "thread": "fixture-coordinator"}},
            },
        },
    });
    let mut rule = json!({
        "id": "chief-inbox", "action": "inbox.send", "decide": "deny",
        "when": {"intakeEnabled": true, "messageKind": ["status"]},
        "reason": "Use the configured routine status guidance.",
    });
    let save_rules = |bundle: &mut Value, rules: Value| {
        bundle["base"]["policy"]["rules"] = rules;
        fs::write(state.join("workers.json"), bundle.to_string()).unwrap();
    };
    let send = |thread, mode, message| {
        json!({
            "hook_event_name": "PreToolUse", "agent_id": "intake-smoke-worker",
            "tool_name": "mcp__t3_code__t3_thread_send",
            "tool_input": {"threadId": thread, "environmentId": "fixture-env", "mode": mode, "message": message},
        })
    };
    let status = "Fixture status.\n\n-- WB_MSG kind=status re=none";
    let queued = send("fixture-coordinator", "queue", status);
    save_rules(&mut bundle, json!([rule]));
    for harness in ["claude", "codex"] {
        assert_eq!(
            reply(fixture.invoke(harness, queued.clone())),
            json!({"hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "additionalContext": "Use the configured routine status guidance.",
            }})
        );
        let blocked = denied(
            harness,
            fixture.invoke(harness, send("fixture-coordinator", "steer", status)),
        );
        assert_eq!(
            blocked["hookSpecificOutput"]["permissionDecisionReason"],
            r#"Worker sends to a Manager must use mode: "queue" to preserve pending questions. Retry with mode: "queue"."#
        );
        assert!(blocked["hookSpecificOutput"].get("updatedInput").is_none());
        assert!(reply(fixture.invoke(
            harness,
            send("unrelated-thread", "queue", "Fixture message.")
        ))
        .is_null());

        let rows = receipts(&state, "denials");
        for (rule, group, outcome) in [
            ("chief-inbox", "default", "override"),
            ("worker-send-mode", "hard", "block"),
        ] {
            assert!(rows.iter().any(|row| row["harness"] == harness
                && row["rule"] == rule
                && row["group"] == group
                && row["outcome"] == outcome));
        }
    }

    rule["when"]["senderRole"] = json!("worker");
    save_rules(&mut bundle, json!([rule]));
    assert!(reply(fixture.invoke("codex", queued.clone())).is_null());
    rule["when"]["senderRole"] = json!(false);
    for rules in [json!([rule]), json!([])] {
        save_rules(&mut bundle, rules);
        let response = reply(fixture.invoke("codex", queued.clone()));
        assert_eq!(
            response["hookSpecificOutput"]["additionalContext"],
            "Record routine status, ETAs, progress, and acknowledgments in your Ostrom lane record."
        );
        assert!(response["hookSpecificOutput"].get("updatedInput").is_none());
    }
}

fn required_failover_receipt() {
    let fixture = Fixture::new();
    let state = fixture.state();
    fs::create_dir_all(&state).unwrap();
    fs::write(
        state.join("codex-managers.json"),
        br#"{"sessions":["fixture-manager"]}"#,
    )
    .unwrap();
    let policy = json!({
        "select": [],
        "base": {
            "tiers": {"sol": {"harness": "codex", "model": "gpt-6.2-sol"}},
            "ladder": [{"level": "L2", "tiers": ["sol"]}],
            "policy": {
                "chief_pm": {"environment": "fixture-env", "thread": "fixture-chief"},
                "inbox_intake": {"coordinator": {"environment": "fixture-env", "thread": "fixture-coordinator"}},
            },
            "routing": {"chief": {"allowed_senders": []}, "failover": {"audit": true}},
        },
    });
    fs::write(state.join("workers.json"), policy.to_string()).unwrap();
    let native_state = fixture.home.join(".t3/userdata");
    fs::create_dir_all(&native_state).unwrap();
    fs::write(native_state.join("environment-id"), "fixture-env\n").unwrap();
    let db = rusqlite::Connection::open(native_state.join("statev2.sqlite")).unwrap();
    db.execute_batch(
        "CREATE TABLE orchestration_v2_projection_threads (
            thread_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL
        );
        CREATE TABLE orchestration_v2_projection_provider_threads (
            thread_id TEXT NOT NULL, driver TEXT NOT NULL, owner_node_id TEXT, payload_json TEXT NOT NULL
        );",
    ).unwrap();
    db.execute(
        "INSERT INTO orchestration_v2_projection_threads VALUES (?1, ?2)",
        rusqlite::params![
            "fixture-caller",
            json!({
                "lineage": {"relationshipToParent": null},
                "projectId": "fixture-project", "providerInstanceId": "codex",
                "modelSelection": {"model": "gpt-6.2-sol"},
            })
            .to_string()
        ],
    )
    .unwrap();
    db.execute(
        "INSERT INTO orchestration_v2_projection_provider_threads VALUES (?1, 'codex', NULL, ?2)",
        rusqlite::params![
            "fixture-caller",
            json!({"nativeThreadRef": {"nativeId": "fixture-manager"}}).to_string()
        ],
    )
    .unwrap();
    drop(db);

    let event = json!({
        "hook_event_name": "PreToolUse", "session_id": "fixture-manager", "cwd": fixture.workspace,
        "tool_name": "mcp__t3_code__tool_call", "tool_input": {
            "name": "t3_thread_send", "arguments": {
                "environmentId": "fixture-env", "threadId": "fixture-chief", "mode": "queue",
                "message": "AWB Chief failover: synthetic-private-fixture\n\nFixture request.\n-- WB_MSG kind=decision-request re=none",
            },
        },
    });
    let mut refused = event.clone();
    refused["agent_id"] = json!("fixture-worker");
    refused["tool_input"]["arguments"]["mode"] = json!("steer");
    denied("codex", fixture.invoke("codex", refused));
    assert!(!receipts(&state, "denials")
        .iter()
        .any(|row| row["decision"] == "exception-used"));

    let response = reply(fixture.invoke("codex", event.clone()));
    assert_eq!(
        response["hookSpecificOutput"]["permissionDecision"],
        "allow"
    );
    assert_eq!(
        response["hookSpecificOutput"]["updatedInput"]["arguments"]["mode"],
        "queue"
    );
    let rules = receipts(&state, "denials");
    let required = rules
        .iter()
        .find(|row| row["decision"] == "exception-used")
        .unwrap();
    assert_eq!(required["rule"], "chief-routing-failover");
    assert_eq!(required["scope"], "host");
    assert_eq!(required["tool"], "mcp__t3_code__t3_thread_send");
    assert_eq!(required["t3_thread_id"], "fixture-caller");
    assert_eq!(required["t3_environment_id"], "fixture-env");
    assert_eq!(
        required["provenance"]["t3_thread_id"]["linkage_status"],
        "verified"
    );
    assert!(!required.to_string().contains("synthetic-private-fixture"));
    assert_eq!(
        required["invocation_id"],
        receipts(&state, "invocations")[1]["invocation_id"]
    );

    fs::rename(state.join("denials"), state.join("saved-denials")).unwrap();
    fs::write(state.join("denials"), b"blocked fixture").unwrap();
    let response = denied("codex", fixture.invoke("codex", event));
    assert_eq!(
        response["hookSpecificOutput"]["permissionDecisionReason"],
        "Could not record the Chief PM failover audit event. Send through the Coordinator.",
    );
    assert_eq!(receipts(&state, "invocations")[2]["outcome"], "block");
    assert_eq!(fs::read(state.join("denials")).unwrap(), b"blocked fixture");

    let db = rusqlite::Connection::open(native_state.join("statev2.sqlite")).unwrap();
    db.execute(
        "INSERT INTO orchestration_v2_projection_provider_threads VALUES (?1, 'codex', NULL, ?2)",
        rusqlite::params![
            "duplicate-caller",
            json!({"nativeThreadRef": {"nativeId": "fixture-manager"}}).to_string()
        ],
    )
    .unwrap();
    drop(db);
    let event = json!({"session_id": "fixture-manager", "tool_name": "Read", "tool_input": {"file_path": "fixture.txt"}});
    assert!(reply(fixture.invoke("codex", event)).is_null());
    let invocations = receipts(&state, "invocations");
    let ambiguous = invocations.last().unwrap();
    assert!(ambiguous["t3_thread_id"].is_null());
    assert!(ambiguous["t3_environment_id"].is_null());
    assert_eq!(
        ambiguous["provenance"]["t3_thread_id"]["linkage_status"],
        "ambiguous"
    );
}

#[cfg(unix)]
fn audit_file_permissions() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let fixture = Fixture::new();
    denied(
        "codex",
        fixture.invoke("codex", fixture.shell("codex", "awb trust")),
    );
    let directory = fixture.state().join("denials");
    let file = fs::read_dir(&directory)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    assert_eq!(
        fs::metadata(&directory).unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert_eq!(
        fs::metadata(&file).unwrap().permissions().mode() & 0o777,
        0o600
    );

    let target = fixture.home.join("unrelated");
    fs::write(&target, b"fixture unchanged").unwrap();
    fs::remove_file(&file).unwrap();
    symlink(&target, &file).unwrap();
    denied(
        "codex",
        fixture.invoke("codex", fixture.shell("codex", "awb trust")),
    );
    assert_eq!(fs::read(&target).unwrap(), b"fixture unchanged");
    assert_eq!(receipts(&fixture.state(), "invocations").len(), 2);
}

fn main() {
    let args: Vec<_> = env::args().skip(1).collect();
    if args.first().is_some_and(|arg| arg == "--fixture-hook") {
        process::exit(if env::var_os("AWB_FIXTURE_JOB").is_some() {
            hooks::run_with_job_admission(&args[1..], admit_fixture_job)
        } else {
            hooks::run(&args[1..])
        });
    }
    permission_and_audit();
    operator_errors_and_redaction();
    nested_calls();
    registered_job_admission();
    #[cfg(unix)]
    share_and_automation_admission();
    #[cfg(unix)]
    shell_automation_manager_schedule();
    edit_and_patch();
    selected_home_and_rewrite();
    non_pretool_and_malformed();
    claude_prompt_triage();
    worker_inbox_intake();
    required_failover_receipt();
    #[cfg(unix)]
    audit_file_permissions();
}
