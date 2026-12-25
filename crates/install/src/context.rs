//! Native context settings derived from the staged Worker bundle.
use super::*;
use std::ops::Range;
use toml_edit::{Document, Item};

const WINDOW: &str = "autoCompactWindow";
const MODEL_PREFIX: &str = "modelSettings.";
const MODEL_SUFFIX: &str = ".autoCompactWindow";
const GATEWAY: &str = "CLAUDE_CODE_MAX_CONTEXT_TOKENS";
const LEGACY_WINDOW: &str = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";
const COMPACT: &str = "model_auto_compact_token_limit";
const CODEX_WINDOW: &str = "model_context_window";
const WORKERS: &str = ".local/state/agent-workbench/workers.json";

type Settings = BTreeMap<String, Value>;
type Edits = BTreeMap<String, Option<Value>>;
type Report = BTreeMap<String, &'static str>;

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct Values {
    claude: Settings,
    codex: Settings,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct Ownership {
    values: Values,
    claude_parents: BTreeSet<Vec<String>>,
}

fn model_key(key: &str) -> Option<&str> {
    key.strip_prefix(MODEL_PREFIX)?
        .strip_suffix(MODEL_SUFFIX)
        .filter(|model| !model.is_empty())
}

fn integer(value: &Value) -> bool {
    value
        .as_i64()
        .is_some_and(|number| (-9_007_199_254_740_991..=9_007_199_254_740_991).contains(&number))
}

impl Values {
    fn validate(&self) -> Result<()> {
        if self.claude.iter().all(|(key, value)| match key.as_str() {
            GATEWAY | LEGACY_WINDOW => value.is_string(),
            _ => (key == WINDOW || model_key(key).is_some()) && integer(value),
        }) && self
            .codex
            .iter()
            .all(|(key, value)| matches!(key.as_str(), COMPACT | CODEX_WINDOW) && integer(value))
        {
            Ok(())
        } else {
            Err("invalid native context ownership metadata".into())
        }
    }

    fn from_bundle(bundle: &[u8]) -> Result<(Self, Vec<String>)> {
        let bundle: Value = serde_json::from_slice(bundle)
            .map_err(|_| "invalid resolved Worker bundle for native context settings")?;
        let base = &bundle["base"];
        let policy = &base["policy"]["context"];
        let max = policy["max_tokens"]
            .as_i64()
            .ok_or("resolved policy is missing context.max_tokens")?;
        let compact = policy["codex_compact_tokens"].as_i64().unwrap_or(max);
        let mut values = Self {
            claude: BTreeMap::from([(WINDOW.into(), Value::from(max))]),
            codex: BTreeMap::from([(COMPACT.into(), Value::from(compact))]),
        };
        if let Some(window) = policy["gateway_window"].as_i64() {
            values
                .claude
                .insert(GATEWAY.into(), window.to_string().into());
        }
        if let Some(window) = policy["codex_window"].as_i64() {
            values.codex.insert(CODEX_WINDOW.into(), window.into());
        }
        let mut notes = Vec::new();
        if let Some(window) = policy["manager_window"].as_i64() {
            let models: BTreeSet<_> = policy["manager_models"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            for model in &models {
                values.claude.insert(
                    format!("{MODEL_PREFIX}{model}{MODEL_SUFFIX}"),
                    window.into(),
                );
            }
            let mut shared = BTreeMap::new();
            for profile in std::iter::once(base).chain(
                bundle["profiles"]
                    .as_object()
                    .into_iter()
                    .flat_map(|p| p.values()),
            ) {
                for (name, tier) in profile["tiers"].as_object().into_iter().flatten() {
                    if !tier["provider"].is_null() {
                        continue;
                    }
                    let model = if tier["harness"] == "claude" {
                        tier["model"].as_str()
                    } else {
                        tier["claude_route"].as_str()
                    };
                    if let Some(model) = model.filter(|model| models.contains(model)) {
                        shared.insert(name, model);
                    }
                }
            }
            for (name, model) in shared {
                notes.push(format!(
                    "{name} tier uses Claude model '{model}' and shares the Manager's {window}-token compaction window"
                ));
            }
        }
        values.validate()?;
        Ok((values, notes))
    }

    pub(super) fn staged(changes: &[Change]) -> Result<Self> {
        let bundle = changes
            .iter()
            .find(|change| change.target == WORKERS)
            .ok_or("missing staged Worker bundle for native context settings")?
            .after
            .bytes()?
            .ok_or("missing staged Worker bundle for native context settings")?;
        let (values, warnings) = Self::from_bundle(&bundle)?;
        for warning in warnings {
            eprintln!("warning: {warning}");
        }
        Ok(values)
    }
}

impl Ownership {
    pub(super) fn is_empty(&self) -> bool {
        self.values.claude.is_empty()
            && self.values.codex.is_empty()
            && self.claude_parents.is_empty()
    }

    pub(super) fn validate(&self) -> Result<()> {
        self.values.validate()?;
        if !self
            .claude_parents
            .is_subset(&claude_parents(&self.values.claude))
        {
            return Err("invalid native Claude context container ownership".into());
        }
        Ok(())
    }

    pub(super) fn legacy(document: &Value) -> Result<Self> {
        let values = match document.get("native") {
            Some(value) if value.is_object() => serde_json::from_value(value.clone())
                .map_err(|_| "invalid legacy native context ownership metadata")?,
            Some(_) => return Err("invalid legacy native context ownership metadata".into()),
            None => Values::default(),
        };
        let result = Self {
            values,
            ..Default::default()
        };
        result.validate()?;
        Ok(result)
    }

    pub(super) fn claude(
        &mut self,
        root: &mut Value,
        desired: &Values,
        action: Action,
    ) -> Result<()> {
        let current = claude_current(root, &self.values.claude, &desired.claude);
        let (owned, edits) = reconcile(
            "claude",
            &current,
            &self.values.claude,
            &desired.claude,
            action,
        )?;
        for (key, edit) in edits {
            let path = claude_path(&key);
            let (leaf, parents) = path.split_last().unwrap();
            let mut map = root.as_object_mut().unwrap();
            for (index, parent) in parents.iter().enumerate() {
                use serde_json::map::Entry;
                let entry = match map.entry(*parent) {
                    Entry::Occupied(entry) => entry.into_mut(),
                    Entry::Vacant(entry) => {
                        self.claude_parents.insert(
                            parents[..=index]
                                .iter()
                                .map(|key| (*key).to_owned())
                                .collect(),
                        );
                        entry.insert(Value::Object(Default::default()))
                    }
                };
                map = entry
                    .as_object_mut()
                    .ok_or("invalid Claude context setting container")?;
            }
            match edit {
                Some(value) => {
                    map.insert((*leaf).into(), value);
                }
                None => {
                    map.remove(*leaf);
                }
            }
        }
        for path in self.claude_parents.clone().into_iter().rev() {
            let (leaf, parents) = path.split_last().unwrap();
            let mut parent = Some(&mut *root);
            for segment in parents {
                parent = parent.and_then(|value| value.get_mut(segment));
            }
            if let Some(map) = parent.and_then(Value::as_object_mut) {
                if map
                    .get(leaf)
                    .and_then(Value::as_object)
                    .is_some_and(|value| value.is_empty())
                {
                    map.remove(leaf);
                }
            }
        }
        let active_parents = claude_parents(&owned);
        self.claude_parents
            .retain(|path| active_parents.contains(path));
        self.values.claude = owned;
        Ok(())
    }

    pub(super) fn codex(&mut self, text: &str, desired: &Values, action: Action) -> Result<String> {
        let (bom, content) = text
            .strip_prefix('\u{feff}')
            .map_or(("", text), |rest| ("\u{feff}", rest));
        let doc = parse_codex(content)?;
        let current = codex_current(&doc);
        let (owned, edits) = reconcile(
            "codex",
            &current,
            &self.values.codex,
            &desired.codex,
            action,
        )?;
        if edits.is_empty() {
            self.values.codex = owned;
            return Ok(text.to_owned());
        }
        let mut patches: Vec<(Range<usize>, String)> = Vec::new();
        let mut inserted = String::new();
        let mut expected = current;
        let newline = content
            .find('\n')
            .filter(|index| content[..*index].ends_with('\r'))
            .map_or("\n", |_| "\r\n");
        for (key, edit) in &edits {
            match edit {
                Some(value) => expected.insert(key.clone(), value.clone()),
                None => expected.remove(key),
            };
            if let Some((name, item)) = doc.get_key_value(key) {
                let range = item.span().ok_or("missing Codex setting source range")?;
                if let Some(value) = edit {
                    patches.push((range, value.to_string()));
                } else {
                    let start = name.span().ok_or("missing Codex setting key range")?.start;
                    let line_start = content[..start].rfind('\n').map_or(0, |index| index + 1);
                    let following = &content[range.end..];
                    let line_end = following
                        .find('\n')
                        .map_or(following.len(), |index| index + 1);
                    if let Some(comment) = following[..line_end].find('#') {
                        patches.push((start..range.end + comment, String::new()));
                    } else {
                        patches.push((line_start..range.end + line_end, String::new()));
                    }
                }
            } else if let Some(value) = edit {
                // Prepend root assignments so existing text and trust separators stay intact.
                inserted.push_str(&format!("{key} = {value}{newline}"));
            }
        }
        patches.sort_by_key(|(range, _)| std::cmp::Reverse(range.start));
        let mut updated = content.to_owned();
        for (range, replacement) in patches {
            updated.replace_range(range, &replacement);
        }
        inserted.push_str(&updated);
        if codex_current(&parse_codex(&inserted)?) != expected {
            return Err("could not verify Codex context setting edits".into());
        }
        self.values.codex = owned;
        Ok(format!("{bom}{inserted}"))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Action {
    Install,
    Migrate,
    Uninstall,
}

fn keys<'a>(old: &'a Settings, desired: &'a Settings) -> BTreeSet<&'a String> {
    old.keys().chain(desired.keys()).collect()
}

fn reconcile(
    client: &str,
    current: &Settings,
    old: &Settings,
    desired: &Settings,
    action: Action,
) -> Result<(Settings, Edits)> {
    let mut owned = Settings::new();
    let mut edits = Edits::new();
    for key in keys(old, desired) {
        let live = current.get(key);
        let previous = old.get(key);
        let wanted = desired.get(key);
        let edited = live.is_some() && live != previous.or(wanted);
        let adopt = action == Action::Install && previous.is_some() && live == wanted;
        if edited && !adopt {
            if action == Action::Uninstall {
                continue;
            }
            return Err(format!("foreign or edited {client} setting: {key}; resolve that value, then run awb install"));
        }
        if let Some(value) = wanted {
            // An identical preexisting setting already works and remains user owned.
            if previous.is_none() && live.is_some() {
                continue;
            }
            owned.insert(key.clone(), value.clone());
        }
        if live != wanted {
            edits.insert(key.clone(), wanted.cloned());
        }
    }
    Ok((owned, edits))
}

fn claude_path(key: &str) -> Vec<&str> {
    match key {
        WINDOW => vec![WINDOW],
        GATEWAY | LEGACY_WINDOW => vec!["env", key],
        _ => vec![
            "modelSettings",
            model_key(key).expect("validated context key"),
            WINDOW,
        ],
    }
}

fn claude_parents(settings: &Settings) -> BTreeSet<Vec<String>> {
    settings
        .keys()
        .flat_map(|key| {
            let path = claude_path(key);
            (1..path.len()).map(move |len| {
                path[..len]
                    .iter()
                    .map(|key| (*key).to_owned())
                    .collect::<Vec<_>>()
            })
        })
        .collect()
}

fn claude_current(root: &Value, old: &Settings, desired: &Settings) -> Settings {
    keys(old, desired)
        .into_iter()
        .filter_map(|key| {
            let path = claude_path(key);
            let mut current = root;
            for segment in path {
                if !current.is_object() {
                    // A scalar parent blocks the leaf, even when the value is numeric.
                    return Some((key.clone(), Value::Null));
                }
                current = current.get(segment)?;
            }
            Some((key.clone(), current.clone()))
        })
        .collect()
}

fn parse_codex(text: &str) -> Result<Document<&str>> {
    Document::parse(text).map_err(|_| "invalid Codex config.toml".into())
}

fn codex_current(doc: &Document<&str>) -> Settings {
    [COMPACT, CODEX_WINDOW]
        .into_iter()
        .filter_map(|key| {
            doc.get(key).map(|item| {
                (
                    key.into(),
                    item.as_integer().map_or(Value::Null, Value::from),
                )
            })
        })
        .collect()
}

fn report(current: &Settings, old: &Settings, desired: &Settings) -> Report {
    keys(old, desired)
        .into_iter()
        .map(|key| {
            let status = match current.get(key) {
                None => "missing",
                Some(value) if old.get(key) == Some(value) || desired.get(key) == Some(value) => {
                    "applied"
                }
                Some(_) => "conflict",
            };
            (key.clone(), status)
        })
        .collect()
}

pub(super) fn status(scope: &Scope, state: &State) -> Result<BTreeMap<&'static str, Report>> {
    let (desired, warnings) = Values::from_bundle(&settings::bundle(&scope.home)?)?;
    for warning in warnings {
        eprintln!("warning: {warning}");
    }
    let claude = document(&scope.snapshot(CLAUDE)?, CLAUDE)?;
    let bytes = scope.snapshot(CODEX_TOML)?.bytes()?.unwrap_or_default();
    let text = std::str::from_utf8(&bytes).map_err(|_| "Codex config.toml must be UTF-8")?;
    let codex = parse_codex(text.strip_prefix('\u{feff}').unwrap_or(text))?;
    let old = &state.context.values;
    Ok(BTreeMap::from([
        (
            "claude",
            report(
                &claude_current(&claude, &old.claude, &desired.claude),
                &old.claude,
                &desired.claude,
            ),
        ),
        (
            "codex",
            report(&codex_current(&codex), &old.codex, &desired.codex),
        ),
    ]))
}

#[cfg(test)]
mod tests;
