import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as url from "node:url";
import { PNG } from "pngjs";
import { z } from "zod";
import { defaultDataDir } from "../../quarantine.js";
import { AGENT_SAFETY_GUIDANCE, type ToolDefinition } from "../common.js";
import { analysePaintedDialog, type OcrLine, type PngPixels } from "./dialog-geometry.js";
import { powershellExe } from "../../win-exe.js";
import { instanceId } from "../../instance.js";

export const JAY_DIALOG_RULES =
  "The user's dialog rules: (1) Popups are NEVER suppressed (never call app.beginSuppressDialogs). " +
  "(2) Answer ONLY dialogs first seen while one of our operations was running (caused_by_op is non-null; that says an operation was in flight, not that it raised the dialog, so a popup the user raised at the same moment looks the same: read what it says first), unless the user gave an explicit user_instruction. " +
  "(3) Destructive answers (Save, Don't Save, Replace, Delete, Overwrite, Discard, Remove, Revert, in any of After Effects' languages) require BOTH allow_destructive: true AND a non-empty user_instruction quoting the user's explicit instruction.";

export const DESTRUCTIVE_BUTTON_PATTERN =
  /save|don't save|dont save|replace|delete|overwrite|discard|remove|revert/i;

/**
 * Save (Don't Save), Replace, Delete, Overwrite, Discard, Remove and Revert as stems, in After Effects' UI languages
 * (English, German, French, Spanish, Italian, Brazilian Portuguese, Russian, Japanese, Korean, Chinese) and in the
 * wording of macOS's own sheets (German "Sichern"). Matched inside the label's skeleton, so a longer label
 * ("Nicht speichern", "Ne pas enregistrer", "保存しない") is caught by its stem. None of these is in a Cancel, OK, Yes,
 * No, Close or Continue of those languages (Spanish "Cancelar" is not Italian "Cancella").
 */
const DESTRUCTIVE_STEMS = [
  "save", "replace", "delete", "overwrite", "discard", "remove", "revert",
  "speicher", "sichern", "ersetz", "losch", "uberschreib", "verwerf", "entfern", "zurucksetz",
  "enregistr", "remplac", "supprim", "ecras", "retirer", "retablir",
  "guardar", "reemplaz", "sustituir", "elimin", "borrar", "sobrescrib", "descart", "quitar",
  "salva", "sostitu", "cancella", "sovrascriv", "scarta", "rimuov", "ripristin",
  "substituir", "excluir", "apagar", "sobrescrev",
  "сохран", "замен", "удал", "перезапис", "убрать", "вернуть", "восстанов",
  "保存", "置き換", "置換", "削除", "上書", "破棄", "除去", "取り除", "元に戻", "復帰",
  "저장", "바꾸", "대체", "교체", "삭제", "덮어", "버리", "폐기", "제거", "되돌", "복귀",
  "儲存", "替换", "替換", "取代", "删除", "刪除", "覆盖", "覆蓋", "覆寫", "放弃", "放棄", "丢弃", "丟棄", "捨棄", "移除", "还原", "還原", "復原",
];

/**
 * A label's letters with OCR's look-alikes made one, for the destructive check only (it can only add matches):
 * compatibility forms folded (fullwidth Ｓａｖｅ), accents dropped (Löschen read as Loschen), lower case, 0 → o,
 * 1 / i / | / ! → l, 5 → s; spaces and punctuation dropped.
 */
