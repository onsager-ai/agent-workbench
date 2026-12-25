// The libyaml event stream retains both an alias use site's position and the
// anchor's contents. serde_yaml::Value alone loses that distinction.
use serde_yaml::{Mapping, Value};
use std::{collections::BTreeMap, ffi::CStr, mem::MaybeUninit, path::Path, rc::Rc};
use unsafe_libyaml::*;

#[derive(Clone, Copy)]
pub(super) struct Mark {
    line: u64,
    column: u64,
}

impl Mark {
    pub(super) const FIRST: Self = Self { line: 1, column: 1 };

    pub(super) fn location(self, file: &Path) -> String {
        format!("{}:{}:{}", file.display(), self.line, self.column)
    }
}

impl From<yaml_mark_t> for Mark {
    fn from(mark: yaml_mark_t) -> Self {
        Self {
            line: mark.line + 1,
            column: mark.column + 1,
        }
    }
}

#[derive(Clone)]
pub(super) struct Node {
    pub(super) mark: Mark,
    kind: Rc<Kind>,
}

enum Kind {
    Scalar(Value),
    List(Vec<Node>),
    Map(Vec<(String, Mark, Node)>),
}

impl Node {
    fn new(mark: Mark, kind: Kind) -> Self {
        Self {
            mark,
            kind: Rc::new(kind),
        }
    }

    pub(super) fn get(&self, key: &str) -> Option<&Self> {
        self.entries()?
            .iter()
            .find(|(name, _, _)| name == key)
            .map(|(_, _, node)| node)
    }

    pub(super) fn entries(&self) -> Option<&[(String, Mark, Self)]> {
        match &*self.kind {
            Kind::Map(entries) => Some(entries),
            _ => None,
        }
    }

    pub(super) fn list(&self) -> Option<&[Self]> {
        match &*self.kind {
            Kind::List(items) => Some(items),
            _ => None,
        }
    }

    pub(super) fn text(&self) -> Option<&str> {
        match &*self.kind {
            Kind::Scalar(Value::String(text)) => Some(text),
            _ => None,
        }
    }

    pub(super) fn integer(&self) -> Option<i64> {
        match &*self.kind {
            Kind::Scalar(value) => value.as_i64(),
            _ => None,
        }
    }

    pub(super) fn value(&self, file: &Path) -> Result<Value, String> {
        fn convert(node: &Node, fuel: &mut usize, depth: usize) -> Option<Value> {
            *fuel = fuel.checked_sub(1)?;
            if depth >= 128 {
                return None;
            }
            match &*node.kind {
                Kind::Scalar(value) => Some(value.clone()),
                Kind::List(items) => items
                    .iter()
                    .map(|item| convert(item, fuel, depth + 1))
                    .collect::<Option<Vec<_>>>()
                    .map(Value::Sequence),
                Kind::Map(entries) => {
                    let mut result = Mapping::new();
                    for (key, _, item) in entries {
                        result.insert(Value::String(key.clone()), convert(item, fuel, depth + 1)?);
                    }
                    Some(Value::Mapping(result))
                }
            }
        }

        convert(self, &mut 500_000, 0).ok_or_else(|| {
            format!(
                "{}: YAML alias expansion exceeds the limit",
                self.mark.location(file)
            )
        })
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Syntax {
    Modern,
    LegacyWorker,
    Repository,
    LegacyRepository,
}

struct Parser<'a> {
    raw: yaml_parser_t,
    file: &'a Path,
    source: &'a str,
    syntax: Syntax,
    anchors: BTreeMap<String, Node>,
}

struct Event(yaml_event_t);

impl Drop for Event {
    fn drop(&mut self) {
        // SAFETY: this event was initialized by a successful yaml_parser_parse.
        unsafe { yaml_event_delete(&mut self.0) };
    }
}

impl Drop for Parser<'_> {
    fn drop(&mut self) {
        // SAFETY: Parser is constructed only following yaml_parser_initialize.
        unsafe { yaml_parser_delete(&mut self.raw) };
    }
}

