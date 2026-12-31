use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::{CString, OsString};
use std::fs::{self, DirBuilder, File, Metadata, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{symlink, DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use super::{digest, Error, Result};

pub(super) const ROOT: &str = ".local/state/agent-workbench/upgrade";
pub(super) const PENDING: &str = ".local/state/agent-workbench/upgrade/native-pending.json";
const LAST: &str = ".local/state/agent-workbench/upgrade/native-last.json";
const SCHEMA: u32 = 2;
const MAX_RECORD: u64 = 10 * 1024 * 1024;
pub(super) const MAX_FILE: u64 = 96 * 1024 * 1024;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Identity {
    Absent,
    File { sha256: String, mode: u32 },
    Link { target: PathBuf },
    Directory { sha256: String, mode: u32 },
}

#[derive(Clone, Debug)]
pub(super) enum Output {
    Absent,
    File(Vec<u8>, u32),
    Link(PathBuf),
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Entry {
    pub target: PathBuf,
    pub before: Identity,
    pub after: Identity,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Journal {
    version: u32,
    work: String,
    pub approval: String,
    pub binding: super::Binding,
    pub entries: Vec<Entry>,
}

pub(super) fn owned_home(home: &Path) -> Result<()> {
    if !home.is_absolute() || fs::canonicalize(home)? != home {
        return Err(Error::message(
            "the selected home must be a canonical absolute directory",
        ));
    }
    let info = fs::symlink_metadata(home)?;
    check_owner(home, &info)?;
    if !info.is_dir() {
        return Err(Error::path("expected a real home directory", home));
    }
    Ok(())
}

fn check_owner(path: &Path, info: &Metadata) -> Result<()> {
    // Ownership is checked with the real UID, including on a setuid invocation.
    if info.uid() != unsafe { libc::getuid() } {
        return Err(Error::path("upgrade path is owned by another user", path));
    }
    Ok(())
}

pub(super) fn relative(path: &Path) -> bool {
    !path.as_os_str().is_empty()
        && path.to_str().is_some()
        && !path.as_os_str().as_bytes().contains(&0)
        && path
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
        && path.components().collect::<PathBuf>().as_os_str() == path.as_os_str()
}

fn metadata(path: &Path) -> Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(info) => Ok(Some(info)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(Error::at(path, error)),
    }
}

fn checked_metadata(home: &Path, rel: &Path) -> Result<Option<Metadata>> {
    if !relative(rel) {
        return Err(Error::path("unsafe upgrade path", rel));
    }
    let mut path = home.to_path_buf();
    for (index, part) in rel.components().enumerate() {
        path.push(part);
        let Some(info) = metadata(&path)? else {
            return Ok(None);
        };
        check_owner(&path, &info)?;
        if index + 1 == rel.components().count() {
            return Ok(Some(info));
        }
        if !info.is_dir() || info.mode() & 0o022 != 0 {
            return Err(Error::path("unsafe upgrade parent directory", &path));
        }
    }
    unreachable!("relative path has at least one component")
}

fn verify_group(path: &Path) -> Result<()> {
    if metadata(path)?.is_some_and(|info| {
        info.gid() != unsafe { libc::getegid() } || (info.is_file() && info.nlink() != 1)
    }) {
        return Err(Error::path(
            "upgrade path has a different group owner or a shared hard link",
            path,
        ));
    }
    Ok(())
}

fn file_mode(info: &Metadata) -> Result<u32> {
    let mode = info.mode() & 0o7777;
    if mode & 0o7000 != 0 {
        return Err(Error::message(
            "operator upgrade cannot manipulate special permission bits",
        ));
    }
    Ok(mode)
}

pub(super) fn existing_dir(home: &Path, rel: &Path) -> Result<bool> {
    match checked_metadata(home, rel)? {
        None => Ok(false),
        Some(info) if info.is_dir() && info.mode() & 0o022 == 0 => Ok(true),
        Some(_) => Err(Error::path(
            "expected an owned, protected directory",
            &home.join(rel),
        )),
    }
}

pub(super) fn read_regular(path: &Path, limit: u64) -> Result<Vec<u8>> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|error| Error::at(path, error))?;
    let info = file.metadata()?;
    if !info.is_file() || info.len() > limit {
        return Err(Error::path("expected a bounded regular file", path));
    }
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(Error::path("file grew past the upgrade size limit", path));
    }
    Ok(bytes)
}

