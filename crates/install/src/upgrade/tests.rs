use super::artifact;
use super::journal::{self, Output, Work};
use super::operator::{accept_review, describe_change, Request};
use super::{digest, plan, Binding, Error, Host, SOURCE};
use flate2::{write::GzEncoder, Compression};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::{Path, PathBuf};

#[test]
fn preview_hides_both_credential_fingerprints_only_for_the_key() {
    let file = |digit: &str| journal::Identity::File {
        sha256: digit.repeat(64),
        mode: 0o600,
    };
    let mut entry = journal::Entry {
        target: ".awb/decide.key".into(),
        before: file("a"),
        after: file("b"),
    };
    assert_eq!(
        describe_change(&entry).unwrap(),
        r#"".awb/decide.key" credential change"#
    );
    entry.target = ".awb/config.yml".into();
    let change = describe_change(&entry).unwrap();
    assert!(change.contains(&"a".repeat(64)));
    assert!(change.contains(&"b".repeat(64)));
}

fn host(home: &Path) -> Host {
    Host {
        home: home.to_path_buf(),
        uid: unsafe { libc::getuid() },
        machine: "1".repeat(64),
        name: "temporary-home".into(),
    }
}

fn binding(home: &Path) -> Binding {
    Binding {
        host: host(home),
        prefix: PathBuf::from("npm"),
        prior: "0.0.1".into(),
        version: "0.0.2".into(),
        artifact: "2".repeat(64),
        package_manifest: "7".repeat(64),
        previous_artifact: None,
        public: "3".repeat(40),
        previous_public: None,
        personal: None,
        manifest: None,
        rollback_of: None,
        antigravity: None,
    }
}

fn make_state_root(home: &Path) {
    fs::create_dir_all(home.join(".local/state/agent-workbench")).unwrap();
}

#[test]
fn private_home_does_not_exempt_group_writable_upgrade_parents() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    make_state_root(home);
    fs::set_permissions(home, fs::Permissions::from_mode(0o700)).unwrap();
    for (parent, target) in [
        (".local/state", crate::STATE),
        (".codex", crate::CODEX_TOML),
        (".claude", ".claude/settings.json"),
    ] {
        let dir = home.join(parent);
        fs::create_dir_all(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o775)).unwrap();
        let error = journal::present(home, target).unwrap_err();
        assert_eq!(
            error.to_string(),
            format!("unsafe upgrade parent directory: {}", dir.display())
        );
        assert_eq!(
            fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
            0o775
        );
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(!journal::present(home, target).unwrap());
    }
    assert!(!home.join(journal::ROOT).exists());
}

fn append(builder: &mut tar::Builder<GzEncoder<Vec<u8>>>, path: &str, bytes: &[u8], mode: u32) {
    let mut header = tar::Header::new_gnu();
    header.set_size(bytes.len() as u64);
    header.set_mode(mode);
    header.set_cksum();
    builder
        .append_data(&mut header, format!("package/{path}"), bytes)
        .unwrap();
}

fn linux_binary(machine: u8) -> Vec<u8> {
    let mut native = b"\x7fELF\x02\x01".to_vec();
    native.resize(32, 0);
    native[18] = machine;
    native
}

fn archive(version: &str, commit: &str) -> (Vec<u8>, Vec<u8>) {
    let mut tar = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::fast()));
    let (_, cpu) = artifact::platform().unwrap();
    let native = linux_binary(if cpu == "x64" { 62 } else { 183 });
    let manifest = json!({
        "name":artifact::package_name().unwrap(),
        "version":version,
        "os":["linux"],
        "cpu":[cpu],
        "bin":{"awb":"bin/awb","agent-workbench":"bin/awb"},
        "files":["bin/","share/"],
        "awbRelease":{"source":SOURCE,"publicCommit":commit}
    });
    append(
        &mut tar,
        "package.json",
        &serde_json::to_vec(&manifest).unwrap(),
        0o644,
    );
    append(&mut tar, "bin/awb", &native, 0o755);
    for &(name, content) in crate::skills::DATA {
        append(
            &mut tar,
            &format!("share/awb/skills/{name}"),
            content,
            0o644,
        );
    }
    (tar.into_inner().unwrap().finish().unwrap(), native)
}

