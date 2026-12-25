//! Read-only inspection of agent policy drafts.

use policy::LayeredPolicy;
use schema::{Deny, PolicyLayer, Target};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::Read;
use std::path::Path;

const MAX_DRAFT_BYTES: usize = 1024 * 1024;

fn read_layer(path: &Path, remaining: &mut usize) -> Result<PolicyLayer, String> {
    let error = |message: &str| format!("{}: {message}", path.display());
    let too_large = || error("policy inputs exceed the combined 1 MiB limit");
    let metadata = fs::metadata(path).map_err(|err| error(&err.to_string()))?;
    if !metadata.is_file() {
        return Err(error("expected a regular file"));
    }
    if metadata.len() > *remaining as u64 {
        return Err(too_large());
    }

    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // If the path changes to a FIFO before open, the read must not hang.
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = options.open(path).map_err(|err| error(&err.to_string()))?;
    if !file
        .metadata()
        .map_err(|err| error(&err.to_string()))?
        .is_file()
    {
        return Err(error("expected a regular file"));
    }
    let mut bytes = Vec::new();
    file.take(*remaining as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|err| error(&err.to_string()))?;
    if bytes.len() > *remaining {
        return Err(too_large());
    }
    *remaining -= bytes.len();
    let yaml = std::str::from_utf8(&bytes).map_err(|_| error("expected UTF-8 YAML"))?;
    PolicyLayer::from_yaml(yaml).map_err(|err| error(&err))
}

pub(super) fn check(path: &Path, restriction_paths: &[&str]) -> Result<Value, String> {
    let mut remaining = MAX_DRAFT_BYTES;
    let base = read_layer(path, &mut remaining)?;
    let restrictions: Vec<_> = restriction_paths
        .iter()
        .map(|file| read_layer(Path::new(file), &mut remaining))
        .collect::<Result<_, _>>()?;

    let roles: Vec<_> = base.agents.keys().collect();
    let named: BTreeMap<_, _> = base
        .resources
        .iter()
        .map(|(name, target)| (name, &target.type_name))
        .collect();
    let mut task_selectors = BTreeSet::new();
    for layer in std::iter::once(&base).chain(&restrictions) {
        for agent in layer.agents.values() {
            let targets = agent
                .can
                .iter()
                .flatten()
                .flat_map(|grant| grant.resource.iter())
                .chain(agent.deny.iter().filter_map(|deny| match deny {
                    Deny::Scoped(scoped) => Some(&scoped.resource),
                    _ => None,
                }))
                .chain(agent.rules.values().map(|rule| &rule.resource));
            task_selectors.extend(targets.filter_map(|target| match target {
                Target::Task(selector) => Some(selector),
                Target::Named(_) => None,
            }));
        }
    }
    let mut summary = json!({
        "status": "draft-only",
        "file": path.display().to_string(),
        "restrictions": restriction_paths,
        "roles": roles,
        "targets": {"named": named, "taskSelectors": task_selectors},
    });
    let policy = LayeredPolicy::new(base, restrictions).map_err(|err| {
        let inputs = std::iter::once(path.display().to_string())
            .chain(restriction_paths.iter().map(|file| (*file).to_owned()))
            .collect::<Vec<_>>()
            .join(", ");
        format!("{inputs}: {err}")
    })?;
    summary["digest"] = json!(policy
        .digest()
        .map_err(|err| format!("{}: {err}", path.display()))?);
    Ok(summary)
}
