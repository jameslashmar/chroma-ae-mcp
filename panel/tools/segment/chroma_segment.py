"""chroma_segment.py: the segmentation helper of chroma-ae-mcp (ae_segment).

SAM 2.1 video segmentation through Hugging Face transformers (Sam2VideoModel), run on this machine (the GPU when
there is one). The MCP server (server/src/segment/worker.ts) starts it as a resident worker and talks JSON lines to it.

    python -I chroma_segment.py probe                               one JSON line: python, torch, device, GPU, models
    python -I chroma_segment.py fetch --model large [--revision SHA]    a model's weights into HF_HOME (JSON lines)
    python -I chroma_segment.py selftest [--model NAME]              a synthetic clip: {"ok", "iou", ...} (see cmd_selftest)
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
  whose presence logit is below 0 is absent on that frame (its mask logits are -1024);
- the mask falls off over its outermost grid row at the top and the bottom of the frame (not at the sides): the rows
  there take p from two grid rows in where that is higher (EDGE_CARRY_CELLS).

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
# Names Windows refuses for a file or folder whatever the extension: its devices.
WINDOWS_DEVICE = re.compile(r"^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$", re.I)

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
# pop: pixels that flip on one frame alone (they differ from the frames before and after it, which agree, as they are
# or moved with the object onto its centroid, whichever explains more), per outline pixel. Near 0 on most frames
# (median 0.02-0.1 on the HCW Laptop and U-Haul plates); at 1.0 a whole pixel's width of the outline flickers.
POP_FLOOR = 1.0
# A moving outline jitters more: on held-out plates, blurred hands moving 25-140 px a frame whose mattes were right came
# 1.4-3.2 px per outline pixel off where their neighbours (moved with them) put them. pop_spike needs the floor plus
# this share of the object's step (px a frame); a shadow the track slid off came 3.3-8.5 px off at steps of 9-87 px.
POP_PER_STEP = 0.05
# Flagged frames this close together are one stretch: one review tile, one line in the result.
STRETCH_GAP = 5
# gap: frames without the object between frames with it, unless it left through the frame's edge and came back through
# it: on the frames before and after the absence its mask reaches within EXIT_NEAR_CELLS rows (or columns) of the
# mask grid of the edge and holds at most EXIT_AREA_SHARE of its median area (a hand leaving the held-out swipe plate
# had 512 px on its last frame and 76 px on its first frame back, against a median of 179,000).
EXIT_NEAR_CELLS = 2
EXIT_AREA_SHARE = 0.25
FAINT_LOGIT = 2.0
FLAG_ORDER = ("gap", "jump", "pop_spike", "faint", "islands", "edge_of_frame")
# edge_of_frame only says where the object is; it is not a fault, so it never picks a review tile.
FAULT_FLAGS = ("gap", "jump", "pop_spike", "faint", "islands")

# Cleaning (the job's "clean", on by default): a part of the matte (an 8-connected region of p >= CUT, with the
# faint pixels nearest to it) is kept only when SAM is sure of some of it, its peak p >= CLEAN_PEAK; the object's
# largest part always stays on a frame where it is present. Measured on the HCW tuning plates: the background SAM
# is unsure of (cars and window frames beside the object) peaks at 0.23-0.64; real parts at 0.97-1.0, two small
# slivers seen between fingers at 0.71 and 0.72.
CLEAN_PEAK = 0.8
# "islands" flags a frame whose dropped area (p >= CUT) is worth a person's look: as large as a jump has to be.
ISLANDS_MIN_SHARE = JUMP_MIN_AREA_SHARE
ISLANDS_MIN_PX = 64

# Frame edges (the job's "edge_carry", on by default). Where an object runs off the top or the bottom of the frame,
# SAM 2.1's mask falls off over the outermost row of its 256-row mask grid: on the held-out plates p was 0.1-0.5 on the
# frame's last rows and above 0.9 four to six px in (a forearm leaving a 1080p frame: 0.03 on the last row), so the
# matte stopped 2-6 px short of the edge in most frames; against a green key, 14-25% of the object's pixels in the 12
# rows nearest those edges were missing. At the left and right edges p stays at 0.85-0.99 to the last column. The rows
# that the outermost grid row reaches (bilinear upsampling: 1.5 grid rows) carry nothing of their own, so the
# EDGE_CARRY_CELLS grid rows nearest the top and the bottom take p from the first row past them where that is higher:
# a part that runs on to the edge goes on to it. (Mirroring the frame out before the model sees it fixed the edge too,
# but SAM then found a hand coming back into the frame 2-16 frames late, with far lower presence.)
EDGE_CARRY_CELLS = 2
MASK_GRID = 256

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


MODEL_FILES = ("config.json", "model.safetensors", "processor_config.json")


def model_cached(repo, revision=None):
    """True when the weights and configs are in the local cache (no network): at that revision, or with none at main
    or else any complete snapshot (weights fetched at a pinned revision leave no refs/main)."""
    try:
        from huggingface_hub import try_to_load_from_cache
    except Exception:
        return False
    for f in MODEL_FILES:
        try:
            r = try_to_load_from_cache(repo, f, revision=revision)
        except Exception:
            r = None
        if not isinstance(r, str) or not os.path.isfile(r):
            return revision is None and cached_snapshot(repo) is not None
    return True


def cached_snapshot(repo):
    """The commit of a complete snapshot of repo in the local cache, or None; the newest when there are several."""
    try:
        from huggingface_hub import constants

        root = os.path.join(constants.HF_HUB_CACHE, "models--" + repo.replace("/", "--"), "snapshots")
        found = [(os.path.getmtime(os.path.join(root, d)), d) for d in os.listdir(root) if all(os.path.isfile(os.path.join(root, d, f)) for f in MODEL_FILES)]
    except Exception:
        return None
    return max(found)[1] if found else None


def load_revision(repo, revision):
    """The revision to load offline: the one asked for; else main when the cache has it, else a cached snapshot."""
    if revision:
        return revision
    try:
        from huggingface_hub import try_to_load_from_cache

        r = try_to_load_from_cache(repo, "config.json")
        if isinstance(r, str) and os.path.isfile(r):
            return None
    except Exception:
        pass
    return cached_snapshot(repo)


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


def edge_carry_rows(h, cells=EDGE_CARRY_CELLS):
    """The rows nearest the top and the bottom of an h-row frame that take p from the row past them: `cells` rows of
    the model's mask grid, rounded up (a third of the frame at most)."""
    return min(h // 3, int(math.ceil(cells * h / float(MASK_GRID))))


def carry_to_edges(prob, rows):
    """In place, on each object's probability (k x H x W): the `rows` rows nearest the top take at least row `rows`'s
    p, those nearest the bottom at least row H - 1 - rows's (EDGE_CARRY_CELLS)."""
    if rows <= 0:
        return
    import torch

    prob[:, :rows] = torch.maximum(prob[:, :rows], prob[:, rows : rows + 1])
    prob[:, -rows:] = torch.maximum(prob[:, -rows:], prob[:, -rows - 1 : -rows])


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
    """The segment request, checked and normalised.

    An object's first prompt starts its track (a box or an object point). Every later one is a correction on another
    frame: it refines the mask the track has there, so a background click alone is enough to cut a leak off. Prompts
    on one object's same frame are merged (a frame's inputs replace each other: the first box stays, the points add
    up); the result's prompts are the first one, then the corrections in frame order."""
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
        if not SAFE_NAME.match(name) or name != name.strip() or name.endswith(".") or WINDOWS_DEVICE.match(name):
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
            if j == 0 and box is None and 1 not in labs:
                raise JobError("bad_request", "%s needs a box or at least one object point (the first prompt starts the track)" % where)
            if box is None and not points:
                raise JobError("bad_request", "%s needs a box or a point" % where)
            if f in by_frame:
                q = by_frame[f]
                if q["box"] is None:
                    q["box"] = box
                q["points"].extend(points)
                q["labels"].extend(labs)
            else:
                by_frame[f] = {"frame": f, "box": box, "points": points, "labels": labs}
        entries = list(by_frame.values())
        out_objs.append({"id": oid, "name": name, "prompts": entries[:1] + sorted(entries[1:], key=lambda q: q["frame"])})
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
    # clean: true or absent (the default), false, or {"peak": p, "lo": l}. A part is a region of p > lo, the matte's
    # own lo unless given (the lowest of the matte outputs').
    clean = job.get("clean", True)
    if clean is True or clean is None:
        clean = {}
    if clean is False:
        clean_spec = None
    elif isinstance(clean, dict):
        peak = _num(clean.get("peak", CLEAN_PEAK), "clean.peak")
        if not (0.0 < peak <= 1.0):
            raise JobError("bad_request", "clean.peak must be above 0 and at most 1")
        if clean.get("lo") is not None:
            lo = _num(clean["lo"], "clean.lo")
            if not (0.0 <= lo < peak):
                raise JobError("bad_request", "clean.lo must be at least 0 and below clean.peak")
        else:
            los = [o["lo"] for o in out_specs if o["kind"] == "matte_rgba"]
            lo = min(los) if los else MATTE_LO
        clean_spec = {"peak": peak, "lo": lo}
    else:
        raise JobError("bad_request", 'clean must be true, false or {"peak": p}')
    edge_carry = job.get("edge_carry", True)
    if not isinstance(edge_carry, bool) and edge_carry is not None:
        raise JobError("bad_request", "edge_carry must be true or false")
    return {
        "objects": out_objs,
        "outputs": out_specs,
        "size": size,
        "review": review,
        "stats_path": stats_path,
        "model": job.get("model"),
        "revision": job.get("revision"),
        "device": device,
        "clean": clean_spec,
        "edge_carry": edge_carry is not False,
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


def _moved(m, dx, dy):
    """A bool H x W mask moved by (dx, dy) rounded to whole pixels; what comes in from outside the frame is empty."""
    import torch

    dx, dy = int(round(dx)), int(round(dy))
    h, w = m.shape
    out = torch.zeros_like(m)
    if abs(dx) >= w or abs(dy) >= h:
        return out
    out[max(0, dy) : h + min(0, dy), max(0, dx) : w + min(0, dx)] = m[max(0, -dy) : h + min(0, -dy), max(0, -dx) : w + min(0, -dx)]
    return out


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


# ---------- parts of a matte ----------


def _max3x3(a):
    """The largest value in each pixel's 3x3 neighbourhood of an int64 H x W tensor of values below 2**24: one
    max-pool in float32 (exact there), else four maxima of shifted views."""
    import torch
    import torch.nn.functional as F

    if a.numel() < (1 << 24):
        return F.max_pool2d(a.to(torch.float32)[None, None], 3, 1, 1)[0, 0].to(torch.int64)

    r = a.clone()
    r[:, 1:] = torch.maximum(r[:, 1:], a[:, :-1])
    r[:, :-1] = torch.maximum(r[:, :-1], a[:, 1:])
    c = r.clone()
    c[1:, :] = torch.maximum(c[1:, :], r[:-1, :])
    c[:-1, :] = torch.maximum(c[:-1, :], r[1:, :])
    return c


def label_parts(on):
    """The 8-connected parts of a bool H x W tensor, on its own device: (labels, rounds). labels is int64 H x W, the
    same value on every pixel of a part (the flat index of its last pixel in row order) and -1 off the mask.

    Hooking and pointer jumping over whole-image tensor operations (Shiloach-Vishkin style): a pixel hooks the label
    it points at to the largest label next to it, then every pixel points at what its label points at. Labels only
    grow and always name a pixel of the same part, so the loop ends with one label a part; it takes a few rounds per
    doubling of a part's length, not one round per pixel of it, and needs no cv2 or scipy."""
    import torch

    h, w = on.shape
    n = h * w
    flat = on.reshape(-1)
    off = torch.full((n,), -1, dtype=torch.int64, device=on.device)
    lab = torch.where(flat, torch.arange(n, dtype=torch.int64, device=on.device), off)
    sink = torch.full((1,), -1, dtype=torch.int64, device=on.device)
    rounds = 0
    while True:
        nb = torch.where(flat, _max3x3(lab.view(h, w)).reshape(-1), off)
        up = nb > lab
        if not bool(up.any()):
            return lab.view(h, w), rounds
        rounds += 1
        # hook: what a pixel's label points at takes the largest label next to the pixel (n: a slot nobody reads)
        ext = torch.cat([lab, sink])
        ext.scatter_reduce_(0, torch.where(up, lab, n), torch.where(up, nb, -1), reduce="amax", include_self=True)
        lab = torch.maximum(ext[:n], nb)
        for _ in range(2):
            lab = torch.where(flat, lab.gather(0, lab.clamp(min=0)), off)


class _TorchParts(object):
    """The steps of clean_parts on a GPU (CUDA, MPS): whole-image tensor operations."""

    def bbox(self, m):
        ys = m.any(1).nonzero()
        if ys.numel() == 0:
            return None
        xs = m.any(0).nonzero()
        return int(ys[0]), int(ys[-1]) + 1, int(xs[0]), int(xs[-1]) + 1

    def dilate(self, a):
        import torch.nn.functional as F

        return F.max_pool2d(a[None, None].to(self.half(a)), 3, 1, 1)[0, 0] > 0

    def half(self, a):
        import torch

        return torch.float16 if a.device.type in ("cuda", "mps") else torch.float32

    def same(self, a, b):
        return bool(a.eq(b).all())

    # Reconstruction in half floats: a step is a max-pool and a product, two kernels (as bools it took four).
    def reconstruct(self, seed, mask, chunk):
        import torch.nn.functional as F

        h, w = mask.shape
        m = mask.to(self.half(mask)).view(1, 1, h, w)
        k = (seed & mask).to(m.dtype).view(1, 1, h, w)
        while True:
            before = k
            for _ in range(chunk):
                k = F.max_pool2d(k, 3, 1, 1).mul_(m)
            if bool(k.eq(before).all()):
                return k[0, 0] > 0

    def grow_apart(self, keep, drop, mask, chunk):
        import torch.nn.functional as F

        h, w = mask.shape
        m = mask.to(self.half(mask)).view(1, 1, h, w)
        kf = keep.to(m.dtype).view(1, 1, h, w)
        df = drop.to(m.dtype).view(1, 1, h, w)
        while True:
            k0, d0 = kf, df
            for _ in range(chunk):
                kf = F.max_pool2d(kf, 3, 1, 1).mul_(m).mul_(1 - df)
                df = F.max_pool2d(df, 3, 1, 1).mul_(m).mul_(1 - kf)
            if bool(kf.eq(k0).all()) and bool(df.eq(d0).all()):
                return kf[0, 0] > 0

    def count(self, m):
        return int(m.sum())

    def label(self, on):
        return label_parts(on)

    def stats(self, lab, pv, n):
        import torch

        key = torch.where(lab >= 0, lab, n).reshape(-1)
        area = torch.zeros(n + 1, dtype=torch.int64, device=pv.device).scatter_add_(0, key, torch.ones_like(key))
        cut = torch.zeros(n + 1, dtype=torch.int64, device=pv.device).scatter_add_(0, key, (pv >= CUT).to(torch.int64))
        top = torch.zeros(n + 1, dtype=pv.dtype, device=pv.device).scatter_reduce_(0, key, pv, reduce="amax", include_self=True)
        area[n] = 0
        return key, area, cut, top

    def flat(self, a):
        return a.reshape(-1)

    def where0(self, m, v):
        import torch

        return torch.where(m, v, torch.zeros_like(v))

    def argmax(self, v):
        return int(v.argmax())

    def vmax(self, v):
        return float(v.max())


class _NumpyParts(_TorchParts):
    """The same steps on the CPU, in numpy: torch's CPU kernels for these took 100 times longer here."""

    def bbox(self, m):
        ys = m.any(1).nonzero()[0]
        if ys.size == 0:
            return None
        xs = m.any(0).nonzero()[0]
        return int(ys[0]), int(ys[-1]) + 1, int(xs[0]), int(xs[-1]) + 1

    def dilate(self, a):
        r = a.copy()
        r[:, 1:] |= a[:, :-1]
        r[:, :-1] |= a[:, 1:]
        c = r.copy()
        c[1:, :] |= r[:-1, :]
        c[:-1, :] |= r[1:, :]
        return c

    def same(self, a, b):
        import numpy as np

        return bool(np.array_equal(a, b))

    def reconstruct(self, seed, mask, chunk):
        return _reconstruct_bool(self, seed, mask, chunk)

    def grow_apart(self, keep, drop, mask, chunk):
        return _grow_apart_bool(self, keep, drop, mask, chunk)

    def count(self, m):
        import numpy as np

        return int(np.count_nonzero(m))

    def label(self, on):
        return label_parts_np(on)

    def stats(self, lab, pv, n):
        import numpy as np

        key = np.where(lab >= 0, lab, n).reshape(-1)
        area = np.bincount(key, minlength=n + 1).astype(np.int64)
        cut = np.bincount(key, weights=(pv >= CUT), minlength=n + 1).astype(np.int64)
        top = np.zeros(n + 1, pv.dtype)
        np.maximum.at(top, key, pv)
        area[n] = 0
        return key, area, cut, top

    def where0(self, m, v):
        import numpy as np

        return np.where(m, v, 0)


def reconstruct(ops, seed, mask, chunk=4):
    """The pixels of `mask` 8-connected to `seed` within it (geodesic reconstruction): grow by a pixel, keep inside
    the mask, until nothing changes (checked every `chunk` steps)."""
    return ops.reconstruct(seed, mask, chunk)


def _reconstruct_bool(ops, seed, mask, chunk):
    k = seed & mask
    while True:
        before = k
        for _ in range(chunk):
            k = ops.dilate(k) & mask
        if ops.same(k, before):
            return k


def label_parts_np(on):
    """label_parts in numpy, for the CPU."""
    import numpy as np

    h, w = on.shape
    n = h * w
    flat = on.reshape(-1)
    lab = np.where(flat, np.arange(n, dtype=np.int64), -1)
    rounds = 0
    while True:
        g = lab.reshape(h, w)
        r = g.copy()
        np.maximum(r[:, 1:], g[:, :-1], out=r[:, 1:])
        np.maximum(r[:, :-1], g[:, 1:], out=r[:, :-1])
        c = r.copy()
        np.maximum(c[1:], r[:-1], out=c[1:])
        np.maximum(c[:-1], r[1:], out=c[:-1])
        nb = np.where(flat, c.reshape(-1), -1)
        up = nb > lab
        if not up.any():
            return lab.reshape(h, w), rounds
        rounds += 1
        ext = np.append(lab, -1)
        np.maximum.at(ext, np.where(up, lab, n), np.where(up, nb, -1))
        lab = np.maximum(ext[:n], nb)
        for _ in range(2):
            lab = np.where(flat, lab[np.maximum(lab, 0)], -1)


def grow_apart(keep, drop, mask, ops, chunk=4):
    """Splits `mask` between two seeds by geodesic distance: both grow a pixel at a time inside the mask, `keep` first
    (it wins a tie). Returns keep's share; what neither reaches is in neither."""
    return ops.grow_apart(keep, drop, mask, chunk)


def _grow_apart_bool(ops, keep, drop, mask, chunk):
    while True:
        k0, d0 = keep, drop
        for _ in range(chunk):
            keep = ops.dilate(keep) & mask & ~drop
            drop = ops.dilate(drop) & mask & ~keep
        if ops.same(keep, k0) and ops.same(drop, d0):
            return keep


def clean_parts(prob, present, lo, peak, cut=CUT):
    """Removes, in place, what SAM is unsure of from each object's probability (prob: k x H x W, on its device).

    A part is an 8-connected region of p >= cut (the matte's 50% point: what is seen of it); one whose highest p is
    below `peak` is removed, except the object's largest part on a frame where it is present (present: k bools). The
    faint pixels around (lo < p < cut) go with the part they are nearest to inside p > lo, and those near no part go.
    Parts are not cut at lo: measured on the HCW U-Haul plate, the unsure islands beside the woman's head touch her
    through faint pixels (p 0.05-0.2), so at lo almost nothing came apart.

    The sure parts are found by reconstruction from the pixels of p >= peak within p >= cut: a few whole-image steps.
    Only what that leaves is labelled into parts. The largest part: an unsure one stays when it is larger than every
    part kept; the kept parts are labelled for that only when it is above a 64th of all that is kept (below, 64 kept
    parts could not all be smaller).

    Returns (per object None or {"parts" (removed parts of p >= cut), "px" (pixels of p > lo removed), "area" (pixels
    of p >= cut removed), "peak" (the highest p removed), "box" (the largest removed part's [x0, y0, x1, y1] in frame
    pixels)}, the most label rounds)."""
    on_cpu = prob.device.type == "cpu"
    ops = _NumpyParts() if on_cpu else _TorchParts()
    cut = max(cut, lo)
    out = []
    rounds = 0
    for j in range(prob.shape[0]):
        p = prob[j].numpy() if on_cpu else prob[j]  # numpy shares the tensor's memory: the fill below is in place
        sup = p > lo
        box = ops.bbox(sup)
        if box is None:
            out.append(None)
            continue
        y0, y1, x0, x1 = box
        pc = p[y0:y1, x0:x1]
        sc = sup[y0:y1, x0:x1]
        core = pc >= cut
        sure = reconstruct(ops, pc >= peak, core)
        rest = core & ~sure
        parts = 0
        gone_core = None
        wbox = None
        rb = ops.bbox(rest)
        if rb is not None:
            # the unsure parts, labelled in the box of what is left
            ry0, ry1, rx0, rx1 = rb
            sub = rest[ry0:ry1, rx0:rx1]
            lab, r1 = ops.label(sub)
            rounds = max(rounds, r1)
            n = (ry1 - ry0) * (rx1 - rx0)
            key, area, cutn, top = ops.stats(lab, ops.flat(pc[ry0:ry1, rx0:rx1]), n)
            big = ops.argmax(area)
            a_big = int(area[big])
            kept_px = ops.count(sure)
            keep_big = False
            if present[j]:
                if kept_px == 0 or a_big > kept_px:
                    keep_big = True
                elif a_big * 64 > kept_px:
                    klab, r2 = ops.label(sure)
                    rounds = max(rounds, r2)
                    _, karea, _, _ = ops.stats(klab, ops.flat(pc), sure.shape[0] * sure.shape[1])
                    keep_big = a_big > int(karea.max())
            gone = area > 0
            if keep_big:
                gone[big] = False
            parts = ops.count(gone)
            if parts:
                gsub = gone[key].reshape(sub.shape)
                gone_core = core & False
                gone_core[ry0:ry1, rx0:rx1] = gsub
                sure = core & ~gone_core
                worst = ops.argmax(ops.where0(gone, area))
                wy0, wy1, wx0, wx1 = ops.bbox((key == worst).reshape(sub.shape))
                wbox = [x0 + rx0 + wx0, y0 + ry0 + wy0, x0 + rx0 + wx1, y0 + ry0 + wy1]
            else:
                sure = core
        if gone_core is None:
            keep = reconstruct(ops, sure, sc)
        else:
            keep = grow_apart(sure, gone_core, sc, ops)
        drop = sc & ~keep
        if not ops.count(drop):
            out.append(None)
            continue
        px = ops.count(drop)
        area_cut = ops.count(drop & core)
        top_p = ops.vmax(ops.where0(drop, pc))
        pc[drop] = 0.0
        if wbox is None:
            dy0, dy1, dx0, dx1 = ops.bbox(drop)
            wbox = [x0 + dx0, y0 + dy0, x0 + dx1, y0 + dy1]
        out.append({"parts": parts, "px": px, "area": area_cut, "peak": round(top_p, 3), "box": wbox})
    return out, rounds


# ---------- prompts and corrections ----------


def prompt_kwargs(p, sx, sy):
    """A prompt as add_inputs_to_inference_session takes it, scaled from the prompts' pixels to the frames'."""
    kw = {}
    if p["points"]:
        kw["input_points"] = [[[[x * sx, y * sy] for x, y in p["points"]]]]
        kw["input_labels"] = [[list(p["labels"])]]
    if p["box"] is not None:
        x0, y0, x1, y1 = p["box"]
        kw["input_boxes"] = [[[x0 * sx, y0 * sy, x1 * sx, y1 * sy]]]
    return kw


def _refine_api(model):
    """True when this transformers lets a click refine a tracked frame's mask the way SAM 2's own predictor does
    (add_new_points_or_box on a tracked frame): _run_single_frame_inference takes prev_sam_mask_logits, and
    _batch_encode_memories exists. Its public forward on such a frame uses the memory but drops the frame's mask."""
    import inspect

    try:
        params = inspect.signature(model._run_single_frame_inference).parameters
        return callable(getattr(model, "_batch_encode_memories", None)) and "prev_sam_mask_logits" in params and "point_inputs" in params
    except (AttributeError, TypeError, ValueError):
        return False


def correct_on_track(model, proc, session, obj_id, p, kw, private):
    """A correction on a frame the first pass has tracked: the clicks (and box) refine the mask the track has there.

    "refined": as SAM 2's predictor does with a click on a tracked frame, the frame runs with its memory (the
    conditioning frames and the frames before it in its tracked direction) and its current mask logits as the mask
    prompt next to the clicks; the output becomes a conditioning frame, its memory encoded as a clicked frame's.
    transformers' forward does not pass the mask (prev_sam_mask_logits), so this calls the model's own step.
    "memory": the fallback through the public forward when that step is not there: the clicks with the memory but
    without the frame's mask; the output is then made a conditioning frame."""
    idx = session.obj_id_to_idx(obj_id)
    f = p["frame"]
    proc.add_inputs_to_inference_session(inference_session=session, frame_idx=f, obj_ids=obj_id, **kw)
    tracked = session.frames_tracked_per_obj[idx].get(f)
    reverse = bool(tracked.get("reverse")) if tracked else False
    od = session.output_dict_per_obj[idx]
    prev = od["non_cond_frame_outputs"].get(f)
    if prev is None:
        prev = od["cond_frame_outputs"].get(f)
    how = None
    if private and tracked is not None and prev is not None and prev.get("pred_masks") is not None:
        try:
            logits = prev["pred_masks"].to(session.inference_device).clamp(-32.0, 32.0)
            out = model._run_single_frame_inference(
                inference_session=session,
                frame_idx=f,
                obj_idx=idx,
                batch_size=1,
                is_init_cond_frame=False,
                point_inputs=session.point_inputs_per_obj[idx][f],
                mask_inputs=None,
                reverse=reverse,
                prev_sam_mask_logits=logits,
            )
            session.obj_with_new_inputs = [i for i in session.obj_with_new_inputs if i != obj_id]
            od["non_cond_frame_outputs"].pop(f, None)
            session.store_output(idx, f, output_value=out, is_conditioning_frame=True)
            model._batch_encode_memories(
                inference_session=session,
                frame_idx=f,
                objects_needing_memory_encoding=[idx],
                high_res_masks_for_memory=[out["high_res_masks"]],
                object_score_logits_for_memory=[out["object_score_logits"]],
                is_mask_from_pts_per_obj=[True],
            )
            how = "refined"
        except (TypeError, KeyError, AttributeError) as e:
            log("correction at frame %d: the refining step failed (%s); the public path instead" % (f, e))
            session.obj_with_new_inputs = [obj_id]
    if how is None:
        model(inference_session=session, frame_idx=f, reverse=reverse)
        out = od["non_cond_frame_outputs"].pop(f, None)
        if out is not None:
            od["cond_frame_outputs"][f] = out
        how = "memory" if tracked is not None else "new"
    o = od["cond_frame_outputs"].get(f)
    if o is not None:
        o.pop("high_res_masks", None)
    return how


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
    load_s, reused = engine.ensure(torch, repo, load_revision(repo, spec["revision"]), device, dtype)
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
    carry = edge_carry_rows(H) if spec["edge_carry"] else 0
    writer = ThreadPoolExecutor(max_workers=4, thread_name_prefix="write")
    pending = []
    rows = {o["id"]: {} for o in objects}
    t_prompt = t_refine = t_prop = t_write = t_model = t_post = t_clean = 0.0
    clean_spec = spec["clean"]
    fixes = [(obj, p) for obj in objects for p in obj["prompts"][1:]]
    corrections = []
    pass1_frames = 0
    label_rounds = 0

    def drop_highres(f):
        for od in session.output_dict_per_obj.values():
            for key in ("cond_frame_outputs", "non_cond_frame_outputs"):
                o = od[key].get(f)
                if o is not None:
                    o.pop("high_res_masks", None)

    try:
        with torch.inference_mode():
            # ---- prompts: each object's first prompt on its frame, and that frame run at once (obj_with_new_inputs
            # is overwritten by every add_inputs call, so add -> run, one object at a time)
            t0 = time.perf_counter()
            progress("prompt", 0, len(objects), force=True)
            prompt_frames = []
            for k, obj in enumerate(objects):
                if cancel.is_set():
                    raise Cancelled()
                p = obj["prompts"][0]
                proc.add_inputs_to_inference_session(inference_session=session, frame_idx=p["frame"], obj_ids=obj["id"], **prompt_kwargs(p, sx, sy))
                model(inference_session=session, frame_idx=p["frame"])
                prompt_frames.append(p["frame"])
                progress("prompt", k + 1, len(objects))
            if cuda:
                torch.cuda.synchronize()
            t_prompt = time.perf_counter() - t0

            # ---- corrections: each refines the mask the track already has on its frame. A first pass tracks from
            # the first prompts to the farthest correction (no output), each correction is then added to its frame
            # with that frame's mask, its memory and its tracked direction, as SAM 2's own predictor does with a
            # click on a tracked frame, and becomes a conditioning frame; the propagation below starts afresh.
            if fixes:
                t0 = time.perf_counter()
                first = min(prompt_frames)
                after = [p["frame"] for _, p in fixes if p["frame"] >= first]
                before = [p["frame"] for _, p in fixes if p["frame"] < first]
                legs = []
                if after:
                    legs.append((False, max(after) - first))
                if before:
                    legs.append((True, first - min(before)))
                total_r = sum(k + 1 for _, k in legs) + len(fixes)
                done_r = 0
                progress("refine", 0, total_r, force=True)
                for reverse, k in legs:
                    for out in model.propagate_in_video_iterator(session, start_frame_idx=first, max_frame_num_to_track=k, reverse=reverse):
                        drop_highres(out.frame_idx)
                        if cancel.is_set():
                            raise Cancelled()
                        done_r += 1
                        pass1_frames += 1
                        progress("refine", done_r, total_r)
                private = _refine_api(model)
                for obj, p in sorted(fixes, key=lambda t: t[1]["frame"]):
                    how = correct_on_track(model, proc, session, obj["id"], p, prompt_kwargs(p, sx, sy), private)
                    corrections.append({"object": obj["id"], "frame": p["frame"], "how": how})
                    prompt_frames.append(p["frame"])
                    done_r += 1
                    progress("refine", done_r, total_r)
                # the second pass starts from the conditioning frames alone
                for idx in list(session.output_dict_per_obj):
                    session.output_dict_per_obj[idx]["non_cond_frame_outputs"].clear()
                    session.frames_tracked_per_obj[idx].clear()
                session.obj_with_new_inputs = []
                if cuda:
                    torch.cuda.synchronize()
                t_refine = time.perf_counter() - t0

            # ---- propagation, forward from the earliest prompted frame, then backward from it
            start = min(prompt_frames)
            seen = set()
            # Per pass, the masks (p >= CUT) of the last two frames in the order they came, with each object's
            # centroid: iou with the previous frame and the flicker ("pop") of the middle one need them. The first two
            # frames of the forward pass are kept for the backward pass, which joins them at the start frame.
            window = []
            junction = []
            outputs = spec["outputs"]

            def handle(out, step):
                nonlocal t_clean, label_rounds
                f = out.frame_idx
                drop_highres(f)
                if f in seen:
                    return False
                seen.add(f)
                logits = proc.post_process_masks([out.pred_masks.float()], original_sizes=[[H, W]], binarize=False)[0]
                prob = torch.sigmoid(logits[:, 0])  # k x H x W
                carry_to_edges(prob, carry)
                ids = [int(i) for i in out.object_ids]
                scores = out.object_score_logits.float().reshape(-1)
                # before anything is written or measured: the parts SAM is unsure of go
                dropped = [None] * len(ids)
                if clean_spec is not None:
                    tc = time.perf_counter()
                    dropped, rr = clean_parts(prob, (scores >= 0).tolist(), clean_spec["lo"], clean_spec["peak"])
                    t_clean += time.perf_counter() - tc
                    label_rounds = max(label_rounds, rr)
                m = prob >= CUT
                mf = m.float()[:, None]
                edge = (mf + F.max_pool2d(-mf, 3, 1, 1))[:, 0]  # mask minus its 3x3 erosion
                band = (prob > BAND_LO) & (prob < BAND_HI)
                rws = m.any(2)
                cls = m.any(1)
                bb = _bbox_of(rws, cls)
                colsum = m.sum(1)  # k x W
                rowsum = m.sum(2)  # k x H
                cols = [m.sum((1, 2)), edge.sum((1, 2)), band.sum((1, 2))]
                # the mask's centroid, as sums of its pixels' x and y
                cols.append((colsum * torch.arange(W, device=m.device)).sum(1))
                cols.append((rowsum * torch.arange(H, device=m.device)).sum(1))
                prev = window[-1] if window else None
                prev2 = window[-2] if len(window) > 1 else None
                has_prev = prev is not None and prev[0] == f - step
                has_mid = has_prev and prev2 is not None and prev2[0] == f - 2 * step
                if has_prev:
                    cols.append((m & prev[1]).sum((1, 2)))
                    cols.append((m | prev[1]).sum((1, 2)))
                if has_mid:
                    cols.append(((prev2[1] == m) & (prev[1] != m)).sum((1, 2)))
                # One transfer per frame: counts and the box as int64, the presence logit; widened to float64 on the
                # CPU (MPS has no float64)
                ints = torch.cat([torch.stack(cols, 1).to(torch.int64), bb.to(torch.int64)], 1)
                small = torch.cat([ints.cpu().double(), scores.cpu().double()[:, None]], 1).tolist()
                cents = [(s[3] / s[0], s[4] / s[0]) if s[0] > 0 else None for s in small]
                pops = [None] * len(ids)
                if has_mid:
                    mid = f - step
                    for j, oid in enumerate(ids):
                        # The middle frame's flicker against its neighbours as they are, or moved with the object
                        # (their centroids onto its own), whichever explains more of it: a fast move is not a
                        # flicker. Moving them only matters where the flicker could be flagged at all. Next to a frame
                        # without the object the middle frame is where it enters or leaves: no flicker is measured.
                        raw = int(small[j][7])
                        ca, cm, cb = prev2[2][j], prev[2][j], cents[j]
                        if cm is None or (ca is None) != (cb is None):
                            continue
                        pops[j] = raw
                        if ca is None:
                            continue  # there on this frame alone
                        rm = rows[oid].setdefault(mid, {"f": mid})
                        rm["step_px"] = round(math.hypot(cb[0] - ca[0], cb[1] - ca[1]) / 2.0, 1)
                        if raw >= POP_FLOOR * max(1, rm.get("edge_px") or 0):
                            a = _moved(prev2[1][j], cm[0] - ca[0], cm[1] - ca[1])
                            b = _moved(m[j], cm[0] - cb[0], cm[1] - cb[1])
                            pops[j] = min(raw, int(((a == b) & (prev[1][j] != a)).sum()))
                window.append((f, m, cents))
                if len(window) > 2:
                    window.pop(0)
                if step == 1 and len(junction) < 2:
                    junction.append((f, m, cents))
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
                    c = 5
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
                        if pops[j] is not None:
                            rows[oid].setdefault(f - step, {"f": f - step})["pop_px"] = pops[j]
                        c += 1
                    bx = s[c : c + 4]
                    r["bbox"] = [int(bx[0]), int(bx[1]), int(bx[2]), int(bx[3])] if area > 0 else None
                    dr = dropped[j]
                    if dr:
                        r["dropped_parts"] = dr["parts"]
                        r["dropped_area"] = dr["area"]
                        r["dropped_px"] = dr["px"]
                        r["dropped_peak"] = dr["peak"]
                        r["dropped_box"] = dr["box"]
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
        "refine_s": round(t_refine, 2),
        "propagate_s": round(t_prop, 2),
        "write_s": round(t_write, 2),
        "model_s": round(t_model, 2),
        "post_s": round(t_post, 2),
        "clean_s": round(t_clean, 2),
        "decode_wait_s": round(lazy.load_s, 2),
        "preprocess_s": round(lazy.prep_s, 2),
        "s_per_frame": round((t_prompt + t_refine + t_prop + t_write) / n, 4),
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
        "passes": 2 if fixes else 1,
        "pass1_frames": pass1_frames,
        "corrections": corrections,
        "clean": clean_spec if clean_spec is not None else False,
        "edge_carry_rows": carry,
        "label_rounds_max": label_rounds,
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
        "passes": run["passes"],
        "corrections": corrections,
        "clean": run["clean"],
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


def _gaps(frs, first, last, W, H, area_median):
    """The frames of the absences between `first` and `last` (frs[f] is frame f) that are worth a look: all of them,
    except an absence the object left through the frame's edge and came back from through it."""
    near_x = max(1.0, EXIT_NEAR_CELLS * W / float(MASK_GRID))
    near_y = max(1.0, EXIT_NEAR_CELLS * H / float(MASK_GRID))

    def at_edge(r):
        bb = r.get("bbox")
        if not bb or r.get("area", 0) > EXIT_AREA_SHARE * (area_median or 0):
            return False
        return bb[0] <= near_x or bb[1] <= near_y or bb[2] >= W - near_x or bb[3] >= H - near_y

    out = set()
    if first is None:
        return out
    f = first + 1
    while f < last:
        if frs[f].get("present"):
            f += 1
            continue
        g = f
        while not frs[f].get("present"):
            f += 1
        if not (at_edge(frs[g - 1]) and at_edge(frs[f])):
            out.update(range(g, f))
    return out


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
    islands_min = max(float(ISLANDS_MIN_PX), ISLANDS_MIN_SHARE * W * H)
    gaps = _gaps(frs, first, last, W, H, _median(areas))
    flags = {k: [] for k in FLAG_ORDER}
    for i, r in enumerate(frs):
        f = r["f"]
        fl = []
        if f in gaps:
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
            if r["pop"] >= POP_FLOOR + POP_PER_STEP * (r.get("step_px") or 0.0) and r["pop"] > POP_SPIKE_RATIO * max(pop_med, 1e-6):
                fl.append(("pop_spike", 3.0 + min(0.99, r["pop"] / 10.0)))
        if r.get("present") and r.get("logit") is not None and r["logit"] < FAINT_LOGIT:
            fl.append(("faint", 2.0 + (FAINT_LOGIT - r["logit"]) / FAINT_LOGIT))
        if r.get("dropped_area", 0) >= islands_min:
            fl.append(("islands", 1.0 + min(0.99, r["dropped_area"] / (20.0 * islands_min))))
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
        "dropped": {
            "frames": sum(1 for r in frs if r.get("dropped_parts")),
            "parts": sum(r.get("dropped_parts", 0) for r in frs),
            "area": sum(r.get("dropped_area", 0) for r in frs),
            "px": sum(r.get("dropped_px", 0) for r in frs),
        },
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
        "dropped": s["dropped"],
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
    screen: the written matte's 50% edge in magenta, its soft band (0 < alpha < 1) in cyan, the largest part cleaning
    removed boxed in yellow, labelled f<i> <obj> <flags>."""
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
        gone = frs[f].get("dropped_box") if frs[f].get("dropped_area") else None
        if gone:
            # the largest part cleaning removed: in the crop, boxed in yellow
            x0, y0, x1, y1 = min(x0, gone[0]), min(y0, gone[1]), max(x1, gone[2]), max(y1, gone[3])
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
        if gone:
            gx0, gy0 = int((gone[0] - cx0) * scale), int((gone[1] - cy0) * scale)
            gx1, gy1 = min(tw - 1, int(math.ceil((gone[2] - cx0) * scale))), min(th - 1, int(math.ceil((gone[3] - cy0) * scale)))
            yellow = np.array([255, 220, 0], np.float32)
            rgb[max(0, gy0), max(0, gx0) : gx1 + 1] = yellow
            rgb[gy1, max(0, gx0) : gx1 + 1] = yellow
            rgb[max(0, gy0) : gy1 + 1, max(0, gx0)] = yellow
            rgb[max(0, gy0) : gy1 + 1, gx1] = yellow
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


class _Sink(object):
    """A stream that keeps nothing: where the progress classes draw their bars."""

    def write(self, s):
        return len(s)

    def flush(self):
        pass


def fetch_progress_class(out, every_s=0.5):
    """A real tqdm subclass for snapshot_download's tqdm_class, drawn nowhere: what it counts goes out as JSON
    progress lines, at most one per bar every every_s seconds and one when a bar closes. huggingface_hub drives its
    bars with the whole tqdm interface (thread_map takes its lock, the byte bars get set_description_str,
    set_postfix_str, format_dict and a total that grows), which a stand-in misses."""
    from tqdm import tqdm as base

    class FetchProgress(base):
        def __init__(self, *a, **kw):
            kw.pop("name", None)  # huggingface_hub's own bars take a name; tqdm does not
            kw["file"] = _Sink()
            kw["disable"] = False
            kw.setdefault("mininterval", every_s)
            self._sent = 0.0
            super(FetchProgress, self).__init__(*a, **kw)

        def _send(self, force=False):
            now = time.perf_counter()
            if not force and now - self._sent < every_s:
                return
            self._sent = now
            out.send({"event": "progress", "phase": "download", "done": int(self.n or 0), "total": int(self.total or 0), "unit": str(self.unit or "it"), "what": str(self.desc or "")[:80]})

        def update(self, n=1):
            r = super(FetchProgress, self).update(n)
            self._send()
            return r

        def close(self):
            if not getattr(self, "_closed_sent", False) and getattr(self, "n", None) is not None:
                self._closed_sent = True
                self._send(force=True)
            super(FetchProgress, self).close()

    return FetchProgress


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
    t0 = time.perf_counter()
    try:
        try:
            progress_cls = fetch_progress_class(out)
        except Exception as e:  # no tqdm: the download goes on without progress lines
            log("no progress lines: %s" % e)
            progress_cls = None
        kw = {"tqdm_class": progress_cls} if progress_cls is not None else {}
        path = snapshot_download(repo, revision=args.revision, allow_patterns=["*.json", "*.safetensors"], **kw)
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


def synthetic_clip(d, n=8, size=320, radius=36):
    """n frames over fixed noise: a flat red disc moving left to right in the top half, and a pair of overlapping
    discs, blue over green, moving right to left in the bottom half (boxed as one object, the green one is the leak).
    Returns per frame {"disc", "top", "bottom"}: true masks, and "centres": the disc's, the pair's top and bottom
    discs'."""
    import numpy as np
    from PIL import Image

    rng = np.random.default_rng(7)
    bg = rng.integers(0, 256, (size, size, 3), dtype=np.uint8)
    yy, xx = np.mgrid[0:size, 0:size]
    frames = []
    for i in range(n):
        t = i / float(max(1, n - 1))
        cx = 60 + (size - 120) * t
        cy = 90 + 16 * math.sin(i / 2.0)
        disc = (xx - cx) ** 2 + (yy - cy) ** 2 <= radius**2
        px = size - 60 - (size - 120) * t
        top_c, bottom_c = (px, 205.0), (px, 250.0)
        top = (xx - top_c[0]) ** 2 + (yy - top_c[1]) ** 2 <= 26**2
        bottom = ((xx - bottom_c[0]) ** 2 + (yy - bottom_c[1]) ** 2 <= 26**2) & ~top
        img = bg.copy()
        img[disc] = (230, 70, 40)
        img[top] = (40, 90, 230)
        img[bottom] = (60, 200, 90)
        Image.fromarray(img).save(os.path.join(d, "f_%05d.png" % i))
        frames.append({"disc": disc, "top": top, "bottom": bottom, "centres": ((cx, cy), top_c, bottom_c)})
    return frames


def edge_clip(d, n=8, size=320):
    """n frames over fixed noise (2 px blocks): a flat skin-coloured arm with a round hand, running off the bottom of
    the frame and moving right. Returns per frame {"arm": its true mask, "x": its centre}."""
    import numpy as np
    from PIL import Image

    rng = np.random.default_rng(7)
    bg = np.repeat(np.repeat(rng.integers(0, 256, (size // 2, size // 2, 3), dtype=np.uint8), 2, 0), 2, 1)
    yy, xx = np.mgrid[0:size, 0:size]
    frames = []
    for i in range(n):
        x = 70 + 50 * i / float(max(1, n - 1))
        arm = ((np.abs(xx - x) <= 24) & (yy >= 230)) | ((xx - x) ** 2 + (yy - 220) ** 2 <= 34**2)
        img = bg.copy()
        img[arm] = (205, 150, 120)
        Image.fromarray(img).save(os.path.join(d, "f_%05d.png" % i))
        frames.append({"arm": arm, "x": x})
    return frames


def flags_selfcheck():
    """summarize on made-up frames: an exit and re-entry through the frame's edge is no gap, a vanishing in the middle
    of the frame is; the same outline flicker is a pop_spike on a still object and not on one moving 100 px a frame.
    Returns None or what failed."""
    W, H = 1000, 500

    def frames(n, absent, last_box, first_box, step):
        out = []
        for f in range(n):
            r = {"f": f, "present": f not in absent, "area": 0 if f in absent else 20000, "bbox": None if f in absent else [400, 200, 600, 300]}
            if r["present"]:
                r.update(logit=8.0, edge_px=600, pop_px=6, step_px=step)
            out.append(r)
        out[min(absent) - 1].update(area=300, bbox=last_box)
        out[max(absent) + 1].update(area=300, bbox=first_box)
        out[5].update(pop_px=1500)  # 2.5 px of the outline flicker on frame 5
        for r in out:
            if r.get("pop_px") is not None:
                r["pop"] = r["pop_px"] / float(r["edge_px"])
        return out

    problems = []
    absent = set(range(10, 15))
    s = summarize(frames(20, absent, [450, 490, 520, 500], [470, 488, 530, 500], 0.0), W, H)
    if s["flags"]["gap"]:
        problems.append("an exit and re-entry at the frame's edge was a gap")
    if s["flags"]["pop_spike"] != [5]:
        problems.append("a flicker on a still object was not a pop_spike")
    s = summarize(frames(20, absent, [450, 240, 520, 260], [470, 488, 530, 500], 100.0), W, H)
    if s["flags"]["gap"] != sorted(absent):
        problems.append("vanishing in the middle of the frame was no gap")
    if s["flags"]["pop_spike"]:
        problems.append("a flicker on a fast move was a pop_spike")
    return "; ".join(problems) or None


def clean_selfcheck(device):
    """clean_parts on this device against a made-up probability: a faint far blob goes, a second strong blob and the
    object stay, and an object SAM is unsure of all over keeps its largest part. Returns None or what failed."""
    import numpy as np
    import torch

    h, w = 120, 160
    yy, xx = np.mgrid[0:h, 0:w]

    def blob(x, y, r, peak):
        return peak * np.clip(1.2 - np.hypot(xx - x, yy - y) / float(r), 0, 1).clip(0, 1)

    p = np.zeros((2, h, w), np.float32)
    p[0] = np.maximum.reduce([blob(50, 60, 25, 1.0), blob(140, 20, 8, 0.5), blob(140, 100, 8, 0.95)])
    p[1] = np.maximum(blob(50, 60, 30, 0.6), blob(140, 60, 6, 0.4))
    t = torch.tensor(p, device=device)
    clean_parts(t, [True, True], MATTE_LO, CLEAN_PEAK)
    a = t.cpu().numpy()
    problems = []
    if a[0, 20, 140] != 0:
        problems.append("a faint far blob stayed")
    if a[0, 100, 140] != p[0, 100, 140] or not np.array_equal(a[0, :, :100], p[0, :, :100]):
        problems.append("a sure part changed")
    if a[1, 60, 50] != p[1, 60, 50] or a[1, 60, 140] != 0:
        problems.append("an unsure object lost its largest part, or kept a smaller one")
    return "; ".join(problems) or None


def progress_selfcheck():
    """The fetch progress class driven the way huggingface_hub drives it (its byte bars and its thread map). Returns
    None, what failed, or "skipped" without huggingface_hub's helpers."""
    import logging

    sent = []

    class Out(object):
        def send(self, o):
            sent.append(o)

    try:
        from huggingface_hub.utils.tqdm import _create_progress_bar, hf_thread_map
    except Exception:
        return "skipped"
    try:
        cls = fetch_progress_class(Out(), every_s=0.0)
        bar = _create_progress_bar(cls=cls, log_level=logging.WARNING, name="huggingface_hub.snapshot_download", desc="Downloading", total=0, initial=0, unit="B", unit_scale=True)
        bar.total = 100
        bar.update(40)
        bar.set_description_str("x")
        bar.set_postfix_str("1 MB/s", refresh=False)
        bar.format_dict.get("rate")
        bar.update(60)
        bar.close()
        done = list(hf_thread_map(lambda v: v, [1, 2, 3], desc="Fetching 3 files", max_workers=2, tqdm_class=cls))
    except Exception as e:
        return "%s: %s" % (type(e).__name__, e)
    if done != [1, 2, 3] or not sent or sent[-1].get("done") != 3:
        return "no progress lines"
    return None


def cmd_selftest(args, out):
    """A synthetic clip through the whole helper: a disc followed from a box (iou >= 0.9 on every frame), a pair of
    discs boxed as one and then a background click alone on its bottom disc four frames on (that frame keeps the top
    disc and loses the bottom one, which it keeps without the click: 99% measured), the cleaning, and the fetch progress class.
    Then an arm running off the bottom of the frame: its matte reaches the frame's last row (over at least 60% of the
    arm's width there on every frame: 88% measured, and 31% without edge_carry), and the flags on made-up frames."""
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
        truth = synthetic_clip(frames, n=n)
        (cx, cy), _, _ = truth[3]["centres"]
        r = 36
        (_, (tx, ty), (bx, by)) = truth[1]["centres"]
        (_, _, (fx, fy)) = truth[5]["centres"]
        job = {
            "frames_dir": frames,
            "model": model,
            "objects": [
                {"id": 1, "name": "disc", "prompts": [{"frame": 3, "box": [cx - r - 4, cy - r - 4, cx + r + 4, cy + r + 4]}]},
                {"id": 2, "name": "pair", "prompts": [{"frame": 1, "box": [tx - 30, ty - 30, bx + 30, by + 30]}, {"frame": 5, "points": [[fx, fy + 6]], "labels": [0]}]},
            ],
            "outputs": [{"kind": "soft16", "dir": os.path.join(root, "out"), "base": "{obj}"}],
        }
        if args.device:
            job["device"] = args.device
        t0 = time.perf_counter()
        engine = Engine()
        res = run_job(engine, job, lambda ev: None, threading.Event())
        edge_frames = os.path.join(root, "edge")
        os.makedirs(edge_frames)
        arm = edge_clip(edge_frames, n=n)
        x = arm[3]["x"]
        ejob = {
            "frames_dir": edge_frames,
            "model": model,
            "objects": [{"id": 1, "name": "arm", "prompts": [{"frame": 3, "box": [x - 40, 180, x + 40, 320]}]}],
            "outputs": [{"kind": "soft16", "dir": os.path.join(root, "out"), "base": "{obj}"}],
        }
        if args.device:
            ejob["device"] = args.device
        run_job(engine, ejob, lambda ev: None, threading.Event())
        from PIL import Image

        def mask(name, i):
            with Image.open(os.path.join(root, "out", "%s_%05d.png" % (name, i))) as im:
                return np.asarray(im).astype(np.float32) / 65535.0 >= 0.5

        # the share of the arm's width on the frame's last row that its matte covers, at worst
        reach = min(np.count_nonzero(mask("arm", i)[-1] & arm[i]["arm"][-1]) / float(np.count_nonzero(arm[i]["arm"][-1])) for i in range(n))

        def iou(a, b):
            u = np.count_nonzero(a | b)
            return np.count_nonzero(a & b) / float(u) if u else 1.0

        ious = [iou(mask("disc", i), truth[i]["disc"]) for i in range(n)]
        pair = mask("pair", 5)
        bottom_left = np.count_nonzero(pair & truth[5]["bottom"]) / float(np.count_nonzero(truth[5]["bottom"]))
        top_iou = iou(pair & ~truth[5]["bottom"], truth[5]["top"])
        corrected = bottom_left <= 0.25 and top_iou >= 0.75
        how = [c["how"] for c in res.get("corrections", [])]
        device = res["device"]
        cleaned = clean_selfcheck(device)
        progress = progress_selfcheck()
        flagged = flags_selfcheck()
        ok = min(ious) >= 0.9 and corrected and cleaned is None and progress in (None, "skipped") and reach >= 0.6 and flagged is None
        out.send(
            {
                "ok": ok,
                "iou": round(min(ious), 4),
                "iou_mean": round(sum(ious) / len(ious), 4),
                "correction": {"bottom_left": round(bottom_left, 3), "top_iou": round(top_iou, 3), "how": how, "ok": corrected},
                "clean": cleaned or "ok",
                "frame_edge": {"reach": round(reach, 3), "ok": reach >= 0.6},
                "flags": flagged or "ok",
                "fetch_progress": progress or "ok",
                "model": model,
                "device": device,
                "dtype": res["dtype"],
                "seconds": round(time.perf_counter() - t0, 1),
                "load_s": res["timing"]["load_s"],
            }
        )
        return 0 if ok else 1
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
                out.send({"id": rid, "ok": False, "error": code, "message": msg})
                log("job %s ended: %s" % (rid, code))
                failed = code
            else:
                failed = None
            finally:
                with cond:
                    state["running"] = None
                    state["last"] = time.monotonic()
                    cond.notify_all()
            if failed:
                # Out of the except clause the exception and its frames (the job's tensors) are gone: give their
                # memory back to the GPU now, not when the next job comes (an idle worker held it for minutes). Out of
                # memory also unloads the model, so the next job starts from a clean GPU.
                try:
                    import torch

                    if failed == "out_of_memory":
                        engine.release(torch)
                    gc.collect()
                    if torch.cuda.is_available():
                        torch.cuda.empty_cache()
                except Exception:
                    pass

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
            elif probe.get("ok"):
                # weights fetched since the last ping count at once
                probe["models"] = {name: model_cached(repo) for name, repo in MODEL_IDS.items()}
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