fn universal_files() -> artifact::Tree {
    let manifest = json!({
        "name":"@onsager/awb",
        "version":"0.0.1",
        "bin":{"awb":"bin/native.mjs","agent-workbench":"bin/native.mjs"},
        "files":["bin/native.mjs","bin/native/"],
    });
    [
        (
            "package.json",
            serde_json::to_vec(&manifest).unwrap(),
            0o644,
        ),
        ("LICENSE", b"license".to_vec(), 0o644),
        ("README.md", b"readme".to_vec(), 0o644),
        ("README.zh-CN.md", b"readme".to_vec(), 0o644),
        ("bin/native.mjs", b"launcher fixture".to_vec(), 0o755),
        ("bin/native/awb-darwin-arm64", vec![1], 0o755),
        ("bin/native/awb-darwin-x64", vec![1], 0o755),
        ("bin/native/awb-linux-arm64", linux_binary(183), 0o755),
        ("bin/native/awb-linux-x64", linux_binary(62), 0o755),
        ("bin/native/awb-win32-x64.exe", vec![1], 0o644),
    ]
    .into_iter()
    .map(|(path, bytes, mode)| (path.into(), artifact::Content { bytes, mode }))
    .collect()
}

fn write_archive(path: &Path, files: &artifact::Tree) {
    let mut tar = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::fast()));
    for (file, content) in files {
        append(
            &mut tar,
            file.to_str().unwrap(),
            &content.bytes,
            content.mode,
        );
    }
    fs::write(path, tar.into_inner().unwrap().finish().unwrap()).unwrap();
}

#[test]
fn stable_selection_requires_matching_npm_binary_and_public_revision() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let platform = root.join("linux.tgz");
    let universal = root.join("npm.tgz");
    let pin = "3".repeat(40);
    let (bytes, executable) = archive("0.0.1", &pin);
    fs::write(&platform, &bytes).unwrap();
    let select = |commit: &str| {
        super::enrolled::stage(
            root,
            &platform,
            &universal,
            "0.0.1",
            commit,
            &digest(&bytes),
        )
    };
    let mut files = universal_files();
    files
        .get_mut(Path::new(artifact::universal_executable().unwrap()))
        .unwrap()
        .bytes
        .push(1);
    write_archive(&universal, &files);
    assert!(select(&pin).is_err());
    assert!(!root.join("stable").exists());
    write_archive(&universal, &universal_files());
    assert!(select(&"4".repeat(40)).is_err());
    assert!(!root.join("stable").exists());
    select(&pin).unwrap();
    select(&pin).unwrap();
    assert_eq!(fs::read(root.join("stable/awb")).unwrap(), executable);
    assert_eq!(fs::read(root.join("stable/platform.tgz")).unwrap(), bytes);
}

const UNIVERSAL_ROOT: &str = "npm/lib/node_modules/@onsager/awb";

