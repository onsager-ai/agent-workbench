//! Restrict observed hook requests using operator-pinned policy inputs.

use crate::{
    protocol::{Harness, Request},
    workspace,
};
use policy::LayeredPolicy;
use resources::workspace::Workspace;
use serde_json::{Map, Value};
use std::{collections::BTreeSet, fs, path::Path};

pub(crate) const RULE: &str = "declarative-guard";
const INVALID_CONFIG: &str = "The configured declarative guard arguments are invalid.";
const INVALID_POLICY: &str = "Could not load the configured declarative guard policy.";
const INVALID_EVENT: &str = "Could not verify the declarative guard PreToolUse request.";
const INVALID_CWD: &str =
    "Could not verify the tool working directory against the configured workspace.";
const POLICY_DRIFT: &str = "The declarative guard policy revision differs from the configured pin.";
const UNKNOWN_ROLE: &str = "The declarative guard role does not match the configured policy.";
const INVALID_RUN: &str = "Could not verify the configured live T3 Worker run.";

/// Validate a run pin before emitting or accepting a hook registration.
pub fn valid_t3_run_pin(harness: &str, run: &str) -> bool {
    matches!(harness, "claude" | "codex")
        && !run.is_empty()
        && !run.starts_with('-')
        && !run.chars().any(|ch| ch.is_whitespace() || ch.is_control())
}

pub fn uses_t3_run(harness: &str, choice: &policy::RunChoice) -> bool {
    choice.harness == harness && choice.via.as_deref() == Some("t3") && choice.instance.is_some()
}

pub(crate) struct Guard<'a> {
    pub(crate) home: Option<&'a Path>,
    pub(crate) digest: &'a str,
    t3_run: Option<&'a str>,
    role: &'a str,
    workspace: &'a Path,
    base: &'a Path,
    restrictions: Vec<&'a str>,
}

impl<'a> Guard<'a> {
    /// Detect malformed opt-in flags too so that an
    /// invalid registration cannot fall through to the ordinary hook.
    pub(crate) fn parse(
        harness: Harness,
        args: &'a [String],
    ) -> Option<Result<Self, &'static str>> {
        args.iter()
            .any(|arg| {
                matches!(arg.as_str(), "--guard" | "--t3-run")
                    || arg.starts_with("--guard=")
                    || arg.starts_with("--t3-run=")
            })
            .then(|| Self::parse_enrolled(harness, args))
    }

    fn parse_enrolled(harness: Harness, args: &'a [String]) -> Result<Self, &'static str> {
        let (home, tail) = match args {
            [flag, home, tail @ ..] if flag == "--home" && absolute(home) => {
                (Some(Path::new(home)), tail)
            }
            [flag, tail @ ..] if flag.starts_with("--home=") => {
                let home = flag
                    .strip_prefix("--home=")
                    .filter(|home| absolute(home))
                    .ok_or(INVALID_CONFIG)?;
                (Some(Path::new(home)), tail)
            }
            _ => (None, args),
        };
        let (t3_run, tail) = match tail {
            [flag, run, rest @ ..] if flag == "--t3-run" => {
                if !valid_t3_run_pin(harness.name(), run) {
                    return Err(INVALID_CONFIG);
                }
                (Some(run.as_str()), rest)
            }
            _ => (None, tail),
        };
        let [flag, digest, role, workspace, base, restrictions @ ..] = tail else {
            return Err(INVALID_CONFIG);
        };
        if harness == Harness::Copilot
            || flag != "--guard"
            || !schema::valid_digest(digest)
            || role.is_empty()
            || role.starts_with('-')
            || !absolute(workspace)
            || !absolute(base)
            || restrictions.iter().any(|path| !absolute(path))
        {
            return Err(INVALID_CONFIG);
        }
        Ok(Self {
            home,
            digest,
            t3_run,
            role,
            workspace: Path::new(workspace),
            base: Path::new(base),
            restrictions: restrictions.iter().map(String::as_str).collect(),
        })
    }

    pub(crate) fn workspace<'b>(
        &'b self,
        harness: Harness,
        event: &Map<String, Value>,
        cwd: &'b Path,
    ) -> Result<Workspace<'b>, &'static str> {
        let marker = event.get("hook_event_name");
        let pretool = marker.and_then(Value::as_str) == Some("PreToolUse");
        let input = if harness == Harness::Antigravity {
            if !pretool && marker.is_some() {
                return Err(INVALID_EVENT);
            }
            event
                .get("toolCall")
                .and_then(|call| call.get("args"))
                .filter(|args| args.is_object())
        } else {
            if !pretool {
                return Err(INVALID_EVENT);
            }
            event.get("tool_input").filter(|input| {
                input.is_object()
                    || (harness == Harness::Codex
                        && harness.raw_tool(event) == Some("apply_patch")
                        && input.is_string())
            })
        };
        if input.is_none() || harness.raw_tool(event).is_none_or(str::is_empty) {
            return Err(INVALID_EVENT);
        }
        // An event directory can contradict the invocation, but cannot
        // redirect relative paths or select which legacy profile is checked.
        if event.get("cwd").is_some_and(|value| {
            value.as_str().map(Path::new).map(Path::as_os_str) != Some(cwd.as_os_str())
        }) {
            return Err(INVALID_CWD);
        }
        Workspace::open(self.workspace, cwd).map_err(|_| INVALID_CWD)
    }

    pub(crate) fn check(
        &self,
        harness: Harness,
        request: &Request,
        workspace: &Workspace<'_>,
        event: &Map<String, Value>,
        home: &Path,
        state: &Path,
    ) -> Result<(), String> {
        let mut paths = BTreeSet::new();
        for path in std::iter::once(self.base).chain(self.restrictions.iter().map(Path::new)) {
            let actual = fs::canonicalize(path).map_err(|_| INVALID_POLICY)?;
            if !paths.insert(actual) {
                return Err(INVALID_CONFIG.into());
            }
        }
        let (base, restrictions) =
            policy::load_layers(self.base, &self.restrictions).map_err(|_| INVALID_POLICY)?;
        let known_role = base.agents.contains_key(self.role);
        let policy = LayeredPolicy::new(base, restrictions).map_err(|_| INVALID_POLICY)?;
        if policy.digest().map_err(|_| INVALID_POLICY)? != self.digest {
            return Err(POLICY_DRIFT.into());
        }
        if !known_role {
            return Err(UNKNOWN_ROLE.into());
        }
        if let Some(run) = self.t3_run {
            let choice = policy
                .configured_run(self.role)
                .filter(|choice| uses_t3_run(harness.name(), choice))
                .ok_or(INVALID_RUN)?;
            if !crate::identity::verify_t3_run(event, home, state, run, choice) {
                return Err(INVALID_RUN.into());
            }
        }
        let operations = workspace::preflight(harness, request, workspace)
            .map_err(|reason| format!("Workspace guard refused this request. {reason}"))?;
        for (index, binding) in operations.iter().enumerate() {
            policy
                .restrict_workspace(self.role, binding)
                .map_err(|reason| {
                    format!(
                        "Workspace guard blocked operation {} ({} on {}). {reason}.",
                        index + 1,
                        binding.action,
                        binding.target.type_name
                    )
                })?;
        }
        Ok(())
    }
}

