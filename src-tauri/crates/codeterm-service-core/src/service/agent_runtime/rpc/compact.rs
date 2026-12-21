use super::{Client, RuntimeFailure, RuntimeFrame};
use serde_json::json;
use tokio::time::Instant;

pub(super) struct BufferedCompact {
    id: String,
    deadline: Instant,
    frames: Vec<RuntimeFrame>,
}

pub(in crate::service::agent_runtime) struct CompactRequest {
    client: Client,
    id: String,
    finished: bool,
}

impl Client {
    pub(in crate::service::agent_runtime) fn begin_compact(
        &self,
        deadline: Instant,
    ) -> Result<CompactRequest, RuntimeFailure> {
        let mut active = self.0.compact.lock();
        if active.is_some() {
            return Err(RuntimeFailure::Refused("Compaction already in progress".into()));
        }
        let id = uuid::Uuid::new_v4().to_string();
        *active = Some(BufferedCompact {
            id: id.clone(),
            deadline,
            frames: Vec::new(),
        });
        Ok(CompactRequest {
            client: self.clone(),
            id,
            finished: false,
        })
    }

    pub(super) fn buffer_compact_frame(&self, frame: &mut RuntimeFrame) -> bool {
        let RuntimeFrame::Notification { method, params } = frame else {
            return false;
        };
        let Some(id) = params
            .as_object_mut()
            .and_then(|params| params.remove("hostCompactOperationId"))
        else {
            return false;
        };
        if let Some(active) = self.0.compact.lock().as_mut() {
            if id.as_str() == Some(active.id.as_str())
                && Instant::now() < active.deadline
                && active.frames.len() < 4
                && matches!(method.as_str(), "compaction/completed" | "context/updated" | "item/completed")
            {
                active.frames.push(frame.clone());
            }
        }
        true
    }
}

impl CompactRequest {
    pub(in crate::service::agent_runtime) fn id(&self) -> &str {
        &self.id
    }

    pub(in crate::service::agent_runtime) fn finish(mut self) -> Result<(), RuntimeFailure> {
        let active = self.client.0.compact.lock().take().ok_or(RuntimeFailure::Superseded)?;
        if Instant::now() >= active.deadline {
            return Err(RuntimeFailure::Deadline);
        }
        if !active.frames.iter().any(|frame| {
            matches!(frame, RuntimeFrame::Notification { method, .. } if method == "compaction/completed")
        }) {
            return Err(RuntimeFailure::Refused("Claude did not confirm compaction".into()));
        }
        self.finished = true;
        for frame in active.frames {
            self.client.publish_event(frame);
        }
        Ok(())
    }
}

impl Drop for CompactRequest {
    fn drop(&mut self) {
        if !self.finished {
            let mut active = self.client.0.compact.lock();
            if active.as_ref().is_some_and(|active| active.id == self.id) {
                drop(active.take());
            }
            drop(active);
            let _ = self.client.enqueue(
                json!({"method":"session/cancelCompact","params":{"hostCompactOperationId":self.id}}),
                None,
                None,
            );
        }
    }
}
