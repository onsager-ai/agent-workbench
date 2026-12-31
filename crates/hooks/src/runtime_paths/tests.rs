use super::*;
use crate::protocol::{Harness, Request};
use crate::{shell, writes_protected, Context, PathClass, Policy, ProtectedPaths};
use serde_json::{json, Map};
use std::cell::OnceCell;

const PROFILE: &str = "profile";
const UNIVERSAL: &str = "npm/node_modules/@onsager/awb";
const PLATFORM: &str = "npm/node_modules/@onsager/awb-linux-x64";
const BUNDLE: &str = "bin/native/awb-linux-x64";

struct Fixture {
    temp: tempfile::TempDir,
    home: PathBuf,
    workers: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join(PROFILE);
        let state = home.join(INSTALL_STATE);
        fs::create_dir_all(state.parent().unwrap()).unwrap();
        let workers = state.with_file_name("workers.json");
        fs::write(&workers, b"{}").unwrap();
        Fixture {
            temp,
            home,
            workers,
        }
    }

    fn cwd(&self) -> &Path {
        self.temp.path()
    }

    fn register(&self, executable: &str) {
        fs::write(self.home.join(INSTALL_STATE), self.registration(executable)).unwrap();
    }

    fn registration(&self, executable: &str) -> Vec<u8> {
        serde_json::to_vec(&json!({
            "schema": 2,
            "release": "1.2.3",
            "executable": self.cwd().join(executable),
            "executable_hash": "a".repeat(64)
        }))
        .unwrap()
    }

    fn shell_blocks(&self, command: &str) -> bool {
        shell::inspect_with_dialect(command, self.cwd(), Some(&self.workers), "posix")
            .iter()
            .any(|finding| finding.0.rule().id == "protected-config-write" && finding.0.denies())
    }

    fn direct_blocks(&self, path: &str, patch: bool) -> bool {
        self.direct_blocks_class(path, patch, PathClass::Trusted)
    }

    fn direct_blocks_class(&self, path: &str, patch: bool, class: PathClass) -> bool {
        let policy = Policy::new(Some(self.workers.clone()), self.cwd());
        let state = self.workers.parent().unwrap();
        let context = Context {
            harness: Harness::Codex,
            event: &Map::new(),
            home: &self.home,
            state,
            cwd: self.cwd(),
            policy: &policy,
            paths: OnceCell::new(),
            admit: None,
        };
        let paths = ProtectedPaths::new(&context, self.cwd());
        let request = if patch {
            Request {
                tool: "apply_patch".into(),
                input: json!(format!(
                    "*** Begin Patch\n*** Delete File: {path}\n*** End Patch"
                )),
            }
        } else {
            Request {
                tool: "Edit".into(),
                input: json!({"file_path": path}),
            }
        };
        writes_protected(&paths, class, patch, &request, self.cwd())
    }

    fn assert_write(&self, path: &str, blocked: bool) {
        assert_eq!(
            self.shell_blocks(&format!("printf x > '{path}'")),
            blocked,
            "shell: {path}"
        );
        assert_eq!(self.direct_blocks(path, false), blocked, "edit: {path}");
        assert_eq!(self.direct_blocks(path, true), blocked, "patch: {path}");
    }
}

#[cfg(unix)]
#[test]
fn native_routes_agree_on_workspace_metadata_and_installed_policy() {
    use resources::workspace::{PathError, Workspace};

    let fixture = Fixture::new();
    let cwd = fixture.cwd().canonicalize().unwrap();
    let workspace = Workspace::open(&cwd, &cwd).unwrap();
    for name in [
        ".agents/hooks.json",
        ".claude/settings.local.json",
        ".codex/hooks.json",
        ".codex/auth.json",
        ".github/hooks/agent-workbench.json",
        "profile/.claude/settings.local.json",
    ] {
        fixture.assert_write(name, true);
        let path = cwd.join(name);
        assert!(crate::share_download_is_protected(
            &fixture.home,
            &cwd,
            &path,
            &path
        ));
        assert!(matches!(workspace.file(name), Err(PathError::UnsafePath)));
    }
    for (name, class, rule) in [
        (
            "profile/.local/state/agent-workbench/exception-claims/new.json",
            PathClass::Exceptions,
            "exception-state",
        ),
        (
            "profile/.local/state/agent-workbench/one-shot-claims/new.json",
            PathClass::Jobs,
            "one-shot-state",
        ),
    ] {
        assert!(fixture.direct_blocks_class(name, false, class));
        assert!(fixture.direct_blocks_class(name, true, class));
        assert!(shell::inspect_with_dialect(
            &format!("touch '{name}'"),
            &cwd,
            Some(&fixture.workers),
            "posix"
        )
        .iter()
        .any(|finding| finding.0.rule().id == rule && finding.0.denies()));
        let path = cwd.join(name);
        assert!(crate::share_download_is_protected(
            &fixture.home,
            &cwd,
            &path,
            &path
        ));
    }
    let ordinary = "notes/settings.local.json";
    fixture.assert_write(ordinary, false);
    assert!(workspace.file(ordinary).is_ok());
    let path = cwd.join(ordinary);
    assert!(!crate::share_download_is_protected(
        &fixture.home,
        &cwd,
        &path,
        &path
    ));
}

