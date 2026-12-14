# Object segmentation

`ae_segment` makes a matte of something that moves through a shot (a hand, a person, a pole, a car) from a box or a few clicks on one frame, or with no clicks at all from what passes in front of a tracked surface. It runs SAM 2.1 (Meta's Segment Anything Model 2.1, through Hugging Face transformers) on this machine, in a helper the MCP installs only after you agree in the chat. Nothing is uploaded.

This page is for the people who use it. The tools' parameters are in [TOOLS.md](TOOLS.md), the safety rules in [SAFETY.md](SAFETY.md#outside-programs), and how it was decided and measured in [HANDOVER.md](HANDOVER.md) (2026-12-02).

## What it does

- **Which pixels are the object.** SAM follows each object from the first frame you prompted, forwards to the end of the range and backwards to its start: where it is, where it goes behind something, and the frame it enters and leaves on.
- **What it writes.** One PNG sequence per object, white with the matte in straight alpha, at the comp's size, one file per comp frame. The files go to `Chroma/MCP/<project> plates/<name> seg/<object>/` beside the .aep (a run again writes `<name> seg 2`, and so on). The sequence is imported into the project folder `Chroma MCP` and added at the top of the comp as a layer `<name> SEG <object>`, switched off, starting exactly on the run's first frame, in one undo step with a read-back. The write is all or nothing: if any part fails, what it added is taken out again and the run can be written by calling again.
- **Unsure parts removed.** A part of the matte SAM is not sure of anywhere (no pixel at 0.8 or more: a car or a window frame beside the object) is dropped, so it cannot punch a flickering hole as a holdout. The object's largest part always stays. Frames where much was dropped are flagged `islands`, and the result counts what was removed (`islands_removed`). `clean: false` keeps every part.
- **What it does not give: the final soft edge.** SAM's edge sits 2-2.5 px inside a motion-blurred edge, and its soft band is 2-4 px wide whatever the blur: it says how sure SAM is, not how much of a pixel the object covers. Over a tracked surface, `ae_occluder_matte` takes the layer as `seg_layer` and makes the soft edge itself, with the old surface's colour taken out. Elsewhere the layer is a holdout or a garbage matte.
- **Why not After Effects' own tool.** Object Matte in After Effects 2026 and 2027 is Roto Brush renamed. Scripts cannot paint its strokes, start its propagation or freeze it, so an agent cannot use it.

## When to use it

| Shot | What to do |
|---|---|
| Someone passes in front of a surface you replaced (a hand over a screen showing a picture, a person walking past a truck side) | `ae_segment` (with `prompts`, or `from_occluders` once the surface is tracked), then `ae_occluder_matte` with `seg_layer`. It matters most when they stand over the same spot for most of the shot, or share the surface's colour (a dark sleeve over a dark panel): the occluder's own colour difference misses both. |
| A hand or a person crosses a surface you are tracking | `ae_segment`, then `ae_track_multi` with the SEG layer in `holdout_layers`, so the track leaves them out. |
| A holdout or garbage matte for a key, a patch or a grade | The SEG layer as a track matte (`ae_set_track_matte`). |
| A green or blue screen | Key it (`ae_key_greenscreen`, `ae_screen_foreground`). A key gives a real soft edge and motion blur; SAM does not. |
| Fine hair or motion blur over a background nobody has a clean look of | Not in this release: refining the edge over an unknown background is left for later. |

## How the agent uses it

1. **Checks the helper.** `ae_segment_setup` with `action: "status"`. If the helper is not installed, the agent asks you in the chat, with the download size and the folder, and installs it only after you say yes ([Install and consent](#install-and-consent)).
2. **Looks at the shot.** It renders a frame where the object is clearly seen (`ae_snapshot_frame`) and puts a box round each object, in comp px. Clicks refine a box: `object` on the object, `background` on what is not it (a neighbour, a leak).
3. **Runs it.** `ae_segment` with `comp_id`, `prompts` (1 to 8 objects) and `start` / `end` (default: the work area). After Effects renders the frames from a temporary copy of the comp, with the MCP's own matte layers switched off, and `hide_layers` too (an insert over the object, a grade that hides it). SAM then runs in the background, and After Effects is free. A call waits up to `wait_s` (default 45 s); a longer run returns `state: "running"` and a `job_id`, and the agent calls again with it.
4. **Checks the result.** Per object: the first and last time it is present, the stretches that were flagged, and `review_path`, a sheet of the worst frames (up to 6 crops, the matte's 50% edge in magenta and its soft band in cyan; the largest part removed as unsure boxed in yellow). A wrong stretch is fixed by running again with `replace_existing: true`, the same prompts, and a `more` prompt at its worst time: a box, or clicks of either kind. A correction refines the mask SAM already has on that frame, as SAM 2's own correction does, so one `background` click alone cuts a leak off; the run then tracks again from it. With `replace_existing` the object's earlier layer keeps its place, its effects and the layers that use it as a track matte: only its sequence is swapped for the new one.
5. **Uses the layer.** `ae_occluder_matte` with `seg_layer: "<name> SEG <object>"`, or `ae_track_multi` with it in `holdout_layers`.

A run lives in the background until it is written. `cancel: true` with its `job_id` stops it, deletes its partial sequences and writes nothing; a run that had already finished stays unwritten until a call without `cancel`.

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

**Prompts from a track, no clicks.** With `from_occluders: { track, region }` instead of `prompts` (the surface's track and region, as `ae_occluder_matte` takes them, with its `ref_time` and `clean_frames`), the prompts come from `ae_occluder_matte`'s own detection: nothing to draw.
- It reads every `sample_every`-th frame of the range (default 4; at most 64 frames, spread over a longer range) from the frames already rendered for SAM: the surface's clean look, then what differs from it.
- Each object it finds (up to `max_objects`, default 6, the largest first; the rest are listed as `dropped`) gets a box and points on the sampled frame where it shows best, one prompt per appearance.
- After SAM's pass it checks SAM's mattes against the detection. A detected part SAM did not cover becomes another prompt, and SAM runs once more; what is still uncovered after that is reported, not chased.
- The result's `auto` says what was found, prompted (`prompt_times`), left out and added, and gives the prompts as `as_prompts`, ready to rerun by hand with a `more` correction. Besides one layer per object (`<name> SEG occluder 1`, ...) it writes `<name> SEG all`, every object in one matte, for `seg_layer`.
- The detection takes a few seconds of CPU per sampled frame, so expect the first call to return a `job_id`. Switch the new picture over the surface off with `hide_layers`.
- Measured live on HCW's U-Haul Walk plate (189 frames, After Effects 27.0): with no clicks it found the woman, prompted her at 4.83 s, followed her from 0.17 s to 7.83 s, and its coverage check found all 32 detected parts covered. Against a run with prompts drawn by hand, its matte had a mean IoU of 0.994; the worst frame was 0.917, the prompt's own frame.

**Flags**, per object and per stretch of frames:
- `gap`: absent between frames where it is present.
- `jump`: its area changes by more than 35% while it hardly moves (its box's centre less than 10 px).
- `pop_spike`: the outline flickers on one frame, by at least a pixel's width and at more than 3 times the object's usual change from frame to frame.
- `faint`: present, but only just (SAM's presence score between 0 and 2).
- `islands`: parts SAM was unsure of were removed, as much area as a `jump` needs. If one was really part of the object, add an `object` click there with a `more` prompt, or run with `clean: false`.
- `at_frame_edge`: where it touches the frame's edge. This is not a fault.

Both tools are in the search group `tracking_patching`; in the core toolset the agent reaches them through `ae_search_tools` and `ae_invoke_tool`.

## Install and consent

- **A setting only you can switch on.** `segment.allow_install` is off by default, and while it is off `ae_segment_setup` refuses to install, whatever the agent passes (`state: "refused"`, `error: "install_not_allowed"`, with what it would download and how to turn it on). Turn it on with **Allow segmentation install** in the Chroma AE MCP panel's settings (gear) menu, or by hand with `"segment": { "allow_install": true }` in `settings.json`. No MCP tool can change it: the agent can only tell you where it is. The panel's route for it sits behind the same Bearer token as the MCP, so an agent that can run shell commands could reach that route or edit `settings.json`; the chat confirmation (`user_confirmed`) is the guard for that. `status` shows it as `settings.allow_install`. Planning (`status`) and `remove` do not need it. Turn it off again after the install if you want the agent unable to download anything.
- **Nothing is installed until you say yes in the chat.** The agent first tells you what will be downloaded, how much, and where it goes (`status` reports all three, as `install.summary`). Then, with the setting above on, it calls `ae_segment_setup` with `action: "install"` and `user_confirmed: true`. Without that flag nothing is installed: the answer is `user_confirmation_required`, with the same summary to ask you with. Nothing is ever asked in After Effects or in the panel.
- **Refused before anything is downloaded** when the machine is not supported, the drive has too little free space, or (on Windows) the folder's path is too long ([below](#troubleshooting)). `status` says so in advance (`install.can_install: false` and `install.refusal`).
- **What install does**, as a background job with steps and percentages. A call waits up to `wait_s` (45 s by default, at most 60) and otherwise answers `state: "running"` with a `job_id`; the agent calls `install` again with that `job_id` to wait and see the step, and `status` shows it too. Calling `install` while one runs returns that one.
  1. Checks the platform, 8 GB of free space on the drive, on Windows the length of the folder's path ([below](#troubleshooting)), and the GPU (through `nvidia-smi`: name, memory, compute capability, driver).
  2. Downloads uv 0.13.12 (a Python package manager; MIT or Apache-2.0) and checks its SHA-256.
  3. Installs a private CPython 3.12 (a python-build-standalone build) with `--no-registry --no-bin`. Nothing is registered system-wide: no PATH entry, no registry key, no entry for the `py` launcher.
  4. Makes a virtual environment and installs the packages from the lock file for this platform, every one pinned and checked against its hash: torch 2.11.0, transformers, numpy, pillow and what they need.
  5. Downloads the weights of the model `ae_segment` runs (`large`, or the size `segment.model` names) from Hugging Face, at a pinned revision. `models` asks for others.
  6. Runs a self-test on a synthetic 8-frame clip, which must come back with an IoU of 0.9 or more.
  7. Prunes uv's cache and records what it installed (`state.json`).

  When it is done, a helper that was already running starts again on the next `ae_segment` run, so that it sees the new weights. On a finished install, `install` with `models` (for example `["tiny"]`) only fetches the weights it lacks.
- **Cancel.** `action: "cancel"` stops the install: the program it was running is killed with everything it started. What was left is marked partial, and the next install starts clean (keeping the packages in uv's cache and the weights, which are checked again by hash). Closing After Effects or the panel during an install stops it the same way.
- **Measured** on Windows with an RTX 3080 Ti on a fast line: torch downloaded in 52 s and the weights in 10 s. The first start of CUDA afterwards took 31 s.

## SAM 3: text prompts (optional)

`ae_segment` can also run SAM 3 (Meta, `facebook/sam3`, in Hugging Face transformers' own format). Its
difference is the prompt: a short noun phrase ("the hand", "phone screen") instead of a box. It finds every
instance of the phrase in the shot, tracks each one, and gives each a score and the frames it is on. A box
or clicks still work with it (a SAM 3 tracker), and SAM 2.1 stays the fallback for every machine that cannot
run or cannot get SAM 3. Whether SAM 2.1 is removed later is not decided here.

**What a person has to do first, because no tool can:**

1. Make a Hugging Face account (huggingface.co).
2. Open [huggingface.co/facebook/sam3](https://huggingface.co/facebook/sam3) and request access (it asks for
   contact details and agreement to the licence). Meta approves each request by hand; it can take time.
3. Log in on the computer, once, in a terminal: `hf auth login`. Hugging Face's own tool keeps the token.
   This product never asks for it, reads it, prints it or stores it: it only points Hugging Face's library at
   the login file it already made, for the download.
4. Allow the install in the panel's settings menu and agree in the chat, as for SAM 2.1; the agent then runs
   `ae_segment_setup` with `models: ["sam3"]`. About 3.5 GB more, beside SAM 2.1 `large`.

`ae_segment_setup` checks, before it downloads anything and in this order, and refuses with a code:
`hf_login_missing` (no login on this computer), `hf_access_missing` (logged in, no access to the repository
yet), `sam3_revision_unset` (this build does not pin the commit of the weights to download yet: reading it needs
access to the gated repository, which the machine this was written on did not have; a person with access sets
`SAM3_REVISION` in `server/src/segment/manifest.ts` and the same constant in `chroma_segment.py`), then the
size and disk checks. `status` shows the login and the access (never the token), the licence and the weights.
A download is checked against the sizes and SHA-256 hashes Hugging Face lists for that commit.

**Licence.** SAM 3 is under the SAM License: a custom Meta licence, not Apache-2.0 like SAM 2.1. Use,
modification and distribution are allowed under its own terms, with trade-control restrictions
([licence](https://github.com/facebookresearch/sam3/blob/main/LICENSE)). This product never redistributes the
weights; each person downloads them under their own acceptance, and the install's summary names the licence
and the link.

**SAM 3.1 is not used.** `facebook/sam3.1` holds only Meta's own checkpoint format (`sam3.1_multiplex.pt`),
not the transformers format this runtime loads, so it cannot be run through it.

**Which machines.** Meta's README lists a CUDA GPU as a prerequisite. Measured here with randomly initialised
weights (the real ones could not be downloaded), so these numbers say what the code path costs, not how good
the masks are:

| | resolution | model | per frame | GPU memory (peak) |
|---|---|---|---|---|
| RTX 4090, bf16 | 1920 x 1080 | box or clicks, 1 object | about 0.13 s through the helper | 1.3 GB |
| RTX 4090, bf16 | 1920 x 1080 | text, 1 instance | about 0.19 s | 2.1 GB |
| RTX 4090, bf16 | 1920 x 1080 | text, 3 instances | 0.26 s | 2.7 GB |
| RTX 4090, bf16 | 960 x 540 | text, 1 or 3 instances | 0.16 s / 0.24 s | 2.1 GB / 2.7 GB |
| CPU (24 threads), fp32 | 960 x 540 | box, 1 object / text, detector only | 5.7 s / 8.9 s | not applicable |

The weights take 0.9 GB (box and clicks, 466 M parameters) or 1.7 GB (text, 860 M) in bf16, twice that in
fp32. Each tracked instance adds about 3.3 MB of state per frame; above 1500 instance-frames the state is kept
in RAM instead of the GPU. A 12 GB card therefore has room (the text model, 8 instances, a few hundred frames).
The frames are processed one at a time: transformers' SAM 3 API takes one frame per call, so there is no
frame batching to size. The time barely depends on the picture's size, because the model always works at
1008 x 1008.

- **NVIDIA GPU (CUDA):** runs. A GPU too small for the weights is refused with `sam3_gpu_too_small`.
- **CPU:** runs, slowly (the numbers above); it must be asked for (`model: "sam3"`) and the answer carries an
  estimate. It is never chosen by default.
- **Apple GPU (MPS):** not tried (none was available), so it is refused with `sam3_device_unsupported`.

**Which model a run uses.** The call's `model`, else the `segment.model` setting, else SAM 3 when it is
installed and runs on a GPU here, else SAM 2.1 `large`. A text prompt without SAM 3 is refused with
`text_needs_sam3` and what is missing.

**Instances and choosing.** A text prompt keeps every instance the model finds, up to `max_instances` (8). `select`
keeps all, the best n by score, the one nearest a point, the one inside a box, or named ids; a `box` on the
prompt only limits where instances are accepted. With several instances and no `select`, the result is
`needs_choice` and nothing is written, so the agent has to look at the review sheet (every instance outlined and
labelled with its id and score) before a wrong one is taken. Each kept instance becomes its own layer
(`<name> SEG <object> <id>`) or, with `layers: "combined"`, one union layer.

**What is not known yet.** Nothing was run with the real weights. Untested against real output: the loading of
`facebook/sam3` by the processors (`Sam3VideoProcessor`, `Sam3TrackerVideoProcessor`), the tokenizer files in the
snapshot, the quality and scores of detections, whether the tracker's mask grid has the frame-edge fall-off SAM 2.1
has (the edge carry is therefore off by default for SAM 3), the flags' thresholds (calibrated on SAM 2.1; `faint`
is not raised for SAM 3), and the self-test's pass mark. The text model asks Hugging Face for a small kernel
(`kernels-community/cv-utils`) at its first use; the helper runs offline, so it brings its own non-maximum
suppression, and transformers' hole filling and sprinkle removal in new detections' masks stay off. A
`live` script, `qa/segment-sam3-live.mjs`, checks all of this on a machine that has access.

## What it needs

| This machine | torch | Default model | Speed (1280 x 1080) | On disk |
|---|---|---|---|---|
| Windows with an NVIDIA RTX 20xx or newer | 2.11.0, CUDA 12.8 build | `large` | about 6 frames a second through `ae_segment`, model load and writing included (RTX 3080 Ti, one object, HCW's U-Haul Walk; the bare model about 9), 0.85 GB of GPU memory | about 5.9 GB, measured with all three models (torch alone is a 2.6 GB download) |
| Windows with an NVIDIA GTX 9xx or 10xx, or a Volta card | 2.11.0, CUDA 12.6 build (CUDA 12.8 has no kernels for them) | `large` | not measured | about 5.4 GB with `large` (computed from the lock's wheels) |
| Windows without an NVIDIA GPU, or with an older one | 2.11.0, CPU build | `large` | about 8.9 s a frame (an i7-8700K, 20 frames); `tiny` 3.4 s | about 1.6 GB with `large`, a 1.1 GB download (computed from the lock's wheels) |
| Mac with Apple silicon | 2.11.0 from PyPI, on the Apple GPU (MPS) | `large` | not measured yet | about 1.6 GB with `large`, a 1.1 GB download (computed from the lock's wheels) |
| Mac with an Intel processor | not supported | | | |

- **The weights:** `large` 898 MB, `base-plus` 323 MB, `tiny` 156 MB. A run uses one. `status` lists those present.
- **Memory during a run:** about 2.1 GB of RAM. Two objects at once with `large`: 7.3 frames a second and 0.99 GB of GPU memory. Above 3000 frames times objects, the per-frame state is kept in RAM rather than on the GPU.
- **After Effects' part.** The frames are rendered in After Effects first, inside the MCP's queue, before SAM starts: about 2 frames a second on HCW's 1280 x 1080 U-Haul Walk comp in After Effects 27.0 (189 frames in 99 s), so the 540 s a call may hold the queue render about 1000 frames of a light comp. A heavier comp renders slower.
- **Without a GPU** the answer carries `estimate`: the run's time at the measured CPU speed (and, with `from_occluders`, up to twice that if SAM runs a second time), for the agent to tell you before it waits. 300 frames with `large` take about 45 minutes there.

## Privacy

- **SAM runs on this machine.** Frames, mattes and project data are never uploaded. A run cannot reach the network: the helper runs with Hugging Face's offline mode and its telemetry off (`HF_HUB_OFFLINE=1`, `HF_HUB_DISABLE_TELEMETRY=1`).
- **The network is used only to install.** The requests ask for pinned files and carry nothing of your work. The hosts, for a firewall allow-list (https, port 443):
  - **uv:** `github.com`, which redirects the download to GitHub's release-asset hosts (the code follows up to 5 https redirects and checks the file's SHA-256 whatever host serves it; the repo does not name those hosts, so allow what GitHub's release downloads use, `github.com` and `*.githubusercontent.com`).
  - **Python 3.12:** `releases.astral.sh`, where uv 0.13.12 fetches the pinned python-build-standalone release.
  - **Packages:** `pypi.org` (index) and `files.pythonhosted.org` (the wheels, PyPI's file host), and on a machine with an NVIDIA GPU or on Linux CPU (the locks with an `--extra-index-url`) `download.pytorch.org` for torch and torchvision. The Mac and Windows-CPU locks use PyPI only.
  - **Weights:** `huggingface.co`. Hugging Face redirects file downloads to its own CDN hosts, which the repo does not list: if the weights fail behind a firewall that allows only `huggingface.co`, the failure is in `logs/install.log` and the firewall's own log names the host to add.
  - Nothing else: after the install a run is offline.

  The SAM 2.1 weights are Apache-2.0 and ungated: no Hugging Face account or token is needed.
- **Frames.** A run's frames go to `seg/jobs/<job id>/frames/` in the data folder. They are deleted as soon as the helper is done with them, whether the run worked, failed or was cancelled. Frames that a run cut short left behind (After Effects closed or crashed during the run) are deleted once they are an hour old, the next time the helper starts or a run is written.
- **What stays in the data folder.** For each of the last 5 runs, `stats.json` (numbers per frame) and `review.png`, which shows crops of your frames. `logs/worker.log` (rotated at 5 MB) and `logs/install.log` hold the helper's and the install's messages, with file paths that name your projects. Removing the helper deletes all of it.
- **What goes into your project.** The matte sequences in `Chroma/MCP/<project> plates/<name> seg/`, and the SEG layers. They are the project's files, and they stay when the helper is removed.

## Removal

- **`ae_segment_setup` with `action: "remove"`** and `user_confirmed: true`, only when you ask for it, stops the helper and deletes its folder: the Python, the packages, the weights, the run files and the logs. It is refused while a run uses the helper or an install runs (cancel that first). With your own Python set (`segment.python`), it deletes only the managed Python, the packages and uv's cache: the weights in `hf/`, the run files and the logs stay, because your Python uses the same model cache. It deletes only in a folder the install made (marked by a `.chroma-seg` file), only the entries it knows, and never follows a link out of the folder.
- **By hand:** quit After Effects and delete the folder: `%LOCALAPPDATA%\chroma-ae-mcp\seg` on Windows, `~/Library/Application Support/chroma-ae-mcp/seg` on macOS (or the `segment.root` folder). Nothing else was installed: no PATH entry, no registry key, no Python for other programs, no service.
- **Mattes already written into projects stay.** Delete them like any footage. `ae_segment` never deletes a folder a written run left: a run again writes a fresh folder, and the earlier ones stay, because undo, the automatic checkpoint and saved versions of the project may still read them. The result's notes name them, to delete by hand once nothing needs them. With `replace_existing` the earlier footage items that nothing in the project uses any more are removed from the project, not from the disk. Only a run that is cancelled or fails deletes its own partial folder, and only a folder marked as the tool's.

## Settings

In `settings.json` in the data folder, under `segment`. Null is the default for each. After a hand edit, `ae_segment` and `ae_segment_setup` read the file again on their next call. A file that does not parse (a Windows path written with single backslashes, which JSON does not allow) changes nothing: the settings from before the edit stay, the file is not written over, and both tools say what is wrong with it. Write `/` or `\\` in paths.

| Setting | What it does |
|---|---|
| `segment.python` | The absolute path of a Python that has torch, transformers>=5.25,<6, numpy and pillow: a studio's own environment, or a venv you made. It is used instead of the managed one. |
| `segment.root` | The folder for the weights, the run files and the logs (and the managed Python), instead of `<data dir>/seg`: a drive with more room, or a short path on Windows. `ae_segment_setup` installs there and touches nothing outside it. It refuses a folder that already holds files it did not make, a drive's top folder, a network share and the home folder. |
| `segment.model` | `tiny`, `small`, `base-plus`, `large`, or a Hugging Face repo id. The default is `large` on every device: a smaller model is faster with rougher edges, so set one only if you want that trade. A call's `model` wins. `ae_segment_setup` installs the size named here (else `large`) unless asked for others. |
| `segment.allow_install` | `false` by default. While it is false `ae_segment_setup` will not install (`install_not_allowed`). Switched on only by you: the panel's settings menu ("Allow segmentation install") or this file. No MCP tool writes it (an agent with a shell could still reach the panel route or this file: the chat confirmation, `user_confirmed`, is the guard for that). |

```json
"segment": { "python": "D:\\envs\\sam\\Scripts\\python.exe", "root": "D:\\seg", "model": null, "allow_install": false }
```

The Python is never looked up on PATH. After Effects started from the Finder does not see a terminal's PATH, and a stray Python on it would be a guess.

## Use your own Python

For a studio that manages its own Python, or for development:

1. A Python with torch, transformers>=5.25,<6, numpy and pillow. With an NVIDIA GPU, install torch's CUDA build: the managed install uses 2.11.0 with CUDA 12.8 from `https://download.pytorch.org/whl/cu128`, on Python 3.12.
2. Set `segment.python` to its absolute path.
3. Put the weights in the helper's model cache, `hf/` in the helper's folder, with the helper itself. The helper is `tools/segment/chroma_segment.py` in the panel's folder (`<CEP extensions>/london.chroma.aemcp/`, see [INSTALL.md](INSTALL.md#registering-by-hand)). On Windows:
   ```powershell
   $env:HF_HOME = "$env:LOCALAPPDATA\chroma-ae-mcp\seg\hf"
   & <python> -I "<CEP extensions>\london.chroma.aemcp\tools\segment\chroma_segment.py" fetch --model large
   ```
   On macOS, `HF_HOME` is `~/Library/Application Support/chroma-ae-mcp/seg/hf`, with the same `large` model.
4. Check it with the same script: `probe` prints one JSON line (Python, torch, the device, the GPU and its memory, the models present), and `selftest` prints `"ok": true` with an IoU of 0.9 or more.

## Limits

- **The edge.** It sits 2-2.5 px inside a motion-blurred edge, and its soft band is 2-4 px wide whatever the blur. On HCW's Laptop plate, against an independent green-screen key (148 frames of a hand over the screen), the `large` model's edge was 0.73 px from the key's on average, and 2 px at the 95th percentile (the median over the frames). On held-out clips never used for tuning (five with a green-screen key as reference, three judged by eye; SAM 2.1 `large` with the spike helper's defaults, before the island cleanup; [HANDOVER.md](HANDOVER.md)), the mean edge error ran from 0.49 to 2.1 px, the edge sat from 1.8 px inside to 0.5 px outside the key depending on the clip, and these limits showed:
  - **Where the object runs off the top or the bottom of the frame**, the matte stops 2-6 px short of that edge in most frames for four of the seven objects that did (a strip of the plate shows under an arm). Left and right edges are fine.
  - **Fast motion blur** (a hand picking up a tablet): the edge sat 5-7 px inside the blur, with a soft band about 17 px wide.
  - **Holes in dark creases** where a thumb meets the other hand (130-590 px, over 200 frames), and parts dropped where they match what is behind them (a gun barrel in front of a dark coat, 33 frames).
  - **Hair:** flyaway strands 6-20 px out are lost, and the gaps inside curls are filled.
  - **What is not an object:** prompted on a passer-by's shadow, SAM drifted onto a lit patch of the wall and held it for 150 frames with full confidence and no flag. A flag-free result is not proof; look at the review sheet, and `ae_occluder_matte`'s self-check reports a matte that covers what matches the clean surface.
- **Thin gaps.** Background gaps narrower than about 4 px are filled: between fingers, under an arm held close.
- **Neighbours.** Two objects that touch leave a band of 2-5 px between them that is in neither matte.
- **Prompts.** Boxes and clicks with SAM 2.1 or SAM 3; text prompts ("the woman in red") with SAM 3 only, which needs a Hugging Face account approved by Meta and is under Meta's SAM License (see above).
- **Size of a run.** Up to 8 objects and 3000 frames. The render holds the After Effects queue for at most `max_seconds` (540 s) a call. A range that takes longer stops with `render_budget`, which says about how many frames fit in one call.
- **The comp, not the footage.** SAM sees the comp as it renders, so switch off what covers the object (`hide_layers`). The SEG layer has the comp's size and frame rate and must stay as it was added: not moved, scaled, stretched, time-remapped, parented or 3D (`ae_occluder_matte` refuses it otherwise).
- **A saved project.** The mattes are written beside it.
- **A run lives in memory** until the panel restarts. A `job_id` from before a restart is unknown: start the run again.
- **Tested** on Windows with an NVIDIA RTX 3080 Ti: unit tests, and live in After Effects 27.0 on HCW's U-Haul Walk plate (`ae_segment` with prompts and with `from_occluders`, a track with the SEG layer held out, `ae_occluder_matte` with `seg_layer`). Not tried yet: macOS on the Apple GPU, the Windows CPU path beyond a 20-frame run.

## Troubleshooting

- **`segment_runtime_missing`.** The helper is not installed, or `segment.python` points at a file that is not there, or that Python lacks a package. The message says which. Install the helper with `ae_segment_setup` (after you agree), or fix the setting.
- **`segment_worker_failed`, or the helper will not start.** The message names `logs/worker.log` in the helper's folder; its last lines say why.
- **`model_missing`.** That model's weights are not in the helper's cache; the message lists the models that are. With the managed runtime, `ae_segment_setup` with `action: "install"`, `models: ["<model>"]` and `user_confirmed: true` (after you agree to its size) fetches only that model. With your own Python, fetch them as [above](#use-your-own-python). The helper sees new weights on its next run; After Effects need not restart.
- **No NVIDIA GPU.** SAM runs on the CPU, still with `large`: about 8.9 s a frame at 1280 x 1080 on an i7-8700K, so 300 frames take about 45 minutes. The answer's `estimate` says how long the run will take, and the agent tells you before it waits. Do a long shot in parts with `start` and `end`. `model: "tiny"` takes about 3.4 s a frame with rougher edges (26 frames with a local error over 8 px on the Laptop plate, against 4 with `large`): only if you ask for it. The install's GPU build is CUDA, for NVIDIA cards only: AMD and Intel GPUs are not used.
- **An older NVIDIA card.** The CUDA 12.8 build of torch has no kernels for cards before the RTX 20xx (compute capability 7.5), so the install takes the CUDA 12.6 build of the same torch 2.11.0 for GTX 9xx and 10xx and Volta cards (5.0 to 7.0). Older cards, and an NVIDIA driver older than 525, get the CPU build; `status` says which in `install.notes`. Such a machine is still supported: `supported: false` is only for an Intel Mac and Windows on ARM.
- **A Mac with an Intel processor.** Not supported: PyTorch stopped publishing builds for Intel Macs after 2.2, and the helper needs a newer one. Use a Windows PC or a Mac with Apple silicon, or a roto layer of your own as before (`matte_layer`, `holdout_layers`).
- **Windows: the path is too long.** torch's deepest file is 119 characters below the environment's `site-packages` folder, and 148 below uv's cache folder (`cache\archive-v0\<id>\`). With a long user name or a deep `segment.root`, the full path can pass Windows' 260-character limit, so the install refuses before it downloads anything unless long paths are on. Either an administrator turns long paths on (`LongPathsEnabled` set to 1 under `HKLM\SYSTEM\CurrentControlSet\Control\FileSystem`, or the group policy "Enable Win32 long paths"), or you set `segment.root` to a short folder such as `C:\seg`. The install works out the deepest path it would write (the longer of the two) and refuses above 259 characters while long paths are off; `status` shows it as `install.long_paths`.
- **Windows: Smart App Control or an antivirus blocks python.exe.** The private python.exe is not signed, and neither are most of torch's libraries (25 of the 37 DLLs in `torch\lib`, among them `c10.dll` and NVIDIA's cuBLAS); uv.exe is signed. Smart App Control and some antivirus programs block or quarantine unsigned programs they do not know. The install then stops at the self-test, or the helper will not start, and `logs/install.log` or `logs/worker.log` names what was refused. Not seen on a test machine yet (Smart App Control is off on the one it was built on), so the exact message is not known.
  - An antivirus: ask IT for an exclusion for the helper's folder.
  - Smart App Control has no exception for one program. Turning it off is your decision, not the agent's: Windows may not let you turn it back on without a reset. A Python your IT trusts, set as `segment.python`, is the other way, but torch's own DLLs are unsigned there too.
- **Behind a proxy.** The install downloads over HTTPS. Set `HTTPS_PROXY` (and `NO_PROXY` for local addresses) in your user environment before starting After Effects; uv and Hugging Face's downloader read them. A proxy that inspects TLS also needs its root certificate trusted. The install passes `HTTPS_PROXY`, `NO_PROXY`, `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE` and `UV_NATIVE_TLS` on to uv and to the weights' download, but sets none of them itself: for a proxy that inspects TLS, set `UV_NATIVE_TLS=1` (uv then uses the system's certificates). uv itself is downloaded by the MCP's own code, which does not go through a proxy: where only the proxy reaches the internet, that first download fails (`download_failed`). Then install by hand and set `segment.python` ([above](#use-your-own-python)).
- **Out of GPU memory.** Other programs on the GPU (Cinema 4D with Redshift, Blender, a game) can leave SAM too little. `ae_status` with `detail: true` shows the GPU's memory under `resources`. Close them, or segment fewer objects or a shorter range at once. The run then fails with `out_of_memory` ("The GPU ran out of memory (...). Use a smaller model (base-plus, small or tiny), fewer objects or a shorter range."); a smaller model only if you accept its rougher edges.
- **The wrong object, or a leak onto a neighbour.** Add a click labelled `background` on what is not the object, or a `more` prompt at the frame where it goes wrong.
- **A flagged stretch that looks right.** A flag says where to look, not that something is wrong: check the review sheet. `at_frame_edge` is never a fault.
