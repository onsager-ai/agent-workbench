use super::*;
use crate::{identity, protocol::Harness};
use serde_json::json;
use std::{cell::OnceCell, fs};

fn rule(when: Value, decision: &str) -> Value {
    json!({"id": "fixture", "action": TOOL_INVOKE, "when": when,
        "decide": decision, "reason": "Fixture restriction"})
}

fn bundle(mode: Option<&str>, rules: Vec<Value>) -> Value {
    let mut policy = json!({"rules": rules});
    if let Some(mode) = mode {
        policy["rule_mode"] = json!(mode);
    }
    json!({"select": [], "profiles": {}, "base": {
        "tiers": {"worker": {"model": "worker-model"}},
        "ladder": [{"level": "L1", "tiers": ["worker"]}], "policy": policy
    }})
}

fn inspect(harness: &str, tool: &str, input: Value, bundle: Value) -> Observations {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().canonicalize().unwrap();
    let cwd = root.as_path();
    let workers = cwd.join("workers.json");
    fs::write(&workers, bundle.to_string()).unwrap();
    let event = json!({"hook_event_name": "PreToolUse", "cwd": cwd});
    identity::inspect_pretool(
        harness,
        event.as_object().unwrap(),
        tool,
        &input,
        identity::Location {
            home: cwd,
            state: cwd,
            cwd,
            workers: Some(&workers),
        },
    )
    .findings
}

fn denied(findings: &Observations, check: Check) -> bool {
    findings.iter().any(|(found, _)| *found == check)
}

#[test]
fn exact_harness_role_and_shell_route_use_enforce_mode_only() {
    let restriction = rule(
        json!({"harness": "codex", "senderRole": "worker",
            "toolFamily": "shell", "tool": "exec_command"}),
        "deny",
    );
    for mode in [None, Some("preview"), Some("enforce")] {
        for (harness, tool) in [("codex", "exec_command"), ("claude", "Bash")] {
            let findings = inspect(
                harness,
                tool,
                json!({"command": "git status"}),
                bundle(mode, vec![restriction.clone()]),
            );
            assert_eq!(
                denied(&findings, Check::ConfiguredRule),
                mode == Some("enforce") && harness == "codex"
            );
        }
    }
}

#[test]
fn configured_allow_preserves_the_native_file_denial() {
    let findings = inspect(
        "antigravity",
        "write_to_file",
        json!({}),
        bundle(
            Some("enforce"),
            vec![rule(json!({"toolFamily": "file"}), "allow")],
        ),
    );
    assert!(denied(&findings, Check::ReadOnlyWorker));
    assert!(!denied(&findings, Check::ConfiguredRule));
}

#[test]
fn invocation_uses_checkout_rules_without_switching_the_legacy_profile() {
    let directory = tempfile::tempdir().unwrap();
    let home = directory.path().canonicalize().unwrap();
    let checkout = home.join("checkout");
    let workdir = home.join("workdir");
    fs::create_dir(&checkout).unwrap();
    fs::create_dir(&workdir).unwrap();
    let paths = identity::Paths::local(&home, &home);
    let workers = home.join("workers.json");
    let mut config = bundle(Some("enforce"), vec![]);
    let mut checkout_profile = config["base"].clone();
    checkout_profile["policy"]["rules"] = json!([rule(json!({"tool": "exec_command"}), "deny")]);
    checkout_profile["tiers"]["worker"]["access"] = json!("read-only");
    checkout_profile["policy"]["thread_limits"] = json!({"list_limit": 2});
    let mut workdir_profile = config["base"].clone();
    workdir_profile["tiers"]["worker"]["model"] = json!("workdir-model");
    config["profiles"] = json!({"checkout": checkout_profile, "workdir": workdir_profile});
    config["select"] = json!([
        {"path": checkout, "profile": "checkout"},
        {"path": workdir, "profile": "workdir"}
    ]);
    fs::write(&workers, config.to_string()).unwrap();
    let event = json!({"hook_event_name": "PreToolUse", "cwd": checkout, "agent_type": "worker"});
    let ctx = Context::load(
        "codex",
        event.as_object().unwrap(),
        &paths,
        Some(&workers),
        Some(&workdir),
        true,
    );
    let mut findings = Vec::new();
    check(&ctx, "exec_command", &json!({}), &mut findings);
    assert!(denied(&findings, Check::ConfiguredRule));
    assert_eq!(ctx.config()["tiers"]["worker"]["model"], "workdir-model");
    assert!(ctx.read_only());
    assert_eq!(ctx.policy()["thread_limits"]["list_limit"], 2);
    config["base"]["policy"]["rule_mode"] = json!("preview");
    fs::write(&workers, config.to_string()).unwrap();
    let preview = Context::load(
        "codex",
        event.as_object().unwrap(),
        &paths,
        Some(&workers),
        Some(&workdir),
        true,
    );
    assert!(preview.read_only());
    assert_eq!(preview.policy()["thread_limits"]["list_limit"], 2);
    findings.clear();
    check(&preview, "exec_command", &json!({}), &mut findings);
    assert!(findings.is_empty());
}

