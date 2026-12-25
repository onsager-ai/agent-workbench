//! Private R2 file sharing, ported from the workbench setup share command.

use hmac::{Hmac, Mac};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use time::OffsetDateTime;
use url::Url;
use uuid::Uuid;

const MAX_BYTES: u64 = 50_000_000;
const EXPIRY: u32 = 900;
const META: &str = "x-amz-meta-sha256";
const HELP: &str = "Usage: awb share put <file>\n       awb share get <url|id> [--out <path>]\n\nTransfer up to 50,000,000 bytes through a configured private R2 bucket.\nRequires ~/.config/agent-workbench/share.json with mode 0600 in a directory with mode 0700.";

type HmacSha256 = Hmac<Sha256>;

#[derive(Deserialize)]
struct RawConfig {
    endpoint: String,
    bucket: String,
    #[serde(rename = "accessKeyId")]
    access_key_id: String,
    #[serde(rename = "secretAccessKey")]
    secret_access_key: String,
}

struct Config {
    origin: Url,
    bucket: String,
    access_key_id: String,
    secret_access_key: String,
    file_id: (u64, u64),
}

fn fail(message: impl AsRef<str>) -> i32 {
    eprintln!("awb share: {}", message.as_ref());
    1
}

fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn origin(config: &Config) -> String {
    config.origin.origin().ascii_serialization()
}

fn hmac(key: &[u8], value: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(value);
    mac.finalize().into_bytes().to_vec()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn signature(secret: &str, date: &str, canonical: &str, region: &str) -> String {
    let day = &date[..8];
    let scope = format!("{day}/{region}/s3/aws4_request");
    let message = format!(
        "AWS4-HMAC-SHA256\n{date}\n{scope}\n{}",
        sha256(canonical.as_bytes())
    );
    let k_date = hmac(format!("AWS4{secret}").as_bytes(), day.as_bytes());
    let k_region = hmac(&k_date, region.as_bytes());
    let k_service = hmac(&k_region, b"s3");
    let k_signing = hmac(&k_service, b"aws4_request");
    hex(&hmac(&k_signing, message.as_bytes()))
}

fn timestamp(now: OffsetDateTime) -> String {
    format!(
        "{:04}{:02}{:02}T{:02}{:02}{:02}Z",
        now.year(),
        u8::from(now.month()),
        now.day(),
        now.hour(),
        now.minute(),
        now.second()
    )
}

fn encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.~".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn canonical_get(pathname: &str, query: &str, host: &str) -> String {
    // The host header has a terminating newline before the field separator.
    format!("GET\n{pathname}\n{query}\nhost:{host}\n\nhost\nUNSIGNED-PAYLOAD")
}

fn presign(config: &Config, pathname: &str, date: &str) -> String {
    let credential = format!(
        "{}/{}/auto/s3/aws4_request",
        config.access_key_id,
        &date[..8]
    );
    let query = format!("X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential={}&X-Amz-Date={date}&X-Amz-Expires={EXPIRY}&X-Amz-SignedHeaders=host", encode(&credential));
    let canonical = canonical_get(pathname, &query, config.origin.host_str().unwrap());
    let sig = signature(&config.secret_access_key, date, &canonical, "auto");
    format!("{}{pathname}?{query}&X-Amz-Signature={sig}", origin(config))
}

