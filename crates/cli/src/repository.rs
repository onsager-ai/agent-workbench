use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    env, fs,
    path::{Path, PathBuf},
    process::{Command, Output},
};

fn command(program: &str, args: &[&str], cwd: &Path) -> std::io::Result<Output> {
    Command::new(program).args(args).current_dir(cwd).output()
}
fn git(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let out = command("git", args, cwd).map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_owned());
    }
    Ok(String::from_utf8_lossy(&out.stdout)
        .trim_end_matches(['\r', '\n'])
        .to_owned())
}
fn error(message: impl AsRef<str>) -> i32 {
    eprintln!("awb repository: {}", message.as_ref());
    1
}
fn abs(path: &str, base: &Path) -> PathBuf {
    let p = PathBuf::from(path);
    if p.is_absolute() {
        p
    } else {
        base.join(p)
    }
}

pub fn run(args: &[String]) -> i32 {
    if args.is_empty() {
        return error("expected lanes or prune");
    }
    let home = env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    let mut rest = args[1..].to_vec();
    let mut selected_home = None;
    let mut i = 0;
    while i < rest.len() {
        if rest[i] == "--home" {
            if i + 1 >= rest.len() {
                return error("--home requires a path");
            }
            selected_home = Some(abs(&rest[i + 1], &home));
            rest.drain(i..=i + 1);
        } else {
            i += 1;
        }
    }
    match args[0].as_str() {
        "lanes" => lanes(&rest),
        "prune" => prune(&rest, selected_home.as_deref()),
        _ => error("expected lanes or prune"),
    }
}

fn lane_check(check: &Value) -> Value {
    let name = check["name"]
        .as_str()
        .or_else(|| check["context"].as_str())
        .unwrap_or("");
    let name = match check["workflowName"].as_str().filter(|s| !s.is_empty()) {
        Some(workflow) => format!("{workflow} / {name}"),
        None => name.to_owned(),
    };
    let status = check["status"].as_str().unwrap_or("");
    let result = check["conclusion"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| check["state"].as_str())
        .unwrap_or("");
    let state = match result {
        _ if !status.is_empty() && status != "COMPLETED" => "running",
        "" | "PENDING" | "EXPECTED" => "running",
        "SUCCESS" | "NEUTRAL" | "SKIPPED" => "pass",
        _ => "fail",
    };
    json!({"name": name, "state": state})
}

fn lane_pr(pr: &Value, now: time::OffsetDateTime) -> Value {
    let age = pr["updatedAt"]
        .as_str()
        .and_then(|s| {
            time::OffsetDateTime::parse(s, &time::format_description::well_known::Rfc3339).ok()
        })
        .map(|updated| (now - updated).whole_seconds().max(0));
    let checks: Vec<_> = pr["statusCheckRollup"]
        .as_array()
        .into_iter()
        .flatten()
        .map(lane_check)
        .collect();
    json!({
        "number": pr["number"], "draft": pr["isDraft"], "branch": pr["headRefName"],
        "crossRepository": pr["isCrossRepository"], "head": pr["headRefOid"],
        "updatedAt": pr["updatedAt"], "updateAgeSeconds": age, "checks": checks
    })
}

