/**
 * server/src/popups.ts
 *
 * Every After Effects popup, seen as it appears, asked about, and reported. The panel service watches
 * AE's windows (startDialogWatch); on a change it reads the popups (ae-dialogs.ps1 list: text, buttons,
 * screenshot) and for each new one:
 *
 * - One OK-like button, raised by an operation of ours (caused_by_op): there is nothing to decide, so it is
 *   pressed at once (the operation would otherwise wait on it) and reported.
 * - A progress window (only Cancel / Stop / Abort): left alone.
 * - Anything else raised by an operation of ours: the user is asked in the chat, never in the panel (the
 *   user's rule: no questions in the Chroma panel). When the running call's client handles elicitation it
 *   asks with the popup's own buttons as the options and the pick is pressed through ae_dialog_respond's
 *   checks, quoting it as the user's instruction; otherwise the agent's next tool result carries the popup
 *   and the agent asks in the chat. Buttons Claude cannot press without focusing AE (on a popup AE painted
 *   itself, one whose place in its screenshot could not be read) are named, not offered.
 * - A popup with no readable button (OCR missed the button row) raised during an operation: pressed nowhere, but
 *   reported as seen and unreadable (its title and text as far as read) with ae_dialogs as the next step. Each
 *   refresh reads it again; when its buttons read normally it is treated as any other popup, not as stuck.
 * - A popup no call of ours raised (the user's own work, another script or plug-in such as a Cinema 4D
 *   bridge): left to the user. Nobody is asked; the log says it was seen, and the agent hears of it only
 *   while it is still open (it holds up After Effects), with the advice to leave it to the user.
 *
 * Popups are never suppressed (the user's rule) and never answered without the user, except that one OK.
 * What happened to popups of ours is reported once on the agent's next tool result (`popups`), so the agent
 * tells the user what AE said ("the font Inter-Bold is missing") and offers the next step; the service log
 * shows it in the panel's Log at once.
 */

import { askByElicitation } from "./tools/ext/ask.js";
import {
  DESTRUCTIVE_BODY_PATTERN,
  isDestructiveButton,
  isSaveQuestionAnswer,
  labelKey,
  normalizeOcrLabel,
  type DialogWatch,
  type EnrichedDialog,
} from "./tools/ext/dialogs.js";

export type PopupAnsweredBy = "auto" | "client" | "agent";

export interface PopupButton {
  name: string;
  default?: boolean;
  /** Loses or replaces something (Don't Save, Replace, Delete...; or OK on a popup that talks about it). */
  destructive: boolean;
  /** Claude can press it (a real button; on a painted popup Cancel/No/Close, its default OK-like button, or any button read on its pill, which is clicked). */
  pressable: boolean;
}

export interface PopupRecord {
  id: string;
  handle: number;
  title: string;
  text: string;
  buttons: PopupButton[];
  caused_by_op: string | null;
  screenshot: string | null;
  seen_at: number;
  state: "open" | "answered" | "closed";
  answered?: { by: PopupAnsweredBy; button: string; at: number };
  /** Why a press did not happen or did not close the popup. */
  problem?: string;
  /** Where the user was asked ("client": the client's own question UI, in the chat). */
  asked_in: string[];
  /** A key is being posted to it: its window going away is that press, not the user in After Effects. */
  pressing?: boolean;
  ask_id?: string;
  /** What the agent was last told (`state` plus `problem`), so each change is reported once. */
  reported?: string;
  /** The popup as it was read when it was shown to the user (ae_dialog_respond compares with it). */
  dialog: EnrichedDialog;
  signature: string;
  /** Seen with no readable button while an operation of ours ran: nothing is pressed or asked, the agent is told. */
  unreadable?: boolean;
}

type ListResult = { ok: true; dialogs: EnrichedDialog[] } | { ok: false; error: string };
type ClientRequest = (method: string, params: Record<string, unknown>, timeoutMs: number) => Promise<Record<string, unknown> | null>;

