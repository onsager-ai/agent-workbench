//! Fetch and verify public AWB release archives for the Linux upgrade service.

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::Value;
use sha2::{Digest, Sha256, Sha512};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;
use ureq::{http::Response, Agent, Body};
use url::Url;

const GITHUB_API: &str = "https://api.github.com/repos/onsager-ai/agent-workbench";
const GITHUB_DOWNLOAD: &str = "https://github.com/onsager-ai/agent-workbench/releases/download";
const NPM: &str = "https://registry.npmjs.org";
const NPM_NAME: &str = "@onsager/awb";
const METADATA_LIMIT: u64 = 1024 * 1024;
const PLATFORM_LIMIT: u64 = 64 * 1024 * 1024;
const NPM_LIMIT: u64 = 128 * 1024 * 1024;

pub(crate) struct Release {
    pub(crate) version: String,
    pub(crate) commit: String,
    pub(crate) sha256: String,
    pub(crate) platform_archive: PathBuf,
    pub(crate) npm_archive: PathBuf,
}

pub(crate) fn run(stage: bool) -> i32 {
    let result = if stage {
        stage_release()
    } else {
        install::queue_upgrade().map(|()| println!("Stable AWB upgrade queued for maintenance."))
    };
    match result {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("awb: {error}");
            1
        }
    }
}

fn stage_release() -> Result<(), String> {
    let platform = match std::env::consts::ARCH {
        "x86_64" => "linux-x64",
        "aarch64" => "linux-arm64",
        _ => return Err("no stable AWB package for this Linux architecture".into()),
    };
    let dir = tempfile::tempdir_in(install::release_directory()?).map_err(|e| e.to_string())?;
    let release = fetch(dir.path(), platform)?;
    install::publish_stable(
        &release.platform_archive,
        &release.npm_archive,
        &release.version,
        &release.commit,
        &release.sha256,
    )
}

/// The caller owns the fresh, private staging directory and its lifetime.
pub(crate) fn fetch(dir: &Path, platform: &str) -> Result<Release, String> {
    if !matches!(platform, "linux-x64" | "linux-arm64") {
        return Err("unsupported stable release platform".into());
    }

    let platform_name = format!("awb-{platform}.tgz");
    let metadata = agent(20);
    let github = read_json(&metadata, &format!("{GITHUB_API}/releases/latest"))?;
    let (tag, sha256, platform_url) = github_asset(&github, &platform_name)?;
    let platform_digest = sha256_bytes(sha256)?;
    let version = &tag[1..];
    let npm = read_json(&metadata, &format!("{NPM}/@onsager%2fawb/latest"))?;
    let (sha512, npm_url) = npm_asset(&npm, version)?;
    let commit = tag_commit(&metadata, tag)?;

    let downloads = agent(120);
    let platform_archive = dir.join(platform_name);
    let npm_archive = dir.join("awb.tgz");
    let mut response = get(&downloads, &platform_url, "application/octet-stream")?;
    if matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
        let location = response
            .headers()
            .get("location")
            .and_then(|header| header.to_str().ok())
            .ok_or("GitHub asset redirect has no valid location")?;
        let url = github_redirect(location)?;
        response = get(&downloads, url.as_str(), "application/octet-stream")?;
    }
    save_archive::<Sha256>(
        success(response)?,
        &platform_archive,
        PLATFORM_LIMIT,
        &platform_digest,
    )?;
    let npm_result = (|| {
        let response = get(&downloads, &npm_url, "application/octet-stream")?;
        save_archive::<Sha512>(success(response)?, &npm_archive, NPM_LIMIT, &sha512)
    })();
    if let Err(error) = npm_result {
        let _ = fs::remove_file(&platform_archive);
        return Err(error);
    }

    Ok(Release {
        version: version.to_owned(),
        commit,
        sha256: sha256.to_owned(),
        platform_archive,
        npm_archive,
    })
}

fn agent(timeout_secs: u64) -> Agent {
    Agent::config_builder()
        .proxy(None)
        .max_redirects(0)
        .http_status_as_error(false)
        .timeout_connect(Some(Duration::from_secs(10)))
        .timeout_global(Some(Duration::from_secs(timeout_secs)))
        .build()
        .new_agent()
}