fn lanes(args: &[String]) -> i32 {
    let mut cwd = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let mut as_json = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => as_json = true,
            "--cwd" => {
                if i + 1 == args.len() {
                    return error("--cwd requires a path");
                }
                cwd = PathBuf::from(&args[i + 1]);
                i += 1;
            }
            x => return error(format!("unknown option: {x}")),
        }
        i += 1;
    }
    if git(&cwd, &["rev-parse", "--git-dir"]).is_err() {
        return error("not inside a Git repository; cd into a repo or pass --cwd <path>");
    }
    let raw = match git(
        &cwd,
        &[
            "--no-optional-locks",
            "worktree",
            "list",
            "--porcelain",
            "-z",
        ],
    ) {
        Ok(v) => v,
        Err(e) => return error(e),
    };
    let mut trees = Vec::new();
    for block in raw.split("\0\0").filter(|s| !s.is_empty()) {
        let fields: Vec<&str> = block.split('\0').collect();
        let directory = fields
            .first()
            .unwrap_or(&"")
            .strip_prefix("worktree ")
            .unwrap_or("");
        let branch = fields
            .iter()
            .find_map(|f| f.strip_prefix("branch refs/heads/"))
            .map(str::to_owned);
        let remote = branch.as_ref().is_some_and(|b| {
            git(
                &cwd,
                &[
                    "show-ref",
                    "--verify",
                    "--quiet",
                    &format!("refs/remotes/origin/{b}"),
                ],
            )
            .is_ok()
        });
        let head = fields.iter().find_map(|f| f.strip_prefix("HEAD "));
        let base = if remote {
            format!("refs/remotes/origin/{}", branch.as_deref().unwrap_or(""))
        } else {
            "refs/remotes/origin/HEAD".into()
        };
        let ahead = head.and_then(|h| {
            git(&cwd, &["rev-list", "--count", &format!("{base}..{h}")])
                .ok()?
                .parse::<u64>()
                .ok()
        });
        let dirty = git(
            Path::new(directory),
            &[
                "--no-optional-locks",
                "status",
                "--porcelain=v2",
                "-z",
                "--untracked-files=all",
            ],
        )
        .ok()
        .map(|s| {
            let mut records = s.split('\0');
            let mut count = 0;
            while let Some(record) = records.next() {
                if record.starts_with("2 ") {
                    records.next(); // Original path of a rename is a separate NUL-delimited field.
                    count += 1;
                } else if record.starts_with("1 ")
                    || record.starts_with("u ")
                    || record.starts_with("? ")
                {
                    count += 1;
                }
            }
            count
        });
        trees.push(json!({"path":directory,"branch":branch,"hasRemoteBranch":remote,"ahead":ahead,"dirtyFiles":dirty,"openPr":null}));
    }
    let prs_out = command(
        "gh",
        &[
            "pr",
            "list",
            "--author",
            "@me",
            "--state",
            "open",
            "--limit",
            "100",
            "--json",
            "number,isDraft,headRefName,headRefOid,updatedAt,statusCheckRollup,isCrossRepository",
        ],
        &cwd,
    );
    let unavailable =
        "PRs unavailable: gh pr list failed. Check GitHub authentication and repository access.";
    let (prs, note) = match prs_out {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            (Vec::new(), Some("PRs unavailable: gh is not installed."))
        }
        Ok(out) if out.status.success() => {
            match serde_json::from_slice::<Vec<Value>>(&out.stdout) {
                Ok(input) => {
                    let now = time::OffsetDateTime::now_utc();
                    (input.iter().map(|pr| lane_pr(pr, now)).collect(), None)
                }
                Err(_) => (Vec::new(), Some(unavailable)),
            }
        }
        _ => (Vec::new(), Some(unavailable)),
    };
    let by_branch: HashMap<String, u64> = prs
        .iter()
        .filter(|p| p["crossRepository"] != true)
        .filter_map(|p| Some((p["branch"].as_str()?.to_owned(), p["number"].as_u64()?)))
        .collect();
    for t in &mut trees {
        if let Some(b) = t["branch"].as_str() {
            t["openPr"] = by_branch.get(b).map(|n| json!(n)).unwrap_or(Value::Null);
        }
    }
    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(
                &json!({"pullRequests":prs,"worktrees":trees,"note":note})
            )
            .unwrap()
        );
        return 0;
    }
    for p in &prs {
        let age = p["updateAgeSeconds"].as_i64().unwrap_or(0);
        let age = if age >= 86400 {
            format!("{}d", age / 86400)
        } else if age >= 3600 {
            format!("{}h", age / 3600)
        } else if age >= 60 {
            format!("{}m", age / 60)
        } else {
            format!("{age}s")
        };
        let checks = p["checks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| {
                format!(
                    "{} {}",
                    c["name"].as_str().unwrap_or(""),
                    c["state"].as_str().unwrap_or("")
                )
            })
            .collect::<Vec<_>>()
            .join(", ");
        println!(
            "PR #{}  {}  {}  updated {} ago  {}",
            p["number"],
            if p["draft"] == true { "draft" } else { "ready" },
            p["head"].as_str().unwrap_or("").get(..8).unwrap_or(""),
            age,
            if checks.is_empty() {
                "no checks reported"
            } else {
                &checks
            }
        );
    }
    for t in &trees {
        let b = t["branch"].as_str().unwrap_or("(no branch)");
        let pr = if !t["openPr"].is_null() {
            format!("PR #{}", t["openPr"])
        } else if note.is_some() && t["branch"].is_string() {
            "PR unknown".into()
        } else {
            "no matching PR".into()
        };
        println!(
            "worktree  {b}  {pr}  {} ahead{}  {} dirty  {}",
            t["ahead"]
                .as_u64()
                .map(|v| v.to_string())
                .unwrap_or("?".into()),
            if t["hasRemoteBranch"] == true {
                ""
            } else {
                " (no remote branch)"
            },
            t["dirtyFiles"]
                .as_u64()
                .map(|v| v.to_string())
                .unwrap_or("?".into()),
            serde_json::to_string(t["path"].as_str().unwrap_or("")).unwrap()
        );
    }
    if let Some(n) = note {
        println!("{n}");
    }
    0
}

