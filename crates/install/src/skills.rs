//! Public release data and the instruction spans AWB owns.
use super::*;
use serde_json::{json, Map};

include!(concat!(env!("OUT_DIR"), "/data.rs"));

const SKILLS: &str = ".agents/skills/";
const BEGIN: &str = "<!-- BEGIN agent-workbench -->";
const END: &str = "<!-- END agent-workbench -->";
const CLAUDE_IMPORT: &str = "@~/.agents/AGENTS.md";
const GEMINI_IMPORT: &str = "@[Work instructions](~/.agents/AGENTS.md)";
const CODEX_LINK: &str = "../.agents/AGENTS.md";

pub(super) fn is_public_file(target: &str) -> bool {
    target
        .strip_prefix(SKILLS)
        .is_some_and(|name| DATA.binary_search_by_key(&name, |item| item.0).is_ok())
}

fn skill_names() -> BTreeSet<&'static str> {
    DATA.iter()
        .map(|(name, _)| name.split_once('/').unwrap().0)
        .collect()
}

fn lock_records(root: &mut Value) -> Result<&mut Map<String, Value>> {
    if root.as_object().is_some_and(Map::is_empty) {
        *root = json!({"version":3,"skills":{}});
    }
    if root["version"] != 3 {
        return Err("unsupported .agents/.skill-lock.json version".into());
    }
    root["skills"]
        .as_object_mut()
        .ok_or_else(|| "invalid skills lock entries".into())
}

fn legacy_record(value: &Value, name: &str) -> bool {
    value["source"] == "onsager-ai/agent-workbench"
        && value["sourceType"] == "github"
        && value["skillPath"] == format!("skills/{name}/SKILL.md")
}

pub(super) fn validate_state(state: &State) -> Result<()> {
    let names = skill_names();
    if state.retained_skill_files.iter().any(|target| {
        !is_public_file(target)
            || !matches!(state.artifacts.get(target), Some(Fingerprint::File { .. }))
    }) {
        return Err("invalid retained public skill file".into());
    }
    if state
        .skills_lock_added
        .iter()
        .any(|(name, record)| !names.contains(name.as_str()) || !legacy_record(record, name))
    {
        return Err("invalid managed skill lock ownership".into());
    }
    if state.instructions.block.is_empty() {
        return Err("missing managed instruction ownership".into());
    }
    Ok(())
}

pub(super) fn install(scope: &Scope, state: &mut State, changes: &mut Vec<Change>) -> Result<()> {
    let before_lock = scope.snapshot(SKILL_LOCK)?;
    state.skills_lock_created |= before_lock == Snapshot::Missing;
    let mut lock = document(&before_lock, SKILL_LOCK)?;
    let records = lock_records(&mut lock)?;
    let names = skill_names();
    let selected: BTreeSet<&str> = names
        .iter()
        .copied()
        .filter(|name| {
            state.skills_lock_added.contains_key(*name)
                || records
                    .get(*name)
                    .is_some_and(|record| legacy_record(record, name))
        })
        .collect();
    let selected = if selected.is_empty() { names } else { selected };

    for name in &selected {
        let record = json!({
            "source":"onsager-ai/agent-workbench",
            "sourceType":"github",
            "skillPath":format!("skills/{name}/SKILL.md"),
            "awbRelease":VERSION
        });
        match records.get(*name) {
            Some(old) if state.skills_lock_added.contains_key(*name) => {
                if state.skills_lock_added.get(*name) != Some(old) {
                    return Err(format!("owned skill lock entry was edited: {name}"));
                }
                let mut retained = old.clone();
                retained["awbRelease"] = json!(VERSION);
                records.insert((*name).into(), retained.clone());
                state.skills_lock_added.insert((*name).into(), retained);
            }
            Some(old) if !legacy_record(old, name) => {
                return Err(format!(
                    "skill {name} has an independent source; resolve its lock entry"
                ));
            }
            Some(_) => {} // Keep the existing source, pin and other Skills CLI metadata.
            None => {
                let mut record = state
                    .skills_lock_added
                    .get(*name)
                    .cloned()
                    .unwrap_or(record);
                record["awbRelease"] = json!(VERSION);
                records.insert((*name).into(), record.clone());
                state.skills_lock_added.insert((*name).into(), record);
            }
        }
    }
    for (name, bytes) in DATA {
        let skill = name.split_once('/').unwrap().0;
        let target = format!("{SKILLS}{name}");
        if !selected.contains(skill) {
            if state.artifacts.contains_key(&target) {
                return Err(format!("skill selection changed for owned file {target}"));
            }
            continue;
        }
        let old = scope.snapshot(&target)?;
        let owned = state.artifacts.get(&target);
        let current = old.bytes()?;
        if owned.is_some_and(|record| old != Snapshot::Missing && !record.matches(&old)) {
            return Err(format!("owned public skill file was edited: {target}"));
        }
        if owned.is_none() {
            if current.as_deref() == Some(*bytes) {
                // Universal npm packages embed their skill data. Preserve the
                // exact installed fingerprint for a future reviewed upgrade.
                if !state.skills_lock_added.contains_key(skill) {
                    state.artifacts.insert(target.clone(), old.fingerprint()?);
                    state.retained_skill_files.insert(target);
                }
                continue;
            }
            if current.is_some() {
                return Err(format!("cannot replace independently installed or edited public skill file {target}; preserve it and reconcile the source first"));
            }
        }
        let next = Snapshot::file(bytes, old.file_mode(0o644));
        state.artifacts.insert(target.clone(), next.fingerprint()?);
        changes.push(Change {
            target,
            before: old,
            after: next,
        });
    }
    if before_lock == Snapshot::Missing || document(&before_lock, SKILL_LOCK)? != lock {
        let after = Snapshot::file(&json_bytes(&lock)?, before_lock.file_mode(0o600));
        changes.push(Change {
            target: SKILL_LOCK.into(),
            before: before_lock,
            after,
        });
    }
    Ok(())
}