pub(super) fn identity(home: &Path, rel: &Path) -> Result<Identity> {
    let Some(info) = checked_metadata(home, rel)? else {
        return Ok(Identity::Absent);
    };
    identify(&home.join(rel), &info)
}

fn identify(path: &Path, info: &Metadata) -> Result<Identity> {
    if info.file_type().is_symlink() {
        let target = fs::read_link(path)?;
        if target.to_str().is_none() {
            return Err(Error::path("upgrade links must have UTF-8 targets", path));
        }
        return Ok(Identity::Link { target });
    }
    if info.is_file() {
        return Ok(Identity::File {
            sha256: digest(&read_regular(path, MAX_FILE)?),
            mode: file_mode(info)?,
        });
    }
    if info.is_dir() {
        if info.mode() & 0o022 != 0 {
            return Err(Error::path(
                "unsafe writable directory in upgrade tree",
                path,
            ));
        }
        let mut children = BTreeMap::new();
        for child in fs::read_dir(path)? {
            let child = child?;
            let name = child
                .file_name()
                .into_string()
                .map_err(|_| Error::path("upgrade trees must have UTF-8 names", path))?;
            let info = fs::symlink_metadata(child.path())?;
            check_owner(&child.path(), &info)?;
            children.insert(name, identify(&child.path(), &info)?);
        }
        return Ok(Identity::Directory {
            sha256: digest(&serde_json::to_vec(&children)?),
            mode: file_mode(info)?,
        });
    }
    Err(Error::path("unexpected type of upgrade path", path))
}

fn assert_identity(home: &Path, path: &Path, expected: &Identity) -> Result<()> {
    if identity(home, path)? != *expected {
        return Err(Error::path("upgrade entry changed", &home.join(path)));
    }
    Ok(())
}

fn sync_dir(path: &Path) -> Result<()> {
    File::open(path)?.sync_all()?;
    Ok(())
}

fn sync_tree(path: &Path) -> Result<()> {
    for item in fs::read_dir(path)? {
        let item = item?;
        if item.file_type()?.is_dir() {
            sync_tree(&item.path())?;
        }
    }
    sync_dir(path)
}

fn write_new(path: &Path, bytes: &[u8], mode: u32) -> Result<()> {
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(bytes)?;
    file.set_permissions(fs::Permissions::from_mode(mode))?;
    file.sync_all()?;
    Ok(())
}

fn make_output(path: &Path, output: &Output) -> Result<()> {
    match output {
        Output::Absent => Ok(()),
        Output::File(bytes, mode) => write_new(path, bytes, *mode),
        Output::Link(target) => Ok(symlink(target, path)?),
    }
}

fn expected_output(output: &Output) -> Identity {
    match output {
        Output::Absent => Identity::Absent,
        Output::File(bytes, mode) => Identity::File {
            sha256: digest(bytes),
            mode: *mode,
        },
        Output::Link(target) => Identity::Link {
            target: target.clone(),
        },
    }
}

fn private_dir(path: &Path) -> Result<()> {
    DirBuilder::new().mode(0o700).create(path)?;
    sync_dir(path.parent().expect("private directory is below home"))
}

fn require_private_dir(home: &Path, rel: &Path) -> Result<()> {
    let info = checked_metadata(home, rel)?
        .ok_or_else(|| Error::path("missing upgrade directory", &home.join(rel)))?;
    if !info.is_dir() || info.mode() & 0o7777 != 0o700 {
        return Err(Error::path(
            "upgrade directory must be private (0700)",
            &home.join(rel),
        ));
    }
    Ok(())
}

fn flock(path: &Path) -> Result<File> {
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let info = file.metadata()?;
    check_owner(path, &info)?;
    if !info.is_file() || info.mode() & 0o7777 != 0o600 || info.nlink() != 1 {
        return Err(Error::path("unsafe upgrade lock", path));
    }
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err(Error::at(path, io::Error::last_os_error()));
    }
    Ok(file)
}

