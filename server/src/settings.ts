import * as fs from "node:fs";
import * as path from "node:path";
import { defaultDataDir } from "./quarantine.js";
import { instanceId } from "./instance.js";

export interface AutoCheckpointSettings {
  /** Copy the saved .aep before every write tool. */
  enabled: boolean;
  /** Skip projects whose .aep is larger than this, in megabytes. */
  max_mb: number;
}

/** What kind of edit a learned taste rule comes from (ae_learn_taste). */
export const TASTE_RULE_KINDS = [
  "ease_influence",
  "overshoot",
  "layer_duration",
  "animation_timing",
  "edge_margin",
  "font_size",
  "fill_color",
] as const;
export type TasteRuleKind = (typeof TASTE_RULE_KINDS)[number];
export const TASTE_CONFIDENCE = ["low", "medium", "high"] as const;
export type TasteConfidence = (typeof TASTE_CONFIDENCE)[number];

/**
 * A preference the user confirmed after ae_learn_taste noticed it in their
 * edits. `value` is the number the rule is about (a ratio, a margin as a share
 * of the comp's short side, a font size ratio), a cubic-bezier for ease rules,
 * or an [r, g, b] colour; null when the rule is only words.
 */
export interface TasteRule {
  id: string;
  kind: TasteRuleKind;
  /** The rule in plain words, for the agent to read. */
  text: string;
  value: number | number[] | null;
  confidence: TasteConfidence;
  /** How many separate edits it rests on. */
  samples: number;
  /** In how many reviews (sessions) it showed up. */
  reviews: number;
  saved_at: string;
}

export const MAX_TASTE_RULES = 50;

/** The user's motion taste, kept across projects (ae_taste); ae_motion_review follows it. */
export interface TasteSettings {
  /** cubic-bezier [x1, y1, x2, y2] whose handle lengths review fixes use instead of easy ease. */
  preferred_ease: number[] | null;
  /** Linear timing on opacity and effect parameters is deliberate, so the review leaves it alone. */
  allow_linear_non_motion: boolean;
  /** Overshoot past keyframe values is unwanted, so the review reports it as low instead of info. */
  avoid_overshoot: boolean;
  /** What the user has said about their taste, for the agent to read. */
  notes: string;
  /** Rules the user confirmed from ae_learn_taste. Absent until the first one is saved. */
  rules?: TasteRule[];
}

function finiteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/** Keeps the well-formed rules (at most MAX_TASTE_RULES, one per id, the last wins) and drops the rest. */
export function sanitizeTasteRules(raw: unknown): TasteRule[] {
  if (!Array.isArray(raw)) return [];
  const byId = new Map<string, TasteRule>();
  for (const r of raw) {
    if (!r || typeof r !== "object") continue;
    const x = r as Record<string, unknown>;
    if (typeof x.id !== "string" || x.id.length === 0 || x.id.length > 80) continue;
    if (!(TASTE_RULE_KINDS as readonly string[]).includes(x.kind as string)) continue;
    if (typeof x.text !== "string" || x.text.length === 0) continue;
    if (!(TASTE_CONFIDENCE as readonly string[]).includes(x.confidence as string)) continue;
    let value: number | number[] | null = null;
    if (finiteNumber(x.value)) value = x.value;
    else if (Array.isArray(x.value) && x.value.length > 0 && x.value.length <= 4 && x.value.every(finiteNumber)) value = [...(x.value as number[])];
    else if (x.value !== null && x.value !== undefined) continue;
    const samples = finiteNumber(x.samples) && x.samples >= 0 ? Math.floor(x.samples) : 0;
    const reviews = finiteNumber(x.reviews) && x.reviews >= 0 ? Math.floor(x.reviews) : 0;
    const savedAt = typeof x.saved_at === "string" && !Number.isNaN(Date.parse(x.saved_at)) ? x.saved_at : new Date(0).toISOString();
    byId.set(x.id, {
      id: x.id,
      kind: x.kind as TasteRuleKind,
      text: x.text.slice(0, 400),
      value,
      confidence: x.confidence as TasteConfidence,
      samples,
      reviews,
      saved_at: savedAt,
    });
  }
  return [...byId.values()].slice(-MAX_TASTE_RULES);
}

