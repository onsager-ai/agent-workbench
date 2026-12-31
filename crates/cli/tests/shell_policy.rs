use serde_json::{json, Value};
use std::{
    fs,
    io::Write,
    path::Path,
    process::{Command, Stdio},
};

fn write(path: &Path, contents: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, contents).unwrap();
}

fn base_config(path: &Path) -> String {
    format!("policy:\n  agent_policy: {}\n", json!(path))
}

fn shell_hook(home: &Path, workers: &Path, command: &str) -> Value {
    let event = json!({
        "hook_event_name": "PreToolUse", "cwd": home,
        "tool_name": "exec_command", "tool_input": {"command": command, "shell": "sh"},
    });
    let mut hook = Command::new(env!("CARGO_BIN_EXE_awb"));
    hook.args(["hook", "codex", "--home"])
        .arg(home)
        .arg("--workers")
        .arg(workers)
        .current_dir(home)
        .env_remove("CODEX_HOME")
        .env_remove("T3CODE_HOME")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped());
    let mut child = hook.spawn().unwrap();
    write!(child.stdin.take().unwrap(), "{event}").unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    if output.stdout.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&output.stdout).unwrap()
    }
}

#[test]
fn explicit_compiled_policy_controls_the_ordinary_shell_advisory() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().canonicalize().unwrap();
    let input = home.join(".awb/agents.yml");
    let config = home.join(".awb/config.yml");
    let workers = home.join("workers.json");
    let draft = "rules: {github-polling: off}
resources:
  private-source: {type: filesystem.file, root: '$task.workspace', path: 'src/**'}
agents:
  private-role:
    owns: private responsibility
    can: [{action: write, resource: private-source}]
";
    write(&input, draft);

    let warning = |command| {
        shell_hook(&home, &workers, command)["hookSpecificOutput"]["additionalContext"]
            .as_str()
            .is_some_and(|text| text.contains("waits on GitHub"))
    };
    let refresh = || {
        let bytes = install::settings::bundle(&home).unwrap();
        fs::write(&workers, &bytes).unwrap();
        serde_json::from_slice::<Value>(&bytes).unwrap()
    };
    let default = refresh();
    assert!(default["base"]["policy"].get("agent_policy").is_none());
    assert!(warning("gh pr checks 1 --watch"));

    write(&config, &base_config(&input));
    let off = refresh();
    let (layer, restrictions) = policy::load_layers(&input, &[]).unwrap();
    let revision = policy::LayeredPolicy::new(layer, restrictions)
        .unwrap()
        .digest()
        .unwrap();
    assert_eq!(
        off["base"]["policy"]["agent_policy"],
        json!({"github-polling": "off", "revision": revision})
    );
    let serialized = off.to_string();
    assert!(!serialized.contains("private-role"));
    assert!(!serialized.contains("private-source"));
    assert!(!serialized.contains("private responsibility"));
    assert!(!serialized.contains("agents.yml"));
    assert!(!warning("gh pr checks 1 --watch"));
    let hard = shell_hook(&home, &workers, "gh pr checks 1 --watch; awb trust");
    assert_eq!(hard["hookSpecificOutput"]["permissionDecision"], "deny");

    write(&input, "rules: {github-polling: warn}\n");
    assert!(!warning("gh pr checks 1 --watch"));
    assert_ne!(
        refresh()["base"]["policy"]["agent_policy"]["revision"],
        json!(revision)
    );
    assert!(warning("gh pr checks 1 --watch"));
}

#[test]
fn agent_policy_import_is_base_only_and_validates_the_selected_layer() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().canonicalize().unwrap();
    let config = home.join(".awb/config.yml");
    let input = home.join("agents.yml");
    write(&config, "policy: {agent_policy: agents.yml}\n");
    assert!(install::settings::bundle(&home)
        .unwrap_err()
        .contains("absolute path"));
    write(
        &config,
        &format!(
            "profiles:\n  local:\n    policy:\n      agent_policy: {}\n",
            json!(input)
        ),
    );
    assert!(install::settings::bundle(&home)
        .unwrap_err()
        .contains("base policy"));

    write(&config, "personal_skill: fixture-team\n");
    let team = home.join(".agents/skills/fixture-team/config.yml");
    write(&team, &base_config(&input));
    write(&input, "rules: {github-polling: off}\n");
    let bundle: Value = serde_json::from_slice(&install::settings::bundle(&home).unwrap()).unwrap();
    assert_eq!(
        bundle["base"]["policy"]["agent_policy"]["github-polling"],
        "off"
    );

    let fragment = team.with_file_name("config.d/local.yml");
    write(&fragment, &base_config(&input));
    assert!(install::settings::bundle(&home)
        .unwrap_err()
        .contains("fragment policy"));
    fs::remove_file(fragment).unwrap();

    write(&input, "rules: {github-polling: deny}\n");
    assert!(install::settings::bundle(&home).is_err());
    write(
        &input,
        "agents: {writer: {can: [{action: read, resource: missing}]}}\n",
    );
    assert!(install::settings::bundle(&home).is_err());
}

#[cfg(unix)]
#[test]
fn agent_policy_import_rejects_a_symlink_or_group_writable_file() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().canonicalize().unwrap();
    let input = home.join("agents.yml");
    let link = home.join("linked-agents.yml");
    let config = home.join(".awb/config.yml");
    write(&input, "rules: {github-polling: off}\n");
    symlink(&input, &link).unwrap();
    write(&config, &base_config(&link));
    assert!(install::settings::bundle(&home)
        .unwrap_err()
        .contains("without symlinks"));

    write(&config, &base_config(&input));
    fs::set_permissions(&input, fs::Permissions::from_mode(0o664)).unwrap();
    assert!(install::settings::bundle(&home)
        .unwrap_err()
        .contains("writable by group"));
}