pub(super) fn lock(home: &Path) -> Result<File> {
    let root = Path::new(ROOT);
    if checked_metadata(home, root)?.is_none() {
        let parent = root.parent().expect("upgrade directory has a parent");
        if !checked_metadata(home, parent)?.is_some_and(|info| info.is_dir()) {
            return Err(Error::message(
                "operator upgrade requires an existing applied installation",
            ));
        }
        match private_dir(&home.join(root)) {
            Ok(()) => {}
            Err(Error::Io(error)) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
    }
    require_private_dir(home, root)?;
    flock(&home.join(ROOT).join("lock"))
}

const LEGACY_LOCK: &str = ".local/state/agent-workbench/lock.d";
const NATIVE_LOCK_HOST: &str = "native-host.json";

pub(super) struct LegacyLock {
    path: PathBuf,
    work: Work,
}

impl Drop for LegacyLock {
    fn drop(&mut self) {
        // The legacy installer also removes this lock only while its PID owns it.
        if owner_pid(&self.path).ok() == Some(std::process::id()) {
            let tomb = self.work.home.join(&self.work.rel).join("lock");
            let _ = rename_new(&self.path, &tomb);
        }
    }
}

fn owner_pid(lock: &Path) -> Result<u32> {
    let bytes = read_regular(&lock.join("pid"), 32)?;
    let text = std::str::from_utf8(&bytes).map_err(|_| "invalid legacy installer lock PID")?;
    let pid = text
        .trim()
        .parse::<u32>()
        .map_err(|_| "invalid legacy installer lock PID")?;
    if pid == 0 || pid > i32::MAX as u32 {
        return Err(Error::message("invalid legacy installer lock PID"));
    }
    Ok(pid)
}

fn native_lock_host(lock: &Path) -> Result<Option<super::Host>> {
    let path = lock.join(NATIVE_LOCK_HOST);
    let Some(info) = metadata(&path)? else {
        return Ok(None);
    };
    check_owner(&path, &info)?;
    Ok(Some(serde_json::from_slice(&read_regular(
        &path,
        64 * 1024,
    )?)?))
}

pub(super) fn lock_legacy_install(home: &Path, host: &super::Host) -> Result<LegacyLock> {
    let rel = Path::new(LEGACY_LOCK);
    let path = home.join(rel);
    if checked_metadata(home, rel)?.is_some() {
        require_private_dir(home, rel)?;
        let pid = owner_pid(&path)?;
        let recorded_host = native_lock_host(&path)?;
        let ours = recorded_host.as_ref() == Some(host);
        if !ours
            || unsafe { libc::kill(pid as i32, 0) } == 0
            || io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
        {
            return Err(Error::path(
                "the legacy installer is locked; resolve its owner before upgrade",
                &path,
            ));
        }
        let files = fs::read_dir(&path)?
            .map(|entry| entry.map(|entry| entry.file_name()))
            .collect::<io::Result<BTreeSet<_>>>()?;
        if files != BTreeSet::from([OsString::from("pid"), OsString::from(NATIVE_LOCK_HOST)]) {
            return Err(Error::path("unexpected native legacy-lock contents", &path));
        }
        let original = identity(home, rel)?;
        // The old installer may also reclaim a dead owner. Recheck the directory
        // after moving it aside, and never delete a different lock.
        let scratch = Work::new(home)?;
        let displaced = scratch.rel.join("legacy-lock");
        let aside = home.join(&displaced);
        rename_new(&path, &aside)?;
        if owner_pid(&aside).ok() != Some(pid)
            || identity(home, &displaced).ok().as_ref() != Some(&original)
        {
            if let Err(error) = rename_new(&aside, &path) {
                // Retain the displaced directory for its actual owner.
                std::mem::forget(scratch);
                return Err(error);
            }
            return Err(Error::path("the legacy installer lock changed", &path));
        }
    }
    // A recovery process has its own PID and reuses the original journal. Bind
    // its lock to the host in the lock itself so a second recovery can reclaim it.
    let scratch = Work::new(home)?;
    let staged = home.join(&scratch.rel).join("lock");
    private_dir(&staged)?;
    write_new(
        &staged.join("pid"),
        std::process::id().to_string().as_bytes(),
        0o600,
    )?;
    write_new(
        &staged.join(NATIVE_LOCK_HOST),
        &serde_json::to_vec(host)?,
        0o600,
    )?;
    sync_dir(&staged)?;
    rename_new(&staged, &path)?;
    let guard = LegacyLock {
        path,
        work: scratch,
    };
    sync_dir(&home.join(".local/state/agent-workbench"))?;
    Ok(guard)
}

pub(super) struct Work {
    home: PathBuf,
    pub rel: PathBuf,
}

impl Work {
    pub fn new(home: &Path) -> Result<Self> {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| Error::message("system clock precedes the Unix epoch"))?
            .as_nanos();
        let rel = Path::new(ROOT).join(format!("native-work-{}-{nonce}", std::process::id()));
        private_dir(&home.join(&rel))?;
        Ok(Self {
            home: home.to_owned(),
            rel,
        })
    }

    fn slot(&self, prefix: &str, index: usize) -> PathBuf {
        self.rel.join(format!("{prefix}-{index}"))
    }

    pub fn name(&self) -> String {
        self.rel
            .file_name()
            .expect("work has a name")
            .to_string_lossy()
            .into_owned()
    }
}

