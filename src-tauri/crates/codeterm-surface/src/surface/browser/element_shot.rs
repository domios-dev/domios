use super::BrowserRuntime;
use codeterm_browser::PageChannel;
use serde_json::{json, Value};

const MAX_PIXELS: f64 = 16_777_216.0;
const VISIBLE_JS: &str = "function() { return this.isConnected && this.checkVisibility({checkOpacity: true, checkVisibilityCSS: true}); }";
const NOT_VISIBLE: &str = "not_visible: element is hidden or has no box";

#[derive(Debug, PartialEq, Eq)]
pub(super) enum ElementTarget {
    Ref(String),
    Selector(String),
}

impl ElementTarget {
    pub(super) fn parse(flag: &str, value: Option<&String>) -> Result<Self, String> {
        let value = value
            .filter(|v| !v.is_empty() && !v.starts_with("--"))
            .ok_or_else(|| format!("{flag} needs a value"))?;
        Ok(if flag == "--ref" {
            Self::Ref(format!("@{}", value.trim_start_matches('@')))
        } else {
            Self::Selector(value.clone())
        })
    }
}

/// Box model quads are viewport CSS pixels; the capture clip is page CSS pixels.
/// DPR never moves the clip, but it does multiply the saved image's pixels.
pub(super) fn element_clip(
    box_model: &Value,
    metrics: &Value,
    scale: f64,
) -> Result<[f64; 4], String> {
    let quad: Vec<f64> = box_model
        .pointer("/model/border")
        .and_then(Value::as_array)
        .map(|points| points.iter().filter_map(Value::as_f64).collect())
        .unwrap_or_default();
    if quad.len() != 8 {
        return Err(NOT_VISIBLE.into());
    }
    let number = |path: &str| {
        metrics
            .pointer(path)
            .and_then(Value::as_f64)
            .ok_or_else(|| format!("missing capture metric {path}"))
    };
    let scroll = [
        number("/cssLayoutViewport/pageX")?,
        number("/cssLayoutViewport/pageY")?,
    ];
    let span = |axis: usize| {
        let values = quad.iter().skip(axis).step_by(2);
        let low = values.clone().copied().fold(f64::INFINITY, f64::min);
        let high = values.copied().fold(f64::NEG_INFINITY, f64::max);
        if high <= low {
            return Err(NOT_VISIBLE.to_string());
        }
        let start = (low + scroll[axis]).floor().max(0.0);
        let length = (high + scroll[axis]).ceil() - start;
        if length <= 0.0 {
            return Err("not_visible: element lies outside the page".to_string());
        }
        Ok((start, length))
    };
    let (x, width) = span(0)?;
    let (y, height) = span(1)?;
    let density = scale * number("/devicePixelRatio")?;
    if width * height * density * density > MAX_PIXELS {
        return Err(
            "element exceeds capture pixel limit; lower --scale or target a smaller element".into(),
        );
    }
    Ok([x, y, width, height])
}

impl BrowserRuntime {
    async fn element_object(
        &self,
        page: &PageChannel,
        target: &ElementTarget,
    ) -> Result<String, String> {
        let (reply, pointer) = match target {
            ElementTarget::Ref(reference) => {
                let node = self
                    .resolve(std::slice::from_ref(reference))?
                    .backend_node_id;
                let reply = self
                    .send(page, "DOM.resolveNode", json!({"backendNodeId": node}))
                    .await
                    .map_err(|error| format!("stale: element detached; re-snapshot ({error})"))?;
                (reply, "/object/objectId")
            }
            ElementTarget::Selector(selector) => {
                let expression = format!("document.querySelector({})", json!(selector));
                let reply = self
                    .send(page, "Runtime.evaluate", json!({"expression": expression}))
                    .await?;
                if reply.get("exceptionDetails").is_some() {
                    return Err(format!("invalid_selector: {selector}"));
                }
                (reply, "/result/objectId")
            }
        };
        reply
            .pointer(pointer)
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| match target {
                ElementTarget::Ref(_) => "stale: element detached; re-snapshot".into(),
                ElementTarget::Selector(selector) => {
                    format!("not_found: no element matches selector {selector}")
                }
            })
    }

    async fn element_box(&self, page: &PageChannel, object_id: &str) -> Result<Value, String> {
        let node = json!({"objectId": object_id});
        let visible = self
            .send(
                page,
                "Runtime.callFunctionOn",
                json!({"objectId": object_id, "functionDeclaration": VISIBLE_JS, "returnByValue": true}),
            )
            .await?;
        if visible.pointer("/result/value").and_then(Value::as_bool) != Some(true) {
            return Err(NOT_VISIBLE.into());
        }
        self.send(page, "DOM.scrollIntoViewIfNeeded", node.clone())
            .await
            .map_err(|error| format!("{NOT_VISIBLE} ({error})"))?;
        self.send(page, "DOM.getBoxModel", node)
            .await
            .map_err(|error| format!("{NOT_VISIBLE} ({error})"))
    }

    pub(super) async fn element_screenshot(
        &self,
        page: &PageChannel,
        target: &ElementTarget,
        scale: Option<f64>,
        include_overlay: bool,
    ) -> Result<(String, Value), String> {
        let object_id = self.element_object(page, target).await?;
        let model = self.element_box(page, &object_id).await;
        let _ = self
            .send(
                page,
                "Runtime.releaseObject",
                json!({"objectId": object_id}),
            )
            .await;
        let metrics = self.screenshot_metrics(page).await?;
        let scale = scale.unwrap_or(1.0);
        let [x, y, width, height] = element_clip(&model?, &metrics, scale)?;
        let params = json!({
            "format": "png",
            "captureBeyondViewport": true,
            "clip": {"x": x, "y": y, "width": width, "height": height, "scale": scale}
        });
        let capture = || async {
            let shot = self
                .capture_screenshot(page, params.clone(), include_overlay)
                .await?;
            shot["data"]
                .as_str()
                .map(str::to_string)
                .ok_or_else(|| "screenshot returned no image".to_string())
        };
        let first = capture().await?;
        let verified = self
            .ensure_rendered_screenshot(page, first, true, capture)
            .await?;
        Ok((verified, metrics))
    }
}

#[cfg(test)]
mod tests;
