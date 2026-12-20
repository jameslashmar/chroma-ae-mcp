/**
 * The fixed texts the proof images draw (screen corners and replace, the screen draft, masks, mattes, the Photoshop fill, the
 * patch check). They live here so one test (label-glyphs.test.ts) can check that the label font has a glyph for every
 * character: a character it lacks is drawn as a blank and the text reads wrong. Texts that carry a layer name or a number are
 * built from the pieces below plus the sample in PROOF_LABEL_SAMPLES.
 */

export const LABEL_GIVEN = "given";
export const LABEL_MEASURED_ON_EDGES = "measured on the surface's edges";
export const LABEL_NOT_MEASURED = "not measured here";
export const LABEL_CHOSEN_INNER = "chosen inner";
export const LABEL_SNAPPED = "snapped";
export const LABEL_OUTER = "outer";
export const LABEL_DRAFT = "draft";
export const LABEL_DRAFT_NOW = "draft now";
export const LABEL_DRAFT_FIRST = "first put here";
export const LABEL_MASK_LEGEND_INPUT = "yellow = mask as stored, green = input (comp pixels)";
export const LABEL_MASK_LEGEND = "yellow = mask as stored (comp pixels)";
export const LABELS_PHOTOSHOP_SHEET = ["BEFORE", "AFTER", "AFTER + HOLE OUTLINE"];
export const LABELS_PATCH_CHECK_CELLS = ["A COMPOSITE", "B PLATE", "DIFF X4", "SEAM +2 STOPS"];

/** Every fixed text above. */
export const PROOF_LABELS: string[] = [
  LABEL_GIVEN,
  LABEL_MEASURED_ON_EDGES,
  LABEL_NOT_MEASURED,
  LABEL_CHOSEN_INNER,
  LABEL_SNAPPED,
  LABEL_OUTER,
  LABEL_DRAFT,
  LABEL_DRAFT_NOW,
  LABEL_DRAFT_FIRST,
  LABEL_MASK_LEGEND_INPUT,
  LABEL_MASK_LEGEND,
  ...LABELS_PHOTOSHOP_SHEET,
  ...LABELS_PATCH_CHECK_CELLS,
  // The corner names, the sheet's frame tags and the matte and mask lines, with sample numbers and names.
  "UL UR LR LL",
  "FIRST REFERENCE LAST FASTEST",
  "BEFORE t=0.5 AFTER + HOLE OUTLINE",
  "BEFORE REFERENCE 1.25 S",
  "PC Box: 0.25 px off",
  "0.16s: 83% of the outline on an edge (green on, red off)",
  "#3 f30 1.20s UL UR LR LL SNAPPED",
];
