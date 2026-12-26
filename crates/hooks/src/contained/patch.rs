use crate::workspace::WorkspaceDenial::{self, MalformedRequest, UnsupportedRequest};
use std::{io, iter::Peekable};

pub(super) enum FileChange {
    Add(String),
    Update(Update),
}

pub(super) struct Update(Vec<Hunk>);

struct Hunk {
    old: Vec<String>,
    new: Vec<String>,
    at_end: bool,
}

// Authorization already parsed the complete target list. Here we decode
// only the text forms we can apply without guessing at a location or effect.
pub(super) fn parse(text: &str) -> Result<Vec<(&str, FileChange)>, WorkspaceDenial> {
    if text.contains(['\r', '\0']) {
        return Err(UnsupportedRequest);
    }
    let mut lines = text.trim().lines();
    if lines.next() != Some("*** Begin Patch") || lines.next_back() != Some("*** End Patch") {
        return Err(MalformedRequest);
    }
    let mut lines = lines.peekable();
    let mut files = Vec::new();
    while let Some(header) = lines.next() {
        if let Some(path) = header.strip_prefix("*** Add File: ") {
            let mut content = String::new();
            while let Some(line) = lines.next_if(|line| line.starts_with('+')) {
                content.push_str(&line[1..]);
                content.push('\n');
            }
            files.push((path, FileChange::Add(content)));
        } else if let Some(path) = header.strip_prefix("*** Update File: ") {
            files.push((path, FileChange::Update(update(&mut lines)?)));
        } else {
            return Err(UnsupportedRequest);
        }
    }
    Ok(files)
}

fn update<'a>(
    lines: &mut Peekable<impl Iterator<Item = &'a str>>,
) -> Result<Update, WorkspaceDenial> {
    let mut hunks = Vec::new();
    // The first hunk may omit its separator. Named separators are outside
    // this subset.
    let _ = lines.next_if_eq(&"@@");
    loop {
        let mut old = Vec::new();
        let mut new = Vec::new();
        while let Some(line) = lines.next_if(|line| line.starts_with([' ', '-', '+'])) {
            let body = &line[1..];
            if !line.starts_with('+') {
                old.push(body.to_owned());
            }
            if !line.starts_with('-') {
                new.push(body.to_owned());
            }
        }
        if old.is_empty() || old == new {
            return Err(UnsupportedRequest);
        }
        let at_end = lines.next_if_eq(&"*** End of File").is_some();
        hunks.push(Hunk { old, new, at_end });
        if lines.next_if_eq(&"@@").is_none() {
            break;
        }
    }
    Ok(Update(hunks))
}

impl Update {
    pub(super) fn apply(&self, current: &str) -> io::Result<String> {
        if current.contains(['\r', '\0']) || (!current.is_empty() && !current.ends_with('\n')) {
            return Err(invalid(
                "The patch requires a plain LF-terminated text file.",
            ));
        }
        let lines = current.lines().collect::<Vec<_>>();
        let mut output = String::new();
        let mut cursor = 0;
        for hunk in &self.0 {
            let mut matches =
                lines
                    .windows(hunk.old.len())
                    .enumerate()
                    .filter(|(start, candidate)| {
                        (!hunk.at_end || *start + candidate.len() == lines.len())
                            && candidate
                                .iter()
                                .copied()
                                .eq(hunk.old.iter().map(String::as_str))
                    });
            let (start, _) = matches
                .next()
                .filter(|(start, _)| *start >= cursor)
                .ok_or_else(|| invalid("The patch context is missing or out of order."))?;
            if matches.next().is_some() {
                return Err(invalid("The patch context is ambiguous."));
            }
            append(&mut output, lines[cursor..start].iter().copied());
            append(&mut output, hunk.new.iter().map(String::as_str));
            cursor = start + hunk.old.len();
        }
        append(&mut output, lines[cursor..].iter().copied());
        if output == current {
            return Err(invalid("The patch would leave the file unchanged."));
        }
        Ok(output)
    }
}

fn append<'a>(output: &mut String, lines: impl Iterator<Item = &'a str>) {
    for line in lines {
        output.push_str(line);
        output.push('\n');
    }
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}
