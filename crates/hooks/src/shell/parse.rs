#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Dialect {
    Posix,
    PowerShell,
    Cmd,
}

impl Dialect {
    pub(super) fn from_name(name: &str) -> Self {
        match name {
            "powershell" => Self::PowerShell,
            "cmd" => Self::Cmd,
            _ => Self::Posix,
        }
    }
}

#[derive(Clone, Default)]
pub(crate) struct Word {
    pub text: String,
    pub literal: bool,
    pub dynamic: bool,
    pub scripts: Vec<String>,
    pub leading_tilde: bool,
    pub escaped: bool,
    pub output_substitution: bool,
}

pub(crate) struct Redirect {
    // Preserve the digits. An oversized descriptor must not look like implicit stdin.
    pub fd: Option<String>,
    pub op: String,
    pub target: Word,
    pub document: Option<String>,
}

#[derive(Default)]
pub(crate) struct Statement {
    pub words: Vec<Word>,
    pub redirects: Vec<Redirect>,
    pub before: String,
    pub after: String,
    pub groups: Vec<usize>,
    pub loops: Vec<usize>,
    pub conditional: bool,
}

enum Token {
    Word(Word),
    Op(String, bool),
}

pub(crate) struct Parsed {
    pub statements: Vec<Statement>,
    pub incomplete: bool,
}

struct Lexer {
    chars: Vec<char>,
    index: usize,
    dialect: Dialect,
    incomplete: bool,
}

impl Lexer {
    fn peek(&self) -> char {
        self.chars.get(self.index).copied().unwrap_or('\0')
    }

    fn next(&mut self) -> char {
        let character = self.peek();
        self.index += 1;
        character
    }

    fn starts_with(&self, prefix: &str) -> bool {
        self.chars.len() - self.index >= prefix.len()
            && self.chars[self.index..]
                .iter()
                .copied()
                .zip(prefix.chars())
                .all(|(a, b)| a == b)
    }

    fn operator(&self) -> Option<&'static str> {
        const OPERATORS: &[&str] = &[
            "&>>", "<<-", "<<<", "&&", "||", "|&", ">>", "<<", "<&", ">&", "<>", ">|", "&>", ";",
            "|", "&", "(", ")", "\n", "<", ">",
        ];
        if self.dialect == Dialect::PowerShell {
            match self.peek() {
                '{' => return Some("{"),
                '}' => return Some("}"),
                _ => {}
            }
        }
        OPERATORS.iter().copied().find(|op| {
            !(self.dialect == Dialect::Cmd && matches!(*op, ";" | "<<<" | "<<-" | "<<" | "|&"))
                && self.starts_with(op)
        })
    }

    fn substitution(&mut self, end: char) -> String {
        let mut body = String::new();
        let mut depth = 1;
        let mut quote = '\0';
        while self.index < self.chars.len() {
            let character = self.next();
            if character == end && quote == '\0' {
                depth -= 1;
                if depth == 0 {
                    return body;
                }
            } else if character == '(' && end == ')' && quote == '\0' {
                depth += 1;
            } else if matches!(character, '\'' | '"') && end != '`' {
                if quote == character {
                    quote = '\0';
                } else if quote == '\0' {
                    quote = character;
                }
            }
            body.push(character);
            if character == '\\' && quote != '\'' && self.index < self.chars.len() {
                body.push(self.next());
            }
        }
        self.incomplete = true;
        body
    }

    fn expand(&mut self, character: char, word: &mut Word) {
        word.dynamic = true;
        word.text.push(character);
        if character == '$' && self.peek() == '(' {
            self.index += 1;
            let arithmetic = self.peek() == '(' && self.dialect == Dialect::Posix;
            let body = self.substitution(')');
            if !arithmetic {
                word.scripts.push(body.clone());
            } else {
                word.scripts.extend(document_expansions(&body));
            }
            word.text.push('(');
            word.text.push_str(&body);
            word.text.push(')');
        } else if character == '$' && self.peek() == '{' {
            let start = self.index;
            self.index += 1;
            while self.index < self.chars.len() && self.peek() != '}' {
                self.index += 1;
            }
            if self.peek() == '}' {
                self.index += 1;
            } else {
                self.incomplete = true;
            }
            let body: String = self.chars[start..self.index].iter().collect();
            word.scripts.extend(document_expansions(&body));
            word.text.push_str(&body);
        } else if character == '`' {
            let body = self.substitution('`');
            word.text.push_str(&body);
            word.text.push('`');
            word.scripts.push(body);
        }
    }

    fn process_substitution(&self) -> bool {
        self.dialect == Dialect::Posix && (self.starts_with("<(") || self.starts_with(">("))
    }

    fn word(&mut self) -> Word {
        let mut word = Word {
            leading_tilde: self.peek() == '~',
            ..Word::default()
        };
        let mut quote = '\0';
        while self.index < self.chars.len() {
            let character = self.peek();
            if quote == '\0' && self.process_substitution() {
                self.index += 2;
                let body = self.substitution(')');
                word.text.push(character);
                word.text.push('(');
                word.text.push_str(&body);
                word.text.push(')');
                word.scripts.push(body);
                word.dynamic = true;
                word.output_substitution |= character == '>';
                continue;
            }
            if quote == '\0'
                && (matches!(character, ' ' | '\t' | '\r') || self.operator().is_some())
            {
                break;
            }
            self.index += 1;
            if character == quote && quote != '\0' {
                if self.dialect == Dialect::PowerShell && self.peek() == quote {
                    word.text.push(self.next());
                } else {
                    quote = '\0';
                }
                continue;
            }
            if quote == '\0'
                && (character == '"' || (character == '\'' && self.dialect != Dialect::Cmd))
            {
                quote = character;
                word.literal = true;
                continue;
            }
            let escape = match self.dialect {
                Dialect::Posix => '\\',
                Dialect::PowerShell => '`',
                Dialect::Cmd => '^',
            };
            if character == escape
                && quote != '\''
                && !(self.dialect == Dialect::Cmd && quote != '\0')
            {
                if self.index == self.chars.len() {
                    self.incomplete = true;
                    break;
                }
                if self.dialect != Dialect::Posix
                    || quote == '\0'
                    || matches!(self.peek(), '$' | '`' | '"' | '\\' | '\n')
                {
                    let escaped = self.next();
                    if escaped != '\n' {
                        word.text.push(escaped);
                        word.literal = true;
                    }
                    word.escaped = true;
                    continue;
                }
            }
            if quote != '\''
                && ((character == '$' && self.dialect != Dialect::Cmd)
                    || (character == '`' && self.dialect == Dialect::Posix))
            {
                self.expand(character, &mut word);
            } else {
                word.dynamic |= (self.dialect == Dialect::Cmd && matches!(character, '%' | '!'))
                    || (quote == '\0'
                        && self.dialect == Dialect::Posix
                        && matches!(character, '*' | '?' | '['));
                word.text.push(character);
            }
        }
        self.incomplete |= quote != '\0';
        word
    }

    fn document(&mut self, delimiter: &str, strip_tabs: bool) -> String {
        let mut body = String::new();
        while self.index < self.chars.len() {
            let start = self.index;
            while self.index < self.chars.len() && self.peek() != '\n' {
                self.index += 1;
            }
            let line: String = self.chars[start..self.index].iter().collect();
            if self.peek() == '\n' {
                self.index += 1;
            }
            let line = if strip_tabs {
                line.trim_start_matches('\t')
            } else {
                &line
            };
            if line.trim_end_matches('\r') == delimiter {
                return body;
            }
            body.push_str(line);
            body.push('\n');
        }
        self.incomplete = true;
        body
    }
}

