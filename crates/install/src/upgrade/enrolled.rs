//! A request is an empty marker. Only the independently enrolled maintenance
//! service can supply the protected descriptor used to authorize an installation.
use super::operator::{self, Request};
use super::{artifact, digest, hex, journal, Binding, Error, Host, Result};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions, Permissions};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::{symlink, FileExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

const STORE: &str = "/var/lib/agent-workbench/releases";
const REQUESTS: &str = "/var/lib/agent-workbench/requests";
const ARCHIVE: &str = "platform.tgz";

fn uid() -> u32 {
    unsafe { libc::getuid() }
}

fn protected(path: &Path, owner: u32) -> Result<()> {
    let info = fs::symlink_metadata(path)?;
    if !info.is_dir() || info.uid() != owner || info.mode() & 0o022 != 0 {
        return Err(Error::path("unprotected upgrade directory", path));
    }
    Ok(())
}

fn private_root(path: &Path) -> Result<()> {
    for ancestor in path.ancestors() {
        protected(ancestor, 0)?;
    }
    Ok(())
}

fn request_path() -> Result<PathBuf> {
    let root = Path::new(REQUESTS);
    private_root(root)?;
    let dir = root.join(uid().to_string());
    protected(&dir, uid())?;
    Ok(dir.join("stable"))
}

fn marker(path: &Path) -> Result<()> {
    let info = fs::symlink_metadata(path)?;
    if !info.is_file() || info.len() != 0 || info.nlink() != 1 || info.uid() != uid() {
        return Err(Error::path("invalid stable upgrade request", path));
    }
    Ok(())
}

fn enqueue(path: &Path) -> Result<()> {
    match OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(path)
    {
        Ok(file) => file.sync_all()?,
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => marker(path)?,
        Err(e) => return Err(e.into()),
    }
    Ok(())
}

/// A request carries no version, input path, command, or authority.
pub fn queue() -> std::result::Result<(), String> {
    let home = crate::default_home()?;
    check_default_config(&home).map_err(|e| e.to_string())?;
    request_path()
        .and_then(|path| enqueue(&path))
        .map_err(|e| format!("cannot queue a stable upgrade; check host enrollment ({e})"))
}

fn check_default_config(home: &Path) -> Result<()> {
    if crate::settings::user_config_file(home, false)? != home.join(crate::migration::CONFIG) {
        return Err(Error::message(
            "enrolled upgrades require the default AWB configuration",
        ));
    }
    Ok(())
}

fn publisher_root() -> Result<&'static Path> {
    let root = Path::new(STORE);
    private_root(root.parent().unwrap())?;
    protected(root, uid())?;
    if uid() == 0 || operator::agent_session() {
        return Err(Error::message(
            "only the enrolled release service can stage upgrades",
        ));
    }
    Ok(root)
}

pub fn release_directory() -> std::result::Result<&'static Path, String> {
    publisher_root().map_err(|e| e.to_string())
}

/// The independent publisher fetches the two official archives. Before making
/// either executable, match the source, version and actual Linux binary.
pub fn publish(
    platform: &Path,
    npm: &Path,
    version: &str,
    commit: &str,
    sha256: &str,
) -> std::result::Result<(), String> {
    let root = release_directory()?;
    stage(root, platform, npm, version, commit, sha256).map_err(|e| e.to_string())
}

