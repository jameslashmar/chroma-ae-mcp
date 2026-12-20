// A stand-in for panel/tools/corridorkey/chroma_key.py, run with process.execPath in the ck-run tests: the same command
// line (probe, selftest, key), the same JSON lines, no Python, no model, no GPU. Behaviour is set by environment variables:
//   FAKE_CK_FRAME_MS     time per frame of a key run (default 5)
//   FAKE_CK_START_MS     delay before a key run starts working (default 0)
//   FAKE_CK_PROBE_BAD    "1": probe answers ok:false (torch missing)
//   FAKE_CK_FAIL         an error code: a key run answers {ok:false, error:CODE} after its first frame (exit 1)
//   FAKE_CK_CRASH        "1": a key run prints a line to stderr and dies (exit 3) halfway, with no answer
//   FAKE_CK_OOM          "1": the same as FAKE_CK_FAIL=out_of_memory
//   FAKE_CK_NOISE        "1": prints a line that is not JSON to stdout before the events
//   FAKE_CK_LOG          a line written to stderr at start
//   FAKE_CK_SELFTEST_IOU the IoU selftest reports (default 0.97)
// A key run writes `<output>/env.json` with the variables the tests look at (the card pin, offline, PATH...).
// Usage: node fake-ck-helper.mjs probe|selftest|key --ck DIR [--input DIR --output DIR --format exr|png16 ...]
import * as fs from "node:fs";
import * as path from "node:path";

