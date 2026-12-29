use crate::engine::{resolve, Effect, Finding};
use serde_json::{Map, Value};
use std::{
    cmp::Ordering,
    collections::{BTreeMap, BTreeSet},
    fmt,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ConfiguredEffect {
    Allow,
    Ask,
    Deny,
}

impl ConfiguredEffect {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "allow" => Some(Self::Allow),
            "ask" => Some(Self::Ask),
            "deny" => Some(Self::Deny),
            _ => None,
        }
    }

    fn effect(self) -> Effect {
        match self {
            Self::Allow => Effect::Allow,
            Self::Ask => Effect::Ask,
            Self::Deny => Effect::Deny,
        }
    }

    fn from_effect(effect: Effect) -> Self {
        match effect {
            Effect::Allow => Self::Allow,
            Effect::Ask => Self::Ask,
            Effect::Deny => Self::Deny,
            Effect::Warn | Effect::Rewrite => unreachable!("only configured effects are resolved"),
        }
    }

    /// Compare restrictions using the common decision precedence.
    pub fn compare(self, other: Self) -> Ordering {
        if self == other {
            return Ordering::Equal;
        }
        let findings = [self, other].map(|decision| Finding {
            source: String::new(),
            effect: decision.effect(),
            reason: String::new(),
        });
        if resolve(Effect::Allow, &findings).effect == self.effect() {
            Ordering::Greater
        } else {
            Ordering::Less
        }
    }
}

impl fmt::Display for ConfiguredEffect {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::Allow => "allow",
            Self::Ask => "ask",
            Self::Deny => "deny",
        })
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Ord, PartialOrd)]
pub enum Fact {
    Flag(bool),
    Label(String),
}

pub type Facts = BTreeMap<String, Fact>;
pub type Conditions = BTreeMap<String, BTreeSet<Fact>>;

enum Domain {
    Flag,
    Labels(&'static [&'static str]),
    Identifier,
    ToolRoute,
    Model,
}

impl Domain {
    fn read(&self, value: &Value) -> Option<Fact> {
        match self {
            Self::Flag => value.as_bool().map(Fact::Flag),
            Self::Labels(labels) => value
                .as_str()
                .filter(|label| labels.contains(label))
                .map(|label| Fact::Label(label.into())),
            Self::Identifier => value
                .as_str()
                .filter(|value| valid_fact_identifier(value))
                .map(|value| Fact::Label(value.into())),
            Self::ToolRoute => value
                .as_str()
                .filter(|value| valid_token(value, b"_."))
                .map(|value| Fact::Label(value.into())),
            Self::Model => value
                .as_str()
                .filter(|value| valid_token(value, b"_.-:/"))
                .map(|value| Fact::Label(value.into())),
        }
    }
}

/// Exact T3 identifiers, including prefixed and percent-encoded thread IDs.
pub fn valid_fact_identifier(value: &str) -> bool {
    valid_token(value, b"_:.%-")
}

fn valid_token(value: &str, punctuation: &[u8]) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || punctuation.contains(&byte))
}

pub const TOOL_INVOKE: &str = "agent.tool.invoke";

pub fn configured_action(action: &str) -> bool {
    matches!(action, "inbox.send" | "schedule.write" | TOOL_INVOKE)
}

const INBOX_KINDS: &[&str] = &[
    "decision-request",
    "blocked",
    "alert",
    "result",
    "status",
    "eta",
    "progress",
    "ack",
    "request",
    "plan",
    "task",
    "review",
    "decision",
    "review-request",
    "handover",
    "other",
];

pub fn valid_inbox_footer_kind(kind: &str) -> bool {
    kind != "other" && INBOX_KINDS.contains(&kind)
}

