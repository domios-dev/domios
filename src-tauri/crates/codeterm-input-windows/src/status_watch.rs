use super::{
    ffi::*, has_raw_input_registration, last_error_code, monotonic_millis, receiver_status,
    split_report_batch, RawInputPacket, ThreadContext, RIDEV_INPUTSINK, RIDEV_REMOVE, RIM_TYPE_HID,
};
use codeterm_local_recording::ReceiverStatusQuery;
use parking_lot::Mutex;
use std::mem::size_of;
use std::ptr::null_mut;
use std::sync::Arc;

pub(crate) const WM_APP_SYNC_STATUS_WATCH: u32 = 0x8001;
const MAX_BURST_TOKENS: u32 = 4;
const TOKEN_REFILL_MS: u64 = 250;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum StatusReportDecision {
    Ignored,
    SuppressedSelfQuery,
    Unchanged,
    RateLimited,
    NotifyChanged,
}

#[derive(Clone, Debug)]
pub(crate) struct StatusReportFilter {
    expected_report_bytes: usize,
    report_id: u8,
    last_report: Option<Vec<u8>>,
    self_query_in_flight: bool,
    observed_during_query: Option<Vec<u8>>,
    burst_tokens: u32,
    last_refill_ms: u64,
}

impl StatusReportFilter {
    pub(crate) fn new(
        query: &ReceiverStatusQuery,
        initial_report: Option<Vec<u8>>,
        now_ms: u64,
    ) -> Self {
        let expected_report_bytes = query.request.len();
        let report_id = query.report_id;
        let last_report = initial_report.filter(|report| {
            report.len() == expected_report_bytes && report.first() == Some(&report_id)
        });
        Self {
            expected_report_bytes,
            report_id,
            last_report,
            self_query_in_flight: false,
            observed_during_query: None,
            burst_tokens: MAX_BURST_TOKENS,
            last_refill_ms: now_ms,
        }
    }

    fn valid_report(&self, report: &[u8]) -> bool {
        report.len() == self.expected_report_bytes && report.first() == Some(&self.report_id)
    }

    fn seed_if_empty(&mut self, report: Option<Vec<u8>>) {
        if self.last_report.is_none() {
            self.last_report = report.filter(|bytes| self.valid_report(bytes));
        }
    }

    fn try_consume_token(&mut self, now_ms: u64) -> bool {
        if now_ms > self.last_refill_ms {
            let elapsed = now_ms - self.last_refill_ms;
            let gained = (elapsed / TOKEN_REFILL_MS).min(u64::from(MAX_BURST_TOKENS)) as u32;
            if gained > 0 {
                self.burst_tokens = self
                    .burst_tokens
                    .saturating_add(gained)
                    .min(MAX_BURST_TOKENS);
                self.last_refill_ms += u64::from(gained) * TOKEN_REFILL_MS;
            }
        }
        if self.burst_tokens == 0 {
            return false;
        }
        self.burst_tokens -= 1;
        true
    }

    pub(crate) fn observe_raw_report(
        &mut self,
        report: &[u8],
        now_ms: u64,
    ) -> StatusReportDecision {
        if !self.valid_report(report) {
            return StatusReportDecision::Ignored;
        }
        if self.self_query_in_flight {
            self.observed_during_query = Some(report.to_vec());
            return StatusReportDecision::SuppressedSelfQuery;
        }
        if self.last_report.as_deref() == Some(report) {
            return StatusReportDecision::Unchanged;
        }
        self.last_report = Some(report.to_vec());
        if self.try_consume_token(now_ms) {
            StatusReportDecision::NotifyChanged
        } else {
            StatusReportDecision::RateLimited
        }
    }

    pub(crate) fn begin_self_query(&mut self) {
        self.self_query_in_flight = true;
        self.observed_during_query = None;
    }

    pub(crate) fn finish_self_query(
        &mut self,
        report: Option<&[u8]>,
        now_ms: u64,
    ) -> StatusReportDecision {
        self.self_query_in_flight = false;
        let observed = self.observed_during_query.take();
        let Some(report) = report.filter(|bytes| self.valid_report(bytes)) else {
            return StatusReportDecision::Ignored;
        };
        self.last_report = Some(report.to_vec());
        match observed {
            Some(ref bytes) if bytes.as_slice() != report => {
                if self.try_consume_token(now_ms) {
                    StatusReportDecision::NotifyChanged
                } else {
                    StatusReportDecision::RateLimited
                }
            }
            Some(_) => StatusReportDecision::SuppressedSelfQuery,
            None => StatusReportDecision::Unchanged,
        }
    }
}

pub(crate) fn matches_selected_receiver(
    selected_input_id: &str,
    generation: u64,
    listener_input_id: &str,
    listener_generation: u64,
) -> bool {
    generation == listener_generation && selected_input_id.eq_ignore_ascii_case(listener_input_id)
}

pub(crate) fn needs_separate_raw_input_registration(
    trigger_usage_page: u16,
    trigger_usage: u16,
    query: &ReceiverStatusQuery,
) -> bool {
    (query.usage_page, query.usage) != (trigger_usage_page, trigger_usage)
}