pub(super) fn verify(scope: &Scope, state: &State) -> Result<()> {
    let before = scope.snapshot(SKILL_LOCK)?;
    if before == Snapshot::Missing {
        return Err("skills lock is missing".into());
    }
    let mut root = document(&before, SKILL_LOCK)?;
    let records = lock_records(&mut root)?;
    let selected: BTreeSet<&str> = skill_names()
        .into_iter()
        .filter(|name| {
            records
                .get(*name)
                .is_some_and(|entry| legacy_record(entry, name))
        })
        .collect();
    if selected.is_empty() {
        return Err("no public release skills in the lock".into());
    }
    for (name, record) in &state.skills_lock_added {
        if records.get(name) != Some(record) {
            return Err(format!("owned skill lock entry differs: {name}"));
        }
    }
    if state.release == VERSION {
        for (name, bytes) in DATA {
            if selected.contains(name.split_once('/').unwrap().0)
                && scope
                    .snapshot(&format!("{SKILLS}{name}"))?
                    .bytes()?
                    .as_deref()
                    != Some(*bytes)
            {
                return Err(format!("installed public release data differs: {name}"));
            }
        }
    }
    Ok(())
}

pub(super) fn uninstall(scope: &Scope, state: &State, changes: &mut Vec<Change>) -> Result<()> {
    if state.skills_lock_added.is_empty() {
        return Ok(());
    }
    let before = scope.snapshot(SKILL_LOCK)?;
    if before == Snapshot::Missing {
        return Ok(());
    }
    let mut lock = document(&before, SKILL_LOCK)?;
    let records = lock_records(&mut lock)?;
    let mut changed = false;
    for (name, owned) in &state.skills_lock_added {
        if records.get(name.as_str()) == Some(owned) {
            records.remove(name.as_str());
            changed = true;
        }
    }
    if changed {
        let empty = lock["skills"].as_object().is_some_and(Map::is_empty)
            && lock.as_object().is_some_and(|root| root.len() == 2);
        let after = if state.skills_lock_created && empty {
            Snapshot::Missing
        } else {
            Snapshot::file(&json_bytes(&lock)?, before.file_mode(0o600))
        };
        changes.push(Change {
            target: SKILL_LOCK.into(),
            before,
            after,
        });
    }
    Ok(())
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Instructions {
    block: String,
    shared_created: bool,
    claude: Import,
    gemini: Import,
    #[serde(default)]
    gemini_selected: bool,
    codex: Option<Fingerprint>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Import {
    owned: bool,
    created: bool,
    separator: bool,
}

fn template() -> &'static str {
    include_str!("../../../skills/workbench-setup/assets/AGENTS.md")
}

fn block() -> String {
    format!(
        "{BEGIN}\n{}\n{END}\n",
        template().trim_end_matches(['\r', '\n'])
    )
}

fn lines(data: &[u8]) -> impl Iterator<Item = &[u8]> {
    data.split_inclusive(|byte| *byte == b'\n')
}

fn logical_line(bytes: &[u8]) -> &[u8] {
    let bytes = bytes.strip_suffix(b"\n").unwrap_or(bytes);
    bytes.strip_suffix(b"\r").unwrap_or(bytes)
}

fn bounded_span(data: &[u8]) -> Result<Option<std::ops::Range<usize>>> {
    let mut start = None;
    let mut range = None;
    let mut offset = 0;
    for line in lines(data) {
        match logical_line(line) {
            marker if marker == BEGIN.as_bytes() => {
                if start.is_some() || range.is_some() {
                    return Err("multiple shared AWB instruction blocks".into());
                }
                start = Some(offset);
            }
            marker if marker == END.as_bytes() => {
                let from = start.take().ok_or("unmatched AWB end marker")?;
                range = Some(from..offset + line.len());
            }
            _ => {}
        }
        offset += line.len();
    }
    if start.is_some() {
        return Err("unmatched AWB start marker".into());
    }
    Ok(range)
}

fn import_change(
    scope: &Scope,
    target: &str,
    line: &str,
    mut record: Import,
    install: bool,
    changes: &mut Vec<Change>,
) -> Result<Import> {
    let before = scope.snapshot(target)?;
    let mut bytes = before.bytes()?.unwrap_or_default();
    let mut offset = 0;
    let positions: Vec<_> = lines(&bytes)
        .filter_map(|part| {
            let start = offset;
            offset += part.len();
            (logical_line(part) == line.as_bytes()).then_some(start..offset)
        })
        .collect();
    if positions.len() > 1 {
        return Err(format!("duplicate instruction import in {target}"));
    }
    if install && positions.is_empty() {
        let separator = !bytes.is_empty() && !bytes.ends_with(b"\n");
        if separator {
            bytes.push(b'\n');
        }
        bytes.extend_from_slice(line.as_bytes());
        bytes.push(b'\n');
        record = Import {
            owned: true,
            created: before == Snapshot::Missing || record.created,
            separator,
        };
    } else if !install && record.owned {
        if let Some(position) = positions.first() {
            let mut span = position.clone();
            if record.separator
                && span.end == bytes.len()
                && span.start > 0
                && bytes[span.start - 1] == b'\n'
            {
                span.start -= 1;
            }
            bytes.drain(span);
        } else {
            return Ok(record);
        }
    } else {
        return Ok(record);
    }
    let after = if record.created && bytes.is_empty() {
        Snapshot::Missing
    } else {
        Snapshot::file(&bytes, before.file_mode(0o600))
    };
    changes.push(Change {
        target: target.into(),
        before,
        after,
    });
    Ok(record)
}

pub(super) fn plan_instructions(
    scope: &Scope,
    state: &mut State,
    legacy: Option<&Value>,
    agy: bool,
    uninstall: bool,
    changes: &mut Vec<Change>,
) -> Result<()> {
    if !uninstall && scope.snapshot(CODEX_OVERRIDE)? != Snapshot::Missing {
        return Err(format!("active Codex override at {CODEX_OVERRIDE} takes precedence; reconcile the override with the shared instructions before setup"));
    }
    let before = scope.snapshot(SHARED)?;
    let mut text = before.bytes()?.unwrap_or_default();
    let record = &mut state.instructions;
    let prior_block = legacy
        .and_then(|value| value["block_text"].as_str())
        .unwrap_or(&record.block);
    let range = bounded_span(&text)?;
    let desired = block();
    match range {
        Some(range) => {
            if &text[range.clone()] != prior_block.as_bytes() {
                return Err(format!(
                    "owned or unrecognized shared instruction block differs in {SHARED}"
                ));
            }
            text.splice(
                range,
                if uninstall {
                    "".bytes()
                } else {
                    desired.bytes()
                },
            );
        }
        None if !uninstall && !prior_block.is_empty() && before != Snapshot::Missing => {
            return Err(format!(
                "managed markers were removed from {SHARED}; restore them before setup"
            ));
        }
        None if !uninstall => {
            text.splice(0..0, desired.bytes());
        }
        None => {}
    }
    if !uninstall {
        record.block = desired;
        record.shared_created |= before == Snapshot::Missing
            || legacy.is_some_and(|old| old["created"]["shared"] == true);
    }
    let after = if text.is_empty() && (record.shared_created || before == Snapshot::Missing) {
        Snapshot::Missing
    } else {
        Snapshot::file(&text, before.file_mode(0o600))
    };
    if before != after {
        changes.push(Change {
            target: SHARED.into(),
            before,
            after,
        });
    }

    if let Some(old) = legacy {
        record.claude = Import {
            owned: old["claude_import"]["owned"] == true || old["import_added"] == true,
            created: old["created"]["claude"] == true,
            separator: old["import_suffix"]
                .as_str()
                .is_some_and(|text| text.starts_with('\n')),
        };
        if old["antigravity_import"]["owned"] == true {
            record.gemini = Import {
                owned: true,
                created: old["antigravity_import"]["created"] == true,
                separator: old["antigravity_import"]["separator"] == true,
            };
        }
    }
    record.claude = import_change(
        scope,
        CLAUDE_DOC,
        CLAUDE_IMPORT,
        record.claude.clone(),
        !uninstall,
        changes,
    )?;
    record.gemini_selected |= agy;
    if record.gemini_selected || record.gemini.owned {
        record.gemini = import_change(
            scope,
            GEMINI_DOC,
            GEMINI_IMPORT,
            record.gemini.clone(),
            !uninstall,
            changes,
        )?;
    }

    let before = scope.snapshot(CODEX_DOC)?;
    let expected_link = Snapshot::Link {
        target: CODEX_LINK.into(),
    };
    let ours = record
        .codex
        .as_ref()
        .is_some_and(|owned| owned.matches(&before))
        || legacy.is_some_and(|old| {
            if cfg!(windows) {
                before
                    .bytes()
                    .ok()
                    .flatten()
                    .is_some_and(|bytes| old["codex_hash"] == hash(&bytes))
            } else {
                before == expected_link
            }
        });
    if uninstall {
        if ours {
            changes.push(Change {
                target: CODEX_DOC.into(),
                before,
                after: Snapshot::Missing,
            });
        }
        return Ok(());
    }
    if record.codex.is_some() && before != Snapshot::Missing && !ours {
        return Err(format!("owned Codex instructions were edited: {CODEX_DOC}"));
    }
    if before != Snapshot::Missing && !ours {
        if before == expected_link {
            return Ok(()); // A correct, independently managed link stays independently managed.
        }
        return Err(format!("existing Codex instructions in {CODEX_DOC}; include the shared instructions manually before setup"));
    }
    let after = if cfg!(windows) {
        Snapshot::file(&text, before.file_mode(0o600))
    } else {
        expected_link
    };
    record.codex = Some(after.fingerprint()?);
    changes.push(Change {
        target: CODEX_DOC.into(),
        before,
        after,
    });
    Ok(())
}

pub(super) fn verify_instructions(scope: &Scope, state: &State) -> Result<()> {
    if scope.snapshot(CODEX_OVERRIDE)? != Snapshot::Missing {
        return Err(format!(
            "active Codex override at {CODEX_OVERRIDE} takes precedence over shared instructions"
        ));
    }
    let bytes = scope
        .snapshot(SHARED)?
        .bytes()?
        .ok_or("missing shared instructions")?;
    let span = bounded_span(&bytes)?.ok_or("missing managed instruction block")?;
    let record = &state.instructions;
    if &bytes[span] != record.block.as_bytes() {
        return Err("managed shared instructions differ from installed ownership state".into());
    }
    let claude = scope.snapshot(CLAUDE_DOC)?.bytes()?.unwrap_or_default();
    if lines(&claude)
        .filter(|line| logical_line(line) == CLAUDE_IMPORT.as_bytes())
        .count()
        != 1
    {
        return Err("Claude shared instruction import is absent or duplicated".into());
    }
    if record.gemini_selected || record.gemini.owned {
        let gemini = scope.snapshot(GEMINI_DOC)?.bytes()?.unwrap_or_default();
        if lines(&gemini)
            .filter(|line| logical_line(line) == GEMINI_IMPORT.as_bytes())
            .count()
            != 1
        {
            return Err("Antigravity shared instruction import is absent or duplicated".into());
        }
    }
    let codex = scope.snapshot(CODEX_DOC)?;
    if match &record.codex {
        Some(owned) => !owned.matches(&codex),
        None => {
            codex
                != (Snapshot::Link {
                    target: CODEX_LINK.into(),
                })
        }
    } {
        return Err("Codex shared instructions are missing or edited".into());
    }
    Ok(())
}