#[test]
fn observed_browser_and_mcp_routes_can_be_restricted() {
    for (tool, input, conditions) in [
        (
            "mcp_t3-code_preview_status",
            json!({}),
            json!({"toolFamily": "browser", "tool": "preview_status"}),
        ),
        (
            "mcp__github__list_issues",
            json!({}),
            json!({"toolFamily": "mcp", "tool": "mcp__github__list_issues"}),
        ),
        (
            "call_mcp_tool",
            json!({"ServerName": "git-hub", "ToolName": "list_issues"}),
            json!({"toolFamily": "mcp", "tool": "mcp__git_hub__list_issues"}),
        ),
    ] {
        let findings = inspect(
            "antigravity",
            tool,
            input,
            bundle(Some("enforce"), vec![rule(conditions, "deny")]),
        );
        assert!(denied(&findings, Check::ConfiguredRule), "{tool}");
    }
}

#[test]
fn explicit_delegation_targets_are_compared_per_child() {
    let restriction = rule(
        json!({"toolFamily": "delegation", "model": "vendor/target-model",
            "provider": "target-instance"}),
        "deny",
    );
    let rules = LiveRules::load(Some(&json!("enforce")), Some(&json!([restriction])))
        .unwrap()
        .unwrap();
    let cases = [
        (json!({"providerInstanceId": "another-instance"}), false),
        (
            json!({"providerInstanceId": "target-instance", "model": "another-model"}),
            false,
        ),
        (
            json!({"providerInstanceId": "target-instance", "model": "vendor/target-model"}),
            true,
        ),
        (
            json!({"providerInstanceId": "target-instance", "model": "inherit"}),
            true,
        ),
    ];
    for (target, refuses) in cases {
        let mut findings = Vec::new();
        check_observed(
            "codex",
            "manager",
            "mcp__t3_code__create_threads",
            &json!({"threads": [
                {"target": {"model": "safe-model", "providerInstanceId": "safe-provider"}},
                {"target": target},
            ]}),
            &rules,
            &mut findings,
        );
        assert_eq!(
            denied(&findings, Check::ConfiguredRule),
            refuses,
            "{target}"
        );
    }
}

#[test]
fn batch_inspection_applies_the_rule_to_an_unknown_child_route() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().canonicalize().unwrap();
    let cwd = root.as_path();
    let workers = cwd.join("workers.json");
    let restriction = rule(
        json!({"tool": "future_operation", "toolFamily": "other"}),
        "deny",
    );
    fs::write(
        &workers,
        bundle(Some("enforce"), vec![restriction]).to_string(),
    )
    .unwrap();
    let policy = crate::Policy::new(Some(workers), cwd);
    let event = json!({"hook_event_name": "PreToolUse", "cwd": cwd,
        "tool_name": "multi_tool_use.parallel",
        "tool_input": {"tool_uses": [
            {"recipient_name": "functions.Read", "parameters": {}},
            {"recipient_name": "functions.future-operation", "parameters": {}}
        ]}
    });
    let context = crate::Context {
        harness: Harness::Codex,
        event: event.as_object().unwrap(),
        home: cwd,
        state: cwd,
        cwd,
        policy: &policy,
        paths: OnceCell::new(),
        admit: None,
    };
    let request = context.harness.request(context.event).unwrap().unwrap();
    let mut audit = crate::Audit::new(context.harness);
    let mut result = crate::HookEffects::default();
    crate::inspect_request(&context, &request, &mut audit, &mut result, cwd, 0);
    assert_eq!(result.resolve().source, Check::ConfiguredRule.rule().id);
    assert!(result.rejects());
}
