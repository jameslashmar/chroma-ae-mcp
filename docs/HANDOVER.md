# Handover: 0.4 waves 4 and 5, 2026-11-03 to 2026-11-05

## Custom effects (pseudo effects), 2026-12-04 (`feat/pseudo-effects`)

- New: `ae_rig_effect` (`build`, `convert`, `read`; members `ae_rig_effect_build`, `_convert`, `_read`) and the `ae-rig-effects` skill. The server writes a .ffx preset worked out from Adobe's own presets and the host applies it; convert turns a layer's loose Expression Controls into one effect and rewrites the expressions that read them.
- Live, 2026-12-04, AE 26.3 on Windows (PRISM), a throwaway project, comp 1920x1080, code before the fixes below:
  - Build: AE accepted the .ffx; one effect "LiveTest Rig", 12 of 12 params found by match name at the planned indexes (a flat list: a group's start and end take one index each, a label is a start and an end), nested groups and a label fine, selection restored, no stray solid, no `moved_last`. Slider, angle, checkbox, colour and popup values correct. `save_as` wrote the project-scope .ffx.
  - Re-apply by `saved` onto a 400x300 solid: `from_saved`, same match name, 12 of 12.
  - `read` with detail and `list_saved`: correct params and stored spec.
  - Convert of 7 loose controls on a null (a keyed and eased slider, a slider with its own expression, angle, checkbox, colour, point, and a Dropdown Menu Control whose items were set with `setPropertyParameters`; AE renames such a dropdown "Dropdown Menu Control" and gives it a `Pseudo/@@` match name, and it kept value 2). Dry run exact: 7 controls, 6 expressions to rewrite, 1 unresolved computed name. Real run: converted 7, keys copied 3 (ease influence 33.3 kept), expressions moved 1, rewritten 6 (`.param(1)`, `("Slider")`, `("Checkbox")`, `("Color")` on a shape fill, Source Text, and `effect("Anchor")("Point")` on the same layer), removed 7; the only mismatch was the expected stale reference for the computed name. A frame at 2 s is byte-identical before and after.
  - Not tested: Ctrl+Z (it cannot be pressed through CEP); by hand, pending.
- Found in that run and fixed after it, to be re-verified live:
  - A point control's default is a percent of the **comp's** size, not the layer's: [25, 75] read [480, 810] on a 100x100 null and on a 400x300 solid in a 1920x1080 comp. The encoding is unchanged; the read-back and convert's defaults use the comp's size, and the schema, skill and code comments say "% of the comp".
  - AE ignores a layer control's "this layer" default in a preset (it read None on both builds). The host now points each `default_self` layer control at the target layer right after `applyPreset`, in the same undo group, for spec builds and saved re-applies. The preset bytes are unchanged.
  - `read` on an applied effect counted 20 controls and listed the groups and the label as controls. It now counts only controls with a value and gives sections as build does (null 2, Shape 4, Look 6), from the stored spec when this server built the effect, otherwise from AE's no-value parameters (a named one opens a group, an unnamed one closes it, one opened and closed at once is a label).
- Live again the same day on the fixed code, on a production rig in a real project: 33 Expression Controls on one null, read by 306 expressions (1,808 expressions in the comp). Dry run, then convert into one effect in 8 sections: converted 33, rewritten 306, removed 33. The one reference left was a helper that builds the control's name from a variable (`effect(n)(1)`), reported as unresolved and fixed by hand. Afterwards all 1,808 expressions evaluate with no error, none names an old control, and a frame mid-animation is byte-identical before and after. `read` of the new effect gives 33 controls in the same 8 sections (the stored-spec path; the AE-list path is covered by tests built on the first run's 20-parameter list).
- The effect travels with the project: the saved test .aep holds an `EfdG` list with one `EfDf` per custom effect, each carrying the full `sspc` definition (name, every parameter). So another machine, aerender or a farm needs neither the .ffx nor an install. An aerender render to confirm it stalled on PRISM as aerender does there (CEP extensions loading, no CPU after the first seconds) and was stopped.
- Still to re-verify live, in the throwaway project: the point default as a percent of the comp, the "this layer" default on a build and on a saved re-apply, and Ctrl+Z by hand. The plan's section R and a draft `--notes` file are in the project's Dropbox `_work/live-check-pseudo-effects/`.
- 2026-12-07, after the rebase on main (zod 4, vitest 4, `Chroma/MCP`, Cryptomatte):
  - Saved effects (`save_as`, project scope) go to `Chroma/MCP/<name> effects/`, named like the captions and plates folders there. The old `<name> chroma effects/` beside the .aep is still listed, read and applied (`old_folder: true`), never written to, and its names stay taken.
  - One .ffx container writer, `server/src/tools/ext/ffx-writer.ts` (chunks, LIST, the match-name field, beso, the effect path and its sentinel, the RIFX/FaFX wrapper), for custom effects and Cryptomatte. Each keeps its own head bytes and its own instance-name padding. `server/test/ffx-golden.test.ts` pins both outputs as SHA-256 hashes; the hashes were recorded before the move and did not change.
- Evidence: no `qa/evidence` report yet. The code is `e082f26` (`2f53433` before the rebase on main), plus the two slices above; the full smoke needs After Effects to itself. After the re-verification, run `qa/live-evidence.mjs --notes` on the commit, with manual checks naming `ae_rig_effect`, `ae_rig_effect_build`, `ae_rig_effect_convert` and `ae_rig_effect_read` (the family entry counts as a new tool for `scripts/check-live-evidence.mjs`).

## ML segmentation: SAM 2.1 run on this machine, 2026-12-02 (`feat/segmentation`, PR #40)

- **Why.** Emre's decision: what passes in front of a tracked surface must get a clean matte from the MCP itself, from a SAM-class model.
  - `ae_occluder_matte`'s colour difference misses someone who stands over the same spot in most frames (it needed `clean_frames`), and an occluder of the surface's own colour.
  - Over a screen showing a picture, a hand still needed the user's roto (2026-11-28).
  - After Effects' Object Matte (AE 2026 and 2027) is Roto Brush renamed, and scripts cannot drive it.
