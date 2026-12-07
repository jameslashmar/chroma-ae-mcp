---
name: ae-rig-effects
description: "Build custom effects (pseudo effects: one effect with many controls in folding groups) in After Effects, and convert a layer's loose Expression Controls into one, with ae_rig_effect. Load before building or converting a rig's controls with ae_rig_effect."
metadata:
  version: "1.0.0"
---

# Custom effects for rigs

A custom effect (a "pseudo effect") is one effect on a layer that holds many controls: sliders with
real ranges, checkboxes, colours, popups, in folding groups. It replaces a pile of loose Expression
Controls on a controller null. Two jobs:

- **Build** one from a spec and add it to a layer (`ae_rig_effect` action `build`).
- **Convert** the loose Expression Controls already on a layer into one, keeping values, keyframes
  and expressions, and rewriting every expression that read the old controls (action `convert`).

`read` looks at an applied effect, an .ffx file or the saved effects (action `read`).

## Reaching the tool

`ae_rig_effect` is **not** a core tool. It sits in the `rig_paths` group, so on the default toolset
reach it through the meta-tools:

- `ae_search_tools { query: "custom effect" }` (or `group: "rig_paths"`) to find it.
- `ae_get_tool_schema { name: "ae_rig_effect" }` for the full schema. Read it before first use.
- `ae_invoke_tool { name: "ae_rig_effect", arguments: { action: "build", ... } }` to call it. The
  member names `ae_rig_effect_build`, `ae_rig_effect_convert` and `ae_rig_effect_read` work too, with
  the same arguments minus `action`. If the full toolset is loaded, call them directly.

Every write takes `expect`: `{ project_path, comp_id? }`. Copy `project_path` from `ae_status`
exactly as it comes back (the open .aep's path, or the marker it gives for a project never saved).
Never type a marker yourself. Give each write a unique `idempotency_key`. Read state again before
writing: the person may be editing live.

## Build, convert, or re-apply

- **Build** when the controls are new: a fresh rig, or a clean version of an old one.
- **Convert** when the layer already has loose Expression Controls and expressions point at them.
  Convert keeps the animation and fixes the expressions. Never rebuild by hand what convert can do.
- **Re-apply a saved effect** (`saved: "Hex Rig"`) to give another layer the same effect. See Saving.

## The control vocabulary

Every control has `type` and `name`. Fields not listed for a type are refused. Examples:

```json
{ "type": "slider", "name": "Size", "default": 50, "valid_min": 0, "valid_max": 500,
  "slider_min": 0, "slider_max": 200, "precision": 1 }
{ "type": "slider", "name": "Mix", "default": 100, "valid_min": 0, "valid_max": 100, "precision": 0, "percent": true }
{ "type": "angle", "name": "Rotation", "default": 0 }
{ "type": "checkbox", "name": "Enable Glow", "default": true, "label": "On" }
{ "type": "color", "name": "Tint", "default": "#FF8800" }
{ "type": "point", "name": "Origin", "default": [50, 50] }
{ "type": "popup", "name": "Shape", "items": ["Circle", "Square", "(-", "Star"], "default": 1 }
{ "type": "layer", "name": "Target", "default_self": true }
{ "type": "group", "name": "Shape", "controls": [ { "type": "slider", "name": "Size" } ] }
{ "type": "label", "name": "Timing" }
```

Notes per type:

- **slider**: defaults valid -1000000 to 1000000, slider 0 to 100, precision 2. `percent` shows a %,
  `pixel` shows px; not both. The slider range must sit inside the valid range, and the default
  inside the valid range.
- **angle**: degrees.
- **checkbox**: `label` is the text beside the box (up to 31 ASCII characters, same rules as names).
- **color**: `[r, g, b]` in 0..1, or `"#RRGGBB"`. Default white.
- **point**: a default in **percent of the comp's size** (50, 50 is the comp's centre), not pixels.
  It is the comp's size whatever the layer's: [25, 75] in a 1920x1080 comp is 480, 810.
- **popup**: `items` are the choices; `"(-"` is a separator line. `default` is a **1-based** item
  number and must not point at a separator. Items must be unique and not contain `|`.
- **layer**: a layer picker. Default None, or `default_self: true` for the layer the effect goes on
  (the tool sets it after applying, because After Effects ignores that default in a preset).
- **group**: folds its `controls`. Groups nest up to 8 deep.
- **label**: a line of text that works as a sub-heading. It has no value.
- Every value control but the layer picker takes `keyframes: false` (no stopwatch). Slider, angle,
  colour, point and popup also take `hold: true` (hold keyframes only).

