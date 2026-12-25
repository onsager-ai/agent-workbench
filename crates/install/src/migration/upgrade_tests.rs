use super::*;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};

#[test]
fn upgrade_binds_legacy_inputs_and_rolls_back_the_new_private_config_directory() {
    let directory = tempfile::tempdir().unwrap();
    let home = directory.path().canonicalize().unwrap();
    fs::create_dir_all(home.join(".config/agent-workbench")).unwrap();
    fs::create_dir_all(home.join(".local/state/agent-workbench")).unwrap();
    let legacy_workers = home.join(".config/agent-workbench/workers.yml");
    fs::write(&legacy_workers, b"version: 2\ndefaults: {timeout_s: 900}\n").unwrap();
    let legacy_decision = home.join(".config/agent-workbench/decide.json");
    let decision =
        br#"{"endpoint":"https://example.invalid","model":"fixture","api_key":"fixture-secret"}"#;
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&legacy_decision)
        .unwrap()
        .write_all(decision)
        .unwrap();
    let scope = crate::Scope {
        home: home.clone(),
        workspace: None,
    };
    let host = Host {
        home: home.clone(),
        uid: unsafe { libc::getuid() },
        machine: "1".repeat(64),
        name: "temporary-home".into(),
    };
    let binding = Binding {
        host: host.clone(),
        prefix: "npm".into(),
        prior: "0.0.1".into(),
        version: "0.0.2".into(),
        artifact: "2".repeat(64),
        package_manifest: "3".repeat(64),
        previous_artifact: None,
        public: "4".repeat(40),
        previous_public: None,
        personal: None,
        manifest: None,
        rollback_of: None,
        antigravity: None,
    };
    let _lock = journal::lock(&home).unwrap();
    let work = journal::Work::new(&home).unwrap();
    let mut observations = Observations::default();
    let planned = plan_config(
        &scope,
        &home.join(crate::migration::CONFIG),
        &mut observations,
    )
    .unwrap();
    let staged: Value = serde_json::from_slice(&planned.bundle(&home).unwrap()).unwrap();
    assert_eq!(staged["base"]["defaults"]["timeout_s"], 900);
    assert!(!home.join(crate::migration::CONFIG_DIR).exists());
    let outputs = planned
        .changes
        .into_iter()
        .map(|change| convert(change, &home, &mut observations).unwrap())
        .collect();

    let entries = journal::prepare(&home, &work, &binding, &outputs).unwrap();
    assert_eq!(entries[0].target, Path::new(crate::migration::CONFIG_DIR));
    assert_eq!(
        entries.last().unwrap().target,
        Path::new(crate::migration::MARKER)
    );
    fs::write(&legacy_workers, b"defaults: {timeout_s: 800}\n").unwrap();
    assert!(observations.verify(&home).is_err());
    fs::write(&legacy_workers, b"version: 2\ndefaults: {timeout_s: 900}\n").unwrap();
    journal::activate(
        &home,
        &work,
        binding,
        "5".repeat(64),
        entries,
        || observations.verify(&home),
        |entries| observations.verify_retained(&home, entries),
    )
    .unwrap();
    assert_eq!(
        fs::metadata(home.join(crate::migration::CONFIG_DIR))
            .unwrap()
            .mode()
            & 0o7777,
        0o700
    );
    assert_eq!(
        fs::metadata(home.join(crate::migration::KEY))
            .unwrap()
            .mode()
            & 0o7777,
        0o600
    );
    assert_eq!(fs::read(&legacy_decision).unwrap(), decision);

    let rollback = journal::Work::new(&home).unwrap();
    let (binding, entries) = journal::rollback_plan(&home, &host, &rollback).unwrap();
    journal::activate(
        &home,
        &rollback,
        binding,
        "6".repeat(64),
        entries,
        || Ok(()),
        |_| Ok(()),
    )
    .unwrap();
    assert!(!home.join(crate::migration::CONFIG_DIR).exists());
    assert!(!home.join(crate::migration::MARKER).exists());
    assert_eq!(fs::read(&legacy_decision).unwrap(), decision);
}

#[test]
fn pinned_upgrade_binds_external_config_and_decision_key_as_read_only_inputs() {
    let directory = tempfile::tempdir().unwrap();
    let home = directory.path().canonicalize().unwrap().join("home");
    let custom = home.with_file_name("custom");
    fs::create_dir_all(home.join(".awb")).unwrap();
    fs::create_dir(&custom).unwrap();
    fs::write(home.join(".awb/config.yaml"), b"unrelated: [").unwrap();
    let config = custom.join("config.yml");
    let authored = b"version: 3\ndefaults: {timeout_s: 900}\ndecide: {endpoint: https://example.invalid, model: fixture}\n";
    fs::write(&config, authored).unwrap();
    let key = custom.join("decide.key");
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&key)
        .unwrap()
        .write_all(b"fixture-key")
        .unwrap();
    let scope = crate::Scope {
        home: home.clone(),
        workspace: None,
    };
    let mut observations = Observations::default();
    let migration = plan_config(&scope, &config, &mut observations).unwrap();
    assert!(migration.changes.is_empty());
    let bundle: Value = serde_json::from_slice(&migration.bundle(&home).unwrap()).unwrap();
    assert_eq!(bundle["base"]["defaults"]["timeout_s"], 900);
    let approved_inputs = serde_json::to_string(&observations).unwrap();
    assert!(approved_inputs.contains(config.to_str().unwrap()));
    assert!(approved_inputs.contains(key.to_str().unwrap()));
    assert!(!approved_inputs.contains("fixture-key"));

    fs::write(&config, b"version: 3\n").unwrap();
    assert!(observations.verify(&home).is_err());
    fs::write(&config, authored).unwrap();
    observations.verify(&home).unwrap();
    fs::set_permissions(&key, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(observations
        .verify(&home)
        .unwrap_err()
        .to_string()
        .contains("mode 0600"));
    fs::set_permissions(&key, fs::Permissions::from_mode(0o600)).unwrap();
    fs::write(&key, b"changed-fixture-key").unwrap();
    assert!(observations.verify_retained(&home, &[]).is_err());
}
