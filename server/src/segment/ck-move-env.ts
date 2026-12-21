/**
 * server/src/segment/ck-move-env.ts
 *
 * CorridorKey's part of moving the AI models folder (move.ts). A venv cannot be moved: its pyvenv.cfg and launchers
 * hold absolute paths. So after the folder is in its new place the venv is built again, offline, from the moved uv
 * cache (the same hash-pinned lock the install used, with the same index options, so uv finds the same cache entries),
 * and uv hard-links its files from the cache as the install did. The weights, code and utils3d are plain files and move
 * with the folder; after a copy to another volume every model file is hashed against state.json.
 *
 * MoveEnv is move.ts's interface for this (DESIGN section 2); it is declared here too, structurally identical, until
 * that file exports it for everyone.
 */

import * as nodePath from "node:path";
import { ckLayout, locateCkScript, CK_LOCKS, type CkLockSpec } from "./ck-manifest.js";
import { ckRunEnv, readCkState } from "./ck-install.js";
import {
  hashFile,
  lastJson,
  pathApi,
  removeTree,
  rootLayout,
  runProgram,
  sha256OfFile,
  uvEnv,
  withDeps,
  type CancelSignal,
  type InstallDeps,
} from "./install.js";
import { PYTHON_VERSION } from "./manifest.js";

import type { MoveEnv } from "./move.js";

interface CkMovePlan {
  kind: "lock" | "freeze";
  lock: CkLockSpec;
  /** The lock's absolute path (kind "lock"), or the exact name==version list from the old venv (kind "freeze"). */
  lockPath?: string;
  freeze?: string;
  gpuUuid: string | null;
}

