use crate::{PathClass, ProtectedFiles, WRITE_PROTECTIONS};
use std::collections::VecDeque;
use std::ffi::OsString;
use std::fs;
use std::path::{Component, Path, PathBuf};

use super::{expand_home, operator::option, parse::Redirect, Observation, Word};

fn normalize(path: &Path) -> PathBuf {
    let mut result = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                result.pop();
            }
            _ => result.push(component),
        }
    }
    result
}

pub(super) fn resolved(path: &Path) -> Option<PathBuf> {
    let mut result = PathBuf::new();
    let mut pending: VecDeque<OsString> = path
        .components()
        .map(|component| component.as_os_str().into())
        .collect();
    let mut hops = 0;
    while let Some(component) = pending.pop_front() {
        let path = Path::new(&component);
        if component == ".." {
            result.pop();
        } else if path.has_root() || matches!(path.components().next(), Some(Component::Prefix(_)))
        {
            result.push(path);
        } else if component != "." {
            result.push(path);
            match fs::symlink_metadata(&result) {
                Ok(metadata) if metadata.file_type().is_symlink() => {
                    if hops == 40 {
                        return None;
                    }
                    hops += 1;
                    let target = fs::read_link(&result).ok()?;
                    if target.is_absolute() {
                        result.clear();
                    } else {
                        result.pop();
                    }
                    for component in target.components().rev() {
                        pending.push_front(component.as_os_str().into());
                    }
                }
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => return None,
                _ => {}
            }
        }
    }
    Some(result)
}

fn variants(path: &Path) -> impl Iterator<Item = PathBuf> {
    use crate::runtime_paths::path_key;
    let lexical = normalize(path);
    let actual = resolved(if cfg!(windows) { &lexical } else { path });
    [Some(path_key(&lexical)), actual.as_deref().map(path_key)]
        .into_iter()
        .flatten()
}

fn glob_component(pattern: &str, value: &str) -> bool {
    let input: Vec<_> = value.chars().collect();
    let mut reachable = vec![false; input.len() + 1];
    reachable[0] = true;
    let mut pattern = pattern.chars().peekable();
    while let Some(character) = pattern.next() {
        if character == '*' {
            for index in 0..input.len() {
                reachable[index + 1] |= reachable[index];
            }
            continue;
        }
        let mut class = Vec::new();
        if character == '[' && pattern.clone().any(|c| c == ']') {
            while let Some(next) = pattern.next_if(|next| *next != ']') {
                class.push(next);
            }
            pattern.next();
        }
        for (index, actual) in input.iter().enumerate().rev() {
            let matches = if class.is_empty() {
                character == '?' || character == *actual
            } else {
                let negative = class.first().is_some_and(|c| matches!(c, '!' | '^'));
                let chars = &class[usize::from(negative)..];
                let mut offset = 0;
                let mut matched = false;
                while offset < chars.len() {
                    if offset + 2 < chars.len() && chars[offset + 1] == '-' {
                        matched |= (chars[offset]..=chars[offset + 2]).contains(actual);
                        offset += 3;
                    } else {
                        matched |= chars[offset] == *actual;
                        offset += 1;
                    }
                }
                matched != negative
            };
            reachable[index + 1] = reachable[index] && matches;
        }
        reachable[0] = false;
    }
    reachable[input.len()]
}

fn glob_pattern(pattern: &Path, value: &Path) -> bool {
    let input: Vec<_> = value.components().collect();
    let mut reachable = vec![false; input.len() + 1];
    reachable[0] = true;
    for component in pattern.components() {
        let text = component.as_os_str().to_string_lossy();
        if text == "**" {
            for index in 0..input.len() {
                reachable[index + 1] |= reachable[index];
            }
        } else {
            for (index, actual) in input.iter().enumerate().rev() {
                reachable[index + 1] = reachable[index]
                    && glob_component(&text, &actual.as_os_str().to_string_lossy());
            }
            reachable[0] = false;
        }
    }
    reachable[input.len()]
}

fn glob(pattern: &Path, value: &Path, depth: usize) -> bool {
    let pattern_text = pattern.to_string_lossy();
    if depth < 8 {
        if let Some((prefix, rest)) = pattern_text.split_once('{') {
            if let Some((choices, suffix)) = rest.split_once('}') {
                if choices.contains(',') {
                    return choices.split(',').any(|choice| {
                        glob(
                            Path::new(&format!("{prefix}{choice}{suffix}")),
                            value,
                            depth + 1,
                        )
                    });
                }
            }
        }
    }
    glob_pattern(pattern, value)
}

#[derive(Default)]
struct Group(Vec<PathBuf>);

impl Group {
    fn add_workspace(&mut self, cwd: &Path) {
        self.0.extend(
            resources::protected::workspace_paths().flat_map(|name| variants(&cwd.join(name))),
        );
    }

    fn matches(&self, raw: &str, cwd: &Path, ancestors: bool) -> bool {
        if raw.is_empty() || raw.contains('\0') {
            return false;
        }
        let target = cwd.join(expand_home(raw));
        let wildcard = raw.contains(['*', '?', '[', '{']);
        variants(&target).any(|target| {
            self.0.iter().any(|entry| {
                target.starts_with(entry)
                    || (ancestors && entry.starts_with(&target))
                    || (wildcard
                        && if ancestors {
                            entry.ancestors().any(|parent| glob(&target, parent, 0))
                        } else {
                            glob(&target, entry, 0)
                        })
            })
        })
    }
}

