pub(crate) mod admission;
mod git;
mod mutation;
mod operator;
pub(crate) mod parse;
mod paths;

use std::cell::OnceCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use operator::{option, Invocation, Kind};
use parse::{Dialect, Statement, Word};

pub(crate) use mutation::{mutates, mutates_with_shell};

type Finding = (&'static str, &'static str, &'static str);

const OPERATOR: Finding = (
    "operator-command",
    "block",
    "Only an operator may change AWB policy, trust, identity mode, or the installed runtime.",
);
const OPERATOR_PARSE: &str = "Could not verify the AWB command. Use literal AWB arguments and separate npm exec arguments with --.";
const POLLING: Finding = (
    "github-polling",
    "advisory",
    "This command waits on GitHub and may consume API quota. Use the PR watcher when available.",
);
const POLICY_ERROR: Finding = (
    "policy-error",
    "error",
    "Could not evaluate part of the AWB policy.",
);
const OSTROM: Finding = ("ostrom-connect", "block", "Direct `ostrom connect` (pairing or daemon) is disabled in the shell hook. Use the approved connection workflow.");
const GH_JQ: Finding = (
    "github-jq-secret",
    "block",
    "GitHub API filters cannot read the shell environment or local jq inputs.",
);

#[cfg(test)]
pub(crate) fn inspect(command: &str, cwd: &Path) -> Vec<Finding> {
    inspect_with_dialect(command, cwd, None, "posix")
}

pub(crate) fn inspect_with_context(
    command: &str,
    cwd: &Path,
    workers: Option<&Path>,
    powershell: bool,
) -> Vec<Finding> {
    inspect_with_dialect(
        command,
        cwd,
        workers,
        if powershell { "powershell" } else { "posix" },
    )
}

pub(crate) fn inspect_with_dialect(
    command: &str,
    cwd: &Path,
    workers: Option<&Path>,
    dialect: &str,
) -> Vec<Finding> {
    inspect_with_admission(command, cwd, workers, dialect).0
}

pub(crate) fn inspect_with_admission(
    command: &str,
    cwd: &Path,
    workers: Option<&Path>,
    dialect: &str,
) -> (Vec<Finding>, admission::Commands) {
    let absolute = if cwd.is_absolute() {
        cwd.to_path_buf()
    } else {
        std::env::current_dir().map_or_else(|_| cwd.to_path_buf(), |here| here.join(cwd))
    };
    let mut scan = Scan::new(&absolute, workers, true);
    let dialect = Dialect::from_name(dialect);
    scan.script(command, dialect, Location::new(Some(absolute.clone())), 0);
    // Path guards run first, with advisories and errors retained independently.
    scan.findings.sort_by_key(|(rule, _, _)| match *rule {
        "exception-state" => 0,
        "one-shot-state" => 1,
        "protected-config-write" => 2,
        "ostrom-connect" => 3,
        "protected-branch-push" | "protected-branch-reset" | "force-push" => 4,
        "github-jq-secret" => 5,
        _ => 6,
    });
    let mut unique = Vec::new();
    for finding in scan.findings {
        if !unique.contains(&finding) {
            unique.push(finding);
        }
    }
    (unique, scan.admission)
}

fn inspect_nested_git_alias(body: &str, cwd: Option<&Path>) -> Vec<Finding> {
    let fallback = std::env::current_dir().unwrap_or_default();
    let mut scan = Scan::new(cwd.unwrap_or(&fallback), None, false);
    scan.script(
        body,
        Dialect::Posix,
        Location::new(cwd.map(Path::to_owned)),
        1,
    );
    scan.findings
}

fn executable(word: &str) -> String {
    let basename = word
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    for extension in [".exe", ".cmd", ".bat", ".ps1"] {
        if let Some(name) = basename.strip_suffix(extension) {
            return name.to_owned();
        }
    }
    basename
}

fn home() -> Option<PathBuf> {
    let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var_os(key)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn expand_home(path: &str) -> PathBuf {
    for prefix in ["~", "$HOME", "${HOME}"] {
        if let Some(suffix) = path.strip_prefix(prefix) {
            if suffix.is_empty()
                || suffix.starts_with('/')
                || (cfg!(windows) && suffix.starts_with('\\'))
            {
                if let Some(home) = home() {
                    return home.join(suffix.trim_start_matches(if cfg!(windows) {
                        &['/', '\\'][..]
                    } else {
                        &['/'][..]
                    }));
                }
            }
        }
    }
    PathBuf::from(path)
}

fn assignment(word: &str) -> Option<(&str, &str)> {
    let (name, value) = word.split_once('=')?;
    let mut bytes = name.bytes();
    if bytes
        .next()
        .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        Some((name, value))
    } else {
        None
    }
}

fn arg(words: &[Word], index: usize) -> &str {
    words.get(index).map_or("", |word| word.text.as_str())
}

fn directory_from(current: Option<&Path>, word: &Word) -> Option<PathBuf> {
    // The home prefixes are the only variable forms the hook can resolve directly.
    let resolved = expand_home(&word.text);
    if (word.dynamic && resolved.as_path() == Path::new(&word.text))
        || word.text.is_empty()
        || word.text.starts_with('-')
        || resolved.starts_with("~")
    {
        return None;
    }
    if resolved.is_absolute() {
        Some(resolved)
    } else {
        current.map(|dir| dir.join(resolved))
    }
}

#[derive(Clone)]
struct Location {
    cwd: Option<PathBuf>,
    path_cwd: PathBuf,
    cdpath: bool,
    conditional: bool,
    previous_cd: bool,
    git_env_changed: bool,
}

impl Location {
    fn new(cwd: Option<PathBuf>) -> Self {
        let path_cwd = cwd
            .clone()
            .unwrap_or_else(|| std::env::current_dir().unwrap_or_default());
        Self {
            cwd,
            path_cwd,
            cdpath: std::env::var_os("CDPATH").is_some_and(|value| !value.is_empty()),
            conditional: false,
            previous_cd: false,
            git_env_changed: false,
        }
    }
}

struct Call<'a> {
    words: &'a [Word],
    cwd: Option<PathBuf>,
    path_cwd: PathBuf,
    assignments: Vec<&'a Word>,
    uncertain_git: bool,
    opaque: bool,
    nohup: bool,
}