impl Drop for Work {
    fn drop(&mut self) {
        // A durable pending or last record can still refer to this directory.
        let safe = [PENDING, LAST]
            .iter()
            .all(|path| match read_journal(&self.home, path) {
                Ok(record) => record.is_none_or(|journal| journal.work != self.name()),
                Err(_) => false,
            });
        if safe {
            let _ = fs::remove_dir_all(self.home.join(&self.rel));
        }
    }
}

fn target(home: &Path, path: &Path) -> Result<()> {
    if !relative(path)
        || path.starts_with(ROOT)
        || path == Path::new(crate::LOCK)
        || path == Path::new(crate::JOURNAL)
        || path == Path::new(LEGACY_LOCK)
    {
        return Err(Error::path(
            "invalid upgrade transaction target",
            &home.join(path),
        ));
    }
    Ok(())
}

fn missing_parent(home: &Path, path: &Path, device: u64) -> Result<Option<PathBuf>> {
    let mut missing = None;
    for parent in path.ancestors().skip(1) {
        if parent.as_os_str().is_empty() {
            if fs::metadata(home)?.dev() != device {
                return Err(Error::path(
                    "upgrade target is on another filesystem",
                    &home.join(path),
                ));
            }
            break;
        }
        if let Some(info) = checked_metadata(home, parent)? {
            if !info.is_dir() || info.dev() != device {
                return Err(Error::path(
                    "unsafe or cross-filesystem upgrade parent",
                    &home.join(parent),
                ));
            }
            break;
        }
        missing = Some(parent.to_owned());
    }
    Ok(missing)
}

fn publication_order(binding: &super::Binding, path: &Path) -> u8 {
    let modules = binding.prefix.join("lib/node_modules");
    if path.starts_with(modules.join("@onsager/awb")) {
        // Retain the legacy package until its registrations and aliases have switched.
        5
    } else if path.starts_with(&modules) || path == Path::new(crate::BINARY) {
        // Publish the verified executable before publishing links or registrations.
        0
    } else if path == Path::new(crate::STATE) || path == Path::new(crate::LEGACY) {
        7
    } else if path == Path::new(crate::migration::MARKER) {
        6
    } else if [crate::CODEX, crate::CODEX_TOML, crate::CLAUDE]
        .iter()
        .any(|name| path == Path::new(name))
    {
        4
    } else if path.starts_with(binding.prefix.join("bin")) || path == Path::new(crate::ALIAS) {
        3
    } else if path == Path::new(crate::migration::CONFIG) {
        // If the directory already exists, publish the credential before its YAML reference.
        2
    } else {
        1
    }
}

fn check_config_directory(path: &Path) -> Result<()> {
    let mut config = false;
    for item in fs::read_dir(path)? {
        let item = item?;
        let info = fs::symlink_metadata(item.path())?;
        check_owner(&item.path(), &info)?;
        let name = item.file_name();
        let allowed = name == "config.yml" || name == "decide.key";
        if !allowed || !info.is_file() || info.mode() & 0o7777 != 0o600 || info.nlink() != 1 {
            return Err(Error::path(
                "invalid migrated configuration directory",
                path,
            ));
        }
        config |= name == "config.yml";
    }
    if !config {
        return Err(Error::path("missing migrated user configuration", path));
    }
    Ok(())
}

