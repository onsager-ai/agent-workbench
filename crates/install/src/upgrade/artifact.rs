use flate2::read::MultiGzDecoder;
use semver::Version;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};

use super::{digest, hex, journal, Error, Result, SOURCE};

const MAX_EXPANDED: u64 = 256 * 1024 * 1024;
const MAX_ENTRIES: usize = 8192;
pub(super) const PLATFORM_BIN: &str = "bin/awb";
pub(super) const LEGACY_BIN: &str = "bin/awb.mjs";
pub(super) const UNIVERSAL_BIN: &str = "bin/native.mjs";
const UNIVERSAL_EXECUTABLES: [&str; 5] = [
    "bin/native/awb-darwin-arm64",
    "bin/native/awb-darwin-x64",
    "bin/native/awb-linux-arm64",
    "bin/native/awb-linux-x64",
    "bin/native/awb-win32-x64.exe",
];

#[derive(Debug)]
pub(super) struct Content {
    pub bytes: Vec<u8>,
    pub mode: u32,
}

pub(super) type Tree = BTreeMap<PathBuf, Content>;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PackageManifest {
    name: String,
    #[serde(with = "semver_text")]
    version: Version,
    os: Vec<String>,
    cpu: Vec<String>,
    bin: BTreeMap<String, String>,
    files: Vec<String>,
    #[serde(rename = "description")]
    _description: Option<String>,
    #[serde(rename = "license")]
    _license: Option<String>,
    #[serde(rename = "awbRelease")]
    release: Option<Source>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Source {
    source: String,
    public_commit: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ReleaseManifest {
    schema: u32,
    source: String,
    public_commit: String,
    package: String,
    #[serde(with = "semver_text")]
    version: Version,
    platform: String,
    artifact_sha256: String,
}

pub(super) struct Artifact {
    pub sha256: String,
    pub version: Version,
    pub files: Tree,
    pub source_commit: Option<String>,
}

impl Artifact {
    pub fn binary(&self) -> &Content {
        &self.files[Path::new(PLATFORM_BIN)]
    }
}

pub(super) fn platform() -> Result<(&'static str, &'static str)> {
    match std::env::consts::ARCH {
        "x86_64" => Ok(("linux-x64", "x64")),
        "aarch64" => Ok(("linux-arm64", "arm64")),
        _ => Err(Error::message(
            "no supported native operator artifact for this architecture",
        )),
    }
}

pub(super) fn package_name() -> Result<String> {
    Ok(format!("@onsager/awb-{}", platform()?.0))
}

fn good_data_path(path: &Path) -> bool {
    let utf8 = path.to_str().unwrap_or_default();
    let mut parts = utf8.split('/');
    if parts.next() != Some("share") || parts.next() != Some("awb") {
        return false;
    }
    if !matches!(parts.next(), Some("skills" | "resources")) {
        return false;
    }
    if parts.any(|part| {
        part.starts_with('.') || matches!(part, "scripts" | "vendor" | "node_modules" | "target")
    }) {
        return false;
    }
    path.extension()
        .and_then(|suffix| suffix.to_str())
        .is_some_and(|suffix| {
            matches!(
                suffix.to_ascii_lowercase().as_str(),
                "md" | "yaml" | "yml" | "json" | "toml"
            )
        })
}

// The package is read without extraction or package-manager lifecycle execution.
fn unpack(bytes: &[u8]) -> Result<Tree> {
    let mut decoded = MultiGzDecoder::new(bytes).take(MAX_EXPANDED + 1);
    let mut files = BTreeMap::new();
    let mut paths = BTreeMap::new();
    {
        let mut archive = tar::Archive::new(&mut decoded);
        for (index, entry) in archive.entries()?.enumerate() {
            if index >= MAX_ENTRIES {
                return Err(Error::message("native package exceeds the entry limit"));
            }
            let mut entry = entry?;
            let package_path = entry.path()?;
            let entry_type = entry.header().entry_type();
            let name = package_path.to_str().ok_or("package path is not UTF-8")?;
            let name = if entry_type.is_dir() {
                name.strip_suffix('/').unwrap_or(name)
            } else {
                name
            };
            if !journal::relative(Path::new(name)) || name.contains('\\') {
                return Err(Error::path("invalid archive path", &package_path));
            }
            let path = if name == "package" && entry_type.is_dir() {
                PathBuf::new()
            } else {
                PathBuf::from(
                    name.strip_prefix("package/")
                        .ok_or("expected package/ archive root")?,
                )
            };
            if paths.insert(path.clone(), entry_type.is_dir()).is_some() {
                return Err(Error::path("duplicate archive path", &path));
            }
            if entry_type.is_dir() {
                continue;
            }
            if !entry_type.is_file() || entry.size() > journal::MAX_FILE {
                return Err(Error::path("unsupported native package entry", &path));
            }
            let mode = entry.header().mode()?;
            if mode & 0o7000 != 0 || mode & 0o022 != 0 {
                return Err(Error::path("unsafe native package mode", &path));
            }
            let mut data = Vec::new();
            entry.read_to_end(&mut data)?;
            if data.len() as u64 != entry.size() {
                return Err(Error::path("truncated native package entry", &path));
            }
            files.insert(
                path,
                Content {
                    bytes: data,
                    mode: mode & 0o777,
                },
            );
        }
    }
    // Read through the gzip trailer and reject nonzero trailing archive data.
    let mut trailing = [0; 8192];
    loop {
        let count = decoded.read(&mut trailing)?;
        if count == 0 {
            break;
        }
        if trailing[..count].iter().any(|byte| *byte != 0) {
            return Err(Error::message(
                "unexpected data after native package archive",
            ));
        }
    }
    if decoded.limit() == 0 {
        return Err(Error::message(
            "native package exceeds the expanded size limit",
        ));
    }
    for (path, directory) in &paths {
        if path
            .ancestors()
            .skip(1)
            .any(|parent| paths.get(parent) == Some(&false))
            || (*directory
                && !path.as_os_str().is_empty()
                && !files.keys().any(|file| file.starts_with(path)))
        {
            return Err(Error::path("invalid native package directory", path));
        }
    }
    Ok(files)
}

pub(super) fn load(path: &Path, expected: Option<&str>) -> Result<Artifact> {
    let bytes = journal::read_regular(path, journal::MAX_FILE)?;
    let sha256 = digest(&bytes);
    if expected.is_some_and(|expected| expected != sha256) {
        return Err(Error::path("native package SHA-256 does not match", path));
    }
    let files = unpack(&bytes)?;
    native(files, sha256)
}

fn native(files: Tree, sha256: String) -> Result<Artifact> {
    let package = files
        .get(Path::new("package.json"))
        .ok_or("native package has no package.json")?;
    let decoded = crate::registration::checked_json(&package.bytes, "native package manifest")?;
    let manifest: PackageManifest = serde_json::from_value(decoded)?;
    let (target, cpu) = platform()?;
    if manifest.name != package_name()?
        || manifest.os.as_slice() != ["linux"]
        || manifest.cpu.as_slice() != [cpu]
        || manifest.bin.len() != 2
        || ["awb", "agent-workbench"]
            .iter()
            .any(|name| manifest.bin.get(*name).map(String::as_str) != Some(PLATFORM_BIN))
        || manifest.files.as_slice() != ["bin/", "share/"]
        || !manifest.version.build.is_empty()
    {
        return Err(Error::message(
            "archive manifest does not describe the expected native AWB platform package",
        ));
    }
    if manifest
        .release
        .as_ref()
        .is_some_and(|release| release.source != SOURCE || !hex(&release.public_commit, 40))
    {
        return Err(Error::message("invalid native package source revision"));
    }
    let binary = files
        .get(Path::new(PLATFORM_BIN))
        .ok_or("native package has no AWB executable")?;
    check_linux_binary(binary, target)?;
    for (path, content) in &files {
        if path != Path::new(PLATFORM_BIN)
            && (content.mode & 0o111 != 0
                || (path != Path::new("package.json") && !good_data_path(path)))
        {
            return Err(Error::path("unexpected native package file", path));
        }
    }
    for name in super::PUBLIC_SKILLS {
        if !files.contains_key(&Path::new("share/awb/skills").join(name).join("SKILL.md")) {
            return Err(Error::message(format!(
                "native package is missing public skill {name}"
            )));
        }
    }
    Ok(Artifact {
        sha256,
        version: manifest.version,
        files,
        source_commit: manifest.release.map(|release| release.public_commit),
    })
}

fn check_linux_binary(binary: &Content, target: &str) -> Result<()> {
    let machine = if target == "linux-x64" { 62 } else { 183 };
    if binary.mode != 0o755
        || binary.bytes.get(..6) != Some(b"\x7fELF\x02\x01")
        || binary.bytes.get(18..20) != Some([machine, 0].as_slice())
    {
        return Err(Error::message(
            "native package executable has the wrong format, mode or architecture",
        ));
    }
    Ok(())
}

pub(super) fn verify_source(
    artifact: &Artifact,
    public: &str,
    manifest: Option<&Path>,
) -> Result<Option<String>> {
    if let Some(path) = manifest {
        let bytes = journal::read_regular(path, 64 * 1024)?;
        let release: ReleaseManifest = serde_json::from_slice(&bytes)?;
        if release.schema != 1
            || release.source != SOURCE
            || release.public_commit != public
            || release.package != package_name()?
            || release.version != artifact.version
            || release.platform != platform()?.0
            || release.artifact_sha256 != artifact.sha256
        {
            return Err(Error::message(
                "release manifest disagrees with the pinned native upgrade",
            ));
        }
        if artifact
            .source_commit
            .as_deref()
            .is_some_and(|source| source != public)
        {
            return Err(Error::message(
                "release manifest and package source revisions disagree",
            ));
        }
        Ok(Some(digest(&bytes)))
    } else if artifact.source_commit.as_deref() == Some(public) {
        Ok(None)
    } else {
        Err(Error::message("supply the exact release --manifest or use an artifact with matching embedded source metadata"))
    }
}

mod semver_text {
    use semver::Version;
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(version: &Version, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&version.to_string())
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Version, D::Error> {
        let text = String::deserialize(deserializer)?;
        Version::parse(&text).map_err(serde::de::Error::custom)
    }
}

pub(super) struct Previous {
    pub artifact: Artifact,
    pub launcher: &'static str,
}

pub(super) fn universal_executable() -> Result<&'static str> {
    match platform()?.0 {
        "linux-x64" => Ok("bin/native/awb-linux-x64"),
        _ => Ok("bin/native/awb-linux-arm64"),
    }
}

fn check_universal(files: &Tree) -> Result<()> {
    let data = ["package.json", "LICENSE", "README.md", "README.zh-CN.md"];
    if files.len() != data.len() + UNIVERSAL_EXECUTABLES.len() + 1
        || data.iter().any(|name| {
            files
                .get(Path::new(name))
                .is_none_or(|file| file.mode & 0o111 != 0)
        })
        || files
            .get(Path::new(UNIVERSAL_BIN))
            .is_none_or(|file| file.mode != 0o755)
        || UNIVERSAL_EXECUTABLES.iter().any(|name| {
            files.get(Path::new(name)).is_none_or(|file| {
                file.bytes.is_empty() || (!name.ends_with(".exe") && file.mode != 0o755)
            })
        })
    {
        return Err(Error::message(
            "unexpected previous universal AWB package inventory",
        ));
    }
    check_linux_binary(&files[Path::new(universal_executable()?)], platform()?.0)
}

pub(super) fn load_previous(path: &Path) -> Result<Previous> {
    let bytes = journal::read_regular(path, journal::MAX_FILE)?;
    let sha256 = digest(&bytes);
    let files = unpack(&bytes)?;
    let package = files
        .get(Path::new("package.json"))
        .ok_or("previous archive has no package.json")?;
    let manifest: Value =
        crate::registration::checked_json(&package.bytes, "previous package manifest")?;
    if manifest["name"] != "@onsager/awb" {
        return Ok(Previous {
            artifact: native(files, sha256)?,
            launcher: PLATFORM_BIN,
        });
    }
    let version = manifest["version"]
        .as_str()
        .ok_or("previous AWB package has no version")
        .and_then(|text| {
            Version::parse(text).map_err(|_| "invalid previous AWB package version")
        })?;
    let launcher = match manifest["bin"]["awb"].as_str() {
        Some(LEGACY_BIN) => LEGACY_BIN,
        Some(UNIVERSAL_BIN) => UNIVERSAL_BIN,
        _ => return Err(Error::message("unsupported previous AWB launcher")),
    };
    if manifest["bin"]
        .as_object()
        .is_none_or(|bins| bins.len() != 2)
        || manifest["bin"]["agent-workbench"] != launcher
        || !files.contains_key(Path::new(launcher))
        || manifest.get("scripts").is_some_and(|scripts| {
            !scripts
                .as_object()
                .is_some_and(|entries| entries.is_empty())
        })
        || [
            "dependencies",
            "optionalDependencies",
            "bundledDependencies",
            "bundleDependencies",
            "peerDependencies",
        ]
        .iter()
        .any(|key| {
            manifest.get(key).is_some_and(|value| {
                !value.as_object().is_some_and(|map| map.is_empty())
                    && !value.as_array().is_some_and(|list| list.is_empty())
            })
        })
    {
        return Err(Error::message("unsupported previous AWB package manifest"));
    }
    if launcher == UNIVERSAL_BIN {
        check_universal(&files)?;
    }
    Ok(Previous {
        artifact: Artifact {
            sha256,
            version,
            files,
            source_commit: None,
        },
        launcher,
    })
}