fn signed_headers(
    config: &Config,
    method: &str,
    pathname: &str,
    payload: &str,
    date: &str,
) -> (String, Vec<(&'static str, String)>) {
    let host = config.origin.host_str().unwrap();
    let mut headers = vec![
        ("host", host.to_owned()),
        ("x-amz-content-sha256", payload.to_owned()),
        ("x-amz-date", date.to_owned()),
    ];
    if method == "PUT" {
        headers.push((META, payload.to_owned()));
    }
    headers.sort_by_key(|(name, _)| *name);
    let names = headers
        .iter()
        .map(|(name, _)| *name)
        .collect::<Vec<_>>()
        .join(";");
    let canonical_headers = headers
        .iter()
        .map(|(name, value)| format!("{name}:{value}\n"))
        .collect::<String>();
    let canonical = format!("{method}\n{pathname}\n\n{canonical_headers}\n{names}\n{payload}");
    let sig = signature(&config.secret_access_key, date, &canonical, "auto");
    let auth = format!("AWS4-HMAC-SHA256 Credential={}/{}/auto/s3/aws4_request, SignedHeaders={names}, Signature={sig}", config.access_key_id, &date[..8]);
    headers.retain(|(name, _)| *name != "host");
    headers.push(("authorization", auth));
    (names, headers)
}

fn config(home: &Path) -> Result<Config, &'static str> {
    let filename = home.join(".config/agent-workbench/share.json");
    let parent = fs::symlink_metadata(filename.parent().unwrap()).map_err(|_| "config")?;
    if !parent.file_type().is_dir() || mode(&parent) != 0o700 || !owned_by_current_user(&parent) {
        return Err("config");
    }
    let mut options = OpenOptions::new();
    options.read(true);
    nofollow(&mut options);
    let file = options.open(&filename).map_err(|_| "config")?;
    let metadata = file.metadata().map_err(|_| "config")?;
    if !metadata.is_file() || mode(&metadata) != 0o600 || !owned_by_current_user(&metadata) {
        return Err("config");
    }
    let raw: RawConfig = serde_json::from_reader(file).map_err(|_| "config")?;
    let endpoint = Url::parse(&raw.endpoint).map_err(|_| "config")?;
    let raw_authority = raw
        .endpoint
        .strip_prefix("https://")
        .and_then(|value| value.split('/').next())
        .unwrap_or("");
    let valid_host = endpoint.host_str().is_some_and(|host| {
        let host = host.strip_suffix(".r2.cloudflarestorage.com").unwrap_or("");
        let (account, suffix) = host.split_once('.').map_or((host, ""), |(a, s)| (a, s));
        account.len() == 32
            && account
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            && (suffix.is_empty() || suffix == "eu" || suffix == "fedramp")
    });
    if endpoint.scheme() != "https"
        || !valid_host
        || raw_authority != endpoint.host_str().unwrap_or("")
        || !endpoint.username().is_empty()
        || endpoint.password().is_some()
        || endpoint.port().is_some()
        || endpoint.path() != "/"
        || endpoint.query().is_some()
        || endpoint.fragment().is_some()
        || !valid_bucket(&raw.bucket)
        || raw.access_key_id.is_empty()
        || !raw.access_key_id.bytes().all(|b| b.is_ascii_alphanumeric())
        || raw.secret_access_key.trim().is_empty()
    {
        return Err("config");
    }
    #[cfg(unix)]
    return Ok(Config {
        origin: endpoint,
        bucket: raw.bucket,
        access_key_id: raw.access_key_id,
        secret_access_key: raw.secret_access_key,
        file_id: (metadata.dev(), metadata.ino()),
    });
    #[cfg(not(unix))]
    Err("share requires POSIX file permissions")
}

fn valid_bucket(bucket: &str) -> bool {
    let bytes = bucket.as_bytes();
    (bytes.len() >= 3
        && bytes.len() <= 63
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && (bytes[bytes.len() - 1].is_ascii_lowercase() || bytes[bytes.len() - 1].is_ascii_digit())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-'))
}

#[cfg(unix)]
fn mode(metadata: &fs::Metadata) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    metadata.permissions().mode() & 0o7777
}
#[cfg(not(unix))]
fn mode(_: &fs::Metadata) -> u32 {
    0
}

#[cfg(unix)]
fn owned_by_current_user(metadata: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    metadata.uid() == unsafe { libc::geteuid() }
}
#[cfg(not(unix))]
fn owned_by_current_user(_: &fs::Metadata) -> bool {
    false
}

#[cfg(unix)]
fn nofollow(options: &mut OpenOptions) {
    use std::os::unix::fs::OpenOptionsExt;
    options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
}
#[cfg(not(unix))]
fn nofollow(_: &mut OpenOptions) {}

fn read_config(home: &Path) -> Result<Config, &'static str> {
    config(home).map_err(|_| "expected a valid ~/.config/agent-workbench/share.json with mode 0600 in a directory with mode 0700, both owned by the current user")
}

