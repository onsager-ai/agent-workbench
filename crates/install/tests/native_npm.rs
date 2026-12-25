use serde_json::{json, Value};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::{Command, Output},
    sync::RwLock,
};

const VERSION: &str = env!("AWB_PACKAGE_VERSION");
const STATE: &str = ".local/state/agent-workbench/rust-install.json";
const HOOKS: &str = ".codex/hooks.json";
const TRUST: &str = ".codex/config.toml";

// A concurrent fork can inherit the writable copy descriptor until exec,
// causing Linux to reject a launch of the new binary with ETXTBSY.
static EXECUTABLE_ACCESS: RwLock<()> = RwLock::new(());

#[test]
fn installer_child() {
    if let Some(command) = env::var_os("AWB_TEST_NPM_COMMAND") {
        let mut args = vec![command.into_string().unwrap()];
        if args[0] == "status" {
            args.push("--json".into());
        }
        std::process::exit(install::run(&args));
    }
}

struct Fixture {
    directory: tempfile::TempDir,
    home: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let directory = tempfile::tempdir().unwrap();
        let home = directory.path().canonicalize().unwrap().join("test home");
        fs::create_dir(&home).unwrap();
        Self { directory, home }
    }

    fn runtime(&self) -> PathBuf {
        self.home
            .join(".local/bin")
            .join(format!("awb{}", env::consts::EXE_SUFFIX))
    }

    fn call(&self, executable: &Path, paths: &[&Path], command: &str) -> Output {
        let _launch = EXECUTABLE_ACCESS.read().unwrap();
        Command::new(executable)
            .args(["--exact", "installer_child", "--nocapture"])
            .env("AWB_TEST_NPM_COMMAND", command)
            .env("HOME", &self.home)
            .env("USERPROFILE", &self.home)
            .env("PATH", env::join_paths(paths).unwrap())
            .env("PATHEXT", ".COM;.EXE;.BAT;.CMD")
            .env_remove("AWB_HOME")
            .env_remove("XDG_CONFIG_HOME")
            .env_remove("XDG_STATE_HOME")
            .env_remove("AGENT_WORKBENCH_STATE_HOME")
            .env_remove("CLAUDE_CONFIG_DIR")
            .env_remove("CODEX_HOME")
            .current_dir(self.directory.path())
            .output()
            .unwrap_or_else(|error| panic!("launch {executable:?} {command}: {error}"))
    }

    fn read(&self, path: &str) -> Vec<u8> {
        fs::read(self.home.join(path)).unwrap()
    }
}

struct Package {
    root: PathBuf,
    binary: PathBuf,
    aliases: PathBuf,
}

impl Package {
    fn new(prefix: &Path, global: bool, version: &str) -> Self {
        let modules = if global && cfg!(unix) {
            "lib/node_modules"
        } else {
            "node_modules"
        };
        let root = prefix.join(modules).join("@onsager/awb");
        let aliases = if !global {
            prefix.join(modules).join(".bin")
        } else if cfg!(windows) {
            prefix.to_path_buf()
        } else {
            prefix.join("bin")
        };
        let platform = match env::consts::OS {
            "linux" => "linux",
            "macos" => "darwin",
            "windows" => "win32",
            os => panic!("unsupported fixture OS {os}"),
        };
        let arch = match env::consts::ARCH {
            "x86_64" => "x64",
            "aarch64" => "arm64",
            arch => panic!("unsupported fixture architecture {arch}"),
        };
        let ext = env::consts::EXE_SUFFIX;
        let binary = root
            .join("bin/native")
            .join(format!("awb-{platform}-{arch}{ext}"));
        fs::create_dir_all(binary.parent().unwrap()).unwrap();
        {
            let _copy = EXECUTABLE_ACCESS.write().unwrap();
            fs::copy(env::current_exe().unwrap(), &binary).unwrap();
        }
        let entry = root.join("bin/native.mjs");
        fs::write(&entry, b"#!/usr/bin/env node\n").unwrap();
        package_manifest(&root, version, "bin/native.mjs");
        fs::create_dir_all(&aliases).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::{symlink, PermissionsExt};
            fs::set_permissions(&entry, fs::Permissions::from_mode(0o755)).unwrap();
            for name in ["awb", "agent-workbench"] {
                symlink(&entry, aliases.join(name)).unwrap();
            }
        }
        #[cfg(windows)]
        {
            let relative = if global { "node_modules" } else { ".." };
            let target = format!("{relative}/@onsager/awb/bin/native.mjs");
            let batch = npm_batch(&target.replace('/', "\\"));
            let powershell = npm_powershell(&target);
            for name in ["awb", "agent-workbench"] {
                fs::write(aliases.join(format!("{name}.cmd")), &batch).unwrap();
                fs::write(aliases.join(format!("{name}.ps1")), &powershell).unwrap();
            }
        }
        Self {
            root: root.canonicalize().unwrap(),
            binary: binary.canonicalize().unwrap(),
            aliases: aliases.canonicalize().unwrap(),
        }
    }
}

