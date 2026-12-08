import zipfile
from pathlib import Path

ROOT = Path(__file__).parent
FILES = ("contract.py", "generate_dataset.py", "hard_cases.py", "eval_concierge.py", "eval_cases.jsonl")


def main():
    output = ROOT / "concierge_lora.zip"
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        for filename in FILES:
            archive.write(ROOT / filename, f"lora/{filename}")
    print(f"Source-only Colab bundle: {output}")


if __name__ == "__main__":
    main()
