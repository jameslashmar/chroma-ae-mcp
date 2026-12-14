# Troubleshooting

What to check when the MCP doesn't connect, gets stuck, or a render won't start. The three most common fixes are also in the [README](../README.md#troubleshooting).

## Connecting

- **Tools fail with `unreachable`:** is AE running and the service up? The panel shows Connected, and `curl -H "Authorization: Bearer <token>" http://127.0.0.1:7790/health` answers. The service starts about 30 s after AE launches.
- **'Not reachable':** run `node panel/tools/relay-diagnose.cjs` (exit 0 fine, 2 wrong, `--json` available). Codes: `no_token`, `panel_not_installed`, `ae_not_running`, `only_unsupported_ae`, `debug_mode_off` (development install only), `service_down`, `port_other_program`, `token_rejected`, `store_app_token_copy`, `other_ae_holds_port`, `service_busy`.
- **`CHROMA_AE_MCP_DIAGNOSE=off`** gives the old one-line relay text; `quick` skips the process probes.
- **Port 7790 is busy:** the service retries every 5 s and never starts a second server. Check that an old AE instance isn't still running.

## Tokens

- **401 errors:** the token was regenerated. Pick **Code** under Register with, click **Copy setup command** and paste it into a terminal again.
- **401 errors in the Microsoft Store build of Claude Desktop:** a Store app (an MSIX package) gets a private overlay of AppData, so its relay can read an old copy of the token at `%LOCALAPPDATA%\Packages\<package>\LocalCache\Local\chroma-ae-mcp\token` instead of the file After Effects writes. Regenerating the token or restarting AE does not change that copy.
  - The service rewrites such a copy itself (only if it already exists) when it starts, when the token is regenerated, and when it rejects a request. The log says `Updated the out-of-date token copy ...`.
  - If the error stays: quit Claude Desktop from the tray, rename that `chroma-ae-mcp` folder to `chroma-ae-mcp.old`, and reopen Claude Desktop. Keep `chroma-ae` in `claude_desktop_config.json`.

## Stuck or busy

- **Something is stuck:** click **Save diagnostics** in the gear menu (or ask for `ae_diagnostics`) and read the file it names: it says which eval is in flight, for how long, and which popup is open.
- **A call is refused with 'After Effects is busy':** a popup, a script or a render holds AE. Call `ae_status` (answers within 10 s, names the popup), answer the popup under the dialog rules, and don't retry in a loop. Nothing was sent and nothing is quarantined.

## Several After Effects

- **Two After Effects versions running:** the first to start keeps port 7790. The other panel shows 'Other AE has the connection (2025)', and `service.log` names the owner. The off-by-default `next_free_port` setting lets the second one take the next free port instead (0.11.0 notes: [releases/0.11.0.md](releases/0.11.0.md)).
- **Premiere Pro or Media Encoder with linked comps:** their Dynamic Link starts a hidden After Effects (no window) to render the comps. The service doesn't start in it, so it can't take port 7790 from the After Effects on screen. `service.log` says "Dynamic Link copy of After Effects (...): Chroma AE MCP service not started". On Windows it is spotted by its parent process, `dynamiclinkmanager.exe`; the macOS check works the same way but hasn't been seen live yet.

## Rendering

- **Some background `aerender` jobs never start rendering** (known issue). They fail cleanly after 3 attempts.
- **aerender and CEP extensions (Windows):** aerender's engine loads every auto-starting CEP extension and, on the machine where this was measured, exited during the start with 6 or more. So the tools start aerender in a way that keeps CEP extensions out of its engine:
  - While a render runs they keep a mirror folder (`aerender-mirror` in the data folder) of junctions to your real Common Files and profile folders, with an empty `Adobe\CEP\extensions`, and start aerender with the Common Files and profile environment variables pointing at it. The job shows `cep_isolated`.
  - The mirror is removed when the last aerender job has ended: only the junctions and the files it copied. A file After Effects wrote into it is left and listed as `cep_isolation_left` on the job. Nothing on disk is changed outside the data folder.
  - Set `CHROMA_AE_MCP_AERENDER_PLAIN_ENV=1` to switch this off and start aerender as before.
  - When the mirror cannot be built, or it is switched off, and 6 or more extensions start by themselves, the tools refuse with `too_many_cep_extensions`. If aerender is known to work on your machine, the agent can pass `allow_many_cep_extensions: true`.
- **When aerender can't run:** `ae_render_queue_render` renders inside After Effects, which locks its UI until the render ends. Or, if you say yes when asked, it queues the saved project in Adobe Media Encoder (`engine: media_encoder`): After Effects stays free, you check the preset in Media Encoder and press Start, and Media Encoder reports no progress back. Turning off auto-starting extensions you don't need also helps.
- **Windows Firewall prompt when rendering:** `aerender` starts a background AE. Renders don't need network access, so cancelling the prompt is fine.

## Install and panel

- **The ZXP installer can't parse the package:** `ExtensionManifest Version` must be the manifest *schema* version (7.0), not the CEP version (12.0).
- **Blank panel or JavaScript errors:** open `http://localhost:8097` (service) or `8096` (panel) in Chrome or Edge.
