use super::*;

const ADAPTER: &str = ".agents/skills/orchestrate-harnesses/scripts/policy-hook";
const RUNTIME: &str = ".agents/skills/orchestrate-harnesses/scripts/policy-hook.mjs";

fn legacy_fixture() -> Fixture {
    let fixture = Fixture::with_universal(true);
    let home = &fixture.home;
    let adapter = home.join(ADAPTER);
    fs::create_dir_all(adapter.parent().unwrap()).unwrap();
    fs::write(&adapter, b"legacy adapter fixture").unwrap();
    fs::set_permissions(&adapter, fs::Permissions::from_mode(0o755)).unwrap();
    fs::write(home.join(RUNTIME), b"legacy hook runtime fixture").unwrap();
    fs::remove_file(home.join(crate::STATE)).unwrap();
    fs::remove_file(home.join(crate::CODEX_TOML)).unwrap();
    let workers = home.join(".local/state/agent-workbench/workers.json");
    let hook = |codex| {
        let command = crate::registration::legacy_test_command(&adapter, &workers, codex);
        if codex {
            json!({"matcher":"^exec_command$","hooks":[{"type":"command","command":command,"timeout":30}]})
        } else {
            json!({"matcher":".*","hooks":[{"type":"command","command":command}]})
        }
    };
    let claude = hook(false);
    let codex = hook(true);
    for (target, entry) in [(crate::CLAUDE, &claude), (crate::CODEX, &codex)] {
        fs::write(
            home.join(target),
            crate::json_bytes(&json!({"hooks":{"PreToolUse":[entry]}})).unwrap(),
        )
        .unwrap();
    }
    let block = fs::read_to_string(home.join(crate::SHARED)).unwrap();
    let legacy = json!({
        "schema":2, "release":"0.0.1", "target":"../.agents/AGENTS.md",
        "block_text":block, "block_hash":digest(block.as_bytes()),
        "hooks":[claude], "codex_hooks":[codex],
        "import_added":true, "import_suffix":"@~/.agents/AGENTS.md\n",
        "hook_runtime_hashes":[digest(b"legacy adapter fixture"),digest(b"legacy hook runtime fixture")],
    });
    fs::write(
        home.join(crate::LEGACY),
        crate::json_bytes(&legacy).unwrap(),
    )
    .unwrap();
    fixture
}

#[test]
fn enrollment_requires_exact_legacy_trust_and_rollback_restores_original_ownership() {
    let mut fixture = legacy_fixture();
    let home = &fixture.home;
    let _lock = journal::lock(home).unwrap();
    let original = fs::read(home.join(crate::LEGACY)).unwrap();
    let legacy: Value = serde_json::from_slice(&original).unwrap();
    let entry = &legacy["codex_hooks"][0];
    let payload = json!({
        "event_name":"pre_tool_use", "matcher":entry["matcher"],
        "hooks":[{"type":"command", "command":entry["hooks"][0]["command"],
            "timeout":30, "async":false}]
    });
    let hash = format!("sha256:{}", digest(&serde_json::to_vec(&payload).unwrap()));
    let key = format!("{}:pre_tool_use:0:0", home.join(crate::CODEX).display());
    let text = format!("[hooks.state.{key:?}]\ntrusted_hash = {hash:?}\n");
    fs::write(home.join(crate::CODEX_TOML), &text).unwrap();
    assert!(fixture.try_plan().is_err());
    fixture
        .request
        .legacy_trust
        .insert(key.clone(), "modified".into());
    assert!(fixture.try_plan().is_err());
    fixture.request.legacy_trust.insert(key, hash);
    let plan = fixture.plan();
    assert_eq!(fs::read(home.join(crate::LEGACY)).unwrap(), original);
    let work = Work::new(home).unwrap();
    let entries = journal::prepare(home, &work, &plan.binding, &plan.outputs).unwrap();
    journal::activate(
        home,
        &work,
        plan.binding.clone(),
        "a".repeat(64),
        entries,
        || plan.verify_inputs(home),
        |_| plan.verify_installed(home),
    )
    .unwrap();
    assert_eq!(
        fs::read(home.join(crate::LEGACY_ARCHIVE)).unwrap(),
        original
    );
    assert_ne!(
        fs::read_to_string(home.join(crate::CODEX_TOML)).unwrap(),
        text
    );
    let rollback = Work::new(home).unwrap();
    let (binding, entries) = journal::rollback_plan(home, &host(home), &rollback).unwrap();
    let observations = plan::rollback_observations(home, &binding).unwrap();
    journal::activate(
        home,
        &rollback,
        binding,
        "b".repeat(64),
        entries,
        || observations.verify(home),
        |entries| observations.verify_retained(home, entries),
    )
    .unwrap();
    assert_eq!(fs::read(home.join(crate::LEGACY)).unwrap(), original);
    assert_eq!(
        fs::read_to_string(home.join(crate::CODEX_TOML)).unwrap(),
        text
    );
}

