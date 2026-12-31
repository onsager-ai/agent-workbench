//! Native Worker settings, policy inspection, and lane identity mode.
use std::{
    env, fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

#[path = "settings/rules.rs"]
mod rules;
#[path = "settings/workers.rs"]
mod workers;
#[path = "settings/yaml.rs"]
mod yaml;

pub(crate) use workers::{decision_endpoint, migration_bundle, migration_layer, operator_personal};

/// Compile the verified distributed bundle and selected home's authored settings.
pub fn bundle(home: &Path) -> Result<Vec<u8>, String> {
    workers::bundle(home)
}

/// Compose the nearest repository layer into a fresh effective compiled policy.
/// The caller checks the trusted base `rule_mode` before calling. Errors leave
/// the policy untouched and are safe to report in hook diagnostics.
pub fn apply_repository_policy(
    policy: &mut serde_json::Value,
    cwd: &Path,
    home: &Path,
    workers_home: Option<&Path>,
) -> Result<(), String> {
    rules::apply_repository_policy(policy, cwd, home, workers_home)
}

pub fn run(args: &[String]) -> i32 {
    let Some((command, args)) = args.split_first() else {
        return 2;
    };
    let (explicit_home, args) = match args {
        [flag, home, rest @ ..] if flag == "--home" => (Some(Path::new(home)), rest),
        _ => (None, args),
    };
    let result = match command.as_str() {
        "workers" => workers::run(args, explicit_home),
        "mode" => mode(args, explicit_home),
        "rules" => return rules::run(args, explicit_home),
        _ => Err("unknown settings command".into()),
    };
    match result {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("awb {command}: {error}");
            2
        }
    }
}

fn home(explicit: Option<&Path>) -> Result<PathBuf, String> {
    let home = explicit
        .map(Path::to_path_buf)
        .or_else(env::home_dir)
        .filter(|path| !path.as_os_str().is_empty())
        .ok_or("home directory is unavailable")?;
    absolute(&home)
}

pub(super) fn absolute(path: &Path) -> Result<PathBuf, String> {
    use std::path::Component;
    let full = std::path::absolute(path).map_err(|_| "could not resolve path")?;
    let mut normalized = PathBuf::new();
    for component in full.components() {
        if component == Component::ParentDir {
            normalized.pop();
        } else {
            normalized.push(component);
        }
    }
    Ok(normalized)
}

pub(super) fn user_config_file(home: &Path, explicit_home: bool) -> Result<PathBuf, String> {
    if !explicit_home {
        if let Some(config_home) = env::var_os("AWB_HOME") {
            let path = PathBuf::from(config_home);
            if !path.is_absolute() {
                return Err("AWB_HOME must be an absolute path".into());
            }
            return Ok(absolute(&path)?.join("config.yml"));
        }
    }
    Ok(home.join(crate::migration::CONFIG))
}

fn workbench_state(home: &Path) -> PathBuf {
    home.join(".local/state/agent-workbench")
}

fn same_file(left: &fs::Metadata, right: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        metadata_identity(left) == metadata_identity(right)
    }
    #[cfg(not(unix))]
    {
        left.len() == right.len()
            && left.created().ok() == right.created().ok()
            && left.modified().ok() == right.modified().ok()
    }
}

type FileIdentity = (u64, u128);

#[cfg(unix)]
fn metadata_identity(metadata: &fs::Metadata) -> FileIdentity {
    use std::os::unix::fs::MetadataExt;
    (metadata.dev(), metadata.ino().into())
}

#[cfg(windows)]
fn windows_file_identity(file: &fs::File) -> Option<FileIdentity> {
    use std::{mem, os::windows::io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        FileIdInfo, GetFileInformationByHandleEx, FILE_ID_INFO,
    };

    let mut info = mem::MaybeUninit::<FILE_ID_INFO>::uninit();
    // SAFETY: the file handle is live and the output buffer has the required size.
    let ok = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileIdInfo,
            info.as_mut_ptr().cast(),
            mem::size_of::<FILE_ID_INFO>() as u32,
        )
    };
    if ok == 0 {
        return None;
    }
    // SAFETY: a successful FileIdInfo query initialized the output struct.
    let info = unsafe { info.assume_init() };
    Some((
        info.VolumeSerialNumber,
        u128::from_ne_bytes(info.FileId.Identifier),
    ))
}

fn personal_file_identity(path: &Path) -> Option<FileIdentity> {
    #[cfg(unix)]
    {
        fs::metadata(path).ok().map(|meta| metadata_identity(&meta))
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_READ_ATTRIBUTES;

        let file = fs::OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .open(path)
            .ok()?;
        windows_file_identity(&file)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = path;
        None
    }
}