function skeleton(s: string): string {
  return (s ?? "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[|!]/g, "l")
    .replace(/[^\p{L}\p{N}]/gu, "")
    .replace(/0/g, "o")
    .replace(/[1i]/g, "l")
    .replace(/5/g, "s");
}

const DESTRUCTIVE_SKELETONS = DESTRUCTIVE_STEMS.map(skeleton);

/**
 * A body that asks about saving, or about changes ("Do you want to save changes before closing?"), in the languages
 * of DESTRUCTIVE_STEMS. English is matched on words (so "Project was saved." is not a question). Stems of alphabetic
 * scripts (Latin, Cyrillic) are matched inside the skeleton of each word on its own, so a stem cannot match across two
 * words ("Sind Sie sicher, nicht" is not "sichern"); stems of CJK scripts, which do not separate words, are matched in
 * the skeleton of the whole text. A stem can match a statement too: that only asks for the flags.
 */
const SAVE_QUESTION_ENGLISH = /\b(save|saving|unsaved|modified|change|changes)\b/i;
const SAVE_QUESTION_STEMS = [
  "speicher", "sichern", "anderungen", "enregistr", "modifications", "guardar", "cambios", "salva", "modifiche", "salvar", "alteracoes", "mudancas",
  // "modifi" covers modificado / modificato / modifié, "geandert" geändert, "alterad" alterado, "изменен" изменён
  "modifi", "geandert", "guardad", "cambio", "salvat", "alterad", "изменен", "保存", "変更", "저장", "변경", "儲存", "更改", "变更", "變更",
]
  .map(skeleton)
  .filter((w) => w !== "");
const SAVE_QUESTION_WORD_STEMS = SAVE_QUESTION_STEMS.filter((w) => /^[\p{Script=Latin}\p{Script=Cyrillic}]/u.test(w));
const SAVE_QUESTION_CJK_STEMS = SAVE_QUESTION_STEMS.filter((w) => !SAVE_QUESTION_WORD_STEMS.includes(w));

/** Cancel and Close as After Effects' UI languages write them (by labelKey): the only answers that keep both the file and the work. */
const CANCEL_OR_CLOSE_LABELS = new Set(
  [
    "cancel", "close", "abbrechen", "schließen", "schliessen", "annuler", "fermer", "cancelar", "cerrar", "annulla", "chiudi", "fechar",
    "отмена", "закрыть", "キャンセル", "閉じる", "취소", "닫기", "取消", "关闭", "關閉",
  ].map(labelKey)
);

/** True when the dialog text asks about saving or changes. */
export function isSaveQuestion(text: string): boolean {
  // NFKC first, so full-width letters ("ｓａｖｅ") are the plain ones the pattern knows.
  const t = (text ?? "").normalize("NFKC");
  if (SAVE_QUESTION_ENGLISH.test(t)) return true;
  const s = skeleton(t);
  if (s !== "" && SAVE_QUESTION_CJK_STEMS.some((w) => s.includes(w))) return true;
  return t
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .map(skeleton)
    .some((tok) => tok !== "" && SAVE_QUESTION_WORD_STEMS.some((w) => tok.includes(w)));
}

/**
 * On a dialog with several buttons that asks about saving or changes, every answer except Cancel and Close decides
 * whether work is saved or discarded (Yes saves over the file, No discards): destructive, whatever the label says.
 */
export function isSaveQuestionAnswer(text: string, buttonName: string): boolean {
  if (CANCEL_OR_CLOSE_LABELS.has(labelKey(buttonName))) return false;
  // CJK labels carry the mnemonic in brackets: 取消(C), キャンセル(C), 취소（C）. NFKC makes the full-width brackets plain.
  const bare = (buttonName ?? "").normalize("NFKC").replace(/\s*\([A-Za-z0-9]\)\s*$/, "");
  if (bare !== (buttonName ?? "").normalize("NFKC") && CANCEL_OR_CLOSE_LABELS.has(labelKey(bare))) return false;
  return isSaveQuestion(text);
}

export const DIALOG_EXEC_TIMEOUT_MS = 15_000;
export const MAX_DIALOG_TEXT_CHARS = 4_000;

export interface DialogButton {
  name: string;
  automationId: string;
  enabled: boolean;
  /** "ocr" when the label was read from a screenshot (the dialog is painted by AE itself). */
  source?: string;
  /** The label as OCR read it, only when it was corrected (0K -> OK). */
  raw_name?: string;
  /** True on the default button of an AE-painted dialog (outlined or filled in blue; Enter presses it). */
  default?: boolean;
  /** AE-painted dialog: where its label was read, in the window's pixels (as in its screenshot): what a click on it aims at. */
  box?: { x: number; y: number; w: number; h: number };
}

/** What can be answered without a person, for a dialog AE painted itself (OCR buttons). */
export interface UnattendedAnswers {
  /** Buttons that can be pressed without focusing AE. */
  answerable: string[];
  /** The default button (what Enter presses), when it was identified. */
  default_button?: string | null;
  /** Plain statement of what is and is not possible. */
  note: string;
}

export interface DialogCheckbox {
  name: string;
  checked: boolean;
}

export interface DialogBoundingRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RawPs1Dialog {
  handle: number;
  /** The window's DPI from GetDpiForWindow (96 = 100 %); 0 or missing when unknown. */
  dpi?: number;
  title?: string;
  class?: string;
  isModal?: boolean;
  text?: string;
  text_source?: string;
  buttons?: Array<{
    name?: string;
    automationId?: string;
    enabled?: boolean;
    source?: string;
  }>;
  checkboxes?: Array<{
    name?: string;
    checked?: boolean;
  }>;
  boundingRect?: {
    x?: number;
    y?: number;
    width?: number;
    height?: number;
  };
  rect?: {
    x?: number;
    y?: number;
    width?: number;
    height?: number;
  };
  screenshot?: string | null;
  /** AE-painted dialog: the OCR lines with word boxes (ae-dialogs.ps1); the buttons are derived here. */
  ocr_lines?: OcrLine[] | null;
  /** A screenshot kept only for the analysis (no screenshot directory); deleted after it is read. */
  analysis_png?: string | null;
  /** GetWindowRect as "left,top,right,bottom" (ae-dialogs.ps1); passed back as -ExpectRect. */
  win_rect?: string;
}

/** "info": one OK-like button, nothing to decide. "destructive": a button that loses work. "question": anything else. Advisory; the policy does not read it. */
export type DialogKind = "info" | "question" | "destructive";

export interface EnrichedDialog {
  handle: number;
  /** The window's DPI from GetDpiForWindow (96 = 100 %); 0 or missing when unknown. */
  dpi?: number;
  title: string;
  class: string;
  isModal: boolean;
  text: string;
  buttons: DialogButton[];
  checkboxes: DialogCheckbox[];
  boundingRect: DialogBoundingRect;
  screenshot: string | null;
  first_seen: string;
  caused_by_op: string | null;
  text_source?: string;
  /** Only for AE-painted dialogs (OCR buttons): which buttons ae_dialog_respond can press. */
  unattended?: UnattendedAnswers;
  /** AE-painted dialog: the label of the default button (what Enter presses), or null when it is not known. */
  default_button?: string | null;
  /** How the default was found: "ring" (blue outline, AE 26), "fill" (filled in blue, AE 27) or "only_button". */
  default_source?: "ring" | "fill" | "only_button" | null;
  /** Painted dialog with one button read: the button row shows another pill that was not read (so there are more buttons than listed). */
  other_pill_unread?: boolean;
  kind: DialogKind;
  window_rect?: string;
}

export type Ps1ListOutput =
  | {
      ok: true;
      ae_pid?: number | null;
      dialogs: RawPs1Dialog[];
    }
  | {
      ok: false;
      error: string;
    };

export type Ps1RespondOutput =
  | {
      ok: true;
      handle?: number;
      pressed: string;
      checked?: string | null;
      closed: boolean;
    }
  | {
      ok: false;
      error: string;
    };

interface SeenDialogMeta {
  handle: number;
  /** The window's DPI from GetDpiForWindow (96 = 100 %); 0 or missing when unknown. */
  dpi?: number;
  first_seen: string;
  caused_by_op: string | null;
  title: string;
  text: string;
  /** True when AE painted the dialog itself: ae_dialog_respond re-reads it and posts a key. */
  painted?: boolean;
  default_button?: string | null;
  /** The button labels as listed, joined with "|". */
  buttons?: string;
  /** What changes the identity of the dialog behind this handle (title, text without digits, buttons). */
  signature?: string;
  /** What the AGENT was last shown by ae_dialogs. Only that handler writes it: a background list must not reset it. */
  shown?: ShownSnapshot;
}

interface ShownSnapshot {
  title: string;
  text: string;
  buttons: string;
  default_button: string | null;
  rect: string;
  /** The agent was shown an AE-painted dialog (OCR buttons). */
  painted: boolean;
}

export type Ps1RunnerFn = (args: string[]) => Promise<string>;

interface DialogsRuntimeOverrides {
  platform?: NodeJS.Platform;
  ps1Runner?: Ps1RunnerFn;
  dialogsDir?: string;
  scriptPath?: string | null;
  nowIso?: () => string;
  /** Replaces the osascript run of ae-dialogs-mac.js on macOS (tests). */
  macRunner?: Ps1RunnerFn;
}

const inFlightOps: string[] = [];
const seenDialogs = new Map<number, SeenDialogMeta>();
let runtimeOverrides: DialogsRuntimeOverrides = {};

/**
 * Records that an operation with `opId` has started in After Effects.
 * Any modal dialog first discovered while `opId` is in flight will have
 * `caused_by_op` set to `opId`.
 */
export function noteOpStarted(opId: string): void {
  if (!opId || typeof opId !== "string") return;
  const existingIdx = inFlightOps.indexOf(opId);
  if (existingIdx !== -1) {
    inFlightOps.splice(existingIdx, 1);
  }
  inFlightOps.push(opId);
}

/**
 * Records that an operation with `opId` has finished.
 */
export function noteOpFinished(opId: string): void {
  if (!opId || typeof opId !== "string") return;
  const idx = inFlightOps.indexOf(opId);
  if (idx !== -1) {
    inFlightOps.splice(idx, 1);
  }
}

/**
 * Returns the currently in-flight operation ID (most recently started), or null.
 */
export function getCurrentInFlightOp(): string | null {
  return inFlightOps.length > 0 ? inFlightOps[inFlightOps.length - 1] : null;
}

/**
 * The After Effects process of this service (serviceInfo().instance.ae_pid). Every popup call is scoped to it, so a
 * second After Effects on the machine is never listed, watched or answered. Unknown (null): as before, every AfterFX.
 */
let aePidSource: () => number | null = () => null;

export function setOwnAePidSource(fn: (() => number | null) | null): void {
  aePidSource = fn ?? (() => null);
}

/** The pid from a serviceInfo() answer, or null. */
export function aePidOf(info: Record<string, unknown> | undefined): number | null {
  const inst = info && typeof info === "object" ? (info.instance as { ae_pid?: unknown } | undefined) : undefined;
  return inst && typeof inst.ae_pid === "number" && inst.ae_pid > 0 ? inst.ae_pid : null;
}

export function ownAePid(): number | null {
  try {
    const v = aePidSource();
    return typeof v === "number" && v > 0 ? v : null;
  } catch {
    return null;
  }
}

/** ["-AePid", "<pid>"] when this service's After Effects is known, else nothing. */
export function aePidArgs(pid: number | null = ownAePid()): string[] {
  return pid ? ["-AePid", String(pid)] : [];
}

/**
 * Test helper to configure runtime overrides (platform, runner, directory, clock).
 */
export function setDialogsTestOverrides(
  overrides: DialogsRuntimeOverrides
): void {
  runtimeOverrides = { ...overrides };
}

/**
 * Test helper to reset in-flight ops, seen dialogs, and test overrides.
 */
export function resetDialogsState(): void {
  inFlightOps.length = 0;
  seenDialogs.clear();
  runtimeOverrides = {};
  aePidSource = () => null;
}

/**
 * Scopes popup reading and answering to one After Effects process (a fixed pid); null or a non-positive number: not
 * known (today's behaviour). The service normally feeds the pid through setOwnAePidSource instead.
 */
export function setDialogsAePid(pid: number | null | undefined): void {
  const fixed = typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : null;
  aePidSource = fixed === null ? () => null : () => fixed;
}

/**
 * True in a fleet instance that does not know its own After Effects process (the Dynamic Link check that finds it
 * was skipped or failed). Popups are then neither read nor answered: a look without the pid would find the
 * person's own After Effects and the other instances, and could press their buttons.
 */
export function dialogsUnscopedInFleet(): boolean {
  return ownAePid() === null && instanceId() !== null;
}

export const UNSCOPED_IN_FLEET =
  "This is a hidden instance of a Chroma AE fleet that does not know its own After Effects process, so it does not read or answer popups " +
  "(a look without it would find the user's own After Effects and the other instances). If a popup seems to block it, a restart of this instance (ae_fleet, action restart) is the way out, but it needs force: true, it loses any unsaved work in this After Effects, and it is the user's decision: ask them first.";

/** The arguments of the long-running `ae-dialogs.ps1 -Mode watch`. */
export function watchSpawnArgs(scriptPath: string, parentPid: number, intervalMs: number, aePid: number | null = ownAePid()): string[] {
  return ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-Mode", "watch", "-ParentPid", String(parentPid), "-IntervalMs", String(intervalMs), ...aePidArgs(aePid)];
}

/**
 * Test helper to seed or inspect seen dialog tracking metadata.
 */
export function recordDialogSeenForTest(meta: {
  handle: number;
  /** The window's DPI from GetDpiForWindow (96 = 100 %); 0 or missing when unknown. */
  dpi?: number;
  caused_by_op: string | null;
  first_seen?: string;
  title?: string;
  text?: string;
}): void {
  seenDialogs.set(meta.handle, {
    handle: meta.handle,
    first_seen: meta.first_seen ?? currentNowIso(),
    caused_by_op: meta.caused_by_op,
    title: meta.title ?? "",
    text: meta.text ?? "",
  });
}

function currentPlatform(): NodeJS.Platform {
  return runtimeOverrides.platform ?? process.platform;
}

/** Windows reads popups with UI Automation (ae-dialogs.ps1), macOS with System Events (ae-dialogs-mac.js). */
function dialogsSupported(): boolean {
  const p = currentPlatform();
  return p === "win32" || p === "darwin";
}

function currentNowIso(): string {
  return runtimeOverrides.nowIso
    ? runtimeOverrides.nowIso()
    : new Date().toISOString();
}

export function defaultDialogsDir(): string {
  if (runtimeOverrides.dialogsDir) {
    return runtimeOverrides.dialogsDir;
  }
  return path.join(defaultDataDir(), "dialogs");
}

function getRuntimeBaseDir(): string {
  try {
    if (typeof __dirname === "string" && __dirname.length > 0) {
      return __dirname;
    }
  } catch {
    // Ignore in pure ESM environments where __dirname is not defined
  }
  try {
    if (
      typeof import.meta?.url === "string" &&
      import.meta.url.startsWith("file:")
    ) {
      return path.dirname(url.fileURLToPath(import.meta.url));
    }
  } catch {
    // Ignore
  }
  return process.cwd();
}

/**
 * Searches upwards from `startDir` (and `process.cwd()`) for
 * `panel/tools/ae-dialogs.ps1` or `tools/ae-dialogs.ps1`.
 */
export function locateDialogsPs1Script(startDir?: string): string | null {
  if (runtimeOverrides.scriptPath !== undefined) {
    return runtimeOverrides.scriptPath;
  }
  return locateToolScript("ae-dialogs.ps1", startDir);
}

/** Searches upwards for `panel/tools/<fileName>` or `tools/<fileName>`. */
export function locateToolScript(fileName: string, startDir?: string): string | null {
  const rootsToSearch = [startDir ?? getRuntimeBaseDir(), process.cwd()];
  const visited = new Set<string>();

  for (const start of rootsToSearch) {
    let dir = path.resolve(start);
    while (!visited.has(dir)) {
      visited.add(dir);
      const candidateA = path.join(dir, "panel", "tools", fileName);
      if (fs.existsSync(candidateA)) {
        return candidateA;
      }
      const candidateB = path.join(dir, "tools", fileName);
      if (fs.existsSync(candidateB)) {
        return candidateB;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  return null;
}

/**
 * Parses a single-line JSON output from `ae-dialogs.ps1`.
 * Searches from the last non-empty line in stdout to tolerate any banner/warning noise.
 */
export function parsePs1JsonOutput<T extends { ok: boolean }>(
  stdout: string
): T {
  const trimmed = (stdout ?? "").trim();
  if (!trimmed) {
    return {
      ok: false,
      error: "empty_ps1_output",
    } as unknown as T;
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]) as unknown;
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof (parsed as { ok?: unknown }).ok === "boolean"
      ) {
        return parsed as T;
      }
    } catch {
      // Try earlier line
    }
  }

  try {
    const parsedWhole = JSON.parse(trimmed) as unknown;
    if (
      parsedWhole &&
      typeof parsedWhole === "object" &&
      typeof (parsedWhole as { ok?: unknown }).ok === "boolean"
    ) {
      return parsedWhole as T;
    }
  } catch {
    // Fall through
  }

  return {
    ok: false,
    error: `invalid_ps1_json: ${trimmed.slice(0, 200)}`,
  } as unknown as T;
}

