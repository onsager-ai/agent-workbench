use super::artifact;
use super::journal::{self, Output, Work};
use super::operator::{accept_review, describe_change, Request};
use super::{digest, plan, Binding, Error, Host, SOURCE};
use flate2::{write::GzEncoder, Compression};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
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
    }
}

fn make_state_root(home: &Path) {
    fs::create_dir_all(home.join(".local/state/agent-workbench")).unwrap();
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

fn archive(version: &str, commit: &str) -> (Vec<u8>, Vec<u8>) {
    let mut native = b"\x7fELF\x02\x01".to_vec();
    native.resize(32, 0);
    native[18] = if std::env::consts::ARCH == "x86_64" {
        62
    } else {
        183
    };
    let mut tar = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::fast()));
    let (_, cpu) = artifact::platform().unwrap();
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

struct Fixture {
    _temp: tempfile::TempDir,
    home: PathBuf,
    request: Request,
    bootstrap: PathBuf,
    search: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        make_state_root(&home);
        fs::create_dir(home.join("npm")).unwrap();
        let scope = crate::Scope {
            home: home.clone(),
            workspace: None,
        };
        let prior = b"prior native fixture";
        let binary = crate::Snapshot::file(prior, 0o755);
        let alias = crate::Snapshot::Link {
            target: "awb".into(),
        };
        let mut state = crate::State {
            schema: 2,
            release: "0.0.1".into(),
            executable: home.join(crate::BINARY),
            executable_hash: digest(prior),
            ..Default::default()
        };
        state
            .artifacts
            .insert(crate::BINARY.into(), binary.fingerprint().unwrap());
        state
            .artifacts
            .insert(crate::ALIAS.into(), alias.fingerprint().unwrap());
        let mut changes = vec![
            scope.change(crate::BINARY, binary).unwrap(),
            scope.change(crate::ALIAS, alias).unwrap(),
        ];
        crate::skills::install(&scope, &mut state, &mut changes).unwrap();
        crate::skills::plan_instructions(&scope, &mut state, None, false, false, &mut changes)
            .unwrap();
        let options = crate::Options {
            trust: true,
            ..Default::default()
        };
        crate::registration::plan(&scope, &mut state, None, &options, "install", &mut changes)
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
            previous_package: None,
            previous_public: Some("4".repeat(40)),
            personal: None,
            previous_personal: None,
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
        .unwrap()
    }
}

#[test]
fn accepted_native_plan_updates_release_and_preserves_foreign_files() {
    let fixture = Fixture::new();
    let home = &fixture.home;
    let _lock = journal::lock(home).unwrap();
    let work = Work::new(home).unwrap();
    let plan = fixture.plan();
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