const [, , cmd, ...rest] = process.argv;
const opt = {};
for (let i = 0; i < rest.length; i++) {
  const a = rest[i];
  if (!a.startsWith("--")) continue;
  const key = a.slice(2);
  const next = rest[i + 1];
  if (next === undefined || next.startsWith("--")) opt[key] = true;
  else {
    opt[key] = next;
    i++;
  }
}
const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const log = (m) => process.stderr.write(`fake ck helper: ${m}\n`);
// stdout is a pipe: let it drain before the process ends, or the last line can be lost on Windows
const quit = (code) => new Promise(() => process.stdout.write("", () => process.exit(code)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A 1x1 white, fully transparent RGBA PNG.
const PNG_1x1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==", "base64");

if (process.env.FAKE_CK_LOG) log(process.env.FAKE_CK_LOG);
const envSeen = () => ({
  cuda_visible_devices: process.env.CUDA_VISIBLE_DEVICES ?? null,
  cuda_device_order: process.env.CUDA_DEVICE_ORDER ?? null,
  hf_hub_offline: process.env.HF_HUB_OFFLINE ?? null,
  transformers_offline: process.env.TRANSFORMERS_OFFLINE ?? null,
  hf_home: process.env.HF_HOME ?? null,
  torch_home: process.env.TORCH_HOME ?? null,
  cuda_cache_path: process.env.CUDA_CACHE_PATH ?? null,
  pythonnousersite: process.env.PYTHONNOUSERSITE ?? null,
  path: process.env.PATH ?? process.env.Path ?? null,
  temp: process.env.TEMP ?? process.env.TMPDIR ?? null,
  has_secret: process.env.CK_TEST_SECRET !== undefined,
  cwd: process.cwd(),
  argv: process.argv.slice(2),
});

async function main() {
  if (cmd === "probe") {
    if (process.env.FAKE_CK_PROBE_BAD === "1") {
      send({ ok: false, error: "import_failed", message: "torch could not be imported: No module named 'torch'" });
      await quit(1);
    }
    send({ ok: true, helper: 1, python: "3.12.0", torch: "fake", cuda_available: true, device: "Fake GPU", free_mb: 20000, total_mb: 24000, weights_ok: true, code_present: true, env: envSeen() });
    return;
  }
  if (cmd === "selftest") {
    send({ event: "phase", phase: "prepare" });
    send({ event: "phase", phase: "load" });
    await sleep(Number(process.env.FAKE_CK_FRAME_MS ?? 5));
    if (process.env.FAKE_CK_FAIL) {
      send({ ok: false, error: process.env.FAKE_CK_FAIL, message: `fake failure ${process.env.FAKE_CK_FAIL}` });
      await quit(1);
    }
    send({ ok: true, iou: Number(process.env.FAKE_CK_SELFTEST_IOU ?? 0.97), outside_alpha: 0.001, seconds: 1.5, vram_peak_gb: 9.5, device: "Fake GPU", env: envSeen() });
    return;
  }
  if (cmd !== "key") {
    send({ ok: false, error: "bad_input", message: `unknown command ${cmd}` });
    await quit(1);
  }
  const input = String(opt.input);
  const output = String(opt.output);
  const fmt = String(opt.format);
  const outputs = String(opt.outputs ?? "cutout,matte").split(",");
  const name = String(opt.name ?? path.basename(path.dirname(input)) ?? "clip");
  const frameMs = Number(process.env.FAKE_CK_FRAME_MS ?? 5);
  if (process.env.FAKE_CK_NOISE === "1") process.stdout.write("this line is not json\n");
  let n = 0;
  try {
    n = fs.readdirSync(input).filter((f) => /\.(exr|png|jpe?g)$/i.test(f)).length;
  } catch {
    send({ ok: false, error: "bad_input", message: `The frames folder does not exist: ${input}` });
    await quit(1);
  }
  if (n === 0) {
    send({ ok: false, error: "bad_input", message: "The frames folder holds no frames." });
    await quit(1);
  }
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(path.join(output, "env.json"), JSON.stringify(envSeen()));
  // what the real helper keeps in --temp while it runs
  if (opt.temp) {
    fs.mkdirSync(path.join(String(opt.temp), "up"), { recursive: true });
    fs.writeFileSync(path.join(String(opt.temp), "up", "baton.f16"), "x");
  }
  send({ event: "phase", phase: "prepare" });
  await sleep(Number(process.env.FAKE_CK_START_MS ?? 0));
  send({ event: "phase", phase: "load" });
  send({ event: "phase", phase: "prepass" });
  send({ event: "phase", phase: "windows" });
  send({ event: "progress", phase: "windows", done: 1, total: 1 });
  const fail = process.env.FAKE_CK_OOM === "1" ? "out_of_memory" : process.env.FAKE_CK_FAIL;
  const extOf = (kind) => (kind === "cutout" && fmt === "exr" ? "exr" : "png");
  for (let i = 0; i < n; i++) {
    await sleep(frameMs);
    for (const kind of outputs) {
      const dir = path.join(output, kind);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${name}_${kind}_${String(i).padStart(5, "0")}.${extOf(kind)}`), kind === "cutout" && fmt === "exr" ? Buffer.from("EXR") : PNG_1x1);
    }
    send({ event: "phase", phase: "write" });
    send({ event: "progress", phase: "write", done: i + 1, total: n });
    if (process.env.FAKE_CK_CRASH === "1" && i === Math.floor(n / 2)) {
      log("crashing on purpose");
      await quit(3);
    }
    if (fail && i === 0) {
      send({
        ok: false,
        error: fail,
        message: fail === "out_of_memory" ? "The graphics card ran out of memory. Use a smaller picture (lower the resolution), close other programs that use the card, or use a card with more memory." : `fake failure ${fail}`,
      });
      await quit(1);
    }
  }
  send({ event: "phase", phase: "finish" });
  let reviewPath = null;
  let statsPath = null;
  if (opt.review) {
    fs.mkdirSync(path.dirname(String(opt.review)), { recursive: true });
    fs.writeFileSync(String(opt.review), PNG_1x1);
    reviewPath = String(opt.review);
  }
  if (opt.stats) {
    fs.mkdirSync(path.dirname(String(opt.stats)), { recursive: true });
    fs.writeFileSync(String(opt.stats), JSON.stringify({ schema: 1, frames: n, coverage: Array(n).fill(0.2), semi: Array(n).fill(0.01), delta: Array(n).fill(0.002), profile: { chunk: 80, stride: 40, low_vram: false } }));
    statsPath = String(opt.stats);
  }
  const outs = {};
  for (const kind of outputs) outs[kind] = { dir: path.join(output, kind), first: 0, count: n, ext: extOf(kind), pattern: `${name}_${kind}_%05d.${extOf(kind)}` };
  send({ ok: true, name, format: fmt, frames: n, width: 1, height: 1, outputs: outs, chunk: 80, stride: 40, low_vram: false, budget_gb: 20, estimate_gb: 10, vram_peak_gb: 11.5, load_seconds: 0.1, seconds: 1, review_path: reviewPath, stats_path: statsPath, device: "Fake GPU", notes: [] });
}

main().then(
  () => quit(0),
  (e) => {
    log(String(e?.stack ?? e));
    quit(2);
  }
);