fn fact_domain(action: &str, fact: &str) -> Option<Domain> {
    Some(match (action, fact) {
        (
            "inbox.send",
            "toChief" | "intakeEnabled" | "hasFinalFooter" | "hasChiefReference" | "hasValidEta",
        ) => Domain::Flag,
        ("inbox.send", "messageKind") => Domain::Labels(INBOX_KINDS),
        ("inbox.send" | "schedule.write" | TOOL_INVOKE, "senderRole") => {
            Domain::Labels(&["manager", "worker"])
        }
        (TOOL_INVOKE, "harness") => Domain::Labels(&["claude", "codex", "antigravity"]),
        (TOOL_INVOKE, "tool") => Domain::ToolRoute,
        (TOOL_INVOKE, "toolFamily") => {
            Domain::Labels(&["file", "shell", "browser", "delegation", "mcp", "other"])
        }
        (TOOL_INVOKE, "model") => Domain::Model,
        (TOOL_INVOKE, "provider") => Domain::Identifier,
        ("inbox.send" | "schedule.write", "senderThread" | "senderEnvironment")
        | ("inbox.send", "recipientThread" | "recipientEnvironment") => Domain::Identifier,
        ("inbox.send", "recipientRole") => {
            Domain::Labels(&["chief", "coordinator", "manager", "parent", "other"])
        }
        ("inbox.send", "sendMode") => Domain::Labels(&["auto", "queue", "steer", "restart"]),
        ("schedule.write", "scheduleOperation") => {
            Domain::Labels(&["create", "update", "pause", "run", "delete"])
        }
        _ => return None,
    })
}

pub fn configured_fact(action: &str, fact: &str) -> bool {
    fact_domain(action, fact).is_some()
}

pub fn normalize_fact(action: &str, fact: &str, value: &Value) -> Option<Fact> {
    fact_domain(action, fact)?.read(value)
}

pub fn normalize_facts(action: &str, facts: &Map<String, Value>) -> Result<Facts, String> {
    if !configured_action(action) {
        return Err("unknown action".into());
    }
    facts
        .iter()
        .map(|(name, value)| {
            let domain = fact_domain(action, name).ok_or_else(|| format!("unknown fact {name}"))?;
            let value = domain
                .read(value)
                .ok_or_else(|| format!("invalid value for fact {name}"))?;
            Ok((name.clone(), value))
        })
        .collect()
}

pub fn compiled_rule(rule: &Value) -> Option<(ConfiguredRule<()>, &str)> {
    if rule.as_object()?.len() != 5 {
        return None;
    }
    let id = rule["id"].as_str().filter(|id| !id.trim().is_empty())?;
    let action = rule["action"].as_str()?;
    let decision = ConfiguredEffect::parse(rule["decide"].as_str()?)?;
    let reason = rule["reason"]
        .as_str()
        .filter(|reason| !reason.trim().is_empty())?;
    let when = rule["when"].as_object().filter(|when| !when.is_empty())?;
    let conditions = when
        .iter()
        .map(|(fact, value)| {
            let choices = value
                .as_array()
                .map_or(std::slice::from_ref(value), Vec::as_slice);
            let allowed: BTreeSet<_> = choices
                .iter()
                .map(|value| normalize_fact(action, fact, value))
                .collect::<Option<_>>()?;
            (!allowed.is_empty()).then(|| (fact.clone(), allowed))
        })
        .collect::<Option<_>>()?;
    Some((
        ConfiguredRule {
            id: id.into(),
            action: action.into(),
            conditions,
            decision,
            reason: reason.into(),
            origin: (),
            shadowed: Vec::new(),
        },
        reason,
    ))
}

/// Validate compiled configured rules before using their identifiers as an inventory.
pub fn configured_rule_ids(policy: &Value) -> Option<BTreeSet<&str>> {
    let Some(rules) = policy.get("rules") else {
        return Some(BTreeSet::new());
    };
    let mut ids = BTreeSet::new();
    for rule in rules.as_array()? {
        compiled_rule(rule)?;
        if !ids.insert(rule["id"].as_str()?) {
            return None;
        }
    }
    Some(ids)
}

pub const ROUTINE_INTAKE_ADVICE: &str =
    "Record routine status, ETAs, progress, and acknowledgments in your Ostrom lane record.";