const SUDO_VALUES: &[&str] = &[
    "-C",
    "-D",
    "-g",
    "-h",
    "-p",
    "-R",
    "-r",
    "-t",
    "-T",
    "-u",
    "--chdir",
    "--chroot",
    "--close-from",
    "--command-timeout",
    "--group",
    "--host",
    "--prompt",
    "--role",
    "--type",
    "--user",
];

fn wrapper_directory(call: &mut Call<'_>, word: &Word) {
    let path = directory_from(Some(&call.path_cwd), word);
    if let Some(path) = path {
        call.path_cwd = path;
    }
    call.cwd = directory_from(call.cwd.as_deref(), word);
}

fn unwrap<'a>(words: &'a [Word], location: &Location, dialect: Dialect) -> Call<'a> {
    let mut call = Call {
        words,
        cwd: location.cwd.clone(),
        path_cwd: location.path_cwd.clone(),
        assignments: Vec::new(),
        uncertain_git: location.git_env_changed,
        opaque: false,
        nohup: false,
    };
    while let Some(program) = call.words.first() {
        if assignment(&program.text).is_some() && dialect != Dialect::Cmd {
            call.assignments.push(program);
            call.words = &call.words[1..];
            continue;
        }
        let words = call.words;
        let name = executable(&program.text);
        let mut index = 1;
        match name.as_str() {
            "env" => {
                while arg(words, index).starts_with('-') {
                    let word = &words[index];
                    index += 1;
                    match option(&word.text) {
                        ("--", _) => break,
                        ("-u" | "--unset", None) => {
                            call.uncertain_git = true;
                            index += 1;
                        }
                        ("-C" | "--chdir", None) => {
                            if let Some(directory) = words.get(index) {
                                wrapper_directory(&mut call, directory);
                            }
                            index += 1;
                        }
                        ("--chdir", Some(directory)) => wrapper_directory(
                            &mut call,
                            &Word {
                                text: directory.into(),
                                dynamic: word.dynamic,
                                ..Word::default()
                            },
                        ),
                        ("-i" | "--ignore-environment" | "-" | "--unset", _) => {
                            call.uncertain_git = true
                        }
                        (flag, _) if flag.starts_with("-C") && flag.len() > 2 => wrapper_directory(
                            &mut call,
                            &Word {
                                text: flag[2..].into(),
                                dynamic: word.dynamic,
                                ..Word::default()
                            },
                        ),
                        (flag, _) if flag.starts_with("-u") && flag.len() > 2 => {
                            call.uncertain_git = true
                        }
                        _ => {
                            call.opaque = true;
                            return call;
                        }
                    }
                }
            }
            "sudo" => {
                call.uncertain_git = true;
                while arg(words, index).starts_with('-') {
                    let word = &words[index];
                    let (flag, inline) = option(&word.text);
                    index += 1;
                    if flag == "--" {
                        break;
                    }
                    if matches!(
                        flag,
                        "-l" | "--list" | "-v" | "--validate" | "-K" | "--remove-timestamp"
                    ) {
                        index = words.len();
                        break;
                    }
                    if matches!(flag, "-D" | "--chdir") {
                        if let Some(directory) = inline {
                            wrapper_directory(
                                &mut call,
                                &Word {
                                    text: directory.into(),
                                    dynamic: word.dynamic,
                                    ..Word::default()
                                },
                            );
                        } else if let Some(directory) = words.get(index) {
                            wrapper_directory(&mut call, directory);
                        }
                    }
                    let combined = flag.strip_prefix('-').is_some_and(|short| {
                        short.len() > 1
                            && short.as_bytes()[..short.len() - 1]
                                .iter()
                                .copied()
                                .all(|flag| b"nSEk".contains(&flag))
                            && short
                                .as_bytes()
                                .last()
                                .is_some_and(|flag| b"CDghpRrtTu".contains(flag))
                    });
                    if inline.is_none() && (SUDO_VALUES.contains(&flag) || combined) {
                        index += 1;
                    }
                }
            }
            "timeout" => {
                while arg(words, index).starts_with('-') {
                    let (flag, value) = option(arg(words, index));
                    index += 1;
                    match flag {
                        "--" => break,
                        "-k" | "--kill-after" | "-s" | "--signal" => {
                            index += usize::from(value.is_none())
                        }
                        "--foreground" | "--preserve-status" | "-v" | "--verbose" => {}
                        _ if flag.starts_with("-k") || flag.starts_with("-s") => {}
                        _ => {
                            call.opaque = true;
                            return call;
                        }
                    }
                }
                let duration = arg(words, index).trim_end_matches(['s', 'm', 'h', 'd']);
                if duration.parse::<f64>().is_err() {
                    call.opaque = true;
                    return call;
                }
                index += 1;
            }
            "command" => {
                if matches!(arg(words, index), "-v" | "-V") {
                    return call;
                }
                index += usize::from(arg(words, index) == "-p");
                index += usize::from(arg(words, index) == "--");
            }
            "exec" => {
                while matches!(arg(words, index), "-a" | "-c" | "-l") {
                    match arg(words, index) {
                        "-a" => index += 2,
                        "-c" => {
                            call.uncertain_git = true;
                            index += 1;
                        }
                        _ => index += 1,
                    }
                }
                index += usize::from(arg(words, index) == "--");
            }
            "time" | "nohup" => {
                call.nohup |=
                    name == "nohup" && !matches!(arg(words, index), "--help" | "--version");
                index += usize::from(name == "time" && arg(words, index) == "-p");
                index += usize::from(arg(words, index) == "--");
            }
            "call" if dialect == Dialect::Cmd => {}
            _ => return call,
        }
        call.words = words.get(index..).unwrap_or_default();
    }
    call
}