#[test]
fn both_routes_protect_the_running_binary_and_managed_home_aliases() {
    let fixture = Fixture::new();
    let current = path_key(&env::current_exe().unwrap());
    fixture.assert_write(&current.to_string_lossy().replace('\\', "/"), true);
    let aliases: &[&str] = if cfg!(windows) {
        &["awb.exe", "awb.cmd", "agent-workbench.cmd"]
    } else {
        &["awb", "agent-workbench"]
    };
    for alias in aliases {
        fixture.assert_write(&format!("{PROFILE}/.local/bin/{alias}"), true);
    }
    fixture.assert_write(&format!("{PROFILE}/.local/bin/unrelated"), false);
    fixture.assert_write("workspace/bin/awb", false);
}

#[test]
fn both_routes_protect_the_registered_bundle_and_its_selector() {
    let fixture = Fixture::new();
    fixture.register(&format!("{UNIVERSAL}/{BUNDLE}"));
    for file in [
        BUNDLE,
        "bin/native/awb-darwin-arm64",
        SELECTOR,
        "package.json",
    ] {
        fixture.assert_write(&format!("{UNIVERSAL}/{file}"), true);
    }
    assert!(fixture.shell_blocks(&format!("mv {UNIVERSAL}/bin elsewhere")));
    assert!(fixture.direct_blocks(&format!("{UNIVERSAL}/bin"), false));
    assert!(!fixture.shell_blocks(&format!("cp {UNIVERSAL}/{SELECTOR} exported.mjs")));
    fixture.assert_write(&format!("{UNIVERSAL}/bin/native/README.md"), false);
    fixture.assert_write(&format!("{UNIVERSAL}/README.md"), false);
    fixture.assert_write("other/node_modules/@onsager/awb/bin/native.mjs", false);
    fixture.assert_write(&format!("{PLATFORM}/package.json"), false);
}

#[test]
fn both_routes_protect_the_registered_platform_binary_and_manifest() {
    let fixture = Fixture::new();
    let binary = if cfg!(windows) {
        "bin/awb.exe"
    } else {
        "bin/awb"
    };
    let root = if cfg!(windows) {
        "npm/node_modules/@onsager/awb-win32-x64"
    } else {
        PLATFORM
    };
    fixture.register(&format!("{root}/{binary}"));
    fixture.assert_write(&format!("{root}/{binary}"), true);
    fixture.assert_write(&format!("{root}/package.json"), true);
    fixture.assert_write(&format!("{root}/{SELECTOR}"), false);
}

#[cfg(unix)]
#[test]
fn both_routes_protect_global_npm_commands_and_block_moving_their_directory() {
    let fixture = Fixture::new();
    fixture.register(&format!("npm/lib/node_modules/@onsager/awb/{BUNDLE}"));
    fs::create_dir_all(fixture.cwd().join("npm/bin")).unwrap();
    for alias in ["awb", "agent-workbench"] {
        fixture.assert_write(&format!("npm/bin/{alias}"), true);
    }
    assert!(fixture.shell_blocks("mv npm/bin elsewhere"));
    assert!(fixture.direct_blocks("npm/bin", false));
    fixture.assert_write("npm/bin/unrelated", false);
    fixture.assert_write("npm/lib/node_modules/.bin/awb", false);
}

#[cfg(windows)]
#[test]
fn both_routes_protect_all_global_npm_shims_when_one_points_to_the_package() {
    let fixture = Fixture::new();
    let executable = format!("{UNIVERSAL}/bin/native/awb-win32-x64.exe");
    fixture.register(&executable);
    fs::create_dir(fixture.cwd().join("npm")).unwrap();
    let cmd = fixture.cwd().join("npm/awb.cmd");
    let powershell = fixture.cwd().join("npm/agent-workbench.ps1");
    let cmd_shim = concat!(
        "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n",
        ":start\r\nSETLOCAL\r\nCALL :find_dp0\r\n",
        r#"endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%"  "%dp0%\node_modules\@onsager\awb\bin\native.mjs" %*"#,
        "\r\n",
    );
    let powershell_shim = concat!(
        "#!/usr/bin/env pwsh\n",
        r#"  & "node$exe"  "$basedir/node_modules/@onsager/awb/bin/native.mjs" $args"#,
        "\n",
    );
    for (path, contents) in [(&cmd, cmd_shim), (&powershell, powershell_shim)] {
        fs::write(path, contents).unwrap();
        for name in ["awb", "agent-workbench"] {
            for extension in ["", ".cmd", ".ps1"] {
                fixture.assert_write(&format!("npm/{name}{extension}"), true);
            }
        }
        fixture.assert_write("npm/unrelated.cmd", false);
        fs::remove_file(path).unwrap();
    }
}