/// Return the routine inbox advisory from the legacy chief rule. This consumer
/// knows only the queue-inbox flag and the legacy message kinds.
pub fn routine_intake<'a>(rules: &'a Value, intake: bool, kind: Option<&str>) -> Option<&'a str> {
    if !intake {
        return None;
    }
    const ACTION: &str = "inbox.send";
    let kind = match kind {
        Some(
            kind @ ("decision-request" | "blocked" | "alert" | "result" | "status" | "eta"
            | "progress" | "ack"),
        ) => kind,
        _ => "other",
    };
    let rule = rules.as_array().into_iter().flatten().find(|rule| {
        rule["id"] == "chief-inbox" && rule["action"] == ACTION && rule["decide"] == "deny"
    });
    let Some((rule, reason)) = rule.and_then(compiled_rule) else {
        return matches!(kind, "status" | "eta" | "progress" | "ack")
            .then_some(ROUTINE_INTAKE_ADVICE);
    };
    let facts = Facts::from([
        ("intakeEnabled".into(), Fact::Flag(true)),
        ("messageKind".into(), Fact::Label(kind.into())),
    ]);
    let rules = [rule];
    let result = evaluate_configured(ACTION, &facts, &rules);
    (result.decision == ConfiguredEffect::Deny).then_some(reason)
}

pub struct ConfiguredRule<O> {
    pub id: String,
    pub action: String,
    pub conditions: Conditions,
    pub decision: ConfiguredEffect,
    pub reason: String,
    pub origin: O,
    pub shadowed: Vec<(ConfiguredEffect, O)>,
}

impl<O> ConfiguredRule<O> {
    pub fn tighten(&mut self, decision: ConfiguredEffect, origin: O) {
        let previous_origin = std::mem::replace(&mut self.origin, origin);
        let previous_decision = std::mem::replace(&mut self.decision, decision);
        self.shadowed
            .insert(0, (previous_decision, previous_origin));
    }
}

pub enum PersonalConflict<O> {
    ChangedConditions(O),
    WeakerDecision(O),
}

/// Apply personal rules in order. Equal decisions preserve the distributed
/// rule, including its original rationale and source location.
pub fn compose_personal<O>(
    upstream: &mut Vec<ConfiguredRule<O>>,
    personal: Vec<ConfiguredRule<O>>,
) -> Result<(), PersonalConflict<O>> {
    for mut rule in personal {
        let Some(old) = upstream.iter_mut().find(|old| old.id == rule.id) else {
            upstream.push(rule);
            continue;
        };
        if old.action != rule.action || old.conditions != rule.conditions {
            return Err(PersonalConflict::ChangedConditions(rule.origin));
        }
        match rule.decision.compare(old.decision) {
            Ordering::Less => return Err(PersonalConflict::WeakerDecision(rule.origin)),
            Ordering::Equal => {}
            Ordering::Greater => {
                rule.shadowed = std::mem::take(&mut old.shadowed);
                let previous = std::mem::replace(old, rule);
                old.shadowed.insert(0, (previous.decision, previous.origin));
            }
        }
    }
    Ok(())
}

pub struct ConfiguredDecision<'a, O> {
    pub decision: ConfiguredEffect,
    pub matching: Vec<&'a ConfiguredRule<O>>,
    pub stronger_rule_missing_facts: bool,
    pub missing_rule: Option<&'a ConfiguredRule<O>>,
}

impl<O> ConfiguredDecision<'_, O> {
    /// Render the dry run's separate enforcement preview.
    pub fn preview_effect(&self) -> (&'static str, Option<&'static str>) {
        if self.stronger_rule_missing_facts {
            return (
                "unenforced",
                Some("Required facts are unavailable. The existing guard applies."),
            );
        }
        match self.decision {
            ConfiguredEffect::Allow => (
                "keep-guard",
                Some("Rules-layer allow grants no authority. The existing guard applies."),
            ),
            ConfiguredEffect::Ask => (
                "unenforced",
                Some("Human prompt delivery is unproven. The existing guard applies."),
            ),
            ConfiguredEffect::Deny => ("deny", None),
        }
    }
}

/// Evaluate configured rules for advisory inspection. Incomplete rules affect
/// confidence only when they could change the decision.
pub fn evaluate_configured<'a, O>(
    action: &str,
    facts: &Facts,
    rules: &'a [ConfiguredRule<O>],
) -> ConfiguredDecision<'a, O> {
    evaluate_rules(action, Some(facts), rules)
}

