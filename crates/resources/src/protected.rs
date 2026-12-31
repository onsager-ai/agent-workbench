//! Names shared by native path checks and the workspace filesystem policy.

use std::path::{Components, Path};

pub const AWB_CONFIG: &str = ".config/agent-workbench";
pub const AWB_STATE: &str = ".local/state/agent-workbench";
pub const AWB_HOME: &str = ".awb";
pub const AWB_SETTINGS: &str = ".awb/config.yml";
pub const AGENTS: &str = ".agents";
pub const CLAUDE: &str = ".claude";
pub const CODEX: &str = ".codex";
pub const T3: &str = ".t3";
pub const SSH: &str = ".ssh";
pub const AWS: &str = ".aws";
pub const AWS_CREDENTIALS: &str = ".aws/credentials";
pub const CODEX_AUTH: &str = ".codex/auth.json";
pub const CLAUDE_AUTH: &str = ".claude/.credentials.json";
pub const GITHUB_AUTH: &str = ".config/gh/hosts.yml";
pub const SHARE_CONFIG: &str = "share.json";

const SKILL_LOCK: &str = ".agents/.skill-lock.json";
const AGENT_HOOKS: &str = ".agents/hooks.json";
const CLAUDE_GLOBAL: &str = ".claude/settings.json";
const CLAUDE_LOCAL: &str = ".claude/settings.local.json";
const CLAUDE_AGENTS: &str = ".claude/agents";
const GITHUB_HOOK: &str = ".github/hooks/agent-workbench.json";
pub const AGENT_SETTINGS: &[&str] = &[SKILL_LOCK, AGENT_HOOKS];
pub const CLAUDE_SETTINGS: &[&str] = &[CLAUDE_GLOBAL, CLAUDE_LOCAL, CLAUDE_AGENTS];
pub const CODEX_SETTINGS: &[&str] = &[".codex/config.toml", ".codex/hooks.json"];
pub const WORKSPACE_CREDENTIALS: &[&str] =
    &[CLAUDE_AUTH, CODEX_AUTH, GITHUB_AUTH, SSH, AWS_CREDENTIALS];

/// Workspace configuration protected by native edits, shell writes and downloads.
pub const WORKSPACE_CONFIG: &[&str] = &[
    SKILL_LOCK,
    AGENT_HOOKS,
    GITHUB_HOOK,
    CLAUDE_GLOBAL,
    CLAUDE_LOCAL,
    CLAUDE_AGENTS,
];

/// Exact relative roots for native tools in a checkout.
pub fn workspace_paths() -> impl Iterator<Item = &'static str> {
    WORKSPACE_CONFIG
        .iter()
        .chain(CODEX_SETTINGS)
        .chain(WORKSPACE_CREDENTIALS)
        .copied()
        .chain([AWB_CONFIG, AWB_STATE, AWB_SETTINGS])
}

/// Workspace containment also rejects nested tool metadata and case variants.
pub(crate) fn workspace_metadata(root: &Path, path: &Path) -> bool {
    let starts_with = |mut actual: Components<'_>, prefix: &str| {
        Path::new(prefix).components().all(|part| {
            actual.next().is_some_and(|component| {
                component
                    .as_os_str()
                    .as_encoded_bytes()
                    .eq_ignore_ascii_case(part.as_os_str().as_encoded_bytes())
            })
        })
    };
    if path
        .strip_prefix(root)
        .is_ok_and(|relative| starts_with(relative.components(), GITHUB_HOOK))
    {
        return true;
    }
    let mut parts = path.components();
    while let Some(part) = parts.clone().next() {
        if part
            .as_os_str()
            .to_str()
            .is_some_and(super::protected_segment)
            || workspace_paths()
                .filter(|name| *name != GITHUB_HOOK)
                .any(|name| starts_with(parts.clone(), name))
        {
            return true;
        }
        parts.next();
    }
    false
}