**Not supported yet** (a spec that sets them is refused): `point3d`, `invisible`, `collapsed` groups,
dimmed labels (`dim`), a slider with percent and pixel together, and angle or point defaults beyond
32767. A spec may hold at most 300 parameters; a group or label counts as two. Convert refuses a
3D Point Control for the same reason: leave it out of the sections and it stays on the layer.

## Laying out the sections

Order sections the way an animator works: the main look first, then shape, then timing, then colour,
then advanced options last.

- 3 to 8 controls per group. More than that, split the group.
- Use labels as sub-headings inside a long group.
- Keep only the 1 to 3 most used controls at the top level, above the groups.
- Names are short and in Title Case: 31 ASCII characters at most, no `"` and no `\`. No leading or
  trailing space.
- Names are unique across the whole effect, **group and label names included**. "Size" the slider
  and "Size" the group clash.
- The effect's name is up to 63 characters, with no `"` or `\`. Pick it once: expressions use it.

## Ranges

- `valid_min` / `valid_max` are what the rig can take. `slider_min` / `slider_max` are the useful
  range an animator drags through. Typing a value past the slider range still works inside the
  valid range.
- Precision 0 for counts and indices. 1 or 2 for sizes and distances. `percent: true` with precision 0
  for 0 to 100 mixes.
- Do not leave the valid range at the default of plus or minus a million when the rig breaks outside
  a sensible range.
- Convert widens a slider so its current value and keys fit and reports it in `notes`. A value outside
  an explicit valid range is a refusal.

## Convert workflow

1. Inspect the layer to get the exact control names: `ae_rig { action: "list" }` or
   `ae_get_layer_props`. Names are matched exactly.
2. Plan the grouping on paper: sections in the order above.
3. Run convert with `dry_run: true`. It changes nothing and writes no file. A grouping the server
   can't use comes back at once as `error: "bad_args"` with `problems` (a name that is not an
   Expression Control on the layer, a name listed twice, a value outside a range, a dropdown with
   unreadable items). Otherwise read:
   - `ok` and `refusals`: what the host refuses (a locked layer, an effect of that name already on
     the layer, an expression that reads another effect of the layer by number when that number
     would change, a project too big to search). Fix these first.
   - `expressions_to_rewrite`: how many expressions will change.
   - `unresolved`: references it could not rewrite (see below).
   - `index_refs`: references by number (`effect(9)`) that point at nothing, or that it can't place.
   - `left_loose`: Expression Controls on the layer that are in no section and stay.
4. Fix what needs fixing, then run again without `dry_run`, with `expect`.
5. Read the result and fix by hand what it lists.

The spec is only:

```json
{ "action": "convert", "comp_id": 12, "layer": { "name": "CTRL" }, "name": "Rig Controls",
  "sections": [ { "controls": ["Master Scale"] },
                { "name": "Shape", "controls": ["Width", "Height", "Roundness"] },
                { "name": "Timing", "controls": ["Delay", "Speed"] } ],
  "overrides": [ { "control": "Roundness", "valid_min": 0, "valid_max": 100, "percent": true, "precision": 0 } ] }
```

`sections[].name` is the group; leave it out for top-level controls. `controls` are the **old**
names in order. `overrides` (optional, per control): `name` (rename), `valid_min`, `valid_max`,
`slider_min`, `slider_max`, `precision`, `percent`, `pixel`, `items`. Types, values, keyframes and
expressions are read by the host from the controls. Do not type them.

A dropdown's items cannot be read on older After Effects: give `items` for it in `overrides`.
A control whose old name breaks the naming rules needs a new `name` in overrides.

**Scope.** `scope: "project"` (default) rewrites expressions in every comp. `scope: "comp"` rewrites
only the layer's comp: use it when other comps use a different layer with the same names.

**What gets rewritten** (to the by-name form, `effect("Rig Controls")("Width")`): `effect("Name")(1)`,
`effect("Name")("Slider")`, `.param(1)`, `thisComp.layer("X").effect("Name")(1)`,
`comp("C").layer("X").effect(...)`, a variable assigned once and used as the effect, and a
by-index `effect(3)(1)` on the same layer.

**What is left and listed** under `unresolved`: names built at run time (computed), a variable
assigned more than once, a layer or comp name that is ambiguous, lookups other than `effect()`, and
controls read inside a template string. Fix these by hand.