fn interpreter(name: &str) -> bool {
    matches!(
        name,
        "bash" | "sh" | "zsh" | "dash" | "ksh" | "pwsh" | "powershell" | "cmd"
    )
}

fn inline_shell(name: &str, args: &[Word], dialect: Dialect) -> Option<(String, Dialect)> {
    if name == "eval" {
        return Some((
            args.iter()
                .map(|word| word.text.as_str())
                .collect::<Vec<_>>()
                .join(" "),
            dialect,
        ));
    }
    if !interpreter(name) {
        return None;
    }
    let target = match name {
        "cmd" => Dialect::Cmd,
        "pwsh" | "powershell" => Dialect::PowerShell,
        _ => Dialect::Posix,
    };
    let index = args
        .iter()
        .take_while(|word| {
            word.text
                .starts_with(if target == Dialect::Cmd { '/' } else { '-' })
        })
        .position(|word| match target {
            Dialect::Cmd => matches!(word.text.to_ascii_lowercase().as_str(), "/c" | "/k"),
            Dialect::PowerShell => matches!(
                word.text.to_ascii_lowercase().as_str(),
                "-c" | "-command" | "-commandwithargs"
            ),
            Dialect::Posix => word.text.strip_prefix('-').is_some_and(|flag| {
                flag.contains('c') && flag.bytes().all(|byte| byte.is_ascii_alphabetic())
            }),
        })?;
    let start = index + if arg(args, index + 1) == "--" { 2 } else { 1 };
    if target == Dialect::Posix {
        Some((args.get(start)?.text.clone(), target))
    } else {
        Some((
            args.get(start..)?
                .iter()
                .map(|word| word.text.as_str())
                .collect::<Vec<_>>()
                .join(" "),
            target,
        ))
    }
}

