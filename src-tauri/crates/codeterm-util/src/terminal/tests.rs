use super::*;

// Real 120-col macOS zsh capture: `printf '\033[31mMARKER_RED_TEST\033[0m'`
// (no trailing newline), then zsh's partial-line %-marker + line redraw.
const ZSH_120COL: &str = include_str!("../../testdata/zsh_partial_line_120col.raw");
const RECORDED_SIZES: &[(u16, u16)] = &[(500, 200), (40, 120), (24, 80), (6, 16)];
// Short grids keep the generated corpus fast and close to the bound.
const GENERATED_SIZES: &[(u16, u16)] = &[(60, 40), (24, 80), (8, 16), (3, 120)];

#[test]
fn partial_line_output_survives_at_matching_width() {
    let out = clean_terminal_output_sized(ZSH_120COL, 40, 120);
    assert!(
        out.contains("MARKER_RED_TEST"),
        "marker erased at real width: {out:?}"
    );
}

#[test]
fn partial_line_output_erased_at_mismatched_width() {
    // Documents why call sites must pass the pty's real width: 200-col emulation of a 120-col stream never wraps zsh's %-padding, so the redraw erases the output line.
    let out = clean_terminal_output(ZSH_120COL);
    assert!(
        !out.contains("MARKER_RED_TEST"),
        "width sensitivity gone — revisit call sites: {out:?}"
    );
}

fn assert_full_grid_equivalent(raw: &str, sizes: &[(u16, u16)], label: &str) {
    for &(rows, cols) in sizes {
        assert_eq!(
            clean_terminal_output_sized(raw, rows, cols),
            render(raw, rows.max(2), cols.max(1)),
            "{label} at {rows}x{cols}: {raw:?}"
        );
    }
}

fn recorded_chunks() -> Vec<(String, String)> {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../tests/fixtures/agent-state");
    let mut chunks = Vec::new();
    for provider in std::fs::read_dir(&root).unwrap() {
        let provider = provider.unwrap().path();
        if !provider.is_dir() {
            continue;
        }
        for case in std::fs::read_dir(provider).unwrap() {
            let case = case.unwrap().path();
            if !case.is_dir() {
                continue;
            }
            let cast = case.join("recording.cast");
            let Ok(text) = std::fs::read_to_string(&cast) else {
                continue;
            };
            let mut stream = String::new();
            for line in text.lines().skip(1) {
                let event: serde_json::Value = serde_json::from_str(line).unwrap();
                if event[1] == "o" {
                    let chunk = event[2].as_str().unwrap();
                    stream.push_str(chunk);
                    chunks.push((cast.display().to_string(), chunk.to_string()));
                }
            }
            chunks.push((cast.display().to_string(), stream));
        }
    }
    chunks
}

#[test]
fn reachable_grid_renders_recorded_provider_streams_identically() {
    let chunks = recorded_chunks();
    assert!(chunks.len() > 1000, "recorded casts missing");
    let mut bounded = 0;
    for (label, chunk) in &chunks {
        assert_full_grid_equivalent(chunk, RECORDED_SIZES, label);
        if row_reach::reachable_rows(chunk.as_bytes(), 200).is_some_and(|rows| rows < 500) {
            bounded += 1;
        }
    }
    assert_full_grid_equivalent(ZSH_120COL, RECORDED_SIZES, "zsh capture");
    // Per-chunk provider output must actually take the cheap grid.
    assert!(
        bounded * 10 >= chunks.len() * 9,
        "{bounded} of {}",
        chunks.len()
    );
}

const TOKENS: &[&str] = &[
    "a",
    "word ",
    "界",
    "😀",
    "e\u{301}",
    "\u{fffd}",
    "\n",
    "\r",
    "\r\n",
    "\t",
    "\x08",
    "\x07",
    "\x0b",
    "\x0c",
    "\x00",
    "\x1b7",
    "\x1b8",
    "\x1bc",
    "\x1bM",
    "\x1b(B",
    "\x1b=",
    "\x1b[m",
    "\x1b[1;31m",
    "\x1b[38;5;200m",
    "\x1b[K",
    "\x1b[1K",
    "\x1b[2K",
    "\x1b[J",
    "\x1b[1J",
    "\x1b[2J",
    "\x1b[3J",
    "\x1b[A",
    "\x1b[3A",
    "\x1b[B",
    "\x1b[7B",
    "\x1b[C",
    "\x1b[40C",
    "\x1b[D",
    "\x1b[9D",
    "\x1b[E",
    "\x1b[2E",
    "\x1b[F",
    "\x1b[G",
    "\x1b[15G",
    "\x1b[99G",
    "\x1b[H",
    "\x1b[5;10H",
    "\x1b[30;3H",
    "\x1b[0;0f",
    "\x1b[4d",
    "\x1b[@",
    "\x1b[3P",
    "\x1b[4X",
    "\x1b[2L",
    "\x1b[M",
    "\x1b[S",
    "\x1b[2T",
    "\x1b[3;9r",
    "\x1b[r",
    "\x1b[?25l",
    "\x1b[?2004h",
    "\x1b[?2026h",
    "\x1b[?2026l",
    "\x1b[?1049h",
    "\x1b[?1049l",
    "\x1b[?47h",
    "\x1b[?6h",
    "\x1b[?6;25l",
    "\x1b[?1J",
    "\x1b[?2K",
    "\x1b[>4;1m",
    "\x1b[ q",
    "\x1b[8;5;5t",
    "\x1b]0;title\x07",
    "\x1b]2;t\x1b\\",
    "\x1bP1$r\x1b\\",
    "\x1b[",
    "\x1b",
    "\x1b[12",
    "\x1b[20;5f",
    "\x1bD",
    "\x1bE",
    "\x1b#8",
    "\x1b[50b",
    "\x1b[?1047h",
];

#[test]
fn reachable_grid_renders_generated_streams_identically() {
    let mut seed: u64 = 0x2545_f491_4f6c_dd1d;
    let mut next = |limit: usize| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        (seed % limit as u64) as usize
    };
    for case in 0..6000 {
        let mut raw = String::new();
        // Long plain runs exercise wrapping; short mixed runs exercise every sequence.
        let length = if case % 4 == 0 { 400 } else { 40 };
        for _ in 0..next(length) {
            let token = if case % 4 == 0 && next(3) > 0 {
                "x"
            } else {
                TOKENS[next(TOKENS.len())]
            };
            raw.push_str(token);
        }
        assert_full_grid_equivalent(&raw, GENERATED_SIZES, "generated");
    }
}