pub(super) fn parse(source: &str, file: &Path, syntax: Syntax) -> Result<Node, String> {
    let mut raw = MaybeUninit::uninit();
    // SAFETY: libyaml initializes raw on success. The string lives until the
    // parser is dropped, and parsing cannot outlive this function.
    let mut parser = unsafe {
        if yaml_parser_initialize(raw.as_mut_ptr()).fail {
            return Err(format!(
                "{}: could not initialize YAML parser",
                file.display()
            ));
        }
        Parser {
            raw: raw.assume_init(),
            file,
            source,
            syntax,
            anchors: BTreeMap::new(),
        }
    };
    unsafe { yaml_parser_set_input_string(&mut parser.raw, source.as_ptr(), source.len() as _) };
    parser.expect(YAML_STREAM_START_EVENT)?;
    parser.expect(YAML_DOCUMENT_START_EVENT)?;
    let first = parser.event()?;
    let root = parser.node(first, 0)?;
    parser.expect(YAML_DOCUMENT_END_EVENT)?;
    parser.expect(YAML_STREAM_END_EVENT)?;
    Ok(root)
}

// SAFETY: callers pass a live event's optional NUL-terminated tag or anchor.
unsafe fn optional_name(pointer: *const u8) -> Option<String> {
    if pointer.is_null() {
        None
    } else {
        Some(
            unsafe { CStr::from_ptr(pointer.cast()) }
                .to_string_lossy()
                .into_owned(),
        )
    }
}