fn shell_input(
    statements: &[Statement],
    index: usize,
    name: &str,
    dialect: Dialect,
    location: &Location,
) -> bool {
    if interpreter(name) {
        return true;
    }
    if name != "cat" {
        return false;
    }
    let mut end = index;
    while matches!(statements[end].after.as_str(), "|" | "|&") && end + 1 < statements.len() {
        end += 1;
        let call = unwrap(&statements[end].words, location, dialect);
        if interpreter(&executable(arg(call.words, 0))) {
            return true;
        }
    }
    false
}

fn operator_kind(words: &[Word], dialect: Dialect, location: &Location) -> Option<Kind> {
    let mut pending = vec![(words, false)];
    let mut result = None;
    while let Some((words, candidate)) = pending.pop() {
        let call = unwrap(words, location, dialect);
        if call.opaque
            && call
                .words
                .iter()
                .skip(1)
                .any(|word| operator::mentions(&word.text))
        {
            return Some(Kind::Invalid);
        }
        // A call to a thermal gate is a wrapper around the child argv.
        let kind = match operator::invocation(call.words) {
            None => None,
            Some(Invocation::Classified(kind)) => Some(kind),
            Some(Invocation::Candidate(candidates)) => {
                for args in candidates {
                    if let Some(child) = operator::thermal_args(args).and_then(operator::gate) {
                        pending.push((child, true));
                    } else if operator::classify(args).is_some_and(|kind| kind != Kind::GeneralHelp)
                    {
                        return Some(Kind::Invalid);
                    }
                }
                None
            }
            Some(Invocation::Gate(args)) => {
                if let Some(child) = operator::gate(args) {
                    pending.push((child, candidate));
                }
                None
            }
            Some(Invocation::Known(args)) => {
                if let Some(child) = operator::thermal_args(args).and_then(operator::gate) {
                    pending.push((child, candidate));
                    None
                } else {
                    operator::classify(args)
                }
            }
        };
        if let Some(kind) = kind {
            if kind == Kind::Invalid || (candidate && kind != Kind::GeneralHelp) {
                return Some(Kind::Invalid);
            }
            if !candidate {
                result = Some(kind);
            }
        }
    }
    result
}