struct Fixture {
    _temp: tempfile::TempDir,
    home: PathBuf,
    request: Request,
    bootstrap: PathBuf,
    search: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        Self::with_universal(false)
    }

    fn with_universal(universal: bool) -> Self {
        Self::with_release(universal, "0.0.1")
    }

    fn with_release(universal: bool, release: &str) -> Self {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        make_state_root(&home);
        fs::create_dir(home.join("npm")).unwrap();
        let scope = crate::Scope {
            home: home.clone(),
            workspace: None,
        };
        let mut state = crate::State {
            schema: 2,
            release: release.into(),
            ..Default::default()
        };
        let mut changes = Vec::new();
        let previous_package = if universal {
            let files = universal_files();
            let root = home.join(UNIVERSAL_ROOT);
            for (file, content) in &files {
                let dest = root.join(file);
                fs::create_dir_all(dest.parent().unwrap()).unwrap();
                fs::write(&dest, &content.bytes).unwrap();
                fs::set_permissions(&dest, fs::Permissions::from_mode(content.mode)).unwrap();
            }
            fs::create_dir(home.join("npm/bin")).unwrap();
            for name in ["awb", "agent-workbench"] {
                symlink(
                    "../lib/node_modules/@onsager/awb/bin/native.mjs",
                    home.join("npm/bin").join(name),
                )
                .unwrap();
            }
            state.executable = root.join(artifact::universal_executable().unwrap());
            state.executable_hash = digest(&fs::read(&state.executable).unwrap());
            let archive = temp.path().join("prior-universal.tgz");
            write_archive(&archive, &files);
            Some(archive)
        } else {
            let prior = b"prior native fixture";
            let binary = crate::Snapshot::file(prior, 0o755);
            let alias = crate::Snapshot::Link {
                target: "awb".into(),
            };
            state.executable = home.join(crate::BINARY);
            state.executable_hash = digest(prior);
            state
                .artifacts
                .insert(crate::BINARY.into(), binary.fingerprint().unwrap());
            state
                .artifacts
                .insert(crate::ALIAS.into(), alias.fingerprint().unwrap());
            changes.push(scope.change(crate::BINARY, binary).unwrap());
            changes.push(scope.change(crate::ALIAS, alias).unwrap());
            None
        };
        crate::skills::install(&scope, &mut state, &mut changes).unwrap();
        crate::skills::plan_instructions(&scope, &mut state, None, false, false, &mut changes)
            .unwrap();
        let options = crate::Options {
            trust: true,
            ..Default::default()
        };
        let action = if release == "0.6.0" {
            crate::registration::publish_v060_test_hooks(&scope, &mut state).unwrap();
            "trust"
        } else {
            "install"
        };
        crate::registration::plan(&scope, &mut state, None, &options, action, &mut changes)
            .unwrap();
        changes.push(
            scope
                .change(
                    crate::STATE,
                    crate::Snapshot::file(&crate::json_bytes(&state).unwrap(), 0o600),
                )
                .unwrap(),
        );
        for change in changes {
            crate::publish(&scope.path(&change.target).unwrap(), &change.after).unwrap();
        }
        let lock = home.join(crate::SKILL_LOCK);
        let mut skills: Value = serde_json::from_slice(&fs::read(&lock).unwrap()).unwrap();
        skills["skills"]["foreign"] = json!({"source":"example/foreign", "ref":"keep"});
        fs::write(&lock, serde_json::to_vec(&skills).unwrap()).unwrap();
        fs::write(
            home.join(".local/state/agent-workbench/user-ledger.jsonl"),
            "retain this entry",
        )
        .unwrap();

        let public = "5".repeat(40);
        let (bytes, executable) = archive(crate::VERSION, &public);
        let package = temp.path().join("awb.tgz");
        fs::write(&package, &bytes).unwrap();
        let bootstrap = temp.path().join("bootstrap-awb");
        fs::write(&bootstrap, executable).unwrap();
        let search = temp.path().join("operator-path");
        fs::create_dir(&search).unwrap();
        let request = Request {
            prefix: home.join("npm"),
            package,
            sha256: digest(&bytes),
            manifest: None,
            public,
            previous_package,
            previous_public: Some("4".repeat(40)),
            personal: None,
            previous_personal: None,
            legacy_trust: BTreeMap::new(),
        };
        Self {
            _temp: temp,
            home,
            request,
            bootstrap,
            search,
        }
    }

    fn plan(&self) -> plan::Plan {
        self.try_plan().unwrap()
    }

    fn try_plan(&self) -> super::Result<plan::Plan> {
        let target = artifact::load(&self.request.package, Some(&self.request.sha256)).unwrap();
        let manifest = artifact::verify_source(&target, &self.request.public, None).unwrap();
        plan::build(
            &host(&self.home),
            &self.home.join(crate::migration::CONFIG),
            &self.request,
            &target,
            manifest,
            &self.bootstrap,
            self.search.clone().into_os_string(),
        )
    }

    fn personal_record(&self, record: &Value) {
        let path = self.home.join(crate::SKILL_LOCK);
        let mut lock: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        lock["skills"]["fixture-personal"] = record.clone();
        fs::write(path, serde_json::to_vec(&lock).unwrap()).unwrap();
    }
}

