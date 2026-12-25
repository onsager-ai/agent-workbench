use serde_json::{json, Map, Value};
use std::{
    collections::HashSet,
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    time::Duration,
};
use url::Url;
use uuid::Uuid;

const DEFAULT_OPTIONS: &[&str] = &["prune", "ignore", "reply", "prioritize"];

pub fn run(args: &[String]) -> i32 {
    match run_inner(args) {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("awb decide: {e}");
            1
        }
    }
}

fn run_inner(args: &[String]) -> Result<(), String> {
    if args.first().map(String::as_str) != Some("decide") {
        return Err("missing decide command".into());
    }
    let selected = match &args[1..] {
        [] => None,
        [flag, path] if flag == "--home" && !path.is_empty() => Some(Path::new(path)),
        [first, ..] => return Err(format!("invalid decide argument: {first}")),
    };
    let mut raw = String::new();
    io::stdin()
        .read_to_string(&mut raw)
        .map_err(|_| "could not read stdin".to_owned())?;
    let request: Value = serde_json::from_str(&raw)
        .map_err(|_| "stdin must contain one JSON item or an array of items".to_owned())?;
    let items = validate_items(request)?;
    let cfg = read_config(selected)?;
    let mut results = Vec::new();
    for item in items {
        results.push(evaluate(&item, &cfg)?);
    }
    println!("{}", Value::Array(results));
    Ok(())
}

