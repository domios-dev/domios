use serde_json::{json, Value};

const FIELD: &str = "signInRequirement";

fn methods(state: &Value) -> Option<Vec<Value>> {
    clean_methods(state.get("authentication")?.get("methods")?)
}

fn clean_methods(methods: &Value) -> Option<Vec<Value>> {
    methods.as_array()?.iter().map(|method| {
        let mut value = json!({"id":method.get("id")?.as_str()?,"name":method.get("name")?.as_str()?,"available":method.get("available")?.as_bool()?});
        if let Some(input) = method.get("input") {
            if !matches!(input.as_str(), Some("none" | "apiKey")) { return None; }
            value["input"] = input.clone();
        }
        Some(value)
    }).collect()
}

fn method_set(methods: &[Value]) -> Vec<String> {
    let mut ids = methods
        .iter()
        .map(|method| {
            json!([
                method["id"],
                method["input"].as_str().unwrap_or("none"),
                method["available"]
            ])
            .to_string()
        })
        .collect::<Vec<_>>();
    ids.sort();
    ids
}

/// Keeps only a negative authentication fact; it never restores a running sign-in or a grant.
pub fn retain_runtime_signin_requirement(
    previous: Option<&Value>,
    next: &mut Value,
    provider: &str,
    account: &str,
    namespace: Option<&str>,
    observed: bool,
) {
    if !observed {
        if next["authentication"]["state"] == "needs_auth" {
            next["authentication"]["state"] = "unknown".into();
        }
        if next["auth"] == "signedOut" && next["authentication"].is_object() {
            next["auth"] = "unknown".into();
        }
    }
    if let Some(fields) = next.as_object_mut() {
        fields.remove(FIELD);
    }
    if next["auth"] == "signedIn" || next["authentication"]["state"] == "authenticated" {
        return;
    }
    let offered = methods(next);
    let current = if observed
        && (next["authentication"]["state"] == "needs_auth" || next["auth"] == "signedOut")
    {
        offered.clone().map(|methods| json!({"provider":provider,"account":account,"namespace":namespace,"methods":methods}))
    } else {
        None
    };
    let retained = previous.and_then(|previous| {
        if previous["auth"] == "signedIn" || previous["authentication"]["state"] == "authenticated" { return None; }
        previous.get(FIELD).cloned().or_else(|| {
            let binding = previous.get("loginBinding")?;
            if (previous["authentication"]["state"] != "needs_auth" && previous["auth"] != "signedOut")
                || binding["providerId"].as_str() != Some(provider)
                || binding["account"].as_str().unwrap_or("default") != account {
                return None;
            }
            methods(previous).map(|methods| json!({"provider":provider,"account":account,"namespace":namespace,"methods":methods}))
        })
    }).filter(|fact| fact["provider"].as_str() == Some(provider)
        && fact["account"].as_str() == Some(account)
        && fact["namespace"].as_str() == namespace);
    let Some(fact) = current.or(retained) else {
        return;
    };
    let Some(clean) = clean_methods(&fact["methods"]) else {
        return;
    };
    let mut fact =
        json!({"provider":provider,"account":account,"namespace":namespace,"methods":clean});
    let Some(known) = fact["methods"].as_array() else {
        return;
    };
    if let Some(offered) = offered {
        if method_set(known) != method_set(&offered) {
            return;
        }
        fact["methods"] = offered.into();
    }
    next["authentication"] = json!({"state":"needs_auth","methods":fact["methods"]});
    next[FIELD] = fact;
}
