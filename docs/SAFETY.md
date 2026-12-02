# Safety model

How the MCP keeps a live After Effects session safe while a person is editing in it. The short version is in the [README](../README.md#safety).

- **Target guard.** Every write names the `project_path` (and `comp_id`) it expects. If AE has something else open, the write is refused before anything changes (`kind: "guard"`). A guard failure means stop and re-read the state, not retry.
- **One undo step per write.** The undo group begins and ends inside one evalScript, so one Ctrl+Z backs out a whole tool call.
- **Automatic checkpoints.** Before every write, the saved `.aep` is copied to `<projectdir>/Chroma/MCP/checkpoints/` (`..._auto-<tool>.aep`).
  - The copy is the last save: AE can't write its unsaved state to another file without retargeting the project. When AE has unsaved changes, or can't say, the write's `checkpoint` says so.
  - Writes between two saves share one copy. Unsaved projects and projects over the size limit (250 MB by default) are skipped. `ae_auto_checkpoint` turns it off or changes the limit.
  - `ae_checkpoint_revert` opens the checkpoint file itself, not a copy, so saving afterwards overwrites that checkpoint. Make a new checkpoint first if you need to keep it.
- **Receipts.** Writes return a before/after comparison, read back in a *separate* evalScript, because AE returns stale values when a read follows a write in the same script. `ae_comp_fingerprint` and `ae_comp_diff` show every changed property and keyframe.
- **Quarantine.** A write that times out has an unknown outcome. It is quarantined, and further writes are blocked until someone inspects the state and calls `ae_acknowledge`. Nothing is retried automatically.
- **Never kills AE mid-script.** Aborting an evalScript wedges the ExtendScript bridge, so calls queue and wait.
- **Read tools change nothing,** not even a comp's resolution: that would land on the user's undo stack (measured).
  - A read that has to render only the plate (`isolate_layers` on `ae_track_multi` and `ae_screen_corners`, `isolate` on `ae_cleanplate_pick`, or `hide_layers` on `ae_region_stats`, which switches the listed layers off instead) makes a temporary comp and removes it again in the same call. That is a write, so it needs `expect`, takes a checkpoint and obeys the quarantine. `ae_patch_check` always does it.
  - `ae_view` only changes what the user sees (selection, playhead, viewer options). It makes no undo step and no checkpoint, and hands back a `previous_state` to restore.
- **Not everything can be undone.** `ae_fonts` replace is not undoable with Ctrl+Z, so it refuses without a checkpoint and says so in the result. `ae_render_templates` with `action: "save"` stores a machine-wide preference that neither Ctrl+Z nor a checkpoint reverts. `ae_project_settings` takes a checkpoint first when auto checkpoints are on (the result's `checkpoint` is null if it was skipped: auto checkpoints off, an unsaved project, or a file over the size limit), because some settings may not undo.
- **Popups are never suppressed** (Jay's rule).
  - `ae_dialogs` reads AE's modal popups (title, text, buttons, screenshot) from outside AE's scripting thread, with OCR for the dialogs AE paints itself.
  - A timeout names any popup that is blocking AE.
  - `ae_dialog_respond` answers only popups our own operation caused, and refuses Save, Don't Save, Replace, Delete or Discard (also in After Effects' other languages, and as OCR misreads them) without an explicit instruction from the user. Every answer is logged.
  - The panel service watches for popups as they appear (`server/src/popups.ts`).
    - A popup our own operation raised with one OK-like button is pressed at once, so the operation goes on. There is nothing to decide.
    - Every other popup our own operation raised is asked about in the chat, never in the panel: in the client's own prompt when it takes questions (the user's pick is pressed through `ae_dialog_respond`'s checks, quoting the pick as the user's instruction), otherwise by the agent once the next tool result reports it.
    - A popup no call of ours raised (the user's own work, another script or plug-in such as a Cinema 4D bridge) is left to the user: nobody is asked, nothing is pressed, and the agent hears of it only while it is open.
    - On a popup AE painted itself, every button whose label was read on its pill is offered: Cancel goes as Escape, the default OK as Enter, any other (Don't Save, Resolve Fonts, Skip...) as a click posted to the popup's own window at its label. AE is not focused and the mouse pointer does not move. A button whose place could not be read is named, not offered: the user clicks it in AE. A click on any label but OK, Yes, Continue, Cancel, No or Close (another button, another language, a possible misread) is sent only on the user's pick, and a name that matches no read label or several is never pressed. Destructive buttons still need the user's explicit instruction.
    - Buttons that cannot be pressed without focusing AE are named, not offered: the user clicks those in AE.
    - Progress windows (only Cancel / Stop, or no button while our operation runs) are left alone.
    - Whatever happened is reported once on the agent's next tool result (`popups`): what the popup said, what was pressed and by whom, or that it closed in AE. The agent tells the user. For a missing font it offers `ae_fonts check_files`; for missing files, `ae_collect_relink`.
- **Locked-down bridge.** It binds to localhost only. Every request needs the Bearer token, stored in a folder only the current user can read. Any request with an `Origin` header (from a browser) is rejected, and the `Host` header is checked strictly.

## Outside programs

Everything above happens in After Effects and the MCP's own Node code. A few tools reach the four programs and services below. Each does so only after the user has agreed in the chat, and the call carries that agreement: `user_confirmed: true`, or `confirm_upload: true` for an upload. The tool's description tells the agent to ask first and what to tell the user. Without the flag the call is refused before anything runs. Nothing is ever asked in After Effects or in the panel.

- **Adobe Media Encoder** (`ae_render_queue_render` with `engine: "media_encoder"`), per render. Media Encoder renders the queued items from the saved project, so After Effects stays free. Nothing is downloaded, uploaded or installed.
- **Photoshop** (`ae_photoshop_fill`), per call. Photoshop opens on the user's screen (or the open one is used) and fills one still with Content-Aware Fill, driven through its COM object on Windows and AppleScript on macOS.
  - The mask, the script and Photoshop's result go to a folder in the system's temp folder, deleted after a fill that worked. The still is filled in place; the original is kept as `<name>.before_fill.png`.
  - The MCP downloads and uploads nothing.
- **ElevenLabs** (`ae_transcribe`), per call, with `confirm_upload: true`. This is the one tool that sends project material off the machine.
  - The comp's audio (rendered by aerender, or the footage file itself when it is the comp's only sound) goes to ElevenLabs Scribe, a third-party service in the US, with the user's own API key (`ELEVENLABS_API_KEY`, never shown). What ElevenLabs keeps is under its own terms.
  - The response (word-level JSON) is written to the project's `Chroma/MCP/<name> captions/`.
- **The segmentation helper** (`ae_segment`, `ae_segment_setup`), installed once.
  - **Consent.** `ae_segment_setup` with `action: "install"` and `user_confirmed: true`, after the agent has told the user the download size and the folder (`status` gives both, as `install.summary`). Without the flag nothing is installed and the answer carries that summary. A machine or folder the install cannot use (unsupported, too little space, a Windows path too long) is refused before any download. A run needs no further consent: nothing of it leaves the machine.
  - **What runs.** A private CPython 3.12 with SAM 2.1 (Meta's Segment Anything 2.1, through Hugging Face transformers). The MCP starts it as a background process when `ae_segment` needs it; it stops by itself when idle, and with the panel. An install still running when the panel closes is killed with everything it started.
  - **What is downloaded,** each item pinned and checked: uv 0.13.12 (its SHA-256), CPython 3.12 (a python-build-standalone build, through uv), the packages for this platform from a lock file with hashes (torch 2.11.0, transformers, numpy, pillow; from download.pytorch.org and PyPI), and the SAM 2.1 weights at a pinned revision from Hugging Face (Apache-2.0, ungated: no account or token). About 5.9 GB on disk on Windows with an NVIDIA GPU.
  - **Where.** `seg/` in the data folder (`%LOCALAPPDATA%\chroma-ae-mcp\seg`, `~/Library/Application Support/chroma-ae-mcp/seg`), or the `segment.root` setting. Nothing is registered system-wide (`--no-registry --no-bin`): no PATH entry, no registry key, no Python for other programs.
  - **What never leaves the machine:** frames, mattes and project data. Runs are offline (`HF_HUB_OFFLINE=1`, telemetry off). A run's frames go to `seg/jobs/<id>/frames/` and are deleted as soon as the helper is done with them; frames that a run cut short by a crash left behind go an hour later. The last 5 runs keep their `stats.json` and `review.png`, which shows crops of the frames.
  - **In the project.** `ae_segment` renders the frames from a temporary copy of the comp, removed in the same call, and adds the SEG layers in one guarded write (checkpoint, one undo step, receipt), like any other write. Its mattes go to `Chroma/MCP/<project> plates/<name> seg/`, never over an existing file.
  - **Removal.** `ae_segment_setup` with `action: "remove"` and `user_confirmed: true`, when the user asks for it, or delete the folder with After Effects closed. It deletes only in a folder the install made and only what the install and the helper wrote there, never through a link. The mattes already written into projects stay with the projects.
  - The details: [SEGMENTATION.md](SEGMENTATION.md).

Apart from these, the only connections the MCP opens beyond this machine are the panel's update check and its download of a release from GitHub ([README](../README.md#updates)). A new outside program needs the owner's decision first; how a tool that runs one is built is in [BUILDERS.md](BUILDERS.md).
