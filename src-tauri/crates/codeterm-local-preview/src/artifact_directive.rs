use std::collections::HashMap;

mod canvas;
mod html;
mod scanner;
pub use canvas::{
    canvas_file_paths, supported_format as supported_canvas_format, valid_view_name,
    validate_canvas_v2_file, CanvasFormatError, CANVAS_FILE_FORMAT, CANVAS_OLD_FORMAT_MESSAGE,
    DS_CANVAS_ITEM_KINDS,
};
use codeterm_wire::envelope::{parse_envelope_spans, FrameKind, MessageSegment};
pub use scanner::{scan_artifacts, scan_artifacts_with_provenance};

const KINDS: &[&str] = &[
    "html",
    "page",
    "image",
    "document",
    "canvas",
    "audio",
    "video",
    "model3d",
    "compare",
    "guide",
    "plugin",
    "connect",
    "setting",
    "agent",
    "job",
    "checklist",
    "choice",
    "tasks",
];
const MEDIA_META_ATTRS: &[&str] = &["label", "meta", "clip", "pick", "caption", "title"];
const HEADER_LIMIT: usize = 16_384;

#[derive(Debug, PartialEq, Eq)]
pub struct FileCard {
    pub start: usize,
    pub end: usize,
    pub kind: String,
    pub paths: Vec<String>,
    /// The named view of a `<ds-canvas src>` card, kept when mesh delivery rewrites its path.
    pub view: Option<String>,
}

#[derive(Debug, Default)]
pub struct ArtifactScan {
    pub cards: Vec<FileCard>,
    pub attachment_paths: Vec<String>,
    pub overflow: bool,
}

/// Host provenance must be supplied independently of the parsed message text.
pub struct HostArtifactProvenance<'a> {
    pub inbound_kind: &'a str,
    pub frame: &'a MessageSegment,
}

impl HostArtifactProvenance<'_> {
    fn permits_frame(&self, parsed: &MessageSegment) -> bool {
        let MessageSegment::Frame {
            kind,
            from,
            attrs,
            segments,
            ..
        } = self.frame
        else {
            return false;
        };
        // Only this machine's own frames can grant; a stamp alone does not make a sender local.
        matches!(
            *kind,
            FrameKind::Tab | FrameKind::Report | FrameKind::Reminder | FrameKind::System
        ) && !["mesh", "peer", "plugin", "friendship", "friend"]
            .iter()
            .any(|name| attrs.contains_key(*name))
            && self.inbound_kind == kind.as_str()
            && from == kind.as_str()
            && attrs.get("from").map(String::as_str) == Some(kind.as_str())
            && !untrusted_artifact_segments(segments)
            && parsed == self.frame
    }

    pub fn matches_source(&self, source: &str) -> bool {
        if !self.permits_frame(self.frame) {
            return false;
        }
        if let MessageSegment::Frame { body, .. } = self.frame {
            let trimmed = source.trim_end();
            let first_line = trimmed
                .char_indices()
                .find(|(_, c)| !c.is_whitespace())
                .map_or(trimmed.len(), |(at, _)| {
                    trimmed[..at].rfind('\n').map_or(0, |line| line + 1)
                });
            if &trimmed[first_line..] == body {
                return true;
            }
        }
        let spans = parse_envelope_spans(source);
        spans.first().is_some_and(|part| {
            part.span.start == 0
                && source.starts_with("<domios")
                && self.permits_frame(&part.segment)
                && source[part.span.end..].trim().is_empty()
        })
    }
}

pub(crate) fn untrusted_artifact_segments(segments: &[MessageSegment]) -> bool {
    segments.iter().any(|part| match part {
        MessageSegment::Frame { kind, segments, .. } => {
            matches!(*kind, FrameKind::Neighbor | FrameKind::SystemPrompt)
                || untrusted_artifact_segments(segments)
        }
        MessageSegment::Paste { .. }
        | MessageSegment::UnknownFrame { .. }
        | MessageSegment::PartialFrame { .. } => true,
        _ => false,
    })
}

pub fn absolute(path: &str) -> bool {
    let bytes = path.as_bytes();
    !path.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
        && (path.starts_with('/')
            || path.starts_with("\\\\")
            || (bytes.len() >= 3
                && bytes[0].is_ascii_alphabetic()
                && bytes[1] == b':'
                && matches!(bytes[2], b'/' | b'\\')))
}

