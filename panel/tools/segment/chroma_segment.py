"""chroma_segment.py: the segmentation helper of chroma-ae-mcp (ae_segment).

SAM 2.1 video segmentation through Hugging Face transformers (Sam2VideoModel), run on this machine (the GPU when
there is one). The MCP server (server/src/segment/worker.ts) starts it as a resident worker and talks JSON lines to it.

    python -I chroma_segment.py probe                               one JSON line: python, torch, device, GPU, models
    python -I chroma_segment.py fetch --model large [--revision SHA]    a model's weights into HF_HOME (JSON lines)
    python -I chroma_segment.py selftest [--model NAME]              a synthetic clip: {"ok", "iou"}; ok needs iou >= 0.9
    python -I chroma_segment.py serve [--idle 600]                   the resident worker (JSON lines on stdin and stdout)
    python -I chroma_segment.py run --job JOB.json [--frames DIR]    one job, for debugging (the serve job format)

Needs torch, transformers>=5.25,<6, numpy and pillow; nothing else. Every run is offline (the server sets
HF_HUB_OFFLINE=1); only fetch downloads. stdout carries only protocol lines; logs go to stderr. Python's -I ignores
PYTHON* variables, so this file sets UTF-8 and line buffering itself.

Measured on the SAM 2.1 spike (RTX 3080 Ti) and kept here:
- the frames are a lazy Mapping read ahead on a thread pool (init_video_session(video=...) preprocesses the whole
  clip on the GPU: 6.3 GB);
- the 1024x1024 high_res_masks the session stores per frame are dropped once the frame is out;
- the model runs on each prompted frame right after its inputs are added (adding the next object's inputs first
  silently dropped the earlier ones);
- propagation goes forward from the earliest prompted frame to the end, then backward from it to frame 0;
- masks are soft probabilities at full frame size (post_process_masks(binarize=False), then a sigmoid); an object
  whose presence logit is below 0 is absent on that frame (its mask logits are -1024).

serve protocol, one JSON object per line each way (ids are the caller's strings):
    {"id":"r1","cmd":"ping"}  ->  {"id":"r1","ok":true, ...probe fields, "busy": <job id or null>, "queued": n}
    {"id":"r2","cmd":"segment", "frames_dir": DIR, "objects": [...], "model": "large", "outputs": [...],
     "review": {"path": PNG, "tiles": 6}, "stats_path": JSON}
        -> {"id":"r2","event":"queued","position":k}
        -> {"id":"r2","event":"progress","phase":"load|prompt|forward|backward|write","done":k,"total":n}
        -> {"id":"r2","ok":true, "objects":[...], "stats_path", "review_path", "timing", "vram_peak_gb", ...}
        or {"id":"r2","ok":false,"error":CODE,"message":TEXT}
    {"id":"r3","cmd":"cancel","target":"r2"}  ->  {"id":"r3","ok":true,"target":"r2","state":"running|queued"};
        the job stops at its next frame and answers error "cancelled"
    {"cmd":"quit"}
The worker exits on quit, on stdin EOF and after --idle seconds with nothing to do, saying
{"event":"exit","reason":"quit|eof|idle"} first. One job runs at a time (FIFO); the last model stays loaded.
"""

import argparse
import collections
import collections.abc
import gc
import io
import json
import math
import os
import platform
import queue
import re
import shutil
import sys
import tempfile
import threading
import time
import traceback
from concurrent.futures import ThreadPoolExecutor

# Before torch is imported: on Apple GPUs the operators MPS lacks run on the CPU instead of failing.
os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")

HELPER_VERSION = 1
MODEL_IDS = {
    "tiny": "facebook/sam2.1-hiera-tiny",
    "small": "facebook/sam2.1-hiera-small",
    "base-plus": "facebook/sam2.1-hiera-base-plus",
    "large": "facebook/sam2.1-hiera-large",
}
# The model a job uses when it names none: large on every device. A smaller one (faster, rougher edges) only when
# the job asks for it; on a CPU large takes about 8.9 s a frame, tiny 3.4 s.
DEFAULT_MODEL = "large"
REPO_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9._-]+$")
FRAME_EXTS = (".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp")
# A name or id goes into file and folder names: nothing a path or Windows would read as special.
SAFE_NAME = re.compile(r'^[^\\/:*?"<>|\x00-\x1f]{1,80}$')

MAX_OBJECTS = 16
MAX_PROMPTS_PER_OBJECT = 64
MAX_POINTS = 64
MAX_FRAMES = 20000
# Where the per-frame tracking state lives once frames x objects is above this: the CPU (it bounds VRAM).
STATE_ON_CPU_ABOVE = 3000

# Stats: the object's pixels are p >= CUT (0.2 matched an independent green-screen key's edge best on the Laptop
# plate); the soft band is BAND_LO < p < BAND_HI.
CUT = 0.2
BAND_LO = 0.05
BAND_HI = 0.95
MATTE_LO = 0.05
MATTE_HI = 0.35
# Flags.
JUMP_REL = 0.35
JUMP_MOVE_PX_1080 = 10.0
JUMP_MIN_AREA_SHARE = 0.00035
POP_SPIKE_RATIO = 3.0
# pop (pixels that flip on one frame alone, per outline pixel) is near 0 on most frames (median 0.02-0.1 on the
# HCW Laptop and U-Haul plates); at 1.0 a whole pixel's width of the outline flickers: fast blurred motion, a leak.
POP_FLOOR = 1.0
# Flagged frames this close together are one stretch: one review tile, one line in the result.
STRETCH_GAP = 5
FAINT_LOGIT = 2.0
FLAG_ORDER = ("gap", "jump", "pop_spike", "faint", "edge_of_frame")
# edge_of_frame only says where the object is; it is not a fault, so it never picks a review tile.
FAULT_FLAGS = ("gap", "jump", "pop_spike", "faint")

PNG_LEVEL = 3
PROGRESS_EVERY_S = 0.25


# ---------- output ----------


def _reconfigure(stream, **kw):
    try:
        stream.reconfigure(**kw)
    except (AttributeError, ValueError, io.UnsupportedOperation):
        pass


def log(msg):
    try:
        sys.stderr.write(time.strftime("%Y-%m-%d %H:%M:%S ") + str(msg) + "\n")
        sys.stderr.flush()
    except Exception:
        pass


