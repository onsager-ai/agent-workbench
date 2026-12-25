// Include the implementation so the sync transport, time and filesystem failures can be
// exercised without calling a real Ostrom executable or touching the user's home.
include!("../src/roster.rs");

mod tests {
    use super::*;

    struct Fixture {
        _temp: tempfile::TempDir,
        home: PathBuf,
        root: PathBuf,
        t3: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let temp = tempfile::tempdir().unwrap();
            let home = temp.path().canonicalize().unwrap();
            let root = home.join(".local/state/agent-workbench");
            let t3 = home.join("synthetic-t3");
            Self {
                _temp: temp,
                home,
                root,
                t3,
            }
        }

        fn sync(&self, code: i32, stdout: Vec<u8>) -> Result<(bool, u64), String> {
            sync_with(&self.root, &self.t3, |_| Ok(Response { code, stdout }))
        }

        fn status(&self) -> Value {
            status_at(&self.root, &self.t3, OffsetDateTime::now_utc())
        }

        fn write(&self, name: &str, bytes: &[u8]) {
            fs::create_dir_all(&self.root).unwrap();
            fs::write(self.root.join(name), bytes).unwrap();
        }

        fn read(&self, name: &str) -> Vec<u8> {
            fs::read(self.root.join(name)).unwrap()
        }

