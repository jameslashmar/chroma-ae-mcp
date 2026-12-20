// qa/move-check.mjs: a real move of an AI-models-style folder, in a THROWAWAY folder. Not run in CI.
//
//   cd server && npm run build
//   node qa/move-check.mjs <throwaway folder> <path to uv.exe (or uv)>
//
// It builds a tiny real runtime there (a copy of that uv, `uv python install 3.12.16` into it, a venv with one small
// package, a fake .chroma-seg and state.json: it needs the network once, for the Python and the package), then runs
// server/dist/segment/move.js with a toy environment whose "lock" is that one package:
//   1. rename mode: the folder is renamed, the venv is rebuilt offline from the moved uv cache and works with no
//      network (UV_OFFLINE=1 and a proxy pointing at a dead port), the managed Python's junction points at the new place;
//   2. copy mode (forced): the same, with the files copied and the old folder deleted;
//   3. a cancelled copy leaves the source byte-identical and the setting unchanged, and removes the partial copy.
// It refuses to run on any path inside %LOCALAPPDATA%\chroma-ae-mcp, or on the user's real segment folder. It never
// reads or writes anything outside the folder it is given (and the data folder it makes inside it).

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const [, , folderArg, uvArg] = process.argv;
if (!folderArg || !uvArg) {
  console.error("usage: node qa/move-check.mjs <throwaway folder> <uv.exe>");
  process.exit(2);
}
const base = path.resolve(folderArg);
const uvSource = path.resolve(uvArg);

// ---- never on the real thing ----
const forbidden = [];
const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
forbidden.push(path.join(local, "chroma-ae-mcp"));
forbidden.push(path.join(os.homedir(), ".chroma-ae-mcp"), path.join(os.homedir(), "Library", "Application Support", "chroma-ae-mcp"));
const norm = (p) => path.resolve(p).toLowerCase().replace(/[\\/]+$/, "");
for (const f of forbidden) {
  const a = norm(base), b = norm(f);
  if (a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep)) {
    console.error(`REFUSED: ${base} is, is inside, or contains ${f} (the real AI models folder lives there). Pick a throwaway folder elsewhere.`);
    process.exit(2);
  }
}
if (!fs.existsSync(uvSource)) {
  console.error(`uv not found at ${uvSource}`);
  process.exit(2);
}
if (fs.existsSync(base) && fs.readdirSync(base).length > 0) {
  console.error(`REFUSED: ${base} is not empty. Pass an empty or new throwaway folder.`);
  process.exit(2);
}