struct Registration {
    root: PathBuf,
    hook: PathBuf,
    record: PathBuf,
    before: Vec<u8>,
    ownership: Vec<u8>,
    foreign: Value,
}

impl Registration {
    fn create(home: &Path, root: PathBuf) -> Self {
        let record = home.join(crate::LEGACY_ANTIGRAVITY_DIR).join(format!(
            "{}.json",
            digest(root.to_str().unwrap().as_bytes())
        ));
        let hook = root.join(".agents/hooks.json");
        let quote = crate::registration::shell_quote;
        let command = format!(
            "{} {} --host antigravity --workers {}",
            quote("/path/to/O'Brien's node"),
            quote(home.join(ADAPTER).to_str().unwrap()),
            quote(
                home.join(".local/state/agent-workbench/workers.json")
                    .to_str()
                    .unwrap()
            )
        );
        let group = json!({"enabled":true,"PreToolUse":[{
            "matcher":crate::workspace::LEGACY_MATCHER,
            "hooks":[{"type":"command","command":command}]
        }]});
        let foreign = json!({"enabled":true,"custom":["retain",1]});
        let before =
            crate::json_bytes(&json!({"agent-workbench":group,"foreign":foreign})).unwrap();
        let ownership =
            crate::json_bytes(&json!({"schema":1,"workspace":root,"group":group})).unwrap();
        for (path, bytes) in [(&hook, &before), (&record, &ownership)] {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, bytes).unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
        }
        Self {
            root,
            hook,
            record,
            before,
            ownership,
            foreign,
        }
    }

    fn current(&self) -> Value {
        serde_json::from_slice(&fs::read(&self.hook).unwrap()).unwrap()
    }

    fn assert_restored(&self) {
        assert_eq!(fs::read(&self.hook).unwrap(), self.before);
        assert_eq!(fs::read(&self.record).unwrap(), self.ownership);
    }
}

#[test]
fn migrates_both_legacy_workspaces_and_rolls_them_back_together() {
    let fixture = legacy_fixture();
    let home = &fixture.home;
    let first = Registration::create(home, home.join("projects/first"));
    let second = Registration::create(home, home.join("projects/second's space"));
    let unrelated = first.record.with_file_name("unrelated.txt");
    fs::write(&unrelated, b"unrelated ownership directory data").unwrap();
    let _guard = journal::lock(home).unwrap();
    let work = Work::new(home).unwrap();
    let plan = fixture.plan();
    let added = first.record.with_file_name("added-during-review.json");
    fs::write(&added, b"new ownership record").unwrap();
    assert!(plan
        .verify_inputs(home)
        .unwrap_err()
        .to_string()
        .contains("ownership records changed"));
    fs::remove_file(added).unwrap();
    let entries = journal::prepare(home, &work, &plan.binding, &plan.outputs).unwrap();
    let position = |path: &Path| {
        let target = path.strip_prefix(home).unwrap();
        entries
            .iter()
            .position(|entry| entry.target == target)
            .unwrap()
    };
    for workspace in [&first, &second] {
        assert!(position(&workspace.hook) < position(&workspace.record));
    }
    let mut incomplete = plan.binding.clone();
    incomplete
        .antigravity
        .as_mut()
        .unwrap()
        .roots
        .remove(&second.root);
    assert!(journal::activate(
        home,
        &work,
        incomplete,
        "a".repeat(64),
        entries.clone(),
        || plan.verify_inputs(home),
        |_| Ok(()),
    )
    .unwrap_err()
    .to_string()
    .contains("invalid native upgrade journal entry"));
    first.assert_restored();
    second.assert_restored();
    journal::activate(
        home,
        &work,
        plan.binding.clone(),
        "a".repeat(64),
        entries,
        || plan.verify_inputs(home),
        |entries| {
            plan.observations.verify_retained(home, entries)?;
            plan.verify_installed(home)
        },
    )
    .unwrap();
    let scope = crate::Scope {
        home: home.to_owned(),
        workspace: None,
    };
    let state = crate::load_state(&scope).unwrap().unwrap();
    let native = crate::registration::desired_antigravity(&scope, &state.executable).unwrap();
    assert_eq!(state.antigravity_workspaces.len(), 2);
    for workspace in [&first, &second] {
        assert_eq!(
            workspace.current(),
            json!({"agent-workbench":native,"foreign":workspace.foreign})
        );
        assert!(!workspace.record.exists());
        assert_eq!(
            crate::workspace::report(&scope, &state)[&workspace.root],
            "applied"
        );
    }
    assert_eq!(
        fs::read(&unrelated).unwrap(),
        b"unrelated ownership directory data"
    );
    assert!(
        crate::uninstall_state(&scope, state, &crate::Options::default())
            .unwrap_err()
            .contains("uninstall --workspace")
    );

    let rollback = Work::new(home).unwrap();
    let (binding, entries) = journal::rollback_plan(home, &host(home), &rollback).unwrap();
    let observations = plan::rollback_observations(home, &binding).unwrap();
    journal::activate(
        home,
        &rollback,
        binding,
        "b".repeat(64),
        entries,
        || observations.verify(home),
        |entries| observations.verify_retained(home, entries),
    )
    .unwrap();
    first.assert_restored();
    second.assert_restored();
    assert_eq!(
        fs::read(&unrelated).unwrap(),
        b"unrelated ownership directory data"
    );
}

