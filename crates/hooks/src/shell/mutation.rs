use std::path::{Component, Path};

use super::{
    arg, executable, git, github_read_api, home, inline_shell, interpreter, operator,
    parse::{self, Dialect, Parsed, Redirect},
    paths, shell_input, unwrap, Location, Word,
};

/// Classifies a shell tool call using its default shell settings.
pub(crate) fn mutates(command: &str, dialect: &str, allow_memory_redirect: bool) -> bool {
    mutates_with_shell(command, dialect, allow_memory_redirect, true)
}

/// Literal GitHub API and operator reads require the default shell settings.
pub(crate) fn mutates_with_shell(
    command: &str,
    dialect: &str,
    allow_memory_redirect: bool,
    default_shell: bool,
) -> bool {
    let dialect = Dialect::from_name(dialect);
    let location = Location::new(None);
    if dialect != Dialect::Posix {
        return !windows_read(command, dialect, default_shell, &location);
    }
    mutates_script(
        command,
        dialect,
        allow_memory_redirect,
        default_shell,
        &location,
        0,
    )
}

fn mutates_script(
    command: &str,
    dialect: Dialect,
    allow_memory_redirect: bool,
    default_shell: bool,
    location: &Location,
    depth: usize,
) -> bool {
    if depth > 64 {
        return true;
    }
    if github_api_prefix(command) {
        return !default_shell
            || !literal_github_api(command, dialect != Dialect::Posix || cfg!(windows));
    }

    let parsed = parse::parse(command, dialect);
    parsed.incomplete
        || parsed
            .statements
            .iter()
            .enumerate()
            .any(|(index, statement)| {
                let nested = |body: &str, dialect, allow_memory_redirect| {
                    mutates_script(
                        body,
                        dialect,
                        allow_memory_redirect,
                        true,
                        location,
                        depth + 1,
                    )
                };
                let call = unwrap(&statement.words, location, dialect);
                let name = executable(arg(call.words, 0));
                let args = call.words.get(1..).unwrap_or_default();
                let word_mutates = |word: &Word| {
                    word.output_substitution
                        || word
                            .scripts
                            .iter()
                            .any(|body| nested(body.as_str(), dialect, false))
                };
                call.opaque
                    || command_mutates(&name, call.words, statement.words.len())
                    || statement.words.iter().any(word_mutates)
                    || inline_shell(&name, args, dialect).is_some_and(|(body, dialect)| {
                        nested(&body, dialect, allow_memory_redirect)
                    })
                    || statement.redirects.iter().any(|redirect| {
                        if output_redirect(redirect, allow_memory_redirect) {
                            return true;
                        }
                        if let Some(body) = &redirect.document {
                            (!redirect.target.literal
                                && parse::document_expansions(body)
                                    .iter()
                                    .any(|body| nested(body.as_str(), Dialect::Posix, false)))
                                || (shell_input(
                                    &parsed.statements,
                                    index,
                                    &name,
                                    dialect,
                                    location,
                                ) && nested(
                                    body.as_str(),
                                    Dialect::Posix,
                                    allow_memory_redirect,
                                ))
                        } else {
                            word_mutates(&redirect.target)
                                || (redirect.op == "<<<"
                                    && interpreter(&name)
                                    && nested(
                                        redirect.target.text.as_str(),
                                        Dialect::Posix,
                                        allow_memory_redirect,
                                    ))
                        }
                    })
            })
}

fn command_mutates(name: &str, words: &[Word], original_count: usize) -> bool {
    let operation = arg(words, 1);
    let args = words.get(1..).unwrap_or_default();
    match name {
        "git" => git::mutates(words),
        "chmod" | "chown" | "chgrp" | "mkdir" | "mv" | "rm" | "rmdir" | "tee" | "touch"
        | "truncate" | "unlink" | "add-content" | "clear-content" | "move-item" | "new-item"
        | "out-file" | "remove-item" | "rename-item" | "set-acl" | "set-content" | "cp" | "ln"
        | "install" | "ostrom-goal" => true,
        "dd" => args.iter().any(|word| word.text.starts_with("of=")),
        "sed" => args
            .iter()
            .any(|word| word.text.starts_with("-i") || word.text.starts_with("--in-place")),
        "npm" | "pnpm" | "yarn" => matches!(operation, "install" | "publish"),
        "pip" => operation == "install",
        "gh" => operation == "api" || (operation == "run" && arg(words, 2) == "download"),
        "awb" | "agent-workbench" => escalation_send(args),
        "ssh" => original_count > 2,
        _ => false,
    }
}

