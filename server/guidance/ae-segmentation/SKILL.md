---
name: ae-segmentation
description: "Keep a hand, a person or an object in front of a replaced screen, sign, wall or truck side with the chroma-ae MCP, without asking the user for a roto layer: ae_segment (SAM 3 or SAM 2.1, run on this machine) makes a matte layer per object from a short name such as the hand (SAM 3), a box or a few clicks, or with from_occluders from no clicks at all, ae_track_multi keeps it out of the surface's track (holdout_layers) and ae_occluder_matte makes the final edge from it (seg_layer). Covers the install, SAM 3's Hugging Face access (the person's step), text prompts and several instances (needs_choice), prompts in comp pixels, background runs, the flags and the review sheet, corrective prompts (more), the limits of a raw SEG matte, and when the user's own roto layer is still the better answer. Load when something passes in front of a tracked surface, for roto, rotoscoping, Roto Brush, Object Matte, cutting out or isolating a person or an object, a holdout or garbage matte, or when a tool says it needs a roto layer."
metadata:
  version: "1.1.0"
---

# Segmentation: a matte of what passes in front

A hand crosses a replaced screen. A person walks past a sign, a wall or a truck side that gets a new
picture. What is in front needs a matte, and you make it: do not ask the user for a roto layer.

- `ae_segment` runs SAM 3 or SAM 2.1 on this machine (nothing is uploaded). From a name, a box or a
  few clicks on one frame it follows each object through the range and adds one matte layer per object, named
  `<name> SEG <object>`: run `screen`, object `hand` gives `screen SEG hand`.
- `ae_track_multi` takes that layer as `holdout_layers`, so what is in front does not pull the
  surface's track.
- `ae_occluder_matte` takes it as `seg_layer` and makes the final soft edge against the surface's
  clean look.

A raw SEG layer is not a final edge (section 7). After Effects' own Object Matte and Roto Brush cannot
be scripted, so you cannot run them. A roto layer the user made is still accepted wherever it was
(section 8).

Some tool notes still say a hand or a person needs a roto layer of the user's own
(`ae_screen_replace`, `ae_screen_foreground`'s `not_a_key_screen`, `ae_garbage_matte`). Read them as
this workflow: make the matte with `ae_segment`, and ask for the user's roto only in the cases of
section 8.

## Reaching the tools

None of these is a core tool. `ae_segment`, `ae_occluder_matte`, `ae_track_multi` and
`ae_screen_foreground` are in the `tracking_patching` group, `ae_annotate_frame` in `review`. On the
default (core) toolset find them with `ae_search_tools { pattern: "^ae_segment" }` (or a `query` such
as "keep in front"), read a tool's schema with `ae_get_tool_schema { names: [...] }` before its first
use (the schema has the last word on field names), and call it with
`ae_invoke_tool { name, arguments }`. On the full toolset call them directly: there
`ae_track_multi` is listed as `ae_track { action: "multi" }` and `ae_screen_foreground` as
`ae_screen { action: "foreground" }` (the old names still work). `ae_segment_setup` is in the same group as `ae_segment`.

`ae_segment`, `ae_occluder_matte` and a track with `holdout_layers` take
`expect: { project_path, comp_id }` (the path from `ae_status`) and a new `idempotency_key` on every
call. The `ae-live-session` skill has the rules for writes.

## Which tool for which shot

| The shot | Do |
|---|---|
| Something crosses a green or blue screen | `ae_screen_foreground`: a key gives the edge. No segmentation. |
| Something crosses a tracked surface that shows a picture or print: a screen with content, a sign, a wall, a truck side (`ae_screen_foreground` answers `not_a_key_screen`) | `ae_segment`, a track with the SEG layer as `holdout_layers`, then `ae_occluder_matte` with `seg_layer`: sections 1 to 6. |
| The user already has a roto layer of it | Use theirs: section 8. |
| No tracked surface behind the object (a title behind a person, a new sky behind hair) | A SEG layer is a holdout or garbage matte there, not a final edge. Say so before you start: sections 7 and 8. |

## 1. The runtime, and the one-time install

Segmentation needs a local runtime: Python, PyTorch and the SAM 2.1 weights. Without it `ae_segment`
answers `segment_runtime_missing` (with `message` and `missing`) before it renders or changes
anything. Then:

0. Installing is a setting only the user can switch on: `segment.allow_install`, off by default,
   shown as `settings.allow_install` in `status`. While it is off, `install` refuses
   (`state: "refused"`, `error: "install_not_allowed"`) even with `user_confirmed: true`, and no MCP
   tool can change it (the panel's route for it sits behind the same Bearer token as the MCP, so a shell
   could reach it; the chat confirmation, `user_confirmed`, is the guard for that). If the user agrees to the install, tell them to tick "Allow segmentation
   install" in the settings (gear) menu of the Chroma AE MCP panel (or set
   `"segment": { "allow_install": true }` in `settings.json`; the refusal names the file), then
   call install. Never edit `settings.json` yourself.
