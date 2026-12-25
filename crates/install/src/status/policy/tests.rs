use super::*;

const APPROVAL: &str = "https://github.com/example/private/issues/42#issuecomment-123";

fn installed_rule() -> Value {
    json!({
        "id":"chief-inbox", "action":"inbox.send", "when":{"toChief":true},
        "decide":"deny", "reason":"private policy reason",
    })
}

fn exception(id: &str) -> Value {
    json!({
        "id":id, "rule":"chief-inbox", "host":"test-host", "uses":1,
        "expires_at":"2026-12-01T00:00:00.0001+00:00", "approval":APPROVAL,
    })
}

fn at(value: &str) -> OffsetDateTime {
    use time::format_description::well_known::Rfc3339;
    OffsetDateTime::parse(value, &Rfc3339).unwrap()
}

fn write_exceptions(path: &Path, entries: &[Value]) -> Vec<u8> {
    let bytes = serde_json::to_vec(&json!({"version":1,"exceptions":entries})).unwrap();
    fs::write(path, &bytes).unwrap();
    bytes
}

#[test]
fn exception_status_is_ordered_and_read_only() {
    let fixture = tempfile::tempdir().unwrap();
    let config = fixture.path().join("exceptions.yml");
    let state = fixture.path().join("state");
    let claims = state.join("exception-claims/v1");
    let rules = BTreeSet::from(["chief-inbox"]);
    let now = at("2026-12-01T00:00:00Z");
    let read = |now| exceptions::report(&config, &state, &rules, Some("test-host"), now);
    assert!(read(now).is_none());

    let active = exception("active");
    let consumed = exception("consumed");
    let mut wrong_host = exception("wrong-host");
    wrong_host["host"] = json!("TEST-HOST");
    wrong_host["thread"] = json!("mcp:launch:fixture");
    let mut no_context = exception("no-context");
    no_context["thread"] = json!("mcp:launch:fixture");
    let mut expired = exception("expired");
    expired["host"] = json!("other-host");
    expired["expires_at"] = json!("2026-11-30T23:59:59Z");
    let mut broken_claim = expired.clone();
    broken_claim["id"] = json!("broken-claim");

    let original = write_exceptions(
        &config,
        &[
            active,
            consumed,
            wrong_host,
            no_context,
            expired,
            broken_claim,
        ],
    );
    fs::create_dir_all(claims.join("consumed/1")).unwrap();
    fs::create_dir_all(claims.join("broken-claim")).unwrap();
    fs::write(claims.join("broken-claim/1"), "private claim content").unwrap();

    let rows = read(now).unwrap();
    let statuses: Vec<_> = rows
        .iter()
        .map(|row| (row["id"].as_str().unwrap(), row["status"].as_str().unwrap()))
        .collect();
    assert_eq!(
        statuses,
        [
            ("broken-claim", "invalid"),
            ("expired", "expired"),
            ("wrong-host", "scope-mismatched"),
            ("no-context", "scope-mismatched"),
            ("consumed", "exhausted"),
            ("active", "active"),
        ]
    );
    assert_eq!(rows[0]["reason"], "unreadable exception claims");
    assert!(rows[2].get("reason").is_none());
    assert_eq!(rows[3]["reason"], "no thread context");
    assert_eq!(rows[4]["remaining_uses"], 0);
    assert_eq!(rows[5]["remaining_uses"], 1);
    let text = json!(rows).to_string();
    assert!(!text.contains(APPROVAL));
    assert!(!text.contains("private claim content"));
    assert_eq!(
        read(at("2026-12-01T00:00:00.001Z")).unwrap()[1]["id"],
        "active"
    );
    assert_eq!(fs::read(&config).unwrap(), original);
    assert!(!claims.join("active").exists());
    assert_eq!(fs::read_dir(claims.join("consumed")).unwrap().count(), 1);
}

