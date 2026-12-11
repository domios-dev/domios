use super::*;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppEnvelope {
    pub app_id: String,
    pub slug: Option<String>,
    pub title: String,
    pub icon: Option<String>,
}

impl MessageEnvelope {
    pub fn app(context: impl Into<String>, app: AppEnvelope) -> Self {
        let context = context.into();
        Self {
            kind: MessageKind::Message,
            from_label: app.title.clone(),
            context: (!context.trim().is_empty()).then_some(context),
            from_app: Some(app),
            ..Default::default()
        }
    }
}

pub(super) fn opening(envelope: &MessageEnvelope) -> Option<String> {
    let app = envelope.from_app.as_ref()?;
    let mut attrs = vec![("from", "app".to_string())];
    if let Some(context) = envelope
        .context
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        attrs.push(("context", context.to_string()));
    }
    if let Some(slug) = app
        .slug
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        attrs.push(("app", slug.to_string()));
    }
    let app_id = app.app_id.trim();
    if !app_id.is_empty() {
        attrs.push(("app_id", app_id.to_string()));
    }
    let title = clean_name(&app.title);
    if !title.is_empty() {
        attrs.push(("title", title));
    }
    if let Some(icon) = app
        .icon
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        attrs.push(("icon", icon.to_string()));
    }
    Some(domios_opening_tag(&attrs))
}
