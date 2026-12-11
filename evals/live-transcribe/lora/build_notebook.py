import json
import textwrap
from pathlib import Path

ROOT = Path(__file__).parent
cells = []


def markdown(source):
    cells.append({"cell_type": "markdown", "metadata": {}, "source": textwrap.dedent(source).strip().splitlines(True)})


def code(source):
    cells.append({"cell_type": "code", "metadata": {}, "execution_count": None, "outputs": [],
                  "source": (textwrap.dedent(source).strip() + "\n").splitlines(True)})


markdown("""
    # Live Transcript Concierge: LoRA to GGUF
    Select **Runtime > Change runtime type > T4, L4 or A100**, then **Run all**.
    Upload `concierge_lora.zip` when prompted (create it using the README).
    This trains one model to emit `ignore | wait | send` with exact speech ranges.
    Default: Qwen3-4B QLoRA, batch size 1, context 2048. A T4 is the smallest target;
    actual memory depends on the Colab image. Lower context/rank if necessary; inputs are
    checked for truncation rather than silently losing JSON labels.
    Optional private speech goes to Google's runtime only if you enable and upload it.
    Nothing is pushed to a Hub. Keep the notebook outputs private when using personal data.
    GPU training and export must be qualified on your runtime before using the result.
""")
code('''
    BASE_MODEL = "Qwen/Qwen3-4B" # @param ["Qwen/Qwen3-4B", "Qwen/Qwen2.5-3B-Instruct", "Qwen/Qwen3.5-2B"]
    BASE_REVISION = "main" # @param {type:"string"}
    UPLOAD_PRIVATE = False # @param {type:"boolean"}
    MAX_LENGTH = 2048 # @param {type:"integer"}
    EPOCHS = 2 # @param {type:"integer"}
    LORA_RANK = 16 # @param {type:"integer"}
    SEED = 3407
    QUICK_EVAL_LIMIT = 0 # @param {type:"integer"}
    # Zero evaluates all hard cases; positive values select a smaller diagnostic subset.
''')
markdown("""
    Install a current compatible stack. Qwen3.5 requires Transformers 5; the install selects
    it only for that model. It uses 16-bit LoRA because Unsloth advises against Qwen3.5 QLoRA.
    Dependency versions and the resolved base revision are saved with the export for reproduction.
    References: [Unsloth Qwen3.5](https://unsloth.ai/docs/models/qwen3.5/fine-tune),
    [TRL SFT](https://huggingface.co/docs/trl/sft_trainer),
    [GGUF export](https://unsloth.ai/docs/basics/inference-and-deployment/saving-to-gguf).
""")
code('''
    import subprocess, sys
    packages = ["unsloth", "unsloth_zoo", "trl", "datasets", "accelerate", "bitsandbytes", "pillow"]
    if "Qwen3.5" in BASE_MODEL:
        packages.append("transformers>=5")
    subprocess.run([sys.executable, "-m", "pip", "install", "--upgrade", *packages], check=True)
''')
markdown("""
    Upload the source-only bundle. The runtime generates train/validation itself using the
    fixed seed. Private labels are optional and go only into training; validation and hard
    cases remain synthetic. The loader rejects overlapping inputs and invalid decisions.
""")
code('''
    import hashlib, json, zipfile
    from pathlib import Path
    from google.colab import files
    source_root = Path("/content/concierge_source")
    source_root.mkdir(exist_ok=True)
    uploaded = files.upload()
    assert len(uploaded) == 1, "Upload only concierge_lora.zip"
    bundle_name, bundle_data = next(iter(uploaded.items()))
    assert bundle_name.endswith(".zip")
    import io
    with zipfile.ZipFile(io.BytesIO(bundle_data)) as archive:
        for member in archive.infolist():
            destination = (source_root / member.filename).resolve()
            assert destination.is_relative_to(source_root.resolve()), "Unsafe archive path"
        archive.extractall(source_root)
    candidates = list(source_root.rglob("generate_dataset.py"))
    assert len(candidates) == 1, "Bundle must contain one lora source folder"
    source = candidates[0].parent
    sys.path.insert(0, str(source))
    subprocess.run([sys.executable, str(source / "generate_dataset.py"), "--seed", str(SEED)], check=True)
    from contract import read_jsonl, unpack, fingerprint
    train_rows = list(read_jsonl(source / "data/train.jsonl"))
    validation_rows = list(read_jsonl(source / "data/validation.jsonl"))
    eval_rows = list(read_jsonl(source / "eval_cases.jsonl"))
    protected = {fingerprint(r) for r in validation_rows + eval_rows}
    if UPLOAD_PRIVATE:
        private_upload = files.upload()
        assert len(private_upload) == 1, "Upload only reviewed local_samples.jsonl"
        private_name, private_bytes = next(iter(private_upload.items()))
        assert private_name.endswith(".jsonl")
        private_rows = [json.loads(line) for line in private_bytes.decode("utf-8-sig").splitlines() if line.strip()]
        for row in private_rows:
            unpack(row)
            assert fingerprint(row) not in protected, "Private label overlaps evaluation"
        train_rows += private_rows
    deduplicated = {}
    for row in train_rows:
        key = fingerprint(row)
        assert key not in protected, "Training overlaps evaluation"
        if key in deduplicated:
            assert unpack(row)[1] == unpack(deduplicated[key])[1], "Conflicting private label; relabel before training"
        deduplicated[key] = row
    train_rows = list(deduplicated.values())
    print({"train": len(train_rows), "validation": len(validation_rows), "eval": len(eval_rows)})
''')
markdown("""
    Load the base and attach LoRA. Non-thinking chat templates are used for training and inference.
    The model only learns completion tokens; no hand-written assistant delimiter is assumed.
""")
code('''
    from unsloth import FastLanguageModel, is_bfloat16_supported
    import torch
    from datasets import Dataset
    from trl import SFTConfig, SFTTrainer
    assert torch.cuda.is_available(), "Select a GPU runtime"
    is_qwen35 = "Qwen3.5" in BASE_MODEL
    model, tokenizer = FastLanguageModel.from_pretrained(
        model_name=BASE_MODEL, revision=BASE_REVISION, max_seq_length=MAX_LENGTH,
        load_in_4bit=not is_qwen35,
        dtype=torch.bfloat16 if is_bfloat16_supported() else torch.float16,
    )
    base_revision = getattr(model.config, "_commit_hash", None)
    model = FastLanguageModel.get_peft_model(
        model, r=LORA_RANK, lora_alpha=LORA_RANK * 2, lora_dropout=0,
        target_modules=["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"],
        bias="none", use_gradient_checkpointing="unsloth", random_state=SEED,
    )
    def render(messages, generation=False):
        return tokenizer.apply_chat_template(messages, tokenize=False,
            add_generation_prompt=generation, enable_thinking=False)
    def prepare(rows):
        prepared = []
        for row in rows:
            messages = row["messages"]
            prompt = render(messages[:2], generation=True)
            full = render(messages)
            assert full.startswith(prompt), "Chat template completion boundary mismatch"
            length = len(tokenizer(full, add_special_tokens=False)["input_ids"])
            assert length <= MAX_LENGTH, f"Input requires {length} tokens; raise MAX_LENGTH or shorten private context"
            prepared.append({"prompt": prompt, "completion": full[len(prompt):]})
        return Dataset.from_list(prepared)
    training = prepare(train_rows)
    validation = prepare(validation_rows)
''')
code('''
    output = Path("/content/concierge_artifacts")
    output.mkdir(exist_ok=True)
    trainer = SFTTrainer(
        model=model, processing_class=tokenizer, train_dataset=training, eval_dataset=validation,
        args=SFTConfig(output_dir=str(output / "checkpoints"), max_length=MAX_LENGTH,
            per_device_train_batch_size=1, per_device_eval_batch_size=1,
            gradient_accumulation_steps=8, num_train_epochs=EPOCHS, learning_rate=2e-4,
            warmup_ratio=0.05, optim="adamw_8bit", weight_decay=0.01,
            lr_scheduler_type="linear", bf16=is_bfloat16_supported(), fp16=not is_bfloat16_supported(),
            seed=SEED, data_seed=SEED, logging_steps=10,
            eval_strategy="epoch", save_strategy="epoch", save_total_limit=1,
            completion_only_loss=True, packing=False, report_to="none"),
    )
    trainer.train()
    print(trainer.evaluate())
    model.save_pretrained(str(output / "adapter"))
    tokenizer.save_pretrained(str(output / "adapter"))
''')
markdown("""
    Greedy quick validation uses the same scorer as the endpoint evaluator. Invalid JSON counts as
    an error. This does not measure quantization degradation: evaluate each exported GGUF again
    through llama-server before selecting a model. Inspect message quality manually as well.
""")
code('''
    from eval_concierge import score
    from contract import write_jsonl
    FastLanguageModel.for_inference(model)
    selected = eval_rows[:QUICK_EVAL_LIMIT] if QUICK_EVAL_LIMIT > 0 else eval_rows
    predictions = []
    for row in selected:
        prompt = render(row["messages"][:2], generation=True)
        inputs = tokenizer(prompt, return_tensors="pt", add_special_tokens=False).to("cuda")
        with torch.inference_mode():
            result = model.generate(**inputs, max_new_tokens=384, do_sample=False,
                                    pad_token_id=tokenizer.eos_token_id)
        content = tokenizer.decode(result[0, inputs["input_ids"].shape[-1]:], skip_special_tokens=True).strip()
        try:
            predictions.append(json.loads(content))
        except ValueError:
            predictions.append(None)
    metrics = score(selected, predictions)
    print(json.dumps(metrics, indent=2))
    (output / "eval_metrics.json").write_text(json.dumps(metrics, indent=2))
    write_jsonl(output / "eval_predictions.jsonl", [
        {"id": row["id"], "prediction": pred} for row, pred in zip(selected, predictions)])
''')
markdown("""
    Save a merged 16-bit checkpoint and both requested GGUF quantizations. Export may compile
    llama.cpp and needs network plus free disk. Retain the adapter if conversion fails.
    Use Colab's Files panel to download the GGUF and SHA256SUMS; large browser downloads can fail.
""")
code('''
    model.save_pretrained_merged(str(output / "merged"), tokenizer, save_method="merged_16bit")
    for quant in ("q4_k_m", "q8_0"):
        model.save_pretrained_gguf(str(output / quant), tokenizer, quantization_method=quant)
        assert list((output / quant).rglob("*.gguf")), f"Missing {quant} export"
    ggufs = sorted(output.rglob("*.gguf"))
    assert len(ggufs) >= 2, "Both GGUF exports must exist"
    checksums = []
    for artifact in ggufs:
        digest = hashlib.sha256()
        with artifact.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(chunk)
        checksums.append(f"{digest.hexdigest()}  {artifact.relative_to(output)}")
    (output / "SHA256SUMS").write_text("\\n".join(checksums) + "\\n")
    print("\\n".join(checksums))
    freeze = subprocess.check_output([sys.executable, "-m", "pip", "freeze"], text=True)
    (output / "requirements-resolved.txt").write_text(freeze)
    run = {"base_model": BASE_MODEL, "base_revision": base_revision, "seed": SEED,
           "max_length": MAX_LENGTH, "epochs": EPOCHS, "rank": LORA_RANK,
           "private_data_used": UPLOAD_PRIVATE, "gpu": torch.cuda.get_device_name(0),
           "bundle_sha256": hashlib.sha256(bundle_data).hexdigest(),
           "dataset_manifest": json.loads((source / "data/manifest.json").read_text())}
    (output / "run.json").write_text(json.dumps(run, indent=2))
    print(f"Download artifacts from {output}")
''')


def main():
    notebook = {"nbformat": 4, "nbformat_minor": 5, "metadata": {
        "colab": {"name": "concierge_lora_colab.ipynb", "provenance": []}, "accelerator": "GPU",
        "kernelspec": {"display_name": "Python 3", "language": "python", "name": "python3"},
        "language_info": {"name": "python"}}, "cells": cells}
    for index, cell in enumerate(cells):
        cell["id"] = f"concierge-{index:02}"
    (ROOT / "concierge_lora_colab.ipynb").write_text(json.dumps(notebook, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