#[test]
fn invalid_exception_fields_do_not_expose_their_content() {
    let fixture = tempfile::tempdir().unwrap();
    let config = fixture.path().join("exceptions.yml");
    let state = fixture.path().join("state");
    let rules = BTreeSet::from(["chief-inbox"]);
    let now = at("2026-12-01T00:00:00Z");
    let read = || exceptions::report(&config, &state, &rules, Some("test-host"), now).unwrap();
    for (key, value, reason) in [
        ("id", json!("../private"), "unsafe or duplicate ID"),
        ("id", json!("nul"), "unsafe or duplicate ID"),
        ("host", json!("*"), "invalid host or thread scope"),
        ("thread", Value::Null, "invalid host or thread scope"),
        ("rule", json!("unknown"), "unknown rule ID"),
        (
            "approval",
            json!("https://github.com/../private/issues/42"),
            "invalid approval link",
        ),
        (
            "approval",
            json!("t3-thread://v2/one/two%2G"),
            "invalid approval link",
        ),
        ("uses", json!(1.0), "uses must be a positive safe integer"),
        (
            "uses",
            json!(1u64 << 53),
            "uses must be a positive safe integer",
        ),
        (
            "expires_at",
            json!("2026-11-31T00:00:00Z"),
            "expires_at must be an RFC 3339 UTC timestamp",
        ),
        (
            "expires_at",
            json!("2017-12-31T23:59:60Z"),
            "expires_at must be an RFC 3339 UTC timestamp",
        ),
        (
            "expires_at",
            json!("2026-12-01T00:00:00-00:00"),
            "expires_at must be an RFC 3339 UTC timestamp",
        ),
        ("note", json!("private content"), "invalid exception fields"),
    ] {
        let mut row = exception("test");
        row[key] = value;
        write_exceptions(&config, &[row]);
        let rows = read();
        assert_eq!(rows[0]["status"], "invalid");
        assert_eq!(rows[0]["reason"], reason);
        assert!(!json!(rows).to_string().contains("private"));
    }

    write_exceptions(&config, &[exception("duplicate"), exception("duplicate")]);
    assert!(read()
        .iter()
        .all(|row| row["reason"] == "unsafe or duplicate ID"));
    fs::write(&config, "version: 1\nexceptions: []\nexceptions: []\n").unwrap();
    assert_eq!(
        read(),
        [json!({"status":"invalid","reason":"invalid exceptions.yml YAML"})]
    );
    fs::write(&config, "version: 1\nexceptions: !custom []\n").unwrap();
    assert_eq!(
        read(),
        [json!({"status":"invalid","reason":"invalid exceptions.yml YAML"})]
    );
    assert!(!state.exists());
}

#[test]
fn yaml_exception_accepts_a_t3_approval_and_a_published_leap_second() {
    let fixture = tempfile::tempdir().unwrap();
    let config = fixture.path().join("exceptions.yml");
    let state = fixture.path().join("state");
    fs::write(
        &config,
        "
version: 1
exceptions:
  - id: fixture
    rule: chief-inbox
    host: test-host
    uses: 2
    expires_at: 2016-12-31t23:59:60.5z
    approval: t3-thread://v2/test%3Aenvironment/mcp:launch:fixture
",
    )
    .unwrap();
    let rules = BTreeSet::from(["chief-inbox"]);
    let read =
        |now| exceptions::report(&config, &state, &rules, Some("test-host"), at(now)).unwrap();
    assert_eq!(read("2016-12-31T23:59:59.999Z")[0]["status"], "active");
    assert_eq!(read("2017-01-01T00:00:00Z")[0]["status"], "expired");
}

#[cfg(unix)]
#[test]
fn diagnostics_treat_symlinked_exception_files_and_claims_as_invalid() {
    use std::os::unix::fs::symlink;

    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path();
    let config = root.join("exceptions.yml");
    let target = root.join("target");
    let state = root.join("state");
    let rules = BTreeSet::from(["chief-inbox"]);
    let now = at("2026-12-01T00:00:00Z");
    let read = || exceptions::report(&config, &state, &rules, Some("test-host"), now).unwrap();
    write_exceptions(&target, &[exception("fixture")]);
    symlink(&target, &config).unwrap();
    assert_eq!(
        read()[0]["reason"],
        "expected a regular exceptions.yml within the file size limit"
    );

    fs::remove_file(&config).unwrap();
    write_exceptions(&config, &[exception("fixture")]);
    let actual = root.join("actual-state");
    fs::create_dir_all(actual.join("exception-claims/v1/fixture/1")).unwrap();
    symlink(&actual, &state).unwrap();
    assert_eq!(read()[0]["reason"], "unreadable exception claims");
}

