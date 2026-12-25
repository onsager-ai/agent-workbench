//! Read local exception status without creating or consuming claim slots.
use super::*;
use serde_yaml::Value as Yaml;
use time::{format_description::well_known::Rfc3339, Duration};

const LIMIT: u64 = 10 * 1024 * 1024;
const REQUIRED: [&str; 6] = ["id", "rule", "host", "approval", "uses", "expires_at"];
const STATES: [&str; 5] = [
    "invalid",
    "expired",
    "scope-mismatched",
    "exhausted",
    "active",
];

fn read_config(path: &Path) -> Result<Option<Vec<u8>>> {
    let before = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("cannot read exceptions.yml".into()),
    };
    let regular = |metadata: &fs::Metadata| metadata.is_file() && metadata.len() <= LIMIT;
    if !regular(&before) {
        return Err("expected a regular exceptions.yml within the file size limit".into());
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options
        .open(path)
        .map_err(|_| "cannot read exceptions.yml")?;
    let opened = file.metadata().map_err(|_| "cannot read exceptions.yml")?;
    #[cfg(unix)]
    let same_file = {
        use std::os::unix::fs::MetadataExt;
        before.dev() == opened.dev() && before.ino() == opened.ino()
    };
    #[cfg(not(unix))]
    let same_file = before.len() == opened.len() && before.created().ok() == opened.created().ok();
    if !regular(&opened) || !same_file {
        return Err("exceptions.yml changed while opening".into());
    }
    let mut bytes = Vec::new();
    file.take(opened.len() + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "cannot read exceptions.yml")?;
    if bytes.len() as u64 != opened.len() {
        return Err("exceptions.yml changed while reading".into());
    }
    Ok(Some(bytes))
}

pub(super) fn report(
    config: &Path,
    state: &Path,
    rule_ids: &BTreeSet<&str>,
    host: Option<&str>,
    now: OffsetDateTime,
) -> Option<Vec<Value>> {
    let content = match read_config(config) {
        Ok(content) => content?,
        Err(reason) => return Some(vec![json!({"status":"invalid","reason":reason})]),
    };
    let document = match serde_yaml::from_slice::<Yaml>(&content) {
        Ok(document) if !has_unresolved_tag(&document) => document,
        _ => {
            return Some(vec![
                json!({"status":"invalid","reason":"invalid exceptions.yml YAML"}),
            ])
        }
    };
    let entries = document
        .as_mapping()
        .filter(|mapping| mapping.len() == 2)
        .filter(|_| document["version"].as_u64() == Some(1))
        .and_then(|_| document["exceptions"].as_sequence());
    let Some(entries) = entries else {
        return Some(vec![
            json!({"status":"invalid","reason":"expected version 1 and an exceptions list"}),
        ]);
    };

    let mut seen = BTreeSet::new();
    let mut duplicates = BTreeSet::new();
    for id in entries.iter().filter_map(id) {
        if !seen.insert(id) {
            duplicates.insert(id);
        }
    }
    let context = Context {
        duplicates,
        rule_ids,
        state,
        host,
        now,
    };
    let mut rows: Vec<_> = entries
        .iter()
        .enumerate()
        .map(|(index, row)| {
            let name = id(row);
            let mut output = json!({"entry": index + 1});
            if let Some(name) = name {
                output["id"] = json!(name);
            }
            if let Err(reason) = evaluate(row, name, &context, &mut output) {
                output["status"] = json!("invalid");
                output["reason"] = json!(reason);
            }
            output
        })
        .collect();
    rows.sort_by_key(|row| STATES.iter().position(|status| row["status"] == *status));
    Some(rows)
}

fn has_unresolved_tag(node: &Yaml) -> bool {
    match node {
        Yaml::Tagged(_) => true,
        Yaml::Sequence(items) => items.iter().any(has_unresolved_tag),
        Yaml::Mapping(items) => items
            .iter()
            .any(|(key, value)| has_unresolved_tag(key) || has_unresolved_tag(value)),
        _ => false,
    }
}

struct Context<'a> {
    duplicates: BTreeSet<&'a str>,
    rule_ids: &'a BTreeSet<&'a str>,
    state: &'a Path,
    host: Option<&'a str>,
    now: OffsetDateTime,
}

