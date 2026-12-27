#![cfg(unix)]

use serde_json::{json, Value};
use std::fs;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

fn run_hook(command: &str, cwd: &Path, event: Value) -> Value {
    let mut child = Command::new("sh")
        .args(["-c", command])
        .current_dir(cwd)
        .env_clear()
        .env("HOME", cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(event.to_string().as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    if output.stdout.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&output.stdout).unwrap()
    }
}

#[test]
fn explicit_home_follows_the_registration_and_global_hook_flag() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let selected = root.join("operator's home");
    fs::create_dir_all(&selected).unwrap();
    let policy = root.join("rules.yml");
    fs::write(&policy, "agents: {writer: {}}").unwrap();
    let generated = Command::new(env!("CARGO_BIN_EXE_awb"))
        .args(["policy", "--home"])
        .arg(&selected)
        .args(["guard", "claude", "writer"])
        .args([&root, &policy])
        .output()
        .unwrap();
    assert!(generated.status.success());
    let config: Value = serde_json::from_slice(&generated.stdout).unwrap();
    let command = config["hooks"]["PreToolUse"][0]["hooks"][0]["command"]
        .as_str()
        .unwrap();
    let event = json!({"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"file_path":"README","content":"test"}});
    let reply = run_hook(command, &root, event.clone());
    assert_eq!(reply["hookSpecificOutput"]["permissionDecision"], "deny");
    let logs = selected.join(".local/state/agent-workbench/invocations");
    let path = fs::read_dir(&logs).unwrap().next().unwrap().unwrap().path();
    let log = fs::read_to_string(&path).unwrap();
    let row: Value = serde_json::from_str(log.lines().next().unwrap()).unwrap();
    assert!(row["guard_revision"]
        .as_str()
        .unwrap()
        .starts_with("sha256:"));
    assert_eq!(
        row["provenance"]["guard_revision"]["linkage_status"],
        "ambient_hint"
    );
    let global = command
        .replace("'hook' 'claude' '--home'", "'--home'")
        .replace("'--guard'", "'hook' 'claude' '--guard'");
    assert_ne!(command, global);
    assert_eq!(run_hook(&global, &root, event), reply);
    assert!(!root.join(".local/state/agent-workbench").exists());
}

#[cfg(target_os = "linux")]
#[test]
fn run_pin_survives_registration_and_is_rechecked_by_the_hook() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let home = root.join("operator's home");
    let t3 = home.join(".t3/userdata");
    fs::create_dir_all(&t3).unwrap();
    let policy = root.join("rules.yml");
    fs::write(
        &policy,
        r#"
resources:
  pages: { type: filesystem.file, root: $task.workspace, path: 'docs/**' }
agents:
  writer:
    run: { via: t3, instance: custom-claude, harness: claude, model: worker-model }
    can: [{ action: read, resource: pages }]
"#,
    )
    .unwrap();
    fs::create_dir(root.join("docs")).unwrap();
    fs::write(root.join("docs/page.md"), "content").unwrap();
    let pin = "run:thread:worker%3Achild:ordinal:1";
    let generate = |pin: &str, harness: &str| {
        Command::new(env!("CARGO_BIN_EXE_awb"))
            .args(["policy", "--home"])
            .arg(&home)
            .args(["guard", "--t3-run", pin, harness, "writer"])
            .args([&root, &policy])
            .output()
            .unwrap()
    };
    assert!(!generate(pin, "codex").status.success());
    assert!(!generate(pin, "antigravity").status.success());
    assert!(!generate("", "claude").status.success());
    let generated = generate(pin, "claude");
    assert!(
        generated.status.success(),
        "{}",
        String::from_utf8_lossy(&generated.stderr)
    );
    let config: Value = serde_json::from_slice(&generated.stdout).unwrap();
    let command = config["hooks"]["PreToolUse"][0]["hooks"][0]["command"]
        .as_str()
        .unwrap();
    assert!(command.contains(&format!("'--t3-run' '{pin}' '--guard'")));
    let event = json!({
        "hook_event_name": "PreToolUse", "tool_name": "Read", "session_id": "native",
        "tool_input": {"file_path": "docs/page.md"},
    });
    let check = |event: Value| run_hook(command, &root, event)["hookSpecificOutput"].clone();
    assert_eq!(check(event.clone())["permissionDecision"], "deny");

    let db = rusqlite::Connection::open(t3.join("statev2.sqlite")).unwrap();
    db.execute_batch(
        r#"
        CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, payload_json TEXT);
        CREATE TABLE orchestration_v2_projection_provider_threads
            (thread_id TEXT, driver TEXT, owner_node_id TEXT, payload_json TEXT);
        CREATE TABLE orchestration_v2_projection_runs
            (run_id TEXT PRIMARY KEY, thread_id TEXT, status TEXT, payload_json TEXT);
        INSERT INTO orchestration_v2_projection_threads VALUES
            ('parent', '{"projectId":"project"}'),
            ('worker', '{"projectId":"project","providerInstanceId":"custom-claude",
                "modelSelection":{"model":"worker-model"},
                "lineage":{"relationshipToParent":"subagent","parentThreadId":"parent"}}');
        INSERT INTO orchestration_v2_projection_provider_threads VALUES
            ('worker','claudeAgent',NULL,'{"id":"provider-thread","providerInstanceId":"custom-claude",
                "nativeThreadRef":{"nativeId":"native","driver":"claudeAgent","strength":"strong"}}');
        "#,
    )
    .unwrap();
    db.execute(
        "INSERT INTO orchestration_v2_projection_runs VALUES (?1, 'worker', 'running', ?2)",
        rusqlite::params![
            pin,
            json!({
                "providerThreadId": "provider-thread", "providerInstanceId": "custom-claude",
                "modelSelection": {"instanceId": "custom-claude", "model": "worker-model"},
            })
            .to_string()
        ],
    )
    .unwrap();
    assert_ne!(check(event.clone())["permissionDecision"], "deny");
    let mut outside = event.clone();
    outside["tool_input"]["file_path"] = json!("rules.yml");
    assert_eq!(check(outside)["permissionDecision"], "deny");
    db.execute(
        "UPDATE orchestration_v2_projection_runs SET status = 'completed'",
        [],
    )
    .unwrap();
    let reply = check(event);
    assert_eq!(reply["permissionDecision"], "deny");
    assert!(reply["permissionDecisionReason"]
        .as_str()
        .unwrap()
        .contains("live T3 Worker run"));
}

