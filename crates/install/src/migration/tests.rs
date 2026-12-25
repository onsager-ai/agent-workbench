use super::*;

const LEGACY: &[u8] =
    br#"{"endpoint":"https://example.invalid","model":"test","api_key":"fixture-secret\r\n"}"#;
const SECRET: &str = "fixture-secret";

struct Home {
    _directory: tempfile::TempDir,
    scope: Scope,
}

impl Home {
    fn new() -> Self {
        let directory = tempfile::tempdir().unwrap();
        let scope = Scope {
            home: directory.path().canonicalize().unwrap(),
            workspace: None,
        };
        Self {
            _directory: directory,
            scope,
        }
    }

    fn write(&self, target: &str, bytes: &[u8], mode: u32) {
        publish(&self.scope.home.join(target), &Snapshot::file(bytes, mode)).unwrap();
    }

    fn run(&self, mut plan: Plan) -> Result<()> {
        let changes = std::mem::take(&mut plan.changes);
        transact_install(&self.scope, changes, Some(&plan))
    }

    fn read(&self, target: &str) -> Vec<u8> {
        fs::read(self.scope.home.join(target)).unwrap()
    }

    fn exists(&self, target: &str) -> bool {
        self.scope.home.join(target).exists()
    }
}

#[test]
fn native_setup_imports_settings_and_retains_them_on_reentry_and_uninstall() {
    let home = Home::new();
    let original = b"# Caf\xc3\xa9 settings\r\n' defaults': {effort: 'high'}\r\n";
    // Unknown user settings fail closed before any migration output is written.
    home.write(CONFIG, original, 0o600);
    home.write(
        LEGACY_WORKERS,
        b"version: 2\ndefaults: {timeout_s: 900}\n",
        0o600,
    );
    assert!(plan(&home.scope, &home.scope.home.join(CONFIG)).is_err());
    assert_eq!(home.read(CONFIG), original);

    let original = "# Café settings\r\n'defaults': {effort: 'high'} # Preserve this\r\n";
    home.write(CONFIG, original.as_bytes(), 0o600);
    home.write(
        LEGACY_OPERATOR,
        br#"{"personalSkill":"local-workbench","unrelated":true}"#,
        0o600,
    );
    home.write(
        ".agents/skills/local-workbench/config.yml",
        b"defaults: {timeout_s: 700}\n",
        0o600,
    );
    home.write(LEGACY_DECIDE, LEGACY, 0o600);
    let fixture = tempfile::NamedTempFile::new().unwrap();
    fs::write(fixture.path(), b"native release fixture").unwrap();
    let options = Options::default();
    install_state(
        &home.scope,
        &home.scope.home.join(CONFIG),
        fixture.path(),
        None,
        &options,
        false,
    )
    .unwrap();

    let yaml = String::from_utf8(home.read(CONFIG)).unwrap();
    assert!(yaml.starts_with("# Café settings\r\n"));
    assert!(yaml.contains("effort: 'high'} # Preserve this\r\n"));
    assert!(!yaml.contains(SECRET));
    let data: Yaml = serde_yaml::from_str(&yaml).unwrap();
    assert_eq!(data["version"].as_i64(), Some(3));
    assert_eq!(data["personal_skill"].as_str(), Some("local-workbench"));
    assert_eq!(
        data["decide"]["endpoint"].as_str(),
        Some("https://example.invalid/")
    );
    assert_eq!(home.read(KEY), SECRET.as_bytes());
    assert_eq!(home.read(LEGACY_DECIDE), LEGACY);
    assert_eq!(home.read(MARKER), b"1\n");
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        assert_eq!(
            fs::metadata(home.scope.home.join(KEY)).unwrap().mode() & 0o7777,
            0o600
        );
    }

    let compiled: Value =
        serde_json::from_slice(&home.read(".local/state/agent-workbench/workers.json")).unwrap();
    assert_eq!(compiled["base"]["defaults"]["timeout_s"], 900);
    assert_eq!(compiled["base"]["defaults"]["effort"], "high");
    assert!(compiled["base"].get("decide").is_none());

    home.write(LEGACY_WORKERS, b"deliberately malformed: [", 0o600);
    let state = load_state(&home.scope).unwrap().unwrap();
    install_state(
        &home.scope,
        &home.scope.home.join(CONFIG),
        fixture.path(),
        Some(state),
        &options,
        false,
    )
    .unwrap();
    assert_eq!(home.read(CONFIG), yaml.as_bytes());
    let state = load_state(&home.scope).unwrap().unwrap();
    uninstall_state(&home.scope, state, &options).unwrap();
    assert_eq!(home.read(CONFIG), yaml.as_bytes());
    assert_eq!(home.read(KEY), SECRET.as_bytes());
    assert_eq!(home.read(MARKER), b"1\n");
}