#[cfg(windows)]
fn npm_batch(target: &str) -> String {
    [
        "@ECHO off",
        "GOTO start",
        ":find_dp0",
        "SET dp0=%~dp0",
        "EXIT /b",
        ":start",
        "SETLOCAL",
        "CALL :find_dp0",
        "",
        r#"IF EXIST "%dp0%\node.exe" ("#,
        r#"  SET "_prog=%dp0%\node.exe""#,
        ") ELSE (",
        r#"  SET "_prog=node""#,
        "  SET PATHEXT=%PATHEXT:;.JS;=;%",
        ")",
        "",
        &format!(r#"endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\{target}" %*"#),
        "",
    ]
    .join("\r\n")
}

#[cfg(windows)]
fn npm_powershell(target: &str) -> String {
    format!(
        r#"#!/usr/bin/env pwsh
$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent

$exe=""
if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {{
  # Fix case when both the Windows and Linux builds of Node
  # are installed in the same directory
  $exe=".exe"
}}
$ret=0
if (Test-Path "$basedir/node$exe") {{
  # Support pipeline input
  if ($MyInvocation.ExpectingInput) {{
    $input | & "$basedir/node$exe"  "$basedir/{target}" $args
  }} else {{
    & "$basedir/node$exe"  "$basedir/{target}" $args
  }}
  $ret=$LASTEXITCODE
}} else {{
  # Support pipeline input
  if ($MyInvocation.ExpectingInput) {{
    $input | & "node$exe"  "$basedir/{target}" $args
  }} else {{
    & "node$exe"  "$basedir/{target}" $args
  }}
  $ret=$LASTEXITCODE
}}
exit $ret
"#
    )
}

fn package_manifest(root: &Path, version: &str, compatibility: &str) {
    fs::write(
        root.join("package.json"),
        json!({
            "name":"@onsager/awb",
            "version":version,
            "bin":{"awb":"bin/native.mjs", "agent-workbench":compatibility}
        })
        .to_string(),
    )
    .unwrap();
}

fn success(output: Output) {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

fn report(output: &Output) -> Value {
    let stdout = String::from_utf8_lossy(&output.stdout);
    stdout
        .lines()
        .find_map(|line| {
            let (_, json) = line.split_at(line.find('{')?);
            serde_json::from_str(json).ok()
        })
        .unwrap_or_else(|| {
            panic!(
                "missing status JSON:\n{stdout}\n{}",
                String::from_utf8_lossy(&output.stderr)
            )
        })
}

#[test]
fn global_setup_keeps_one_binary_and_repeats_without_changing_registrations() {
    let fixture = Fixture::new();
    let package = Package::new(
        &fixture
            .directory
            .path()
            .canonicalize()
            .unwrap()
            .join("npm global"),
        true,
        VERSION,
    );
    let project = Package::new(
        &fixture
            .directory
            .path()
            .canonicalize()
            .unwrap()
            .join("project"),
        false,
        VERSION,
    );
    let path = [package.aliases.as_path()];
    success(fixture.call(&package.binary, &[], "setup"));
    let before = [STATE, HOOKS, TRUST].map(|file| fixture.read(file));
    success(fixture.call(&package.binary, &path, "setup"));
    success(fixture.call(&project.binary, &[&project.aliases], "setup"));
    success(fixture.call(&package.binary, &path, "trust"));
    assert_eq!([STATE, HOOKS, TRUST].map(|file| fixture.read(file)), before);
    assert!(!fixture.runtime().exists());
    assert!(!fixture.home.join(".local/bin").exists());

    let output = fixture.call(&package.binary, &path, "status");
    let report = report(&output);
    success(output);
    assert_eq!(report["runtime"]["path"], json!(package.binary));
    assert_eq!(report["runtime"]["package_version"], VERSION);
    for name in ["awb", "agent-workbench"] {
        let launcher = &report["runtime"]["launchers"][name];
        let first = &launcher["path_candidates"][0];
        assert_eq!(first["kind"], "matching");
        assert_eq!(first["package_version"], VERSION);
        #[cfg(windows)]
        {
            let first = &launcher["powershell_path_candidates"][0];
            assert_eq!(
                first["path"],
                json!(package.aliases.join(format!("{name}.ps1")))
            );
            assert_eq!(first["kind"], "matching");
            assert_eq!(first["package_version"], VERSION);
        }
    }
    success(fixture.call(&package.binary, &path, "uninstall"));
    assert!(package.binary.is_file());
    assert!(package.root.join("bin/native.mjs").is_file());
    assert_eq!(
        fs::read_dir(&package.aliases).unwrap().count(),
        if cfg!(windows) { 5 } else { 2 }
    );
    assert!(!fixture.home.join(STATE).exists());
}

#[test]
fn project_and_npx_setup_keep_hooks_working_after_the_source_is_deleted() {
    for source in ["project", "npm-cache/_npx/hash"] {
        let fixture = Fixture::new();
        let prefix = fixture
            .directory
            .path()
            .canonicalize()
            .unwrap()
            .join(source);
        let package = Package::new(&prefix, false, VERSION);
        success(fixture.call(&package.binary, &[&package.aliases], "setup"));
        let state = fixture.read(STATE);
        success(fixture.call(&package.binary, &[&package.aliases], "setup"));
        assert_eq!(fixture.read(STATE), state);
        let runtime = fixture.runtime();
        let source_binary = fs::read(package.binary).unwrap();
        assert_eq!(fs::read(&runtime).unwrap(), source_binary);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&runtime).unwrap().permissions().mode() & 0o777,
                0o755
            );
            assert_eq!(
                fs::read_link(fixture.home.join(".local/bin/agent-workbench")).unwrap(),
                Path::new("awb")
            );
        }
        fs::remove_dir_all(prefix).unwrap();
        let output = fixture.call(&runtime, &[], "status");
        let report = report(&output);
        success(output);
        assert_eq!(report["setup_state"], "applied");
        assert_eq!(report["runtime"]["path"], json!(runtime));
        assert!(report["runtime"]["package_version"].is_null());
        success(fixture.call(&runtime, &[], "trust"));
        success(fixture.call(&env::current_exe().unwrap(), &[], "uninstall"));
        assert!(!runtime.exists());
    }
}