#[test]
fn accepted_native_plan_updates_release_and_preserves_foreign_files() {
    let fixture = Fixture::new();
    let home = &fixture.home;
    let _lock = journal::lock(home).unwrap();
    let work = Work::new(home).unwrap();
    let plan = fixture.plan();
    assert!(plan.approvals.is_empty());
    let entries = journal::prepare(home, &work, &plan.binding, &plan.outputs).unwrap();
    let approval = accept_review(&plan.binding, &entries, &plan.observations, |id| {
        assert_eq!(id.len(), 64);
        assert_eq!(
            fs::read(home.join(crate::BINARY)).unwrap(),
            b"prior native fixture"
        );
        assert!(!home.join(journal::PENDING).exists());
        Ok(())
    })
    .unwrap();
    journal::activate(
        home,
        &work,
        plan.binding.clone(),
        approval,
        entries,
        || plan.verify_inputs(home),
        |_| plan.verify_installed(home),
    )
    .unwrap();
    let lock: Value =
        serde_json::from_slice(&fs::read(home.join(crate::SKILL_LOCK)).unwrap()).unwrap();
    assert_eq!(lock["skills"]["foreign"]["ref"], "keep");
    assert_eq!(
        lock["skills"]["workbench-setup"]["commit"].as_str(),
        Some(fixture.request.public.as_str())
    );
    assert_eq!(
        fs::read(home.join(".local/state/agent-workbench/user-ledger.jsonl")).unwrap(),
        b"retain this entry"
    );
    assert!(!home.join(journal::PENDING).exists());

    let next = fixture.plan();
    assert!(journal::prepare(
        home,
        &Work::new(home).unwrap(),
        &next.binding,
        &next.outputs
    )
    .unwrap()
    .is_empty());
}

