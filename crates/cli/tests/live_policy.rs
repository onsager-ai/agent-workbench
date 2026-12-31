#![cfg(unix)]

use serde_json::{json, Value};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
};

const REPOSITORY_POLICY: &str = r#"version: 3
policy:
  thread_limits: {read_limit: 2}
  rules:
    - {id: fixture-repository-schedule, decide: deny}
    - id: fixture-repository-recipient
      action: inbox.send
      when: {recipientThread: fixture-repository}
      decide: deny
      reason: fixture-private-repository-text
"#;

const UNAVAILABLE: &str = "Could not verify enforced configured policy.";
const SEND: &str = "mcp__t3_code_direct__t3_thread_send";
const DELETE: &str = "mcp__t3_code_direct__delete_scheduled_task";
const READ: &str = "mcp__t3_code_direct__t3_thread_read";

struct Fixture {
    _temp: tempfile::TempDir,
    home: PathBuf,
    checkout: PathBuf,
    elsewhere: PathBuf,
}

impl Fixture {
    fn new(mode: Option<&str>) -> Self {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let fixture = Self {
            _temp: temp,
            home: root.join("home"),
            checkout: root.join("checkout"),
            elsewhere: root.join("outside"),
        };
        for dir in [&fixture.home, &fixture.checkout, &fixture.elsewhere] {
            fs::create_dir(dir).unwrap();
        }
        successful(
            Command::new("git")
                .env_clear()
                .env("HOME", &fixture.home)
                .current_dir(&fixture.checkout)
                .args(["init", "--quiet"])
                .output()
                .unwrap(),
        );
        fixture.install("setup", mode);
        fixture
    }

    fn awb(&self) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_awb"));
        command
            .env_clear()
            .env("HOME", &self.home)
            .current_dir(&self.checkout);
        command
    }

    fn install(&self, command: &str, mode: Option<&str>) {
        let mode = mode.map_or_else(String::new, |mode| format!("  rule_mode: {mode}\n"));
        let checkout = serde_json::to_string(&self.checkout).unwrap();
        write(
            &self.home.join(".awb/config.yml"),
            format!(
                r#"version: 3
select: [{{path: {checkout}, profile: fixture-checkout}}]
profiles:
  fixture-checkout:
    policy: {{thread_limits: {{read_limit: 5}}}}
policy:
{mode}  rules:
    - id: fixture-personal-recipient
      action: inbox.send
      when: {{recipientThread: fixture-personal}}
      decide: deny
      reason: fixture-private-personal-text
    - id: fixture-repository-schedule
      action: schedule.write
      when: {{scheduleOperation: [create, delete]}}
      decide: allow
      reason: fixture-user-schedule
"#
            ),
        );
        successful(self.awb().arg(command).output().unwrap());
    }

    fn compiled(&self) -> PathBuf {
        self.home.join(".local/state/agent-workbench/workers.json")
    }

    fn repo_policy(&self, contents: &str) {
        write(&self.checkout.join(".awb/config.yml"), contents);
    }

    fn hook(&self, tool: &str, input: Value) -> Value {
        let registration: Value =
            serde_json::from_slice(&fs::read(self.home.join(".codex/hooks.json")).unwrap())
                .unwrap();
        let command = registration["hooks"]["PreToolUse"][0]["hooks"][0]["command"]
            .as_str()
            .unwrap();
        let mut command_line = Command::new("sh");
        command_line.args(["-c", command]);
        self.hook_event(
            command_line,
            json!({
                "hook_event_name": "PreToolUse",
                "cwd": self.checkout,
                "tool_name": tool,
                "tool_input": input,
            }),
        )["hookSpecificOutput"]
            .clone()
    }

    fn antigravity_hook(&self, tool: &str, args: Value) -> Value {
        let mut command = self.awb();
        command.args(["hook", "antigravity"]);
        self.hook_event(
            command,
            json!({"cwd": self.checkout, "toolCall": {"name": tool, "args": args}}),
        )
    }

    fn hook_event(&self, mut command: Command, event: Value) -> Value {
        let mut child = command
            .current_dir(&self.elsewhere)
            .env_clear()
            .env("HOME", &self.home)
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
        let output = successful(child.wait_with_output().unwrap());
        if output.is_empty() {
            Value::Null
        } else {
            serde_json::from_str(&output).unwrap()
        }
    }

    fn send(&self, thread: &str) -> Value {
        self.hook(
            SEND,
            json!({"threadId": thread, "environmentId": "fixture-environment",
                "message": "Fixture message", "mode": "queue", "workdir": self.elsewhere}),
        )
    }

    fn delete(&self) -> Value {
        self.hook(DELETE, json!({"scheduledTaskId": "fixture-task"}))
    }

    fn create_schedule(&self) -> Value {
        self.hook(
            "mcp__t3_code_direct__schedule_task",
            json!({"prompt": "Fixture", "schedule": {"type": "interval", "everyMs": 60_000}}),
        )
    }

    fn read(&self, limit: u32) -> Value {
        self.hook(READ, json!({"limit": limit, "workdir": self.elsewhere}))
    }

    fn dry_run(&self, action: &str, facts: Value) -> String {
        successful(
            self.awb()
                .args(["rules", "test", "--action", action, "--repo"])
                .arg(&self.checkout)
                .args(["--show-origin", "--facts", &facts.to_string()])
                .output()
                .unwrap(),
        )
    }
}