fn valid_branch(name: &str) -> bool {
    name != "HEAD"
        && !name.starts_with('-')
        && !name.ends_with('.')
        && !name.contains("..")
        && !name.contains("@{")
        && !name.chars().any(|c| c <= ' ' || "\x7f~^:?*[\\".contains(c))
        && name
            .split('/')
            .all(|part| !part.is_empty() && !part.starts_with('.') && !part.ends_with(".lock"))
}

fn prune(args: &[String], home: Option<&Path>) -> i32 {
    let mut repo = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let default_home = env::home_dir();
    let Some(home) = home.or(default_home.as_deref()) else {
        return error("home directory unavailable");
    };
    let (mut apply, mut as_json, mut help) = (false, false, false);
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--repo" => {
                if i + 1 == args.len() {
                    return error("--repo requires a path");
                }
                repo = PathBuf::from(&args[i + 1]);
                i += 1
            }
            "--apply" => apply = true,
            "--json" => as_json = true,
            "--help" | "-h" => help = true,
            x => return error(format!("unknown option: {x}")),
        }
        i += 1;
    }
    if help {
        println!("Usage: awb prune [--repo PATH] [--apply] [--json]");
        return 0;
    }
    let repo = match git(&repo, &["rev-parse", "--show-toplevel"]) {
        Ok(v) => PathBuf::from(v),
        Err(e) => return error(e),
    };
    let common = match git(
        &repo,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    ) {
        Ok(v) => v,
        Err(e) => return error(e),
    };
    let primary = Path::new(&common).parent().unwrap_or(Path::new("/"));
    let current = env::current_dir()
        .ok()
        .and_then(|p| git(&p, &["rev-parse", "--show-toplevel"]).ok())
        .map(PathBuf::from);
    let def = git(
        &repo,
        &[
            "symbolic-ref",
            "--quiet",
            "--short",
            "refs/remotes/origin/HEAD",
        ],
    )
    .ok()
    .and_then(|s| s.rsplit('/').next().map(str::to_owned))
    .unwrap_or("main".into());
    if git(&repo, &["remote"])
        .map(|s| s.is_empty())
        .unwrap_or(true)
    {
        return error("No Git remote configured. Add a GitHub remote and retry.");
    }
    let gh = match command(
        "gh",
        &[
            "pr",
            "list",
            "--state",
            "all",
            "--limit",
            "1000",
            "--json",
            "headRefName,headRefOid,state",
        ],
        &repo,
    ) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return error("Install the GitHub CLI (gh), then run gh auth login and retry.")
        }
        Err(_) => {
            return error("gh pr list failed. Check the GitHub remote and run gh auth status.")
        }
        Ok(o) if !o.status.success() => {
            return error("gh pr list failed. Check the GitHub remote and run gh auth status.")
        }
        Ok(o) => o,
    };
    let prs: Vec<Value> = match serde_json::from_slice(&gh.stdout) {
        Ok(p) => p,
        Err(_) => {
            return error("gh pr list failed. Check the GitHub remote and run gh auth status.")
        }
    };
    if prs.iter().any(|p| {
        !p["headRefName"].as_str().is_some_and(valid_branch)
            || !p["headRefOid"]
                .as_str()
                .is_some_and(|s| s.len() == 40 && s.chars().all(|c| c.is_ascii_hexdigit()))
            || !["OPEN", "CLOSED", "MERGED"].contains(&p["state"].as_str().unwrap_or(""))
    }) {
        return error("gh pr list failed. Check the GitHub remote and run gh auth status.");
    }
    let wt = match git(&repo, &["worktree", "list", "--porcelain", "-z"]) {
        Ok(s) => s,
        Err(e) => return error(e),
    };
    let worktrees: Vec<HashMap<String, String>> = wt
        .split("\0\0")
        .filter(|b| !b.is_empty())
        .map(|b| {
            b.split('\0')
                .filter_map(|f| {
                    let mut x = f.splitn(2, ' ');
                    let k = x.next()?;
                    Some((k.to_owned(), x.next().unwrap_or("").to_owned()))
                })
                .collect()
        })
        .collect();
    let branches = match git(
        &repo,
        &["for-each-ref", "--format=%(refname:short)", "refs/heads"],
    ) {
        Ok(s) => s.lines().map(str::to_owned).collect::<Vec<_>>(),
        Err(e) => return error(e),
    };
    let mut rows = Vec::<Value>::new();
    let mut merged_heads = HashMap::<String, String>::new();
    for branch in branches {
        if !valid_branch(&branch) || [def.as_str(), "main", "master"].contains(&branch.as_str()) {
            continue;
        }
        let matches: Vec<&Value> = prs.iter().filter(|p| p["headRefName"] == branch).collect();
        let merged: Vec<&Value> = matches
            .iter()
            .copied()
            .filter(|p| p["state"] == "MERGED")
            .collect();
        let tip = match git(&repo, &["rev-parse", &format!("refs/heads/{branch}")]) {
            Ok(s) => s,
            Err(_) => continue,
        };
        let assoc: Vec<&HashMap<String, String>> = worktrees
            .iter()
            .filter(|w| w.get("branch") == Some(&format!("refs/heads/{branch}")))
            .collect();
        if matches.is_empty() {
            let base = git(
                &repo,
                &[
                    "rev-parse",
                    "--verify",
                    &format!("refs/remotes/origin/{def}"),
                ],
            )
            .ok();
            if assoc.is_empty()
                && base
                    .as_ref()
                    .is_some_and(|b| git(&repo, &["merge-base", "--is-ancestor", &tip, b]).is_ok())
            {
                let b = base.unwrap();
                merged_heads.insert(branch.clone(), b);
                rows.push(json!({"branch":branch,"worktree":"","action":"branch","reason":format!("no commits beyond origin/{def}")}));
                continue;
            }
        }
        if merged.is_empty() {
            rows.push(json!({"branch":branch,"worktree":"","action":"skip","reason":if matches.iter().any(|p|p["state"]=="OPEN"){"OPEN PR"}else if !matches.is_empty(){"CLOSED-unmerged PR"}else{"no PR"}}));
            continue;
        }
        let q = merged.iter().find(|p| {
            tip == p["headRefOid"]
                || git(
                    &repo,
                    &[
                        "merge-base",
                        "--is-ancestor",
                        &tip,
                        p["headRefOid"].as_str().unwrap(),
                    ],
                )
                .is_ok()
        });
        let Some(q) = q else {
            rows.push(json!({"branch":branch,"worktree":"","action":"skip","reason":"local commits after merged PR"}));
            continue;
        };
        let mh = q["headRefOid"].as_str().unwrap().to_owned();
        merged_heads.insert(branch.clone(), mh);
        if assoc.is_empty() {
            rows.push(json!({"branch":branch,"worktree":"","action":"branch","reason":"merged PR and unchanged tip"}));
            continue;
        }
        for w in assoc {
            let dir = PathBuf::from(&w["worktree"]);
            let reason = if dir.as_path() == primary {
                "primary checkout"
            } else if current.as_ref() == Some(&dir) {
                "invoking worktree"
            } else if w.contains_key("locked") {
                "locked"
            } else if worktree_in_use(&dir).unwrap_or(true) {
                "in use or use unknown"
            } else if skill_linked(home, &dir).unwrap_or(true) {
                "referenced by skill symlink or unknown"
            } else if git(&dir, &["status", "--porcelain"])
                .map(|s| !s.is_empty())
                .unwrap_or(true)
            {
                "dirty"
            } else {
                ""
            };
            let action = if reason.is_empty() {
                "worktree"
            } else {
                "skip"
            };
            rows.push(json!({"branch":branch,"worktree":dir,"action":action,"reason":if reason.is_empty(){"merged PR and unchanged tip"}else{reason}}));
        }
    }
    if apply {
        for row in &mut rows {
            if row["action"] != "worktree" {
                continue;
            }
            let dir = PathBuf::from(row["worktree"].as_str().unwrap());
            let branch = row["branch"].as_str().unwrap();
            if git(&dir, &["symbolic-ref", "--quiet", "HEAD"]).ok()
                != Some(format!("refs/heads/{branch}"))
                || git(
                    &dir,
                    &["merge-base", "--is-ancestor", "HEAD", &merged_heads[branch]],
                )
                .is_err()
            {
                row["action"] = json!("skip");
                row["reason"] = json!("branch or tip changed before removal");
                continue;
            }
            if worktree_in_use(&dir).unwrap_or(true) {
                row["action"] = json!("skip");
                row["reason"] = json!("in use or use unknown");
                continue;
            }
            if skill_linked(home, &dir).unwrap_or(true) {
                row["action"] = json!("skip");
                row["reason"] = json!("referenced by skill symlink or unknown");
                continue;
            }
            if git(&dir, &["status", "--porcelain"])
                .map(|s| !s.is_empty())
                .unwrap_or(true)
            {
                row["action"] = json!("skip");
                row["reason"] = json!("dirty (changed before removal)");
                continue;
            }
            match command(
                "git",
                &["worktree", "remove", dir.to_str().unwrap_or("")],
                &repo,
            ) {
                Ok(o) if o.status.success() => row["action"] = json!("removed"),
                Ok(o) => {
                    row["action"] = json!("skip");
                    row["reason"] = json!(String::from_utf8_lossy(&o.stderr).trim());
                }
                Err(e) => {
                    row["action"] = json!("skip");
                    row["reason"] = json!(e.to_string());
                }
            }
        }
        let branches: HashSet<String> = rows
            .iter()
            .filter(|r| r["action"] == "branch" || r["action"] == "removed")
            .filter_map(|r| r["branch"].as_str().map(str::to_owned))
            .collect();
        for b in branches {
            let siblings: Vec<&Value> = rows
                .iter()
                .filter(|r| r["branch"] == b && !r["worktree"].as_str().unwrap_or("").is_empty())
                .collect();
            if siblings.iter().any(|r| r["action"] != "removed") {
                continue;
            }
            let Some(merged) = merged_heads.get(&b) else {
                continue;
            };
            let tip = git(&repo, &["rev-parse", &format!("refs/heads/{b}")]).ok();
            if let Some(tip) = tip {
                if tip != *merged
                    && git(&repo, &["merge-base", "--is-ancestor", &tip, merged]).is_err()
                {
                    for r in rows.iter_mut().filter(|r| {
                        r["branch"] == b
                            && ["branch", "removed"].contains(&r["action"].as_str().unwrap_or(""))
                    }) {
                        r["action"] = json!("skip");
                        r["reason"] = json!("local commits added before branch removal");
                    }
                    continue;
                }
                if command("git", &["branch", "-D", &b], &repo)
                    .map(|o| !o.status.success())
                    .unwrap_or(true)
                {
                    continue;
                }
            }
            for r in rows.iter_mut().filter(|r| {
                r["branch"] == b
                    && ["branch", "removed"].contains(&r["action"].as_str().unwrap_or(""))
            }) {
                r["action"] = json!("removed");
            }
        }
    }
    if as_json {
        println!("{}", serde_json::to_string_pretty(&rows).unwrap());
    } else {
        println!(
            "{}",
            if apply {
                "Applied"
            } else {
                "Dry run. --apply recalculates targets. Review ignored files before cleanup."
            }
        );
        for r in rows {
            println!(
                "{:<8} {}{}  {}",
                r["action"].as_str().unwrap_or(""),
                r["branch"].as_str().unwrap_or(""),
                r["worktree"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(|s| format!("  {s}"))
                    .unwrap_or_default(),
                r["reason"].as_str().unwrap_or("")
            );
        }
    }
    0
}