#[test]
fn same_path_v060_upgrade_reviews_changed_trust_and_rolls_back_registrations() {
    let fixture = Fixture::with_release(false, "0.6.0");
    let home = &fixture.home;
    let scope = crate::Scope {
        home: home.clone(),
        workspace: None,
    };
    let mut prior = crate::load_state(&scope).unwrap().unwrap();
    let root = home.join("project");
    prior.antigravity_workspaces.insert(root.clone());
    let workspace_hooks = root.join(".agents/hooks.json");
    let previous_group =
        crate::registration::implicit_antigravity(&scope, &prior, &prior.executable).unwrap();
    let next_group = crate::registration::desired_antigravity(&scope, &prior.executable).unwrap();
    assert_ne!(previous_group, next_group);
    let foreign = json!({"enabled":false});
    crate::publish(
        &workspace_hooks,
        &crate::Snapshot::file(
            &crate::json_bytes(&json!({"agent-workbench":previous_group,"foreign":foreign}))
                .unwrap(),
            0o600,
        ),
    )
    .unwrap();
    let state_file = home.join(crate::STATE);
    fs::write(&state_file, crate::json_bytes(&prior).unwrap()).unwrap();
    let paths = [
        home.join(crate::CODEX),
        home.join(crate::CODEX_TOML),
        workspace_hooks.clone(),
        state_file,
    ];
    let original = paths.each_ref().map(|path| fs::read(path).unwrap());

    let _lock = journal::lock(home).unwrap();
    let work = Work::new(home).unwrap();
    let plan = fixture.plan();
    assert_eq!(plan.binding.prior, "0.6.0");
    let codex_path = home.join(crate::CODEX);
    let delivery_keys =
        [3, 16].map(|index| format!("{}:pre_tool_use:{index}:0", codex_path.display()));
    assert_eq!(
        plan.approvals
            .iter()
            .map(|(key, _)| key)
            .collect::<Vec<_>>(),
        delivery_keys.iter().collect::<Vec<_>>()
    );
    let entries = journal::prepare(home, &work, &plan.binding, &plan.outputs).unwrap();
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

    let installed = crate::load_state(&scope).unwrap().unwrap();
    assert_eq!(installed.executable, prior.executable);
    assert_eq!(installed.trust.len(), prior.trust.len());
    let installed_trust: BTreeMap<_, _> = installed
        .trust
        .iter()
        .map(|trust| trust.identity())
        .collect();
    let approvals: BTreeMap<_, _> = plan
        .approvals
        .iter()
        .map(|(key, hash)| (key.as_str(), hash.as_str()))
        .collect();
    for (key, old_hash) in prior.trust.iter().map(|trust| trust.identity()) {
        let installed_hash = installed_trust[key];
        if let Some(&approved_hash) = approvals.get(key) {
            assert_ne!(approved_hash, old_hash);
            assert_eq!(installed_hash, approved_hash);
        } else {
            assert_eq!(installed_hash, old_hash);
        }
    }
    let hooks: Value = serde_json::from_slice(&fs::read(&workspace_hooks).unwrap()).unwrap();
    assert_eq!(
        hooks,
        json!({"agent-workbench":next_group,"foreign":foreign})
    );
    let next = fixture.plan();
    assert!(next.approvals.is_empty());
    assert!(journal::prepare(
        home,
        &Work::new(home).unwrap(),
        &next.binding,
        &next.outputs
    )
    .unwrap()
    .is_empty());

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
    for (path, bytes) in paths.iter().zip(original) {
        assert_eq!(fs::read(path).unwrap(), bytes, "{}", path.display());
    }
    let restored = crate::load_state(&scope).unwrap().unwrap();
    crate::status::verify(&scope, &restored).unwrap();
}

#[test]
fn declined_review_and_review_drift_leave_live_files_untouched() {
    let fixture = Fixture::new();
    let home = &fixture.home;
    let _lock = journal::lock(home).unwrap();
    let work = Work::new(home).unwrap();
    let plan = fixture.plan();
    let entries = journal::prepare(home, &work, &plan.binding, &plan.outputs).unwrap();
    let error = accept_review(&plan.binding, &entries, &plan.observations, |_| {
        Err("operator upgrade declined".into())
    })
    .unwrap_err();
    assert!(error.to_string().contains("declined"));
    assert_eq!(
        fs::read(home.join(crate::BINARY)).unwrap(),
        b"prior native fixture"
    );
    assert!(!home.join(journal::PENDING).exists());

    let approval = accept_review(&plan.binding, &entries, &plan.observations, |_| Ok(())).unwrap();
    let config = home.join(crate::CODEX_TOML);
    fs::write(&config, "# operator edit during review\n").unwrap();
    let result = journal::activate(
        home,
        &work,
        plan.binding.clone(),
        approval,
        entries,
        || plan.verify_inputs(home),
        |_| plan.verify_installed(home),
    );
    assert!(result.unwrap_err().to_string().contains("invalidated"));
    assert!(!home.join(journal::PENDING).exists());
    assert_eq!(
        fs::read(config).unwrap(),
        b"# operator edit during review\n"
    );
    assert_eq!(
        fs::read(home.join(crate::BINARY)).unwrap(),
        b"prior native fixture"
    );
}

