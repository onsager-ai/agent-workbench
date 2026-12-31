use super::{live_rules, pretool_event, route, signal, Context, Observations};
use policy::{
    builtins::{inherits_model, Check, LiveRules},
    compat::{normalize_fact, Fact, Facts, TOOL_INVOKE},
};
use serde_json::Value;

pub(super) fn observed(harness: &str, tool: &str) -> bool {
    matches!(harness, "claude" | "codex" | "antigravity")
        && !tool.is_empty()
        && tool.len() <= 256
        && tool
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
}

pub(super) fn check(ctx: &Context<'_>, tool: &str, input: &Value, findings: &mut Observations) {
    if !pretool_event(ctx.event) || findings.iter().any(|(check, _)| check.denies()) {
        return;
    }
    let Some(rules) = live_rules(ctx, findings) else {
        return;
    };
    check_observed(ctx.harness, ctx.role(), tool, input, rules, findings);
}

pub(super) fn check_observed(
    harness: &str,
    role: &str,
    tool: &str,
    input: &Value,
    rules: &LiveRules,
    findings: &mut Observations,
) {
    if !observed(harness, tool) {
        signal(
            findings,
            Check::ConfiguredRule,
            "Could not identify the requested tool.",
        );
        return;
    }
    let normalized = crate::protocol::normalize_tool(tool).replace('-', "_");
    let tool = route(&normalized);
    let family = family(harness, tool, normalized.as_str());
    let mut facts = Facts::from([
        ("harness".into(), Fact::Label(harness.into())),
        ("toolFamily".into(), Fact::Label(family.into())),
    ]);
    insert(&mut facts, "tool", Some(tool));
    insert(&mut facts, "senderRole", Some(role));

    if tool == "create_threads" {
        if let Some(threads) = input["threads"]
            .as_array()
            .filter(|threads| !threads.is_empty() && threads.len() <= 64)
        {
            for thread in threads {
                let mut facts = facts.clone();
                target(&mut facts, &thread["target"], Some("providerInstanceId"));
                if let Some(reason) = rules.denial(TOOL_INVOKE, &facts) {
                    signal(findings, Check::ConfiguredRule, reason);
                    return;
                }
            }
            return;
        }
    }
    match tool {
        "delegate_task" => target(&mut facts, &input["target"], Some("providerInstanceId")),
        "t3_thread_launch" | "t3_thread_configure" => {
            target(&mut facts, &input["modelSelection"], Some("instanceId"));
        }
        "Agent" | "Task" if normalized == tool && harness == "claude" => {
            target(&mut facts, input, None);
        }
        "spawn_agent" if normalized == tool && harness == "codex" => {
            target(&mut facts, input, None);
        }
        _ => {}
    }
    if let Some(reason) = rules.denial(TOOL_INVOKE, &facts) {
        signal(findings, Check::ConfiguredRule, reason);
    } else if tool == "call_mcp_tool" {
        // The adapter resolves T3 wrappers itself. Other MCP calls expose
        // their requested target only, with no evidence about its effects.
        if let Some(target) = mcp_target(harness, input) {
            insert(&mut facts, "tool", Some(&target));
            if let Some(reason) = rules.denial(TOOL_INVOKE, &facts) {
                signal(findings, Check::ConfiguredRule, reason);
            }
        }
    }
}

fn mcp_target(harness: &str, input: &Value) -> Option<String> {
    let server = input.get("ServerName")?.as_str()?;
    let tool = input.get("ToolName")?.as_str()?;
    if crate::protocol::is_t3_server(server)
        || !observed(harness, server)
        || !observed(harness, tool)
        || server.contains("__")
        || tool.contains("__")
    {
        return None;
    }
    let target = format!("mcp__{server}__{tool}").replace('-', "_");
    (target.len() <= 256).then_some(target)
}

fn target(facts: &mut Facts, selection: &Value, provider_key: Option<&str>) {
    let model = selection.get("model").and_then(Value::as_str);
    insert(
        facts,
        "model",
        model.filter(|model| !inherits_model(Some(model))),
    );
    if let Some(key) = provider_key {
        insert(
            facts,
            "provider",
            selection.get(key).and_then(Value::as_str),
        );
    }
}

fn insert(facts: &mut Facts, name: &str, value: Option<&str>) {
    if let Some(fact) =
        value.and_then(|value| normalize_fact(TOOL_INVOKE, name, &Value::from(value)))
    {
        facts.insert(name.into(), fact);
    }
}

fn family(harness: &str, tool: &str, normalized: &str) -> &'static str {
    let t3 = normalized != tool;
    if !t3 && (tool.starts_with("mcp_") || tool == "call_mcp_tool") {
        return "mcp";
    }
    if tool.starts_with("preview_") || tool.starts_with("t3_preview_") {
        return "browser";
    }
    match (harness, tool) {
        (_, "delegate_task" | "t3_thread_launch" | "t3_thread_configure" | "create_threads")
        | ("claude", "Agent" | "Task")
        | ("codex", "spawn_agent")
        | (
            "antigravity",
            "invoke_subagent" | "define_subagent" | "swarm" | "run_workflow" | "manage_subagents",
        ) => "delegation",
        (_, "Bash" | "bash" | "PowerShell" | "powershell" | "exec_command")
        | ("antigravity", "run_command") => "shell",
        (
            _,
            "Read" | "Glob" | "Grep" | "Write" | "Edit" | "MultiEdit" | "NotebookEdit"
            | "apply_patch",
        )
        | (
            "antigravity",
            "view_file"
            | "list_dir"
            | "find_by_name"
            | "grep_search"
            | "write_to_file"
            | "replace_file_content"
            | "multi_replace_file_content"
            | "write_file"
            | "edit_file"
            | "create_file"
            | "delete_file"
            | "file_delete"
            | "client_edit_file",
        ) => "file",
        _ if t3 => "mcp",
        _ => "other",
    }
}

#[cfg(test)]
mod tests;