#[test]
fn conflicting_settings_and_keys_leave_originals_intact() {
    let home = Home::new();
    home.write(CONFIG, b"version: 3\ndefaults: {timeout_s: 800}\n", 0o600);
    home.write(LEGACY_WORKERS, b"defaults: {timeout_s: 900}\n", 0o600);
    home.write(LEGACY_DECIDE, LEGACY, 0o600);
    let error = plan(&home.scope, &home.scope.home.join(CONFIG))
        .err()
        .unwrap();
    assert!(error.contains("conflicting setting defaults.timeout_s"));
    assert!(!error.contains(SECRET));
    assert!(!home.exists(KEY));
    assert!(!home.exists(MARKER));

    let authored = b"version: 3\ndefaults: {timeout_s: 900}\n";
    home.write(CONFIG, authored, 0o600);
    home.write(KEY, b"another-fixture-secret", 0o600);
    let error = plan(&home.scope, &home.scope.home.join(CONFIG))
        .err()
        .unwrap();
    assert!(error.contains("conflicting decision keys"));
    assert!(!error.contains(SECRET));
    assert_eq!(home.read(CONFIG), authored);
    assert_eq!(home.read(LEGACY_DECIDE), LEGACY);
    assert!(!home.exists(MARKER));
}

#[test]
fn interrupted_import_reuses_the_private_key_and_binds_retained_sources() {
    let home = Home::new();
    home.write(LEGACY_DECIDE, LEGACY, 0o600);
    home.write(KEY, b"fixture-secret\r\n", 0o600);
    let staged = plan(&home.scope, &home.scope.home.join(CONFIG)).unwrap();
    assert!(!staged.changes.iter().any(|change| change.target == KEY));
    home.write(
        LEGACY_OPERATOR,
        br#"{"personalSkill":"new-setting"}"#,
        0o600,
    );
    assert!(home
        .run(staged)
        .unwrap_err()
        .contains("changed during configuration migration"));
    assert!(!home.exists(CONFIG));
    assert!(!home.exists(MARKER));
    home.run(plan(&home.scope, &home.scope.home.join(CONFIG)).unwrap())
        .unwrap();
    assert_eq!(home.read(KEY), b"fixture-secret\r\n");

    let authored = home.read(CONFIG);
    fs::remove_file(home.scope.home.join(MARKER)).unwrap();
    fs::remove_file(home.scope.home.join(KEY)).unwrap();
    assert!(plan(&home.scope, &home.scope.home.join(CONFIG))
        .err()
        .unwrap()
        .contains("could not open decision key"));
    assert_eq!(home.read(CONFIG), authored);
}

#[test]
fn equal_decision_settings_keep_the_authored_yaml_and_custom_key() {
    let home = Home::new();
    let authored = b"version: 3\ndecide: {endpoint: https://example.invalid, model: test, api_key_file: keys/test.key}\n";
    home.write(CONFIG, authored, 0o600);
    home.write(".awb/keys/test.key", SECRET.as_bytes(), 0o600);
    home.write(LEGACY_DECIDE, LEGACY, 0o600);

    let staged = plan(&home.scope, &home.scope.home.join(CONFIG)).unwrap();
    assert_eq!(staged.changes.len(), 1);
    assert_eq!(staged.changes[0].target, MARKER);
    home.run(staged).unwrap();
    assert_eq!(home.read(CONFIG), authored);
    assert_eq!(home.read(".awb/keys/test.key"), SECRET.as_bytes());
    assert!(!home.exists(KEY));
}