        fn set_environment(&self, id: &str) {
            fs::create_dir_all(self.t3.join("userdata")).unwrap();
            fs::write(self.t3.join("userdata/environment-id"), id).unwrap();
        }
    }

    fn snapshot(generation: u64) -> Value {
        json!({
            "schema":"ostrom-roster/v1", "generation":generation,
            "as_of":"2026-12-08T00:00:00Z", "generated_at":"2026-12-08T00:00:00Z", "lanes":[]
        })
    }

    fn lane(id: &str, environment: &str, host: &str, harness: &str) -> Value {
        json!({
            "id":id, "name":id, "state":"active", "role":"lane", "host":host,
            "env":environment, "thread":format!("thread-{id}"), "harness":harness,
            "previous_threads":[], "paths":[], "repos":[]
        })
    }

    fn decode(value: &Value) -> Result<Value, String> {
        valid_snapshot(&json_line(value))
    }

    #[test]
    fn roster_envelope_is_bounded_and_exact() {
        let mut bytes = b"\xef\xbb\xbf".to_vec();
        bytes.extend_from_slice(&json_line(&snapshot(1)));
        assert_eq!(valid_snapshot(&bytes).unwrap()["generation"], 1);
        for malformed in [
            b"{".as_slice(),
            &[0xff, 0xfe],
            &vec![b' '; MAX_SNAPSHOT + 1],
        ] {
            assert!(valid_snapshot(malformed).is_err());
        }
        for generation in [json!(0), json!(1.5), json!(9_007_199_254_740_992_u64)] {
            let mut value = snapshot(1);
            value["generation"] = generation;
            assert!(decode(&value).is_err());
        }
        let mut value = snapshot(1);
        value["generated_at"] = json!("2026-12-08T00:01:00Z");
        assert!(decode(&value)
            .unwrap_err()
            .contains("timestamps must be equal"));
        for timestamp in [
            "2026-02-30T00:00:00Z",
            "2026-12-08t00:00:00Z",
            "2026-12-08T00:00:60Z",
            "2026-12-08T00:00:00+00:00",
        ] {
            value["as_of"] = json!(timestamp);
            value["generated_at"] = json!(timestamp);
            assert!(decode(&value).is_err(), "{timestamp}");
        }
        let mut value = snapshot(1);
        value["extra"] = json!(true);
        assert!(decode(&value).is_err());
    }

    #[test]
    fn lanes_require_sorted_unique_ids_owners_and_bounded_history() {
        let mut value = snapshot(1);
        let alpha = lane("alpha", "local", "host-a", "codex");
        let mut beta = lane("beta", "local", "host-b", "codex");
        beta["thread"] = alpha["thread"].clone();
        value["lanes"] = json!([alpha, beta]);
        assert!(decode(&value).unwrap_err().contains("env/thread"));
        value["lanes"][1]["role"] = json!("observer");
        assert!(decode(&value).is_ok());
        value["lanes"][1]["id"] = json!("alpha");
        assert!(decode(&value).unwrap_err().contains("duplicate lane id"));
        value["lanes"][1]["id"] = json!("a");
        assert!(decode(&value).unwrap_err().contains("sorted"));
        value["lanes"][1]["id"] = json!("beta");
        let first = json!({"env":"a","thread":"a","moved_at":"2026-12-08T00:00:00Z"});
        let second = json!({"env":"b","thread":"b","moved_at":"2026-12-08T00:00:00.1Z"});
        value["lanes"][0]["previous_threads"] = json!([first, second]);
        assert!(decode(&value).unwrap_err().contains("newest first"));
        value["lanes"][0]["previous_threads"]
            .as_array_mut()
            .unwrap()
            .reverse();
        assert!(decode(&value).is_ok());
        value["lanes"][0]["paths"] = json!([""]);
        assert!(decode(&value).is_err());
        value["lanes"][0]["paths"] = json!(["fixture"]);
        value["lanes"][0]["name"] = json!("🦀".repeat(61));
        assert!(decode(&value).is_err());
    }

    #[test]
    fn state_uses_explicit_home_and_preserves_override_precedence() {
        let f = Fixture::new();
        let home = f.home.join("unused/../.");
        assert_eq!(choose_state_root(&home, None, None, true).unwrap(), f.root);
        let primary = f.home.join("agent-workbench");
        let xdg = f.home.join("xdg");
        assert_eq!(
            choose_state_root(
                &home,
                Some(primary.clone().into()),
                Some(xdg.clone().into()),
                true
            )
            .unwrap(),
            primary.join("agent-workbench")
        );
        assert_eq!(
            choose_state_root(&home, Some(OsString::new()), Some(xdg.clone().into()), true)
                .unwrap(),
            xdg.join("agent-workbench")
        );
        assert!(choose_state_root(&home, Some("relative".into()), Some(xdg.into()), true).is_err());
        assert_eq!(
            choose_state_root(&home, Some("relative".into()), None, false).unwrap(),
            env::current_dir().unwrap().join("relative/agent-workbench")
        );
    }

    #[test]
    fn sync_sends_exact_etag_and_preserves_snapshot_bytes() {
        let f = Fixture::new();
        let bytes = serde_json::to_vec_pretty(&snapshot(5)).unwrap();
        assert_eq!(
            sync_with(&f.root, &f.t3, |args| {
                assert_eq!(args, ["roster", "snapshot"]);
                Ok(Response {
                    code: 0,
                    stdout: bytes.clone(),
                })
            })
            .unwrap(),
            (false, 5)
        );
        assert_eq!(
            sync_with(&f.root, &f.t3, |args| {
                assert_eq!(
                    args,
                    [
                        "roster",
                        "snapshot",
                        "--if-none-match",
                        "\"ostrom-roster-v1-5\""
                    ]
                );
                Ok(Response {
                    code: 3,
                    stdout: Vec::new(),
                })
            })
            .unwrap(),
            (true, 5)
        );
        assert_eq!(f.sync(0, bytes.clone()).unwrap(), (true, 5));
        assert_eq!(f.read(SNAPSHOT), bytes);
        assert!(f
            .sync(0, json_line(&snapshot(5)))
            .unwrap_err()
            .contains("bytes differ"));
        assert!(f
            .sync(0, json_line(&snapshot(4)))
            .unwrap_err()
            .contains("rollback"));
        assert_eq!(f.read(SNAPSHOT), bytes);
        let report = f.status();
        assert_eq!(report["roster"], json!({"state":"valid","generation":5}));
        assert_eq!(report["roster_sync_status_state"], "valid");
        assert_eq!(report["roster_stale"], false);
        assert!(report["roster_last_failure"]
            .as_str()
            .unwrap()
            .contains("rollback"));
    }

    #[test]
    fn failures_diagnose_unavailable_and_malformed_candidates() {
        let f = Fixture::new();
        assert!(f
            .sync(3, vec![])
            .unwrap_err()
            .contains("without a valid accepted roster"));
        let report = f.status();
        assert_eq!(report["roster"]["state"], "missing");
        assert_eq!(report["roster_sync_status_state"], "valid");
        assert_eq!(report["roster_stale"], true);
        assert!(serde_json::from_slice::<Value>(&f.read(STATUS))
            .unwrap()
            .get("generation")
            .is_none());

        let accepted = json_line(&snapshot(2));
        f.sync(0, accepted.clone()).unwrap();
        for (code, bytes, expected) in [
            (1, vec![], "transport, timeout, HTTP, or size limit"),
            (2, vec![], "usage error"),
            (3, b"unexpected".to_vec(), "output for an unchanged"),
            (127, vec![], "unexpected exit code"),
            (0, b"{".to_vec(), "valid JSON"),
            (0, vec![b' '; MAX_SNAPSHOT + 1], "40 KB"),
        ] {
            assert!(f.sync(code, bytes).unwrap_err().contains(expected));
            assert_eq!(f.read(SNAPSHOT), accepted);
            assert!(f.status()["roster_last_failure"]
                .as_str()
                .unwrap()
                .contains(expected));
        }
    }

    #[test]
    fn prevents_rebase_after_invalid_older_or_missing_snapshot() {
        let f = Fixture::new();
        f.sync(0, json_line(&snapshot(5))).unwrap();
        for bytes in [json_line(&snapshot(4)), b"{corrupt".to_vec()] {
            f.write(SNAPSHOT, &bytes);
            let error = sync_with(&f.root, &f.t3, |_| {
                panic!("invalid local state must be rejected before transport")
            })
            .unwrap_err();
            assert!(error.contains(ROSTER_RECOVERY));
            assert_eq!(f.read(SNAPSHOT), bytes);
            assert_eq!(f.status()["roster"]["state"], "invalid");
        }
        fs::rename(f.root.join(SNAPSHOT), f.root.join("roster.corrupt")).unwrap();
        assert!(f
            .sync(0, json_line(&snapshot(4)))
            .unwrap_err()
            .contains("rollback"));
        assert!(f
            .sync(0, json_line(&snapshot(5)))
            .unwrap_err()
            .contains("cannot verify the snapshot bytes"));
        f.sync(0, json_line(&snapshot(6))).unwrap();
        assert_eq!(f.status()["roster_last_failure"], Value::Null);
        assert_eq!(f.read("roster.corrupt"), b"{corrupt");
    }

    #[test]
    fn invalid_status_requires_evidence_to_recover() {
        let f = Fixture::new();
        f.write(SNAPSHOT, b"invalid");
        assert!(f
            .sync(0, json_line(&snapshot(1)))
            .unwrap_err()
            .contains("present but invalid"));
        let status: Value = serde_json::from_slice(&f.read(STATUS)).unwrap();
        assert_eq!(status.get("generation"), Some(&Value::Null));
        fs::remove_file(f.root.join(SNAPSHOT)).unwrap();
        assert!(f
            .sync(0, json_line(&snapshot(1)))
            .unwrap_err()
            .contains("generation is unknown"));
        for bad in [
            b"null".as_slice(),
            b"{ malformed status",
            br#"{"synced_at":{"toString":null}}"#,
        ] {
            f.write(STATUS, bad);
            assert_eq!(f.status()["roster_sync_status_state"], "invalid");
            assert!(f
                .sync(0, json_line(&snapshot(4)))
                .unwrap_err()
                .contains("generation is unknown"));
            assert_eq!(f.read(STATUS), bad);
            f.write(SNAPSHOT, &json_line(&snapshot(5)));
            assert_eq!(f.sync(3, vec![]).unwrap(), (true, 5));
            assert_eq!(f.status()["roster_sync_status_state"], "valid");
            fs::remove_file(f.root.join(SNAPSHOT)).unwrap();
        }
    }

    #[test]
    fn derives_local_projections_and_clears_them_when_identity_is_missing() {
        let f = Fixture::new();
        f.set_environment("local\n");
        let legacy = b"{\"sessions\":[\"legacy-session\"]}\n";
        f.write("codex-managers.json", legacy);
        f.write(MODE, br#"{"mode":"shadow"}"#);
        let mut parked = lane("delta", "local", "parked-host", "antigravity");
        parked["state"] = json!("parked");
        parked["harness"] = Value::Null;
        let mut value = snapshot(1);
        value["lanes"] = json!([
            lane("alpha", "local", "host-a", "codex"),
            lane("beta", "local", "host-b", "antigravity"),
            parked,
            lane("gamma", "elsewhere", "host-c", "codex"),
        ]);
        f.sync(0, json_line(&value)).unwrap();
        assert_eq!(f.read(CODEX), b"{\"threads\":[\"thread-alpha\"]}\n");
        assert_eq!(f.read(ANTIGRAVITY), b"{\"threads\":[\"thread-beta\"]}\n");
        assert_eq!(f.read("codex-managers.json"), legacy);
        assert_eq!(f.status()["identity_mode"], "shadow");
        assert_eq!(
            f.status()["roster_enrolment_warning"],
            "multiple roster host labels in local environment: host-a, host-b"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&f.root).unwrap().permissions().mode() & 0o777,
                0o700
            );
            for name in [SNAPSHOT, STATUS, CODEX, ANTIGRAVITY] {
                assert_eq!(
                    fs::metadata(f.root.join(name))
                        .unwrap()
                        .permissions()
                        .mode()
                        & 0o777,
                    0o600
                );
            }
        }
        f.set_environment("elsewhere");
        f.sync(3, vec![]).unwrap();
        assert_eq!(f.read(CODEX), b"{\"threads\":[\"thread-gamma\"]}\n");
        fs::remove_file(f.t3.join("userdata/environment-id")).unwrap();
        f.sync(3, vec![]).unwrap();
        assert_eq!(f.read(CODEX), b"{\"threads\":[]}\n");
        assert_eq!(f.read(ANTIGRAVITY), b"{\"threads\":[]}\n");
        assert_eq!(f.read("codex-managers.json"), legacy);
        assert_eq!(
            f.status()["roster_enrolment_warning"],
            "local T3 environment identity is missing"
        );
    }

    #[test]
    fn failed_projection_staging_keeps_prior_roster_and_enrolments() {
        let f = Fixture::new();
        f.set_environment("local");
        let accepted = json_line(&snapshot(1));
        f.sync(0, accepted.clone()).unwrap();
        let projection = f.read(CODEX);
        fs::remove_file(f.root.join(ANTIGRAVITY)).unwrap();
        fs::create_dir(f.root.join(ANTIGRAVITY)).unwrap();
        let mut next = snapshot(2);
        next["lanes"] = json!([lane("alpha", "local", "host-a", "codex")]);
        assert!(f.sync(0, json_line(&next)).is_err());
        assert_eq!(f.read(SNAPSHOT), accepted);
        assert_eq!(f.read(CODEX), projection);
        assert!(f.status()["roster_last_failure"].is_string());
    }

    #[test]
    fn publication_rolls_back_partial_renames_and_cleans_temporary_files() {
        let f = Fixture::new();
        f.write(CODEX, b"old codex");
        let blocker = f.root.join(STATUS);
        let writes = [
            Publication::stage(f.root.join(CODEX), b"new codex", Some(b"old codex")).unwrap(),
            Publication::stage(f.root.join(ANTIGRAVITY), b"new antigravity", None).unwrap(),
            Publication::stage(blocker.clone(), b"new status", None).unwrap(),
        ];
        fs::create_dir(&blocker).unwrap();
        assert!(publish(writes.into()).is_err());
        assert_eq!(f.read(CODEX), b"old codex");
        assert_eq!(fs::read_dir(&f.root).unwrap().count(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn duplicate_descriptor_does_not_extend_the_roster_lock() {
        let f = Fixture::new();
        prepare_root(&f.root).unwrap();
        let lock = acquire_lock(&f.root).unwrap();
        let inherited = lock.0.try_clone().unwrap();
        assert!(acquire_lock(&f.root).is_err());
        drop(lock);
        assert_eq!(f.sync(0, json_line(&snapshot(1))).unwrap(), (false, 1));
        drop(inherited);
    }

    #[test]
    fn sync_holds_the_generation_lock_during_fetch() {
        let f = Fixture::new();
        sync_with(&f.root, &f.t3, |_| {
            assert!(sync_with(&f.root, &f.t3, |_| panic!("overlapping fetch"))
                .unwrap_err()
                .contains("lock roster state"));
            Ok(Response {
                code: 0,
                stdout: json_line(&snapshot(1)),
            })
        })
        .unwrap();
        assert_eq!(f.sync(0, json_line(&snapshot(2))).unwrap(), (false, 2));
    }

    #[test]
    fn status_reports_staleness_and_falls_back_to_legacy_on_invalid_mode() {
        let f = Fixture::new();
        assert_eq!(f.status()["identity_mode_state"], "default");
        for mode in [b"{".as_slice(), br#"{"mode":"roster"}"#] {
            f.write(MODE, mode);
            let report = f.status();
            assert_eq!(report["identity_mode"], "legacy");
            assert_eq!(report["identity_mode_state"], "invalid");
            assert!(report["identity_mode_error"].is_string());
        }
        fs::remove_file(f.root.join(MODE)).unwrap();
        fs::create_dir(f.root.join(MODE)).unwrap();
        assert_eq!(f.status()["identity_mode_state"], "invalid");
        f.write(
            STATUS,
            &json_line(&json!({
                "generation":1, "last_attempt_at":"2000-01-01T00:00:00Z",
                "synced_at":"2000-01-01T00:00:00Z","last_failure":null
            })),
        );
        assert_eq!(f.status()["roster_stale"], true);
    }

    #[test]
    fn shadow_status_counts_recent_complete_rows_with_coverage() {
        let f = Fixture::new();
        let log = f.root.join("roster-shadow.jsonl");
        fs::create_dir_all(&f.root).unwrap();
        let mut file = File::create(&log).unwrap();
        file.write_all(
            br#"{"lane":"example","generation":1,"agreement":true,"unavailable":false}"#,
        )
        .unwrap();
        file.write_all(b"\n").unwrap();
        file.seek(SeekFrom::Start(MAX_SHADOW)).unwrap();
        let recent = concat!(
            "{\"lane\":\"example\",\"generation\":1,\"agreement\":true,\"unavailable\":false,\"field\":\"caller_role\"}\n",
            "bad row\n",
            "{\"lane\":\"example\",\"generation\":1,\"agreement\":false,\"unavailable\":false,\"field\":\"chief_footer\"}\n",
            "{\"lane\":\"example\",\"generation\":1,\"agreement\":true,\"unavailable\":false}\n",
            "{\"lane\":\"unmatched\",\"generation\":null,\"agreement\":false,\"unavailable\":true,\"field\":\"chief_footer\"}\n",
        );
        write!(file, "\n{recent}{{\"incomplete\":").unwrap();
        drop(file);
        let shadow = &f.status()["roster_shadow"];
        assert_eq!(shadow["observation"]["state"], "unverified");
        assert_eq!(
            shadow["log_byte_coverage"],
            json!({
                "state": "partial", "file_bytes": fs::metadata(&log).unwrap().len(),
                "from_byte": MAX_SHADOW + 1, "to_byte": MAX_SHADOW + 1 + recent.len() as u64,
                "invalid_rows": 1, "capped": true, "writer_locked": false
            })
        );
        assert_eq!(
            shadow["by_lane_generation"]["example@1"],
            json!({"agreements":2,"disagreements":1,"unavailable":0})
        );
        assert_eq!(shadow["by_field"]["caller_role"]["agreements"], 1);
        assert_eq!(shadow["by_field"]["unclassified"]["agreements"], 1);
        assert_eq!(
            shadow["by_field"]["chief_footer"]["by_lane_generation"]["unmatched@null"]
                ["unavailable"],
            1
        );
        fs::remove_file(log).unwrap();
        fs::create_dir(f.root.join("roster-shadow.jsonl.lock")).unwrap();
        let coverage = &f.status()["roster_shadow"]["log_byte_coverage"];
        assert_eq!(coverage["state"], "partial");
        assert_eq!(coverage["writer_locked"], true);
        assert_eq!(coverage["capped"], false);
    }

    const NPM_SHIM: &str = concat!(
        "@ECHO off\nGOTO start\n:find_dp0\nSET dp0=%~dp0\nEXIT /b\n:start\nSETLOCAL\nCALL :find_dp0\n\n",
        "IF EXIST \"%dp0%\\node.exe\" (\n  SET \"_prog=%dp0%\\node.exe\"\n) ELSE (\n  SET \"_prog=node\"\n",
        ")\n\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & set PATHEXT=%PATHEXT:;.JS;=;% & ",
        "\"%_prog%\"  \"%dp0%\\node_modules\\ostrom-fixture\\cli.mjs\" %*\n"
    );

    #[test]
    fn recognizes_npm_batch_shims_without_accepting_shell_scripts() {
        let target = Some(r"node_modules\ostrom-fixture\cli.mjs".to_owned());
        assert_eq!(npm_shim_target(&NPM_SHIM.replace('\n', "\r\n")), target);
        let previous = NPM_SHIM.replace(
            "\n)\n\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & set PATHEXT=%PATHEXT:;.JS;=;% & ",
            "\n  SET PATHEXT=%PATHEXT:;.JS;=;%\n)\n\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & ",
        );
        assert_eq!(npm_shim_target(&previous), target);
        for invalid in [
            "@echo off\nexit /b 3\n".to_owned(),
            format!("{NPM_SHIM}whoami\n"),
            NPM_SHIM.replace("node_modules", "C:\\node_modules"),
            NPM_SHIM.replace("node_modules", "%PATH%"),
        ] {
            assert_eq!(npm_shim_target(&invalid), None);
        }
    }

    #[cfg(unix)]
    #[test]
    fn state_refuses_symlink_roots_and_snapshot_files() {
        use std::os::unix::fs::symlink;
        let f = Fixture::new();
        let outside = f.home.join("outside");
        fs::create_dir(&outside).unwrap();
        fs::create_dir_all(f.root.parent().unwrap()).unwrap();
        symlink(&outside, &f.root).unwrap();
        assert!(sync_with(&f.root, &f.t3, |_| panic!(
            "unsafe root consulted transport"
        ))
        .is_err());
        assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
        fs::remove_file(&f.root).unwrap();
        fs::create_dir(&f.root).unwrap();
        symlink(outside.join("missing"), f.root.join(SNAPSHOT)).unwrap();
        assert!(sync_with(&f.root, &f.t3, |_| panic!(
            "unsafe file consulted transport"
        ))
        .unwrap_err()
        .contains("present but invalid"));
        assert!(fs::symlink_metadata(f.root.join(SNAPSHOT))
            .unwrap()
            .is_symlink());
        assert_eq!(f.status()["roster"]["state"], "invalid");
    }

    #[cfg(unix)]
    #[test]
    fn native_sync_uses_normalized_home_without_home_environment() {
        use std::os::unix::fs::PermissionsExt;
        let f = Fixture::new();
        let bin = f.home.join("fixture & bin");
        let home = f.home.join("selected home");
        let ostrom = bin.join("ostrom");
        let bytes = json_line(&snapshot(1));
        fs::create_dir(&bin).unwrap();
        fs::create_dir(&home).unwrap();
        let script = format!(
            "#!/bin/sh\ncase \"$#\" in\n2) printf '%s\\n' '{}' ;;\n4) test \"$3\" = '--if-none-match' && test \"$4\" = '\"ostrom-roster-v1-1\"' && exit 3; exit 2 ;;\n*) exit 2 ;;\nesac\n",
            std::str::from_utf8(&bytes).unwrap().trim_end(),
        );
        fs::write(&ostrom, script).unwrap();
        fs::set_permissions(&ostrom, fs::Permissions::from_mode(0o700)).unwrap();
        let run = || {
            Command::new(env!("CARGO_BIN_EXE_awb"))
                .current_dir(&f.home)
                .env_clear()
                .env("PATH", &bin)
                .env("AGENT_WORKBENCH_STATE_HOME", "")
                .arg("sync")
                .arg("--home")
                .arg("fixture-does-not-exist/../selected home/.")
                .output()
                .unwrap()
        };
        let initial = run();
        assert!(initial.status.success(), "{:?}", initial);
        assert_eq!(
            fs::read(home.join(".local/state/agent-workbench").join(SNAPSHOT)).unwrap(),
            bytes
        );
        let repeated = run();
        assert!(repeated.status.success(), "{:?}", repeated);
        assert!(String::from_utf8_lossy(&repeated.stdout).contains("unchanged at generation 1"));
    }

    #[cfg(windows)]
    #[test]
    fn windows_native_subprocess_reports_its_output_and_exit_code() {
        let mut command = Command::new(env!("CARGO_BIN_EXE_awb"));
        command.arg("--version");
        let response = run_snapshot(command, DEADLINE, || false).unwrap();
        assert_eq!(response.code, 0);
        assert!(!response.stdout.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn subprocess_bounds_stdout_and_stderr_and_reports_missing_binary() {
        let f = Fixture::new();
        let missing = run_snapshot(
            Command::new(f.home.join("missing-ostrom")),
            DEADLINE,
            || false,
        );
        assert!(missing.err().unwrap().contains("missing from PATH"));
        for (script, message) in [
            ("exec /usr/bin/yes fixture", "40 KB"),
            ("exec /usr/bin/yes private-fixture >&2", "stderr exceeds"),
        ] {
            let mut command = Command::new("/bin/sh");
            command.args(["-c", script]);
            let error = run_snapshot(command, DEADLINE, || false).err().unwrap();
            assert!(error.contains(message), "{error}");
            assert!(!error.contains("private-fixture"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn deadline_and_cancellation_reap_the_snapshot_subprocess() {
        let f = Fixture::new();
        let pid_file = f.home.join("pid");
        assert_eq!(DEADLINE, Duration::from_secs(5));
        for (timeout, cancel, expected) in [
            (Duration::from_millis(300), false, "timed out"),
            (Duration::from_secs(2), true, "cancelled"),
        ] {
            let mut command = Command::new("/bin/sh");
            command
                .args([
                    "-c",
                    "printf '%s\\n' \"$$\" > \"$PID_FILE\"; /bin/sleep 30 & wait",
                ])
                .env("PID_FILE", &pid_file);
            let began = Instant::now();
            let error = run_snapshot(command, timeout, || {
                cancel && fs::read_to_string(&pid_file).is_ok_and(|pid| pid.ends_with('\n'))
            })
            .err()
            .unwrap();
            assert!(error.contains(expected), "{error}");
            assert!(began.elapsed() < Duration::from_secs(3));
            let pid: libc::pid_t = fs::read_to_string(&pid_file)
                .unwrap()
                .trim()
                .parse()
                .unwrap();
            // SAFETY: signal zero only checks whether the recorded child PID exists.
            assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
            assert_eq!(io::Error::last_os_error().raw_os_error(), Some(libc::ESRCH));
            fs::remove_file(&pid_file).unwrap();
        }
    }
}