struct Config {
    endpoint: String,
    model: String,
    key: String,
}
fn read_config(selected: Option<&Path>) -> Result<Config, String> {
    let home = selected
        .map(Path::to_owned)
        .or_else(std::env::home_dir)
        .ok_or("home directory is unavailable")?;
    let dir = match (selected, std::env::var_os("AWB_HOME")) {
        (None, Some(path)) if Path::new(&path).is_absolute() => PathBuf::from(path),
        (None, Some(_)) => return Err("AWB_HOME must be an absolute path".into()),
        _ => home.join(".awb"),
    };
    let file = dir.join("config.yml");
    let mut endpoint = None;
    let mut model = None;
    let mut key_file = None;
    match fs::read_to_string(&file) {
        Ok(src) => {
            let root: serde_yaml::Value = serde_yaml::from_str(&src)
                .map_err(|_| format!("{}: contains invalid YAML", file.display()))?;
            let map = root
                .as_mapping()
                .ok_or_else(|| format!("{}: configuration must be a mapping", file.display()))?;
            if root.get("version").is_some_and(|v| v.as_u64() != Some(3)) {
                return Err(format!("{}: version must be 3", file.display()));
            }
            if let Some(decide) = map.get("decide") {
                let m = decide
                    .as_mapping()
                    .ok_or_else(|| format!("{}: decide must be a mapping", file.display()))?;
                for k in m.keys() {
                    if !matches!(k.as_str(), Some("endpoint" | "model" | "api_key_file")) {
                        return Err(format!("{}: unsupported decide key", file.display()));
                    }
                }
                endpoint = Some(yaml_string(m, "endpoint").ok_or_else(|| {
                    format!("{}: decide requires endpoint and model", file.display())
                })?);
                model = Some(yaml_string(m, "model").ok_or_else(|| {
                    format!("{}: decide requires endpoint and model", file.display())
                })?);
                key_file = yaml_string(m, "api_key_file");
                if m.contains_key("api_key_file") && key_file.is_none() {
                    return Err(format!("{}: api_key_file must be a path", file.display()));
                }
                if endpoint
                    .as_deref()
                    .is_some_and(|s| s.trim().is_empty() || s.contains('\0'))
                    || model
                        .as_deref()
                        .is_some_and(|s| s.trim().is_empty() || s.contains('\0'))
                    || key_file
                        .as_deref()
                        .is_some_and(|s| s.trim().is_empty() || s.contains('\0'))
                {
                    return Err(format!(
                        "{}: decide values must be nonblank strings",
                        file.display()
                    ));
                }
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(_) => return Err(format!("{}: could not read config.yml", file.display())),
    }
    if let (Some(endpoint), Some(model)) = (endpoint, model) {
        let endpoint = validate_endpoint(&endpoint)?;
        let key_path = dir.join(key_file.unwrap_or_else(|| "decide.key".into()));
        let key = read_key(&key_path)?;
        return Ok(Config {
            endpoint,
            model,
            key,
        });
    }
    let legacy = home
        .join(".config")
        .join("agent-workbench")
        .join("decide.json");
    let migrated = home
        .join(".local")
        .join("state")
        .join("agent-workbench")
        .join("config-v3-migrated")
        .exists();
    if legacy.exists() && !migrated {
        let data: Value = serde_json::from_reader(open_private(&legacy, false)?)
            .map_err(|_| format!("{}: invalid legacy decision JSON", legacy.display()))?;
        let endpoint = data
            .get("endpoint")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                format!(
                    "{}: legacy decision config requires endpoint, model, and api_key strings",
                    legacy.display()
                )
            })?;
        let model = data.get("model").and_then(Value::as_str).ok_or_else(|| {
            format!(
                "{}: legacy decision config requires endpoint, model, and api_key strings",
                legacy.display()
            )
        })?;
        let key = data.get("api_key").and_then(Value::as_str).ok_or_else(|| {
            format!(
                "{}: legacy decision config requires endpoint, model, and api_key strings",
                legacy.display()
            )
        })?;
        if model.trim().is_empty() || model.contains('\0') {
            return Err(format!(
                "{}: decision config model must be nonblank",
                legacy.display()
            ));
        }
        return Ok(Config {
            endpoint: validate_endpoint(endpoint)?,
            model: model.into(),
            key: normalize_key(key, &legacy)?,
        });
    }
    Err(format!(
        "{}: configure decide.endpoint and decide.model",
        file.display()
    ))
}
fn yaml_string(map: &serde_yaml::Mapping, key: &str) -> Option<String> {
    map.get(key)
        .and_then(serde_yaml::Value::as_str)
        .map(str::to_owned)
}
pub fn validate_endpoint(s: &str) -> Result<String, String> {
    let u =
        Url::parse(s).map_err(|_| "decision config endpoint must be an absolute URL".to_owned())?;
    if !matches!(u.scheme(), "http" | "https")
        || !u.username().is_empty()
        || u.password().is_some()
        || u.query().is_some()
        || u.fragment().is_some()
    {
        return Err("decision config endpoint must be an HTTP(S) URL without credentials, query, or fragment".into());
    }
    Ok(u.to_string())
}
fn open_private(file: &Path, exact: bool) -> Result<fs::File, String> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let handle = options.open(file).map_err(|_| {
        format!(
            "{}: could not open decision key; provide a readable regular file",
            file.display()
        )
    })?;
    let meta = handle
        .metadata()
        .map_err(|_| format!("{}: could not inspect decision config", file.display()))?;
    if !meta.file_type().is_file() {
        return Err(format!(
            "{}: decision key must be a regular file",
            file.display()
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let mode = meta.mode() & 0o7777;
        if meta.uid() != unsafe { libc::geteuid() }
            || if exact {
                mode != 0o600
            } else {
                mode & 0o077 != 0
            }
        {
            return Err(if exact {
                format!(
                    "{}: decision key must be owned by the current user with mode 0600",
                    file.display()
                )
            } else {
                format!("{}: legacy decision config must be owned by the current user and private (mode 0600)", file.display())
            });
        }
    }
    Ok(handle)
}
fn read_key(file: &Path) -> Result<String, String> {
    let mut s = String::new();
    open_private(file, true)?
        .read_to_string(&mut s)
        .map_err(|_| {
            format!(
                "{}: could not read decision key; provide a readable regular file",
                file.display()
            )
        })?;
    normalize_key(&s, file)
}
fn normalize_key(s: &str, file: &Path) -> Result<String, String> {
    let key = s
        .strip_suffix("\r\n")
        .or_else(|| s.strip_suffix('\n'))
        .unwrap_or(s);
    if key.trim().is_empty() {
        return Err(format!(
            "{}: decision key is empty; provide a nonempty key",
            file.display()
        ));
    }
    if key.contains(['\r', '\n', '\0']) {
        return Err(format!(
            "{}: decision key must be on one line without NUL bytes",
            file.display()
        ));
    }
    Ok(key.to_owned())
}

#[derive(Clone)]
pub struct Item {
    pub state: String,
    pub question: String,
    pub options: Vec<String>,
}
pub fn validate_items(v: Value) -> Result<Vec<Item>, String> {
    let values = match v {
        Value::Array(a) => a,
        x => vec![x],
    };
    if values.is_empty() {
        return Err("request must contain at least one item".into());
    }
    values
        .into_iter()
        .enumerate()
        .map(|(i, v)| {
            let m = v
                .as_object()
                .ok_or_else(|| format!("item {} must have string state and question", i + 1))?;
            let state = m
                .get("state")
                .and_then(Value::as_str)
                .ok_or_else(|| format!("item {} must have string state and question", i + 1))?
                .to_owned();
            let question = m
                .get("question")
                .and_then(Value::as_str)
                .ok_or_else(|| format!("item {} must have string state and question", i + 1))?
                .to_owned();
            let options = match m.get("options") {
                None | Some(Value::Null) => DEFAULT_OPTIONS.iter().map(|s| s.to_string()).collect(),
                Some(Value::Array(a)) => a
                    .iter()
                    .map(|x| x.as_str().map(str::to_owned).ok_or(()))
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|_| {
                        format!(
                            "item {} options must be distinct, nonblank strings (1–255)",
                            i + 1
                        )
                    })?,
                _ => {
                    return Err(format!(
                        "item {} options must be distinct, nonblank strings (1–255)",
                        i + 1
                    ))
                }
            };
            let mut seen = HashSet::new();
            if options.is_empty()
                || options.len() > 255
                || options.iter().any(|o| o.trim().is_empty())
                || options.iter().any(|o| !seen.insert(o))
            {
                return Err(format!(
                    "item {} options must be distinct, nonblank strings (1–255)",
                    i + 1
                ));
            }
            Ok(Item {
                state,
                question,
                options,
            })
        })
        .collect()
}

