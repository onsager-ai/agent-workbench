use super::{MalformedRequest, Target, UnsupportedRequest, WorkspaceDenial};
use std::iter::Peekable;

const MOVE: &str = "*** Move to: ";

// Recognize canonical Codex file hunks. Other transports, environment
// selectors, and ambiguous header spellings fail closed.
pub(super) fn targets(text: &str, output: &mut Vec<Target>) -> Result<(), WorkspaceDenial> {
    let mut lines = text.trim().lines();
    if lines.next() != Some("*** Begin Patch") || lines.next_back() != Some("*** End Patch") {
        return Err(MalformedRequest);
    }
    let mut lines = lines.peekable();
    if lines.peek().is_none() {
        return Err(MalformedRequest);
    }
    while let Some(line) = lines.next() {
        if let Some(path) = line.strip_prefix("*** Add File: ") {
            output.push(Target::write(file_name(path)?, false));
            while lines.next_if(|line| line.starts_with('+')).is_some() {}
        } else if let Some(path) = line.strip_prefix("*** Delete File: ") {
            output.push(Target::delete(file_name(path)?));
        } else if let Some(path) = line.strip_prefix("*** Update File: ") {
            let source = file_name(path)?;
            if let Some(destination) = lines
                .peek()
                .copied()
                .and_then(|line| line.strip_prefix(MOVE))
            {
                let destination = file_name(destination)?;
                lines.next();
                output.push(Target::delete(source));
                output.push(Target::write(destination, false));
            } else {
                output.push(Target::write(source, true));
            }
            update_body(&mut lines)?;
        } else if line.starts_with("*** Environment ID:") {
            return Err(UnsupportedRequest);
        } else {
            return Err(MalformedRequest);
        }
    }
    Ok(())
}

fn file_name(path: &str) -> Result<&str, WorkspaceDenial> {
    if path.is_empty() || path.trim() != path {
        return Err(MalformedRequest);
    }
    Ok(path)
}

fn update_body<'a>(
    lines: &mut Peekable<impl Iterator<Item = &'a str>>,
) -> Result<(), WorkspaceDenial> {
    let mut needs_lines = true;
    let mut end_of_file = false;
    // The first chunk's context is optional.
    let _ = lines.next_if(|line| context(line));
    while let Some(&line) = lines.peek() {
        if context(line) && !needs_lines {
            needs_lines = true;
            end_of_file = false;
        } else if line == "*** End of File" && !needs_lines && !end_of_file {
            end_of_file = true;
        } else if !end_of_file
            && line.starts_with([' ', '+', '-'])
            && !line.trim_start().starts_with("***")
        {
            needs_lines = false;
        } else {
            break;
        }
        lines.next();
    }
    if needs_lines {
        return Err(MalformedRequest);
    }
    Ok(())
}

fn context(line: &str) -> bool {
    line == "@@"
        || line
            .strip_prefix("@@ ")
            .is_some_and(|value| !value.trim().is_empty())
}
