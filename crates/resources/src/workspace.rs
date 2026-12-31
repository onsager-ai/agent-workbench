//! Filesystem observations for a checkout supplied by a trusted task binding.
use super::{workspace_matches, Identity, Resource};
use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

pub use super::protected::WORKSPACE_CONFIG;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathError {
    OutsideWorkspace,
    UnsafePath,
    Unavailable,
}

/// Preflight observations only. The caller must enforce these same identities
/// and path restrictions at the point of effect.
pub struct Workspace<'a> {
    root: &'a Path,
    cwd: &'a Path,
}

pub struct FileTarget {
    pub file: Resource,
    pub exists: bool,
    pub missing_parents: Vec<Resource>,
}

impl<'a> Workspace<'a> {
    pub fn open(root: &'a Path, cwd: &'a Path) -> Result<Self, PathError> {
        if !cfg!(unix) {
            return Err(PathError::Unavailable);
        }
        if !root.is_absolute() || !cwd.starts_with(root) {
            return Err(PathError::OutsideWorkspace);
        }
        if root.as_os_str() != cwd.as_os_str() && !safe_workspace_path(root, cwd) {
            return Err(PathError::UnsafePath);
        }
        for path in [root, cwd] {
            let actual = fs::canonicalize(path).map_err(|_| PathError::Unavailable)?;
            if actual.as_os_str() != path.as_os_str()
                || !fs::metadata(path).is_ok_and(|data| data.is_dir())
            {
                return Err(PathError::UnsafePath);
            }
        }
        Ok(Self { root, cwd })
    }

    pub fn file(&self, raw: &str) -> Result<FileTarget, PathError> {
        if raw.trim().is_empty() {
            return Err(PathError::UnsafePath);
        }
        let path = self.cwd.join(raw);
        let relative = path
            .strip_prefix(self.root)
            .map_err(|_| PathError::OutsideWorkspace)?;
        if !safe_workspace_path(self.root, &path) {
            return Err(PathError::UnsafePath);
        }

        let mut missing_parents = Vec::new();
        let mut current = self.root.to_path_buf();
        let mut parts = relative.components().peekable();
        let mut exists = true;
        while let Some(part) = parts.next() {
            current.push(part.as_os_str());
            let leaf = parts.peek().is_none();
            if exists {
                match fs::symlink_metadata(&current) {
                    Ok(data) => {
                        let expected_type = if leaf {
                            single_regular_file(&data)
                        } else {
                            data.is_dir()
                        };
                        if !expected_type {
                            return Err(PathError::UnsafePath);
                        }
                        let actual =
                            fs::canonicalize(&current).map_err(|_| PathError::Unavailable)?;
                        if actual.as_os_str() != current.as_os_str() {
                            return Err(PathError::UnsafePath);
                        }
                    }
                    Err(error) if error.kind() == ErrorKind::NotFound => exists = false,
                    Err(_) => return Err(PathError::Unavailable),
                }
            }
            if !exists && !leaf {
                missing_parents.push(self.resource("filesystem.directory", current.clone()));
            }
        }
        Ok(FileTarget {
            file: self.resource("filesystem.file", path),
            exists,
            missing_parents,
        })
    }

    fn resource(&self, type_name: &str, path: PathBuf) -> Resource {
        Resource {
            type_name: type_name.into(),
            identity: Identity::Workspace {
                root: self.root.into(),
                path,
            },
        }
    }
}

fn safe_workspace_path(root: &Path, path: &Path) -> bool {
    workspace_matches(root, path, "**") && !super::protected::workspace_metadata(root, path)
}

#[cfg(unix)]
fn single_regular_file(data: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    data.is_file() && data.nlink() == 1
}

#[cfg(not(unix))]
fn single_regular_file(_: &fs::Metadata) -> bool {
    false
}
