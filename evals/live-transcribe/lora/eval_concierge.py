import argparse
import json
import os
import urllib.error
import urllib.request
from pathlib import Path

from contract import DECISION_SCHEMA, read_jsonl, unpack, validate_decision, write_jsonl


def range_iou(expected, actual):
    if not isinstance(actual, dict) or set(actual) != {"fromSeq", "toSeq"}:
        return 0.0
    a, b = actual["fromSeq"], actual["toSeq"]
    if type(a) is not int or type(b) is not int or a > b:
        return 0.0
    left, right = expected["fromSeq"], expected["toSeq"]
    overlap = max(0, min(right, b) - max(left, a) + 1)
    return overlap / ((right - left + 1) + (b - a + 1) - overlap)


def score(cases, predictions):
    if not cases or len(cases) != len(predictions):
        raise ValueError("Supply exactly one prediction per nonempty case")
    total = correct = invalid = side = false_send = waits = wait_hits = sends = targets = 0
    iou = 0.0
    for case, prediction in zip(cases, predictions):
        value, expected = unpack(case)
        total += 1
        try:
            validate_decision(value, prediction)
            valid = True
        except (AssertionError, KeyError, TypeError, ValueError):
            invalid += 1
            valid = False
        actual = prediction if isinstance(prediction, dict) else {}
        correct += valid and actual.get("action") == expected["action"]
        if case.get("category") == "side_chatter":
            side += 1
            false_send += actual.get("action") == "send"
        if expected["action"] == "wait":
            waits += 1
            wait_hits += valid and actual.get("action") == "wait"
        if expected["action"] == "send":
            sends += 1
            targets += valid and actual.get("action") == "send" and actual.get("targetTabId") == expected["targetTabId"]
            if valid and actual.get("action") == "send":
                iou += range_iou(expected["sourceRange"], actual.get("sourceRange"))
    return {"cases": total, "invalid_outputs": invalid, "action_accuracy": correct / total,
            "side_chatter_cases": side, "side_chatter_false_positive_send_rate": false_send / side if side else None,
            "wait_cases": waits, "wait_recall": wait_hits / waits if waits else None,
            "send_cases": sends, "targetTabId_accuracy": targets / sends if sends else None,
            "sourceRange_mean_iou": iou / sends if sends else None}


def complete(endpoint, model, messages, api_key, timeout, schema=True):
    body = {"model": model, "messages": messages, "temperature": 0, "max_tokens": 384,
            "chat_template_kwargs": {"enable_thinking": False}}
    if schema:
        body["response_format"] = {"type": "json_schema", "json_schema": {
            "name": "routing_decision", "strict": True, "schema": DECISION_SCHEMA}}
    address = endpoint.rstrip("/")
    if not address.endswith("/chat/completions"):
        address += "/chat/completions"
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    request = urllib.request.Request(address, json.dumps(body).encode(), headers)
    with urllib.request.urlopen(request, timeout=timeout) as response:
        reply = json.load(response)
    return json.loads(reply["choices"][0]["message"]["content"])


def main():
    parser = argparse.ArgumentParser(description="Evaluate single-pass Concierge decisions")
    parser.add_argument("--cases", type=Path, default=Path(__file__).with_name("eval_cases.jsonl"))
    parser.add_argument("--endpoint", default="http://127.0.0.1:8080/v1")
    parser.add_argument("--model", default="concierge")
    parser.add_argument("--api-key-env", default="OPENAI_API_KEY")
    parser.add_argument("--timeout", type=float, default=60)
    parser.add_argument("--no-schema", action="store_true", help="For servers lacking response_format support")
    parser.add_argument("--predictions", type=Path, help="Score saved JSONL containing id and prediction without HTTP")
    parser.add_argument("--save-predictions", type=Path)
    args = parser.parse_args()
    cases = list(read_jsonl(args.cases))
    predictions = []
    if args.predictions:
        saved = list(read_jsonl(args.predictions))
        ids = [r["id"] for r in saved]
        if len(ids) != len(set(ids)) or set(ids) != {c["id"] for c in cases}:
            parser.error("Saved prediction IDs must match cases exactly, without duplicates")
        by_id = {r["id"]: r["prediction"] for r in saved}
        predictions = [by_id[c["id"]] for c in cases]
    else:
        for case in cases:
            try:
                predictions.append(complete(args.endpoint, args.model, case["messages"][:2],
                                            os.environ.get(args.api_key_env), args.timeout, not args.no_schema))
            except urllib.error.URLError:
                raise SystemExit("Endpoint request failed; evaluation stopped without retry. Check server and endpoint.")
            except (ValueError, KeyError, TypeError, IndexError):
                predictions.append(None)
    if args.save_predictions:
        write_jsonl(args.save_predictions, [{"id": c["id"], "prediction": p} for c, p in zip(cases, predictions)])
    print(json.dumps(score(cases, predictions), indent=2))


if __name__ == "__main__":
    main()