pub(super) fn stage(
    root: &Path,
    platform: &Path,
    npm: &Path,
    version: &str,
    commit: &str,
    sha256: &str,
) -> Result<()> {
    let target = artifact::load(platform, Some(sha256))?;
    artifact::verify_source(&target, commit, None)?;
    let universal = artifact::load_previous(npm)?;
    if target.version.to_string() != version
        || !target.version.pre.is_empty()
        || universal.launcher != artifact::UNIVERSAL_BIN
        || universal.artifact.version != target.version
        || universal.artifact.files[Path::new(artifact::universal_executable()?)].bytes
            != target.binary().bytes
    {
        return Err(Error::message(
            "GitHub and npm stable release binaries disagree",
        ));
    }

    let out = root.join(sha256);
    let tmp = tempfile::tempdir_in(root)?;
    if !out.try_exists()? {
        let dir = tmp.path().join("release");
        fs::create_dir(&dir)?;
        fs::copy(platform, dir.join(ARCHIVE))?;
        fs::write(dir.join("awb"), &target.binary().bytes)?;
        fs::set_permissions(dir.join(ARCHIVE), Permissions::from_mode(0o644))?;
        fs::set_permissions(dir.join("awb"), Permissions::from_mode(0o755))?;
        fs::set_permissions(&dir, Permissions::from_mode(0o755))?;
        fs::rename(dir, &out)?;
    }
    protected(&out, uid())?;
    if digest(&journal::read_regular(
        &out.join(ARCHIVE),
        journal::MAX_FILE,
    )?) != sha256
        || journal::read_regular(&out.join("awb"), journal::MAX_FILE)? != target.binary().bytes
    {
        return Err(Error::message("staged release content changed"));
    }
    let next = tmp.path().join("stable");
    symlink(sha256, &next)?;
    fs::rename(next, root.join("stable"))?;
    println!("Verified official stable AWB {version} at {commit} ({sha256})");
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Enrollment {
    host: Host,
    prefix: PathBuf,
    publisher_uid: u32,
    personal: Option<String>,
    previous_package: Option<String>,
    previous_public: Option<String>,
    #[serde(default)]
    legacy_trust: BTreeMap<String, String>,
}

/// systemd's OpenFile= passes a file the service account cannot open. An
/// environment variable, a TTY, or a user-owned copy cannot authorize a run.
fn credential(file: &File, path: &Path) -> Result<Vec<u8>> {
    let flags = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETFL) };
    if flags < 0 || flags & libc::O_ACCMODE != libc::O_RDONLY || flags & libc::O_PATH != 0 {
        return Err(Error::message(
            "the enrollment descriptor must be read-only",
        ));
    }
    private_root(path.parent().unwrap())?;
    let expected = fs::symlink_metadata(path)?;
    let meta = file.metadata()?;
    if !expected.is_file()
        || meta.uid() != 0
        || meta.mode() & 0o7777 != 0o400
        || meta.nlink() != 1
        || (meta.dev(), meta.ino()) != (expected.dev(), expected.ino())
        || meta.len() > 64 * 1024
    {
        return Err(Error::message(
            "missing or invalid system upgrade enrollment",
        ));
    }
    let mut bytes = vec![0; meta.len() as usize];
    file.read_exact_at(&mut bytes, 0)?;
    Ok(bytes)
}

pub(super) struct Permit {
    enrollment: Enrollment,
    credential: File,
    path: PathBuf,
    checksum: String,
    release: PathBuf,
    request: PathBuf,
}