#[test]
fn interrupted_activation_recovers_published_files_and_preserves_drift() {
    let fixture = Fixture::new();
    let home = &fixture.home;
    let _lock = journal::lock(home).unwrap();
    let work = Work::new(home).unwrap();
    let original = fs::read(home.join(crate::CODEX_TOML)).unwrap();
    let outputs = BTreeMap::from([
        (
            PathBuf::from(crate::CODEX_TOML),
            Output::File(b"new trust".to_vec(), 0o600),
        ),
        (
            PathBuf::from(crate::CODEX),
            Output::File(b"new hooks".to_vec(), 0o600),
        ),
    ]);
    let entries = journal::prepare(home, &work, &binding(home), &outputs).unwrap();
    assert_eq!(entries[0].target, Path::new(crate::CODEX_TOML));
    let error = journal::activate(
        home,
        &work,
        binding(home),
        "a".repeat(64),
        entries,
        || {
            // Force the second publication to fail after the first reached its live path.
            fs::remove_file(home.join(&work.rel).join("new-1"))?;
            Ok(())
        },
        |_| Err(Error::message("unexpected verification")),
    )
    .unwrap_err();
    assert!(!error.to_string().contains("unexpected verification"));
    assert!(home.join(journal::PENDING).exists());
    assert_eq!(
        fs::read(home.join(crate::CODEX_TOML)).unwrap(),
        b"new trust"
    );

    drop(work);
    fs::write(home.join(crate::CODEX_TOML), "subsequent edit").unwrap();
    let error = journal::recover(home, &host(home)).unwrap_err();
    assert!(error.to_string().contains("foreign edit retained"));
    assert_eq!(
        fs::read(home.join(crate::CODEX_TOML)).unwrap(),
        b"subsequent edit"
    );
    assert!(home.join(journal::PENDING).exists());

    fs::write(home.join(crate::CODEX_TOML), "new trust").unwrap();
    assert!(journal::recover(home, &host(home)).unwrap());
    assert_eq!(fs::read(home.join(crate::CODEX_TOML)).unwrap(), original);
    assert!(!journal::recover(home, &host(home)).unwrap());
}

#[test]
fn failed_service_probe_restores_only_its_own_transaction() {
    let fixture = Fixture::new();
    let home = &fixture.home;
    let _lock = journal::lock(home).unwrap();
    let work = Work::new(home).unwrap();
    let plan = fixture.plan();
    let entries = journal::prepare(home, &work, &plan.binding, &plan.outputs).unwrap();
    let error = journal::activate(
        home,
        &work,
        plan.binding.clone(),
        "a".repeat(64),
        entries,
        || plan.verify_inputs(home),
        |_| Err(Error::message("failed post-install probe")),
    )
    .unwrap_err();
    assert!(error.to_string().contains("failed post-install probe"));
    let unrelated = Work::new(home).unwrap();
    assert!(journal::recover_service_failure(home, &host(home), &unrelated).is_err());
    assert!(home.join(journal::PENDING).exists());
    assert!(journal::recover_service_failure(home, &host(home), &work).unwrap());
    assert_eq!(
        fs::read(home.join(crate::BINARY)).unwrap(),
        b"prior native fixture"
    );
    assert!(!home.join(journal::PENDING).exists());
}

#[test]
fn completed_upgrade_has_a_distinct_rollback_plan() {
    let fixture = Fixture::new();
    let home = &fixture.home;
    let _lock = journal::lock(home).unwrap();
    let work = Work::new(home).unwrap();
    let plan = fixture.plan();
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
    assert!(!journal::recover(home, &host(home)).unwrap());
    let ledger = home.join(".local/state/agent-workbench/user-ledger.jsonl");
    fs::write(&ledger, "new release consumed an approval").unwrap();
    let rollback = Work::new(home).unwrap();
    let (binding, entries) = journal::rollback_plan(home, &host(home), &rollback).unwrap();
    assert_eq!(
        binding.rollback_of.as_deref(),
        Some("a".repeat(64).as_str())
    );
    assert_eq!(binding.version, "0.0.1");
    journal::activate(
        home,
        &rollback,
        binding,
        "b".repeat(64),
        entries,
        || Ok(()),
        |_| Ok(()),
    )
    .unwrap();
    assert_eq!(
        fs::read(home.join(crate::BINARY)).unwrap(),
        b"prior native fixture"
    );
    assert!(!home.join("npm/bin/awb").exists());
    assert_eq!(
        fs::read(ledger).unwrap(),
        b"new release consumed an approval"
    );
    assert!(journal::rollback_plan(home, &host(home), &Work::new(home).unwrap()).is_err());
}