/**
 * OCR reads the letter O of "OK" as the digit zero ("0K"). Corrects that one label; any other
 * label is returned unchanged.
 */
export function normalizeOcrLabel(name: string): string {
  const t = (name ?? "").trim();
  if (/^0k$/i.test(t)) return "OK";
  return name;
}

const CANCEL_LIKE = /^(cancel|no|close)$/;
const OK_LIKE = /^(ok|yes|continue)$/;
/** The answers whose meaning is checked (keys): a painted dialog's other labels are clicked only on the user's pick. */
const KNOWN_ANSWER = /^(ok|yes|continue|cancel|no|close)$/;

/**
 * A button label the way two reads of it are compared: NFKC, lower case, 0 read as o (OCR's misread of OK), and only
 * the letters, marks and digits of any script ("Don't Save", "dont save" and "DON'T SAVE" are one label; "キャンセル"
 * and "保存" stay apart). A label with no letter or digit has the key "" and matches nothing.
 */
export function labelKey(name: string): string {
  return (name ?? "").normalize("NFKC").toLowerCase().replace(/0/g, "o").replace(/[^\p{L}\p{M}\p{N}]/gu, "");
}

/** Per button: its key is not "" and no other button on the row has it (otherwise which one is meant is not certain). */
function distinctKeys(buttons: DialogButton[]): boolean[] {
  const keys = buttons.map((b) => labelKey(b.name));
  return keys.map((k) => k !== "" && keys.indexOf(k) === keys.lastIndexOf(k));
}

/**
 * What ae_dialog_respond can press in an AE-painted dialog without focusing AE: Cancel/No/Close are
 * sent as Escape; the DEFAULT button (outlined, `default: true`) or a lone button is sent as Enter when
 * it is OK/Yes/Continue; any other button whose label was read on its pill (`box`) is clicked there.
 * Without boxes (no screenshot) a dialog whose default could not be identified can only be cancelled.
 * A label with no letter or digit, or one that reads the same as another button's, is never answerable.
 */
export function unattendedAnswers(buttons: DialogButton[]): UnattendedAnswers {
  const labels = buttons.map((b) => labelKey(b.name));
  const distinct = distinctKeys(buttons);
  const answerable: string[] = [];
  const viaEscape: string[] = [];
  let viaEnter: string | null = null;
  const hasCancel = labels.includes("cancel");
  for (let i = 0; i < labels.length; i++) {
    // Escape answers Cancel: with a Cancel on the row, No and Close would be reported pressed but Cancel would be.
    if (distinct[i] && CANCEL_LIKE.test(labels[i]) && (labels[i] === "cancel" || !hasCancel)) {
      answerable.push(normalizeOcrLabel(buttons[i].name));
      viaEscape.push(normalizeOcrLabel(buttons[i].name));
    }
  }
  let defaultIdx = buttons.findIndex((b) => b.default === true);
  if (defaultIdx === -1 && buttons.length === 1 && buttons[0].default === undefined) defaultIdx = 0;
  const defaultName = defaultIdx >= 0 ? normalizeOcrLabel(buttons[defaultIdx].name) : null;
  if (defaultIdx >= 0 && distinct[defaultIdx] && OK_LIKE.test(labels[defaultIdx])) {
    answerable.push(normalizeOcrLabel(buttons[defaultIdx].name));
    viaEnter = normalizeOcrLabel(buttons[defaultIdx].name);
  }
  // Every other button whose label was found on its pill in the screenshot is clicked there.
  const viaClick: string[] = [];
  for (let i = 0; i < buttons.length; i++) {
    const name = normalizeOcrLabel(buttons[i].name);
    if (distinct[i] && buttons[i].box && !answerable.includes(name)) {
      answerable.push(name);
      viaClick.push(name);
    }
  }
  if (viaClick.length > 0) {
    const how: string[] = [];
    if (viaEnter !== null) how.push(`"${viaEnter}" (its default) with Enter`);
    if (viaEscape.length > 0) how.push(`"${viaEscape.join('", "')}" with Escape`);
    how.push(`"${viaClick.join('", "')}" with a click on the label`);
    const rest = buttons.map((b) => normalizeOcrLabel(b.name)).filter((n) => !answerable.includes(n));
    const userPick = viaClick.filter((n) => !KNOWN_ANSWER.test(labelKey(n)));
    return {
      answerable,
      default_button: defaultName,
      note:
        "AE painted this dialog itself; its buttons are pressed without focusing AE: " +
        how.join(", ") +
        "." +
        (userPick.length > 0
          ? ` "${userPick.join('", "')}" only with a user_instruction quoting the user's pick (only OK, Yes, Continue, Cancel, No and Close are clicked without it); a destructive one also needs allow_destructive.`
          : "") +
        (rest.length > 0 ? ` "${rest.join('", "')}" needs the user.` : ""),
    };
  }
  const outlined = buttons.length > 1;
  let note: string;
  if (answerable.length === 0) {
    note = "AE painted this dialog itself and none of its buttons can be pressed without focusing AE: ask the user to answer it.";
  } else if (viaEnter !== null) {
    const which = outlined ? 'its default button "' + viaEnter + '" (marked in blue)' : 'its only button "' + viaEnter + '"';
    note = "AE painted this dialog itself; " + which + " is answered with Enter";
    if (viaEscape.length > 0) note += ' and "' + viaEscape.join('", "') + '" with Escape';
    note += outlined && answerable.length < buttons.length ? ". Any other button needs the user." : ".";
  } else if (labels.length === 1) {
    note = 'AE painted this dialog itself; its only button "' + viaEscape[0] + '" is answered with Escape.';
  } else if (defaultName !== null) {
    note =
      'AE painted this dialog itself; its default button is "' + defaultName + '", which is not OK, Yes or Continue. ' +
      "Only Cancel/No/Close can be pressed (sent as Escape), so it can only be cancelled unattended; ask the user for anything else.";
  } else {
    note =
      "AE painted this dialog itself and its default button could not be identified. Without focusing AE only Cancel/No/Close can be pressed (sent as Escape), " +
      "so it can only be cancelled unattended; ask the user to click OK or Yes.";
  }
  return { answerable, default_button: defaultName, note };
}

