# bambu-printer-mcp

A **mock-by-default TypeScript MCP server prototype** for a shared Bambu Lab printer interface. It prioritizes status, print progress, temperatures and remaining time, with separate family/firmware adapter profiles for **A1, P1, X1, H2 and X2D**.

**By default all telemetry, jobs and camera responses are synthetic.** Two non-mock paths exist, both off unless the operator starts them:

- **Real printers (owner opt-in, `--printers`)**: status, notifications, read-only camera viewing and print control (print, pause, resume, stop) for the owner's own printers on the LAN, with every print and resume gated by a one-time code pushed to the owner's phone. Authorized by the project owner on 2026-12-18, **implemented and tested offline only**: it has not yet run against a printer. See [real printers](docs/real-printers.md).
- **X2D LAN read-only telemetry observation**: subscribe-only, one exact device, no controls and no camera. **Implemented but admission-blocked: no live session can currently be created**, because the MQTT report topic, protocol version, subscription QoS and X2D firmware/schema are not vendor-verified.

Nothing discovers devices, logs into a cloud account or changes printer or camera settings; only the `--printers` mode reads a camera, and only for printers the owner configured with one. Mock tests establish software behavior, not hardware compatibility. This is an independent personal project, unaffiliated with Bambu Lab.

## Run

**Docker is the intended runtime.** Build and launch the restricted stdio container using the [Docker guide](docs/docker.md). It includes MCP host configuration, modest CPU/RAM limits and a container smoke test. The local Node commands below are useful for development.

Use Node.js **22.19 or newer** and npm:

```sh
npm ci --ignore-scripts
npm run check
npm run demo
```

The demo uses the official MCP client to launch the server over stdio, discover tools and query the synthetic X2D fixture. Build before launching the server directly:

```sh
npm run build
node dist/src/cli.js
```

The server waits for an MCP client on stdin; stdout carries only MCP messages. For an MCP host that accepts `mcpServers` configuration, use the absolute path to the compiled entry point:

```json
{
  "mcpServers": {
    "bambu-printer-mock": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/bambu-printer-mcp/dist/src/cli.js"]
    }
  }
}
```

Use the full path to Node if your MCP host does not inherit your shell's PATH. Configure the equivalent local stdio command in hosts using a different configuration format.

## Interface

| MCP tool | Purpose | Default |
| --- | --- | --- |
| `list_printers` | List five synthetic fixtures | Enabled |
| `get_printer_capabilities` | Discover exact mock firmware, state and policy limits | Enabled |
| `get_printer_status` | State, progress %, nozzle/bed °C, seconds remaining | Enabled |
| `prepare_mock_action` | Prepare `pause`, `cancel` or `print` against a fixture | Disabled |
| `execute_mock_action` | Confirm a one-use simulator plan | Disabled |
| `get_mock_camera` | Synthetic camera placeholder | Disabled |

Fixture IDs: `mock-a1`, `mock-p1`, `mock-x1`, `mock-h2`, `mock-x2d`. After contract admission is legitimately opened (it is closed today), the operator-only live flag would append a sixth read-only printer, `live-x2d` (see below). Firmware **`mock-1.0`** and the frame schema are invented test contracts. They do not map to Bambu firmware releases or published MQTT payloads. H2's dual-nozzle fixture represents a scenario, not every H2 variant. Readings are fixed fixtures; progress and remaining time do not advance on a timer. Missing or invalid telemetry stays unknown/null; actual printer support always remains unvalidated.

To exercise simulated controls or camera access, opt in when starting the process:

```sh
node dist/src/cli.js --enable-mock-controls --enable-mock-camera
```

Call `get_printer_capabilities` first. To pause the initial synthetic X2D job, call `prepare_mock_action` with `{"printerId":"mock-x2d","action":"pause"}`; review the returned plan, then call `execute_mock_action` with its `planId` and `confirmed: true`. Plans bind the target, action, job and revision, expire, and can be used only once. `print` accepts only `demo-cube` or `demo-benchy` after the fixture reaches an eligible state. It accepts no file, URL, G-code or arbitrary payload. These checks protect simulator semantics; a client-supplied boolean is **not human authentication** and is insufficient for future hardware control.

## X2D LAN read-only observation (implemented, admission-blocked)

Off by default and **currently refused at the session boundary**: `node dist/src/cli.js --enable-x2d-lan-readonly` and `npm run smoke:x2d-readonly` exit with code 2 and the exact unresolved items before reading any input. Once vendor-verified evidence is recorded and reviewed, they would subscribe to **one** exact X2D (N6, serial prefix `20P`) and expose it as `live-x2d` through the same read-only tools. The flag takes no argument; the host, serial and access code come **only** from inherited environment variables or one JSON line on piped stdin, are kept in memory, and are never accepted as arguments, logged, persisted or returned by any tool. The path is fail-closed:

