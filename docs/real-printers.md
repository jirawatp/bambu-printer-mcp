# Real printers (owner opt-in)

`node dist/src/cli.js --printers [--http]` serves the owner's own Bambu Lab printers on the home network: live status, model intake, printing with a confirmation code pushed to the owner's phone, pause/resume/stop, push notifications when a print starts, finishes, fails, pauses, reports an error or loses contact, and read-only camera viewing.

**Status (2026-12-18): implemented and tested offline only.** Every test runs against in-memory fakes; no line of this mode has talked to a real printer yet. The wire format follows community documentation of Bambu's LAN interface (the vendor does not publish it), and P3C/H3C support is assumed, not observed. Your first session with the printer is the validation, so follow the [first-run checklist](#first-run-checklist) and stay next to the printer.

The project owner authorized this mode on 2026-12-18, and read-only camera viewing for it the same day. It is separate from the mock fixtures and from the admission-blocked X2D read-only observation, both of which are unchanged.

## What it does and does not do

| MCP tool | What it does |
| --- | --- |
| `list_printers`, `get_printer_status` | Connection state, print state, progress %, remaining time, layer, bed/nozzle/chamber °C, job name, `print_error` and HMS codes |
| `submit_model` | Accepts OpenSCAD source, STL or 3MF (sliced on the server if a slicer is configured) or an already sliced `.gcode.3mf` |
| `list_models` | Models received since the server started, with plates and the printer they were sliced for |
| `prepare_print`, `prepare_resume` | Check the printer and file, create a plan that expires in 5 minutes, push a 6-digit code to the owner |
| `confirm_print_action` | With the right code: upload the file over FTPS and start it, or resume |
| `pause_print`, `stop_print` | Act at once (they make the printer safer, so they need no code) |
| `get_print_events` | Recent started/finished/failed/paused/stopped/error/offline events |
| `get_camera_snapshot` | A current JPEG from the printer camera, returned as an image the agent can look at (first layer, spaghetti, finished part) |