impl Parser<'_> {
    fn fail(&self, mark: Mark, message: &str) -> String {
        format!("{}: {message}", mark.location(self.file))
    }

    fn event(&mut self) -> Result<Event, String> {
        let mut raw = MaybeUninit::uninit();
        // SAFETY: raw receives an initialized, owned event on success.
        unsafe {
            if yaml_parser_parse(&mut self.raw, raw.as_mut_ptr()).ok {
                return Ok(Event(raw.assume_init()));
            }
            let mut mark = self.raw.problem_mark;
            // libyaml consumes the escape prefix before reporting malformed
            // hexadecimal digits. Point at the escape, not the opening quote.
            if mark.column >= 2
                && !self.raw.problem.is_null()
                && CStr::from_ptr(self.raw.problem as *const _)
                    .to_bytes()
                    .windows(11)
                    .any(|part| part == b"hexadecimal")
            {
                let mut chars = self
                    .source
                    .lines()
                    .nth(mark.line as usize)
                    .unwrap_or("")
                    .chars()
                    .skip(mark.column as usize - 2);
                if chars.next() == Some('\\') && matches!(chars.next(), Some('x' | 'u' | 'U')) {
                    mark.column -= 2;
                }
            }
            Err(self.fail(mark.into(), "invalid YAML"))
        }
    }

    fn expect(&mut self, kind: yaml_event_type_t) -> Result<(), String> {
        let event = self.event()?;
        if event.0.type_ != kind {
            return Err(self.fail(event.0.start_mark.into(), "invalid YAML"));
        }
        Ok(())
    }

    fn node(&mut self, event: Event, depth: usize) -> Result<Node, String> {
        let mark = event.0.start_mark.into();
        if depth >= 128 {
            return Err(self.fail(mark, "YAML nesting exceeds the limit"));
        }
        // SAFETY: each union member corresponds to the checked event type.
        // Borrowed byte buffers are only accessed while the event is live.
        let (anchor, kind) = unsafe {
            match event.0.type_ {
                YAML_ALIAS_EVENT => {
                    if self.syntax != Syntax::LegacyWorker {
                        return Err(self.fail(mark, "must not be a YAML alias"));
                    }
                    let name = optional_name(event.0.data.alias.anchor).unwrap_or_default();
                    let target = self
                        .anchors
                        .get(&name)
                        .ok_or_else(|| self.fail(mark, "invalid YAML alias"))?;
                    return Ok(Node {
                        mark,
                        kind: Rc::clone(&target.kind),
                    });
                }
                YAML_SCALAR_EVENT => {
                    let scalar = event.0.data.scalar;
                    let bytes = std::slice::from_raw_parts(scalar.value, scalar.length as usize);
                    let text =
                        std::str::from_utf8(bytes).map_err(|_| self.fail(mark, "invalid YAML"))?;
                    let tag = optional_name(scalar.tag);
                    let mut value = if scalar.style == YAML_PLAIN_SCALAR_STYLE {
                        scalar_value(text, self.syntax)
                    } else {
                        Value::String(text.into())
                    };
                    if let Some(tag) = tag.as_deref() {
                        value = match tag {
                            "tag:yaml.org,2002:str" => Value::String(text.into()),
                            "tag:yaml.org,2002:null"
                            | "tag:yaml.org,2002:bool"
                            | "tag:yaml.org,2002:int"
                            | "tag:yaml.org,2002:float" => scalar_value(text, self.syntax),
                            _ => return Err(self.fail(mark, "unsupported YAML scalar tag")),
                        };
                    }
                    if matches!(self.syntax, Syntax::Repository | Syntax::LegacyRepository)
                        && value.is_null()
                    {
                        return Err(self.fail(mark, "must not be null"));
                    }
                    (optional_name(scalar.anchor), Kind::Scalar(value))
                }
                YAML_SEQUENCE_START_EVENT => {
                    let data = event.0.data.sequence_start;
                    self.check_collection_tag(data.tag, mark, "tag:yaml.org,2002:seq")?;
                    let anchor = optional_name(data.anchor);
                    let mut items = Vec::new();
                    loop {
                        let next = self.event()?;
                        if next.0.type_ == YAML_SEQUENCE_END_EVENT {
                            break;
                        }
                        items.push(self.node(next, depth + 1)?);
                    }
                    (anchor, Kind::List(items))
                }
                YAML_MAPPING_START_EVENT => {
                    let data = event.0.data.mapping_start;
                    self.check_collection_tag(data.tag, mark, "tag:yaml.org,2002:map")?;
                    let anchor = optional_name(data.anchor);
                    (anchor, Kind::Map(self.mapping(depth)?))
                }
                _ => return Err(self.fail(mark, "invalid YAML")),
            }
        };
        let node = Node::new(mark, kind);
        if let Some(anchor) = anchor {
            self.anchors.insert(anchor, node.clone());
        }
        Ok(node)
    }

    fn check_collection_tag(
        &self,
        tag: *const u8,
        mark: Mark,
        standard: &str,
    ) -> Result<(), String> {
        if tag.is_null() {
            return Ok(());
        }
        // SAFETY: tag points to a NUL-terminated tag on the live start event.
        if self.syntax == Syntax::LegacyRepository
            && unsafe { optional_name(tag) }.as_deref() == Some(standard)
        {
            return Ok(());
        }
        Err(self.fail(mark, "must not use a YAML collection tag"))
    }

    fn mapping(&mut self, depth: usize) -> Result<Vec<(String, Mark, Node)>, String> {
        let mut entries: Vec<(String, Mark, Node)> = Vec::new();
        let mut indexes = BTreeMap::new();
        loop {
            let event = self.event()?;
            if event.0.type_ == YAML_MAPPING_END_EVENT {
                break;
            }
            let key = self.node(event, depth + 1)?;
            let name = key
                .text()
                .ok_or_else(|| self.fail(key.mark, "mapping keys must be strings"))?;
            let event = self.event()?;
            let value = self.node(event, depth + 1)?;
            if name == "<<" && self.syntax == Syntax::LegacyWorker {
                let sources = value.list().unwrap_or(std::slice::from_ref(&value));
                for source in sources {
                    let source = source
                        .entries()
                        .ok_or_else(|| self.fail(value.mark, "invalid YAML merge"))?;
                    for entry in source {
                        if let std::collections::btree_map::Entry::Vacant(index) =
                            indexes.entry(entry.0.clone())
                        {
                            index.insert(entries.len());
                            entries.push(entry.clone());
                        }
                    }
                }
            } else {
                if matches!(name, "<<" | "__proto__") {
                    return Err(self.fail(key.mark, "unsupported mapping key"));
                }
                let row = (name.to_owned(), key.mark, value);
                match indexes.entry(name.to_owned()) {
                    std::collections::btree_map::Entry::Occupied(index) => {
                        if self.syntax != Syntax::LegacyWorker {
                            return Err(self.fail(key.mark, "duplicate mapping key"));
                        }
                        entries[*index.get()] = row;
                    }
                    std::collections::btree_map::Entry::Vacant(index) => {
                        index.insert(entries.len());
                        entries.push(row);
                    }
                }
            }
        }
        Ok(entries)
    }
}

fn scalar_value(text: &str, syntax: Syntax) -> Value {
    if syntax == Syntax::LegacyWorker {
        match text {
            "y" | "Y" | "yes" | "Yes" | "YES" | "on" | "On" | "ON" => return Value::Bool(true),
            "n" | "N" | "no" | "No" | "NO" | "off" | "Off" | "OFF" => return Value::Bool(false),
            _ => {}
        }
    }
    match serde_yaml::from_str(text) {
        Ok(value @ (Value::Null | Value::Bool(_) | Value::Number(_))) => value,
        _ => Value::String(text.into()),
    }
}