fn write(file: &Path, contents: impl AsRef<[u8]>) {
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(file, contents).unwrap();
}

fn successful(output: Output) -> String {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

#[track_caller]
fn allowed(reply: &Value) {
    assert_ne!(reply["permissionDecision"], "deny", "{reply}");
}

#[track_caller]
fn denied(reply: &Value) -> &str {
    assert_eq!(reply["permissionDecision"], "deny", "{reply}");
    assert!(reply.get("updatedInput").is_none(), "{reply}");
    reply["permissionDecisionReason"].as_str().unwrap()
}

fn send_facts(recipient: &str) -> Value {
    json!({"recipientThread": recipient, "intakeEnabled": false})
}

#[test]
fn installed_policy_composes_user_rules_and_checkout_restrictions_in_memory() {
    let fixture = Fixture::new(Some("enforce"));
    let compiled = fs::read(fixture.compiled()).unwrap();
    let document: Value = serde_json::from_slice(&compiled).unwrap();
    assert_eq!(document["base"]["policy"]["rule_mode"], "enforce");
    assert_eq!(
        document["profiles"]["fixture-checkout"]["policy"]["rules"],
        document["base"]["policy"]["rules"]
    );

    let personal = fixture.dry_run("inbox.send", send_facts("fixture-personal"));
    assert!(
        personal.contains("Decision: deny\nEffect: deny"),
        "{personal}"
    );
    assert!(
        personal.contains("Rule: fixture-personal-recipient"),
        "{personal}"
    );
    let reply = fixture.send("fixture-personal");
    let reason = denied(&reply);
    assert!(reason.contains("fixture-personal-recipient"), "{reply}");
    assert!(!reason.contains("fixture-private-personal-text"), "{reply}");
    allowed(&fixture.send("fixture-repository"));
    allowed(&fixture.delete());
    let hard = fixture.create_schedule();
    assert!(
        denied(&hard).contains(policy::builtins::WORKER_AUTOMATION_REASON),
        "{hard}"
    );
    let schedule = fixture.dry_run("schedule.write", json!({"scheduleOperation": "delete"}));
    assert!(
        schedule.contains("Decision: allow\nEffect: keep-guard"),
        "{schedule}"
    );
    assert!(fixture.read(3)["additionalContext"].is_null());
    assert!(fixture.read(6)["additionalContext"].is_string());

    fixture.repo_policy(REPOSITORY_POLICY);
    let repository = fixture.dry_run("inbox.send", send_facts("fixture-repository"));
    assert!(
        repository.contains("Decision: deny\nEffect: deny"),
        "{repository}"
    );
    assert!(
        repository.contains("Rule: fixture-repository-recipient"),
        "{repository}"
    );
    assert!(repository.contains("Origin: repository "), "{repository}");
    let reply = fixture.send("fixture-repository");
    let reason = denied(&reply);
    assert!(reason.contains("inbox.send"), "{reply}");
    assert!(
        !reason.contains("fixture-private-repository-text"),
        "{reply}"
    );
    assert!(!reason.contains("fixture-repository-recipient"), "{reply}");
    allowed(&fixture.send("fixture-other"));

    let schedule = fixture.dry_run("schedule.write", json!({"scheduleOperation": "delete"}));
    assert!(
        schedule.contains("Decision: deny\nEffect: deny"),
        "{schedule}"
    );
    assert!(
        schedule.contains("Rule: fixture-repository-schedule"),
        "{schedule}"
    );
    assert!(schedule.contains("Origin: repository "), "{schedule}");
    assert!(denied(&fixture.delete()).contains("fixture-repository-schedule"));
    assert!(fixture.read(2)["additionalContext"].is_null());
    assert!(fixture.read(3)["additionalContext"]
        .as_str()
        .unwrap()
        .contains("configured thread observation bound"));
    assert_eq!(fs::read(fixture.compiled()).unwrap(), compiled);
}

#[test]
fn repository_rules_reach_native_tools_and_tightened_approval_requirements() {
    let fixture = Fixture::new(Some("enforce"));
    let shell = || {
        fixture.hook(
            "exec_command",
            json!({"cmd": "pwd", "workdir": fixture.elsewhere}),
        )
    };
    allowed(&shell());
    fixture.repo_policy(
        r#"version: 3
policy:
  rules:
    - {id: fixture-repository-schedule, decide: ask}
    - id: restrict-shell
      action: agent.tool.invoke
      when: {harness: codex, toolFamily: shell}
      decide: deny
      reason: local-only
"#,
    );
    assert!(denied(&shell()).contains("agent.tool.invoke"));
    assert!(denied(&fixture.delete()).contains("approval is required"));
    allowed(&fixture.send("fixture-other"));
}

#[test]
fn requested_workdir_can_add_restrictions_but_cannot_remove_checkout_restrictions() {
    let fixture = Fixture::new(Some("enforce"));
    fs::create_dir(fixture.elsewhere.join(".git")).unwrap();
    let shell = || {
        fixture.hook(
            "exec_command",
            json!({"cmd":"pwd","workdir":fixture.elsewhere}),
        )
    };
    let local = |tool: &str| {
        format!("version: 3\npolicy:\n  rules:\n    - id: local-only\n      action: agent.tool.invoke\n      when: {{tool: {tool}}}\n      decide: deny\n      reason: local fixture\n")
    };
    let other = fixture.elsewhere.join(".awb/config.yml");
    fixture.repo_policy(&local("Bash"));
    write(&other, local("exec_command"));
    assert!(denied(&shell()).contains("agent.tool.invoke"));
    allowed(&fixture.hook("exec_command", json!({"cmd":"pwd"})));
    fixture.repo_policy(&local("exec_command"));
    write(&other, local("Bash"));
    assert!(denied(&shell()).contains("agent.tool.invoke"));
    write(&other, "policy: [");
    assert!(denied(&shell()).contains(UNAVAILABLE));
}

#[test]
fn prospective_file_workdir_applies_the_target_worktree_policy() {
    let fixture = Fixture::new(Some("enforce"));
    fs::create_dir(fixture.elsewhere.join(".git")).unwrap();
    let missing = fixture.elsewhere.join("new");
    let workdir = missing.join("nested");
    let outside = fixture.elsewhere.with_file_name("unversioned");
    // An unbound Antigravity caller is read-only even before local rules apply.
    let restricted = fixture.antigravity_hook(
        "write_file",
        json!({"Path": "notes.txt", "Content": "Fixture text", "Cwd": workdir}),
    );
    assert_eq!(restricted["decision"], "deny", "{restricted}");
    assert_eq!(
        restricted["reason"],
        "Read-only Workers cannot change files or state."
    );

    // Use a native Claude Worker so that the repository rule decides this edit.
    let invoke = |workdir: &Path| {
        let mut command = fixture.awb();
        command.args(["hook", "claude"]);
        fixture.hook_event(
            command,
            json!({"hook_event_name": "PreToolUse", "cwd": fixture.checkout,
                "agent_id": "fixture-writer", "tool_name": "Write",
                "tool_input": {"file_path": "notes.txt", "content": "Fixture text", "workdir": workdir}}),
        )["hookSpecificOutput"]
            .clone()
    };

    allowed(&invoke(&workdir));
    write(
        &fixture.elsewhere.join(".awb/config.yml"),
        r#"version: 3
policy:
  rules:
    - id: local-file-write
      action: agent.tool.invoke
      when: {harness: claude, toolFamily: file, tool: Write}
      decide: deny
      reason: local fixture
"#,
    );
    for dir in [&fixture.elsewhere, &workdir] {
        assert!(denied(&invoke(dir)).contains("agent.tool.invoke"));
    }
    allowed(&invoke(&fixture.checkout));
    allowed(&invoke(&outside));
    assert!(!missing.exists());
    assert!(!outside.exists());
}

#[test]
fn explicit_workers_home_is_excluded_from_live_repository_policy() {
    let fixture = Fixture::new(Some("enforce"));
    let workers_home = &fixture.elsewhere;
    successful(
        Command::new("git")
            .env_clear()
            .env("HOME", workers_home)
            .current_dir(workers_home)
            .args(["init", "--quiet"])
            .output()
            .unwrap(),
    );
    let workers = workers_home.join(".local/state/agent-workbench/workers.json");
    write(&workers, fs::read(fixture.compiled()).unwrap());
    let personal = workers_home.join(".awb/config.yml");
    write(
        &personal,
        fs::read(fixture.home.join(".awb/config.yml")).unwrap(),
    );
    let repository = fixture.checkout.join(".awb/config.yml");
    fs::create_dir_all(repository.parent().unwrap()).unwrap();
    fs::hard_link(&personal, &repository).unwrap();

    let hook = |cwd: &Path, tool: &str, input: Value| {
        let mut command = fixture.awb();
        command.args(["hook", "codex", "--workers"]).arg(&workers);
        fixture.hook_event(
            command,
            json!({"hook_event_name": "PreToolUse", "cwd": cwd,
                "tool_name": tool, "tool_input": input}),
        )["hookSpecificOutput"]
            .clone()
    };
    let personal_denial = hook(
        workers_home,
        SEND,
        json!({"threadId": "fixture-personal", "environmentId": "fixture-environment",
            "message": "Fixture message", "mode": "queue"}),
    );
    assert!(denied(&personal_denial).contains("fixture-personal-recipient"));

    let shell = |cwd: &Path, workdir: &Path| {
        hook(
            cwd,
            "exec_command",
            json!({"cmd": "pwd", "workdir": workdir}),
        )
    };
    let locations = [
        (workers_home, &fixture.checkout),
        (&fixture.checkout, workers_home),
    ];
    for (cwd, workdir) in locations {
        allowed(&shell(cwd, workdir));
    }

    fs::remove_file(repository).unwrap();
    fixture.repo_policy(
        "version: 3\npolicy:\n  rules:\n    - id: local-shell\n      action: agent.tool.invoke\n      when: {tool: exec_command}\n      decide: deny\n      reason: local fixture\n",
    );
    for (cwd, workdir) in locations {
        assert!(denied(&shell(cwd, workdir)).contains("agent.tool.invoke"));
    }
}

#[test]
fn t3_aliases_reach_the_same_live_policy_through_all_envelopes() {
    let fixture = Fixture::new(Some("enforce"));
    fixture.repo_policy(
        r#"version: 3
policy:
  rules:
    - id: fixture-t3-observation
      action: agent.tool.invoke
      when: {tool: t3_environment_links}
      decide: deny
      reason: restrict environment discovery
"#,
    );
    let args = json!({"workdir": fixture.elsewhere, "Cwd": fixture.elsewhere});
    for server in [
        "t3-code",
        "t3_code",
        "t3-code-direct",
        "t3-code_direct",
        "t3_code_direct",
    ] {
        let direct = format!("mcp__{server}__t3_environment_links");
        let wrapper = format!("mcp__{server}__tool_call");
        let wrapped = json!({"name": "t3_environment_links", "arguments": args,
            "workdir": fixture.elsewhere});
        let nested = fixture.hook(
            "multi_tool_use.parallel",
            json!({"tool_uses": [{"recipient_name": wrapper, "parameters": wrapped}],
                "Cwd": fixture.elsewhere}),
        );
        for reply in [
            fixture.hook(&direct, args.clone()),
            fixture.hook(&wrapper, wrapped.clone()),
            nested,
        ] {
            assert!(
                denied(&reply).contains("agent.tool.invoke"),
                "{server}: {reply}"
            );
        }
        for (tool, arguments) in [
            ("t3_environment_links", args.clone()),
            ("tool_call", wrapped),
        ] {
            let reply = fixture.antigravity_hook(
                "call_mcp_tool",
                json!({"ServerName": server, "ToolName": tool, "Arguments": arguments}),
            );
            assert_eq!(reply["decision"], "deny", "{server}: {reply}");
            assert!(
                reply["reason"]
                    .as_str()
                    .unwrap()
                    .contains("agent.tool.invoke"),
                "{server}: {reply}"
            );
        }
        for tool in ["t3_environment_links", "tool_call"] {
            let malformed = fixture.antigravity_hook(
                "call_mcp_tool",
                json!({"ServerName": server, "ToolName": tool, "Arguments": "fixture-malformed"}),
            );
            assert_eq!(malformed["decision"], "deny", "{server}: {malformed}");
            assert_eq!(
                malformed["reason"],
                "Could not verify this protected action."
            );
        }
    }
    let foreign = fixture.antigravity_hook(
        "call_mcp_tool",
        json!({"ServerName": "foreign-mcp", "ToolName": "t3_environment_links", "Arguments": args}),
    );
    assert_eq!(foreign["decision"], "allow", "{foreign}");
}

#[test]
fn preview_and_absent_modes_keep_the_installed_hook_defaults() {
    let fixture = Fixture::new(Some("preview"));
    fixture.repo_policy(REPOSITORY_POLICY);
    let dry_run = fixture.dry_run("inbox.send", send_facts("fixture-repository"));
    assert!(
        dry_run.contains("Decision: deny\nEffect: deny"),
        "{dry_run}"
    );
    for mode in [Some("preview"), None] {
        if mode.is_none() {
            fixture.install("install", mode);
        }
        let document: Value =
            serde_json::from_slice(&fs::read(fixture.compiled()).unwrap()).unwrap();
        assert_eq!(
            document["base"]["policy"].get("rule_mode"),
            mode.map(Value::from).as_ref()
        );
        allowed(&fixture.send("fixture-personal"));
        allowed(&fixture.send("fixture-repository"));
        allowed(&fixture.delete());
        assert!(fixture.read(3)["additionalContext"].is_null());
        let hard = fixture.create_schedule();
        assert!(
            denied(&hard).contains(policy::builtins::WORKER_AUTOMATION_REASON),
            "{hard}"
        );
    }

    let path = fixture.compiled();
    let mut legacy: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    // 0.6.0 kept the shipped policy but omitted user rules from the bundle.
    let rules = legacy["base"]["policy"]["rules"].as_array_mut().unwrap();
    rules.retain(|rule| rule["id"] == "chief-inbox");
    assert_eq!(rules.len(), 1);
    legacy["profiles"]["fixture-checkout"]["policy"]["rules"] =
        legacy["base"]["policy"]["rules"].clone();
    write(&path, legacy.to_string());
    allowed(&fixture.send("fixture-personal"));
    allowed(&fixture.delete());
}

#[test]
fn malformed_live_inputs_fail_closed_without_exposing_their_contents() {
    let fixture = Fixture::new(Some("enforce"));
    let expect_invalid = || {
        let reply = fixture.send("fixture-other");
        let reason = denied(&reply);
        assert!(reason.contains(UNAVAILABLE), "{reply}");
        assert!(!reason.contains("fixture-private-invalid"), "{reply}");
        assert!(denied(&fixture.delete()).contains(UNAVAILABLE));
    };
    for contents in [
        "version: 3\npolicy: [fixture-private-invalid",
        "version: 3\npolicy: {thread_limits: {read_limit: 6}}\n",
    ] {
        fixture.repo_policy(contents);
        expect_invalid();
    }
    fs::remove_file(fixture.checkout.join(".awb/config.yml")).unwrap();

    let path = fixture.compiled();
    let original: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    // A missing base policy loses the enforcement setting even if the
    // selected profile is intact. It cannot be treated as preview.
    let mut corrupted = original.clone();
    corrupted["base"].as_object_mut().unwrap().remove("policy");
    write(&path, corrupted.to_string());
    expect_invalid();

    let mut corrupted = original.clone();
    corrupted["base"]["policy"]["rule_mode"] = json!("fixture-private-invalid");
    write(&path, corrupted.to_string());
    expect_invalid();

    let mut corrupted = original.clone();
    corrupted["base"]["policy"] = json!("fixture-private-invalid");
    write(&path, corrupted.to_string());
    expect_invalid();

    let mut corrupted = original.clone();
    corrupted["profiles"]["fixture-checkout"]["policy"]["rules"] = json!("fixture-private-invalid");
    write(&path, corrupted.to_string());
    expect_invalid();

    let mut corrupted = original;
    corrupted["profiles"]["fixture-checkout"] = Value::Null;
    write(&path, corrupted.to_string());
    expect_invalid();

    write(&path, "{fixture-private-invalid");
    expect_invalid();
}