#[test]
fn generated_registration_pins_real_hook_scope_role_and_layers() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp
        .path()
        .canonicalize()
        .unwrap()
        .join("writer's checkout");
    fs::create_dir_all(root.join("docs/private")).unwrap();
    let policy = temp.path().join("team's rules.yml");
    let local = temp.path().join("local.yml");
    fs::write(
        &policy,
        r#"
resources:
  pages: { type: filesystem.file, root: $task.workspace, path: 'docs/**' }
  drafts: { type: filesystem.file, root: $task.workspace, path: 'docs/private/**' }
agents:
  writer:
    can: [{ action: write, resource: pages }, { action: read, resource: pages }]
  manager: {}
"#,
    )
    .unwrap();
    let restriction = "agents: {writer: {deny: [{action: write, resource: drafts}]}}";
    for harness in ["claude", "codex", "antigravity"] {
        fs::write(&local, restriction).unwrap();
        let generated = Command::new(env!("CARGO_BIN_EXE_awb"))
            .args(["policy", "guard", harness, "writer"])
            .args([&root, &policy, &local])
            .output()
            .unwrap();
        assert!(
            generated.status.success(),
            "{}",
            String::from_utf8_lossy(&generated.stderr)
        );
        let config: Value = serde_json::from_slice(&generated.stdout).unwrap();
        let hooks = config.get("hooks").unwrap_or(&config);
        let command = hooks["PreToolUse"][0]["hooks"][0]["command"]
            .as_str()
            .unwrap();
        let write = |path: &str| {
            let mut event = match harness {
                "claude" => {
                    json!({"tool_name":"Write", "tool_input":{"file_path":path,"content":"Hello"}})
                }
                "codex" => {
                    json!({"tool_name":"apply_patch", "tool_input":{"command":format!("*** Begin Patch\n*** Add File: {path}\n+Hello\n*** End Patch")}})
                }
                _ => {
                    json!({"toolCall":{"name":"write_to_file","args":{"TargetFile":path,"CodeContent":"Hello"}}})
                }
            };
            event["hook_event_name"] = json!("PreToolUse");
            event["cwd"] = json!(root);
            event["role"] = json!("manager");
            let reply = run_hook(command, &root, event);
            if harness == "antigravity" {
                // No enrolled writer identity exists in this isolated home.
                // A guard role must never override the native read-only check.
                assert!(
                    reply["reason"].as_str().unwrap().contains("Read-only"),
                    "{reply}"
                );
            }
            reply["decision"] == "deny"
                || reply["hookSpecificOutput"]["permissionDecision"] == "deny"
        };
        assert_eq!(write("docs/page.md"), harness == "antigravity", "{harness}");
        assert!(!root.join("docs/page.md").exists());
        assert!(write("docs/private/draft.md"), "{harness}");
        assert!(write("README.md"), "{harness}");
        if harness == "claude" {
            fs::write(root.join("docs/read.md"), "visible").unwrap();
            fs::write(root.join("README.md"), "outside").unwrap();
            let denied = |event| {
                run_hook(command, &root, event)["hookSpecificOutput"]["permissionDecision"]
                    == "deny"
            };
            let read = |path: &str| json!({"hook_event_name":"PreToolUse", "tool_name":"Read", "tool_input":{"file_path":path}});
            assert!(!denied(read("docs/read.md")));
            assert!(denied(read("README.md")));
            let mut redirected = read("docs/read.md");
            redirected["cwd"] = json!(temp.path());
            assert!(denied(redirected));
            assert!(denied(json!({})));
            assert!(denied(
                json!({"hook_event_name":"PreToolUse", "tool_name":"Bash", "tool_input":{"command":"pwd"}})
            ));
            assert!(denied(json!({
                "hook_event_name":"PreToolUse", "tool_name":"multi_tool_use.parallel",
                "tool_input":{"tool_uses":[
                    {"recipient_name":"functions.Write","parameters":{"file_path":"docs/page.md","content":"ok"}},
                    {"recipient_name":"functions.Write","parameters":{"file_path":"docs/private/draft.md","content":"no"}}
                ]}
            })));
        }
        fs::write(&local, "agents: {writer: {}}").unwrap();
        assert!(write("docs/page.md"), "changed layer on {harness}");
        fs::remove_file(&local).unwrap();
        assert!(write("docs/page.md"), "missing layer on {harness}");
    }
}
