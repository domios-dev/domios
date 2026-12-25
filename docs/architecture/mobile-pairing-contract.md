# Mobile Pairing & `domios.dev/app` Contract (v1)

This document is the single source of truth shared by:
- Desktop Domios (`domios-server` + desktop/web UI)
- Mobile core (`domios-mobile-core` for iOS and Android)
- The `domios.dev` website repository (landing page and Universal Link / App Link association files)

## 1. QR URL Format (Fragment-Only)

```text
https://domios.dev/app#v=1&n=<name>&c=<code>&a=<url1>[&a=<url2>...]
```

Everything sensitive lives after `#`. Browsers and HTTP clients never transmit URL fragments to `domios.dev`, so the pairing code and machine addresses never reach the website, CDN logs, proxies, or `Referer` headers.

| Key | Required | Description |
|---|---|---|
| `v` | yes | Schema version (`1`). |
| `n` | no | Machine display name, RFC 3986 percent-encoded (`%20` for spaces; decoders should also accept `+`). |
| `c` | yes | Single-use 128-bit random pairing code, base64url without padding (22 ASCII chars `[A-Za-z0-9_-]`). |
| `a` | yes (1+) | Repeatable ordered list of candidate daemon root URLs (no trailing slash, percent-encoded), best first. |

### Address & Payload Rules
- Only Tailscale addresses are included in `a`:
  1. Tailscale Serve HTTPS URL (e.g. `https://studio.tail1234.ts.net`, or with non-443 port) when Serve is active and healthy.
  2. Direct Tailscale IP HTTP URL (e.g. `http://100.64.1.2:7685` or `http://[fd7a:115c:a1e0::1]:7685`) when HTTPS Serve is not active.
- Keep the QR payload short so small tiles scan reliably on every camera: emit the single proven best address (HTTPS Serve when ready, otherwise Tailscale IP HTTP). Decoders accept one or more `a` entries and try `https://` before Tailscale `http://`.
- Neither desktop nor mobile ever puts a permanent API token or phone token inside a QR URL.
- Both desktop and `domios-mobile-core` refuse plain HTTP on non-Tailscale hosts (no LAN, loopback, or public HTTP).

## 2. One-Time Exchange API

### `POST <base_url>/api/mobile/pair/exchange`
Unauthenticated endpoint on the Domios daemon.

#### Transport, Origin & Rate-Limit Enforcement
- Refuses requests when Mesh is disabled (`503`, `mesh_disabled`).
- Allows HTTPS requests arriving via local TLS termination (e.g. Tailscale Serve proxying to loopback with `X-Forwarded-Proto: https` or `Forwarded: proto=https`).
- **Loopback forwarding trust boundary**: `X-Forwarded-Proto`, `Forwarded`, and `X-Forwarded-For` are honored **only** when the peer socket is loopback (`127.0.0.1` / `::1`). Pairing codes are single-use and valid for 5 minutes; a local process running as the same OS user is not a security boundary defended by this endpoint.
- Allows plain HTTP **only** from Tailscale addresses (`100.64.0.0/10` or `fd7a:115c:a1e0::/48`). For non-loopback peers, `X-Forwarded-For` is ignored and rate limiting keys strictly on the peer socket IP.
- Refuses plain HTTP from LAN (`10/8`, `172.16/12`, `192.168/16`), public IPs, or non-proxied loopback (`403`, `pair_origin_refused`), even if `X-Forwarded-*` headers are spoofed by a non-loopback peer.
- If a browser `Origin` header is present, allows only `https://domios.dev` or `https://*.ts.net`; any other `Origin` returns `403` (`pair_origin_refused`).
- Per-source-IP failure rate limit (`429`, `pair_rate_limited`, with `Retry-After` header): only **wrong** pairing codes consume or check the rate-limit budget. A valid single-use code is never refused due to prior failed attempts.
- All responses set `Cache-Control: no-store`.

#### Request
```http
POST /api/mobile/pair/exchange HTTP/1.1
Content-Type: application/json

{
  "code": "<22-char base64url code>",
  "device_name": "Samsung A53"
}
```
- `device_name` is optional; the server trims whitespace, strips control characters, caps at 64 Unicode scalar characters, and falls back to `"Phone"`.

