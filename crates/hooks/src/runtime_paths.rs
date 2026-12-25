use serde::Deserialize;
use serde_json::Value;
use std::{
    env, fs,
    io::Read,
    path::{Component, Path, PathBuf},
};

const INSTALL_STATE: &str = ".local/state/agent-workbench/rust-install.json";
// Match the installer's limit for installation state.
const STATE_LIMIT: u64 = 16 * 1024 * 1024;
const PLATFORM_PACKAGES: &[&str] = &[
    "awb-darwin-arm64",
    "awb-darwin-x64",
    "awb-linux-arm64",
    "awb-linux-x64",
    "awb-win32-x64",
];
const BUNDLED_BINARIES: &[&str] = &[
    "awb-darwin-arm64",
    "awb-darwin-x64",
    "awb-linux-arm64",
    "awb-linux-x64",
    "awb-win32-x64.exe",
];
const SELECTOR: &str = "bin/native.mjs";

pub(super) fn protected(home: Option<&Path>) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    let active = env::current_exe().ok();
    if let Some(executable) = &active {
        add_executable(&mut paths, executable);
    }
    if let Some(home) = home.filter(|home| home.is_absolute()) {
        let aliases: &[&str] = if cfg!(windows) {
            &["awb.exe", "awb.cmd", "agent-workbench.cmd"]
        } else {
            &["awb", "agent-workbench"]
        };
        paths.extend(
            aliases
                .iter()
                .map(|name| home.join(".local/bin").join(name)),
        );
        if let Some(executable) = registered(home).filter(|path| Some(path) != active.as_ref()) {
            add_executable(&mut paths, &executable);
        }
    }
    paths
}

fn add_executable(paths: &mut Vec<PathBuf>, executable: &Path) {
    paths.push(executable.to_owned());
    if let Some(actual) = super::resolve_links(executable).filter(|path| path != executable) {
        add_package(paths, &actual);
    }
    add_package(paths, executable);
}

fn add_package(paths: &mut Vec<PathBuf>, executable: &Path) {
    let Some((root, universal)) = npm_package(executable) else {
        return;
    };
    paths.push(root.join("package.json"));
    if universal {
        paths.push(root.join(SELECTOR));
        paths.extend(
            BUNDLED_BINARIES
                .iter()
                .map(|name| root.join("bin/native").join(name)),
        );
    }
}

fn npm_package(executable: &Path) -> Option<(&Path, bool)> {
    let key = path_key(executable);
    let name = key.file_name()?.to_str()?;
    let parent = executable.parent()?;
    let (bin, universal) = if BUNDLED_BINARIES.contains(&name) && key.parent()?.ends_with("native")
    {
        (parent.parent()?, true)
    } else if matches!(name, "awb" | "awb.exe") {
        (parent, false)
    } else {
        return None;
    };
    if !path_key(bin).ends_with("bin") {
        return None;
    }
    let root = bin.parent()?;
    let matches_name = |name: &str| {
        if universal {
            name == "awb"
        } else {
            PLATFORM_PACKAGES.contains(&name)
        }
    };
    // The installed npm layout identifies the package even if the manifest
    // or selector has already been changed or removed.
    let root_key = path_key(root);
    if root_key
        .parent()
        .is_some_and(|scope| scope.ends_with("node_modules/@onsager"))
        && root_key.file_name()?.to_str().is_some_and(matches_name)
    {
        return Some((root, universal));
    }
    // A registered executable may also come from a symlink to a package
    // outside node_modules. Confirm the package identity in that layout.
    let manifest = root.join("package.json");
    if !fs::symlink_metadata(&manifest).ok()?.is_file() {
        return None;
    }
    let bytes = super::audit::metadata_prefix(&manifest, STATE_LIMIT + 1).ok()?;
    if bytes.len() as u64 > STATE_LIMIT {
        return None;
    }
    let manifest: Value = serde_json::from_slice(&bytes).ok()?;
    let package = manifest["name"].as_str()?.strip_prefix("@onsager/")?;
    let entry = if universal {
        SELECTOR.to_owned()
    } else {
        format!("bin/{name}")
    };
    (matches_name(package)
        && manifest["bin"]["awb"] == entry
        && manifest["bin"]["agent-workbench"] == entry)
        .then_some((root, universal))
}

#[derive(Deserialize)]
struct Registration {
    schema: u32,
    release: String,
    executable: PathBuf,
    executable_hash: String,
}

fn registered(home: &Path) -> Option<PathBuf> {
    let mut path = fs::canonicalize(home).ok()?;
    let relative = Path::new(INSTALL_STATE);
    for directory in relative.parent()?.components() {
        if !owned(&fs::symlink_metadata(&path).ok()?, true) {
            return None;
        }
        path.push(directory.as_os_str());
    }
    if !owned(&fs::symlink_metadata(&path).ok()?, true) {
        return None;
    }
    path.push(relative.file_name()?);
    if !owned(&fs::symlink_metadata(&path).ok()?, false) {
        return None;
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let file = options.open(path).ok()?;
    let metadata = file.metadata().ok()?;
    if !owned(&metadata, false) || metadata.len() > STATE_LIMIT {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(STATE_LIMIT + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > STATE_LIMIT {
        return None;
    }
    let state: Registration = serde_json::from_slice(&bytes).ok()?;
    (state.schema == 2
        && !state.release.is_empty()
        && state.executable.is_absolute()
        && !state
            .executable
            .components()
            .any(|part| part == Component::ParentDir)
        && state.executable_hash.len() == 64
        && state
            .executable_hash
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)))
    .then_some(state.executable)
}

fn owned(metadata: &fs::Metadata, directory: bool) -> bool {
    if !(if directory {
        metadata.is_dir()
    } else {
        metadata.is_file()
    }) {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: getuid takes no arguments and accesses no Rust memory.
        metadata.uid() == unsafe { libc::getuid() } && metadata.mode() & 0o022 == 0
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // The installer relies on filesystem permissions on Windows.
        metadata.file_attributes() & 0x400 == 0 // FILE_ATTRIBUTE_REPARSE_POINT
    }
    #[cfg(not(any(unix, windows)))]
    true
}

pub(super) fn path_key(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        // current_exe and the installer can use verbatim paths while tools
        // address the same file with a DOS drive or UNC path.
        use std::path::Prefix;
        let path_text = path.to_string_lossy().to_lowercase();
        if let Some(Component::Prefix(prefix)) = path.components().next() {
            match prefix.kind() {
                Prefix::VerbatimDisk(_) => return PathBuf::from(&path_text[4..]),
                Prefix::VerbatimUNC(_, _) => {
                    return PathBuf::from(format!(r"\\{}", &path_text[8..]));
                }
                _ => {}
            }
        }
        PathBuf::from(path_text)
    }
    #[cfg(target_os = "macos")]
    {
        PathBuf::from(path.to_string_lossy().to_lowercase())
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    path.to_path_buf()
}

#[cfg(test)]
mod tests;