/** Auto-import of new files in `<project dir>/Chroma/MCP/assets/` into the `_Assets` bin (ae_import_assets watch). */
export interface AssetWatchSettings {
  enabled: boolean;
  /** When watching was turned on (ISO); only files changed after it are imported automatically. */
  since: string | null;
  /** Mirrors the `recursive` arg the watch was turned on with; scanAssets() default (true) otherwise. */
  recursive: boolean;
  /** Mirrors the `sequences` arg the watch was turned on with; scanAssets() default (true) otherwise. */
  sequences: boolean;
}

/** ae_plan: whether the agent asks the user before a task (the panel's "Ask first" button). */
export interface PlanSettings {
  /** Off by default: the agent goes ahead with the plan's defaults and says what it assumed. */
  ask_first: boolean;
}

/**
 * The segmentation helper (ae_segment, server/src/segment/): which Python runs it, where its files live, which model.
 * Null is the default for each. Set by hand in settings.json: ae_segment_setup installs into `root` and only reads
 * the others. `allow_install` is the person's consent to ae_segment_setup's download, for a machine nobody opens the
 * panel on (there the panel's SAM section installs with the person's own button): set by hand only, never by a tool or
 * the panel. ae_segment and ae_segment_setup read the file again when it changed.
 */
export interface SegmentSettings {
  /** Absolute path of a Python that has torch, transformers>=5.25,<6, numpy and pillow. Null: the managed one. */
  python: string | null;
  /** Absolute folder for the helper's weights, job frames and logs. Null: `<data dir>/seg`. */
  root: string | null;
  /** tiny, small, base-plus, large (SAM 2.1), sam3 or a Hugging Face repo id. Null: sam3 when it is installed and runs on a GPU here, else DEFAULT_SEGMENT_MODEL (large). */
  model: string | null;
  /** Whether ae_segment_setup may install (0.6 to about 5 GB). Off by default; only a person switches it on. */
  allow_install: boolean;
  /** When the person accepted Meta's licence in the panel before a SAM 3 download. Only the panel writes it; no tool can. */
  sam3_license_accepted?: Sam3LicenseAcceptance;
  /** When the person accepted CorridorKey's licence and the model licences in the panel before its install. Only the panel writes it. */
  corridorkey_license_accepted?: Sam3LicenseAcceptance;
}

export interface Sam3LicenseAcceptance {
  license: string;
  url: string;
  accepted_at: string;
}

/** The models the helper knows by name (SAM 2.1 sizes, and sam3); anything else must be a Hugging Face repo id ("owner/name"). */
export const SEGMENT_MODEL_NAMES = ["tiny", "small", "base-plus", "large", "sam3"] as const;
/**
 * The SAM 2.1 model of a run that names none (neither `model` nor the segment.model setting) and cannot use SAM 3: large
 * on every device, a GPU's or a CPU's. A smaller one is faster with rougher edges, so only the caller or the setting
 * picks it. (ae_segment picks sam3 first when it is installed and usable on a GPU here: segment.ts chooseModel.)
 */
export const DEFAULT_SEGMENT_MODEL = "large";
const SEGMENT_REPO_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+$/;

export function isSegmentModel(v: unknown): v is string {
  return typeof v === "string" && ((SEGMENT_MODEL_NAMES as readonly string[]).includes(v) || SEGMENT_REPO_ID.test(v));
}

/** An absolute path (either platform's form), at most 1000 characters. */
function absolutePath(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= 1000 && (path.isAbsolute(v) || path.win32.isAbsolute(v) || path.posix.isAbsolute(v));
}

export interface Settings {
  auto_checkpoint: AutoCheckpointSettings;
  taste: TasteSettings;
  asset_watch: AssetWatchSettings;
  plan: PlanSettings;
  segment: SegmentSettings;
}

export const DEFAULT_SETTINGS: Settings = {
  auto_checkpoint: { enabled: true, max_mb: 250 },
  taste: { preferred_ease: null, allow_linear_non_motion: false, avoid_overshoot: false, notes: "" },
  asset_watch: { enabled: false, since: null, recursive: true, sequences: true },
  plan: { ask_first: false },
  segment: { python: null, root: null, model: null, allow_install: false },
};

export function defaultSettingsFilePath(): string {
  return path.join(defaultDataDir(), "settings.json");
}

function cloneTaste(t: TasteSettings): TasteSettings {
  const copy: TasteSettings = { ...t, preferred_ease: t.preferred_ease ? [...t.preferred_ease] : null };
  if (t.rules) copy.rules = t.rules.map((r) => ({ ...r, value: Array.isArray(r.value) ? [...r.value] : r.value }));
  return copy;
}

