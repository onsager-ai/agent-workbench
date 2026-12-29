use serde_json::{json, Value};
use std::{
    env, fs,
    io::Write,
    path::Path,
    process::{self, Command, Stdio},
};

#[test]
fn fixture_hook_entry() {
    if let Ok(home) = env::var("AWB_LIVE_RULES_TEST_HOME") {
        process::exit(hooks::run(&["codex".into(), "--home".into(), home]));
    }
}

fn invoke(home: &Path, event: Value) -> Value {
    let mut child = Command::new(env::current_exe().unwrap())
        .args(["--exact", "fixture_hook_entry", "--nocapture"])
        .current_dir(home)
        .env("AWB_LIVE_RULES_TEST_HOME", home)
        .env_remove("T3CODE_HOME")
        .env_remove("T3CODE_THREAD_ID")
        .env_remove("AWB_HOME")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(event.to_string().as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .find_map(|line| serde_json::from_str(&line[line.find('{')?..]).ok())
        .unwrap_or(Value::Null)
}

#[test]
fn wrapped_and_batched_writes_use_the_live_rule_gate() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().canonicalize().unwrap();
    let state = home.join(".local/state/agent-workbench");
    let t3 = home.join(".t3/userdata");
    fs::create_dir_all(&state).unwrap();
    fs::create_dir_all(&t3).unwrap();
    fs::write(t3.join("environment-id"), "fixture-env").unwrap();
    let rules = json!([
        {"id": "restricted-attachment", "action": "inbox.send", "decide": "deny",
            "when": {"recipientThread": "restricted", "recipientEnvironment": "fixture-env", "sendMode": "auto"},
            "reason": "private-rationale"},
        {"id": "retain-schedules", "action": "schedule.write", "decide": "ask",
            "when": {"scheduleOperation": "delete"}, "reason": "private-rationale"}
    ]);
    let save = |mode| {
        fs::write(
            state.join("workers.json"),
            json!({
                "select": [], "base": {
                    "tiers": {"sol": {"harness": "codex", "model": "fixture-model"}},
                    "ladder": [{"level": "L2", "tiers": ["sol"]}],
                    "policy": {"rule_mode": mode, "rules": rules}
                }
            })
            .to_string(),
        )
        .unwrap()
    };
    let attachments = json!({"threadId": "restricted", "message": "private-message",
        "attachments": [{"id":"upload", "type":"file", "name":"artifact.pdf",
            "mimeType":"application/pdf", "sizeBytes":12}]});
    let wrapped = json!({"cwd": home, "hook_event_name": "PreToolUse",
    "tool_name": "mcp__t3_code_direct__tool_call", "tool_input": {
        "name": "t3_thread_send_attachments", "arguments": attachments
    }});
    let batch = json!({"cwd": home, "hook_event_name": "PreToolUse",
    "tool_name": "multi_tool_use.parallel", "tool_input": {"tool_uses": [
        {"recipient_name":"functions.mcp__t3-code__t3_thread_send_attachments",
            "parameters":{"threadId":"unrestricted", "attachments": attachments["attachments"]}},
        {"recipient_name":"functions.mcp__t3_code__delete_scheduled_task",
            "parameters":{"scheduledTaskId":"task"}}
    ]}});

    save("preview");
    assert!(invoke(&home, wrapped.clone()).is_null());
    assert!(invoke(&home, batch.clone()).is_null());

    save("enforce");
    for (event, id) in [
        (wrapped, "restricted-attachment"),
        (batch, "retain-schedules"),
    ] {
        let result = invoke(&home, event);
        let output = &result["hookSpecificOutput"];
        assert_eq!(output["permissionDecision"], "deny", "{result}");
        assert!(output["permissionDecisionReason"]
            .as_str()
            .unwrap()
            .contains(id));
        assert!(output.get("updatedInput").is_none());
        assert!(!result.to_string().contains("private-"));
    }
}