fn ostrom_connect(args: &[Word]) -> bool {
    let mut index = 0;
    while arg(args, index).starts_with('-') {
        let (flag, inline) = option(arg(args, index));
        index += 1;
        match flag {
            "--json" => {}
            "--db" | "--socket" if inline.is_some() => {}
            "--db" | "--socket" => {
                if arg(args, index).is_empty() || arg(args, index).starts_with('-') {
                    return true;
                }
                index += 1;
            }
            _ => return args[index..].iter().any(|word| word.text == "connect"),
        }
    }
    arg(args, index) == "connect"
}

fn sensitive_jq(filter: &str) -> bool {
    let mut chars = filter.char_indices().peekable();
    let mut previous = '\0';
    while let Some((offset, character)) = chars.next() {
        if character == '"' {
            while let Some((_, part)) = chars.next() {
                if part == '\\' {
                    chars.next();
                } else if part == '"' {
                    break;
                }
            }
        } else if character == '$' {
            let rest = filter[offset + 1..].trim_start();
            if ["ENV", "__loc__", "__prog_args"].iter().any(|name| {
                rest.strip_prefix(*name).is_some_and(|suffix| {
                    !suffix.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
                })
            }) {
                return true;
            }
        } else if (character.is_ascii_alphabetic() || character == '_')
            && !(previous.is_ascii_alphanumeric() || matches!(previous, '_' | '.' | '$'))
        {
            let word = filter[offset..]
                .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .next()
                .unwrap_or_default();
            let field = filter[..offset].trim_end().ends_with('{')
                && filter[offset + word.len()..].trim_start().starts_with('}');
            if !field
                && matches!(
                    word,
                    "env"
                        | "input"
                        | "inputs"
                        | "debug"
                        | "stderr"
                        | "input_filename"
                        | "input_line_number"
                        | "halt_error"
                        | "halt"
                        | "import"
                        | "include"
                        | "get_search_list"
                )
            {
                return true;
            }
        }
        previous = character;
    }
    false
}

fn github(name: &str, args: &[Word], findings: &mut Vec<Finding>) -> u8 {
    if name == "sleep" {
        return 1;
    }
    if name != "gh" {
        return 0;
    }
    let group = arg(args, 0);
    let operation = arg(args, 1);
    if (group == "run" && operation == "watch")
        || (group == "pr"
            && operation == "checks"
            && args
                .iter()
                .skip(2)
                .take_while(|word| word.text != "--")
                .any(|word| matches!(option(&word.text).0, "-w" | "--watch")))
    {
        findings.push(POLLING);
    }
    if group == "api" {
        for (index, word) in args
            .iter()
            .enumerate()
            .skip(1)
            .take_while(|(_, word)| word.text != "--")
        {
            let (flag, inline) = option(&word.text);
            if matches!(flag, "-q" | "--jq")
                && sensitive_jq(inline.unwrap_or_else(|| arg(args, index + 1)))
            {
                findings.push(GH_JQ);
            }
        }
    }
    2
}