fn evaluate(item: &Item, cfg: &Config) -> Result<Value, String> {
    let mut opts = item.options.clone();
    for i in (1..opts.len()).rev() {
        let j = (Uuid::new_v4().as_u128() as usize) % (i + 1);
        opts.swap(i, j);
    }
    let ids: Vec<String> = opts.iter().map(|_| Uuid::new_v4().to_string()).collect();
    let criteria: Map<String, Value> = ids
        .iter()
        .zip(&opts)
        .map(|(id, o)| (id.clone(), Value::String(o.clone())))
        .collect();
    let body = json!({"model":cfg.model,"state":{"state":item.state,"question":item.question},"questions":{"decision":{"type":"choice","instructions":item.question,"criteria":criteria}}});
    let agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(30)))
        .max_redirects(0)
        .build()
        .new_agent();
    let response = agent
        .post(cfg.endpoint.as_str())
        .header("authorization", format!("Bearer {}", cfg.key))
        .send_json(body)
        .map_err(|e| match e {
            ureq::Error::StatusCode(code) => format!("decision provider returned HTTP {code}"),
            _ => "decision provider request failed".into(),
        })?;
    if !response.status().is_success() {
        return Err(format!(
            "decision provider returned HTTP {}",
            response.status().as_u16()
        ));
    }
    let value: Value = response
        .into_body()
        .read_json()
        .map_err(|_| "decision provider returned invalid JSON")?;
    parse_answer(value, item, &ids, &opts)
}
fn parse_answer(
    body: Value,
    item: &Item,
    ids: &[String],
    presented: &[String],
) -> Result<Value, String> {
    let answer = body
        .get("answers")
        .and_then(|v| v.get("decision"))
        .ok_or("decision provider returned an invalid choice answer")?;
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .ok_or("decision provider returned an invalid choice answer")?;
    let usage = body
        .get("usage")
        .ok_or("decision provider returned an invalid choice answer")?;
    let input = usage
        .get("input_tokens")
        .and_then(Value::as_i64)
        .ok_or("decision provider returned an invalid choice answer")?;
    let output = usage
        .get("output_tokens")
        .and_then(Value::as_i64)
        .ok_or("decision provider returned an invalid choice answer")?;
    let choice = answer
        .get("choice")
        .and_then(Value::as_str)
        .ok_or("decision provider returned an invalid choice answer")?;
    let confidence = answer
        .get("confidence")
        .and_then(Value::as_f64)
        .ok_or("decision provider returned an invalid choice answer")?;
    let probs = answer
        .get("probabilities")
        .and_then(Value::as_object)
        .ok_or("decision provider returned an invalid choice answer")?;
    if answer.get("type").and_then(Value::as_str) != Some("choice")
        || confidence < 0.0
        || confidence > 1.0
        || ids.len() != probs.len()
        || !ids.contains(&choice.to_string())
    {
        return Err("decision provider returned malformed choice probabilities".into());
    }
    let mut total = 0.0;
    let mut max = f64::NEG_INFINITY;
    for id in ids {
        let p = probs
            .get(id)
            .and_then(Value::as_f64)
            .ok_or("decision provider returned malformed choice probabilities")?;
        if !(0.0..=1.0).contains(&p) {
            return Err("decision provider returned malformed choice probabilities".into());
        }
        total += p;
        max = max.max(p);
    }
    let chosen_idx = ids
        .iter()
        .position(|id| id == choice)
        .ok_or("decision provider returned malformed choice probabilities")?;
    if (total - 1.0).abs() > 0.05 || probs[choice].as_f64() != Some(max) {
        return Err("decision provider returned malformed choice probabilities".into());
    }
    let chosen = &presented[chosen_idx];
    let runner = ids
        .iter()
        .enumerate()
        .filter(|(i, _)| presented[*i] != *chosen)
        .max_by(|(a, _), (b, _)| {
            probs[&ids[*a]]
                .as_f64()
                .unwrap()
                .total_cmp(&probs[&ids[*b]].as_f64().unwrap())
        });
    let rows: Vec<Value> = item
        .options
        .iter()
        .map(|o| {
            let ix = presented.iter().position(|x| x == o).unwrap();
            let p = probs[&ids[ix]].as_f64().unwrap();
            let reason = if o == chosen {
                if let Some((ri, runner_id)) = runner {
                    format!(
                        "highest score {p:.3}; runner-up {} {:.3}",
                        presented[ri],
                        probs[runner_id].as_f64().unwrap()
                    )
                } else {
                    format!("highest score {p:.3}")
                }
            } else {
                format!(
                    "score {p:.3}; chosen {chosen} {:.3}",
                    probs[choice].as_f64().unwrap()
                )
            };
            json!({"option":o,"probability":p,"reason":reason})
        })
        .collect();
    Ok(
        json!({"model":model,"usage":{"input_tokens":input,"output_tokens":output},"chosen":chosen,"options":rows}),
    )
}
