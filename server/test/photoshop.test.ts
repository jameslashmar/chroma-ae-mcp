import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";
import { PNG } from "pngjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { takeImages } from "../src/proof-image.js";
import {
  AePhotoshopFillSchema,
  backUpStill,
  fillChecks,
  fillMask,
  fillPicture,
  fillScript,
  growSelection,
  measureFill,
  photoshopTools,
  writeFillProof,
  FILL_SEAM_FAIL_RATIO,
} from "../src/tools/ext/photoshop.js";

// While a test sets `hook.run`, the handler's processes (reg or mdfind to find Photoshop, then PowerShell's COM call
// or osascript) go to it instead, and a fake Photoshop runs the script they name.
const hook = vi.hoisted(() => ({ run: null as null | ((cmd: string, args: string[]) => { err: Error | null; out: string }) }));
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    execFile: (cmd: string, args: string[], opts: unknown, cb: (e: Error | null, out: string, err: string) => void) => {
      if (!hook.run) return (real.execFile as (...a: unknown[]) => unknown)(cmd, args, opts, cb);
      const r = hook.run(cmd, args);
      setImmediate(() => cb(r.err, r.out, r.err ? r.err.message : ""));
      return undefined;
    },
  };
});

describe("ae_photoshop_fill", () => {
  const W = 40;
  const H = 30;
  // A dark board with a red bar across its middle (rows 12-17, columns 8-31).
  const img = { width: W, height: H, data: new Uint8Array(W * H * 4) };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const red = y >= 12 && y < 18 && x >= 8 && x < 32;
      img.data.set(red ? [220, 30, 40, 255] : [50, 50, 55, 255], (y * W + x) * 4);
    }
  }
  const box = [[[4, 4], [36, 4], [36, 26], [4, 26]]];

  it("selects the polygons, or only one colour inside them, grown by grow_px", () => {
    const all = fillMask(img, { polygons: box, grow_px: 0 });
    expect(all.px).toBe(32 * 22);
    const red = fillMask(img, { polygons: box, colour: { rgb: [230, 20, 30], hue_deg: 20, min_saturation: 0.25 }, grow_px: 0 });
    expect(red.px).toBe(24 * 6);
    const grown = fillMask(img, { polygons: box, colour: { rgb: [230, 20, 30], hue_deg: 20, min_saturation: 0.25 }, grow_px: 2 });
    // The bar grown by a disc of 2 px: 28 x 10 less its four corners' missing pixels.
    expect(grown.px).toBeGreaterThan(24 * 6);
    expect(grown.mask[10 * W + 20]).toBe(255);
    expect(grown.mask[9 * W + 20]).toBe(0);
    // Outside the polygons nothing is taken, whatever its colour.
    const narrow = fillMask(img, { polygons: [[[0, 0], [12, 0], [12, 30], [0, 30]]], colour: { rgb: [230, 20, 30], hue_deg: 20, min_saturation: 0.25 }, grow_px: 0 });
    expect(narrow.px).toBe(4 * 6);
  });

  it("writes a script that loads the mask as the selection and fills it content-aware, without dialogs", () => {
    // Real Windows paths, backslashes and all ("C:\a\still.png" in a JS string has none: \a is a, \t a TAB).
    const s = fillScript({ still: "C:\\a\\still.png", input: "C:\\t\\still.png", mask: "C:\\t\\mask.png", output: "C:\\t\\filled.png", done: "C:\\t\\done.json" });
    expect(s).toContain("selection.load(mdoc.channels[0]");
    expect(s).toContain('stringIDToTypeID("contentAware")');
    expect(s).toContain("DialogModes.NO");
    expect(s).toContain("ColorProfile.NONE");
    // A backslash pasted raw into an ExtendScript string is an escape, and the path breaks.
    expect(s).not.toContain("\\a\\still");
    if (process.platform === "win32") expect(s).toContain('new File("C:/a/still.png")');
  });

  it("asks for the user's yes, and refuses a missing still or one that is not a PNG before starting Photoshop", async () => {
    expect(() => AePhotoshopFillSchema.parse({ file: "x.png", polygons: box })).toThrow();
    const tool = photoshopTools[0];
    const missing = (await tool.handler(AePhotoshopFillSchema.parse({ file: path.join(os.tmpdir(), "no-such-still.png"), polygons: box, user_confirmed: true }), {} as any)) as any;
    expect(missing.ok).toBe(false);
    expect(missing.error).toBe("not_found");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-ps-"));
    const jpg = path.join(dir, "still.jpg");
    fs.writeFileSync(jpg, "x");
    const notPng = (await tool.handler(AePhotoshopFillSchema.parse({ file: jpg, polygons: box, user_confirmed: true }), {} as any)) as any;
    expect(notPng.error).toBe("bad_args");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ---------- the round trip, with a fake Photoshop running the script ----------

/**
 * Photoshop as far as fill.jsx reaches it. app.open of a file that is already open hands back that document, as
 * Photoshop does; saveAs writes a PNG (every channel 222, "the fill"); close records how. The script file is read as
 * Photoshop reads one without a BOM: one byte per character, in the system code page.
 */
function fakePhotoshop(opts: { open?: string[]; failFill?: string; render?: (original: PNG) => PNG } = {}) {
  const docs: any[] = [];
  const closed: Array<{ path: string; how: string }> = [];
  const filled: string[] = [];
  class PsFile {
    fsName: string;
    encoding = "ASCII";
    private buf: string | null = null;
    constructor(p: string) {
      this.fsName = path.resolve(p);
    }
    open(mode: string) {
      if (mode !== "w" || !fs.existsSync(path.dirname(this.fsName))) return false;
      this.buf = "";
      return true;
    }
    write(s: string) {
      if (this.buf === null) return false;
      this.buf += s;
      return true;
    }
    close() {
      if (this.buf !== null) fs.writeFileSync(this.fsName, this.buf, this.encoding === "UTF-8" ? "utf8" : "latin1");
      this.buf = null;
      return true;
    }
  }
  const addDoc = (file: string) => {
    const png = PNG.sync.read(fs.readFileSync(file));
    const doc: any = {
      fullName: new PsFile(file),
      mode: "RGB",
      channels: [{}],
      width: { as: () => png.width },
      height: { as: () => png.height },
      selection: { load() {}, deselect() {} },
      changeMode(m: string) {
        doc.mode = m;
      },
      saveAs(f: PsFile) {
        let out = new PNG({ width: png.width, height: png.height });
        out.data.fill(222);
        if (opts.render) out = opts.render(png);
        fs.writeFileSync(f.fsName, PNG.sync.write(out));
      },
      close(how: string) {
        closed.push({ path: doc.fullName.fsName, how });
        docs.splice(docs.indexOf(doc), 1);
      },
    };
    docs.push(doc);
    return doc;
  };
  for (const f of opts.open ?? []) addDoc(f);
  const app: any = {
    displayDialogs: "ALL",
    version: "27.1.0",
    documents: docs,
    activeDocument: null,
    open(f: PsFile) {
      const already = docs.find((d) => d.fullName.fsName.toLowerCase() === f.fsName.toLowerCase());
      if (already) return already;
      if (!fs.existsSync(f.fsName)) throw new Error(`Could not open "${f.fsName}" because the file could not be found.`);
      return addDoc(f.fsName);
    },
  };
  const context = vm.createContext({
    app,
    File: PsFile,
    DialogModes: { NO: "NO" },
    DocumentMode: { GRAYSCALE: "GRAYSCALE" },
    ChangeMode: { GRAYSCALE: "GRAYSCALE" },
    SelectionType: { REPLACE: "REPLACE" },
    ActionDescriptor: function () {
      return { putEnumerated() {}, putBoolean() {}, putUnitDouble() {} };
    },
    charIDToTypeID: (s: string) => s,
    stringIDToTypeID: (s: string) => s,
    executeAction: () => {
      if (opts.failFill) throw new Error(opts.failFill);
      filled.push(app.activeDocument.fullName.fsName);
    },
    ColorProfile: { NONE: "NONE" },
    PNGSaveOptions: function () {},
    Extension: { LOWERCASE: "LOWERCASE" },
    SaveOptions: { DONOTSAVECHANGES: "DONOTSAVECHANGES" },
  });
  return {
    docs,
    closed,
    filled,
    run(jsxPath: string) {
      vm.runInContext(fs.readFileSync(jsxPath).toString("latin1").replace(/^#target[^\n]*\n/, ""), context);
    },
  };
}

describe("ae_photoshop_fill round trip (a fake Photoshop runs the script)", () => {
  const box = [[[4, 4], [36, 4], [36, 26], [4, 26]]];
  const tool = photoshopTools[0];
  const dirs: string[] = [];
  const realPlatform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
  const savedEnv = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };

  afterEach(() => {
    hook.run = null;
    Object.defineProperty(process, "platform", realPlatform);
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  const tempDir = (prefix: string) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(d);
    return d;
  };
  /** os.tmpdir() (where the work folder goes) is `dir` until the test ends. */
  const tmpdirAt = (dir: string) => {
    process.env.TEMP = dir;
    process.env.TMP = dir;
    process.env.TMPDIR = dir;
  };
  const still = (dir: string, name = "still.png") => {
    const p = new PNG({ width: 40, height: 30 });
    p.data.fill(60);
    const file = path.join(dir, name);
    fs.writeFileSync(file, PNG.sync.write(p));
    return file;
  };
  /** Photoshop is found (reg / mdfind) and runs the script the COM call or osascript names. */
  const drive = (ps: ReturnType<typeof fakePhotoshop>) => {
    // The tool drives Photoshop on Windows and macOS only: elsewhere the run takes the macOS way.
    if (process.platform !== "win32" && process.platform !== "darwin") Object.defineProperty(process, "platform", { ...realPlatform, value: "darwin" });
    const seen: string[][] = [];
    hook.run = (cmd, args) => {
      seen.push([cmd, ...args]);
      if (cmd === "reg") return { err: null, out: "HKEY_CLASSES_ROOT\\Photoshop.Application\r\n" };
      if (cmd === "mdfind") return { err: null, out: "/Applications/Adobe Photoshop 2026/Adobe Photoshop 2026.app\n" };
      const all = args.join("\n");
      const mac = /POSIX file ("(?:[^"\\]|\\.)*")/.exec(all);
      const win = /DoJavaScriptFile\('((?:[^']|'')*)'\)/.exec(all);
      const jsx = mac ? (JSON.parse(mac[1]) as string) : win ? win[1].replace(/''/g, "'") : null;
      if (!jsx) return { err: new Error(`unexpected ${cmd}`), out: "" };
      try {
        ps.run(jsx);
        return { err: null, out: "" };
      } catch (e) {
        return { err: e as Error, out: "" };
      }
    };
    return seen;
  };
  const fill = (file: string, extra: Record<string, unknown> = {}) =>
    tool.handler(AePhotoshopFillSchema.parse({ file, polygons: box, user_confirmed: true, ...extra }), {} as any) as Promise<any>;
  const firstByte = (file: string) => PNG.sync.read(fs.readFileSync(file)).data[0];

  it("a backup that cannot be made after Photoshop succeeded is a structured result: the still is untouched and no partial file is left", async () => {
    const dir = tempDir("chroma-ps-bkfail-");
    // A name so long that '<name>.before_fill.png' is over the file system's limit for one name: the backup cannot be made.
    const file = still(dir, `${"x".repeat(240)}.png`);
    const before = fs.readFileSync(file);
    drive(fakePhotoshop({ open: [] }));
    const res = await fill(file);
    expect(res).toMatchObject({ ok: false, error: "backup_failed" });
    expect(res.message).toMatch(/NOT replaced/);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(fs.readdirSync(dir)).toEqual([path.basename(file)]);
  });

  it("putting the filled still in place failing after the backup is a structured write_failed: the still is untouched, the backup holds the original", async () => {
    const dir = tempDir("chroma-ps-wfail-");
    const file = still(dir);
    const before = fs.readFileSync(file);
    // Where the filled copy is written beside the still, a folder that is not empty: the copy cannot be made there (any OS).
    const incoming = `${file}.chroma-fill-tmp`;
    fs.mkdirSync(incoming);
    fs.writeFileSync(path.join(incoming, "keep.txt"), "not ours");
    drive(fakePhotoshop({ open: [] }));
    const res = await fill(file);
    expect(res).toMatchObject({ ok: false, error: "write_failed" });
    expect(res.message).toMatch(/NOT replaced/);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(res.backup).toBe(file.replace(/\.png$/, ".before_fill.png"));
    expect(fs.readFileSync(res.backup).equals(before)).toBe(true);
    // nothing of ours in the folder but the still, its backup and the folder the test made
    expect(fs.readdirSync(dir).sort()).toEqual([path.basename(file), path.basename(res.backup), path.basename(incoming)].sort());
    expect(fs.readdirSync(incoming)).toEqual(["keep.txt"]);
  });

  it("fills a private copy and closes only the two documents it opened; another open document is left alone", async () => {
    const dir = tempDir("chroma-ps-run-");
    const file = still(dir);
    const other = still(dir, "other.png");
    const ps = fakePhotoshop({ open: [other] });
    drive(ps);
    const res = await fill(file);
    expect(res).toMatchObject({ ok: true, file, backup: file.replace(/\.png$/, ".before_fill.png"), photoshop: "27.1.0" });
    // The user's file is never opened in Photoshop: the fill ran on a copy in the work folder.
    expect(ps.filled).toHaveLength(1);
    expect(path.dirname(ps.filled[0])).not.toBe(path.resolve(dir));
    expect(ps.closed).toHaveLength(2);
    expect(ps.closed.every((c) => c.how === "DONOTSAVECHANGES" && path.dirname(c.path) !== path.resolve(dir))).toBe(true);
    expect(ps.docs.map((d) => d.fullName.fsName)).toEqual([path.resolve(other)]);
    // The fill over the still, the original beside it.
    expect(firstByte(file)).toBe(222);
    expect(firstByte(res.backup)).toBe(60);
  });

  it("refuses while the user has the still open in Photoshop, and that document (unsaved work and all) is not touched", async () => {
    const dir = tempDir("chroma-ps-open-");
    const file = still(dir);
    const before = fs.readFileSync(file);
    const ps = fakePhotoshop({ open: [file] });
    drive(ps);
    const res = await fill(file);
    expect(res).toMatchObject({ ok: false, error: "still_open_in_photoshop" });
    expect(res.message).toMatch(/open in Photoshop/);
    expect(res.message).toMatch(/Nothing was changed/);
    expect(ps.closed).toEqual([]);
    expect(ps.filled).toEqual([]);
    expect(ps.docs.map((d) => d.fullName.fsName)).toEqual([path.resolve(file)]);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(fs.existsSync(file.replace(/\.png$/, ".before_fill.png"))).toBe(false);
  });

  it("removes its work folder, and the copy of the still in it, when Photoshop fails", async () => {
    const tmp = tempDir("chroma-ps-tmp-");
    const dir = tempDir("chroma-ps-fail-");
    const file = still(dir);
    tmpdirAt(tmp);
    drive(fakePhotoshop({ failFill: "The command Fill is not currently available." }));
    const res = await fill(file);
    expect(res).toMatchObject({ ok: false, error: "photoshop_failed" });
    expect(res.message).toContain("The command Fill is not currently available");
    expect(res.message).toMatch(/Nothing was changed/);
    expect(firstByte(file)).toBe(60);
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it("says why Photoshop failed even when its message holds a CR or a TAB", async () => {
    const dir = tempDir("chroma-ps-cr-");
    const file = still(dir);
    drive(fakePhotoshop({ failFill: "General Photoshop error occurred.\r- The command \u201cFill\u201d is not currently available.\t" }));
    const res = await fill(file);
    expect(res).toMatchObject({ ok: false, error: "photoshop_failed" });
    expect(res.message).toContain("The command \u201cFill\u201d is not currently available");
    expect(firstByte(file)).toBe(60);
  });

  it("paths outside ASCII (the still's folder, the temp folder) reach Photoshop intact, whatever code page it reads the script in", async () => {
    const tmp = tempDir("chroma-ps-\u0130\u015fler K\u0131\u015f-");
    const dir = tempDir("chroma-ps-\u00c7a\u011fr\u0131-");
    const file = still(dir, "Kampanyas\u0131 still.png");
    tmpdirAt(tmp);
    drive(fakePhotoshop());
    const res = await fill(file);
    expect(res).toMatchObject({ ok: true, file });
    expect(firstByte(file)).toBe(222);
    // The same still open in Photoshop is found by its path, letters outside ASCII and all.
    const again = still(dir, "\u00d6n plan.png");
    const ps = fakePhotoshop({ open: [again] });
    drive(ps);
    expect(await fill(again)).toMatchObject({ ok: false, error: "still_open_in_photoshop" });
    expect(ps.closed).toEqual([]);
  });

  it("the script is plain ASCII and passes the ExtendScript lint, and its strings are the paths given", () => {
    const paths = { still: "D:\\\u0130\u015fler\\K\u0131\u015f Kampanyas\u0131\\still.png", input: "C:\\Users\\\u00c7a\u011fr\u0131\\AppData\\Local\\Temp\\w\\still.png", mask: "C:\\t\\m\u00e4sk.png", output: "C:\\t\\filled.png", done: "C:\\t\\done\u2028.json" };
    const s = fillScript(paths);
    expect(/^[\t\n\r\x20-\x7e]*$/.test(s)).toBe(true);
    const lit = /new File\(("(?:[^"\\]|\\.)*")\)/.exec(s.slice(s.indexOf("app.open")));
    expect(lit).not.toBeNull();
    expect(JSON.parse((lit as RegExpExecArray)[1])).toBe(paths.mask.split(path.sep).join("/"));
    const dir = tempDir("chroma-ps-lint-");
    const jsx = path.join(dir, "fill.jsx");
    fs.writeFileSync(jsx, s, "utf8");
    // Throws (exit 1) on non-ASCII, ES5+ syntax, chained ternaries or reserved words.
    execFileSync(process.execPath, [path.resolve(__dirname, "../../scripts/lint-jsx.mjs"), jsx], { encoding: "utf8" });
  });

  it("macOS: osascript waits as long as timeout_seconds, not AppleScript's own 2 minutes", async () => {
    const dir = tempDir("chroma-ps-mac-");
    const file = still(dir);
    Object.defineProperty(process, "platform", { ...realPlatform, value: "darwin" });
    const seen = drive(fakePhotoshop());
    const res = await fill(file, { timeout_seconds: 300 });
    expect(res.ok).toBe(true);
    const osa = seen.find((c) => c[0] === "osascript") as string[];
    expect(osa.slice(1)).toEqual([
      "-e",
      "with timeout of 300 seconds",
      "-e",
      expect.stringMatching(/^tell application id "com\.adobe\.Photoshop" to do javascript \(file \(POSIX file ".*fill\.jsx"\)\)$/),
      "-e",
      "end timeout",
    ]);
  });
});

describe("growSelection (exact distance transform)", () => {
  // The old implementation: a disc of offsets stamped on every selected pixel.
  const stamp = (sel: Uint8Array, w: number, h: number, g: number) => {
    const offs: Array<[number, number]> = [];
    for (let dy = -g; dy <= g; dy++) for (let dx = -g; dx <= g; dx++) if (dx * dx + dy * dy <= g * g) offs.push([dx, dy]);
    const m = new Uint8Array(w * h);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        if (!sel[y * w + x]) continue;
        for (const [dx, dy] of offs) {
          const X = x + dx;
          const Y = y + dy;
          if (X >= 0 && Y >= 0 && X < w && Y < h) m[Y * w + X] = 1;
        }
      }
    return m;
  };
  it("matches the disc-offset result for every pixel on random masks and radii", () => {
    let seed = 12345;
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
    for (let t = 0; t < 60; t++) {
      const w = 1 + Math.floor(rnd() * 40);
      const h = 1 + Math.floor(rnd() * 40);
      const density = [0.002, 0.02, 0.2, 0.7][t % 4];
      const sel = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i++) sel[i] = rnd() < density ? 1 : 0;
      const g = 1 + Math.floor(rnd() * 12);
      expect(Array.from(growSelection(sel, w, h, g))).toEqual(Array.from(stamp(sel, w, h, g)));
    }
  });
  it("matches the disc-offset result on larger fixed masks, non-square ones and selections on the borders", () => {
    let seed = 777;
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
    const cases: Array<[number, number, number, number]> = [
      [160, 120, 25, 0.004],
      [160, 120, 40, 0.002],
      [200, 37, 30, 0.01],
      [31, 150, 40, 0.01],
    ];
    for (const [w, h, g, density] of cases) {
      const sel = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i++) sel[i] = rnd() < density ? 1 : 0;
      // pixels on every border and corner
      for (const [x, y] of [[0, 0], [w - 1, 0], [0, h - 1], [w - 1, h - 1], [Math.floor(w / 2), 0], [Math.floor(w / 2), h - 1], [0, Math.floor(h / 2)], [w - 1, Math.floor(h / 2)]]) sel[y * w + x] = 1;
      expect(Array.from(growSelection(sel, w, h, g)), `${w}x${h} r${g}`).toEqual(Array.from(stamp(sel, w, h, g)));
    }
  });
  it("an empty selection stays empty, and a large grow on a large mask is fast", () => {
    expect(growSelection(new Uint8Array(25), 5, 5, 3).every((v) => v === 0)).toBe(true);
    const sel = new Uint8Array(1000 * 1000);
    for (let y = 300; y < 700; y++) for (let x = 300; x < 700; x++) sel[y * 1000 + x] = 1;
    const t0 = Date.now();
    growSelection(sel, 1000, 1000, 60);
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});

describe("backUpStill", () => {
  const mk = (n = "x.png") => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-ps-bk-"));
    return path.join(dir, n);
  };
  it("keeps the first backup when the still is unchanged, and never overwrites a differing one", () => {
    const f = mk();
    fs.writeFileSync(f, "one");
    const b1 = backUpStill(f);
    expect(b1).toBe(f.replace(/\.png$/, ".before_fill.png"));
    expect(backUpStill(f)).toBe(b1); // same bytes: no second copy
    fs.writeFileSync(f, "two"); // the still re-rendered at the same path
    const b2 = backUpStill(f);
    expect(b2).toBe(f.replace(/\.png$/, ".before_fill-2.png"));
    expect(fs.readFileSync(b1, "utf8")).toBe("one");
    expect(fs.readFileSync(b2, "utf8")).toBe("two");
    fs.writeFileSync(f, "three");
    expect(backUpStill(f)).toBe(f.replace(/\.png$/, ".before_fill-3.png"));
  });
  it("leaves a user's own x.before_fill.png alone", () => {
    const f = mk();
    fs.writeFileSync(f, "still");
    const own = f.replace(/\.png$/, ".before_fill.png");
    fs.writeFileSync(own, "users own file");
    const b = backUpStill(f);
    expect(b).not.toBe(own);
    expect(fs.readFileSync(own, "utf8")).toBe("users own file");
    expect(fs.readFileSync(b, "utf8")).toBe("still");
  });
});

// ---------- the measurement of a fill ----------

describe("the fill is measured on the returned still", () => {
  const W = 96;
  const H = 72;
  const OBJ = { x0: 36, y0: 26, x1: 60, y1: 46 };
  const HOLE = [[[32, 22], [64, 22], [64, 50], [32, 50]]];
  const noise = (x: number, y: number): number => {
    let h = (x * 374761393 + y * 668265263) | 0;
    h = (h ^ (h >>> 13)) * 1274126177;
    return (((h ^ (h >>> 16)) >>> 0) % 1000) / 1000;
  };
  /** A grainy wall with a slow gradient. */
  const wall = (x: number, y: number): number => 110 + x * 0.15 + (noise(x, y) - 0.5) * 20;
  const put = (png: PNG, x: number, y: number, v: number | [number, number, number]) => {
    const c = typeof v === "number" ? [v, v, v] : v;
    png.data.set([Math.max(0, Math.min(255, Math.round(c[0]))), Math.max(0, Math.min(255, Math.round(c[1]))), Math.max(0, Math.min(255, Math.round(c[2]))), 255], (y * W + x) * 4);
  };
  const inObj = (x: number, y: number) => x >= OBJ.x0 && x < OBJ.x1 && y >= OBJ.y0 && y < OBJ.y1;
  /** The plate with the object (a dark striped box) in it. */
  const withObject = (): PNG => {
    const p = new PNG({ width: W, height: H });
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) put(p, x, y, inObj(x, y) ? 40 + 40 * ((x >> 1) & 1) + 20 * ((y >> 2) & 1) : wall(x, y));
    return p;
  };
  const inHole = (x: number, y: number) => x >= 32 && x < 64 && y >= 22 && y < 50;
  const hole01 = (): Uint8Array => {
    const m = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (inHole(x, y)) m[y * W + x] = 1;
    return m;
  };
  /** The same plate with the hole filled by `fillAt(x, y)`. */
  const filled = (fillAt: (x: number, y: number) => number): PNG => {
    const p = withObject();
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (inHole(x, y)) put(p, x, y, fillAt(x, y));
    return p;
  };
  const verdicts = (before: PNG, after: PNG) => Object.fromEntries(fillChecks(measureFill(before, after, hole01())).map((c) => [c.check, c.verdict]));

  it("a seamless fill that continues the wall passes every check", () => {
    const before = withObject();
    const v = verdicts(before, filled(wall));
    expect(v).toEqual({ seam: "pass", colour: "pass", grain: "pass", texture: "pass", original_remains: "pass" });
    expect(fillPicture(measureFill(before, filled(wall), hole01())).verdict).toBe("pass");
  });

  it("a visible seam fails the seam check (and the colour check when the step is large)", () => {
    const before = withObject();
    const m = measureFill(before, filled((x, y) => wall(x, y) + 45), hole01());
    expect(m.seam_ratio).toBeGreaterThan(FILL_SEAM_FAIL_RATIO);
    const v = verdicts(before, filled((x, y) => wall(x, y) + 45));
    expect(v.seam).toBe("fail");
    expect(v.colour).toBe("fail");
    expect(v.grain).toBe("pass");
    expect(fillPicture(m).verdict).toBe("fail");
    // A step of 8 levels is under the seam's minimum: it is the colour check's business, not a seam.
    expect(verdicts(before, filled((x, y) => wall(x, y) + 8)).seam).toBe("pass");
  });

  it("a hole left as it was fails the original-remains check; a half-covered object warns or fails too", () => {
    const before = withObject();
    const untouched = measureFill(before, before, hole01());
    expect(untouched.changed_share).toBe(0);
    const checks = fillChecks(untouched);
    expect(checks.find((c) => c.check === "original_remains")).toMatchObject({ verdict: "fail" });
    expect(checks.find((c) => c.check === "original_remains")!.summary).toMatch(/still there/);
    // The fill keeps the object's own detail, only lifted: the structure is still there.
    const lifted = measureFill(before, filled((x, y) => (inObj(x, y) ? 70 + 40 * ((x >> 1) & 1) + 20 * ((y >> 2) & 1) : wall(x, y))), hole01());
    expect(lifted.original_correlation).toBeGreaterThan(0.85);
    expect(fillChecks(lifted).find((c) => c.check === "original_remains")!.verdict).toBe("fail");
  });

  it("a flat grey fill in a grainy plate fails the grain check", () => {
    const before = withObject();
    const grey = filled((x) => 110 + x * 0.15);
    const m = measureFill(before, grey, hole01());
    expect(m.grain_ratio).toBeLessThan(0.35);
    expect(verdicts(before, grey).grain).toBe("fail");
    // Busier than the plate fails the other way.
    const busy = filled((x, y) => 110 + x * 0.15 + (noise(x + 7, y + 3) - 0.5) * 120);
    expect(verdicts(before, busy).grain).toBe("fail");
  });

  it("a plate with no grain lists the grain check as not measurable, and a flat original skips the correlation", () => {
    const flat = new PNG({ width: W, height: H });
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) put(flat, x, y, inHole(x, y) ? 30 : 128);
    const after = new PNG({ width: W, height: H });
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) put(after, x, y, 128);
    const checks = fillChecks(measureFill(flat, after, hole01()));
    const grain = checks.find((c) => c.check === "grain")!;
    expect(grain).toMatchObject({ verdict: "not_verified", not_measurable: true });
    expect(checks.find((c) => c.check === "original_remains")).toMatchObject({ verdict: "pass" });
    expect(fillPicture(measureFill(flat, after, hole01())).verdict).toBe("pass");
  });

  it("a still that changed size is an error, not a pass", () => {
    expect(() => measureFill(withObject(), new PNG({ width: 10, height: 10 }), hole01())).toThrow(/changed size/);
  });

  it("writes a proof of before, after and the outline, small enough to attach", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-fillproof-"));
    try {
      const out = writeFillProof(withObject(), filled(wall), hole01(), path.join(dir, "p.png"));
      const png = PNG.sync.read(fs.readFileSync(out));
      expect(png.width).toBeLessThanOrEqual(1024);
      expect(png.width).toBeGreaterThan(png.height);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("through the tool (a fake Photoshop returns the fill)", () => {
    const tool = photoshopTools[0];
    const dirs: string[] = [];
    afterEach(() => {
      hook.run = null;
      for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
    });
    const run = async (render: (original: PNG) => PNG) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-psmeasure-"));
      dirs.push(dir);
      const file = path.join(dir, "still.png");
      fs.writeFileSync(file, PNG.sync.write(withObject()));
      const ps = fakePhotoshop({ render });
      hook.run = (cmd, args) => {
        if (cmd === "reg" || cmd === "mdfind") return { err: null, out: "found" };
        const all = args.join("\n");
        const win = /DoJavaScriptFile\('((?:[^']|'')*)'\)/.exec(all);
        const mac = /POSIX file ("(?:[^"\\]|\\.)*")/.exec(all);
        const jsx = win ? win[1].replace(/''/g, "'") : mac ? (JSON.parse(mac[1]) as string) : null;
        if (!jsx) return { err: new Error("unexpected"), out: "" };
        ps.run(jsx);
        return { err: null, out: "" };
      };
      const res = (await tool.handler(AePhotoshopFillSchema.parse({ file, polygons: HOLE, grow_px: 0, user_confirmed: true }), {} as any)) as any;
      return { res, file, dir };
    };
    const from = (fn: (x: number, y: number) => number) => (): PNG => filled(fn);

    it("a seamless fill passes: content_aware, the measurements first, an image part, nothing called generative", async () => {
      const { res, dir } = await run(from(wall));
      expect(res).toMatchObject({ ok: true, fill_kind: "content_aware" });
      expect(res.picture.verdict).toBe("pass");
      expect(res.picture.checks.map((c: any) => c.check)).toEqual(["seam", "colour", "grain", "texture", "original_remains"]);
      expect(Object.keys(res).slice(0, 4)).toEqual(["ok", "picture", "report_to_user", "undo"]);
      expect(res.report_to_user).toMatch(/Content-Aware Fill \(not Generative Fill\)/);
      expect(JSON.stringify(res).replace(/not Generative Fill|no generative fill/gi, "")).not.toMatch(/generative/i);
      expect(fs.existsSync(res.picture.proof_path)).toBe(true);
      expect(path.dirname(res.picture.proof_path)).toBe(dir);
      expect(takeImages(res)).toHaveLength(1);
    });

    it("a visible seam fails: ok false, picture_check_failed, the fill is kept and the original is at backup", async () => {
      const { res, file } = await run(from((x, y) => wall(x, y) + 45));
      expect(res).toMatchObject({ ok: false, code: "picture_check_failed", outcome: "applied", applied: true, fill_kind: "content_aware" });
      expect(res.picture.checks.find((c: any) => c.check === "seam").verdict).toBe("fail");
      expect(res.message).toMatch(/Content-Aware Fill/);
      expect(res.message).not.toMatch(/checkpoint/);
      expect(fs.existsSync(res.backup)).toBe(true);
      expect(PNG.sync.read(fs.readFileSync(res.backup)).data.equals(withObject().data)).toBe(true);
      expect(PNG.sync.read(fs.readFileSync(file)).data.equals(withObject().data)).toBe(false);
    });

    it("a fill that left the object in place fails the original-remains check", async () => {
      const { res } = await run((orig) => orig);
      expect(res.ok).toBe(false);
      expect(res.picture.checks.find((c: any) => c.check === "original_remains").verdict).toBe("fail");
    });
  });
});