fn github_read_api(args: &[Word]) -> bool {
    let mut path = false;
    let mut index = 0;
    while index < args.len() {
        let word = &args[index];
        let arg = word.text.as_str();
        index += 1;
        if word.dynamic || arg.contains(|c: char| c.is_control() || matches!(c, '$' | '\\' | '`')) {
            return false;
        }
        if !arg.starts_with('-') {
            let (endpoint, query) = arg
                .split_once('?')
                .map_or((arg, None), |(endpoint, query)| (endpoint, Some(query)));
            let endpoint = endpoint.strip_prefix('/').unwrap_or(endpoint);
            if path
                || endpoint.eq_ignore_ascii_case("graphql")
                || !endpoint.split('/').all(|segment| {
                    !matches!(segment, "" | "." | "..")
                        && segment
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
                })
                || query.is_some_and(|query| {
                    !query.bytes().all(|byte| {
                        byte.is_ascii_alphanumeric() || b"._~/%?:=,@+&-".contains(&byte)
                    })
                })
            {
                return false;
            }
            path = true;
            continue;
        }
        if matches!(
            arg,
            "--paginate" | "--slurp" | "--include" | "-i" | "--silent"
        ) {
            continue;
        }
        let (flag, inline) = option(arg);
        let value = match inline {
            Some(value) if flag.starts_with("--") => value,
            Some(_) => return false,
            None => {
                let Some(value) = args.get(index).filter(|word| !word.dynamic) else {
                    return false;
                };
                index += 1;
                &value.text
            }
        };
        if value.is_empty()
            || value.starts_with('-')
            || value.contains(|c: char| c.is_control() || matches!(c, '$' | '\\' | '`'))
        {
            return false;
        }
        let safe = match flag {
            "-X" | "--method" => value == "GET",
            "-q" | "--jq" => !sensitive_jq(value),
            "--cache" => {
                let mut remaining = value;
                while !remaining.is_empty() {
                    let unit = remaining.trim_start_matches(|c: char| c.is_ascii_digit());
                    if unit.len() == remaining.len() {
                        return false;
                    }
                    let Some(rest) = ["ns", "us", "ms", "s", "m", "h"]
                        .iter()
                        .find_map(|suffix| unit.strip_prefix(*suffix))
                    else {
                        return false;
                    };
                    remaining = rest;
                }
                true
            }
            "-H" => value.split_once(':').is_some_and(|(name, kind)| {
                name.eq_ignore_ascii_case("accept")
                    && matches!(
                        kind.strip_prefix(' ').unwrap_or(kind),
                        "application/vnd.github+json"
                            | "application/vnd.github.raw+json"
                            | "application/vnd.github.v3+json"
                            | "application/vnd.github.diff"
                            | "application/vnd.github.patch"
                            | "application/json"
                    )
            }),
            _ => false,
        };
        if !safe {
            return false;
        }
    }
    path
}

struct Scan<'a> {
    base: &'a Path,
    workers: Option<&'a Path>,
    paths: OnceCell<paths::Protected>,
    findings: Vec<Finding>,
    git: git::State,
    admission: admission::Commands,
}

impl<'a> Scan<'a> {
    fn new(base: &'a Path, workers: Option<&'a Path>, aliases: bool) -> Self {
        Self {
            base,
            workers,
            paths: OnceCell::new(),
            findings: Vec::new(),
            git: git::State::new(aliases),
            admission: admission::Commands::default(),
        }
    }

