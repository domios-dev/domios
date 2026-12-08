# Live Transcript Explicit Trigger Extraction Eval

Isolated, headless offline benchmark for local `ExplicitTrigger` extraction against the local OpenAI-compatible `rotterdom` server (`http://127.0.0.1:18765/v1`).

## Setup

If `rotterdom` stopped after idle timeout, wake it headlessly first:

```bash
source evals/_lib/lib.sh && dc plugin rotterdom runtime-test
```

## Usage

Run the current optimized strategy (mirrors `EXPLICIT_TRIGGER_PROMPT`, few-shot turns, readable transcript formatting, and range-first schema in `src-tauri/crates/codeterm-service-core/src/service/live_transcript/concierge/local.rs`):

```bash
PYTHONUTF8=1 python evals/live-transcribe/trigger_extract/eval.py --strategy optimized --show-live
```

Compare against the pre-fix raw-JSON baseline:

```bash
PYTHONUTF8=1 python evals/live-transcribe/trigger_extract/eval.py --strategy baseline --show-live
```

## Scoring Dimensions

Each case in `cases.jsonl` is scored deterministically on:
1. `action` exact match (`send` vs `ignore`, never `wait`),
2. `sourceRange` coverage, IoU, zero already-sent leaks, and heavy penalty on single-last-row truncation,
3. `targetTabId` accuracy (matching Rust `training_log::resolve_target`),
4. Verbatim preservation (key owner phrases preserved, pre-pivot chatter and discarded false starts excluded, no third-person paraphrase),
5. Per-request wall-clock latency (`ms`).