fn escalation_send(args: &[Word]) -> bool {
    let mut index = 0;
    while index < args.len() {
        let (flag, inline) = operator::option(arg(args, index));
        index += match flag {
            "--home" | "--skills-cmd" | "--cwd" | "--workspace" => {
                1 + usize::from(inline.is_none())
            }
            "--json" | "--antigravity" | "--help" | "-h" if inline.is_none() => 1,
            _ => break,
        };
    }
    if arg(args, index) != "escalate" {
        return false;
    }
    index += 1;
    while index < args.len() {
        let word = arg(args, index);
        if word == "--" {
            break;
        }
        if word == "--send" || word.starts_with("--send=") {
            return true;
        }
        if matches!(
            word,
            "--kind"
                | "--summary"
                | "--option"
                | "--deadline"
                | "--lane"
                | "--source-thread"
                | "--re"
                | "--home"
                | "--to"
                | "--reason"
        ) {
            if arg(args, index + 1) == "--" {
                break;
            }
            index += 1;
        }
        index += 1;
    }
    false
}

fn output_redirect(redirect: &Redirect, allow_memory_redirect: bool) -> bool {
    let target = &redirect.target;
    if !redirect.op.contains('>') || target.text == "/dev/null" {
        return false;
    }
    if redirect.op == ">&" {
        let fd = target.text.strip_suffix('-').unwrap_or(&target.text);
        if target.text == "-" || (!fd.is_empty() && fd.bytes().all(|byte| byte.is_ascii_digit())) {
            return false;
        }
    }
    !allow_memory_redirect || !memory_redirect(target)
}

fn memory_redirect(target: &Word) -> bool {
    let text = target.text.as_str();
    if target.dynamic
        || text.contains(['$', '`', '*', '?', '{', '}', '[', ']', '\0'])
        || text.split('/').any(|part| part == "..")
    {
        return false;
    }
    let Some(home) = home() else { return false };
    let path = if target.leading_tilde && !target.escaped {
        text.strip_prefix("~/")
            .map_or_else(|| Path::new(text).to_owned(), |rest| home.join(rest))
    } else {
        Path::new(text).to_owned()
    };
    let root = home.join(".claude/projects");
    let inside_memory = |path: &Path| {
        path.strip_prefix(&root).is_ok_and(|suffix| {
            let mut parts = suffix.components();
            matches!(parts.next(), Some(Component::Normal(_)))
                && parts.next() == Some(Component::Normal("memory".as_ref()))
                && parts.next().is_some()
        })
    };
    path.is_absolute()
        && inside_memory(&path)
        && paths::resolved(&path).is_some_and(|actual| inside_memory(&actual))
}

fn github_api_prefix(command: &str) -> bool {
    let Some(rest) = command.trim_start_matches([' ', '\t']).strip_prefix("gh") else {
        return false;
    };
    let trimmed = rest.trim_start_matches([' ', '\t']);
    rest.len() != trimmed.len()
        && trimmed.strip_prefix("api").is_some_and(|suffix| {
            suffix.is_empty()
                || suffix.starts_with([' ', '\t', '\r', '\n', '<', '>', ';', '|', '&', '(', ')'])
        })
}

fn literal_words(
    command: &str,
    unquoted: impl Fn(char) -> bool,
    quoted: impl Fn(char, char) -> bool,
) -> bool {
    let mut chars = command.chars().peekable();
    while let Some(first) = chars.next() {
        if matches!(first, ' ' | '\t') {
            continue;
        }
        if matches!(first, '\'' | '"') {
            loop {
                match chars.next() {
                    Some(end) if end == first => break,
                    Some(character) if quoted(first, character) => {}
                    _ => return false,
                }
            }
        } else {
            if !unquoted(first) {
                return false;
            }
            while chars.next_if(|character| unquoted(*character)).is_some() {}
        }
        if chars
            .peek()
            .is_some_and(|character| !matches!(*character, ' ' | '\t'))
        {
            return false;
        }
    }
    true
}

fn github_word(character: char) -> bool {
    character.is_ascii_alphanumeric() || "._/:=,@+-".contains(character)
}

