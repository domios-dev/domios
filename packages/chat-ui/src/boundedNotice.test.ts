import { expect, it } from "vitest";
import { NOTICE_SUMMARY_MAX_CHARS, boundedNotice } from "./boundedNotice";

it("keeps a short single-sentence notice whole with no details", () => {
  expect(boundedNotice("  Model opaque has been deprecated  ")).toEqual({ summary: "Model opaque has been deprecated", details: null });
});

it("summarises a multi-line provider error by its first worded sentence and keeps the raw text", () => {
  const raw = [
    "{",
    "Opaque quota exceeded for metric opaque/requests. Please retry in 30s.",
    "  https://opaque.example/v1/quota?metric=opaque",
    "  quotaValue: 250",
  ].join("\n");
  expect(boundedNotice(raw)).toEqual({ summary: "Opaque quota exceeded for metric opaque/requests.", details: raw });
});

it("bounds an unbroken line and never splits on a dot inside a URL", () => {
  const raw = `Error fetching from https://opaque.example/v1/models:${"x".repeat(400)}`;
  const notice = boundedNotice(raw);
  expect(Array.from(notice.summary)).toHaveLength(NOTICE_SUMMARY_MAX_CHARS);
  expect(notice.summary.startsWith("Error fetching from https://opaque.example/v1/models:")).toBe(true);
  expect(notice.details).toBe(raw);
});

it("extracts plain words from flat, nested, prefixed, and double-encoded JSON errors while keeping raw details", () => {
  const nested = JSON.stringify({ error: { message: "Opaque nested failure", type: "invalid_request_error", code: "opaque_code" } });
  expect(boundedNotice(nested)).toEqual({ summary: "Opaque nested failure", details: nested });

  const flat = JSON.stringify({ message: "Opaque flat failure", code: 400 });
  expect(boundedNotice(flat)).toEqual({ summary: "Opaque flat failure", details: flat });

  const prefixed = `HTTP 400 Bad Request: ${nested}`;
  expect(boundedNotice(prefixed)).toEqual({ summary: "Opaque nested failure", details: prefixed });

  const doubleEncoded = JSON.stringify({ error: JSON.stringify({ error: { message: "Opaque double failure" } }) });
  expect(boundedNotice(doubleEncoded)).toEqual({ summary: "Opaque double failure", details: doubleEncoded });

  const errorCodeWithMessage = JSON.stringify({ error: "invalid_grant", message: "Plain words" });
  expect(boundedNotice(errorCodeWithMessage)).toEqual({ summary: "Plain words", details: errorCodeWithMessage });

  const errorCodeWithDescription = JSON.stringify({ error: "invalid_grant", error_description: "Token expired" });
  expect(boundedNotice(errorCodeWithDescription)).toEqual({ summary: "Token expired", details: errorCodeWithDescription });

  const plainErrorOnly = JSON.stringify({ error: "Service unavailable" });
  expect(boundedNotice(plainErrorOnly)).toEqual({ summary: "Service unavailable", details: plainErrorOnly });

  const opaqueJson = JSON.stringify({ code: "opaque_code", status: 500 });
  const fallback = boundedNotice(opaqueJson);
  expect(fallback.summary).not.toContain("{");
  expect(fallback.details).toBe(opaqueJson);
});
