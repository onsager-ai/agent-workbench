//! Resolved Worker policy and the native Claude agents that use it.
use super::*;
use std::fmt::Write as _;

const WORKERS: &str = ".local/state/agent-workbench/workers.json";
const AGENTS: &str = ".claude/agents/";
const WORKERS_LIMIT: usize = 1024 * 1024;
const AGENT_LIMIT: usize = 64 * 1024;
const BODY: &str = include_str!("../../../skills/orchestrate-harnesses/references/worker.md");
const REVIEWER_TOOLS: &str = concat!(
    "tools: Read, Grep, Glob, ",
    "mcp__t3-code__pull_request_read, mcp__t3-code__pull_request_list, ",
    "mcp__t3-code__read_pull_request_guide, mcp__t3-code__list_thread_pull_requests, ",
    "mcp__t3-code__ci_logs, mcp__t3-code__read_issue, mcp__t3-code__list_issues, ",
    "mcp__t3-code__list_thread_issues, mcp__t3-code__t3_project_read, ",
    "mcp__t3-code__t3_project_list, mcp__t3-code__t3_worktree_status, ",
    "mcp__t3-code__t3_worktree_list\n",
);

fn valid_name(name: &str) -> bool {
    name.len() <= 252
        && name.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && name
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        && (!cfg!(windows)
            || !(matches!(name, "con" | "prn" | "aux" | "nul")
                || matches!(
                    name.as_bytes(),
                    [b'c', b'o', b'm', b'1'..=b'9'] | [b'l', b'p', b't', b'1'..=b'9']
                )))
}

pub(super) fn is_target(target: &str) -> bool {
    target == WORKERS
        || target
            .strip_prefix(AGENTS)
            .and_then(|file| file.strip_suffix(".md"))
            .is_some_and(valid_name)
}

fn agent_target(name: &str) -> Result<String> {
    if !valid_name(name) {
        return Err(format!("invalid Claude Worker profile name: {name}"));
    }
    Ok(format!("{AGENTS}{name}.md"))
}

#[derive(PartialEq)]
struct Signature<'a> {
    model: &'a str,
    route: Option<&'a str>,
    effort: &'a str,
    access: Option<&'a str>,
}

// Keep the legacy frontmatter's ASCII JSON string encoding.
fn quote(value: &str) -> String {
    let mut quoted = String::new();
    for unit in Value::String(value.into()).to_string().encode_utf16() {
        if unit < 0x7f {
            quoted.push(char::from(unit as u8));
        } else {
            write!(quoted, "\\u{unit:04x}").unwrap();
        }
    }
    quoted
}

fn render(
    name: &str,
    tier: &Signature<'_>,
    route: &str,
    via_gateway: bool,
    window: Option<u64>,
) -> Vec<u8> {
    let via = if via_gateway {
        " via configured gateway"
    } else {
        ""
    };
    let description = quote(&format!("Agent Workbench Worker ({}{via})", tier.model));
    let model = quote(route);
    let effort = quote(tier.effort);
    let mut text = format!(
        "---\nname: {name}\ndescription: {description}\nmodel: {model}\neffort: {effort}\n"
    );
    if tier.access == Some("read-only") {
        text.push_str(REVIEWER_TOOLS);
        text.push_str(
            "disallowedTools: AskUserQuestion, Bash, Write, Edit, NotebookEdit, MultiEdit\n",
        );
    } else {
        text.push_str("disallowedTools: AskUserQuestion\n");
    }
    if let Some(window) = window {
        writeln!(text, "autoCompactWindow: {window}").unwrap();
    }
    text.push_str(
        "---\n<!-- Managed by agent-workbench; ownership is recorded in state.json. -->\n\n",
    );
    text.push_str(BODY);
    text.into_bytes()
}

