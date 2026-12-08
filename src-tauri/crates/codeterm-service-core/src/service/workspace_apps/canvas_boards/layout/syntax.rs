use std::fmt;

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Position {
    pub source: String,
    pub line: usize,
    pub column: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SyntaxError {
    pub message: String,
    pub position: Position,
}

impl fmt::Display for SyntaxError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{}:{}:{}: {}",
            self.position.source, self.position.line, self.position.column, self.message
        )
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Axis {
    Horizontal,
    Vertical,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Relation {
    Equal,
    AtLeast,
    AtMost,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Dimension {
    Pixels(i64),
    Item(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Predicate {
    pub relation: Relation,
    pub dimension: Dimension,
    pub priority: u16,
    pub position: Position,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Item {
    pub id: String,
    pub predicates: Vec<Predicate>,
    pub position: Position,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Node {
    Edge(Position),
    Item(Item),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Gap {
    pub ticks: Option<i64>,
    pub priority: u16,
    pub position: Position,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Align {
    Top,
    Center,
    Bottom,
    Leading,
    Trailing,
    Baseline,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Statement {
    Chain {
        axis: Axis,
        nodes: Vec<Node>,
        gaps: Vec<Gap>,
        align: Option<(Align, Position)>,
    },
    Grid {
        columns: usize,
        gap_ticks: i64,
        items: Vec<Item>,
        position: Position,
    },
}

struct Parser<'a> {
    source: &'a str,
    line: usize,
    input: &'a str,
    offset: usize,
}

impl<'a> Parser<'a> {
    fn position(&self) -> Position {
        Position {
            source: self.source.to_owned(),
            line: self.line,
            column: self.offset + 1,
        }
    }

    fn error<T>(&self, message: impl Into<String>) -> Result<T, SyntaxError> {
        Err(SyntaxError {
            message: message.into(),
            position: self.position(),
        })
    }

    fn ws(&mut self) {
        while self
            .input
            .as_bytes()
            .get(self.offset)
            .is_some_and(u8::is_ascii_whitespace)
        {
            self.offset += 1;
        }
    }

    fn take(&mut self, text: &str) -> bool {
        self.ws();
        if self.input[self.offset..].starts_with(text) {
            self.offset += text.len();
            true
        } else {
            false
        }
    }

    fn expect(&mut self, text: &str) -> Result<(), SyntaxError> {
        if self.take(text) {
            Ok(())
        } else {
            self.error(format!("expected '{text}'"))
        }
    }

    fn word(&mut self) -> Result<String, SyntaxError> {
        self.ws();
        let start = self.offset;
        while self
            .input
            .as_bytes()
            .get(self.offset)
            .is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
        {
            self.offset += 1;
        }
        if start == self.offset {
            return self.error("expected an item id");
        }
        if self.offset - start > 64 {
            return self.error("item id exceeds 64 bytes");
        }
        Ok(self.input[start..self.offset].to_owned())
    }

    fn number(&mut self) -> Result<i64, SyntaxError> {
        self.ws();
        let start = self.offset;
        while self
            .input
            .as_bytes()
            .get(self.offset)
            .is_some_and(u8::is_ascii_digit)
        {
            self.offset += 1;
        }
        if start == self.offset {
            return self.error("expected a nonnegative pixel value");
        }
        let whole: i64 = self.input[start..self.offset]
            .parse()
            .map_err(|_| SyntaxError {
                message: "pixel value exceeds numeric limit".into(),
                position: self.position(),
            })?;
        let mut ticks = whole.checked_mul(1024).ok_or_else(|| SyntaxError {
            message: "pixel value exceeds numeric limit".into(),
            position: self.position(),
        })?;
        if self.take(".") {
            let start_frac = self.offset;
            while self
                .input
                .as_bytes()
                .get(self.offset)
                .is_some_and(u8::is_ascii_digit)
            {
                self.offset += 1;
            }
            if start_frac == self.offset {
                return self.error("expected digits after decimal point");
            }
            let digits = &self.input[start_frac..self.offset];
            if digits.len() > 12 {
                return self.error("too many decimal digits");
            }
            let numerator: i64 = digits.parse().map_err(|_| SyntaxError {
                message: "invalid decimal".into(),
                position: self.position(),
            })?;
            let denominator = 10_i64.pow(digits.len() as u32);
            let scaled = numerator.checked_mul(1024).ok_or_else(|| SyntaxError {
                message: "pixel value exceeds numeric limit".into(),
                position: self.position(),
            })?;
            if scaled % denominator != 0 {
                return self.error("pixel value is not a multiple of 1/1024");
            }
            ticks = ticks
                .checked_add(scaled / denominator)
                .ok_or_else(|| SyntaxError {
                    message: "pixel value exceeds numeric limit".into(),
                    position: self.position(),
                })?;
        }
        Ok(ticks)
    }

    fn priority(&mut self) -> Result<u16, SyntaxError> {
        if !self.take("@") {
            return Ok(1000);
        }
        self.ws();
        let start = self.offset;
        while self
            .input
            .as_bytes()
            .get(self.offset)
            .is_some_and(u8::is_ascii_digit)
        {
            self.offset += 1;
        }
        let value: u16 = self.input[start..self.offset]
            .parse()
            .map_err(|_| SyntaxError {
                message: "priority must be an integer from 1 to 1000".into(),
                position: self.position(),
            })?;
        if !(1..=1000).contains(&value) {
            return self.error("priority must be an integer from 1 to 1000");
        }
        Ok(value)
    }

    fn item(&mut self) -> Result<Item, SyntaxError> {
        self.ws();
        let position = self.position();
        self.expect("[")?;
        let id = self.word()?;
        let mut predicates = Vec::new();
        if self.take("(") {
            loop {
                self.ws();
                let predicate_position = self.position();
                let (relation, explicit_relation) = if self.take(">=") {
                    (Relation::AtLeast, true)
                } else if self.take("<=") {
                    (Relation::AtMost, true)
                } else {
                    (Relation::Equal, self.take("=="))
                };
                self.ws();
                let dimension = if self
                    .input
                    .as_bytes()
                    .get(self.offset)
                    .is_some_and(u8::is_ascii_digit)
                {
                    Dimension::Pixels(self.number()?)
                } else {
                    if !explicit_relation {
                        return self.error("item dimensions require an explicit relation");
                    }
                    Dimension::Item(self.word()?)
                };
                let priority = self.priority()?;
                predicates.push(Predicate {
                    relation,
                    dimension,
                    priority,
                    position: predicate_position,
                });
                if !self.take(",") {
                    break;
                }
            }
            self.expect(")")?;
        }
        self.expect("]")?;
        Ok(Item {
            id,
            predicates,
            position,
        })
    }

    fn node(&mut self) -> Result<Node, SyntaxError> {
        self.ws();
        let position = self.position();
        if self.take("|") {
            Ok(Node::Edge(position))
        } else {
            self.item().map(Node::Item)
        }
    }

    fn chain(&mut self, axis: Axis) -> Result<Statement, SyntaxError> {
        let mut nodes = vec![self.node()?];
        let mut gaps = Vec::new();
        loop {
            self.ws();
            let position = self.position();
            if !self.take("-") {
                break;
            }
            self.ws();
            let (ticks, priority) = if self
                .input
                .as_bytes()
                .get(self.offset)
                .is_some_and(u8::is_ascii_digit)
            {
                let value = self.number()?;
                let priority = self.priority()?;
                self.expect("-")?;
                (Some(value), priority)
            } else {
                (None, self.priority()?)
            };
            gaps.push(Gap {
                ticks,
                priority,
                position,
            });
            nodes.push(self.node()?);
        }
        if nodes.len() < 2 {
            return self.error("a chain needs at least two elements");
        }
        if nodes
            .iter()
            .enumerate()
            .any(|(i, n)| matches!(n, Node::Edge(_)) && i != 0 && i + 1 != nodes.len())
        {
            return self.error("edge markers may occur only at the ends");
        }
        let align = if self.take("align:") {
            self.ws();
            let position = self.position();
            let value = match self.word()?.as_str() {
                "top" if axis == Axis::Horizontal => Align::Top,
                "bottom" if axis == Axis::Horizontal => Align::Bottom,
                "baseline" if axis == Axis::Horizontal => Align::Baseline,
                "leading" if axis == Axis::Vertical => Align::Leading,
                "trailing" if axis == Axis::Vertical => Align::Trailing,
                "center" => Align::Center,
                _ => return self.error("invalid alignment for axis"),
            };
            Some((value, position))
        } else {
            None
        };
        self.ws();
        if self.offset != self.input.len() {
            return self.error("unexpected text after chain");
        }
        Ok(Statement::Chain {
            axis,
            nodes,
            gaps,
            align,
        })
    }

    fn grid(&mut self, position: Position) -> Result<Statement, SyntaxError> {
        self.expect("(")?;
        self.expect("cols=")?;
        self.ws();
        let start = self.offset;
        while self
            .input
            .as_bytes()
            .get(self.offset)
            .is_some_and(u8::is_ascii_digit)
        {
            self.offset += 1;
        }
        let columns: usize = self.input[start..self.offset]
            .parse()
            .map_err(|_| SyntaxError {
                message: "grid columns must be a positive integer".into(),
                position: self.position(),
            })?;
        if !(1..=64).contains(&columns) {
            return self.error("grid columns must be between 1 and 64");
        }
        self.expect("gap=")?;
        let gap_ticks = self.number()?;
        let mut items = Vec::new();
        loop {
            self.ws();
            if self.take(")") {
                break;
            }
            let item = self.item()?;
            if !item.predicates.is_empty() {
                return self.error("grid entries cannot carry predicates");
            }
            if items.iter().any(|prior: &Item| prior.id == item.id) {
                return self.error("duplicate grid item");
            }
            items.push(item);
            if items.len() > 64 {
                return self.error("grid contains too many items");
            }
        }
        if items.is_empty() {
            return self.error("grid needs at least one item");
        }
        self.ws();
        if self.offset != self.input.len() {
            return self.error("unexpected text after grid");
        }
        Ok(Statement::Grid {
            columns,
            gap_ticks,
            items,
            position,
        })
    }
}

pub fn parse(source: &str, line: usize, input: &str) -> Result<Statement, SyntaxError> {
    if !input.is_ascii() {
        return Err(SyntaxError {
            message: "layout syntax must be ASCII".into(),
            position: Position {
                source: source.to_owned(),
                line,
                column: 1,
            },
        });
    }
    if input.len() > 4096 {
        return Err(SyntaxError {
            message: "layout line exceeds 4096 bytes".into(),
            position: Position {
                source: source.to_owned(),
                line,
                column: 1,
            },
        });
    }
    let mut p = Parser {
        source,
        line,
        input,
        offset: 0,
    };
    p.ws();
    let position = p.position();
    if p.take("H:") {
        p.chain(Axis::Horizontal)
    } else if p.take("V:") {
        p.chain(Axis::Vertical)
    } else if p.take("grid") {
        p.grid(position)
    } else {
        p.error("expected H:, V:, or grid")
    }
}

#[cfg(test)]
#[path = "syntax_tests.rs"]
mod tests;
