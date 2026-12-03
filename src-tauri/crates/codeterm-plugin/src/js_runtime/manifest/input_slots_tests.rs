use super::PluginManifest;

#[test]
fn input_slots_manifest_validates_one_shot_persistent_and_rejects_bad_declarations() {
    let valid = serde_json::json!({
        "id": "telegram-client",
        "version": "1.0.0",
        "displayName": "Telegram Client",
        "capabilities": {
            "inputSlots": [
                {
                    "id": "login_password",
                    "kind": "password",
                    "mode": "one_shot",
                    "reason": "Telegram 2FA password"
                },
                {
                    "id": "api_hash",
                    "kind": "key",
                    "mode": "persistent",
                    "reason": "Telegram API hash",
                    "vaultName": "domios:plugin:telegram-client:api_hash"
                }
            ]
        }
    });
    let parsed = PluginManifest::from_json_str(&valid.to_string()).expect("valid inputSlots");
    assert_eq!(parsed.capabilities.input_slots.len(), 2);

    let foreign_vault = serde_json::json!({
        "id": "telegram-client",
        "version": "1.0.0",
        "displayName": "Telegram Client",
        "capabilities": {
            "inputSlots": [{
                "id": "api_hash",
                "kind": "key",
                "mode": "persistent",
                "reason": "Bad namespace",
                "vaultName": "domios:plugin:other-plugin:api_hash"
            }]
        }
    });
    assert!(PluginManifest::from_json_str(&foreign_vault.to_string()).is_err());

    let unknown_field = serde_json::json!({
        "id": "telegram-client",
        "version": "1.0.0",
        "displayName": "Telegram Client",
        "capabilities": {
            "inputSlots": [{
                "id": "login_password",
                "kind": "password",
                "mode": "one_shot",
                "reason": "2FA",
                "extraField": true
            }]
        }
    });
    assert!(PluginManifest::from_json_str(&unknown_field.to_string()).is_err());
}
