use crate::service::agent_runtime::model::ItemCache;
use codeterm_types::agent::chat_types::ChatMsg;

pub(super) fn stamp(item: &mut ChatMsg, cache: &ItemCache, flow: &str, joined: bool) {
    item.tool_flow_id = Some(flow.to_owned());
    if let Some(previous) = cache
        .get(&item.id)
        .filter(|row| row.tool_flow_id.as_deref() == Some(flow))
    {
        item.input_mid_turn = previous.input_mid_turn;
        item.input_after_id = previous.input_after_id.clone();
    }
    if item.input_mid_turn.is_none() {
        item.input_mid_turn = Some(joined);
        if joined {
            item.input_after_id = cache
                .rows()
                .rev()
                .find(|row| row.id != item.id && row.tool_flow_id.as_deref() == Some(flow))
                .map(|row| row.id.clone());
        }
    }
}

#[cfg(test)]
mod tests;
