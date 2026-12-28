//! Roster comparisons are observational during the shadow rollout.

use super::{field, nonblank, parse_timestamp, rows, Context, Observations};
use serde_json::{json, Value};
use std::{
    collections::BTreeSet,
    fs::{self, OpenOptions},
    io::{self, Write},
    path::Path,
};

const ROW_LIMIT: u64 = 512;
const STOP_BYTES: u64 = 10 * 1024 * 1024 - ROW_LIMIT;

pub(super) enum Shadow {
    Inactive,
    Unavailable,
    Snapshot(Value),
}

impl Shadow {
    pub(super) fn load(paths: &super::state::Paths) -> Self {
        let Ok(mode) = paths.json("identity-mode.json", 4096) else {
            return Self::Inactive;
        };
        if mode["mode"] != "shadow" {
            return Self::Inactive;
        }
        match paths.json("roster.json", 40 * 1024) {
            Ok(snapshot) if valid(&snapshot) => Self::Snapshot(snapshot),
            _ => Self::Unavailable,
        }
    }

    pub(super) fn snapshot(&self) -> Option<&Value> {
        match self {
            Self::Snapshot(snapshot) => Some(snapshot),
            _ => None,
        }
    }
}

fn exact(value: &Value, keys: &[&str]) -> bool {
    value.as_object().is_some_and(|object| {
        object.len() == keys.len() && keys.iter().all(|key| object.contains_key(*key))
    })
}

fn utc(value: &Value) -> Option<time::OffsetDateTime> {
    value
        .as_str()
        .filter(|text| {
            text.len() >= 20 && text.ends_with('Z') && text.as_bytes().get(16) == Some(&b':')
        })
        .and_then(parse_timestamp)
}

fn string(value: &Value, limit: usize) -> bool {
    value
        .as_str()
        .is_some_and(|text| !text.is_empty() && text.encode_utf16().count() <= limit)
}

fn valid(snapshot: &Value) -> bool {
    if !exact(
        snapshot,
        &["schema", "generation", "as_of", "generated_at", "lanes"],
    ) || snapshot["schema"] != "ostrom-roster/v1"
        || !snapshot["generation"]
            .as_u64()
            .is_some_and(|id| (1..=9_007_199_254_740_991).contains(&id))
        || snapshot["generated_at"] != snapshot["as_of"]
        || utc(&snapshot["as_of"]).is_none()
    {
        return false;
    }
    let mut last = "";
    let mut owners = BTreeSet::new();
    snapshot["lanes"].as_array().is_some_and(|lanes| {
        lanes.iter().all(|lane| {
            if !exact(
                lane,
                &[
                    "id",
                    "name",
                    "state",
                    "role",
                    "host",
                    "env",
                    "thread",
                    "harness",
                    "previous_threads",
                    "paths",
                    "repos",
                ],
            ) {
                return false;
            }
            let Some(id) = lane["id"].as_str() else {
                return false;
            };
            if id.is_empty()
                || id.len() > 64
                || id.starts_with('-')
                || id.ends_with('-')
                || id <= last
                || !id
                    .bytes()
                    .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == b'-')
            {
                return false;
            }
            last = id;
            let active = lane["state"] == "active";
            let owned = active && lane["role"] != "observer";
            if !string(&lane["name"], 120)
                || (!active && lane["state"] != "parked")
                || !matches!(
                    lane["role"].as_str(),
                    Some("chief_pm" | "coordinator" | "lane" | "observer")
                )
                || (!lane["harness"].is_null()
                    && !matches!(
                        lane["harness"].as_str(),
                        Some("claude" | "codex" | "antigravity")
                    ))
                || (!active && !lane["harness"].is_null())
                || ["host", "env", "thread"]
                    .into_iter()
                    .any(|key| (!lane[key].is_null() || owned) && !string(&lane[key], usize::MAX))
            {
                return false;
            }
            if owned && !owners.insert((lane["env"].as_str(), lane["thread"].as_str())) {
                return false;
            }
            let mut last_move = None;
            lane["previous_threads"].as_array().is_some_and(|history| {
                history.len() <= 5
                    && history.iter().all(|previous| {
                        let Some(moved_at) = utc(&previous["moved_at"]) else {
                            return false;
                        };
                        if last_move.is_some_and(|latest| moved_at > latest) {
                            return false;
                        }
                        last_move = Some(moved_at);
                        exact(previous, &["env", "thread", "moved_at"])
                            && string(&previous["env"], usize::MAX)
                            && string(&previous["thread"], usize::MAX)
                    })
            }) && [("paths", 256), ("repos", 128)]
                .into_iter()
                .all(|(key, max)| {
                    lane[key].as_array().is_some_and(|list| {
                        list.len() <= 16 && list.iter().all(|value| string(value, max))
                    })
                })
        })
    })
}