#[test]
fn setup_and_update_compile_external_configuration_into_the_user_home() {
    let home = Home::new();
    let custom = Home::new();
    let config = custom.scope.home.join("config.yml");
    let authored = b"version: 3\ndefaults: {timeout_s: 900}\n";
    custom.write("config.yml", authored, 0o600);
    home.write(CONFIG, b"unrelated: [", 0o600);
    home.write(MARKER, b"1\n", 0o600);
    let fixture = tempfile::NamedTempFile::new().unwrap();
    fs::write(fixture.path(), b"native release fixture").unwrap();
    let options = Options::default();

    install_state(&home.scope, &config, fixture.path(), None, &options, false).unwrap();
    let bundle = ".local/state/agent-workbench/workers.json";
    let compiled: Value = serde_json::from_slice(&home.read(bundle)).unwrap();
    assert_eq!(compiled["base"]["defaults"]["timeout_s"], 900);
    assert!(home.exists(BINARY));
    assert!(home.exists(CODEX));
    assert!(home.exists(STATE));
    assert!(home.exists(SKILL_LOCK));
    assert_eq!(custom.read("config.yml"), authored);
    assert_eq!(fs::read_dir(&custom.scope.home).unwrap().count(), 1);

    let edited = b"version: 3\ndefaults: {timeout_s: 800}\n";
    custom.write("config.yml", edited, 0o600);
    let prior = load_state(&home.scope).unwrap();
    install_state(&home.scope, &config, fixture.path(), prior, &options, false).unwrap();
    let compiled: Value = serde_json::from_slice(&home.read(bundle)).unwrap();
    assert_eq!(compiled["base"]["defaults"]["timeout_s"], 800);
    assert_eq!(custom.read("config.yml"), edited);
    assert_eq!(home.read(CONFIG), b"unrelated: [");
}

#[cfg(unix)]
#[test]
fn unsafe_decision_inputs_and_invalid_endpoints_fail_closed() {
    use std::os::unix::fs::symlink;

    let home = Home::new();
    home.write(LEGACY_DECIDE, LEGACY, 0o644);
    assert!(plan(&home.scope, &home.scope.home.join(CONFIG))
        .err()
        .unwrap()
        .contains("mode 0600"));
    home.write(LEGACY_DECIDE, LEGACY, 0o600);
    home.write(KEY, SECRET.as_bytes(), 0o644);
    assert!(plan(&home.scope, &home.scope.home.join(CONFIG))
        .err()
        .unwrap()
        .contains("mode 0600"));
    fs::remove_file(home.scope.home.join(KEY)).unwrap();
    home.write(".awb/owned.key", SECRET.as_bytes(), 0o600);
    symlink("owned.key", home.scope.home.join(KEY)).unwrap();
    assert!(plan(&home.scope, &home.scope.home.join(CONFIG))
        .err()
        .unwrap()
        .contains("without symlinks"));
    fs::remove_file(home.scope.home.join(KEY)).unwrap();

    let invalid = br#"{"endpoint":"https://example.invalid/?secret=fixture-secret","model":"test","api_key":"fixture-secret"}"#;
    home.write(LEGACY_DECIDE, invalid, 0o600);
    let error = plan(&home.scope, &home.scope.home.join(CONFIG))
        .err()
        .unwrap();
    assert!(error.contains("without credentials, query, or fragment"));
    assert!(!error.contains(SECRET));
    assert!(!home.exists(CONFIG));
    assert!(!home.exists(KEY));
    assert!(!home.exists(MARKER));
}

#[test]
fn a_pending_setup_restores_the_prior_yaml_and_removes_created_key_and_marker() {
    let home = Home::new();
    let original = b"# existing YAML\nversion: 3\n";
    home.write(CONFIG, original, 0o600);
    home.write(LEGACY_DECIDE, LEGACY, 0o600);
    let staged = plan(&home.scope, &home.scope.home.join(CONFIG)).unwrap();
    let pending = Journal {
        schema: 1,
        workspace: None,
        changes: staged.changes,
    };
    let encoded = serde_json::to_vec(&pending).unwrap();
    home.write(JOURNAL, &encoded, 0o600);
    for change in &pending.changes {
        publish(&home.scope.path(&change.target).unwrap(), &change.after).unwrap();
    }

    assert!(recover(&home.scope).unwrap());
    assert_eq!(home.read(CONFIG), original);
    assert_eq!(home.read(LEGACY_DECIDE), LEGACY);
    assert!(!home.exists(KEY));
    assert!(!home.exists(MARKER));
    assert!(!home.exists(JOURNAL));
}
