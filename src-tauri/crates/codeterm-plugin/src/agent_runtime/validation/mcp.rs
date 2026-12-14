use super::{identifier, invalid, mismatch};
use crate::agent_runtime::{
    RuntimeFailure, RuntimeMcpServer, RuntimeMcpServerStatus, RuntimeMcpTransport,
};
use std::collections::HashSet;

const MAX_MCP_SERVERS: usize = 64;
const MAX_MCP_TOOL_COUNT: u32 = 1024;

fn valid_server_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value.trim() == value
        && !value.chars().any(char::is_control)
}

fn valid_display_scope(scope: &str) -> bool {
    matches!(
        scope,
        "project" | "user" | "local" | "dynamic" | "plugin" | "provider" | "managed"
    )
}

fn reconnectable_scope(scope: Option<&str>) -> bool {
    matches!(
        scope,
        Some("project" | "user" | "local" | "dynamic" | "plugin" | "provider")
    )
}

fn toggleable_scope(scope: Option<&str>) -> bool {
    matches!(scope, Some("project" | "user" | "local" | "dynamic"))
}

fn actionable_transport(transport: Option<RuntimeMcpTransport>) -> bool {
    matches!(
        transport,
        Some(
            RuntimeMcpTransport::Stdio
                | RuntimeMcpTransport::Sse
                | RuntimeMcpTransport::Http
                | RuntimeMcpTransport::ProviderProxy
        )
    )
}

fn valid_server_info_name(value: &str) -> bool {
    let mut bytes = value.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    value.len() <= 64
        && first.is_ascii_alphanumeric()
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b' ' | b'.' | b'_' | b'-'))
}

fn valid_server_info_version(value: &str) -> bool {
    let mut bytes = value.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    value.len() <= 32
        && first.is_ascii_alphanumeric()
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'+' | b'-'))
}

/// The provider plugin removes credentials and link details before it reports a reason.
fn valid_error(value: &str) -> bool {
    !value.is_empty() && value.len() <= 1024 && !value.chars().any(char::is_control)
}

/// A web page over https, or a plain http page on this computer only.
pub(super) fn valid_sign_in_url(value: &str) -> bool {
    if value.len() > 8192 || value.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return false;
    }
    let Some((scheme, rest)) = value.split_once("://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if authority.is_empty() || authority.contains(['@', '\\']) {
        return false;
    }
    scheme.eq_ignore_ascii_case("https")
        || scheme.eq_ignore_ascii_case("http")
            && ["localhost", "127.0.0.1", "[::1]"].iter().any(|host| {
                authority
                    .to_ascii_lowercase()
                    .strip_prefix(host)
                    .is_some_and(|port| {
                        port.is_empty()
                            || port.strip_prefix(':').is_some_and(|digits| {
                                digits.bytes().all(|b| b.is_ascii_digit())
                                    && digits.parse::<u16>().is_ok()
                            })
                    })
            })
}

fn valid_static_reason(value: &str) -> bool {
    matches!(
        value,
        "Live session handle is not active."
            | "MCP server inspection is unavailable on this runtime."
    )
}

pub(super) fn validate_result(
    action: &str,
    target: &str,
    thread_id: &str,
    available: bool,
    reason: Option<&str>,
    servers: &[RuntimeMcpServer],
    generation: u64,
) -> Result<bool, RuntimeFailure> {
    if action != "mcp" || target != thread_id || !identifier(thread_id) {
        return Ok(false);
    }
    if let Some(reason) = reason {
        if !valid_static_reason(reason) {
            return Err(invalid("invalid MCP unavailability reason"));
        }
    }
    if available && generation == 0 {
        return Err(mismatch("available MCP response lacks live generation"));
    }
    if !available && (!servers.is_empty() || generation != 0) {
        return Err(mismatch("unavailable MCP response carried live state"));
    }
    if servers.len() > MAX_MCP_SERVERS {
        return Err(invalid("too many MCP servers in runtime response"));
    }
    let mut seen = HashSet::new();
    for server in servers {
        if !valid_server_name(&server.name) || !seen.insert(&server.name) {
            return Err(invalid("invalid or duplicate MCP server name"));
        }
        if let Some(scope) = server.scope.as_deref() {
            if !valid_display_scope(scope) {
                return Err(invalid("invalid MCP server scope"));
            }
        }
        if let Some(info) = &server.server_info {
            if !valid_server_info_name(&info.name)
                || info
                    .version
                    .as_deref()
                    .is_some_and(|version| !valid_server_info_version(version))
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
        if let Some(error) = server.error.as_deref() {
            if !valid_error(error) {
                return Err(invalid("invalid MCP server error summary"));
            }
        }
        if server
            .sign_in_url
            .as_deref()
            .is_some_and(|url| !valid_sign_in_url(url))
        {
            return Err(invalid("invalid MCP sign-in link"));
        }
        if server.can_reconnect
            && (matches!(
                server.status,
                RuntimeMcpServerStatus::Disabled | RuntimeMcpServerStatus::Unknown
            ) || !actionable_transport(server.transport)
                || !reconnectable_scope(server.scope.as_deref()))
        {
            return Err(mismatch("MCP server reconnect flag violates policy"));
        }
        if server.can_toggle
            && (matches!(server.status, RuntimeMcpServerStatus::Unknown)
                || !actionable_transport(server.transport)
                || !toggleable_scope(server.scope.as_deref()))
        {
            return Err(mismatch("MCP server toggle flag violates policy"));
        }
    }
    Ok(true)
}
