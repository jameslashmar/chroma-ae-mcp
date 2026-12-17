# Live checklist for a supervised session

Everything below is built and unit-tested against fakes. **None of it has run in real After Effects.** Work through it in order, with the user present, on a throwaway project (never a client project). Tick an item only after you saw it happen; write what you saw next to anything that disagrees with the code or the docs.

## First live session (PRISM, AE 26.3, 2026-11-07)

Run on a throwaway project in `_work/live-check-pr10/`, partly over Remote Desktop from a phone (250 % scaling). What was seen:

- **Render in AE:** job id at once, status running then finished, output right (5 s, 125 frames; 30 s, 750 frames); nothing queued is refused; the gate refuses other tools in under 10 ms and lifts when the job ends; `sequence_check` block refuses with the exact gap and warn starts anyway; AE's frame count of a gapped sequence (30) is the first-to-last range. An existing output is refused; with `overwrite: true` AE asks "already exists. Overwrite?" and the render waits; OK there is refused without both flags, Cancel leaves the item QUEUED and the file unchanged. After Effects restarting mid-render reads as `lost` with a clear note.
- **Not good:** a render started by script **locked AE's UI**, so the Stop button could not be reached; ending AE was the only way out (seen over Remote Desktop: confirm at a desk). Two 3-minute 1080p H.264 renders grew AE to 33 then 79 GB of RAM without writing a frame (one crashed AE); ProRes of the same comps rendered fine. A render into a Dropbox folder ended with AE's "Failed to write XMP metadata" popup, answered with `ae_dialog_respond`.
- **AE busy:** with a popup open, `ae_status` answered in 0.8 s, named the popup and the stuck operation, and sent nothing.
- **Dialogs:** fixed in this session. On a scaled display the capture kept only the dialog's top-left corner (DPI-unaware script), so OCR read just the title and a re-list gave a false `dialog_changed`; the ring and pill limits were 100 %-only. Now per-monitor DPI aware with limits scaled by the window's DPI: the full text, OK as default by its ring, and `post_enter` / `post_escape` closing AE-painted dialogs all worked live.
- **Import:** fixed in this session. A sequence with missing frames stopped `ae_import_assets` behind AE's modal "is missing N frames" warning for minutes. Gapped sequences are now left out by default with exact ranges (`missing_frames: "import"` imports them anyway), and the watcher waits for the gap to fill. Both paths seen working live; a file already in the project is skipped.
- **Layout:** camera copy through `copyToComp` (a native AE two-node camera, not Cinema 4D) is identical in every key time and value, expression, orientation, rotation, zoom, focus and aperture; exactly one layer arrives, on top. A three-region master (fill with clip, contain with bars, make_feed) placed and rendered correctly; a comp containing itself is refused before any write.
- **Not run:** B (Claude Desktop), E, F beyond the gap checks, G, the Stop button result, one Ctrl+Z of a layout, rollback after a forced failure, a Cinema 4D camera.

## A. Render in AE

