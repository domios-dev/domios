# WAM and Faust license gate

The plugin host may depend only on packages licensed MIT, BSD, Apache-2.0,
ISC, Zlib, or CC0. Review the license of every package and its transitive
runtime dependencies at the exact version before adding it. A package's
license does not establish the license of a plugin or its bundled assets.

License research on 2026-12-03:

| Package or component | Version / source examined | Declared license | Gate |
| --- | --- | --- | --- |
| `@webaudiomodules/sdk` | npm 0.0.12 | MIT metadata; bundled ring buffer MPL-2.0 | disallowed |
| `@webaudiomodules/api` | npm 2.0.0-alpha.6 | MIT metadata; documentation assets include third-party code | not bundled |
| `@webaudiomodules/sdk-parammgr` | npm 0.0.13 | MIT metadata | contents not fully audited; not bundled |
| `@grame/faustwasm` | npm 0.23.2 | LGPL-2.1 | disallowed |
| Faust standard library `stdfaust.lib` | upstream master | LGPL-2.1-or-later | disallowed |

The SDK archive contains `src/RingBuffer.js`, explicitly marked MPL-2.0, and its `dist/index.js` includes that component. MPL-2.0 is outside the allowlist. No SDK code or ring-buffer algorithm is bundled by this project. The npm package metadata was checked with `npm view <package> version license`.
The [Faust package manifest](https://github.com/grame-cncm/faustwasm/blob/master/package.json)
identifies `libfaust-wasm` as a bundled compiler component and declares LGPL-2.1;
the [upstream standard library](https://github.com/grame-cncm/faustlibraries/blob/master/stdfaust.lib)
declares LGPL terms. Package versions and licensing can change; these findings
are not an approval for a different version or for bundled transitive code.

Do not bundle the Faust compiler, libfaust wasm, or the LGPL standard library.
Faust compilation must happen outside the application. An already-compiled
Faust WAM is eligible for import only after the actual distributed artifact,
including generated runtime code and assets, passes the same license gate.
This document records the policy and research; it does not implement a plugin
store, validate plugin licenses, or provide WAM hosting.

## Execution trust

Node 22.14's permission model does not restrict network access and is not a
security boundary against malicious code. See the [Node permissions
reference](https://nodejs.org/download/release/v22.14.0/docs/api/permissions.html#permissions).
The plugin store does not execute DSP or provide an execution sandbox.
Uncurated URLs require `aus plugin add <url> --trust`; granting trust means
the author accepts the code and its effects. A descriptor's SPDX declaration
and hashes do not establish that its code is benign.

The `SpscFloatQueue` implementation is an independent single-producer,
single-consumer queue using `SharedArrayBuffer` and `Atomics`. It is not derived
from the SDK's MPL ring buffer and is not yet wired into the WAM host.

The offline WAM environment follows the published WAM API interface and is
implemented in this project. The WAM API reference is MIT licensed, copyright
2015 Web Audio Modules (WAMs); see its [upstream license](https://github.com/webaudiomodules/api/blob/master/LICENSE).
The SDK package is not included. The API archive's generated documentation
assets were not included or imported either.