fn is_id(value: &str) -> bool {
    let b = value.as_bytes();
    b.len() == 36
        && [8, 13, 18, 23].iter().all(|i| b[*i] == b'-')
        && b.iter().enumerate().all(|(i, c)| {
            [8, 13, 18, 23].contains(&i) || c.is_ascii_hexdigit() && !c.is_ascii_uppercase()
        })
        && b[14] == b'4'
        && matches!(b[19], b'8' | b'9' | b'a' | b'b')
}

fn download_url(config: &Config, source: &str) -> Result<(String, String, String), &'static str> {
    let prefix = format!("/{}/", config.bucket);
    if is_id(source) {
        return Ok((
            source.to_owned(),
            format!("{}{prefix}{source}", origin(config)),
            format!("{prefix}{source}"),
        ));
    }
    let base = format!("{}{prefix}", origin(config));
    if source.starts_with(&base) && !source.bytes().any(|b| b.is_ascii_whitespace() || b == b'#') {
        let (path, query) = source.split_once('?').ok_or("bad")?;
        let id = path.strip_prefix(&base).ok_or("bad")?;
        if !is_id(id) {
            return Err("bad");
        }
        let pairs = query.split('&').collect::<Vec<_>>();
        if pairs.len() != 6 {
            return Err("bad");
        }
        let mut fields = std::collections::BTreeMap::new();
        for pair in pairs {
            let (k, v) = pair.split_once('=').ok_or("bad")?;
            if fields.insert(k, v).is_some() {
                return Err("bad");
            }
        }
        let date = fields.get("X-Amz-Date").ok_or("bad")?;
        let expires_text = fields.get("X-Amz-Expires").ok_or("bad")?;
        let expires = expires_text.parse::<u32>().map_err(|_| "bad")?;
        let credential = fields
            .get("X-Amz-Credential")
            .ok_or("bad")?
            .replace("%2F", "/")
            .replace("%2f", "/");
        if fields.get("X-Amz-Algorithm") != Some(&"AWS4-HMAC-SHA256")
            || fields.get("X-Amz-SignedHeaders") != Some(&"host")
            || date.len() != 16
            || date.as_bytes().get(8) != Some(&b'T')
            || !date.ends_with('Z')
            || !date[..8].bytes().all(|b| b.is_ascii_digit())
            || !date[9..15].bytes().all(|b| b.is_ascii_digit())
            || expires_text.is_empty()
            || expires_text.len() > 6
            || expires_text.starts_with('0')
            || expires == 0
            || expires > 604800
            || !credential.split_once('/').is_some_and(|(key, scope)| {
                !key.is_empty() && scope == format!("{}/auto/s3/aws4_request", &date[..8])
            })
            || fields
                .get("X-Amz-Signature")
                .is_none_or(|s| s.len() != 64 || !s.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return Err("bad");
        }
        return Ok((id.to_owned(), source.to_owned(), format!("{prefix}{id}")));
    }
    Err("bad")
}

fn download_root(home: &Path, allow_missing: bool) -> Result<PathBuf, &'static str> {
    let mut path = fs::canonicalize(home).map_err(|_| "root")?;
    if !fs::symlink_metadata(&path).map_err(|_| "root")?.is_dir() {
        return Err("root");
    }
    for part in [".local", "share", "agent-workbench", "share"] {
        path.push(part);
        match fs::symlink_metadata(&path) {
            Ok(meta) if meta.file_type().is_dir() => (),
            Err(_) if allow_missing => (),
            _ => return Err("root"),
        }
    }
    Ok(path)
}