/** What the buttons of a listed dialog say about it (advisory). */
export function dialogKind(buttons: DialogButton[], checkboxes: DialogCheckbox[]): DialogKind {
  if (buttons.some((b) => isDestructiveButton(b.name) || isDestructiveButton(b.raw_name ?? ""))) return "destructive";
  if (buttons.length === 1 && checkboxes.length === 0 && OK_LIKE.test(labelKey(buttons[0].name))) return "info";
  return "question";
}

/** Letters and digits of any script only: two OCR reads of the same dialog compare equal even when spacing differs. `ignoreDigits` drops the numbers too (a progress percent moves). */
function textKey(text: string, ignoreDigits = false): string {
  const t = (text ?? "").toLowerCase();
  return ignoreDigits ? t.replace(/[^\p{L}]/gu, "") : t.replace(/[^\p{L}\p{N}]/gu, "");
}

/** A body that talks about replacing or losing something: answering OK on such a dialog is a destructive answer. */
export const DESTRUCTIVE_BODY_PATTERN = /\b(replac|overwrit|delet|discard|revert|remov|eras|lose\b|losing\b|lost\b)/i;

const MAX_PNG_BYTES = 4 * 1024 * 1024;

/** Reads a dialog screenshot for the geometry analysis. Null when it is missing, too big or not a PNG. */
function readPngPixels(file: string | null | undefined): PngPixels | null {
  if (!file) return null;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_PNG_BYTES) return null;
    const png = PNG.sync.read(fs.readFileSync(file));
    return { width: png.width, height: png.height, data: png.data };
  } catch {
    return null;
  }
}

function sanitizeOcrLines(value: unknown): OcrLine[] {
  if (!Array.isArray(value)) return [];
  const out: OcrLine[] = [];
  for (const l of value.slice(-60)) {
    const words = Array.isArray(l?.words) ? l.words : [];
    out.push({
      text: typeof l?.text === "string" ? l.text : "",
      words: words.map((w: any) => ({
        text: typeof w?.text === "string" ? w.text : "",
        x: Number(w?.x),
        y: Number(w?.y),
        w: Number(w?.w),
        h: Number(w?.h),
      })),
    });
  }
  return out;
}

function normalizeRawDialog(
  raw: RawPs1Dialog,
  meta: SeenDialogMeta
): EnrichedDialog {
  const rawText = typeof raw.text === "string" ? raw.text : "";
  let boundedText =
    rawText.length > MAX_DIALOG_TEXT_CHARS
      ? rawText.slice(0, MAX_DIALOG_TEXT_CHARS)
      : rawText;

  const r = raw.boundingRect ?? raw.rect ?? {};
  const boundingRect: DialogBoundingRect = {
    x: typeof r.x === "number" ? r.x : 0,
    y: typeof r.y === "number" ? r.y : 0,
    width: typeof r.width === "number" ? r.width : 0,
    height: typeof r.height === "number" ? r.height : 0,
  };

  let buttons: DialogButton[];
  let defaultButton: string | null = null;
  let defaultSource: "ring" | "fill" | "only_button" | null = null;
  let otherPillUnread: boolean | undefined;
  let painted = false;
  if (Array.isArray(raw.ocr_lines)) {
    // AE painted this dialog: find the button row and the default button from the OCR boxes and the screenshot.
    painted = true;
    const shot = typeof raw.screenshot === "string" ? raw.screenshot : typeof raw.analysis_png === "string" ? raw.analysis_png : null;
    const pixels = readPngPixels(shot);
    if (typeof raw.analysis_png === "string" && raw.analysis_png.length > 0) {
      try {
        fs.unlinkSync(raw.analysis_png);
      } catch {
        // already gone
      }
    }
    const analysis = analysePaintedDialog(sanitizeOcrLines(raw.ocr_lines), pixels, {
      width: boundingRect.width,
      height: boundingRect.height,
      scale: typeof raw.dpi === "number" && raw.dpi >= 96 && raw.dpi <= 96 * 5 ? raw.dpi / 96 : 1,
    });
    buttons = analysis.buttons.map((b) => {
      const name = normalizeOcrLabel(b.name);
      const btn: DialogButton = { name, automationId: "", enabled: true, source: "ocr" };
      if (name !== b.name) btn.raw_name = b.name;
      if (b.default !== undefined) btn.default = b.default;
      // Only with the screenshot: then the label's place was checked against a pill around it.
      if (pixels && [b.x, b.y, b.w, b.h].every((v) => Number.isFinite(v)) && b.w > 0 && b.h > 0) btn.box = { x: b.x, y: b.y, w: b.w, h: b.h };
      return btn;
    });
    defaultButton = analysis.default_index !== null ? buttons[analysis.default_index].name : null;
    defaultSource = analysis.default_source;
    otherPillUnread = analysis.other_pill_unread;
    // The text above the buttons; when no button row was accepted the whole OCR text stays.
    if (analysis.buttons.length > 0 && raw.text_source === "ocr") {
      boundedText = analysis.body_text.slice(0, MAX_DIALOG_TEXT_CHARS);
    }
  } else {
    const rawButtons = Array.isArray(raw.buttons) ? raw.buttons : [];
    buttons = rawButtons.map((b) => {
      const rawName = typeof b?.name === "string" ? b.name : "";
      const fromOcr = b?.source === "ocr";
      const name = fromOcr ? normalizeOcrLabel(rawName) : rawName;
      const btn: DialogButton = {
        name,
        automationId: typeof b?.automationId === "string" ? b.automationId : "",
        enabled: Boolean(b?.enabled ?? true),
      };
      if (fromOcr) btn.source = "ocr";
      if (fromOcr && name !== rawName) btn.raw_name = rawName;
      return btn;
    });
    // OCR buttons only come with ocr_lines (handled above); an older script's buttons without them are not treated as painted.
    painted = buttons.length > 0 && buttons.every((b) => b.source === "ocr");
  }

  const rawCheckboxes = Array.isArray(raw.checkboxes) ? raw.checkboxes : [];
  const checkboxes: DialogCheckbox[] = rawCheckboxes.map((c) => ({
    name: typeof c?.name === "string" ? c.name : "",
    checked: Boolean(c?.checked),
  }));

  const out: EnrichedDialog = {
    handle: Number(raw.handle),
    title: typeof raw.title === "string" ? raw.title : "",
    class: typeof raw.class === "string" ? raw.class : "",
    isModal: Boolean(raw.isModal),
    text: boundedText,
    buttons,
    checkboxes,
    boundingRect,
    screenshot: typeof raw.screenshot === "string" ? raw.screenshot : null,
    first_seen: meta.first_seen,
    caused_by_op: meta.caused_by_op,
    kind: dialogKind(buttons, checkboxes),
  };
  if (typeof raw.win_rect === "string" && raw.win_rect.length > 0) out.window_rect = raw.win_rect;
  if (typeof raw.text_source === "string") out.text_source = raw.text_source;
  if (painted) {
    out.unattended = unattendedAnswers(buttons);
    out.default_button = defaultButton;
    out.default_source = defaultSource;
    if (otherPillUnread !== undefined) out.other_pill_unread = otherPillUnread;
  }
  return out;
}

/**
 * Enriches raw dialog entries from `ae-dialogs.ps1` with `first_seen` and `caused_by_op`,
 * preserving tracking across polls while a dialog handle remains open and pruning closed handles.
 */
export function enrichDialogsList(rawDialogs: RawPs1Dialog[]): EnrichedDialog[] {
  const activeHandles = new Set<number>();
  const now = currentNowIso();
  const inFlight = getCurrentInFlightOp();
  const result: EnrichedDialog[] = [];

  for (const raw of rawDialogs) {
    const handle = Number(raw?.handle);
    if (!Number.isFinite(handle) || handle <= 0) continue;
    activeHandles.add(handle);

    let meta = seenDialogs.get(handle);
    const title = typeof raw.title === "string" ? raw.title : "";
    const text =
      typeof raw.text === "string"
        ? raw.text.slice(0, MAX_DIALOG_TEXT_CHARS)
        : "";

    if (!meta) {
      meta = {
        handle,
        first_seen: now,
        caused_by_op: inFlight,
        title,
        text,
      };
      seenDialogs.set(handle, meta);
    } else {
      if (title) meta.title = title;
      if (text) meta.text = text;
    }

    let nd = normalizeRawDialog(raw, meta);
    // Another dialog (or changed content) behind the same handle is a new dialog: first_seen and caused_by_op start over.
    const signature = [nd.title, textKey(nd.text, true), nd.buttons.map((b) => b.name).join("|")].join("\u0001");
    if (meta.signature !== undefined && meta.signature !== signature) {
      meta.first_seen = now;
      meta.caused_by_op = inFlight;
      nd = normalizeRawDialog(raw, meta);
    }
    meta.signature = signature;
    meta.title = nd.title;
    meta.painted = nd.unattended !== undefined;
    meta.default_button = nd.default_button ?? null;
    meta.buttons = nd.buttons.map((b) => b.name).join("|");
    if (nd.text) meta.text = nd.text;
    result.push(nd);
  }

  for (const existingHandle of Array.from(seenDialogs.keys())) {
    if (!activeHandles.has(existingHandle)) {
      seenDialogs.delete(existingHandle);
    }
  }

  return result;
}