1. `ae_segment_setup { action: "status" }` says whether this machine is supported, what an install
   downloads, how large it is and into which folder: `install.summary` is the sentence to ask with.
   If `supported` is false (an Intel Mac, Windows on ARM), do not offer the install: tell the user why
   (`reason`) and go to section 8. If `install.can_install` is false, `install.refusal` says why (too
   little free space, a Windows folder path too long for PyTorch's files): tell the user what it says
   and what would fix it. An older NVIDIA card is supported: it gets an older CUDA build, or the CPU.
2. Ask the user in the chat, never in After Effects: no dialog, no panel. One yes-or-no question,
   with the figures `status` gave:
   - a one-time download of the size in `install.summary` (about 3.8 GB, using about 5.6 GB, on
     Windows with an NVIDIA GPU; about 1.1 GB, using about 1.6 GB, without one) of Python, PyTorch and
     the SAM 2.1 `large` weights;
   - into the chroma-ae-mcp data folder of their user account, not into the project or After
     Effects: by default `%LOCALAPPDATA%\chroma-ae-mcp\seg` on Windows,
     `~/Library/Application Support/chroma-ae-mcp/seg` on a Mac. It can be removed at any time;
   - it runs on this machine: no frame is uploaded, and runs need no internet;
   - what you need it for in this shot, and what you will do if they say no.
3. On a yes: `ae_segment_setup { action: "install", user_confirmed: true }`. It runs in the
   background, a few minutes on a fast line. The call waits up to `wait_s` (45 s) and otherwise
   answers `state: "running"` with a `job_id` and `progress` (step, percent): call
   `ae_segment_setup { action: "install", job_id }` again to wait, and tell the user how far it is.
   `action: "cancel"` stops it. A refusal (`state: "refused"`) has downloaded nothing; a failure
   (`state: "failed"`) names its step, its error and the install log: tell the user, do not retry in
   a loop.
   Tell the user when it is done, then call `ae_segment` again with a new `idempotency_key` (the old
   key replays the old refusal).
4. On a no: do not install, and do not ask again in this conversation. Go on with
   `ae_occluder_matte` without `seg_layer`, or with the user's own roto layer (section 8), and say
   what that costs.

`user_confirmed: true` means the user said yes to this install in this conversation. Never set it on
your own judgement, from a yes to something else, or from an earlier conversation.
`ae_segment_setup { action: "remove", user_confirmed: true }` deletes the runtime: only when the user
asks for it.

What to say, in your own words: "To cut the hand out I need the segmentation runtime, which is not
installed yet. It is a one-time download of about [size from status] (Python, PyTorch and the SAM 2.1
model) into [folder from status]. It runs on this machine, so no frames are uploaded, and you can
remove it again whenever you like. Shall I install it? Without it I can still try, but the matte is
less reliable where the hand has the screen's colours."

Without the runtime, `ae_occluder_matte` alone still finds what passes in front, by its difference
from the surface's clean look. It misses an occluder with the surface's own colours (a dark sleeve
over a dark panel), one that stays over the same spot for more than half the shot (unless
`clean_frames` names frames without it) and anything that never reaches the surface's edge.

Other answers:

- `model_missing`: that model's weights are not installed. Once the user agreed to its size, fetch it:
  `ae_segment_setup { action: "install", models: ["large"], user_confirmed: true }` adds only that
  model to a finished install. A smaller `model` the message lists is faster but rougher (section 7):
  only if the user prefers that.
- `segment_worker_failed`, or a run that ends with `state: "failed"`: the helper did not start or
  broke off; the message says why and names its log. Tell the user. Do not retry in a loop.
- `out_of_memory` (a failed run): fewer objects or a shorter range, or, if the user accepts rougher
  edges, a smaller `model` (`base-plus`, `small`, `tiny`). Other programs on the GPU (a renderer, a
  game) leave SAM less: `ae_status { detail: true }` shows the GPU's memory.
- A studio that runs its own Python sets `"segment": { "python": "<absolute path>" }` in
  `settings.json` in the same data folder. That file is theirs to edit, not yours.

## 1a. SAM 3: what only the person can do

SAM 3 is optional. SAM 2.1 (section 1) stays the fallback and runs without it. `ae_segment` picks SAM 3
on its own when it is installed and runs on this computer's GPU; otherwise SAM 2.1 large. `model: "sam3"`
asks for it (also on a CPU, where it is slow: about 6 to 9 s a frame); `model: "large"` forces SAM 2.1.

SAM 3 is Meta's, under the SAM License (a custom licence, not Apache-2.0 like SAM 2.1: use, modification
and distribution are allowed under its own terms, with trade-control restrictions). Its weights are
gated: they cannot be downloaded without a Hugging Face account that Meta has approved. This product
never redistributes them; each person downloads them under their own acceptance. It needs an NVIDIA GPU
as far as is known (Meta lists a CUDA GPU; Apple GPUs are refused here because it was never tried
there; a small GPU is refused with `sam3_gpu_too_small`). SAM 3.1 is not used: its repository holds
Meta's own checkpoint format, not the transformers format this runtime loads.

