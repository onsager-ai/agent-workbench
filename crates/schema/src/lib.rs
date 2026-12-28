//! Typed declarations for AWB agent policy layers.
use serde::de::{self, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::marker::PhantomData;

mod document;
pub use document::agent_schema;

pub const TASK_ASSIGNMENT: &str = "$task.assignment";
pub const TASK_BRANCH: &str = "$task.branch";
pub const TASK_BUILD: &str = "$task.build";
pub const TASK_PULL_REQUEST: &str = "$task.pull-request";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct PolicyLayer {
    #[serde(
        default,
        deserialize_with = "nonempty",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub extends: Vec<String>,
    #[serde(default, deserialize_with = "unique_map")]
    pub rules: BTreeMap<String, String>,
    #[serde(default, deserialize_with = "unique_map")]
    pub resources: BTreeMap<String, ResourceDecl>,
    #[serde(default, deserialize_with = "unique_map")]
    pub agents: BTreeMap<String, Agent>,
    #[serde(default, deserialize_with = "unique_map")]
    pub connections: BTreeMap<String, ConnectionPin>,
    #[serde(default)]
    pub defaults: Defaults,
}

impl PolicyLayer {
    pub fn from_yaml(input: &str) -> Result<Self, String> {
        let layer: Self = serde_yaml::from_str(input).map_err(|error| error.to_string())?;
        layer.validate_shape()?;
        Ok(layer)
    }

    pub fn validate_shape(&self) -> Result<(), String> {
        if self.extends.len() > 1 || self.extends.iter().any(|name| name != "awb/recommended") {
            return Err("extends: expected only awb/recommended".into());
        }
        for (name, setting) in &self.rules {
            if name != "github-polling" || !matches!(setting.as_str(), "warn" | "off") {
                return Err(format!("rules.{name}: invalid built-in advisory setting"));
            }
        }
        for (name, pin) in &self.connections {
            valid_name("connections", name)?;
            if pin.expect.host.trim().is_empty() || pin.expect.scope.trim().is_empty() {
                return Err(format!(
                    "connections.{name}: expected nonempty host and scope"
                ));
            }
        }
        for name in self.resources.keys() {
            valid_name("resources", name)?;
        }
        if let Some(run) = &self.defaults.run {
            run.validate("defaults.run")?;
        }
        for (name, agent) in &self.agents {
            valid_name("agents", name)?;
            if agent
                .owns
                .as_deref()
                .is_some_and(|value| value.trim().is_empty())
                || agent
                    .access
                    .as_deref()
                    .is_some_and(|value| value != "read-only")
            {
                return Err(format!("agents.{name}: invalid owns or access"));
            }
            if let Some(run) = &agent.run {
                if name == "manager" {
                    return Err("agents.manager: run is only available to workers".into());
                }
                run.validate(&format!("agents.{name}.run"))?;
            }
            let mut categories = BTreeSet::new();
            for default in &agent.defaults {
                if default.resource.trim().is_empty()
                    || default.action.trim().is_empty()
                    || default.action == "delegate"
                    || !categories.insert((&default.resource, &default.action))
                {
                    return Err(format!(
                        "agents.{name}.defaults: invalid or repeated category"
                    ));
                }
            }
            for grant in agent.can.iter().flatten() {
                grant.validate(name)?;
            }
            for (index, denial) in agent.deny.iter().enumerate() {
                if agent.deny[..index].contains(denial) {
                    return Err(format!("agents.{name}.deny: repeated denial"));
                }
                match denial {
                    Deny::Scoped(scoped) => scoped.resource.validate()?,
                    Deny::Effect(effect)
                        if !matches!(
                            effect.effect.as_str(),
                            "deletes" | "deploys" | "publishes" | "reveals-secrets"
                        ) =>
                    {
                        return Err(format!("agents.{name}.deny: unknown effect"));
                    }
                    _ => {}
                }
            }
            for (rule, advisory) in &agent.rules {
                valid_name("rules", rule)?;
                advisory.resource.validate()?;
                if advisory.warn.trim().is_empty()
                    || advisory.when.is_empty()
                    || !unique(&advisory.when)
                {
                    return Err(format!("agents.{name}.rules.{rule}: invalid warn or when"));
                }
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct Defaults {
    #[serde(
        default,
        deserialize_with = "non_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub run: Option<RunChoice>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConnectionPin {
    pub expect: ConnectionIdentity,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConnectionIdentity {
    pub host: String,
    pub scope: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResourceDecl {
    #[serde(rename = "type")]
    pub type_name: String,
    #[serde(
        default,
        deserialize_with = "non_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub connection: Option<String>,
    #[serde(
        default,
        deserialize_with = "non_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub id: Option<String>,
    #[serde(
        default,
        deserialize_with = "non_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub root: Option<String>,
    #[serde(
        default,
        deserialize_with = "non_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub path: Option<String>,
    #[serde(
        default,
        deserialize_with = "non_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub base: Option<String>,
    #[serde(
        default,
        deserialize_with = "non_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub head: Option<String>,
    #[serde(
        default,
        deserialize_with = "non_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub digest: Option<String>,
}

pub fn valid_digest(value: &str) -> bool {
    value.strip_prefix("sha256:").is_some_and(|hex| {
        hex.len() == 64
            && hex
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct Agent {
    #[serde(
        default,
        deserialize_with = "non_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub owns: Option<String>,
    #[serde(
        default,
        deserialize_with = "non_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub access: Option<String>,
    #[serde(
        default,
        deserialize_with = "non_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub can: Option<Vec<Grant>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub defaults: Vec<ActionDefault>,
    #[serde(default)]
    pub deny: Vec<Deny>,
    #[serde(default, deserialize_with = "unique_map")]
    pub rules: BTreeMap<String, Advisory>,
    #[serde(
        default,
        deserialize_with = "non_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub run: Option<RunChoice>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ActionDefault {
    /// Exact catalog resource type.
    pub resource: String,
    pub action: String,
    pub effect: DefaultEffect,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DefaultEffect {
    Allow,
    Deny,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Grant {
    pub action: String,
    pub resource: Targets,
    #[serde(
        default,
        deserialize_with = "nonempty",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub when: Vec<String>,
    #[serde(
        default,
        deserialize_with = "non_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub limit: Option<u32>,
    #[serde(
        default,
        deserialize_with = "non_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub role: Option<String>,
}

impl Grant {
    fn validate(&self, role: &str) -> Result<(), String> {
        for target in self.resource.iter() {
            target.validate()?;
        }
        if let Targets::Many(targets) = &self.resource {
            if !unique(targets) {
                return Err(format!("agents.{role}.can: repeated resource"));
            }
        }
        if self.action == "delegate" {
            let Some(worker) = self.role.as_deref() else {
                return Err(format!(
                    "agents.{role}.can: delegate requires a worker role"
                ));
            };
            valid_name("worker role", worker)?;
            if !matches!(&self.resource, Targets::One(Target::Task(selector))
                if selector == TASK_ASSIGNMENT)
                || matches!(worker, "manager" | "*")
                || worker == role
            {
                return Err(format!(
                    "agents.{role}.can: invalid delegate target or worker role"
                ));
            }
        } else if self.role.is_some() {
            return Err(format!(
                "agents.{role}.can: role is valid only for delegate"
            ));
        }
        if !unique(&self.when)
            || self.when.iter().any(|fact| {
                !matches!(
                    (self.action.as_str(), fact.as_str()),
                    ("push", "reviewed") | ("deploy", "change-window")
                )
            })
        {
            return Err(format!(
                "agents.{role}.can.when: unsupported additional fact"
            ));
        }
        if self
            .limit
            .is_some_and(|limit| self.action != "retry" || limit > 1)
        {
            return Err(format!(
                "agents.{role}.can.limit: expected 0 or 1 for retry"
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Targets {
    One(Target),
    Many(Vec<Target>),
}

impl Targets {
    pub fn iter(&self) -> impl Iterator<Item = &Target> {
        match self {
            Self::One(target) => std::slice::from_ref(target).iter(),
            Self::Many(targets) => targets.iter(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(untagged)]
pub enum Target {
    Task(String),
    Named(String),
}

impl Target {
    pub fn as_str(&self) -> &str {
        match self {
            Self::Task(value) | Self::Named(value) => value,
        }
    }

    fn validate(&self) -> Result<(), String> {
        match self {
            Self::Task(value)
                if matches!(
                    value.as_str(),
                    TASK_ASSIGNMENT | TASK_BRANCH | TASK_BUILD | TASK_PULL_REQUEST
                ) =>
            {
                Ok(())
            }
            Self::Task(value) => Err(format!("unknown task selector {value}")),
            Self::Named(value) => valid_name("resource", value),
        }
    }
}

impl<'de> Deserialize<'de> for Target {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = String::deserialize(deserializer)?;
        let target = if value.starts_with("$task.") {
            Self::Task(value)
        } else {
            Self::Named(value)
        };
        target.validate().map_err(de::Error::custom)?;
        Ok(target)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Deny {
    Action(String),
    Scoped(ScopedDeny),
    Effect(EffectDeny),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ScopedDeny {
    pub action: String,
    pub resource: Target,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EffectDeny {
    pub effect: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Advisory {
    pub resource: Target,
    pub when: Vec<String>,
    pub warn: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunChoice {
    #[serde(
        default,
        deserialize_with = "non_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub via: Option<String>,
    #[serde(
        default,
        deserialize_with = "non_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub instance: Option<String>,
    pub harness: String,
    #[serde(
        default,
        deserialize_with = "non_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub llm_provider: Option<String>,
    pub model: String,
    #[serde(default, deserialize_with = "unique_map")]
    pub options: BTreeMap<String, serde_yaml::Value>,
}

impl RunChoice {
    fn validate(&self, path: &str) -> Result<(), String> {
        let valid_route = match self.via.as_deref() {
            Some("t3") => self
                .instance
                .as_deref()
                .is_some_and(|value| !value.trim().is_empty()),
            None | Some("native") => self.instance.is_none(),
            _ => false,
        };
        if !valid_route
            || !matches!(self.harness.as_str(), "codex" | "claude" | "antigravity")
            || self.model.trim().is_empty()
            || self
                .llm_provider
                .as_deref()
                .is_some_and(|value| value.trim().is_empty())
        {
            return Err(format!("{path}: invalid execution settings"));
        }
        Ok(())
    }
}

fn valid_name(path: &str, name: &str) -> Result<(), String> {
    if name.is_empty() || name.contains('$') || name.chars().any(char::is_whitespace) {
        return Err(format!("{path}: invalid name {name:?}"));
    }
    Ok(())
}

fn unique<T: Ord>(values: &[T]) -> bool {
    values.iter().collect::<BTreeSet<_>>().len() == values.len()
}

fn non_null<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::deserialize(deserializer)?
        .ok_or_else(|| de::Error::custom("unexpected null"))
        .map(Some)
}

fn nonempty<'de, D, T>(deserializer: D) -> Result<Vec<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    let values = Vec::deserialize(deserializer)?;
    if values.is_empty() {
        return Err(de::Error::custom("expected at least one list item"));
    }
    Ok(values)
}

fn unique_map<'de, D, V>(deserializer: D) -> Result<BTreeMap<String, V>, D::Error>
where
    D: Deserializer<'de>,
    V: Deserialize<'de>,
{
    struct UniqueMap<V>(PhantomData<V>);
    impl<'de, V: Deserialize<'de>> Visitor<'de> for UniqueMap<V> {
        type Value = BTreeMap<String, V>;

        fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            formatter.write_str("a mapping with unique keys")
        }

        fn visit_map<M: MapAccess<'de>>(self, mut entries: M) -> Result<Self::Value, M::Error> {
            let mut result = BTreeMap::new();
            while let Some((key, value)) = entries.next_entry::<String, V>()? {
                if result.insert(key.clone(), value).is_some() {
                    return Err(de::Error::custom(format!("duplicate key {key:?}")));
                }
            }
            Ok(result)
        }
    }
    deserializer.deserialize_map(UniqueMap(PhantomData))
}