pub fn escape_attribute(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

pub fn serialize_artifact(kind: &str, paths: &[String]) -> Option<String> {
    serialize_file_card(kind, paths, None)
}

pub fn serialize_file_card(kind: &str, paths: &[String], view: Option<&str>) -> Option<String> {
    let limit = match kind {
        "image" => 32,
        "audio" | "video" | "model3d" | "compare" => 2,
        "page" | "document" | "canvas" => 1,
        _ => return None,
    };
    if paths.is_empty()
        || paths.len() > limit
        || (kind == "compare" && paths.len() != 2)
        || !paths.iter().all(|path| absolute(path))
        || view.is_some_and(|view| kind != "canvas" || !valid_view_name(view))
    {
        return None;
    }
    if kind == "compare" {
        return Some(format!(
            "<ds-compare before=\"{}\" after=\"{}\" />",
            escape_attribute(&paths[0]),
            escape_attribute(&paths[1]),
        ));
    }
    if matches!(kind, "audio" | "video" | "model3d") && paths.len() == 2 {
        return Some(format!(
            "<ds-{kind} src=\"{}\" poster=\"{}\" />",
            escape_attribute(&paths[0]),
            escape_attribute(&paths[1]),
        ));
    }
    let (attribute, value) = if kind == "image" && paths.len() > 1 {
        ("sources", serde_json::to_string(paths).ok()?)
    } else {
        ("src", paths[0].clone())
    };
    let view = view
        .map(|view| format!(" view=\"{}\"", escape_attribute(view)))
        .unwrap_or_default();
    Some(format!(
        "<ds-{kind} {attribute}=\"{}\"{view} />",
        escape_attribute(&value)
    ))
}

fn space(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\r' | b'\n' | b'\x0c')
}

fn decode_entities(value: &str) -> String {
    static ENTITY: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"&(?:amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);").unwrap()
    });
    ENTITY
        .replace_all(value, |caps: &regex::Captures<'_>| match &caps[0] {
            "&amp;" => "&".into(),
            "&lt;" => "<".into(),
            "&gt;" => ">".into(),
            "&quot;" => "\"".into(),
            "&apos;" => "'".into(),
            entity => {
                let (digits, radix) = if entity.starts_with("&#x") {
                    (&entity[3..entity.len() - 1], 16)
                } else {
                    (&entity[2..entity.len() - 1], 10)
                };
                u32::from_str_radix(digits, radix)
                    .ok()
                    .filter(|code| *code > 0)
                    .and_then(char::from_u32)
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| entity.into())
            }
        })
        .into_owned()
}

fn attributes(header: &str, kind: &str) -> Option<HashMap<String, String>> {
    let bytes = header.as_bytes();
    let mut at = 4 + kind.len();
    let mut values = HashMap::new();
    while at < bytes.len() {
        let before = at;
        while at < bytes.len() && space(bytes[at]) {
            at += 1;
        }
        if matches!(&header[at..], ">" | "/>") {
            return Some(values);
        }
        if before == at {
            return None;
        }
        let start = at;
        while at < bytes.len() && bytes[at].is_ascii_lowercase() {
            at += 1;
        }
        if at == start || bytes.get(at) != Some(&b'=') {
            return None;
        }
        let name = &header[start..at];
        at += 1;
        let quote = *bytes.get(at)?;
        if !matches!(quote, b'\'' | b'"') {
            return None;
        }
        at += 1;
        let start = at;
        while at < bytes.len() && bytes[at] != quote {
            at += 1;
        }
        if at == bytes.len() || values.contains_key(name) {
            return None;
        }
        values.insert(name.to_string(), decode_entities(&header[start..at]));
        at += 1;
    }
    None
}

/// The paths of a self-closing file tag, and the view a `<ds-canvas src>` names.
fn file_paths(header: &str, kind: &str) -> Option<(Vec<String>, Option<String>)> {
    if !header.ends_with("/>") || header.encode_utf16().count() > HEADER_LIMIT {
        return None;
    }
    let values = attributes(header, kind)?;
    if matches!(kind, "audio" | "video" | "model3d") {
        if values.keys().any(|name| {
            name != "src" && name != "poster" && !MEDIA_META_ATTRS.contains(&name.as_str())
        }) {
            return None;
        }
        let mut paths = vec![values.get("src")?.clone()];
        if let Some(poster) = values.get("poster") {
            paths.push(poster.clone());
        }
        return paths
            .iter()
            .all(|path| absolute(path))
            .then_some((paths, None));
    }
    if kind == "compare" {
        if values.keys().any(|name| {
            name != "before" && name != "after" && !MEDIA_META_ATTRS.contains(&name.as_str())
        }) {
            return None;
        }
        let paths = vec![values.get("before")?.clone(), values.get("after")?.clone()];
        return paths
            .iter()
            .all(|path| absolute(path))
            .then_some((paths, None));
    }
    if values.keys().any(|name| {
        name != "src"
            && !(kind == "image" && name == "sources")
            && !(kind == "canvas" && name == "view")
    }) {
        return None;
    }
    let view = values.get("view").cloned();
    if view.as_deref().is_some_and(|view| !valid_view_name(view)) {
        return None;
    }
    let paths = match (values.get("src"), values.get("sources")) {
        (Some(src), None) => vec![src.clone()],
        (None, Some(sources)) if kind == "image" => {
            serde_json::from_str::<Vec<String>>(sources).ok()?
        }
        _ => return None,
    };
    let limit = if kind == "image" { 32 } else { 1 };
    (!paths.is_empty() && paths.len() <= limit && paths.iter().all(|path| absolute(path)))
        .then_some((paths, view))
}

#[cfg(test)]
mod tests;