/// The proof-of-concept demo matches by action alone and prints its first winner.
pub fn evaluate_demo_fixture<'a, O>(
    action: &str,
    rules: &'a [ConfiguredRule<O>],
) -> Option<&'a ConfiguredRule<O>> {
    evaluate_rules(action, None, rules)
        .matching
        .into_iter()
        .next()
}

fn evaluate_rules<'a, O>(
    action: &str,
    facts: Option<&Facts>,
    rules: &'a [ConfiguredRule<O>],
) -> ConfiguredDecision<'a, O> {
    let mut matching = Vec::new();
    let mut matched = Vec::new();
    let mut incomplete = Vec::new();
    let mut incomplete_rules = Vec::new();
    for rule in rules.iter().filter(|rule| rule.action == action) {
        if facts.is_some_and(|facts| {
            rule.conditions.iter().any(|(name, choices)| {
                facts
                    .get(name)
                    .is_some_and(|value| !choices.contains(value))
            })
        }) {
            continue;
        }
        let finding = Finding {
            source: rule.id.clone(),
            effect: rule.decision.effect(),
            reason: rule.reason.clone(),
        };
        if facts.is_some_and(|facts| rule.conditions.keys().any(|name| !facts.contains_key(name))) {
            incomplete.push(finding);
            incomplete_rules.push(rule);
        } else {
            matching.push(rule);
            matched.push(finding);
        }
    }
    let decision = ConfiguredEffect::from_effect(resolve(Effect::Allow, &matched).effect);
    let possible = ConfiguredEffect::from_effect(resolve(Effect::Allow, &incomplete).effect);
    let missing_rule = possible
        .compare(decision)
        .is_gt()
        .then(|| {
            incomplete_rules
                .into_iter()
                .find(|rule| rule.decision == possible)
        })
        .flatten();
    matching.retain(|rule| rule.decision == decision);
    ConfiguredDecision {
        decision,
        matching,
        stronger_rule_missing_facts: missing_rule.is_some(),
        missing_rule,
    }
}

pub const THREAD_LIMITS: [(&str, i64); 3] =
    [("list_limit", 25), ("read_limit", 20), ("run_limit", 3)];

