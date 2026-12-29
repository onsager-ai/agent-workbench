use super::Check;
use serde_json::Value;

pub struct BrowserRequest<'a> {
    pub tool: &'a str,
    pub fresh: bool,
    pub opened: Option<&'a str>,
    pub bound: &'a str,
    pub has_url: bool,
    pub url: Option<&'a str>,
}

pub fn bot_browser_rule(
    urls: &Value,
    request: BrowserRequest<'_>,
    has_grant: impl FnOnce() -> bool,
) -> Option<(Check, &'static str)> {
    let Some(urls) = urls.as_array() else {
        return Some((
            Check::BrowserProfile,
            "This bot browser profile is not configured.",
        ));
    };
    if !has_grant() {
        return Some((Check::BrowserGrant, "This bot browser profile needs a current approved Manager turn with a Browser task grant."));
    }
    match request.tool {
        "evaluate" => Some((
            Check::BrowserEvaluate,
            "Script evaluation is blocked in a bot browser session.",
        )),
        "open" if !request.fresh => Some((
            Check::BrowserTab,
            "Bot browser opens require a fresh tab with no target or tab ID.",
        )),
        "navigate" | "open"
            if (request.tool == "navigate" || request.has_url)
                && !request.url.is_some_and(|url| {
                    urls.iter()
                        .filter_map(Value::as_str)
                        .any(|allowed| matches_url(url, allowed))
                }) =>
        {
            Some((
                Check::BrowserUrl,
                "The URL is outside the configured HTTPS prefixes.",
            ))
        }
        "open" if request.opened.is_some_and(|opened| opened != request.bound) => Some((
            Check::BrowserProfileSwitch,
            "Use a fresh session to open a different bot browser profile.",
        )),
        _ => None,
    }
}

pub fn valid_browser_url(url: &str) -> bool {
    url_parts(url).is_some()
}

fn url_parts(url: &str) -> Option<(String, &str)> {
    if url
        .chars()
        .any(|ch| ch.is_whitespace() || ch.is_control() || ch == '\\')
    {
        return None;
    }
    let (scheme, rest) = url.split_once("://")?;
    if !scheme.eq_ignore_ascii_case("https") {
        return None;
    }
    let split = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (origin, rest) = rest.split_at(split);
    let origin = origin.strip_suffix(":443").unwrap_or(origin);
    let path = rest
        .split(['?', '#'])
        .next()
        .filter(|path| !path.is_empty())
        .unwrap_or("/");
    // Proxy/browser URL parsers may normalize encoded dots, slash, or escapes.
    // Reject encoded path segments and dot segments before matching a prefix.
    if origin.is_empty()
        || origin.contains('@')
        || !origin
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b".:-[]".contains(&byte))
        || path.contains('%')
        || path.split('/').any(|segment| matches!(segment, "." | ".."))
    {
        return None;
    }
    Some((origin.to_ascii_lowercase(), path))
}

fn matches_url(url: &str, allowed: &str) -> bool {
    url_parts(url)
        .zip(url_parts(allowed))
        .is_some_and(|((origin, path), (allowed, base))| {
            origin == allowed
                && (path == base
                    || path
                        .strip_prefix(base)
                        .is_some_and(|remaining| base.ends_with('/') || remaining.starts_with('/')))
        })
}