- [ ] The panel bundle is built (`npm run bundle`) and the dev panel loads it.
- [ ] A throwaway saved project and a render of a few seconds.
- [ ] `ae_render_queue_render` end to end: job id at once, status, output files, `ae_verify_render`.
- [ ] Media Encoder (`engine: "media_encoder"`, opt-in): a throwaway SAVED project with one queued item (ProRes 422 HQ output module, a few seconds), Media Encoder installed. Call without `user_confirmed` (refused with what to tell the user), then with it. Check each of these and write down what you see:
  - [x] `start_now` false (default): the items wait in AME's queue, and with which preset (AME's last-used one or the output module's format)? Nothing renders until Start is pressed; the status reads `queued_in_media_encoder`. Measured 2026-11-08 (AE 26.2.1): AME opened and queued the item but with ITS last-used preset (QuickTime, Apple ProRes 4444, so the file became `LIVE_B.mov`) instead of the output module's H.264 (`LIVE_B.mp4`). AME's queue also held an item the user had left there earlier ("Ready"). Not checked: that nothing renders until Start (an unpressed Start was not observed further).
  - [ ] After pressing Start: file growth shows in the status; a file with another extension, if any, is listed under `other_extension_files`.
  - [ ] `start_now` true: does `queueInAME(true)` start the render in Media Encoder at once (AME opens and the item starts without a click)? Not run on purpose 2026-11-08: it would have started the user's earlier AME item too. Now needs `whole_ame_queue_ok: true`.
  - [ ] Media Encoder not installed (or renamed folder): `ame_not_installed`, and what `canQueueInAME` reads then.
  - [x] Does Media Encoder keep the AE output module's format (ProRes 422 HQ), or apply its own most recent preset (the AE Scripting Guide says it applies the most recently used preset)? Measured 2026-11-08: it applied its own last-used preset (ProRes 4444 .mov), not the module's H.264 .mp4.
  - [x] What status do the Render Queue items show afterwards (`item_statuses_after_hand_over` in the result, and in AE's panel: still QUEUED, DONE, or something else)? Measured 2026-11-08: AE showed the handed item UNQUEUED (box unchecked) a moment after the hand-over, while our read right after it still said QUEUED.
  - [ ] Does the output path in Media Encoder match the output module's file (the status tool's `outputs[].exists` turns true, `grew_since_last_check` is true while it writes and false once it is done)? Output file was `LIVE_B.mov` (AME's preset), not the module's `.mp4`; growth once started is still open.
  - [x] Is AE usable during the render (other tools answer, nothing is refused, no render gate)? Measured 2026-11-08 (hand-over only): AE was not locked.
  - [ ] Refusals: an unsaved project and a project with unsaved changes (`project_unsaved`); `canQueueInAME` false when Media Encoder is not installed, or no item queued (`ame_unavailable`).
  - [ ] `item_indexes` with `engine: "media_encoder"` is refused for now (`item_indexes_with_media_encoder`). Revisit once Queue in AME is measured: does `queueInAME` take only the checked items, does the project stay clean, and could the hold and restore come back (they dirty the saved project)?
  - [ ] Install check: with Media Encoder in a custom folder beside After Effects' install folder, `ame_not_installed` is not raised; with it nowhere, it is, and the message shows `C:\Program Files\Adobe`.
  - [ ] `overwrite: true` with an existing output: the old file reads `stale: true` in the status until Media Encoder writes; does it overwrite it, or write `<name>_1.<ext>` (listed under `other_extension_files`)?
  - [ ] A hand-over that times out (AE busy with a dialog): the answer says `started: "unknown"` (`ame_handover_unknown`) and nothing was resent.
  - [ ] A long H.264 render of the comp that ran AE out of memory: Media Encoder finishes it while AE stays small.
- [x] Render only some items: two or three queued comps, `ae_render_queue_render` with `item_indexes` set to one. The result lists `held_back`; the others read UNQUEUED (Render box unchecked) while it renders, only the chosen one writes a file, and afterwards the others are QUEUED again (box checked) with `restore.state: restored`. One Ctrl+Z step each for the hold and the restore. Measured 2026-11-08: `item_indexes` works. Only item 1 rendered (DONE); item 2 was unchecked during the render and restored afterwards (QUEUED again, `restore.state: restored`). Ctrl+Z step counts not checked.
- [ ] Same, with a render that fails (e.g. an unwritable output folder on the chosen item) or that the user stops: the other items are still queued again afterwards.
- [ ] Same, but edit the queue while it renders if AE allows it (change an output file, or remove or reorder an item): the changed items stay UNQUEUED and `not_restored` names them (`changed`, `moved`, `gone`).
- [ ] A hold that cannot be confirmed (for instance a locked item): the call is refused with `hold_failed` and every item is QUEUED again.
- [ ] Quit After Effects mid-render of an `item_indexes` job, start it again: the status shows `restore_pending` and `restore_how`; following it queues the items again.
- [ ] Same, then start another render with `item_indexes` before queuing the items again: refused with `restore_pending` and `pending_restores`; after queuing them (`ae_render_queue_edit`) the same call goes through. `ae_render_queue_render_status` without a job id lists `pending_restores` behind a newer job.
- [ ] A render that is stopped or fails writes one line to the panel's error list (`failed`), a lost job after a restart writes one (`ended unknown`).
- [ ] `ae_render_queue_status` while the user renders by hand: it still answers (no shortened wait on the first read); with an idle queue it makes no second read.
- [x] `render = false` on a QUEUED item reads back UNQUEUED, and `render()` skips it (what the whole feature relies on). Measured 2026-11-08: confirmed; `render()` skipped item 2.
- [ ] The Stop button during a render: what the job reads afterwards, whether the gate lifts.
- [ ] An hours-long eval (a render that runs long): the gate stays shut, nothing is resent, nothing times out wrongly.
- [ ] The overwrite prompt when the output file exists.
- [ ] `render()` on an unsaved project.
- [ ] `ae_ask_user` during a render.
- [ ] `sequence_check: warn` shows its warning and the render still runs; `block` leaves the queue unchanged.

## B. Core toolset

- [ ] A Claude Desktop entry WITHOUT `CHROMA_AE_MCP_TOOLSET` in its env, then Desktop quit from the tray and reopened: the relay's line in Desktop's MCP log (`mcp-server-chroma-ae.log`) reads `toolset core (client claude-ai); client "claude-ai"`, and `tools/list` is the short list (36 tools). If the client name is something else, the line says `default full`: change `CORE_CLIENTS` in `panel/tools/stdio-relay.cjs`. Simulated 2026-11-08 (relay with clientInfo, Node 22 and 17.7.2): `claude-ai` got core (36 tools, 79,801 characters, 2,829 characters of instructions). The REAL Claude Desktop client name is still unconfirmed, so this stays open.
- [ ] The same entry with `"CHROMA_AE_MCP_TOOLSET": "full"` lists all tools (the line says `(env)`); Cursor or Codex with no variable list all tools (`default full`). Simulated 2026-11-08: env `full` plus `claude-ai` got full; `cursor` got full (180 tools, 803,235 characters). Still to see in a real Desktop.
- [ ] `node panel/tools/usage-report.cjs` shows the client name under **Calls per client**.
- [ ] The panel's Claude Desktop button (never clicked in a real panel), then Desktop restarted.
- [ ] How many tools Desktop shows (expect 36: 33 core tools and the 3 meta-tools).
- [ ] Whether Desktop lets a model call a tool name that is not listed.
- [ ] `ae_search_tools`, `ae_get_tool_schema` and `ae_invoke_tool` from Desktop.
- [ ] Whether a real host honours `additionalProperties: false`.

## C. Dialogs

- [ ] A tall single-OK warning shows one OK with `default: true`; `ae_dialog_respond` closes it with method `post_enter` and AE does not take focus (this decides whether SendKeys is ever built).
- [ ] Real `ae_dialogs` output: the `ocr_lines` JSON shape, one-word lines stay arrays, `win_rect`, `analysis_png` reaching TypeScript, and the 3x OCR boxes line up with the PNG.
- [ ] `win_rect` matches `GetWindowRect` in respond (a false `dialog_changed` means the compare needs loosening).
- [ ] A second list writes `dialog_<handle>.png` while another reads it.
- [ ] The `-Key` path on a real dialog: AfterFX process check, `IsWindowEnabled`, unusual titles, `-ExpectRect`.
- [ ] Stacked dialogs: the list order really is topmost first.
- [ ] OK + Cancel font dialog: OK is pressed only when the ring is on OK.
- [ ] Save / Don't Save / Cancel: Don't Save gives `button_not_default`.
- [ ] Yes / No / Cancel: No is refused.
- [ ] "Replace existing file?" OK / Cancel: OK needs both flags.
- [ ] The ring colour in light and medium UI brightness.
- [ ] A dialog with real (UI Automation) buttons under another dialog is refused as `dialog_not_topmost`; one whose window is disabled gives `dialog_not_enabled` (the PowerShell check has no unit test).
- [ ] The disabled-button case (a progress dialog's Cancel).
- [ ] OK or Yes on a real-button (UI Automation) dialog saying "will be lost" or "replace" is refused without both flags; the same on macOS.
- [ ] A lone ringed OK saying "removed from the queue" is answered; a ringed OK with a second, unread button is gated as destructive text.
- [ ] Cancel works while a percentage moves.
- [ ] `dialogs/` no longer grows by one PNG per call.

## D. AE busy

- [ ] Open a modal popup during one of our long tools, then `ae_status` and another tool answer in about 1 s (the popup read once costs up to 4 s).
- [ ] A call arriving before the tool is 15 s old is refused within about 5 s.
- [ ] The first refusal's popup read time.
- [ ] A manual render: does `evalScript` block at all, and how late is the answer (the biggest unknown).
- [ ] A legitimate 20+ s read, then another tool: it waits and is not refused.
- [ ] An eval of ours without a lease (asset watcher status, an `ae_import_assets` footage read) stuck behind a popup: the next call is refused at once, not after the eval timeout, and a write is not quarantined; the same eval during a long operation with no popup is waited for.
- [ ] `ae_status` returns within 10 s with the popup read, the detail eval and the GPU probe all slow (time it).
- [ ] A guarded write after a slow session snapshot goes ahead.
- [ ] After a popup is answered the next call works with no restart and no quarantine.
- [ ] Kill a capture eval midway and confirm the temp comp is removed.

## E. Startup

- [ ] Whether signed installs contain `META-INF/signatures.xml`.
- [ ] Which CSXS version each AE reads for `PlayerDebugMode`.
- [ ] What `getSystemPath("hostApplication")` returns.
- [ ] How an aerender engine looks in the process list.
- [ ] Two AEs (for example 2026 beside 2027): the second takes the next free port, its log says "using 7791", its files are in `ports/7791/`, and a new Claude Code session reaches the project open in each. With `"next_free_port": false`: the log names the owner, and the loser's panel says "Other AE has the connection". Run `qa/ci-live.mjs` with `CHROMA_AE_MCP_PORT=7791` against the second one.
- [ ] AE 2024 is reported as unsupported.
- [ ] A stale-token 401 gives `token_rejected`.
- [ ] `service.js` and `common.js` run under CEP's Node 17.7.2.

## F. Frames

- [ ] `FootageItem.file` for a sequence whose first frame is not 0001.
- [ ] Whether `duration x frameRate` equals AE's frame count (decides `short`, `sparse`, `ae_range_differs`, and lone-frame `unknown`).
- [ ] The real "missing frames" popup text against `missing_ranges`.
- [ ] Transient gaps from multi-frame EXR renders, and the 30 s settle for outside renderers.
- [ ] 5k and 100k folders on Dropbox and on a NAS: wall time, responsiveness, and the budget holds with a hung share.
- [ ] A sequence whose interior frames arrive late (a gap re-render, a split farm) while the last 8 are old reads as still arriving in the watcher and in `ae_import_assets`.
- [ ] 20k single files in a watched folder: scan time on the 5 s tick stays small; above 5,000 the rest is reported as not checked.
- [ ] A Smart Sync stat does not download the file.
- [ ] Clock skew on SMB shares, calibrating the 5 s allowance.
- [ ] A dead share: two sequence checks in a row end at the budget, the third returns at once with the inputs unchecked, and file reads elsewhere stay responsive; the gate opens again when the share answers.
- [ ] A footage listing page on a very large project stays within its own timeout, far under 120 s.
- [ ] `ae_scrub_check` / `ae_verify_render` after a capture or read timeout: the imported item and temp comp are removed once AE answers.

## G. GPU

- [ ] Task Manager matches `used_pct`.
- [ ] Which counter instance is which adapter.
- [ ] The real process names of Cinema 4D, Commandline, Redshift, Houdini and Resolve.
- [ ] Whether the per-process overshoot is constant.
- [ ] The probe cost during a render.
- [ ] A warning in a real `ae_aerender_start` with Cinema 4D open.
- [ ] Non-English Windows: apps still list (and the render tools name them), the GPU is unreadable, and `ae_memory_status` says so.
- [ ] With no GPU counters (non-English Windows, macOS) a render tool still names a running Cinema 4D or similar, without a figure.
- [ ] The 85 % and 93 % thresholds.

## H. Import

- [ ] One Ctrl+Z removes a whole import and interpret of 3 or more items.
- [ ] `sequence: true` with `forceAlphabetical = false` on an EXR folder with a gap gives a placeholder and the right frame count.
- [ ] `conformFrameRate` right after import changes the duration, and the separate read-back agrees.
- [ ] Alpha ignore, premultiplied with a colour, and guess.
- [ ] Skip reasons for a PNG sequence without alpha and for a still given a frame rate.
- [ ] A damaged frame: does AE throw or open a dialog.
- [ ] 100+ items on a network or Dropbox folder: `max_seconds` stops before the bridge timeout.
- [ ] `target_folder_id` into an existing bin with subfolder mirroring.
- [ ] The watcher still imports a new file in `Chroma/MCP/assets/` (and in the old `_assets/` of a project that has only that one).
- [ ] `app.project.itemByID` returns the live item after `importFile` and a move.
- [ ] A 5000-frame EXR folder scans in reasonable time.

## I. Layout

- [ ] FIRST: `copyToComp` on a CameraLayer, including a Cinema 4D camera. Check zoom, position, point of interest, keyframes, expressions, orientation, rotation, name, where it lands, and that exactly one new layer appears.
- [ ] A camera's point of interest is the Anchor Point stream, and `autoOrient` gives a two-node camera.
- [ ] Mask vertices via `valueAtTime(t, false)` on keyed masks.
- [ ] The box matches the viewer for a rotated and scaled layer.
- [ ] `PlaceholderSource` on a real missing-footage layer.
- [ ] A 100-layer template read: time, and the undo list stays empty.
- [ ] One Ctrl+Z reverts the whole layout.
- [ ] Rollback after a forced failure leaves no stray comps and leaves the project as found.
- [ ] `Mask.remove()` and re-adding keep the layer valid; INTERSECT hides everything outside the region.
- [ ] Fill plus a clip mask has no spill; contain leaves the bars.
- [ ] Feed comps nested at about 100% are pixel-aligned.
- [ ] `moveBefore` / `moveAfter` with a guide layer in between.
- [ ] `setValue([x, y])` on Anchor, Position and Scale of a 2D layer leaves z as expected.
- [ ] A separated Position reads through `ADBE Position`, and `ADBE Position_0` / `_1` exist.
- [ ] A parent's children move when the parent is filled.
- [ ] `comp.layer(i).parent.id` works.
- [ ] A 4K master with 20 or more feeds: write time.

## J. Real-use fixes (verify log, failed render, hand render)

- [ ] Render by hand in AE's Render Queue (press Render yourself): does `ae_render_queue_status` answer during it, and does `follow` list the item with `grew_since_last_check` true on the second call while the file grows? If AE does not answer, does the answer come from the earlier read with the note?
- [x] A good `ae_verify_render`: no `[ERR]` line in the panel Log and the error tile stays at 0. Measured 2026-11-08: the "gone" check now logs OK, no ERR line.
- [ ] A failed aerender job (for example one that never starts rendering) and a failed `ae_render_queue_render`: exactly one `[ERR] job ...` line each, and the error tile goes up by one. A cancelled aerender job adds none. Measured 2026-11-08: the failed aerender job wrote exactly one `[ERR] job ae_aerender_start ... failed:` line. The failed `ae_render_queue_render` case is still open.
- [ ] aerender with the usual extensions fails in about 15 s with the CEP reason, not 3.5 minutes. The job shows `engine_exit_after_ms`, `cep_children_max` and `cep_autostart`, and one `[ERR]` line.

## K. Fewer tokens per call

- [ ] Compact JSON (no indentation) is read fine by Claude Desktop and by Claude Code: call `ae_search_tools`, `ae_get_project` and `ae_render_queue_render_status` in each and check the model quotes values correctly.
- [ ] One `ae_render_queue_render_status` (and one `ae_aerender_status`) with `wait_seconds: 30` while a short render runs returns early when the render ends (`waited_ms` well under 30000, state `finished` / `succeeded`). Measured 2026-11-08: `ae_aerender_status` waited 16-30 s per call and woke on the watchdog's phase changes. `ae_render_queue_render_status` returned after 3 s while the render still ran, because the output file appeared; fixed (an AE job now wakes only on a state or restore change; a file wakes only a Media Encoder job). The early return at the end of a real render is still to check.
- [x] `ae_run_jsx` with `let x = 1;` is refused with the line before AE is called (nothing in the panel Log), and a valid ES3 script still runs. Measured 2026-11-08: let, const, an arrow function and a template string were refused in 33 ms without touching AE; a string or comment containing those words still ran.
- [ ] After a day of use `node panel/tools/usage-report.cjs` shows **Largest results by tool**.


## M. The screen draft (ae_screen_draft)

By hand in After Effects; the smoke does the same steps by script (`node qa/smoke-mcp.mjs --only pictures`).

- [ ] `ae_screen_draft` create on a plate: four orange nulls and an outline appear at the top of the comp. Drag a null by hand: the outline redraws live and follows it (the expression is only ever run by After Effects). The thick white edge runs UL to UR.
- [ ] Seat all four on the screen's corners, then `read`: the corners are within a pixel of where you put them, all four report moved. Seat them anticlockwise: `read` says draft_mirrored. Try a vertical screen (a 1080x1920 comp) and a screen turned 90 and 180 degrees.
- [ ] `ae_screen_replace` with `corners_from_draft: true` (track made from that frame): written, `picture.checks[corners].method` is `user_draft`, the draft is gone afterwards.
- [ ] With `follow_track`: scrub the timeline; the rectangle follows the track; correct a null at a frame where it is off and `read` there.
- [ ] The draft never renders: with a draft in the comp, add the comp to the Render Queue with the default settings (Guide Layers: All Off) and render one frame; compare it with the same frame after `ae_screen_draft` `remove`: identical. A render-settings template with Guide Layers on Current Settings is refused by `ae_render_queue_render` while the draft is in the comp. `ae_preflight` lists `screen_draft_left`. The outline DOES show in a frame from `ae_snapshot_frame`, `ae_contact_sheet` and the annotated frames (guide layers are in `saveFrameToPng` frames): that is meant, the user wants to see the draft there. Confirm it on this AE. (With `CHROMA_SMOKE_RENDER_IN_AE=1` the smoke renders the two frames, the refusal and a positive control itself.)
- [ ] The draft is never in a frame a tool measures: with a draft in the comp and the plate panning, run `ae_screen_corners`, `ae_track_multi` and `ae_screen_replace` with `corners_from_draft`. The measured frames (the proof images the tools write) show no outline, and afterwards all five draft layers are enabled again exactly as before, nothing selected or moved. A tool call hides the draft once and shows it once, however many frames it renders: Edit > Undo lists at most one `Hide screen draft while measuring` and one `Show screen draft again` for the call, never one pair per frame. A draft layer you switched off yourself before the call is still off afterwards, and a locked one is locked again.
- [ ] Undo count after a write from a draft: run `ae_screen_replace` with `corners_from_draft` on a draft that passes, open Edit > Undo and count. Exactly three entries are new, newest first: `ae_screen_draft: remove`, `Chroma AE MCP: replace screen`, `Hide screen draft while measuring`; there is no `Show screen draft again`, and Ctrl+Z three times gives the comp back with the draft visible. On a write whose picture check fails the three are `Show screen draft again`, `Chroma AE MCP: replace screen`, `Hide screen draft while measuring`, and the draft is visible. `ae_screen_replace` with no draft in the comp leaves only the write.
- [ ] A hide that never ended is repaired: with a draft in the comp, start `ae_screen_replace` with `corners_from_draft`, and kill the service (or After Effects) while it renders, after the draft's layers went off. Restart; the draft layers are off, and each carries `hidden_by_tool` in its comment (Layer > Comment, or `ae_screen_draft` `read`). `ae_screen_draft` `read` switches them on again, says so in `notes`, and leaves one `Show screen draft again (left off by an earlier call)` entry; the same for `create` and `remove`. A draft layer you switched off yourself has no `hidden_by_tool` and stays off.
- [ ] Ask first on (panel setting): `ae_screen_replace` with corners the assistant chose is refused as `ask_first_draft`; with `corners_from_draft` it goes through. Put the setting back.

## L. Results that say when the picture is wrong

The tools below check their own picture after a write and say so in `picture` and `report_to_user`. The limits are first values and the smoke's picture steps (`node qa/smoke-mcp.mjs --only pictures`) have not run live yet. Do these by eye, on a throwaway project, with the proof images open.

- [ ] Open the proof image of each tool and compare it with what the result says. `ae_screen_corners`: the green quad sits on the screen's own edge, not on the bezel's outer edge or inside the picture. `ae_screen_replace`: `picture.proof_path` (the before and after sheet of the insert) shows the insert on the screen at the first, middle and last frame. `ae_mask` and `ae_path_write` in comp pixels: the yellow outline is the mask as After Effects holds it and the green outline is what was asked for; they lie on top of each other. `ae_matte_check`: green marks are on a real edge, red marks are not. `ae_photoshop_fill`: before, after, and after with the hole outlined.
- [ ] A real phone or laptop screen with a bezel: give `ae_screen_corners` guesses a few pixels outside the glass and again a few pixels inside it. Both must snap to the inner edge (the glass), never the outer edge of the body. Then `ae_screen_replace` on it: the insert covers the glass to its edge with no bezel showing and no insert on the bezel. Do the same with a glossy screen that shows a reflection across one side.
- [ ] A real handheld shot, 5 to 10 s, with a screen that moves: `ae_track_multi`, then `ae_screen_replace`. Note how long the call takes and write it down: the corner check renders 8 to 24 frames and the insert check up to 24 frames at two renders each, and no time has been measured yet. Scrub the result: the insert stays on the glass for the whole shot. If the result says `picture_check_failed`, the insert is written: look at the frames it names in `worst_times`.
- [ ] A track that is lost before the shot ends (the screen leaves for good, or is covered for the rest): `ae_screen_replace` is refused with `track_quality`, `gate.check` `ended_early`, nothing written, and the gate names the covered and the missing range. A track that stops at a real cut is written with `ended_at_cut` and a `coverage` that says from when to when; the insert layer's in and out are the track's range, and the old screen shows in the rest. With `allow_weak_track` and the user's words the shorter insert is written. (The smoke does the lost, cut and accepted cases on synthetic plates.)
- [ ] A screen insert on a plain checkerboard or fine rows: slip is not measurable (not verified), never a pass. On a picture with a mark that occurs once, slip is read within the small window; move the insert 8 px off the track by hand and run `ae_patch_check` with `slip_reference: "track"`: it reads the offset or says it is at least the window's size.
- [ ] A track that loses the screen for about a second (a hand in front, a flash): `ae_screen_replace` is refused with `track_quality`, nothing written, and `gate` names the check and the time. `allow_weak_track` with no `user_instruction` is refused with `needs_user_instruction`.
- [ ] A real removal (a cable, a sign, a person walking through): `ae_cleanplate_setup`, then paint or fill the still and `action: "reload"`. Look at the sheet. `needs_fix` stays true while the object is still there, and a `pass` in `picture` never means the object is gone: the report says so, and your eyes decide. `clean_frame: true` with a leak or slip in the picture still gives `needs_fix` with `needs_fix_reason` picture_check.
- [ ] `ae_photoshop_fill` with Photoshop installed (`CHROMA_SMOKE_PHOTOSHOP=1` for the smoke, or by hand): the result says `fill_kind: "content_aware"`. A fill that left a visible seam or the old object gives `picture_check_failed` with the filled still kept and the original beside it.
- [ ] A mask with `space: "comp"` on a layer that is scaled, rotated and parented to a moved null, on a 3D layer with a camera, on a layer with Collapse Transformations on (refused), and with an animated parent (`transform_animated: true`, the mask matches at `time` only). Turn the layer's transform off and on in the comp: the mask outline sits on the thing it was drawn around.
- [ ] How long `ae_matte_check` takes at 8 frames with the edge check on (not measured yet), and that `edge: "off"` gives the old alpha-only answer.
- [ ] The panel's usage report (`node panel/tools/usage-report.cjs`) has a line with the verdict totals for these calls: pass, warn, fail and not_verified are counted.