#[test]
fn archive_digest_and_embedded_revision_must_both_match() {
    let fixture = Fixture::new();
    assert!(artifact::load(&fixture.request.package, Some(&"f".repeat(64))).is_err());
    let artifact = artifact::load(&fixture.request.package, Some(&fixture.request.sha256)).unwrap();
    assert!(artifact::verify_source(&artifact, &"f".repeat(40), None).is_err());
}

#[test]
fn previous_universal_requires_its_exact_inventory_and_launcher_manifest() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("prior.tgz");
    let files = universal_files();
    write_archive(&path, &files);
    assert_eq!(
        artifact::load_previous(&path).unwrap().launcher,
        artifact::UNIVERSAL_BIN
    );
    assert!(artifact::load(&path, None).is_err());
    for field in [
        json!({"scripts":{"postinstall":"node bin/native.mjs"}}),
        json!({"dependencies":{"fixture-dependency":"1.0.0"}}),
        json!({"bin":{"awb":"bin/native.mjs","agent-workbench":"bin/awb.mjs"}}),
    ] {
        let mut files = universal_files();
        let manifest = files.get_mut(Path::new("package.json")).unwrap();
        let mut decoded: Value = serde_json::from_slice(&manifest.bytes).unwrap();
        decoded
            .as_object_mut()
            .unwrap()
            .extend(field.as_object().unwrap().clone());
        manifest.bytes = serde_json::to_vec(&decoded).unwrap();
        write_archive(&path, &files);
        assert!(artifact::load_previous(&path).is_err(), "{field}");
    }
    let mut files = universal_files();
    let win = files
        .remove(Path::new("bin/native/awb-win32-x64.exe"))
        .unwrap();
    write_archive(&path, &files);
    assert!(artifact::load_previous(&path).is_err());
    files.insert("unexpected.exe".into(), win);
    write_archive(&path, &files);
    assert!(artifact::load_previous(&path).is_err());
    let mut files = universal_files();
    let binary = files
        .get_mut(Path::new(artifact::universal_executable().unwrap()))
        .unwrap();
    binary.bytes[18] = 0;
    write_archive(&path, &files);
    assert!(artifact::load_previous(&path).is_err());

    let commit = "d".repeat(40);
    fs::write(&path, archive("0.0.1", &commit).0).unwrap();
    let previous = artifact::load_previous(&path).unwrap();
    assert_eq!(previous.launcher, artifact::PLATFORM_BIN);
    assert_eq!(
        previous.artifact.source_commit.as_deref(),
        Some(commit.as_str())
    );
}