fn evaluate(
    row: &Yaml,
    name: Option<&str>,
    context: &Context<'_>,
    output: &mut Value,
) -> std::result::Result<(), &'static str> {
    let map = row.as_mapping().ok_or("invalid exception fields")?;
    if REQUIRED.iter().any(|key| !map.contains_key(*key))
        || map.keys().any(|key| {
            key.as_str()
                .is_none_or(|key| key != "thread" && !REQUIRED.contains(&key))
        })
    {
        return Err("invalid exception fields");
    }
    let name = name
        .filter(|name| !context.duplicates.contains(name))
        .ok_or("unsafe or duplicate ID")?;
    let rule = row["rule"]
        .as_str()
        .filter(|rule| context.rule_ids.contains(rule))
        .ok_or("unknown rule ID")?;
    let scope_host = row["host"]
        .as_str()
        .filter(|host| valid_host(host))
        .ok_or("invalid host or thread scope")?;
    let thread = match map.get("thread") {
        None => None,
        Some(value) => Some(
            value
                .as_str()
                .filter(|value| valid_thread(value))
                .ok_or("invalid host or thread scope")?,
        ),
    };
    if !row["approval"].as_str().is_some_and(valid_approval) {
        return Err("invalid approval link");
    }
    let uses = row["uses"]
        .as_u64()
        .filter(|uses| (1..=(1u64 << 53) - 1).contains(uses))
        .ok_or("uses must be a positive safe integer")?;
    let expires_at = row["expires_at"]
        .as_str()
        .ok_or("expires_at must be an RFC 3339 UTC timestamp")?;
    let expiry = parse_expiry(expires_at).ok_or("expires_at must be an RFC 3339 UTC timestamp")?;
    let claimed = claimed_slots(context.state, name).map_err(|_| "unreadable exception claims")?;
    let remaining = uses.saturating_sub(claimed);
    let status = if expiry <= context.now {
        "expired"
    } else if context.host != Some(scope_host) {
        "scope-mismatched"
    } else if thread.is_some() {
        output["reason"] = json!("no thread context");
        "scope-mismatched"
    } else if remaining == 0 {
        "exhausted"
    } else {
        "active"
    };
    output["rule"] = json!(rule);
    output["host"] = json!(scope_host);
    if let Some(thread) = thread {
        output["thread"] = json!(thread);
    }
    output["expires_at"] = json!(expires_at);
    output["remaining_uses"] = json!(remaining);
    output["status"] = json!(status);
    Ok(())
}

fn id(row: &Yaml) -> Option<&str> {
    let value = row["id"].as_str()?;
    let bytes = value.as_bytes();
    if bytes.len() > 64
        || !bytes
            .first()
            .is_some_and(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        || !bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
        || matches!(value, "aux" | "con" | "nul" | "prn")
        || matches!(
            bytes,
            [b'c', b'o', b'm', b'1'..=b'9'] | [b'l', b'p', b't', b'1'..=b'9']
        )
    {
        return None;
    }
    Some(value)
}

fn valid_host(value: &str) -> bool {
    value.len() <= 253
        && value.split('.').all(|label| {
            let bytes = label.as_bytes();
            bytes.len() <= 63
                && bytes.first().is_some_and(u8::is_ascii_alphanumeric)
                && bytes.last().is_some_and(u8::is_ascii_alphanumeric)
                && bytes
                    .iter()
                    .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'-')
        })
}

fn valid_thread(value: &str) -> bool {
    !value.is_empty()
        && !value.chars().any(|c| {
            c.is_ascii_control() || c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
        })
}

fn positive_digits(value: &str) -> bool {
    matches!(value.as_bytes().first(), Some(b'1'..=b'9'))
        && value.bytes().all(|byte| byte.is_ascii_digit())
}

fn valid_approval(value: &str) -> bool {
    if let Some(path) = value.strip_prefix("https://github.com/") {
        let pieces: Vec<_> = path.splitn(5, '/').collect();
        let [owner, project, "pull" | "issues", reference] = pieces.as_slice() else {
            return false;
        };
        let slug = |slug: &str| {
            !matches!(slug, "" | "." | "..")
                && slug
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
        };
        let (number, fragment) = reference.split_once('#').unwrap_or((reference, ""));
        return slug(owner)
            && slug(project)
            && positive_digits(number)
            && (!reference.contains('#')
                || fragment
                    .strip_prefix("issuecomment-")
                    .or_else(|| fragment.strip_prefix("pullrequestreview-"))
                    .is_some_and(positive_digits));
    }
    value
        .strip_prefix("t3-thread://v2/")
        .and_then(|path| path.split_once('/'))
        .is_some_and(|(environment, thread)| t3_segment(environment) && t3_segment(thread))
}