    fn script(
        &mut self,
        source: &str,
        dialect: Dialect,
        mut location: Location,
        depth: usize,
    ) -> u8 {
        if depth > 64 {
            self.admission.incomplete(source);
            self.findings.push(POLICY_ERROR);
            if operator::mentions(source) {
                self.findings
                    .push(("operator-command-error", "error", OPERATOR_PARSE));
                self.findings
                    .push(("operator-command", "block", OPERATOR_PARSE));
            }
            return 0;
        }
        let parsed = parse::parse(source, dialect);
        let mut scope: Vec<(usize, Location)> = Vec::new();
        let mut loop_activity = HashMap::new();
        let mut script_activity = 0;
        let mut saw_operator = false;
        if let Some(first) = parsed.statements.first() {
            if source.trim_start_matches([' ', '\t']).starts_with("gh")
                && arg(&first.words, 0) == "gh"
                && arg(&first.words, 1) == "api"
                && (parsed.incomplete
                    || parsed.statements.len() != 1
                    || !first.after.is_empty()
                    || !first.redirects.is_empty()
                    || !github_read_api(&first.words[2..]))
            {
                self.findings.push(("github-api-shape", "advisory", ""));
            }
        }
        for (index, statement) in parsed.statements.iter().enumerate() {
            let common = scope
                .iter()
                .zip(&statement.groups)
                .take_while(|((id, _), next)| id == *next)
                .count();
            while scope.len() > common {
                if let Some((_, previous)) = scope.pop() {
                    location = previous;
                }
            }
            for id in &statement.groups[common..] {
                scope.push((*id, location.clone()));
            }
            if location.conditional && statement.before != "&&" {
                location.cwd = None;
                location.conditional = false;
            }
            let call = unwrap(&statement.words, &location, dialect);
            self.admission.codex.observe(
                source,
                dialect,
                &parsed,
                index,
                call.words,
                call.cwd.as_deref(),
                depth,
            );
            let name = executable(arg(call.words, 0));
            let args = call.words.get(1..).unwrap_or_default();
            self.admission.observe(&statement.words, &name, args);
            self.admission.automation |= call.nohup;
            let scoped = depth > 0 || !statement.groups.is_empty();
            let uncertain_operator = parsed.incomplete
                || scoped
                || statement.words.iter().any(|word| word.dynamic)
                || statement
                    .redirects
                    .iter()
                    .any(|redirect| redirect.target.dynamic && redirect.document.is_none());
            if let Some(kind) = operator_kind(&statement.words, dialect, &location) {
                saw_operator = true;
                if uncertain_operator || kind == Kind::Invalid {
                    self.findings
                        .push(("operator-command-error", "error", OPERATOR_PARSE));
                    self.findings
                        .push(("operator-command", "block", OPERATOR_PARSE));
                } else if kind == Kind::Mutation {
                    self.findings.push(OPERATOR);
                }
            }
            if name == "git" {
                self.git.inspect(
                    call.words,
                    call.cwd.clone(),
                    &call.assignments,
                    call.uncertain_git || call.cwd.is_none(),
                    &mut self.findings,
                );
            } else if name == "ostrom" && ostrom_connect(args) {
                self.findings.push(OSTROM);
            }
            if !statement.redirects.is_empty()
                || matches!(
                    name.as_str(),
                    "cp" | "install"
                        | "ln"
                        | "copy-item"
                        | "dd"
                        | "chmod"
                        | "chown"
                        | "chgrp"
                        | "mkdir"
                        | "mv"
                        | "rm"
                        | "rmdir"
                        | "tee"
                        | "touch"
                        | "truncate"
                        | "unlink"
                        | "add-content"
                        | "clear-content"
                        | "move-item"
                        | "new-item"
                        | "out-file"
                        | "remove-item"
                        | "rename-item"
                        | "set-acl"
                        | "set-content"
                        | "sed"
                )
            {
                let paths = self
                    .paths
                    .get_or_init(|| paths::Protected::new(self.base, self.workers));
                paths.inspect(
                    &name,
                    args,
                    &statement.redirects,
                    &call.path_cwd,
                    &mut self.findings,
                );
                if call.cwd.is_none() && call.path_cwd.as_path() != self.base {
                    paths.inspect(
                        &name,
                        args,
                        &statement.redirects,
                        self.base,
                        &mut self.findings,
                    );
                }
            }
            let child_location = Location {
                cwd: call.cwd.clone(),
                path_cwd: call.path_cwd.clone(),
                git_env_changed: call.uncertain_git
                    || call.assignments.iter().any(|word| {
                        assignment(&word.text).is_some_and(|(key, _)| git::context_variable(key))
                    }),
                ..location.clone()
            };
            let mut activity = github(&name, args, &mut self.findings);
            for word in statement.words.iter().chain(
                statement
                    .redirects
                    .iter()
                    .filter(|redirect| redirect.document.is_none())
                    .map(|redirect| &redirect.target),
            ) {
                for body in &word.scripts {
                    activity |= self.script(body, dialect, location.clone(), depth + 1);
                }
            }
            if let Some((body, dialect)) = inline_shell(&name, args, dialect) {
                activity |= self.script(&body, dialect, child_location.clone(), depth + 1);
            }
            for redirect in &statement.redirects {
                if let Some(body) = &redirect.document {
                    if !redirect.target.literal {
                        for nested in parse::document_expansions(body) {
                            activity |=
                                self.script(&nested, Dialect::Posix, location.clone(), depth + 1);
                        }
                    }
                    if shell_input(&parsed.statements, index, &name, dialect, &location) {
                        activity |=
                            self.script(body, Dialect::Posix, child_location.clone(), depth + 1);
                    }
                } else if redirect.op == "<<<" && interpreter(&name) {
                    activity |= self.script(
                        &redirect.target.text,
                        Dialect::Posix,
                        child_location.clone(),
                        depth + 1,
                    );
                }
            }
            for id in &statement.loops {
                *loop_activity.entry(*id).or_insert(0) |= activity;
            }
            script_activity |= activity;
            update_location(&mut location, statement, &call, &name, args);
        }
        if loop_activity.values().any(|activity| *activity == 3) {
            self.findings.push(POLLING);
        }
        if parsed.incomplete {
            self.admission.incomplete(source);
            if !saw_operator && operator::mentions(source) && parsed.statements.is_empty() {
                self.findings
                    .push(("operator-command-error", "error", OPERATOR_PARSE));
                self.findings
                    .push(("operator-command", "block", OPERATOR_PARSE));
            }
            self.findings.push(POLICY_ERROR);
        }
        script_activity
    }
}

