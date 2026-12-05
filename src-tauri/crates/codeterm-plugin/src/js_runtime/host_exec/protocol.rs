#[derive(Default, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub(super) struct ExecResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub stdout: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub stderr: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub output_too_large: Option<ExecOutputTooLarge>,
}

#[derive(serde::Serialize, ts_rs::TS)]
pub(super) struct ExecPollResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub done: Option<bool>,
    #[serde(flatten)]
    pub result: ExecResult,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub(in crate::js_runtime) enum ExecWriteErrorCode {
    NotFound,
    NotPiped,
    StdinClosed,
    ProcessExited,
    DataTooLarge,
    WriteFailed,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub(in crate::js_runtime) struct ExecWriteResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub bytes_written: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub code: Option<ExecWriteErrorCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<String>,
}

impl ExecWriteResult {
    pub(super) fn written(bytes: usize) -> Self {
        Self {
            ok: true,
            bytes_written: Some(bytes),
            code: None,
            error: None,
        }
    }

    pub(super) fn refused(code: ExecWriteErrorCode) -> Self {
        let error = match code {
            ExecWriteErrorCode::NotFound => "exec job not found",
            ExecWriteErrorCode::NotPiped => "exec was not started with stdin: \"pipe\"",
            ExecWriteErrorCode::StdinClosed => "exec stdin is closed",
            ExecWriteErrorCode::ProcessExited => "exec is no longer running",
            ExecWriteErrorCode::DataTooLarge => "execWrite data exceeds 65536 byte limit",
            ExecWriteErrorCode::WriteFailed => "failed to write to exec stdin",
        };
        Self {
            ok: false,
            bytes_written: None,
            code: Some(code),
            error: Some(error.to_owned()),
        }
    }
}

pub(super) fn export(config: &ts_rs::Config) -> Result<(), Box<dyn std::error::Error>> {
    use ts_rs::TS;
    ExecResult::export_all(config)?;
    ExecPollResult::export_all(config)?;
    ExecWriteErrorCode::export_all(config)?;
    ExecWriteResult::export_all(config)?;
    Ok(())
}

#[cfg(test)]
mod tests;
#[derive(Clone, serde::Deserialize, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub(super) struct ExecOutputTooLarge {
    pub stream: String,
    pub limit_bytes: usize,
    pub actual_bytes: usize,
}