impl Permit {
    pub(super) fn load() -> Result<Self> {
        if operator::agent_session()
            || uid() == 0
            || uid() != unsafe { libc::geteuid() }
            || unsafe { libc::getgid() != libc::getegid() }
        {
            return Err(Error::message(
                "stable upgrades require the enrolled maintenance service",
            ));
        }
        // Duplicate only an existing descriptor. Never construct a File from a missing fd.
        let fd = unsafe { libc::fcntl(3, libc::F_DUPFD_CLOEXEC, 4) };
        if fd < 0 {
            return Err(Error::message(
                "missing system upgrade enrollment descriptor",
            ));
        }
        let file = unsafe { File::from_raw_fd(fd) };
        let path = PathBuf::from(format!("/etc/agent-workbench/upgrade-{}.json", uid()));
        let bytes = credential(&file, &path)?;
        if unsafe { libc::fcntl(3, libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        let enrollment: Enrollment = serde_json::from_slice(&bytes)?;
        check_default_config(&enrollment.host.home)?;
        if enrollment.host != Host::current(enrollment.host.home.clone())?
            || enrollment.publisher_uid == uid()
            || enrollment.publisher_uid == 0
            || enrollment
                .personal
                .as_ref()
                .is_some_and(|pin| !hex(pin, 40))
            || enrollment
                .previous_public
                .as_ref()
                .is_some_and(|pin| !hex(pin, 40))
        {
            return Err(Error::message(
                "host or account differs from upgrade enrollment",
            ));
        }
        let request = request_path()?;
        marker(&request)?;
        let root = Path::new(STORE);
        private_root(root.parent().unwrap())?;
        protected(root, enrollment.publisher_uid)?;
        let release = fs::canonicalize(root.join("stable"))?;
        protected(&release, enrollment.publisher_uid)?;
        if release.parent() != Some(root) || std::env::current_exe()? != release.join("awb") {
            return Err(Error::message(
                "run the independently staged release executable",
            ));
        }
        Ok(Self {
            enrollment,
            credential: file,
            path,
            checksum: digest(&bytes),
            release,
            request,
        })
    }

    pub(super) fn home(&self) -> PathBuf {
        self.enrollment.host.home.clone()
    }

    pub(super) fn request(&self) -> Result<Request> {
        let sha256 = self
            .release
            .file_name()
            .and_then(|name| name.to_str())
            .filter(|name| hex(name, 64))
            .ok_or("invalid stable archive identity")?;
        let package = self.release.join(ARCHIVE);
        let target = artifact::load(&package, Some(sha256))?;
        if !target.version.pre.is_empty() || target.version.to_string() != crate::VERSION {
            return Err(Error::message(
                "stable upgrade requires the published release bootstrap",
            ));
        }
        let last = journal::last_archive(&self.enrollment.host)?;
        let previous_public = if last.is_none() {
            self.enrollment.previous_public.clone()
        } else {
            None
        };
        let previous = last.or_else(|| self.enrollment.previous_package.clone());
        let previous_package = previous
            .map(|sha| -> Result<PathBuf> {
                if !hex(&sha, 64) {
                    return Err(Error::message("invalid previous archive digest"));
                }
                let path = Path::new(STORE).join(&sha).join(ARCHIVE);
                if digest(&journal::read_regular(&path, journal::MAX_FILE)?) != sha {
                    return Err(Error::message("previous package failed verification"));
                }
                Ok(path)
            })
            .transpose()?;
        Ok(Request {
            prefix: self.enrollment.prefix.clone(),
            package,
            sha256: sha256.to_owned(),
            manifest: None,
            public: target
                .source_commit
                .ok_or("missing public release commit")?,
            previous_package,
            previous_public,
            personal: self.enrollment.personal.clone(),
            previous_personal: None,
            legacy_trust: self.enrollment.legacy_trust.clone(),
        })
    }

    pub(super) fn verify(&self, binding: &Binding) -> Result<()> {
        marker(&self.request)?;
        if digest(&credential(&self.credential, &self.path)?) != self.checksum
            || binding.host != self.enrollment.host
            || binding.host.home.join(&binding.prefix) != self.enrollment.prefix
            || binding.personal != self.enrollment.personal
            || binding.rollback_of.is_some()
            || self.release != Path::new(STORE).join(&binding.artifact)
            || fs::canonicalize(Path::new(STORE).join("stable"))? != self.release
        {
            return Err(Error::message("stable upgrade authorization changed"));
        }
        Ok(())
    }

    pub(super) fn complete(&self) -> Result<()> {
        marker(&self.request)?;
        fs::remove_file(&self.request)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_are_empty_and_coalesce_but_cannot_supply_inputs() {
        let temp = tempfile::tempdir().unwrap();
        let marker = temp.path().join("stable");
        enqueue(&marker).unwrap();
        enqueue(&marker).unwrap();
        assert_eq!(fs::metadata(&marker).unwrap().len(), 0);
        fs::write(&marker, "alternate source").unwrap();
        assert!(enqueue(&marker).is_err());
        let link = temp.path().join("other");
        symlink(&marker, &link).unwrap();
        assert!(enqueue(&link).is_err());
        assert_eq!(fs::read(&marker).unwrap(), b"alternate source");
    }

    #[test]
    fn a_local_credential_copy_cannot_authorize_installation() {
        let file = tempfile::NamedTempFile::new().unwrap();
        fs::set_permissions(file.path(), Permissions::from_mode(0o400)).unwrap();
        assert!(credential(file.as_file(), file.path())
            .unwrap_err()
            .to_string()
            .contains("read-only"));
        assert!(credential(&File::open(file.path()).unwrap(), file.path()).is_err());
    }
}
