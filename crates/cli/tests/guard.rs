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
    can: [{ action: write, resource: pages }]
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
            reply["decision"] == "deny"
                || reply["hookSpecificOutput"]["permissionDecision"] == "deny"
        };
        assert!(!write("docs/page.md"), "{harness}");
        assert!(!root.join("docs/page.md").exists());
        assert!(write("docs/private/draft.md"), "{harness}");
        assert!(write("README.md"), "{harness}");
        fs::write(&local, "agents: {writer: {}}").unwrap();
        assert!(write("docs/page.md"), "changed layer on {harness}");
        fs::remove_file(&local).unwrap();
        assert!(write("docs/page.md"), "missing layer on {harness}");
    }
}
