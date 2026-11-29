import argparse
from collections import Counter
from pathlib import Path

from contract import example, fingerprint, read_jsonl, write_jsonl


def normalize(sample):
    unread = sample["unreadRows"]
    anchor = next((r["atMs"] for r in unread if "atMs" in r), sample.get("ts", 0))
    def row(value):
        result = {k: value[k] for k in ("seq", "text")}
        result["dtMs"] = value.get("dtMs", value.get("atMs", anchor) - anchor)
        if value.get("sentTo"):
            result["sentTo"] = value["sentTo"]
        return result
    spans = sample["forwardedRanges"]
    if any(not all(k in f for k in ("targetTabId", "targetTitle")) for f in spans):
        raise ValueError("Legacy forwarded ranges lack destinations; review input before extraction")
    return {"ownerTab": {k: v for k, v in sample["ownerTab"].items()
                         if k in ("id", "title", "recentContext")},
            "openTabs": [{k: t[k] for k in ("id", "title")} for t in sample["openTabs"]],
            "contextRows": [row(r) for r in sample["contextRows"]],
            "unreadRows": [row(r) for r in unread], "forwardedRanges": spans}


def main():
    parser = argparse.ArgumentParser(description="Extract reviewed private Concierge labels; never upload automatically")
    parser.add_argument("--samples", required=True, type=Path)
    parser.add_argument("--feedback", required=True, type=Path)
    parser.add_argument("--reviewed", type=Path, help="JSONL: sampleId, decision, optional normalized input")
    parser.add_argument("--include-unreviewed", action="store_true", help="Opt in to valid unreviewed model decisions")
    parser.add_argument("--output", type=Path, default=Path(__file__).parent / "private/local_samples.jsonl")
    args = parser.parse_args()
    protected = (Path(__file__).parent / "private").resolve()
    output = args.output.resolve()
    if not output.is_relative_to(protected) or output.suffix != ".jsonl":
        parser.error("Output must be JSONL inside this script's gitignored private/ directory")
    if output.exists():
        parser.error("Output exists; choose a new private filename to avoid overwriting labels")
    feedback = {}
    for entry in read_jsonl(args.feedback):
        feedback[entry["forwardId"]] = entry["verdict"]
    reviews = {r["sampleId"]: r for r in read_jsonl(args.reviewed)} if args.reviewed else {}
    stats, seen, result = Counter(), set(), []
    for sample in read_jsonl(args.samples):
        review = reviews.get(sample["sampleId"])
        verdict = feedback.get(sample.get("forwardId"))
        if not review and verdict == "wrong_send":
            stats["needs_relabel_wrong_send"] += 1
            continue
        if not review and verdict != "good_send" and not args.include_unreviewed:
            stats["unreviewed_skipped"] += 1
            continue
        try:
            value = review["input"] if review and "input" in review else normalize(sample)
            decision = dict(review["decision"] if review else sample["decision"])
            if decision["action"] != "send":
                decision["sourceRange"] = None
            elif "sourceRange" not in decision:
                raise ValueError("A reviewed exact sourceRange is required for legacy sends")
            item = example(value, decision, origin="private", sampleId=sample["sampleId"])
            key = fingerprint(item)
            if key in seen:
                stats["duplicates_skipped"] += 1
                continue
            seen.add(key)
            result.append(item)
        except (AssertionError, KeyError, TypeError, ValueError):
            stats["invalid_or_legacy_needs_review"] += 1
    write_jsonl(output, result)
    print(dict(stats, exported=len(result)))
    print("Private output saved locally. Inspect before voluntarily uploading to Colab.")


if __name__ == "__main__":
    main()