fn desired(bundle: &[u8]) -> Result<BTreeMap<String, Snapshot>> {
    if bundle.len() > WORKERS_LIMIT {
        return Err("resolved Worker bundle exceeds the policy hook's 1 MiB limit".into());
    }
    let bundle_value: Value = serde_json::from_slice(bundle)
        .map_err(|error| format!("invalid resolved Worker bundle: {error}"))?;
    let base = &bundle_value["base"];
    let window = base["policy"]["context"]["worker_window"].as_u64();
    let profiles = bundle_value["profiles"]
        .as_object()
        .ok_or("resolved Worker profiles must be a mapping")?;
    let mut signatures = BTreeMap::new();
    let mut files = BTreeMap::from([(WORKERS.into(), Snapshot::file(bundle, 0o600))]);
    for profile in std::iter::once(base).chain(profiles.values()) {
        for (name, tier) in profile["tiers"]
            .as_object()
            .ok_or("resolved Worker tiers must be a mapping")?
        {
            let model = tier["model"]
                .as_str()
                .ok_or_else(|| format!("tier {name} is missing its model"))?;
            let effort = tier["effort"]
                .as_str()
                .ok_or_else(|| format!("tier {name} is missing its effort"))?;
            let native = tier["harness"] == "claude";
            let route = if tier["provider"].as_str().is_some() {
                None
            } else if native {
                Some(model)
            } else {
                tier["claude_route"].as_str()
            };
            let signature = Signature {
                model,
                route,
                effort,
                access: tier["access"].as_str(),
            };
            if signatures
                .get(name)
                .is_some_and(|previous| previous != &signature)
            {
                return Err(format!("tier {name} has different model/route/effort/access across profiles; give it a distinct tier name"));
            }
            if let Some(route) = route {
                let target = agent_target(name)?;
                let bytes = render(name, &signature, route, !native, window);
                if bytes.len() > AGENT_LIMIT {
                    return Err(format!(
                        "Claude Worker profile {name} exceeds the policy hook's 64 KiB limit"
                    ));
                }
                files.insert(target, Snapshot::file(&bytes, 0o600));
            }
            signatures.insert(name, signature);
        }
    }
    Ok(files)
}

fn legacy_ownership(legacy: Option<&Value>) -> Result<BTreeMap<String, &str>> {
    let mut records = BTreeMap::new();
    let Some(legacy) = legacy else {
        return Ok(records);
    };
    if let Some(workers) = legacy.get("workers_hash").filter(|value| !value.is_null()) {
        let digest = workers
            .as_str()
            .filter(|digest| is_digest(digest))
            .ok_or("invalid legacy Worker bundle digest")?;
        records.insert(WORKERS.into(), digest);
    }
    if let Some(agents) = legacy.get("agents") {
        for (name, entry) in agents
            .as_object()
            .ok_or("invalid legacy Claude Worker ownership")?
        {
            let target = agent_target(name)?;
            let recorded = if cfg!(windows) {
                target.replace('/', "\\")
            } else {
                target.clone()
            };
            if entry["path"].as_str() != Some(recorded.as_str()) {
                return Err(format!("invalid legacy Claude Worker path for tier {name}"));
            }
            let digest = entry["hash"]
                .as_str()
                .filter(|digest| is_digest(digest))
                .ok_or_else(|| format!("invalid legacy Claude Worker digest for tier {name}"))?;
            records.insert(target, digest);
        }
    }
    Ok(records)
}

pub(super) fn plan_bundle(
    scope: &Scope,
    state: &mut State,
    legacy: Option<&Value>,
    changes: &mut Vec<Change>,
    bundle: &[u8],
) -> Result<()> {
    let mut desired = desired(bundle)?;
    let legacy = legacy_ownership(legacy)?;
    let targets: BTreeSet<_> = desired
        .keys()
        .chain(legacy.keys())
        .chain(state.artifacts.keys().filter(|target| is_target(target)))
        .cloned()
        .collect();
    let mut planned = Vec::new();
    let mut owned = BTreeMap::new();
    for target in targets {
        let before = scope.snapshot(&target)?;
        if before != Snapshot::Missing {
            match (state.artifacts.get(&target), legacy.get(&target)) {
                (Some(record), _) if record.matches(&before) => {}
                (None, Some(digest))
                    if before.bytes()?.is_some_and(|bytes| hash(&bytes) == *digest) => {}
                (None, None) => {
                    return Err(format!("foreign Worker artifact; left unchanged: {target}"))
                }
                _ => {
                    return Err(format!(
                        "owned Worker artifact was edited; left unchanged: {target}"
                    ))
                }
            }
        }
        let after = desired.remove(&target).unwrap_or(Snapshot::Missing);
        if after != Snapshot::Missing {
            owned.insert(target.clone(), after.fingerprint()?);
        }
        // The upgrade planner also uses these snapshots to verify unchanged files.
        planned.push(Change {
            target,
            before,
            after,
        });
    }
    state.artifacts.retain(|target, _| !is_target(target));
    state.artifacts.extend(owned);
    changes.extend(planned);
    Ok(())
}

#[cfg(test)]
mod tests;
