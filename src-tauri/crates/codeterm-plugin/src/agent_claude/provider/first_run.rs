use codeterm_types::pty::PendingPrompt;

pub(super) fn parse(screen: &str) -> Option<(PendingPrompt, usize)> {
    if let Some((prompt, _)) = oauth(screen) {
        return Some((prompt, 0));
    }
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
        let start = at
            + 2
            + lines[at + 2..]
                .iter()
                .take_while(|line| line.is_empty())
                .count();
        let end = start
            + lines[start..]
                .iter()
                .take_while(|line| {
                    !line.is_empty()
                        && !line
                            .chars()
                            .all(|ch| matches!(ch, '╌' | '─' | '━' | '═' | '-'))
                })
                .count();
        (lines[at], &lines[start..end], &lines[end..])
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
                .trim_start_matches(['✔', '✓'])
                .trim();
            match row.split_once(". ") {
                Some((number, label)) if number.chars().all(|c| c.is_ascii_digit()) => label.trim(),
                _ => row,
            }
        })
        .collect::<Vec<_>>();
    if theme.is_some()
        && (!(2..=16).contains(&labels.len())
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

const OAUTH_HEADER: &str = "Browser didn't open? Use the URL below to sign in (c to copy)";
const OAUTH_ENTRY: &str = "Paste code here if prompted";
const OAUTH_FOOTER: &str = "Esc to go back";

/// The live OAuth screen: its question, its one Back choice and the sign-in link.
pub(super) fn oauth(screen: &str) -> Option<(PendingPrompt, String)> {
    let lines = screen.lines().map(str::trim).collect::<Vec<_>>();
    let header = lines.iter().position(|line| *line == OAUTH_HEADER)?;
    let entry = header
        + 1
        + lines[header + 1..]
            .iter()
            .position(|line| line.starts_with(OAUTH_ENTRY))?;
    let footer = entry
        + 1
        + lines[entry + 1..]
            .iter()
            .position(|line| *line == OAUTH_FOOTER)?;
    if lines[footer + 1..].iter().any(|row| {
        row.chars()
            .next()
            .is_some_and(|c| matches!(c, '❯' | '>' | '›'))
    }) {
        return None;
    }
    let link = lines[header + 1..entry].concat();
    if !link.starts_with("https://")
        || !link.contains("/oauth/authorize?")
        || link.chars().any(char::is_whitespace)
    {
        return None;
    }
    Some((
        crate::prompt::build_prompt(OAUTH_HEADER.to_string(), vec![("Back".into(), "1".into())]),
        link,
    ))
}

pub(super) fn is_auth(prompt: &PendingPrompt) -> bool {
    prompt.question == "Select login method:" || prompt.question == OAUTH_HEADER
}

/// One sign-in code plus Enter, only while the OAuth screen is live.
pub(super) fn text_response(text: &str, screen: &str) -> Option<Vec<Vec<u8>>> {
    oauth(screen)?;
    let code = text.trim();
    if code.is_empty() || code.chars().any(char::is_control) {
        return None;
    }
    Some(vec![code.as_bytes().to_vec(), b"\r".to_vec()])
}

pub(super) fn response(index: usize, screen: &str) -> Option<Vec<Vec<u8>>> {
    if oauth(screen).is_some() {
        return (index == 0).then(|| vec![b"\x1b".to_vec()]);
    }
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