fn literal_github_api(command: &str, windows: bool) -> bool {
    if (windows && command.contains(['&', '|', '<', '>', '(', ')', '^', '%', '‘', '’', '“', '”']))
        || !literal_words(command, github_word, |quote, character| {
            !character.is_control()
                && !matches!(character, '\\' | '$' | '`')
                && (quote == '\'' || character != '!')
        })
    {
        return false;
    }
    literal_argv(&parse::parse(command, Dialect::Posix))
        .and_then(|words| words.get(2..))
        .is_some_and(github_read_api)
}

fn literal_argv(parsed: &Parsed) -> Option<&[Word]> {
    match parsed.statements.as_slice() {
        [statement]
            if !parsed.incomplete
                && statement.before.is_empty()
                && statement.after.is_empty()
                && statement.groups.is_empty()
                && statement.redirects.is_empty() =>
        {
            Some(&statement.words)
        }
        _ => None,
    }
}

fn windows_read(command: &str, dialect: Dialect, default_shell: bool, location: &Location) -> bool {
    if command.trim_matches([' ', '\t']).is_empty() {
        return true;
    }
    if github_api_prefix(command) {
        return default_shell && literal_github_api(command, true);
    }
    let windows_word = |c: char| c.is_ascii_alphanumeric() || "_./\\:~+=-".contains(c);
    let parsed = parse::parse(command, dialect);
    let Some(words) = literal_argv(&parsed) else {
        return false;
    };
    let program = arg(words, 0);
    let args = &words[1..];
    let mut prefix = command.split_ascii_whitespace();
    if prefix.next() == Some("gh")
        && matches!(prefix.next(), Some("pr" | "issue" | "run"))
        && literal_words(command, github_word, |_, c| github_word(c) || c == ' ')
    {
        // The legacy GitHub allowlist is evaluated with POSIX argv quoting.
        let parsed = parse::parse(command, Dialect::Posix);
        return literal_argv(&parsed).is_some_and(github_cli_read);
    }
    if !literal_words(command, windows_word, |_, c| {
        windows_word(c) || " ,?".contains(c)
    }) {
        return false;
    }
    let raw_program = command
        .trim_start_matches([' ', '\t'])
        .split([' ', '\t'])
        .next()
        .unwrap_or("");
    if !raw_program
        .bytes()
        .all(|byte| byte.is_ascii_alphabetic() || b".-".contains(&byte))
    {
        return false;
    }
    let args_text: Vec<_> = args.iter().map(|word| word.text.as_str()).collect();
    match program.to_ascii_lowercase().as_str() {
        "cat" | "grep" | "head" | "ls" | "pwd" | "tail" | "wc" | "get-content"
        | "get-childitem" | "get-location" => true,
        "awb" | "agent-workbench"
            if matches!(program, "awb" | "agent-workbench")
                && matches!(
                    args_text.as_slice(),
                    ["workers" | "version"]
                        | ["status" | "lanes"]
                        | ["status" | "lanes", "--json"]
                        | ["ops", "thermal", "now"]
                ) =>
        {
            true
        }
        "awb"
        | "agent-workbench"
        | "awb.exe"
        | "agent-workbench.exe"
        | "awb.cmd"
        | "agent-workbench.cmd"
            if arg(args, 0).eq_ignore_ascii_case("escalate") =>
        {
            !escalation_send(args)
        }
        _ => {
            default_shell
                && matches!(executable(program).as_str(), "awb" | "agent-workbench")
                && matches!(
                    super::operator_kind(words, dialect, location),
                    Some(operator::Kind::Read | operator::Kind::GeneralHelp)
                )
        }
    }
}

fn github_cli_read(words: &[Word]) -> bool {
    let args = words.get(3..).unwrap_or_default();
    for (index, word) in args.iter().enumerate() {
        if word.text == "--" {
            if index > 0 && index + 1 < args.len() {
                let previous = &args[index - 1].text;
                if previous.starts_with('-') && previous.len() > 1 && !previous.contains('=') {
                    return false;
                }
            }
            break;
        }
        let (flag, _) = operator::option(&word.text);
        if matches!(flag, "--watch" | "--web")
            || flag
                .strip_prefix('-')
                .is_some_and(|short| !short.starts_with('-') && short.contains('w'))
        {
            return false;
        }
    }
    matches!(
        (arg(words, 1), arg(words, 2)),
        ("pr", "view" | "checks" | "list") | ("issue" | "run", "view" | "list")
    )
}
