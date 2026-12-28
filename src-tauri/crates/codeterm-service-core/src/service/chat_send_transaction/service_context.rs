use super::*;

impl crate::service::ServiceContext {
    pub fn start_human_chat_send(
        &self,
        tab_id: &str,
        input: crate::service::messenger::HumanInput,
        submit_claim: Option<crate::service::pty_io::submit_transaction::SubmitCycleClaim>,
        client_token: Option<String>,
    ) -> Result<ChatSendStatus, String> {
        let origin = input.origin();
        self.start_chat_send_with_capture(
            tab_id,
            input.into_string(),
            submit_claim,
            client_token,
            None,
            origin,
            None,
        )
    }

    pub fn start_composer_chat_send(
        &self,
        tab_id: &str,
        original: &str,
        input: crate::service::messenger::HumanInput,
        submit_claim: Option<crate::service::pty_io::submit_transaction::SubmitCycleClaim>,
        client_token: Option<String>,
        run_stages: bool,
    ) -> Result<ChatSendStatus, String> {
        let origin = input.origin();
        self.start_chat_send_with_capture(
            tab_id,
            input.into_string(),
            submit_claim,
            client_token,
            None,
            origin,
            Some((original, run_stages)),
        )
    }

    pub(crate) fn start_captured_chat_send(
        &self,
        capture: super::super::local_recording::chat::CapturedChat,
        text: String,
        client_token: String,
    ) -> Result<ChatSendStatus, String> {
        let tab_id = capture.identity.tab_id.clone();
        self.start_chat_send_with_capture(
            &tab_id,
            text,
            None,
            Some(client_token),
            Some(capture),
            crate::service::messenger::WorkOrigin::Owner,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn start_chat_send_with_capture(
        &self,
        tab_id: &str,
        text: String,
        submit_claim: Option<crate::service::pty_io::submit_transaction::SubmitCycleClaim>,
        client_token: Option<String>,
        capture: Option<super::super::local_recording::chat::CapturedChat>,
        origin: crate::service::messenger::WorkOrigin,
        composer: Option<(&str, bool)>,
    ) -> Result<ChatSendStatus, String> {
        self.require_tab_input_allowed(tab_id, None)?;
        self.require_closed_chat_input_ready(tab_id)?;
        let _update_input = self.admit_update_input(tab_id)?;
        super::super::agent_runtime::capacity_retry::cancel(self, tab_id)?;
        let switching = capture.is_none() && self.provider_switch_holds_sends(tab_id);
        if !switching
            && (!super::super::agent_runtime::requested_for_tab(self, tab_id) || capture.is_some())
        {
            self.wake_frozen_tab(tab_id)?;
        }
        if let Some(capture) = &capture {
            capture
                .validate(self.captured_chat_identity(tab_id))
                .map_err(|error| error.ledger_message())?;
        }
        self.require_chatbackend_inbound_input(
            tab_id,
            &crate::service::messenger::AgentInput::Human(
                crate::service::messenger::HumanInput::composer(&text),
            ),
            capture.is_some(),
        )?;
        if super::super::agent_runtime::requested_for_tab(self, tab_id) {
            if let Some(capture) = capture {
                return super::super::agent_runtime::capture::admit(
                    self,
                    capture,
                    &text,
                    client_token,
                );
            }
        }
        if switching
            || self.tab_chat_backing(tab_id).is_none()
            || super::super::agent_runtime::requested_for_tab(self, tab_id)
            || capture.is_none() && self.chatbackend_inbound_supported(tab_id)
        {
            if capture.is_some() {
                return Err("recording_recipient_changed".into());
            }
            drop(submit_claim);
            let mut reservation = self.reserve_user_send(tab_id, client_token)?;
            let original = match composer {
                Some((original, run_stages))
                    if capture.is_none() && reservation.client_token.is_some() =>
                {
                    reservation.composer_pipeline = Some(run_stages);
                    original
                }
                _ => text.as_str(),
            };
            return self
                .admit_prepared_user_send(reservation, original, &text, None, origin)
                .map(|(status, _)| status);
        }
        let evidence = self.chat_send_anchor(tab_id);
        let turn_evidence_text = self.chat_send_turn_evidence(tab_id, &text);
        if let Some(capture) = &capture {
            capture
                .validate(self.captured_chat_identity(tab_id))
                .map_err(|error| error.ledger_message())?;
            if evidence.live_binding.as_ref().is_none_or(|binding| {
                binding.session_id.as_deref() != Some(capture.identity.session_id.as_str())
                    || binding.binding_nonce.as_deref()
                        != Some(capture.identity.binding_nonce.as_str())
            }) {
                return Err("recording_recipient_evidence_changed".into());
            }
        }
        let pending = self.chat_send_ledger.try_start_scoped_with_normalization(
            tab_id,
            &turn_evidence_text,
            evidence.anchor.clone(),
            evidence.live_binding.clone(),
            evidence.turn_normalization,
        )?;
        if let Some(deferred) = evidence.deferred_first_turn.clone() {
            self.chat_send_ledger
                .set_deferred_first_turn_evidence(&pending.send_id, deferred);
        }
        let pending = match client_token {
            Some(token) => self
                .chat_send_ledger
                .attach_client_token(&pending.send_id, token)
                .unwrap_or(pending),
            None => pending,
        };
        let response = pending.clone();
        let svc = self.clone();
        let tab_id = tab_id.to_string();
        std::thread::spawn(move || {
            let status = run_chat_send(&svc.chat_send_ledger, pending, &text, |text| {
                if let Some(capture) = &capture {
                    return svc.chatbackend_capture_send(
                        capture,
                        &crate::service::messenger::AgentInput::Human(
                            crate::service::messenger::HumanInput::composer(text),
                        ),
                    );
                }
                svc.send_human_input(
                    &tab_id,
                    crate::service::messenger::HumanInput::with_origin(text, origin),
                    submit_claim,
                )
            });
            if let Some(capture) = &capture {
                capture
                    .active
                    .store(false, std::sync::atomic::Ordering::Release);
            }
            svc.ui.emit(
                "chat-send-status",
                serde_json::to_value(&status).unwrap_or_default(),
            );
            if let Some(error) = status.error.as_deref() {
                log::warn!(
                    "[chat-send] send_id={} tab={} failed: {}",
                    status.send_id,
                    status.tab_id,
                    error
                );
            }
        });
        self.record_product_event(codeterm_analytics::Event::ChatMessageSubmitted {});
        self.record_product_activity();
        Ok(response)
    }

    pub fn reserve_user_send(
        &self,
        tab_id: &str,
        client_token: Option<String>,
    ) -> Result<UserReservation, String> {
        self.reserve_user_send_with_replay_only(tab_id, client_token, false)
    }

    pub fn reserve_user_send_with_replay_only(
        &self,
        tab_id: &str,
        client_token: Option<String>,
        replay_only: bool,
    ) -> Result<UserReservation, String> {
        self.reserve_chat_send_for_recipient(tab_id, client_token, replay_only, None)
    }

    pub fn reserve_chat_send_for_recipient(
        &self,
        tab_id: &str,
        client_token: Option<String>,
        replay_only: bool,
        expected: Option<&ExpectedChatRecipient>,
    ) -> Result<UserReservation, String> {
        let switching = self.switch_held_source(tab_id);
        if let Some(expected) = expected {
            if !self
                .mux
                .read()
                .get_tab(tab_id)
                .is_some_and(|tab| expected.matches(tab))
                && !switching
                    .as_ref()
                    .is_some_and(|source| expected.names(source))
            {
                return Err("The message recipient changed while preparing the message.".into());
            }
        }
        if !replay_only {
            self.require_closed_chat_input_ready(tab_id)?;
        }
        if switching.is_none() {
            self.prepare_user_send_target(tab_id)?;
        }
        self.chat_send_ledger
            .restore_before_user_admission(tab_id, || self.restore_durable_user_statuses(tab_id))?;
        let authority = match switching {
            Some(source) => source,
            None => self
                .resolve_user_send_authority(tab_id, true, expected)
                .or_else(|error| self.switch_held_source(tab_id).ok_or(error))?,
        };
        self.bind_user_send_owner();
        if let Some(weak) = self.try_ext::<std::sync::Weak<super::super::ServiceContext>>() {
            let weak = weak.clone();
            let tab = tab_id.to_string();
            self.pending_delivery_payloads
                .user_sends
                .set_admission_wake(
                    tab_id,
                    Arc::new(move || {
                        if let Some(service) = weak.upgrade() {
                            service.wake_user_owner(
                                &tab,
                                super::super::parked_user_delivery::UserWake::Housekeeping,
                            );
                        }
                    }),
                );
        }
        // This short reservation is the service ordering point, before asynchronous preparation.
        let _input = self.admit_update_input(tab_id)?;
        self.pending_delivery_payloads
            .user_sends
            .reserve_with_replay_only(authority, client_token, replay_only, || {
                self.chat_send_ledger.reserve_identity()
            })
    }

    pub(crate) fn bind_user_send_owner(&self) {
        self.pending_delivery_payloads
            .user_sends
            .bind_queue_events(self.ui.clone());
        if let Some(weak) = self.try_ext::<std::sync::Weak<super::super::ServiceContext>>() {
            *self.chat_send_ledger.owner.lock() = Some(weak.clone());
        }
    }

    pub fn prepare_and_admit_user_send(
        &self,
        reservation: UserReservation,
        input: crate::service::messenger::HumanInput,
        run_stages: bool,
    ) -> Result<super::super::agent_pad::ChatSendResult, String> {
        let origin = input.origin();
        self.prepare_and_admit_user_send_with_capture(
            reservation,
            input.into_string(),
            run_stages,
            None,
            origin,
        )
    }

    pub(crate) fn prepare_and_admit_recording_user_send(
        &self,
        reservation: UserReservation,
        original: String,
        capture: super::super::local_recording::leases::Capture,
    ) -> Result<super::super::agent_pad::ChatSendResult, String> {
        self.prepare_and_admit_user_send_with_capture(
            reservation,
            original,
            true,
            Some(capture),
            crate::service::messenger::WorkOrigin::Owner,
        )
    }

    fn prepare_and_admit_user_send_with_capture(
        &self,
        mut reservation: UserReservation,
        original: String,
        run_stages: bool,
        capture: Option<super::super::local_recording::leases::Capture>,
        origin: crate::service::messenger::WorkOrigin,
    ) -> Result<super::super::agent_pad::ChatSendResult, String> {
        if reservation.wait_existing()? {
            let status = self
                .chat_send_ledger
                .status(&reservation.send_id)
                .ok_or("admission_unknown: original token has no retained ledger result")?;
            return Ok(super::super::agent_pad::chat_send_result(status, None));
        }
        if original.len() > MAX_PREPARED_BYTES {
            return Err("user original exceeds 4 MiB storage bound".into());
        }
        self.require_chatbackend_inbound_input(
            &reservation.authority.tab_id,
            &crate::service::messenger::AgentInput::Human(
                crate::service::messenger::HumanInput::composer(&original),
            ),
            capture.is_some(),
        )?;
        if capture.is_none() && reservation.client_token.is_some() {
            reservation.composer_pipeline = Some(run_stages);
        }
        let (prepared, returned, deferred_image_prep) = self.prepare_chat_send_text_for_admission(
            &reservation.authority.tab_id,
            original.clone(),
            run_stages,
            &reservation.send_id,
        )?;
        self.check_message_limit(
            &reservation.authority.tab_id,
            prepared.len(),
            crate::service::message_limit::MessageLimitAdvice::AttachAsFile,
        )?;
        let body = returned
            .as_ref()
            .map(|path| self.capture_prepared_user_body(&reservation.authority.tab_id, path))
            .transpose()?;
        if let Some(capture) = &capture {
            self.validate_recording_target(capture)?;
            if capture.target
                != super::super::local_recording::leases::FrozenTarget::Pty(
                    reservation.authority.clone(),
                )
            {
                return Err("recording_reservation_changed".into());
            }
            self.local_recordings.register_write_ticket(
                &reservation.send_id,
                &capture.lease_id,
                capture.clone(),
            )?;
        }
        let send_id = reservation.send_id.clone();
        let result = self.admit_prepared_user_send_with_deferred_images(
            reservation,
            &original,
            &prepared,
            body,
            deferred_image_prep,
            origin,
        );
        if result
            .as_ref()
            .err()
            .is_some_and(|error| !error.starts_with("admission_unknown:"))
        {
            self.local_recordings.retire_write_ticket(&send_id);
        }
        result.map(|(status, owned)| super::super::agent_pad::chat_send_result(status, owned))
    }

    pub(crate) fn capture_prepared_user_body(
        &self,
        tab_id: &str,
        returned: &std::path::Path,
    ) -> Result<PreparedUserBody, String> {
        let pad_root = self.agent_pad_data_dir.join("runtime").join("agent-pads");
        let pad = pad_root.join(tab_id);
        let inbox = pad.join("inbox");
        if returned.parent() != Some(inbox.as_path())
            || !std::fs::symlink_metadata(&pad)
                .map_err(|_| "prepared tab scope unavailable")?
                .file_type()
                .is_dir()
            || !std::fs::symlink_metadata(&inbox)
                .map_err(|_| "prepared inbox scope unavailable")?
                .file_type()
                .is_dir()
        {
            return Err("prepared body does not belong to the exact returned tab inbox".into());
        }
        let root = pad_root
            .canonicalize()
            .map_err(|_| "prepared root scope unavailable")?;
        let canonical_pad = pad
            .canonicalize()
            .map_err(|_| "prepared tab scope unavailable")?;
        if canonical_pad.parent() != Some(root.as_path()) {
            return Err("prepared tab escaped its owner scope".into());
        }
        let expected = inbox
            .canonicalize()
            .map_err(|_| "prepared inbox scope unavailable")?;
        if expected.parent() != Some(canonical_pad.as_path()) {
            return Err("prepared inbox escaped its tab scope".into());
        }
        if !std::fs::symlink_metadata(returned)
            .map_err(|_| "prepared body unavailable")?
            .file_type()
            .is_file()
        {
            return Err("prepared body is not an owned regular file".into());
        }
        let actual = returned
            .canonicalize()
            .map_err(|_| "prepared body scope unavailable")?;
        if actual.parent() != Some(expected.as_path()) {
            return Err("prepared body escaped the returned inbox scope".into());
        }
        let bytes = super::super::pending_delivery_payloads::user_sends::read_bounded(
            &actual,
            MAX_PREPARED_BYTES as u64,
        )?;
        Ok(PreparedUserBody {
            returned_path: returned.to_path_buf(),
            bytes,
        })
    }

    fn admit_prepared_user_send(
        &self,
        reservation: UserReservation,
        original: &str,
        prepared: &str,
        body: Option<PreparedUserBody>,
        origin: crate::service::messenger::WorkOrigin,
    ) -> Result<(ChatSendStatus, Option<std::path::PathBuf>), String> {
        self.admit_prepared_user_send_with_deferred_images(
            reservation,
            original,
            prepared,
            body,
            false,
            origin,
        )
    }

    fn admit_prepared_user_send_with_deferred_images(
        &self,
        reservation: UserReservation,
        original: &str,
        prepared: &str,
        body: Option<PreparedUserBody>,
        deferred_image_prep: bool,
        origin: crate::service::messenger::WorkOrigin,
    ) -> Result<(ChatSendStatus, Option<std::path::PathBuf>), String> {
        if reservation.wait_existing()? {
            let status = self
                .chat_send_ledger
                .status(&reservation.send_id)
                .ok_or("admission_unknown: original token has no retained ledger result")?;
            return Ok((status, None));
        }
        let store = &self.pending_delivery_payloads.user_sends;
        let final_transport = store.final_transport(&reservation, prepared, body.as_ref())?;
        let follow_up =
            self.user_send_follow_up(&reservation.authority.provider_id, &final_transport);
        self.require_chatbackend_inbound_input(
            &reservation.authority.tab_id,
            &crate::service::messenger::AgentInput::Human(
                crate::service::messenger::HumanInput::composer(&final_transport),
            ),
            body.is_some() || follow_up.is_some() || deferred_image_prep,
        )?;
        let held_before_readiness = !self.user_authority_is_ready(&reservation.authority);
        let record = store.admit_with_follow_up_deferred_with_origin(
            &reservation,
            original,
            prepared,
            body,
            follow_up,
            held_before_readiness,
            deferred_image_prep,
            origin,
        )?;
        let status = self.chat_send_ledger.admit_user(&record);
        self.record_product_event(codeterm_analytics::Event::ChatMessageSubmitted {});
        self.record_product_activity();
        let mut status = if held_before_readiness {
            self.chat_send_ledger
                .set_user_pending_reason(&record.send_id, Some("awaiting_agent_ready"))
                .or_else(|| self.chat_send_ledger.status(&record.send_id))
                .unwrap_or(status)
        } else if super::super::agent_runtime::user_delivery::waits_behind_active_turn_on_admission(
            self,
            &record,
            &final_transport,
        ) {
            self.chat_send_ledger
                .set_user_pending_reason(
                    &record.send_id,
                    Some(super::super::agent_runtime::ACTIVE_TURN_HOLD),
                )
                .or_else(|| self.chat_send_ledger.status(&record.send_id))
                .unwrap_or(status)
        } else {
            self.chat_send_ledger
                .status(&record.send_id)
                .unwrap_or(status)
        };
        self.provider_limit_joined(&record.authority.tab_id)?;
        status = self
            .chat_send_ledger
            .status(&record.send_id)
            .unwrap_or(status);
        let path = store
            .body_path(&record)?
            .map(|path| {
                path.to_str()
                    .map(|text| {
                        std::path::PathBuf::from(codeterm_paths::strip_verbatim_prefix(text))
                    })
                    .ok_or_else(|| {
                        "admission_unknown: durable body path cannot be represented".to_string()
                    })
            })
            .transpose()?;
        self.ui.emit(
            "chat-send-status",
            serde_json::to_value(&status).unwrap_or_default(),
        );
        let tab = record.authority.tab_id.clone();
        if self.user_authority_is_ready(&record.authority) {
            if let Some(pty_id) = record.authority.pty_id.as_deref() {
                let claim = super::super::pty_io::submit_transaction::claim_submit_cycle(pty_id);
                if let Some(wait) = claim.command_wait() {
                    status = self
                        .hold_user_send_for_model_command(&tab, &record.send_id, wait)
                        .unwrap_or(status);
                } else {
                    self.chat_send_ledger
                        .store_user_submit_claim(&record.send_id, claim);
                }
            }
        }
        drop(reservation);
        if !record.held_before_readiness && self.user_authority_is_ready(&record.authority) {
            self.dispatch_ready_user_send(&record);
        } else {
            self.wake_user_owner(
                &tab,
                super::super::parked_user_delivery::UserWake::Admission,
            );
        }
        Ok((status, path))
    }

    pub(crate) fn admit_runtime_question_answer(
        &self,
        reservation: UserReservation,
        input: codeterm_plugin::agent_runtime::TurnInput,
        resolution: super::super::pending_delivery_payloads::user_sends::runtime_questions::QuestionResolution,
    ) -> Result<ChatSendStatus, String> {
        if !input.attachments.is_empty() {
            return Err("Question answer formatting cannot create attachments".into());
        }
        if reservation.wait_existing()? {
            return self
                .chat_send_ledger
                .status(&reservation.send_id)
                .ok_or_else(|| "Original question answer receipt unavailable".into());
        }
        let held = !self.user_authority_is_ready(&reservation.authority);
        let record = self
            .pending_delivery_payloads
            .user_sends
            .admit_question_answer(&reservation, &input.text, resolution, held)?;
        let status = self.chat_send_ledger.admit_user(&record);
        let tab = record.authority.tab_id.clone();
        self.provider_limit_joined(&tab)?;
        let status = self
            .chat_send_ledger
            .status(&record.send_id)
            .unwrap_or(status);
        self.ui.emit(
            "chat-send-status",
            serde_json::to_value(&status).unwrap_or_default(),
        );
        drop(reservation);
        self.record_product_event(codeterm_analytics::Event::ChatMessageSubmitted {});
        self.record_product_activity();
        self.wake_user_owner(
            &tab,
            super::super::parked_user_delivery::UserWake::Admission,
        );
        Ok(status)
    }

    pub(crate) fn chat_send_turn_evidence(&self, tab_id: &str, text: &str) -> String {
        let provider_id = self.mux.read().get_tab(tab_id).and_then(|tab| {
            matches!(&tab.backing, crate::multiplexer::types::TabBacking::Pty)
                .then(|| tab.agent_type.clone())
                .flatten()
        });
        let Some(provider_id) = provider_id else {
            return text.to_string();
        };
        let sanitized = codeterm_pty::pty::ansi::sanitize_agent_prompt_input(text);
        let follow_up = self
            .agent_registry
            .with_provider(&provider_id, |provider| {
                provider
                    .paste_capability()?
                    .typed_follow_up_for(&sanitized)
                    .map(str::to_string)
            })
            .flatten();
        follow_up.map_or_else(
            || text.to_string(),
            |follow_up| format!("{sanitized}{follow_up}"),
        )
    }
}
