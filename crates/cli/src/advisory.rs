//! Advisory evaluation and local revisions.
use policy::{evaluate, Finding, Observation, Policy, Sources};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::env;
use std::error::Error;
use std::fs::{self, File};
use std::io;
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

use crate::run_managed;

#[path = "inspection.rs"]
mod inspection;

type Result<T> = std::result::Result<T, Box<dyn Error>>;
const USAGE: &str = "awb policy preview RULES.yml CONTEXT.json | approve REV DIGEST | apply REV CONTEXT.json | inspect CONTEXT.json | history | rollback REV CONTEXT.json\n\
    awb policy evaluate  (read evaluation JSON from stdin)\n\
    awb policy managed TARGET SCOPE ROLE STATE_DIR  (read authenticated publication and facts JSON from stdin)\n\
    awb policy schema  (print the agent policy JSON Schema)\n\
    awb policy check [FILE [RESTRICTION...]]  (compile a draft without applying it)\n\
    awb policy guard [--t3-run RUN_ID] HARNESS ROLE WORKSPACE FILE [RESTRICTION...]  (print a pinned PreToolUse filter, no grants)\n\
      FILE defaults to $AWB_HOME/agents.yml or ~/.awb/agents.yml.";

fn awb_home(explicit: Option<PathBuf>) -> Option<PathBuf> {
    explicit
        .or_else(|| env::var_os("AWB_HOME").map(PathBuf::from))
        .or_else(|| env::home_dir().map(|path| path.join(".awb")))
        .filter(|root| root.is_absolute())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EvaluationInput {
    role: String,
    #[serde(deserialize_with = "policy::deserialize_sources")]
    sources: Sources,
    #[serde(rename = "agents", deserialize_with = "Policy::from_agents")]
    policy: Policy,
    observations: Vec<Observation>,
}

fn evaluate_stdin() -> Result<Value> {
    let input: EvaluationInput =
        serde_json::from_reader(io::stdin().lock()).map_err(|_| "invalid evaluation input")?;
    let findings = evaluate(
        &input.policy,
        &input.sources,
        &input.role,
        &input.observations,
    )?;
    Ok(json!({"findings": findings}))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Context {
    scope: String,
    role: String,
    #[serde(deserialize_with = "policy::deserialize_sources")]
    sources: Sources,
    observations: Box<serde_json::value::RawValue>,
    #[serde(default)]
    denied: Vec<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Candidate {
    revision: usize,
    base: usize,
    restore_from: Option<usize>,
    scope: String,
    role: String,
    sources: Sources,
    policy: Policy,
}

impl Candidate {
    fn digest(&self) -> Result<String> {
        Ok(format!("{:x}", Sha256::digest(serde_json::to_vec(self)?)))
    }

    fn findings(&self, context: &Context) -> Result<Vec<Finding>> {
        if context.scope != self.scope || context.role != self.role {
            return Err("scope or role changed; preview again".into());
        }
        self.policy.check_visibility(&self.role, &context.denied)?;
        if context.sources != self.sources {
            return Err("source contract changed; preview again".into());
        }
        let raw = context.observations.get();
        let items: Vec<Observation> = serde_json::from_str(raw).map_err(|_| "invalid data")?;
        Ok(evaluate(&self.policy, &self.sources, &self.role, &items)?)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Entry {
    candidate: Candidate,
    digest: String,
    approved_at: Option<String>,
    applied_at: Option<String>,
}

fn now() -> Result<String> {
    Ok(OffsetDateTime::now_utc().format(&Rfc3339)?)
}

fn context(file: &str) -> Result<Context> {
    let ctx: Context =
        serde_json::from_reader(File::open(file)?).map_err(|_| "invalid local context")?;
    if ctx.scope.trim().is_empty() {
        return Err("missing local scope".into());
    }
    Ok(ctx)
}

fn lookup(history: &[Entry], revision: usize) -> Result<&Entry> {
    let entry = history
        .get(revision.checked_sub(1).ok_or("invalid revision")?)
        .ok_or("unknown revision")?;
    if entry.candidate.revision != revision || entry.digest != entry.candidate.digest()? {
        return Err("revision or digest mismatch".into());
    }
    Ok(entry)
}

fn preview(
    history: &mut Vec<Entry>,
    base: usize,
    mut policy: Policy,
    restore_from: Option<usize>,
    ctx: Context,
) -> Result<Value> {
    if base > 0 {
        let active = &lookup(history, base)?.candidate;
        if active.scope != ctx.scope || active.role != ctx.role {
            return Err("use a separate AWB home for a different scope or role".into());
        }
    }
    // The local writer owns only this role. Never adopt another role's settings.
    policy.agents.retain(|role, _| role == &ctx.role);
    let candidate = Candidate {
        revision: history.len() + 1,
        base,
        restore_from,
        scope: ctx.scope.clone(),
        role: ctx.role.clone(),
        sources: ctx.sources.clone(),
        policy,
    };
    let findings = candidate.findings(&ctx)?;
    let digest = candidate.digest()?;
    let result = json!({
        "revision": candidate.revision, "base": base, "digest": digest,
        "candidate": candidate, "findings": findings, "permissionChanges": []
    });
    // Store the reviewed settings only. Observations can be private and go stale.
    history.push(Entry {
        candidate,
        digest,
        approved_at: None,
        applied_at: None,
    });
    Ok(result)
}

fn command(args: &[&str], history: &mut Vec<Entry>) -> Result<Value> {
    let active = history
        .iter()
        .rposition(|e| e.applied_at.is_some())
        .map_or(0, |i| i + 1);
    if active > 0 {
        lookup(history, active)?;
    }
    match args {
        ["preview", rules, facts] => {
            let policy = serde_yaml::from_reader(File::open(rules)?)?;
            preview(history, active, policy, None, context(facts)?)
        }
        ["rollback", id, facts] => {
            let revision = id.parse()?;
            let old = lookup(history, revision)?;
            if old.applied_at.is_none() || revision >= active {
                return Err("choose an earlier applied revision".into());
            }
            let ctx = context(facts)?;
            if ctx.scope != old.candidate.scope || ctx.role != old.candidate.role {
                return Err("cannot restore settings for a different scope or role".into());
            }
            let policy = old.candidate.policy.clone();
            preview(history, active, policy, Some(revision), ctx)
        }
        ["approve", id, digest] => {
            let revision = id.parse()?;
            let entry = lookup(history, revision)?;
            if entry.digest != *digest || entry.candidate.base != active {
                return Err("digest or base changed; review a new preview".into());
            }
            let entry = &mut history[revision - 1];
            if entry.approved_at.is_none() {
                entry.approved_at = Some(now()?);
            }
            Ok(json!({"revision": revision, "approvedAt": entry.approved_at}))
        }
        ["apply", id, facts] => {
            let revision = id.parse()?;
            let entry = lookup(history, revision)?;
            if entry.approved_at.is_none() || entry.candidate.base != active {
                return Err("approval missing or stale base; inspect history".into());
            }
            let findings = entry.candidate.findings(&context(facts)?)?;
            let applied = now()?;
            history[revision - 1].applied_at = Some(applied.clone());
            Ok(json!({"revision": revision, "appliedAt": applied, "findings": findings}))
        }
        ["inspect", facts] => {
            if active == 0 {
                return Err("no local revision applied".into());
            }
            let entry = lookup(history, active)?;
            let findings = entry.candidate.findings(&context(facts)?)?;
            Ok(json!({
                "revision": active, "appliedAt": entry.applied_at,
                "scope": entry.candidate.scope, "role": entry.candidate.role,
                "findings": findings
            }))
        }
        ["history"] => Ok(json!({"applied": active, "history": history})),
        _ => Err(USAGE.into()),
    }
}

fn run_local(dir: &Path, args: &[&str]) -> Result<Value> {
    // A single open of the atomically published journal observes one revision.
    // Only writers need to serialize their read-modify-replace sequence.
    let writer = match args {
        ["history"] | ["inspect", _] => None,
        [operation, _, _] if policy::builtins::mutates_policy_journal(operation) => {
            fs::create_dir_all(dir)?;
            let lock = File::options()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(dir.join("policy.lock"))?;
            lock.try_lock()?;
            Some(lock)
        }
        _ => return Err(USAGE.into()),
    };
    let file = dir.join("history.json");
    let mut history: Vec<Entry> = match File::open(&file) {
        Ok(f) => serde_json::from_reader(f)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(e) => return Err(e.into()),
    };
    let result = command(args, &mut history)?;
    if writer.is_some() {
        let mut pending = NamedTempFile::new_in(dir)?;
        serde_json::to_writer(&mut pending, &history)?;
        pending.as_file().sync_all()?;
        pending.persist(file)?;
    }
    Ok(result)
}

/// Execute policy commands and preserve the CLI's JSON and error contracts.
pub fn run(args: &[String]) -> i32 {
    let (selected_home, args) = match args {
        [flag, home, tail @ ..] if flag == "--home" => (Some(home.as_str()), tail),
        _ => (None, args),
    };
    let home = selected_home.map(|path| Path::new(path).join(".awb"));
    let words: Vec<&str> = args.iter().map(String::as_str).collect();
    if matches!(
        words.as_slice(),
        ["--help" | "-h"] | ["schema" | "check" | "guard", "--help" | "-h"]
    ) {
        println!("{USAGE}");
        return 0;
    }
    let result = match words.as_slice() {
        ["evaluate"] => evaluate_stdin(),
        ["managed", target, scope, role, dir] => {
            run_managed(target, scope, role, Path::new(dir), io::stdin().lock())
        }
        ["schema"] => schema::agent_schema().map_err(Into::into),
        ["guard", "--t3-run", run, harness, role, workspace, file, restrictions @ ..] => {
            inspection::guard(
                harness,
                role,
                workspace,
                file,
                restrictions,
                selected_home,
                Some(run),
            )
            .map_err(Into::into)
        }
        ["guard", harness, role, workspace, file, restrictions @ ..] => inspection::guard(
            harness,
            role,
            workspace,
            file,
            restrictions,
            selected_home,
            None,
        )
        .map_err(Into::into),
        ["check"] => match awb_home(home) {
            Some(root) => inspection::check(&root.join("agents.yml"), &[]).map_err(Into::into),
            None => Err("an absolute AWB home is required to find agents.yml".into()),
        },
        ["check", file, restrictions @ ..] => {
            inspection::check(Path::new(file), restrictions).map_err(Into::into)
        }
        ["evaluate" | "managed" | "schema" | "guard", ..] => Err(format!("Usage: {USAGE}").into()),
        _ => match awb_home(home) {
            Some(root) => run_local(&root.join("advisories/local"), &words),
            None => Err(format!("an absolute AWB home is required. Usage: {USAGE}").into()),
        },
    };
    match result {
        Ok(result) => {
            println!("{result}");
            0
        }
        Err(error) => {
            eprintln!("awb: {error}");
            1
        }
    }
}