With `--http`, a live camera page is also served on the same address; see [Camera](#camera).

It does **not** change camera or printer settings, heat, move axes, run calibration, send G-code, update firmware, discover printers or log into Bambu's cloud. A physical command is never retried automatically. No tool accepts an address, credential, path, URL or raw command.

## Requirements

1. **A Mac (or other computer) on the same LAN as the printers**, Node.js 22.19 or newer, kept awake while printing. This mode needs the network, so it does not run in the network-disabled Docker container.
2. **Printer network mode.** On current firmware Bambu accepts print control from third-party software only in **LAN-only mode with Developer Mode** enabled ([Bambu wiki: enable Developer Mode](https://wiki.bambulab.com/en/knowledge-sharing/enable-developer-mode)). That turns off cloud features, which may include remote camera viewing in Bambu Handy. Without Developer Mode, status and notifications are expected to keep working, but print, pause and stop may come back as `rejected` with a "verify failed" reply. Decide which you prefer; this server never changes the setting.
3. From the printer screen: its **IP address** (reserve it in your router so it does not change), **serial number** and **LAN access code**. The access code changes when LAN mode is toggled.
4. **Bambu Studio installed** on the Mac: its public printer CA at `/Applications/BambuStudio.app/Contents/Resources/cert/printer.cer` is used to verify the printer's TLS certificate. Point `caFile` elsewhere if needed.
5. **The ntfy app** on your phone ([ntfy.sh](https://ntfy.sh)), subscribed to a long random topic. Anyone who knows the topic can read your notifications (including confirmation codes), so treat it like a password, or use a self-hosted server with a token.
6. **To print models an AI writes:** OpenSCAD (renders `.scad` to STL) and a command-line slicer (Bambu Studio's CLI). Without a slicer, only `.gcode.3mf` files sliced elsewhere can be printed.
7. **For the phone agent:** a tunnel that gives the local server an HTTPS address, for example Cloudflare Tunnel (`cloudflared`).
8. **For the camera on X1, H2, X2D, P2S, P3C and H3C series:** ffmpeg (`brew install ffmpeg`) and, where the printer offers it, **LAN liveview** turned on in its network settings. A1 and P1 series need nothing extra.

## Configure

Copy [`examples/printers.example.json`](../examples/printers.example.json) to a private place such as `~/.bambu-printer-mcp/config.json` and edit it. The server refuses a config file that other users can read:

```bash
mkdir -p ~/.bambu-printer-mcp && chmod 700 ~/.bambu-printer-mcp
cp examples/printers.example.json ~/.bambu-printer-mcp/config.json
chmod 600 ~/.bambu-printer-mcp/config.json
```

| Field | Meaning |
| --- | --- |
| `printers[].id` | Your name for it: lowercase letters, digits, `-` |
| `printers[].model` | One of A1, A1-mini, P1P, P1S, P2S, X1, X1C, X1E, H2D, H2S, H2C, X2D, H3C, P3C. All use the same LAN protocol here; none is hardware-verified |
| `printers[].host` | Private IPv4 address (no host names) |
| `printers[].serial` | Serial in capitals; it is also the TLS host name that is checked |
| `printers[].accessCode` / `accessCodeEnv` | The LAN access code, or the name of an environment variable that holds it (preferred) |
| `printers[].caFile` | Optional; defaults to the Bambu Studio CA above |
| `printers[].sliceModelId` | Optional but recommended: a file must declare this `printer_model_id` to be printed. Submit one file sliced for this printer and copy `slice.printerModelId` from `list_models` |
| `printers[].storage` | `uploadDir` (default `/`) and `fileUrl` (default `file:///sdcard/{path}`) used in the print command. `{path}` is the uploaded path without its leading `/`. If prints do not start, try `ftp:///{path}` (three slashes); the right value per model is not verified |
| `printers[].camera` | Optional; add it to enable the camera: `source` `auto` (default), `jpeg` or `rtsps`; `fps` 1 to 15 (default 2); `width` 320 to 1920 (default 1280, RTSPS only). `auto` uses `jpeg` on A1, A1-mini, P1P, P1S and `rtsps` on the rest |
| `printers[].printDefaults` | `useAms`, `amsMapping`, `bedLeveling`, `timelapse`, calibrations; the agent can override AMS, leveling and timelapse per print |
| `confirmation` | `notification-code` (default): each print or resume needs the code pushed to your phone. `agent`: the agent's own confirmation is enough (stdio only; `--http` refuses to start with it) |
| `notify` | `ntfy` (`server`, `topic`, optional `token`) and/or `webhook` (`url`, optional `bearerToken`), both HTTPS only; `events`; `offlineAlertSeconds`; `language` `en` or `th` |
| `slicer` | `command` and `args`; args must contain `{input}` and `{output}` (or `{outputDir}`) |
| `openscad` | `command`, optional extra `args` |
| `ffmpeg` | Needed by RTSPS cameras: `command` (for example `/opt/homebrew/bin/ffmpeg`), optional extra `args` |
| `http` | `port` (default 8787), `host` (loopback only), and `token` or `tokenEnv` (32 or more random letters, digits, `_` or `-`) |
| `workDir` | Where received models are stored (default `~/.bambu-printer-mcp`) |

Slicer note: Bambu Studio's command-line options are not a documented, stable vendor interface. The example uses `--orient`, `--arrange`, `--load-settings`, `--load-filaments`, `--slice 0` and `--export-3mf`; check `BambuStudio --help` for your version and export the machine, process and filament presets for the exact printer. Run the slicer once by hand on an STL before relying on it, and use a Studio version that knows your printer model.

## Run

```bash
npm ci --ignore-scripts
npm run build
```

```bash
export BAMBU_MCP_CONFIG="$HOME/.bambu-printer-mcp/config.json"
export P3C_ACCESS_CODE='access code from the printer screen'
export BAMBU_MCP_HTTP_TOKEN="$(openssl rand -hex 24)"
node dist/src/cli.js --printers --http
```

The server listens on `http://127.0.0.1:8787/mcp` and writes only diagnostics to stderr (never the token or access code). In a second terminal, publish it over HTTPS:

```bash
cloudflared tunnel --url http://127.0.0.1:8787
```

Add a custom connector in the phone's AI app with the URL `https://<tunnel-host>/mcp/<your token>`. Clients that can send headers can use `https://<tunnel-host>/mcp` with `Authorization: Bearer <token>` instead. A quick tunnel gets a new host name each time it starts; use a named tunnel for a stable address. Anyone with the full URL can see status and the camera and pause or stop prints, but cannot start or resume one without the code on your phone. To revoke access, change the token and restart.

Limits that protect the printer and the code: one print or resume is sent to a printer at a time; at most 10 prints or resumes can be prepared (and codes pushed) in 10 minutes; 10 wrong codes within an hour lock printing and resuming for an hour and push a notice to your phone; at most 4 heavy MCP requests (model intake, print confirmation, camera snapshots, plan preparation, large uploads) are handled at once, while small pause, stop and status calls always get through; the newest 30 models are kept, older ones are deleted.

For a local MCP host instead of a phone, omit `--http`: the same tools are served over stdio.

## Camera

Add a `camera` section to a printer (see the config table). Then:

- **Agent:** `get_camera_snapshot` returns a current picture. Ask the agent to check the first layer a few minutes into a print, or to look before you confirm the next print.
- **You, in a browser:** with `--http`, open `https://<tunnel-host>/camera/<your token>/<printer id>`. The page refreshes the picture about twice a second while it is open and stops when the tab is hidden. `/camera/<token>/<printer id>/snapshot.jpg` is a single picture, and `/camera/<token>/<printer id>/stream` is an MJPEG stream for apps such as VLC (it ends after 30 minutes; reopen it).

How it reaches the camera (community documented, not verified on every model):

| Series | Protocol | Notes |
| --- | --- | --- |
| A1, A1 mini, P1P, P1S | JPEG frames over TLS, port 6000 | Built in, about 1 to 2 pictures a second |
| X1, H2, X2D (P2S, P3C, H3C assumed) | RTSP over TLS, port 322 | Decoded by ffmpeg; needs LAN liveview on where the printer has the setting |

TLS is verified the same way as for MQTT: the Bambu CA and the serial as host name. For RTSPS, this server makes the verified TLS connection itself and hands ffmpeg a plain connection on `127.0.0.1` only. The camera connection starts when someone looks and stops about 20 seconds after the last viewer leaves; at most 4 live viewers share one printer connection.

Two things to know:

- While an RTSPS camera is open, ffmpeg runs with the access code in its command line, so other user accounts on the same computer could see it in the process list. Use a computer where you are the only user.
- If the camera shows nothing on a printer in LAN-only mode, check the LAN liveview setting, the access code, and whether Bambu Studio or Handy is also watching (printers allow few camera clients).

## First-run checklist

Do these in order, at the printer:

1. Start the server and call `list_printers`. Expect `connection: online` within a few seconds. `halted` with an access-code or certificate message means fix the config; the server does not retry those.
2. Compare `get_printer_status` with the printer screen (state, temperatures, progress). Report any mismatch before trusting notifications.
3. Submit a small `.gcode.3mf` you sliced in Bambu Studio for this printer, call `prepare_print`, and check that the code arrives on your phone. Let that plan expire.
4. Start a short print from Bambu Studio, then try `pause_print`, `prepare_resume` with the code, and `stop_print`. A `rejected` result with a Developer Mode hint means the printer refuses third-party control in its current mode.
5. Clear the plate and run a full print through `confirm_print_action` while you watch. If it does not start, check the printer screen, then try the other `fileUrl` form.
6. If you configured a camera, call `get_camera_snapshot` and open the camera page; compare with what you see.
7. Only then try the OpenSCAD/STL path through your slicer. OpenSCAD source must be self-contained: `include`, `use`, `import`, `surface`, DXF functions and `file=` parameters are refused (comments and strings are ignored when checking).

## Notifications

Pushed by default: confirmation codes, started, finished, failed, paused, error (a new `print_error` or a new non-info HMS code) and offline (no contact for `offlineAlertSeconds` during an active print). `online` (contact restored after an offline alert) is available but off by default. A failed state right after you stop a print with `stop_print` (or with the cancel code `0300_400C`) is pushed as a plain "print stopped", not as a failure alarm. `confirm_print_action` reports `outcome: failed` if the printer takes a print and then reports it failed within 30 seconds. HMS codes are shown in the vendor wiki's `XXXX_XXXX_XXXX_XXXX` form; look them up on the Bambu wiki.

## Models

P3C and H3C (announced November 2026) are accepted as model names. Their LAN interface, storage path, Developer Mode behavior, nozzle reporting and filament mapping on a tool changer are **unverified**. `nozzleC` is whatever the printer reports as `nozzle_temper`; on multi-nozzle and tool-changer printers which nozzle that is has not been checked. Slice in a Bambu Studio version that supports the model, and confirm the filament mapping on the printer screen on the first prints.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| `halted`, access code rejected | Wrong or changed access code |
| `halted`, certificate did not verify | Wrong serial, or the CA file is not the Bambu printer CA |
| `retrying` | Printer off, wrong IP, or not on the same network |
| `rejected` with "verify" | Developer Mode is off; see Requirements |
| Upload fails | No storage card, storage full, or LAN mode off |
| `INVALID_ARGUMENT` "sliced for printer model" | The file was sliced for another printer; re-slice it |
| Code never arrives | ntfy topic or app subscription mismatch; check the `notify` section |
| "Printing and resuming are locked" | 10 wrong codes in an hour; wait an hour. If it was not you, change the HTTP token |
| Camera: "decoder (ffmpeg) could not be started" | `ffmpeg.command` is wrong or ffmpeg is not installed |
| Camera: "stopped sending pictures" or "connection closed" | LAN liveview off, wrong access code, or too many camera clients |