You cannot do the first three steps; tell the person, in the chat, what each is:

1. Make a Hugging Face account (huggingface.co).
2. Open https://huggingface.co/facebook/sam3 and request access (it asks for contact details). Meta
   approves each request by hand: it can take time. Nothing works until it shows access granted.
3. Log in on this computer once, in a terminal: `hf auth login` (it asks for a token from
   huggingface.co/settings/tokens and Hugging Face's own tool keeps it). You never ask for, see or
   handle the token, and this tool never prints or stores it.
4. Then, with the person's yes in the chat and `segment.allow_install` on (section 1):
   `ae_segment_setup { action: "install", models: ["sam3"], user_confirmed: true }`. It adds about 3.4 GB
   beside SAM 2.1 large. The summary `status` gives names the licence and the link: say them.

`ae_segment_setup { action: "status" }` shows `sam3`: whether the weights are here, the Hugging Face login
and access (true, false, or null when unknown; never the token), the licence, and `next` says which step
is missing. An install refuses before downloading with `hf_login_missing` (no login: tell them to run
`hf auth login`), `hf_access_missing` (the account has no access yet: the model page, Meta's approval),
or `sam3_revision_unset` (this build pins no version of the weights: nothing to do but use SAM 2.1 and tell
the user). Do not retry these in a loop.

## 2. Prompts: say which thing

First choose the kind of prompt:

- **A thing that has a name** ("the hand", "phone screen", "the person in the red coat"): a **text
  prompt**, `{ name, text: "the hand" }`, section 2a. SAM 3 finds every instance of it and tracks each.
  Prefer it: you do not have to read coordinates off a half-size picture, and a wrong coordinate is how
  the wrong thing gets cut out.
- **A thing that has no name** (a shadow, a patch of surface, one of ten identical cups, a part of an
  object): a **box** or **clicks**, below. They work with SAM 3 and SAM 2.1.

A box or click prompt marks the object on one frame. SAM follows it through the range, forwards and
backwards, and finds where it enters and leaves.

- **The frame** (`time`, comp seconds): one where the object is whole, sharp and clear of its
  surroundings. Not the frame it enters on, not its fastest motion. It must lie between `start` and
  `end`.
- **Look first.** `ae_annotate_frame { comp_id, time, grid: 100 }` draws the frame under a grid ruled
  in comp pixels, and `zoom` (a region in comp px) enlarges a part of it: read the box off the
  rulers. `ae_snapshot_frame`'s picture at `path` is half size by default: double what you read off
  it. Prompts are comp pixels at full size. A box off the comp is refused; a box in the wrong place
  is not.
- **A box** `{ left, top, right, bottom }` round the whole object on that frame, a few pixels loose.
  Prefer it: a box says how much of the thing you mean.
- **Points** `[{ x, y, label }]`, up to 10: `object` on it, `background` on what is not it. With a
  box they refine it: a `background` click on the piece of surface or the neighbour inside the box.
  Without a box give at least one `object` click, and expect SAM to guess the extent (the finger, the
  hand or the arm).
- **One object for what moves as one**: a hand with its sleeve and the phone it holds, a person with
  their bag. Two objects that touch leave 2 to 5 px between them that belong to neither.
- **Separate things are separate objects** (two passers-by): 1 to 8 a call, each with its own `name`
  and its own `time`.
- **`from_occluders: { track, region }`** in place of `prompts`: the tool finds what stands in front
  of the tracked surface (the surface's `track` and `region`, as for `ae_occluder_matte`, with its
  `ref_time` and `clean_frames`) and prompts SAM itself: `max_objects` (default 6, up to 8), the
  largest first, each on the sampled frame where it shows best. It reads every `sample_every`-th frame
  (default 4, at most 64 frames), checks SAM's mattes against what it detected and runs SAM once more
  with prompts where SAM missed a part. Besides `<name> SEG occluder 1` and so on it adds
  `<name> SEG all`, every object in one matte: that is the layer for `seg_layer`. Use it when several
  things cross, or when you cannot tell from one frame what will. Give your own `prompts` for one
  particular thing, or before there is a track. Its result's `auto` says what it found (`objects`,
  `prompt_times`), left out (`dropped`), added (`coverage.added`) and still missed
  (`coverage.uncovered`), and gives the prompts it made as `as_prompts`.

## 2a. Text prompts (SAM 3)

`prompts: [{ name: "hand", text: "the hand" }]`. No `time`, no box. The whole range is searched: SAM 3
finds every instance of the phrase on every frame and follows each, with a stable instance id, a score
and the frames it is on. Short noun phrases work best ("hand", "phone screen", "red car"); one phrase,
one kind of thing. A phrase for something not in the shot finds nothing (`no_instances`): try another
word, or use a box.

Which instances to keep, per prompt:

- `select: { mode: "best", n: 1 }`: the highest scores. `{ mode: "nearest", point: {x, y}, time }`: the one
  nearest a point you read off the frame (`ae_annotate_frame` grid, comp px, full size): this is how
  "the hand over the screen" is told from another hand. `{ mode: "inside", box, time }`: the one in a
  box. `{ mode: "ids", ids: [..] }`: instance ids from an earlier run (same model and frames give the
  same ids). `{ mode: "all" }`: every instance.
- `box` (with `time`) on a text prompt only limits where instances are accepted: those whose centre is
  inside it on that frame. `min_score` drops weak ones.
- `layers: "separate"` (default): one layer per kept instance, `<name> SEG <object> <id>`, so each can be
  used or left out; `"combined"`: one layer per phrase, the union of its kept instances.
- `max_instances` (default 8) bounds the instances tracked at once.

**When several instances come back and you gave no `select`, nothing is written.** The answer is
`state: "needs_choice"`, with the message first, `instances[]` (id, score, `first_time`, `last_time`,
`box` in comp px) and `review_path`. Do not pick one yourself without looking: open the sheet, which
shows each instance outlined in its own colour and labelled `#id score` on several frames, decide which
one the shot means (ask the user when the sheet does not make it clear), and run again with that
`select`. The second run costs the same time as the first. One instance found needs no choice.

After a written run, `instances[]` lists every candidate, kept or not (`dropped_because`), and the review
sheet shows the kept ones with a solid outline and the others dotted and marked `(not kept)`. **Look at
it every time**: a text prompt can name the right kind of thing and still pick the wrong one of them.
The flags and `islands` of sections 4 and 5 still apply to each kept instance's matte; `faint` is not
raised for text instances. A score is the detection score on the frame the instance was first found and
does not change after. Clear objects scored 0.85 to 0.97 in the tests; a find near 0.5 can be a stray
sliver of a mask, so when the shot has one obvious thing of that name, `min_score: 0.7` keeps such finds
out of the choice (they are still listed, as dropped). An instance hidden for a few frames (behind
something) keeps its id when it comes back: its ranges have a gap there.

Text prompts need SAM 3 (section 1a). Without it `ae_segment` answers `text_needs_sam3` and says what
is missing; then use a box or clicks (SAM 2.1), or ask the person to set SAM 3 up.

## 3. The run

```
ae_segment {
  "comp_id": 12,
  "name": "screen",
  "prompts": [{ "name": "hand", "time": 3.2,
                "box": { "left": 812, "top": 440, "right": 1105, "bottom": 790 } }],
  "start": 2.0, "end": 6.5,
  "hide_layers": [{ "name": "screen INSERT" }],
  "expect": { "project_path": "D:/jobs/promo/promo.aep", "comp_id": 12 },
  "idempotency_key": "seg-screen-hand-1"
}
```

- **Range.** `start` and `end` default to the work area; at most 3000 frames a run. Cover every frame
  on which the object is over the surface: a frame outside the range has no matte, so nothing is
  held out or kept in front there. Do not cover more: every frame is rendered and segmented.
- **`hide_layers`.** SAM sees the comp as it renders. Switch off what covers the object: the insert
  already on the screen, a grade that hides it. Earlier SEG layers and the layers of
  `ae_occluder_matte` are switched off for you.
- **A saved project.** The mattes are PNG sequences in the project's `Chroma/MCP` folder. An unsaved
  project is refused: ask the user to save.
- **Two phases.** After Effects first renders every frame of the range. That holds the queue: no
  other tool call runs meanwhile, for at most `max_seconds` (540). Then SAM runs in the background and
  After Effects is free.
- **Speed.** Measured on HCW's U-Haul Walk plate on an RTX 3080 Ti: the render about 2 frames a
  second, SAM (`large`) about 6. So 540 s renders about 1000 frames of a light comp. A machine
  without a GPU runs `large` on the CPU, about 9 s a frame: the answer's `estimate` (`seconds`, and
  `up_to_seconds` with `from_occluders`) says how long. Tell the user before you wait on it, and keep
  the range short. A `running` answer's `progress` (`phase`, `done`, `total`, `seconds`) shows the
  pace. `from_occluders` first spends a few seconds of CPU on each sampled frame (`phase` "clean look"
  and "detect").