fn worktree_in_use(target: &Path) -> Result<bool, String> {
    if !cfg!(target_os = "linux") {
        return Ok(true);
    }
    for entry in fs::read_dir("/proc").map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if !entry
            .file_name()
            .to_string_lossy()
            .bytes()
            .all(|b| b.is_ascii_digit())
        {
            continue;
        }
        match fs::canonicalize(entry.path().join("cwd")) {
            Ok(path) if path == target || path.starts_with(target) => return Ok(true),
            Ok(_) => {}
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::PermissionDenied
                ) => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(false)
}

fn skill_linked(home: &Path, target: &Path) -> Result<bool, String> {
    fn visit(directory: &Path, target: &Path) -> Result<bool, String> {
        for item in fs::read_dir(directory).map_err(|e| e.to_string())? {
            let item = item.map_err(|e| e.to_string())?;
            let path = item.path();
            let ty = item.file_type().map_err(|e| e.to_string())?;
            if ty.is_symlink() {
                let link = fs::canonicalize(&path).map_err(|e| e.to_string())?;
                if link == target || link.starts_with(target) {
                    return Ok(true);
                }
            } else if ty.is_dir() && visit(&path, target)? {
                return Ok(true);
            }
        }
        Ok(false)
    }
    for rel in [".claude/skills", ".agents/skills", ".codex/skills"] {
        let root = home.join(rel);
        if !root.exists() {
            continue;
        }
        if fs::symlink_metadata(&root)
            .map_err(|e| e.to_string())?
            .file_type()
            .is_symlink()
        {
            let link = fs::canonicalize(&root).map_err(|e| e.to_string())?;
            if link == target || link.starts_with(target) {
                return Ok(true);
            }
        }
        if visit(&root, target)? {
            return Ok(true);
        }
    }
    Ok(false)
}