pub(super) struct Protected {
    base: PathBuf,
    groups: [Group; 3],
}

impl Protected {
    pub(super) fn new(cwd: &Path, files: &ProtectedFiles) -> Self {
        Self {
            base: cwd.to_owned(),
            groups: WRITE_PROTECTIONS.map(|(kind, _, _)| {
                let mut group = Group(
                    files
                        .get(kind)
                        .iter()
                        .flat_map(|path| variants(path))
                        .collect(),
                );
                if matches!(kind, PathClass::Trusted) {
                    group.add_workspace(cwd);
                }
                group
            }),
        }
    }

    pub(super) fn inspect(
        &self,
        name: &str,
        args: &[Word],
        redirects: &[Redirect],
        cwd: &Path,
        findings: &mut Vec<Observation>,
    ) {
        let writes = |matcher: &Group| {
            redirects.iter().any(|redirect| {
                matches!(
                    redirect.op.as_str(),
                    ">" | ">>" | ">&" | ">|" | "&>" | "&>>" | "<>"
                ) && matcher.matches(&redirect.target.text, cwd, false)
            }) || writes_operand(matcher, name, args, cwd)
        };
        for ((kind, rule, reason), group) in WRITE_PROTECTIONS.into_iter().zip(&self.groups) {
            if writes(group)
                || (matches!(kind, PathClass::Trusted) && cwd != self.base && {
                    let mut local = Group::default();
                    local.add_workspace(cwd);
                    writes(&local)
                })
            {
                findings.push((rule, reason));
                break;
            }
        }
    }
}

fn writes_operand(matcher: &Group, name: &str, args: &[Word], cwd: &Path) -> bool {
    let argv: Vec<_> = args.iter().map(|word| word.text.as_str()).collect();
    if matches!(name, "cp" | "install" | "ln" | "copy-item") {
        let target_flag = argv.iter().enumerate().find_map(|(index, arg)| {
            let (flag, inline) = option(arg);
            matches!(flag, "-t" | "--target-directory" | "-destination")
                .then(|| inline.or_else(|| argv.get(index + 1).copied()))
                .flatten()
        });
        let Some(target) = target_flag.or_else(|| argv.last().copied()) else {
            return false;
        };
        if !matcher.matches(target, cwd, true) {
            return false;
        }
        if name == "cp" {
            if let [source, directory] = &argv[..] {
                if [source, directory].iter().all(|word| {
                    !word.starts_with('-')
                        && !word.contains(['*', '?', '[', ']', '{', '}', '$', '`', '%', '\n', '\r'])
                }) {
                    let source = cwd.join(expand_home(source));
                    let directory = cwd.join(expand_home(directory));
                    if source.is_file() && directory.is_dir() {
                        if let Some(file) = source.file_name() {
                            return matcher.matches(
                                &directory.join(file).to_string_lossy(),
                                cwd,
                                true,
                            );
                        }
                    }
                }
            }
        }
        return true;
    }
    if name == "dd" {
        return argv
            .iter()
            .filter_map(|arg| arg.strip_prefix("of="))
            .any(|file| matcher.matches(file, cwd, false));
    }
    let ancestor = matches!(
        name,
        "mv" | "rm" | "rmdir" | "move-item" | "remove-item" | "rename-item"
    );
    let mutation = ancestor
        || matches!(
            name,
            "chmod"
                | "chown"
                | "chgrp"
                | "mkdir"
                | "tee"
                | "touch"
                | "truncate"
                | "unlink"
                | "add-content"
                | "clear-content"
                | "new-item"
                | "out-file"
                | "set-acl"
                | "set-content"
        );
    if name == "sed" {
        let options_end = argv
            .iter()
            .position(|arg| *arg == "--")
            .unwrap_or(argv.len());
        let options = &argv[..options_end];
        if !options
            .iter()
            .any(|arg| arg.starts_with("-i") || arg.starts_with("--in-place"))
        {
            return false;
        }
        let mut explicit_script = false;
        let mut paths = Vec::new();
        let mut options = options.iter().copied();
        while let Some(arg) = options.next() {
            if matches!(arg, "-e" | "--expression" | "-f" | "--file") {
                explicit_script = true;
                options.next();
            } else if arg.starts_with("-e")
                || arg.starts_with("-f")
                || arg.starts_with("--expression=")
                || arg.starts_with("--file=")
            {
                explicit_script = true;
            } else if !arg.starts_with('-') {
                paths.push(arg);
            }
        }
        paths.extend(argv.iter().copied().skip(options_end + 1));
        return paths
            .into_iter()
            .skip(usize::from(!explicit_script))
            .any(|file| matcher.matches(file, cwd, false));
    }
    if !mutation {
        return false;
    }
    if matches!(name, "chmod" | "chown" | "chgrp")
        && !argv.iter().any(|arg| arg.starts_with("--reference="))
    {
        return argv
            .iter()
            .copied()
            .filter(|arg| !arg.starts_with('-'))
            .skip(1)
            .any(|file| matcher.matches(file, cwd, ancestor));
    }
    argv.iter()
        .copied()
        .filter(|arg| !arg.starts_with('-'))
        .any(|file| matcher.matches(file, cwd, ancestor))
}
