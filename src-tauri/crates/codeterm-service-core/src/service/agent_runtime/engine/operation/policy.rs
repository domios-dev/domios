use serde_json::Value;

fn policy_label(value: Option<&Value>) -> &'static str {
    match value {
        None => "missing",
        Some(Value::Null) => "null",
        Some(Value::String(label)) => match label.as_str() {
            "read-only" => "read-only",
            "read-only-with-writable-roots" => "read-only-with-writable-roots",
            "workspace-write" => "workspace-write",
            "danger-full-access" => "danger-full-access",
            "full-access" => "full-access",
            "approval-required" => "approval-required",
            "auto-accept-edits" => "auto-accept-edits",
            "auto" => "auto",
            "plan" => "plan",
            "never" => "never",
            "on-request" => "on-request",
            "untrusted" => "untrusted",
            "trusted" => "trusted",
            "user" => "user",
            "auto_review" => "auto_review",
            "readOnly" => "readOnly",
            "workspaceWrite" => "workspaceWrite",
            "dangerFullAccess" => "dangerFullAccess",
            "externalSandbox" => "externalSandbox",
            ":workspace" => ":workspace",
            ":read-only" => ":read-only",
            _ => "other",
        },
        Some(_) => "other",
    }
}

fn policy_fields(value: &Value) -> Value {
    let sandbox = value.get("sandbox");
    let sandbox = sandbox
        .filter(|sandbox| !sandbox.is_object())
        .or_else(|| sandbox.and_then(|sandbox| sandbox.get("type")));
    serde_json::json!({
        "mode":policy_label(value.get("mode")),
        "approval":policy_label(value.get("approvalPolicy")),
        "reviewer":policy_label(value.get("approvalsReviewer")),
        "sandbox":policy_label(sandbox),
        "sandboxPolicy":policy_label(value.get("sandboxPolicy").and_then(|policy| policy.get("type"))),
        "profile":policy_label(value.get("activePermissionProfile").and_then(|profile| profile.get("id"))),
        "permissions":policy_label(value.get("permissions")),
        "configSandbox":policy_label(value.get("config").and_then(|config| config.get("sandbox_mode"))),
        "projectTrust":policy_label(value.get("config").and_then(|config| config.get("projects"))
            .and_then(|projects| value.get("cwd").and_then(Value::as_str).and_then(|cwd| projects.get(cwd)))
            .and_then(|project| project.get("trust_level"))),
    })
}

pub(in crate::service::agent_runtime::engine) fn policy_projection(value: &Value) -> Value {
    let nested = value.get("threadSettings");
    let selected_nested = match nested {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(value)) => value.as_f64().is_some_and(|value| value != 0.0),
        Some(Value::String(value)) => !value.is_empty(),
        Some(_) => true,
    };
    let selected = if selected_nested {
        &value["threadSettings"]
    } else {
        value
    };
    serde_json::json!({
        "threadSettingsSelected":selected_nested,
        "top":policy_fields(value),
        "topThread":policy_fields(&value["thread"]),
        "selected":policy_fields(selected),
        "selectedThread":policy_fields(&selected["thread"]),
    })
}
