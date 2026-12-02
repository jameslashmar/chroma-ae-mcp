# Object segmentation

`ae_segment` makes a matte of something that moves through a shot (a hand, a person, a pole, a car) from a box or a few clicks on one frame. It runs SAM 2.1 (Meta's Segment Anything Model 2.1, through Hugging Face transformers) on this machine, in a helper the MCP installs only after you agree in the chat. Nothing is uploaded.

This page is for the people who use it. The tools' parameters are in [TOOLS.md](TOOLS.md), the safety rules in [SAFETY.md](SAFETY.md#outside-programs), and how it was decided and measured in [HANDOVER.md](HANDOVER.md) (2026-12-02).

## What it does

- **Which pixels are the object.** SAM follows each object from the first frame you prompted, forwards to the end of the range and backwards to its start: where it is, where it goes behind something, and the frame it enters and leaves on.
- **What it writes.** One PNG sequence per object, white with the matte in straight alpha, at the comp's size, one file per comp frame. The files go to `Chroma/MCP/<project> plates/<name> seg/<object>/` beside the .aep. The sequence is imported into the project folder `Chroma MCP` and added at the top of the comp as a layer `<name> SEG <object>`, switched off, in one undo step with a read-back.
- **What it does not give: the final soft edge.** SAM's edge sits 2-2.5 px inside a motion-blurred edge, and its soft band is 2-4 px wide whatever the blur: it says how sure SAM is, not how much of a pixel the object covers. Over a tracked surface, `ae_occluder_matte` takes the layer as `seg_layer` and makes the soft edge itself, with the old surface's colour taken out. Elsewhere the layer is a holdout or a garbage matte.
- **Why not After Effects' own tool.** Object Matte in After Effects 2026 and 2027 is Roto Brush renamed. Scripts cannot paint its strokes, start its propagation or freeze it, so an agent cannot use it.

## When to use it

| Shot | What to do |
|---|---|
| Someone passes in front of a surface you replaced (a hand over a screen showing a picture, a person walking past a truck side) | `ae_segment`, then `ae_occluder_matte` with `seg_layer`. It matters most when they stand over the same spot for most of the shot, or share the surface's colour (a dark sleeve over a dark panel): the occluder's own colour difference misses both. |
| A hand or a person crosses a surface you are tracking | `ae_segment`, then `ae_track_multi` with the SEG layer in `holdout_layers`, so the track leaves them out. |
| A holdout or garbage matte for a key, a patch or a grade | The SEG layer as a track matte (`ae_set_track_matte`). |
| A green or blue screen | Key it (`ae_key_greenscreen`, `ae_screen_foreground`). A key gives a real soft edge and motion blur; SAM does not. |
| Fine hair or motion blur over a background nobody has a clean look of | Not in this release: refining the edge over an unknown background is left for later. |

## How the agent uses it

1. **Checks the helper.** `ae_segment_setup` with `action: "status"`. If the helper is not installed, the agent asks you in the chat, with the download size and the folder, and installs it only after you say yes ([Install and consent](#install-and-consent)).
2. **Looks at the shot.** It renders a frame where the object is clearly seen (`ae_snapshot_frame`) and puts a box round each object, in comp px. Clicks refine a box: `object` on the object, `background` on what is not it (a neighbour, a leak).
3. **Runs it.** `ae_segment` with `comp_id`, `prompts` (1 to 8 objects) and `start` / `end` (default: the work area). After Effects renders the frames from a temporary copy of the comp, with the MCP's own matte layers switched off, and `hide_layers` too (an insert over the object, a grade that hides it). SAM then runs in the background, and After Effects is free. A call waits up to `wait_s` (default 45 s); a longer run returns `state: "running"` and a `job_id`, and the agent calls again with it.
4. **Checks the result.** Per object: the first and last time it is present, the stretches that were flagged, and `review_path`, a sheet of the worst frames (up to 6 crops, the matte's 50% edge in magenta and its soft band in cyan). A wrong stretch is fixed by running again with `replace_existing: true`, the same prompts, and a `more` prompt (a box or clicks) at its worst time.
5. **Uses the layer.** `ae_occluder_matte` with `seg_layer: "<name> SEG <object>"`, or `ae_track_multi` with it in `holdout_layers`.

A first call looks like this (the box and the click in comp px, at 3.2 s):

```json
{
  "comp_id": 12,
  "prompts": [
    { "name": "hand", "time": 3.2,
      "box": { "left": 610, "top": 380, "right": 880, "bottom": 720 },
      "points": [{ "x": 700, "y": 500, "label": "object" }] }
  ],
  "expect": { "project_path": "D:/jobs/spot/spot.aep", "comp_id": 12 }
}
```

**Prompts from a track.** With `from_occluders: { track, region }` instead of `prompts`, the prompts come from `ae_occluder_matte`'s own detection on sampled frames of a tracked surface: nothing to draw. The result then also has a `<name> SEG all` layer, the union, for `seg_layer`. TODO(lead): in this release or the next?

**Flags**, per object and per stretch of frames:
- `gap`: absent between frames where it is present.
- `jump`: its area changes by more than 35% while it hardly moves (its box's centre less than 10 px).
- `pop_spike`: the outline flickers, at more than 3 times the object's usual change from frame to frame.
- `faint`: present, but only just (SAM's presence score between 0 and 2).
- `at_frame_edge`: where it touches the frame's edge. This is not a fault.

Both tools are in the search group `tracking_patching`; in the core toolset the agent reaches them through `ae_search_tools` and `ae_invoke_tool`.

## Install and consent

- **Nothing is installed until you say yes in the chat.** The agent first tells you what will be downloaded, how much, and where it goes (`status` reports all three, as `install.summary`). Then it calls `ae_segment_setup` with `action: "install"` and `user_confirmed: true`. Without that flag nothing is installed: the answer is `user_confirmation_required`, with the same summary to ask you with. Nothing is ever asked in After Effects or in the panel.
- **Refused before anything is downloaded** when the machine is not supported, the drive has too little free space, or (on Windows) the folder's path is too long ([below](#troubleshooting)). `status` says so in advance (`install.can_install: false` and `install.refusal`).
- **What install does**, as a background job with steps and percentages. A call waits up to `wait_s` (45 s by default, at most 60) and otherwise answers `state: "running"` with a `job_id`; the agent calls `install` again with that `job_id` to wait and see the step, and `status` shows it too. Calling `install` while one runs returns that one.
  1. Checks the platform, 8 GB of free space on the drive, on Windows the length of the folder's path ([below](#troubleshooting)), and the GPU (through `nvidia-smi`: name, memory, compute capability, driver).
  2. Downloads uv 0.13.12 (a Python package manager; MIT or Apache-2.0) and checks its SHA-256.
  3. Installs a private CPython 3.12 (a python-build-standalone build) with `--no-registry --no-bin`. Nothing is registered system-wide: no PATH entry, no registry key, no entry for the `py` launcher.
  4. Makes a virtual environment and installs the packages from the lock file for this platform, every one pinned and checked against its hash: torch 2.11.0, transformers, numpy, pillow and what they need.
  5. Downloads the default model's weights from Hugging Face, at a pinned revision.
  6. Runs a self-test on a synthetic 8-frame clip, which must come back with an IoU of 0.9 or more.
  7. Prunes uv's cache and records what it installed (`state.json`).

  When it is done, a helper that was already running starts again on the next `ae_segment` run, so that it sees the new weights. On a finished install, `install` with `models` (for example `["tiny"]`) only fetches the weights it lacks.
- **Cancel.** `action: "cancel"` stops the install: the program it was running is killed with everything it started. What was left is marked partial, and the next install starts clean (keeping the packages in uv's cache and the weights, which are checked again by hash). Closing After Effects or the panel during an install stops it the same way.
- **Measured** on Windows with an RTX 3080 Ti on a fast line: torch downloaded in 52 s and the weights in 10 s. The first start of CUDA afterwards took 31 s.

## What it needs

| This machine | torch | Default model | Speed (1280 x 1080) | On disk |
|---|---|---|---|---|
| Windows with an NVIDIA RTX 20xx or newer | 2.11.0, CUDA 12.8 build | `large` | about 9 frames a second, 0.85 GB of GPU memory (RTX 3080 Ti, one object) | about 5.9 GB, measured with all three models (torch alone is a 2.6 GB download) |
| Windows with an NVIDIA GTX 9xx or 10xx, or a Volta card | 2.11.0, CUDA 12.6 build (CUDA 12.8 has no kernels for them) | `large` | not measured | about 5.4 GB with `large` (computed from the lock's wheels) |
| Windows without an NVIDIA GPU, or with an older one | 2.11.0, CPU build | `tiny` | about 3.4 s a frame (an i7-8700K, 20 frames) | about 0.9 GB with `tiny`, a 0.4 GB download (computed from the lock's wheels) |
| Mac with Apple silicon | 2.11.0 from PyPI, on the Apple GPU (MPS) | `base-plus` | TODO(lead) | about 1 GB with `base-plus`, a 0.5 GB download (computed from the lock's wheels) |
| Mac with an Intel processor | not supported | | | |

- **The weights:** `large` 898 MB, `base-plus` 323 MB, `tiny` 156 MB. A run uses one. `status` lists those present.
- **Memory during a run:** about 2.1 GB of RAM. Two objects at once with `large`: 7.3 frames a second and 0.99 GB of GPU memory. Above 3000 frames times objects, the per-frame state is kept in RAM rather than on the GPU.
- **After Effects' part.** The frames are rendered in After Effects first, inside the MCP's queue, before SAM starts. TODO(lead): render time per frame on an HD comp.

## Privacy

- **SAM runs on this machine.** Frames, mattes and project data are never uploaded. A run cannot reach the network: the helper runs with Hugging Face's offline mode and its telemetry off (`HF_HUB_OFFLINE=1`, `HF_HUB_DISABLE_TELEMETRY=1`).
- **The network is used only to install:** uv and Python from GitHub, the packages from download.pytorch.org and PyPI, the weights from huggingface.co. The requests ask for those files and carry nothing of your work. The SAM 2.1 weights are Apache-2.0 and ungated: no Hugging Face account or token is needed.
- **Frames.** A run's frames go to `seg/jobs/<job id>/frames/` in the data folder. They are deleted as soon as the helper is done with them, whether the run worked, failed or was cancelled. Frames that a run cut short left behind (After Effects closed or crashed during the run) are deleted once they are an hour old, the next time the helper starts or a run is written.
- **What stays in the data folder.** For each of the last 5 runs, `stats.json` (numbers per frame) and `review.png`, which shows crops of your frames. `logs/worker.log` (rotated at 5 MB) and `logs/install.log` hold the helper's and the install's messages, with file paths that name your projects. Removing the helper deletes all of it.
- **What goes into your project.** The matte sequences in `Chroma/MCP/<project> plates/<name> seg/`, and the SEG layers. They are the project's files, and they stay when the helper is removed.

## Removal

- **`ae_segment_setup` with `action: "remove"`** and `user_confirmed: true`, only when you ask for it, stops the helper and deletes its folder: the Python, the packages, the weights, the run files and the logs. It is refused while a run uses the helper or an install runs (cancel that first). With your own Python set (`segment.python`), it deletes only the managed Python, the packages and uv's cache: the weights in `hf/`, the run files and the logs stay, because your Python uses the same model cache. It deletes only in a folder the install made (marked by a `.chroma-seg` file), only the entries it knows, and never follows a link out of the folder.
- **By hand:** quit After Effects and delete the folder: `%LOCALAPPDATA%\chroma-ae-mcp\seg` on Windows, `~/Library/Application Support/chroma-ae-mcp/seg` on macOS (or the `segment.root` folder). Nothing else was installed: no PATH entry, no registry key, no Python for other programs, no service.
- **Mattes already written into projects stay.** Delete them like any footage. `ae_segment` itself deletes only the sequence folders it made, and only once no footage item reads from them (a run again, `replace_existing`).

## Settings

In `settings.json` in the data folder, under `segment`. Null is the default for each. After a hand edit, `ae_segment` and `ae_segment_setup` read the file again on their next call. A file that does not parse (a Windows path written with single backslashes, which JSON does not allow) changes nothing: the settings from before the edit stay, the file is not written over, and both tools say what is wrong with it. Write `/` or `\\` in paths.

| Setting | What it does |
|---|---|
| `segment.python` | The absolute path of a Python that has torch, transformers>=5.25,<6, numpy and pillow: a studio's own environment, or a venv you made. It is used instead of the managed one. |
| `segment.root` | The folder for the weights, the run files and the logs (and the managed Python), instead of `<data dir>/seg`: a drive with more room, or a short path on Windows. `ae_segment_setup` installs there and touches nothing outside it. It refuses a folder that already holds files it did not make, a drive's top folder, a network share and the home folder. |
| `segment.model` | `tiny`, `small`, `base-plus`, `large`, or a Hugging Face repo id. The default goes by the device: `large` with an NVIDIA GPU, `base-plus` on Apple silicon, `tiny` on the CPU. A call's `model` wins. |

```json
"segment": { "python": "D:\\envs\\sam\\Scripts\\python.exe", "root": "D:\\seg", "model": null }
```

The Python is never looked up on PATH. After Effects started from the Finder does not see a terminal's PATH, and a stray Python on it would be a guess.

## Use your own Python

For a studio that manages its own Python, or for development:

1. A Python with torch, transformers>=5.25,<6, numpy and pillow. With an NVIDIA GPU, install torch's CUDA build: the managed install uses 2.11.0 with CUDA 12.8 from `https://download.pytorch.org/whl/cu128`, on Python 3.12.
2. Set `segment.python` to its absolute path.
3. Put the weights in the helper's model cache, `hf/` in the helper's folder, with the helper itself. The helper is `tools/segment/chroma_segment.py` in the panel's folder (`<CEP extensions>/london.chroma.aemcp/`, see the [README](../README.md#registering-by-hand)). On Windows:
   ```powershell
   $env:HF_HOME = "$env:LOCALAPPDATA\chroma-ae-mcp\seg\hf"
   & <python> -I "<CEP extensions>\london.chroma.aemcp\tools\segment\chroma_segment.py" fetch --model large
   ```
   On macOS, `HF_HOME` is `~/Library/Application Support/chroma-ae-mcp/seg/hf` and the model `base-plus`.
4. Check it with the same script: `probe` prints one JSON line (Python, torch, the device, the GPU and its memory, the models present), and `selftest` prints `"ok": true` with an IoU of 0.9 or more.

## Limits

- **The edge.** It sits 2-2.5 px inside a motion-blurred edge, and its soft band is 2-4 px wide whatever the blur. On HCW's Laptop plate, against an independent green-screen key (148 frames of a hand over the screen), the `large` model's edge was 0.73 px from the key's on average, and 2 px at the 95th percentile (the median over the frames). TODO(lead): the held-out clips.
- **Thin gaps.** Background gaps narrower than about 4 px are filled: between fingers, under an arm held close.
- **Neighbours.** Two objects that touch leave a band of 2-5 px between them that is in neither matte.
- **Prompts.** Boxes and clicks only. Text prompts ("the woman in red") need SAM 3, which is gated on Hugging Face under Meta's SAM License. It is not in this release; it may come later, with your own Hugging Face token.
- **Size of a run.** Up to 8 objects and 3000 frames. The render holds the After Effects queue for at most `max_seconds` (540 s) a call. A range that takes longer stops with `render_budget`, which says about how many frames fit in one call.
- **The comp, not the footage.** SAM sees the comp as it renders, so switch off what covers the object (`hide_layers`). The SEG layer has the comp's size and frame rate and must stay as it was added: not moved, scaled, stretched, time-remapped, parented or 3D (`ae_occluder_matte` refuses it otherwise).
- **A saved project.** The mattes are written beside it.
- **A run lives in memory** until the panel restarts. A `job_id` from before a restart is unknown: start the run again.
- **Tested** on Windows with an NVIDIA RTX 3080 Ti. TODO(lead): macOS on the Apple GPU, the Windows CPU path beyond a 20-frame run, live evidence.

## Troubleshooting

- **`segment_runtime_missing`.** The helper is not installed, or `segment.python` points at a file that is not there, or that Python lacks a package. The message says which. Install the helper with `ae_segment_setup` (after you agree), or fix the setting.
- **`segment_worker_failed`, or the helper will not start.** The message names `logs/worker.log` in the helper's folder; its last lines say why.
- **`model_missing`.** That model's weights are not in the helper's cache; the message lists the models that are. With the managed runtime, `ae_segment_setup` with `action: "install"`, `models: ["<model>"]` and `user_confirmed: true` (after you agree to its size) fetches only that model. With your own Python, fetch them as [above](#use-your-own-python). The helper sees new weights on its next run; After Effects need not restart.
- **No NVIDIA GPU.** SAM runs on the CPU with `tiny`: about 3.4 s a frame at 1280 x 1080 on an i7-8700K, so 300 frames take about 17 minutes. That is fine for a short shot; do a long one in parts with `start` and `end`. The install's GPU build is CUDA, for NVIDIA cards only: AMD and Intel GPUs are not used.
- **An older NVIDIA card.** The CUDA 12.8 build of torch has no kernels for cards before the RTX 20xx (compute capability 7.5), so the install takes the CUDA 12.6 build of the same torch 2.11.0 for GTX 9xx and 10xx and Volta cards (5.0 to 7.0). Older cards, and an NVIDIA driver older than 525, get the CPU build; `status` says which in `install.notes`. Such a machine is still supported: `supported: false` is only for an Intel Mac and Windows on ARM.
- **A Mac with an Intel processor.** Not supported: PyTorch stopped publishing builds for Intel Macs after 2.2, and the helper needs a newer one. Use a Windows PC or a Mac with Apple silicon, or a roto layer of your own as before (`matte_layer`, `holdout_layers`).
- **Windows: the path is too long.** torch's deepest file is 119 characters below the environment's `site-packages` folder, and 148 below uv's cache folder (`cache\archive-v0\<id>\`). With a long user name or a deep `segment.root`, the full path can pass Windows' 260-character limit, so the install refuses before it downloads anything unless long paths are on. Either an administrator turns long paths on (`LongPathsEnabled` set to 1 under `HKLM\SYSTEM\CurrentControlSet\Control\FileSystem`, or the group policy "Enable Win32 long paths"), or you set `segment.root` to a short folder such as `C:\seg`. The install works out the deepest path it would write (the longer of the two) and refuses above 259 characters while long paths are off; `status` shows it as `install.long_paths`.
- **Windows: Smart App Control or an antivirus blocks python.exe.** The private python.exe is not signed, and neither are most of torch's libraries (25 of the 37 DLLs in `torch\lib`, among them `c10.dll` and NVIDIA's cuBLAS); uv.exe is signed. Smart App Control and some antivirus programs block or quarantine unsigned programs they do not know. The install then stops at the self-test, or the helper will not start, and `logs/install.log` or `logs/worker.log` names what was refused. TODO(lead): not seen yet; the error as it appears.
  - An antivirus: ask IT for an exclusion for the helper's folder.
  - Smart App Control has no exception for one program. Turning it off is your decision, not the agent's: Windows may not let you turn it back on without a reset. A Python your IT trusts, set as `segment.python`, is the other way, but torch's own DLLs are unsigned there too.
- **Behind a proxy.** The install downloads over HTTPS. Set `HTTPS_PROXY` (and `NO_PROXY` for local addresses) in your user environment before starting After Effects; uv and Hugging Face's downloader read them. A proxy that inspects TLS also needs its root certificate trusted. The install passes `HTTPS_PROXY`, `NO_PROXY`, `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE` and `UV_NATIVE_TLS` on to uv and to the weights' download, but sets none of them itself: for a proxy that inspects TLS, set `UV_NATIVE_TLS=1` (uv then uses the system's certificates). uv itself is downloaded by the MCP's own code, which does not go through a proxy: where only the proxy reaches the internet, that first download fails (`download_failed`). Then install by hand and set `segment.python` ([above](#use-your-own-python)).
- **Out of GPU memory.** Other programs on the GPU (Cinema 4D with Redshift, Blender, a game) can leave SAM too little. `ae_status` with `detail: true` shows the GPU's memory under `resources`. Close them, or segment fewer objects or a shorter range at once. TODO(lead): the error a run gives.
- **The wrong object, or a leak onto a neighbour.** Add a click labelled `background` on what is not the object, or a `more` prompt at the frame where it goes wrong.
- **A flagged stretch that looks right.** A flag says where to look, not that something is wrong: check the review sheet. `at_frame_edge` is never a fault.
