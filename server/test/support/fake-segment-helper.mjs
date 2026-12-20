// A stand-in for panel/tools/segment/chroma_segment.py `serve`, run with process.execPath in the worker tests: the
// same JSON-lines protocol, no Python and no model. Behaviour is set by environment variables:
//   FAKE_SEG_FRAME_MS     time per frame of a segment job (default 5); a request's own frame_ms overrides it
//   FAKE_SEG_PING_MS      delay before answering a ping (default 0)
//   FAKE_SEG_RESTART_PING_MS  the same, only for a helper started after FAKE_SEG_CRASH_FILE ran out (a restart)
//   FAKE_SEG_PROBE_BAD    "1": the ping answers ok:false (torch missing)
//   FAKE_SEG_CRASH_FILE   a counter file: while it holds a number > 0, the next segment request decrements it and
//                         the process dies (exit code 3) halfway through the job
//   FAKE_SEG_LOG          a line written to stderr at start
//   FAKE_SEG_DIE_AT_START "1": writes a line to stderr and exits with code 103 before reading anything (a venv whose
//                         base Python was moved)
// Like the real helper, its probe is worked out once, at start: `large` is there when HF_HUB_CACHE (else
// HF_HOME/hub) holds models--facebook--sam2.1-hiera-large. It also reports HF_HUB_CACHE and an inherited
// HUGGINGFACE_HUB_CACHE, for the environment tests.
// Usage: node fake-segment-helper.mjs serve [--idle SECONDS]
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";

const args = process.argv.slice(2);
const idleAt = args.indexOf("--idle");
const idleS = idleAt >= 0 ? Number(args[idleAt + 1]) : 600;
const frameMs = Number(process.env.FAKE_SEG_FRAME_MS ?? 5);
const crashedBefore = !!process.env.FAKE_SEG_CRASH_FILE && fs.existsSync(process.env.FAKE_SEG_CRASH_FILE) && Number(fs.readFileSync(process.env.FAKE_SEG_CRASH_FILE, "utf8")) <= 0;
const pingMs = Number((crashedBefore && process.env.FAKE_SEG_RESTART_PING_MS) || process.env.FAKE_SEG_PING_MS || 0);
const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const log = (m) => process.stderr.write(`fake helper: ${m}\n`);
// A 1x1 white, fully transparent RGBA PNG.
const PNG_1x1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==", "base64");

if (process.env.FAKE_SEG_DIE_AT_START === "1") {
  process.stderr.write("No Python at 'C:\\old\\python.exe'\n", () => process.exit(103));
} else main();