- **What it reverses.** The ground rule "No outside tools such as SAM, OpenCV or Python" (the AE control handover, 2026-10-29, below) and "ML segmentation is out of scope" (`screenrep.ts:35`).
  - The helper is a consent-gated exception, like Photoshop (`ae_photoshop_fill`) and ElevenLabs (`ae_transcribe`): installed only after the user's yes in the chat, run on this machine, nothing uploaded.
  - `docs/BUILDERS.md` (the rule after Media Encoder's) and `docs/SAFETY.md` (Outside programs) say so now. The user's guide is `docs/SEGMENTATION.md`.
- **The model.** SAM 2.1 through Hugging Face transformers 5.25 (`Sam2VideoModel`). Weights `facebook/sam2.1-hiera-tiny`, `-base-plus` and `-large`, Apache-2.0, ungated. SAM 3 and 3.1 are gated on Hugging Face under Meta's SAM License: not in this release. Their text prompts may come later, with the user's own token.
- **The spike** (Windows, RTX 3080 Ti, i7-8700K; a scratch helper and venv, not committed).
  - **Accuracy.** HCW's Laptop plate, 148 frames of a hand over the screen, against an independent green-screen key. Edge error mean, edge error p95 (the median over frames), frames with a local error over 8 px: large 0.73 px, 2.0 px, 4; base-plus 0.91 px, 2.2 px, 13; tiny 0.86 px, 2.2 px, 26. The large model's edge sat 0.6 px inside the key's when cut at p > 0.5. Cut at p > 0.2 it sat 0.14 px inside: that came from a tuning clip, to be checked on held-out ones (the matte's alpha is now a smoothstep from p = 0.05 to 0.35, centred on 0.2).
  - **Over time.** No dropouts, no leaks onto the background. Entries and exits on the exact frame: the U-Haul woman's sleeve from frame 4, the Laptop arm gone from frame 185. Two objects at once.
  - **Limits.** The edge sits 2-2.5 px inside a motion-blurred edge. Background gaps under about 4 px are filled. The soft band (0.05 < p < 0.95) is 2-4 px wide whatever the blur: confidence, not coverage. Touching objects leave a 2-5 px band between them.
  - **Speed** at 1280 x 1080, bf16, end to end, one object on the Laptop and U-Haul plates: large 8.7-9.5 frames a second with 0.85 GB of GPU memory at most; base-plus 11.4-12.1 (0.58 GB); tiny 14.6-14.8 (0.50 GB). Two objects with large: 7.3 (0.99 GB). Large in fp32: 3.8 (1.56 GB). About 2.1 GB of RAM. On the CPU (fp32, 20 frames): tiny 3.4 s a frame, large 8.9 s.
  - **Found on the way, kept in the helper.**
    - `init_video_session(video=...)` preprocesses the whole clip on the GPU (6.28 GB peak), so frames come from a lazy store read ahead on a thread pool.
    - The 1024 x 1024 `high_res_masks` kept per frame are dropped once the frame is out (1.72 to 0.95 GB with two objects).
    - The model must run on each prompted frame right after its inputs are added: adding the next object's first silently dropped the earlier ones.
    - Propagation goes forward from the earliest prompted frame to the end, then backward from it to frame 0.
  - **Install, on Windows with CUDA.** torch is a 2.6 GB download (52 s), the venv 4.46 GiB (hard-linked with uv's cache), the large weights 898 MB (10 s); about 5.9 GB in all with the three models. The first CUDA start took 31 s cold.
- **The design.** SAM decides which pixels are the object: identity, holes, occlusion, entry and exit. `ae_occluder_matte`'s `edgeMatte` makes the soft edge and unmixes the colour against the surface's clean look, as before. Elsewhere a SEG layer is a holdout or a garbage matte.
  - **Helper,** `panel/tools/segment/chroma_segment.py` (`probe`, `fetch`, `selftest`, `serve`, `run`): a resident worker on JSON lines, one job at a time, the last model kept loaded, offline.
  - **Server,** `server/src/segment/` (`paths.ts`, `worker.ts`, `jobs.ts`): the Python from `segment.python`, else the managed venv, never PATH; `python -I`; a ping within 120 s on start; one restart after a crash; stderr to `logs/worker.log`, rotated at 5 MB.
  - **`ae_segment`** (`tools/ext/segment.ts`, `panel/host/ext/segment.jsx`): the range rendered inside one queue lease from a temporary copy (`compPlateRun` in patchfit.ts), the helper run outside it as a background job, and the SEG layers written in one guarded write by the call that finds the job done.
    - **Model.** SAM 2.1 `large` on every device unless the call or `segment.model` names another (the helper's per-device default is not used). Without a supported GPU the answer carries `estimate` (8.9 s a frame for large, 3.4 for tiny, measured on the i7-8700K), counting the corrections' first pass and, with `from_occluders`, a possible second pass (`up_to_seconds`).
    - **Corrections** (`more`) refine the mask the track already has on their frame, as SAM 2's predictor does with a click on a tracked frame (`how: "refined"`; `"memory"` on a transformers without that step): a first pass tracks up to the farthest correction, then the run tracks again from them. A correction may be background clicks alone.
    - **Cleaning** (`clean`, default true): a part of the matte is kept only when some pixel of it reaches p 0.8 (the HCW tuning plates' unsure background peaked at 0.23-0.64, real parts at 0.97-1.0); the largest part always stays. Frames that lost as much as a `jump` needs are flagged `islands`, and `islands_removed` counts the run's.
    - **Writes.** The SEG layer starts exactly on the run's first frame (7/24 rounded to 0.2917 s had shown every matte a frame late). The write is all or nothing: a throw removes what it added and gives changed layers their sequence back, so the job can be written again. With `replace_existing` an object's earlier layer gets the new sequence in place (`replaceSource`: its effects and track-matte users kept); only layers showing a sequence whose run folder has the tool's marker count as the run's, and a user's layer with a name a new layer would take is refused. Earlier run folders are never deleted (undo, the checkpoint and saved projects may read them); the notes list them. A cancel never writes: a run that finished before it stays unwritten until a call without cancel.
  - **`ae_occluder_matte` `seg_layer`** (`occluder-seg.ts`): the sequence's alpha read from its PNGs, no render; the inside taken from it, no peel, the clean look without it, and a self-check against the colour difference. `edgeMatte` takes options for a sure outline (`featherWeak: false`, `clearUnexplained`). `edge_out_px` is new.
  - **`ae_segment_setup`** (`tools/ext/segment-setup.ts` over `segment/install.ts` and `manifest.ts`): status, install (consent-gated: uv 0.13.12 by SHA-256, CPython 3.12 with `--no-registry --no-bin`, per-platform lock files with `--require-hashes`, weights at a pinned revision, a self-test), cancel, remove.
    - `install` without `user_confirmed: true` installs nothing and answers `user_confirmation_required` with the plan's summary (size, folder, removal) to ask the user with, in the chat. A plan that cannot run (unsupported, disk space, Windows long paths, a folder with someone's files) is refused before any download. The install is a background job continued with `job_id` and `wait_s`, like `ae_segment`; `install` while one runs returns it.
    - `remove` also needs `user_confirmed: true`. It is refused while an `ae_segment` run uses the helper or an install runs, stops the helper first, and with `segment.python` set removes only the managed parts (the weights stay: that Python uses the same cache).
    - The worker and the installer take the venv's Python and the helper's folders and variables from `paths.ts` (they were written twice). The helper gets `HF_HUB_CACHE` inside the root, and the panel's `HUGGINGFACE_HUB_CACHE` and the like are dropped.
    - A running install is killed at the panel's shutdown (`onSegmentShutdown` in worker.ts: the process exit and the panel's `stop()`): on Windows uv and Python outlive Node. A finished install makes running helpers start again, so that their probe sees the new weights; the worker also restarts an idle helper by itself once the model cache changed.
    - In the `tracking_patching` group beside `ae_segment` (the group now has 29 tools, 17 entries in the search). Annotated side effects and open world (it downloads; `remove` deletes, so it stays destructive).
    - An install fetches the model `ae_segment` runs: the `segment.model` setting's size, else `large` on every device. The setup branch had kept the design's per-device default (large on CUDA, base-plus on MPS, tiny on the CPU), which left a default install on a Mac or a CPU at `model_missing`. `ae_segment`'s description and its broken-runtime message point at `ae_segment_setup` as well as the setting.
  - **`from_occluders`** (`tools/ext/segment-auto.ts`, `occluder-prompts.ts`): the prompts from the occluder's own detection, no clicks. In the background job, on every `sample_every`-th frame already rendered for SAM (default 4, at most 64): the clean look, then `scoreFrame` and `occluderMatte` as `ae_occluder_matte` detects without `seg_layer`; per object (up to `max_objects`, default 6) a box and points on the sampled frame where it shows best, one prompt per appearance. After SAM's pass, `coverageCheck` compares its mattes (alpha 0.5) with the detection and adds prompts where SAM missed a detected part, for one more pass; no third. Then '<name> SEG all', the per-pixel maximum of the objects' mattes, for `seg_layer`. The result's `auto` gives what was found, dropped, added and `as_prompts`.
- **Measured for the docs** (2026-12-02, on the spike's install).
  - The private python.exe (python-build-standalone 3.12.16) is not signed. Neither are 25 of the 37 DLLs in `torch\lib`, `c10.dll` and cuBLAS among them. uv.exe 0.13.12 is signed (OpenAI OpCo, LLC).
  - The longest path is 119 characters below `site-packages` (torch 2.11.0+cu128's headers), and 148 below uv's cache folder (`archive-v0\<16-character id>\` adds 29). The design's "about 162" was not reproduced. The installer's check uses the measured numbers: the deeper of `len(site-packages) + 1 + 119` and `len(cache) + 29 + 119`, refused over 259 with long paths off (`longPathNeed` in install.ts).
  - This PC has Smart App Control off and long paths on, so neither refusal was seen.
- **Checked.**
  - Unit tests: 7,210 in all (217 files), the build and the ExtendScript lint. The installer and `ae_segment_setup` run against fake programs (`test/support/fake-seg-machine.ts`): no network.
  - The smoke step (`qa/smoke-mcp.mjs --only segment`: Fractal Noise and a moving ellipse, the SEG alpha at IoU 0.9 or more on 5 frames of each of two runs) is written. Its `replace_existing` checks were brought to the clean branch's behaviour (the same layer reused, the first folder kept); it has not run live since.
  - **Live**, in After Effects 27.0 on HCW's U-Haul Walk (189 frames, 1280 x 1080, RTX 3080 Ti; measured by the lead):
    - `ae_segment`: AE rendered about 2 frames a second (189 in 99 s), SAM `large` about 6 frames a second end to end (model load and writing included).
    - The truck side tracked with the SEG layer as `holdout_layers`: 189 of 189 frames solved, expected error 0.14 px mean, 0.31 px worst.
    - `ae_occluder_matte` with `seg_layer`: cleaner than the old detection on crops at frames 74, 100, 112, 140 and 151: no flecks over her head, the ear whole, no specks on the shoulder.
    - `from_occluders` with no clicks: found the woman, prompted her at 4.83 s, present from 0.17 to 7.83 s, coverage 32 of 32 detected parts, no second pass. Against the run with prompts drawn by hand: mean IoU 0.994, worst 0.917 on the prompt's own frame (f116).
- **Open.**
  - **`edge_out_px`** with `seg_layer` was tuned on the Laptop plate against its key (150 frames): 4, 6 and 8 gave the same error at the hand's edge (mean 0.105 px, p95 0.26) and the wider ones more faint halo (1.4k, 20k and 45k px of alpha 0.1 or more over the key's, 4+ px out); U-Haul looked the same at 4, 6 and 8. So it stays 4.
  - **The held-out evaluation** (eight clips never used for tuning: HCW mmtest_close and embassy; Mixkit and Pexels plates of a TV, a tablet, a phone swipe, a painter's leaf, a bakery box and a shadow; five with a green-screen key as reference). It is a baseline: SAM 2.1 `large` with the spike helper's defaults, before the island cleanup. The finished tool has not been rerun on these clips yet.
    - **Held up.** Every exit and re-entry on the right frame but one (a hand one frame late, after a faint blur of fingertips); no dropouts and no identity swaps between two hands. Edge error against the key, local mean 0.49-2.1 px per clip. The edge sat from 1.8 px inside to 0.5 px outside the key depending on the clip, so a fixed cut does not transfer and the edge has to come from `edgeMatte`, as designed.
    - **Frame edges.** For four of the seven objects that run off the top or bottom of the frame, the matte stops 2-6 px short of that edge in most frames (a 4-5 px strip of plate under a forearm). Left and right edges are fine. Open: a border fix in the helper.
    - **Fast motion blur.** On a tablet's pick-up the 0.5 line sat 5-7 px inside the key's and the soft band widened to about 17 px, against 2-2.5 px on the tuning plates.
    - **Holes and filled gaps** beyond the design's 4 px: 130-590 px holes in dark creases where a thumb meets the other hand (230 frames), a 40 x 70 px gap of clear screen filled for about 30 frames, a gun barrel dropped in front of a dark coat (33 frames). Flyaway hair 6-20 px out is lost; the gaps inside curls are filled.
    - **The shadow.** Prompted on a passer-by's shadow, SAM moved to a lit patch of the wall from about frame 46 and held it to the end (150 frames) with confident presence and no flag. A clean flag count is not proof: the review sheet and `ae_occluder_matte`'s self-check (seg in front where the frame matches the clean look) are what catch this.
    - **Flags.** `pop_spike` at 3 times the median fired on 10-30% of the frames of stable mattes; a floor (a pixel's width of the outline flickering) now keeps it to real flicker. `gap` also fires on a real exit and re-entry.
    - The set, prompts, scripts and per-frame numbers are kept outside the repository: the footage may not be redistributed.
  - **Messages.** Where the tools tell users to bring their own roto, point them at `ae_segment` (screenrep.ts, screenfg.ts, mattes.ts, cleanplate.ts, planar.ts, region-track.ts). Their own roto layer stays accepted.
  - **Not tried.** macOS on the Apple GPU, the CPU path beyond 20 frames, Smart App Control on, long paths off, a proxy, an NVIDIA card older than the RTX 20xx.
  - **Later, not in #40.** SAM 3 with the user's own token (text prompts); refining an unknown background (ViTMatte, BiRefNet, PyMatting's foreground); an ONNX path without PyTorch.

## Everything the MCP writes for a project in Chroma/MCP, 2026-12-02 (`feat/chroma-folder`)

- **Why.** Jay: "shift the MCP folders into Chroma sub-folder ... so you don't get a million spam folders next to your ae file". VoxMark and Gulp already keep theirs in a `Chroma` folder beside the .aep. A live smoke run left nine MCP entries beside `Smoke.aep`:
  - `_mcp_backups/`, `_mcp_checkpoints/`, `_assets/`, `ae-skills/`, `Smoke chroma plates/`;
  - `Smoke.brief.json`, `.deliver.json`, `.jobs.json`, `.versions.json`.
- **Where.** `server/src/project-files.ts` names every place, under `<project folder>/Chroma/MCP/`:
  - `backups/`, `checkpoints/`, `assets/`, `skills/`, `collect/`;
  - `<name> plates/`, `<name> captions/`, `<name>.brief.json` and the other state files.
- **A copy opened from the backups or checkpoints** (new place or old) belongs to the folder they are kept for (`projectHome`), so its checkpoints do not nest inside them.
- **Nothing already there is moved.** Footage imported from the old folders keeps its path.
  - Outputs always go to `Chroma/MCP`.
  - `ae_checkpoint_list`, `ae_project_session` recover and `ae_collect_report` also read the old `_mcp_checkpoints` / `_mcp_backups`. `ae_checkpoint_list` names the old folder in `older_checkpoint_dir`, `ae_collect_report` in `checkpoints.older_dir` with its own count.
  - A collect in the old `_collect` is still relinked and reported there while it is the project's only one; `ae_collect_files` collects anew into `Chroma/MCP/collect` and names the old one in its warnings. `ae_collect_report` never writes into a folder holding another project's collect (a checkpoint, backup or sibling .aep open shares the original's default folder).
  - The asset folder, project skills and the state files stay where they are while only the old one exists, so a project's state never splits (`subfolderInUse`, `projectStateFile`).
  - Renders and `save_as` refuse both places (`insideMcpStore`).
- **Checked.**
  - Unit tests: 7,025, with `project-files.test.ts` new and the old-folder cases kept (a project with only `_assets/`, `Job.brief.json` or `_mcp_checkpoints` beside it).
  - The live smoke test now ends by checking that none of the old names is left beside `Smoke.aep` and that `Chroma/MCP` holds the backups and checkpoints.
- **One constant to change** if VoxMark and Gulp lay out `Chroma/` differently: `MCP_FOLDER` (and the names in `MCP_SUBFOLDERS`).

## Every surface held to its own outline, edges or lines; tracks put on them; Photoshop's fill, 2026-12-01 (`feat/planar-real-footage`)

- **Why.** After the HD tablet's angle, Emre went through every clip again:
  - phone 01 was wrong;
  - the TV had a small mask fault by the man's head;
  - the neon's fill looked wrong (he suggested Photoshop);
  - the facade's perspective was "completely wrong";
  - the tablet had trouble at its edges, and its track slid away.

  Only key screens had a corner check.
- **Corners on any surface (`quadSideEdges`, screenrep.ts).**
  - **How it reads a side.** Every straight line within a band of each side (8% of the shortest side, 6-32 px) is scored by the gradient across it, over two thirds of the side, one polarity. The clear edge nearest the side is its edge (a frame's inner edge it lies on, not the stronger outer one). Two as clear apart from it, or none, leave the side unjudged.
  - **When the quad is judged.** One side on its edge and three with a clear one.
  - **What `ae_screen_replace` does.** It refuses more than 4 px off on the frame nearest ref_time, names where the edges meet, and notes other frames that leave them.
  - **Measured.** Tuned on HCW painting and plate. On the HD plates (held out) the licence plate passes at 0.9 px and 6-13 px errors are caught; the facade and the wall are not judged.
- **Plate 08's top edge.** That note found it: the plate's top edge sits 7-9 px below the track's for the first three seconds. The print and screw holes track to a pixel; the top strip is bent, or a lip covers it. `ae_occluder_matte` did not fix it: its block re-alignment absorbed the edge and left blocks, so the result was discarded. Rebuilt on `ae_track_edges`, the plate is within 0.35-1.75 px of its own edges on every measured frame (it was 9.3 px at 0 s).
- **`ae_track_edges` (new, family `ae_track`, action `edges`).**
  - **Measuring.** Every frame is rendered (the plate alone) and each side of the predicted quad measured on the surface: a key screen's outline (the key taken once), or any other surface's straight edges. Two sides meet at a corner, one moves it across, none keeps the track.
  - **Smoothing.** A 7-frame median, symmetric at the ends, then a local linear fit (sigma 5 frames). On plate 08 the corners' second differences stayed the source track's (p95 0.37 px, worst 0.64 px), where each frame's own measure gave 1.9 px.
  - **Gaps.** Frames the track did not solve between two it did are predicted between them and measured (the tablet's at 6.72-6.92 s, where AE had interpolated).
  - **Reference corners.** The track maps the reference corners as put on the sides, and returns them. The reference frame's own correction had left the track's reference H off the identity, and `ae_screen_replace`, re-basing on ref_time, moved every frame by it (phone 01: about 4 px).
  - **Past the track's end.** A surface leaving the frame is followed from the frames before: on two sides or more, shifted onto one, or predicted for two frames at most. A key side counts there with 30% of its outline on a line (the tablet's left side above the fingers).
  - **`outside: drop`.** Leaves frames outside the range unsolved, for a join where one track is wrong (phone 01's main track was off by up to 95 px in its first half second).
- **`keyQuadFit`.**
  - A screen partly out of frame takes its key level and seed from the part shown.
  - Rays that start off the frame count from where they come in. They had stopped at once, so a screen half out of frame had no bottom or left side.
  - Each side's line is returned.
  - With one side unseen (phone 01's bottom, below the frame), the other three are the screen's own and the unseen side's corners are the guesses moved onto the sides beside them. Before, the guesses were kept, the insert's right side sat 30-60 px off and nothing checked it.
- **Facade perspective (`vanish.ts`).**
  - **What it does.** A region with no outline of its own (a billboard drawn on a facade) is held to the surface's lines. Edgels round the quad (smoothed first, because the 3 x 3 Sobel's direction is off 1-2 degrees on a sharp edge; line-like by the structure tensor) are split into the family along the top and bottom and the one along the sides. Each family's vanishing point comes from RANSAC and a search on the Gaussian sphere (a least-squares fit had weighed edgels by their distance to the point; a family is read at 30% support). The aligned quad keeps each side's middle.
  - **Measured.** On the HD facade the billboard's sides turn 4.4 and 10.3 degrees (5.1 and 11.0 at the reference). On the licence plate they turn 0.3 at most; the painting and the wall have no families.
  - **`ae_screen_corners`.** `edge: "lines"`.
  - **`ae_screen_replace`.** It refuses more than 4 px off where no two sides lie on single clear edges, and does so when most checked frames lean even if the reference could not be read. An edge refusal is waived when no side turns over 0.75 degrees to meet the lines (a row of windows taken for an outline).
  - **The facade was also tracked from a reference near each end and joined.** The main track lost it before 2.97 s and after 14.45 s; now 563 of 567 frames, 0.17-0.26 px median disagreement.
- **Markers.**
  - **Run-on colour.** What stands in front runs on over a print only in its own colour: the TV man's soft forehead edge had run on through the middle checker's white quarter on a frame in two or three, and the checker flickered by his head (hold-out 470 px against 1,500).
  - **Dropping.** A marker is dropped only when its place shows the screen on two frames and half as many as it was seen on. One blurred frame of the tablet lifted away had dropped the middle cross, left on the insert.
  - **Smear.** A marker smeared by a fast move is matched against its clean look averaged along the shutter's path (the comp's angle). The tablet's crosses had stayed as dark streaks.
  - **Given by place.** `markers: { at, time, radius_px }` gives plain markers by place, looked for 16 px round where the pins put them. Phone 01's thin crosses by its corners, which the search misses.
- **`ae_photoshop_fill` (new).** Photoshop's Content-Aware Fill on a still, by script, when Photoshop is installed and the user agrees (user_confirmed).
  - The selection is the polygons, or one colour inside them, grown for a glow; the mask is written here and loaded as the selection.
  - The result is saved over untagged, with the original kept. Windows by COM, macOS by AppleScript.
  - It works on `ae_cleanplate_setup`'s still, then reload.
  - On the neon: the red tubes and their glow out (500k px), a second pass for blue bits it had copied in from the tubes, and four small boxes for pale ones. The new letters go on black in Add over the cleaned, tracked board.
  - `ae_screen_replace` put the insert under the patch layer: moved by hand, to fix in the tool.
- **In AE (26.2.1), the HD project.**
  - **01:** tracked from its start too, both tracks put on the outline and joined. Corners from the three sides seen; the bottom corners 25% further down with an insert as much taller. The three crosses given by place.
  - **Found on the way:** a stale "Phone 01" foreground set above the new one had kept the crosses on screen (removed).
  - **06:** the clean board from Photoshop's fill, the new neon in Add.
  - **07:** the billboard on the facade's lines, all shot.
  - **08:** on its own edges.
  - **10:** on its outline to 7.67 s, five crosses painted.
- **Open.**
  - **Phone 01:** at 10-12 s the track leaves the screen's middle by over 16 px (only its sides hold it), and the lower-right cross shows.
  - **Tablet:** two or three frames at 7.6 s with a sliver of green at the frame's edge.
  - **U-Haul:** its last flecks.
  - **09 and 12:** not done.

## Screens at the right angle: corners from the screen itself, fSpy's reading of them, 2026-12-01 (`feat/planar-real-footage`)

- **Why.** Emre found the inserts sitting at absurd angles, and asked for something like fSpy, built into the MCP with nothing to install. The HD tablet's pins were 13-33 px from its green screen's own corners (the guesses were off, and `snapQuad` scans only near them, so it caught the bezel's outer edge). `ae_screen_corners` had said the aspect was 2.0 against the tablet's 1.6, and nothing acted on it.
- **`keyQuadFit` (screenrep.ts).** A key screen's corners from its own outline: the connected region of the key colour holding the guesses' middle (a bezel parts it from a green background). Rays cross the whole screen from near the opposite side, and the outline is where the region last reaches, so markers, a glare or a head in front stop no ray. Each side is fitted by RANSAC across its middle 80%, leaving out rounded display corners and a glare or hand at the edge, then by least squares on the inliers. Measured within half a pixel on the HD tablet, TV, laptop and phone 02. `ae_screen_corners` uses it on key screens (method `key_outline`) and keeps the scan near the guesses otherwise.
- **`perspective-math.ts` (fSpy, over a track).**
  - **One quad:** the rectangle's aspect at a focal length (Zhang and He). One frame gives the lens only with two finite vanishing points.
  - **Several frames:** a planar surface is one rectangle and the lens one focal length, so the solver looks for the focal length at which the frames' aspects agree (a clear minimum of their spread), or the one a known aspect gives. It reports the field of view, the full-frame mm, and whether the corners hold as one rectangle (spread under 3%).
  - **Rebuilt tablet:** 9 frames agree on 2956 px (55 mm full-frame) and 1.585 wide for 1 high, so the panel is 16:10.
  - **Its limit:** a camera that mostly slides gives the same spread for wrong corners, so consistency alone did not catch the tablet's pins. The outline check below does.
- **`ae_screen_replace` corner check.** On frames where the screen is a key colour, `measureLook` fits the screen's outline and compares it with the corners the insert will be pinned to (`corner_check`). More than 4 px on the frame nearest the reference is refused before anything is written, with the screen's own corners at ref_time named. `allow_corner_offset` pins anyway.
- **Track store.** It kept the 200 tracks saved last, so a day of smoke runs pushed out the HD tracks while their inserts were in use. A read now touches the file, and the store keeps the 500 used most recently.
- **Plain markers, after the rebuild:**
  - a print is measured on the screen only: a corner cross touched the bezel past the edge, borrowed the middle cross's shape and kept thin outlines;
  - the paint takes a 4 px rim;
  - a grey piece wholly inside a print (up to a quarter of the smallest marker) is the marker's;
  - the run-on from what stands in front starts only from something that reaches past the print, away from the pins' edge band: a print's own edge a pixel off, or the bezel inside pins a few px out, had flooded a whole cross.
- **In AE (26.2.1).**
  - **Tablet:** re-tracked from its outline's corners (161/213 frames, to 6.97 s) and rebuilt. Within 0.13-1.65 px of its own corners on 7 measured frames, 5 crosses painted.
  - **TV:** re-tracked as a region track (251/291) and rebuilt. Within 0.2-0.8 px.
  - **Checked against the green with the same fit:** laptop 0.2-2.3 px, phone 02 0.5-3 px. Pins drawn over the plate look right on the painting, facade, plate and poster.
  - **The HD project** is sorted for review: `00 IZLE` plays every finished clip in turn with its name, then folders for the finals, the ones not done, the parts per clip, the plates and the inserts.
- **Open.**
  - **Tablet's last ~15 frames:** lifted, turning and blurred until it leaves the frame. The screen track stops at 6.97 s, and a points track on its crosses lost them on the first frame; it needs a hand track.
  - **Phone 01's + crosses:** 2 px lines by the pins' corners. Widening the search found the phone's camera hole as a marker.
  - **U-Haul's last flecks:** the occluder's temporal pass.

## Plain markers on the HD plates: where they are, as they are printed, painted out before Keylight, 2026-11-30 (`feat/planar-real-footage`)

- **Why.** On the HD TV (04), the plain-marker hold-out left thin L lines along the checkers' white quarters, missed the checker inside a glare and the one by the man's back, and cut a white door frame where it crossed a white quarter. Each was reproduced offline on the extracted frames (`server/.harness/holdout.ts`, `paint.ts`; not committed) and then looked at in AE.
- **A marker's own measure.** The unit square is the screen squashed to a square: a round marker is round in (u * ax, v), with `ax` the screen's aspect measured on the markers themselves (1.78 on the TV). The hold-out disc had been 1.75 times too wide across.
- **Where it is.** `markerShift`: the shift (up to 4 px) at which a frame matches the clean look best, each pixel's cost capped (a face costs the same at every shift); the clean look is built again with each frame shifted onto the first median.
- **What it is.** The hold-out reaches only a marker's print and its rim (`hold`, per patch pixel). A print joined to something that runs on (the bezel along the tablet's corner crosses, the glare round the TV's checker) takes the shape of the best-seen marker that stands clear; with none clear, a blob like that is no marker (two wedges of white background along the phone's edge on 01 had passed). Swollen markers (over 1.6 times the others) and blobs that failed only for something plain beside them are looked at again by likeness to a found one (`likeFound`: luma correlation with the slope taken out, 0.7 or better at one place on two frames): the TV's glare checker and its bottom-right one are found now, 5 of 5.
- **The L lines** were a lens's blue fringe between the black and white quarters, taken for a colour of its own: a fringe (a clean-look pixel near the line between two of the print's tones or the screen) is the print's, held out only with nothing in front within 3 px (denim is that very blue-grey). Where every frame a marker was seen on had something there (a face), its clean look is not known and nothing is held out. A grey speck that missed inside a print is the marker's. Nothing is held out off the pins' quad.
- **Painted, not cut.** Cut out of the key, the glare checker left a clean disc in the glare's haze. Each frame's marker pixels are now painted with the screen round them (`plainMarkerPaint`: a pull-push start, then a membrane relaxed from the screen next to the marker, not from a subject beside it or the marker's rim) and laid over the plate just before Keylight with Calculations (`'<name> MARKERS paint'`, reading the MARKERS sequence, whose layer is off), so they key exactly as the screen beside them. Measured first in AE: Calculations with RGBA and Normal lays a second layer over the first by its alpha. A plate not laid 1:1 in the KEY comp keeps the Silhouette Alpha cut (Calculations reads the second layer in the plate's own pixels).
- **The door frame.** What stands over a print and misses it now runs on over the print's matching pixels while the frame runs on smoothly (8 levels between neighbours): the door frame is whole. Where its edge crosses a white quarter on a few early frames, a little of the quarter stays beside it (white on white: nothing tells them apart).
- **In AE (26.2.1):** 04 rebuilt: 5 markers painted on 282 frames, the glare continuous over the checker's place, the face, the shoulder and the door frame whole. 01 rebuilt: no marker (the two false ones gone; the sliver past the phone with them). Its + crosses stay: they sit within the area's inset by the pins' corners, and widening it took the phone's camera hole for a marker. 10's crosses: the corner ones were a quarter of the screen each (the bezel joined), now the size of the others. 05: `isKeyHue` (green or blue over red) keeps a painting's pink sky from passing for a keying screen.
- **Open.** 01's + crosses (a corner-marker case: markers at the pins). The temporal pass for U-Haul's last flecks: the occluder's frame loop would have to keep every frame's matte before writing (vote along her motion, then the edge matte), a refactor of `occluder.ts` left for its own change.

## The HD plates composited in AE 26.2, 2026-11-30 (`feat/planar-real-footage`)

- The HD project had been saved by AE 27.0, which AE 26.2 cannot open: it was rebuilt in 26.2 (`hd_plates_26.aep`, one comp per clip at its own rate) and the stored tracks applied to the new comps (a track applies to any comp of its size).
- **Done, looked at frame by frame:** 01 phone (25 fps: tracked here, 226/237; thumb in front; the screen runs out of frame at the top and bottom, so its corners were set from the + markers' places, and CC Power Pin's Expansion raised to 3%), 02 phone (59.94: thumb in front, its checker held out on all 787 frames), 03 laptop, 04 TV (the man in front, 4 of 5 checkers held out), 05 painting on an easel, 06 neon (the letters replaced inside the blue tubes with `shape`: a mask from the letters and an ellipse, less the tubes; a board of the sign's own grey), 07 billboard on a drone shot of a facade, 08 licence plate (the white matched to the old plate's 0.796 by itself), 10 tablet (5 of 5 black crosses held out, the hands at the end in front), 11 poster on a wall that window light passes over (the reflections duplicate of the plate in Multiply, its Levels taking the lit wall to white: the patches light the poster and the shade darkens it).
- **Not done:** 09 (the car ahead is too far for its plate), 12 (a white box turned by hands: nothing on it a planar track holds).
- **Left on the done ones (first pass):** 04: the checker inside a glare, thin lines along some white quarters, a door frame crossing the screen at the start cut where it matches a white quarter. 01: the + markers are 2 px lines, too thin for the finder (they stay as faint crosses), and a sliver of green on a few frames at the top left. 10: the last 52 frames (the tablet lifted) have no track, so no insert. 05: the tool took the painting for a key-coloured screen and kept the insert's levels. What was done about them is in the next section.
- Two parts named alike in one project collide: ae_screen_foreground found "Phone screen" parts of clip 02 when keying clip 01, and refused; give each build its own `name`.

## The U-Haul matte rebuilt, black-and-white markers, the plate's white and its blur, 2026-11-30 (`feat/planar-real-footage`)

- **Why.** Emre judged the woman's matte on U-Haul "very bad" at 1:1: half her head missing on frame 80, the ear see-through, holes in the hair, pieces of the old poster round her head, a strip of the old red panel along her hair, "uhaul.com" from the print near the wheel arch in front of the new side late in the shot. An offline harness (`server/.harness`, not committed: the tool's own exported passes run on the extracted plate PNGs) reproduced each one, and each fix below was looked at there and then on renders in AE.
- **`ae_occluder_matte`, the matte.** The inside is solid and only a thin outline (3 px in, 4 out at 1080 lines) is read pixel by pixel: unmixing a 16 px band deep inside the silhouette read blonde hair over a tan poster, and an ear over a skin-coloured face, as the surface. Before that, `peelSurface` takes off the strip of surface the matte took in along its outline (the score is blurred and taken over a pixel's shift, so the matte stands a few px proud): from the outline inwards (16 px at most), through pixels that are the surface, or a mix that is more surface than occluder against a colour of it that contrasts, with a small cost on see-through answers so a mid-brown strand over a navy letter is not read as a third of a blonde one. The occluder's colours for the peel and the edge come from 10-12 px inside it, where the mixed fringe cannot become one of them (taken nearer the outline, the red strip kept itself). Gaps up to 5 px are closed first (light hair at the top of a head came and went in notches). `movingMatte` is the whole per-frame step, exported.
- **`ae_occluder_matte`, the comparison.** `residualShift`: per 32 px block, the shift (up to 6 px, a small cost per px squared, refined by a parabola) that best matches the frame's lightness to the clean look, median-filtered and spread to the pixels; covered or flat blocks take their neighbours' shift. `sharpnessMatch`: the sharper of frame and clean look is blurred to the other's sharpness for the comparison (the clean look, a median of many frames carried twice, is softer than a sharp late frame, and the large blue letters of "uhaul.com" read as an occluder by their edges). `persistNear`: the surface's own level of difference comes from the samples within 1.5 s of each frame, not the whole shot's. The result reports `fringe_peeled_px` and `alignment`.
- **On U-Haul, in AE:** dropped parts 46 to 13, filled holes 13,010 to 3,690 px, soft edge 6,641 to 3,657 px a frame; the ear and the head whole, no red strip, no print from the bottom. Left: a small piece of a letter at the top of her head on some frames (104-112, 120) and a few flecks at the right of the head on frame 80. A temporal pass along her own motion would take those.
- **`ae_screen_replace` `white_mode` auto (the default).** When the old surface has a white of its own (`whiteShare`: near-neutral pixels within 85% of its 98th percentile, over 15% of it) it is lit print (a licence plate, a sign, paper), and the insert's white goes on the old white. A picture on a screen keeps its white. The HD licence plate needed 0.79 by hand.
- **`ae_patch_finish`, the sit-in blur from edges.** `edgeSpread` (region-math.ts): at clean step edges (a gradient maximum, a step of 24 levels or more, both sides flat), the 10-90% spread across the edge over 2.563, the median; null under 12 edges. The blur added is the root of the difference of the squares of the plate ring's and the patch's (measured in the composite, so the insert's own blur counts). No clean edge on either side: no blur, and a note says so. Laplacian energy compared a plate's print with a glossy body and asked for 7 px.
- **`ae_screen_foreground`, black-and-white markers.** Change To Color cannot reach them (black hair is the same colour). `findPlainMarkers`: achromatic blobs inside the area, joined across a pixel (a checker's quarters make one), marker-sized, with the screen all round them; their centres carried into the screen's unit square by the insert's pin quad (the host reports the layer's Position, Anchor Point, Scale and Rotation, on every frame they change on: `ae_screen_replace` `transform_pin` keys the turn and size on the layer), gathered over the measured frames; each one's clean look is the median of its patch where it was seen whole. Then every frame of the insert's span is rendered (Keylight still off) and `plainMarkerHoldout` marks the pixels inside each marker's disk that still match its clean look; what does not match and is not the screen's colour (a face, a hand, hair) keeps a pixel round it. The PNG sequence goes in a folder of its own for each call under `Chroma/MCP/<project> plates/` ("<name> markers", then "<name> markers 2", ...: nothing there is written over or deleted, so undo, a checkpoint or an older save from before a re-tune keeps reading its own frames; a call whose frames are not imported takes its own off again) and on top of the KEY comp in Silhouette Alpha ("<name> MARKERS", mode `markers`, its own guarded write and receipt); a re-tune takes the layer off first. The markers do not count when the clips are judged. `markers_max_seconds` (900) bounds the renders; an unsaved project gets no hold-out (no folder for it). The HD TV, phone and tablet plates all have such markers (checkers or black crosses).
- **AE housekeeping.** The HD project's panel was sorted with `ae_project_items` (one folder per shot under HCW and HD 1080p, precomps and footage under each, unused items in "zz unused (safe to delete)", the early probes in "zz tests"; nothing deleted). Viewer tabs were closed by bringing each item up (`openInViewer`, `setActive`) and running File > Close (command 4) only when its viewer was the active one; no tool does that yet.
- **Open.** The HD composites in AE (every clip at its own frame rate: tracks exist for 02-08, 10 and 11; not for 01, 09 (the car ahead is too far for its plate to be replaced) or 12); the live run of the plain markers on the TV, phone and tablet; a temporal pass for the occluder's last flecks; a viewer-closing option for `ae_view`; Cryptomatte (Emre asked to pick objects by name from rendered passes with AE's own Cryptomatte effect: to be probed for a scriptable selection).

## A photo behind glass, markers removed with parallax clones, non-square comps, 2026-11-29 (`feat/planar-real-footage`)

- **`ae_occluder_matte` behind glass** (HCW picture frame): `fixed` (`rigidParts`: the mean local correlation of each sampled frame with the median look over 5 x 5, over 0.9, opened, small parts dropped, the window's reach taken back by a pixel; each frame's matte is the reference mask carried by the track, `coverEdge`, not unmixed), `reflections` (`lowerEnvelope`: a smooth quadratic fitted again and again to the darkest 30% of the surface's 10th-percentile look; `reflectionOf`: the frame less that, never below 0, written as '<name> REFLECTIONS' in Add mode between the insert and the FG), `moving` (false skips the search for what passes in front). Colour and steadiness were tried first and failed: see CALIBRATION.md.
- **Also in that tool (a679cc7)**: `clean_frames` (the clean look from frames where nothing stands in front, for a sweater that stood over a truck's corner most of the shot), the core only where the smoothed score is over the seed level, enclosed low-alpha holes filled, and `ae_patch_color_match` `measure: "inside"` reading a plain surface's bright face when there is no key colour.
- **Non-square comps** (DVCPRO HD 1.5): `ae_track_apply` writes pins and nulls when the layer's pixels are the comp's and neither it nor any parent is rotated (`any_pixel_aspect` to `planarLayerSpace` / `planarApply`; transform modes refused); `ae_cleanplate_setup` builds clone_offset rigs (the plate's matrix is read there too, so a tracked clone gets its Corner Pin); `ae_patch_grain` and `ae_patch_finish` run, and `plateTail` says the sizes are in comp pixels. `ae_patch_finish` adds no second CC Force Motion Blur where the pin already has one (it doubled the blur on the picture frame). Its blur and feather now count a pin's own scale (the quad's area against the layer's) and the source's pixel shape against the comp's: the picture frame's photo needed 2.6x the measured Blurriness by hand before (0.378 comp px per layer px).
- **Markers On Sticks** (no new tool): each marker's card tracked (similarity), a matte solid larger than the comp pinned to it, lawn clones from other frames (+30 / -30 / -20 frames) and a side clone (100 px) for the bottom rows no frame reveals, all in one precomp per marker matted once. Clones stacked under one feathered matte each leaked the lower clone into the feather (a card's edge showed as a line).
- **Modern HD plates** (`Downloads\modern_plates`, 1080p): region tracks laptop 238/238 (0.06 px mean expected error), TV 251/291 (a man in front of the screen all shot), licence plate 296/296 (0.12), tablet picked up 153/206, paintings 317/317 (0.10), phone with a finger swiping over it 787/787 (0.09, the phone's body as the region), neon sign 323/364 (0.28, a hanging sign that swings), building facade from a drone 321/463 (0.27, the facade leaves the frame), a wall with light patches passing 182/196 (0.43); laptop and licence plate composited. Found there: `ae_screen_replace`'s match_look maps the insert's black to the surface's but leaves its white at 1 (a new licence plate came out brighter than the old: set by hand to the old face's 0.79); `ae_patch_finish` reads a smooth glossy body round the patch as blur and adds its blur on top of the insert's own (the plate's text went soft: removed by hand); `ae_screen_foreground` does not handle black-and-white checker markers (the TV plate), and a person who stays in front of the same part of a screen all shot defeats `ae_occluder_matte`'s clean look.
- **Open.** A tool for the parallax clone rig above (today: ae_cleanplate_setup per clone, then JSX for the precomp and the matte). The HD plates and the live evidence: see the PR.

## Outline tracking, shaped inserts, and keeping a person in front of a replaced surface, 2026-11-28 (`feat/planar-real-footage`, rebased on 0.8.0)

- **Where it is.** #24 closed itself when its base branch (`feat/core-default`) was merged and deleted at 0.8.0. The branch is rebased onto `main` (only its own commits on top; the smoke commit Jay had already made dropped out) and goes up as a new PR. The measurements are in docs/CALIBRATION.md, last section. Unit: 6,339 tests, coverage 94.68 / 86.25 / 97.46 / 94.68 (6,356 and 94.69 / 86.29 / 97.49 / 94.69 on 2026-11-29).
- **New tool `ae_occluder_matte`** (`occluder.ts`, `occluder-math.ts`, `panel/host/ext/occluder.jsx`, `import-lut.ts`): a person or object passing in front of a replaced surface with no key colour (a printed truck side, a screen showing a picture) kept in front, from the shot itself. Output: '<name> FG' (a plate copy luma-matted by '<name> MATTE', the solid inside) under '<name> EDGE' (RGBA soft edge), directly above the insert, one undo step. Its pipeline is exported (`sampleOf`, `cleanLook`, `cropFrame`, `scoreFrame`) so an offline run on dumped renders uses the same code.
- **`import-lut.ts`.** What AE does to an imported PNG, measured with a ramp in a temporary comp and cached per project settings. Anything that writes pixels for AE to import back (the clean plate and inpaint tools too) should go through it; they do not yet.
- **`ae_track_multi` `outline`**, **`ae_screen_replace` `shape` / `exit_frames`**, **`ae_patch_color_match` `measure: "inside"`**, and the `ae_screen_foreground` fixes (Minimax channel 2 in AE 27, markers told from fingertips): see the commit messages and CALIBRATION.md.
- **`plateRun`** (patchfit.ts): `prepare` can return `hideIds` to leave more layers out of the plate copy, and the body gets `note` and `expect` for steps that change the project.
- **Smoke.** New steps for `ae_track_join` and `ae_occluder_matte`; the check that refused a non-square-pixel comp now only asks that it is not refused for its pixels.
- **Open.** Live evidence on the PR's last commit (it means closing the HCW test project, so it comes after the remaining HCW tasks). Light flecks at an ear's or hair's edge on a few U-Haul frames at 1:1. HCW still to do: the picture frame's "Baby" matte, the Markers On Sticks removal, object tracking.

## Keeping a hand over a replaced screen, 2026-11-28 (`feat/planar-real-footage`)

- **Why.** On the HCW laptop task the hand in front of the new screen was keyed with `ae_key_greenscreen`'s defaults: Emre saw the insert through the hand, a sliding halo round the fingers, spill and no screen light on the fingertip. Measured (docs/CALIBRATION.md, last section): the skin's matte was 0.86-0.92, 7-12% of the old screen stayed, Key Cleaner made a 10 px half-transparent ring, the spill suppressor moved skin with no spill on it, and the insert had no motion blur on a screen moving 5.5 px a frame.
- **New tool `ae_screen_foreground`** (`screenfg.ts`, `screenfg-math.ts`, `panel/host/ext/screenfg.jsx`; family `ae_screen` action `foreground`). After `ae_screen_replace` it builds '<name> KEY' (a precomp of a duplicate of the plate with Keylight, Replace Method Source), matted by '<name> AREA' (the insert duplicated, precomposed, grown by Minimax), and '<name> WRAP' (blur(1 - a) x a) as the luma matte of two copies of the insert: the old screen colour in Subtract and the blurred insert in Add. Three guarded writes: build (Keylight off), Keylight on with the screen colour measured on the plate inside the area, then the clips (raw matte percentiles on pixels the plate says are surely screen or surely foreground) and the wrap (strength and radius fitted on the edge's screen share, brightness aside). Then a check on renders and a crop sheet. Calling again re-tunes the parts; `remove: true` removes them (also the way out when the screen turns out not to be a key colour after the build).
- **Measured on the laptop:** see-through 0.05%, skin colour shift 0, 88-95% of the old screen in the edge swapped for the new screen's colour, 16-18 s a call.
- **Motion blur.** CC Force Motion Blur's own default phase 0 puts the blur half a shutter ahead of the frame; the track follows the middle of the plate's blur. `ae_screen_replace` `force` and `ae_screen_foreground` now set phase -angle / 2 at the comp's angle; `ae_screen_foreground` adds it to a moving insert that had none (over 1.5 px a frame).
- **Also fixed:** the before / after sheets of `ae_screen_replace` had blank labels (the label font has capitals only).
- **Not done:** the screen's light on the subject away from the edge (spill replacement): this plate shows none, so it is only reported. Over a screen showing a picture (not a key colour) a hand still needs a roto.

## Tracker research, forward-backward check, light normalisation; Jay's notes on #19, 2026-11-28 (`feat/planar-real-footage`)

- **Research.** Emre asked for the trade's terms (reverse tracking, high-pass and the rest) researched and built in. The sourced survey is `docs/TRACKING-RESEARCH.md`; its first table says what the MCP has. Reverse tracking was already there (both ways from `ref_time`). Built now: `fb_check_px` (a forward-backward check on every point match, default 2 px at 1080 lines) and `normalize_light` (local contrast normalisation, off by default). Both are measured in docs/CALIBRATION.md. Next from the survey's ranked list: a drift-corrected template update or keyed references, keyed bidirectional segments, a coarse search before LK, lens undistortion.
- **Jay's notes on #19.** `answerFontWarnings` lacked `reason`: fixed in `01f7f38`. Font warnings AE raises on its own after a Windows font change (`caused_by_op` null) are now counted apart in the smoke test and left for the user, so the check no longer looks broken. Jay found PRISM's six warnings to be FontBase copies of Adobe Clean, which is not a code issue.
- **CI.** The push of `ae_screen_foreground` failed the coverage gate (lines 93.98% of 94). Its whole flow is now tested through a fake bridge: lines at 94.47%, functions at 97.43%.
- **Live evidence for #24** still needs a run of `qa/live-evidence.mjs` in an empty, unsaved project. That means closing the HCW test project, so it waits for Emre's OK.

## A panel reload now loads a changed core.jsx, 2026-11-30 (`fix/core-reload`)

- What was wrong: ExtendScript keeps `$.global.__chromaAe` across a reload of the service page. The boot script (`buildBootScript` in `panel/client/common.js`) evaluated `core.jsx` only when `__chromaAe` was missing, and `core.jsx` itself returns early when a copy is loaded, while the `host/ext/*.jsx` files load on every boot. After a reload, or a panel update with AE left open, new ext files ran on the old core. Found when a `snapshotFrame` change was not live after the reload `qa/live-evidence.mjs` does, so that run tested the old host code. Earlier live evidence taken after a `core.jsx` change without an AE restart may have run the old core too.
- Fix: the service passes a stamp of `core.jsx` (`<size>:<mtime ms>`, `common.coreJsxStamp`) to the boot. When it differs from `__chromaAe.__coreStamp`, the boot clears `__chromaAe`, evaluates `core.jsx` into a new object and records the stamp; the ext files then attach to that object. A copy loaded by an older panel has no stamp, so the first reload after this lands replaces it. If the new `core.jsx` throws, the old object is put back and the boot fails as before. When the file cannot be stat'ed, the boot loads core only when it is missing, as before. The boot result format is unchanged. `core.jsx` keeps no state across calls (only per-call flags), so a reload loses nothing.
- Tested: unit tests in `server/test/jsx-reserved-words-lint.test.ts` (stamp equal, different, unreadable, a copy without a stamp, a `core.jsx` that throws, the boot script through `lint-jsx`, and the real `core.jsx` with `track.jsx` under node:vm, where core's guard alone keeps the old copy); 6741/6741 tests, lint clean, bundle unchanged. Not run live yet.

## Source Text enum fields by name, 2026-11-30 (`fix/source-text-enums`, issue #27)

- Jay's report: `ae_set_property` on Source Text with `justification: "center"` gave `matches: false`, expected `"center"`, got `"7415"`. Two causes. The read-back (`textDocSerialise` in `core.jsx`) gave every TextDocument enum field as `String()` of AE's number. And the write never set justification at all: `toPropValue` took only text, font, fontSize and fillColor, so "applied correctly" was the layer already being centred; on a left-justified layer the field was dropped without a word.
- Fix: one name table in `core.jsx` (`TEXT_ENUMS`) for all 14 TextDocument enum fields core reads (justification, fontCapsOption, fontBaselineOption, autoKernType, lineJoinType, direction and the rest), with the names `ae_set_text` uses (justification left / center / right / full_left / full_center / full_right / full). The read-back gives those fields by name (a value the table does not name still reads as the number), and `ae_set_property` / `ae_batch_set` write them by name. An unknown name, a field this AE's TextDocument lacks or a constant it does not have is refused before the undo group (`ae_batch_set` checks in its read-only pass). `ae_get_layer_full`'s justification is a name too. A justification AE does not keep is still a mismatch, now `"center"` against `"left"`.
- Limits (scan fix, `fix/scan-core`): `textEnumPlan` also refuses, before the undo group and in `ae_batch_set`'s read-only pass, the changes `ae_set_text` refuses: a composer engine other than universal (the change is one-way), a box field on point text, and a height auto fit when the vertical alignment (given or already there) is not top. A field given with the value the document already has is left out, so a read-back written again as it is (an old project's `latin_cjk_engine` included) passes. The batch pass checks a key against the document at the key's time. The limits are `ae_set_text`'s, not measured again through `ae_set_property`.
- Keys (scan fix, `fix/scan-core`): a key's object or string value is built on the document stored at the key's time (`valueAtTime(time, true)`), so what it leaves out keeps that key's own text and style. It was built on the document at the current time: `{ justification: "center" }` on a caption's second hold key gave it the playhead's caption text.
- Tested: unit tests in `w5-core.test.ts` (host read and write against AE-like enum numbers, the refusals, and `ae_set_property` end to end over the real host code: a matching receipt from a left-justified start, and a mismatch when the justification does not stick) and `ext-props-w5.test.ts` (batch). Host (ExtendScript) change: not run live yet; it needs a check in After Effects (write `justification: "center"` and `fontCapsOption: "all"` on a left-justified layer, the receipt matches).

## Frames from 32 bpc projects, 2026-11-30 (`fix/32bpc-frames`, issue #25)

- At 32 bpc, `saveFrameToPng` writes each colour channel at a tenth of its value; alpha is right. Measured on AE 26.2.1 on Windows with known solids: 0.5 grey 0.0500, white 0.1000, (0.10, 0.72, 0.22) exactly a tenth, with and without a working space; an Exposure +2 white reads 0.1782 (0.4000 with a linearized working space), so values above 1.0 fit under the factor up to 10. Reported on AE 26.3 on Windows and macOS.
- `snapshotFrame` now reports the project's `bpc`; once a grab is known to be fresh, `tools/frame-depth.ts` multiplies its colour channels by 10 in place (6553 and up to full white, clipped at 1.0 as a 16 bpc render clips), in both paths every frame grab takes (`captureCompFrame` and `ae_snapshot_frame`), so the PNG an agent looks at and every measurement on it (key, colour match, annotate, grain fit) see the comp's values. `ae_snapshot_frame` says so in `range_restored`. A smoke step grabs the same frame at the project's depth and at 32 bpc and compares them.
- Not changed: a comp's background colour is still not in the grab (alpha 0 there), as before at every depth.
- Transparent pixels (scan fix, `fix/scan-core`): pixels with alpha 0 hold the comp's background colour at its full value at both depths (Jay's #0a0a14 measurement, issue #25: `(2569, 2569, 5139, 0)` at 16 and at 32 bpc), so the restore leaves them as they are. Multiplying them too gave 10 times the background under alpha 0, which `ae_compare_frames` and `mean_rgba` count: a 16 bpc grab and a 32 bpc grab of the same picture compared as different. Pixels with any alpha are still multiplied; partly transparent edges were not measured on their own.

## Cryptomatte with After Effects' own effect, 2026-11-30 (`feat/cryptomatte`)

- **Why.** Emre asked to pick objects in rendered passes by name ("select the screen, matte only") with AE's built-in Cryptomatte effect.
- **The obstacle.** The effect (matchName `Cryptomatte`, fnord's plug-in from openexrAE, bundled with AE) keeps its layer, selection and manifest in one parameter, "Settings" (`Cryptomatte-0001`, CUSTOM_VALUE): scripts can neither read nor set it. Output (`Cryptomatte-0002`: Colors, Matted Colors, Matted RGBA, Matte Only) and the hidden Selection Mode checkbox are ordinary.
- **The route.** A preset carries custom data, so `ae_cryptomatte_select` writes a one-effect .ffx for the call: AE's preset container (RIFX `FaFX`, the head and beso blocks of AE's own modern presets) around the effect's parameter block measured from a project AE 26.2 saved (`LIST sspc`, base64 in `cryptomatte-math.ts`), with the custom data written in the plug-in's layout (`CryptomatteArbitraryData` in openexrAE's `src/Cryptomatte_AE.h`): `cry1`, 28 reserved bytes, the layer name in 64, manifest size and MurmurHash3, selection size and hash (little-endian, sizes with the NUL), the two strings, 2 bytes of padding. AE re-hashes on load. The selection text is the plug-in's: every name in double quotes, `\"` inside, joined by `, `; names in the manifest map to their ids, others are hashed by the plug-in. A name ending in a backslash goes in as the plug-in's id literal `<8 hex digits>` (the name's MurmurHash3 with the spec's exponent fix, what the plug-in's picker writes for an object without a name): quoted, it would escape its own closing quote, and the plug-in's tokenizer throws and leaves the whole selection empty while the receipt still matches (scan fix, `fix/scan-core`). The preset is applied with the layer selected alone (`applyPreset` acts on the comp's selection and makes a solid when nothing is selected, which the first probe did), then Output and the name are set; the preset file is deleted after the call.
- **Names.** `ae_cryptomatte_list` reads the EXR header in Node (single and multi-part; a header bigger than the first 1 MB is read again larger; `manif_file` sidecars), merging the first, middle and last frame of a sequence. `select` takes whole names, `*`/`?` patterns, a part of a name between `.` `/` `:` (a renderer's `@<hex>` suffix ignored) or any piece of it; a term that matches nothing is refused with the closest names, before anything is written. On a sequence (scan fix, `fix/scan-core`), a whole name with `match: 'exact'` that the three frames read do not list goes to the effect as given, since the plug-in selects by the name's hash, manifest or not: that is how an object seen only in other frames is selected. Under `auto` such a term is still refused (with that hint), and a term that only matched a word or a piece of the names read gets a note, since it may be an unlisted object's whole name. The list's note said "can still be selected by their exact name", which select refused or matched as a piece of other names.
- **Measured.** A C4D/Redshift CryptoMesh frame (3000 px, 6 objects): the probe's preset gave a clean Matte Only of the device screen. `app.effects` must be read once into a variable: indexing it in a loop rebuilt the 911-entry list on every access and held AE for about 15 minutes.
- **Smoke.** `qa/smoke-mcp.mjs` writes a 64x32 uncompressed Cryptomatte EXR (box left, ball right, a half-and-half seam), selects the ball, measures the render with `ae_region_stats`, replaces it with the box, and checks a refusal.

## Questions in the chat, never in the panel, 2026-11-30 (`fix/questions-in-chat`)

- Emre's rule: no question appears in the Chroma panel. James (AEC4D Pro sending C4D data, no AI in use) got AE's "second script was not run" warning as an "After Effects asks" card. `ae_ask_user` returns `ask_in_chat` (or asks through elicitation); popups no call of ours raised are left to the user; `ae_plan` asks in the chat as question blocks. The service runs no script in AE while idle (asset watch and the timed save are off by default), so the warning was most likely AEC4D's own; a popup left open blocks AE's scripting, which fits "script still running".
- Live: 591/591 on AE 26.2.1 (qa/evidence/280178f6022f.json).
- Follow-up on main (Jay's review, merged as `a796557`): a question block takes 2 to 4 options (Claude Code's AskUserQuestion), but `ae_ask_user` allows 8, `ae_variants` 6, and `ae_plan` / `ae_learn_taste` can hand back more. `ask_in_chat` now says to ask more than 4 options as a numbered list without cutting any, and `ae_plan`'s ask-first instruction and ae-live-session §7 say the same. Text only; not run live.

## Render queue: a failed template no longer leaves an item behind, 2026-11-30

- Found on the Mac (0.9.0, AE 26.3): `ae_render_queue_add` with an Output Module template the machine lacks ("*EXR RGBA +DWAA") returned outcome `unknown` and left a queued item with AE's default output module (H.264). `rqAdd` added the item before applying the templates. It now checks `item.templates` / `om.templates` first, and on any failure removes the item and refuses: `template_not_found` (naming the installed templates) or `rq_add_failed`, outcome `not_applied`. If the item cannot be removed, the outcome stays `unknown`. Unit tests in `host-jsx.test.ts` (fake AE's `applyTemplate` now throws like AE's); not run live yet.

## macOS and Windows live checks, 2026-11-22 (`mac/live-fixes-2026-11-22`)

### Where it is
- **Branch.** `mac/live-fixes-2026-11-22` on the private remote `xmadbad/chroma-ae-mcp`. It is not on origin and not merged. It is 37 commits on top of origin/main: 33 from the Mac session (`cd21c06` to `b3a9b2a`) and 4 from the Windows run (`5b903d1`, `a4d01e1`, `de8388a`, `6a3637e`). The tip is `6a3637e` plus the commit that carries these docs.
- **Evidence.** `b73b523` is the live evidence for `7cb337d` (Emre's Windows PC, AE 26.2.1): 579 of 591 passed, 13 skipped, the 12 failures (the aerender family) explained in the notes, the in-AE render passed. `7cb337d` and `020f932` give every new tool and family name a smoke check of its own (each family compared with its member under the old name), which the PR's evidence check requires. The earlier `6a3637e` (566 of 578, on `de8388a`) predates those steps. The Mac's evidence is the commit bodies and `docs/WINDOWS-FOLLOWUP.md`.
- **To do.** It needs a PR to main. Detail on the Mac side is in `docs/WINDOWS-FOLLOWUP.md` (what changed, the checklist, now with Windows results) and `docs/CALIBRATION.md` (both platforms).

### What the Mac session did
First live run on a Mac (AE 26.2.1, Apple silicon). Before it: smoke 529/534. After it: unit tests 5884, ES3 lint clean, `qa/live-reliability.mjs` 10/10, smoke 573 of 574 with a render in AE (the one failure was the keep-alive reset, fixed).
- **Write outcomes.** A failed write says `not_applied` or `unknown` with `next_steps`, from a per-call "touched" flag (an undo group opened, or `A.touch()`); a success says `applied` or `no_op`. `ae_batch_set` lists the chunks already written when a later one fails.
- **Idempotency.** Write tools take `idempotency_key` (per tool and client, 200 keys, 1 h); `ae_recent_ops` lists them. The 20 core write tools carry a bare field.
- **One result envelope.** `ok` on every result, `code` on every failure, `outcome` when certain (`6687f07`). `CHROMA_AE_MCP_STRUCTURED=1` adds `structuredContent` and an `outputSchema`; off by default until the Claude clients are measured with it.
- **Annotations.** Every `tools/list` entry carries read-only, destructive, idempotent and open-world hints (`server/src/tool-annotations.ts`, hand-kept lists).
- **Progress and cancellation.** `tools/call` with a `progressToken` is answered as an event stream, one notification per AE eval; `notifications/cancelled` stops only at safe points (before the queue, before each rendered frame, before a guarded write). An eval already sent always finishes.
- **`ae_ask_user`** uses elicitation when the client declares it, and falls back to the panel.
- **Frame grabs.** They wait for a PNG that is still being written and never start a second render over it; a frame now counts as written only once the file ends with IEND (about 4 reads in 1000 were cut short in a long calibration track). This is the likeliest cause of the AE 26.3 3D annotate crash.
- **`Connection: close`** on every reply of the panel service: on macOS the CEP page stops during a long eval, and reused keep-alive sockets died with ECONNRESET (3 of 3 before, 0 of 3 after).
- **Tool families.** 181 tools show as 131 entries; 19 families with an `action` field stand in for 69 member tools. Members stay callable under their old names. The core list is unchanged (36 tools, 83,978 of 84,000 characters).
- **Smaller.** `ae_detect_cuts` refuses a pre-comp layer before asking AE; render formats are measured by intent (`ae_render_templates` with `allow_temp`), and `output_path` gets the template's extension; the panel manifest carries the real VERSION; model-facing text says "the user", not Jay.
- **macOS only.** Popup reading in `ae_dialogs` (AXLayoutArea and AXDescription), the Presets folder beside the .app, `ae_ui_screenshot` through screencapture, `scripts/install-dev-mac.sh`, a macOS job in `ae-live.yml`, and `qa/ci-live.mjs` restarting AE on macOS (the service cannot be reloaded through its debug port there).
- **QA.** `qa/ci-live.mjs` refuses a second copy of the extension in the user CEP folder and checks the folder AE loaded (`/health` `extensionDir`), on both platforms. Smoke wave 6 for the new tools on both platforms; `qa/live-reliability.mjs`, `qa/cep-freeze-check.mjs`, `qa/calibrate-compositing.mjs`.

Compositing calibration on the Mac (`docs/CALIBRATION.md`), and what it changed:
- **Honest track error.** `rms_px` ran 3-5x below the true error. Tracks now report `expected_error_px` (true error 0.71-0.87x of it on clean shots, 1.6x under motion blur), `corner_jitter_px` and `sliding_points`; frames with 8x the median expected error are marked not ok.
- **`ae_patch_grain`.** Add Grain's Size 1 is clumped (neighbour correlation 0.68), and the old first guess started 7x too low. Size now comes from the plate's grain, Intensity from the measured curve and, since `b3a9b2a`, from the area's gray (factor `1 + 1.98 (0.5 - gray)`); tolerance 5%.
- **3D projection.** X, Y and Z rotation were applied in the wrong order: up to 472 px off (82 px mean). Now 0.000 px against `toComp`, pinned by `projection-ae.test.ts`.
- **New tools.** `ae_camera_solve_check`, `ae_color_match_element` (11.8 to 0.34 levels), `ae_matte_check`, light tracking by `ae_patch_color_match` on any element (0.19 levels).
- **Corrections.** `ae_patch_check` slip along `region_track` (read 9-29 px on a locked insert, now 0.04-0.13); the Corner-Pinned `clone_offset` (a shift-only clone was 5.4-6.0 px off); `painted_check` on `ae_cleanplate_setup` reload; a `lens` warning in track summaries.

### What the Windows run found
Emre's Windows PC, AE 26.2.1, Node 22.23.2, same branch.
- **Build.** `npm install` (not `npm ci`: `node_modules` carries a Dropbox-ignore marker here), build, bundle, 169 test files / 5974 tests, lint 63 files 0 issues. After the rebase onto `b3a9b2a`: 5976 tests, lint 0 issues.
- **CEP freeze (`qa/cep-freeze-check.mjs`).** The service keeps answering while AE runs ExtendScript. A 7 s eval (took 7.7 s) and a 12 s eval (13.3 s): `/health` answered in 3 ms on a new connection and 2 ms on a reused one, no reset. So the busy refusals in `ae-activity.ts` work as designed on Windows; macOS needs its own answer (open below).
- **Smoke.** On `1159b80`: 556/568, 14 skipped. With `CHROMA_SMOKE_RENDER_IN_AE=1`: 564/578, and 566/578 once the smoke made its render folder. Evidence run: 566/578, 13 skipped. Each run is about 4 minutes. The only failures are 12 checks of the aerender family. Cause: `aerender` is refused up front with `too_many_cep_extensions` (limit 6, on main since `bd3fb09`). This PC has six other auto-starting CEP extensions (Overlord, AEUX, Anubis, LaForge); the refusal counted 7, and 8 in the evidence run where two copies of ours were loaded. Not caused by the branch. Using aerender here means turning off at least two of them. The skips are AE 26.3/26.5-only steps, layer style, Tracker data, Content-Aware Fill, a PSD import, a saved render template, memory purge all, a running-batch cancel, and the aerender-dependent checks.
- **`qa/live-reliability.mjs`:** 10/10.
- **Relay.** `stdio-relay.test.ts` passes. The dev relay driven as an MCP client: `claude-ai` 36 tools, 81,087 characters, `ae_status` in 67 ms; `claude-code` 134 tools, 796,505 characters, 84 ms; run inside the Claude Desktop Microsoft Store package, 36 tools, 72 ms. Claude Code's own HTTP connection made every call of the session without a reset. The Desktop app itself was not opened for a call.
- **WINDOWS-FOLLOWUP items.** 1: AE 26.2.1 on Windows refuses scene edit detection on a pre-comp too, so the up-front refusal is right on both. 2: cut after a semi-transparent shot behaves as on macOS (60% alpha: 1 cut; opaque: 2). 3 (aerender under another extension) and 4 (AE 26.3, not installed) were not run. All ten items are listed with results in `docs/WINDOWS-FOLLOWUP.md`.
- **Calibration** (`docs/CALIBRATION.md`, rock-surface photograph, so tracking numbers are not like for like). Projection and the Add Grain curve are the same as on the Mac to the printed digits, so no per-platform `ADD_GRAIN_CURVE` or tone factor is needed. Motion blur: `expected_error_px` under-reads 3.5x here (1.6x on the Mac). Colour: worst residual 1.27 levels against 33.0 uncorrected (Mac 0.2 against 8.9); on a second, brighter plate 1.78 against 90.5. The residual is 2-4% of the uncorrected error on both platforms, so it follows the plate, probably 8-bit rounding on a darkened bright plate; one plate on both platforms would settle it.
- **Panel install pitfall.** The PC had the released 0.7.4 panel installed system-wide (CEP's common `extensions` folder). With the same extension id, CEP loads that copy and ignores the per-user dev link, so the run would have tested the wrong code. It was moved out for the run and moved back. `qa/ci-live.mjs` scans only the user folder and misses it; the `/health` `extensionDir` check catches it.

Two bugs found on Windows, fixed on the branch:
- **`5b903d1` smoke made no render folder.** Only the aerender step made `<dir>/render`, so where aerender is refused the in-AE render failed with "Directory does not exist" (2 checks). The smoke now makes it first.
- **`a4d01e1` writes without an undo group reported `no_op`.** `projectsession.jsx` used `no_op: true` to mean "no undo group, no Ctrl+Z step", but the new write outcomes read `no_op` as "nothing changed", so `ae_project_session` new/open/close (and autosave `set`) answered `applied: true, outcome: "no_op"` after replacing the open project. Hosts now say `no_undo_step: true`; `runGuardedWrite` records no undo step for either flag and only `no_op` gives outcome `no_op`. `cleanplate.jsx` reload had the same mix-up. Every other host's `no_op` was audited: all mean "nothing changed". Live after the fix: `ae_project_session new` gives `applied`, `no_undo_step: true`. `de8388a` rebuilds the panel bundle.

### Open, for Jay
- **Open the PR** from `mac/live-fixes-2026-11-22` to main (the branch is on the private remote only); it carries its own Windows evidence.
- **macOS freeze.** The CEP service stops answering during a long eval, so busy refusals cannot be fast there. The Mac review proposes running the MCP server outside the CEP page. Decision needed.
- **aerender on Emre's PC** is refused (six other auto-starting extensions; the engine exited at every start with that many on 2026-11-08). Item 3 stays unverified on Windows until two of them are turned off for a run, or another Windows machine runs it.
- **AE 26.3** (item 4, the 3D annotate crash) is untested on Windows.
- **`qa/ci-live.mjs`** scans only the user CEP folder for a second copy; consider scanning the system-wide folder too.
- **Motion blur:** `expected_error_px` under-reads 3.5x on the Windows plate (1.6x on the Mac). Decide whether to correct it or only say so in the tool text.
- **Colour residual:** run one plate on both platforms.
- **Grain on real film grain** is still unchecked (the test plate's AE Noise is not Gaussian).

## Live session 2026-11-08 (`feat/usage-log`, AE 26.2.1, throwaway project)
- **Measured.** `item_indexes` works: only item 1 rendered (DONE); item 2 was unchecked during the render (`render = false` reads back UNQUEUED and `render()` skipped it) and QUEUED again afterwards, `restore.state: restored`. `ae_verify_render` writes no ERR line any more (its "gone" check logs OK). The ES3 pre-check refused let, const, an arrow function and a template string in 33 ms without touching AE; a string or comment containing those words still ran.
- **Relay, simulated** (clientInfo `claude-ai` and `cursor`, Node 22 and 17.7.2): `claude-ai` got core (36 tools, 79,801 characters, 2,829 characters of instructions); `cursor` got full (180 tools, 803,235 characters); env `full` plus `claude-ai` got full. The real Claude Desktop client name is still unconfirmed.
- **Media Encoder** (`engine: media_encoder`, `start_now` false): AME opened and queued the item, but with its last-used preset (QuickTime, Apple ProRes 4444, so the file became `LIVE_B.mov`) instead of the output module's H.264 (`LIVE_B.mp4`). AME's queue also held an item the user had left there earlier ("Ready"); `start_now: true` (`queueInAME(true)`) would have started that one too. AE showed the handed item UNQUEUED a moment after the hand-over, while our read right after it still said QUEUED. AE was not locked. Result: the texts say all this, the consent text says to check the preset and format and that other AME items start too, and `start_now: true` is refused (`whole_ame_queue_not_confirmed`) unless `whole_ame_queue_ok: true` is passed as well.
- **aerender** still never started (3 attempts, watchdog), even right after a fresh AE restart, on a 2-second 320x180 comp. An earlier job the same morning had succeeded, so it is intermittent. A machine restart is untried. The failed job wrote exactly one `[ERR] job ae_aerender_start ... failed:` line.
- **`wait_seconds`.** `ae_aerender_status` waited 16-30 s per call and woke on the watchdog's phase changes. `ae_render_queue_render_status` returned after 3 s while the render still ran, because the output file appeared. Fixed: an AE job (and aerender) wakes only on a state change (aerender: state or phase; rqrender: state or restore state); a file appearing wakes the wait only for a Media Encoder job, whose state never changes.
- **Usage report.** A call whose output has a numeric `waited_ms` logs it as `waited_ms`; "Slowest tools" uses `ms - waited_ms`, so waiting is not counted as slowness.

## Chosen frames to a folder, faster tests, dead code, 2026-11-08 (`feat/usage-log`)
- **`ae_snapshot_frame` `save_to`.** `save_to: { folder, overwrite? }` with `frames` (0 = first frame) or `times` (nearest frame), up to 50, writes full-resolution `<comp name>_<frame>.png` (name sanitised, frame zero-padded to 4 digits or more) into an existing absolute folder and reports each file's `path`, `bytes`, `frame` and `time`. It reuses `captureCompFrame` (fresh-mtime check, one +0.001 s retry) and moves the PNG out of the frames dir; a frame that stays stale goes in `failed` while the rest are saved. Refused before any render: relative or missing folder (never created), a frame outside the comp, an existing file without `overwrite`. `time` is now optional in the schema (required without `save_to`). Code in `server/src/tools/ext/frame-save.ts`, tests in `test/ext-snapshot-save.test.ts`. Core size after the change: 83,409 of 84,000 characters.
- **Test speed.** `waitForFreshPng` reads its interval and timeout from `pngWaitDeps` (production 100 ms / 10 s; `test/setup-resources.ts` sets 1 ms / 1 s) and the asset settle time from `assetDeps.settleMs` (production 2 s; the two import tests set 300 ms and sleep that, not 2.1 s). Full suite 129.7 s to about 41 s (ext-patchfit is now CPU, 125 s to 37 s).
- **Dead code.** `handOffToMediaEncoder` no longer holds or restores items: `item_indexes` is refused with `engine: media_encoder` (`item_indexes_with_media_encoder`), so that code could not run. The refusal and its test stay.

## Fewer tokens per tool call, 2026-11-08 (`feat/usage-log`)
- **Compact JSON.** `formatToolResponse` and every `formatToolError` branch send `JSON.stringify(value)` (no `null, 2`); `meta-tools.ts` `sizeOf` counts the compact length, so `SEARCH_OUTPUT_MAX` (20,000) now holds more rows than before. `boundOutput` is unchanged: it bounds list length (500) and string length (20k) of values, not text size. Measured pretty vs compact characters: `ae_search_tools` query "render" 3,050 vs 2,618 (14%); `ae_search_tools` `detail: "schema"`, 4 tools 27,590 vs 14,807 (46%); `ae_get_tool_schema` for `ae_render_queue_render` 11,895 vs 10,894 (8%); `ae_render_queue_render_status` with 3 items 2,383 vs 1,983 (17%); `ae_aerender_status` 829 vs 691 (17%). Files on disk keep their indentation. `test/compact-json.test.ts` holds the rule; no existing test needed a whitespace change (they parse the JSON).
- **ES3 pre-check for `ae_run_jsx`.** `lintEs3` runs after the safety lint and before any bridge call, queue slot or guard, in both paths; the refusal is a BridgeError `evalscript_error` with `line` and `actual` (all findings) and the message `ae_run_jsx code refused: it is not ES3. Nothing ran.` + up to 10 `line N: ...` + the fix hint. `lintEs3` gained `for...of` (also used by saved skills). Strings, comments and regex literals do not trigger it. `test/run-jsx-es3.test.ts`.
- **`result_chars` in the usage log.** Every line (good call, error, invalid arguments, unknown tool, meta-tools) has `result_chars`: the length of the returned text. `callTool` now builds the response first and logs after it. `usage-report.cjs` has **Largest results by tool** (median and max, tools with 3+ sized calls, top 10 by median); old lines without the field are ignored.
- **`wait_seconds`.** `ae_render_queue_render_status` and `ae_aerender_status` take 0-30 (default 0). The wait is `waitForChange` in `server/src/wait-for-change.ts` (one timer, a 1 s re-check, which only matters for a Media Encoder job's new output file, woken by `RenderJobStore.onUpdate` / `AerenderJobRegistry.onUpdate`); it holds neither the AE queue nor the lease and never calls the bridge. It ends on a change of state (rq: also the restore state; aerender: also the phase) or of which output files exist (an aerender sequence pattern with `[#####]` is not checked), or after `wait_seconds`; the reply is the normal status plus `waited_ms`. A job that is not running (rq: also not queued/handed to Media Encoder) answers at once with `waited_ms: 0`. `test/wait-seconds.test.ts` uses fake timers.
- **Core text.** The `ae_render_queue_render` override now says `item_indexes` renders only those items (not with media_encoder), else ALL queued, and that items it unchecked that could not be queued again are `pending_restores` and block a new `item_indexes` render; both status overrides mention `wait_seconds`. Measured core size: list 79,801 + instructions 2,829 = 82,630 of 84,000 (it was 82,210).
- **Not run in AE.** Compact JSON in Claude Desktop and Claude Code and an early return of a real render are in `qa/LIVE-CHECKLIST.md`.

## PR #11 review fixes, 2026-11-08 (`feat/usage-log`)
- **Upgraders keep their tools.** A 0.7.0 Desktop entry has only `relay-tools-cache.json` (the full list). With the core toolset and no `relay-tools-core-cache.json`, an offline `tools/list` is answered from the full cache and the relay logs `no core tools cache yet; answering tools/list from the full cache ...` once (`readFullToolsCache`, `stdio-relay.cjs`); with neither cache it still errors. The core cache is written the first time the panel serves a core list to the relay. A panel-side write at service start was left out: the panel does not know the relay's data dir layout for it and the relay already writes it on first contact.
- **Users who chose `full` in 0.7.0 are switched to `core`.** 0.7.0 told them to delete `CHROMA_AE_MCP_TOOLSET` to list every tool; since this release an entry without it gets `core` when the client is Claude Desktop. Release-notes line: **When upgrading from 0.7.0 (paste into the release notes):** if you removed `CHROMA_AE_MCP_TOOLSET` from your Claude Desktop entry to list all tools, set it to `full` (`"env": { "CHROMA_AE_MCP_TOOLSET": "full" }`) and restart Desktop. 0.7.0 told you to delete it; this release gives an entry without it the short `core` list.
- **Batch failures are logged.** `ae_render_batch` and `ae_render_batch_resume` call `bindFailureLog(getRegistry(), ctx.log)` (idempotent: the same log is bound once). Job records carry `launched_by` (`ae_render_batch` for batch items; absent = `ae_aerender_start`) and the sink names the tool from it. `formatJobFailureLine` falls back to `exit code N` or `signal X` when no error text was recorded. Tests: `test/ext-batch-failure-log.test.ts`.
- **Usage log, privacy.** `error` is cleaned by `sanitizeError` in `recordUsage`: quoted strings (straight and curly) become `"…"`, Windows/UNC/POSIX paths `<path>`, digit runs of 5+ `#`; `error_kind` is unchanged. An unknown tool is logged as `Unknown tool` with the (clipped) name only in `tool`. Kept on purpose: the `ae_run_jsx` `label` and the `ae_search_tools` `query` (the user's own wording); the report's first line says it is not for pasting publicly.
- **Usage log, results.** A tool that returns an object with `ok: false` is logged with `ok: true` (no MCP error) plus `result_ok: false`, `result_kind` (first of `code`, `kind`, `refused[0].code`) and a cleaned `result_error` (from `error`). `usage-report.cjs` counts these as failures (kinds `result:<kind>`) and says so.
- **Usage log, writes.** `recordUsage` queues lines (max 1000, then the newest are dropped and counted, `droppedUsageLines()`), makes the folder once per path and appends through `fs.promises` in order. Tests call `await flushUsageLog()` before reading.
- **Search log.** `ae_search_tools` logs `query` (query or name pattern), `group` separately, `hits`, and for a query search `top` and `top_score`. The report lists searches with 0 hits and searches whose best score is below 4 (`LOW_SEARCH_SCORE`, `usage-report.cjs`: description-only matches measured 2.5 to 3.6, name or hint matches 4.9 and up). `toolsets.ts` was not touched (`rankTools` already returns the score).

## Real-use fixes: verify log, failed-render ERR line, following a hand render, 2026-11-08 (`feat/usage-log`)
- **Budget.** `CORE_BUDGET_CHARS` is 84,000 (measured 82,210: list 79,381 + instructions 2,829). The sentence "Without this tool a model imports one file at a time with ae_import_footage." is back in the `ae_import_assets` core override.
- **No false ERR after a good verify.** `ae_verify_render` confirms the removal with the new host read `verifyExists` ({ exists }), which answers `exists: false` instead of raising `not_found`, so the bridge writes no `[ERR] <- ae_verify_render (gone)` line. Same outcomes as before: `exists: false` is removed, true is left, a failed check is unknown. `verifyRead` is unchanged (it still raises not_found for a missing item).
- **A failed render is one [ERR] line.** When a job reaches `failed` (aerender, the watchdog included) or `failed`/`unknown` (`ae_render_queue_render`), the registry or store calls a sink that writes `job <tool> <job id> failed: <reason>` (or `ended unknown`) through `ctx.log("err", ...)`: exactly once per job, never for a cancelled aerender job. The tools bind the sink to the current `ctx.log` (`bindFailureLog` in `aerender.ts`, `bindJobFailureLog` in `rqrender.ts`); an aerender job started by `ae_render_batch` only logs when `ae_aerender_start` ran in this service first. The panel (`common.js`, `JOB_LINE`) counts that line as an error but not as a call. Before, only tool lines counted; the `<-` evalScript lines never did.
- **Following a render the user started.** `ae_render_queue_status` keeps its answer and adds `follow`: for each RENDERING or QUEUED item (at most 20) its output files with `exists`, `bytes`, `mtime` and `grew_since_last_check` (null on the first call; memory only, `ext/rqfollow.ts`). The statuses come from `rqeditRead` (named), because `rqStatus` gives `String(it.status)`; both reads wait at most 6 s. If AE does not answer, the tool answers from the item list of the last successful read, with the file facts taken from disk now, `from_earlier_read` and a note; with no earlier read it fails as before. No new tool, no host change.
- **Not run in AE.** Unit-tested against fakes only; see `qa/LIVE-CHECKLIST.md`.

## Usage log, 2026-11-07 (`feat/usage-log`)
- **What.** `server/src/usage-log.ts` appends one JSON line per tool call to `<data dir>/usage/usage-YYYY-MM.jsonl` (local month): `ts`, `day`, `tool`, `ms`, `ok`; on failure `error_kind` (the `kind` of the thrown error, e.g. a BridgeError or QueueWaitError `queued`, `evalscript_error`, a QuarantineBlockedError `quarantined`; else its `code`, e.g. `bad_args` / `not_found` / `refused` from PlanarError; else `invalid_args`, `unknown_tool` or `error`) and `error` (one line, 160 characters); `toolset`, `client` (the MCP client's name from `X-Chroma-Client`, 40 characters, left out when unknown) and `via` (`direct` or `ae_invoke_tool`); for `ae_run_jsx` `label` (120), `mutates`, `code_chars`; for `ae_search_tools` `query` (80) and `hits`. Nothing else from arguments or results (see the PR #11 review fixes above for the cleaned `error`, `result_ok` and `top`). Lines go through an async queue: it never throws or slows a call. `CHROMA_AE_MCP_USAGE_LOG=off` disables it. Once per process the files older than the current month plus the 3 before it are deleted.
- **Wiring.** `callTool` takes an optional `{ toolset, client, via }`; `mcp-rpc.ts` passes the request's toolset and client (`RpcOptions.client`, from `panel-entry.ts` reading `X-Chroma-Client`); `ae_invoke_tool` calls `callTool` with `via: "ae_invoke_tool"`, so the real tool is one line and the invoke itself none (an invoke refused before dispatch is one line). `callMetaTool` records `ae_search_tools` and `ae_get_tool_schema`. The service-log lines are unchanged. No tool schema changed. The test setup turns the log off (`test/setup-resources.ts`); `test/usage-log.test.ts` turns it on for a temp dir.
- **Report.** `node panel/tools/usage-report.cjs [--days 7] [--dir <usage dir>]` (CommonJS, Node 17.7.2 safe); `summarize(entries, opts)` is pure and tested in `test/usage-report.test.ts`. It includes calls per client (`perClient`; entries with no client count as `(unknown)`).

## Busy handling, dialogs, render pre-checks, import and layout, 2026-11-07 (`feat/render-in-ae`)

**Nothing in this section has run in After Effects.** It is built and unit-tested against fakes (`fake-ae.ts`, fake bridges); `qa/LIVE-CHECKLIST.md` is the list for a supervised live session, and `qa/smoke-mcp.mjs` has new steps for the scratch project only.

- **AE busy and startup.** `server/src/ae-activity.ts` (`describeBusy`, `BUSY_REFUSE_AFTER_MS`), `panel-host.ts`, `queue.ts` and `tools/read.ts`: `evalRaw` refuses with kind `queued` (`actual.busy`) when an unrelated eval has been in flight for 15 s or more or one of ours timed out unfinished (`mustSend: true` for cleanups); `ae_status` answers within 10 s with `ae_answered:false` and `busy`; `detail:true` also carries `detail.resources`. `panel/tools/relay-diagnose.cjs` and the relay say why the panel is unreachable; `service.js` writes `owner.json` and a second AE version leaves the port to the first.
- **Dialogs.** `tools/ext/dialog-geometry.ts`, `dialogs.ts`, `panel/tools/ae-dialogs.ps1`: the default (outlined) button, `kind`, a dialog must be listed first and is re-read right before the key (`-Key`, `-ExpectRect`); refusal codes `button_not_default`, `dialog_changed`, `dialog_not_topmost`, `dialog_not_listed`, `dialog_gone`, `refused_destructive_dialog`.
- **Render pre-checks.** `seqscan.ts`, `tools/ext/seqcheck.ts`, `system-resources.ts`, `panel/tools/resource-probe.ps1`: `sequence_check` and `resource_warnings` on the render tools, `ae_preflight` `scope:"sequences"`. Every fs call is raced against a budget; GPU counter names are English only.
- **Import and layout.** `assets.ts` / `assets.jsx` (batch import with `interpret` and `rules`), `interpret.ts` / `interpret.jsx` (`item_ids`, strict mode), `describe` `layout:true`, `tools/ext/placement.ts`, `placement-math.ts`, `panel/host/ext/placement.jsx` (`ae_layout_apply`, 180th tool).
- **Core list.** `ae_import_assets` joined the core list (33 tools plus 3 meta-tools = 36; the batch path, without it a Desktop agent imports one file at a time). The budget test is 84,000 characters; measured 82,210.
- **Repair round (after an independent review, still not run in AE).** A single missing frame is a gap even when AE's count equals the files on disk (`seqscan.ts`); `block` refuses every incomplete check (`blockReasons`); the asset scan stats only the first and last 8 frames of a sequence; `ae_status` is bounded to 10 s on every path; `OK` on a dialog needs both flags for lost/remov/eras text and for a ring default with the other buttons unread; the door reads popups for a lease-less eval; abandoned fs calls are counted across checks; UI Automation dialogs are answered only when topmost and enabled; `scrubRemove` and `verifyRemove` are must-send; absolute PowerShell path (`win-exe.ts`); the relay's diagnose budget can only be lowered; with no GPU counters the render tools name a running heavy app; the `ae_layout_apply` receipt is trimmed above 20 regions.
- **Second repair round.** The asset scan also stats the frames beside the first 4 gaps and at most 5,000 single files (`MAX_SINGLE_STATS`); OK/Yes on real-button and macOS dialogs is gated on destructive text; the painted gate uses `other_pill_unread` instead of the ring; `ae_status` subtracts time already spent from the eval wait; the hung-fs gate reports `fs_paused` and the cure; a gapless sequence whose stat never returned is `unknown`; `sparse` needs more than one missing number; a timed-out removal is `unknown`; non-gap refusals use `sequence_check_incomplete`; PowerShell is called by absolute path in all four places.
- **Intermittent test failures, cause found and fixed.** About 1 full vitest run in 10 failed 25 to 80 render tests with `captureCompFrame is not a function`. Cause: vitest 2.1.9's forks pool hands transformed code to the worker through a temp file named after the module id, written with a non-atomic `writeFile`. `vi.mock` with `importOriginal` fetched `frames.ts` under its absolute id while normal imports used `/src/tools/ext/frames.ts`; if both fetches were in flight the file was transformed twice and rewritten, and a worker that read it in between got an empty module (0 exports, no error). Fix: `ext-patchcheck` and `status-busy` now use `vi.importActual("/src/...ts")`, and `test/mock-ids.test.ts` fails on `importOriginal` or a relative `importActual` for a `src` module. The panel is unaffected: it runs the esbuild bundle, not vitest. Separately, `ext-inpaint`'s "renders the comp as it is when isolate_plate..." timed out once at 20 s with the seven long files running alone; cause unknown.
- **Open.** Follow-ups are in `docs/ROADMAP.md`.

## Toolsets: a core tool list, 2026-11-07 (`feat/render-in-ae`)

Why: `tools/list` was 179 tools, about 774,000 characters (180 and about 795,000 with `ae_layout_apply`) (roughly 200,000 tokens). Claude Code defers tool schemas natively, but it is **unconfirmed** that Claude Desktop (the user's real client, through `panel/tools/stdio-relay.cjs`) does, so a conversation there might pay all of it. Hence a small `core` list that is opt-in per relay, and the full list unchanged for everything else.

- **Choice (changed 2026-11-08: core is the default for every relay client but Claude Code).** `CHROMA_AE_MCP_TOOLSET` in the relay's environment still wins when it is set (`core`, `full`, empty = full; anything else is full with one line on stderr). When it is unset, every client gets core except the names in `FULL_CLIENTS` (today only `claude-code`, case-insensitive), which get full; an unknown name or no clientInfo gets core; before an initialize it is core. The offline initialize (AE closed) follows the same rule, so it carries the cached core `instructions` only for core. The relay sends `X-Chroma-Toolset: core` on every request when core (the service is stateless; full sends nothing) and `X-Chroma-Client: <name>` (printable ASCII, 40 characters) once the client is known. It logs the decision once on stderr (the host's MCP log): `toolset core (default core); client "local-agent-mode-chroma-ae"`, with the reason `env`, `client <name>` or `default core`. A live check by the maintainer found that the Microsoft Store build of Claude Desktop sends `local-agent-mode-chroma-ae` (apparently `local-agent-mode-<server name>`), not `claude-ai`, which is why the rule now gives core to every client except the listed full ones instead of matching Desktop's name. Cursor and Codex now get core through the relay; Claude Code over HTTP (no relay) still gets full from the server. `panel-entry.ts` `handleHttp` reads the header and passes `{ toolset }` to `handleRpc`; an unknown value is full, with one `warn` line in `service.log`. An older panel ignores the header, and the relay then passes its full list through without filing it as the core cache.
- **Changed again 2026-11-27: core is the default for every client, Claude Code included.**
  - The server's own default (no header, empty or unknown) is core.
  - The relay sends its choice on every request, full included, and `FULL_CLIENTS` is gone.
  - Measured with Claude Code 2.1.332 over HTTP (`claude -p`): the full list sent all 136 schemas with every request (about 143k tokens). A one-line question cost $2.35, against $0.27 with core.
  - The task bench (`qa/bench`) passed 15/15 on core. The core list stays at its 34 tools.
  - Full is `X-Chroma-Toolset: full` over HTTP, or `CHROMA_AE_MCP_TOOLSET=full` through the relay.
- **Core.** `server/src/toolsets.ts`: `TOOL_GROUPS` (14 groups, every tool in exactly one), `CORE_TOOL_NAMES` (33 since `ae_import_assets` joined it), `trimSchema` / `trimToolDescription` (derived from the real definitions: the first sentences, property text cut to one clause, hand overrides in `CORE_DESCRIPTION_OVERRIDES`; structure untouched, no `$ref`), `coreInstructions()` (the safety text once, the three tools, the group index) and the BM25 search index. `server/src/meta-tools.ts`: `ae_search_tools`, `ae_get_tool_schema`, `ae_invoke_tool`. `server/src/tool-call.ts`: `callTool`, the one dispatch path (validation against the full Zod schema, handler, `formatToolResponse` / `formatToolError`, the `tool X ok|failed` service-log line). `mcp-rpc.ts` `tools/call` uses it for real tools and `callMetaTool` for the three; `tools/list` and `initialize` branch on the toolset.
- **Name lookups checked** (the inner tool name must be what everything sees): grep for `toolName`, `params.name`, `TOOL_MAP`, `ALL_TOOLS`, `ctx.log` and `.tool` over `server/src`. The dispatcher hands a handler only `(args, ctx)`, never a name, so receipts, `autoCheckpoint(ctx, guard, "<tool>")`, the bridge's `toolName` option (quarantine entries, the session bridge hook), `runGuardedWrite` and the checkpoint log line all use constants inside the tool. The one name taken from the request is the service-log line in `callTool`, and `ae_invoke_tool` writes no line of its own on success (only when it fails before dispatch), so `parseToolLine` in `panel/client/common.js` (tiles, reply-time chart, Log) sees `tool ae_get_comp ok`. `deliver.ts` and `multicomp.ts` look tools up in `ALL_TOOLS` themselves and are unaffected. `server/src/index.ts` (the dev stdio server) is unchanged: full list only.
- **Relay.** The tools cache is per toolset: `relay-tools-cache.json` (full, same name as before) and `relay-tools-core-cache.json`. No fallback from core to the full cache while AE is closed. The core `instructions` are cached in `relay-instructions-core-cache.json`, so the offline `initialize` still carries them.
- **Registration.** `register.cjs`: a new Claude Desktop entry (and the Copy text) still gets `env: { CHROMA_AE_MCP_TOOLSET: "core" }` (explicit, harmless); Claude Code, Cursor and Codex do not, and Cursor and Codex get core through the relay by default (see Choice above). An existing entry with no variable now gets core through the relay, so `desktopState` reports `unset` with the meaning "core by default; `CHROMA_AE_MCP_TOOLSET=full` for all tools" and the panel keeps **Use the core toolset in Claude Desktop** for it, because the button is the one-click way to pin core (its text says the entry should get core by default, that the button backs up the config and pins core in it, and that `CHROMA_AE_MCP_TOOLSET=full` lists all tools). The panel (`panel.js`, `index.html` `write-desktop-btn`) has a real Desktop action: with Desktop chosen under Register with, **Add to Claude Desktop (core toolset)** for a missing entry, or **Use the core toolset in Claude Desktop** for an entry with no variable; both call `setRegistered("claude-desktop", true, { toolset: "core" })`, which merges into the existing entry (other env and keys kept, a value the user set never overwritten), writes `<file>.chroma-bak` first and tells the user to restart Desktop. A plain re-registration never re-adds core to an entry that lacks it (an entry that never had it and one where the user deleted it cannot be told apart, so the safer choice is to leave it). `status()` carries `toolset` for Desktop (`desktopState`).
- **Repair round (review findings).** `ae_search_tools` `pattern` is a literal fragment (a regex hung the single thread on `^(([a-z_]+)+)+!`); `offset` pages; every reply, with `more`/`next` included, stays under 20,000 characters (a lone oversized schema is dropped with `schema_omitted`); names are capped at 80 characters and flattened before they reach a message or the service log; the three meta schemas are strict; `ae_get_tool_schema` stops adding tools past 40,000 characters (`omitted`); `group` uses `hasOwnProperty`; untyped values (`{}` from unions, records, literals, and arrays of them) keep 250-600 characters of description, enums and typed values keep 64; the `ae_run_jsx` core text no longer claims the lint refuses `app.executeCommand` (a test pins every refusal it claims to `lintJsxSafety`). Descriptions that used to end in `...` are hand-written. The invoke path is one tool to a host: per-tool approvals apply to `ae_invoke_tool`, not to what it calls.
- **Budget.** `test/toolsets.test.ts` pins the core `tools/list` JSON plus the core `instructions` at 84,000 characters at most (instructions under 4,000; it was 75,000, and 80,000 was planned but the measured total with `ae_import_assets` was 81,679; now 82,210 of 84,000), measured from `handleRpc`, the function the service calls.
- **Not confirmed.** Whether Claude Desktop defers tool schemas by itself; that is the only reason `core` exists. Whether a host refuses `tools/call` for a name it was not listed (`ae_invoke_tool` is the safe route either way, and the instructions say so). No tool returns an image content block today (every result is text), so the test for an image-bearing result uses a fake tool; `ae_invoke_tool` returns the same object `callTool` builds, so a future image block passes through unchanged.
- **Checked:** build, `tsc --noEmit`, vitest, bundle, `lint-jsx`, `check-bundle` on the current Node and on 17.7.2. **Nothing here has run in After Effects or against a real Claude Desktop.**

## Render in After Effects, 2026-11-07 (`feat/render-in-ae`)

Why: aerender (`ae_aerender_start`) fails to start on this PC most of the time (see "Open problem: aerender" below), and the only other way to start a render, `RenderQueue.render()`, is refused in `ae_run_jsx` because it blocks the bridge. Agents therefore told the user to press Render. Now they call a tool.

- **`ae_render_queue_render`** (`server/src/tools/ext/rqrender.ts`, host `rqeditRender` / `rqeditRenderResult` in `panel/host/ext/rqedit.jsx`): starts AE's own render of the queued items and RETURNS AT ONCE with a job id. A read inside the queue lease first refuses a queue that is rendering, nothing QUEUED, an output with no file, a missing folder, or an existing file (unless `overwrite`; nothing is ever deleted or created). It renders the open project as it is (unsaved or dirty is fine: one advantage over aerender). A background promise then sends one long mutating evalScript (`render()` only returns when the render ends; `max_hours` 1-48, default 12) and holds the queue lease for the whole render. No undo group, no checkpoint.
- **`ae_render_queue_render` `item_indexes` (+ `comp_ids`)**: `RenderQueue.render()` renders EVERY QUEUED item, so a call can name the ones to render. `planStart` refuses an index that is missing, not QUEUED or another comp, and judges only the chosen items; the other QUEUED items become the job's `restore.held` (index, comp id, output files), saved in the job record BEFORE anything is changed. Host `rqeditHold` (one undo group) unchecks them and a SEPARATE read confirms only the chosen items are QUEUED (else `rqeditRelease` puts back what changed and the call is refused with `hold_failed`; the record is dropped when that rollback is clean). `rqeditRender` gets `expected_queued` and refuses if the count differs. After the render, also when it failed or was stopped, `rqeditRelease` (a separate evalScript, behind the gate) checks the Render box again only on items that are still UNQUEUED at the same index with the same comp id and output files, and a read-back confirms; the job reports `restored` and `not_restored` (`changed`, `moved` with `now_at`, `gone`, `already_queued`). If AE died or the outcome is unknown nothing is restored automatically: the record keeps `restore.state: pending` (survives a restart) and `ae_render_queue_render_status` returns `restore_pending` and `restore_how` (inspect, then `ae_render_queue_edit` with `queued: true` per item that still matches). Chosen over an automatic restore on the next call because a restore after a crash would write to a queue the user may have changed meanwhile. Not measured in AE: that `render = false` on a QUEUED item reads back UNQUEUED, and that `render()` then skips it (see `qa/LIVE-CHECKLIST.md` A).
- **`ae_render_queue_render_status`**: a Node-only read (no evalScript): state, elapsed, per output exists / bytes / mtime / frame count, popups through `listBlockingDialogs({ screenshots: false })`. After the end the item statuses and `ae_verify_render`.
- **The render gate** (`server/src/render-gate.ts`): while the render runs AE cannot answer, so every other eval is refused at once with a `queued`-kind BridgeError ("After Effects is rendering (job X, started ...)"), at two doors: `SingleWriterQueue.acquire` (callHost, `runGuardedWrite`, every `ctx.queue.run`; waiters already queued are dropped) and `evalRaw` of both transports. Nothing is sent to AE, nothing is quarantined, nothing counts as an applied write. `ae_status` answers with the render state; `ae_diagnostics` reports `render_gate`; the asset watcher skips quietly; the session bridge hook leaves the render's own eval alone. The render eval has no quarantine on timeout and no write-ahead record (it changes no project data).
- **Timeout**: the job reads `unknown`, nothing is resent or stopped, and the gate stays shut (state "unknown") until the panel service reports nothing in flight (`serviceInfo().inFlight === null`), then lifts and notes that the statuses were never read.
- **Still rendering / stuck gate**: if the read-back says the queue or an item is RENDERING or WILL_CONTINUE, the gate stays shut and the read repeats (5 s, up to 30 min), then the job reads `unknown` with a gate the idle probe does not lift. The refusal message and the status tool say that restarting AE clears a gate AE no longer needs; the panel footer shows a user-only "Clear render lock" button (two clicks, `POST /admin/clear-render-lock`) only while the gate is shut. Only the panel service runs the tool (`ctx.serviceInfo`); `POST /eval` is refused while the gate is shut; a queued aerender / batch spawn is held by the aerender start gate meanwhile. The start check also refuses more than 100 QUEUED items or a cut-short read, NEEDS_OUTPUT items checked to render, duplicate outputs, and outputs a running aerender job or batch is going to write. After the read-back the session baseline is re-taken so the next write does not report the render as the user's change.
- **Restart**: jobs are in `<data dir>/renders/rq-render-jobs.json`; one still "running" when a service starts is `lost` ("look at After Effects").
- **`ae_render_queue_render` `engine: "media_encoder"` (opt-in, built, not live-tested)**: renders in Adobe Media Encoder so AE is not locked. The agent must have asked the user and pass `user_confirmed: true` (else `user_confirmation_needed`, with what to tell the user: AE stays free; Media Encoder renders the SAVED project; it may take a moment to open). Media Encoder must be installed (checked from Node: `Adobe Media Encoder*` under `%ProgramFiles%\Adobe` or `/Applications`; `rqrenderDeps.ameInstalled` is the test seam; else `ame_not_installed`, before any read or write). Refused too when the project is unsaved or dirty (`project_unsaved`, `ae_save` first; uses the guard's `dirty`) and when `renderQueue.canQueueInAME` is false or missing (`ame_unavailable`; host `rqeditAmeState`). Same pre-checks as the AE engine. Host `rqeditQueueInAme` calls `queueInAME(start_now === true)`: the DEFAULT `start_now: false` only queues the items in AME (job state `queued_in_media_encoder`; the result tells the agent to ask the user to check the preset and format in AME's queue and press Start) because AME applies its last-used preset and a long ProRes render coming out in another format would be costly; `start_now: true` starts AME's queue (`handed_to_media_encoder`; only when the user said the format does not matter, or once a live run showed AME keeps the output module's format) (AE Scripting Guide: added in AE 14.0 / CC 2017, needs Media Encoder CC 2017 11.0+, returns nothing, and AME "applies the most recently used encoding preset"; `canQueueInAME` is documented only as "there are queued render items"). It returns at once, so the tool runs it inside the call under the queue lease and sets NO render gate: `handOffToMediaEncoder` then reads the item statuses (separate evalScript, kept as `ame_item_statuses`) and, with `item_indexes`, releases the held items in another. The job record gets `engine: "media_encoder"`, `state: "handed_to_media_encoder"`, `handed_at`. `ae_render_queue_render_status` reports each output's exists, bytes, mtime and `grew_since_last_check` (null on the first call; the module's `lastSeen` keeps the bytes per output) and `other_extension_files` (at most 10 files with the same base name and another extension that appeared or changed after the hand-over, since AME's preset may write another format), and never says finished: confirm with `ae_verify_render` once the file stops growing. A job left `running` by a restart during the hand-over reads `unknown`; a handed-over job survives a restart as it was. `ae_run_jsx` still refuses `queueInAME`. Offered only when aerender did not start, a long render would lock AE, or a long H.264 render (one ran AE out of memory).
- **Texts**: the `ae_run_jsx` lint, its description, the skills text and the aerender "never started rendering" message now name `ae_render_queue_render`. `renderQueue.render` stays refused in `ae_run_jsx`.
- **Checked**: build, unit tests (a fake bridge whose render eval resolves later, the gate, no quarantine, a failed read-back, a timeout, a restart, status without evalRaw) and the JSX lint. `qa/smoke-mcp.mjs` has an opt-in step (`CHROMA_SMOKE_RENDER_IN_AE=1`). **Nothing here has run in After Effects.** The panel bundle (`panel/client/mcp-bundle.cjs`) was not rebuilt: run `npm run bundle` in `server/` before installing.
- **Not measured in AE**: see the `rqrender` entry in the list of behaviours relied on but not measured (further down).

## Captions branch, 2026-11-06 (`feat/captions`)

Caption standards, QA, export and transcription, built on the captions tools. Build, 4969 unit
tests and the JSX lint (0 issues) pass; 177 tools in 54 groups. **Nothing here has run in After
Effects yet.**

- **Planner and standards** (`server/src/caption-standards.ts`, `caption-plan-options.ts`,
  `caption-rules.ts`, `caption-cleanup.ts`, `caption-formats.ts`): `ae_captions_plan` groups words
  into captions to a standard (`netflix_adult`, `netflix_kids`, `bbc`, `dcmp`, `social_9x16`),
  fixes what breaks it (`fix: false` only reports), and takes shot changes (`cut_times`), clean-up,
  social chunking (`max_words`, `single_word`), speakers, SDH and grammar-aware line breaks.
- **QA and export** (`server/src/caption-qa.ts`, `tools/ext/captionsio.ts`): `ae_captions_qa`
  lints a .srt, .vtt, plan or the comp's caption layers (read-only). `ae_captions_export` writes
  SRT, WebVTT or TTML (IMSC 1.1 text profile) and reads the file back to check the cue count.
- **Transcription** (`server/src/transcribe.ts`, `tools/ext/transcribe.ts`): `ae_transcribe` sends
  a comp's audio, or a file, to ElevenLabs Scribe and writes the raw response to a transcript file.
  It uploads client audio to a third-party US service, so it needs `confirm_upload: true`.
- **`ae_captions`** (`tools/ext/captions.ts`, `panel/host/ext/captions.jsx`): modes `layers`,
  `single`, `words` and `template`; looks `pop`, `pill_slide` and `fill_sweep`; speaker colours;
  `parent_to_null`, `precompose`, `make_template` for a MOGRT.
- **Safe areas, one source of truth** (`server/src/motion-spec.ts`, `PLATFORM_PRESETS`):
  `reels_9_16` is now the box safe on all three apps (1080x1920: x 120-888, y 288-1248). New
  presets: `tiktok_9_16`, `instagram_reels_9_16`, `youtube_shorts_9_16`. These are approximate,
  from ad specs and third-party templates; re-check yearly.
- **Behaviour change:** `ae_captions` on a 9:16 comp now defaults to `reels_9_16` (it was: bottom
  20% clear). `ae_house_style_check`'s reels findings moved with the preset.
- **Guidance** (`server/guidance/captions/`, `server/guidance/motion-director/`): the `captions`
  skill is served as the `captions` prompt and resources (`chroma-ae://guidance/captions/...`);
  `node scripts/sync-guidance.mjs` now syncs both skills. The motion-director `## Captions`
  section was rewritten in our own words (the original was close to HyperFrames, Apache-2.0) and
  now points to the captions skill. HyperFrames is credited in `server/guidance/motion-director/NOTICE.md`,
  and `ATTRIBUTION.md` gains sections 3 and 4.
- **How it was checked:** build, 4969 unit tests and JSX lint (0 issues). Host JSX ran against the
  fake AE DOM only. ElevenLabs was never called (HTTP mocked).

- **Live-test fixes, 2026-11-06 (After Effects 26.3)** (all covered by unit tests on the fake AE; the live
  behaviour is unverified):
  - `ae_captions` **`fit`** (`server/src/caption-fit.ts`, `captionsFit` in `captions.jsx`): layers and
    single mode. The write is read back in a separate evalScript; a caption measured wider than the safe
    area (centred text: the frame less twice the wider margin, less the box padding) is re-broken with
    `breakLines` at the characters per line its pixels per character allow (up to `max_lines`; in single
    mode up to the tallest caption, since the layer is placed for it), measured again, then scaled down
    (floor 70% of the base size, kept as a warning beyond). Result: `refit: [{ name, action, from, to }]`,
    `fit: { passes, receipts_ok }`, the final `outside_safe`. Not for words, template, or look
    `pill_slide`; `fill_sweep` is only scaled. `fit` = `rebreak` | `shrink` | `none`; default both in that
    order. Paragraph (box) text is skipped. `ae_captions_qa` from layers now reads with the same margins
    as `ae_captions` (a 9:16 comp's reels box).
  - **Stutters**: `the, the` now collapses (comma only; emphatic words such as `no, no` and `very, very`,
    and sentence ends, stay).
  - **Template mode**: `make_template` sizes the text from the target comp (6% of its short side), takes
    `lines` (default 2) and grows a comp too short for them; instances are moved so the template's caption
    sits where layers mode puts it (bottom of the safe area, or `layout.position`) whatever the line
    count, and a warning says when the template comp would cut a caption's lower lines off at its edge.
    Line breaks go in as `\r`. The cause of "only the first line shows" was the template comp's bottom
    edge cutting the lines below the first baseline; unverified live.
  - **Social chunking**: a full `max_words` chunk may take one extra word or pass its last word on to
    the next chunk to avoid a weak end, prefers punctuation and pauses, and avoids a chunk that cannot
    stay up the minimum time; the fix pass may merge up to `max_words + 1`.
  - **`ae_captions_qa` without `frame_rate`**: inferred from the cue times (lowest of 23.976, 24, 25,
    29.97, 30, 50, 59.94, 60 that every time sits on within 1 ms); `frame_rate_inferred` says so. When
    none fits, 24 fps with a half-frame gap tolerance (and a warning).
  - **`ae_transcribe` with `comp_id`**: `captionsAudioSource` (read only) checks that the comp has one
    audible footage layer with no time remap, stretch, effects or Audio Levels change; then the file is
    uploaded directly (`source: "footage_file"`, `offset` = the layer's start time, `audible_in_file`
    when the layer trims it, passed on in `next` as `from_s`/`to_s`). `footage_shortcut: false` forces
    aerender; the reasons for skipping come back as `footage_shortcut_skipped`.
  - **Words mode spacing**: `sourceRectAtTime` measures ink, which ignores trailing spaces and starts at
    each glyph's left side bearing, so ink widths (and ink widths of prefixes) never added up to the typeset
    line. `measureLineAdvances` (`captions.jsx`) now measures, in ONE layer (left justified, same style and
    time, text put back): the sentinel "|" alone, each word alone (its left bearing) and every prefix as
    "w1 .. wk |"; prefix less sentinel is the advance of the words and spaces before it (the sentinel's
    bearing and the first glyph's cancel). A word layer's text origin = line origin + that advance, and the
    line is centred/justified by its advance width, so gaps are the typeset ones whatever the glyphs'
    bearings. The measured space is only the fallback (with a warning). The `reels_9_16` rail warning in
    words mode is real: the union of the word layers' bounds is judged, and a centred caption wider than
    600 px on a 1080 frame reaches past 72% of the width.
  - **Words mode re-chunk (stale measure)**: AE answers `sourceRectAtTime` with the previous text's rect in the script that changed the text, so a re-run that re-chunked (max_words 3 -> 4) laid reused word layers out from stale widths and garbled the render (a second identical run was clean). Now a caption whose word layers differ in count or text from the new words gets all-new word layers (the old ones are removed at the end and listed in `removed`; `created`/`removed` stay truthful); identical captions keep their layers. Cost: a hand-restyled word layer of a changed caption is rebuilt in the base style. Test: `host-jsx-captions-rechunk.test.ts` (models the stale measure).
  - **Descender tolerance**: words mode `outside_safe` (union box) allows 0.3 x the word layers' font size
    below the safe bottom, as layers mode did; `caption-fit.ts` exports `DESCENDER_SHARE` and the fit
    judges the same way (width only). `outside_safe` entries from `fit` carry `reason`: `too_wide` or
    `position` (a flag that is not about width: lines or placement).
  - **Planner, short chunks**: with `fix` on, a caption under the minimum duration (or over max cps) that
    cannot grow into a gap merges with the better neighbour (same speaker, no cut; the cleaner break at the
    far side) even past `max_words`, up to `2 x max_words` and the standard's lines and characters per
    line: change `action: "merged_over_max_words"`, rule `min_duration` or `cps`. Judged at the out-time
    `enforceGaps` will leave (it used to drop a caption under the minimum after the merge pass). Not for
    `single_word`.
  - **Template fit** (`fit` not `none`, template mode): `captionsTemplateMeasure` (host; one undo group)
    adds a temporary text layer to the template comp with the template's caption text document, sets
    each caption's lines in it, reads `sourceRectAtTime` and removes the layer, so the template is left as
    it was. Node (`fitTemplateCaptions`) compares the widest line (times the caption layer's scale) with
    the template comp's width less its box padding; wider captions are re-broken (up to `max_lines` /
    the standard's lines, and no more than the mapped line fields) BEFORE the write, measured again, and
    still-too-wide ones come back as `template_overflow: [{ name, width, template_width }]` with a warning.
    Result: `refit` (action `rebreak`), `template_fit: { method, template_width }`. If the temporary layer
    cannot be made it estimates from the sample text's pixels per character (`method: "estimated"`).

**Unverified live (check in AE)**

- Words mode layout: `sourceRectAtTime` right after setting the text and the sentinel-based advances
  (gaps equal between all pairs, e.g. "Rover Defender", "hero shots"); the left-justified bearing.
- Template fit: the temporary text layer in the template comp (added, measured, removed; one undo step)
  and that its widths match the instance on screen (animators, expressions or scale on the template's
  text change the real width); a template with several text layers measures with `Caption` or the first.
- `fit`: the second `captionsRead` after `captionsFit` sees the new text and size; a very wide display
  face at the floor size; the box layer following a rebreak.
- `ae_transcribe` footage shortcut: `FootageItem.file` and `File.exists` on real footage, solo and
  mute rules, and an audio layer from a video file.
- Template mode: Essential Properties on a fresh precomp instance, the controller names, and
  `startTime`/`in`/`out` with a short template comp.
- `parent_to_null`: world positions.
- `precompose`: the return value, and a re-run into the precomp.
- Looks: fractional Index selectors for `pop`; Characters Excluding Spaces and line breaks for
  `fill_sweep`; pill position in parent space; `setTemporalEaseAtKey` dims.
- `fauxItalic` on keyed Source Text.
- `make_template`: controllers via `addToMotionGraphicsTemplateAs`, and a Fill effect surviving
  into Premiere.
- `ae_transcribe` against the real ElevenLabs API: model `scribe_v1`, field names, response shape,
  and the Windows User environment variable lookup (check with `reg query`).

**Deviations from the plan**

- `ae_captions_export` default file name is `captions.<ext>`, unless the comp is the active comp
  (`captionsRead` returns no comp name).
- Transcription runs on the whole comp.
- Clean-up defaults (music tokens, 0.05 s) apply only when a `cleanup` object is passed.
- Grammar-aware line breaks are on by default. This changes some existing line breaks.

- **Review:** two fresh Sonnet reviewers (planner/timing/exports; host JSX/ES3/undo rules), each given
  the diff only, then two fix rounds. Planner: a later cut undid an earlier cut's snap; linger and gap
  closing carried captions across a cut; in-times snapped onto a cut after their words had ended
  (overlaps, zero gaps); ae_captions planned on an assumed 24 fps grid (now reads the comp's rate);
  single_word split names; "I." missed in sentence case; strip_punctuation glued "and/or"; any short
  word after a number counted as a unit; hyphen pairs ignored max_words; QA warned on captions that
  end before a cut; sound-events-only transcripts were refused. A 12,000-transcript fuzz (all
  standards, five frame rates, random cuts) finds no overlap, short gap or unreported straddle. Host:
  a read of a layer after precompose moved it ("Object is invalid" inside the undo group); animator
  groups held across remove(); words mode ignored new line breaks; stale speaker colour/italic on
  re-runs; a moved control null shifted parented captions (now refused); template fields validated
  after earlier instances were changed (now before); pop wiped user keys (now refused); unbounded name
  lists. The fake AE can now invalidate stale references (`strictRefs`).

## Motion guidance branch, 2026-11-06 (`feat/motion-guidance`)

Items 1-5 of `docs/MOTION-RESEARCH.md`, built by five Sonnet agents in separate worktrees, then
reviewed by four fresh Sonnet reviewers and fixed (four fix rounds). Build, 4660 unit tests and
the JSX lint pass; 174 tools. **Nothing here has run in After Effects yet.**

- **Motion spec** (`server/src/motion-spec.ts`): a project's motion language as numbers, stored as
  the brief's `motion` field (`ae_brief`). Registers `ui_micro`, `brand_film` (default),
  `energetic`, `handmade` supply the defaults. `loadMotionSpec(ctx)` (brief.ts) reads the open
  project's spec; a malformed stored spec keeps its valid fields and returns a `warning`.
  `motion` merges one level deep; `motion: {}` clears it.
- **Prompts and resources**: `mcp-rpc.ts` serves the chroma-motion-director skill as MCP prompts
  (`motion_director`, `motion_review`) and resources (`chroma-ae://guidance/motion-director/...`).
  The text is in `server/guidance/motion-director/`, compiled into
  `server/src/guidance/content.generated.ts`; `node scripts/sync-guidance.mjs` refreshes both from
  `~/.claude/skills/chroma-motion-director`, and a test fails when they drift. The stdio relay
  advertises the same capabilities while AE is closed and serves cached prompt and resource lists
  (one cache file per list). After a list reply it also fetches every resource and prompt into
  `relay-contents-cache.json` (each prompt twice, once with a marker argument), so
  `resources/read` and `prompts/get` work offline with exactly the panel's text.
- **`ae_motion_review` choreography** (`choreography.ts`): ease monotony, entrance and exit
  direction, exit/entrance ratio, a move on a layer's first frame, stagger spread and evenness,
  density, landed text still moving, long tweens, and overshoot on opacity, colour or counting
  numbers. A real stagger counts as one gesture for monotony and density; cameras, lights and
  nulls are skipped for direction checks; position or scale overshoot up to 2 % stays info.
  Overshoot keyed by hand (0 -> 115 -> 100: a key past where the move settles, then a return of
  at most 35 % of the move) is measured too, one finding per key.
- **`ae_timing_check`** (new, read-only; `timing.ts`, `host/ext/timing.jsx`): unread lines,
  dead stretches, blank first frame (renders one frame), audio-free stretches over 15 s, and
  on-screen numbers or names not in `motion.facts` (P0 only for an unapproved price or
  percentage). Host reads are capped (500 layers, 3000 properties, 20000 keys); a capped layer
  counts as changing from the cut-off, so it never invents a dead stretch. Any enabled expression
  marks its layer as changing (a known false negative).
- **`ae_house_style_check`**: `platform` presets (title_safe, landscape_16_9, reels_9_16 with the
  bottom UI band and right rail, promo_9_16, feed_4_5, square_1_1) for text and logo layers
  (footage, precomp, shape or solid named with the word "logo"). The text-size check stays off
  unless `min_font_size`, a platform, or the brief's `min_text_pct`/`platform` asks for it, so
  existing results don't change.

Checked live on AE 26 (PRISM, 2026-11-06): the three checks on 16:9, 9:16 and a choreography
test comp, with and without a brief `motion` block; prompts and resources over HTTP; the relay
with AE running and closed. The live run found the keyed-overshoot gap and the offline-read gap,
both fixed above and re-checked in AE. Test project: Dropbox
`ClaudeProjects/chroma-ae-mcp/_work/live-check-motion/`.

## Live smoke, 2026-11-05 (read this first)

`qa/smoke-mcp.mjs` ran on After Effects 26.2.1 on Windows, on a generated scratch project. Four runs: 112 of 501, 466 of 522, 518 of 527, 519 of 526. So statements below that a tool "has not run in AE" are out of date for what the smoke covers. The smoke checks that tools work and read back correctly; it does not judge how good a result looks, and it uses no real footage, so tracker, clean plate, grain and colour match quality on real shots is still untested.

What the live runs found that the fake AE could not show:
- ExtendScript refuses ES3 reserved words that node:vm accepts (`var short`, an unquoted `delete` key). One such file used to stop every later ext file loading; the service now loads each file in its own try/catch and the linter refuses them.
- Removing the last Time Remap key hides the property, so new keys are written before old ones go.
- AE pre-lists hidden children (text selectors, stroke dashes): `canAddProperty` tells what must be added first.
- Dropdown controls have a per-instance `Pseudo/@@` match name: recognise them by `isDropdownEffect`.
- Renaming an effect by script does not update expressions; `autoFixExpressions` only takes bare names.
- `exportAsMotionGraphicsTemplate` opens a modal dialog for fonts not from Adobe Fonts.

**Lead on the aerender problem (2026-11-05, PRISM, AE 26.3):** four manual aerender runs all started and opened the project in 7-29 s, but in 3 of 4 aerender exited and left its `AfterFX.com` engine idle (0 CPU, about 2.4 GB) for good. The gate waited 120 s for such an engine and then failed the next job, and a fresh aerender started beside an idle one may be what hangs. The server now ends a job's own engine 10 s after its aerender exits (`ENGINE_EXIT_GRACE_MS`). Not tried yet: a second aerender started while an idle engine is alive, which would confirm the cause.

**Open problem: aerender.** The 7 remaining failures are all aerender jobs that never start rendering: the log stops at the version line or the launch line, and the `AfterFX.com` engine is idle or gone. In the last run 3 of 7 jobs worked. Most manual runs hung too, including with AE closed, which points away from the MCP's code, but the cause is not proven. Two guesses did not hold: "started too soon after the previous job" and "our service boots inside the engine". It worked on 2026-10-30. Not tried yet: a restart of the machine, and turning off the other CEP extensions the engine loads. Until it is solved, jobs fail cleanly after 3 attempts instead of hanging, and `ae_render_batch` runs one aerender at a time.

AE-painted dialogs with several buttons: since 2026-11-28 any button whose label OCR read on its pill is pressed (Enter for the default OK, Escape for Cancel, a click posted to the dialog's window for the rest; measured on AE 27.0's Project Settings). A button OCR did not read still needs a person. Since 2026-12-02 a click on a label other than OK/Yes/Continue/Cancel/No/Close needs the user's pick (`user_instruction`), labels are compared in any script, and destructive buttons are known in AE's other languages and as OCR misreads them. Crash Repair at startup stays out of reach: the server runs inside AE.

After wave 3, Emre asked for compositing tools: remove something from a shot, track it, fix a single frame and track the fix back. That became wave 4. A coverage audit of the AE Scripting Guide against the tools then found 28 gaps (6 new tools, 22 extensions; its first two defect fixes, `eea1e63`, were committed before the wave 4 commit); Emre chose to build all of them as wave 5. Same branch `feat/roadmap-0.4`, one commit per wave. Emre again decided against a live After Effects test for now. **None of the wave 4 or wave 5 tools has run in After Effects**, and the live smoke run that is coming has never happened: expect to adjust some arguments and checks on the first pass. This section covers:
- what was added;
- how it was checked;
- the AE behaviours the code relies on that nobody has measured;
- what is impossible by script, and what the `ae_run_jsx` lint refuses on purpose;
- what was not done, and what to do next.

Nothing from waves 1 to 5 is pushed or released. The waves 1-3 section below is still right for those waves; its counts stop at 149 tools.

## Where it is

| Commit | What | Tools |
|---|---|---|
| `eea1e63` | Two defects the audit found, committed before wave 4: `ae_mask` told agents to animate a mask path with `ae_set_property` (it does not turn vertex lists into a Shape; it now points to `ae_path_write` with `time`), and the AE 26.5 guide fallback passed a plain object instead of `new GuideOptions()` | - |
| `0db20b2` | Wave 4: compositing, 8 groups | 149 -> 167 |
| `13acae2` | Wave 5: the audit's gaps, 14 groups | 167 -> 173 |

Unit tests: 2406 (78 files) -> 4373 (96 files).

Each wave 4 group has the usual three files (`panel/host/ext/<group>.jsx`, `server/src/tools/ext/<group>.ts`, `server/test/ext-<group>.test.ts`). The wave 5 groups mostly extend files that already exist.

**Wave 4** (`planar`, `patchcheck`, `stabilize`, `cleanplate`, `inpaint`, `mattes`, `patchfit`, `screenrep`)

| Group | Tools |
|---|---|
| planar | `ae_track_multi`, `ae_track_read`, `ae_track_apply` |
| patchcheck | `ae_patch_check`, `ae_region_stats` |
| stabilize | `ae_stabilize`, `ae_stabilize_roundtrip` |
| cleanplate | `ae_cleanplate_pick`, `ae_cleanplate_setup` |
| inpaint | `ae_inpaint_plate` |
| mattes | `ae_mask_follow`, `ae_garbage_matte`, `ae_caf_prep` |
| patchfit | `ae_patch_color_match`, `ae_patch_grain`, `ae_patch_finish` |
| screenrep | `ae_screen_corners`, `ae_screen_replace` |

`ae_track_point` keeps its behaviour. `planar` and `patchcheck` were built first because the rest use their tracker, track store and region maths.

**Wave 5: new tools**

| Group | Tools |
|---|---|
| projectitems | `ae_create_comp`, `ae_project_items` |
| projectsettings | `ae_project_settings` (and `import_swatches` on `ae_brief`) |
| view | `ae_view` |
| timeline | `ae_keyframes_transform`, `ae_detect_cuts` (and extensions of `ae_get_keyframes`, `ae_remove_keyframes`, markers) |

**Wave 5: extensions** (no new tool)

| Group | What changed |
|---|---|
| w5core | `ae_run_jsx` and skills get a safety lint; `ae_save` gets `save_as` and `increment`; `ae_status` gets `detail`; `ae_get_layer_props` gets `meta`; `ae_set_property` takes path and marker values, checks fonts and puts expression errors in the receipt |
| w5render | `ae_aerender_start` renders a queue item (`rq_index`) or the whole queue; `ae_render_queue_edit` sets the queued flag and removes items; batches take `queue_items` |
| w5layerops | `ae_layer_ops`: split, replace source, separate or unify Position, solid changes, more switches |
| w5compsettings | `ae_comp_settings`: name, anchored resize, pixel aspect, frame rate, drop frame, length, trim to work area, guides on 26.5 |
| w5animate | `ae_set_text` typography, paragraphs and box options; `ae_import_footage` `import_as` and `range`; `ae_set_keyframe_ease` per-key flags; `ae_replace_footage` `reload` |
| w5fonts | `ae_fonts` search, check, replace; font and glyph checks in the text tools and `ae_preflight`; `ae_measure_text` lines |
| w5masks | `ae_mask` and `ae_text_animator` options |
| w5shapefx | `ae_set_effect` move, duplicate, popups by label, input layer and stage; `ae_shape` strokes, gradients, groups; `ae_path_operator` operators; layer-style route in `ae_add_effect` |
| w5scene3d | `ae_create_layer` lights and parametric meshes; `ae_camera_rig` retunes a camera; `ae_scene_3d_report` lights and models |
| w5props | `ae_get_layer_full` opt-ins; `ae_validate_expressions` `fix`; `ae_purge_unused` `consolidate` and `reduce_to_comp_ids`; Essential Graphics media slots; `ae_render_templates` `save`; `ae_batch_set` paths and markers |

**Shared pieces these waves added or lean on:**
- `server/src/tools/ext/planar.ts`, `planar-math.ts`, `region-math.ts`: the track store (`loadTrack`, `saveTrack`, `resolveTrackSource`), `withIsolatedPlate`, `resolveEffectParams`, `blurrinessFromSigma`, `platesFolderFor`, `createRenderBudget`, `layerSpaceMatrices`, `trackSummary`, `drawTrackSheet`, the homography, region, ring and noise maths. All the wave 4 groups import them. Rules for using them are in `docs/BUILDERS.md`.
- `panel/host/ext/planar.jsx`: `planarIsolateBegin` / `planarIsolateEnd`, `planarLayerSpace`, `planarWriteRaw`, `planarApply`, `planarRead`, `planarEffectSlot` (colour, degrain, blur, pin, motion blur order on a patch layer), `planarKeys`, `planarComp`.
- `runGuardedWrite` takes `undoable: false`: the write is logged as an agent write, but `ae_session_changes` does not list it as an undo step. Used by `ae_fonts` replace and `ae_render_templates` save.
- `scripts/lint-jsx.mjs` also refuses any non-ASCII character in `panel/host/**/*.jsx`.
- `core.jsx` has `statusDetail` and `fontsResolve`, and the helpers `propertyPath` / `resolvePropertyPath` that give `ae_status`, `ae_view`, `ae_keyframes_transform` and `ae_set_property` the same property paths. `session.ts` has `noteUiWrite` for UI-only writes (`ae_view`).
- `ae_save` `save_as` and `increment` move the open project to another file; the session tracker is told.

## What the tools keep on disk

- Data dir `tracks/`: the planar track store, `<track_id>.json`, the 500 saved or read most recently kept. Re-basing never overwrites a stored track (a track re-based on another `ref_time` is saved under a new id); `continue_track_id` adds frames to its own file.
- Data dir `patchfit/`: the state of a chunked `ae_patch_color_match` (`continue_id`), newest 50 kept.
- Data dir `frames/`: the contact sheets, previews and graphs the compositing tools render (as the older frame tools do).
- Next to a saved project, `<name> chroma plates/`: the stills `ae_cleanplate_setup` renders and the PNGs `ae_inpaint_plate` writes (and its preview). Never over an existing file (` 2`, `_2` is added). Needs a saved project; the folder is made only after the guard has passed.
- Temporary comps while a tool runs: `_chroma_plate_...` (the isolated plate) and `chroma-patchcheck-copy ...`. Removed in the same call; if a removal fails the result says so and names the comp.
- `<project>_vNNN.aep` from `ae_save` `increment`; `_mcp_backups/` also holds the copy `ae_save` makes before a `save_as` overwrite.

## How it was checked

- **Builds:** Sonnet agents, one per group, from a written spec each. The specs for wave 5 came from the Scripting Guide audit. Each group came with a handoff (tools, smoke steps, README rows, unmeasured behaviours, edits outside its files).
- **Wave 4 reviews:** Opus checked each group through an AE lens and a server lens, then the groups together with an end-to-end chain check and a shared-code check. 123 issues, 5 of them high. They were fixed, checked again, repaired and confirmed by Opus.
- **Wave 5 reviews:** the same pattern plus a backward-compatibility check of the extended tools: 65 issues, 1 high. Fixed, checked, repaired, confirmed.
- **A repair report claimed tests that were not on disk.** An Opus confirm round caught it. Treat a repair report as a claim, and look at the diff.
- **Tests:** 4373 in 96 files, with the host code run under `node:vm` against `server/test/support/fake-ae.ts`. Many wave 4 and 5 tests patch the fake locally for the members they need (selection, fonts, enums, guides, effects); the fake follows the Scripting Guide, and it is not AE.
- **JSX lint:** `node scripts/lint-jsx.mjs`, 0 issues (61 files, run for this update).
- **Bundle:** `scripts/check-bundle.cjs` over the in-panel MCP at 173 tools, on Node 22 and on AE's Node 17.7.2.
- **Not run in After Effects.** The result fields that exist to show a wrong guess: `read_back` mismatches, `unverified`, `limits_unverified`, `param_table` / `param_tables` (the effect parameter names a tool used and how it found them), `needs_fix`, `sampled N of M frames`.
- **Smoke test:** at the time of writing `qa/smoke-mcp.mjs` has steps for waves 1-3 (144 of 149 tools) and none for waves 4 and 5; those are written as a separate step (see `git log` and `qa/README.md`). Like the earlier ones, they are written from the schemas and have never run.

## AE behaviours relied on but not measured

Each line is a guess the code makes or works around. Where the code can work either way it does, and the read-back reports a mismatch. Deduplicated, and only what the code in `13acae2` still relies on. Grouped by tool group.

**Shared by the wave 4 tools (rendering, effects, keys)**
- `saveFrameToPng` at full size returns the comp's size (the tools scale by image width over comp width; a different size is refused), and writes sRGB display values with colour management on (OCIO, 16 / 32 bpc, linear blending). Bit depth and linear blending are read and reported.
- A render of a fresh `comp.duplicate()` is not a cached frame (`captureCompFrame` retries once with a time nudge). A guide layer, or a layer switched off, is left out of the render.
- Render speed per frame at 1080p / 4K, and every render budget default (track 250 frames / 90 s, patch check 160 / 90 s, region stats 100 / 90 s, clean-plate pick 80 / 120 s, colour match 150 / 90 s), are guesses.
- Tracker settings on real footage: `pre_blur`, the RANSAC distance, the 75% lost threshold for a cut, the search radius capped at 100 px (no pyramid).
- Every threshold in the measuring tools (seam, noise, frozen grain, slip search 16 px, pops, clean-plate scoring) was tuned on synthetic images. Pops report `not_measurable` on shots over about 72 frames unless neighbouring frames are sampled: `every_n: 1` over a short `start` / `end` stretch, or a higher `max_samples`.
- Node 17.7.2 handles the 512 MB inpaint sample budget; run time of inpaint at 1080p / 4K and for holes near the 25% cap; event-loop yields keep the panel responsive.
- `Property.moveTo(index)` exists on effect groups and takes the final 1-based index; `addProperty` appends an effect at the bottom. If `moveTo` is missing the effect stays where it was put and the result says so.
- `setValuesAtTimes` takes `[x, y]` for a 2D Position / Scale and for pin points, and arrays of Shape objects on Mask Shape (about 1000, with feather arrays; without them the tool retries and reports `feather_points_dropped`). New keys are set linear explicitly.
- Hard limits (`hasMin` / `hasMax`) of Position, Scale, Rotation, pin points, Mask Feather and Expansion; a freshly added pin point's limits cannot be read first (`limits_unverified`).
- `Position.dimensionsSeparated` is readable and `ADBE Position_0/_1` exist; separated Position is refused by freeze and clone.
- The `Gaussian Blur` Blurriness is 2.5 per pixel of sigma (`BLURRINESS_PER_SIGMA`), a first estimate to calibrate.

**planar**
- The AE Tracker's match names (`ADBE MTrackers` > `ADBE MTracker` > `ADBE MTracker Pt` > `ADBE MTracker Pt Feature Center` / `... Confidence`), Feature Center in layer space with a top-left origin, Confidence 0 to 100.
- Corner Pin point order (`ADBE Corner Pin-0001..0004` = UL, UR, LL, LR is inferred) and CC Power Pin's point names (Top Left, Top Right, Bottom Left, Bottom Right) with an index fallback; the table used is returned.
- Setting `layer.enabled` on audio-only, camera and light layers (the code skips layers without video).
- A time-remapped or nested-frame-rate plate gives frames on the track's time grid.

**patchcheck**
- `Mask Path` `valueAtTime` returns a Shape (vertices, tangents, closed) in layer space; `maskMode` equals `MaskMode.ADD`; `mask.inverted` exists; sampling 8 steps per segment matches what renders (feather and expansion are not included).
- `sourceRectAtTime` through transforms and parents matches the patch's visible pixels (masked or 3D patches need an explicit `region`).
- A track's `H` maps reference-frame comp px to the frame's comp px, so the region is given as it looks at `ref_time` (tested against stored tracks, not a real Corner Pin).
- `comp.duplicate()` keeps layer indexes (the copy's layer names are checked, a half-made copy is removed); image sizes at lower resolution factors scale the polygons correctly.
- The similarity-fitted slip stays accurate on strongly perspective shots.

**stabilize**
- The Transform effect (`ADBE Geometry2`) and Motion Tile (`ADBE Tile`) parameter names and order (mapped by English display name with an index fallback; the table is returned in `param_tables`), and that a Motion Tile with output above 100% keeps the layer's pixel coordinates.
- A guide layer inside a nested comp is left out of the parent's render and of `saveFrameToPng`. This decides `ae_stabilize_roundtrip`; the fallback `guide_mode: "opacity_switch"` uses a Checkbox Control and an opacity expression `comp(...).layer(...).effect(...)("Checkbox")` that is also unmeasured. Check this first.
- `Layer.copyToComp` returns void and puts the copy at layer 1 of the work comp; undo after `copyToComp` on a layer with effects has crashed AE before.
- `comp.layers.add(workComp)` defaults (start, in, out are set explicitly); Anchor Point on a 2D layer reads `[x, y, z]`; a Stabilize effect keeps its custom name through save and load.
- The residual-motion check is accurate to a few tenths of a pixel on half-size snapshots.

**cleanplate and inpaint**
- Precomposing a time-remapped duplicate keeps its single hold key, and removing every other Time Remap key leaves Time Remap on with one key.
- `importFile` of the rendered or written PNG gets an sRGB interpretation with no premultiply surprise in 8 / 16 / 32 bpc and linear-blending projects.
- A precomp made by `precompose` is centred (the host resets anchor and position); `LayerSamplingQuality.BICUBIC`, `FrameBlendingType.NO_FRAME_BLEND` and `layer.motionBlur` are settable on it (each in a try).
- The index a script-added mask receives (re-resolved by `propertyIndex`); setting `inPoint` / `outPoint` after shifting `startTime` restores a shifted clone's extent.
- The motion-compensated time clone stays aligned on a pan (only the region-centre shift is compensated, not rotation or zoom).
- `FileSource.reload()` raises no dialog and clears `footageMissing`; `FileSource.isStill` is true for an imported single PNG; `Layer.enabled = false` on an unlocked holdout succeeds.
- `saveFrameToPng` of the isolated copy has straight alpha where the plate does not cover the frame (alpha below 250 counts as invalid); `comp.layers.add(footageItem)` of a PNG keeps the source rect equal to the PNG size so mask vertices line up.
- `place_in_comp` `mode: "auto"` only guesses a patch precomp from the word PATCH anywhere in the comp name (set off by spaces, underscores, dots or dashes); use `mode` and `offset_px` for padded work comps and read the rig's pad offset first.
- The temporal fill on real parallax and moving objects (ring gain / offset fit, tolerance 10 gray levels, spread 12) is first-guess.

**mattes**
- A track-matte layer with its video switch off still mattes (documented for 23.0+), one matte layer can feed several targets, a locked matte accepts `setTrackMatte`, and `setTrackMatte` may switch the matte's video off itself (the host sets `enabled` afterwards either way).
- Simple Choker's match names (`ADBE Simple Choker-0002`, then `Choke Matte` by name); `app.effects` lists `matchName` in this host (otherwise the choke is attempted).
- `addSolid` with `comp.pixelAspect` and `moveBefore` put the matte exactly above the topmost target; `Layer.isTrackMatte` reads.
- A script-set work area (shrink, set start, set duration) snaps as expected, and `workAreaDuration` accepts start + duration at exactly `comp.duration` (clamped, restored on failure).
- `MaskMotionBlur` enum names and mask `locked`; `featherTypes` assignment on an existing mask.
- The speed of one `setValuesAtTimes` with up to 100k vertex keys (the cap is 300k points per call).
- Content-Aware Fill's generated layer and folder names ("Fill"; `find_fill` matches loosely and says so).

**patchfit**
- Levels (`ADBE Pro Levels2`) and Exposure (`ADBE Exposure2`) parameter names, mapped by display name (no index fallback for Levels, so a renamed or non-English parameter fails with the list the effect has); the unit of Levels values (0..1, 0..255 or 0..32768 by bit depth, found by reading Red Input White); Exposure `Channels` 2 is Individual Channels and `Bypass Linear Light Conversion` takes 1.
- Add Grain (`VISINF Grain Implant`), Match Grain (`VISINF Grain Duplication`) and Remove Grain (`VISINF Grain Removal`): parameter names, the Viewing Mode menu index of Final Output (guessed 3, 5 and 4; `viewing_mode_index` overrides Add and Match Grain, `degrain_viewing_mode_index` overrides Remove Grain), Match Grain's input layer (`setInputLayerAndStage` on 26.5, else `setValue(layer index)`), and Add Grain's noise per unit of Intensity (placeholder 20 gray levels per 1.0, corrected by the tuning rounds).
- CC Force Motion Blur's `Override Shutter Angle` and `Shutter Angle`; `CompItem.shutterAngle` rounds to whole degrees; Median `Radius`.
- `setTrackMatte(patch, ALPHA)` on the new adjustment layer leaves the patch's video on (the host switches it back on); a solid's `startTime` / `outPoint` / `inPoint` setters accept the order used; a checkbox reads 0/1 or a boolean.
- A 3000-frame colour match takes one render per frame (about 0.3 to 1 s at 1080p) plus 8 + 8 verification renders.

**screenrep**
- Measured on AE 27.0 (2026-11-27): CC Power Pin's "Expansion (%)" (`CC Power Pin-0008`) is a group header with no value; the values are Top, Left, Right and Bottom (`-0009` to `-0012`, -200 to 200), each pushing its edge out by that percent of the layer's height or width, through the pin's perspective (Top 10 on a 400 px layer moved the top edge 40 px; 2 on a laptop screen landed within 0.85 px of the same expansion computed from the corners). `ae_screen_replace` sets all four; a Power Pin with one `Expansion` value gets that one, and one with neither gets the corners pushed out in the keys (`pin.expansion.mode: "values"`). A failed `addProperty('CC Power Pin')` throws, which triggers the Corner Pin fallback.
- Levels (`ADBE Pro Levels2`, then `ADBE Easy Levels2`) parameter names and whether it works on linear values with linear blending on (`app.project.linearizeWorkingSpace` readable; unreadable counts as false); how `saveFrameToPng` encodes frames with a linearized working space.
- `comp.layers.add(precomp)` anchor and position (set explicitly); `Layer.duplicate()` puts the copy directly above and carries the plate's audio (moved and muted explicitly); `layers.add(footageItem, duration)` applies the duration to stills only; `setTrackMatte` leaves the insert visible; a `startTime` set before keys keeps comp-time keys.
- Setting `comp.motionBlur = true` for `transform_pin` is acceptable on the user's comp (reported as `comp_switch_turned_on`).
- The aspect estimate from one perspective view (square pixels, principal point at the comp centre) is accurate on real noisy corners; edge softness and the competing-edge threshold were tuned on synthetic images.

**w5core**
- A top-level property group (Transform) has `parentProperty === null` and `propertyDepth` 0 only for the layer; two fetched references to one Property compare equal (else `A.resolvePropertyPath` matches by `matchName` and `propertyIndex`).
- `selectedProperties` on the comp and on layers, `selectedKeys` as 1-based key indexes, whether group nodes are included; `app.activeViewer`'s shape and whether reading it moves focus.
- Enum names: AE's enum objects may list no keys for `for..in`, so `enumNameOf` also tries a list of known names and falls back to the raw value.
- Font APIs: `designAxesData` member names, `writingScripts`, the shape of `getCTScriptForString` and `getDefaultFontForCTScript`, `fontsDuplicateByPostScriptName`, what `getFontsByPostScriptName` returns for an uninstalled font, the 6000-font / 1500 ms near-match scan, `'name' in doc` on a TextDocument.
- `Property.propertyParameters` / `valueText` return shape; separation leader and follower indexes; `hasMin` on colour and 3D properties; AE rejects path keys with different vertex counts.
- `Project.save(File)` into a read-only folder raises a dialog, and AE does not append `.aep` itself (the server requires it).
- A broken expression leaves `expressionError` populated after `expressionEnabled = false` and `valueAtTime(comp.time, false)`.
- `core.jsx` loads live now that it is ASCII.

**w5render**
- `aerender -rqindex` renders an item (never an unqueued one: the tool refuses), accepts `-output`, `-OMtemplate`, `-RStemplate`, `-s`, `-e` alongside it (the schema refuses them until measured), and what the log, exit code and `PROGRESS` numbering look like with several output modules or items.
- The flag spellings `-mem_usage`, `-continueOnMissingFootage`, `-v ERRORS`, `-sound ON|OFF`.
- aerender creates missing output folders (the launcher makes every module's folder); a frame-rate override in render settings does not change the frame count `ae_verify_render` expects.
- `RenderQueueItem.render = true` without a valid output reads back `NEEDS_OUTPUT`; `RenderQueueItem.remove()` is one undo step.
- The frozen project copy keeps the queue items exactly as the live project had them.

**projectitems**
- `CompItem.duplicate()` names the copy and keeps its folder (the host sets both for deep copies); `AVLayer.replaceSource(copy, false)` may rename a layer (the host restores the name).
- New Comp from Footage strips the extension (the tool strips a 2 to 5 character one); `FootageItem.frameRate` and `duration` are 0 for stills.
- `FolderItem.remove()` deletes the folder's contents; `Project.autoFixExpressions` takes quoted old and new names and rewrites single-quoted references too; `ItemCollection.addFolder` creates in the root and `parentFolder = rootFolder` works; `Item.usedIn` is right for comps nested through comps; `Item.label` and `Item.comment` exist.
- A long ops list (about 50 ops x 500 ids) stays under the bridge's response size after bounding.

**w5layerops**
- `Layer.stretch` accepts -9900..9900 on cameras, lights and nulls, and a negative stretch moves in and out points as assumed.
- `environmentLayer` on a non-Advanced-3D comp throws, is ignored or is accepted (the code probes and the receipt checks); `AutoOrientType.CHARACTERS_TOWARD_CAMERA` exists and needs `threeDPerChar`; `frameBlendingType` is writable on solids, text and shape layers.
- `Layer.duplicate()` keeps an explicit track matte and lands directly above the original.
- `dimensionsSeparated` writes keep the followers' keys; `getSeparationFollower` is 0-based.
- `SolidSource.color`, `FootageItem.width` / `height` / `name` are writable on a solid; `addSolid` + `remove()` + `replaceSource` leaves the new solid in the Solids folder; `replaceSource` keeps the anchor point numbers, and fails for nulls, text, shape, camera, light and model layers; renaming a shared solid renames layers that follow its name; `usedIn` exists on solids.

**w5compsettings**
- A scripted `comp.width` / `height` change keeps layers at the same pixel position from the top-left (the anchored shift assumes it); `setValueAtKey` on a spatial Position key keeps the key's tangents.
- A camera's or light's point of interest is `ADBE Anchor Point`; point lights hide it as ambient lights do.
- Writing `layer.startTime` on a locked layer needs the unlock (the code unlocks and relocks); AE's own Trim Comp to Work Area leaves `displayStartTime` as old + `workAreaStart` (the menu command cannot run through CEP, so only a live comparison shows it).
- `GuideOptions` field names (`orientation`, `position`, `positionType`, `color`, `pinned`), the `GuidePositionType` members (`PIXEL`, `PERCENTAGE`), `addGuide(opts)` and `setGuide(index, opts)` argument order, `getGuideAsObject` field names, bare identifiers resolving; legacy position-type meaning (0 pixel, 1 percentage); pinned guides stay put on a scripted resize.
- `comp.markerProperty` keeps comment, duration, chapter and URL when markers are re-added; a `comp.duration` shorter than the work area is clamped by AE; `comp.frameRate` takes 29.97 exactly or snaps to 30000/1001 (tolerance 0.001); the work-area order shrink, move, shrink works.

**projectsettings**
- Project settings can be undone with Ctrl+Z through `beginUndoGroup` (this is why a checkpoint is taken first when auto checkpoints are on).
- `for..in` over `TimeDisplayType`, `FramesCountType`, `FeetFramesFilmType`, `FootageTimecodeDisplayStartType` and `GpuAccelType` lists their members (the Guide's spelling is added as a fallback); `FeetFramesFilmType` is the right global; what `availableGPUAccelTypes` holds.
- The expression engines are exactly `extendscript` and `javascript-1.0`, and switching re-evaluates existing expressions at once.
- Which colour-management members exist (`ocioConfigFile`, `displayColorSpace`, `lutInterpolationMethod`); a bad `working_space` or `working_gamma` really throws; `displayStartFrame` takes only 0 or 1; `workingGamma` reads back as float32.
- `app.parseSwatchFile` returns the object the Guide describes, with LAB L in 0..1.

**view**
- `openInViewer`, `Viewer.setActive` and `View.setActive` steal keyboard focus through CEP; `app.activeViewer` is null or stale while a panel has focus (the tool then reports "no active viewer" and skips the options).
- After `openInViewer`, `app.project.activeItem` is the opened item; what `AVLayer.openInViewer` returns for footage, text and shape layers; `openInEssentialGraphics` returns nothing.
- `Viewer.views` and `activeViewIndex` are 0-based; the `ViewOptions` members (`channels`, `fastPreview`, guides, rulers) are writable with the `ChannelType` and `FastPreviewType` enums; reading `fastPreview` throws in the Layer and Footage panels (skipped and listed in `missing`); fast preview "draft" is refused on `ADBE Advanced 3d`.
- `CompItem.time` writes mark the project dirty and may land on the undo stack (`dirty_before` / `dirty_after` are returned).
- Selecting a property, `setSelectedAtKey` or `Item.selected` leaves the layer selection and `activeItem` alone (project items are applied first, then `open`), and `setSelectedAtKey` works when the layer is not selected or the comp is not open.
- `noteUiWrite` stops `ae_session_changes` from reporting the selection and time change; the Viewer returned by `openInViewer` compares `===` to `app.activeViewer` (else `options_verifiable` reads false).

**timeline**
- `AVLayer.doSceneEditDetection` returns an array of floats in comp time, may show a progress dialog, blocks the bridge for as long as it takes (`SLOW_TIMEOUT_MS`, 600 s), may push its own undo step when it finds nothing, and `SPLIT` / `SPLIT_PRECOMP` keep the original layer's id for the first shot.
- `Layer.selectedProperties` lists leaf properties with selected keys, and `Property.selectedKeys` returns 1-based indexes; `A.propertyPath` paths resolve for them.
- `getSeparationFollower(dim)` for separated Position: dimension indexes 0..2, the leader has no keys, a Z follower on a 2D layer is keyless or null.
- AE's sign convention for `KeyframeEase.speed`: the reverse negates and swaps non-spatial speeds and only swaps spatial ones; a scale divides speed by the factor and keeps influence. A wrong convention shows as ease mismatches in the read-back.
- Label and selection survive `removeKey` + `setValueAtTime`; AE retimes roving keys when other keys move.
- `MarkerValue` has `frameTarget`, `eventCuePoint`, `protectedRegion`, `getParameters` / `setParameters`; `setValueAtTime` at the same time replaces a marker in place.
- `timeline.jsx` reads `A.__keys` from `stagger.jsx` at call time and relies on the name-order load.

**w5animate**
- `TextDocument.tsume`, `horizontalScale` and `verticalScale` take 0-1 or 0-100 (values are sent as given; the typed read-back shows which).
- The 24.x enum constant names (`FontBaselineOption`, `DigitSet`, `BaselineDirection`, `Direction`, `LineOrientation`, `BoxVerticalAlignment`, `BoxAutoFitPolicy`, `BoxFirstBaselineAlignment`, `LeadingType`) are found by exact name, then by pattern, then loosely; a miss is refused with the members the build has.
- Writing `leading` switches `autoLeading` off and a numeric `kerning` switches `autoKernType` to none; `boxInsetSpacing` is a 4-number array (order unknown); `doc.fontObject = FontObject` sticks on a copy (else `doc.font` is used); `boxText` / `pointText` read on the copy.
- Paragraph-wide attributes through `paragraphRange()` were not attempted: spacing, indents and justification are whole-document only.
- `ImportOptions.rangeStart` / `rangeEnd` (undocumented) work; a PSD imported as a comp may raise a layer-options dialog, an .aep may raise missing-font, footage or conversion dialogs (reported, never suppressed); `canImportAs(ImportAsType.COMP)` is true for PSD and AI; what `COMP_CROPPED_LAYERS` builds.
- `keyLabel` (22.6), `setLabelAtKey` and `setSpatialTangentsAtKey` (with auto-bezier switched off first, other side untouched); roving works only on spatial properties; AE leaves a roving key's ease alone.
- `FileSource.reload()` on a missing file throws or leaves `footageMissing` true, and may dirty the project.
- Limits: text with very many paragraphs or ranges fits the bridge (50 paragraph entries, 200 spans).

**w5fonts**
- `Project.usedFonts` entry shape (read defensively: font, locations as numbers or `{layerID, layerTimeD | layerTimes | times | time}`); `Project.layerByID` and `Layer.containingComp`.
- `Project.replaceFont(from, to, noFontLocking)` takes the FontObject from `usedFonts` for a missing from-font, returns exactly `false` when nothing changed, and `usedFonts` is refreshed by the next evalScript.
- `TextDocument.composedLineRange(i)` is zero-based with `characterStart` / `characterEnd` (end exclusive), `baselineLocs` has 4 floats per line with max-float sentinels for empty lines.
- `FontObject.writingScripts` holds `CTScript` values; `app.fonts.allFonts` scan speed (bounded at 8000 fonts or 2.5 s, then `scan_truncated`); `fontID`, `location` and native names per build.
- `characterRange(i, i+1).font` gives the PostScript name for one character (per-run glyph check, 1500 characters per 30-layer slice); `hasGlyphsFor` counts line breaks as present; `fontsWithDefaultDesignAxes` and `postScriptNameForDesignVector`; `app.project.dirty` is readable.

**w5masks**
- The wiggly selector's child match names (`ADBE Text Wiggly Mode`, `... Max Amount`, `... Min Amount`, `... Temporal Freq`, `... Character Correlation`, `... Temporal Phase`, `... Spatial Phase`, `... Wiggly Lock Dim`, `... Wiggly Random Seed`) and the expression selector's (`ADBE Text Expressible Amount`) were written from memory; resolved by match name, then display name; a miss lists the real children and rolls the animator back. Needs a live probe.
- The range selector's Advanced match names (`ADBE Text Selector Mode`, `... Max Amount`, `... Smoothness`, `... Random Seed`), the animator's character alignment / range / value / offset, `ADBE Text Variable Font Spacing`, `ADBE Text Track Type`, `ADBE Text Character Change Type`, and `ADBE Text Index Start / End / Offset` once Units is Index.
- Menu orders: selector Mode (add, subtract, intersect, min, max, difference = 1..6), Units (percentage, index), Anchor Point Grouping (character, word, line, all); Fill & Stroke, Inter-Character Blending and Tracking Type are exposed as raw menu indexes.
- A new `ADBE Text Animator` comes with no range selector (the code uses the index of the one it adds).
- `PropertyBase.duplicate` on a mask: where the copy lands and what it is named; `moveTo` semantics on masks; a locked mask or layer refuses script writes (refused before the undo group anyway).
- `MaskFeatherFalloff.FFO_LINEAR` / `FFO_SMOOTH`, `MaskMotionBlur.SAME_AS_LAYER` / `ON` / `OFF`; setting `rotoBezier` recomputes tangents.
- `addVariableFontAxis(tag)`: its return value, where the property lands, and that it works only on the animator Properties group; an expression on the expression selector's Amount reports `expressionError`.

**w5shapefx**
- `PropertyBase.duplicate()` returns an object whose `propertyIndex` says where the copy landed (else `duplicate_located: false`); `moveTo(newIndex)` on an effect or shape content means the position after the move.
- `Property.inputLayerAndStage` returns `[layerIndex, stage]`; `getInputStageCycleSafeLimit` is the highest layer index allowed (only recorded and used to refuse a layer above it); the stage values 0 / -1 / -2 match `LayerInputStageType`; restoring the previous pair works.
- `propertyParameters` returns strings for built-in effect popups, not only for Dropdown Menu Control (else the tool asks for the number).
- `canAddProperty` / `addProperty` on `ADBE Layer Styles` works for the ten style names (likely menu-only), and the slot match names end in `/enabled`.
- Stroke dashes: `addProperty('ADBE Vector Stroke Dash 1')` on `ADBE Vector Stroke Dashes`, with Gap and Offset added separately.
- Enum values: Line Cap (1 butt, 2 round, 3 projecting), Line Join (1 miter, 2 round, 3 bevel), Fill Rule (1 non-zero, 2 even-odd), gradient type (1 linear, 2 radial), Merge mode order, Points menus (corner 1, smooth 2); ranges taper 0..100, highlight length -100..100, miter limit at least 1 (other values are not range-checked).
- Wiggle Transform's own Transform group children; a gradient's colour stops are writable (left at the default ramp); AE inserts new stroke, fill and operator items at the end of a group.

**w5scene3d**
- Light option match names beyond the Guide's list (`ADBE Light Cone Feather 2`, `ADBE Casts Shadows`, `ADBE Light Shadow Darkness`, `ADBE Light Shadow Diffusion`); Casts Shadows is set with 1/0; an option not found is skipped and named in `warnings`.
- `LightType.ENVIRONMENT` needs `lightSource` in the same call; the comp renderer strings (`ADBE Calder` = Advanced 3D, `ADBE Advanced 3d` = Classic 3D, tested as a substring "advanced"); environment lights and model layers render only in Advanced 3D (the warnings say "likely"); the AE 24.3-25.1 environment source must be a .hdr or .exr (checked by file name).
- `ParametricMeshType` members (cube, sphere, plane, torus, cone, cylinder), `parametricMeshOptions` and `parametricBevelOptions` are read, changed and reassigned whole, their units and ranges, and whether `threeDLayer` must be set on a mesh.
- `ThreeDModelLayer` / `ParametricMeshLayer` report `reflect.name` equal to the class name; `addVerticalText` / `addVerticalBoxText` (24.2) signatures, with no orientation to read back.
- The 26.3 Advanced 3D camera options (`ADBE Camera Focus Area Width`, `ADBE Camera Near Far Blur Multiplier`), with a display-name scan fallback; Depth of Field `setValue(1)`; `autoOrient` switching one and two node on an existing camera and what happens to the point of interest.
- An environment light exposes shadow options; `addLight` with no type is a point light.

**w5props**
- `AVLayer.sourcePointToComp` / `compPointToSource` take no time argument and convert at the comp's current time (the reply warns when `bounds.time` differs and never moves `comp.time`); on text layers it returns the first character's corner only.
- `Property.essentialPropertySource` returns a Property, an AVLayer or null; `propertyGroup(propertyDepth)` reaches the layer.
- `Project.consolidateFootage` merges only what the plan lists (file-based footage with identical interpretation; pixel aspect, `isStill`, duration and frame rate keep items apart), and returns the removed count; `Project.reduceProject` keeps exactly the dependencies the comp-tree walk finds (expression name lookups, proxies and folders are not traced) and is one undo step.
- `Project.autoFixExpressions` registers an undo step inside `A.withUndo` and touches only broken expressions.
- `isMediaReplacementCompatible` takes the new item and reads as a Boolean; `setAlternateSource` accepts a comp as well as footage; `Layer.canAddToMotionGraphicsTemplate` / `addToMotionGraphicsTemplate` exist for media slots and may open a dialog (never suppressed).
- `saveAsTemplate`: a built-in name may be overwritten silently (the tool requires `allow_replace`), it dirties the project, and when the preferences reach aerender in `ae_render_batch`.

## Impossible by script, and what is used instead

| Cannot be done by script | What is used instead |
|---|---|
| Content-Aware Fill (the panel: method, lighting correction, range, Generate) | `ae_inpaint_plate` makes a clean plate in Node (temporal median over tracked frames, diffusion or patch fill). `ae_caf_prep` sets up what a script can (a tracked Subtract mask, expansion, work area), gives the exact panel steps for the one click only the user can make, and `find_fill` finds the layer CAF generated |
| Roto Brush and Track Mask (strokes, propagation, Freeze); Roto Brush is Object Matte in AE 2026 and 2027 | `ae_segment` (SAM 2.1 run on this machine, installed only with the user's OK) makes the matte of a moving person or hand, used as `ae_occluder_matte` `seg_layer`, an `ae_track_multi` holdout or a track matte. The user's own roto layer still works as `matte_layer` or a holdout. `ae_mask_follow` and `ae_garbage_matte` follow planar motion only. Screens are keyed with `ae_key_greenscreen` |
| Mocha AE (running it, reading its project data) | The user tracks in Mocha and uses Create Track Data; `ae_track_read` reads the Corner Pin or CC Power Pin keys that leaves. `ae_track_multi` tracks planes inside the MCP |
| Warp Stabilizer VFX (starting, waiting for or reading the analysis) | `ae_stabilize` from a track made by `ae_track_multi` or read by `ae_track_read` |
| The 3D Camera Tracker solve | Nothing reads it: the Camera Tracker makes 3D nulls and a 3D camera, and `ae_track_read` refuses 3D layers |
| AE's Tracker panel and Track Motion (driving them) | `ae_track_point` and `ae_track_multi`; `ae_track_read` reads the points an AE Tracker already made |
| Clone Stamp and other paint strokes | `ae_cleanplate_setup` builds a freeze, still, spatial or time clone patch; the user paints inside the PATCH precomp and `action: "reload"` takes a painted still |
| Menu commands such as Trim Comp to Work Area through `app.executeCommand` (it does nothing through CEP except Window-menu panels) | Native DOM methods; `ae_comp_settings` trims to the work area itself |
| Custom-data effect parameters (Colorama's Output Cycle, the Curves curve) | An expression link, a saved .ffx preset, or the effect's own preset menu (older finding) |
| A mask path from a vertex list through `ae_set_property` (it does not make a Shape) | `ae_path_write` with `time` |
| A protected region on a layer marker | Comp markers only; the host refuses it up front |
| Writing a gradient's colour stops in `ae_shape` | Not known to be possible; the stops stay at the default ramp |
| Layer styles through `addProperty` | Unproven: the route is tried and, if AE refuses, the tool says to apply an .ffx preset saved from AE |

## Refused on purpose by the `ae_run_jsx` lint

These calls exist in ExtendScript. `server/src/jsx-safety-lint.ts` refuses them in `ae_run_jsx` because they block the bridge, leave After Effects, or have a safer dedicated tool. This is policy, not a missing API.

| Refused call | Why, and what is used instead |
|---|---|
| `RenderQueue.render` (and pause / stop, Media Encoder queueing) from `ae_run_jsx` | `ae_render_queue_render` (AE's own render of the queued items as a tracked job, with a gate that refuses other tools meanwhile), `ae_aerender_start` (a comp, `rq_index` or `whole_queue`) and `ae_render_batch` (background processes). Refused in `ae_run_jsx` because a bare `render()` blocks the bridge for the whole render with no job, no gate and no way to report; Media Encoder queueing leaves AE (the one allowed route is `ae_render_queue_render` with `engine: "media_encoder"`, opt-in per render, with the user's OK). A script can stop a render only from an `onStatusChanged` or `app.onError` callback set up before `render()` starts (AE Scripting Guide, `RenderQueue.stopRendering`); `ae_render_queue_render` sets none up, so the user presses Stop in AE |
| Opening, closing and creating projects, `Project.save(file)` from `ae_run_jsx` | `ae_project_session`, and `ae_save` with `save_as` or `increment`. Refused because they swap the project without the unsaved-changes check, can open a dialog, and skip the backup copy, the overwrite checks and the session record |
| Dialogs, file writes and deletes, sockets, running programs, quitting, `$.sleep`, `app.purge`, Team Project calls from `ae_run_jsx` | Refused because they block the bridge, leave AE or need the user's yes. The lint names the tool: `ae_ask_user`, `ae_dialogs`, `ae_memory_purge`, the dedicated tools. Not a sandbox: `eval()` of a built string and `obj['member']` get through |

## aerender: engine exits while CEP extensions start (2026-11-08)
- On Windows the job watches its own `AfterFX.com` engine every 3 s in the start phase (`engine_poll_ms`, 0 = off). The process list also counts `CEPHtmlEngine.exe` children per engine (`cep_children`). An engine that was seen and is now gone, with aerender alive and no render PROGRESS line, ends the attempt at once (same retry count and cool-down as the 59 s watchdog); the job records `engine_exit_after_ms` and `cep_children_max`.
- If all attempts end that way with CEP children seen, the error says the engine exited about N s after starting while M CEP extensions were starting, that 5 or fewer auto-starting extensions rendered and 6 or more failed on the measured machine, and to render in After Effects, offer Media Encoder after asking, or turn off auto-starting extensions. Other failures keep the "never started rendering" wording. One `[ERR]` line per job.
- `cep_autostart: [{ id, folder }]` (max 30, cached per process, read-only, never throws) comes from the manifests in `%APPDATA%AdobeCEPextensions` and both Common Files folders: AEFT extensions with a StartOn of ApplicationActivate, ApplicationInitialized or AppOnline (Monogram's; added 2026-12-07, when PRISM's count went from 6 to the real 7). Our own id (`london.chroma.aemcp*`) is listed but left out of the advice text. It is in the failed job and in `ae_aerender_status`.
- The cause is the number of extensions together, per a controlled test, measured 2026-11-08 on AE 26.2.1: Table (2 runs each): FAIL with all 7 present and with all but our own (6); OK with the Overlord pair only (2), the LaForge pair only (2), all but the Overlord pair (5), all but the LaForge pair (5), all but AEUX and Anubis (5), three (3), any single one (7 cases, round 1) and none. So no single extension and no pair causes it and ours is not needed for it: every set of 6 or 7 failed and every tested set of 5 or fewer rendered. The advice is therefore generic (turn off the auto-starting extensions you do not need until it renders); no extension name is in code.. Unit tests: `test/ext-aerender-gate.test.ts`, on fakes.
- **Refused up front since 2026-11-21.** `ae_aerender_start`, `ae_render_batch` and `ae_render_batch_resume` return `too_many_cep_extensions` (nothing read, copied or spawned) when `cep_autostart` lists 6 or more extensions, ours included (`CEP_AUTOSTART_LIMIT`, `cepAutostartRefusal`). Before, such a job spent 3 attempts and several minutes before failing (19 of 19 jobs on Emre's PC). `allow_many_cep_extensions: true` overrides it, since the limit was measured on one machine. Tests: `test/ext-cep-autostart-refusal.test.ts`, `test/ext-renderbatch.test.ts`; `test/setup-resources.ts` gives every test an empty list, so no test reads the machine's CEP folders.

- **Isolation (2026-12-11, AE 26.2.1, 8 auto-starting extensions):** a plain aerender loaded 8 CEP children and its engine was gone after 34 s with nothing rendered. With `CommonProgramFiles`, its (x86) and W6432 twins and `USERPROFILE` + `APPDATA` pointing at mirror folders (junctions to the real children; `Adobe\CEP\extensions` a real, empty folder), no CEP child started and the render finished in about 17 s. `APPDATA` alone does not hide the per-user extensions; `USERPROFILE` does. `server/src/aerender-env.ts` builds the mirrors in `<data dir>/aerender-mirror` on every spawn and removes it again when the last aerender job of the registry has ended (after its engine is gone; also at registry start and in the panel's stop path when no job runs; junctions by non-recursive rmdir after lstat, copied files only if unchanged, anything After Effects wrote there is left and listed as `cep_isolation_left`; the mirror exists only while a render runs, so a tool that follows junctions cannot reach real files through it); the job records `cep_isolated` (and why not). The up-front refusal now applies only when that setup failed or `CHROMA_AE_MCP_AERENDER_PLAIN_ENV=1` is set. A mirror is never removed recursively (only a junction, with a non-recursive rmdir after lstat). The data folder is under `AppData\Local`, so the profile mirror leaves that folder out and makes `Local` a real folder of junctions: nothing in the mirror leads back into it. It leaves out the whole shared data folder, not only this service's runtime folder: a fleet instance or a service on another port keeps its mirror in `instances\<port>\` or `ports\<port>\`, and linking the sibling folders made two mirrors built at once lead into each other and back (review of #49). Live (built code, real aerender, 3 runs in a row): 0 CEP children, 16 to 21 s, a 19226-byte file each; with the switch on, 8 CEP children, 3 failed attempts after 96 s. The first frame of an isolated render and of a render through scratch mirrors is byte-identical. No AE preference or cache file under `%APPDATA%\Adobe`, `%LOCALAPPDATA%\Adobe` or `Documents\Adobe` names a mirror path (10309 files read).

## Not done, and why

- **A live AE run:** Emre's call; the smoke run is coming, and the first run will likely need adjusted arguments.
- **Smoke steps for waves 4 and 5:** see the check list above.
- **`ae_comp_diff` and the guide format:** `ae_comp_fingerprint` now stores guides as words (`horizontal` / `vertical`, `pixel` / `percentage`). A diff against a fingerprint taken before the change shows one `comp.guides` difference that is only the format. Take a fresh "before". A note in the `ae_comp_diff` output was suggested and not added.
- **`ae_keyframes_transform` in `ae_multi_comp_apply`:** not added. `keys: "selected"` resolves against the active comp only.
- **A moving person or hand as a holdout, and a deforming mask:** needs the user's own roto (see above). Since 2026-12-02, `ae_segment` makes it (the first section).
- **Calibration:** every threshold and first estimate in the measuring tools (Blurriness per sigma, grain noise per intensity, seam and slip thresholds, budgets) waits for real footage.
- **Optional `fake-ae.ts` additions** the builders listed (selection, fonts, enums, guides, effect factories). The tests patch the fake locally, so nothing is missing; moving the patches into the shared fake would let the next group reuse them.
- **Deadline submission and the Premiere round trip:** unchanged, out of scope.

## Suggested next steps

1. Run the live smoke in a scratch project (a copy of a real one is better) on AE 26.2.1: `node qa/smoke-mcp.mjs --dir <fresh dir under a /_work/qa/ path>`. Fix what fails, add each measured behaviour to `docs/BUILDERS.md`, and put the facts an agent needs into the tool descriptions.
2. Check these first, because other tools build on them or a wrong guess does damage:
   - **the guide layer in a nested comp** (`ae_stabilize_roundtrip`): whether it stays out of the parent's render and of `saveFrameToPng`. Do this before the other wave 4 steps; it decides `guide_mode`.
   - **`saveFrameToPng` size and colour** on a 1080p comp: every compositing tool maps pixels through it.
   - **effect parameter tables** (`param_table`, `param_tables`) of Corner Pin, CC Power Pin, Levels, Exposure, Transform, Motion Tile, Add / Match / Remove Grain: eyeball them once; the match names are guesses.
   - **`ae_track_multi` then `ae_track_apply`** onto a Corner Pin on a shot you know: the point order, and that the preview sheet agrees.
   - **the temporary comps** (`ae_track_multi` with `isolate_layers`, `ae_region_stats` with `hide_layers`, `ae_patch_check`): two undo entries, the copy gone, a fresh render each time.
   - **`ae_save` `save_as` and `increment`:** the session tracker after the project moved, and no dialog.
   - **`ae_fonts` replace:** `Project.replaceFont` with a substituted from-font, and that `ae_session_changes` does not list it as an undo step.
   - **`ae_project_settings`:** whether Ctrl+Z undoes a bit-depth or colour-space change (the checkpoint is the safety net when it was taken; the result's `checkpoint` is null if it was skipped).
   - **`ae_aerender_start` `rq_index`:** `-rqindex` with a queued item, then the whole queue.
   - **`ae_view`:** that it takes no focus, and that `restore` puts the state back.
   - **`ae_detect_cuts`** on a short flattened clip first; a long one blocks AE.
3. Then the 0.4 steps below (push to the private copy for CI, decide on 0.4.0, bump versions together).

---

# Handover: 0.4 waves 1-3, 2026-11-03 onward

> Waves 4 and 5 came after this section: see the section above it (`# Handover: 0.4 waves 4 and 5`). The counts below (149 tools, 2406 tests) stop at wave 3.

After the 0.4 roadmap work below, Emre asked for about 27 more tool groups, ranked from research, built in three waves on the same branch `feat/roadmap-0.4`. One commit per wave, and one more for waves 1 and 2 for the fixes an Opus re-check found. Emre again decided against a live After Effects test. **None of the wave 1-3 tools has run in After Effects.** This section covers:
- what was added;
- how it was checked;
- the AE behaviours the code relies on that nobody has measured;
- what was not built, and what to do next.

Nothing is pushed. Nothing here is released.

## Where it is

| Commit | Wave | Groups |
|---|---|---|
| `3beab78` | 1 | layer ops, multi-comp apply, annotated frames, comp settings, preflight, session changes |
| `47bd90e` | 1 | fixes from an Opus re-check |
| `3d26ee0` | 2 | captions, rigs, text fitting, staggering, time remap, camera, layer diagnosis, scrub check, footage interpretation, paths, memory, comp description |
| `ef8056e` | 2 | fixes from an Opus re-check |
| `77df0d0` | 3 | render queue edits, batch render, collect, delivery, loudness, legibility, variants, taste learning, project session |

Tools: 80 -> 87 (wave 1) -> 120 (wave 2) -> 149 (wave 3). Unit tests: 610 -> 929 -> 1635 -> 2406 in 78 files (50 files before).

Each group has the same three files: `panel/host/ext/<group>.jsx`, `server/src/tools/ext/<group>.ts` and `server/test/ext-<group>.test.ts`.

**Wave 1** (`layerops`, `multicomp`, `annotate`, `compsettings`, `preflight`, `session`)

| Group | Tools |
|---|---|
| layerops | `ae_layer_ops` (parent, reorder, sort, duplicate, delete, trim, rename, switches) |
| multicomp | `ae_multi_comp_apply` |
| annotate | `ae_annotate_frame` |
| compsettings | `ae_get_comp_settings`, `ae_comp_settings` |
| preflight | `ae_preflight` |
| session | `ae_session_changes`, and a `user_changed` line on every write receipt |

**Wave 2** (`captions`, `rig`, `fittext`, `stagger`, `timeremap`, `camera`, `explain`, `describe`, `scrub`, `interpret`, `paths`, `memory`)

| Group | Tools |
|---|---|
| captions | `ae_captions_plan`, `ae_captions`, `ae_captions_read` |
| rig | `ae_rig_add_controls`, `ae_rig_link`, `ae_rig_unlink`, `ae_rig_rename`, `ae_rig_list`, `ae_expr_recipes`, `ae_expr_recipe` |
| fittext | `ae_measure_text`, `ae_fit_text`, `ae_text_backdrop`; style ranges in `ae_set_text` |
| stagger | `ae_stagger`, `ae_stagger_layout` |
| timeremap | `ae_get_time_remap`, `ae_time_remap` |
| camera | `ae_camera_rig`, `ae_scene_3d_report` |
| explain | `ae_explain_layer`, `ae_explain_layer_proof` |
| describe | `ae_describe_comp` |
| scrub | `ae_scrub_check` |
| interpret | `ae_get_footage_interpretation`, `ae_set_footage_interpretation`, `ae_footage_proxy` |
| paths | `ae_path_read`, `ae_path_write`, `ae_path_operator`, `ae_path_link`, `ae_path_connector` |
| memory | `ae_memory_status`, `ae_memory_purge` |

**Wave 3** (`rqedit`, `renderbatch`, `collect`, `deliver`, `loudness`, `legibility`, `variants`, `learntaste`, `projectsession`)

| Group | Tools |
|---|---|
| rqedit | `ae_render_queue_inspect`, `ae_render_queue_edit`, `ae_render_queue_duplicate`, `ae_delivery_specs`, `ae_render_queue_apply_spec`, `ae_check_delivery_file` |
| renderbatch | `ae_render_batch_plan`, `ae_render_batch`, `ae_render_batch_status`, `ae_render_batch_resume`, `ae_render_batch_cancel` |
| collect | `ae_collect_files`, `ae_collect_relink`, `ae_collect_report` |
| deliver | `ae_deliver_recipe`, `ae_deliver_step`, `ae_deliver_status` |
| loudness | `ae_loudness_check`, `ae_loudness_apply` |
| legibility | `ae_check_text_overlap`, `ae_estimate_legibility`, `ae_check_legibility` |
| variants | `ae_variants`, `ae_variants_pick`, `ae_variants_discard` |
| learntaste | `ae_taste_baseline`, `ae_learn_taste`, `ae_taste_rules` |
| projectsession | `ae_project_session` |

**Shared pieces these waves added or lean on:**
- `server/src/tools/ext/session.ts`: the session tracker. After each guarded write it keeps a snapshot, writes a write-ahead record while the write runs (a record left at the next start becomes a quarantine entry), and logs every agent write per project (`agentWritesSince`). `installSessionTracking()` and `installSessionBridgeHook(bridge)` run at startup. `ae_learn_taste` and `ae_project_session` read the write log.
- `write-runner.ts`: `HostCall.timeoutMs` for slow writes, and `no_op: true` from a host means nothing changed (no undo step, outcome `no_op`); `no_undo_step: true` means state changed with no undo group (no undo step, outcome `applied`).
- A tool that closes or reopens a project calls `markReopened()` so earlier undo steps are reported as gone (`ae_collect_relink`, `ae_project_session`). The bridge hook does the same for any write whose script calls `openProject(`.
- Write tools that touch a locked layer, a keyframed property or a missing sub-property refuse before the undo group, and look a property up again after `addProperty`.

## How it was checked

- **Builds:** each wave was built by Sonnet agents, one per group, from a written spec, and each group came with a handoff (smoke steps, unmeasured behaviours, README rows).
- **Reviews:** each group was checked by Opus through two lenses (the AE host side and the server side), repaired, and checked again. Wave 3 also had two cross-group checks. After the wave 1 and wave 2 commits an Opus re-check of the repairs found 36 issues (8 medium) and 62 issues (2 high); those were fixed and checked again in `47bd90e` and `ef8056e`.
- **Tests:** 2406 tests in 78 files, with the host code run under `node:vm` against `server/test/support/fake-ae.ts`. The fake follows AE where the code depends on it, and it is not AE.
- **JSX lint:** `node scripts/lint-jsx.mjs` over `panel/host/**/*.jsx`.
- **Bundle:** `scripts/check-bundle.cjs` over the in-panel MCP on Node 22 and on AE's Node 17.7.2 (149 tools, both passing, run before the wave 3 commit; the wave 2 fixes were also checked alone, at 120 tools).
- **Not run in After Effects.** The tool descriptions say what a result proves. The read-backs, receipts and the `unverified` states are there so a wrong guess about AE shows up in a result and not as a silent bad edit.

## AE behaviours relied on but not measured

Each line is a guess the code makes or works around. Where the code can work either way it does, and the read-back reports a mismatch. Grouped by tool group, one line each.

**layerops**
- A removed Layer object throws on every property read (the code does not read layers after `remove()`).
- The blend mode enum is spelled `SILHOUETE_ALPHA` or `SILHOUETTE_ALPHA` (both are tried).
- A refused trim setter leaves earlier setters applied; the code restores the times and reports `partial_ids` if it cannot.
- `copyToComp` puts new copies on top of the destination.

**multicomp**
- `compFingerprint` truncates at 500 layers / 5000 properties as in the tests.
- A crash mid-job leaves `<project>.jobs.json` readable (atomic rename, `in_flight` saved before each inner write).
- Property paths from display names work in every language (match names are recommended).

**annotate**
- `guideLayer` is readable through CEP (read in a try, false on failure).
- A soloed audio-only layer, camera or light does not hide other layers.

**compsettings**
- AE refuses or ignores a renderer that is not in `comp.renderers` (the tool validates first).
- `motionBlurSamplesPerFrame` is clamped to the adaptive limit (write order: limit, samples, limit).
- The guide API of AE 26.5+: which form exists, whether a guide orientation enum is exposed, and the position type values.
- `displayStartFrame` takes -10800..86339 s at frame granularity.

**preflight**
- Which built-in effects AE hides from `app.effects` (Paint, Puppet, Roto Brush): an allow-list covers the known ones.
- `valueAtTime` on CUSTOM_VALUE or NO_VALUE properties, and on an expression in error (throw, or only `expressionError`); both paths are handled.
- AE creates a missing output folder at render time (a low-confidence warning).
- `proxySource` / `useProxy` on a comp.

**session**
- `Project.revision`: when AE 26 exposes it and what moves it. Only a hint.
- The cost of `sessionSnapshot` on huge projects (two snapshots per guarded write).
- A CEP service reload and a Save As leave the undo stack alone; `app.buildNumber` changes only when AE restarts or updates.
- Wrapping `bridge.evalRaw` catches every tool path in the real PanelHost.

**captions**
- `boxTextPos` is readable, and Position minus `boxTextPos` is the box's top-left corner (falls back to `sourceRectAtTime` and the anchor when it is absent).
- A Range Selector with Units = Index, Based On = Words and hold-keyed Index Start/End = (i, i+1) highlights exactly word i; Index End is exclusive; the Index properties exist right after Units is switched.
- `setInterpolationTypeAtKey(HOLD)` is accepted on selector Start/End.
- Text animators can be removed with `property(i).remove()` through CEP.
- `setValueAtTime` times are comp time when a layer's `startTime` is not 0 (new layers start at 0).
- `TextDocument.justification` sticks after `setValue` (checked in the read-back).
- One evalScript makes 500 captions inside the bridge timeout.
- `sourceRectAtTime` gives usable extents for the safe-area test.

**rig**
- Layer Control's value can be set with a layer index and reads back as that index.
- Slider and angle control limits (the code assumes +-1,000,000 and 1e9).
- `setPropertyParameters` on a Dropdown Control keeps the effect reference valid (the host looks the effect up again by index).
- `autoFixExpressions` updates expressions after an effect rename, and reaches other comps.
- Each recipe evaluates the same under the `javascript-1.0` and `extendscript` engines (array maths in bounce, overshoot, velocity, follow-text).

**fittext**
- `characterRange` on a text document copy reflects a new `.text`; the end index is exclusive or inclusive (the code adapts).
- `sourceRectAtTime` returns glyph bounds or the box for box text; `boxOverflow` and `autoLeading` exist on the running build (probed).
- Point-text width is near-linear in font size on AE 26 (one correction pass).
- A Scale expression that reads its own layer's `sourceRectAtTime` evaluates without a cycle (the backdrop).
- A whole-document `fontSize` write may wipe per-range sizes (runs are scaled one by one instead).

**stagger**
- `setTemporalEaseAtKey` and `setSpatialTangentsAtKey` clear auto-bezier themselves; one bezier side does not change the other.
- AE merges keys that round to the same frame the way `Math.round(t / frameDuration)` predicts; key times are comp time.
- `keyLabel`, `setLabelAtKey` and `keySelected` exist (AE 22.6+).
- Writing `layer.startTime` carries keys, markers and time-remap keys as the UI does.
- Roving keys after a rebuild: where AE puts them and which it refuses.
- A rebuild of up to 1000 keys stays one undo step.

**timeremap**
- Ease speed on Time Remap is source seconds per comp second (only the bezier ramp depends on it; the default method is `per_frame`).
- Setting `timeRemapEnabled` adds keys of its own; the tool removes them and writes its own.
- `loopOut("cycle")` repeats the clip without a repeated or dropped frame at the seam.
- A remap value at the full source duration is accepted, and shows blank (the tool clamps one frame below).
- `setValuesAtTimes` takes 100 to 3000 values on a Time Remap property.
- How `layer.stretch` moves `inPoint`, `outPoint` and `startTime`.

**camera**
- The camera's point of interest is `ADBE Point of Interest` (falls back to `ADBE Anchor Point`).
- A parented two-node camera's point of interest. (The rotation order and signs were measured in 2026-11 against AE's own `toComp`: `Orientation(X.Y.Z) . Rotation(X.Y.Z)`, all positive; a two-node camera looks at its point of interest with +Y down, then the same rotations. The old order was up to 470 px off; see docs/CALIBRATION.md.)
- Setting `autoOrient` to no auto-orient hides the Point of Interest.
- The zoom set by script matches the Camera Settings dialog for the comp's film size.
- The Focus Distance expression lands on the target's sharp plane in Classic and Advanced 3D.
- The new camera is the active one (the top-most enabled camera inside its range).

**explain**
- `layer.solo = true` on the copy's target renders it with the other soloed layers.
- `comp.duplicate()` keeps `trackMatteLayer` links; `Layer.activeAtTime` and `isTrackMatte` exist.
- A matte layer with its video switch off still mattes.
- `comp.duplicate()` and `item.remove()` leave exactly two undo entries.
- The behind-camera maths holds for two-node and unrotated one-node cameras only (others go to `unchecked`).

**describe**
- `valueAtTime(t, false)` returns the value after expressions; the expression and overshoot sampling depend on it.
- A layer-picking effect parameter (`LAYER_INDEX`) returns the 1-based layer index, 0 for None.
- The beat clustering reads well on real comps (thresholds not judged on real files).
- The cost of the property walk on 300-500 layer comps, and the readability of the Gantt picture at 100+ layers.

**scrub**
- Properties read right after `conformFrameRate` in the same script are stale (the code does not depend on it).
- `conformFrameRate` keeps the frame count; frame rates 100..999 are accepted.
- `saveFrameToPng` on a temporary comp returns the right decoded frame for H.264 and ProRes (the guard checks mtime and size only).
- Sampling at frame start + 0.25 frame lands on the intended source frame at 23.976 and 29.97.
- The default thresholds (pop, frozen, flicker) suit real motion design; they are tunable per call.
- `comp.remove()` then `item.remove()` leaves no trace (two undo steps and a changed project).

**interpret**
- `conformFrameRate` reads back as 0 or the native rate after setting 0 (both accepted).
- Every `SetProxy*` call sets `useProxy` true.
- The Proxy Use string from `getSettings(STRING)`; if the key is absent the result says `proxy_use_unreadable`.
- `guessAlphaMode()` and `guessPulldown()` do not raise a modal dialog.
- `pixelAspect` is writable on every footage kind; the enum key names (`AlphaMode`, `PulldownPhase`, ...) match.
- A failed multi-step write restores old values (best effort per step).

**paths**
- Repeater Order values (above 1, below 2): the read-back cannot tell them apart, so the result carries `order_mapping: "unverified"`. Check once by hand.
- Match names and values for Trim Type, Offset Line Join and the Repeater Transform children (the result lists `transform_children`).
- A new operator lands at the end of a vectors group; `moveTo` exists.
- `valueAtTime(comp.time, true)` returns the pre-expression path.
- `setValueAtTime` on a keyed path keeps interpolation and ease (the host restores them).
- A path with a different vertex count throws or loses feather points (refused unless `allow_feather_loss`).
- The connector's `fromComp(toComp(...))` lands on the endpoints, and setting `path.expression` raises no dialog.

**memory**
- Whether `ALL_MEMORY_CACHES` and `ALL_CACHES` clear the undo history; the result says `undo_history_may_be_cleared`.
- `app.purge(UNDO_CACHES)` raises no confirm dialog through CEP.
- Which preference file and section hold the cache settings (the tool only reads keys the caller names).
- `app.project.dirty` reads as a boolean (anything else counts as unsaved and refuses).
- `app.memoryInUse` matches Task Manager.

**rqedit**
- The `STRING_SETTABLE` key names and value types per render setting and output module (the spec library's names come from a community dump).
- `setSettings` throws, returns false or ignores an unknown key; keys stay settable after `applyTemplate` changes the format.
- Where `RenderQueueItem.duplicate()` puts the copy, and whether it copies the output module paths (the tool finds the copy from queue signatures and gives each its own file).
- The output file path round-trips through `fsName` including the `[#####]` token.
- Template names like `H.264 - Match Render Settings - 15 Mbps` and `Apple ProRes 422 HQ` exist on the machine.
- Editing a DONE item is allowed; output module numbering after `remove()`.
- `Folder.getFiles(mask)` finds frames for the overwrite refusal; file names arrive URI-encoded.

**rqrender** (`ae_render_queue_render`)
- Media Encoder engine (`engine: "media_encoder"`): see the live checks in `qa/LIVE-CHECKLIST.md`. Not measured: whether `queueInAME(false)` puts the items in AME's queue and with which preset, and whether `queueInAME(true)` starts the render at once; whether AME keeps the output module's format (ProRes 422 HQ, say) or applies its own most recent preset; what status the Render Queue items show afterwards; whether the output path matches; whether AE stays usable; whether `canQueueInAME` is false when AME is not installed.
- The Render Queue panel (Stop button) stays usable while a script-started `render()` runs.
- `render()` keeps one evalScript open for hours without CEP or the panel cutting it off; `status`, `elapsedSeconds` and the output files read as expected afterwards.
- With `overwrite: true`, whether AE prompts about an existing file or overwrites it silently.
- What `render()` does on an unsaved project (a Save dialog is possible; `ae_dialogs` reads it).
- A popup during the render can be read by `ae_dialogs` (it reads from outside AE).
- The stdio relay (`dist/index.js` stdio to the panel) reaches the panel with `http.request` and no timeout, posting to `/mcp`; it was not measured for a request that long. The dev stdio server (`BridgeClient`, Node fetch, 300 s headers timeout) would read a long render as unreachable, so `ae_render_queue_render` is refused there (no `ctx.serviceInfo`) and `POST /eval` is refused while the gate is shut.
- Whether "Save in subfolder" makes its folder at render time (a missing folder under an existing parent is only a warning).
- A service reload during a render: port 7790 stays closed until the render ends (`ensureCoreJsxLoaded` waits on AE before `tryListen`); the job reads `lost`. Boot order is unchanged.
- Whether `ae_open_panel` / `ae_list_panels` (direct `__adobe_cep__` calls) block during a render: they are refused while the gate is shut; `ae_ask_user` skips only its panel-open call.

**renderbatch**
- `aerender -s/-e` count from 0 or from the display start (the plan warns for a non-zero display start).
- Whether aerender overwrites an existing output or fails (the tool protects recent files itself).
- How often aerender flushes PROGRESS lines to the log (`stall_minutes` default 15 is advice only).
- `-mfr ON <percent>` works on AE 26 (default cap 50 is a guess).
- Relative footage paths resolve from the copied .aep in the batch folder.
- A detached aerender outlives a panel restart; resume decides by pid liveness.
- A bad template shows up as `aerender ERROR` in the log when the queue was empty at plan time.

**collect**
- `FootageItem.replace()` / `replaceWithSequence()` keep a custom item name and `useProxy`; the code restores both and checks.
- `setProxy()` turns the proxy on (restored, then checked).
- `app.open()` on the copy with missing footage raises a modal dialog that blocks the bridge until `ae_dialogs` answers it.
- Footage item ids stay stable in a saved copy (the relink matches by file path instead).
- A sequence's reported file is one frame of the same folder and pattern; `replaceWithSequence(file, false)` keeps order and placeholders.
- `removeUnusedFootage` / `reduceProject` keep comps that only expressions reference.
- Throughput of copy, sha1 and zip on multi-GB files in the panel's Node 17, and ZIP64 on real huge files.
- The cost of close, open copy, relink, save, close, reopen original on a large project.

**deliver**
- `ae_render_batch`, `ae_loudness_check` and `ae_collect_files` return the shapes the stage classifier expects, and accept `comp_id`, `comp_name`, `expect` and `path`.
- `ae_verify_render` and `ae_scrub_check` mark the project changed even though they remove what they import (the second save stage assumes they do).
- A Dropbox-held `.deliver.json` fails with a non-ENOENT error (EBUSY, EPERM).
- Real timing of a YouTube plus Instagram batch with verification while the person keeps editing.

**loudness**
- Audio Levels `hasMin`/`minValue` and `hasMax`/`maxValue` (the tests assume -192 and +24 dB), and whether a TwoD property gives a number or a pair.
- `Property.setValueAtKey` exists and keeps the key's interpolation (falls back to `setValueAtTime` only if absent).
- `setValueAtTime` at the layer's in and out points creates keys at those times, and replaces a key at an existing time.
- `hasAudio` is true for precomp layers whose comp has sound, and they have their own Audio Levels.
- Accuracy against a real render (a -23 dBFS 997 Hz tone should read -23.0 LUFS +-0.1); the true-peak filter is a 12-tap approximation.
- Run time and memory on a 20-minute stereo render in Node 17 (about 460 MB of samples).
- The stock `AIFF 48kHz` template is 16-bit stereo; re-measuring after `ae_loudness_apply` needs `ae_save` and a second render.

**legibility**
- `saveFrameToPng` writes sRGB values with colour management on (the notes say so).
- A render of a fresh `comp.duplicate()` with a layer disabled is not a cached frame (an unchanged frame is reported inconclusive).
- The diff mask copes with antialiasing, motion blur, grain and shadows (sensitivity 0.02 and colour tolerance 26/255 are guesses; a heavy drop shadow can push a pass to inconclusive).
- `sourceRectAtTime` for box text against point text; animators that move characters are not reflected.
- `CharacterRange.fillColor` reads null when mixed.
- Duplicate plus remove leaves nothing behind (the receipt checks item and temp comp counts).

**variants**
- `CompItem.duplicate()` shares nested precomp sources.
- Layer index and name map 1:1 between a comp and its duplicate (checked, rolled back on mismatch).
- One `A.withUndo` around duplicate, folder move and all writes is one undo entry; so is promote or discard.
- `saveFrameToPng` on a duplicated, non-active comp returns new pixels.
- `setTemporalEaseAtKey` on roving keys.
- Spatial ease speeds use straight-line length, so they are approximate (only influence and interpolation are verified).
- The ask flow end to end in the real panel.

**learntaste**
- `app.project.revision` goes up for scripted writes; used only as a hint (a lower revision marks a reopen or revert).
- A user Ctrl+Z of an agent write shows as an ordinary diff, not a rejection.
- `keyInTemporalEase` / `keyOutTemporalEase` read sensibly for every transform property; roving keys may read differently.
- `Property.dimensionsSeparated` is readable on `ADBE Position`.
- The 20000-key budget and its `truncated` flag on a large comp.
- The edge-margin check uses Position, not text bounds, so it is approximate for non-default anchors.

**projectsession**
- The Auto-Save preference section, key names and PREFType file (the host probes several; `probe` lets the agent pass others).
- `savePrefAs*` plus `saveToDisk` changes the running Auto-Save, or only the next launch.
- Which dialogs `app.open` raises, whether evalScript blocks until they are answered, and whether `ae_dialogs` sees them.
- `Project.close`, `app.newProject()` and `app.open()` return as the code expects through CEP, and the bridge stays healthy.
- `Project.save()` from the timed policy does not interrupt typing or dragging.
- The Auto-Save folder name matches `/^Adobe After Effects.*Auto-Save$/`.
- A project converted from an older version reads as untitled.

## Not done, and why

- **`ae_keyframe_edit`:** not in the ranked list. Use `ae_set_property`, `ae_set_keyframe_ease`, `ae_remove_keyframes` and `ae_stagger` (copy and offset keys).
- **Full MarkerValue for markers** (cue points, chapters, frame targets, URLs): not in the list. The marker tools take a comment, duration and label colour.
- **`ae_visual_receipt`:** not in the list. `ae_annotate_frame` and `ae_snapshot_frame` cover frames.
- **Deadline submission and the Premiere round trip:** both leave After Effects, which is out of scope (Emre's rule). `ae_export_mogrt` covers the template side of a Premiere handoff.
- **A live AE run:** Emre's call.
- **Still left for when a job needs them:** the P3 rows in `docs/FEATURES.md` (single-layer snapshots, matching a reference frame, a project JSON export, several AE instances, failure recovery by id).

## Suggested next steps

1. Run a live smoke in a scratch project (a copy of a real one is better), on AE 26.2.1, before any release. Start with `node qa/smoke-mcp.mjs --dir <fresh dir under a /_work/qa/ path>`; it has steps for 144 of the 149 tools, waves 1-3 included (written from the schemas, never run; `qa/README.md` lists what it skips and why, and the first live run will likely need some arguments and checks adjusted).
2. Watch these first, because other tools build on them or a wrong guess does damage:
   - **session tracking:** `ae_session_changes` after two or three writes, a Save As and a service reload. Every write receipt now depends on its snapshots.
   - **`comp.duplicate()` tools** (`ae_explain_layer_proof`, `ae_check_legibility`, `ae_variants`): the undo entries left, the temporary comp removed, `saveFrameToPng` returning fresh pixels.
   - **`ae_project_session` and `ae_collect_relink`:** they close and reopen projects. Try on a throwaway project; watch for modal dialogs and read them with `ae_dialogs`.
   - **`ae_render_batch`:** the `-s/-e` frame counting on a comp with a display start, and an orphaned aerender after a panel restart.
   - **Key rebuilds** (`ae_stagger`, `ae_time_remap`, `ae_path_write`, `ae_loudness_apply`): the separate read-back is where a wrong guess about ease or interpolation shows.
   - **`ae_loudness_check`:** a -23 dBFS tone against -23.0 LUFS.
   - **`ae_path_operator`:** set Repeater Composite to Above by hand and read it, to settle `order_mapping`.
3. Fix what fails. Add each measured behaviour to `docs/BUILDERS.md`, and put the facts an agent needs into the tool descriptions.
4. Then the 0.4 steps below (push to the private copy for CI, decide on 0.4.0, bump versions together).

---

# Handover: 0.4, roadmap P2 and P3, 2026-11-03 to 2026-11-04

Emre asked for every remaining P2 item and the P3 items that stay inside After Effects, in the recommended order, then decided against a live After Effects test. A multi-agent code review and its fixes stood in for it. This section covers:
- what was built;
- how it was checked, and what has **not** been checked;
- the AE behaviours the code relies on that nobody has measured.

Everything is on the local branch `feat/roadmap-0.4`, off `main` at `6f72ea6` (0.3.0). It has not been pushed to this repo.

## Where it is

| Commit | What | Tools added |
|---|---|---|
| `878e1ff` | Tests: the stdio relay tests get 20 s (they timed out under a full parallel run) | – |
| `7221e49` | Layers | `ae_create_layer`, `ae_precompose`, `ae_set_track_matte` |
| `d4ed954` | Audio and markers | `ae_audio_analyze`, `ae_cue_keys`, `ae_get_markers`, `ae_add_markers`, `ae_remove_markers` |
| `5b90e95` | Animation | `ae_get_keyframes`, `ae_remove_keyframes`; `rove_between` on `ae_set_keyframe_ease`; roving fixes and rest bounds in `ae_motion_review` |
| `c1132de` | Reads | `ae_comp_tree`, `ae_fonts`; filters and paging on `ae_get_project` and `ae_get_comp` |
| `ca14892` | Production | `ae_shape`, `ae_get_essential_graphics`, `ae_set_essential_graphics`, `ae_render_templates`, `ae_version_footage`, `ae_batch_set` |
| `33e2549` | P3 | `ae_mask`, `ae_text_animator`, `ae_align`, `ae_purge_unused`, `ae_export_mogrt`, `ae_house_style_check` |
| `e7d11b2` | Render check and docs | `ae_verify_render` |
| `b03eaac` | The server's version numbers follow `VERSION` (they read 0.1.0, 0.2.0 and 0.2.1); `test/version.test.ts` keeps them together | – |
| `285c693` | The review's fixes, and the same read-back fix for the 0.3 tools | – |
| (last) | These docs | – |

Tools: 55 → 80. Unit tests: 258 → 610 (50 files).

**Shared pieces:**
- `server/src/tools/ext/write-runner.ts`: the guarded write as one function (guard, checkpoint, before read, write, separate after read, receipt). All new write tools use it.
- `server/src/tools/read-back.ts`: once a write's evalScript has returned, the tool must not throw. A failed read-back, or a failed check of it, becomes a `read_back` mismatch saying the write was applied and not to resend. The 0.4 tools get this through write-runner, and the 0.3 write tools now use it too (see below).
- `server/test/support/fake-ae.ts`: a small simulated AE DOM. `host-jsx*.test.ts`, the `fix-*.test.ts` files and `review-followup.test.ts` run `panel/host/ext/*.jsx` under `node:vm` against it. It follows AE where the host code depends on it, and it is not AE.
- Pure modules with their own tests: `audio.ts` (decoding and analysis), `transcript.ts`, `versions.ts`, `style.ts`.

## How it was checked

- `npm run build`, `npm test` (610 passing), `node scripts/lint-jsx.mjs` (21 files, 0 issues), `npm run bundle`, and `scripts/check-bundle.cjs` (80 tools over the in-panel MCP) on Node 22 and on AE's Node 17.7.2. All green.
- **Code review** (the user's pattern: Sonnet finds, Opus verifies):
  - 17 Sonnet finders covered 10 areas, each with a host lens and a server lens. Separate finders took the audio DSP, the fake DOM's fidelity and the smoke test's sequence.
  - Two Opus verifiers per finding tried to refute it, one by tracing the code and one by checking the AE, Node and ES3 premise.
  - Result: 106 findings, 91 confirmed, 9 refuted, 2 depending on live AE, 1 disputed (decided by the lead).
  - Sonnet agents fixed them in 8 disjoint file groups, and Opus checked each group's diff. A repair round fixed what the checks found.
  - A final Opus pass over the result found 17 more, the worst being a write that still threw after it was applied. The lead fixed those.
  - 223 + 23 + 10 agents in all.
- **What the review changed in the 0.3 tools:** the same unguarded read-back was in ae_run_jsx, ae_set_property, ae_save, ae_set_keyframe_ease, ae_set_text, ae_import_footage, ae_replace_footage, the effect tools, ae_render_queue_add, ae_import_assets, ae_build_from_data, ae_reframe, ae_skill_run, ae_checkpoint_revert, ae_track_point and ae_key_greenscreen. All of them now report a failed read-back instead of throwing after the change is made. Image sequences are imported and replaced with Force alphabetical order off (numbered order, placeholders for gaps, AE's default), as `ae_import_assets` already did.
- **Not run in After Effects.** Emre decided a live test is not needed. The smoke test (`qa/smoke-mcp.mjs`) still has a step for every new tool (99 checks, up from 54), for whenever someone runs it.

## AE behaviours relied on but not measured

The code is written to work either way where it could be, but these are guesses until AE answers them:
1. **Track mattes:** whether `setTrackMatte` turns the matte's video off by itself. The tool turns it off either way.
2. **`ae_audio_analyze`:**
   - that AE 26 ships an output-module template named exactly `AIFF 48kHz` (`ae_render_templates` says);
   - that aerender keeps the `.aif` extension;
   - that `-s`/`-e` count from the comp's display start frame (the tool adds it).
3. **Markers:**
   - whether marker times come back within 1.5 ms of what was written;
   - whether a layer marker's duration is stored in layer or comp seconds (the tool scales it by the stretch, like the time).
4. **Match names nobody has used here yet:**
   - text animators (`ADBE Text Position 3D`, `ADBE Text Scale 3D`, `ADBE Text Fill Color`, `ADBE Text Range Type2`, `ADBE Text Range Shape`, `ADBE Text Levels Max Ease`);
   - masks (`ADBE Mask Offset` for expansion);
   - precomp overrides (`ADBE Layer Overrides`).
5. **Text animators:** whether a scripted `addProperty("ADBE Text Animator")` comes with its own Range Selector. The tool adds one and edits the first, so a default one would leave an unused second.
6. **Essential Graphics:**
   - `addToMotionGraphicsTemplateAs` and `setMotionGraphicsControllerName` on AE 26;
   - the value types of overrides (text overrides as a TextDocument).
7. **`ae_export_mogrt`:** the `exportAsMotionGraphicsTemplate(overwrite, path)` signature, and whether AE raises a dialog. If it does, the call times out and names the dialog. Read it with `ae_dialogs`; never suppress it.
8. **Roving:** which keys AE refuses to rove. `setRovingAtKey` failures are collected and reported, not assumed.
9. **Rest bounds and `ae_align`:** `sourceRectAtTime` on solids and footage, and the sign of rotation in the box maths.
10. **`ae_fonts`:** `app.fonts.missingOrSubstitutedFonts` and `fontObject.isSubstitute` on AE 26.
11. **`ae_verify_render`:** an imported image sequence's default frame rate (the tool conforms it to the comp's), and the frame count from `duration * frameRate`.
12. **`ae_render_templates` with `allow_temp`:** it adds and removes a render-queue item. Check that this leaves only an undo step and a changed flag.

If someone runs the smoke test, fix what fails. Add the measured behaviour to `docs/BUILDERS.md`, and put the facts an agent needs into the tool descriptions.

## Not done, and why

- **A live AE run:** Emre's call.
- **Deadline submission and the Premiere round trip:** both leave After Effects, which is out of scope (Emre's rule: everything through AE itself). `ae_export_mogrt` covers the template side of a Premiere handoff.
- **VO transcription:** `ae_add_markers` places what a transcript says (SRT, VTT, ElevenLabs, Whisper). Producing the transcript stays outside, as VoxMark does today.
- **Render verification uses AE, not ffprobe** (no outside tools): `ae_verify_render` imports the render back and removes it again. That is two undo steps and a changed project, as its result says.
- **Left for when a job needs them:**
  - typed tools to parent, reorder, duplicate and delete layers (`ae_run_jsx` does these today);
  - single-layer snapshots;
  - matching a reference frame;
  - audio levels and fades;
  - a project JSON export;
  - several AE instances;
  - failure recovery by id.
- **Failure paths with no direct test:** `ae_skill_run`, `ae_track_point` and `ae_key_greenscreen`. Their guards are small and type-checked.

## Suggested next steps

1. Push the branch to the private copy and open a PR there, so GitHub's CI runs both jobs on a clean Windows machine (Node 20, and AE's Node 17.7.2).
2. ~~Decide whether to release 0.4.0 untested in AE.~~ Released as v0.4.0 on 2026-11-03 without a live AE run, together with the new panel (below). Run the smoke test (`qa/ci-live.mjs`) and open the panel in AE 26 next.
   - **v0.4.1 released the same day** with the panel changes below (update button, one-AI Register with that twirls closed, service events in the Log, links in a footer). Jay previewed the panel in AE 26.3 on PRISM through the dev junction before the release. Update itself is first tried when 0.4.2 ships.
3. On a Mac: the macOS popup reading still open from 0.3.

## The 0.4.0 panel (2026-11-03)

Built from the panel design canvas (designs #21 to #24): session tiles (tool calls, queued, errors, median reply, checkpoints), a chart of the last 20 reply times, Register with as a four-way control, a full-width Copy setup command, and a Log that is closed, open below the tiles, or fills the panel (the corner-arrows button; the choice is kept in `localStorage`).

- **Where the numbers come from.** The server now writes one service-log line per MCP tool call (`tool <name> ok (<ms>ms)` or `tool <name> failed (<ms>ms): <why>`, in `mcp-rpc.ts`) and one per automatic checkpoint (`Checkpoint saved before <tool>: <file>`, in `tools/mutate.ts`, through the new `ctx.log`). `panel/client/common.js` (`parseToolLine`, `createSessionStats`) turns them into the tiles and the Log; a session starts at the service's `Listening on` line. Tested in `server/test/panel-stats.test.ts`.
- **Left out of the designs:** per-entry Undo (nothing on the server can undo one call's change; checkpoints and AE's own Undo still work) and plain-English descriptions of each call (the Log shows the tool name). New token and Save diagnostics stay, as small links (now in the footer under the Log).
- **The Log shows service events too** (added after Jay's first look in AE, where a fresh session showed only "Nothing yet" and a green raw log): server started, token loaded, MCP tools loaded, AE scripting ready, warnings and errors, in plain words (`describeEvent` in `common.js`). Per-evalScript `<-` lines stay in the raw log only. A new session keeps the start-up lines written in the 60 s before its `Listening on`. Panel messages (`logUi`) go through the same parser, so register results and update steps appear too.
- **Register with picks one AI** (Jay: one at a time, then copy that AI's command). The chips are a radio group (choice kept in `localStorage` as `chroma-ae-mcp.client`); Copy uses `register.cjs` `setupText`: `claude mcp add ...` with the token for Claude Code, `codex mcp add chroma-ae -- <node> <relay>` for Codex, and the `"chroma-ae": {command, args}` entry for Claude Desktop and Cursor. The one-click config writing (`setRegistered`) is no longer on the chips; it stays for re-registering Claude Code after New token.
- **Register with twirls down** (Jay: only needed once). It starts closed when any AI is already set up, open when none is, and keeps the user's own choice after a click (`chroma-ae-mcp.registerOpen`). Closed, it shows which AIs are set up. New token, Save diagnostics and Check for updates sit in a footer at the very bottom of the panel, under the Log (visible in every Log state, hidden while a question is open).
- **Update button.** `panel.js` ("Update from the latest GitHub release") fetches `releases/latest` 8 s after start and on Check for updates; `common.js` `parseLatestRelease` picks the `.zxp` and its SHA256 (the asset `digest`, else a 64-hex string in the release notes, so keep the SHA256 in the notes). Update downloads to `~/Downloads` (redirects followed), refuses on a SHA256 mismatch or a missing hash, then opens the file with `explorer.exe` / `open` so the registered ZXP installer runs. It does not unpack over its own extension folder: that needs admin for the shared CEP folder and could delete through a dev junction. A junctioned (dev) install shows the notice without the button. Checked against the live v0.4.0 release (download and hash match); not yet clicked inside AE.
- **Not yet seen in AE.** The README screenshots are the real `index.html` and `style.css` rendered in headless Chrome with sample data.

---

# Handover: AE control and roadmap P2, 2026-10-29 to 2026-10-30

This picks up where the work stands after two sessions with Emre on the Windows PC:
- what was built;
- how it was checked;
- what the code review found and what changed because of it;
- what is still open.

Everything here is on GitHub as stacked pull requests. Jay merged #1 into `main` on 2026-10-30, with a fix commit on top (`c8bd645`), and rebased #3 and #4 onto it; #6 was rebased onto that #4 (`feat/ae-control` at `5013831`) the same day.

## Where it is

| PR | Branch | Base | What |
|---|---|---|---|
| #1 (merged) | `feat/motion-preview` | `main` | `ae_contact_sheet`, `ae_motion_graph`, scaled snapshots |
| #2 | `feat/auto-checkpoints` | #1 | automatic checkpoints before every write, minimized-AE screenshots, the live smoke test |
| #3 | `feat/motion-review` | #2 | `ae_motion_review` with easy-ease fixes |
| #4 | `feat/ae-control` | #3 | Claude Desktop relay, `ae_ask_user` and curve easing, effect tools, `ae_brief` and `ae_taste`, `ae_track_point`, `ae_key_greenscreen` |
| #6 | `feat/roadmap-p2` | #4 | this round: skills, data builds, reframe, asset import, diagnostics, panel registration, macOS popups, runner prep |

**Merging:**
- Merge in order: #1, #2, #3, #4, then #6. Number 5 was never used: GitHub skipped it.
- #1 is in `main`. When #2 merges, retarget #3 to `main`, and so on down the stack, rebasing each onto the new base. `mcp-bundle.cjs` conflicts in a rebase are resolved by running `npm run bundle` in `server/` at that commit, never by merging the text.
- The earlier PRs were merged by rebase, which keeps the topic commits.

**Heads-up: `main`'s CI is red** since the #1 merge (run 41069493864).
- The cause: `c8bd645` changed `motion.ts`, `motion.jsx` and `render.ts` without `npm run bundle`, so the "Panel bundle is up to date" step fails.
- The fix: run `npm run bundle` in `server/` on `main` (or in the next PR to land there) and commit `panel/client/mcp-bundle.cjs`.
- #6 is not affected: it carries a bundle built from its own sources, and its CI is green.

**The user's ground rules** (they apply to anything built on this):
- Everything happens inside After Effects. No outside tools such as SAM, OpenCV or Python. One narrow exception: Adobe Media Encoder may render instead of AE, per render, only when the agent has asked the user and passes `user_confirmed: true` (`ae_render_queue_render` with `engine: "media_encoder"`).
- Popups are never suppressed.
- Jay commits and pushes, or says when to.

**#6's commits:**

Each commit builds, passes its tests and has an up-to-date bundle on its own.

| Commit | Topic |
|---|---|
| `f8de083` | AE skills |
| `87400b7` | `ae_build_from_data` and `ae_reframe` |
| `21f3dde` | `ae_import_assets` with a watcher, and `ae_diagnostics` |
| `d7c7563` | panel registration and Save diagnostics |
| `b98f7d9` | macOS popups |
| `a237d78` | runner prep, smoke checks, docs and this file |

## What #6 adds (tools 48 → 55)

| Area | Tools and files | What it does |
|---|---|---|
| Skills | `ae_skill_list`, `ae_skill_save`, `ae_skill_run`; `server/src/skills.ts`, `server/src/es3-lint.ts`, `tools/ext/skills.ts`, `panel/host/ext/skills.jsx` | Reusable recipes kept as `SKILL.md` plus `1.jsx`, `2.jsx` (see the notes below). |
| Data builds | `ae_build_from_data`; `tools/ext/data.ts`, `panel/host/ext/data.jsx` | One copy of a template comp per CSV or JSON row (see the notes below). |
| Social reframe | `ae_reframe`; `tools/ext/reframe.ts`, `panel/host/ext/reframe.jsx` | Copies a comp to 16:9, 1:1, 4:5, 9:16 or any size (see the notes below). |
| Assets | `ae_import_assets`, `AssetWatcher`; `server/src/assets.ts`, `tools/ext/assets.ts`, `panel/host/ext/assets.jsx` | `_assets/` next to the .aep goes into an `_Assets` bin, with subfolders mirrored. |
| Diagnostics | `ae_diagnostics`; `tools/ext/diagnostics.ts`, `POST /admin/diagnostics` in `service.js`, the panel's **Save diagnostics** button | One markdown file in `<data dir>/diagnostics/` (see the notes below). |
| Registration | `panel/tools/register.cjs`, the panel's **Register with** chips | Claude Code goes through its CLI (`claude mcp add --scope user`). Claude Desktop, Cursor and Codex get the stdio relay, so their configs never hold the token (see the notes below). |
| macOS popups | `panel/tools/ae-dialogs-mac.js`; the darwin branch in `tools/ext/dialogs.ts` | `ae_dialogs` and `ae_dialog_respond` through System Events (JXA via `osascript`). Handle = window index × 100 + sheet index. |
| Live runner | `.github/workflows/ae-live.yml` (manual), `qa/ci-live.mjs`, `docs/CI-RUNNER.md` | A self-hosted Windows runner labelled `after-effects` (see the notes below). |

**Skills:**
- Project skills live in `ae-skills/` next to the .aep; global ones in `<data dir>/skills/`.
- A working `ae_run_jsx` can be saved by its `op_id`, which `ae_run_jsx` now returns.
- A run is one evalScript, so it is one undo group.
- Steps compile in `core.jsx`'s scope, through the new `A.compileInCore`, the same as `ae_run_jsx`.

**Data builds:**
- Text, numbers, colours and footage come from columns.
- Every cell is checked against the template's properties before AE is touched.
- Text that runs off the frame is flagged.
- `in_place` updates a single comp, such as a chart.

**Social reframe:**
- Backgrounds cover the new frame.
- Other top-level layers and controller nulls, measured together with their children, are pinned to the nearest edge of the safe area at their resting pose, and shrunk to fit.
- Track mattes follow their layer; audio is left alone.
- A guide layer shows the safe area, and the read-back lists what is still outside it.

**Assets:**
- Numbered stills become sequences: 3 or more frames, 3 to 7 digits, not `_v002` versions.
- Already-imported files are skipped.
- `watch: true` polls every 5 s with `quiet:` evals, which are not logged unless they fail.

**Diagnostics:**
- The file holds versions, what is in flight and for how long, the queues, quarantine, settings, popups and the end of the log.
- The token is redacted.
- It waits for AE for up to 5 s and never aborts the eval.

**Registration:**
- Changed configs are backed up once, as `<file>.chroma-bak`.
- Regenerate token registers Claude Code again.
- CLI calls are asynchronous, so the panel stays responsive.

**Live runner:**
- `ci-live.mjs` checks the CEP extension points at the checkout.
- It reloads the panel service through its debug port (8097), and waits for the "Listening" log line.
- It then runs the smoke test.

**Shared changes:**
- `ToolContext` has `dataDir` and `serviceInfo`.
- `core.jsx` exposes `A.plainResult` and `A.compileInCore`.
- `settings.json` has `asset_watch`.
- `scripts/lint-jsx.mjs` got the same regex-versus-division fix as `es3-lint.ts`.

## How it was checked

**Unit tests:**
- 257 pass in 26 files (202 before this round).
- The JSX lint is clean on 11 files.
- The bundle check sees 55 tools on Node 22. CI also runs it on CEP's Node 17.7.2.

**Live smoke** (`qa/smoke-mcp.mjs`, AE 26.2.1, Windows):
- 53 checks, including every new tool.
- In the last run `aerender` stalled before "Launching After Effects", the known flake. A retry of the same render produced all 5 frames.
- An earlier run on the same code before the review fixes, and `qa/ci-live.mjs` end to end, were 53/53.

**Live scenes:**
- **Skills:**
  - a captured `ae_run_jsx` re-run as a project skill;
  - `args`, `prev` and `results` passed between steps;
  - non-ES3 code refused;
  - a failing step reported with its step and line.
- **Data:**
  - three language rows, with the long Turkish title flagged as off the frame;
  - a chart bar set in place;
  - `1,5` refused with a hint to use a point.
- **Reframe to 9:16, 1:1 and 4:5:**
  - a background covered the frame;
  - a controller null with a wide child was shrunk as a group;
  - a text track matte stayed aligned with its plate (checked in rendered frames);
  - a slide-in lower third was pinned at rest, not mid-slide;
  - an audio layer was left alone.
- **Assets:** a 4-frame sequence went into `_Assets/flora/renders`; the watcher imported a dropped file in 3 s.
- **Panel:**
  - the chips show the right state, with Claude Code and Claude Desktop registered on this PC;
  - Save diagnostics writes the file;
  - the Cursor and Codex chips were tested only against a fake home, because neither client is installed here.

## Code review (2026-10-30)

**Method:**
- Five Sonnet reviewers each read one area of the uncommitted diff.
- Opus checked every finding against the code, reproduced the lint ones, and measured the AE questions live.
- The same reviewers fixed the confirmed findings, and Opus re-ran everything above.

**Found and fixed:**
- **Skills:**
  - A skill marked `mutates: false` ran unguarded even when its steps wrote. Now any run given `expect` is guarded, checkpointed and one undo group.
  - The ES3 lint mistook a regex after `return` for division and the reverse, after `i++ /`. Both let a later `let` through. The same bug in `scripts/lint-jsx.mjs` is fixed too.
  - Steps compiled in a different scope from `ae_run_jsx`.
  - A step's size was limited in characters on save but in bytes on read, so large non-ASCII steps vanished.
  - Smaller fixes:
    - stale numbered steps are cleared;
    - the folder name is the skill's identity;
    - Windows device names (`con`, `nul` ...) are refused;
    - `args_example` keeps its spacing;
    - an unreadable skill is reported instead of thrown.
- **Data:**
  - `1,5` was split into a list, and a bad row aborted the build halfway. Cells are now validated against the template (dimensions, colour, key count, footage), and a row error names the row and what was already built.
  - Smaller fixes:
    - every key is read back for multi-key writes;
    - off-frame text is measured at its resting pose;
    - a quoted empty CSV cell isn't dropped;
    - name patterns resolve in one pass.
- **Reframe:**
  - Children of controller nulls were never measured or reported.
  - Track mattes moved independently of their layer.
  - Animated layers were pinned at their mid-point.
  - Audio layers were treated as points.
  - A lone `width` was ignored, and sizes over 30000 reached AE.
- **Assets:**
  - Files copied in with old dates (Windows Explorer keeps them) were never auto-imported. Arrival is now the newest of mtime, ctime and birth time.
  - `logo_v002`/`logo_v003` were merged into a sequence.
  - A watcher tick and a manual import could import the same file twice. The project is now re-read inside the write lease.
  - A render still writing frames was imported half done.
  - Smaller fixes:
    - the watcher backs off when AE fails;
    - `dry_run` no longer creates the folder;
    - turning watch on twice no longer resets it;
    - paths are NFC-normalised.
- **Diagnostics:** two saves in one second overwrote each other, and repeated saves queued extra status evals.
- **Registration:**
  - The backup was overwritten on every write, losing the original.
  - A failed `claude mcp add` deleted the working entry. The old one is now restored.
  - Codex TOML with a commented header, or another form of the entry, got a duplicate table.
  - The CLI blocked the panel.
  - Smaller fixes: tokens are redacted everywhere; comments in JSON get a readable error; symlinked configs are written through.
- **macOS popups:**
  - The "closed" check could never be false.
  - A sheet with an empty title could be confused with another window at the same index. The listed text is now a second guard.
  - Error -1719 was always read as a missing permission.
- **CI:** a multi-line pwsh step only failed on its last command. The smoke test couldn't re-run into a fixed `--dir`. A service reload wasn't confirmed.

**Checked and not a bug:**
- Audio-only layers do have a Transform group in scripting.
- A separated Position reads fine through `ADBE Position`. Both were measured on AE 26.2.1.

**Left as is:** both are low-impact edge cases.
- A skill error raised inside other code reports that code's line number.
- Frames of one sequence with mixed padding form two groups.

## Not done, and why
- **QA scenarios VoxMark 4–5 and Gulp 1–5:** the AFX-VoxMark and AFX_Gulp repos aren't on this PC.
- **macOS popup reading:** written and unit-tested with a mocked runner, never run on a Mac. It needs Accessibility (and Automation > System Events) permission for After Effects. Try `ae_dialogs` with a Save prompt open.
- **The self-hosted runner:** not registered. A machine and a repo admin are needed (`docs/CI-RUNNER.md`). The runner must run in the logged-on session, not as a service. The workflow stays manual until it is green a few times.
- **Obsidian capture:** skipped, because `OBSIDIAN_API_KEY` isn't set on this PC.

## Where to find things
- **Data dir** (`%LOCALAPPDATA%\chroma-ae-mcp`, `~/Library/Application Support/chroma-ae-mcp`): token, `settings.json` (auto checkpoints, taste, asset watch), `service.log`, `diagnostics/`, `skills/`, `frames/`, `renders/`, `dialogs/`, `relay-tools-cache.json`.
- **Next to a project:**
  - `<name>.brief.json` (`ae_brief`);
  - `ae-skills/` (project skills);
  - `_assets/` (staging);
  - `_mcp_checkpoints/` (auto and manual checkpoints);
  - `_mcp_backups/` (copies taken by `ae_save`).
- **Trap rules measured on AE 26:** `docs/BUILDERS.md`. Feature status: `docs/FEATURES.md`.
- **Live test:** `node qa/smoke-mcp.mjs --dir <fresh dir under a /_work/qa/ path>`. On a runner: `node qa/ci-live.mjs`.
- **Reload after a bundle or `host/ext/*.jsx` change:** reload the service page at `http://localhost:8097` (CDP `Runtime.evaluate location.reload()`), with no AE restart needed. After a `core.jsx` change, clear `$.global.__chromaAe` first.

## Suggested next steps
1. Merge #1 to #4 and then #6, in order, then cut a release. Bump `VERSION` and run `scripts/package.ps1`; the new files under `panel/tools` ship automatically.
2. On a Mac:
   - try `ae_dialogs` and `ae_dialog_respond` on a Save prompt;
   - check the panel's Register chips;
   - run the smoke test.
3. Set up the AE runner and turn on `push` for `ae-live.yml`.
4. Write the VoxMark 4–5 and Gulp scenarios on a machine with those repos.
5. From `docs/FEATURES.md`, P2 candidates are audio waveform and beat cues (inside AE, from the render), track mattes and layer creation tools, and roving keys in `ae_motion_review`.
