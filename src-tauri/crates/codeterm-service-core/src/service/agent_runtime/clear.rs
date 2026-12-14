use super::engine::Session;

pub const WORKING: &str = "The agent is still working. Stop it first or open a new chat.";

/// `/clear` may name the conversation it starts. An agent's own `/new` or `/reset` command stays its own.
pub(super) fn is_command(session: &Session, text: &str) -> bool {
    let first = text.split_whitespace().next().unwrap_or_default();
    let name = first.strip_prefix('/').unwrap_or_default().to_lowercase();
    match name.as_str() {
        "clear" => true,
        "new" | "reset" => {
            let context = session.context.lock();
            let commands = context.settings.commands.as_ref();
            !commands.is_some_and(|commands| commands.iter().any(|command| command.name == name))
        }
        _ => false,
    }
}