function runPowerShellScript(ps1Args: string[]): Promise<string> {
  if (runtimeOverrides.ps1Runner) {
    return runtimeOverrides.ps1Runner(ps1Args);
  }

  const scriptPath = locateDialogsPs1Script();
  if (!scriptPath) {
    return Promise.resolve(
      JSON.stringify({
        ok: false,
        error: "ae_dialogs_ps1_not_found",
      })
    );
  }

  const fullArgs = [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    scriptPath,
    ...ps1Args,
  ];

  return new Promise<string>((resolve) => {
    execFile(
      powershellExe(),
      fullArgs,
      {
        windowsHide: true,
        timeout: DIALOG_EXEC_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const outStr = typeof stdout === "string" ? stdout.trim() : "";
        if (outStr.length > 0) {
          resolve(outStr);
          return;
        }
        const errMsg =
          err instanceof Error
            ? err.message
            : typeof stderr === "string" && stderr.trim().length > 0
            ? stderr.trim()
            : "powershell_exec_failed";
        resolve(
          JSON.stringify({
            ok: false,
            error: errMsg,
          })
        );
      }
    );
  });
}

/** Runs ae-dialogs-mac.js with osascript (JavaScript for Automation) on macOS. */
function runMacScript(args: string[]): Promise<string> {
  if (runtimeOverrides.macRunner) {
    return runtimeOverrides.macRunner(args);
  }
  const scriptPath = locateToolScript("ae-dialogs-mac.js");
  if (!scriptPath) {
    return Promise.resolve(JSON.stringify({ ok: false, error: "ae_dialogs_mac_script_not_found" }));
  }
  return new Promise<string>((resolve) => {
    execFile(
      "osascript",
      ["-l", "JavaScript", scriptPath, ...args],
      { timeout: DIALOG_EXEC_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const outStr = typeof stdout === "string" ? stdout.trim() : "";
        if (outStr.length > 0) {
          resolve(outStr);
          return;
        }
        const errMsg =
          typeof stderr === "string" && stderr.trim().length > 0
            ? stderr.trim()
            : err instanceof Error
            ? err.message
            : "osascript_exec_failed";
        resolve(JSON.stringify({ ok: false, error: errMsg }));
      }
    );
  });
}

/**
 * Save, Don't Save, Replace, Delete, Overwrite, Discard, Remove or Revert, in English or in After Effects' other UI
 * languages ("Nicht speichern", "Remplacer", "保存しない"), and as OCR misreads them ("0verwrite", "Rem0ve", "De1ete").
 */
export function isDestructiveButton(buttonName: string): boolean {
  const name = buttonName ?? "";
  if (DESTRUCTIVE_BUTTON_PATTERN.test(name)) return true;
  const s = skeleton(name);
  return s !== "" && DESTRUCTIVE_SKELETONS.some((w) => s.includes(w));
}

const DESTRUCTIVE_WORDS_SAID =
  "Save, Don't Save, Replace, Delete, Overwrite, Discard, Remove and Revert (in After Effects' other languages too, and as OCR misreads them)";

export interface RespondPolicyCheckResult {
  allowed: boolean;
  error?: string;
  message?: string;
}

/**
 * Evaluates Jay's dialog response safety rules before clicking any button.
 */
export function evaluateRespondPolicy(params: {
  button: string;
  caused_by_op: string | null;
  allow_destructive?: boolean;
  user_instruction?: string;
}): RespondPolicyCheckResult {
  const hasUserInstruction =
    typeof params.user_instruction === "string" &&
    params.user_instruction.trim().length > 0;

  if (params.caused_by_op === null && !hasUserInstruction) {
    return {
      allowed: false,
      error: "refused_not_caused_by_our_op",
      message:
        "Refused to respond to dialog: caused_by_op is null (dialog was not caused by our own in-flight operation) and no non-empty user_instruction quoting the user was provided.",
    };
  }

  if (isDestructiveButton(params.button)) {
    if (params.allow_destructive !== true || !hasUserInstruction) {
      return {
        allowed: false,
        error: "refused_destructive_button",
        message:
          `Refused to click destructive button "${params.button}": ${DESTRUCTIVE_WORDS_SAID} ` +
          "require BOTH allow_destructive: true AND a non-empty user_instruction quoting the user's explicit instruction.",
      };
    }
  }

  return { allowed: true };
}