fn get(agent: &Agent, url: &str, accept: &str) -> Result<Response<Body>, String> {
    agent
        .get(url)
        .header("accept", accept)
        .header("accept-encoding", "identity")
        .header("user-agent", "agent-workbench/stable-release")
        .call()
        .map_err(|_| "stable release HTTP request failed".into())
}

fn success(response: Response<Body>) -> Result<Body, String> {
    if response.status().as_u16() != 200 {
        return Err(format!(
            "stable release request returned HTTP {}",
            response.status().as_u16()
        ));
    }
    Ok(response.into_body())
}

fn read_json(agent: &Agent, url: &str) -> Result<Value, String> {
    let bytes = success(get(agent, url, "application/json")?)?
        .with_config()
        .limit(METADATA_LIMIT)
        .read_to_vec()
        .map_err(|_| "could not read bounded stable release metadata")?;
    serde_json::from_slice(&bytes).map_err(|_| "invalid stable release metadata JSON".into())
}

fn stable_tag(tag: &str) -> bool {
    let Some(version) = tag.strip_prefix('v') else {
        return false;
    };
    let mut fields = version.split('.');
    let valid_component = |field: &str| {
        !field.is_empty()
            && (field.len() == 1 || !field.starts_with('0'))
            && field.bytes().all(|byte| byte.is_ascii_digit())
            && field.parse::<u64>().is_ok()
    };
    (0..3).all(|_| fields.next().is_some_and(valid_component)) && fields.next().is_none()
}

fn github_asset<'a>(
    release: &'a Value,
    platform_name: &str,
) -> Result<(&'a str, &'a str, String), String> {
    let tag = release["tag_name"]
        .as_str()
        .filter(|tag| stable_tag(tag))
        .ok_or("GitHub release tag is not a stable vX.Y.Z version")?;
    if release["draft"].as_bool() != Some(false) || release["prerelease"].as_bool() != Some(false) {
        return Err("GitHub release is not marked as published and stable".into());
    }
    let assets = release["assets"]
        .as_array()
        .ok_or("missing GitHub assets")?;
    let mut matches = assets
        .iter()
        .filter(|asset| asset["name"].as_str() == Some(platform_name));
    let asset = matches.next().ok_or("GitHub platform asset is missing")?;
    if matches.next().is_some() || asset["state"].as_str() != Some("uploaded") {
        return Err("GitHub platform asset is ambiguous or incomplete".into());
    }
    let digest = asset["digest"]
        .as_str()
        .and_then(|digest| digest.strip_prefix("sha256:"))
        .filter(|digest| canonical_hex(digest, 64))
        .ok_or("GitHub platform asset is missing a valid SHA-256 digest")?;
    let url = format!("{GITHUB_DOWNLOAD}/{tag}/{platform_name}");
    if asset["browser_download_url"].as_str() != Some(url.as_str()) {
        return Err("unexpected GitHub platform asset URL".into());
    }
    Ok((tag, digest, url))
}

fn canonical_hex(text: &str, len: usize) -> bool {
    text.len() == len
        && text
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

fn sha256_bytes(hex: &str) -> Result<[u8; 32], String> {
    let mut bytes = [0; 32];
    for (index, byte) in bytes.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&hex[index * 2..index * 2 + 2], 16)
            .map_err(|_| "invalid GitHub asset SHA-256 digest")?;
    }
    Ok(bytes)
}

fn npm_asset(metadata: &Value, version: &str) -> Result<([u8; 64], String), String> {
    if metadata["name"].as_str() != Some(NPM_NAME) {
        return Err("unexpected npm package name".into());
    }
    if metadata["version"].as_str() != Some(version) {
        return Err("GitHub stable release and npm latest version disagree".into());
    }
    let url = format!("{NPM}/{NPM_NAME}/-/awb-{version}.tgz");
    if metadata["dist"]["tarball"].as_str() != Some(url.as_str()) {
        return Err("unexpected npm tarball URL".into());
    }
    let digest = metadata["dist"]["integrity"]
        .as_str()
        .and_then(|integrity| integrity.strip_prefix("sha512-"))
        .and_then(|encoded| STANDARD.decode(encoded).ok())
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or("npm tarball is missing valid SHA-512 integrity")?;
    Ok((digest, url))
}