#[test]
fn status_uses_only_verified_installed_rules_and_reports_dependencies() {
    let fixture = tempfile::tempdir().unwrap();
    let scope = Scope {
        home: canonical_dir(fixture.path()).unwrap(),
        workspace: None,
    };
    let mut state = State::default();
    let policy = json!({
        "manager_result_checkpoint":"ostrom",
        "inbox_intake":{"coordinator":{"environment":"fixture","thread":"fixture"}},
        "rules":[installed_rule()],
    });
    let compiled = json!({"base":{"policy":policy}});
    let path = scope.home.join(WORKERS);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, compiled.to_string()).unwrap();
    assert!(installed_policy(&scope, None, None).is_none());
    let legacy = json!({"workers_hash":hash(compiled.to_string().as_bytes())});
    assert_eq!(
        installed_policy(&scope, None, Some(&legacy)),
        Some(policy.clone())
    );

    let fingerprint = scope.snapshot(WORKERS).unwrap().fingerprint().unwrap();
    state.artifacts.insert(WORKERS.into(), fingerprint);
    let installed = installed_policy(&scope, Some(&state), None).unwrap();
    assert_eq!(
        rule_ids(&installed).unwrap(),
        BTreeSet::from(["chief-inbox"])
    );
    assert_eq!(
        dependency_warnings(&installed, false),
        [
            json!({"action":"inbox.send","rule":"policy.manager_result_checkpoint","tool":"ostrom"}),
            json!({"action":"inbox.send","rule":"policy.inbox_intake","tool":"ostrom"}),
        ]
    );
    assert!(dependency_warnings(&installed, true).is_empty());
    let mut bad_rule = installed_rule();
    bad_rule["when"]["toChief"] = json!("true");
    assert!(rule_ids(&json!({"rules":[bad_rule]})).is_none());
    assert!(rule_ids(&json!({"rules":[installed_rule(), installed_rule()]})).is_none());
    assert!(rule_ids(&json!({"rules":[]})).unwrap().is_empty());

    fs::write(path, format!("{compiled}\n")).unwrap();
    assert!(installed_policy(&scope, Some(&state), None).is_none());
    assert!(installed_policy(&scope, None, Some(&legacy)).is_none());
}

#[test]
fn exceptions_field_distinguishes_absent_and_empty_configuration() {
    let mut output = json!({"setup_state":"applied"});
    let mut diagnostics = Diagnostics {
        warnings: Vec::new(),
        exceptions: None,
    };
    diagnostics.add_to(&mut output);
    assert_eq!(
        output,
        json!({"setup_state":"applied","policy_rule_dependency_warnings":[]})
    );
    diagnostics.exceptions = Some(Vec::new());
    diagnostics.add_to(&mut output);
    assert_eq!(output["policy_exceptions"], json!([]));
    assert_eq!(output["setup_state"], "applied");
}

#[test]
fn ostrom_requires_a_runnable_file_on_a_nonempty_path() {
    let fixture = tempfile::tempdir().unwrap();
    let path = fixture.path();
    let executable = path.join(if cfg!(windows) {
        "ostrom.exe"
    } else {
        "ostrom"
    });
    assert!(!ostrom_available(None));
    assert!(!ostrom_available(Some(OsStr::new(""))));
    fs::create_dir(&executable).unwrap();
    assert!(!ostrom_available(Some(path.as_os_str())));
    fs::remove_dir(&executable).unwrap();

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::write(&executable, "").unwrap();
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(!ostrom_available(Some(path.as_os_str())));
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(ostrom_available(Some(path.as_os_str())));
    }
}
