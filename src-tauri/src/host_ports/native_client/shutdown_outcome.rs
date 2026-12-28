use codeterm_types::server_bootstrap::ServerReady;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ExactServerShutdownResult {
    Confirmed {
        server: ServerReady,
        client_generation: u64,
        shutdown_leftovers: Vec<String>,
    },
    RefusedBeforeDispatch(ExactServerShutdownRefusal),
    UncertainAfterDispatch(ExactServerShutdownUncertainty),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ExactServerShutdownRefusal {
    ApiAttachmentUnavailable,
    NativeHostUnavailable,
    IncompatibleServerProtocol,
    StaleIncarnation,
    ProcessInspectionFailed,
    HelperArtifactInvalid,
    VerificationIoFailure,
    VerificationDeadline,
    VerificationInterrupted,
    HelperDeadlineBeforeDispatch,
    HelperUnavailable {
        exit_code: Option<i32>,
        detail: Option<String>,
    },
}

impl std::fmt::Display for ExactServerShutdownRefusal {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::HelperUnavailable { exit_code, detail } => {
                formatter.write_str("HelperUnavailable")?;
                match (exit_code, detail.as_deref()) {
                    (Some(code), Some(detail)) => {
                        write!(formatter, " (exit_code={code}: {detail})")
                    }
                    (Some(code), None) => write!(formatter, " (exit_code={code})"),
                    (None, Some(detail)) => write!(formatter, " ({detail})"),
                    (None, None) => Ok(()),
                }
            }
            other => write!(formatter, "{other:?}"),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ExactServerShutdownUncertainty {
    HelperOutcomeUnknown {
        exit_code: Option<i32>,
        detail: Option<String>,
    },
    HelperDeadlineAfterDispatch {
        last_step: Option<String>,
    },
    InvalidReply {
        detail: Option<String>,
    },
    ServerExitUnobserved {
        detail: Option<String>,
    },
}

impl std::fmt::Display for ExactServerShutdownUncertainty {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::HelperOutcomeUnknown { exit_code, detail } => {
                formatter.write_str("HelperOutcomeUnknown")?;
                match (exit_code, detail.as_deref()) {
                    (Some(code), Some(detail)) => {
                        write!(formatter, " (exit_code={code}: {detail})")
                    }
                    (Some(code), None) => write!(formatter, " (exit_code={code})"),
                    (None, Some(detail)) => write!(formatter, " ({detail})"),
                    (None, None) => Ok(()),
                }
            }
            Self::HelperDeadlineAfterDispatch { last_step } => {
                formatter.write_str("HelperDeadlineAfterDispatch")?;
                match last_step.as_deref() {
                    Some(step) => write!(formatter, " (last_step='{step}')"),
                    None => Ok(()),
                }
            }
            Self::InvalidReply { detail } => {
                formatter.write_str("InvalidReply")?;
                match detail.as_deref() {
                    Some(detail) => write!(formatter, " ({detail})"),
                    None => Ok(()),
                }
            }
            Self::ServerExitUnobserved { detail } => {
                formatter.write_str("ServerExitUnobserved")?;
                match detail.as_deref() {
                    Some(detail) => write!(formatter, " ({detail})"),
                    None => Ok(()),
                }
            }
        }
    }
}
