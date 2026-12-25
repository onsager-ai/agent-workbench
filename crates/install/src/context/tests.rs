use super::*;
use serde_json::json;

fn desired() -> Values {
    let bundle = json!({
        "base": {
            "policy": {"context": {
                "max_tokens": 300000, "gateway_window": 800000,
                "manager_window": 200000, "manager_models": ["gateway/claude.1"],
                "codex_window": 900000, "codex_compact_tokens": 400000
            }},
            "tiers": {}
        },
        "profiles": {}
    });
    Values::from_bundle(&serde_json::to_vec(&bundle).unwrap())
        .unwrap()
        .0
}

#[test]
fn matching_user_values_and_nested_siblings_survive_uninstall() {
    let wanted = desired();
    let original = json!({"autoCompactWindow":300000,"env":{"OTHER":"keep"}});
    let mut root = original.clone();
    let mut owned = Ownership::default();
    owned.claude(&mut root, &wanted, Action::Install).unwrap();
    assert_eq!(root["modelSettings"]["gateway/claude.1"][WINDOW], 200000);
    assert_eq!(root["env"][GATEWAY], "800000");
    assert!(!owned.values.claude.contains_key(WINDOW));
    owned.validate().unwrap();
    let installed = root.clone();
    owned.claude(&mut root, &wanted, Action::Install).unwrap();
    assert_eq!(root, installed);
    owned
        .claude(&mut root, &Values::default(), Action::Uninstall)
        .unwrap();
    assert_eq!(root, original);
}

#[test]
fn legacy_and_managed_conflicts_are_scoped_to_exact_settings() {
    let wanted = desired();
    let legacy = json!({"native":{"claude":{(LEGACY_WINDOW):"300000"}}});
    let mut owned = Ownership::legacy(&legacy).unwrap();
    let mut root = json!({"env":{(LEGACY_WINDOW):"310000","OTHER":"keep"}});
    let before = root.clone();
    assert!(owned
        .claude(&mut root, &wanted, Action::Migrate)
        .unwrap_err()
        .contains(LEGACY_WINDOW));
    assert_eq!(root, before);
    root["env"][LEGACY_WINDOW] = json!("300000");
    owned.claude(&mut root, &wanted, Action::Migrate).unwrap();
    assert!(root["env"].get(LEGACY_WINDOW).is_none());

    root["env"][GATEWAY] = json!("810000");
    assert!(owned
        .claude(&mut root, &wanted, Action::Install)
        .unwrap_err()
        .contains(GATEWAY));
    owned
        .claude(&mut root, &Values::default(), Action::Uninstall)
        .unwrap();
    assert_eq!(root, json!({"env":{(GATEWAY):"810000","OTHER":"keep"}}));
    assert!(Ownership::legacy(&json!({"native":{"codex":{"model":"foreign"}}})).is_err());
}

#[test]
fn codex_keeps_foreign_toml_and_comments_across_install_update_and_uninstall() {
    let mut owned = Ownership::default();
    let mut wanted = desired();
    let unrelated = concat!(
        "developer_instructions = \"\"\"\r\n",
        "model_auto_compact_token_limit = 42\r\n",
        "\"\"\"\r\n",
        "[[profiles.example]]\r\n",
        "model_context_window = 9007199254740993",
    );
    let existing = "  \"model\\u005fauto_compact_token_limit\" = +400_000  # compaction\r\n";
    let original = format!("\u{feff}{existing}{unrelated}");
    let installed = owned.codex(&original, &wanted, Action::Install).unwrap();
    assert_eq!(
        installed,
        format!("\u{feff}{CODEX_WINDOW} = 900000\r\n{existing}{unrelated}")
    );
    assert_eq!(
        owned.codex(&installed, &wanted, Action::Install).unwrap(),
        installed
    );

    wanted.codex.insert(COMPACT.into(), json!(410000));
    assert!(owned
        .codex(&installed, &wanted, Action::Install)
        .unwrap_err()
        .contains(COMPACT));
    let edited = installed.replace("900000\r\n", "910000\r\n");
    assert_eq!(
        owned
            .codex(&edited, &Values::default(), Action::Uninstall)
            .unwrap(),
        edited
    );

    let legacy = json!({"native":{"codex":{(COMPACT):400000}}});
    let mut migrated = Ownership::legacy(&legacy).unwrap();
    let updated = migrated.codex(&original, &wanted, Action::Migrate).unwrap();
    assert!(updated.contains(" = 410000  # compaction\r\n"));
    let removed = migrated
        .codex(&updated, &Values::default(), Action::Uninstall)
        .unwrap();
    assert_eq!(removed, format!("\u{feff}  # compaction\r\n{unrelated}"));
}

#[test]
fn status_reports_missing_and_conflicting_values_with_toml_integer_types() {
    let wanted = desired();
    let contents = format!("{COMPACT} = 400000.0\n[profiles.alt]\n{CODEX_WINDOW} = 900000\n");
    let current = codex_current(&parse_codex(&contents).unwrap());
    let status = report(&current, &Settings::new(), &wanted.codex);
    assert_eq!(status[COMPACT], "conflict");
    assert_eq!(status[CODEX_WINDOW], "missing");
}