#### Success Response (`200 OK`)
```json
{
  "token": "dph_<64-lowercase-hex-chars>",
  "phone_id": "<uuid>",
  "base_url": "https://studio.tail1234.ts.net",
  "server_name": "Studio",
  "instance_id": "<daemon instance_id>"
}
```
- `base_url` is included when a canonical Tailscale Serve HTTPS URL is active, and omitted otherwise.
- `token` is a per-phone 256-bit revocable Bearer credential (`Authorization: Bearer dph_...`) bound to a dedicated `CallerIdentity::Phone { phone_id }` principal.
- **Default-deny allow-list**: a phone principal may call **only** the exact endpoints listed in Section 2.1 below. Every other route (including secrets, config, tokens, services, mesh administration, updates, restarts, plugins, shell/exec, PTY input, WebSockets/Stream-Mux, and any newly added route) is refused by default with `403 Forbidden`.

### 2.1 Authenticated Phone Allow-List (Default-Deny)

Source-verified against `domios-mobile-core` (commit `b9c0054`, 26 authenticated routes):

| Group | Method & Path |
|---|---|
| Health, state, providers & SSE | `GET /api/health` |
| | `GET /api/mux/state` |
| | `GET /api/agents/providers` |
| | `GET /api/events/stream` |
| Chat history & live subscription | `POST /api/tabs/{id}/chat-raw/start` |
| | `POST /api/tabs/{id}/chat-raw/stop` |
| | `POST /api/tabs/{id}/chat-raw/backfill` |
| | `POST /api/tabs/{id}/chat-raw/history` |
| | `POST /api/tabs/{id}/chat-raw/resume` |
| Send, receipts, attachments & media | `POST /api/attachments/upload` |
| | `POST /api/tabs/{id}/chat-send` |
| | `GET /api/tabs/{id}/chat-send` |
| | `POST /api/tabs/{id}/chat-send/admissions` |
| | `POST /api/tabs/{id}/media/lease` |
| | `GET /api/tabs/{id}/media/{lease}` (64-hex tab-scoped lease) |
| Control, prompts & notifications | `POST /api/tabs/{id}/stop` |
| | `POST /api/tabs/{id}/prompt/respond` |
| | `POST /api/tabs/{id}/agent/runtime/questions/{item}/answer` |
| | `GET /api/notifications` |
| | `POST /api/notifications/{id}/answer` |
| | `POST /api/tabs/{id}/agent/switch-provider` |
| | `POST /api/tabs/{id}/agent/restart` |
| Live composer dictation (HTTPS only) | `POST /api/dictation/start` |
| | `POST /api/dictation/{session}/frame/{sequence}` |
| | `POST /api/dictation/{session}/finish/{sequence}` |
| | `POST /api/dictation/{session}/cancel` |

#### Error Responses
All errors return JSON `{ "code": "<machine_code>", "error": "<short description>" }` with `Cache-Control: no-store`:

| HTTP Status | `code` | Meaning |
|---|---|---|
| `401` | `pair_code_invalid` | Unknown or malformed code |
| `410` | `pair_code_expired` | Code expired (> 5 minutes) or cancelled when the door closed |
| `410` | `pair_code_used` | Code was already exchanged once |
| `403` | `pair_origin_refused` | Plain HTTP from non-Tailscale address or disallowed `Origin` |
| `429` | `pair_rate_limited` | Rate limit exceeded (`Retry-After` header set) |
| `503` | `mesh_disabled` | Mesh networking is turned off on this computer |
| `409` | `pair_capacity_reached` | Paired phone limit reached on this computer |

## 3. Server Storage, Security & Lifecycle