- **`render_budget`**: the range did not render in time, and the message says how many frames fit.
  Split the range into runs, each with its own `name` and a prompt on one of its own frames.
- **Waiting.** A call waits up to `wait_s` seconds (default 45, at most 60). If SAM is not done it
  returns `state: "running"` with a `job_id`: call again with `{ job_id, expect }` until `state` is
  `"written"`. Do not start a second run of the same thing meanwhile.
  `{ job_id, cancel: true, expect }` stops a run and writes nothing; a run that had already finished
  stays unwritten until a call without `cancel`.
- **A new `idempotency_key` on every call**, the `job_id` calls included. The same key with the same
  arguments returns the first answer again (`idempotent_replay: true`), and a replayed `running`
  never finishes.
- `unknown_job`: runs live in memory until the panel restarts. Start again without `job_id`.
- A run that finished but whose layers were not written says so: call again with its `job_id`. A
  `job_id` already written returns its result again with `already_written: true` and writes nothing.

The write adds one layer per object at the top of the comp, switched off, starting exactly on the
run's first frame, in one undo step (all or nothing). With `replace_existing` an object's earlier
layer gets the new sequence in place: its effects and the layers that use it as a track matte stay.
Earlier sequence folders are never deleted (undo and saved versions may read them); the result's
`notes` name them for the user. Leave the layers as they are: off, not moved, scaled, rotated,
parented, time-stretched, time-remapped or made 3D. `seg_layer` reads their files frame by frame from
the layer's start and refuses (`bad_args`, naming what to undo) a layer changed in any of those ways.