export interface PopupDeps {
  list: () => Promise<ListResult>;
  /** Records the popup as shown, so ae_dialog_respond's fresh read is compared with what the user saw. */
  markShown: (dialogs: EnrichedDialog[]) => void;
  respond: (args: { handle: number; button: string; reason: string; allow_destructive?: boolean; user_instruction?: string }) => Promise<Record<string, unknown>>;
  /** A running tools/call whose client takes questions (elicitation/create), or null. */
  clientChannel?: () => ClientRequest | null;
  now?: () => number;
  log?: (level: string, msg: string) => void;
  /** How long a question about a popup waits for the user (default 10 minutes; the popup stays either way). */
  askWaitMs?: number;
  /** A hidden fleet instance: nobody is at this After Effects, so no popup is "left to the user"; each is reported as needing an answer. */
  headless?: boolean;
}

/** Headless: what the agent does with an open popup (nobody is at After Effects to click it). */
export const HEADLESS_POPUP_ASK =
  "Nobody is at this After Effects (hidden fleet instance), so an open popup stays open until you answer it: ask the user in the chat which button (a question block, with its buttons as the options; never in the Chroma panel), then press their pick with ae_dialog_respond (user_instruction quoting them; allow_destructive for a destructive button).";
export const HEADLESS_POPUP_ONLY_IN_AE =
  "Buttons marked only_in_after_effects cannot be pressed by anyone here (nobody is at this After Effects): tell the user. If the popup blocks the work, a restart of this instance (ae_fleet, action restart) is the way out, but it needs force: true, it loses any unsaved work in this After Effects (and ends a render running there), and it is the user's decision, not yours: ask them first.";

const KEEP_CLOSED_MS = 30 * 60 * 1000;
/** A popup with no button read that closes within this time was a progress window ("Saving project"): never reported. */
export const TRANSIENT_MS = 2500;
/** How long a tool result waits for a one-button press still under way, so the report rides on that result. */
export const SETTLE_MS = 2500;
const TEXT_CHARS = 400;
const PROGRESS_ONLY = /^(cancel|stop|abort)$/;
const OK_LIKE = /^(ok|yes|continue)$/;
const LEAVE_ID = "leave";

function label(name: string): string {
  return normalizeOcrLabel(name ?? "").trim();
}
/** As ae_dialog_respond compares labels (labelKey): letters of any script, so 保存 and キャンセル do not both read as "". */
function plain(name: string): string {
  return labelKey(label(name));
}
function letters(text: string): string {
  return (text ?? "").toLowerCase().replace(/[^\p{L}]/gu, "");
}

/** What tells one popup from another behind the same window: title, text (digits dropped: counters move), buttons. */
export function popupSignature(d: EnrichedDialog): string {
  return [letters(d.title), letters(d.text), d.buttons.map((b) => plain(b.name)).join("|")].join("\n");
}

/** The buttons as the user is shown them: which are destructive, which Claude can press. */
export function popupButtons(d: EnrichedDialog): PopupButton[] {
  const painted = d.unattended !== undefined;
  const pressable = new Set((d.unattended?.answerable ?? []).map(plain));
  const many = d.buttons.length > 1 || d.other_pill_unread === true;
  return d.buttons.map((b) => {
    const name = label(b.name);
    const destructive =
      isDestructiveButton(name) ||
      (many && OK_LIKE.test(plain(name)) && DESTRUCTIVE_BODY_PATTERN.test(d.text)) ||
      // A save / changes question: every answer but Cancel and Close saves over a file or discards work.
      (many && isSaveQuestionAnswer(`${d.title ?? ""} ${d.text}`, name));
    return {
      name,
      ...(b.default ? { default: true } : {}),
      destructive,
      pressable: painted ? pressable.has(plain(name)) : b.enabled !== false,
    };
  });
}

/** One OK-like button and nothing else: nothing to decide. */
function isInfo(d: EnrichedDialog, buttons: PopupButton[]): boolean {
  return buttons.length === 1 && d.checkboxes.length === 0 && d.other_pill_unread !== true && OK_LIKE.test(plain(buttons[0].name)) && !buttons[0].destructive;
}

/** Only Cancel / Stop / Abort: a progress window (rendering, saving, collecting), not a question. */
function isProgress(buttons: PopupButton[]): boolean {
  return buttons.length > 0 && buttons.every((b) => PROGRESS_ONLY.test(plain(b.name)));
}