fn trusted_roots(home: &Path) -> Vec<PathBuf> {
    let workspace = env::current_dir().unwrap_or_default();
    let config_root = env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".config"));
    let state_root = env::var_os("AGENT_WORKBENCH_STATE_HOME")
        .or_else(|| env::var_os("XDG_STATE_HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local/state"));
    let mut roots = vec![
        home.join(".agents"),
        home.join(".ssh"),
        home.join(".aws"),
        home.join(".config/agent-workbench"),
        config_root.join("agent-workbench"),
        home.join(".local/state/agent-workbench"),
        state_root.join("agent-workbench"),
        env::var_os("CODEX_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".codex")),
        env::var_os("CLAUDE_CONFIG_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".claude")),
        env::var_os("T3CODE_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".t3"))
            .join("userdata"),
        home.join(".awb/config.yml"),
    ];
    if let Some(dir) = env::var_os("AWB_HOME")
        .map(PathBuf::from)
        .filter(|dir| dir.is_absolute())
    {
        roots.push(dir.join("config.yml"));
    }
    roots.extend(
        hooks::WORKSPACE_CONFIG
            .iter()
            .map(|name| workspace.join(name)),
    );
    roots.extend(hooks::decision_credentials(home));
    roots
}

fn under(path: &Path, root: &Path) -> bool {
    path == root || path.starts_with(root)
}

fn save_download(
    filename: &Path,
    content: &[u8],
    home: &Path,
    explicit: bool,
) -> Result<(), &'static str> {
    let parent = filename
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let parent = fs::canonicalize(parent).map_err(|_| "save")?;
    let target = parent.join(filename.file_name().ok_or("save")?);
    if explicit {
        for root in trusted_roots(home) {
            let canonical = fs::canonicalize(&root).unwrap_or_else(|_| {
                let parent = root.parent().unwrap_or(Path::new("."));
                fs::canonicalize(parent)
                    .unwrap_or_else(|_| parent.to_path_buf())
                    .join(root.file_name().unwrap_or_default())
            });
            if under(filename, &root) || under(&target, &canonical) {
                return Err("download destination is trusted configuration or state");
            }
        }
    }
    let tempdir = tempfile::Builder::new()
        .prefix(".awb-share-")
        .tempdir_in(&parent)
        .map_err(|_| "save")?;
    let temp = tempdir.path().join("download");
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(|_| "save")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|_| "save")?;
    }
    file.write_all(content).map_err(|_| "save")?;
    file.sync_all().map_err(|_| "save")?;
    fs::hard_link(temp, target).map_err(|_| "save")?;
    Ok(())
}

fn read_upload(filename: &Path, home: &Path, config: &Config) -> Result<Vec<u8>, &'static str> {
    let resolved = filename
        .canonicalize()
        .map_err(|_| "upload source must be a readable regular file and cannot be a symlink")?;
    let mut options = OpenOptions::new();
    options.read(true);
    nofollow(&mut options);
    let mut file = options
        .open(filename)
        .map_err(|_| "upload source must be a readable regular file and cannot be a symlink")?;
    let meta = file
        .metadata()
        .map_err(|_| "upload source must be a readable regular file and cannot be a symlink")?;
    if !meta.is_file() {
        return Err("upload source must be a readable regular file and cannot be a symlink");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if (meta.dev(), meta.ino()) == config.file_id {
            return Err("upload source is a credential file");
        }
    }
    for candidate in [
        env::var_os("CODEX_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".codex"))
            .join("auth.json"),
        env::var_os("CLAUDE_CONFIG_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".claude"))
            .join(".credentials.json"),
        env::var_os("GH_CONFIG_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config/gh"))
            .join("hosts.yml"),
        home.join(".aws/credentials"),
    ]
    .into_iter()
    .chain(hooks::decision_credentials(home))
    {
        if let Ok(m) = fs::metadata(candidate) {
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if (meta.dev(), meta.ino()) == (m.dev(), m.ino()) {
                    return Err("upload source is a credential file");
                }
            }
        }
    }
    let ssh = home.join(".ssh");
    if resolved.starts_with(&ssh)
        || fs::canonicalize(&ssh).is_ok_and(|root| resolved.starts_with(root))
    {
        return Err("upload source is a credential file");
    }
    if meta.len() > MAX_BYTES {
        return Err("file exceeds the 50,000,000-byte limit");
    }
    let mut data = Vec::with_capacity(meta.len() as usize);
    file.take(MAX_BYTES + 1)
        .read_to_end(&mut data)
        .map_err(|_| "upload source must be a readable regular file and cannot be a symlink")?;
    if data.len() as u64 > MAX_BYTES {
        return Err("file exceeds the 50,000,000-byte limit");
    }
    Ok(data)
}