**Refused until fixed:** an expression that reads one of the layer's other effects by number, as in
`effect(4)("Blurriness")`, when removing the old controls would change that number. It would read a
different effect afterwards with no error. Change it to read by name (`effect("Gaussian Blur")`), then
convert.

**Undo.** The whole convert is one undo step: Ctrl+Z reverts it. If something fails before the old
controls are removed, the host puts everything back itself ("rolled back"); after that point it
says "partly applied; use Undo".

## Reading the results

Results are short by default. Fields you may see:

- `controls`, `sections` (one line per section: its name and a count), `read_with` (how an expression
  reads a control). `controls` counts only controls with a value, never groups or labels. A section
  is a top-level group, or a run of top-level controls (name null); a group inside a group counts
  toward its top-level section, so a Shape group holding 2 controls and a Corner Detail group of 2
  reads as Shape: 4. With `detail`, each section lists its control names instead of a count.
- `read` on an applied effect takes the layout from the spec when this server built the effect
  (`built_here: true`), and otherwise from After Effects' parameter list; `layout_note` says when
  that list's groups don't pair up and the sections are a guess. In that list an empty group looks
  like a label, so it is not shown as a section.
- `converted`, `keys_copied`, `expressions_moved`, `expressions_rewritten`, `removed` (convert).
- `failures` (only things that went wrong), `expression_errors` (expressions that now error),
  `still_naming_old_controls` (expressions that still name a removed control: fix by hand).
- `unresolved`, `index_refs`, `left_loose`, `warnings`, `notes`.
- Every list shows at most 10 entries. When there are more, a field of the same name with `_total` on the end (`failures_total`) has the count.
- `param_mismatches` (build): a control After Effects lists under another name or index.
- `selection_restored`, `layers_added`, `ffx_path`. `stray_layers_removed` comes with `detail`.

Pass `detail: true` to get everything: every control, every reference, the full read-back. Use it
when a short result does not explain a failure. Do not use it by default.

## Saving and reusing

- `save_as: "Hex Rig"` on a build or a (non-dry) convert saves the effect. `save_scope: "project"`
  (default) saves in the project's Chroma folder: for `D:/Jobs/Show.aep` the folder is
  `D:/Jobs/Chroma/MCP/Show effects/`. `"global"` saves for every project, in the data folder. An
  unsaved project cannot save with project scope.
- Effects saved by earlier versions, in `D:/Jobs/Show chroma effects/` beside the .aep, are still
  listed, read and applied, with `old_folder: true`. Nothing is written there, and their names stay
  taken for the project.
- **Names are never overwritten.** A taken name is refused: choose another.
- `build { saved: "Hex Rig" }` applies a saved effect to another layer. The project's saved effect is
  found first (its Chroma folder, then the old folder), then the global one.
- `convert { saved: "Hex Rig" }` applies the same grouping to another layer that has loose controls
  with the same names. It refuses if values do not fit the saved ranges, or a name is missing.
  Give `saved` alone, with no `name`, `sections` or `overrides`.
- `read { list_saved: true }` lists saved effects. `read { saved: "Hex Rig" }` shows one.
- A saved effect keeps its **match name**, so every layer it goes on carries the same effect.

## Expressions

- Read controls by name, effect name first: `effect("Rig Controls")("Width")`. `read_with` in the result shows the
  form.
- **Never by index.** A group takes two indexes (start and end), a label takes two, so index N is
  not the Nth control.
- **Renaming the effect breaks expressions** that name it. Choose the name once.

## Limits and caveats

- After Effects cannot create a pseudo effect by script. The server writes a preset (.ffx) and the
  host applies it. Every build gets a **new match name**, so an effect built twice is two different
  effects. To get the same effect on several layers, save it and re-apply the saved one.
- Applying selects the layer for a moment and restores the selection. A stray solid that a preset
  can leave is removed (`layers_added` shows it).
- A converted control that cannot take keyframes (for example a layer picker) reports dropped keys
  under `failures`.
- Convert looks through every expression in the project (the layer's own comp first). If that search
  stops early (a very big project, or 45 seconds), convert refuses rather than remove controls that
  unseen expressions may read. `scope: "comp"` gets through when no other comp reads the controls.
- The .ffx writer was worked out from Adobe's own presets. If a build fails with `apply_failed` or
  After Effects says the preset is damaged, keep the `ffx_path` from the error and report it.
- Always run a dry run before a real convert on a production project, and read `failures`,
  `expression_errors` and `still_naming_old_controls` afterwards.
