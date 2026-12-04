use codeterm_types::pty::PendingPrompt;

pub(super) fn parse(screen: &str) -> Option<(PendingPrompt, usize)> {
    let lines = screen.lines().map(str::trim).collect::<Vec<_>>();
    if lines.contains(&"Security notes:")
        && lines
            .iter()
            .rev()
            .find(|line| !line.is_empty())
            .is_some_and(|line| *line == "Press Enter to continue")
    {
        return Some((
            crate::prompt::build_prompt(
                "Security notes:".into(),
                vec![("Continue".into(), "1".into())],
            ),
            0,
        ));
    }
    let theme = lines
        .iter()
        .position(|line| *line == "Choose the text style that looks best with your terminal");
    let login = lines
        .iter()
        .position(|line| *line == "Select login method:");
    let bypass = lines
        .iter()
        .position(|line| *line == "WARNING: Claude Code running in Bypass Permissions mode");
    let (question, rows, after_rows) = if let Some(at) = theme {
        if lines.get(at + 1) != Some(&"To change this later, run /theme") {
            return None;
        }
        (lines[at], lines.get(at + 2..at + 9)?, lines.get(at + 9..)?)
    } else if let Some(at) = login {
        (lines[at], lines.get(at + 1..at + 4)?, lines.get(at + 4..)?)
    } else if let Some(at) = bypass {
        let footer = lines
            .iter()
            .enumerate()
            .find(|(i, line)| *i > at && **line == "Enter to confirm · Esc to cancel")?
            .0;
        (
            lines[at],
            lines.get(footer.checked_sub(2)?..footer)?,
            lines.get(footer + 1..)?,
        )
    } else {
        return None;
    };
    if after_rows.iter().any(|row| {
        row.chars()
            .next()
            .is_some_and(|c| matches!(c, '❯' | '>' | '›'))
    }) {
        return None;
    }
    let marked = rows
        .iter()
        .enumerate()
        .filter(|(_, row)| row.starts_with('❯') || row.starts_with('>'))
        .map(|(i, _)| i)
        .collect::<Vec<_>>();
    if marked.len() != 1 {
        return None;
    }
    let labels = rows
        .iter()
        .map(|row| {
            let row = row
                .trim_start_matches(['❯', '>'])
                .trim()
                .trim_start_matches('✔')
                .trim();
            match row.split_once(". ") {
                Some((number, label)) if number.chars().all(|c| c.is_ascii_digit()) => label.trim(),
                _ => row,
            }
        })
        .collect::<Vec<_>>();
    if theme.is_some()
        && (labels.len() != 7
            || labels[0] != "Auto (match terminal)"
            || labels.iter().any(|label| label.is_empty()))
    {
        return None;
    }
    if login.is_some()
        && (labels.len() != 3
            || !labels[0].starts_with("Claude account with subscription")
            || !labels[1].starts_with("Anthropic Console account")
            || !labels[2].starts_with("3rd-party platform"))
    {
        return None;
    }
    if bypass.is_some() && labels != ["No, exit", "Yes, I accept"] {
        return None;
    }
    let options = labels
        .iter()
        .enumerate()
        .map(|(i, label)| (label.to_string(), (i + 1).to_string()))
        .collect();
    Some((
        crate::prompt::build_prompt(question.to_string(), options),
        marked[0],
    ))
}

pub(super) fn response(index: usize, screen: &str) -> Option<Vec<Vec<u8>>> {
    let (prompt, focused) = parse(screen)?;
    if index >= prompt.options.len() {
        return None;
    }
    let key: &[u8] = if index >= focused {
        b"\x1b[B"
    } else {
        b"\x1b[A"
    };
    let mut steps = vec![key.to_vec(); index.abs_diff(focused)];
    steps.push(b"\r".to_vec());
    Some(steps)
}