#[test]
fn differing_path_versions_are_reported_without_changing_hook_trust() {
    let fixture = Fixture::new();
    let root = fixture.directory.path().canonicalize().unwrap();
    let installed = Package::new(&root.join("installed"), true, VERSION);
    let other_version = if VERSION == "99.0.0" {
        "98.0.0"
    } else {
        "99.0.0"
    };
    let other = Package::new(&root.join("other"), true, other_version);
    success(fixture.call(&installed.binary, &[&installed.aliases], "setup"));
    let before = [STATE, HOOKS, TRUST].map(|file| fixture.read(file));
    let path = [other.aliases.as_path(), installed.aliases.as_path()];
    let output = fixture.call(&installed.binary, &path, "status");
    assert!(!output.status.success());
    let status = report(&output);
    for name in ["awb", "agent-workbench"] {
        let launcher = &status["runtime"]["launchers"][name];
        assert_eq!(launcher["path_candidates"][0]["kind"], "conflict");
        assert_eq!(
            launcher["path_release_mismatches"][0]["package_version"],
            other_version
        );
        assert_eq!(launcher["path_candidates"][1]["shadowed"], true);
    }
    assert!(status["codex_trust"]
        .as_object()
        .unwrap()
        .values()
        .all(|value| value == "trusted"));
    let rejected = fixture.call(&installed.binary, &path, "setup");
    assert!(!rejected.status.success());
    assert!(String::from_utf8_lossy(&rejected.stderr).contains(other_version));
    assert_eq!([STATE, HOOKS, TRUST].map(|file| fixture.read(file)), before);
    let output = fixture.call(
        &installed.binary,
        &[&installed.aliases, &other.aliases],
        "status",
    );
    success(output);
}

