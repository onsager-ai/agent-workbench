use super::*;
use crate::protocol::{Harness, Request};
use crate::{shell, writes_protected, Context, Policy, ProtectedPaths};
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
            .any(|finding| finding.0 == "protected-config-write" && finding.1 == "block")
    }

    fn direct_blocks(&self, path: &str, patch: bool) -> bool {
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
        writes_protected(&paths, 2, patch, &request, self.cwd())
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