fn github_redirect(location: &str) -> Result<Url, String> {
    let url = Url::parse(location).map_err(|_| "invalid GitHub asset redirect URL")?;
    if !location.starts_with("https://release-assets.githubusercontent.com/")
        || url.scheme() != "https"
        || url.host_str() != Some("release-assets.githubusercontent.com")
        || url.fragment().is_some()
    {
        return Err("unexpected GitHub asset redirect URL".into());
    }
    Ok(url)
}

fn tag_commit(agent: &Agent, tag: &str) -> Result<String, String> {
    let reference = format!("refs/tags/{tag}");
    let mut metadata = read_json(agent, &format!("{GITHUB_API}/git/ref/tags/{tag}"))?;
    if metadata["ref"].as_str() != Some(reference.as_str()) {
        return Err("GitHub returned an unexpected tag ref".into());
    }

    // Follow the Git object IDs for annotated tags. A lightweight tag points directly to a commit.
    for depth in 0..=4 {
        let (kind, sha) = git_object(&metadata["object"])?;
        match kind {
            "commit" => return Ok(sha.to_owned()),
            "tag" if depth < 4 => {
                let next = read_json(agent, &format!("{GITHUB_API}/git/tags/{sha}"))?;
                if next["sha"].as_str() != Some(sha) {
                    return Err("GitHub returned an unexpected tag object".into());
                }
                metadata = next;
            }
            "tag" => break,
            _ => return Err("GitHub release tag points to a non-commit object".into()),
        }
    }
    Err("GitHub release tag exceeds the annotated tag depth limit".into())
}

fn git_object(object: &Value) -> Result<(&str, &str), String> {
    let kind = object["type"]
        .as_str()
        .ok_or("missing GitHub object type")?;
    let sha = object["sha"]
        .as_str()
        .filter(|sha| canonical_hex(sha, 40))
        .ok_or("invalid GitHub object SHA")?;
    Ok((kind, sha))
}

fn save_archive<D: Digest>(
    body: Body,
    path: &Path,
    limit: u64,
    expected: &[u8],
) -> Result<(), String> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .map_err(|error| format!("could not create stable release archive: {error}"))?;
    let result = copy_verified::<D>(body.into_reader(), &mut file, limit, expected);
    drop(file);
    if result.is_err() {
        let _ = fs::remove_file(path);
    }
    result
}