pub(super) fn owner<'a>(ctx: &Context<'_>, snapshot: &'a Value) -> Option<&'a Value> {
    let caller = ctx.caller.get().filter(|caller| caller.top())?;
    let environment = ctx.environment.as_deref()?;
    (!ctx.native_worker)
        .then(|| {
            rows(&snapshot["lanes"]).find(|lane| {
                lane["state"] == "active"
                    && lane["role"] != "observer"
                    && lane["env"] == environment
                    && lane["thread"] == caller.id
                    && lane["harness"] == ctx.harness
            })
        })
        .flatten()
}

pub(super) fn observe(ctx: &Context<'_>, _findings: &mut Observations) {
    let shadow = &ctx.roster;
    if matches!(shadow, Shadow::Inactive) {
        return;
    }
    let snapshot = shadow.snapshot();
    let lane = snapshot.and_then(|snapshot| owner(ctx, snapshot));
    let _ = record(
        &ctx.paths.state,
        "caller_role",
        snapshot,
        lane,
        ctx.manager,
        lane.is_some(),
        ctx.manager,
    );
}

pub(super) fn observe_chief(
    ctx: &Context<'_>,
    target: Option<&str>,
    environment: Option<&str>,
    parsed: Option<&super::message::Footer<'_>>,
    eta: bool,
    legacy: bool,
) {
    let shadow = &ctx.roster;
    if matches!(shadow, Shadow::Inactive) {
        return;
    }
    let snapshot = shadow.snapshot();
    let roster_chief = snapshot.and_then(|snapshot| {
        rows(&snapshot["lanes"])
            .find(|lane| lane["state"] == "active" && lane["role"] == "chief_pm")
    });
    let target_chief = roster_chief
        .is_some_and(|lane| field(lane, "thread") == target && field(lane, "env") == environment);
    let policy = &ctx.base()["policy"];
    let legacy_chief = field(&policy["chief_pm"], "thread") == target
        && field(&policy["chief_pm"], "environment") == environment
        && target.is_some()
        && environment.is_some();
    if !target_chief && !legacy_chief {
        return;
    }
    let admitted = !target_chief
        || snapshot.and_then(|snapshot| owner(ctx, snapshot)).is_none()
        || target.zip(roster_chief).is_some_and(|(thread, lane)| {
            super::message::chief_admits(
                thread,
                parsed,
                &lane["previous_threads"],
                eta,
                policy["inbox_intake"]["coordinator"].is_null(),
            )
        });
    let _ = record(
        &ctx.paths.state,
        "chief_footer",
        snapshot,
        roster_chief,
        legacy,
        admitted,
        true,
    );
}

struct Lock(std::path::PathBuf);

impl Drop for Lock {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.0);
    }
}

fn record(
    state: &Path,
    field_name: &str,
    snapshot: Option<&Value>,
    lane: Option<&Value>,
    legacy: bool,
    roster: bool,
    live: bool,
) -> io::Result<()> {
    super::state::trusted_directory(state)?;
    let now = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .map_err(|_| io::ErrorKind::InvalidData)?;
    let lane = lane
        .and_then(|lane| lane["id"].as_str())
        .and_then(nonblank)
        .unwrap_or("unmatched");
    let row = json!({
        "at": now, "field": field_name, "lane": lane, "legacy": legacy, "live": live,
        "generation": snapshot.map(|snapshot| &snapshot["generation"]), "unavailable": snapshot.is_none(),
        "agreement": snapshot.is_some() && legacy == roster, "roster": snapshot.map(|_| roster),
    });
    let bytes = format!("{row}\n");
    if bytes.len() as u64 > ROW_LIMIT {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let lock = state.join("roster-shadow.jsonl.lock");
    fs::create_dir(&lock)?;
    let _lock = Lock(lock);
    let path = state.join("roster-shadow.jsonl");
    let mut options = OpenOptions::new();
    options.append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    match super::state::open(&path) {
        Ok(file) if file.metadata()?.len() >= STOP_BYTES => return Ok(()),
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            options.create_new(true);
        }
        Err(error) => return Err(error),
    }
    let mut file = options.open(path)?;
    if file.metadata()?.is_file() && file.metadata()?.len() < STOP_BYTES {
        file.write_all(bytes.as_bytes())?;
    }
    Ok(())
}