#[test]
fn manifest_and_shims_cannot_substitute_for_matching_release_bytes() {
    let fixture = Fixture::new();
    let prefix = fixture
        .directory
        .path()
        .canonicalize()
        .unwrap()
        .join("global");
    let package = Package::new(&prefix, true, VERSION);
    let direct = env::current_exe().unwrap();
    package_manifest(&package.root, VERSION, "bin/other.mjs");
    let malformed = fixture.call(&direct, &[&package.aliases], "setup");
    assert!(!malformed.status.success());
    assert!(String::from_utf8_lossy(&malformed.stderr).contains("another command"));
    package_manifest(&package.root, VERSION, "bin/native.mjs");
    #[cfg(windows)]
    {
        let batch = npm_batch(r"node_modules\@onsager\awb\bin\native.mjs");
        let powershell = npm_powershell("node_modules/@onsager/awb/bin/native.mjs");
        for (name, valid, edited) in [
            (
                "awb.cmd",
                &batch,
                batch.replace("SETLOCAL", "SETLOCAL\r\nrem edited command"),
            ),
            (
                "awb.ps1",
                &powershell,
                powershell.replace("$ret=0", "$ret=0\n# edited command"),
            ),
        ] {
            let shim = package.aliases.join(name);
            fs::write(&shim, edited).unwrap();
            let spoof = fixture.call(&direct, &[&package.aliases], "setup");
            assert!(!spoof.status.success());
            let error = String::from_utf8_lossy(&spoof.stderr);
            assert!(
                error.contains("another command") && error.contains(name),
                "{error}"
            );
            fs::write(shim, valid).unwrap();
        }
    }
    success(fixture.call(&package.binary, &[&package.aliases], "setup"));
    let before = [STATE, HOOKS, TRUST].map(|file| fixture.read(file));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&package.binary, fs::Permissions::from_mode(0o644)).unwrap();
        let rejected = fixture.call(&direct, &[&package.aliases], "trust");
        assert!(!rejected.status.success());
        assert!(String::from_utf8_lossy(&rejected.stderr).contains("not executable"));
    }
    fs::write(&package.binary, b"substituted package bytes").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&package.binary, fs::Permissions::from_mode(0o755)).unwrap();
    }
    let rejected = fixture.call(&direct, &[&package.aliases], "trust");
    assert!(!rejected.status.success());
    assert!(
        String::from_utf8_lossy(&rejected.stderr).contains("differs from recorded release bytes")
    );
    let tampered = fixture.call(&direct, &[&package.aliases], "status");
    assert!(!tampered.status.success());
    assert!(report(&tampered)["codex_trust"]
        .as_object()
        .unwrap()
        .is_empty());
    assert_eq!([STATE, HOOKS, TRUST].map(|file| fixture.read(file)), before);
}