#[test]
fn both_routes_protect_project_npm_commands_without_claiming_the_project_prefix() {
    let fixture = Fixture::new();
    fixture.register(&format!("{UNIVERSAL}/{BUNDLE}"));
    #[cfg(windows)]
    {
        fs::create_dir(fixture.cwd().join("npm")).unwrap();
        fs::write(
            fixture.cwd().join("npm/awb.cmd"),
            concat!(
                "@ECHO off\r\n",
                r#""%dp0%\node_modules\@onsager\awb-win32-x64\bin\awb.exe"   %*"#,
                "\r\n",
            ),
        )
        .unwrap();
    }
    for name in COMMAND_NAMES {
        fixture.assert_write(&format!("npm/node_modules/.bin/{name}"), true);
        fixture.assert_write(&format!("npm/{name}"), false);
        fixture.assert_write(&format!("npm/bin/{name}"), false);
    }
    fixture.assert_write("npm/node_modules/.bin/unrelated", false);
    assert!(fixture.shell_blocks("mv npm/node_modules/.bin elsewhere"));
}

#[cfg(unix)]
#[test]
fn project_bin_links_disambiguate_a_project_named_lib() {
    use std::os::unix::fs::symlink;

    let fixture = Fixture::new();
    let modules = "project/lib/node_modules";
    fixture.register(&format!("{modules}/@onsager/awb/{BUNDLE}"));
    let bin = fixture.cwd().join(modules).join(".bin");
    fs::create_dir_all(&bin).unwrap();
    symlink("../@onsager/awb/bin/native.mjs", bin.join("awb")).unwrap();
    fixture.assert_write(&format!("{modules}/.bin/awb"), true);
    fixture.assert_write("project/bin/awb", false);
}

#[test]
fn both_routes_recognize_a_registered_package_outside_node_modules() {
    let fixture = Fixture::new();
    let root = "relocated-package";
    let executable = format!("{root}/{BUNDLE}");
    fixture.register(&executable);
    fixture.assert_write(&executable, true);
    fixture.assert_write(&format!("{root}/{SELECTOR}"), false);

    fs::create_dir(fixture.cwd().join(root)).unwrap();
    fs::write(
        fixture.cwd().join(root).join("package.json"),
        json!({
            "name": "@onsager/awb",
            "bin": {"awb": SELECTOR, "agent-workbench": SELECTOR}
        })
        .to_string(),
    )
    .unwrap();
    fixture.assert_write(&format!("{root}/{SELECTOR}"), true);
    fixture.assert_write(&format!("{root}/package.json"), true);
    fixture.assert_write("bin/awb", false);
    fixture.assert_write("awb.cmd", false);
    fixture.assert_write("node_modules/.bin/awb", false);
}

#[test]
fn unrelated_paths_are_allowed_with_missing_or_invalid_registration() {
    let fixture = Fixture::new();
    let candidate = "workspace/custom-awb";
    fixture.assert_write(candidate, false);
    let state = fixture.home.join(INSTALL_STATE);
    fs::write(
        &state,
        json!({"schema": 1, "executable": fixture.cwd().join(candidate)}).to_string(),
    )
    .unwrap();
    fixture.assert_write(candidate, false);
    fixture.register(candidate);
    fixture.assert_write(candidate, true);
    let file = fs::OpenOptions::new().write(true).open(state).unwrap();
    file.set_len(STATE_LIMIT + 1).unwrap();
    fixture.assert_write(candidate, false);
}

#[cfg(unix)]
#[test]
fn both_routes_resolve_target_aliases_but_reject_untrusted_state() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let fixture = Fixture::new();
    let target = format!("{UNIVERSAL}/{SELECTOR}");
    fixture.register(&format!("{UNIVERSAL}/{BUNDLE}"));
    symlink(&target, fixture.cwd().join("selector-alias")).unwrap();
    fixture.assert_write("selector-alias", true);

    let state = fixture.home.join(INSTALL_STATE);
    fs::set_permissions(&state, fs::Permissions::from_mode(0o666)).unwrap();
    fixture.assert_write("selector-alias", false);
    fs::remove_file(&state).unwrap();
    let outside = fixture.cwd().join("external.json");
    fs::write(
        &outside,
        fixture.registration(&format!("{UNIVERSAL}/{BUNDLE}")),
    )
    .unwrap();
    symlink(outside, state).unwrap();
    fixture.assert_write("selector-alias", false);
}

#[cfg(windows)]
#[test]
fn windows_dos_and_verbatim_paths_share_a_key() {
    assert_eq!(
        path_key(Path::new(r"\\?\C:\npm\NODE_MODULES\@onsager\awb")),
        path_key(Path::new(r"c:\npm\node_modules\@onsager\awb"))
    );
    assert_eq!(
        path_key(Path::new(r"\\?\UNC\Server\Share\awb")),
        path_key(Path::new(r"\\server\share\awb"))
    );
}
