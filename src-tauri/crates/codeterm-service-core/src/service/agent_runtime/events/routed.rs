use super::{RestoreBinding, RuntimeEvent, RuntimeMaps};
use crate::service::messenger::FramedDelivery;
use crate::service::pending_delivery_payloads::user_sends::{UserSendRecord, UserSendState};
use codeterm_plugin::agent_runtime::{RuntimeContext, MAX_RUNTIME_BATCH};
use codeterm_types::agent::chat_types::{ChatAttachment, ChatMsg};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

const MAX_DIGEST_SOURCE_IDS: usize = 16;

fn sha256_bytes(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

#[derive(Clone, Debug)]
pub(in crate::service::agent_runtime) struct StopAdmissions {
    through: Option<u64>,
    sends: HashSet<String>,
}

impl StopAdmissions {
    pub(in crate::service::agent_runtime) fn capture(
        records: Vec<UserSendRecord>,
        nonce: &str,
    ) -> Self {
        let mut through = None;
        let mut sends = HashSet::new();
        for record in records.into_iter().filter(|record| {
            record.authority.binding_nonce == nonce
                && record.state != UserSendState::BodyLease
                && !record.held_after_stop
        }) {
            through = through.max(Some(record.acceptance_sequence));
            sends.insert(record.send_id);
        }
        Self { through, sends }
    }

    pub(in crate::service::agent_runtime) fn includes(&self, record: &UserSendRecord) -> bool {
        self.through
            .is_some_and(|through| record.acceptance_sequence <= through)
            && self.sends.contains(&record.send_id)
    }
}

pub(super) struct RoutedInput {
    pub(super) thread: String,
    row: ChatMsg,
    digest_head: bool,
    staged_binding: Option<RestoreBinding>,
}

pub(super) struct OwnerDigestHead {
    send_id: String,
    thread: String,
    row: ChatMsg,
    wire_sha256: [u8; 32],
    body_sha256: [u8; 32],
    source_item_ids: Vec<String>,
    staged_binding: Option<RestoreBinding>,
}

impl OwnerDigestHead {
    pub(super) fn send_id(&self) -> &str {
        &self.send_id
    }

    pub(super) fn survives_sync(&self, context: &RuntimeContext) -> bool {
        self.staged_binding
            .as_ref()
            .is_none_or(|binding| binding.matches(context))
    }

    fn remember_source(&mut self, item_id: &str) {
        if !item_id.is_empty()
            && !self.source_item_ids.iter().any(|id| id == item_id)
            && self.source_item_ids.len() < MAX_DIGEST_SOURCE_IDS
        {
            self.source_item_ids.push(item_id.to_owned());
        }
    }

    fn matches_item(&self, thread_id: &str, item: &ChatMsg) -> bool {
        if self.thread != thread_id || item.kind != "user" {
            return false;
        }
        if self.source_item_ids.iter().any(|id| id == &item.id) {
            return true;
        }
        let hash = sha256_bytes(item.content.as_bytes());
        if hash == self.wire_sha256 {
            return true;
        }
        item.inbound_kind.as_deref() == Some("system")
            && item.from_context.as_deref() == Some("inbound-digest")
            && hash == self.body_sha256
    }
}

impl RoutedInput {
    pub(super) fn staged_for(&self, context: &RuntimeContext) -> bool {
        self.staged_binding
            .as_ref()
            .is_some_and(|binding| binding.matches(context))
    }
}

impl RuntimeMaps {
    pub(in crate::service::agent_runtime) fn written_input_id(_thread: &str, send: &str) -> String {
        send.to_owned()
    }

    pub(in crate::service::agent_runtime) fn project_written_item(
        &mut self,
        event: &RuntimeEvent,
        evidence: &std::collections::HashSet<(String, Option<String>)>,
    ) -> Option<RuntimeEvent> {
        match event {
            RuntimeEvent::ItemUpdated { thread_id, item } if item.kind == "user" => {
                if let Some(source) = self
                    .items
                    .iter()
                    .find(|stored| {
                        stored.thread_id == *thread_id
                            && stored.item.kind == "user"
                            && (stored.item.runtime_source_item_id.as_ref() == Some(&item.id)
                                || stored.item.id == item.id
                                    && stored.item.runtime_source_item_id.is_some())
                    })
                    .or_else(|| {
                        evidence.iter().find_map(|(send, id)| {
                            if id.as_deref() != Some(item.id.as_str()) {
                                return None;
                            }
                            let own = Self::written_input_id(thread_id, send);
                            self.items.iter().find(|stored| {
                                stored.thread_id == *thread_id
                                    && stored.item.id == own
                                    && stored.item.kind == "user"
                            })
                        })
                    })
                {
                    let mut projected = source.item.clone();
                    projected.timestamp = item.timestamp.clone().or(projected.timestamp);
                    projected.runtime_source_item_id = source
                        .item
                        .runtime_source_item_id
                        .clone()
                        .or(Some(item.id.clone()));
                    if let Some(digest) = self.owner_digests.iter_mut().find(|digest| {
                        digest.thread == *thread_id
                            && Self::written_input_id(thread_id, &digest.send_id) == projected.id
                    }) {
                        digest.remember_source(&item.id);
                    }
                    return Some(RuntimeEvent::ItemUpdated {
                        thread_id: thread_id.clone(),
                        item: projected,
                    });
                }
                let digest = self.owner_digests.iter_mut().find(|digest| {
                    digest.matches_item(thread_id, item)
                        || (digest.thread == *thread_id
                            && evidence.iter().any(|(send, id)| {
                                send == &digest.send_id && id.as_deref() == Some(item.id.as_str())
                            }))
                })?;
                digest.remember_source(&item.id);
                let own = Self::written_input_id(thread_id, &digest.send_id);
                let fallback_row = digest.row.clone();
                let mut projected = self
                    .items
                    .iter()
                    .find(|stored| {
                        stored.thread_id == *thread_id
                            && stored.item.id == own
                            && stored.item.kind == "user"
                    })
                    .map(|stored| stored.item.clone())
                    .unwrap_or(fallback_row);
                projected.id = own;
                projected.timestamp = item.timestamp.clone().or(projected.timestamp);
                projected.runtime_source_item_id = projected
                    .runtime_source_item_id
                    .clone()
                    .or_else(|| Some(item.id.clone()));
                super::super::model::omit_user_image_data(&mut projected);
                Some(RuntimeEvent::ItemUpdated {
                    thread_id: thread_id.clone(),
                    item: projected,
                })
            }
            RuntimeEvent::EvidenceUpdated {
                thread_id,
                send_id,
                turn_id,
                item_id: Some(item_id),
            } => {
                let own = Self::written_input_id(thread_id, send_id);
                let matched_item = self.items.iter().any(|stored| {
                    stored.thread_id == *thread_id
                        && stored.item.id == own
                        && stored.item.kind == "user"
                        && (stored.item.runtime_source_item_id.as_ref() == Some(item_id)
                            || evidence.contains(&(send_id.clone(), Some(item_id.clone()))))
                });
                let matched_digest = if let Some(digest) = self
                    .owner_digests
                    .iter_mut()
                    .find(|digest| digest.thread == *thread_id && digest.send_id == *send_id)
                {
                    digest.remember_source(item_id);
                    true
                } else {
                    false
                };
                if !matched_item && !matched_digest {
                    return None;
                }
                Some(RuntimeEvent::EvidenceUpdated {
                    thread_id: thread_id.clone(),
                    send_id: send_id.clone(),
                    turn_id: turn_id.clone(),
                    item_id: Some(own),
                })
            }
            _ => None,
        }
    }

    pub(in crate::service::agent_runtime) fn owner_digest_row(
        &self,
        send: &str,
        thread: &str,
    ) -> Option<ChatMsg> {
        self.owner_digests
            .iter()
            .find(|digest| digest.send_id == send && digest.thread == thread)
            .map(|digest| {
                let mut row = digest.row.clone();
                row.id = Self::written_input_id(thread, send);
                super::super::model::omit_user_image_data(&mut row);
                row
            })
    }

    pub(in crate::service::agent_runtime) fn routed_input(
        &self,
        send: &str,
        thread: &str,
    ) -> Option<ChatMsg> {
        let input = self.routed_inputs.get(send)?;
        (input.thread == thread).then(|| input.row.clone())
    }

    pub(in crate::service::agent_runtime) fn is_digest_head(
        &self,
        send: &str,
        thread: &str,
    ) -> bool {
        self.routed_inputs
            .get(send)
            .is_some_and(|input| input.thread == thread && input.digest_head)
    }

    pub(in crate::service::agent_runtime) fn written_input_row(
        &self,
        send: &str,
        thread: &str,
        text: &str,
        attachments: &[ChatAttachment],
    ) -> ChatMsg {
        let input = self
            .routed_inputs
            .get(send)
            .filter(|input| input.thread == thread);
        if let Some(input) = input.filter(|input| input.digest_head) {
            return input.row.clone();
        }
        let mut row = input.map_or_else(
            || ChatMsg {
                kind: "user".into(),
                content: text.into(),
                ..Default::default()
            },
            |input| input.row.clone(),
        );
        row.attachments = (!attachments.is_empty()).then(|| attachments.to_vec());
        row
    }

    pub(in crate::service::agent_runtime) fn remember_routed_input(
        &mut self,
        send: &str,
        thread: &str,
        frame: &FramedDelivery,
    ) -> Result<(), String> {
        if !self.routed_inputs.contains_key(send) && self.routed_inputs.len() >= MAX_RUNTIME_BATCH {
            return Err("Runtime routed input capacity exhausted".into());
        }
        let row = frame
            .chat_message(send.into())
            .ok_or("Invalid runtime routed input")?;
        self.routed_inputs.insert(
            send.into(),
            RoutedInput {
                thread: thread.into(),
                row,
                digest_head: false,
                staged_binding: None,
            },
        );
        Ok(())
    }

    /// The row a send shows in Chat when the wire text it travels in carries more than itself.
    pub(in crate::service::agent_runtime) fn stage_digest_head(
        &mut self,
        context: &RuntimeContext,
        send: &str,
        thread: &str,
        row: ChatMsg,
    ) -> Result<(), String> {
        self.stage_digest_head_with_wire(context, send, thread, row, None)
    }

    pub(in crate::service::agent_runtime) fn stage_owner_digest_head(
        &mut self,
        context: &RuntimeContext,
        send: &str,
        thread: &str,
        row: ChatMsg,
        wire: &str,
        body: &str,
    ) -> Result<(), String> {
        self.stage_digest_head_with_wire(context, send, thread, row, Some((wire, body)))
    }

    fn stage_digest_head_with_wire(
        &mut self,
        context: &RuntimeContext,
        send: &str,
        thread: &str,
        row: ChatMsg,
        owner_digest_wire: Option<(&str, &str)>,
    ) -> Result<(), String> {
        self.ensure_epoch(context.epoch);
        if !self.routed_inputs.contains_key(send) && self.routed_inputs.len() >= MAX_RUNTIME_BATCH {
            return Err("Runtime routed input capacity exhausted".into());
        }
        if let Some((wire, body)) = owner_digest_wire {
            let mut own_row = row.clone();
            own_row.id = Self::written_input_id(thread, send);
            super::super::model::omit_user_image_data(&mut own_row);
            self.owner_digests.retain(|digest| digest.send_id != send);
            while self.owner_digests.len() >= MAX_RUNTIME_BATCH {
                self.owner_digests.pop_front();
            }
            self.owner_digests.push_back(OwnerDigestHead {
                send_id: send.into(),
                thread: thread.into(),
                row: own_row,
                wire_sha256: sha256_bytes(wire.as_bytes()),
                body_sha256: sha256_bytes(body.as_bytes()),
                source_item_ids: Vec::new(),
                staged_binding: Some(RestoreBinding::from_context(context)),
            });
        }
        self.routed_inputs.insert(
            send.into(),
            RoutedInput {
                thread: thread.into(),
                row,
                digest_head: true,
                staged_binding: Some(RestoreBinding::from_context(context)),
            },
        );
        Ok(())
    }

    pub(in crate::service::agent_runtime) fn activate_digest_head(
        &mut self,
        send: &str,
        context: &RuntimeContext,
    ) -> bool {
        let Some(input) = self.routed_inputs.get_mut(send) else {
            return false;
        };
        if !input.staged_for(context) {
            return false;
        }
        input.staged_binding = None;
        if let Some(digest) = self
            .owner_digests
            .iter_mut()
            .find(|digest| digest.send_id == send)
        {
            digest.staged_binding = None;
        }
        true
    }

    pub(in crate::service::agent_runtime) fn mark_stop_batch(
        &mut self,
        context: &RuntimeContext,
        admissions: StopAdmissions,
    ) {
        self.ensure_epoch(context.epoch);
        self.stop_batch = Some((RestoreBinding::from_context(context), admissions));
    }

    pub(in crate::service::agent_runtime) fn stop_batch_admissions(
        &self,
        context: &RuntimeContext,
    ) -> Option<&StopAdmissions> {
        let (binding, admissions) = self.stop_batch.as_ref()?;
        (self.epoch == context.epoch && binding.matches(context)).then_some(admissions)
    }

    pub(in crate::service::agent_runtime) fn keep_digest_sends_separate(
        &mut self,
        epoch: u64,
        sends: impl IntoIterator<Item = String>,
    ) {
        if self.epoch == epoch {
            self.digest_fallback.extend(sends);
        }
    }

    pub(in crate::service::agent_runtime) fn prune_digest_fallback(
        &mut self,
        queued: &[UserSendRecord],
    ) {
        self.digest_fallback
            .retain(|send| queued.iter().any(|record| &record.send_id == send));
    }

    pub(in crate::service::agent_runtime) fn needs_individual_delivery(&self, send: &str) -> bool {
        self.digest_fallback.contains(send)
    }

    pub(in crate::service::agent_runtime) fn remember_digest(
        &mut self,
        head: &str,
        members: Vec<String>,
    ) {
        self.digest_members.insert(head.into(), members);
    }

    pub(in crate::service::agent_runtime) fn digest_members(&self, head: &str) -> Vec<String> {
        self.digest_members.get(head).cloned().unwrap_or_default()
    }

    pub(in crate::service::agent_runtime) fn take_digest(&mut self, head: &str) -> Vec<String> {
        self.digest_members.remove(head).unwrap_or_default()
    }

    pub(in crate::service::agent_runtime) fn remember_declined_in_turn(
        &mut self,
        epoch: u64,
        turn: &str,
        send_id: &str,
    ) {
        if self.epoch < epoch {
            self.reset(epoch);
        }
        if self.epoch != epoch {
            return;
        }
        match &mut self.declined_in_turn {
            Some((recorded_epoch, recorded_turn, sends))
                if *recorded_epoch == epoch && recorded_turn == turn =>
            {
                if sends.len() < MAX_RUNTIME_BATCH {
                    sends.insert(send_id.to_owned());
                }
            }
            slot => {
                *slot = Some((epoch, turn.to_owned(), HashSet::from([send_id.to_owned()])));
            }
        }
    }

    pub(in crate::service::agent_runtime) fn was_declined_in_turn(
        &self,
        context: &RuntimeContext,
        send_id: &str,
    ) -> bool {
        let Some(active) = context.active_turn_id.as_deref() else {
            return false;
        };
        self.declined_in_turn
            .as_ref()
            .is_some_and(|(epoch, turn, sends)| {
                *epoch == context.epoch && turn == active && sends.contains(send_id)
            })
    }

    pub(in crate::service::agent_runtime) fn project_routed_response_item(
        &self,
        send: &str,
        thread: &str,
        item: &mut ChatMsg,
    ) {
        let own = Self::written_input_id(thread, send);
        if let Some(source) = self.items.iter().find(|stored| {
            stored.thread_id == thread && stored.item.id == own && stored.item.kind == "user"
        }) {
            let mut projected = source.item.clone();
            projected.timestamp = item.timestamp.clone().or(projected.timestamp);
            projected.runtime_source_item_id = projected
                .runtime_source_item_id
                .clone()
                .or(Some(item.id.clone()));
            *item = projected;
            return;
        }
        if let Some(mut projected) = self.owner_digest_row(send, thread) {
            projected.timestamp = item.timestamp.clone().or(projected.timestamp);
            projected.runtime_source_item_id = Some(item.id.clone());
            *item = projected;
            return;
        }
        if let Some(input) = self.routed_inputs.get(send) {
            if input.thread == thread {
                copy_routed_body(item, input);
            }
        }
    }

    pub(in crate::service::agent_runtime) fn project_routed_item(
        &self,
        event: &mut RuntimeEvent,
        evidence: &std::collections::HashSet<(String, Option<String>)>,
    ) {
        let RuntimeEvent::ItemUpdated { thread_id, item } = event else {
            return;
        };
        if item.kind != "user" {
            return;
        }
        let Some(source) = evidence.iter().find_map(|(send, id)| {
            if id.as_deref() != Some(item.id.as_str()) {
                return None;
            }
            let input = self.routed_inputs.get(send)?;
            (&input.thread == thread_id).then_some(input)
        }) else {
            return;
        };
        copy_routed_body(item, source);
    }
}

fn copy_routed_body(item: &mut ChatMsg, input: &RoutedInput) {
    let ChatMsg {
        content,
        segments,
        segments_version,
        from_label,
        from_tab,
        from_model,
        from_purpose,
        from_context,
        from_mesh,
        from_plugin,
        plugin_icon_svg,
        inbound_kind,
        attachments,
        ..
    } = input.row.clone();
    item.content = content;
    item.segments = segments;
    item.segments_version = segments_version;
    item.from_label = from_label;
    item.from_tab = from_tab;
    item.from_model = from_model;
    item.from_purpose = from_purpose;
    item.from_context = from_context;
    item.from_mesh = from_mesh;
    item.from_plugin = from_plugin;
    item.plugin_icon_svg = plugin_icon_svg;
    item.inbound_kind = inbound_kind;
    if input.digest_head {
        item.attachments = attachments;
    }
}