- **Fail-closed contract admission with no override.** `LanReadOnlySession`, the only public session type, throws `CONTRACT_UNVERIFIED` from its constructor unless every required item in the evidence ledger (`src/lan-contract.ts`: report topic, MQTT version, subscription QoS, installed X2D firmware/schema) carries `official-documentation` or `first-party-source` evidence. Today three are implementation choices and one is unverified, so construction always fails: a valid configuration, an operator-supplied string, an environment variable or an injected channel cannot open it. Admission is a code-path invariant (a pure rule over a frozen ledger), not a privilege boundary: someone who can edit the source can change it. The previous acknowledgement string was removed because it manufactured admission without evidence. The CLI and launcher also check admission before reading any input. The firmware item can only be established from the device itself, so it cannot be cleared by code alone.
- Fixed TCP 8883; the host must be a literal private IPv4 address (no DNS, ranges or scanning); Only the supplied CA roots are trusted (default: the vendor public CA shipped with Studio); system roots are not added, chain and exact serial hostname are checked, and no TLS-relaxation option exists. The CA is operator-supplied trust, not fingerprint-pinned.
- Subscribe-only MQTT: the codec can encode only CONNECT, one literal-topic SUBSCRIBE (QoS 0), PINGREQ and DISCONNECT. There is no PUBLISH encoder, and a runtime gate writes only a buffer that is exactly one frame of a permitted type with its fixed flags and a consistent length (a permitted prefix with a PUBLISH behind it is refused; the gate does not verify minimal remaining-length encoding or every packet body). It never sends `pushall`, so it ignores diff messages rather than guess.
- Bounded and non-retrying: connect/subscribe/keep-alive deadlines, message/byte/packet caps, cancellation, and immediate closure without retry on certificate, authentication, subscription or protocol failure. Elapsed time for deadlines and frame age is the larger of the wall-clock and monotonic deltas, so a wall-clock rollback cannot extend a deadline or make an old frame look fresh. Closing stdin (the MCP host going away) releases the live session. Failure text is a fixed phrase; no peer, payload or error text is forwarded.
- **Retained reports are never telemetry.** A retained PUBLISH is a broker-stored snapshot of unknown age; receipt time is not evidence of freshness. It is counted (`retained-report`, and against the message cap) but never parsed, never replaces live data and never refreshes age; status stays unavailable until a live frame arrives.
- The CA file is read with a descriptor-based, size-bounded regular-file reader: opened non-blocking without following a final symlink, `fstat`-checked as a regular file, then read with a byte cap. FIFOs, devices, directories and growing files are refused instead of hanging or being read without bound.
- Output is a whitelist: state, progress %, bed °C and seconds remaining, with freshness and provenance (`contractVerified`, `firmwareVerified`, `schemaVerified` all `false`). **Nozzle temperatures are not reported (`nozzlesC` is empty)** because the extruder-id mapping is unverified. Stale values are withheld. Pause, cancel, print and camera are reported unsupported and cannot be reached for `live-x2d`.

The operator procedure in [hardware validation](docs/hardware-validation.md) is therefore a prepared, unattempted gate, not a runnable step. The path cannot run in the documented network-disabled Docker container. Observation output would not establish firmware or schema compatibility.

## Real printers (owner opt-in)

`node dist/src/cli.js --printers` serves the printers listed in a private config file named by `BAMBU_MCP_CONFIG` (`chmod 600`; access codes and tokens may come from environment variables). `--http` serves the same tools over Streamable HTTP on `127.0.0.1` with a shared token, for a phone agent reached through a TLS tunnel. In this mode only these tools exist: `list_printers`, `get_printer_status`, `submit_model`, `list_models`, `prepare_print`, `prepare_resume`, `confirm_print_action`, `pause_print`, `stop_print`, `get_print_events`, `get_camera_snapshot`.

- One long-lived MQTT 3.1.1 connection per printer on TLS port 8883, verified against the Bambu Studio printer CA with the serial as host name; full and partial reports are merged; keep-alive, periodic full refresh and bounded reconnect with backoff; authentication and certificate failures stop without retrying.
- Requests are limited to a fixed set (`pushall`, `pause`, `resume`, `stop`, `project_file`), published only to that printer's own request topic and matched to the printer's acknowledgement.
- A print binds printer, model, plate and options into a plan that expires after 5 minutes. By default a 6-digit code is pushed to the owner (ntfy or webhook) and must be given back; five wrong codes cancel the plan and ten in an hour lock printing for an hour. One print is sent to a printer at a time, and the printer is checked again after the upload, right before the print command. The file is uploaded over FTPS (port 990, same TLS verification) and started.
- Models arrive as OpenSCAD source, STL/3MF (sliced with the configured slicer) or a sliced `.gcode.3mf`, which is checked for plates and, if configured, for the printer it was sliced for.
- Notifications: started, finished, failed, paused, new printer error or HMS code, lost contact during a print; a stop the owner asked for is reported as "stopped", not as a failure.
- Camera (read-only, per printer opt-in): `get_camera_snapshot` gives the agent a current JPEG, and with `--http` a token-protected page at `/camera/<token>/<printer id>` shows it live. A1/P1 series use the port-6000 JPEG stream; X1/H2/X2D (and, unverified, P2S/P3C/H3C) use RTSPS on port 322, with TLS done and verified by this server and decoding by the owner's ffmpeg.