pub(super) fn prepare(
    home: &Path,
    work: &Work,
    binding: &super::Binding,
    outputs: &BTreeMap<PathBuf, Output>,
) -> Result<Vec<Entry>> {
    let device = fs::metadata(home.join(&work.rel))?.dev();
    let mut entries = Vec::new();
    let mut new_dirs = BTreeMap::new();
    let mut ordered: Vec<_> = outputs.iter().collect();
    let workspace_paths = binding
        .antigravity
        .as_ref()
        .map(|workspaces| workspaces.paths(home))
        .transpose()?
        .unwrap_or_default();
    ordered.sort_by_key(|(path, _)| match workspace_paths.get(*path) {
        // Switch the live hook after publishing the executable, then retire
        // its legacy ownership record after the hook has switched.
        Some(false) => 4,
        Some(true) => 6,
        None => publication_order(binding, path),
    });
    for (path, output) in ordered {
        target(home, path)?;
        let before = identity(home, path)?;
        let after = expected_output(output);
        if before == after {
            continue;
        }
        if matches!(before, Identity::Directory { .. }) {
            return Err(Error::path(
                "refusing to replace an existing directory",
                &home.join(path),
            ));
        }
        if let Some(parent) = missing_parent(home, path, device)? {
            let index = if let Some(index) = new_dirs.get(&parent) {
                *index
            } else {
                let index = entries.len();
                new_dirs.insert(parent.clone(), index);
                private_dir(&home.join(work.slot("new", index)))?;
                entries.push(Entry {
                    target: parent.clone(),
                    before: Identity::Absent,
                    after: Identity::Absent,
                });
                index
            };
            let tail = path
                .strip_prefix(&parent)
                .expect("missing directory is a parent");
            let staged = home.join(work.slot("new", index)).join(tail);
            DirBuilder::new()
                .mode(0o700)
                .recursive(true)
                .create(staged.parent().expect("staged file has a parent"))?;
            make_output(&staged, output)?;
        } else {
            let index = entries.len();
            make_output(&home.join(work.slot("new", index)), output)?;
            entries.push(Entry {
                target: path.clone(),
                before,
                after,
            });
        }
    }
    for index in new_dirs.into_values() {
        let path = work.slot("new", index);
        sync_tree(&home.join(&path))?;
        entries[index].after = identity(home, &path)?;
    }
    Ok(entries)
}

fn copy_backup(home: &Path, source: &Path, dest: &Path, expected: &Identity) -> Result<()> {
    let full_source = home.join(source);
    let full_dest = home.join(dest);
    verify_group(&full_source)?;
    match expected {
        Identity::Absent => {}
        Identity::File { mode, .. } => {
            write_new(&full_dest, &read_regular(&full_source, MAX_FILE)?, *mode)?
        }
        Identity::Link { target } => symlink(target, &full_dest)?,
        Identity::Directory { mode, .. } => {
            DirBuilder::new().mode(0o700).create(&full_dest)?;
            for item in fs::read_dir(&full_source)? {
                let item = item?;
                let next = source.join(item.file_name());
                copy_backup(
                    home,
                    &next,
                    &dest.join(item.file_name()),
                    &identity(home, &next)?,
                )?;
            }
            fs::set_permissions(&full_dest, fs::Permissions::from_mode(*mode))?;
            sync_dir(&full_dest)?;
        }
    }
    assert_identity(home, dest, expected)
}

fn backup(home: &Path, work: &Work, entries: &[Entry]) -> Result<()> {
    for (index, entry) in entries.iter().enumerate() {
        if identity(home, &entry.target)? != entry.before {
            return Err(Error::path(
                "upgrade review invalidated by a change",
                &home.join(&entry.target),
            ));
        }
        assert_identity(home, &work.slot("new", index), &entry.after)?;
        copy_backup(
            home,
            &entry.target,
            &work.slot("prior", index),
            &entry.before,
        )?;
    }
    Ok(())
}

fn rename_new(from: &Path, to: &Path) -> Result<()> {
    let from_arg = CString::new(from.as_os_str().as_bytes())
        .map_err(|_| Error::path("invalid rename source", from))?;
    let to_arg = CString::new(to.as_os_str().as_bytes())
        .map_err(|_| Error::path("invalid rename destination", to))?;
    let result = unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            from_arg.as_ptr(),
            libc::AT_FDCWD,
            to_arg.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    if result != 0 {
        return Err(Error::at(to, io::Error::last_os_error()));
    }
    Ok(())
}

