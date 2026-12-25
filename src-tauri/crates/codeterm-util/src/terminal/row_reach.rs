//! Upper bound on the cursor rows a byte stream reaches under vt100 0.18, read
//! with the same vte state machine vt100 drives. On a grid two rows taller than
//! that bound nothing scrolls or clamps, so every taller grid renders the same.

/// Narrower grids leave too little room to bound wrapping usefully.
const MIN_COLS: u16 = 16;

/// Grid height at which `bytes` renders exactly as on any taller grid, or `None`
/// when the stream uses an operation whose effect depends on the grid height.
pub(super) fn reachable_rows(bytes: &[u8], cols: u16) -> Option<u16> {
    if cols < MIN_COLS {
        return None;
    }
    let mut reach = RowReach {
        cols: u64::from(cols),
        ..RowReach::default()
    };
    vte::Parser::new().advance(&mut reach, bytes);
    if reach.height_dependent {
        return None;
    }
    // A wrap needs the column to climb from at most 2 back to at least cols - 1.
    let wraps = reach.column_climb / u64::from(cols - 3) + 1;
    let max_row = reach
        .max_set_row
        .saturating_add(reach.row_climb)
        .saturating_add(wraps);
    // The spare row keeps the cursor off the bottom row, where a line feed scrolls.
    u16::try_from(max_row.saturating_add(2)).ok()
}

#[derive(Default)]
struct RowReach {
    cols: u64,
    /// Highest row an absolute positioning sequence selects.
    max_set_row: u64,
    /// Sum of every downward relative move.
    row_climb: u64,
    /// Sum of every rightward column move, overestimated.
    column_climb: u64,
    height_dependent: bool,
}

impl vte::Perform for RowReach {
    fn print(&mut self, _: char) {
        // vt100 advances at most two columns per printed character.
        self.column_climb += 2;
    }

    fn execute(&mut self, byte: u8) {
        match byte {
            b'\n' | 0x0b | 0x0c => self.row_climb += 1,
            b'\t' => self.column_climb += 8,
            _ => {}
        }
    }

    fn esc_dispatch(&mut self, intermediates: &[u8], _ignore: bool, byte: u8) {
        match (intermediates, byte) {
            // DECALN fills every row; vt100 0.18 ignores it, a later version may not.
            ([b'#'], b'8') => self.height_dependent = true,
            (_, _) if !intermediates.is_empty() => {}
            // DECRC restores a row already reached and any column.
            (_, b'8') => self.column_climb += self.cols,
            // IND and NEL move down one row (unhandled by vt100 0.18; bounded anyway).
            (_, b'D' | b'E') => self.row_climb += 1,
            // RI scrolls the whole grid down at the top row.
            (_, b'M') => self.height_dependent = true,
            _ => {}
        }
    }

    fn csi_dispatch(
        &mut self,
        params: &vte::Params,
        intermediates: &[u8],
        _ignore: bool,
        action: char,
    ) {
        match intermediates.first() {
            None => match action {
                'B' | 'E' => self.row_climb += u64::from(first_param(params, 1)),
                'C' | 'G' | '`' => {
                    self.column_climb += u64::from(first_param(params, 1)).min(self.cols)
                }
                // REP prints the previous character again, up to two columns each.
                'b' => self.column_climb += 2 * u64::from(first_param(params, 1)),
                // HVP is CUP under another final byte (handled by vt100 0.17+).
                'H' | 'f' => {
                    let mut groups = params.iter();
                    let row = canonical(groups.next(), 1);
                    let col = canonical(groups.next(), 1);
                    self.max_set_row = self.max_set_row.max(u64::from(row) - 1);
                    self.column_climb += u64::from(col).min(self.cols);
                }
                'd' => {
                    let row = u64::from(first_param(params, 1)) - 1;
                    self.max_set_row = self.max_set_row.max(row);
                }
                // IL, DL, SU, SD and DECSTBM act on the grid's full height.
                'L' | 'M' | 'S' | 'T' | 'r' => self.height_dependent = true,
                _ => {}
            },
            Some(b'?') if matches!(action, 'h' | 'l') => {
                // Origin mode and the alternate grids depend on the grid height.
                if params
                    .iter()
                    .any(|group| matches!(group.first(), Some(6 | 47 | 1047 | 1049)))
                {
                    self.height_dependent = true;
                }
            }
            _ => {}
        }
    }
}

fn first_param(params: &vte::Params, default: u16) -> u16 {
    canonical(params.iter().next(), default)
}

/// vt100's parameter canonicalization: a missing or zero value takes the default.
fn canonical(group: Option<&[u16]>, default: u16) -> u16 {
    match group.and_then(|values| values.first().copied()) {
        None | Some(0) => default,
        Some(value) => value,
    }
}