function main() {
  if (process.env.FAKE_SEG_LOG) log(process.env.FAKE_SEG_LOG);
  log(`pid ${process.pid} idle ${idleS}`);

  const jobs = [];
  let running = null;
  let last = Date.now();
  let stopping = false;

  const hubCache = process.env.HF_HUB_CACHE ?? path.join(process.env.HF_HOME ?? ".", "hub");
  const models = { tiny: true, small: false, "base-plus": false, large: fs.existsSync(path.join(hubCache, "models--facebook--sam2.1-hiera-large")) };

  function probe() {
    if (process.env.FAKE_SEG_PROBE_BAD === "1") return { ok: false, error: "import_failed", message: "torch could not be imported: No module named 'torch'" };
    return { ok: true, helper: 1, python: "3.12.0", torch: "fake", transformers: "5.25.0", device: "cpu", gpu: null, vram_gb: null, bf16: false, default_model: "large", models, hf_home: process.env.HF_HOME ?? null, hf_hub_cache: process.env.HF_HUB_CACHE ?? null, inherited_hub_cache: process.env.HUGGINGFACE_HUB_CACHE ?? null, cuda_visible_devices: process.env.CUDA_VISIBLE_DEVICES ?? null, cuda_device_order: process.env.CUDA_DEVICE_ORDER ?? null };
  }

  function crashNow() {
    const f = process.env.FAKE_SEG_CRASH_FILE;
    if (!f || !fs.existsSync(f)) return false;
    const left = Number(fs.readFileSync(f, "utf8")) || 0;
    if (left <= 0) return false;
    fs.writeFileSync(f, String(left - 1));
    return true;
  }

  async function runJob(job) {
    const req = job.req;
    const n = Number(req.frames ?? 10);
    const objects = Array.isArray(req.objects) ? req.objects : [];
    const crash = crashNow();
    // Like the real helper, a job that starts says so at once (its load phase), before its first frame.
    send({ id: job.id, event: "progress", phase: "load", done: 0, total: n });
    for (let i = 0; i < n; i++) {
      if (job.cancelled) return { id: job.id, ok: false, error: "cancelled", message: "cancelled" };
      if (crash && i === Math.floor(n / 2)) {
        log("crashing on purpose");
        process.exit(3);
      }
      await new Promise((r) => setTimeout(r, Number(req.frame_ms ?? frameMs)));
      for (const out of req.outputs ?? []) {
        for (const o of objects) {
          const dir = String(out.dir).replace("{obj}", o.name).replace("{id}", String(o.id));
          const base = String(out.base ?? "{obj}").replace("{obj}", o.name).replace("{id}", String(o.id));
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, `${base}_${String(i).padStart(5, "0")}.png`), PNG_1x1);
        }
      }
      send({ id: job.id, event: "progress", phase: "forward", done: i + 1, total: n });
    }
    return {
      id: job.id,
      ok: true,
      frames: n,
      objects: objects.map((o) => ({ id: o.id, name: o.name, first: 0, last: n - 1, frames: n, area_max: 100, flag_counts: { gap: 0, jump: 0, pop_spike: 0, faint: 0, edge_of_frame: 0 }, flagged: [], stretches: [] })),
      timing: { load_s: 0, s_per_frame: frameMs / 1000, model_reused: true },
      stats_path: req.stats_path ?? null,
      review_path: null,
    };
  }

  async function pump() {
    if (running || !jobs.length) return;
    running = jobs.shift();
    const res = await runJob(running);
    send(res);
    running = null;
    last = Date.now();
    if (stopping) finish(stopping);
    else void pump();
  }

  function finish(reason) {
    send({ event: "exit", reason });
    process.exit(0);
  }

  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", async (line) => {
    last = Date.now();
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      send({ ok: false, error: "bad_request", message: "not JSON" });
      return;
    }
    if (req.cmd === "ping") {
      if (pingMs) await new Promise((r) => setTimeout(r, pingMs));
      send({ ...probe(), id: req.id, busy: running ? running.id : null, queued: jobs.length });
    } else if (req.cmd === "segment") {
      jobs.push({ id: req.id, req, cancelled: false });
      send({ id: req.id, event: "queued", position: jobs.length - 1 + (running ? 1 : 0) });
      void pump();
    } else if (req.cmd === "cancel") {
      if (running && running.id === req.target) {
        running.cancelled = true;
        send({ id: req.id, ok: true, target: req.target, state: "running" });
      } else {
        const k = jobs.findIndex((j) => j.id === req.target);
        if (k >= 0) {
          jobs.splice(k, 1);
          send({ id: req.target, ok: false, error: "cancelled", message: "cancelled before it started" });
          send({ id: req.id, ok: true, target: req.target, state: "queued" });
        } else send({ id: req.id, ok: false, error: "unknown_job", message: "no such job" });
      }
    } else if (req.cmd === "quit") {
      if (running) {
        running.cancelled = true;
        stopping = "quit";
      } else finish("quit");
    } else send({ id: req.id, ok: false, error: "unknown_cmd", message: "?" });
  });
  rl.on("close", () => {
    if (running) {
      running.cancelled = true;
      stopping = "eof";
    } else finish("eof");
  });
  setInterval(() => {
    if (!running && !jobs.length && Date.now() - last >= idleS * 1000) finish("idle");
  }, 50);
}
