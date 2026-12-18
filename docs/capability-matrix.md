# Capability matrix

By default this prototype has **no real printer transport**: MCP calls operate on in-memory fixtures. Two opt-in paths differ. The owner-authorized real-printer mode (`--printers`, described at the end of this page) connects to the owner's configured printers over MQTT/TLS, uploads files over FTPS, starts prints after the owner's code and can read configured cameras. The subscribe-only X2D LAN observation (`live-x2d`, four whitelisted telemetry fields) is implemented but **admission-blocked**: `live-x2d` cannot currently appear in any real run. Outside `--printers` there is no FTP client, camera connection or physical print path, and nothing anywhere discovers devices, uses the cloud or persists credentials. All actual Bambu Lab models and firmware are **hardware-untested**; the live observation's MQTT contract and X2D firmware/schema are unverified.

Vendor documentation and dates are linked in [official research](official-research.md). Documented device features do not certify this implementation.

## Model scope

| Family profile | Documented vendor context | Synthetic mock test target | Actual hardware support |
| --- | --- | --- | --- |
| A1 | A-series LAN/Developer Mode guidance; A1 camera documented | `mock-1.0`, one synthetic nozzle channel | Unavailable; A1 and A1 mini require separate model/firmware validation |
| P1 | P1P/P1S LAN guidance and low-rate camera documented | `mock-1.0`, one synthetic nozzle channel | Unavailable; no universal Developer Mode minimum firmware is asserted |
| X1 | X1/X1C firmware and monitoring guidance documented | `mock-1.0`, one synthetic nozzle channel | Unavailable; X1E is a separate future validation target |
| H2 | H2-series Developer Mode guidance and H2D/H2C documentation | `mock-1.0`, two synthetic nozzle channels | Unavailable; this generic fixture proves neither H2S nor H2C coverage, nozzle topology or protocol compatibility |
| X2D | Official manual documents LAN-only/Developer Mode for 3D printing; firmware caveats apply | `mock-1.0`, two synthetic nozzle channels | Unavailable; first planned read-only hardware validation target |

The sole accepted firmware identifier is the invented **`mock-1.0`**, using the invented `bambu-mcp.synthetic.v1` frame format. It is not a Bambu firmware version or wire format. An unknown firmware identifier or frame protocol disables capabilities; status decoding rejects it. Synthetic channel counts are fixture choices, not family-wide hardware assertions.

## MCP behavior and gates

| Interface | Default behavior | Optional simulator behavior | Hardware behavior |
| --- | --- | --- | --- |
| `list_printers` | Lists five synthetic fixtures | Same | No network discovery; appends `live-x2d` only if a live session exists, which the unverified contract currently prevents |
| `get_printer_capabilities` | Reports exact fixture firmware, provenance, policy and current-state availability | Re-evaluates capabilities per call | No device capability probe |
| `get_printer_status` | Reads synthetic state, progress %, nozzle/bed °C and seconds remaining | Same | `live-x2d` only: state, progress, bed °C, time remaining from the latest fresh, non-retained frame (retained reports are ignored); `nozzlesC` empty; `LIVE_UNAVAILABLE` before the first frame, after any failure or end; values withheld when stale |
| `prepare_mock_action` / `execute_mock_action` | Controls disabled | `--enable-mock-controls` enables simulated pause/cancel/print | Unavailable for `live-x2d` under every policy; no startup flag enables a hardware control |
| `get_mock_camera` | Camera disabled | `--enable-mock-camera` returns a fixed synthetic SVG | Unavailable for `live-x2d`; no image from a real camera |

`live-x2d` capabilities always report `firmwareSupported: false`, `fixtureNozzleCount: 0` (meaning no nozzle channel is reported, not that the printer has no nozzles) and an empty `nozzlesC` array in status (no nozzle reading is extracted and the count is unknown, never inferred as two slots), pause/cancel/print/camera unsupported with fixed reasons, and status supported only while telemetry is fresh. Its provenance records `transport: lan-readonly`, `hardwareValidated`, `contractVerified`, `firmwareVerified` and `schemaVerified` all `false`, `nozzleMapping: unknown`, freshness and age. The staleness threshold (60 s) is provisional because no X2D update interval has been measured.

