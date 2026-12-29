use schema::agent_schema;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

fn catalog() -> BTreeMap<String, Value> {
    serde_json::from_str(include_str!("../../resources/catalog.json")).unwrap()
}

fn strings(array: &Value) -> BTreeSet<&str> {
    array
        .as_array()
        .unwrap()
        .iter()
        .map(|value| value.as_str().unwrap())
        .collect()
}

#[test]
fn bundled_schema_uses_draft_2020_12_and_valid_local_references() {
    fn check_refs(node: &Value, document: &Value) {
        if let Some(map) = node.as_object() {
            if let Some(reference) = map.get("$ref") {
                let pointer = reference.as_str().unwrap().strip_prefix('#').unwrap();
                assert!(
                    document.pointer(pointer).is_some(),
                    "bad reference {reference}"
                );
            }
            for value in map.values() {
                check_refs(value, document);
            }
        } else if let Some(array) = node.as_array() {
            for value in array {
                check_refs(value, document);
            }
        }
    }

    let schema = agent_schema().unwrap();
    assert_eq!(
        schema["$schema"],
        "https://json-schema.org/draft/2020-12/schema"
    );
    check_refs(&schema, &schema);
}

#[test]
fn published_resource_shapes_and_resolved_pairs_match_the_catalog() {
    let schema = agent_schema().unwrap();
    let defs = &schema["$defs"];
    let catalog = catalog();
    for (definition, selectors) in [
        ("workspace", &["workspace"][..]),
        ("connection", &["connection", "change"][..]),
        ("newChange", &["change"][..]),
        ("artifact", &["artifact"][..]),
    ] {
        let expected: BTreeSet<_> = catalog
            .iter()
            .filter(|(_, entry)| selectors.contains(&entry["selector"].as_str().unwrap()))
            .map(|(name, _)| name.as_str())
            .collect();
        assert_eq!(
            strings(&defs[definition]["properties"]["type"]["enum"]),
            expected,
            "{definition}"
        );
    }

    let mut pairs = BTreeMap::<&str, BTreeSet<&str>>::new();
    for group in defs["pairs"]["anyOf"].as_array().unwrap() {
        let fields = &group["properties"];
        let actions = strings(&fields["action"]["enum"]);
        for name in strings(&fields["resource"]["properties"]["type"]["enum"]) {
            pairs.entry(name).or_default().extend(&actions);
        }
    }
    let expected: BTreeMap<_, _> = catalog
        .iter()
        .map(|(name, entry)| (name.as_str(), strings(&entry["actions"])))
        .collect();
    assert_eq!(pairs, expected);
    let actions: BTreeSet<_> = pairs.values().flatten().copied().collect();
    assert_eq!(strings(&defs["action"]["enum"]), actions);
}

#[test]
fn published_advisories_and_task_selectors_match_the_catalog() {
    let schema = agent_schema().unwrap();
    let defs = &schema["$defs"];
    let catalog = catalog();
    let expected: BTreeMap<_, BTreeSet<_>> = catalog
        .iter()
        .filter_map(|(name, entry)| {
            let facts = entry.get("advisoryFacts")?.as_object()?;
            Some((name.as_str(), facts.keys().map(String::as_str).collect()))
        })
        .collect();
    let published = defs["resolvedAdvisory"]["oneOf"]
        .as_array()
        .unwrap()
        .iter()
        .map(|shape| {
            let fields = &shape["properties"];
            (
                fields["resource"]["properties"]["type"]["const"]
                    .as_str()
                    .unwrap(),
                strings(&fields["when"]["items"]["enum"]),
            )
        })
        .collect::<BTreeMap<_, _>>();
    assert_eq!(published, expected);
    let facts: BTreeSet<_> = published.values().flatten().copied().collect();
    for kind in ["advisory", "resolvedAdvisory"] {
        assert_eq!(
            strings(&defs[kind]["properties"]["when"]["items"]["enum"]),
            facts
        );
    }

    let selectors: BTreeSet<_> = catalog
        .values()
        .filter_map(|entry| entry["task"].as_str())
        .collect();
    assert_eq!(strings(&defs["target"]["oneOf"][1]["enum"]), selectors);
}

#[test]
fn role_category_default_labels_match_the_typed_policy() {
    use schema::{DefaultEffect, PolicyLayer};

    let document = agent_schema().unwrap();
    let shape = &document["$defs"]["actionDefault"];
    let defaults = &document["$defs"]["agent"]["properties"]["defaults"];
    assert_eq!(defaults["items"]["$ref"], "#/$defs/actionDefault");
    assert_eq!(
        strings(&shape["required"]),
        BTreeSet::from(["action", "effect", "resource"])
    );
    assert_eq!(shape["additionalProperties"], false);
    let labels = strings(&shape["properties"]["effect"]["enum"]);
    assert_eq!(labels, BTreeSet::from(["allow", "deny"]));
    for (label, expected) in [
        ("allow", DefaultEffect::Allow),
        ("deny", DefaultEffect::Deny),
    ] {
        let yaml = format!(
            "agents:\n  editor:\n    defaults: [{{resource: filesystem.file, action: read, effect: {label}}}]"
        );
        let layer = PolicyLayer::from_yaml(&yaml).unwrap();
        let default = &layer.agents["editor"].defaults[0];
        assert_eq!(default.effect, expected);
        assert_eq!(serde_json::to_value(default).unwrap()["effect"], label);
    }
    for yaml in [
        "agents: {editor: {defaults: null}}",
        "agents: {editor: {defaults: [{resource: filesystem.file, action: read, effect: ask}]}}",
        "agents: {editor: {defaults: [{resource: agent.assignment, action: delegate, effect: allow}]}}",
        "agents: {editor: {defaults: [{resource: filesystem.file, action: read, effect: allow}, {resource: filesystem.file, action: read, effect: deny}]}}",
    ] {
        assert!(PolicyLayer::from_yaml(yaml).is_err(), "{yaml}");
    }
}