pub(crate) struct ActiveStatusWatch {
    pub(crate) device: Handle,
    pub(crate) query: ReceiverStatusQuery,
    pub(crate) registered_separate_usage: bool,
}

struct DesiredStatusWatch {
    selected_input_id: String,
    generation: u64,
    query: ReceiverStatusQuery,
    on_change: Arc<dyn Fn() + Send + Sync>,
    attached: bool,
}

struct StatusWatchHub {
    active_window: usize,
    desired: Option<DesiredStatusWatch>,
    filter: Option<StatusReportFilter>,
    self_query_selected: Option<String>,
}

impl StatusWatchHub {
    const fn new() -> Self {
        Self {
            active_window: 0,
            desired: None,
            filter: None,
            self_query_selected: None,
        }
    }
}

static STATUS_WATCH: Mutex<StatusWatchHub> = parking_lot::const_mutex(StatusWatchHub::new());

pub fn register(
    selected_input_id: &str,
    generation: u64,
    query: ReceiverStatusQuery,
    initial_report: Option<Vec<u8>>,
    on_change: Arc<dyn Fn() + Send + Sync>,
) -> Result<(), String> {
    if !query.valid() {
        return Err("receiver_status_invalid_declaration".into());
    }
    let window_to_poke = {
        let mut hub = STATUS_WATCH.lock();
        let same_registration = hub.desired.as_ref().is_some_and(|existing| {
            existing.generation == generation
                && existing
                    .selected_input_id
                    .eq_ignore_ascii_case(selected_input_id)
                && existing.query == query
        });
        if same_registration {
            if let Some(existing) = hub.desired.as_mut() {
                existing.on_change = on_change;
            }
            if let Some(filter) = hub.filter.as_mut() {
                filter.seed_if_empty(initial_report);
            }
            let already_attached = hub.desired.as_ref().is_some_and(|item| item.attached);
            (!already_attached && hub.active_window != 0).then_some(hub.active_window)
        } else {
            let mut filter = StatusReportFilter::new(&query, initial_report, monotonic_millis());
            if hub
                .self_query_selected
                .as_deref()
                .is_some_and(|active| active.eq_ignore_ascii_case(selected_input_id))
            {
                filter.begin_self_query();
            }
            hub.desired = Some(DesiredStatusWatch {
                selected_input_id: selected_input_id.to_string(),
                generation,
                query,
                on_change,
                attached: false,
            });
            hub.filter = Some(filter);
            (hub.active_window != 0).then_some(hub.active_window)
        }
    };
    if let Some(window) = window_to_poke {
        unsafe {
            let _ = PostMessageW(window as Hwnd, WM_APP_SYNC_STATUS_WATCH, 0, 0);
        }
    }
    Ok(())
}

pub fn unregister(generation: u64) {
    let window_to_poke = {
        let mut hub = STATUS_WATCH.lock();
        let matches = hub
            .desired
            .as_ref()
            .is_some_and(|existing| existing.generation == generation);
        if !matches {
            return;
        }
        hub.desired = None;
        hub.filter = None;
        (hub.active_window != 0).then_some(hub.active_window)
    };
    if let Some(window) = window_to_poke {
        unsafe {
            let _ = PostMessageW(window as Hwnd, WM_APP_SYNC_STATUS_WATCH, 0, 0);
        }
    }
}

pub(crate) fn begin_self_query(selected: &str) {
    let mut hub = STATUS_WATCH.lock();
    hub.self_query_selected = Some(selected.to_string());
    let matches = hub
        .desired
        .as_ref()
        .is_some_and(|existing| existing.selected_input_id.eq_ignore_ascii_case(selected));
    if matches {
        if let Some(filter) = hub.filter.as_mut() {
            filter.begin_self_query();
        }
    }
}

pub(crate) fn finish_self_query(
    selected: &str,
    report: Option<&[u8]>,
    now_ms: u64,
) -> Option<Arc<dyn Fn() + Send + Sync>> {
    let mut hub = STATUS_WATCH.lock();
    if hub
        .self_query_selected
        .as_deref()
        .is_some_and(|active| active.eq_ignore_ascii_case(selected))
    {
        hub.self_query_selected = None;
    }
    let matches = hub
        .desired
        .as_ref()
        .is_some_and(|existing| existing.selected_input_id.eq_ignore_ascii_case(selected));
    if !matches {
        return None;
    }
    let decision = hub
        .filter
        .as_mut()
        .map(|filter| filter.finish_self_query(report, now_ms))?;
    (decision == StatusReportDecision::NotifyChanged)
        .then(|| hub.desired.as_ref().map(|item| Arc::clone(&item.on_change)))
        .flatten()
}

pub(crate) fn attach_listener_window(window: Hwnd) {
    let mut hub = STATUS_WATCH.lock();
    hub.active_window = window as usize;
    if let Some(desired) = hub.desired.as_mut() {
        desired.attached = false;
    }
}

pub(crate) fn detach_listener_window(window: Hwnd) {
    let mut hub = STATUS_WATCH.lock();
    if hub.active_window == window as usize {
        hub.active_window = 0;
        if let Some(desired) = hub.desired.as_mut() {
            desired.attached = false;
        }
    }
}