#[test]
fn refuses_workspace_drift_missing_hooks_hash_mismatch_and_symlinks_before_mutation() {
    let fixture = legacy_fixture();
    let home = &fixture.home;
    let first = Registration::create(home, home.join("first"));
    let second = Registration::create(home, home.join("second"));

    for edited in [
        Some(br#"{"agent-workbench":{"enabled":false}}"#.as_slice()),
        None,
    ] {
        if let Some(edited) = edited {
            fs::write(&second.hook, edited).unwrap();
        } else {
            fs::remove_file(&second.hook).unwrap();
        }
        assert!(fixture
            .try_plan()
            .err()
            .unwrap()
            .to_string()
            .contains("missing or edited"));
        first.assert_restored();
        assert_eq!(fs::read(&second.record).unwrap(), second.ownership);
        assert_eq!(fs::read(&second.hook).ok().as_deref(), edited);
    }
    fs::write(&second.hook, &second.before).unwrap();
    let wrong_record = second
        .record
        .with_file_name(format!("{}.json", "0".repeat(64)));
    fs::rename(&second.record, &wrong_record).unwrap();
    assert!(fixture
        .try_plan()
        .err()
        .unwrap()
        .to_string()
        .contains("invalid legacy Antigravity ownership"));
    fs::rename(wrong_record, &second.record).unwrap();

    fs::rename(&second.root, home.join("moved")).unwrap();
    symlink(home.join("moved"), &second.root).unwrap();
    assert!(fixture
        .try_plan()
        .err()
        .unwrap()
        .to_string()
        .contains("unsafe installation path"));
    fs::remove_file(&second.root).unwrap();
    fs::rename(home.join("moved"), &second.root).unwrap();

    let outside = Registration::create(home, fixture._temp.path().join("outside"));
    assert!(fixture
        .try_plan()
        .err()
        .unwrap()
        .to_string()
        .contains("outside the selected home"));
    first.assert_restored();
    second.assert_restored();
    outside.assert_restored();
    assert!(!home.join(crate::STATE).exists());
}

#[test]
fn recovers_both_hooks_and_then_uninstalls_only_the_selected_workspace() {
    let fixture = legacy_fixture();
    let home = &fixture.home;
    let first = Registration::create(home, home.join("first"));
    let second = Registration::create(home, home.join("second"));
    let _guard = journal::lock(home).unwrap();
    let work = Work::new(home).unwrap();
    let plan = fixture.plan();
    let entries = journal::prepare(home, &work, &plan.binding, &plan.outputs).unwrap();
    assert!(journal::activate(
        home,
        &work,
        plan.binding.clone(),
        "a".repeat(64),
        entries,
        || plan.verify_inputs(home),
        |_| Err(Error::message("interrupted before completion")),
    )
    .is_err());
    assert!(journal::recover(home, &host(home)).unwrap());
    first.assert_restored();
    second.assert_restored();

    let work = Work::new(home).unwrap();
    let entries = journal::prepare(home, &work, &plan.binding, &plan.outputs).unwrap();
    journal::activate(
        home,
        &work,
        plan.binding.clone(),
        "b".repeat(64),
        entries,
        || plan.verify_inputs(home),
        |_| plan.verify_installed(home),
    )
    .unwrap();
    let scope = crate::Scope {
        home: home.to_owned(),
        workspace: Some(first.root.clone()),
    };
    let state = crate::load_state(&scope).unwrap().unwrap();
    let second_active = fs::read(&second.hook).unwrap();
    let options = crate::Options {
        antigravity: true,
        workspace: Some(first.root.clone()),
        ..Default::default()
    };
    crate::uninstall_state(&scope, state, &options).unwrap();
    let state = crate::load_state(&scope).unwrap().unwrap();
    assert_eq!(
        state.antigravity_workspaces,
        std::collections::BTreeSet::from([second.root.clone()])
    );
    assert_eq!(first.current(), json!({"foreign":first.foreign}));
    assert_eq!(fs::read(&second.hook).unwrap(), second_active);
    assert!(crate::status::verify(&scope, &state).is_ok());
}