fn owned(metadata: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: getuid takes no pointers and has no preconditions.
        metadata.uid() == unsafe { libc::getuid() }
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
        true
    }
}

// Check the parent chain before opening trusted configuration or state.
pub(super) fn inspect_parents(path: &Path, owned_from: &Path) -> Result<(), String> {
    for dir in path.ancestors().skip(1) {
        match fs::symlink_metadata(dir) {
            Ok(entry) if entry.is_dir() && (!dir.starts_with(owned_from) || owned(&entry)) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            _ => return Err(format!("{}: unsafe parent directory", dir.display())),
        }
    }
    Ok(())
}

fn trusted_text(file: &Path, home: &Path, limit: usize) -> Result<Option<String>, String> {
    let owned_from = if file.starts_with(home) {
        home
    } else {
        file.parent().unwrap_or(home)
    };
    inspect_parents(file, owned_from)?;
    read_bounded(file, limit, true)
}

fn read_bounded(file: &Path, limit: usize, require_owner: bool) -> Result<Option<String>, String> {
    read_bounded_from(file, limit, require_owner, &[], open_regular)
}

fn open_regular(file: &Path) -> io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    options.open(file)
}

fn read_bounded_from(
    file: &Path,
    limit: usize,
    require_owner: bool,
    excluded: &[FileIdentity],
    open: impl FnOnce(&Path) -> io::Result<fs::File>,
) -> Result<Option<String>, String> {
    let error = |message: &str| format!("{}: {message}", file.display());
    let initial = match fs::symlink_metadata(file) {
        Ok(meta) if meta.is_file() && (!require_owner || owned(&meta)) => meta,
        Ok(_) => return Err(error("must be a regular file without symlinks")),
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(error("could not inspect file")),
    };
    #[cfg(unix)]
    if excluded.contains(&metadata_identity(&initial)) {
        return Ok(None);
    }
    let too_large = || {
        error(if require_owner {
            "file exceeds the size limit"
        } else {
            "repository config exceeds 64 KiB"
        })
    };
    let oversized = initial.len() > limit as u64;
    // On Windows, an open handle is needed to identify an excluded file.
    if oversized && (!cfg!(windows) || excluded.is_empty()) {
        return Err(too_large());
    }
    let descriptor = open(file).map_err(|_| error("could not open file safely"))?;
    let actual = descriptor
        .metadata()
        .map_err(|_| error("could not inspect open file"))?;
    if !actual.is_file() || !same_file(&initial, &actual) {
        return Err(error("file changed while opening"));
    }
    #[cfg(windows)]
    if !excluded.is_empty() {
        if windows_file_identity(&descriptor).is_some_and(|id| excluded.contains(&id)) {
            return Ok(None);
        }
        if oversized {
            return Err(too_large());
        }
    }
    let mut bytes = Vec::new();
    descriptor
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| error("could not read file"))?;
    if bytes.len() > limit {
        return Err(too_large());
    }
    let final_metadata =
        fs::symlink_metadata(file).map_err(|_| error("file changed while reading"))?;
    if !final_metadata.is_file() || !same_file(&initial, &final_metadata) {
        return Err(error("file changed while reading"));
    }
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| error("invalid UTF-8"))
}