#[test]
fn pinned_local_skill_and_universal_install_survive_upgrade_review_and_rollback() {
    let mut fixture = Fixture::with_universal(true);
    let home = &fixture.home;
    let personal = Path::new(".agents/skills/fixture-personal");
    let installed = personal.join("SKILL.md");
    fs::create_dir_all(home.join(personal)).unwrap();
    fs::write(home.join(&installed), b"installed personal fixture").unwrap();
    let config = home.join(crate::migration::CONFIG);
    fs::create_dir_all(config.parent().unwrap()).unwrap();
    fs::write(&config, "version: 3\npersonal_skill: fixture-personal\n").unwrap();
    let pin = "b".repeat(40);
    let record = json!({
        "source":"file:///fixture/missing%20checkout",
        "sourceUrl":"file:///fixture/missing%20checkout",
        "sourceType":"git",
        "commit":pin,
        "ref":pin,
        "skillPath":"skills/fixture-personal/SKILL.md",
    });
    fixture.request.personal = Some(pin.clone());
    fixture.request.previous_personal = Some(pin.clone());
    for fields in [
        json!({"sourceUrl":"file:///fixture/other"}),
        json!({"source":"file://remote/fixture","sourceUrl":"file://remote/fixture"}),
        json!({"source":"file:///fixture/../private","sourceUrl":"file:///fixture/../private"}),
        json!({"source":"file:///fixture/path%2Fpart","sourceUrl":"file:///fixture/path%2Fpart"}),
        json!({"source":"file:///fixture/checkout?ref=main","sourceUrl":"file:///fixture/checkout?ref=main"}),
        json!({"skillPath":"../fixture-personal/SKILL.md"}),
        json!({"skillPath":"skills/fixture-personal/README.md"}),
        json!({"commit":null,"ref":null}),
        json!({"commit":pin,"ref":"c".repeat(40)}),
    ] {
        let mut invalid = record.clone();
        invalid
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        fixture.personal_record(&invalid);
        assert!(fixture.try_plan().is_err(), "{fields}");
    }
    fixture.personal_record(&record);
    let installed_before = journal::identity(home, personal).unwrap();
    let package = Path::new(UNIVERSAL_ROOT);
    let package_before = journal::identity(home, package).unwrap();
    let alias = home.join("npm/bin/agent-workbench");
    let alias_before = fs::read_link(&alias).unwrap();
    fs::remove_file(&alias).unwrap();
    symlink("../lib/node_modules/@onsager/awb/package.json", &alias).unwrap();
    assert!(fixture
        .try_plan()
        .err()
        .unwrap()
        .to_string()
        .contains("foreign npm launcher"));
    fs::remove_file(&alias).unwrap();
    symlink(&alias_before, &alias).unwrap();

    let readme = home.join(package).join("README.md");
    fs::write(&readme, b"edited readme").unwrap();
    assert!(fixture
        .try_plan()
        .err()
        .unwrap()
        .to_string()
        .contains("does not exactly match"));
    fs::write(&readme, b"readme").unwrap();
    let lock = home.join(crate::SKILL_LOCK);
    let lock_before = fs::read(&lock).unwrap();
    let _guard = journal::lock(home).unwrap();
    let work = Work::new(home).unwrap();
    let plan = fixture.plan();
    assert_eq!(plan.binding.personal.as_deref(), Some(pin.as_str()));
    assert!(!plan.approvals.is_empty());
    assert_eq!(
        plan.binding.previous_artifact.as_deref(),
        Some(
            digest(&fs::read(fixture.request.previous_package.as_ref().unwrap()).unwrap()).as_str()
        )
    );
    fs::write(home.join(&installed), b"edited during review").unwrap();
    assert!(plan
        .verify_inputs(home)
        .unwrap_err()
        .to_string()
        .contains("invalidated"));
    assert_eq!(
        fs::read(home.join(&installed)).unwrap(),
        b"edited during review"
    );
    fs::write(home.join(&installed), b"installed personal fixture").unwrap();

    let entries = journal::prepare(home, &work, &plan.binding, &plan.outputs).unwrap();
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
    let updated: Value = serde_json::from_slice(&fs::read(&lock).unwrap()).unwrap();
    assert_eq!(updated["skills"]["fixture-personal"], record);
    assert_eq!(journal::identity(home, personal).unwrap(), installed_before);
    for name in super::PUBLIC_SKILLS {
        assert_eq!(updated["skills"][name]["commit"], fixture.request.public);
    }
    let rollback = Work::new(home).unwrap();
    let (binding, entries) = journal::rollback_plan(home, &host(home), &rollback).unwrap();
    let observations = plan::rollback_observations(home, &binding).unwrap();
    journal::activate(
        home,
        &rollback,
        binding,
        "c".repeat(64),
        entries,
        || observations.verify(home),
        |entries| observations.verify_retained(home, entries),
    )
    .unwrap();
    assert_eq!(fs::read(&lock).unwrap(), lock_before);
    assert_eq!(journal::identity(home, personal).unwrap(), installed_before);
    assert_eq!(journal::identity(home, package).unwrap(), package_before);
    assert_eq!(fs::read_link(&alias).unwrap(), alias_before);
    assert!(fixture.try_plan().is_ok());
}

#[path = "workspace_tests.rs"]
mod workspace_tests;