pub(crate) fn sync_on_listener_thread(window: Hwnd, context: &mut ThreadContext) {
    let desired_query = {
        let hub = STATUS_WATCH.lock();
        hub.desired
            .as_ref()
            .filter(|desired| {
                matches_selected_receiver(
                    &desired.selected_input_id,
                    desired.generation,
                    &context.identity.input_id,
                    context.decoder.generation,
                )
            })
            .map(|desired| desired.query.clone())
    };
    let Some(query) = desired_query else {
        let _ = release_active_watch(context);
        return;
    };
    if context
        .status_watch
        .as_ref()
        .is_some_and(|active| active.query == query)
    {
        mark_attached(
            &context.identity.input_id,
            context.decoder.generation,
            &query,
            true,
        );
        return;
    }
    let _ = release_active_watch(context);
    let Ok(collection) =
        receiver_status::find_status_collection(&query, &context.identity.input_id)
    else {
        mark_attached(
            &context.identity.input_id,
            context.decoder.generation,
            &query,
            false,
        );
        return;
    };
    let separate = needs_separate_raw_input_registration(
        context.identity.trigger.usage_page,
        context.identity.trigger.usage,
        &query,
    );
    if separate {
        if has_raw_input_registration(query.usage_page, query.usage).unwrap_or(true) {
            mark_attached(
                &context.identity.input_id,
                context.decoder.generation,
                &query,
                false,
            );
            return;
        }
        let registration = RawInputDevice {
            usage_page: query.usage_page,
            usage: query.usage,
            flags: RIDEV_INPUTSINK,
            target: window,
        };
        let ok = unsafe {
            RegisterRawInputDevices(&registration, 1, size_of::<RawInputDevice>() as u32)
        };
        if ok == 0 {
            mark_attached(
                &context.identity.input_id,
                context.decoder.generation,
                &query,
                false,
            );
            return;
        }
    }
    context.status_watch = Some(ActiveStatusWatch {
        device: collection.device,
        query: query.clone(),
        registered_separate_usage: separate,
    });
    mark_attached(
        &context.identity.input_id,
        context.decoder.generation,
        &query,
        true,
    );
}

fn mark_attached(
    listener_input_id: &str,
    listener_generation: u64,
    query: &ReceiverStatusQuery,
    attached: bool,
) {
    let mut hub = STATUS_WATCH.lock();
    if let Some(desired) = hub.desired.as_mut() {
        if matches_selected_receiver(
            &desired.selected_input_id,
            desired.generation,
            listener_input_id,
            listener_generation,
        ) && &desired.query == query
        {
            desired.attached = attached;
        }
    }
}

pub(crate) fn release_active_watch(context: &mut ThreadContext) -> Option<u32> {
    let watch = context.status_watch.take()?;
    mark_attached(
        &context.identity.input_id,
        context.decoder.generation,
        &watch.query,
        false,
    );
    if !watch.registered_separate_usage {
        return None;
    }
    let registration = RawInputDevice {
        usage_page: watch.query.usage_page,
        usage: watch.query.usage,
        flags: RIDEV_REMOVE,
        target: null_mut(),
    };
    if unsafe { RegisterRawInputDevices(&registration, 1, size_of::<RawInputDevice>() as u32) } != 0
    {
        None
    } else {
        Some(last_error_code())
    }
}

pub(crate) fn handle_raw_input_packet(packet: &RawInputPacket, context: &mut ThreadContext) {
    if packet.header.device_type != RIM_TYPE_HID {
        return;
    }
    let Some(watch) = context.status_watch.as_ref() else {
        return;
    };
    if watch.device.is_null() || packet.header.device != watch.device {
        return;
    }
    let Some((report_count, report_bytes, payload)) = packet.selected_hid_payload() else {
        return;
    };
    let Some(reports) = split_report_batch(
        report_count,
        report_bytes,
        &payload,
        watch.query.request.len(),
    ) else {
        return;
    };
    let now_ms = monotonic_millis();
    let mut pending_callback = None;
    {
        let mut hub = STATUS_WATCH.lock();
        let matches = hub.desired.as_ref().is_some_and(|desired| {
            matches_selected_receiver(
                &desired.selected_input_id,
                desired.generation,
                &context.identity.input_id,
                context.decoder.generation,
            )
        });
        if matches {
            let mut should_notify = false;
            if let Some(filter) = hub.filter.as_mut() {
                for report in reports {
                    if filter.observe_raw_report(report, now_ms)
                        == StatusReportDecision::NotifyChanged
                    {
                        should_notify = true;
                    }
                }
            }
            if should_notify {
                pending_callback = hub
                    .desired
                    .as_ref()
                    .map(|desired| Arc::clone(&desired.on_change));
            }
        }
    }
    if let Some(callback) = pending_callback {
        emit_change(&callback);
    }
}

pub(crate) fn emit_change(callback: &Arc<dyn Fn() + Send + Sync>) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| callback()));
}

#[cfg(test)]
#[path = "status_watch/tests.rs"]
mod tests;