function appendResponseLog(entry: {
  time: string;
  handle: number;
  /** The window's DPI from GetDpiForWindow (96 = 100 %); 0 or missing when unknown. */
  dpi?: number;
  title: string;
  text_excerpt: string;
  button: string;
  check?: string;
  reason: string;
  op: string | null;
  allow_destructive: boolean;
  user_instruction?: string;
  result: unknown;
}): void {
  const dir = defaultDialogsDir();
  fs.mkdirSync(dir, { recursive: true });
  const logFile = path.join(dir, "responses.jsonl");
  fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`, {
    encoding: "utf8",
  });
}

async function listDialogsInternal(opts: {
  screenshots: boolean;
}): Promise<
  | {
      ok: true;
      ae_pid: number | null;
      dialogs: EnrichedDialog[];
    }
  | {
      ok: false;
      error: string;
      message?: string;
    }
> {
  if (!dialogsSupported()) {
    return {
      ok: false,
      error: "not_implemented_on_this_os",
    };
  }

  // Before any look at all (any platform): an unscoped fleet instance never reads another After Effects' popups.
  if (dialogsUnscopedInFleet()) return { ok: false, error: "fleet_instance_unscoped", message: UNSCOPED_IN_FLEET };

  if (currentPlatform() === "darwin") {
    const macParsed = parsePs1JsonOutput<Ps1ListOutput>(await runMacScript(["list", ...(ownAePid() ? [String(ownAePid())] : [])]));
    if (!macParsed.ok) {
      return { ok: false, error: macParsed.error || "dialog_list_failed" };
    }
    return {
      ok: true,
      ae_pid: macParsed.ae_pid ?? null,
      dialogs: enrichDialogsList(Array.isArray(macParsed.dialogs) ? macParsed.dialogs : []),
    };
  }

  const psArgs = ["-Mode", "list", ...aePidArgs()];
  if (opts.screenshots) {
    const dir = defaultDialogsDir();
    fs.mkdirSync(dir, { recursive: true });
    psArgs.push("-ScreenshotDir", dir);
  }

  const rawStdout = await runPowerShellScript(psArgs);
  const parsed = parsePs1JsonOutput<Ps1ListOutput>(rawStdout);
  if (!parsed.ok) {
    return {
      ok: false,
      error: parsed.error || "dialog_list_failed",
    };
  }

  const rawList = Array.isArray(parsed.dialogs) ? parsed.dialogs : [];
  const enriched = enrichDialogsList(rawList);

  return {
    ok: true,
    ae_pid: parsed.ae_pid ?? null,
    dialogs: enriched,
  };
}

/**
 * Records `dialogs` as what was shown (to the agent by ae_dialogs, or to the user by the popup watcher):
 * ae_dialog_respond compares its fresh read of an AE-painted dialog with this before it posts a key.
 */
export function markShown(dialogs: EnrichedDialog[]): void {
  for (const d of dialogs) {
    const m = seenDialogs.get(d.handle);
    if (m) {
      m.shown = {
        title: d.title,
        text: d.text,
        buttons: d.buttons.map((b) => b.name).join("|"),
        default_button: d.default_button ?? null,
        rect: d.window_rect ?? "",
        painted: d.unattended !== undefined,
      };
    }
  }
}

/** The full list for the popup watcher (with screenshots, so the user can be shown the popup). */
export function listDialogsForWatcher(): ReturnType<typeof listDialogsInternal> {
  return listDialogsInternal({ screenshots: true });
}

/** Whether this OS can list After Effects popups (Windows, macOS). */
export function popupsSupported(): boolean {
  return dialogsSupported();
}

export interface DialogWatch {
  stop(): void;
}

/** How often the watch looks at AE's windows (Windows) or lists the popups (macOS, where a list is the only look). */
export const WATCH_INTERVAL_MS = 1000;
export const MAC_WATCH_INTERVAL_MS = 4000;
const WATCH_RESTART_MS = 5000;

/**
 * Calls `onChange` when After Effects' popup windows may have changed. Windows: one long-running
 * `ae-dialogs.ps1 -Mode watch` (Win32 window enumeration only, a JSON line per change; restarted if it
 * exits). macOS: a timer, since a look there is a full list (System Events). Null when this OS has no
 * popup reading or the script is missing.
 */
export function startDialogWatch(onChange: () => void, log?: (level: string, msg: string) => void): DialogWatch | null {
  if (!dialogsSupported()) return null;
  if (currentPlatform() === "darwin") {
    const timer = setInterval(onChange, MAC_WATCH_INTERVAL_MS);
    return { stop: () => clearInterval(timer) };
  }
  const scriptPath = locateDialogsPs1Script();
  if (!scriptPath) return null;
  if (dialogsUnscopedInFleet()) {
    log?.("warn", "Popup watch is off: " + UNSCOPED_IN_FLEET);
    return null;
  }
  let stopped = false;
  let child: ReturnType<typeof spawn> | null = null;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;
  const launch = (): void => {
    if (stopped) return;
    const c = spawn(
      powershellExe(),
      watchSpawnArgs(scriptPath, process.pid, WATCH_INTERVAL_MS),
      { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }
    );
    child = c;
    let buf = "";
    c.stdout?.setEncoding("utf8");
    c.stdout?.on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line.includes('"windows"')) onChange();
      }
    });
    c.on("error", (err) => log?.("warn", `Popup watch could not start: ${err.message}`));
    c.on("exit", () => {
      child = null;
      if (!stopped) restartTimer = setTimeout(launch, WATCH_RESTART_MS);
    });
  };
  launch();
  return {
    stop: () => {
      stopped = true;
      if (restartTimer) clearTimeout(restartTimer);
      try {
        child?.kill();
      } catch {
        // already gone
      }
    },
  };
}

/**
 * Open dialogs without swallowing a failure: `ok: false` means the list could
 * not be read, which a caller must not take as "no dialog". Never throws.
 */
export async function listBlockingDialogs(opts: { screenshots: boolean }): Promise<{ ok: boolean; dialogs?: object[]; error?: string }> {
  try {
    const res = await listDialogsInternal(opts);
    return res.ok ? { ok: true, dialogs: res.dialogs } : { ok: false, error: res.error };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Helper for Claude to wire into the evalScript timeout path in `panel-host.ts`.
 * Returns currently open modal/blocking dialogs in After Effects (or `[]` on non-Windows/error).
 */
export async function describeBlockingDialogs(): Promise<object[]> {
  try {
    const res = await listDialogsInternal({ screenshots: true });
    if (!res.ok) {
      return [];
    }
    return res.dialogs;
  } catch {
    return [];
  }
}

export const AeDialogsSchema = z.object({
  screenshots: z
    .boolean()
    .optional()
    .describe(
      "Whether to capture a PNG screenshot of each open dialog into dialogs/ in the data folder (ae_status: state_dir) (default: true). One file per dialog handle, overwritten on each call."
    ),
});

export const AeDialogRespondSchema = z.object({
  handle: z
    .number()
    .int()
    .positive()
    .describe("NativeWindowHandle (HWND) of the dialog to respond to."),
  button: z
    .string()
    .min(1)
    .describe(
      "Exact button name (case-insensitive). A dialog with real buttons: pressed through UI Automation. An AE-painted dialog: any button in unattended.answerable of ae_dialogs."
    ),
  check: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional checkbox name to toggle on before pressing the button."
    ),
  reason: z
    .string()
    .min(1)
    .describe(
      "Clear explanation of why this dialog is being answered and why this button was chosen."
    ),
  allow_destructive: z
    .boolean()
    .optional()
    .describe(
      "Must be true (along with user_instruction) to press a destructive button: Save, Don't Save, Replace, Delete, Overwrite, Discard, Remove or Revert, also in After Effects' other languages (Nicht speichern, Remplacer, 保存しない...) and as OCR misreads them (0verwrite)."
    ),
  user_instruction: z
    .string()
    .optional()
    .describe(
      "Verbatim quote of the user's explicit instruction authorizing answering an external dialog or pressing a destructive button. Also needed to click a button of an AE-painted dialog other than OK, Yes, Continue, Cancel, No or Close (quote the user's pick)."
    ),
});


type PaintedDecision =
  | { action: "escape" | "enter"; pressed: string; index: number }
  | { action: "click"; pressed: string; index: number; x: number; y: number }
  | { action: "refuse"; error: "button_not_default" | "button_not_answerable"; message: string };

/** The middle of a button's label: where the click goes. */
function clickOf(b: DialogButton, index: number): PaintedDecision | null {
  if (!b.box) return null;
  return { action: "click", pressed: b.name, index, x: Math.round(b.box.x + b.box.w / 2), y: Math.round(b.box.y + b.box.h / 2) };
}

/**
 * How `want` is answered in an AE-painted dialog, from the freshly read button row: Escape for
 * Cancel/No/Close (when that label is on the dialog), Enter for the default button when it is
 * OK/Yes/Continue (the default is the outlined or filled one, or the lone button), and a click on the
 * label for any other button read on its pill. Anything else is refused, and a refusal says whether the
 * dialog's default is known. `want` must match exactly one button by labelKey: a request with no letter or
 * digit, or one that two buttons read as, is refused, never sent to whichever button comes first.
 */
export function decidePaintedKey(buttons: DialogButton[], want: string): PaintedDecision {
  const wantL = labelKey(want);
  const names = buttons.map((b) => b.name);
  const read = names.length > 0 ? names.map((n) => `"${n}"`).join(", ") : "none";
  if (wantL === "") {
    return {
      action: "refuse",
      error: "button_not_answerable",
      message: `"${want}" was NOT pressed: it has no letter or digit to compare with the labels read on the dialog (read: ${read}). Name the button as ae_dialogs lists it, or ask the user to answer it.`,
    };
  }
  const hits = buttons.flatMap((b, i) => (labelKey(b.name) === wantL ? [i] : []));
  if (hits.length === 0) {
    return {
      action: "refuse",
      error: "button_not_answerable",
      message:
        `"${want}" was NOT pressed: no button with that label was found on the dialog (read: ${read}). ` +
        "AE painted this dialog itself: ask the user to answer it.",
    };
  }
  if (hits.length > 1) {
    return {
      action: "refuse",
      error: "button_not_answerable",
      message:
        `"${want}" was NOT pressed: ${hits.length} buttons on the dialog read the same (${hits.map((i) => `"${names[i]}"`).join(", ")}), ` +
        "so which one is meant is not certain. Ask the user to click it in After Effects.",
    };
  }
  const idx = hits[0];
  const found = buttons[idx];
  if (CANCEL_LIKE.test(wantL)) {
    // Escape answers Cancel. "No" or "Close" next to a Cancel would report pressed:"No" while Cancel was answered: it is clicked instead.
    if (wantL !== "cancel" && buttons.some((b) => labelKey(b.name) === "cancel")) {
      const click = clickOf(found, idx);
      if (click) return click;
      return {
        action: "refuse",
        error: "button_not_answerable",
        message:
          `"${found.name}" was NOT pressed: this dialog also has a Cancel button, and the only key that can be sent for it (Escape) answers Cancel. ` +
          "Ask the user to click it.",
      };
    }
    return { action: "escape", pressed: found.name, index: idx };
  }

  let defaultIdx = buttons.findIndex((b) => b.default === true);
  if (defaultIdx === -1 && buttons.length === 1 && buttons[0].default === undefined) defaultIdx = 0;
  if (defaultIdx === idx && OK_LIKE.test(wantL)) return { action: "enter", pressed: found.name, index: idx };
  const click = clickOf(found, idx);
  if (click) return click;
  if (defaultIdx === idx) {
    return {
      action: "refuse",
      error: "button_not_answerable",
      message:
        `"${found.name}" is the default button but it is not OK, Yes or Continue, so it was NOT pressed. ` +
        "Only OK/Yes/Continue (when default) and Cancel/No/Close can be answered without focusing AE: ask the user.",
    };
  }
  if (defaultIdx >= 0) {
    const d = buttons[defaultIdx].name;
    return {
      action: "refuse",
      error: "button_not_default",
      message:
        `"${found.name}" was NOT pressed: it is not the default button of this AE-painted dialog (the default, outlined button is "${d}"), ` +
        "and only the default button or Cancel can be answered without focusing AE. Ask the user to click it.",
    };
  }
  return {
    action: "refuse",
    error: "button_not_answerable",
    message: `"${found.name}" was NOT pressed. ` + unattendedAnswers(buttons).note,
  };
}

const RESULT_TEXT_CHARS = 500;

/**
 * ae_dialog_respond without the tool around it: the popup watcher (popups.ts) answers through the same
 * checks (policy, fresh read, painted-dialog key, destructive gate) and the same log.
 */
export async function respondToDialog(args: z.infer<typeof AeDialogRespondSchema>): Promise<Record<string, unknown>> {
  if (!dialogsSupported()) {
    return {
      ok: false,
      error: "not_implemented_on_this_os",
    };
  }

  let meta = seenDialogs.get(args.handle);
  if (!meta) {
    await listDialogsInternal({ screenshots: false });
    meta = seenDialogs.get(args.handle);
  }
  // A handle that is not an open AE dialog is never answered (not even through UI Automation), on Windows and macOS:
  // with no record of the dialog its text and buttons are unknown, so no save or destructive check could run.
  if (!meta) {
    return { ok: false, error: "dialog_gone", message: `"${args.button}" was NOT pressed: no open After Effects dialog has this handle.`, handle: args.handle, button: args.button };
  }
  const causedByOp = meta.caused_by_op;
  const policy = evaluateRespondPolicy({
    button: args.button,
    caused_by_op: causedByOp,
    allow_destructive: args.allow_destructive ?? false,
    user_instruction: args.user_instruction,
  });

  if (!policy.allowed) {
    return {
      ok: false,
      error: policy.error ?? "refused_by_policy",
      message: policy.message,
      handle: args.handle,
      button: args.button,
      caused_by_op: causedByOp,
    };
  }

  // A dialog with real buttons (UI Automation, or macOS): the same destructive checks as a painted dialog (which has its
  // own gate below, after the fresh read): the label asked for and the labels it can mean (as listed, by key and by
  // skeleton), a body about replacing or losing something (OK / Yes / Continue), a body asking about saving or changes
  // (everything but Cancel / Close), and a label that is not OK, Yes, Continue, Cancel, No or Close needs the user's pick.
  // A lone OK is harmless.
  if (!(meta?.painted || meta?.shown?.painted)) {
    const listed = meta?.buttons ? meta.buttons.split("|") : [];
    const flagged = args.allow_destructive === true && (args.user_instruction ?? "").trim().length > 0;
    const wantKey = labelKey(args.button);
    const wantSkel = skeleton(args.button);
    const candidates = [args.button, ...listed.filter((n) => labelKey(n) === wantKey || n.toLowerCase() === args.button.toLowerCase() || (wantSkel !== "" && skeleton(n) === wantSkel))];
    const many = listed.length > 1;
    const refuseDialog = (message: string, error = "refused_destructive_dialog") => ({
      ok: false,
      error,
      message: `"${args.button}" was NOT pressed: ${message}`,
      handle: args.handle,
      button: args.button,
    });
    if (candidates.some(isDestructiveButton) && !flagged) {
      return refuseDialog(`its label reads as a destructive button: ${DESTRUCTIVE_WORDS_SAID} require BOTH allow_destructive: true AND a non-empty user_instruction quoting the user's explicit instruction.`, "refused_destructive_button");
    }
    if (many && OK_LIKE.test(wantKey) && DESTRUCTIVE_BODY_PATTERN.test(meta?.text ?? "") && !flagged) {
      return refuseDialog("the text of this dialog talks about replacing, overwriting, deleting, discarding, removing, erasing or losing something, so OK or Yes on it needs BOTH allow_destructive: true AND a non-empty user_instruction quoting the user.");
    }
    if (many && candidates.some((n) => isSaveQuestionAnswer(`${meta?.title ?? ""} ${meta?.text ?? ""}`, n)) && !flagged) {
      return refuseDialog("the text of this dialog asks about saving or about changes, so every answer except Cancel and Close saves over a file or discards work: it needs BOTH allow_destructive: true AND a non-empty user_instruction quoting the user.");
    }
    if (many && !KNOWN_ANSWER.test(wantKey) && (args.user_instruction ?? "").trim().length === 0) {
      return refuseDialog(`only OK, Yes, Continue, Cancel, No and Close are pressed without the user. "${args.button}" (another button, or the same words in another language) is pressed only with a user_instruction quoting the user's pick: ask the user which button.`, "refused_unverified_button");
    }
  }
  let parsed: Ps1RespondOutput | Record<string, unknown>;
  let shown: EnrichedDialog | null = null;
  // Before any press (any platform): an unscoped fleet instance never presses another After Effects' buttons.
  if (dialogsUnscopedInFleet()) {
    return { ok: false, error: "fleet_instance_unscoped", message: `"${args.button}" was NOT pressed: ${UNSCOPED_IN_FLEET}`, handle: args.handle, button: args.button };
  }
  if (currentPlatform() === "darwin") {
    // The title and the start of the text guard against another window having taken this index.
    const rawStdout = await runMacScript(["respond", String(args.handle), args.button, args.check ?? "", meta?.title ?? "", (meta?.text ?? "").slice(0, 200), ...(ownAePid() ? [String(ownAePid())] : [])]);
    parsed = parsePs1JsonOutput<Ps1RespondOutput>(rawStdout);
  } else {
    const psArgs = ["-Mode", "respond", "-Handle", String(args.handle), "-Button", args.button, ...aePidArgs()];
    let early: Record<string, unknown> | null = null;
    const refuse = (error: string, message: string, extra: Record<string, unknown> = {}) => {
      early = { ok: false, error, message: `"${args.button}" was NOT pressed: ${message}`, handle: args.handle, button: args.button, ...extra };
    };
    if (meta?.painted || meta?.shown?.painted) {
      // AE painted this dialog. Compare with what ae_dialogs showed the agent (title, text, buttons, default,
      // rect), after a fresh read (screenshot, OCR, button row, default) right before the key.
      const seen = meta.shown;
      if (!seen) {
        refuse("dialog_not_listed", "ae_dialogs has not shown this dialog yet. Call ae_dialogs, read it, then answer.");
      } else {
        const fresh = await listDialogsInternal({ screenshots: true });
        if (!fresh.ok) {
          early = { ok: false, error: fresh.error, handle: args.handle, button: args.button };
        } else {
          const d = fresh.dialogs.find((x) => x.handle === args.handle);
          if (!d) {
            early = { ok: false, error: "dialog_gone", handle: args.handle, button: args.button };
          } else if (d.unattended === undefined) {
            refuse("dialog_changed", "this window is no longer an AE-painted dialog the way ae_dialogs showed it. List the dialogs again.");
          } else {
            shown = d;
            const cancelOnly = labelKey(args.button) === "cancel";
            const sameText = textKey(d.text, cancelOnly) === textKey(seen.text, cancelOnly);
            if (
              d.title !== seen.title ||
              !sameText ||
              d.buttons.map((b) => b.name).join("|") !== seen.buttons ||
              (d.default_button ?? null) !== seen.default_button ||
              (d.window_rect ?? "") !== seen.rect
            ) {
              refuse("dialog_changed", "this dialog is not the one ae_dialogs showed (its title, text, buttons, default button or position differ now). List the dialogs again.");
            } else if (fresh.dialogs.length > 1 && fresh.dialogs[0].handle !== args.handle) {
              refuse("dialog_not_topmost", `another dialog is open above this one ("${fresh.dialogs[0].title}"). Answer the topmost dialog first, or ask the user.`);
            } else {
              const decision = decidePaintedKey(d.buttons, args.button);
              if (decision.action === "refuse") {
                early = {
                  ok: false,
                  error: decision.error,
                  message: decision.message,
                  handle: args.handle,
                  button: args.button,
                  ocr_buttons: d.buttons.map((b) => b.name),
                  default_button: d.default_button ?? null,
                  ...(d.unattended ? { unattended: d.unattended } : {}),
                };
              } else if (args.check) {
                refuse("checkbox_not_found", "an AE-painted dialog has no checkbox that can be toggled without focusing AE.");
              } else if (decision.action === "click" && !d.window_rect) {
                refuse("dialog_changed", "the dialog's place on the screen could not be read, so a click on it cannot be aimed. Ask the user to click it.");
              } else if (
                // The label as read, not only the name asked for: "Deete" asked matches a "De|ete" read as Delete.
                [d.buttons[decision.index].name, d.buttons[decision.index].raw_name ?? ""].some(isDestructiveButton) &&
                !(args.allow_destructive === true && (args.user_instruction ?? "").trim().length > 0)
              ) {
                refuse(
                  "refused_destructive_button",
                  `its label "${d.buttons[decision.index].name}" reads as a destructive button: ${DESTRUCTIVE_WORDS_SAID} require BOTH allow_destructive: true AND a non-empty user_instruction quoting the user's explicit instruction.`
                );
              } else if (
                (d.buttons.length > 1 || d.other_pill_unread === true) &&
                [args.button, d.buttons[decision.index].name].some((n) => isSaveQuestionAnswer(`${d.title} ${d.text}`, n)) &&
                !(args.allow_destructive === true && (args.user_instruction ?? "").trim().length > 0)
              ) {
                refuse(
                  "refused_destructive_dialog",
                  `the text of this dialog asks about saving or about changes, so every answer except Cancel and Close ("${d.buttons[decision.index].name}" included) saves over a file or discards work: it needs BOTH allow_destructive: true AND a non-empty user_instruction quoting the user.`
                );
              } else if (decision.action === "click" && !KNOWN_ANSWER.test(labelKey(d.buttons[decision.index].name)) && (args.user_instruction ?? "").trim().length === 0) {
                // Its meaning cannot be checked here (another button, the same words in another language, a misread label): the user picks it.
                refuse(
                  "refused_unverified_button",
                  `on a dialog AE painted itself only OK, Yes, Continue, Cancel, No and Close are clicked without the user. "${d.buttons[decision.index].name}" (another button, the same words in another language, or a label OCR may have misread) is clicked only with a user_instruction quoting the user's pick: ask the user which button (the screenshot shows the dialog), then answer with their words.`
                );
              } else if (
                (decision.action === "enter" || (decision.action === "click" && OK_LIKE.test(labelKey(args.button)))) &&
                (d.buttons.length > 1 || d.other_pill_unread === true) &&
                DESTRUCTIVE_BODY_PATTERN.test(d.text) &&
                !(args.allow_destructive === true && (args.user_instruction ?? "").trim().length > 0)
              ) {
                refuse(
                  "refused_destructive_dialog",
                  `the text of this dialog talks about replacing, overwriting, deleting, discarding or losing something, so OK on it needs BOTH allow_destructive: true AND a non-empty user_instruction quoting the user.`
                );
              } else {
                // A key or a click posted to the dialog's own window; AE keeps its focus state and the
                // mouse pointer does not move. A focus-taking fallback (SendKeys) is NOT built: see
                // ae-dialogs.ps1. If the dialog does not close, the result says closed:false.
                if (decision.action === "click") psArgs.push("-Click", `${decision.x},${decision.y}`);
                else psArgs.push("-Key", decision.action);
                if (d.title === "") psArgs.push("-ExpectEmptyTitle");
                else psArgs.push("-ExpectTitle", d.title);
                if (d.window_rect) psArgs.push("-ExpectRect", d.window_rect);
              }
            }
          }
        }
      }
    } else {
      // A dialog with real (UI Automation) buttons: the same two guards as the painted path. Only the topmost
      // dialog is answered (the list is topmost first); the script refuses a window that is not enabled.
      const fresh = await listDialogsInternal({ screenshots: false });
      if (fresh.ok && fresh.dialogs.length > 1 && fresh.dialogs[0].handle !== args.handle && fresh.dialogs.some((x) => x.handle === args.handle)) {
        refuse("dialog_not_topmost", `another dialog is open above this one ("${fresh.dialogs[0].title}"). Answer the topmost dialog first, or ask the user.`);
      } else if (args.check) {
        psArgs.push("-Check", args.check);
      }
    }
    parsed = early ?? parsePs1JsonOutput<Ps1RespondOutput>(await runPowerShellScript(psArgs));
  }

  const logTime = currentNowIso();
  const title = shown?.title ?? meta?.title ?? "";
  const textExcerpt = (shown?.text ?? meta?.text ?? "").slice(0, RESULT_TEXT_CHARS);

  appendResponseLog({
    time: logTime,
    handle: args.handle,
    title,
    text_excerpt: textExcerpt,
    button: args.button,
    check: args.check,
    reason: args.reason,
    op: causedByOp,
    allow_destructive: Boolean(args.allow_destructive),
    user_instruction: args.user_instruction,
    result: parsed,
  });

  const res = parsed as { ok?: boolean; error?: string; closed?: boolean; message?: string; method?: string; pressed?: string; ocr_buttons?: unknown };
  const ok = res.ok === true;
  const closed = res.closed === true;
  if (ok && closed) {
    seenDialogs.delete(args.handle);
  }

  if (!ok && res.error === "button_not_answerable" && !res.message) {
    // Say plainly what the AE-painted dialog allows, instead of leaving the caller to guess.
    const ocr = res.ocr_buttons;
    const names = Array.isArray(ocr) ? ocr.filter((n): n is string => typeof n === "string").map(normalizeOcrLabel) : [];
    const fixed: DialogButton[] = names.map((n) => ({ name: n, automationId: "", enabled: true }));
    const un = fixed.length > 0 ? unattendedAnswers(fixed) : undefined;
    const why = un ? un.note : "AE painted this dialog itself and it cannot be answered without focusing AE: ask the user to answer it.";
    return { ...parsed, ocr_buttons: names, ...(un ? { unattended: un } : {}), message: `"${args.button}" was NOT pressed. ${why}` };
  }

  if (ok && shown && res.method) {
    const said = shown.text.slice(0, RESULT_TEXT_CHARS);
    const pressed = res.pressed ?? args.button;
    const message = closed
      ? `Pressed "${pressed}" (${res.method}) on the AE dialog "${shown.title}". It said: ${said} Tell the user what it said.`
      : res.method === "post_click"
        ? `Clicked "${pressed}" (${res.method}) on the AE dialog "${shown.title}" and it is still open after 3 s: that button may change the dialog rather than close it (list it again with ae_dialogs to see), or the click missed. Nothing else was tried. It said: ${said}`
        : `Sent the key (${res.method}) for "${pressed}" but the dialog "${shown.title}" did not close within 3 s. Nothing else was tried: ask the user. It said: ${said}`;
    return {
      ...parsed,
      dialog: { title: shown.title, text: said },
      default_button: shown.default_button ?? null,
      message,
    };
  }

  return parsed;
}


