//! Insert missing map entries while keeping the existing YAML text and comments.
use super::{Additions, Result, CONFIG};
use serde_yaml::{Mapping, Value};
use std::mem::MaybeUninit;
use unsafe_libyaml::*;

struct Document(yaml_document_t);

impl Drop for Document {
    fn drop(&mut self) {
        // SAFETY: the document was initialized by yaml_parser_load.
        unsafe { yaml_document_delete(&mut self.0) }
    }
}

fn load(source: &str) -> Result<Document> {
    let mut parser = MaybeUninit::uninit();
    let mut document = MaybeUninit::uninit();
    // SAFETY: the parser borrows the input only while loading, and libyaml
    // initializes the document on success. A successful load owns its nodes.
    unsafe {
        if yaml_parser_initialize(parser.as_mut_ptr()).fail {
            return Err("could not initialize configuration editor".into());
        }
        let mut parser = parser.assume_init();
        yaml_parser_set_input_string(&mut parser, source.as_ptr(), source.len() as _);
        let loaded = yaml_parser_load(&mut parser, document.as_mut_ptr());
        yaml_parser_delete(&mut parser);
        if loaded.fail {
            return Err(format!("{CONFIG}: could not locate authored YAML settings"));
        }
        Ok(Document(document.assume_init()))
    }
}

struct Edit {
    position: (u64, u64),
    flow: bool,
    nonempty: bool,
    additions: Mapping,
}

// SAFETY: node and pair pointers belong to the loaded document and remain
// live throughout the traversal. The validated source has string keys.
unsafe fn collect(
    document: &mut Document,
    node: *mut yaml_node_t,
    path: &mut Vec<String>,
    additions: &mut Additions,
    edits: &mut Vec<Edit>,
) -> Result<()> {
    unsafe {
        if node.is_null() || (*node).type_ != YAML_MAPPING_NODE {
            return Err(format!("{CONFIG}: could not locate an authored mapping"));
        }
        let mapping = (*node).data.mapping;
        let flow = mapping.style == YAML_FLOW_MAPPING_STYLE;
        let nonempty = mapping.pairs.start != mapping.pairs.top;
        let mut first = None;
        let mut version = false;
        let mut pair = mapping.pairs.start;
        while pair != mapping.pairs.top {
            let key = yaml_document_get_node(&mut document.0, (*pair).key);
            if key.is_null() || (*key).type_ != YAML_SCALAR_NODE {
                return Err(format!("{CONFIG}: could not locate an authored key"));
            }
            let key_data = (*key).data.scalar;
            let raw_key = std::slice::from_raw_parts(key_data.value, key_data.length as usize);
            let name = std::str::from_utf8(raw_key)
                .map_err(|_| format!("{CONFIG}: invalid UTF-8 YAML key"))?;
            first.get_or_insert((*key).start_mark);
            version |= name == "version";
            path.push(name.into());
            if additions
                .range(path.clone()..)
                .next()
                .is_some_and(|(candidate, _)| candidate.starts_with(path))
            {
                let value = yaml_document_get_node(&mut document.0, (*pair).value);
                collect(document, value, path, additions, edits)?;
            }
            path.pop();
            pair = pair.add(1);
        }
        let mut entries = additions.remove(path.as_slice()).unwrap_or_default();
        if path.is_empty() && !version {
            entries.insert(Value::from("version"), Value::from(3));
        }
        if !entries.is_empty() {
            let mark = if flow {
                (*node).start_mark
            } else {
                first.ok_or_else(|| format!("{CONFIG}: could not locate the first authored key"))?
            };
            edits.push(Edit {
                position: (mark.line, mark.column),
                flow,
                nonempty,
                additions: entries,
            });
        }
        Ok(())
    }
}

pub(super) fn insert(source: &str, additions: &mut Additions) -> Result<String> {
    let mut document = load(source)?;
    // SAFETY: the root pointer refers to a node in the loaded document.
    let root = unsafe { yaml_document_get_root_node(&mut document.0) };
    let mut edits = Vec::new();
    unsafe { collect(&mut document, root, &mut Vec::new(), additions, &mut edits)? };
    if !additions.is_empty() {
        return Err(format!("{CONFIG}: could not locate all authored settings"));
    }
    edits.sort_by_key(|edit| edit.position);
    // Marks count logical lines and Unicode characters. Keep byte offsets in
    // the original text so CRLF, a BOM and multibyte comments survive edits.
    let (mut line, mut column, mut cr) = (0, 0, false);
    let mut positions = source.char_indices().map(|(byte, ch)| {
        let position = (line, column);
        match ch {
            '\u{feff}' if byte == 0 => {}
            '\n' if cr => {}
            '\r' | '\n' | '\u{85}' | '\u{2028}' | '\u{2029}' => {
                line += 1;
                column = 0;
            }
            _ => column += 1,
        }
        cr = ch == '\r';
        (position, byte, ch)
    });
    let mut cursor = 0;
    let mut output = String::with_capacity(source.len());
    let newline = if source.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    for edit in edits {
        let (_, mut byte, _) = positions
            .find(|(pos, byte, ch)| {
                *pos == edit.position && !(*byte == 0 && *ch == '\u{feff}') && *ch != '\n'
            })
            .ok_or_else(|| format!("{CONFIG}: could not locate YAML edit position"))?;
        if edit.flow {
            if source.as_bytes().get(byte) != Some(&b'{') {
                return Err(format!("{CONFIG}: unsupported flow mapping layout"));
            }
            byte += 1;
            let body = serde_json::to_string(&edit.additions)
                .map_err(|_| format!("{CONFIG}: could not encode new flow mapping entries"))?;
            output.push_str(&source[cursor..byte]);
            output.push_str(&body[1..body.len() - 1]);
            if edit.nonempty {
                output.push(',');
            }
        } else {
            let line = source[..byte]
                .rsplit(['\n', '\r', '\u{85}', '\u{2028}', '\u{2029}'])
                .next()
                .unwrap_or("");
            let line = line.strip_prefix('\u{feff}').unwrap_or(line);
            let indent = match line.trim_start_matches(' ') {
                "" => line.len(),
                prefix if prefix.starts_with('?') && prefix[1..].trim().is_empty() => {
                    byte -= prefix.len();
                    line.len() - prefix.len()
                }
                _ => return Err(format!("{CONFIG}: unsupported block mapping layout")),
            };
            if byte < cursor {
                return Err(format!("{CONFIG}: overlapping YAML edit positions"));
            }
            let body = serde_yaml::to_string(&edit.additions)
                .map_err(|_| format!("{CONFIG}: could not encode new block mapping entries"))?;
            let spaces = " ".repeat(indent);
            output.push_str(&source[cursor..byte]);
            for line in body.lines() {
                output.push_str(line);
                output.push_str(newline);
                output.push_str(&spaces);
            }
        }
        cursor = byte;
    }
    output.push_str(&source[cursor..]);
    Ok(output)
}