## 4. Read the result, then look at it

`state: "written"` gives the run's `range` (comp seconds) and, per object in `objects[]`:

- `layer`: the layer's name. Copy it from here for the next tools.
- `first_time`, `last_time`, `frames_present`: where SAM found it. Compare with the shot: does it
  enter and leave where you see it enter and leave? Null times mean it was never found: the prompt
  missed.
- `flagged[]`: stretches `{ from, to, worst, flags }`, in comp seconds; `flag_counts` counts the
  frames per flag.
- `at_frame_edge`: where it touches the frame's edge. Not a fault.
- `islands_removed`: parts SAM was unsure of that the run took out (`clean`, on by default).
- `corrections`: each `more` prompt and how it was applied (`refined`, or `memory` on an older
  transformers, where a background click alone does less).

| Flag | It means | Usual cause |
|---|---|---|
| `gap` | Absent between frames where it is present. | It went behind something (fine), or SAM lost it. |
| `jump` | Its area changed by over 35% while it hardly moved. | It took in a neighbour or a piece of the surface, or dropped a part. |
| `pop_spike` | Its outline flickered by more than a pixel for one frame. | Fast blurred motion, or a leak that comes and goes. |
| `faint` | SAM barely sees it. | Nearly out of frame or nearly hidden, or it is no longer the object. |
| `islands` | Parts SAM was unsure of were removed (the sheet boxes the largest in yellow). | Background beside the object (fine), or a real part SAM doubted: add an `object` click there with `more`, or run with `clean: false`. |