pub fn effective_thread_limit(configured: Option<i64>, ceiling: i64) -> i64 {
    configured.unwrap_or(ceiling).min(ceiling)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn rule(
        id: &str,
        decision: ConfiguredEffect,
        when: &[(&str, Value)],
    ) -> ConfiguredRule<&'static str> {
        ConfiguredRule {
            id: id.into(),
            action: "inbox.send".into(),
            conditions: when
                .iter()
                .map(|(name, value)| {
                    (
                        (*name).into(),
                        BTreeSet::from([normalize_fact("inbox.send", name, value).unwrap()]),
                    )
                })
                .collect(),
            decision,
            reason: id.into(),
            origin: "test",
            shadowed: Vec::new(),
        }
    }

    #[test]
    fn resolves_ties_in_input_order_and_distinguishes_missing_from_false() {
        use ConfiguredEffect::{Allow, Ask, Deny};
        let rules = [
            rule("allow", Allow, &[("toChief", json!(true))]),
            rule("ask-1", Ask, &[("toChief", json!(true))]),
            rule("ask-2", Ask, &[("toChief", json!(true))]),
            rule(
                "deny",
                Deny,
                &[("toChief", json!(true)), ("hasValidEta", json!(true))],
            ),
        ];
        let facts =
            |value: Value| normalize_facts("inbox.send", value.as_object().unwrap()).unwrap();
        for (input, expected, missing, ids) in [
            (json!({"toChief": true}), Ask, true, &["ask-1", "ask-2"][..]),
            (
                json!({"toChief": true, "hasValidEta": false}),
                Ask,
                false,
                &["ask-1", "ask-2"],
            ),
            (
                json!({"toChief": true, "hasValidEta": true}),
                Deny,
                false,
                &["deny"],
            ),
            (json!({"toChief": false}), Allow, false, &[]),
        ] {
            let result = evaluate_configured("inbox.send", &facts(input), &rules);
            assert_eq!(result.decision, expected);
            assert_eq!(result.stronger_rule_missing_facts, missing);
            let winners: Vec<_> = result
                .matching
                .iter()
                .map(|rule| rule.id.as_str())
                .collect();
            assert_eq!(winners.as_slice(), ids);
        }
    }

    #[test]
    fn historical_demo_fixture_matches_by_action_without_supplied_facts() {
        let rules = [rule(
            "fixture-deny",
            ConfiguredEffect::Deny,
            &[("toChief", json!(true))],
        )];
        let standard = evaluate_configured("inbox.send", &Facts::new(), &rules);
        assert!(standard.matching.is_empty());
        assert_eq!(
            evaluate_demo_fixture("inbox.send", &rules).unwrap().id,
            "fixture-deny"
        );
    }

    #[test]
    fn tool_invocation_accepts_only_exact_bounded_typed_facts() {
        assert!(configured_action(TOOL_INVOKE));
        let facts = json!({"harness": "claude", "senderRole": "manager",
            "toolFamily": "delegation", "tool": "delegate_task",
            "model": "vendor/requested-model", "provider": "provider-instance"});
        assert_eq!(
            normalize_facts(TOOL_INVOKE, facts.as_object().unwrap())
                .unwrap()
                .len(),
            6
        );
        for (name, value) in [
            ("harness", json!("copilot")),
            ("senderRole", json!("unknown")),
            ("toolFamily", json!("git")),
            ("tool", json!("mcp__github__*")),
            ("tool", json!("x".repeat(257))),
            ("model", json!("vendor model")),
            ("provider", json!(true)),
            ("command", json!("git status")),
        ] {
            assert_eq!(normalize_fact(TOOL_INVOKE, name, &value), None, "{name}");
        }
    }

    #[test]
    fn exact_identifiers_and_delivery_labels_have_bounded_domains() {
        let id = "thread:delegated-task:command%3Amcp%3AABC";
        assert_eq!(
            normalize_fact("inbox.send", "recipientThread", &json!(id)),
            Some(Fact::Label(id.into()))
        );
        for value in [
            json!(""),
            json!("thread:*"),
            json!("env?"),
            json!(" id"),
            json!("x".repeat(257)),
            json!(12),
        ] {
            assert_eq!(
                normalize_fact("inbox.send", "recipientThread", &value),
                None
            );
        }
        assert_eq!(
            normalize_fact("schedule.write", "recipientThread", &json!(id)),
            None
        );
        assert_eq!(
            normalize_fact("schedule.write", "scheduleOperation", &json!("delete")),
            Some(Fact::Label("delete".into()))
        );
        assert_eq!(
            normalize_fact("inbox.send", "recipientRole", &json!("parent")),
            Some(Fact::Label("parent".into()))
        );
    }

    #[test]
    fn routine_intake_uses_first_legacy_deny_and_does_not_infer_unavailable_facts() {
        let fallback = routine_intake(&Value::Null, true, Some("status")).unwrap();
        let mut rules = json!([{
            "id": "chief-inbox",
            "action": "inbox.send",
            "decide": "deny",
            "reason": " legacy reason ",
            "when": {"intakeEnabled": true, "messageKind": ["other", "status"]}
        }]);
        assert_eq!(routine_intake(&rules, false, Some("status")), None);
        assert_eq!(
            routine_intake(&rules, true, Some("unrecognized")),
            Some(" legacy reason ")
        );
        assert_eq!(routine_intake(&rules, true, Some("result")), None);
        rules[0]["when"]["toChief"] = Value::Bool(true);
        assert_eq!(routine_intake(&rules, true, Some("status")), None);

        let mut second = rules[0].clone();
        second["when"].as_object_mut().unwrap().remove("toChief");
        rules.as_array_mut().unwrap().push(second);
        rules[0]["when"]["toChief"] = json!("invalid");
        assert_eq!(routine_intake(&rules, true, Some("status")), Some(fallback));
        assert_eq!(routine_intake(&rules, true, Some("unrecognized")), None);
    }
}