fn absolute(value: &str) -> bool {
    Path::new(value).is_absolute() && !value.contains('\0')
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn antigravity_filter_checks_scoped_writes_independently_of_native_enrollment() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        fs::create_dir_all(root.join("docs/private")).unwrap();
        let base = root.join("agents.yml");
        fs::write(
            &base,
            r#"
resources:
  pages: { type: filesystem.file, root: $task.workspace, path: 'docs/**' }
  private: { type: filesystem.file, root: $task.workspace, path: 'docs/private/**' }
agents:
  writer:
    can: [{ action: write, resource: pages }]
    deny: [{ action: write, resource: private }]
"#,
        )
        .unwrap();
        let (layer, restrictions) = policy::load_layers(&base, &[]).unwrap();
        let digest = LayeredPolicy::new(layer, restrictions)
            .unwrap()
            .digest()
            .unwrap();
        let guard = Guard {
            home: None,
            digest: &digest,
            t3_run: None,
            role: "writer",
            workspace: &root,
            base: &base,
            restrictions: vec![],
        };
        let harness = Harness::Antigravity;
        let check = |path: &str| {
            let event = serde_json::json!({"toolCall":{"name":"write_to_file","args":{"TargetFile":path,"CodeContent":"text"}}});
            let event = event.as_object().unwrap();
            let workspace = guard.workspace(harness, event, &root)?;
            guard.check(
                harness,
                &harness.request(event).unwrap().unwrap(),
                &workspace,
                event,
                &root,
                &root,
            )
        };
        assert_eq!(check("docs/page.md"), Ok(()));
        assert!(check("docs/private/draft.md")
            .unwrap_err()
            .contains("explicitly denied"));
        assert!(check("README.md")
            .unwrap_err()
            .contains("no effective grant"));
        fs::write(&base, "agents: {writer: {}}").unwrap();
        assert_eq!(check("docs/page.md"), Err(POLICY_DRIFT.into()));
    }

    #[test]
    fn malformed_registrations_cannot_select_the_legacy_hook() {
        let digest = format!("sha256:{}", "0".repeat(64));
        let args = ["--guard", &digest, "writer", "/checkout", "/policy.yml"];
        let parse = |harness, args: &[&str]| {
            let args: Vec<_> = args.iter().map(|arg| (*arg).to_owned()).collect();
            Guard::parse(harness, &args).map(|guard| guard.is_ok())
        };
        assert_eq!(parse(Harness::Claude, &args), Some(true));
        assert_eq!(parse(Harness::Copilot, &args), Some(false));
        assert_eq!(parse(Harness::Claude, &["--print-config"]), None);
        assert_eq!(parse(Harness::Claude, &["--guard=broken"]), Some(false));
        assert_eq!(parse(Harness::Codex, &["--t3-run", "run"]), Some(false));
        assert_eq!(parse(Harness::Codex, &["--t3-run=run"]), Some(false));
        let pinned = [["--home", "/home", "--t3-run", "run"].as_slice(), &args].concat();
        assert_eq!(parse(Harness::Codex, &pinned), Some(true));
        assert_eq!(parse(Harness::Antigravity, &pinned), Some(false));
        for flag in [
            "--home",
            "--guard",
            "--print-config",
            "--workers",
            "--t3-run",
        ] {
            let mut invalid = args.to_vec();
            invalid.push(flag);
            assert_eq!(parse(Harness::Claude, &invalid), Some(false));
        }
    }
}