Flags only say where the matte changed oddly from frame to frame. A matte that steadily follows the
wrong thing has none. So, flagged or not:

**Open the PNG at `review_path` and look at it** before you say anything about the matte or pass the
layer on. It holds up to 6 close crops: the worst frame of each flagged stretch first, then frames
spread over the object's time in the shot. Magenta is the matte's 50% edge. The cyan band is its
soft fringe: how sure SAM is, not how soft the edge is. A tile's label is `f<i> <object> <flags>`,
where `i` counts frames from the run's first frame: its comp time is `range[0] + i / fps`.

On every tile:

1. Is the whole object inside the magenta line: fingertips, the sleeve, what it holds?
2. Is anything else inside it: a piece of the surface, the bezel, a neighbour?
3. Is the line on the object's edge? About 2 px inside a blurred edge is expected (section 7). A line
   that cuts across the object is not.

If `review_path` is null the sheet could not be made: say so, and judge the matte in the comp after
`ae_occluder_matte` instead. `stats_path` holds every frame's numbers.

## 5. Corrective prompts

Fix a stretch the sheet shows to be wrong, flagged or not, by running again with one more prompt on
its worst frame.

- The same call, without `job_id`: the same `name` and `prompts`, `replace_existing: true`, and on
  that object `more: [{ time, box?, points? }]` with `time` set to the stretch's `worst` (or the
  tile's frame). Up to 8 `more` entries per object.