/** A next step worth offering for what the popup said. */
export function followUpFor(text: string): string | undefined {
  const t = text ?? "";
  if (/font/i.test(t) && /(missing|not available|cannot access|can't access|substitut|not found|not installed)/i.test(t)) {
    return "A font problem: offer ae_fonts check_files (which font files are missing or broken) and, if the user wants, ae_fonts replace with an installed font.";
  }
  if (/(missing|offline|could not be found|cannot be found|can't be found|not found)/i.test(t) && /(file|footage|item|frame|source)/i.test(t)) {
    return "Missing files: offer ae_collect_relink to find and relink them.";
  }
  if (/(plug-?in|effect)/i.test(t) && /(missing|not installed|not available|not found)/i.test(t)) {
    return "A missing effect or plug-in: say which layers use it (ae_find_layers or ae_describe_comp) and that the user has to install it.";
  }
  return undefined;
}

export class PopupCenter {
  private readonly records = new Map<string, PopupRecord>();
  private readonly byHandle = new Map<number, string>();
  private counter = 0;
  private running: Promise<void> | null = null;
  private again = false;
  private watch: DialogWatch | null = null;
  private readonly now: () => number;
  /** One-button presses under way (the operation that raised the popup goes on as soon as the key lands). */
  private readonly pending = new Set<Promise<void>>();

  constructor(private readonly deps: PopupDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * Waits (at most `maxMs`) for one-button presses under way: the call that raised the popup returns as soon as
   * the key lands, and its result should carry the report.
   */
  async settle(maxMs = SETTLE_MS): Promise<void> {
    if (this.pending.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all([...this.pending]).then(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, maxMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
  }

  /** Starts watching AE's windows; each change reads the popups again. */
  start(watchFactory: (onChange: () => void) => DialogWatch | null): void {
    if (this.watch) return;
    this.watch = watchFactory(() => {
      void this.refresh();
    });
    void this.refresh();
  }

  stop(): void {
    this.watch?.stop();
    this.watch = null;
  }

  /** Reads the popups again (calls made while one runs are folded into one more pass). */
  refresh(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        try {
          await this.refreshOnce();
        } catch (err) {
          this.deps.log?.("warn", `Popup check failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      } while (this.again);
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async refreshOnce(): Promise<void> {
    const res = await this.deps.list();
    if (!res.ok) return;
    const present = new Set<number>();
    for (const d of res.dialogs) {
      present.add(d.handle);
      const sig = popupSignature(d);
      const known = this.byHandle.get(d.handle);
      const rec = known ? this.records.get(known) : undefined;
      if (rec && rec.signature === sig) continue;
      // Another popup behind the same window: the old one is gone.
      let seenAt: number | undefined;
      if (rec && rec.state === "open" && rec.unreadable) {
        // Read again and different (its buttons read now, or its text moved): the unreadable record is replaced, not closed.
        this.records.delete(rec.id);
        seenAt = rec.seen_at;
      } else if (rec && rec.state === "open") this.closed(rec);
      this.added(d, sig, seenAt);
    }
    for (const [id, rec] of this.records) {
      if (rec.state !== "open" || rec.pressing || present.has(rec.handle)) continue;
      // A window with no button that came and went: a progress window, not worth a word.
      if (rec.buttons.length === 0 && this.now() - rec.seen_at < TRANSIENT_MS) {
        this.records.delete(id);
        if (this.byHandle.get(rec.handle) === id) this.byHandle.delete(rec.handle);
        continue;
      }
      this.closed(rec);
    }
    this.prune();
  }

  private added(d: EnrichedDialog, signature: string, firstSeenAt?: number): void {
    const buttons = popupButtons(d);
    // Only Cancel / Stop: progress, not a question. Remembered so it is not looked at again, but neither asked about nor reported.
    if (isProgress(buttons)) {
      this.byHandle.set(d.handle, `progress:${d.handle}`);
      return;
    }
    // No button read while an operation of ours runs: maybe a progress window, maybe a modal whose button row OCR missed.
    // Nothing is pressed or asked; it is reported (after TRANSIENT_MS, so a passing progress window is not) as unreadable.
    const unreadable = buttons.length === 0 && d.caused_by_op !== null;
    this.counter += 1;
    const rec: PopupRecord = {
      id: `popup_${this.now().toString(36)}_${this.counter}`,
      handle: d.handle,
      title: d.title,
      text: (d.text ?? "").slice(0, TEXT_CHARS),
      buttons,
      caused_by_op: d.caused_by_op,
      screenshot: d.screenshot,
      seen_at: firstSeenAt ?? this.now(),
      state: "open",
      asked_in: [],
      dialog: d,
      signature,
      ...(unreadable ? { unreadable: true } : {}),
    };
    this.records.set(rec.id, rec);
    this.byHandle.set(d.handle, rec.id);
    if (unreadable) return;
    const said = popupSaid(rec.title, rec.text);
    if (d.caused_by_op !== null && isInfo(d, buttons) && buttons[0].pressable) {
      const p = this.press(rec, buttons[0].name, "auto");
      this.pending.add(p);
      void p.finally(() => this.pending.delete(p));
      return;
    }
    if (d.caused_by_op === null && this.deps.headless === true) {
      // Nobody is at a hidden instance: reported to the agent, which asks the user in the chat.
      if (buttons.length > 0) this.deps.log?.("info", `After Effects popup "${rec.title || "untitled"}" (no Chroma call raised it; nobody is at this hidden instance): ${said}`);
      return;
    }
    if (d.caused_by_op === null) {
      // Not ours: the user's own work, or another script or plug-in. Left to the user; nobody is asked.
      if (buttons.length > 0) this.deps.log?.("info", `After Effects popup "${rec.title || "untitled"}" (no Chroma call raised it; left to you): ${said}`);
      return;
    }
    if (buttons.length > 0) this.deps.log?.("info", `After Effects popup "${rec.title || "untitled"}": ${said}`);
    void this.ask(rec);
  }

  /** The popup closed without an answer of ours: the user answered it in After Effects (or AE closed it). */
  private closed(rec: PopupRecord): void {
    rec.state = "closed";
  }

  /** ae_dialog_respond closed it (the agent answered): reported as such, not as closed in After Effects. */
  noteAnswered(handle: number, button: string, by: PopupAnsweredBy): void {
    const id = this.byHandle.get(handle);
    const rec = id ? this.records.get(id) : undefined;
    if (!rec || rec.state !== "open") return;
    rec.state = "answered";
    rec.answered = { by, button, at: this.now() };
    if (by === "agent") rec.reported = reportKey(rec); // the agent knows what it pressed
  }

  private async press(rec: PopupRecord, button: string, by: PopupAnsweredBy, userWords?: string): Promise<void> {
    const b = rec.buttons.find((x) => x.name === button);
    // The fresh read before the key is compared with the popup as the user (or the rule) saw it.
    this.deps.markShown([rec.dialog]);
    rec.pressing = true;
    const res = (await this.deps
      .respond({
        handle: rec.handle,
        button,
        reason:
          by === "auto"
            ? "A one-button popup raised by our own operation: nothing to decide, pressed so the operation can go on; reported to the user."
            : `The user chose "${button}" when asked about this popup in the chat.`,
        ...(userWords ? { user_instruction: userWords } : {}),
        ...(b?.destructive && userWords ? { allow_destructive: true } : {}),
      })
      .catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }))
      .finally(() => {
        rec.pressing = false;
      })) as { ok?: boolean; closed?: boolean; pressed?: string; message?: string; error?: string };
    if (rec.state !== "open") return;
    if (res.ok === true && res.closed === true) {
      rec.state = "answered";
      rec.answered = { by, button: res.pressed ?? button, at: this.now() };
      rec.problem = undefined;
      const said = popupSaid(rec.title, rec.text);
      this.deps.log?.("ok", `After Effects popup "${rec.title || "untitled"}": pressed "${rec.answered.button}" (${by === "auto" ? "automatically: one button, our own operation" : "the user's choice"}). It said: ${said}`);
      return;
    }
    rec.problem =
      res.ok === true
        ? `"${button}" was pressed but the popup did not close.`
        : `"${button}" could not be pressed: ${oneLine(res.message ?? res.error ?? "unknown error")}`;
    this.deps.log?.("warn", `After Effects popup "${rec.title || "untitled"}": ${rec.problem}`);
    // The rule could not answer it: the user decides after all.
    if (by === "auto") void this.ask(rec);
  }

  /** Asks the user in the client (elicitation) about a popup of ours; without such a client the agent asks in the chat. */
  private async ask(rec: PopupRecord): Promise<void> {
    if (rec.caused_by_op === null) return;
    const pressable = rec.buttons.filter((b) => b.pressable);
    if (pressable.length === 0) return; // reported; the user answers it in After Effects
    const channel = this.deps.clientChannel?.() ?? null;
    if (!channel) return; // reported on the agent's next tool result: it asks in the chat
    const others = rec.buttons.filter((b) => !b.pressable).map((b) => `"${b.name}"`);
    const options = [
      ...pressable.map((b, i) => ({
        id: `b${i}`,
        label: b.name,
        ...(b.destructive
          ? { description: "Loses or replaces something." }
          : b.default
          ? { description: "The popup's default button." }
          : {}),
      })),
      { id: LEAVE_ID, label: "Leave it", description: "I'll answer it in After Effects myself." },
    ];
    const said = popupSaid(rec.title, rec.text);
    const question = (said || "A popup is open in After Effects.").slice(0, 300);
    const context = [
      rec.title && said !== oneLine(rec.title) ? `"${oneLine(rec.title)}"` : "",
      others.length ? `Click ${others.join(", ")} in After Effects yourself if you want ${others.length === 1 ? "it" : "one of them"}.` : "",
    ]
      .filter(Boolean)
      .join(" ");
    const waitMs = this.deps.askWaitMs ?? 10 * 60 * 1000;
    rec.asked_in.push("client");
    const r = (await askByElicitation(channel, { question: `After Effects asks: ${question}`, options, context, allow_other: false }, waitMs).catch(() => null)) as {
      status?: string;
      chosen?: Array<{ id: string }>;
    } | null;
    const id = r && r.status === "answered" ? r.chosen?.[0]?.id : undefined;
    if (!id || rec.state !== "open") return;
    const button = id === LEAVE_ID ? null : pressable[Number(id.slice(1))]?.name ?? null;
    if (!button) {
      rec.problem = "The user chose to answer it in After Effects.";
      return;
    }
    await this.press(rec, button, "client", `The user chose "${button}" in the chat when asked about the After Effects popup "${rec.title || "untitled"}".`);
  }

  /** Popups still open, oldest first (for ae_status and the panel). */
  open(): PopupRecord[] {
    return [...this.records.values()].filter((r) => r.state === "open").sort((a, b) => a.seen_at - b.seen_at);
  }

  /**
   * What the agent has not been told yet, once: popups pressed for it, answered by the user, closed in After
   * Effects, or open and waiting. Null when there is nothing new.
   */
  takeReport(): Record<string, unknown> | null {
    const now = this.now();
    // A popup no call of ours raised is the user's: told only while it is open (it holds up After Effects).
    for (const r of this.records.values()) {
      if (r.caused_by_op === null && r.state !== "open") r.reported = reportKey(r);
    }
    const fresh = [...this.records.values()]
      .filter((r) => r.reported !== reportKey(r))
      // A press under way is told once it is done.
      .filter((r) => !r.pressing)
      // A window with no button that just appeared may be a progress window: told only if it stays.
      .filter((r) => !(r.state === "open" && r.buttons.length === 0 && now - r.seen_at < TRANSIENT_MS))
      .sort((a, b) => a.seen_at - b.seen_at);
    if (fresh.length === 0) return null;
    const out: Record<string, unknown[]> = {};
    const hints = new Set<string>();
    for (const r of fresh) {
      r.reported = reportKey(r);
      const said = popupSaid(r.title, r.text);
      const hint = followUpFor(`${r.title} ${r.text}`);
      if (hint) hints.add(hint);
      const base = { title: r.title || "untitled", said, ...(r.screenshot ? { screenshot: r.screenshot } : {}) };
      if (r.state === "answered" && r.answered) {
        const key = r.answered.by === "auto" ? "pressed_for_you" : "answered_by_user";
        (out[key] ??= []).push({ ...base, pressed: r.answered.button, ...(r.answered.by === "auto" ? {} : { where: "chat" }) });
      } else if (r.state === "closed") {
        (out.closed_in_after_effects ??= []).push(base);
      } else {
        (out.open ??= []).push({
          ...base,
          handle: r.handle,
          buttons: r.buttons.map((b) => ({ name: b.name, ...(b.default ? { default: true } : {}), ...(b.destructive ? { destructive: true } : {}), ...(b.pressable ? {} : { only_in_after_effects: true }) })),
          caused_by_us: r.caused_by_op !== null,
          ...(r.unreadable ? { unreadable: true } : {}),
          ...(r.asked_in.length ? { asked_in: r.asked_in } : {}),
          ...(r.problem ? { problem: r.problem } : {}),
        });
      }
    }
    const next: string[] = ["Tell the user in a line what each After Effects popup said and what was pressed."];
    if (out.open && this.deps.headless === true) {
      const readable = out.open.filter((o) => !(o as { unreadable?: boolean }).unreadable);
      if (readable.length) {
        next.push(
          readable.some((o) => (o as { asked_in?: string[] }).asked_in)
            ? "An open popup is being asked about in the client's own question UI: wait for the user's answer there."
            : HEADLESS_POPUP_ASK
        );
      }
      if (out.open.some((o) => (o as { unreadable?: boolean }).unreadable)) {
        next.push("A popup marked unreadable is open in After Effects but none of its buttons could be read (it may only be a progress window): nothing was pressed. Call ae_dialogs to read it (its screenshot shows it), tell the user what it says, and ask them which button; if it is only progress, wait.");
      }
      const onlyInAe = out.open.some((o) => ((o as { buttons?: Array<{ only_in_after_effects?: boolean }> }).buttons ?? []).some((b) => b.only_in_after_effects));
      if (onlyInAe) next.push(HEADLESS_POPUP_ONLY_IN_AE);
    } else if (out.open) {
      const oursAll = out.open.filter((o) => (o as { caused_by_us?: boolean }).caused_by_us);
      // An unreadable popup of ours gets the unreadable advice below only: there is no button to ask about yet.
      const ours = oursAll.filter((o) => !(o as { unreadable?: boolean }).unreadable);
      if (ours.length) {
        next.push(
          ours.some((o) => (o as { asked_in?: string[] }).asked_in)
            ? "An open popup is being asked about in the client's own question UI: wait for the user's answer there."
            : "For an open popup ask the user in the chat which button, as a question block (your question tool, such as AskUserQuestion, with its buttons as the options; never in the Chroma panel), then press their pick with ae_dialog_respond (user_instruction quoting them; allow_destructive for a destructive button)."
        );
      }
      if (oursAll.length < out.open.length) {
        next.push("A popup with caused_by_us false did not come from a Chroma call (the user's own work, or another script or plug-in): leave it to the user and do not ask about it; if it holds up your work, say in a line that After Effects is waiting on it.");
      }
      if (out.open.some((o) => (o as { unreadable?: boolean }).unreadable)) {
        next.push("A popup marked unreadable is open in After Effects but none of its buttons could be read (it may only be a progress window): nothing was pressed. Call ae_dialogs to read it (its screenshot shows it), tell the user what it says, and ask them which button; if it is only progress, wait.");
      }
      const onlyInAe = out.open.some((o) => ((o as { buttons?: Array<{ only_in_after_effects?: boolean }> }).buttons ?? []).some((b) => b.only_in_after_effects));
      if (onlyInAe) next.push("Buttons marked only_in_after_effects cannot be pressed from here: the user clicks them in After Effects.");
    }
    for (const h of hints) next.push(h);
    return { ...out, next: next.join(" ") };
  }

  private prune(): void {
    const cutoff = this.now() - KEEP_CLOSED_MS;
    for (const [id, r] of this.records) {
      if (r.state !== "open" && r.seen_at < cutoff && r.reported === reportKey(r)) {
        this.records.delete(id);
        if (this.byHandle.get(r.handle) === id) this.byHandle.delete(r.handle);
      }
    }
  }
}

function reportKey(r: PopupRecord): string {
  return `${r.state}|${r.problem ?? ""}`;
}

function oneLine(s: string): string {
  return (s ?? "").replace(/\s+/g, " ").trim();
}

/** What the popup says, without its title repeated in front (OCR reads the title bar as the first line). */
export function popupSaid(title: string, text: string): string {
  let body = oneLine(text);
  const t = oneLine(title);
  if (t) {
    while (body.toLowerCase().startsWith(t.toLowerCase())) body = body.slice(t.length).replace(/^[\s:.-]+/, "");
  }
  return body || t;
}