fn update_location(
    location: &mut Location,
    statement: &Statement,
    call: &Call<'_>,
    name: &str,
    args: &[Word],
) {
    // Prefix assignments are scoped to the command unless there is no command.
    if call.words.is_empty() || matches!(name, "export" | "unset") {
        let settings: Vec<&Word> = if name.is_empty() {
            call.assignments.clone()
        } else {
            args.iter().collect()
        };
        for word in settings {
            let (key, value) = assignment(&word.text).unwrap_or((&word.text, ""));
            location.git_env_changed |= git::context_variable(key);
            if key == "CDPATH" {
                location.cdpath = !value.is_empty();
            }
        }
    }
    if matches!(name, "cd" | "chdir" | "set-location")
        && call.words.len() == statement.words.len() - call.assignments.len()
    {
        let first = arg(args, 0);
        let option = matches!(first, "--" | "-L" | "-P" | "-LiteralPath" | "-Path");
        let operands = &args[usize::from(option)..];
        let target = if let [word] = operands {
            if let Some(path) = directory_from(Some(&location.path_cwd), word) {
                location.path_cwd = path;
            }
            let cdpath = call
                .assignments
                .iter()
                .rev()
                .find_map(|word| {
                    let (key, value) = assignment(&word.text)?;
                    (key == "CDPATH").then_some(!value.is_empty())
                })
                .unwrap_or(location.cdpath);
            let literal_path = expand_home(&word.text);
            let searchable = cdpath
                && !literal_path.is_absolute()
                && !word.text.starts_with("./")
                && !word.text.starts_with("../")
                && !matches!(word.text.as_str(), "." | "..");
            if statement.conditional
                || searchable
                || matches!(statement.before.as_str(), "||" | "|" | "|&")
                || matches!(statement.after.as_str(), "||" | "|" | "|&" | "&")
            {
                None
            } else {
                directory_from(location.cwd.as_deref(), word).and_then(|path| {
                    let path = if first == "-P" {
                        path.canonicalize().ok()?
                    } else {
                        logical(path)
                    };
                    path.is_dir().then_some(path)
                })
            }
        } else {
            None
        };
        location.conditional |=
            statement.before == "&&" && !location.previous_cd && target != location.cwd;
        location.previous_cd = target.is_some();
        location.cwd = target;
    } else {
        location.previous_cd = false;
        if matches!(
            name,
            "pushd" | "popd" | "push-location" | "pop-location" | "eval"
        ) {
            location.cwd = None;
        }
    }
}

fn logical(path: PathBuf) -> PathBuf {
    let mut result = PathBuf::new();
    for component in path.components() {
        if component == std::path::Component::ParentDir {
            result.pop();
        } else {
            result.push(component);
        }
    }
    result
}

#[cfg(test)]
mod tests;