fn request(
    method: &str,
    url: &str,
    headers: &[(&'static str, String)],
    body: Option<&[u8]>,
) -> Result<ureq::http::Response<ureq::Body>, String> {
    let agent = ureq::Agent::config_builder()
        .max_redirects(0)
        .http_status_as_error(false)
        .build()
        .new_agent();
    let mut req = ureq::http::Request::builder().method(method).uri(url);
    for (name, value) in headers {
        req = req.header(*name, value.as_str());
    }
    let response = match body {
        Some(bytes) => agent.run(req.body(bytes).map_err(|_| "invalid upload request")?),
        None => agent.run(req.body(()).map_err(|_| "invalid download request")?),
    }
    .map_err(|_| "R2 request failed".to_owned())?;
    if response.status().as_u16() != 200 {
        return Err(format!(
            "R2 rejected the request (HTTP {})",
            response.status().as_u16()
        ));
    }
    Ok(response)
}

/// Run `share` arguments; `args[0]` is the command name. An optional `--home PATH`
/// pair is consumed here so the caller can keep global option parsing simple.
pub fn run(args: &[String]) -> i32 {
    let mut args = args.to_vec();
    let home_override = args.windows(2).position(|w| w[0] == "--home").map(|i| {
        let home = PathBuf::from(&args[i + 1]);
        args.drain(i..=i + 1);
        home
    });
    if args.first().is_some_and(|a| a == "share") {
        args.remove(0);
    }
    let home = home_override
        .or_else(|| env::var_os("HOME").map(PathBuf::from))
        .unwrap_or_default();
    if args.is_empty()
        || args == ["help"]
        || args == ["--help"]
        || args == ["-h"]
        || args.len() == 2
            && matches!(args[0].as_str(), "put" | "get")
            && matches!(args[1].as_str(), "--help" | "-h")
    {
        println!("{HELP}");
        return 0;
    }
    let (op, source, output) = match args.as_slice() {
        [op, src] if op == "put" || op == "get" => (op.as_str(), src.as_str(), None),
        [op, src, flag, dest] if op == "get" && flag == "--out" => {
            (op.as_str(), src.as_str(), Some(dest.as_str()))
        }
        _ => {
            eprintln!("{HELP}");
            return 2;
        }
    };
    if !cfg!(unix) {
        return fail("share requires POSIX file permissions");
    }
    if !home.is_absolute() {
        return fail("an absolute home path is required");
    }
    let config = match read_config(&home) {
        Ok(c) => c,
        Err(e) => return fail(e),
    };
    let now = OffsetDateTime::now_utc();
    let date = timestamp(now);
    if op == "put" {
        let body = match read_upload(Path::new(source), &home, &config) {
            Ok(v) => v,
            Err(e) => return fail(e),
        };
        let digest = sha256(&body);
        let id = Uuid::new_v4().to_string();
        let path = format!("/{}/{id}", config.bucket);
        let (_, headers) = signed_headers(&config, "PUT", &path, &digest, &date);
        match request(
            "PUT",
            &format!("{}{path}", origin(&config)),
            &headers,
            Some(&body),
        ) {
            Ok(_) => (),
            Err(e) => return fail(e),
        }
        println!(
            "{}",
            serde_json::json!({"id":id,"url":presign(&config,&path,&date),"sha256":digest,"size":body.len()})
        );
    } else {
        let (id, url, path) = match download_url(&config, source) {
            Ok(v) => v,
            Err(_) => {
                return fail(
                    "expected a share ID or a presigned GET URL for the configured R2 bucket",
                )
            }
        };
        let root = if output.is_none() {
            match download_root(&home,true) { Ok(p)=>Some(p), Err(_)=>return fail("expected a share directory under ~/.local/share/agent-workbench/ without symlinks") }
        } else {
            None
        };
        let filename = root
            .as_ref()
            .map(|p| p.join(&id))
            .or_else(|| {
                output.map(|p| {
                    let path = PathBuf::from(p);
                    if path.is_absolute() {
                        path
                    } else {
                        env::current_dir().unwrap_or_default().join(path)
                    }
                })
            })
            .unwrap();
        let headers = if url != source {
            signed_headers(&config, "GET", &path, &sha256(&[]), &date).1
        } else {
            Vec::new()
        };
        let response = match request("GET", &url, &headers, None) {
            Ok(r) => r,
            Err(e) => return fail(e),
        };
        let expected = response
            .headers()
            .get(META)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        if expected.len() != 64 || !expected.bytes().all(|b| b.is_ascii_hexdigit()) {
            return fail("R2 response is missing valid SHA-256 metadata or exceeds the 50,000,000-byte limit");
        }
        let length = response
            .headers()
            .get("content-length")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<u64>().ok());
        if length.is_some_and(|n| n > MAX_BYTES) {
            return fail("R2 response is missing valid SHA-256 metadata or exceeds the 50,000,000-byte limit");
        }
        let body = match response
            .into_body()
            .with_config()
            .limit(MAX_BYTES)
            .read_to_vec()
        {
            Ok(bytes) => bytes,
            Err(ureq::Error::BodyExceedsLimit(_)) => {
                return fail("file exceeds the 50,000,000-byte limit")
            }
            Err(_) => return fail("R2 transfer failed"),
        };
        let digest = sha256(&body);
        if digest != expected {
            return fail("download SHA-256 does not match R2 object metadata");
        }
        if let Some(root) = root {
            if fs::create_dir_all(&root).is_err() {
                return fail("expected a share directory under ~/.local/share/agent-workbench/ without symlinks");
            }
            if download_root(&home, false).is_err() {
                return fail("expected a share directory under ~/.local/share/agent-workbench/ without symlinks");
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&root, fs::Permissions::from_mode(0o700));
            }
        }
        if let Err(e) = save_download(&filename, &body, &home, output.is_some()) {
            return fail(match e {
                "download destination is trusted configuration or state" => e,
                _ => "could not create download at an unoccupied path in an existing directory",
            });
        }
        println!(
            "{}",
            serde_json::json!({"id":id,"path":filename,"sha256":digest,"size":body.len()})
        );
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn fixture_config(home: &Path, endpoint: &str) {
        use std::os::unix::fs::PermissionsExt;
        let directory = home.join(".config/agent-workbench");
        fs::create_dir_all(&directory).unwrap();
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
        fs::write(directory.join("share.json"), format!("{{\"endpoint\":\"{endpoint}\",\"bucket\":\"private-shares\",\"accessKeyId\":\"FAKEACCESS\",\"secretAccessKey\":\"fakeSecretForTests\"}}" )).unwrap();
        fs::set_permissions(
            directory.join("share.json"),
            fs::Permissions::from_mode(0o600),
        )
        .unwrap();
    }

    #[test]
    fn upload_signature_separates_header_block_from_signed_names() {
        let config = Config {
            origin: Url::parse("https://example.test").unwrap(),
            bucket: "test".into(),
            access_key_id: "fixture".into(),
            secret_access_key: "fixture".into(),
            file_id: (0, 0),
        };
        let date = "20261203T010203Z";
        let digest = sha256(b"example");
        let (names, headers) = signed_headers(&config, "PUT", "/test/object", &digest, date);
        assert_eq!(
            names,
            "host;x-amz-content-sha256;x-amz-date;x-amz-meta-sha256"
        );
        let canonical = [
            "PUT",
            "/test/object",
            "",
            "host:example.test",
            &format!("x-amz-content-sha256:{digest}"),
            &format!("x-amz-date:{date}"),
            &format!("x-amz-meta-sha256:{digest}"),
            "",
            &names,
            &digest,
        ]
        .join("\n");
        let expected = signature(&config.secret_access_key, date, &canonical, "auto");
        let (_, auth) = headers
            .iter()
            .find(|(name, _)| *name == "authorization")
            .unwrap();
        assert!(auth.ends_with(&format!("Signature={expected}")));
    }

    #[test]
    fn published_sigv4_presign_vector() {
        let config = Config {
            origin: Url::parse("https://examplebucket.s3.amazonaws.com").unwrap(),
            bucket: String::new(),
            access_key_id: "AKIAIOSFODNN7EXAMPLE".into(),
            secret_access_key: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY".into(),
            file_id: (0, 0),
        };
        let credential = format!(
            "{}/20130524/us-east-1/s3/aws4_request",
            config.access_key_id
        );
        let query = format!("X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential={}&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host", encode(&credential));
        let canonical = canonical_get("/test.txt", &query, config.origin.host_str().unwrap());
        assert_eq!(
            signature(
                &config.secret_access_key,
                "20130524T000000Z",
                &canonical,
                "us-east-1"
            ),
            "aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404"
        );
    }

    #[test]
    fn timestamp_uses_compact_sigv4_form() {
        let date = OffsetDateTime::from_unix_timestamp(1_798_160_523).unwrap();
        assert_eq!(timestamp(date), "20261225T010203Z");
    }

    #[test]
    fn id_and_bucket_validation_are_exact() {
        assert!(is_id("123e4567-e89b-42d3-a456-426614174000"));
        for bad in [
            "123e4567-e89b-12d3-a456-426614174000",
            "123e4567-e89b-42d3-c456-426614174000",
            "../x",
        ] {
            assert!(!is_id(bad));
        }
        assert!(valid_bucket("private-shares"));
        for bad in ["ab", "-private", "private-", "private_shares", "UPPER"] {
            assert!(!valid_bucket(bad));
        }
    }

    #[cfg(unix)]
    #[test]
    fn config_and_upload_fixtures_enforce_private_ownership_and_credentials() {
        let home = tempfile::tempdir().unwrap();
        let endpoint = "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com";
        fixture_config(home.path(), endpoint);
        let config = read_config(home.path()).unwrap();
        let filename = home.path().join(".config/agent-workbench/share.json");
        let alias = home.path().join("credential-alias");
        fs::hard_link(&filename, &alias).unwrap();
        assert_eq!(
            read_upload(&alias, home.path(), &config),
            Err("upload source is a credential file")
        );
        let root = home.path().canonicalize().unwrap();
        let dir = root.join(".awb");
        fs::create_dir(&dir).unwrap();
        fs::write(
            dir.join("config.yml"),
            "version: 3\ndecide: {api_key_file: custom.key}\n",
        )
        .unwrap();
        for name in [
            ".awb/decide.key",
            ".awb/custom.key",
            ".config/agent-workbench/decide.json",
        ] {
            let path = root.join(name);
            fs::write(&path, "fixture").unwrap();
            let alias = root.join(format!(
                "alias-{}",
                path.file_name().unwrap().to_string_lossy()
            ));
            fs::hard_link(&path, &alias).unwrap();
            assert_eq!(
                read_upload(&alias, &root, &config),
                Err("upload source is a credential file")
            );
        }
        fixture_config(home.path(), "https://example.org");
        assert!(read_config(home.path()).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn atomic_save_refuses_overwrite_and_preserves_private_mode() {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().unwrap();
        let destination = home.path().join("download");
        save_download(&destination, b"fixture", home.path(), false).unwrap();
        assert_eq!(fs::read(&destination).unwrap(), b"fixture");
        assert_eq!(
            fs::metadata(&destination).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(save_download(&destination, b"overwrite", home.path(), false).is_err());
        assert_eq!(fs::read(destination).unwrap(), b"fixture");
    }

    #[test]
    fn id_downloads_bind_to_configured_bucket_and_url_validation_is_strict() {
        let config = Config {
            origin: Url::parse("https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com")
                .unwrap(),
            bucket: "private-shares".into(),
            access_key_id: "FAKEACCESS".into(),
            secret_access_key: "fakeSecretForTests".into(),
            file_id: (0, 0),
        };
        let id = "123e4567-e89b-42d3-a456-426614174000";
        assert_eq!(
            download_url(&config, id).unwrap().1,
            format!("{}/{}/{id}", origin(&config), config.bucket)
        );
        for bad in ["not-an-id", "https://example.org/private-shares/123e4567-e89b-42d3-a456-426614174000", "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/private-shares/../123e4567-e89b-42d3-a456-426614174000"] {
            assert!(download_url(&config, bad).is_err());
        }
    }
}