pub(super) fn document_expansions(source: &str) -> Vec<String> {
    let mut lexer = Lexer {
        chars: source.chars().collect(),
        index: 0,
        dialect: Dialect::Posix,
        incomplete: false,
    };
    let mut word = Word::default();
    while lexer.index < lexer.chars.len() {
        let character = lexer.next();
        if character == '\\' && matches!(lexer.peek(), '\\' | '$' | '`' | '\n') {
            lexer.index += 1;
        } else if character == '`' {
            word.scripts.push(lexer.substitution('`'));
        } else if character == '$' && lexer.peek() == '(' {
            lexer.index += 1;
            let arithmetic = lexer.peek() == '(';
            let start = lexer.index;
            let body = lexer.substitution(')');
            if !arithmetic {
                word.scripts.push(body);
            } else {
                // Arithmetic can contain expansions. Resume scanning inside
                // the expression without recursively parsing it here.
                lexer.index = start + 1;
            }
        }
    }
    word.scripts
}

fn lex(source: &str, dialect: Dialect) -> (Vec<Token>, Vec<(usize, String)>, bool) {
    let mut lexer = Lexer {
        chars: source.chars().collect(),
        index: 0,
        dialect,
        incomplete: false,
    };
    let mut tokens = Vec::new();
    let mut documents = Vec::new();
    let mut pending = Vec::new();
    let mut attached = false;
    while lexer.index < lexer.chars.len() {
        match lexer.peek() {
            '\\' if dialect == Dialect::Posix && lexer.starts_with("\\\n") => lexer.index += 2,
            ' ' | '\t' | '\r' => {
                lexer.index += 1;
                attached = false;
            }
            '#' if !attached && dialect != Dialect::Cmd => {
                while lexer.index < lexer.chars.len() && lexer.peek() != '\n' {
                    lexer.index += 1;
                }
            }
            _ => {
                if let Some(op) = lexer.operator().filter(|_| !lexer.process_substitution()) {
                    lexer.index += op.len();
                    if matches!(op, "<<" | "<<-") && dialect == Dialect::Posix {
                        pending.push(tokens.len());
                    }
                    tokens.push(Token::Op(op.into(), attached));
                    attached = false;
                    if op == "\n" {
                        for position in pending.drain(..) {
                            if let Some(Token::Word(delimiter)) = tokens.get(position + 1) {
                                let strip_tabs =
                                    matches!(&tokens[position], Token::Op(op, _) if op == "<<-");
                                documents
                                    .push((position, lexer.document(&delimiter.text, strip_tabs)));
                            } else {
                                lexer.incomplete = true;
                            }
                        }
                    }
                } else {
                    let word = lexer.word();
                    if !word.text.is_empty() || word.literal || word.dynamic {
                        tokens.push(Token::Word(word));
                        attached = true;
                    }
                }
            }
        }
    }
    (tokens, documents, lexer.incomplete || !pending.is_empty())
}

