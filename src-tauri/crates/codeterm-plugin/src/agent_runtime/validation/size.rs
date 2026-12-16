use super::{RuntimeFailure, RuntimeFailureCode};
use serde::Serialize;

pub fn measured_runtime_size(
    value: &impl Serialize,
    limit: usize,
) -> Result<usize, RuntimeFailure> {
    struct Counter {
        used: usize,
        limit: usize,
    }
    impl std::io::Write for Counter {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.used = self.used.saturating_add(bytes.len());
            if self.used > self.limit {
                return Err(std::io::Error::other("runtime size limit"));
            }
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut counter = Counter { used: 0, limit };
    serde_json::to_writer(&mut counter, value).map_err(|_| {
        RuntimeFailure::new(
            RuntimeFailureCode::SizeLimit,
            "runtime value exceeds size limit",
        )
    })?;
    Ok(counter.used)
}

pub fn validate_runtime_size(value: &impl Serialize, limit: usize) -> Result<(), RuntimeFailure> {
    measured_runtime_size(value, limit).map(|_| ())
}

pub(crate) fn serialize_runtime_value(
    value: &impl Serialize,
    limit: usize,
) -> Result<String, RuntimeFailure> {
    struct Buffer {
        bytes: Vec<u8>,
        limit: usize,
    }
    impl std::io::Write for Buffer {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            if self.bytes.len().saturating_add(bytes.len()) > self.limit {
                return Err(std::io::Error::other("runtime size limit"));
            }
            self.bytes.extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut buffer = Buffer {
        bytes: Vec::new(),
        limit,
    };
    serde_json::to_writer(&mut buffer, value).map_err(|_| {
        RuntimeFailure::new(
            RuntimeFailureCode::SizeLimit,
            "runtime value exceeds size limit",
        )
    })?;
    String::from_utf8(buffer.bytes)
        .map_err(|error| RuntimeFailure::new(RuntimeFailureCode::InvalidSchema, error.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_runtime::RuntimeReduction;

    #[test]
    fn measured_runtime_size_matches_json_bytes_and_enforces_exact_limit() {
        let reduction = RuntimeReduction {
            state: serde_json::json!({"epoch": 1, "note": "caf\u{00e9}"}),
            events: Vec::new(),
        };
        let total = serde_json::to_vec(&reduction).unwrap().len();
        let state = measured_runtime_size(&reduction.state, total).unwrap();
        let events = measured_runtime_size(&reduction.events, total).unwrap();
        assert_eq!(state + events + r#"{"state":,"events":}"#.len(), total);
        assert_eq!(
            measured_runtime_size(&reduction.state, state).unwrap(),
            state
        );
        assert!(measured_runtime_size(&reduction.state, state - 1).is_err());
    }
}