export function ckMoveEnv(o: { lockDir?: string; helper?: string | null; deps?: Partial<InstallDeps> } = {}): MoveEnv {
  const deps = (): InstallDeps => withDeps(o.deps);
  const script = (): string | null => (o.helper !== undefined ? o.helper : locateCkScript());
  const ckAt = (root: string) => ckLayout(root, deps().platform, script());

  const indexArgs = (lock: CkLockSpec): string[] => ["--index-url", lock.index_url, ...lock.extra_index_urls.flatMap((u) => ["--extra-index-url", u]), "--index-strategy", lock.index_strategy];
  const tail = (r: { stderr: string[]; stdout: string[] }): string => r.stderr.concat(r.stdout).slice(-5).join(" | ").slice(0, 600);

  return {
    name: "CorridorKey",
    venv: ["ck", "venv"],
    present: (root) => deps().fs.existsSync(ckAt(root).venvPython),

    async prepare(root) {
      const d = deps();
      const state = await readCkState(root, d.platform, d.fs);
      if (!state || state.status !== "complete" || !state.lock) {
        return { ok: false, code: "ck_unfinished", message: "CorridorKey's install is not finished, so its environment cannot be rebuilt in the new place. Remove CorridorKey (or finish its install) and try the move again. Nothing was moved." };
      }
      const lock = Object.values(CK_LOCKS).find((l) => l.file === state.lock?.file);
      if (!lock) return { ok: false, code: "ck_not_rebuildable", message: `CorridorKey was installed from a lock (${state.lock.file}) this version does not know, so its environment cannot be rebuilt offline. Remove CorridorKey and install it again. Nothing was moved.` };
      const gpuUuid = state.gpu?.uuid ?? null;
      const lockDir = o.lockDir ?? (script() ? nodePath.dirname(script() as string) : null);
      if (lockDir) {
        const lockPath = nodePath.join(lockDir, lock.file);
        if (d.fs.existsSync(lockPath) && (await sha256OfFile(lockPath, d.fs)) === state.lock.sha256) return { ok: true, plan: { kind: "lock", lock, lockPath, gpuUuid } satisfies CkMovePlan };
      }
      // The lock in this extension is not the one the install used: the old venv's own exact versions, while it still works.
      const layout = rootLayout(root, d.platform);
      const py = ckAt(root).venvPython;
      try {
        const r = await runProgram(d, layout.uvExe, ["pip", "freeze", "--python", py], { env: { ...uvEnv(d, layout), UV_OFFLINE: "1" }, timeoutMs: 60_000 });
        const lines = r.stdout.map((l) => l.trim()).filter((l) => /^[A-Za-z0-9_.-]+==\S+/.test(l));
        if (r.code === 0 && lines.length > 0) return { ok: true, plan: { kind: "freeze", lock, freeze: lines.join("\n") + "\n", gpuUuid } satisfies CkMovePlan };
      } catch {
        // fall through to the refusal
      }
      return { ok: false, code: "ck_not_rebuildable", message: "CorridorKey's environment cannot be rebuilt offline (its lock file changed and its packages could not be listed). Remove CorridorKey and install it again. Nothing was moved." };
    },

    async rebuild(target, rawPlan, ctx) {
      const d = deps();
      const plan = rawPlan as CkMovePlan;
      const p = pathApi(d.platform);
      const layout = rootLayout(target, d.platform);
      const ck = ckAt(target);
      const venvMove = `${ck.venv}.move`;
      const movePython = d.platform === "win32" ? p.join(venvMove, "Scripts", "python.exe") : p.join(venvMove, "bin", "python");
      const env = { ...uvEnv(d, layout), UV_OFFLINE: "1" };
      const run = async (args: string[], what: string): Promise<void> => {
        ctx.log(`$ uv ${args.join(" ")}\n`);
        const r = await runProgram(d, layout.uvExe, args, { env, cwd: target, timeoutMs: 30 * 60_000, cancel: ctx.cancel, onLine: (l) => ctx.log(`  ${l}\n`) });
        if (r.cancelled || ctx.cancel.cancelled) throw new Error("Cancelled while rebuilding CorridorKey's environment");
        if (r.timedOut) throw new Error(`${what} took too long and was stopped`);
        if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${tail(r)}`);
      };
      await d.fs.mkdir(layout.tmp);
      if (await d.fs.lstat(venvMove).then(() => true, () => false)) {
        await removeTree(venvMove, target, d);
      }
      await run(["venv", venvMove, "--python", PYTHON_VERSION, "--no-project", "--offline"], "uv venv");
      if (plan.kind === "lock") {
        await run(["pip", "install", "--offline", "--python", movePython, "--require-hashes", "--no-build", "--strict", "-r", plan.lockPath as string, ...indexArgs(plan.lock)], "uv pip install");
      } else {
        const file = p.join(layout.tmp, "ck-freeze.txt");
        await d.fs.writeFile(file, plan.freeze as string);
        await run(["pip", "install", "--offline", "--python", movePython, "--no-deps", "-r", file, ...indexArgs(plan.lock)], "uv pip install");
      }
    },

    async verify(target, v) {
      const d = deps();
      const s = script();
      const state = await readCkState(target, d.platform, d.fs);
      const ck = ckAt(target);
      if (!s || !d.fs.existsSync(s)) return { ok: false, message: "The CorridorKey helper (chroma_key.py) is not in this install of the extension, so the moved environment could not be checked." };
      if (!state) return { ok: false, message: `CorridorKey's state file is missing at ${ck.state}.` };
      const layout = rootLayout(target, d.platform);
      await d.fs.mkdir(layout.tmp);
      const r = await runProgram(d, ck.venvPython, ["-I", "-u", s, "probe", "--ck", ck.dir], { env: ckRunEnv(d, layout, ck, state.gpu?.uuid ?? null), cwd: target, timeoutMs: 120_000, cancel: v.cancel });
      if (r.cancelled || v.cancel.cancelled) return { ok: false, message: "Cancelled while checking CorridorKey." };
      const answer = lastJson(r.stdout);
      if (!answer || answer.ok !== true) return { ok: false, message: `CorridorKey's environment does not start in the new folder: ${answer ? `${String(answer.error ?? "")} ${String(answer.message ?? "")}`.trim() : tail(r) || "no answer"}` };
      if (answer.weights_ok === false) return { ok: false, message: "CorridorKey's helper reports model files missing or the wrong size in the new folder." };
      if (v.copied) {
        for (const f of state.files) {
          if (v.cancel.cancelled) return { ok: false, message: "Cancelled while checking CorridorKey's model files." };
          const file = pathApi(d.platform).join(ck.models, ...f.path.split("/"));
          let got: string;
          try {
            const size = (await d.fs.stat(file)).size;
            if (size !== f.bytes) return { ok: false, message: `${f.path} is ${size} bytes in the new folder, expected ${f.bytes}.` };
            got = await hashFile(file, d.fs, "sha256", size);
          } catch {
            return { ok: false, message: `${f.path} is missing in the new folder.` };
          }
          if (got !== f.sha256) return { ok: false, message: `${f.path} does not match its sha256 after the copy.` };
        }
      }
      return { ok: true, message: `CorridorKey starts in ${target}${v.copied ? " and its model files match their hashes" : ""}.` };
    },
  };
}