fn chain(operator: &str) -> bool {
    matches!(operator, "&&" | "||" | "|" | "|&")
}

pub(super) fn parse(source: &str, dialect: Dialect) -> Parsed {
    let (tokens, documents, mut incomplete) = lex(source, dialect);
    let mut documents = documents.into_iter().peekable();
    let mut statements = Vec::new();
    let mut current = Statement::default();
    let mut groups = Vec::new();
    let mut control = Vec::new();
    let mut skip_header = false;
    let mut tokens = tokens.into_iter().enumerate().peekable();
    let mut before = String::new();
    while let Some((position, token)) = tokens.next() {
        match token {
            Token::Word(mut word) if !skip_header => {
                if current.words.is_empty() && dialect == Dialect::Cmd && word.text.starts_with('@')
                {
                    word.text.remove(0);
                    if word.text.is_empty() {
                        continue;
                    }
                }
                if current.words.is_empty() && !word.literal && dialect == Dialect::Posix {
                    match word.text.as_str() {
                        "if" => control.push(("fi", position, true)),
                        "while" | "until" => control.push(("done", position, true)),
                        "for" | "select" => {
                            control.push(("done", position, true));
                            skip_header = true;
                        }
                        "{" => control.push(("}", position, chain(&before))),
                        "then" | "elif" | "else" | "do" | "!" => {}
                        closing if control.last().is_some_and(|(end, _, _)| *end == closing) => {
                            control.pop();
                        }
                        _ => current.words.push(word),
                    }
                } else {
                    current.words.push(word);
                }
            }
            Token::Word(_) => {}
            Token::Op(op, attached) if op.contains(['<', '>']) => {
                let fd = if attached
                    && current.words.last().is_some_and(|word| {
                        !word.literal
                            && !word.text.is_empty()
                            && word.text.bytes().all(|byte| byte.is_ascii_digit())
                    }) {
                    current.words.pop().map(|word| word.text)
                } else {
                    None
                };
                if matches!(tokens.peek(), Some((_, Token::Word(_)))) {
                    if let Some((_, Token::Word(target))) = tokens.next() {
                        let document = documents
                            .next_if(|(index, _)| *index == position)
                            .map(|(_, body)| body);
                        current.redirects.push(Redirect {
                            fd,
                            op,
                            target,
                            document,
                        });
                    }
                } else {
                    incomplete = true;
                }
            }
            Token::Op(op, _) => {
                let has_statement = !current.words.is_empty() || !current.redirects.is_empty();
                if has_statement {
                    current.before.clone_from(&before);
                    current.after.clone_from(&op);
                    current.groups.clone_from(&groups);
                    current.loops = control
                        .iter()
                        .filter_map(|(end, id, _)| (*end == "done").then_some(*id))
                        .collect();
                    current.conditional = control.iter().any(|(_, _, conditional)| *conditional);
                    statements.push(std::mem::take(&mut current));
                }
                if matches!(op.as_str(), ";" | "\n") {
                    skip_header = false;
                }
                if matches!(op.as_str(), "(" | "{") {
                    groups.push(position);
                } else if matches!(op.as_str(), ")" | "}") {
                    incomplete |= groups.pop().is_none();
                }
                if op != "\n" || has_statement || !chain(&before) {
                    before = op;
                }
            }
        }
    }
    if !current.words.is_empty() || !current.redirects.is_empty() {
        current.before.clone_from(&before);
        current.groups.clone_from(&groups);
        current.loops = control
            .iter()
            .filter_map(|(end, id, _)| (*end == "done").then_some(*id))
            .collect();
        current.conditional = control.iter().any(|(_, _, conditional)| *conditional);
        statements.push(current);
    } else {
        incomplete |= chain(&before);
    }
    Parsed {
        statements,
        incomplete: incomplete || !groups.is_empty() || !control.is_empty(),
    }
}
