//! Advisory rules over resource facts supplied by the caller.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::marker::PhantomData;

use serde::de::{self, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    #[serde(deserialize_with = "unique_map")]
    pub agents: BTreeMap<String, Agent>,
}

impl Policy {
    /// Read the same agents map when it is embedded in a publication.
    pub fn from_agents<'de, D: Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        Ok(Self {
            agents: unique_map(input)?,
        })
    }

    /// Check live read restrictions before inspecting a protected observation.
    pub fn check_visibility(&self, role: &str, denied: &[String]) -> Result<(), String> {
        let agent = self.agents.get(role).ok_or("role has no policy entry")?;
        if agent
            .rules
            .values()
            .any(|rule| denied.contains(&rule.resource))
        {
            return Err("read denied; advisory details withheld".into());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Agent {
    #[serde(deserialize_with = "unique_map")]
    pub rules: BTreeMap<String, Rule>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rule {
    pub resource: String,
    pub when: Vec<String>,
    pub warn: String,
}

/// The trusted set of resource names and their supported boolean facts.
pub type Sources = BTreeMap<String, Vec<String>>;

/// Read the resource contract without accepting duplicate resource names.
pub fn deserialize_sources<'de, D: Deserializer<'de>>(input: D) -> Result<Sources, D::Error> {
    unique_map(input)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Observation {
    pub id: String,
    pub resource: String,
    pub current: bool,
    pub held: bool,
    #[serde(deserialize_with = "unique_map")]
    pub facts: BTreeMap<String, bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Finding {
    pub id: String,
    pub rule: String,
    pub outcome: Outcome,
    pub warning: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    Matched,
    Held,
    Clear,
    Unknown,
}

/// Validate every role's rules against the trusted resource and fact names.
/// Names begin with a lowercase ASCII letter and use lowercase letters,
/// digits, and single `-` or `_` separators between alphanumeric segments.
pub fn validate(policy: &Policy, sources: &Sources) -> Result<(), String> {
    validate_roles(policy.agents.iter(), sources)
}

fn validate_roles<'a>(
    roles: impl Iterator<Item = (&'a String, &'a Agent)>,
    sources: &Sources,
) -> Result<(), String> {
    for (role, agent) in roles {
        validate_name("role", role)?;
        for (name, rule) in &agent.rules {
            validate_name("rule", name)?;
            if !matches!(
                rule.resource.as_str(),
                "$task.build" | "$task.branch" | "$task.pull-request"
            ) {
                validate_name("resource", &rule.resource)?;
            }
            validate_rule(role, name, rule, sources)?;
        }
    }
    Ok(())
}

fn validate_rule(role: &str, name: &str, rule: &Rule, sources: &Sources) -> Result<(), String> {
    if rule.warn.trim().is_empty() {
        return Err(format!("rule {role}/{name} has no warning text"));
    }
    let supported = sources.get(&rule.resource).ok_or_else(|| {
        format!(
            "rule {role}/{name} uses unknown resource {:?}",
            rule.resource
        )
    })?;

    if rule.when.is_empty() {
        return Err(format!("rule {role}/{name} has no conditions"));
    }
    let mut seen = BTreeSet::new();
    for (index, fact) in rule.when.iter().enumerate() {
        validate_name("fact", fact)?;
        if !supported.contains(fact) {
            return Err(format!(
                        "agents.{role}.rules.{name}.when[{index}]: unknown fact {fact:?} for {}. Supported: {supported:?}",
                        rule.resource
                    ));
        }
        if !seen.insert(fact) {
            return Err(format!("rule {role}/{name} repeats fact {fact:?}"));
        }
    }
    Ok(())
}

fn validate_name(kind: &str, name: &str) -> Result<(), String> {
    let starts_with_letter = name.as_bytes().first().is_some_and(u8::is_ascii_lowercase);
    let valid_segments = name.split(['-', '_']).all(|segment| {
        !segment.is_empty()
            && segment
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
    });
    if starts_with_letter && valid_segments {
        Ok(())
    } else {
        Err(format!("invalid {kind} name {name:?}"))
    }
}

/// Evaluate the named role against observations already scoped to its visibility.
/// The caller supplies the authenticated role and determines snapshot freshness.
/// An unconfigured role or data outside the source contract returns an error.
/// Findings are ordered by resource, item ID, and rule name.
pub fn evaluate(
    policy: &Policy,
    sources: &Sources,
    role: &str,
    observations: &[Observation],
) -> Result<Vec<Finding>, String> {
    let (name, agent) = policy
        .agents
        .get_key_value(role)
        .ok_or_else(|| "role has no policy entry".to_owned())?;
    // The publisher validates the full policy. Each reader has only its own sources.
    validate_roles(std::iter::once((name, agent)), sources)?;

    evaluate_agent(agent, sources, observations)
}

fn evaluate_agent(
    agent: &Agent,
    sources: &Sources,
    observations: &[Observation],
) -> Result<Vec<Finding>, String> {
    let mut items = BTreeMap::new();
    for observation in observations {
        if observation.id.trim().is_empty() {
            return Err("missing observation identity".to_owned());
        }
        let supported = sources
            .get(&observation.resource)
            .ok_or_else(|| "observation uses an unknown resource".to_owned())?;
        if observation
            .facts
            .keys()
            .any(|fact| !supported.contains(fact))
        {
            return Err("observation uses an unknown fact".to_owned());
        }

        // Any repeated identity invalidates the snapshot for that item.
        items
            .entry((observation.resource.as_str(), observation.id.as_str()))
            .and_modify(|snapshot| *snapshot = None)
            .or_insert(Some(observation));
    }

    let mut findings = Vec::new();
    for ((resource, id), snapshot) in items {
        for (name, rule) in &agent.rules {
            if rule.resource != resource {
                continue;
            }
            let outcome = assess(rule, snapshot);
            findings.push(Finding {
                id: id.to_owned(),
                rule: name.clone(),
                outcome,
                warning: (outcome == Outcome::Matched).then(|| rule.warn.clone()),
            });
        }
    }
    Ok(findings)
}

fn assess(rule: &Rule, snapshot: Option<&Observation>) -> Outcome {
    let Some(observation) = snapshot.filter(|observation| observation.current) else {
        return Outcome::Unknown;
    };

    let mut outcome = if observation.held {
        Outcome::Held
    } else {
        Outcome::Matched
    };
    for (_, unmet) in engine::unmet_conditions(rule.when.iter().map(String::as_str), |fact| {
        observation.facts.get(fact).copied()
    }) {
        match unmet {
            engine::Unmet::Unknown => return Outcome::Unknown,
            engine::Unmet::False => outcome = Outcome::Clear,
        }
    }
    outcome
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
            formatter.write_str("a map with unique names")
        }

        fn visit_map<A: MapAccess<'de>>(self, mut entries: A) -> Result<Self::Value, A::Error> {
            let mut map = BTreeMap::new();
            while let Some((key, value)) = entries.next_entry()? {
                if map.insert(key, value).is_some() {
                    return Err(de::Error::custom("duplicate map key"));
                }
            }
            Ok(map)
        }
    }

    deserializer.deserialize_map(UniqueMap(PhantomData))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const OVERDUE_WARNING: &str = "Review the overdue item {id}.";
    const RUNNER_WARNING: &str = "Review the missing CI runner.";

    fn policy() -> Policy {
        serde_json::from_value(json!({
            "agents": {
                "maintainer": {
                    "rules": {
                        "review-overdue": {
                            "resource": "issue",
                            "when": ["is_open", "overdue"],
                            "warn": OVERDUE_WARNING
                        },
                        "review-runner": {
                            "resource": "ci-run",
                            "when": ["failed", "runner_lost"],
                            "warn": RUNNER_WARNING
                        }
                    }
                },
                "observer": {"rules": {}}
            }
        }))
        .unwrap()
    }

    fn sources() -> Sources {
        BTreeMap::from([
            ("ci-run".into(), vec!["failed".into(), "runner_lost".into()]),
            ("issue".into(), vec!["is_open".into(), "overdue".into()]),
        ])
    }

    fn observation(id: &str, resource: &str, facts: &[(&str, bool)]) -> Observation {
        Observation {
            id: id.into(),
            resource: resource.into(),
            current: true,
            held: false,
            facts: facts
                .iter()
                .map(|&(name, value)| (name.into(), value))
                .collect(),
        }
    }

    #[test]
    fn evaluates_both_domains_for_the_explicit_role() {
        let policy = policy();
        let sources = sources();
        let overdue = [("is_open", true), ("overdue", true)];
        let runner_lost = [("failed", true), ("runner_lost", true)];
        let items = [
            observation("sample-1", "issue", &overdue),
            observation("sample-1", "ci-run", &runner_lost),
        ];

        assert_eq!(validate(&policy, &sources), Ok(()));
        assert_eq!(
            evaluate(&policy, &sources, "maintainer", &items),
            Ok(vec![
                Finding {
                    id: "sample-1".into(),
                    rule: "review-runner".into(),
                    outcome: Outcome::Matched,
                    warning: Some(RUNNER_WARNING.into()),
                },
                Finding {
                    id: "sample-1".into(),
                    rule: "review-overdue".into(),
                    outcome: Outcome::Matched,
                    warning: Some(OVERDUE_WARNING.into()),
                },
            ])
        );
        assert_eq!(evaluate(&policy, &sources, "observer", &items), Ok(vec![]));
        assert_eq!(evaluate(&policy, &sources, "maintainer", &[]), Ok(vec![]));
        assert!(evaluate(&policy, &sources, "missing-role", &items).is_err());
        assert!(evaluate(&policy, &sources, "", &items).is_err());
    }

    #[test]
    fn withholds_advice_for_clear_held_or_incomplete_items() {
        let complete = [("failed", true), ("runner_lost", true)];
        let clear = [("failed", false), ("runner_lost", true)];
        let items = [
            observation("clear", "ci-run", &clear),
            Observation {
                held: true,
                ..observation("held-clear", "ci-run", &clear)
            },
            Observation {
                held: true,
                ..observation("held-match", "ci-run", &complete)
            },
            observation("incomplete", "ci-run", &[("failed", false)]),
            Observation {
                current: false,
                ..observation("stale", "ci-run", &complete)
            },
        ];

        let findings = evaluate(&policy(), &sources(), "maintainer", &items).unwrap();
        let expected = [
            ("clear", Outcome::Clear),
            ("held-clear", Outcome::Clear),
            ("held-match", Outcome::Held),
            ("incomplete", Outcome::Unknown),
            ("stale", Outcome::Unknown),
        ];
        assert_eq!(findings.len(), expected.len());
        for (finding, (id, outcome)) in findings.iter().zip(expected) {
            assert_eq!(finding.id, id);
            assert_eq!(finding.outcome, outcome);
            assert_eq!(finding.warning, None);
        }
    }

    #[test]
    fn duplicates_yield_one_unknown_per_applicable_rule() {
        let mut policy = policy();
        let rules = &mut policy.agents.get_mut("maintainer").unwrap().rules;
        let mut extra_rule = rules["review-runner"].clone();
        extra_rule.when = vec!["failed".into()];
        rules.insert("investigate-failure".into(), extra_rule);

        let first = observation("sample-1", "ci-run", &[("failed", true)]);
        let second = observation("sample-1", "ci-run", &[("runner_lost", true)]);
        for items in [[first.clone(), second], [first.clone(), first]] {
            let findings = evaluate(&policy, &sources(), "maintainer", &items).unwrap();
            let rules: Vec<_> = findings
                .iter()
                .map(|finding| finding.rule.as_str())
                .collect();
            assert_eq!(rules, ["investigate-failure", "review-runner"]);
            for finding in findings {
                assert_eq!(finding.id, "sample-1");
                assert_eq!(finding.outcome, Outcome::Unknown);
                assert_eq!(finding.warning, None);
            }
        }
    }

    #[test]
    fn rejects_invalid_rules() {
        for (resource, when) in [
            ("unknown", vec!["failed"]),
            ("ci run", vec!["failed"]),
            ("ci-run", vec![]),
            ("ci-run", vec!["failed", "failed"]),
            ("ci-run", vec!["unknown"]),
            ("ci-run", vec!["!failed"]),
        ] {
            let mut policy = policy();
            let rules = &mut policy.agents.get_mut("maintainer").unwrap().rules;
            let rule = rules.get_mut("review-runner").unwrap();
            rule.resource = resource.into();
            rule.when = when.into_iter().map(String::from).collect();
            assert!(validate(&policy, &sources()).is_err());
            assert!(evaluate(&policy, &sources(), "maintainer", &[]).is_err());
        }

        let invalid_role: Policy = serde_json::from_value(json!({
            "agents": {"Bad Role": {"rules": {}}}
        }))
        .unwrap();
        assert!(validate(&invalid_role, &sources()).is_err());

        let mut policy = policy();
        let rules = &mut policy.agents.get_mut("maintainer").unwrap().rules;
        let rule = rules.remove("review-runner").unwrap();
        rules.insert("review/runner".into(), rule);
        assert!(validate(&policy, &sources()).is_err());
    }

    #[test]
    fn rejects_observations_outside_the_source_contract() {
        let unknown_resource = observation("sample-1", "unknown", &[]);
        let unknown_fact = observation("sample-1", "ci-run", &[("is_open", true)]);
        for item in [unknown_resource, unknown_fact] {
            assert!(evaluate(&policy(), &sources(), "maintainer", &[item]).is_err());
        }
    }

    #[test]
    fn rejects_unknown_fields_and_duplicate_map_keys() {
        for input in [
            r#"{"agents": {}, "extra": true}"#,
            r#"{"agents": {"observer": {"rules": {}, "grant": "write"}}}"#,
            r#"{"agents": {"observer": {"rules": {"r": {
                "resource": "issue", "when": ["overdue"], "warn": "Review", "action": "write"
            }}}}}"#,
            r#"{"agents": {"observer": {"rules": {}}, "observer": {"rules": {}}}}"#,
            r#"{"agents": {"observer": {"rules": {
                "r": {"resource": "issue", "when": ["overdue"], "warn": "Review"},
                "r": {"resource": "issue", "when": ["overdue"], "warn": "Review"}
            }}}}"#,
        ] {
            assert!(serde_json::from_str::<Policy>(input).is_err());
        }

        for input in [
            r#"{"id":"sample-1","resource":"issue","current":true,"held":false,
                 "facts":{},"extra":true}"#,
            r#"{"id":"sample-1","resource":"issue","current":true,"held":false,
                 "facts":{"overdue":true,"overdue":false}}"#,
            r#"{"id":"sample-1","resource":"issue","current":true,"held":false,
                 "facts":{"overdue":"true"}}"#,
        ] {
            assert!(serde_json::from_str::<Observation>(input).is_err());
        }
    }

    #[test]
    fn round_trips_outcome_labels() {
        for (outcome, label) in [
            (Outcome::Matched, "matched"),
            (Outcome::Held, "held"),
            (Outcome::Clear, "clear"),
            (Outcome::Unknown, "unknown"),
        ] {
            assert_eq!(serde_json::to_value(outcome).unwrap(), json!(label));
            assert_eq!(
                serde_json::from_value::<Outcome>(json!(label)).unwrap(),
                outcome
            );
        }
    }
}

pub mod builtins;
pub mod compat;
pub mod dispatch;
mod enforcement;
pub mod engine;
mod loading;
pub use loading::load_layers;

pub use enforcement::*;