- Look at that frame first, as in section 2: the object has moved since the first prompt.
- Every `more` entry needs a box or at least one point, of either label. It refines the mask the
  track already has on that frame (SAM 2's own correction), and the run tracks again from it.
  - A leak: a `background` click on the leak is enough.
  - A lost part: an `object` click on the part; a box round the whole thing if more is wrong.
  - A `gap` while it is in view: a box round it.
- Put all corrections into one rerun: the whole range is rendered and segmented again each time.
- After a `from_occluders` run, take its `auto.as_prompts`: the prompts it made, in `prompts` form
  (named `occluder 1` and so on). Add your `more` entry to the wrong object and run again with them
  as `prompts`. Under the same `name` with `replace_existing: true` the object layers get the new
  sequences in place, but `<name> SEG all` goes (a run with `prompts` writes no union): pass the
  object layers to `seg_layer` instead (up to 4).
- Not every flag is a fault. Leave a `gap` while it is behind something, `faint` on its last frames
  in view, and a `pop_spike` on a fast move whose outline is still on the object.
- Do not chase the edge with prompts. They settle which thing is the object; the inset on blurred
  edges and the filled thin gaps are the model's limits (section 7).
- Read the new result and look at the new sheet. After two rounds that did not fix a stretch, stop:
  show the user the tile and offer the choices in section 8.

## 6. Use the layer

**Order of work.**

1. Segment with your own `prompts`. They need no track.
2. Track the surface with the SEG layer as a holdout: `ae_track_multi` with `region` (or `screen` or
   `outline`; a points track takes no holdout), `expect` and
   `holdout_layers: [{ "name": "screen SEG hand" }]`.
   The plate is rendered without the SEG layer, and the surface under its matte, with a few pixels
   round it, is left out of every frame's fit. Every frame costs two renders. On HCW's U-Haul Walk the
   truck side tracked this way solved all 189 frames, `expected_error_px` 0.14 px mean and 0.31 px at
   its worst.
3. `ae_occluder_matte` with that track's `track_id` and the SEG layer as `seg_layer`.

A track made before you segmented, or the one `from_occluders` needs first, may be pulled while the
object is in front. Judge it by its worst frame, not its mean: `frames_not_ok` inside the object's
time, or `expected_error_px.worst_time` there with a `max` well above the `mean`. Then track again
with the holdout and use the new `track_id`. After a `from_occluders` run, hold out its
`<name> SEG all` layer.

**In front of the new picture.**
`ae_occluder_matte { comp_id, insert, plate, track, region, seg_layer, expect }`, up to 4 SEG
layers in `seg_layer` (their union is used). SAM's object then
decides what is in front, and the tool makes the edge: a soft alpha against the surface's clean look,
with the old surface's colour taken out. No `clean_frames` is needed: the SEG matte keeps the object
out of the clean look even where it stands over one spot all shot. `edge_out_px` stays 4 with
`seg_layer` (wider measured no better and added a faint halo); raise it only for a strongly
motion-blurred occluder, and look at the EDGE layer for a halo.

- Its result's `seg.check` lists the frames where the segmentation and its own colour check
  disagree: `leak_frames` and `worst_leak` (`{ time, px }`: SEG says in front, the pixels match the
  clean surface) and `missed_frames` and `worst_missed` (something large in front that SEG lacks).
  Look at those frames. A leak that is a real sleeve of the surface's colour stays; fix any other
  with a corrective prompt. A miss is another object (prompt it, or pass its SEG layer too), a part
  SEG lost, or print or light the clean look does not match, which SEG rightly leaves out.
- Then look at the comp, not only at the numbers: its `preview_path`, then `ae_snapshot_frame` at
  `scale: 1` on 6 to 9 frames spread over the shot (first and last included), the flagged times, the
  fastest motion and where the object enters and leaves, with `ae_annotate_frame`'s `zoom` on the
  edges. Look for an inside that is not solid, a rim or fringe of the old surface, old surface between
  the fingers, a hard or stepped edge on motion blur, and parts cut off.

**Elsewhere.** A SEG layer is a matte layer like any other: `matte_layer` of `ae_garbage_matte`
(`matte_type: "alpha_inverted"` cuts the object out of the targets), `holdout` of
`ae_cleanplate_setup`. Its edge is raw there (section 7).

## 7. What SAM does not give

Measured against an independent green-screen key (a hand over a laptop screen, 148 frames):

- **Motion blur.** The matte's edge sits 2 to 2.5 px inside a motion-blurred edge.
- **Thin gaps.** Background gaps narrower than about 4 px are filled: between fingers, through loose
  hair.
- **No soft edge.** The soft band is 2 to 4 px wide whatever the blur: it is confidence, not
  coverage. Nothing see-through (glass, smoke, a veil) comes out see-through.
- **Neighbours.** Objects that touch leave 2 to 5 px between them.
- **Smaller models are rougher.** Frames with a local error over 8 px: `large` 4, `base-plus` 13,
  `tiny` 26. `large` runs on every device unless the user asks for a smaller one.

On clips never used for tuning, also:

- **Frame edges.** Where the object runs off the top or bottom of the frame, the matte often stops
  2 to 6 px short of the edge: a strip of the plate shows under an arm. Look at that edge.
- **Fast motion blur.** On a fast move the edge sat 5 to 7 px inside the blur.
- **Holes** in dark creases where two hands touch, and parts dropped where they match what is behind
  them (a dark object in front of a dark coat).
- **The wrong thing, confidently.** Prompted on a shadow, SAM moved to a lit patch of the wall and held
  it with no flag. Only looking at the sheet, and `ae_occluder_matte`'s `seg.check`, catch that.

SAM decides which pixels are the object. It does not make the final edge. So a raw SEG layer is a
holdout or a garbage matte. On a tracked surface `ae_occluder_matte` makes the edge, because the
surface's clean look says what is behind the object. Where the background is not known, no tool here
makes that edge.

## 8. When the user's own roto layer is the better answer

- **They already have one** (a layer with masks round the object, a Roto Brush layer, one they
  mention). Use it; do not segment again what a person has drawn. A live roto layer goes to
  `ae_track_multi` as `holdout_layers`, to `ae_garbage_matte` as `matte_layer` and to
  `ae_cleanplate_setup` as `holdout`. `seg_layer` reads PNG files: it takes a roto only as a
  comp-size PNG sequence with the matte in its alpha, one file per frame, on an untransformed layer.
- **The edge matters and no tracked surface is behind it**: hair against a new sky, a title behind a
  person in motion blur.
- **Detail under the limits**: gaps under 4 px that must stay open (spread fingers over a bright
  screen, spokes, a net), or anything see-through.
- **Two corrective rounds did not fix a stretch.**
- **No runtime**: the user declined the install or the machine is not supported, and
  `ae_occluder_matte` alone misses the object.

Then tell the user what you found, show the tile or the frame, and offer the choice in the chat: a
roto layer of theirs for that object or stretch (Object Matte and Roto Brush are theirs to run in
After Effects), or the result as it is, with what is wrong with it named.

## Short rules

0. A thing with a name: a text prompt (SAM 3). A thing with none: a box or clicks. Several instances
   and no `select`: `needs_choice`, nothing written: look at the sheet, choose, run again.
1. Something passes in front of a tracked surface: make the matte with `ae_segment`. Do not ask for a
   roto layer first.
2. Runtime missing: ask in the chat, with the size, the folder, "one time" and "removable". Install
   only on a yes. Never ask in After Effects.
3. Prompts are comp pixels at full size, on a frame where the object is whole. A box first.
4. A new `idempotency_key` on every call. Continue a `running` run with its `job_id`.
5. Look at `review_path` before you say anything about the matte, flagged or not.
6. A wrong stretch: a `more` prompt at its `worst` time (a `background` click alone cuts a leak off),
   `replace_existing: true`, every correction in one rerun, at most two rounds.
7. A SEG layer is not a final edge. It goes to the track as `holdout_layers` and to
   `ae_occluder_matte` as `seg_layer`.
8. Judge the track and the comp by their worst frames. Look at the comp at full size, at its fastest
   motion.
9. Tell the user what you made, what you looked at and what is still not right.
