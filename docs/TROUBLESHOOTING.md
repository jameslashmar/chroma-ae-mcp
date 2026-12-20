# Troubleshooting

What to check when the MCP doesn't connect, gets stuck, or a render won't start. The three most common fixes are also in the [README](../README.md#troubleshooting).

## Connecting

- **Tools fail with `unreachable`:** is AE running and the service up? The panel shows Connected, and `curl -H "Authorization: Bearer <token>" http://127.0.0.1:7790/health` answers. The service starts about 30 s after AE launches.
- **'Not reachable':** run `node panel/tools/relay-diagnose.cjs` (exit 0 fine, 2 wrong, `--json` available). Codes: `no_token`, `panel_not_installed`, `ae_not_running`, `only_unsupported_ae`, `debug_mode_off` (development install only), `service_down`, `port_other_program`, `token_rejected`, `store_app_token_copy`, `other_ae_holds_port`, `served_on_other_port` (the After Effects on the base port closed; another serves past it, reachable only through the relay), `service_busy`.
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

## A result says the picture is wrong

- **`picture_check_failed`:** the write was made and is kept (`undo.entry` names its entry in Edit > Undo and the checkpoint is under `undo`; the checks made after the write can add undo entries above it, so go back by the checkpoint, not by a count of Ctrl+Z presses), but its picture check found a problem (`picture.verdict: "fail"`) or could not finish (`"not_verified"`). It is not an error and nothing is quarantined. Read `report_to_user` and `picture.checks` (each check names the times where it was worst) and open `picture.proof_path`. Do not retry the write. Fix the cause and write again, or undo through the checkpoint, or tell the user.
- **`not_verified`:** the check could not be completed. The usual causes are a render budget that ran out (`max_seconds`; raise it, or check a shorter range), too few frames with an edge to compare (flat colour, graphics), or a patch layer the tool could not find (give `patch_layer`). `ae_patch_check` or `ae_matte_check` on the same layer gives the same measurement on its own.
- **`track_quality`:** the track is too weak to write on; nothing was written. `gate` says which check, what was measured, the limit and the times. Track again with more points or a shorter range, or help the tracker over the bad stretch. Only the user can accept the track as it is (`allow_weak_track` with `user_instruction`).
- **`needs_user_instruction`:** a flag that lets a weaker picture through (`allow_corner_offset`, `allow_weak_track`, `picture_check: "off"`) was set without the user's words in `user_instruction`. Nothing was written. Ask the user; do not make up an instruction.
- **`needs_fix` stays true after cleaning the frame:** `needs_fix_reason` says why. `picture_check` means the measured picture is `fail` or `not_verified`, which `clean_frame: true` does not clear. After `source: "still"` with no painted still yet, `needs_fix` stays true with `frozen_or_unpainted_frame` and a warning, and nothing is measured: paint the still and call `action: "reload"`.
- **A comp-pixel mask is refused (`comp_space_collapsed`, `comp_space_edge_on`, `comp_space_round_trip`, `comp_space_box_perspective`, `comp_space_probe_failed`):** the layer has Collapse Transformations on, is edge-on to the view, could not be mapped back to within 0.5 px, is an ellipse box under perspective, or After Effects could not evaluate the conversion. Nothing was changed. Use `space: "layer"`, a path with vertices instead of a box, or change the layer.
- The checks cost renders: `ae_screen_replace` renders 8 to 24 frames for the corner check and then up to 24 frames at two renders each for the insert (capped at 120 s), `ae_matte_check` 8 frames. The exact counts are in [TOOLS.md](TOOLS.md#results-that-say-when-the-picture-is-wrong). `picture_check: "quick"` on `ae_screen_replace` skips the second part and `edge: "off"` on `ae_matte_check` the edge check.
- **`track_quality` with `ended_early`:** the track was lost before the shot ended, so an insert written from it would stop where the track stops. `gate` gives the covered and the missing range and why each direction stopped. Track the rest from a reference frame inside it and join the tracks (`ae_track_join`), or shorten the range on purpose. A track that stops at a detected cut or where the surface leaves the frame is not refused: the insert covers only the tracked part and the result says so (`ended_at_cut`, `coverage`).
- **The old screen shows at the start or end of the shot:** the insert exists only where the track covers it. `coverage` in the `ae_screen_replace` result says from when to when. Track the missing part and write it again.
- **Slip is `not_verified` or only a warning on a screen insert:** slip is measured against the track in a small window. It cannot be measured when the inserted picture is a texture that repeats inside the window (a plain checkerboard or fine rows) with nothing in it that occurs once, or when the picture is not found where the track puts it (a video that changes, or an insert far off the track). Look at the proof sheet by eye.
- **`screen_draft_in_render`:** a screen draft (`ae_screen_draft`) is in the comp or a comp nested in it, and a queue item's render settings include guide layers. Nothing was started. The refusal is made from the Guide Layers setting of a queue item that renders the comp; where none does, or the setting cannot be read, the render starts with a note instead. Remove the draft with `ae_screen_draft` `remove`. `ae_render_queue_add` does not check for a draft: `ae_preflight` reports it as `screen_draft_left`.

### The screen's corners could not be verified, or a draft is waiting

`ae_screen_replace` refuses with `corners_not_verified` when the corner check cannot judge the reference frame at all: `picture.checks[corners].unjudged_reasons` counts the frames per reason (`no_intersection`, `faint_edge`, `short_edge`, `competing_edge`, `not_convex`, `corner_outside_comp`, `not_rendered`), the refusal's `reference` says what each corner showed, and `corners_proof_path` is the reference frame with the given corners in red and the measured ones in cyan. Nothing was written. The way on is `ae_screen_draft` `create` at those corners: four orange guide nulls and an outline appear at the top of the comp; drag the four nulls onto the screen's corners (the thick white edge between UL and UR is the top of the picture) and say when they sit. Then the assistant reads them (`read`), tracks again from that frame (`ae_track_multi` with `isolate_layers` the plate and `expect`, so the draft's outline stays out of the tracked frames) and calls `ae_screen_replace` with `corners_from_draft: true`. If you say the corners are right as they are, it can call with `allow_unverified_corners` and your words.

- `ask_first_draft`: Ask first is on, so the assistant's own corners are not written; seat a draft (`corners_from_draft`), or, if the user says the corners are fine, call again with `accept_corners: true` and their words in `user_instruction`.
- `draft_mirrored`: the nulls run anticlockwise on screen, which would mirror the picture; UL is the top left, UR the top right, LR the bottom right, LL the bottom left, whichever way the screen is turned.
- `track_from_other_corners`: the track was made from another frame; track again from the draft's frame (the refusal names the call).
- `insert_exists`: a replacement of that name is already in the comp; it is not updated in place. Remove it (only if the user agrees) or use another `name`.
- A draft left in a comp that is delivered: `ae_preflight` reports `screen_draft_left` (a blocker when the render settings include guide layers, a warning otherwise) and the render tools refuse such a render. `ae_screen_draft` `remove` takes it out.

## Several After Effects

- **A second After Effects on the same computer** (two versions, for example 2026 beside 2027): the first to start keeps port 7790. The second takes the next free port (7791 to 7799) and keeps its files in `ports\<port>\` in the data folder. Its `service.log` says "Port 7790 is in use by ...; using 7791". Claude Code reaches the right one through the relay: its `chroma-ae` entry is switched to the relay the first time a second After Effects takes a port (it needs Node; without Node it stays as it was and reaches only port 7790). A Claude Code chat that is already open keeps its old connection, so start a new session. To turn this off, put `"next_free_port": false` in `config.json` in the data folder and restart After Effects: then the first to start keeps the port and the other panel shows 'Other AE has the connection (2025)', and `service.log` names the owner. It is also off when `CHROMA_AE_MCP_PORT` is set.
- **A second After Effects with an older panel (0.10.x, or 0.11.0 with its default setting):** that panel does not take another port. If it starts second, its panel shows 'Other AE has the connection' and only the first After Effects is served. If it starts first and holds port 7790, the newer second one still takes the next port; against 0.10.x it first tries 7790 three times, 5 s apart, so it takes about 15 s longer. Update the older panel, or the second After Effects stays unserved.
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