function cloneDefaults(): Settings {
  return {
    auto_checkpoint: { ...DEFAULT_SETTINGS.auto_checkpoint },
    taste: cloneTaste(DEFAULT_SETTINGS.taste),
    asset_watch: { ...DEFAULT_SETTINGS.asset_watch },
    plan: { ...DEFAULT_SETTINGS.plan },
    segment: { ...DEFAULT_SETTINGS.segment },
  };
}

// Same MIN_HANDLE bound ext/animate.ts's curveToSides() clamps to at apply
// time (duplicated here rather than imported, to avoid this settings module
// depending on a tools/ext/* module): x1 can't be 0 (AE's influence floor
// is 0.1%) and x2 can't be 1, or the stored curve would silently come out
// different from what was stored the moment it's actually applied. x1 = 1
// and x2 = 0 are both fine -- curveToSides() doesn't clamp those ends.
const MIN_HANDLE = 0.001;

function isCurve(v: unknown): v is number[] {
  return (
    Array.isArray(v) &&
    v.length === 4 &&
    v.every((n) => typeof n === "number" && Number.isFinite(n)) &&
    v[0] >= MIN_HANDLE && v[0] <= 1 && v[2] >= 0 && v[2] <= 1 - MIN_HANDLE
  );
}

/**
 * Server settings, held in memory and mirrored to
 * `%LOCALAPPDATA%\chroma-ae-mcp\settings.json` so they survive a restart.
 * Unknown or invalid values on disk fall back to the defaults.
 *
 * A change reads the file again first when it changed on disk (a hand edit), so it lands on top of that edit. A file
 * that cannot be read or parsed (a hand edit with a stray backslash) changes nothing: the settings in memory stay as
 * they were (the defaults at startup), the file is not written over until it reads again (a change in the meantime
 * lives in memory only), and `loadError` says why, for the tools to report.
 */
export class SettingsStore {
  private readonly filePath: string;
  private settings: Settings = cloneDefaults();
  /** The file's mtime when this store last read or wrote it (null: no file). */
  private seenMtimeMs: number | null = null;
  private loadErrorText: string | null = null;

  /**
   * A fleet instance (see instance.ts) shares this file with the person's own After Effects, so its asset_watch lives
   * in memory only: never read from the file, never written to it (the file keeps whatever asset_watch it has).
   */
  private readonly assetWatchInMemory: boolean;

  constructor(filePath: string = defaultSettingsFilePath(), opts: { assetWatchInMemory?: boolean } = {}) {
    this.filePath = filePath;
    this.assetWatchInMemory = opts.assetWatchInMemory ?? instanceId() !== null;
    this.loadFromDisk();
  }

  get path(): string {
    return this.filePath;
  }

  /** Why the file could not be read the last time it was, or null. While it is set, changes do not touch the file. */
  get loadError(): string | null {
    return this.loadErrorText;
  }

  get(): Settings {
    return {
      auto_checkpoint: { ...this.settings.auto_checkpoint },
      taste: cloneTaste(this.settings.taste),
      asset_watch: { ...this.settings.asset_watch },
      plan: { ...this.settings.plan },
      segment: { ...this.settings.segment },
    };
  }

  /**
   * Reads the file again when it changed since this store last read or wrote it (a hand edit while the panel runs),
   * and says whether it did. Values that do not validate keep their defaults, as at startup; a file that does not
   * parse leaves the settings as they were (loadError).
   */
  refreshIfChanged(): boolean {
    const m = this.mtimeOnDisk();
    if (m === this.seenMtimeMs) return false;
    this.loadFromDisk();
    return true;
  }

  /**
   * segment.allow_install, for tests and code that stands in for a person's hand edit. No tool and no panel route calls
   * this, so an agent cannot give itself the consent.
   */
  setSegmentAllowInstall(on: boolean): Settings {
    this.refreshIfChanged();
    this.settings = { ...this.settings, segment: { ...this.settings.segment, allow_install: on === true } };
    this.saveToDisk();
    return this.get();
  }

  /** The panel's SAM 3 licence checkbox (segment/sam3-panel.ts, on Download). No tool calls this. */
  recordSam3LicenseAcceptance(acceptance: Sam3LicenseAcceptance): Settings {
    this.refreshIfChanged();
    this.settings = { ...this.settings, segment: { ...this.settings.segment, sam3_license_accepted: { ...acceptance } } };
    this.saveToDisk();
    return this.get();
  }

