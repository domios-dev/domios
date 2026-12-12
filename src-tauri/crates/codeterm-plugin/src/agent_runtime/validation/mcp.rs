use super::{identifier, invalid, mismatch};
use crate::agent_runtime::{RuntimeFailure, RuntimeMcpServer};
use std::collections::HashSet;

const MAX_MCP_SERVERS: usize = 64;
const MAX_MCP_TOOL_COUNT: u32 = 1024;
const MAX_MCP_ERROR_LEN: usize = 256;
const MAX_MCP_REASON_LEN: usize = 256;

fn safe_text(value: &str, max_len: usize) -> bool {
    !value.is_empty() && value.len() <= max_len && !value.chars().any(char::is_control)
}

fn valid_scope(scope: &str) -> bool {
    !scope.is_empty()
        && scope.len() <= 32
        && scope
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

pub(super) fn validate_result(
    action: &str,
    target: &str,
    thread_id: &str,
    available: bool,
    reason: Option<&str>,
    servers: &[RuntimeMcpServer],
) -> Result<bool, RuntimeFailure> {
    if action != "mcp" || target != thread_id || !identifier(thread_id) {
        return Ok(false);
    }
    if let Some(reason) = reason {
        if !safe_text(reason, MAX_MCP_REASON_LEN) {
            return Err(invalid("invalid MCP unavailability reason"));
        }
    }
    if !available && !servers.is_empty() {
        return Err(mismatch("unavailable MCP response carried server entries"));
    }
    if servers.len() > MAX_MCP_SERVERS {
        return Err(invalid("too many MCP servers in runtime response"));
    }
    let mut seen = HashSet::new();
    for server in servers {
        if !safe_text(&server.name, 128)
            || server.name.trim() != server.name
            || !seen.insert(&server.name)
        {
            return Err(invalid("invalid or duplicate MCP server name"));
        }
        if let Some(scope) = &server.scope {
            if !valid_scope(scope) {
                return Err(invalid("invalid MCP server scope"));
            }
        }
        if let Some(info) = &server.server_info {
            if !safe_text(&info.name, 128)
                || info
                    .version
                    .as_deref()
                    .is_some_and(|version| !safe_text(version, 64))
            {
                return Err(invalid("invalid MCP server info"));
            }
        }
        if server
            .tool_count
            .is_some_and(|count| count > MAX_MCP_TOOL_COUNT)
        {
            return Err(invalid("MCP tool count exceeds bound"));
        }
        if let Some(error) = &server.error {
            if !safe_text(error, MAX_MCP_ERROR_LEN) {
                return Err(invalid("invalid MCP server error summary"));
            }
        }
    }
    Ok(true)
}
