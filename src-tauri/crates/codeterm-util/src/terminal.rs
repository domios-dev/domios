//! VT100 terminal emulation helpers for rendering PTY output as plain text.

mod row_reach;

pub fn clean_terminal_output(raw: &str) -> String {
    clean_terminal_output_sized(raw, 500, 200)
}

pub fn clean_terminal_output_sized(raw: &str, rows: u16, cols: u16) -> String {
    // vt100 wrap scrolling underflows on a one-row grid.
    let rows = rows.max(2);
    let cols = cols.max(1);
    // Rows the stream provably never reaches stay blank and only add trimmed newlines,
    // so a grid cut to the reachable rows renders identically at a fraction of the cost.
    let grid_rows = row_reach::reachable_rows(raw.as_bytes(), cols)
        .map_or(rows, |reachable| reachable.min(rows));
    render(raw, grid_rows, cols)
}

fn nz(value: u16) -> std::num::NonZeroU16 {
    std::num::NonZeroU16::new(value).unwrap_or(std::num::NonZeroU16::MIN)
}

fn render(raw: &str, rows: u16, cols: u16) -> String {
    // The finite capture must retain every scrolled row; vt100 allocates history lazily.
    let mut parser = vt100::Parser::new(nz(rows), nz(cols), usize::MAX);
    parser.process(raw.as_bytes());
    let screen = parser.screen_mut();
    screen.set_scrollback(usize::MAX);
    let mut remaining = screen.scrollback();
    let mut output = String::new();
    let mut wrapped = false;
    loop {
        screen.set_scrollback(remaining);
        let count = if remaining == 0 {
            usize::from(rows)
        } else {
            remaining.min(usize::from(rows))
        };
        for (row, text) in screen.rows(0, cols).take(count).enumerate() {
            if wrapped && text.is_empty() {
                output.push('\n');
            }
            output.push_str(&text);
            wrapped = screen.row_wrapped(row as u16);
            if !wrapped {
                output.push('\n');
            }
        }
        if remaining == 0 {
            break;
        }
        remaining -= count;
    }
    output.truncate(output.trim_end_matches('\n').len());
    output
}

#[cfg(test)]
mod tests;