fn publish(
    home: &Path,
    from: &Path,
    target: &Path,
    before: &Identity,
    after: &Identity,
    removed: &Path,
) -> Result<()> {
    assert_identity(home, target, before)?;
    let full = home.join(target);
    let source = home.join(from);
    verify_group(&full)?;
    verify_group(&source)?;
    if target == Path::new(crate::migration::CONFIG_DIR) {
        if matches!(before, Identity::Directory { .. }) {
            check_config_directory(&full)?;
        }
        if matches!(after, Identity::Directory { .. }) {
            check_config_directory(&source)?;
        }
    }
    if *after == Identity::Absent {
        if matches!(before, Identity::Directory { .. }) {
            rename_new(&full, &home.join(removed))?;
            sync_dir(
                home.join(removed)
                    .parent()
                    .expect("removed output has a parent"),
            )?;
        } else {
            fs::remove_file(&full)?;
        }
    } else if *before == Identity::Absent {
        rename_new(&source, &full)?;
        sync_dir(source.parent().expect("staged file has a parent"))?;
    } else {
        fs::rename(&source, &full)?;
        sync_dir(source.parent().expect("staged file has a parent"))?;
    }
    sync_dir(full.parent().expect("target has a parent"))?;
    assert_identity(home, target, after)
}

pub(super) fn verify(home: &Path, entries: &[Entry], before: bool) -> Result<()> {
    for entry in entries {
        assert_identity(
            home,
            &entry.target,
            if before { &entry.before } else { &entry.after },
        )?;
    }
    Ok(())
}

fn verify_record(home: &Path, journal: &Journal) -> Result<PathBuf> {
    let suffix = journal
        .work
        .strip_prefix("native-work-")
        .unwrap_or_default();
    if journal.version != SCHEMA
        || !super::hex(&journal.approval, 64)
        || suffix.is_empty()
        || !suffix
            .bytes()
            .all(|character| character.is_ascii_digit() || character == b'-')
        || journal.entries.is_empty()
    {
        return Err(Error::message("invalid native upgrade journal"));
    }
    let work = Path::new(ROOT).join(&journal.work);
    require_private_dir(home, &work)?;
    let mut targets = BTreeSet::new();
    if journal.binding.host.home != home
        || !super::hex(&journal.binding.host.machine, 64)
        || !relative(&journal.binding.prefix)
        || !super::hex(&journal.binding.artifact, 64)
        || !super::hex(&journal.binding.package_manifest, 64)
        || !super::hex(&journal.binding.public, 40)
    {
        return Err(Error::message("invalid native upgrade journal binding"));
    }
    let prefix = &journal.binding.prefix;
    let package = prefix
        .join("lib/node_modules")
        .join(super::artifact::package_name()?);
    let legacy = prefix.join("lib/node_modules/@onsager/awb");
    let aliases = [prefix.join("bin/awb"), prefix.join("bin/agent-workbench")];
    let workspace_paths = journal
        .binding
        .antigravity
        .as_ref()
        .map(|binding| binding.paths(home))
        .transpose()?
        .unwrap_or_default();
    for entry in &journal.entries {
        target(home, &entry.target)?;
        let path = entry.target.as_path();
        let inside_package = path.starts_with(&package)
            || path.starts_with(&legacy)
            || (path.starts_with(prefix)
                && (package.starts_with(path)
                    || legacy.starts_with(path)
                    || aliases.iter().any(|alias| alias.starts_with(path))));
        let managed = path
            .to_str()
            .is_some_and(|name| !name.starts_with("@workspace/") && crate::allowed_target(name));
        let workspace = workspace_paths.get(path);
        let invalid_workspace = match workspace {
            Some(true) if journal.binding.can_rollback() => !matches!(
                (&entry.before, &entry.after),
                (Identity::File { .. }, Identity::Absent)
            ),
            Some(true) => !matches!(
                (&entry.before, &entry.after),
                (Identity::Absent, Identity::File { .. })
            ),
            Some(false) => !matches!(
                (&entry.before, &entry.after),
                (Identity::File { .. }, Identity::File { .. })
            ),
            None => false,
        };
        let directory = matches!(entry.before, Identity::Directory { .. })
            || matches!(entry.after, Identity::Directory { .. });
        let public_data = directory
            && super::PUBLIC_SKILLS.iter().any(|name| {
                Path::new(".agents/skills").join(name).starts_with(path)
                    && path.starts_with(".agents/skills")
            });
        // A first profile installation stages the missing agents directory
        // as one atomic entry, just like a new private configuration directory.
        let config_dir = (path == Path::new(crate::migration::CONFIG_DIR)
            || path == Path::new(".claude/agents"))
            && [&entry.before, &entry.after].iter().all(|identity| {
                matches!(
                    identity,
                    Identity::Absent | Identity::Directory { mode: 0o700, .. }
                )
            });
        let private_migration_file = [crate::migration::KEY, crate::migration::MARKER]
            .iter()
            .any(|name| path == Path::new(name));
        let invalid_private_identity = private_migration_file
            && [&entry.before, &entry.after].iter().any(|identity| {
                !matches!(
                    identity,
                    Identity::Absent | Identity::File { mode: 0o600, .. }
                )
            });
        if (!inside_package && !managed && !public_data && !config_dir && workspace.is_none())
            || invalid_workspace
            || invalid_private_identity
            || path == Path::new(crate::migration::CONFIG)
                && [&entry.before, &entry.after]
                    .iter()
                    .any(|identity| !matches!(identity, Identity::Absent | Identity::File { .. }))
            || (directory && entry.before != Identity::Absent && entry.after != Identity::Absent)
            || entry.before == entry.after
            || !targets.insert(path)
        {
            return Err(Error::path("invalid native upgrade journal entry", path));
        }
    }
    if journal
        .binding
        .antigravity
        .as_ref()
        .is_some_and(|binding| binding.legacy)
        && workspace_paths
            .keys()
            .any(|path| !targets.contains(path.as_path()))
    {
        return Err(Error::message(
            "incomplete legacy Antigravity workspace journal",
        ));
    }
    for path in &targets {
        if path
            .ancestors()
            .skip(1)
            .any(|parent| targets.contains(parent))
        {
            return Err(Error::message("overlapping native upgrade journal targets"));
        }
    }
    Ok(work)
}

