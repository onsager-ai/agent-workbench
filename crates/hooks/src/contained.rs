//! File effects for an isolated native workspace dispatcher.

use crate::workspace::{WorkspaceDenial, WorkspaceInvocation};
use std::{fs::File, io};

#[cfg(target_os = "linux")]
mod patch;

#[cfg(target_os = "linux")]
pub(crate) use linux::verify_root;

/// Trusted host of one pending native invocation. Implement this at the
/// dispatcher boundary, with the native permission checks and hook guards
/// still in force.
pub trait ContainedHost {
    /// Refresh the authenticated caller, assignment and enrolled policy from
    /// host state for this call. Derive the event and effective working
    /// directory from the complete pending native request. The caller's
    /// event fields cannot supply the assignment, policy or directory.
    fn authenticated_invocation(&self) -> Option<WorkspaceInvocation<'_>>;

    /// Return a host-owned directory descriptor for the assigned checkout
    /// only when the host has established isolation. Hold exclusive control
    /// over its contents, path, mount topology and working directory for the
    /// entire dispatch. The filesystem must have case-sensitive names and
    /// ordinary local filesystem semantics. The session must have no other
    /// write route, including any fallback after denial.
    fn isolated_root(&self) -> Option<&File>;

    /// Recheck the pending invocation, refreshed assignment, enrolled
    /// policy, native permissions, existing guards and exclusive isolation.
    /// Hold these conditions through the effect, including serialization
    /// with revocation. This check must not mutate the workspace.
    fn revalidate(&self, invocation: &WorkspaceInvocation<'_>) -> Result<(), WorkspaceDenial>;
}

/// A failed native file effect. The first `completed` files in the batch
/// were written. The failing file may have been partially written.
#[derive(Debug)]
pub struct ContainedIoError {
    pub completed: usize,
    pub source: io::Error,
}

impl std::fmt::Display for ContainedIoError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            formatter,
            "File write failed after {} completed writes: {}",
            self.completed, self.source
        )
    }
}

impl std::error::Error for ContainedIoError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.source)
    }
}

