# AI keying with CorridorKey

`ae_key` keys a green or blue screen plate with CorridorKey 2.0 (Corridor Digital's AI keyer, [github.com/nikopueringer/CorridorKey2.0](https://github.com/nikopueringer/CorridorKey2.0)). It runs on this machine's NVIDIA GPU, in a helper you install with one button in the panel. Nothing is uploaded. This release (0.14.0) adds it; it has been run live on an RTX 5090 and an RTX 4090 ([What has been tested live](#what-has-been-tested-live)).

This page is for the people who use it. The tool's parameters are in [TOOLS.md](TOOLS.md), the shared install and folder machinery in [SEGMENTATION.md](SEGMENTATION.md), and the release in [releases/0.14.0.md](releases/0.14.0.md).

## What it is, and when to use it

CorridorKey is a keyer that keeps what a chroma key loses: hair, motion blur, smoke, glass and other semi-transparent edges, and a screen that is uneven or creased. It also removes the green or blue spill from the subject. `ae_key` runs it on every frame of a range and writes the result into the comp as footage, in one guarded write.

| Shot | Use |
|---|---|
| The key matters: fine hair, motion blur, smoke, glass, an uneven or wrinkled screen, a subject with green in its costume | `ae_key` |
| A quick key, a preview, an even well-lit screen | `ae_key_greenscreen` (After Effects' own Keylight: seconds, no GPU, any machine, a measured check) |
| CorridorKey is not installed, or this computer has no suitable GPU | `ae_key_greenscreen` |
| Something that is not a screen (a hand over a surface, a person against a street) | `ae_segment` (see [SEGMENTATION.md](SEGMENTATION.md)) |

`ae_key` takes the GPU for minutes or longer (no time has been measured yet: [Limits](#limits)), where Keylight takes seconds. Both stay in the project as ordinary layers.

## What it needs

- **Windows x64 or Linux x64.** There is no Mac build: CorridorKey needs an NVIDIA GPU, and the panel does not offer it on a Mac. (The panel runs inside After Effects, which is Windows and macOS only, so in practice this means Windows.)
- **An NVIDIA GPU of compute capability 8.0 or newer (RTX 30-series and later) with 8 GB or more.** CorridorKey's second stage uses bfloat16, which needs Ampere or newer. A GTX or RTX 20-series card is refused, and so is a card with under 8000 MiB (an 8 GB card reports 8192). The install reads this through `nvidia-smi`. CorridorKey's own page says 4 GB; this install asks for 8 because the model files alone take 2.7 GB of the card and the smallest window needs more. It has been run only on 24 GB and 32 GB cards, so **cards from 8 to 24 GB are untested** and may fail with `out_of_memory` on large frames (the install's self-test then fails and says so).
- **Disk and download.** The install keeps its files in the AI models folder, in `ck/`. With no SAM installed, on Windows it downloads about 8.0 GB (torch and CUDA libraries 2.7 GB of that, the model files 5.1 GB) and takes about 9.9 GB; on Linux about 9.2 GB and 12.5 GB. With SAM's CUDA 12.8 runtime already installed, the uv, Python and torch it shares are not downloaded again: about 5.3 GB to download and 5.5 GB on disk, on either platform. The install wants free space of 1.25 times the size it will take (at least 8 GB). These come from the lock files and pins (`ck-manifest.ts`); the torch share is an estimate, and the panel shows the figures for your computer before you install.
- **Windows path length.** As for SAM, the folder's path must leave room for torch's deepest file (119 characters below `site-packages`), or long paths must be on. The panel says so and offers Move.

## Install and consent

Only you can install it. No tool does, and `ae_key` without it answers `corridorkey_missing` with these steps. CorridorKey's licence is not ours to accept for you ([Licences](#licences)).

1. In After Effects, open the Chroma AE MCP panel's settings (gear) menu and open **AI models**. SAM and CorridorKey are two rows under it, with one folder line beneath them. The CorridorKey row is hidden where it cannot run (a Mac, no NVIDIA GPU, a card that is too old or too small, or a hidden fleet instance).
2. Open **CorridorKey**. It says what Install downloads and how much space it takes on this computer, and lists the licences. The **i** beside it says what CorridorKey is, which GPU it needs and where it goes.
3. Tick **I accept CorridorKey's licence and the model licences below**, then press **Install**. The panel records when you accepted, and which licence, in `settings.json` (`segment.corridorkey_license_accepted`; no tool changes it). Without the tick the install is refused (`license_not_accepted`) and nothing is downloaded.
4. The menu shows the progress; you can close it. **Cancel** stops the install: the programs it started are killed, what was left is marked partial, and the next install starts clean for `ck/` only, keeping the weights that check out.

**What the install does.** Steps: checks (platform, GPU, free space, path length), uv and Python (only if SAM has not put them there already), a virtual environment in `ck/venv`, the packages from the hash-pinned lock file (`panel/tools/corridorkey/req-ck-win-cu128.txt` or `req-ck-linux-cu128.txt`; torch 2.11.0 with CUDA 12.8, the same build as SAM's, so uv's cache holds it once and both environments link to it), the code, the model files, a self-test, and a prune of uv's cache.

- **Every download is a fixed commit or revision, checked by size and SHA-256.** The CorridorKey code is the GitHub archive of `nikopueringer/CorridorKey2.0` at commit `485f5e9ab759ead6138cc990776184b59d6ea971`, with MoGe vendored in it. `utils3d` is the archive of `EasternJournalist/utils3d` at commit `83bfa5bda008803f6521ce9547f94023b8afeddd`. The 34 model files are from Hugging Face by commit-pinned URL (CorridorKey's two safetensors, C-RADIOv4-SO400M's code and weights, MoGe-2 ViT-B's `model.pt`) and the RVM checkpoint from Google's bucket. A file that does not match is deleted and the install stops. A file already there with the right hash is kept.
- **No Hugging Face account or token is needed.** Nothing is read from your own Hugging Face cache.
- **The hosts, for a firewall allow-list (https, port 443):** `codeload.github.com` (the two source archives); `huggingface.co` and the CDN hosts it redirects to; `storage.googleapis.com` (RVM); `pypi.org`, `files.pythonhosted.org` and `download.pytorch.org` (packages); and, only when SAM has not installed them, `github.com` (uv) and `releases.astral.sh` (Python). Nothing else.
- **The self-test** runs the helper's own `selftest` on a synthetic 8-frame clip (512 x 288, a green plate with a subject) on the GPU chosen here, and the alpha must overlap the known shape by an IoU of 0.85. A failed self-test does not fail the install: the files are all there and checked, so the panel shows CorridorKey as installed but not usable, with the reason, and `ae_key` says the same (`corridorkey_missing`, with the self-test's message). Press Install again to run only the self-test.
- **The folder.** CorridorKey lives in the same AI models folder as SAM. Choose it, or move it afterwards, as [SEGMENTATION.md](SEGMENTATION.md#move-the-folder) describes. The install is refused while a move runs, and a move is refused while an install or a key job runs.

**Remove.** In the same row, **Remove** deletes `ck/` and CorridorKey's install logs after you confirm. If SAM is installed, uv, Python and the package cache stay, because SAM uses them; if it is not, they go too. It is refused while an `ae_key` job or an install runs. Only a folder the installer made (marked by `.chroma-seg`) is touched. Key layers already written into projects stay: they are ordinary footage (below).

## How the agent uses it

1. **Checks the screen.** It looks at the plate (`ae_snapshot_frame`) and tells you if it is not a green or blue screen shot. For an even, well-lit screen and a quick result it may use `ae_key_greenscreen` instead.
2. **Starts the run.** `ae_key` with `comp_id` and `layer` (the plate), plus `expect` with the project and comp as every write has. A saved project is needed: the results go beside it. It answers at once if CorridorKey is missing (`corridorkey_missing`, with the panel steps, which the agent passes on to you), the folder is being moved, an earlier key of this plate is in the comp (pass `replace_existing`), or the range is over `max_frames`.
3. **Waits.** The job runs in the background and After Effects is free. A call waits up to `wait_s` (default 45, at most 60) and otherwise returns `state: "running"` and a `job_id`; with a card busy it says `waiting_for_gpu` with the place in the line. The agent tells you the run can take minutes before it waits, and calls again with `action: "status"` and that `job_id`. `action: "cancel"` stops it: nothing is written and its frames and output are deleted.
4. **Writes the layers.** The call that sees the run done writes the sequences into the project in one guarded write, with the usual receipt and a read-back in a call of its own, then checks the picture.
5. **Checks the result.** It looks at `review_path`, and at `picture` and `report_to_user`. A wrong key is run again with `replace_existing` and a hint.

A first call:

```json
{
  "comp_id": 12,
  "layer": { "name": "Actor plate" },
  "outputs": "cutout",
  "expect": { "project_path": "D:/jobs/spot/spot.aep", "comp_id": 12 }
}
```

and the call that waits for it:

```json
{
  "action": "status",
  "job_id": "key_mj3k9x_a1b2c3",
  "expect": { "project_path": "D:/jobs/spot/spot.aep", "comp_id": 12 }
}
```

`ae_key` is in the search group `effects` beside `ae_key_greenscreen`; in the core toolset the agent reaches it through `ae_search_tools` and `ae_invoke_tool`.

## Hints

A plain screen needs none (`hint: "none"`, the default). Give CorridorKey a rough idea of where the subject is when the first try keys the wrong thing or misses part of it: a small subject, other people or props in front of the screen. `hint_quality` is how far CorridorKey trusts the hint, 0 to 1:

- **A first-frame hint defaults to 0.95.** Only the first frame is hinted and CorridorKey carries its own matte on from there, so the hint can be rough: a box drawn round the subject is enough, and it still finds the real edge (hair included).
- **A hint on every frame (`hint_frames: "all"`) defaults to 0.75.** It steers every frame, so the key follows its outline: at 0.95 a SAM matte's smooth edge is copied and the hair is lost. Upstream's README gives 0.75 for "rough but useful automated hint".
- **Lower values let the hint go.** At 0.5 a hint no longer keeps other people or props out.

Measured on PRISM on 2026-12-21 (Tears of Steel 04_5h, 1920x1012 EXR, a SAM 3 matte of the actor on every frame): soft hair pixels 3.5% at 0.95, 13.8% at 0.75; the other person and the lamp at alpha 0 at both, and back (0.44, as with no hint) at 0.5.

- **`first_frame`** with `hint_layer`: the alpha of a layer you name, on the first frame (any layer that shows a white shape or a matte, such as a shape layer drawn round the subject). CorridorKey carries it through the shot. The layer is used as it renders, **its own effects included**: a key or colour effect on it changes the hint.
- **`sam`** with `hint_layer`: an `ae_segment` `<name> SEG <object>` layer, whose matte on disk is read on the first frame or, with `hint_frames: "all"`, on every frame (a subject that moves a lot, or is not in the first frame). A layer that `ae_segment` did not make (its folder has no marker), a time-remapped or stretched one, one of another size than the comp, one with no matte on the first frame (when only the first frame is used), or one with no matte on any frame of the run (with `"all"`) is refused. With `"all"` a frame the layer has no picture for gets an empty hint, which is fine; the run only needs a matte on some frame.
- **`mask`**: the plate's own masks, rendered as alpha, with the plate's effects switched off in the temporary copy so that an existing key or colour effect does not change the shape. `mask` picks one by 1-based index or name; the default is all of them. First frame or every frame (`hint_frames`).

A hint that is empty (a first-frame hint with no alpha at all, or a hint folder in which every frame is empty) is refused before the GPU is used, with `bad_input` ("the hint is empty ..."). A folder with some empty frames is fine.

A hint is drawn in comp space. With a hint, a plate whose frames could go in directly is rendered instead if the layer is moved, scaled or rotated in the comp, so that frames and hint line up.

## What goes in, and what comes out

**Input.** The plate's own frames go straight in (hard-linked into the job folder, copied if the plate is on another drive) when the layer shows an EXR, PNG or JPG file sequence from its first frame, at the comp's frame rate, with no time remap or stretch, and every frame of the range is on disk. Otherwise (a movie, a precomp, a retimed layer) the plate is rendered alone, in comp space, from a temporary copy of the comp, as 8-bit frames through the project's colour management; this holds the After Effects queue for up to `max_seconds` (540) a call, so a long range stops with `render_budget` and says about how many frames fit. The result's `input` says which, and why.

In the direct case the keyer sees the source files, not the plate layer's own effects and masks: a note says so, and the keyed layer is a copy of the plate without them. In the render case it sees what the comp shows for that layer. The temporary copy is set to full resolution, so a comp left at Half still renders full-size frames; if the frames still come back another size than the comp, the run is refused (`render_failed`) before the GPU is used.

**Colour.**

| Input | Keyed as | Written as |
|---|---|---|
| EXR sequence, direct | scene-linear | linear half-float EXR, straight alpha, despilled, never clamped |
| PNG or JPG sequence, direct | display-coded (sRGB), read at 8 bits | 16-bit PNG, sRGB-coded, straight alpha, despilled |
| Anything rendered | display-coded (sRGB), 8 bits | 16-bit PNG, sRGB-coded, straight alpha, despilled |

The matte is the same in every case: a 16-bit PNG with white colour and the matte in alpha. Alpha is never colour-managed in After Effects, so it is linear 0 to 1. The EXR's colour profile is not scriptable: if it looks wrong, set the footage's profile to the plate's (Interpret Footage > Color Management); the answer says so.

**Outputs.**

- **`cutout`** (default): a layer `<plate> KEY` above the plate, the keyed subject with straight alpha and the spill removed. The plate is switched off (`plate: "keep"` leaves it on). In the direct case it is a duplicate of the plate with the keyed sequence in place of its picture, so it follows the plate's transform and parent; in the render case it is a plain comp-sized layer.
- **`matte`**: a switched-off layer `<plate> KEY MATTE`, set as the plate's alpha track matte, so the plate keeps its own picture and colour work. A matte the plate already had is replaced (undo the write to get it back).
- **`both`**: both. With the plate off, switching it back on shows the keyed plate instead of the cutout; switch the cutout off then.

`despill` (0 to 1, default 0.5) is how much green or blue is taken out of the subject. A softer or harder edge is a different despill or hint; the cutout is plain footage, so Levels, `ae_matte_check` and the rest work on it.

**Where it goes.** The sequences are in `Chroma/MCP/<project> plates/<plate> key/` beside the project (a run again writes `<plate> key 2`, and so on), in `cutout/` and `matte/`, and are imported into the project folder `Chroma MCP`, with the layers starting exactly on the run's first frame. The range is the plate layer's own in and out points unless `range` is given, and is cut to them. `max_frames` (default 1500, at most 6000) refuses a longer range before anything is rendered. With `replace_existing`, the plate's earlier KEY layers and the footage nothing else uses are removed from the project, not the disk: earlier folders stay, because undo, checkpoints and saved versions may still read them, and the answer names them.

## GPUs and the queue

- **One job to a card.** CorridorKey wants most of a card's memory, so a second job waits its turn, in the order they arrived, also across After Effects windows on the same computer: each running job holds a lock file `gpu-locks/<card uuid>.json` in the data folder, and a lock whose process has gone is taken over. `status` shows `waiting_for_gpu` with how many runs are ahead.
- **Which card.** The fastest free card that qualifies (compute capability 8.0 or newer and 8000 MiB or more: highest capability first, then most memory). `gpu` names one instead, by an `nvidia-smi` UUID or part of its name; a job that asked for a busy card does not hold up the others. A card that is not eligible, or is not found, is refused (`gpu_not_found`, `no_gpu`).
- **Pinned by UUID.** The helper starts with the card's UUID in `CUDA_VISIBLE_DEVICES` and `CUDA_DEVICE_ORDER=PCI_BUS_ID`, so it cannot land on another card because CUDA numbers them differently from `nvidia-smi`. Your own `CUDA_VISIBLE_DEVICES` is not passed on to it: the queue chooses.
- **Memory.** The card is shared with After Effects. The helper does not use upstream's automatic memory estimate (which was too low on a 1920 x 1012 shot: it said 22.5 GB and the run peaked at 28.5 GB, as recorded in the helper's source). It keeps a reserve for other programs (`auto`: 15% of the card, at least 1 GB and at most 4 GB, so a 6 GB card keeps 1 GB and a 24 GB card 3.6 GB; the helper's `--reserve-gb` sets it by hand, and the self-test uses the same default), divides the free memory by an overshoot factor of 1.3, picks the biggest window that fits, and caps torch's own share of the card at (total - reserve) / total, so a miscalculation ends as `out_of_memory` in the helper and not in After Effects. `low_vram: "on"` picks smaller chunks (slower, less memory); `auto` (default) decides from the free memory. The answer carries `vram_peak_gb`, the `profile` used and `device`.

## Picture checks and the review sheet

- **The review sheet** (`review_path`, `review.png` in the job folder): four frames spread over the shot, one row each: the plate, the matte, and the cutout over a checker. Look at the hair, the edge and the spill before relying on the layer. The agent is told to look, or to show you.
- **The picture check** is made from the helper's own per-frame statistics (`stats.json`), not by rendering again. It gives `picture` and `report_to_user` in the same shape as the other picture checks ([releases/0.13.0.md](releases/0.13.0.md#tools-that-say-when-the-picture-is-wrong)):
  - `matte`: not empty and not whole on each frame. A frame with a mean alpha under 0.2% is empty and one over 99.5% is whole (the screen was kept). It warns when more than a quarter of the frames are one or the other (the subject may really leave the shot), and fails at 90% or more.
  - `solid_core`: the subject has a solid core. Warns when the median share of semi-transparent pixels in the kept frames is over 35% of the subject, fails over 60%: the key found no definite subject. Try a hint, or check the screen is evenly lit.
  - `flicker`: the matte's change from frame to frame, against its own size. Warns at a median above 12% of its size, or when single frames change at more than four times the median (a pop); fails above 25%.

  A `pass` means the numbers were inside the limits, not that it looks right. A `warn` stays `ok: true`. A `fail`, or a check that could not be made (`not_verified`), leaves the layers in the project and answers `ok: false` with `code: picture_check_failed` and `outcome: applied`, as in 0.13.0: fix the key (a hint, a different despill, `ae_key_greenscreen`) or take your word, and do not run the write again. The limits are named constants in `key-ai.ts`, first values, not tuned on real footage. When no statistics are available, `picture` is `null` and the answer says the matte was not checked by number.

## Licences

Each person installs CorridorKey themselves, from Corridor Digital's own sources, and accepts the licences in the panel. chroma-ae-mcp ships none of CorridorKey, its models or its code, and does not repackage them. The panel and the answers use the texts and links below (`CK_LICENSES` in `server/src/segment/ck-manifest.ts`); the linked licence texts govern.

- **CorridorKey: Corridor Key Licence 2.0** ([text at the installed commit](https://github.com/nikopueringer/CorridorKey2.0/blob/485f5e9ab759ead6138cc990776184b59d6ea971/LICENSE)). It is CC BY-NC-SA 4.0 with extra terms. You may use it for any lawful purpose, including commercial projects, and the images you make with it are yours. No repackaging, reselling or sublicensing it, and no paid API or inference service built on it. Companies (with their group) over US $20 million revenue in their last fiscal year need a paid CorridorKey seat for each person who uses it (corridorkey.com). Changed versions you release must be free and under the same licence. Clause 2d: a commercial software package or inference service that wants to incorporate CorridorKey needs a separate written agreement with Corridor Digital. That is why this product does not bundle it and why the install is each person's own, with their own acceptance.
- **C-RADIOv4-SO400M: NVIDIA Open Model License** ([text](https://developer.download.nvidia.com/licenses/nvidia-open-model-license-agreement-june-2024.pdf)). NVIDIA's model that CorridorKey reads images with ([huggingface.co/nvidia/C-RADIOv4-SO400M](https://huggingface.co/nvidia/C-RADIOv4-SO400M)). The licence allows commercial use of the model and of what it outputs, under its own terms.
- **MoGe-2 ViT-B: MIT at the version installed; CC BY-NC-SA 4.0 since 2026-12-11.** Depth and normals from a single image. The copy installed is [`Ruicheng/moge-2-vitb-normal`](https://huggingface.co/Ruicheng/moge-2-vitb-normal/blob/ca5f0e07ff01d3e5a364c1d954ed12ee1814b368/README.md) at the pinned revision `ca5f0e07ff01d3e5a364c1d954ed12ee1814b368`, whose card says MIT, and CorridorKey's own notices still say MIT. On 2026-12-11 Microsoft moved these weights to [`microsoft/moge-2-vitb-normal`](https://huggingface.co/microsoft/moge-2-vitb-normal) under CC BY-NC-SA 4.0, which is non-commercial. Which terms apply to the copy you hold is for you to decide, with the licence texts: check before you use CorridorKey on commercial work.
- **RVM small (Google DeepMind): CC BY 4.0** ([representations4d](https://github.com/google-deepmind/representations4d)). The video-matting checkpoint CorridorKey starts from. Its weights are CC BY 4.0 and its code Apache 2.0: use it freely, and credit Google DeepMind.

This is a summary for orientation, not legal advice.

## Security

`scripts/audit-python-pins.mjs` checks every package pinned in the hash-locked Python environments against OSV ([osv.dev](https://osv.dev)). Run it when a lock is regenerated and now and then between releases: a lock never moves by itself, so a new advisory is only seen there. It sends only package names and versions. Its findings, as it reported them when 0.14.0 was prepared (2026-12-20). **Accepted for 0.14.0** (Jay, 2026-12-21): CorridorKey ships with transformers 4.57.6 and these advisories, for the reasons under "How CorridorKey runs limits the exposure" below, and moves to transformers 5 when CorridorKey supports it.

**CorridorKey's environment must use transformers 4.57.6 and numpy 1.26.4.** 4.57.6 is the last transformers 4.x; CorridorKey's C-RADIO code needs transformers below 5, and the lock's inputs say `transformers>=4.57,<5` and `numpy>=1.26,<2`. SAM's environment is separate and uses transformers 5.25.0, so these do not apply to it. OSV lists advisories for transformers 4.57.6 that are fixed only in 5.x, or not at all:

| Advisory | Fixed in | What |
|---|---|---|
| GHSA-29pf-2h5f-8g72 / CVE-2026-4372 | 5.3.0 | Remote code execution (OSV: high) |
| GHSA-69w3-r845-3855 / CVE-2026-1839 | 5.0.0 | Arbitrary code execution in the `Trainer` class (moderate) |
| GHSA-fgcw-684q-jj6r / CVE-2026-5241 | 5.5.0 | Code execution while loading LightGlue models (high) |
| GHSA-xrqw-3rrv-vx5w / CVE-2026-9856 | 5.10.0 | `save_pretrained` path traversal: arbitrary file writes (high) |
| GHSA-x9r9-c232-4q39 / CVE-2026-80047 | no fix yet | Custom generation code downloaded before trust consent (high) |
| PYSEC-2025-217 / CVE-2025-14929 | no fix yet | X-CLIP checkpoint conversion, deserialisation of untrusted data |

(OSV lists some of these twice, under `PYSEC` ids with the same CVE.) **Both environments** (CorridorKey's and SAM's) have setuptools 81.0.0, with GHSA-h35f-9h28-mq5c / CVE-2026-59890 (fixed in 83.0.0, moderate) and GHSA-xmj3-9gf7-h52w (fixed in 84.1.0, low), and torch 2.11.0 with GHSA-rrmf-rvhw-rf47 / CVE-2025-3000 (`torch.jit.script` memory corruption, fixed in 2.13.0, low). torch 2.11.0 requires setuptools below 82, so setuptools cannot be raised alone. Both setuptools advisories concern building from source: our installs take wheels only (`--no-build`), so nothing is built.

**How CorridorKey runs limits the exposure.** Each of those transformers advisories needs a code path that a key run does not take, or input a run does not have:
- **Offline.** The helper's environment sets `HF_HUB_OFFLINE=1` and `TRANSFORMERS_OFFLINE=1` (`ck-run.ts`, and again by the helper itself at start), `HF_HOME` inside `ck/`, and `PYTHONNOUSERSITE=1`; it starts as `python -I`, with the venv's own Python by absolute path, never PATH. Nothing is fetched from the network at run time by transformers or the Hugging Face hub.
- **Only pinned, hash-checked files.** The weights and C-RADIO's code files are the ones the install downloaded and checked by SHA-256 at a fixed commit; a run reads them from `ck/models`. It loads nothing else.
- **No `Trainer`, no pushing, no saving.** `chroma_key.py` does not train, push to the hub, call `save_pretrained`, convert checkpoints or load LightGlue or X-CLIP models.

What this does not show: CorridorKey's own code and the vendored MoGe (the pinned archive, not in this repository) were not audited here for other network or file calls, and offline mode covers transformers and the hub, not every library. The vulnerable code remains installed. Fixing them needs CorridorKey to run on transformers 5, which needs its C-RADIO code validated there; until upstream does that, the pin stays. Re-run the audit when a lock changes, and tell us if it finds something new.

## Limits

- **Windows and Linux with NVIDIA only.** Not a Mac, not AMD or Intel GPUs, not a GPU older than the RTX 30-series. For those, `ae_key_greenscreen`.
- **Speed.** Not measured: the tool's own description tells the agent to expect minutes for a hundred frames and up to an hour for a long run, which is a guess, not a measurement. Tell the user before waiting.
- **Memory.** A large frame wants a large card ([GPUs and the queue](#gpus-and-the-queue)). Close other GPU work, or use `low_vram: "on"`, a shorter range or a smaller comp.
- **A saved project.** The sequences are written beside it. `ae_key` needs `expect.project_path`.
- **One run, not a refinement.** Fixing a wrong stretch is a new run (`replace_existing`, with a hint), not an edit of one frame.
- **A job lives in memory** until the panel restarts. A `job_id` from before a restart is `unknown_job`: start it again. A run in progress when After Effects or the panel closes is stopped (the helper's process is killed at once), and writes nothing.
- **Folders can move only while no key or install runs.** Moving the AI models folder waits for or refuses a running job (`folder_moving` for a job that would start meanwhile).
- **The plate's own effects and masks** are not in what a directly linked plate gives the keyer (a note says so).
- **The queue covers key jobs only.** `ae_segment` does not go through it, so a key job and a SAM run can share one card; if they do not fit, one fails with `out_of_memory`.

## Removal

Panel, settings (gear) menu, **AI models**, **CorridorKey**, **Remove** (see [Install and consent](#install-and-consent)). By hand: quit After Effects and delete the folder `ck/` inside the AI models folder (and `logs/ck-*.log`); the rest of the folder is SAM's and the shared runtime. Written key sequences stay in the projects like any footage; delete `<project> plates/<plate> key*` folders by hand once nothing needs them.

## Troubleshooting

Codes `ae_key` answers with (the `error` field), and what to do:

- **`corridorkey_missing`.** CorridorKey is not installed in the AI models folder, its install did not finish, or its self-test failed or has not run. The message says which, with `panel_steps`. Tell the person; the agent never installs it. Meanwhile `ae_key_greenscreen`.
- **`folder_moving`.** The person is moving the AI models folder. Wait.
- **`bad_args`.** The plate has no video or picture source, a layer named is locked, a KEY layer is in the comp that `ae_key` did not make (rename it or key another plate), earlier KEY layers are there (pass `replace_existing`), a hint is wrong for what it is (the message names the layer and why), or the range holds no frames of the plate.
- **`too_many_frames`.** The range is over `max_frames`. Narrow `range`, or raise it (at most 6000).
- **`render_budget` / `render_failed`.** The plate is rendered in After Effects first (a movie, a precomp, a retimed layer), and the render stops after `max_seconds`. Narrow the range to the frames it names, or hand the keyer an EXR, PNG or JPG sequence so no render is needed.
- **`cuda_missing`, `gpu_too_old`.** No usable NVIDIA GPU, or one older than compute capability 8.0. `no_gpu` and `gpu_not_found` are the queue's: no eligible card, or the card `gpu` named is not one.
- **`out_of_memory`.** The GPU ran out of memory. Close other GPU work (a second After Effects render, another AI job), run again with `low_vram: "on"`, a shorter range or a smaller comp. A card under 24 GB is untested and may be too small for large frames (the weights alone are 2.7 GB; a 1920x1012 key of 76 frames peaked at 16.7 GB on a 24 GB card and 22.2 GB on a 32 GB one, as the helper sizes its windows to the free memory). Nothing was written.
- **`weights_missing`, `import_failed`.** The install is damaged (a file or the code missing, a package that does not import). Press Install again in the panel, which checks and repairs; or Remove and install.
- **`bad_input`.** The helper could not read the frames (a damaged EXR or PNG, an odd size).
- **`failed`, `cancelled`, `unknown_job`, `guard`, `write_failed`.** `failed` carries the end of the helper's output and names the full log, `logs/ck-<job>.log` in the AI models folder, by its path in the message (rotated at 3 MB). `cancelled`: nothing was written. `unknown_job`: the run is not in memory (the panel restarted). `guard`: the run belongs to another project: open it, or start again. `write_failed`: the key finished but its layers were not written; call again with the `job_id` to write them (a write that may have applied is found again and not repeated).
- **`picture_check_failed`.** The key is in the comp but its statistics did not pass ([Picture checks](#picture-checks-and-the-review-sheet)). It is not an error to retry.
- **A key that took the wrong thing, or missed some.** Look at the review sheet, then run again with `replace_existing` and a hint (`first_frame`, `sam` from an `ae_segment` layer, or `mask`).
- **The wrong colours from an EXR.** Set the footage's colour profile to the plate's.
- **A second job sits at `waiting_for_gpu`.** Another job (here or in another After Effects) holds the only card. It is served in order. `cancel` it if it is no longer wanted.
- **Windows: Smart App Control or an antivirus blocks python.exe.** As for SAM ([SEGMENTATION.md](SEGMENTATION.md#troubleshooting)): the private Python and torch's DLLs are unsigned. The install stops at the self-test, or the helper will not start, and `logs/ck-install.log` or `logs/ck-<job>.log` names what was refused.

## What has been tested live

On PRISM on 2026-12-21 (Windows 11, After Effects 26.3, an RTX 5090 32 GB and an RTX 4090 24 GB): the install from the panel (2 min 8 s with SAM there, self-test IoU 0.992), keys of a real 1920x1012 EXR green screen plate (Tears of Steel 04_5h) and of the same shot as an H.264 movie, every hint, two cards at once with a third job waiting, a cancel in the middle of a key, and the AI models folder moved to another drive, renamed there and moved back with CorridorKey in it. The EXR cut-out lines up with the plate to the pixel, keeps the plate's colour within 0.6% in its solid core and stays scene-linear; the rendered movie's within 0.2% as After Effects shows it. A 26-frame key took 44 s on the 5090 (12.35 GB peak); 76 frames took 134 s on the 5090 (22.2 GB) and 139 s on the 4090 (16.7 GB), both at once. The numbers per check are in [releases/0.14.0.md](releases/0.14.0.md#tested).

**Not tested:** cards under 24 GB (offered from 8 GB, untested); removing CorridorKey from the panel; a second real After Effects sharing the folder (only the record it would write); how well the keys and the picture check's limits (first values) do on footage other than this plate and the smoke test's synthetic one. The 28.5 GB figure above and the sizes for a machine without SAM are the developer's own measurements and the lock files' sums; they have not been repeated here. Not tried: macOS (not offered), Linux with After Effects (none), AMD and Intel GPUs (not supported).