Setup, Developer Mode trade-offs, tunnel and a first-run checklist are in [docs/real-printers.md](docs/real-printers.md). Model support including P3C and H3C is assumed from community protocol documentation and has not been observed on hardware.

## Quality gate and coverage

`npm run check` (the command CI and the Docker build run) type-checks, builds and runs all tests under [c8](https://github.com/bcoe/c8) 12.0.0, configured in `.c8rc.json`:

- Scope: **every production TypeScript module under `src/`** (`all: true`, measured on compiled `dist/src/**/*.js` and remapped through source maps), including modules no test imports and the CLI entrypoint. Tests, examples and scripts are not production code. There are no coverage ignores or production exclusions.
- Enforced thresholds: **at least 90% statements, branches, functions and lines**, each checked globally across all source (there are deliberately no per-file thresholds). `scripts/coverage-inventory.mjs` additionally fails if any `src/*.ts` file is missing from the report and prints the per-file inventory.
- Commands: `npm run test:coverage` (gate), `npm run test:unit` (tests only, no gate; not a substitute), `npm run typecheck`. Raw reports are written to ignored `coverage/`.
- CI also proves the gate can fail: it reuses the coverage data from the passing run with `npx --no c8 report --lines 101 --reporter=text-summary` (no second suite run) and requires a non-zero exit with the threshold error.
- Reading the numbers: c8 derives statement and line figures from the same V8 block ranges (line counts include non-executable physical lines inside them), so those two coincide and are not independent evidence; branches and functions are the independent measures.

Current measured results, 2026-12-18 (agent-run in a cloud container, Node 22, canonical `npm run check`, all tests offline against in-memory fakes): **338/338 tests passed** and the coverage gate passed with all 30 production `src/` files in the inventory. Global statements 100%, branches 97.35%, functions 96.42% and lines 100%. The functions left uncovered are the real network and process seams (the default `fetch` for notifications, the real FTPS client, the real HTTP listener, the real camera proxy listener and the ffmpeg spawner), which tests must not call. The ffmpeg arguments and frame splitter were also run once against a local `lavfi` test pattern (no network, no printer). Offline results show that software paths run; they do not establish printer or firmware compatibility.

Previous results, 2026-10-22 (operator-run on a hash-checked 55-file tree before the real-printer mode): 228/228 tests, statements 100% (2396/2396), branches 99.42% (869/874), functions 99.27% (137/138), lines 100% across 15 files. The contract gate for the X2D observation stays closed with no override.

Dependency audit status, 2026-12-18: `npm audit --omit=dev --audit-level=high` on this tree (adding `basic-ftp` 6.2.6 for the FTPS upload) reported **0 vulnerabilities**. The full audit still reports advisories in development-only dependencies (c8's dependency chain), which are not shipped in the runtime image.

Historical baseline, 2026-10-22 (Node 22.19.0, npm 10.9.3), on the tree before the stdin-EOF, linear decoder buffering, dual-clock, nozzle-shape and offline-spawn follow-up changes: 210/210 tests; statements 100% (2262/2262), branches 99.05% (837/845), functions 99.24% (132/133), lines 100% (2262/2262) across 15 files, with `safe-file.ts` at 89.47% branches. That run also covered a clean locked install, the mock SDK smoke and a production audit with 0 vulnerabilities; the Docker socket was absent, so no container validation was performed. It does not describe the current tree. An earlier measurement (2026-10-21, 79 tests, six modules, 100%) is superseded.

## Design and evidence

```text
MCP stdio tools → policy + action plans → shared printer service
                                      → exact family/firmware adapters
                                      → in-memory mock transports (default)
                                      → optional operator-only X2D LAN subscribe-only session

MCP stdio or HTTP (--printers) → print coordinator (plans + owner code) → printer links (MQTT/TLS)
                               → model store (OpenSCAD/slicer) → FTPS upload
                               → print watcher → ntfy / webhook notifications
                               → camera hubs (JPEG/TLS or RTSPS via loopback proxy + ffmpeg)
```

The official X2D manual documents LAN-only Developer Mode, but its scope is firmware 01.01.00.00 and current release notes may differ. Product existence, camera hardware and Developer Mode documentation do not establish this server's hardware compatibility. There is no universal firmware or Developer Mode assumption.

- [Scope and architecture](docs/architecture.md)
- [Capability and compatibility matrix](docs/capability-matrix.md)
- [Official documentation research and source limitations](docs/official-research.md)
- [Security model](SECURITY.md)
- [Docker build, runtime and resource limits](docs/docker.md)
- [Real hardware validation plan](docs/hardware-validation.md)
- [Real printers: setup and first run](docs/real-printers.md)

Tests include adapter/telemetry validation, default-deny controls, stale/expired/replayed plans and an official MCP client/server integration over subprocess stdio. CI runs the mock checks on Node 22 and 24. Dependencies are locked, install scripts are disabled, and the package is marked private to prevent npm publication.

## License decision pending

No project license has been selected. Public visibility does not establish an open-source license. `UNLICENSED` is a publication guard and records the pending decision; dependency licenses remain their respective owners' licenses. Choose an appropriate license with the owner before inviting reuse or distributing a release. No npm package or GitHub release is published by this project.