  /** The panel's CorridorKey licence checkbox (segment/ck-panel.ts, on Install). No tool calls this. */
  recordCkLicenseAcceptance(acceptance: Sam3LicenseAcceptance): Settings {
    this.refreshIfChanged();
    this.settings = { ...this.settings, segment: { ...this.settings.segment, corridorkey_license_accepted: { ...acceptance } } };
    this.saveToDisk();
    return this.get();
  }

  /** Null, or an absolute path for python / root and a model name or repo id for model; anything else is refused. */
  updateSegment(patch: Partial<Omit<SegmentSettings, "allow_install" | "sam3_license_accepted" | "corridorkey_license_accepted">>): Settings {
    this.refreshIfChanged();
    const next = { ...this.settings.segment };
    if (patch.python !== undefined) {
      if (patch.python !== null && !absolutePath(patch.python)) throw new Error("segment.python must be an absolute path, or null");
      next.python = patch.python;
    }
    if (patch.root !== undefined) {
      if (patch.root !== null && !absolutePath(patch.root)) throw new Error("segment.root must be an absolute path, or null");
      next.root = patch.root;
    }
    if (patch.model !== undefined) {
      if (patch.model !== null && !isSegmentModel(patch.model)) throw new Error(`segment.model must be one of ${SEGMENT_MODEL_NAMES.join(", ")} or a Hugging Face repo id, or null`);
      next.model = patch.model;
    }
    this.settings = { ...this.settings, segment: next };
    this.saveToDisk();
    return this.get();
  }

  updatePlan(patch: Partial<PlanSettings>): Settings {
    this.refreshIfChanged();
    const next = { ...this.settings.plan };
    if (typeof patch.ask_first === "boolean") next.ask_first = patch.ask_first;
    this.settings = { ...this.settings, plan: next };
    this.saveToDisk();
    return this.get();
  }

  updateAssetWatch(patch: Partial<AssetWatchSettings>): Settings {
    this.refreshIfChanged();
    const next = { ...this.settings.asset_watch };
    if (patch.enabled !== undefined) next.enabled = patch.enabled;
    if (patch.since !== undefined) next.since = patch.since;
    if (patch.recursive !== undefined) next.recursive = patch.recursive;
    if (patch.sequences !== undefined) next.sequences = patch.sequences;
    this.settings = { ...this.settings, asset_watch: next };
    this.saveToDisk();
    return this.get();
  }

  updateTaste(patch: Partial<TasteSettings>): Settings {
    this.refreshIfChanged();
    const next = cloneTaste(this.settings.taste);
    if (patch.preferred_ease !== undefined) next.preferred_ease = isCurve(patch.preferred_ease) ? [...patch.preferred_ease] : null;
    if (patch.allow_linear_non_motion !== undefined) next.allow_linear_non_motion = patch.allow_linear_non_motion;
    if (patch.avoid_overshoot !== undefined) next.avoid_overshoot = patch.avoid_overshoot;
    if (patch.notes !== undefined) next.notes = patch.notes;
    if (patch.rules !== undefined) next.rules = sanitizeTasteRules(patch.rules);
    this.settings = { ...this.settings, taste: next };
    this.saveToDisk();
    return this.get();
  }

  updateAutoCheckpoint(patch: Partial<AutoCheckpointSettings>): Settings {
    this.refreshIfChanged();
    const next = { ...this.settings.auto_checkpoint };
    if (patch.enabled !== undefined) next.enabled = patch.enabled;
    if (patch.max_mb !== undefined) next.max_mb = patch.max_mb;
    this.settings = { ...this.settings, auto_checkpoint: next };
    this.saveToDisk();
    return this.get();
  }

  private mtimeOnDisk(): number | null {
    try {
      return fs.statSync(this.filePath).mtimeMs;
    } catch {
      return null;
    }
  }

