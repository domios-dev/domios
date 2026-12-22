# Independent server bootstrap

The server executable is `domios-server` (`domios-server.exe` on Windows).
It owns service composition, the Tokio runtime, instance lifetime,
resources and shutdown. The standalone server installs `ProcessShell` with
`NoShell` and leaves `ApplicationHostState` absent; native-only operations
remain unavailable.

## Source and ownership map

`src-tauri/crates/domios-server/src/composition.rs` owns service setup,
`startup/servers.rs`, state loading, restore helpers, model catalogue
forwarding, incidents, logging and background services. The native app crate
retains native setup, managed adapters and desktop lifetime.

`compose(ui_factory, shell, frontend_dev_url, resource_dir)` creates one
`ComposedService { states, service, frontend_bundles }`. Its factory receives
the same `EventBroadcasterState` used by HTTP/SSE. Generic events use the web
redaction function; native/targeted events never become generic web events.
The standalone server has no native enrollment or installer implementation.

## Pre-write authority

`codeterm_paths::instance_identity::ResolvedInstancePaths` owns the single
read-only resolver and its path-only tests in `src-tauri/crates/codeterm-paths`.
Service-core re-exports that type; `PathOwnership::try_acquire(identity, registry)`
retains its OS locks and lock tests. The native client resolves the same roots
without service-core. `ResolvedInstancePaths::current()` derives data/config
from `config_path()` without creating data or calling the mesh identity loader.
Resolution handles existing ancestors, missing leaves, symlinks/junctions,
parent components and Windows case normalization for lock keys.
`PathOwnership::try_acquire()` locks sorted data and config coordination keys;
shared config paths cannot obtain two writers through different data roots.
Handles never replace or unlink a lock inode. A loser refuses before logging,
mesh UUID, config, hook, credential or crash initialization. Only the
coordination registry/files exist before ownership. The server retains its path
and UUID locks until OS exit, including cleanup failures.

A normal duplicate refuses. It never waits for a predecessor and cannot claim
an update handoff. Authorized replacement remains a separate continuity/update
protocol; this bootstrap supplies exact inspect and shutdown, not installer
admission or a replacement shortcut. The build comparison is strict:
`request.build` must equal the intended running server build. Native-only
update compatibility selects that server build through the staged-pair
contract; client build equality is not assumed.

## Private broker and control channel

The shared data-only contract is `codeterm_types::server_bootstrap`.
`LaunchOptions`, `InstanceSelector`, `ServerIdentity`, `ProcessProvenance`,
`ServerReady`, `ServerExpectation`, `AttachRequest`, `AttachReply` and
`BootstrapOperation` are the authoritative serde types (protocol version 1).
Shared `API_VERSION=3` is re-exported from the service-core frontend API module.

`ServerComponentManifest` is the schema-1 installed pair contract at
`resource_dir/server-component.json`. Its seven required fields are `schema`,
`server_build`, `server_executable`, `server_sha256`, `client_sha256`,
`api_version` and `bootstrap_protocol`; unknown fields are refused.
`server_executable` is relative beneath that resource directory. The server
artifact build expectation is independent of the client build. The paired
client digest does not replace OS verification of its actual process,
executable and creation identity before native enrollment.

`LaunchOptions.probe_identity_alias` defaults absent. Only an isolated
`split-oracle-*` Development launch with its exact owned sink can supply it.
Both alias paths must resolve to the ordinary data/config tuple before ownership
or writes. The server then uses the ordinary canonical tuple; an alias
mismatch refuses before writes.

`serve` rejects an inherited Windows job or a Unix process that does not own its
session. Launch uses Windows breakaway/new process group/no console flags, or
Unix `setsid` with SIGHUP/SIGPIPE ignored and isolated bootstrap stdio. It never
weakens PTY kill-on-close jobs. A job that forbids breakaway produces an explicit
infrastructure failure. The launching native client must provide a permitted
launch context. SIGINT/SIGTERM or authenticated exact shutdown runs the
snapshot, sidecar, PTY, surface, storage, memory and keepawake teardown paths.

The ready reply follows composition, socket ownership and the REST Listening
watch. Restored backends and General Agent wait on a service-owned
initialization acknowledgement (`service_initialized(Receiver<()>)`), never
frontend generation or elapsed time; a disconnected sender refuses launch.
Server path/resource provenance is explicit before the first PTY spawn. Missing
Windows ConPTY resources refuse rather than resolving through a native client.

## Worker resource and packaging contract

Build the `cli/Cargo.toml` `codeterm` binary for the selected host first.
Select its non-test Cargo artifact by target source `cli/src/main.rs`, then
SHA-256 its bytes. Pass that digest as `CODETERM_SERVER_CLI_SHA256` when building
the server; its build script embeds `SERVER_CLI_SHA256`. An ordinary debug/test
build may omit the digest, but that executable refuses service initialization.
There is no production fallback when the digest/resource is absent or wrong.

Packaged layouts stage that same CLI at `resources/cli/codeterm` on Unix or
`resources/cli/codeterm.exe` on Windows (target-qualified Windows resource names
are also resolved by the shared resolver), and Windows PTY resources at
`resources/conpty/{x64,arm64}/{conpty.dll,OpenConsole.exe}`. The CLI, native
client and server are distinct artifact roles.

After path ownership and before memory/service initialization, the server
verifies the selected resource using an open file, copies it into a private
`domios-worker-*` lifetime directory, and verifies the copied bytes again.
It retains that directory and a read handle through shutdown. Unix uses a
private directory and mode 0500 executable; Windows denies write/delete sharing.
Only the process-local `CODETERM_CLI_PATH` points to this lease. Replacement of
the packaged resource cannot redirect later maintenance launches. This binding
does not claim SHA alone provides executable provenance or confines a hostile
process already running as the same OS user.

The supervisor spawn optionally emits PID, selected path and a duplicate kernel
witness through a bounded nonblocking channel. Windows duplicates the original
child handle; Unix acquires pidfd/process-kqueue before its sole `Child` has
been polled or dropped, while an exited child is still unreaped. Receiver
inspection separately checks creation and executable provenance, with witness
liveness checked around PID-based reads. A macOS event handle alone is not
identity. Missing/expired evidence emits unavailable, and the probe fails that
native row. The observer never owns child wait/control or changes maintenance
retry/circuit policy. Closed/full queues drop the duplicate without blocking.
Its private bounded audit is probe-only, not readiness or authority.

## Evidence boundary

`build.sh process-probe` owns canonical artifact selection, exact probe
feature/target closure and the disposable native process oracle. Packaging
records the shipped artifact's own release feature/target closure separately.
Its two cases and focused commands live in the build and testing skills. Pure
contract tests and source guards do not prove OS lifetime or shipped closure.
The native cases must be executed on each platform and reported separately.
Windows job permission failures, missing resources and toolchain failures are
infrastructure results, not source diagnostics or passing process evidence.