def clean(v):
    """JSON-safe: numpy scalars to Python, non-finite floats to None, tuples to lists."""
    if isinstance(v, dict):
        return {str(k): clean(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [clean(x) for x in v]
    if isinstance(v, bool) or v is None or isinstance(v, str):
        return v
    if isinstance(v, int):
        return v
    if isinstance(v, float):
        return v if math.isfinite(v) else None
    item = getattr(v, "item", None)
    if callable(item):
        try:
            return clean(item())
        except Exception:
            pass
    return str(v)


class Protocol:
    """The protocol stream is the process's real stdout. Python's sys.stdout and the C-level fd 1 (CUDA, native
    libraries) are pointed at stderr, so a stray print can never break a line of the protocol."""

    def __init__(self):
        self.lock = threading.Lock()
        _reconfigure(sys.stderr, encoding="utf-8", errors="replace", line_buffering=True)
        _reconfigure(sys.stdin, encoding="utf-8", errors="replace")
        self.stream = None
        try:
            sys.stdout.flush()
            fd = os.dup(sys.stdout.fileno())
            os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
            self.stream = io.open(fd, "w", encoding="utf-8", newline="\n", buffering=1)
        except (AttributeError, OSError, ValueError, io.UnsupportedOperation):
            _reconfigure(sys.stdout, encoding="utf-8", errors="replace", line_buffering=True)
            self.stream = sys.stdout
        sys.stdout = sys.stderr

    def send(self, obj):
        line = json.dumps(clean(obj), separators=(",", ":"), ensure_ascii=False)
        with self.lock:
            try:
                self.stream.write(line + "\n")
                self.stream.flush()
            except (OSError, ValueError):
                # The reader is gone (the server exited): nothing left to tell.
                pass

    def close(self):
        with self.lock:
            try:
                self.stream.flush()
            except Exception:
                pass


class JobError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class Cancelled(JobError):
    def __init__(self, message="cancelled"):
        super().__init__("cancelled", message)


# ---------- environment ----------


def hf_home():
    v = os.environ.get("HF_HOME")
    if v:
        return v
    try:
        from huggingface_hub import constants

        return constants.HF_HOME
    except Exception:
        return os.path.join(os.path.expanduser("~"), ".cache", "huggingface")


def resolve_repo(model):
    name = str(model or "").strip()
    if name in MODEL_IDS:
        return MODEL_IDS[name]
    if REPO_ID.match(name):
        return name
    raise JobError("bad_request", "model must be one of %s or a Hugging Face repo id, not %r" % (", ".join(MODEL_IDS), name))


def model_cached(repo, revision=None):
    """True when the weights and configs are in the local cache (no network)."""
    try:
        from huggingface_hub import try_to_load_from_cache
    except Exception:
        return False
    for f in ("config.json", "model.safetensors", "processor_config.json"):
        try:
            r = try_to_load_from_cache(repo, f, revision=revision)
        except Exception:
            return False
        if not isinstance(r, str) or not os.path.isfile(r):
            return False
    return True


def pick_device(torch):
    if torch.cuda.is_available():
        return "cuda"
    mps = getattr(torch.backends, "mps", None)
    if mps is not None and mps.is_available():
        return "mps"
    return "cpu"


def bf16_ok(torch):
    if not torch.cuda.is_available():
        return False
    try:
        return bool(torch.cuda.is_bf16_supported(including_emulation=False))
    except TypeError:
        return bool(torch.cuda.is_bf16_supported())
    except Exception:
        return False


def pick_dtype(torch, device):
    # bf16 on CUDA GPUs that have it natively (2.5x faster than fp32, same edges); MPS and CPU stay in fp32.
    if device == "cuda" and bf16_ok(torch):
        return torch.bfloat16
    return torch.float32


def version_tuple(v):
    out = []
    for part in re.split(r"[.+-]", str(v)):
        if not part.isdigit():
            break
        out.append(int(part))
    return tuple(out)


def probe_info():
    """What this Python can do, without loading a model. ok false when torch or transformers cannot be used."""
    info = {
        "ok": True,
        "helper": HELPER_VERSION,
        "python": platform.python_version(),
        "executable": sys.executable,
        "platform": sys.platform,
        "hf_home": hf_home(),
    }
    try:
        import numpy
        import PIL

        info["numpy"] = numpy.__version__
        info["pillow"] = PIL.__version__
    except Exception as e:
        info.update(ok=False, error="import_failed", message="numpy or pillow could not be imported: %s" % e)
        return info
    try:
        import torch
    except Exception as e:
        info.update(ok=False, error="import_failed", message="torch could not be imported: %s" % e)
        return info
    info["torch"] = torch.__version__
    try:
        import transformers

        info["transformers"] = transformers.__version__
    except Exception as e:
        info.update(ok=False, error="import_failed", message="transformers could not be imported: %s" % e)
        return info
    tv = version_tuple(info["transformers"])
    if not (tv >= (5, 25) and tv < (6,)):
        info.update(ok=False, error="transformers_version", message="transformers %s; the helper needs >=5.25,<6" % info["transformers"])
    try:
        import huggingface_hub

        info["huggingface_hub"] = huggingface_hub.__version__
    except Exception:
        pass
    cuda = bool(torch.cuda.is_available())
    mps_b = getattr(torch.backends, "mps", None)
    info["cuda"] = cuda
    info["mps"] = bool(mps_b is not None and mps_b.is_available())
    device = pick_device(torch)
    info["device"] = device
    info["gpu"] = None
    info["vram_gb"] = None
    if cuda:
        try:
            props = torch.cuda.get_device_properties(0)
            info["gpu"] = props.name
            info["vram_gb"] = round(props.total_memory / 2.0**30, 1)
            info["compute_capability"] = "%d.%d" % (props.major, props.minor)
        except Exception as e:
            info["gpu_error"] = str(e)
    info["bf16"] = bf16_ok(torch) if cuda else False
    info["default_model"] = DEFAULT_MODEL
    info["models"] = {name: model_cached(repo) for name, repo in MODEL_IDS.items()}
    return info


# ---------- frames ----------


def natural_key(s):
    return [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", os.path.basename(s))]


def list_frames(d):
    if not d or not os.path.isdir(d):
        raise JobError("frames_missing", "No frames folder at %s" % d)
    fs = [os.path.join(d, f) for f in os.listdir(d) if f.lower().endswith(FRAME_EXTS)]
    if not fs:
        raise JobError("frames_missing", "No frames (%s) in %s" % (" ".join(FRAME_EXTS), d))
    if len(fs) > MAX_FRAMES:
        raise JobError("bad_request", "%d frames; at most %d" % (len(fs), MAX_FRAMES))
    return sorted(fs, key=natural_key)


PNG_SIG = b"\x89PNG\r\n\x1a\n"


def png_one_idat(data):
    """The PNG with its IDAT chunks joined into one, or None when it has one already (or is not a PNG).

    Pillow decodes a PNG in a Python loop, one turn per IDAT chunk, and every turn takes the GIL back from the thread
    running the model: on libpng's 8 KB chunks (180 a frame) the model ran 5-8% slower than with cv2. One chunk is
    one C call that holds no GIL."""
    import zlib

    if not data.startswith(PNG_SIG):
        return None
    mv = memoryview(data)
    parts = []
    idat = []
    at = None
    pos, n = 8, len(data)
    while pos + 12 <= n:
        length = int.from_bytes(data[pos : pos + 4], "big")
        kind = data[pos + 4 : pos + 8]
        end = pos + 12 + length
        if end > n:
            return None
        if kind == b"IDAT":
            if at is None:
                at = len(parts)
                parts.append(b"")
            idat.append(mv[pos + 8 : pos + 8 + length])
        else:
            parts.append(mv[pos:end])
        pos = end
        if kind == b"IEND":
            break
    if len(idat) <= 1:
        return None
    body = b"".join(idat)
    crc = zlib.crc32(body, zlib.crc32(b"IDAT")) & 0xFFFFFFFF
    parts[at] = len(body).to_bytes(4, "big") + b"IDAT" + body + crc.to_bytes(4, "big")
    return PNG_SIG + b"".join(parts)


def read_rgb(path):
    """uint8 HxWx3 RGB. 16-bit keeps its high byte, alpha is dropped, gray is expanded."""
    import numpy as np
    from PIL import Image

    with open(path, "rb") as fh:
        data = fh.read()
    merged = png_one_idat(data)
    with Image.open(io.BytesIO(merged if merged is not None else data)) as im:
        # and the one chunk read at once, not 64 KB at a time
        im.decodermaxblock = 1 << 26
        if im.mode in ("I;16", "I;16B", "I;16L", "I;16N", "I"):
            a = np.asarray(im).astype(np.int64)
            a = np.clip(a >> 8, 0, 255).astype(np.uint8)
            return np.repeat(a[:, :, None], 3, axis=2)
        if im.mode == "F":
            a = np.clip(np.asarray(im) * 255.0, 0, 255).astype(np.uint8)
            return np.repeat(a[:, :, None], 3, axis=2)
        return np.array(im.convert("RGB"))


def frame_size(path):
    from PIL import Image

    with Image.open(path) as im:
        return im.size  # (w, h)


class LazyFrames(collections.abc.Mapping):
    """Stands in for Sam2VideoInferenceSession.processed_frames (a dict frame_idx -> 3x1024x1024 tensor). Frames are
    decoded on a thread pool ahead of use, in the direction of travel, and preprocessed one at a time with the model's
    own video processor, so neither the clip nor its 1024x1024 copies sit in memory."""

    def __init__(self, paths, video_processor, device, dtype, ahead=6):
        self.paths, self.vp, self.device, self.dtype, self.ahead = paths, video_processor, device, dtype, ahead
        self.pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="decode")
        self.decoded = {}
        self.last = None
        self.cache = collections.OrderedDict()
        self.load_s = 0.0
        self.prep_s = 0.0

    def __len__(self):
        return len(self.paths)

    def __iter__(self):
        return iter(range(len(self.paths)))

    def __contains__(self, i):
        return isinstance(i, int) and 0 <= i < len(self.paths)

    def _schedule(self, i):
        if 0 <= i < len(self.paths) and i not in self.decoded:
            self.decoded[i] = self.pool.submit(read_rgb, self.paths[i])

    def __getitem__(self, i):
        if i in self.cache:
            self.cache.move_to_end(i)
            return self.cache[i]
        if not (0 <= i < len(self.paths)):
            raise KeyError(i)
        step = 1 if self.last is None or i >= self.last else -1
        self.last = i
        self._schedule(i)
        for k in range(1, self.ahead + 1):
            self._schedule(i + k * step)
        t0 = time.perf_counter()
        img = self.decoded.pop(i).result()
        t1 = time.perf_counter()
        # Frames behind us in the direction of travel are not needed again.
        for k in [k for k in self.decoded if (k - i) * step < 0]:
            self.decoded.pop(k).cancel()
        pv = self.vp(videos=[img[None]], device=self.device, return_tensors="pt").pixel_values_videos[0, 0]
        pv = pv.to(self.dtype)
        self.prep_s += time.perf_counter() - t1
        self.load_s += t1 - t0
        self.cache[i] = pv
        while len(self.cache) > 2:
            self.cache.popitem(last=False)
        return pv

    def close(self):
        for f in self.decoded.values():
            f.cancel()
        self.decoded.clear()
        self.cache.clear()
        self.pool.shutdown(wait=True)


# ---------- the job ----------


def _num(v, what):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        raise JobError("bad_request", "%s is not a finite number" % what)
    return float(v)


def _int(v, what):
    if isinstance(v, bool) or not isinstance(v, int):
        if isinstance(v, float) and v.is_integer():
            return int(v)
        raise JobError("bad_request", "%s is not an integer" % what)
    return v


def validate_job(job, n_frames):
    """The segment request, checked and normalised. Prompts on one object's same frame are merged (a frame's inputs
    replace each other: the first box stays, the points add up)."""
    if not isinstance(job, dict):
        raise JobError("bad_request", "the job is not an object")
    objs = job.get("objects")
    if not isinstance(objs, list) or not objs:
        raise JobError("bad_request", "objects must be a non-empty list")
    if len(objs) > MAX_OBJECTS:
        raise JobError("bad_request", "%d objects; at most %d" % (len(objs), MAX_OBJECTS))
    size = job.get("size")
    out_objs = []
    seen_ids = set()
    seen_names = set()
    for k, o in enumerate(objs):
        if not isinstance(o, dict):
            raise JobError("bad_request", "objects[%d] is not an object" % k)
        oid = _int(o.get("id", k + 1), "objects[%d].id" % k)
        if oid in seen_ids:
            raise JobError("bad_request", "object id %d is given twice" % oid)
        seen_ids.add(oid)
        name = str(o.get("name") or "obj%d" % oid)
        if not SAFE_NAME.match(name) or name.strip() in (".", "..") or name != name.strip():
            raise JobError("bad_request", "object name %r cannot be a file name" % name)
        if name.lower() in seen_names:
            raise JobError("bad_request", "object name %r is given twice" % name)
        seen_names.add(name.lower())
        prompts = o.get("prompts")
        if not isinstance(prompts, list) or not prompts:
            raise JobError("bad_request", "object %r has no prompts" % name)
        if len(prompts) > MAX_PROMPTS_PER_OBJECT:
            raise JobError("bad_request", "object %r has %d prompts; at most %d" % (name, len(prompts), MAX_PROMPTS_PER_OBJECT))
        by_frame = collections.OrderedDict()
        for j, p in enumerate(prompts):
            where = "object %r prompts[%d]" % (name, j)
            if not isinstance(p, dict):
                raise JobError("bad_request", "%s is not an object" % where)
            f = _int(p.get("frame"), where + ".frame")
            if not (0 <= f < n_frames):
                raise JobError("bad_request", "%s.frame %d is outside the %d frames" % (where, f, n_frames))
            box = p.get("box")
            if box is not None:
                if not isinstance(box, list) or len(box) != 4:
                    raise JobError("bad_request", "%s.box must be [x0, y0, x1, y1]" % where)
                box = [_num(v, where + ".box") for v in box]
                if not (box[2] > box[0] and box[3] > box[1]):
                    raise JobError("bad_request", "%s.box must have x1 > x0 and y1 > y0" % where)
            pts = p.get("points") or []
            labels = p.get("labels")
            if not isinstance(pts, list) or len(pts) > MAX_POINTS:
                raise JobError("bad_request", "%s.points must be a list of at most %d [x, y]" % (where, MAX_POINTS))
            if labels is None:
                labels = [1] * len(pts)
            if not isinstance(labels, list) or len(labels) != len(pts):
                raise JobError("bad_request", "%s.labels must give one 0 or 1 per point" % where)
            points = []
            for q in pts:
                if not isinstance(q, list) or len(q) != 2:
                    raise JobError("bad_request", "%s.points holds something that is not [x, y]" % where)
                points.append([_num(q[0], where + ".points"), _num(q[1], where + ".points")])
            labs = []
            for v in labels:
                v = _int(v, where + ".labels")
                if v not in (0, 1):
                    raise JobError("bad_request", "%s.labels must be 0 (background) or 1 (object)" % where)
                labs.append(v)
            if box is None and 1 not in labs:
                raise JobError("bad_request", "%s needs a box or at least one object point" % where)
            if f in by_frame:
                q = by_frame[f]
                if q["box"] is None:
                    q["box"] = box
                q["points"].extend(points)
                q["labels"].extend(labs)
            else:
                by_frame[f] = {"frame": f, "box": box, "points": points, "labels": labs}
        out_objs.append({"id": oid, "name": name, "prompts": sorted(by_frame.values(), key=lambda q: q["frame"])})
    outputs = job.get("outputs") or []
    if not isinstance(outputs, list):
        raise JobError("bad_request", "outputs must be a list")
    out_specs = []
    for k, o in enumerate(outputs):
        if not isinstance(o, dict) or o.get("kind") not in ("matte_rgba", "soft16"):
            raise JobError("bad_request", "outputs[%d].kind must be matte_rgba or soft16" % k)
        d = o.get("dir")
        if not isinstance(d, str) or not d:
            raise JobError("bad_request", "outputs[%d].dir is missing" % k)
        base = o.get("base") or ("{obj}" if o["kind"] == "matte_rgba" else "{obj}_p")
        if not isinstance(base, str):
            raise JobError("bad_request", "outputs[%d].base is not a string" % k)
        if len(out_objs) > 1 and not any(t in d + base for t in ("{obj}", "{id}")):
            raise JobError("bad_request", "outputs[%d] needs {obj} or {id} in dir or base: there are %d objects" % (k, len(out_objs)))
        spec = {"kind": o["kind"], "dir": d, "base": base}
        if o["kind"] == "matte_rgba":
            lo = _num(o.get("lo", MATTE_LO), "outputs[%d].lo" % k)
            hi = _num(o.get("hi", MATTE_HI), "outputs[%d].hi" % k)
            if not (0.0 <= lo < hi <= 1.0):
                raise JobError("bad_request", "outputs[%d] needs 0 <= lo < hi <= 1" % k)
            spec["lo"], spec["hi"] = lo, hi
        out_specs.append(spec)
    if size is not None:
        if not isinstance(size, list) or len(size) != 2:
            raise JobError("bad_request", "size must be [width, height] of the prompts' pixels")
        size = [_num(size[0], "size"), _num(size[1], "size")]
        if size[0] <= 0 or size[1] <= 0:
            raise JobError("bad_request", "size must be positive")
    review = job.get("review")
    if review is not None and (not isinstance(review, dict) or not isinstance(review.get("path"), str)):
        raise JobError("bad_request", "review needs a path")
    stats_path = job.get("stats_path")
    if stats_path is not None and not isinstance(stats_path, str):
        raise JobError("bad_request", "stats_path is not a string")
    device = job.get("device")
    if device is not None and device not in ("cuda", "mps", "cpu"):
        raise JobError("bad_request", "device must be cuda, mps or cpu")
    return {
        "objects": out_objs,
        "outputs": out_specs,
        "size": size,
        "review": review,
        "stats_path": stats_path,
        "model": job.get("model"),
        "revision": job.get("revision"),
        "device": device,
    }


def fill(pattern, obj):
    return pattern.replace("{obj}", obj["name"]).replace("{id}", str(obj["id"]))


class Engine:
    """The loaded model, kept between jobs while the same one is asked for."""

    def __init__(self):
        self.key = None
        self.model = None
        self.proc = None

    def ensure(self, torch, repo, revision, device, dtype):
        key = (repo, revision, device, str(dtype))
        if self.key == key:
            return 0.0, True
        self.release(torch)
        t0 = time.perf_counter()
        from transformers import Sam2VideoModel, Sam2VideoProcessor

        try:
            proc = Sam2VideoProcessor.from_pretrained(repo, revision=revision)
            model = Sam2VideoModel.from_pretrained(repo, revision=revision, dtype=dtype)
        except (OSError, ValueError) as e:
            offline = os.environ.get("HF_HUB_OFFLINE") in ("1", "true", "True", "YES", "yes")
            raise JobError(
                "model_missing",
                "%s could not be loaded from the model cache %s%s: %s. Fetch it first (chroma_segment.py fetch --model ...)."
                % (repo, hf_home(), " (offline)" if offline else "", str(e).splitlines()[0][:300]),
            )
        model = model.to(device).eval()
        self.model, self.proc, self.key = model, proc, key
        return time.perf_counter() - t0, False

    def release(self, torch=None):
        self.model = self.proc = self.key = None
        gc.collect()
        if torch is not None and torch.cuda.is_available():
            torch.cuda.empty_cache()


class Progress:
    def __init__(self, emit):
        self.emit = emit
        self.last = {}

    def __call__(self, phase, done, total, force=False):
        now = time.perf_counter()
        if not force and done < total and now - self.last.get(phase, 0.0) < PROGRESS_EVERY_S:
            return
        self.last[phase] = now
        self.emit({"event": "progress", "phase": phase, "done": int(done), "total": int(total)})


def _bbox_of(rows, cols):
    """First and last True of each object's row and column flags (k x H, k x W), as k x 4 [x0, y0, x1, y1]
    (exclusive ends) on the device; meaningful where the mask is not empty."""
    import torch

    h = rows.shape[1]
    w = cols.shape[1]
    y0 = rows.float().argmax(1)
    y1 = h - rows.flip(1).float().argmax(1)
    x0 = cols.float().argmax(1)
    x1 = w - cols.flip(1).float().argmax(1)
    return torch.stack([x0, y0, x1, y1], 1)


def run_job(engine, job, emit, cancel):
    """Runs one segment job. emit(event dict) reports progress; cancel is a threading.Event checked at every frame.
    Returns the final result's fields; raises JobError (Cancelled included)."""
    t_start = time.perf_counter()
    if not isinstance(job, dict):
        raise JobError("bad_request", "the job is not an object")
    paths = list_frames(job.get("frames_dir"))
    n = len(paths)
    spec = validate_job(job, n)
    try:
        import numpy as np
        import torch
        import torch.nn.functional as F
    except Exception as e:
        raise JobError("import_failed", "torch could not be imported: %s" % e)
    progress = Progress(emit)
    device = spec["device"] or pick_device(torch)
    model_name = spec["model"] or DEFAULT_MODEL
    repo = resolve_repo(model_name)
    dtype = pick_dtype(torch, device)
    objects = spec["objects"]
    progress("load", 0, 1, force=True)
    load_s, reused = engine.ensure(torch, repo, spec["revision"], device, dtype)
    progress("load", 1, 1, force=True)
    model, proc = engine.model, engine.proc
    W, H = frame_size(paths[0])
    pw, ph = spec["size"] or [W, H]
    sx, sy = W / pw, H / ph
    cuda = device == "cuda"
    dev = torch.device(device)
    if cuda:
        torch.cuda.synchronize()
        torch.cuda.reset_peak_memory_stats()
    # Output folders.
    out_dirs = []
    for o in spec["outputs"]:
        per = {}
        for obj in objects:
            d = fill(o["dir"], obj)
            os.makedirs(d, exist_ok=True)
            per[obj["id"]] = (d, fill(o["base"], obj))
        out_dirs.append(per)
    state_dev = "cpu" if n * len(objects) > STATE_ON_CPU_ABOVE else device
    session = proc.init_video_session(inference_device=dev, inference_state_device=state_dev, video_storage_device=dev, dtype=dtype)
    lazy = LazyFrames(paths, proc.video_processor, dev, dtype)
    session.processed_frames = lazy
    session.video_height, session.video_width = H, W
    writer = ThreadPoolExecutor(max_workers=4, thread_name_prefix="write")
    pending = []
    rows = {o["id"]: {} for o in objects}
    t_prompt = t_prop = t_write = t_model = t_post = 0.0
    try:
        with torch.inference_mode():
            # ---- prompts: each object's inputs on its frame, and that frame run at once (obj_with_new_inputs is
            # overwritten by every add_inputs call, so add -> run, one object and frame at a time)
            t0 = time.perf_counter()
            total_p = sum(len(o["prompts"]) for o in objects)
            k = 0
            prompt_frames = []
            progress("prompt", 0, total_p, force=True)
            for obj in objects:
                for p in obj["prompts"]:
                    if cancel.is_set():
                        raise Cancelled()
                    kw = {}
                    if p["points"]:
                        kw["input_points"] = [[[[x * sx, y * sy] for x, y in p["points"]]]]
                        kw["input_labels"] = [[list(p["labels"])]]
                    if p["box"] is not None:
                        x0, y0, x1, y1 = p["box"]
                        kw["input_boxes"] = [[[x0 * sx, y0 * sy, x1 * sx, y1 * sy]]]
                    proc.add_inputs_to_inference_session(inference_session=session, frame_idx=p["frame"], obj_ids=obj["id"], **kw)
                    model(inference_session=session, frame_idx=p["frame"])
                    prompt_frames.append(p["frame"])
                    k += 1
                    progress("prompt", k, total_p)
            if cuda:
                torch.cuda.synchronize()
            t_prompt = time.perf_counter() - t0

            # ---- propagation, forward from the earliest prompted frame, then backward from it
            start = min(prompt_frames)
            seen = set()
            # Per pass, the masks (p >= CUT) of the last two frames in the order they came: iou with the previous
            # frame and the flicker ("pop") of the middle one need them. The first two frames of the forward pass
            # are kept for the backward pass, which joins them at the start frame.
            window = []
            junction = []
            outputs = spec["outputs"]

            def drop_highres(f):
                for od in session.output_dict_per_obj.values():
                    for key in ("cond_frame_outputs", "non_cond_frame_outputs"):
                        o = od[key].get(f)
                        if o is not None:
                            o.pop("high_res_masks", None)

            def handle(out, step):
                f = out.frame_idx
                drop_highres(f)
                if f in seen:
                    return False
                seen.add(f)
                logits = proc.post_process_masks([out.pred_masks.float()], original_sizes=[[H, W]], binarize=False)[0]
                prob = torch.sigmoid(logits[:, 0])  # k x H x W
                ids = [int(i) for i in out.object_ids]
                scores = out.object_score_logits.float().reshape(-1)
                m = prob >= CUT
                mf = m.float()[:, None]
                edge = (mf + F.max_pool2d(-mf, 3, 1, 1))[:, 0]  # mask minus its 3x3 erosion
                band = (prob > BAND_LO) & (prob < BAND_HI)
                rws = m.any(2)
                cls = m.any(1)
                bb = _bbox_of(rws, cls)
                cols = [m.sum((1, 2)), edge.sum((1, 2)), band.sum((1, 2))]
                prev = window[-1] if window else None
                prev2 = window[-2] if len(window) > 1 else None
                has_prev = prev is not None and prev[0] == f - step
                has_mid = has_prev and prev2 is not None and prev2[0] == f - 2 * step
                if has_prev:
                    cols.append((m & prev[1]).sum((1, 2)))
                    cols.append((m | prev[1]).sum((1, 2)))
                if has_mid:
                    cols.append(((prev2[1] == m) & (prev[1] != m)).sum((1, 2)))
                # One transfer per frame: counts (exact in float64), the box, the presence logit.
                small = torch.cat([torch.stack([c.to(torch.float64) for c in cols], 1), bb.to(torch.float64), scores.to(torch.float64)[:, None]], 1).cpu().tolist()
                window.append((f, m))
                if len(window) > 2:
                    window.pop(0)
                if step == 1 and len(junction) < 2:
                    junction.append((f, m))
                arrays = []
                for o in outputs:
                    if o["kind"] == "matte_rgba":
                        # The whole RGBA image is made on the device: the writer threads only encode it, so they take
                        # the GIL from the model's thread as little as they can.
                        t = ((prob - o["lo"]) / (o["hi"] - o["lo"])).clamp(0.0, 1.0)
                        a = (t * t * (3.0 - 2.0 * t) * 255.0).round().to(torch.uint8)
                        rgba = torch.full((a.shape[0], H, W, 4), 255, dtype=torch.uint8, device=a.device)
                        rgba[..., 3] = a
                        arrays.append(rgba.cpu().numpy())
                    else:
                        arrays.append((prob * 65535.0).round().to(torch.int32).cpu().numpy().astype(np.uint16))
                for j, oid in enumerate(ids):
                    s = small[j]
                    area, edge_px, band_px = int(s[0]), int(s[1]), int(s[2])
                    c = 3
                    r = rows[oid].setdefault(f, {"f": f})
                    r["present"] = s[-1] >= 0
                    r["logit"] = round(s[-1], 2)
                    r["area"] = area
                    r["edge_px"] = edge_px
                    r["band_px"] = round(band_px / float(edge_px), 2) if edge_px else None
                    if has_prev:
                        inter, union = s[c], s[c + 1]
                        c += 2
                        # forward: the iou of f with f-1; backward: of f+1 with f
                        target = f if step == 1 else f + 1
                        rows[oid].setdefault(target, {"f": target})["iou_prev"] = round(inter / union, 4) if union else 1.0
                    if has_mid:
                        mid = f - step
                        rows[oid].setdefault(mid, {"f": mid})["pop_px"] = int(s[c])
                        c += 1
                    bx = s[c : c + 4]
                    r["bbox"] = [int(bx[0]), int(bx[1]), int(bx[2]), int(bx[3])] if area > 0 else None
                    for oi, o in enumerate(outputs):
                        d, base = out_dirs[oi][oid]
                        path = os.path.join(d, "%s_%05d.png" % (base, f))
                        pending.append(writer.submit(write_png, o["kind"], arrays[oi][j], path))
                return True

            t0 = time.perf_counter()
            passes = [(1, n - start)] + ([(-1, start)] if start > 0 else [])
            for step, total in passes:
                phase = "forward" if step == 1 else "backward"
                done = 0
                progress(phase, 0, total, force=True)
                if step == -1:
                    # the backward pass continues from the start frame and the one after it
                    window[:] = list(reversed(junction))
                it = model.propagate_in_video_iterator(session, start_frame_idx=start, reverse=step == -1)
                while True:
                    ta = time.perf_counter()
                    out = next(it, None)
                    if out is None:
                        break
                    if cuda:
                        torch.cuda.synchronize()
                    tb = time.perf_counter()
                    t_model += tb - ta
                    if cancel.is_set():
                        raise Cancelled()
                    if handle(out, step):
                        done += 1
                        progress(phase, done, total)
                    t_post += time.perf_counter() - tb
                    # keep the write queue short: a slow disk must not pile up frames in memory
                    while len(pending) > 64:
                        pending.pop(0).result()
                progress(phase, total, total, force=True)
            if cuda:
                torch.cuda.synchronize()
            t_prop = time.perf_counter() - t0
            t0 = time.perf_counter()
            total_w = len(pending)
            for i, fut in enumerate(pending):
                fut.result()
                progress("write", i + 1, total_w)
            pending.clear()
            t_write = time.perf_counter() - t0
    finally:
        for fut in pending:
            fut.cancel()
        writer.shutdown(wait=True)
        lazy.close()
        try:
            session.processed_frames = None
        except Exception:
            pass
        del session
        gc.collect()
        if cuda:
            torch.cuda.empty_cache()

    vram_peak = round(torch.cuda.max_memory_allocated() / 2.0**30, 2) if cuda else None
    # ---- per-object summary, flags, stats, review
    t0 = time.perf_counter()
    summaries = []
    per_frame = {}
    for obj in objects:
        oid = obj["id"]
        frs = [rows[oid].get(f, {"f": f, "present": False, "area": 0, "bbox": None}) for f in range(n)]
        for r in frs:
            if r.get("pop_px") is not None and r.get("edge_px"):
                r["pop"] = round(r["pop_px"] / r["edge_px"], 3)
        summ = summarize(frs, W, H)
        summ.update(id=oid, name=obj["name"])
        summ["outputs"] = [{"kind": o["kind"], "dir": out_dirs[i][oid][0], "base": out_dirs[i][oid][1], "files": n} for i, o in enumerate(spec["outputs"])]
        summaries.append(summ)
        per_frame[str(oid)] = frs
    timing = {
        "load_s": round(load_s, 2),
        "prompt_s": round(t_prompt, 2),
        "propagate_s": round(t_prop, 2),
        "write_s": round(t_write, 2),
        "model_s": round(t_model, 2),
        "post_s": round(t_post, 2),
        "decode_wait_s": round(lazy.load_s, 2),
        "preprocess_s": round(lazy.prep_s, 2),
        "s_per_frame": round((t_prompt + t_prop + t_write) / n, 4),
        "model_reused": reused,
    }
    run = {
        "helper": HELPER_VERSION,
        "model": model_name,
        "repo": repo,
        "revision": spec["revision"],
        "device": device,
        "dtype": str(dtype).replace("torch.", ""),
        "gpu": torch.cuda.get_device_name(0) if cuda else None,
        "torch": torch.__version__,
        "transformers": _transformers_version(),
        "frames_dir": job.get("frames_dir"),
        "n_frames": n,
        "size": [W, H],
        "prompt_frames": sorted(set(prompt_frames)),
        "state_device": state_dev,
        "cut": CUT,
        "band": [BAND_LO, BAND_HI],
        "vram_peak_gb": vram_peak,
        "timing": timing,
    }
    review_path = None
    review_note = None
    if spec["review"]:
        try:
            review_path = make_review(spec["review"]["path"], int(spec["review"].get("tiles") or 6), paths, summaries, per_frame, spec["outputs"], out_dirs, objects, W, H)
        except Exception as e:  # the review is a picture for people: its failure must not fail the job
            log("review failed: %s\n%s" % (e, traceback.format_exc()))
            review_note = "the review sheet could not be made: %s" % e
    timing["total_s"] = round(time.perf_counter() - t_start, 2)
    timing["stats_s"] = round(time.perf_counter() - t0, 2)
    if spec["stats_path"]:
        d = os.path.dirname(spec["stats_path"])
        if d:
            os.makedirs(d, exist_ok=True)
        tmp = spec["stats_path"] + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(clean({"run": run, "objects": summaries, "frames": per_frame}), fh, separators=(",", ":"))
        os.replace(tmp, spec["stats_path"])
    result = {
        "model": model_name,
        "repo": repo,
        "device": device,
        "dtype": run["dtype"],
        "frames": n,
        "size": [W, H],
        "objects": [compact_summary(s) for s in summaries],
        "stats_path": spec["stats_path"],
        "review_path": review_path,
        "timing": timing,
        "vram_peak_gb": vram_peak,
    }
    if review_note:
        result["review_note"] = review_note
    return result


def _transformers_version():
    try:
        import transformers

        return transformers.__version__
    except Exception:
        return None


def write_png(kind, arr, path):
    import numpy as np
    from PIL import Image

    if kind == "matte_rgba":
        # H x W x 4, white with the matte as alpha
        img = Image.fromarray(arr, "RGBA") if _FROMARRAY_MODE else Image.fromarray(arr)
    else:
        img = Image.fromarray(np.ascontiguousarray(arr, dtype=np.uint16))
    tmp = path + ".part"
    img.save(tmp, "PNG", compress_level=PNG_LEVEL)
    os.replace(tmp, path)


def _fromarray_takes_mode():
    # Pillow 11.3 deprecated fromarray's mode argument; an HxWx4 uint8 array is RGBA without it.
    try:
        import PIL

        return version_tuple(PIL.__version__) < (11, 3)
    except Exception:
        return True


_FROMARRAY_MODE = _fromarray_takes_mode()


# ---------- summary and flags ----------


def _median(v):
    v = sorted(v)
    if not v:
        return None
    m = len(v) // 2
    return v[m] if len(v) % 2 else (v[m - 1] + v[m]) / 2.0


def _pct(v, q):
    v = sorted(v)
    if not v:
        return None
    return v[min(len(v) - 1, max(0, int(round(q * (len(v) - 1)))))]


def summarize(frs, W, H):
    """Per object: where it is, and the frames worth a look (flags per frame, most serious first)."""
    present = [r["f"] for r in frs if r.get("present")]
    first = present[0] if present else None
    last = present[-1] if present else None
    areas = [r["area"] for r in frs if r.get("present")]
    pops = [r["pop"] for r in frs if r.get("present") and r.get("pop") is not None]
    pop_med = _median(pops)
    ious = [r["iou_prev"] for r in frs if r.get("present") and r.get("iou_prev") is not None]
    bands = [r["band_px"] for r in frs if r.get("present") and r.get("band_px") is not None]
    move_px = max(3.0, JUMP_MOVE_PX_1080 * H / 1080.0)
    min_area = max(64.0, JUMP_MIN_AREA_SHARE * W * H)
    flags = {k: [] for k in FLAG_ORDER}
    for i, r in enumerate(frs):
        f = r["f"]
        fl = []
        if first is not None and first < f < last and not r.get("present"):
            fl.append(("gap", 5.0))
        if r.get("present") and i > 0 and frs[i - 1].get("present"):
            a, b = r["area"], frs[i - 1]["area"]
            if max(a, b) >= min_area and r.get("bbox") and frs[i - 1].get("bbox"):
                rel = abs(a - b) / float(max(b, 1))
                c1 = ((r["bbox"][0] + r["bbox"][2]) / 2.0, (r["bbox"][1] + r["bbox"][3]) / 2.0)
                c0 = ((frs[i - 1]["bbox"][0] + frs[i - 1]["bbox"][2]) / 2.0, (frs[i - 1]["bbox"][1] + frs[i - 1]["bbox"][3]) / 2.0)
                if rel > JUMP_REL and math.hypot(c1[0] - c0[0], c1[1] - c0[1]) < move_px:
                    fl.append(("jump", 4.0 + min(1.0, rel)))
        if r.get("present") and r.get("pop") is not None and pop_med is not None:
            if r["pop"] >= POP_FLOOR and r["pop"] > POP_SPIKE_RATIO * max(pop_med, 1e-6):
                fl.append(("pop_spike", 3.0 + min(0.99, r["pop"] / 10.0)))
        if r.get("present") and r.get("logit") is not None and r["logit"] < FAINT_LOGIT:
            fl.append(("faint", 2.0 + (FAINT_LOGIT - r["logit"]) / FAINT_LOGIT))
        bb = r.get("bbox")
        if r.get("present") and bb and (bb[0] <= 0 or bb[1] <= 0 or bb[2] >= W or bb[3] >= H):
            fl.append(("edge_of_frame", 0.0))
        if fl:
            r["flags"] = [k for k, _ in fl]
            r["severity"] = round(max(s for _, s in fl), 3)
            for k, _ in fl:
                flags[k].append(f)
    flagged = [{"frame": r["f"], "flags": [k for k in r["flags"] if k in FAULT_FLAGS], "severity": r["severity"]} for r in frs if any(k in FAULT_FLAGS for k in r.get("flags", []))]
    stretches = []
    for fl in flagged:
        s = stretches[-1] if stretches else None
        if s and fl["frame"] - s["to"] <= STRETCH_GAP:
            s["to"] = fl["frame"]
            s["flags"] = [k for k in FAULT_FLAGS if k in s["flags"] or k in fl["flags"]]
            if fl["severity"] > s["severity"]:
                s["worst"], s["severity"] = fl["frame"], fl["severity"]
        else:
            stretches.append({"from": fl["frame"], "to": fl["frame"], "worst": fl["frame"], "flags": list(fl["flags"]), "severity": fl["severity"]})
    return {
        "first": first,
        "last": last,
        "frames": len(present),
        "area_max": max(areas) if areas else 0,
        "area_median": _median(areas),
        "iou_prev_min": min(ious) if ious else None,
        "iou_prev_p05": _pct(ious, 0.05),
        "pop_median": round(pop_med, 3) if pop_med is not None else None,
        "band_px_median": _median(bands),
        "flag_counts": {k: len(v) for k, v in flags.items()},
        "flags": flags,
        "flagged": flagged,
        "stretches": stretches,
    }


def compact_summary(s):
    """What the protocol's final line says per object (stats.json has every frame)."""
    flagged = s["flagged"]
    return {
        "id": s["id"],
        "name": s["name"],
        "first": s["first"],
        "last": s["last"],
        "frames": s["frames"],
        "area_max": s["area_max"],
        "flag_counts": s["flag_counts"],
        "flagged": flagged[:200],
        "flagged_truncated": len(flagged) > 200,
        "stretches": s["stretches"][:50],
        "stretches_truncated": len(s["stretches"]) > 50,
        "edge_of_frame": _ranges(s["flags"]["edge_of_frame"]),
        "outputs": s["outputs"],
    }


def _ranges(frames):
    out = []
    for f in frames:
        if out and out[-1][1] == f - 1:
            out[-1][1] = f
        else:
            out.append([f, f])
    return out[:100]


# ---------- review sheet ----------

TILE_W = 520
TILE_H = 400
LABEL_H = 18
GUTTER = 4
COLUMNS = 3


def _alpha_for(kind_path, kind, outputs_spec):
    import numpy as np
    from PIL import Image

    with Image.open(kind_path) as im:
        if kind == "matte_rgba":
            return np.asarray(im.convert("RGBA"))[:, :, 3].astype(np.float32) / 255.0
        p = np.asarray(im).astype(np.float32) / 65535.0
    lo, hi = MATTE_LO, MATTE_HI
    t = np.clip((p - lo) / (hi - lo), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def _pick_tiles(summaries, per_frame, n_tiles):
    """The worst frame of each flagged stretch, most serious first; then frames spread over each object's time on
    screen, objects taking turns."""
    picks = []
    taken = set()
    cand = []
    for s in summaries:
        for st in s["stretches"]:
            span = "" if st["from"] == st["to"] else " (f%d-%d)" % (st["from"], st["to"])
            cand.append((st["severity"], s["id"], st["worst"], " ".join(st["flags"]) + span))
    cand.sort(key=lambda c: (-c[0], c[2]))
    for sev, oid, f, why in cand[:n_tiles]:
        picks.append((oid, f, why))
        taken.add((oid, f))
    # Fill with frames spread over each object's time on screen, objects taking turns.
    spread = []
    for s in summaries:
        if s["first"] is None:
            continue
        pres = [r["f"] for r in per_frame[str(s["id"])] if r.get("present")]
        want = max(1, n_tiles)
        idx = sorted(set(int(round(i * (len(pres) - 1) / max(1, want - 1))) for i in range(want))) if len(pres) > 1 else [0]
        spread.append([(s["id"], pres[i]) for i in idx])
    k = 0
    while len(picks) < n_tiles and any(spread):
        lst = spread[k % len(spread)]
        k += 1
        while lst:
            oid, f = lst.pop(0)
            if any(o == oid and abs(f - g) <= 1 for o, g in taken):
                continue
            picks.append((oid, f, ""))
            taken.add((oid, f))
            break
    return picks


def make_review(path, n_tiles, paths, summaries, per_frame, outputs, out_dirs, objects, W, H):
    """Up to n_tiles crops round the object (+25%), worst flagged frames first, then frames spread over its time on
    screen: the written matte's 50% edge in magenta, its soft band (0 < alpha < 1) in cyan, labelled f<i> <obj> <flags>."""
    import numpy as np
    from PIL import Image, ImageDraw, ImageFont

    n_tiles = max(1, min(12, n_tiles))
    src = None
    for i, o in enumerate(outputs):
        if o["kind"] == "matte_rgba":
            src = i
            break
    if src is None:
        for i, o in enumerate(outputs):
            if o["kind"] == "soft16":
                src = i
                break
    if src is None:
        return None
    picks = _pick_tiles(summaries, per_frame, n_tiles)
    if not picks:
        return None
    names = {o["id"]: o["name"] for o in objects}
    tiles = []
    for oid, f, why in picks:
        frs = per_frame[str(oid)]
        bb = frs[f].get("bbox")
        if not bb:
            # absent here: the box of the nearest frame that has it
            near = sorted((abs(r["f"] - f), r["f"]) for r in frs if r.get("bbox"))
            if not near:
                continue
            bb = frs[near[0][1]]["bbox"]
        x0, y0, x1, y1 = bb
        pw, ph = (x1 - x0) * 0.25, (y1 - y0) * 0.25
        cx0, cy0 = max(0, int(x0 - pw)), max(0, int(y0 - ph))
        cx1, cy1 = min(W, int(math.ceil(x1 + pw))), min(H, int(math.ceil(y1 + ph)))
        cw, chh = max(1, cx1 - cx0), max(1, cy1 - cy0)
        scale = min(TILE_W / float(cw), TILE_H / float(chh), 4.0)
        tw, th = max(1, int(round(cw * scale))), max(1, int(round(chh * scale)))
        d, base = out_dirs[src][oid]
        mpath = os.path.join(d, "%s_%05d.png" % (base, f))
        with Image.open(paths[f]) as im:
            img = im.convert("RGB").crop((cx0, cy0, cx1, cy1))
        alpha = _alpha_for(mpath, outputs[src]["kind"], outputs) if os.path.exists(mpath) else np.zeros((H, W), np.float32)
        a = Image.fromarray((alpha[cy0:cy1, cx0:cx1] * 255.0).round().astype(np.uint8))
        rs = getattr(Image, "Resampling", Image)
        # Enlarged: every pixel a block, so a 1 px edge stays visible; reduced: smooth.
        img = img.resize((tw, th), rs.NEAREST if scale >= 1 else rs.LANCZOS)
        a = np.asarray(a.resize((tw, th), rs.NEAREST if scale >= 1 else rs.BILINEAR)).astype(np.int16)
        rgb = np.asarray(img).astype(np.float32)
        band = (a > 0) & (a < 255)
        rgb[band] = rgb[band] * 0.45 + np.array([0, 255, 255], np.float32) * 0.55
        inside = a >= 128
        pad = np.pad(inside, 1, mode="edge")
        er = inside.copy()
        for dy in (0, 1, 2):
            for dx in (0, 1, 2):
                er &= pad[dy : dy + th, dx : dx + tw]
        outline = inside & ~er
        rgb[outline] = np.array([255, 0, 255], np.float32)
        label = "f%d %s%s" % (f, names.get(oid, oid), (" " + why) if why else "")
        tiles.append((Image.fromarray(rgb.clip(0, 255).astype(np.uint8)), label))
    if not tiles:
        return None
    cols = min(COLUMNS, len(tiles))
    rows_n = int(math.ceil(len(tiles) / float(cols)))
    cell_w = max(t.size[0] for t, _ in tiles)
    cell_h = max(t.size[1] for t, _ in tiles) + LABEL_H
    sheet = Image.new("RGB", (cols * cell_w + (cols - 1) * GUTTER, rows_n * cell_h + (rows_n - 1) * GUTTER), (24, 24, 24))
    draw = ImageDraw.Draw(sheet)
    try:
        font = ImageFont.load_default()
    except Exception:
        font = None
    for i, (t, label) in enumerate(tiles):
        cx = (i % cols) * (cell_w + GUTTER)
        cy = (i // cols) * (cell_h + GUTTER)
        draw.text((cx + 4, cy + 3), label[:80], fill=(235, 235, 235), font=font)
        sheet.paste(t, (cx, cy + LABEL_H))
    d = os.path.dirname(path)
    if d:
        os.makedirs(d, exist_ok=True)
    tmp = path + ".part"
    sheet.save(tmp, "PNG", compress_level=PNG_LEVEL)
    os.replace(tmp, path)
    return path


# ---------- modes ----------


def cmd_probe(args, out):
    out.send(probe_info())
    return 0


class _FetchProgress(object):
    """A tqdm stand-in for snapshot_download: JSON progress lines, at most a few a second."""

    out = None

    def __init__(self, *a, **kw):
        self.total = kw.get("total") or 0
        self.n = kw.get("initial") or 0
        self.desc = kw.get("desc") or ""
        self.unit = kw.get("unit") or "it"
        self.last = 0.0
        self.disable = False

    def update(self, k=1):
        self.n += k or 0
        now = time.perf_counter()
        if now - self.last >= 0.5 or (self.total and self.n >= self.total):
            self.last = now
            if self.out is not None:
                self.out.send({"event": "progress", "phase": "download", "done": self.n, "total": self.total, "unit": self.unit, "what": str(self.desc)[:80]})

    def refresh(self, *a, **kw):
        pass

    def set_description(self, desc=None, refresh=True):
        self.desc = desc or ""

    def set_postfix(self, *a, **kw):
        pass

    def close(self):
        pass

    def reset(self, total=None):
        self.n = 0
        if total is not None:
            self.total = total

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def __iter__(self):
        return iter([])

    @classmethod
    def get_lock(cls):
        return threading.RLock()

    @classmethod
    def set_lock(cls, lock):
        pass


def cmd_fetch(args, out):
    try:
        repo = resolve_repo(args.model)
        from huggingface_hub import snapshot_download
    except JobError as e:
        out.send({"ok": False, "error": e.code, "message": str(e)})
        return 1
    except Exception as e:
        out.send({"ok": False, "error": "import_failed", "message": "huggingface_hub could not be imported: %s" % e})
        return 1
    out.send({"event": "start", "model": args.model, "repo": repo, "revision": args.revision, "hf_home": hf_home()})
    _FetchProgress.out = out
    t0 = time.perf_counter()
    try:
        try:
            path = snapshot_download(repo, revision=args.revision, allow_patterns=["*.json", "*.safetensors"], tqdm_class=_FetchProgress)
        except TypeError:
            path = snapshot_download(repo, revision=args.revision, allow_patterns=["*.json", "*.safetensors"])
    except Exception as e:
        out.send({"ok": False, "error": "fetch_failed", "message": "%s: %s" % (type(e).__name__, str(e).splitlines()[0][:400] if str(e) else "")})
        return 1
    size = 0
    for root, _, fs in os.walk(path):
        for f in fs:
            try:
                size += os.path.getsize(os.path.join(root, f))
            except OSError:
                pass
    out.send({"ok": True, "event": "done", "model": args.model, "repo": repo, "path": path, "bytes": size, "seconds": round(time.perf_counter() - t0, 1), "cached": model_cached(repo, args.revision)})
    return 0


def synthetic_clip(d, n=8, size=256, radius=36):
    """n frames of a flat disc moving left to right over fixed noise; returns the true masks."""
    import numpy as np
    from PIL import Image

    rng = np.random.default_rng(7)
    bg = rng.integers(0, 256, (size, size, 3), dtype=np.uint8)
    yy, xx = np.mgrid[0:size, 0:size]
    masks = []
    for i in range(n):
        cx = 60 + (size - 120) * i / float(max(1, n - 1))
        cy = size / 2.0 + 20 * math.sin(i / 2.0)
        m = (xx - cx) ** 2 + (yy - cy) ** 2 <= radius**2
        img = bg.copy()
        img[m] = (230, 70, 40)
        Image.fromarray(img).save(os.path.join(d, "f_%05d.png" % i))
        masks.append((m, (cx, cy)))
    return masks


def cmd_selftest(args, out):
    import numpy as np

    info = probe_info()
    if not info.get("ok"):
        out.send({"ok": False, "error": info.get("error"), "message": info.get("message")})
        return 1
    model = args.model or info["default_model"]
    root = tempfile.mkdtemp(prefix="chroma_seg_selftest_")
    try:
        frames = os.path.join(root, "frames")
        os.makedirs(frames)
        n = 8
        masks = synthetic_clip(frames, n=n)
        cx, cy = masks[3][1]
        r = 36
        job = {
            "frames_dir": frames,
            "model": model,
            "objects": [{"id": 1, "name": "disc", "prompts": [{"frame": 3, "box": [cx - r - 4, cy - r - 4, cx + r + 4, cy + r + 4]}]}],
            "outputs": [{"kind": "soft16", "dir": os.path.join(root, "out"), "base": "disc"}],
        }
        if args.device:
            job["device"] = args.device
        t0 = time.perf_counter()
        res = run_job(Engine(), job, lambda ev: None, threading.Event())
        from PIL import Image

        ious = []
        for i in range(n):
            with Image.open(os.path.join(root, "out", "disc_%05d.png" % i)) as im:
                p = np.asarray(im).astype(np.float32) / 65535.0
            pred = p >= 0.5
            gt = masks[i][0]
            u = np.count_nonzero(pred | gt)
            ious.append(np.count_nonzero(pred & gt) / float(u) if u else 1.0)
        iou = min(ious)
        out.send({"ok": iou >= 0.9, "iou": round(iou, 4), "iou_mean": round(sum(ious) / len(ious), 4), "model": model, "device": res["device"], "dtype": res["dtype"], "seconds": round(time.perf_counter() - t0, 1), "load_s": res["timing"]["load_s"]})
        return 0 if iou >= 0.9 else 1
    except JobError as e:
        out.send({"ok": False, "error": e.code, "message": str(e)})
        return 1
    except Exception as e:
        log(traceback.format_exc())
        out.send({"ok": False, "error": "failed", "message": "%s: %s" % (type(e).__name__, e)})
        return 1
    finally:
        shutil.rmtree(root, ignore_errors=True)


def _error_of(e):
    """A job's exception as the protocol's error code and message."""
    if isinstance(e, JobError):
        return e.code, str(e)
    name = type(e).__name__
    text = str(e).splitlines()[0][:400] if str(e) else ""
    if "OutOfMemory" in name or "out of memory" in text.lower():
        return "out_of_memory", "The GPU ran out of memory (%s). Use a smaller model (base-plus, small or tiny), fewer objects or a shorter range." % text
    return "failed", "%s: %s" % (name, text)


def cmd_run(args, out):
    with open(args.job, "r", encoding="utf-8") as fh:
        job = json.load(fh)
    if args.frames:
        job["frames_dir"] = args.frames
    if args.device:
        job["device"] = args.device
    rid = str(job.get("id") or "run")
    try:
        res = run_job(Engine(), job, lambda ev: out.send(dict({"id": rid}, **ev)), threading.Event())
    except Exception as e:
        if not isinstance(e, JobError):
            log(traceback.format_exc())
        code, msg = _error_of(e)
        out.send({"id": rid, "ok": False, "error": code, "message": msg})
        return 1
    out.send(dict({"id": rid, "ok": True}, **res))
    return 0


def take_stdin():
    """The requests' pipe, for the reader thread alone; fd 0 and sys.stdin become the null device for everything else.

    On Windows a read pending on a synchronous pipe holds every other call on that pipe (GetFileType, isatty) until
    data comes: the first ping's `import torch`, on the main thread, waited for the next request line (15 s)."""
    try:
        fd0 = sys.stdin.fileno()
        mine = os.dup(fd0)
        nul = os.open(os.devnull, os.O_RDONLY)
        os.dup2(nul, fd0)
        os.close(nul)
        sys.stdin = io.open(fd0, "r", encoding="utf-8", closefd=False)
        return mine
    except (AttributeError, OSError, ValueError, io.UnsupportedOperation) as e:
        log("stdin stays shared: %s" % e)
        return sys.stdin.fileno()


def cmd_serve(args, out):
    idle = max(5.0, float(args.idle))
    engine = Engine()
    inbox = queue.Queue()
    cond = threading.Condition()
    jobs = collections.deque()
    state = {"running": None, "last": time.monotonic(), "stop": False}
    probe = {}

    requests = take_stdin()

    def reader():
        buf = b""
        try:
            while True:
                chunk = os.read(requests, 65536)
                if not chunk:
                    break
                buf += chunk
                while True:
                    i = buf.find(b"\n")
                    if i < 0:
                        break
                    line, buf = buf[:i], buf[i + 1 :]
                    inbox.put(("line", line.decode("utf-8", "replace")))
        except OSError as e:
            log("stdin read failed: %s" % e)
        if buf.strip():
            inbox.put(("line", buf.decode("utf-8", "replace")))
        inbox.put(("eof", None))

    def worker():
        while True:
            with cond:
                while not jobs and not state["stop"]:
                    cond.wait()
                if state["stop"]:
                    return
                job = jobs.popleft()
                state["running"] = job
            rid = job["id"]
            log("job %s started" % rid)
            try:
                res = run_job(engine, job["req"], lambda ev: out.send(dict({"id": rid}, **ev)), job["cancel"])
                out.send(dict({"id": rid, "ok": True}, **res))
                log("job %s done in %.1f s" % (rid, res["timing"].get("total_s", 0)))
            except Exception as e:
                if not isinstance(e, JobError):
                    log(traceback.format_exc())
                code, msg = _error_of(e)
                if code == "out_of_memory":
                    # free everything: the next job starts from a clean GPU
                    try:
                        import torch

                        engine.release(torch)
                    except Exception:
                        engine.release()
                out.send({"id": rid, "ok": False, "error": code, "message": msg})
                log("job %s ended: %s" % (rid, code))
            finally:
                with cond:
                    state["running"] = None
                    state["last"] = time.monotonic()
                    cond.notify_all()

    threading.Thread(target=reader, name="stdin", daemon=True).start()
    wt = threading.Thread(target=worker, name="worker", daemon=True)
    wt.start()
    log("serve: pid %d, idle %d s, python %s" % (os.getpid(), idle, platform.python_version()))
    reason = "eof"
    while True:
        try:
            kind, line = inbox.get(timeout=0.5)
        except queue.Empty:
            with cond:
                busy = state["running"] is not None or bool(jobs)
                quiet = time.monotonic() - state["last"]
            if not busy and quiet >= idle:
                reason = "idle"
                break
            continue
        if kind == "eof":
            reason = "eof"
            break
        line = line.strip()
        if not line:
            continue
        with cond:
            state["last"] = time.monotonic()
        try:
            req = json.loads(line)
            if not isinstance(req, dict):
                raise ValueError("not an object")
        except ValueError as e:
            out.send({"ok": False, "error": "bad_request", "message": "not a JSON object: %s" % e})
            continue
        rid = req.get("id")
        rid = str(rid) if rid is not None else None
        cmd = req.get("cmd")
        if cmd == "ping":
            if not probe:
                probe.update(probe_info())
            with cond:
                running = state["running"]["id"] if state["running"] else None
                waiting = len(jobs)
            out.send(dict(probe, id=rid, busy=running, queued=waiting, pid=os.getpid(), loaded=engine.key[0] if engine.key else None))
        elif cmd == "segment":
            if not rid:
                out.send({"ok": False, "error": "bad_request", "message": "a segment request needs an id"})
                continue
            with cond:
                clash = (state["running"] and state["running"]["id"] == rid) or any(j["id"] == rid for j in jobs)
                if not clash:
                    jobs.append({"id": rid, "req": req, "cancel": threading.Event()})
                    position = len(jobs) - 1 + (1 if state["running"] else 0)
                    cond.notify_all()
            if clash:
                out.send({"id": rid, "ok": False, "error": "bad_request", "message": "a job with id %s is already queued or running" % rid})
            else:
                out.send({"id": rid, "event": "queued", "position": position})
        elif cmd == "cancel":
            target = req.get("target")
            target = str(target) if target is not None else None
            where = None
            dropped = None
            with cond:
                if state["running"] and state["running"]["id"] == target:
                    state["running"]["cancel"].set()
                    where = "running"
                else:
                    for j in list(jobs):
                        if j["id"] == target:
                            jobs.remove(j)
                            dropped = j
                            where = "queued"
                            break
            if dropped is not None:
                out.send({"id": target, "ok": False, "error": "cancelled", "message": "cancelled before it started"})
            if where:
                out.send({"id": rid, "ok": True, "target": target, "state": where})
            else:
                out.send({"id": rid, "ok": False, "error": "unknown_job", "message": "no job %s is queued or running" % target})
        elif cmd == "quit":
            reason = "quit"
            break
        else:
            out.send({"id": rid, "ok": False, "error": "unknown_cmd", "message": "cmd must be ping, segment, cancel or quit"})
    # Stop: queued jobs are answered, the running one stops at its next frame.
    with cond:
        state["stop"] = True
        left = list(jobs)
        jobs.clear()
        if state["running"]:
            state["running"]["cancel"].set()
        cond.notify_all()
    for j in left:
        out.send({"id": j["id"], "ok": False, "error": "cancelled", "message": "the worker is stopping (%s)" % reason})
    wt.join(timeout=60)
    log("serve: exit (%s)" % reason)
    out.send({"event": "exit", "reason": reason})
    out.close()
    try:
        sys.stderr.flush()
    except Exception:
        pass
    # Hard exit: a job thread stuck in a CUDA call must not keep the process alive.
    os._exit(0)


def main(argv=None):
    ap = argparse.ArgumentParser(prog="chroma_segment.py", description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="mode")
    sub.add_parser("probe")
    f = sub.add_parser("fetch")
    f.add_argument("--model", default="large")
    f.add_argument("--revision", default=None)
    s = sub.add_parser("selftest")
    s.add_argument("--model", default=None)
    s.add_argument("--device", default=None, choices=["cuda", "mps", "cpu"])
    v = sub.add_parser("serve")
    v.add_argument("--idle", type=float, default=600)
    r = sub.add_parser("run")
    r.add_argument("--job", required=True)
    r.add_argument("--frames", default=None)
    r.add_argument("--device", default=None, choices=["cuda", "mps", "cpu"])
    args = ap.parse_args(argv)
    if not args.mode:
        ap.print_help(sys.stderr)
        return 2
    out = Protocol()
    if args.mode == "probe":
        return cmd_probe(args, out)
    if args.mode == "fetch":
        return cmd_fetch(args, out)
    if args.mode == "selftest":
        return cmd_selftest(args, out)
    if args.mode == "run":
        return cmd_run(args, out)
    return cmd_serve(args, out)


if __name__ == "__main__":
    sys.exit(main())
