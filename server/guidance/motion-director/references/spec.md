# The spec: MOTION.md

Every piece gets a spec. It turns the brief's adjectives into numbers, and it is what the review
checks against. Read an existing one before touching the piece; if the brand has one, copy it in
and only add the piece's beats.

- **In After Effects (the chroma-ae MCP)** the spec is the brief's `motion` field: save it with
  `ae_brief` `set: {motion: {...}}` (register, signature_ease, durations_ms, stagger_ms,
  overshoot_max_pct, exit_ratio, platform, min_text_pct, facts, banned, beats). It is kept in
  `Chroma/MCP/` in the `.aep`'s folder, and `ae_motion_review`, `ae_timing_check` and
  `ae_house_style_check` take their thresholds from it. Write nothing beside the `.aep`: if you
  also keep the prose template below as a file, put it in `Chroma/MCP/` as `MOTION.md`.
- **Anywhere else** (Remotion, HyperFrames, Lottie, code) the spec is a `MOTION.md` beside the
  project.

Fill every field. Where the answer is unknown, write `ASK ME` (in the brief's `motion`, leave the
field out and ask: the register's defaults stand in until then); never invent a colour or a fact.

```markdown
# MOTION.md: <piece name>

## Goal
One sentence: what the viewer feels or knows at the end.
Audience: ...   Platform: ...   Sound: on / off by default

## Format
Size: 1920x1080 | 1080x1920 | 1080x1350 | 1080x1080     Fps: 24 | 25 | 30 | 60
Length: ... s    Music: ... BPM (or none)    Safe zones: see type-and-layout.md for the format

## Register
brand film / premium     (UI micro | brand film | energetic | handmade; at most a 90/10 mix)

## Motion language
Signature ease: (0.4, 0, 0.2, 1)  for about 80 % of moves
Arrival ease: expo out    Exit ease: cubic in, 40-50 % shorter than entrances
Camera ease: sine in-out
Durations: short 300 ms / medium 500 ms / long 800 ms   (in frames: ... / ... / ...)
Stagger: words 80 ms, items 60 ms, group total about 500 ms
Overshoot: 0 % (position and scale only, never opacity, colour or numbers)
Entrance pattern: mask reveal from below
Transitions: primary = <kind> for most seams; accents = <kind>, <kind>; hard cuts at most 1/3
Motion blur: fast moves only

## Look
Colours (hex, with a role each): background ..., text ..., accent ..., data ...
Type: display <font> <weight>, body <font> <weight>; title ... px, body ... px, floor 2.6 % of short side
Texture: grain / none     Background: never flat #000

## Facts
The approved names, dates and numbers. Nothing else appears on screen.
Sample data: labelled "illustrative data" on every frame it appears.

## Banned
Five things this piece must never do (start from review.md "Looks generated").

## Beats
| # | Time (s or beats) | Role | On screen | Hero frame at | Enter / lock / exit / bridge | Sound |
|---|---|---|---|---|---|---|
| 1 | 0-1.2 | hook | ... | 0.8 | ... | hit at 0.8 |

## Checks
The measured checks in review.md that apply, and any extra ones for this piece.
```

## Brand defaults

For Chroma's own pieces, the register is brand film, premium: signature ease (0.4, 0, 0.2, 1),
no overshoot, no glow or bounce, type still once landed, colours and fonts from
`chroma-brand-guidelines`, and the brand's spectrum used once per piece.