fn t3_segment(segment: &str) -> bool {
    if segment.is_empty() {
        return false;
    }
    let mut bytes = segment.bytes();
    while let Some(byte) = bytes.next() {
        if byte == b'%' {
            if !bytes.next().is_some_and(|byte| byte.is_ascii_hexdigit())
                || !bytes.next().is_some_and(|byte| byte.is_ascii_hexdigit())
            {
                return false;
            }
        } else if !(byte.is_ascii_alphanumeric() || b"._:-".contains(&byte)) {
            return false;
        }
    }
    true
}

// The wall clock skips UTC leap seconds. Map listed IERS leap seconds to midnight.
const LEAP_DATES: &[&str] = &[
    "1972-06-30",
    "1972-12-31",
    "1973-12-31",
    "1974-12-31",
    "1975-12-31",
    "1976-12-31",
    "1977-12-31",
    "1978-12-31",
    "1979-12-31",
    "1981-06-30",
    "1982-06-30",
    "1983-06-30",
    "1985-06-30",
    "1987-12-31",
    "1989-12-31",
    "1990-12-31",
    "1992-06-30",
    "1993-06-30",
    "1994-06-30",
    "1995-12-31",
    "1997-06-30",
    "1998-12-31",
    "2005-12-31",
    "2008-12-31",
    "2012-06-30",
    "2015-06-30",
    "2016-12-31",
];

fn parse_expiry(value: &str) -> Option<OffsetDateTime> {
    let utc = value
        .strip_suffix(['Z', 'z'])
        .or_else(|| value.strip_suffix("+00:00"))?;
    let (whole, fraction) = match utc.split_once('.') {
        Some((whole, fraction))
            if !fraction.is_empty() && fraction.bytes().all(|byte| byte.is_ascii_digit()) =>
        {
            (whole, fraction)
        }
        Some(_) => return None,
        None => (utc, ""),
    };
    if whole.len() != 19 || !matches!(whole.as_bytes()[10], b'T' | b't') {
        return None;
    }
    if whole.get(11..) == Some("23:59:60") {
        let date = whole.get(..10)?;
        if !LEAP_DATES.contains(&date) {
            return None;
        }
        return OffsetDateTime::parse(&format!("{date}T23:59:59Z"), &Rfc3339)
            .ok()?
            .checked_add(Duration::SECOND);
    }
    if whole.ends_with(":60") {
        return None;
    }
    let (millis_digits, rest) = fraction.split_at(fraction.len().min(3));
    let millis = millis_digits
        .bytes()
        .zip([100, 10, 1])
        .map(|(digit, place)| i64::from(digit - b'0') * place)
        .sum::<i64>();
    let whole = OffsetDateTime::parse(&format!("{whole}Z"), &Rfc3339).ok()?;
    whole.checked_add(Duration::milliseconds(
        millis + i64::from(rest.bytes().any(|byte| byte != b'0')),
    ))
}

fn claimed_slots(state: &Path, id: &str) -> std::io::Result<u64> {
    let claims = state.join("exception-claims");
    let version = claims.join("v1");
    let directory = version.join(id);
    for component in [state, &claims, &version, &directory] {
        match fs::symlink_metadata(component) {
            Ok(entry) if entry.is_dir() => {}
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(0),
            Err(error) => return Err(error),
            Ok(_) => return Err(std::io::Error::from(ErrorKind::InvalidData)),
        }
    }
    let mut count = 0;
    for slot in fs::read_dir(directory)? {
        let slot = slot?;
        if !slot.file_type()?.is_dir() || !slot.file_name().to_str().is_some_and(positive_digits) {
            return Err(std::io::Error::from(ErrorKind::InvalidData));
        }
        count += 1;
    }
    Ok(count)
}

pub(super) fn print(row: &Value) {
    let entry = row["entry"].as_u64().map(|entry| format!("entry {entry}"));
    let name = row["id"]
        .as_str()
        .or(entry.as_deref())
        .unwrap_or("exceptions.yml");
    let status = row["status"].as_str().unwrap();
    let reason = row["reason"].as_str();
    if status == "invalid" {
        println!("Policy exception {name}: {status} ({})", reason.unwrap());
        return;
    }
    let reason = reason
        .map(|reason| format!(" ({reason})"))
        .unwrap_or_default();
    let thread = row["thread"]
        .as_str()
        .map(|_| format!(", thread {}", row["thread"]))
        .unwrap_or_default();
    println!(
        "Policy exception {name}: {status}{reason} (rule {}, host {}{thread}, {} uses remaining, expires {})",
        row["rule"], row["host"].as_str().unwrap(), row["remaining_uses"], row["expires_at"].as_str().unwrap()
    );
}