  /**
   * Reads the file into fresh settings and takes them only when it parsed. No file: the defaults. A file that cannot
   * be read or parsed: the settings stay as they were and loadError says why.
   */
  private loadFromDisk(): void {
    this.seenMtimeMs = this.mtimeOnDisk();
    const memoryAssetWatch = this.assetWatchInMemory ? { ...this.settings.asset_watch } : null;
    if (!fs.existsSync(this.filePath)) {
      this.settings = cloneDefaults();
      if (memoryAssetWatch) this.settings.asset_watch = memoryAssetWatch;
      this.loadErrorText = null;
      return;
    }
    let parsed: {
      auto_checkpoint?: Partial<AutoCheckpointSettings>;
      taste?: Partial<TasteSettings>;
      asset_watch?: Partial<AssetWatchSettings>;
      plan?: Partial<PlanSettings>;
      segment?: Partial<SegmentSettings>;
    } | null;
    try {
      parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
    } catch (err) {
      this.loadErrorText = err instanceof Error ? err.message : String(err);
      return;
    }
    const next = cloneDefaults();
    const ac = parsed?.auto_checkpoint;
    if (ac && typeof ac === "object") {
      if (typeof ac.enabled === "boolean") next.auto_checkpoint.enabled = ac.enabled;
      if (typeof ac.max_mb === "number" && ac.max_mb > 0) next.auto_checkpoint.max_mb = ac.max_mb;
    }
    const t = parsed?.taste;
    if (t && typeof t === "object") {
      if (isCurve(t.preferred_ease)) next.taste.preferred_ease = [...t.preferred_ease];
      if (typeof t.allow_linear_non_motion === "boolean") next.taste.allow_linear_non_motion = t.allow_linear_non_motion;
      if (typeof t.avoid_overshoot === "boolean") next.taste.avoid_overshoot = t.avoid_overshoot;
      if (typeof t.notes === "string") next.taste.notes = t.notes;
      if (Array.isArray(t.rules)) {
        const rules = sanitizeTasteRules(t.rules);
        if (rules.length > 0) next.taste.rules = rules;
      }
    }
    const aw = parsed?.asset_watch;
    if (aw && typeof aw === "object") {
      if (typeof aw.enabled === "boolean") next.asset_watch.enabled = aw.enabled;
      if (typeof aw.since === "string" && !Number.isNaN(Date.parse(aw.since))) next.asset_watch.since = aw.since;
      if (typeof aw.recursive === "boolean") next.asset_watch.recursive = aw.recursive;
      if (typeof aw.sequences === "boolean") next.asset_watch.sequences = aw.sequences;
    }
    const pl = parsed?.plan;
    if (pl && typeof pl === "object" && typeof pl.ask_first === "boolean") next.plan.ask_first = pl.ask_first;
    const sg = parsed?.segment;
    if (sg && typeof sg === "object") {
      if (absolutePath(sg.python)) next.segment.python = sg.python;
      if (absolutePath(sg.root)) next.segment.root = sg.root;
      if (isSegmentModel(sg.model)) next.segment.model = sg.model;
      if (typeof sg.allow_install === "boolean") next.segment.allow_install = sg.allow_install;
      // The panel's record of the person accepting Meta's licence: kept across restarts and later saves, and only
      // when it has the shape the panel writes.
      const lic = sg.sam3_license_accepted;
      if (lic && typeof lic === "object" && typeof lic.license === "string" && typeof lic.url === "string" && typeof lic.accepted_at === "string" && !Number.isNaN(Date.parse(lic.accepted_at))) {
        next.segment.sam3_license_accepted = { license: lic.license, url: lic.url, accepted_at: lic.accepted_at };
      }
      const ck = sg.corridorkey_license_accepted;
      if (ck && typeof ck === "object" && typeof ck.license === "string" && typeof ck.url === "string" && typeof ck.accepted_at === "string" && !Number.isNaN(Date.parse(ck.accepted_at))) {
        next.segment.corridorkey_license_accepted = { license: ck.license, url: ck.url, accepted_at: ck.accepted_at };
      }
    }
    if (memoryAssetWatch) next.asset_watch = memoryAssetWatch;
    this.settings = next;
    this.loadErrorText = null;
  }

  private saveToDisk(): void {
    // A file that did not read stays as the user left it; the change lives in memory until the file reads again.
    if (this.loadErrorText !== null) return;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmpFile = `${this.filePath}.tmp-${process.pid}`;
    let toWrite: Record<string, unknown> = this.settings as unknown as Record<string, unknown>;
    if (this.assetWatchInMemory) {
      // Leave the file's own asset_watch as it is (the person's After Effects owns it).
      toWrite = { ...toWrite };
      delete toWrite.asset_watch;
      try {
        const onDisk = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as { asset_watch?: unknown } | null;
        if (onDisk && typeof onDisk === "object" && onDisk.asset_watch !== undefined) toWrite.asset_watch = onDisk.asset_watch;
      } catch {
        // No file yet: nothing to keep.
      }
    }
    fs.writeFileSync(tmpFile, JSON.stringify(toWrite, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpFile, this.filePath);
    this.seenMtimeMs = this.mtimeOnDisk();
  }
}