pub(super) fn present(home: &Path, path: &str) -> Result<bool> {
    Ok(checked_metadata(home, Path::new(path))?.is_some())
}

fn read_journal(home: &Path, path: &str) -> Result<Option<Journal>> {
    let rel = Path::new(path);
    let Some(info) = checked_metadata(home, rel)? else {
        return Ok(None);
    };
    if !info.is_file() || info.mode() & 0o7777 != 0o600 {
        return Err(Error::path(
            "unsafe native upgrade journal",
            &home.join(rel),
        ));
    }
    let journal = serde_json::from_slice(&read_regular(&home.join(rel), MAX_RECORD)?)?;
    verify_record(home, &journal)?;
    Ok(Some(journal))
}

pub(super) fn activate(
    home: &Path,
    work: &Work,
    binding: super::Binding,
    approval: String,
    entries: Vec<Entry>,
    verify_review: impl Fn() -> Result<()>,
    verify_install: impl Fn(&[Entry]) -> Result<()>,
) -> Result<()> {
    let journal = Journal {
        version: SCHEMA,
        work: work.name(),
        binding,
        approval,
        entries,
    };
    verify_record(home, &journal)?;
    backup(home, work, &journal.entries)?;
    let record = serde_json::to_vec(&journal)?;
    if record.len() as u64 > MAX_RECORD {
        return Err(Error::message(
            "upgrade journal exceeds the recovery size limit",
        ));
    }
    let staged = home.join(&work.rel).join("journal.json");
    write_new(&staged, &record, 0o600)?;
    sync_dir(&home.join(&work.rel))?;
    let prior = read_journal(home, LAST)?;
    if prior
        .as_ref()
        .is_some_and(|prior| prior.binding.host != journal.binding.host)
    {
        return Err(Error::message(
            "previous upgrade history belongs to another host or home",
        ));
    }
    verify_review()?;
    fs::hard_link(staged, home.join(PENDING))?;
    sync_dir(&home.join(ROOT))?;
    for (index, entry) in journal.entries.iter().enumerate() {
        publish(
            home,
            &work.slot("new", index),
            &entry.target,
            &entry.before,
            &entry.after,
            &work.slot("removed", index),
        )?;
    }
    verify(home, &journal.entries, false)?;
    verify_install(&journal.entries)?;
    fs::rename(home.join(PENDING), home.join(LAST))?;
    sync_dir(&home.join(ROOT))?;
    if let Some(record) = prior {
        let _ = fs::remove_dir_all(home.join(ROOT).join(record.work));
    }
    Ok(())
}