fn copy_verified<D: Digest>(
    reader: impl Read,
    mut writer: impl Write,
    limit: u64,
    expected: &[u8],
) -> Result<(), String> {
    let mut reader = reader.take(limit + 1);
    let mut digest = D::new();
    let mut buffer = [0; 32 * 1024];

    loop {
        let count = reader
            .read(&mut buffer)
            .map_err(|_| "could not read stable release archive")?;
        if count == 0 {
            break;
        }
        if reader.limit() == 0 {
            return Err("stable release archive exceeds its byte limit".into());
        }
        let bytes = &buffer[..count];
        digest.update(bytes);
        writer
            .write_all(bytes)
            .map_err(|error| format!("could not write stable release archive: {error}"))?;
    }
    if reader.limit() == limit + 1 {
        return Err("stable release archive is empty".into());
    }
    if &digest.finalize()[..] != expected {
        return Err("stable release archive digest mismatch".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn github() -> Value {
        json!({
            "tag_name": "v1.2.3",
            "draft": false,
            "prerelease": false,
            "assets": [{
                "name": "awb-linux-x64.tgz",
                "state": "uploaded",
                "browser_download_url": format!("{GITHUB_DOWNLOAD}/v1.2.3/awb-linux-x64.tgz"),
                "digest": format!("sha256:{:x}", Sha256::digest(b"archive"))
            }]
        })
    }

    fn npm() -> Value {
        json!({
            "name": NPM_NAME,
            "version": "1.2.3",
            "dist": {
                "tarball": format!("{NPM}/{NPM_NAME}/-/awb-1.2.3.tgz"),
                "integrity": format!("sha512-{}", STANDARD.encode(Sha512::digest(b"archive")))
            }
        })
    }

    #[test]
    fn accepts_stable_github_and_matching_npm_metadata() {
        let release = github();
        let (tag, digest, _) = github_asset(&release, "awb-linux-x64.tgz").unwrap();
        assert_eq!(tag, "v1.2.3");
        assert_eq!(
            sha256_bytes(digest).unwrap()[..],
            Sha256::digest(b"archive")[..]
        );
        let (digest, _) = npm_asset(&npm(), &tag[1..]).unwrap();
        assert_eq!(digest[..], Sha512::digest(b"archive")[..]);
    }

    #[test]
    fn rejects_channel_version_mismatch() {
        assert!(npm_asset(&npm(), "1.2.4")
            .unwrap_err()
            .contains("version disagree"));
    }

    #[test]
    fn rejects_drafts_prereleases_and_noncanonical_tags() {
        for field in ["draft", "prerelease"] {
            let mut release = github();
            release[field] = json!(true);
            assert!(github_asset(&release, "awb-linux-x64.tgz").is_err());
        }
        for tag in [
            "1.2.3",
            "v1.2",
            "v1.2.3.4",
            "v1.02.3",
            "v1.2.3-rc.1",
            "v1.2.3+build",
        ] {
            assert!(!stable_tag(tag), "{tag}");
        }
    }

    #[test]
    fn rejects_invalid_digests_and_ambiguous_or_malformed_metadata() {
        let mut release = github();
        let duplicate = release["assets"][0].clone();
        release["assets"].as_array_mut().unwrap().push(duplicate);
        assert!(github_asset(&release, "awb-linux-x64.tgz").is_err());

        let mut release = github();
        release["assets"][0]["digest"] = json!("sha256:short");
        assert!(github_asset(&release, "awb-linux-x64.tgz").is_err());
        assert!(github_asset(&json!({"tag_name": "v1.2.3"}), "awb-linux-x64.tgz").is_err());
        assert!(git_object(&json!({"type": "commit", "sha": "main"})).is_err());

        let mut package = npm();
        for invalid in ["sha1-AAAA", "sha512-AAAA", "sha512-%%%"] {
            package["dist"]["integrity"] = json!(invalid);
            assert!(npm_asset(&package, "1.2.3").is_err());
        }
    }

    #[test]
    fn restricts_download_urls_and_redirects() {
        let mut release = github();
        release["assets"][0]["browser_download_url"] = json!(
            "http://github.com/onsager-ai/agent-workbench/releases/download/v1.2.3/awb-linux-x64.tgz"
        );
        assert!(github_asset(&release, "awb-linux-x64.tgz").is_err());

        let mut package = npm();
        package["dist"]["tarball"] = json!("https://example.org/awb-1.2.3.tgz");
        assert!(npm_asset(&package, "1.2.3").is_err());
        assert!(
            github_redirect("https://release-assets.githubusercontent.com/asset?sig=ok").is_ok()
        );
        for url in [
            "http://release-assets.githubusercontent.com/asset",
            "https://release-assets.githubusercontent.com.example.org/asset",
            "https://user@release-assets.githubusercontent.com/asset",
            "https://release-assets.githubusercontent.com:8443/asset",
            "//release-assets.githubusercontent.com/asset",
        ] {
            assert!(github_redirect(url).is_err(), "{url}");
        }
    }

    #[test]
    fn rejects_wrong_digests_and_archive_over_limit() {
        let archive = &b"archive"[..];
        let size = archive.len() as u64;
        let mut output = Vec::new();
        copy_verified::<Sha256>(archive, &mut output, size, &Sha256::digest(archive)).unwrap();
        assert_eq!(output, archive);

        assert!(
            copy_verified::<Sha256>(archive, Vec::new(), size, &Sha256::digest(b"wrong"))
                .unwrap_err()
                .contains("digest mismatch")
        );
        assert!(
            copy_verified::<Sha512>(archive, Vec::new(), size, &Sha512::digest(b"wrong"))
                .unwrap_err()
                .contains("digest mismatch")
        );
        assert!(
            copy_verified::<Sha512>(archive, Vec::new(), size - 1, &Sha512::digest(archive))
                .unwrap_err()
                .contains("byte limit")
        );
    }
}