/// Authorize and perform the pending operation synchronously. Linux with
/// `openat2` supports Claude Write and Edit, a strict subset of Codex
/// apply_patch, and Antigravity write_to_file on distinct regular files
/// under existing directories. All members of a batch must pass before work
/// starts. A native I/O failure during commit can leave earlier effects in place.
pub fn execute<H: ContainedHost>(
    host: &H,
) -> Result<Result<(), ContainedIoError>, WorkspaceDenial> {
    #[cfg(target_os = "linux")]
    {
        let root = host
            .isolated_root()
            .ok_or(WorkspaceDenial::MissingContainment)?;
        crate::workspace::execute_workspace(&linux::Executor { host, root })
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = host;
        Err(WorkspaceDenial::MissingContainment)
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use crate::{
        protocol::{Children, Harness, Request},
        workspace::{AuthorizedWorkspaceInvocation, WorkspaceExecutor, WorkspaceHarness},
    };
    use resources::{workspace::PathError, Identity};
    use std::{
        borrow::Cow,
        collections::BTreeSet,
        ffi::CString,
        io::{ErrorKind, Read, Write},
        os::{
            fd::{AsRawFd, FromRawFd, RawFd},
            unix::fs::MetadataExt,
        },
        path::{Path, PathBuf},
    };

    // Linux openat2(2) ABI. NO_XDEV also rejects same-filesystem bind mounts.
    const NO_XDEV: u64 = 0x01;
    const NO_SYMLINKS: u64 = 0x04;
    const BENEATH: u64 = 0x08;
    const DIRECTORY: i32 = libc::O_PATH | libc::O_DIRECTORY;

    pub(super) struct Executor<'a, H> {
        pub(super) host: &'a H,
        pub(super) root: &'a File,
    }

    impl<H: ContainedHost> WorkspaceExecutor for Executor<'_, H> {
        type Output = Result<(), ContainedIoError>;

        fn authenticated_invocation(&self) -> Option<WorkspaceInvocation<'_>> {
            self.host.authenticated_invocation()
        }

        fn execute_contained(
            &self,
            approved: AuthorizedWorkspaceInvocation<'_>,
        ) -> Result<Self::Output, WorkspaceDenial> {
            let invocation = approved.invocation();
            let harness = match invocation.harness {
                WorkspaceHarness::Claude => Harness::Claude,
                WorkspaceHarness::Codex => Harness::Codex,
                WorkspaceHarness::Antigravity => Harness::Antigravity,
                WorkspaceHarness::Copilot => return Err(WorkspaceDenial::UnsupportedRequest),
            };
            let request = harness
                .request(invocation.event)
                .map_err(|_| WorkspaceDenial::MalformedRequest)?
                .ok_or(WorkspaceDenial::MalformedRequest)?;
            let mut writes = Vec::new();
            collect_writes(harness, &request, invocation.cwd, &mut writes)?;
            // The exact approved effects must be one file write per member.
            // Missing parents would add directory-create effects.
            let mut paths = BTreeSet::new();
            if approved.operations().len() != writes.len()
                || approved.operations().iter().zip(&writes).any(|(binding, write)| {
                    binding.action != "write"
                        || binding.target.type_name != "filesystem.file"
                        || !matches!(&binding.target.identity, Identity::Workspace { root, path }
                            if root == &invocation.task.workspace && path.as_os_str() == write.path.as_os_str())
                        || !paths.insert(&write.path)
                })
            {
                return Err(WorkspaceDenial::UnsupportedRequest);
            }

            let workspace = &invocation.task.workspace;
            let cwd = relative_directory(workspace, invocation.cwd)?;
            verify_root(self.root, workspace)?;
            let initial_cwd = open_beneath(self.root, cwd, DIRECTORY).map_err(path_denial)?;
            let mut pending = writes
                .iter()
                .map(|write| PendingWrite::pin(self.root, workspace, write))
                .collect::<Result<Vec<_>, _>>()?;
            self.host.revalidate(invocation)?;
            let current = self
                .host
                .authenticated_invocation()
                .ok_or(WorkspaceDenial::MissingAssignment)?;
            if current.task != invocation.task || current.policy != invocation.policy {
                return Err(WorkspaceDenial::MissingAssignment);
            }
            if current.harness != invocation.harness
                || current.cwd.as_os_str() != invocation.cwd.as_os_str()
                || current.event != invocation.event
            {
                return Err(WorkspaceDenial::MissingContainment);
            }
            let current_root = self
                .host
                .isolated_root()
                .ok_or(WorkspaceDenial::MissingContainment)?;
            if identity(current_root)? != identity(self.root)? {
                return Err(WorkspaceDenial::MissingContainment);
            }
            verify_root(self.root, workspace)?;
            let current_cwd = open_beneath(self.root, cwd, DIRECTORY).map_err(path_denial)?;
            if identity(&initial_cwd)? != identity(&current_cwd)? {
                return Err(WorkspaceDenial::MissingContainment);
            }
            for write in &pending {
                write.verify(self.root)?;
            }

            for (file, request) in pending.iter_mut().zip(&writes) {
                if let Err(source) = file.prepare(&request.change) {
                    return Ok(Err(ContainedIoError {
                        completed: 0,
                        source,
                    }));
                }
            }

            for (completed, write) in pending.into_iter().enumerate() {
                if let Err(source) = write.apply() {
                    return Ok(Err(ContainedIoError { completed, source }));
                }
            }
            Ok(Ok(()))
        }
    }

    struct Effect {
        path: PathBuf,
        change: Change,
    }

    enum Change {
        Replace(String),
        Create(String),
        Overwrite(String),
        Edit { old: String, new: String, all: bool },
        Patch(patch::Update),
    }

    // execute_workspace has already validated the complete native envelope,
    // including the depth, size, fields and membership of nested batches.
    fn collect_writes(
        harness: Harness,
        request: &Request,
        cwd: &Path,
        output: &mut Vec<Effect>,
    ) -> Result<(), WorkspaceDenial> {
        match request
            .children(harness)
            .map_err(|_| WorkspaceDenial::MalformedRequest)?
        {
            Children::Batch { requests, .. } => {
                for member in &requests {
                    collect_writes(harness, member, cwd, output)?;
                }
                return Ok(());
            }
            Children::Wrapped { .. } => return Err(WorkspaceDenial::UnsupportedRequest),
            Children::None => {}
        }
        let string = |key| {
            request
                .input
                .get(key)
                .and_then(serde_json::Value::as_str)
                .ok_or(WorkspaceDenial::MalformedRequest)
        };
        let flag = |key| request.input.get(key).and_then(serde_json::Value::as_bool) == Some(true);
        let (path, change) = match (harness, request.tool.as_str()) {
            (Harness::Claude, "Write") => (
                string("file_path")?,
                Change::Replace(string("content")?.to_owned()),
            ),
            (Harness::Claude, "Edit") => (
                string("file_path")?,
                Change::Edit {
                    old: string("old_string")?.to_owned(),
                    new: string("new_string")?.to_owned(),
                    all: flag("replace_all"),
                },
            ),
            (Harness::Codex, "apply_patch") => {
                let text = match request.input.as_str() {
                    Some(text) => text,
                    None => string("command")?,
                };
                for (path, change) in patch::parse(text)? {
                    let change = match change {
                        patch::FileChange::Add(content) => Change::Create(content),
                        patch::FileChange::Update(update) => Change::Patch(update),
                    };
                    output.push(Effect {
                        path: cwd.join(path),
                        change,
                    });
                }
                return Ok(());
            }
            (Harness::Antigravity, "write_to_file") => {
                let content = string("CodeContent")?;
                if flag("EmptyFile") != content.is_empty() {
                    return Err(WorkspaceDenial::UnsupportedRequest);
                }
                let change = if flag("Overwrite") {
                    Change::Overwrite(content.to_owned())
                } else {
                    Change::Create(content.to_owned())
                };
                (string("TargetFile")?, change)
            }
            _ => return Err(WorkspaceDenial::UnsupportedRequest),
        };
        output.push(Effect {
            path: cwd.join(path),
            change,
        });
        Ok(())
    }

    struct PendingWrite<'a> {
        parent_path: &'a Path,
        parent: File,
        name: &'a Path,
        existing: Option<(File, Revision)>,
        content: Cow<'a, [u8]>,
    }

    impl<'a> PendingWrite<'a> {
        fn pin(
            root: &File,
            workspace: &Path,
            request: &'a Effect,
        ) -> Result<Self, WorkspaceDenial> {
            let relative = request
                .path
                .strip_prefix(workspace)
                .map_err(|_| WorkspaceDenial::InvalidPath(PathError::OutsideWorkspace))?;
            let parent_path = relative
                .parent()
                .filter(|path| !path.as_os_str().is_empty())
                .unwrap_or(Path::new("."));
            let name = Path::new(
                relative
                    .file_name()
                    .ok_or(WorkspaceDenial::MalformedRequest)?,
            );
            let parent = open_beneath(root, parent_path, DIRECTORY).map_err(path_denial)?;
            let observed = observe(&parent, name)?;
            let existing = if let Some(revision) = observed {
                let access = match &request.change {
                    Change::Replace(_) => libc::O_WRONLY,
                    Change::Create(_) => return Err(WorkspaceDenial::UnsupportedRequest),
                    Change::Overwrite(_) | Change::Edit { .. } | Change::Patch(_) => libc::O_RDWR,
                };
                // Opening without O_TRUNC preserves the file until all members
                // and the live host state have been revalidated.
                let file =
                    open_beneath(&parent, name, access | libc::O_NONBLOCK).map_err(path_denial)?;
                if Revision::of(&file)? != revision {
                    return Err(WorkspaceDenial::MissingContainment);
                }
                Some((file, revision))
            } else {
                None
            };
            if existing.is_none()
                && matches!(&request.change, Change::Edit { .. } | Change::Patch(_))
            {
                return Err(WorkspaceDenial::MissingTarget);
            }
            Ok(Self {
                parent_path,
                parent,
                name,
                existing,
                content: Cow::Borrowed(&[]),
            })
        }

        fn prepare(&mut self, change: &'a Change) -> io::Result<()> {
            self.content = match change {
                Change::Replace(content) | Change::Create(content) => {
                    Cow::Borrowed(content.as_bytes())
                }
                Change::Overwrite(content) => {
                    if let Some((file, revision)) = &mut self.existing {
                        if revision.size == content.len() as u64 {
                            let mut previous = vec![0; content.len()];
                            file.read_exact(&mut previous)?;
                            if previous == content.as_bytes() {
                                return Err(io::Error::new(
                                    ErrorKind::InvalidInput,
                                    "The requested overwrite would leave the file unchanged.",
                                ));
                            }
                        }
                    }
                    Cow::Borrowed(content.as_bytes())
                }
                Change::Edit { old, new, all } => {
                    let (file, _) = self.existing.as_mut().ok_or(ErrorKind::NotFound)?;
                    Cow::Owned(edit_content(file, old, new, *all)?)
                }
                Change::Patch(update) => {
                    let (file, _) = self.existing.as_mut().ok_or(ErrorKind::NotFound)?;
                    let mut current = String::new();
                    file.read_to_string(&mut current)?;
                    Cow::Owned(update.apply(&current)?.into_bytes())
                }
            };
            Ok(())
        }

        fn verify(&self, root: &File) -> Result<(), WorkspaceDenial> {
            let parent = open_beneath(root, self.parent_path, DIRECTORY).map_err(path_denial)?;
            let expected = self.existing.as_ref().map(|(_, revision)| *revision);
            if identity(&parent)? != identity(&self.parent)?
                || observe(&parent, self.name)? != expected
            {
                return Err(WorkspaceDenial::MissingContainment);
            }
            Ok(())
        }

        fn apply(self) -> io::Result<()> {
            use std::io::{Seek, SeekFrom};
            let mut file = match self.existing {
                Some((mut file, _)) => {
                    file.seek(SeekFrom::Start(0))?;
                    file
                }
                None => open_at(
                    self.parent.as_raw_fd(),
                    self.name,
                    libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL,
                    0o666,
                    BENEATH | NO_SYMLINKS | NO_XDEV,
                )?,
            };
            file.write_all(&self.content)?;
            file.set_len(self.content.len() as u64)
        }
    }

    fn edit_content(file: &mut File, old: &str, new: &str, all: bool) -> io::Result<Vec<u8>> {
        if old.is_empty() {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "The expected edit text is empty.",
            ));
        }
        let mut current = String::new();
        file.read_to_string(&mut current)?;
        let mut matches = current.match_indices(old);
        if matches.next().is_none() || (!all && matches.next().is_some()) {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "The expected edit text is missing or ambiguous.",
            ));
        }
        Ok(current.replace(old, new).into_bytes())
    }

    pub(crate) fn verify_root(root: &File, path: &Path) -> Result<(), WorkspaceDenial> {
        let named =
            open_at(libc::AT_FDCWD, path, DIRECTORY, 0, NO_SYMLINKS).map_err(path_denial)?;
        if identity(root)? != identity(&named)? {
            return Err(WorkspaceDenial::MissingContainment);
        }
        Ok(())
    }

    fn relative_directory<'a>(root: &Path, cwd: &'a Path) -> Result<&'a Path, WorkspaceDenial> {
        let path = cwd
            .strip_prefix(root)
            .map_err(|_| WorkspaceDenial::InvalidPath(PathError::OutsideWorkspace))?;
        Ok(if path.as_os_str().is_empty() {
            Path::new(".")
        } else {
            path
        })
    }

    fn identity(file: &File) -> Result<(u64, u64), WorkspaceDenial> {
        let metadata = file.metadata().map_err(path_denial)?;
        Ok((metadata.dev(), metadata.ino()))
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    struct Revision {
        device: u64,
        inode: u64,
        size: u64,
        modified: (i64, i64),
        changed: (i64, i64),
    }

    impl Revision {
        fn of(file: &File) -> Result<Self, WorkspaceDenial> {
            let metadata = file.metadata().map_err(path_denial)?;
            if !metadata.is_file() || metadata.nlink() != 1 {
                return Err(WorkspaceDenial::InvalidPath(PathError::UnsafePath));
            }
            Ok(Self {
                device: metadata.dev(),
                inode: metadata.ino(),
                size: metadata.len(),
                modified: (metadata.mtime(), metadata.mtime_nsec()),
                changed: (metadata.ctime(), metadata.ctime_nsec()),
            })
        }
    }

    fn observe(parent: &File, name: &Path) -> Result<Option<Revision>, WorkspaceDenial> {
        match open_beneath(parent, name, libc::O_PATH) {
            Ok(file) => Revision::of(&file).map(Some),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(error) => Err(path_denial(error)),
        }
    }

    fn open_beneath(parent: &File, path: &Path, flags: i32) -> io::Result<File> {
        open_at(
            parent.as_raw_fd(),
            path,
            flags,
            0,
            BENEATH | NO_SYMLINKS | NO_XDEV,
        )
    }

    fn open_at(
        parent: RawFd,
        path: &Path,
        flags: i32,
        mode: u64,
        resolve: u64,
    ) -> io::Result<File> {
        #[repr(C)]
        struct OpenHow {
            flags: u64,
            mode: u64,
            resolve: u64,
        }

        let name = CString::new(path.as_os_str().as_encoded_bytes())?;
        let how = OpenHow {
            flags: (flags | libc::O_CLOEXEC) as u64,
            mode,
            resolve,
        };
        // SAFETY: name and how are valid for the full syscall. The kernel
        // returns a new descriptor on success, which File then owns.
        let fd = unsafe {
            libc::syscall(
                libc::SYS_openat2,
                parent,
                name.as_ptr(),
                &how as *const OpenHow,
                std::mem::size_of::<OpenHow>(),
            )
        };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(unsafe { File::from_raw_fd(fd as RawFd) })
    }

    fn path_denial(error: io::Error) -> WorkspaceDenial {
        match error.raw_os_error() {
            Some(libc::ELOOP | libc::EXDEV | libc::ENOTDIR) => {
                WorkspaceDenial::InvalidPath(PathError::UnsafePath)
            }
            _ => WorkspaceDenial::MissingContainment,
        }
    }
}