pub(super) fn recover_service_failure(
    home: &Path,
    host: &super::Host,
    work: &Work,
) -> Result<bool> {
    let Some(record) = read_journal(home, PENDING)? else {
        return Ok(false);
    };
    if record.work != work.name() || !record.binding.can_rollback() {
        return Err(Error::message(
            "pending journal is not this service's upgrade",
        ));
    }
    recover(home, host)
}

pub(super) fn recover(home: &Path, host: &super::Host) -> Result<bool> {
    let Some(journal) = read_journal(home, PENDING)? else {
        return Ok(false);
    };
    if &journal.binding.host != host {
        return Err(Error::message(
            "pending upgrade belongs to another host or home",
        ));
    }
    let work = verify_record(home, &journal)?;
    for (index, entry) in journal.entries.iter().enumerate() {
        assert_identity(home, &work.join(format!("prior-{index}")), &entry.before)?;
    }
    let scratch = Work::new(home)?;
    let mut failures = Vec::new();
    for (index, entry) in journal.entries.iter().enumerate().rev() {
        let restore = || {
            let now = identity(home, &entry.target)?;
            if now == entry.before {
                return Ok(());
            }
            if now != entry.after {
                return Err(Error::path(
                    "foreign edit retained",
                    &home.join(&entry.target),
                ));
            }
            let staged = scratch.slot("restore", index);
            copy_backup(
                home,
                &work.join(format!("prior-{index}")),
                &staged,
                &entry.before,
            )?;
            publish(
                home,
                &staged,
                &entry.target,
                &entry.after,
                &entry.before,
                &scratch.slot("removed", index),
            )
        };
        if let Err(error) = restore() {
            failures.push(error.to_string());
        }
    }
    if !failures.is_empty() {
        return Err(Error::message(format!(
            "upgrade recovery blocked; backups retained at {}\n{}",
            home.join(work).display(),
            failures.join("\n")
        )));
    }
    verify(home, &journal.entries, true)?;
    fs::remove_file(home.join(PENDING))?;
    sync_dir(&home.join(ROOT))?;
    let _ = fs::remove_dir_all(home.join(work));
    Ok(true)
}

pub(super) fn last_archive(host: &super::Host) -> Result<Option<String>> {
    let Some(record) = read_journal(&host.home, LAST)? else {
        return Ok(None);
    };
    if record.binding.host != *host {
        return Err(Error::message("previous upgrade belongs to another host"));
    }
    Ok(if record.binding.can_rollback() {
        Some(record.binding.artifact)
    } else {
        record.binding.previous_artifact
    })
}

pub(super) fn rollback_plan(
    home: &Path,
    host: &super::Host,
    work: &Work,
) -> Result<(super::Binding, Vec<Entry>)> {
    let record = read_journal(home, LAST)?
        .ok_or_else(|| Error::message("no completed native upgrade is available to roll back"))?;
    if !record.binding.can_rollback() || &record.binding.host != host {
        return Err(Error::message(
            "completed transaction is ineligible for explicit rollback",
        ));
    }
    let prior = verify_record(home, &record)?;
    verify(home, &record.entries, false)?;
    let mut entries = Vec::with_capacity(record.entries.len());
    for (old_index, entry) in record.entries.into_iter().enumerate().rev() {
        if entry.target == Path::new(crate::migration::CONFIG_DIR) {
            check_config_directory(&home.join(&entry.target))?;
        }
        let backup = prior.join(format!("prior-{old_index}"));
        assert_identity(home, &backup, &entry.before)?;
        copy_backup(
            home,
            &backup,
            &work.slot("new", entries.len()),
            &entry.before,
        )?;
        entries.push(Entry {
            target: entry.target,
            before: entry.after,
            after: entry.before,
        });
    }
    Ok((record.binding.reverse(record.approval), entries))
}
