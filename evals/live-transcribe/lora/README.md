# Live Transcript Concierge LoRA

One local model decides `ignore | wait | send` in one JSON-schema pass. `contract.py`
defines the training prompt, strict output schema and semantic checks. Speech text
is data. Every send needs an exact unforwarded source range and an open tab ID.
Incomplete addressed requests wait; side conversations remain ignored.

## Generate

Python 3.10+; the local tools use only the standard library. From the repository root:

```sh
python evals/live-transcribe/lora/generate_dataset.py
python evals/live-transcribe/lora/build_notebook.py
python evals/live-transcribe/lora/package_colab.py
```

Train/validation JSONL and a seed/checksum/distribution manifest go into ignored
`data/`. Generated chat records contain `messages` plus language, scenario and
provenance metadata. The hard cases are authored in `hard_cases.py`; regenerate
`eval_cases.jsonl`, never edit it directly. The generator rejects malformed labels,
overlapping forwarded spans, duplicate inputs and exact input leakage between splits.
Actions are equally weighted; Russian/English/Polish-Ukrainian-German proportions
are approximately 55/35/10. Tab IDs, tab ordering and sequence offsets vary with the
seed to prevent memorizing a title-to-ID mapping. Task objects are disjoint across train and validation.
Templates are shared: validation measures held-out task combinations, not unseen
speech styles. Hand-authored evaluation uses independent utterances and covers
boundary selection, nudges, side chatter, ASR repair and duplicate suppression.

This is a synthetic bootstrap corpus, not proof of routing quality. Manually review
the cleaned message semantics and measure real held-out owner speech before rollout.
No private transcript text is included. Read-only local inspection found Russian
fillers, English product names and ASR variants of Domios, Main, Live Transcript and
rotterdom; these informed synthetic phrasings. Other listed glitches are deliberately
synthetic, not claims about observed errors. Raw events use `content.kind/text`.

## Extract reviewed private labels

```sh
python evals/live-transcribe/lora/extract_local_samples.py \
  --samples /path/to/routing_samples.jsonl \
  --feedback /path/to/routing_feedback.jsonl \
  --reviewed /path/to/reviewed.jsonl
```

The output is `private/local_samples.jsonl`, gitignored and never bundled. It contains
personal speech and tab context; inspect it before voluntarily uploading to Colab.
The extractor refuses overwrites and destinations outside its ignored `private/`.
It joins the latest feedback by `forwardId`. `wrong_send` requires a reviewed decision:
the verdict alone cannot distinguish chatter from a misrouted valid request.
Unreviewed decisions are excluded unless `--include-unreviewed` is set; even then
old sends without `sourceRange` are skipped. A `good_send` verdict does not certify
an exact range. Feedback notes are never treated as labels or instructions.

Reviewed JSONL records have `sampleId`, `decision` (the complete new output object),
and optionally `input` (the complete normalized input). Legacy unread `atMs` values
are made relative to the first unread timestamp. Legacy forwarded spans without
destinations need reviewed input; the extractor does not guess destination IDs.
The extractor prints counts only. Review files and source logs must stay outside Git.

## Train in Colab

Upload `concierge_lora_colab.ipynb` to Google Colab, select a T4/L4/A100 GPU runtime,
and Run all. At the upload prompt choose `concierge_lora.zip` from this folder.
The notebook generates the repository corpus in the runtime, trains completion-only
LoRA with Unsloth/TRL, scores hard cases, saves the adapter and merged checkpoint,
then exports Q4_K_M and Q8_0 GGUF with streaming SHA-256 checksums.

Choose Qwen3-4B (default) or Qwen2.5-3B-Instruct for QLoRA. Qwen3.5-2B is selectable
and uses 16-bit LoRA following [Unsloth's Qwen3.5 guidance](https://unsloth.ai/docs/models/qwen3.5/fine-tune).
Training uses the base tokenizer's non-thinking template for both prompts and labels.
Enable `UPLOAD_PRIVATE` only to add reviewed local labels to training. Private input
overlapping validation/evaluation or conflicting with an existing label is rejected.
Large private contexts stop before training rather than silently truncating JSON.

The notebook installs current dependencies for Colab compatibility. For reproducible
reruns, retain `requirements-resolved.txt`, `run.json` (including resolved base revision,
bundle and dataset hashes), seed, adapter and source bundle; reuse the recorded model
revision (`BASE_REVISION`) and package versions. GPU kernels are not guaranteed bitwise deterministic.
Download artifacts from `/content/concierge_artifacts` using the Files panel. Retain
the adapter if export fails. The recipe is locally syntax/schema checked; GPU training,
Colab image compatibility and export are not locally executed.

APIs follow [TRL SFT](https://huggingface.co/docs/trl/sft_trainer) and
[Unsloth GGUF export](https://unsloth.ai/docs/basics/inference-and-deployment/saving-to-gguf).

## Evaluate and load

Start llama-server with either exported GGUF, for example:

```sh
llama-server -m /path/to/concierge.Q4_K_M.gguf --port 8080 -c 4096
python evals/live-transcribe/lora/eval_concierge.py \
  --endpoint http://127.0.0.1:8080/v1 --model concierge \
  --save-predictions evals/live-transcribe/lora/predictions-q4.jsonl
```

`--endpoint` accepts either the API base or full `/chat/completions` URL. Set the key
in `OPENAI_API_KEY` for an authenticated endpoint. Use `--no-schema` only for servers
that lack schema support. Requests run once; transport failures stop without retry.
`--predictions FILE` scores saved `id`/`prediction` JSONL without network access.
Malformed output counts as an error. Reported metrics are action accuracy, chatter
false-positive sends, wait recall, exact target accuracy and mean inclusive range IoU.
Target/range scores include *all expected sends*, assigning zero to missed sends;
denominators are printed. Metrics do not certify message fidelity or privacy.

Verify the downloaded file against `SHA256SUMS`, then copy the chosen GGUF into the
model directory configured by your installed rotterdom plugin and select that file
in its model settings. This checkout does not contain rotterdom's external plugin
configuration, so no machine-specific directory or configuration key is assumed.
Use the same non-thinking template, prompt and strict schema from `contract.py`;
the host must still enforce range bounds, open-tab authorization and deduplication.
Re-evaluate both quantizations on the endpoint and inspect messages before activation.
