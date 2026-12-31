use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize, PartialEq, Eq)]
enum Writer {
    #[serde(rename = "sends/echo")]
    SendsEcho,
    #[serde(rename = "sends/status")]
    SendsStatus,
    #[serde(rename = "transcript/anchor")]
    TranscriptAnchor,
    #[serde(rename = "transcript/trim")]
    TranscriptTrim,
    #[serde(rename = "window/size")]
    WindowSize,
    #[serde(rename = "mounted/height")]
    MountedHeight,
    #[serde(rename = "mounted/range")]
    MountedRange,
    #[serde(rename = "scroll/showDown")]
    ScrollShowDown,
    #[serde(rename = "mode")]
    Mode,
    #[serde(rename = "fill")]
    Fill,
    #[serde(rename = "reveal")]
    Reveal,
    #[serde(rename = "marker")]
    Marker,
    #[serde(rename = "statusScope")]
    StatusScope,
    #[serde(rename = "mounted/layoutStop")]
    MountedLayoutStop,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Count {
    writer: Writer,
    changed: u8,
    unchanged: u8,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Write {
    writer: Writer,
    changed: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Mode {
    Pinned,
    Detached,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Alternation {
    writer: Writer,
    first: f64,
    second: f64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ChatCrashState {
    counts: Vec<Count>,
    last: Vec<Write>,
    duplicate_ids: u32,
    mounted_start: u32,
    mounted_end: u32,
    mounted_total: u32,
    mode: Mode,
    newer: bool,
    hole: bool,
    turn_running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    alternating: Option<Alternation>,
}

impl ChatCrashState {
    pub(super) fn valid(&self) -> bool {
        if self.counts.len() > 14 {
            return false;
        }
        let total: u16 = self
            .counts
            .iter()
            .map(|count| u16::from(count.changed) + u16::from(count.unchanged))
            .sum();
        total <= 60
            && self.last.len() == usize::from(total.min(8))
            && self.counts.iter().enumerate().all(|(index, count)| {
                (count.changed > 0 || count.unchanged > 0)
                    && !self.counts[..index]
                        .iter()
                        .any(|prior| prior.writer == count.writer)
                    && self
                        .last
                        .iter()
                        .filter(|write| write.writer == count.writer && write.changed)
                        .count()
                        <= usize::from(count.changed)
                    && self
                        .last
                        .iter()
                        .filter(|write| write.writer == count.writer && !write.changed)
                        .count()
                        <= usize::from(count.unchanged)
            })
            && self
                .last
                .iter()
                .all(|write| self.counts.iter().any(|count| count.writer == write.writer))
            && self.mounted_start <= self.mounted_end
            && self.mounted_end <= self.mounted_total
            && self.mounted_total <= 1_000_000
            && self.duplicate_ids <= self.mounted_total
            && self.alternating.as_ref().is_none_or(|pair| {
                pair.first.is_finite()
                    && pair.second.is_finite()
                    && (0.0..=1_000_000_000.0).contains(&pair.first)
                    && (0.0..=1_000_000_000.0).contains(&pair.second)
                    && pair.first != pair.second
                    && self.counts.iter().any(|count| count.writer == pair.writer)
            })
    }
}