Status normalization returns `null` and warnings for absent, invalid or out-of-range values; it does not invent readings. A valid protocol permits reading partial telemetry. Mock mutations require complete, consistent telemetry and job binding. Temperature validation bounds are fixture input checks, not physical safety limits.

With mock controls enabled, pause requires `printing`; cancel requires `printing` or `paused`; print requires an inactive fixture and one of the built-in identifiers `demo-cube` or `demo-benchy`. No tool accepts raw commands, G-code, upload paths or URLs. An action plan binds the target, job and revision, expires after 30 seconds by default and is consumed on every execution attempt. Execution checks confirmation, policy, state, expiry and revision again; concurrent/replayed or changed plans fail.

The `confirmed` argument is a client assertion. It does **not** authenticate a human, grant device authorization or make this workflow sufficient for physical control. The mock does not simulate a real network, certificate validation, device acknowledgements or telemetry age. Hardware freshness/disconnect behavior is future work described in [hardware validation](hardware-validation.md).

## Real-printer mode (`--printers`, owner opt-in)

Implemented 2026-12-18 and tested offline only. The same community-documented LAN interface (MQTT over TLS on 8883, FTPS on 990) is assumed for every model; no row below has been observed on hardware by this project.

| Model in config | Camera (`auto`) |
| --- | --- |
| A1, A1-mini, P1P, P1S | JPEG over TLS, port 6000 (expected) |
| X1, X1C, X1E, H2D, H2S, H2C, X2D | RTSPS, port 322, needs ffmpeg and LAN liveview where offered (expected) |
| P2S, P3C, H3C | RTSPS assumed; unverified, set `source` explicitly if it does not work |

| Model in config | Status, notifications | Print, pause, resume, stop | Notes |
| --- | --- | --- | --- |
| A1, A1-mini, P1P, P1S, P2S | Expected | Expected only in LAN-only mode with Developer Mode on current firmware | Single nozzle |
| X1, X1C, X1E | Expected | Same | X1E enterprise settings may differ |
| H2D, H2S, H2C, X2D | Expected | Same | `nozzleC` is the reported `nozzle_temper`; which nozzle it is on multi-nozzle printers is unverified |
| P3C, H3C | Assumed | Assumed | Announced November 2026, tool changers. Storage path, filament mapping, nozzle reporting and Developer Mode behavior are unverified |

| Tool | Behavior |
| --- | --- |
| `list_printers`, `get_printer_status` | Merged full and partial reports; whitelisted fields only; `fresh` is false when no report arrived in the last 6 minutes |
| `submit_model`, `list_models` | OpenSCAD, STL, 3MF or sliced `.gcode.3mf`; at most 50 MiB; two processed at a time and the newest 30 kept; OpenSCAD source must not read other files; only sliced files with `Metadata/plate_N.gcode` are printable |
| `prepare_print`, `prepare_resume`, `confirm_print_action` | Plan with 5-minute expiry and, by default, the owner's 6-digit code; at most 10 plans per 10 minutes; 10 wrong codes in an hour lock printing for an hour; one print at a time per printer; state checked when planning, before the upload and after it; outcome `failed` if the printer reports the new print failed within 30 s |
| `pause_print`, `stop_print` | Immediate; refused only when a recent status shows no print (unknown or stale states still get the command); outcome is `accepted`, `rejected` (printer refused, often Developer Mode) or `no-ack` |
| `get_print_events` | Last 200 events since start-up; an owner-requested stop is reported as stopped |
| `get_camera_snapshot` | Current JPEG as MCP image content; only for printers with a `camera` section. With `--http`, also `/camera/<token>/<id>` (page), `/snapshot.jpg` and `/stream` (MJPEG) |
