use serde_json::Value;

pub fn handle(json_mode: bool) {
    let (base, _) = crate::read_api_config();
    let http = match crate::build_local_api() {
        Ok(client) => client,
        Err(error) => {
            crate::cmd::print::fail(1, format!("failed to build HTTP client: {error}"));
        }
    };
    let response = match http.get(format!("{base}/api/machine-load")).send() {
        Ok(response) => response,
        Err(error) => crate::cmd::print::fail(1, error.to_string()),
    };
    let status = response.status();
    if !status.is_success() {
        let body = response.text().unwrap_or_default();
        crate::cmd::print::fail_http(1, status.as_u16(), &body);
    }
    match response.json::<Value>() {
        Ok(load) if json_mode => crate::cmd::print::print_json(&load),
        Ok(load) => print!("{}", render(&load)),
        Err(error) => crate::cmd::print::fail(1, format!("parse json: {error}")),
    }
}

pub fn render(load: &Value) -> String {
    let state = load["state"].as_str().unwrap_or("unknown");
    let cpu = match load["cpu_percent"].as_f64() {
        Some(percent) => format!(
            "{percent:.0}% of {} cpus over {} s",
            load["cpus"],
            load["cpu_window_ms"].as_u64().unwrap_or(0).div_ceil(1000)
        ),
        None => "not measured".into(),
    };
    format!(
        "state:   {}\ncpu:     {cpu}\nmemory:  {}\ndisk:    {}\n",
        state.replace('_', " "),
        free_of(load, "memory_available_bytes", "memory_total_bytes"),
        free_of(load, "disk_free_bytes", "disk_total_bytes"),
    )
}

fn free_of(load: &Value, free: &str, total: &str) -> String {
    const GIB: f64 = 1024.0 * 1024.0 * 1024.0;
    match (load[free].as_f64(), load[total].as_f64()) {
        (Some(free), Some(total)) => {
            format!("{:.1} of {:.1} GiB free", free / GIB, total / GIB)
        }
        _ => "not measured".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::render;
    use serde_json::json;

    #[test]
    fn unmeasured_values_are_named_instead_of_shown_as_zero() {
        let out = render(&json!({
            "state": "low_memory", "cpu_percent": null, "cpu_window_ms": 1000, "cpus": 16,
            "memory_available_bytes": 1u64 << 31, "memory_total_bytes": 1u64 << 35,
            "disk_free_bytes": null, "disk_total_bytes": null,
        }));
        assert!(out.contains("low memory"));
        assert!(out.contains("2.0 of 32.0 GiB free"));
        assert_eq!(out.matches("not measured").count(), 2);
    }
}