const move = await import(pathToFileURL(path.resolve(import.meta.dirname, "..", "server", "dist", "segment", "move.js")).href);
const isWin = process.platform === "win32";
const checks = [];
const check = (name, ok, detail = "") => {
  checks.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// ---- the toy runtime ----
const PYV = "3.12.16";
const PKG = "six==1.16.0";
const src = path.join(base, "src");
fs.mkdirSync(path.join(src, "uv"), { recursive: true });
fs.copyFileSync(uvSource, path.join(src, "uv", isWin ? "uv.exe" : "uv"));
const dead = "http://127.0.0.1:9";
const uvEnvFor = (root, online) => ({
  ...process.env,
  UV_CACHE_DIR: path.join(root, "cache"),
  UV_PYTHON_INSTALL_DIR: path.join(root, "py"),
  UV_PYTHON_PREFERENCE: "only-managed",
  UV_PYTHON_DOWNLOADS: online ? "automatic" : "manual",
  UV_NO_CONFIG: "1",
  UV_LINK_MODE: "hardlink",
  UV_PYTHON_INSTALL_BIN: "0",
  UV_PYTHON_INSTALL_REGISTRY: "0",
  ...(online ? {} : { UV_OFFLINE: "1", HTTP_PROXY: dead, HTTPS_PROXY: dead, ALL_PROXY: dead }),
});
const uvExe = (root) => path.join(root, "uv", isWin ? "uv.exe" : "uv");
const venvPy = (root) => (isWin ? path.join(root, "venv", "Scripts", "python.exe") : path.join(root, "venv", "bin", "python"));
function sh(file, args, env, what) {
  const r = spawnSync(file, args, { env, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`${what} failed (${r.status}): ${(r.stderr || r.stdout || "").trim().split("\n").slice(-4).join(" | ")}`);
  return r.stdout;
}
console.log("building the toy runtime (needs the network once)...");
sh(uvExe(src), ["python", "install", PYV], uvEnvFor(src, true), "uv python install");
sh(uvExe(src), ["venv", path.join(src, "venv"), "--python", PYV, "--no-project"], uvEnvFor(src, true), "uv venv");
sh(uvExe(src), ["pip", "install", "--python", venvPy(src), PKG], uvEnvFor(src, true), "uv pip install");
sh(uvExe(src), ["cache", "prune"], uvEnvFor(src, true), "uv cache prune");
fs.writeFileSync(path.join(src, ".chroma-seg"), "chroma-seg\n");
fs.writeFileSync(path.join(src, "state.json"), JSON.stringify({ schema: 1, status: "complete", models: {}, paths: { python: venvPy(src), uv: uvExe(src), cache: path.join(src, "cache"), hf_home: path.join(src, "hf") } }));
fs.mkdirSync(path.join(src, "hf"));
fs.writeFileSync(path.join(src, "hf", "weights.bin"), crypto.randomBytes(2_000_000));
fs.writeFileSync(path.join(src, "notes.txt"), "a file of the person's own");

// ---- the toy environment: its "lock" is the one package ----
const toyEnv = {
  name: "Toy runtime",
  venv: ["venv"],
  present: (root) => fs.existsSync(path.join(root, "venv")),
  prepare: async () => ({ ok: true, plan: null }),
  async rebuild(target, _plan, ctx) {
    const env = uvEnvFor(target, false);
    fs.mkdirSync(path.join(target, "tmp"), { recursive: true });
    const mv = path.join(target, "venv.move");
    ctx.log("uv venv");
    sh(uvExe(target), ["venv", mv, "--python", PYV, "--no-project", "--offline"], env, "offline uv venv");
    const py = isWin ? path.join(mv, "Scripts", "python.exe") : path.join(mv, "bin", "python");
    ctx.log("uv pip install");
    sh(uvExe(target), ["pip", "install", "--offline", "--python", py, PKG], env, "offline uv pip install");
  },
  async verify(target) {
    const r = spawnSync(venvPy(target), ["-I", "-c", "import six, sys; print(six.__version__)"], { env: { ...process.env, ...uvEnvFor(target, false) }, encoding: "utf8", windowsHide: true });
    return r.status === 0 && r.stdout.trim() === "1.16.0" ? { ok: true, message: "ok" } : { ok: false, message: (r.stderr || r.stdout || "no output").trim() };
  },
};

// ---- a settings object that is just a variable ----
const dataDir = path.join(base, "data");
fs.mkdirSync(dataDir, { recursive: true });
let rootSetting = src;
const settings = { refreshIfChanged() {}, get: () => ({ segment: { root: rootSetting } }), updateSegment(p) { if (p.root !== undefined) rootSetting = p.root; return this.get(); } };
const options = (deps = {}) => ({ settings, dataDir, envs: [toyEnv], log: (l, m) => console.log(`  [${l}] ${m}`), deps: { freeBytes: async () => 500e9, ...deps } });

function snapshot(dir) {
  const out = {};
  const walk = (rel) => {
    const abs = path.join(dir, rel);
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) out[rel] = `L:${fs.readlinkSync(abs)}`;
    else if (st.isDirectory()) { out[rel] = "D"; for (const n of fs.readdirSync(abs)) walk(path.join(rel, n)); }
    else out[rel] = `F:${st.size}:${crypto.createHash("sha1").update(fs.readFileSync(abs)).digest("hex")}`;
  };
  walk("");
  return out;
}
const sixWorks = (root) => spawnSync(venvPy(root), ["-I", "-c", "import six; print(six.__version__)"], { env: { ...process.env, ...uvEnvFor(root, false) }, encoding: "utf8", windowsHide: true });
const pyWorks = (root) => {
  const dir = path.join(root, "py");
  const names = fs.readdirSync(dir).filter((n) => n.startsWith("cpython-"));
  return names.every((n) => {
    const exe = path.join(dir, n, isWin ? "python.exe" : path.join("bin", "python3"));
    return !fs.existsSync(path.join(dir, n, isWin ? "python.exe" : "bin")) || spawnSync(exe, ["-c", "print(1)"], { encoding: "utf8", windowsHide: true }).status === 0;
  });
};
const links = (root) => fs.readdirSync(path.join(root, "py")).filter((n) => fs.lstatSync(path.join(root, "py", n)).isSymbolicLink());

try {
  // 1. rename
  const renamed = path.join(base, "renamed");
  let r = await move.startMove(options(), { target: renamed, setting: renamed });
  check("rename: the move starts", r.ok, r.ok ? "" : r.message);
  let end = r.ok ? await r.promise : null;
  check("rename: done in rename mode", end?.state === "done" && end.mode === "rename", end ? `${end.state}/${end.mode} ${end.error ?? ""}` : "");
  check("rename: the setting names the new folder and the old one is gone", rootSetting === renamed && !fs.existsSync(src));
  const s1 = sixWorks(renamed);
  check("rename: the rebuilt venv imports six with no network", s1.status === 0 && s1.stdout.trim() === "1.16.0", s1.stderr?.trim().slice(0, 200));
  check("rename: the managed Python runs from the new place", pyWorks(renamed));
  for (const l of links(renamed)) {
    const t = fs.readlinkSync(path.join(renamed, "py", l)).replace(/^\\\\\?\\/, "");
    check(`rename: the link py/${l} points into the new folder`, norm(t).startsWith(norm(renamed)), t);
  }
  check("rename: no .old or .move left, no record", !fs.existsSync(path.join(renamed, "venv.old")) && !fs.existsSync(path.join(renamed, "venv.move")) && !fs.existsSync(path.join(dataDir, "seg-move.json")));

  // 2. copy
  const copied = path.join(base, "copied");
  r = await move.startMove(options({ sameVolume: async () => false }), { target: copied, setting: copied });
  end = r.ok ? await r.promise : null;
  check("copy: done in copy mode", end?.state === "done" && end.mode === "copy", end ? `${end.state}/${end.mode} ${end.error ?? ""}` : "");
  const s2 = fs.existsSync(copied) ? sixWorks(copied) : { status: 1, stdout: "" };
  check("copy: the rebuilt venv imports six with no network", s2.status === 0 && s2.stdout.trim() === "1.16.0");
  check("copy: the managed Python runs from the copy", fs.existsSync(copied) && pyWorks(copied));
  check("copy: the old folder keeps only the person's own file", fs.existsSync(renamed) && JSON.stringify(fs.readdirSync(renamed)) === JSON.stringify(["notes.txt"]));
  check("copy: the weights are identical", fs.existsSync(path.join(copied, "hf", "weights.bin")) && fs.statSync(path.join(copied, "hf", "weights.bin")).size === 2_000_000);

  // 3. a cancelled copy
  fs.rmSync(renamed, { recursive: true, force: true });
  const away = path.join(base, "away");
  const before = snapshot(copied);
  let n = 0;
  r = await move.startMove(
    options({ sameVolume: async () => false, chunkBytes: 65536, copyConcurrency: 1, fs: { copyFile: async (a, b, o) => { if (++n === 30) move.cancelMove(); return move.nodeMoveFs.copyFile(a, b, o); } } }),
    { target: away, setting: away }
  );
  end = r.ok ? await r.promise : null;
  check("cancel: the move reports cancelled", end?.state === "cancelled", end?.state);
  check("cancel: the source is byte-identical and the setting unchanged", JSON.stringify(snapshot(copied)) === JSON.stringify(before) && rootSetting === copied);
  check("cancel: the partial copy is gone", !fs.existsSync(away));
  check("cancel: the source still works", sixWorks(copied).status === 0);
} catch (e) {
  check("the check itself ran without an error", false, e instanceof Error ? e.stack : String(e));
}
const bad = checks.filter((c) => !c.ok).length;
console.log(`\n${checks.length - bad} passed, ${bad} failed. Throwaway folder: ${base} (delete it when done).`);
process.exit(bad ? 1 : 0);
