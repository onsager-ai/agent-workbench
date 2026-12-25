use std::error::Error;
use std::fs::{DirBuilder, File};
use std::io::{self, Read};
use std::path::Path;

use policy::{Observation, Sources};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;
use time::OffsetDateTime;

use crate::{Loaded, ManagedConsumer, Publication};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    scope: String,
    role: String,
    #[serde(deserialize_with = "policy::deserialize_sources")]
    sources: Sources,
    publication: Publication,
    observations: Vec<Observation>,
    #[serde(with = "time::serde::rfc3339")]
    now: OffsetDateTime,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Journal {
    loaded: Loaded,
    digest: String,
}

fn journal_digest(key: &str, loaded: &Loaded) -> Result<String> {
    Ok(format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&(key, loaded))?)
    ))
}

/// Apply one authenticated input using the operator's private state directory.
/// The caller supplies the trusted identity, authorized observations, and clock.
pub fn run_managed(
    target: &str,
    scope: &str,
    role: &str,
    dir: &Path,
    input: impl Read,
) -> Result<Value> {
    if target.trim().is_empty() || scope.trim().is_empty() || role.trim().is_empty() {
        return Err("managed target, scope, and role are required".into());
    }
    if dir.as_os_str().is_empty() {
        return Err("managed state directory is required".into());
    }
    let input: Input = serde_json::from_reader(input).map_err(|_| "invalid managed input")?;
    if scope != input.scope || role != input.role {
        return Err("input scope and role must match the trusted arguments".into());
    }

    // Encode the whole tuple so identities cannot escape the directory or alias each other.
    let key = format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&(target, scope, role))?)
    );
    let mut builder = DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)?;

    // Hold a stable sibling lock while reading and atomically replacing the journal.
    let lock = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join(format!("managed-{key}.lock")))?;
    lock.try_lock()?;
    let path = dir.join(format!("managed-{key}.json"));
    let mut consumer = ManagedConsumer::new(input.scope, input.role, input.sources);
    consumer.loaded = match File::open(&path) {
        Ok(file) => {
            let journal: Journal =
                serde_json::from_reader(file).map_err(|_| "invalid managed journal")?;
            if journal.digest != journal_digest(&key, &journal.loaded)? {
                return Err("managed journal digest mismatch".into());
            }
            Some(journal.loaded)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.into()),
    };
    let previous = consumer.stale_revision();
    let mut applied =
        consumer.load_authenticated(&input.publication, input.now, &input.observations, &[])?;
    // Keep full clock precision for validation and use milliseconds on the wire and disk.
    let applied_at = applied.receipt.applied_at;
    let applied_at = applied_at.replace_millisecond(applied_at.millisecond())?;
    applied.receipt.applied_at = applied_at;
    let result = serde_json::to_value(applied)?;

    if previous != Some(input.publication.revision) {
        let mut loaded = consumer
            .loaded
            .expect("successful application loads the revision");
        loaded.applied_at = applied_at;
        let journal = Journal {
            digest: journal_digest(&key, &loaded)?,
            loaded,
        };
        let mut pending = NamedTempFile::new_in(dir)?;
        serde_json::to_writer(&mut pending, &journal)?;
        pending.as_file().sync_all()?;
        pending.persist(path)?;
    }
    Ok(result)
}