fn mode(args: &[String], explicit_home: Option<&Path>) -> Result<(), String> {
    let [mode] = args else {
        return Err("Usage: awb mode <legacy|shadow> [--home HOME]".into());
    };
    match mode.as_str() {
        "--help" | "-h" => {
            println!("Usage: awb mode <legacy|shadow> [--home HOME]");
            return Ok(());
        }
        "roster" => return Err("roster authority is disabled during shadow rollout".into()),
        "legacy" | "shadow" => {}
        _ => return Err("Usage: awb mode <legacy|shadow> [--home HOME]".into()),
    }
    let home = home(explicit_home)?;
    let state_override = env::var_os("AGENT_WORKBENCH_STATE_HOME")
        .filter(|value| !value.is_empty())
        .or_else(|| env::var_os("XDG_STATE_HOME").filter(|value| !value.is_empty()));
    let root = if let Some(override_path) = state_override {
        let path = PathBuf::from(override_path);
        if !path.is_absolute() {
            return Err(
                "lane identity commands require the winning state-home override to be absolute"
                    .into(),
            );
        }
        let path = absolute(&path)?;
        if path
            .file_name()
            .is_some_and(|name| name == "agent-workbench")
        {
            path
        } else {
            path.join("agent-workbench")
        }
    } else {
        workbench_state(&home)
    };
    let file = root.join("identity-mode.json");
    inspect_parents(
        &file,
        if root.starts_with(&home) {
            &home
        } else {
            &root
        },
    )?;
    match fs::symlink_metadata(&file) {
        Ok(meta) if meta.is_file() && meta.len() <= 4096 && owned(&meta) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        _ => return Err("identity mode state is not a bounded regular file".into()),
    }
    let mut directory = fs::DirBuilder::new();
    directory.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        directory.mode(0o700);
    }
    directory
        .create(&root)
        .map_err(|_| "could not create lane identity state directory")?;
    let timestamp = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .map_err(|_| "could not format timestamp")?;
    let body = serde_json::json!({ "mode": mode, "updated_at": timestamp });
    let mut temp = tempfile::NamedTempFile::new_in(&root)
        .map_err(|_| "could not create identity mode temporary file")?;
    writeln!(temp, "{body}")
        .and_then(|()| temp.as_file().sync_all())
        .map_err(|_| "could not write identity mode")?;
    temp.persist(&file)
        .map_err(|_| "could not update identity mode")?;
    println!("lane identity mode: {mode}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn install_bundle_uses_embedded_rules_and_serializes_all_profiles() {
        let directory = tempfile::tempdir().unwrap();
        let home = directory.path().canonicalize().unwrap();
        let installed = home.join(".agents/skills/orchestrate-harnesses");
        fs::create_dir_all(&installed).unwrap();
        fs::write(installed.join("config.yml"), "version: stale").unwrap();
        fs::create_dir(home.join(".awb")).unwrap();
        fs::write(home.join(".awb/config.yml"), r#"version: 3
profiles:
  review:
    defaults: {timeout_s: 600}
select: [{path: "~/code", profile: review}]
policy:
  rules:
    - {id: personal, action: schedule.write, when: {senderRole: worker}, decide: deny, reason: Local settings}
"#).unwrap();

        let bytes = bundle(&home).unwrap();
        let compiled: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(compiled["profile"], "codex");
        assert_eq!(
            compiled["profiles"]["review"]["tiers"]["haiku"]["timeout_s"],
            600
        );
        assert_eq!(compiled["select"][0]["profile"], "review");
        assert_eq!(
            compiled["select"][0]["path"],
            home.join("code").to_str().unwrap()
        );
        let rules = compiled["base"]["policy"]["rules"].as_array().unwrap();
        assert_eq!(rules.len(), 2);
        assert_eq!(rules[0]["id"], "chief-inbox");
        assert_eq!(
            rules[0]["when"]["messageKind"],
            serde_json::json!(["ack", "eta", "progress", "status"])
        );
        assert_eq!(
            rules[1],
            serde_json::json!({
                "id": "personal",
                "action": "schedule.write",
                "when": {"senderRole": "worker"},
                "decide": "deny",
                "reason": "Local settings"
            })
        );
        assert_eq!(
            compiled["profiles"]["review"]["policy"]["rules"],
            compiled["base"]["policy"]["rules"]
        );
        assert!(compiled["base"]["policy"].get("rule_mode").is_none());
        assert!(compiled["personalPolicyPaths"]
            .as_array()
            .unwrap()
            .is_empty());
    }

    #[test]
    fn migration_compiles_staged_rules_and_mode() {
        let directory = tempfile::tempdir().unwrap();
        let home = directory.path().canonicalize().unwrap();
        let file = home.join(".awb/config.yml");
        let source = "version: 3
policy:
  rule_mode: enforce
  rules:
    - id: staged
      action: schedule.write
      when: {senderRole: [worker, worker]}
      decide: deny
      reason: Staged settings
";
        let compiled: serde_json::Value =
            serde_json::from_slice(&migration_bundle(&home, &file, Some(source)).unwrap()).unwrap();
        let policy = &compiled["base"]["policy"];
        assert_eq!(policy["rule_mode"], "enforce");
        assert_eq!(policy["rules"][1]["id"], "staged");
        assert_eq!(policy["rules"][1]["when"]["senderRole"], "worker");
        assert!(!file.exists());
    }

    #[test]
    fn bundle_rejects_a_personal_rule_that_weakens_the_shipped_decision() {
        let directory = tempfile::tempdir().unwrap();
        let home = directory.path().canonicalize().unwrap();
        let file = home.join(".awb/config.yml");
        fs::create_dir(file.parent().unwrap()).unwrap();
        fs::write(
            file,
            "policy:
  rules:
    - id: chief-inbox
      action: inbox.send
      when: {messageKind: [ack, status, progress, eta], intakeEnabled: true}
      decide: ask
      reason: Weaker local override
",
        )
        .unwrap();
        assert!(bundle(&home)
            .unwrap_err()
            .contains("decision weaker than the upstream rule"));
    }
}