- **Codes**: 128-bit CSPRNG random, 5-minute TTL, kept **in memory only** as SHA-256 digests (raw code is never stored, never persisted, never logged). At most 4 active codes exist at once; older codes are evicted and tombstoned as expired. Comparison uses constant-time equality.
- **Per-phone tokens & durable persistence**: 256-bit CSPRNG random with `dph_` prefix. Only the SHA-256 digest and metadata (`id`, `name`, `created_at_ms`, `last_used_at_ms`) are persisted atomically with owner-only file permissions in `<data_dir>/paired_phones.json`. Structural mutations (pair/revoke) are serialized through a single writer with a monotonic revision counter so an older snapshot can never resurrect a revoked phone on restart. Before rewriting `paired_phones.json`, revocation writes a small fail-closed marker file `<data_dir>/paired_phones.revoked` (phone IDs) that wins over `paired_phones.json` on startup and is removed once `paired_phones.json` is cleanly updated. If persisting `paired_phones.json` fails, the phone is immediately locked out in memory, stays listed with `pending_removal: true` so the owner sees a restart warning and can retry, and still fails closed across restart whenever the marker file was written. `last_used_at_ms` updates in memory only (no disk write per request).
- **Instant revocation across derived state**: Removing a phone deletes its record, rejects all further Bearer requests with `401 Unauthorized`, and fires a per-phone revocation signal that immediately closes open SSE event streams, cancels active dictation leases, invalidates issued tab media leases, and closes/rejects any derived mux carriers or WebSocket tickets/sessions bound to that `phone_id`.
- **Zero leakage**: Pairing codes and tokens never appear in server logs, crash reports, telemetry, debug formatting, or URLs sent to external services.

### Local Owner Management Endpoints
Require the local owner credential (rejected for paired phone tokens, tab agents, and mesh peers):
- `POST /api/mobile/pair/codes` -> `{ code_id, code, expires_in_secs, machine_name, addresses }` (`Cache-Control: no-store`)
- `DELETE /api/mobile/pair/codes/{id}` -> `{ ok, cancelled }`
- `GET /api/mobile/phones` -> `{ phones: [{ id, name, created_at_ms, last_used_at_ms, connected, pending_removal }] }`
- `DELETE /api/mobile/phones/{id}` -> `{ ok }`

### Local UI Events (Not Exposed to Peers or Other Phones)
- `mobile-phone-paired`: `{ code_id, phone_id, device_name }` (never contains code or token; delivered only to `CallerIdentity::Local`, never to mesh peers or other paired phones)
- `mobile-phones-changed`: `null` (emitted on pair, revoke, and live SSE connect/disconnect; delivered only to `CallerIdentity::Local`)

## 4. `domios.dev` Website & OS Association Contract

The files below live in the separate `domios.dev` website repository and are **not** modified by the Domios desktop repo.

### 4.1 Landing Page: `https://domios.dev/app`
- Served over HTTPS (`200 OK`, no redirect that drops or rewrites `#...`).
- Response headers MUST include `Referrer-Policy: no-referrer`.
- Page script MUST NOT inspect, log, report, or transmit `window.location.hash` to any backend, analytics, or crash-reporting service.
- When opened in a mobile browser (app not installed), renders the Domios mobile app page with the official App Store (iOS) and Google Play (Android) download links (or coming-soon notices for platforms not yet published).

### 4.2 iOS Universal Links: `https://domios.dev/.well-known/apple-app-site-association`
- Served over HTTPS, `200 OK`, no HTTP redirects, `Content-Type: application/json`, exact path with no `.json` suffix.
- Body:
```json
{
  "applinks": {
    "details": [
      {
        "appIDs": ["<APPLE_TEAM_ID>.<IOS_BUNDLE_ID>"],
        "components": [
          { "/": "/app" }
        ]
      }
    ]
  }
}
```
- The iOS app declares `applinks:domios.dev` in its Associated Domains entitlement and passes the incoming `NSUserActivity.webpageURL` (which retains `#...`) directly to `domios-mobile-core`'s `pair(link)`.

### 4.3 Android App Links: `https://domios.dev/.well-known/assetlinks.json`
- Served over HTTPS, `200 OK`, no HTTP redirects, `Content-Type: application/json`.
- Body:
```json
[
  {
    "relation": ["delegate_permission/common.handle_all_urls"],
    "target": {
      "namespace": "android_app",
      "package_name": "<ANDROID_PACKAGE_NAME>",
      "sha256_cert_fingerprints": [
        "<RELEASE_SIGNING_CERT_SHA256_COLON_HEX>"
      ]
    }
  }
]
```
- The Android app declares an `<intent-filter android:autoVerify="true">` for `https://domios.dev/app` and passes `intent.dataString` (which retains `#...`) directly to `domios-mobile-core`'s `pair(link)`.