export const dialogsTools: ToolDefinition<any>[] = [
  {
    name: "ae_dialogs",
    description:
      "READ-ONLY. Lists modal/popup dialogs currently open in After Effects from outside AE's blocked ExtendScript thread (Windows: UI Automation; macOS: System Events, which needs Accessibility permission for After Effects and gives no screenshots), returning handle, title, class, text, buttons, checkboxes, boundingRect, screenshot path (in dialogs/ in the data folder (ae_status: state_dir)), first_seen, caused_by_op and kind (info: one OK button, nothing to decide; question; destructive: a button that loses work, in any of After Effects' languages; advisory only). AE paints many dialogs itself, so UI Automation sees no text or buttons in them; then text and button labels come from OCR of the screenshot (text_source: \"ocr\"; the usual misread 0K is corrected to OK and the original kept as raw_name, other misreads are possible). The button row is the bottom row of the dialog only (a wrapped last line of the message is never a button) and the DEFAULT button is the one outlined in blue (AE 26) or filled in blue (AE 27) (buttons[].default, default_button, default_source \"ring\", \"fill\" or \"only_button\"; null when none was found). The button row is also read on its own, as it is and inverted, because AE 27's white-on-blue OK is missed in the whole window. For those dialogs `unattended` lists the buttons ae_dialog_respond can press: Cancel/No/Close, the default button when it is OK/Yes/Continue, and every other button whose label was read on its pill (buttons[].box, where it is clicked); two buttons that read the same, or a label with no letter or digit, are never listed there. Look at the screenshot when in doubt. " +
      JAY_DIALOG_RULES +
      " " +
      AGENT_SAFETY_GUIDANCE,
    schema: AeDialogsSchema,
    handler: async (args) => {
      if (!dialogsSupported()) {
        return {
          ok: false,
          error: "not_implemented_on_this_os",
        };
      }

      const screenshots = args.screenshots ?? true;
      const res = await listDialogsInternal({ screenshots });
      // What the agent is shown is the baseline ae_dialog_respond compares with. Only this handler and the
      // popup watcher (which shows the popup to the user) set it: a background list must not move it.
      if (res.ok) markShown(res.dialogs);
      return res;
    },
  },
  {
    name: "ae_dialog_respond",
    description:
      "Responds to an open After Effects modal dialog by its handle using Windows UI Automation, or on macOS the button's AXPress through System Events (never brings windows to the foreground or moves the mouse; on macOS the handle is window index * 100 + sheet index and the dialog's title must be unchanged). For AE-painted dialogs (OCR buttons), without focusing AE or moving the mouse: Cancel/No/Close is sent as Escape, the DEFAULT button (outlined or filled in blue, see default_button in ae_dialogs; a lone button is its own default) as Enter when it is OK/Yes/Continue, and any other button read on its pill (Don't Save, Replace, Resolve Fonts, Skip, Next...) is clicked at its label with a mouse click posted to the dialog's window. Such a click on a label other than OK/Yes/Continue/Cancel/No/Close (another button, the same words in another language, a label OCR may have misread) needs a user_instruction quoting the user's pick (refused_unverified_button); destructive buttons, also in After Effects' other languages and as OCR misreads them, need allow_destructive too (refused_destructive_button). The dialog is read again just before and refused with dialog_changed when its title, text, buttons, default or position differ from what ae_dialogs showed. button_not_default and button_not_answerable mean it was NOT pressed (a button whose place could not be read, or a name that matches no read label, several of them, or has no letter or digit: labels are compared in any script, case and punctuation aside), so ask the user to click it. A clicked button that changes the dialog instead of closing it (a tab, Next) returns closed: false: list it again. The result carries dialog.title and dialog.text (what the popup said, for example how many frames are missing) and a message: tell the user what you dismissed. If the key did not close the dialog (closed: false) nothing else is tried: ask the user. Logs every response to dialogs/responses.jsonl in the data folder (ae_status: state_dir). " +
      JAY_DIALOG_RULES +
      " " +
      AGENT_SAFETY_GUIDANCE,
    schema: AeDialogRespondSchema,
    handler: async (args, ctx) => {
      const out = await respondToDialog(args);
      const res = out as { ok?: boolean; closed?: boolean; pressed?: string };
      // The popup watcher reports this popup as answered by the agent, not as closed in After Effects.
      if (res.ok === true && res.closed === true) ctx.popups?.noteAnswered(args.handle, res.pressed ?? args.button, "agent");
      return out;
    },
  },
];
