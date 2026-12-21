"""chroma_key.py: the CorridorKey helper of chroma-ae-mcp (ae_key).

CorridorKey 2.0 (Corridor Digital's AI keyer, github.com/nikopueringer/CorridorKey2.0) run on this machine's NVIDIA GPU
for one shot at a time. The MCP server (server/src/segment/ck-run.ts) starts it as a background job pinned to one card
and reads JSON lines from it; the installer (ck-install.ts) runs `probe` and `selftest` with it.

    python -I -u chroma_key.py probe    --ck DIR
    python -I -u chroma_key.py selftest --ck DIR [--seconds-limit 600] [--reserve-gb auto|N] [--overshoot 1.3]
    python -I -u chroma_key.py key      --ck DIR --input FRAMES --output DIR --format exr|png16 --temp DIR
                                        [--linear] [--outputs cutout,matte] [--despill 0.5]
                                        [--hint-first FILE] [--hint-dir DIR] [--hint-quality 0.95] [--fps 24]
                                        [--reserve-gb auto|N] [--overshoot 1.3] [--low-vram auto|on|off]
                                        [--review PNG] [--stats JSON] [--name NAME]
    python -I -u chroma_key.py contract            the checks that need neither torch nor a GPU (JSON, for the tests)

DIR is the CorridorKey folder of the install (`<root>/ck`): code/ (the upstream source), lib/ (utils3d), models/, hf/.
Nothing here needs ffmpeg: upstream's infer.py does, so this file imports corridorkey.runtime instead and replaces its
two writers (ExrSequenceWriter, ThreadedVideoWriter) with writers of image sequences that put the frames where the
caller wants them, and count them for the progress events.

stdout carries JSON lines only (upstream's prints, and anything native that writes to file descriptor 1, go to stderr):

    {"event":"phase","phase":"prepare|load|prepass|windows|write|finish"}
    {"event":"progress","phase":"windows|write","done":n,"total":n}
    the LAST line is the answer: {"ok":true, ...} or {"ok":false,"error":CODE,"message":TEXT} with exit code 1.

Error codes: bad_input, cuda_missing, gpu_too_old, weights_missing, import_failed, out_of_memory, cancelled, failed.
SIGTERM (and SIGBREAK on Windows) ends a run as `cancelled`: temporary files inside --temp go; nothing outside it is
deleted (the caller owns the output folder).

Stdlib only at import time: torch, numpy, cv2 and corridorkey are imported inside the commands, so `python -I
chroma_key.py --help` and `contract` work on a bare Python.

Colour (what the person gets):
- --format exr: input frames are read as scene-linear when --linear is given (EXR plates), else as display-coded
  (sRGB) and linearised. The cutout is upstream's EXR path: straight (not premultiplied) scene-linear RGBA, half float,
  despilled, never clamped. The matte is a 16-bit RGBA PNG: white RGB, the matte in alpha.
- --format png16: the cutout is upstream's video render path: straight sRGB-coded 16-bit RGBA PNG, despilled. The matte
  is the same 16-bit RGBA PNG as above. Alpha is never colour-managed in After Effects, so the matte is linear 0..1.
- PNG and JPEG input are read at 8 bits (upstream cv2.IMREAD_COLOR).

VRAM: the card is shared with After Effects. The profile is chosen here, not by upstream's auto mode (which
under-estimated a 1920x1012 shot: estimate 22.5 GB, real peak 28.5 GB): budget = (free memory - reserve) / overshoot,
corridorkey.runtime.select_vram_profile picks the biggest Hann window that fits it, and torch's per-process cap is
set to (total - reserve) / total so a mistake ends in out_of_memory here and not in After Effects. The reserve
defaults to "auto" (15% of the card, 1 to 4 GB; --reserve-gb N overrides it) so that a small card still has room for
the 2.7 GB of weights.
"""

import argparse
import json
import os
import pathlib
import queue
import re
import shutil
import signal
import sys
import threading
import time
import traceback

# Before cv2 is imported anywhere: OpenEXR is off in OpenCV unless this is set when it loads.
os.environ.setdefault("OPENCV_IO_ENABLE_OPENEXR", "1")

HELPER_VERSION = 1
MIN_COMPUTE_CAPABILITY = 8.0
MIN_MEMORY_MIB = 8000  # CK_GPU_REQUIREMENTS in ck-manifest.ts (Jay, 2026-12-21: 8 GB)
FRAME_EXTENSIONS = (".exr", ".png", ".jpg", ".jpeg")
REVIEW_FRAMES = 4
REVIEW_TILE_WIDTH = 480
# The memory left for other programs (After Effects shares the card). "auto" scales with the card: 15% of its memory, never
# below 1 GB or above 4 GB. A fixed 4 GB left a 6 GB card with about 2 GB for torch, less than CorridorKey's 2.7 GB of weights.
RESERVE_AUTO_SHARE = 0.15
RESERVE_AUTO_MIN_GB = 1.0
RESERVE_AUTO_MAX_GB = 4.0
DEFAULT_OVERSHOOT = 1.3

# What the install must hold under <ck>/models: (key, path under models, "file" | "dir", the files a dir must hold).
MODEL_FILES = (
    ("corridorkey", "corridorkey/corridorkey_v2.safetensors", "file", ()),
    ("foundation_stats", "corridorkey/foundation_stats.safetensors", "file", ()),
    ("cradio", "cradio/C-RADIOv4-SO400M", "dir", ("config.json", "model.safetensors")),
    ("moge", "moge/model.pt", "file", ()),
    ("rvm", "rvm/pretrain_rvm_small16_256_204031069.npz", "file", ()),
)

# The synthetic clip of selftest.
SELFTEST_SIZE = (512, 288)
SELFTEST_FRAMES = 8
SELFTEST_PLATE_SRGB = (0.10, 0.62, 0.15)
SELFTEST_MIN_IOU = 0.85
SELFTEST_MAX_OUTSIDE = 0.05


class CkError(Exception):
    """A failure with one of the documented error codes."""

    def __init__(self, code, message):
        Exception.__init__(self, message)
        self.code = code
        self.message = message


class Cancelled(BaseException):
    """Raised by the signal handler: the caller asked us to stop. A BaseException so that no `except Exception` of
    upstream's swallows it."""


# ---------------------------------------------------------------------------------------------------------------------
# protocol: stdout is JSON lines, everything else goes to stderr
# ---------------------------------------------------------------------------------------------------------------------

_OUT = None
_OUT_LOCK = threading.Lock()
_CANCELLED = threading.Event()


def _use_utf8(stream):
    try:
        stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


def protect_stdout():
    """Keeps the real stdout for protocol lines and points file descriptor 1 (and sys.stdout) at stderr, so that upstream's
    prints and native libraries cannot corrupt the protocol."""
    global _OUT
    if _OUT is not None:
        return
    _use_utf8(sys.stderr)
    try:
        sys.stdout.flush()
        saved = os.dup(1)
        _OUT = os.fdopen(saved, "w", encoding="utf-8", newline="\n")
        os.dup2(2, 1)
    except Exception:
        _OUT = sys.stdout
        _use_utf8(_OUT)
    sys.stdout = _Tee()


def emit(obj):
    out = _OUT or sys.stdout
    line = json.dumps(obj, ensure_ascii=True, separators=(",", ":"))
    with _OUT_LOCK:
        try:
            out.write(line + "\n")
            out.flush()
        except Exception:
            pass


def log(msg):
    try:
        sys.stderr.write(str(msg) + "\n")
        sys.stderr.flush()
    except Exception:
        pass


_PHASE = {"name": None}


def phase(name):
    """A phase event, once per change."""
    if _PHASE["name"] != name:
        _PHASE["name"] = name
        emit({"event": "phase", "phase": name})


def check_cancel():
    if _CANCELLED.is_set():
        raise Cancelled()


def _on_signal(signum, _frame):
    _CANCELLED.set()
    # One cancel is enough: a second signal during the clean-up must not raise inside it.
    for name in ("SIGTERM", "SIGBREAK", "SIGINT"):
        sig = getattr(signal, name, None)
        if sig is not None:
            try:
                signal.signal(sig, signal.SIG_IGN)
            except Exception:
                pass
    raise Cancelled()


def install_signals():
    for name in ("SIGTERM", "SIGBREAK"):
        sig = getattr(signal, name, None)
        if sig is not None:
            try:
                signal.signal(sig, _on_signal)
            except Exception:
                pass


# ---------------------------------------------------------------------------------------------------------------------
# pure helpers (no torch, no numpy): the tests run these through `contract`
# ---------------------------------------------------------------------------------------------------------------------


def budget_gb(free_gb, reserve_gb, overshoot):
    """The memory a run may plan for: what is free, less what stays for other programs, divided by how much more the real
    peak was than the estimate (1.3 in the trial). Never negative."""
    return max(0.0, (float(free_gb) - float(reserve_gb)) / max(1.0, float(overshoot)))


def auto_reserve_gb(total_gb):
    """The default reserve: RESERVE_AUTO_SHARE of the card, clamped to 1..4 GB (a 4 GB card keeps 1, a 12 GB card 1.8, a
    24 GB card or more 3.6 to 4)."""
    return max(RESERVE_AUTO_MIN_GB, min(RESERVE_AUTO_MAX_GB, RESERVE_AUTO_SHARE * float(total_gb)))


def resolve_reserve(value, total_gb):
    """The reserve in GB: an explicit --reserve-gb wins; None (the default, "auto") scales with the card."""
    return auto_reserve_gb(total_gb) if value is None else float(value)


def reserve_arg(text):
    """argparse type for --reserve-gb: "auto" is None, anything else a number of GB."""
    if str(text).strip().lower() == "auto":
        return None
    return float(text)


def memory_fraction(total_gb, reserve_gb):
    """torch.cuda.set_per_process_memory_fraction: (total - reserve) / total, never above 1 and never so small that the
    model cannot load on a small card."""
    total = float(total_gb)
    if total <= 0:
        return 1.0
    return max(0.25, min(1.0, (total - float(reserve_gb)) / total))


def pick_profile(shape_hw, frames, budget, mode, select, estimate, chunks, scale, margin_gb):
    """The Hann window for a shot: (chunk, stride, low_vram, estimate_gb, fits).

    `auto` is upstream's select_vram_profile (passed in as `select`), which prefers a bigger window in the low-VRAM mode
    to a smaller one in the normal mode. `on` and `off` force the mode: the biggest chunk in `chunks` whose estimate
    (times `scale`, plus `margin_gb`, as upstream does) fits the budget; when none does, the smallest.
    `estimate(megapixels, frames, low_vram)` is upstream's estimate_peak_vram_gb."""
    megapixels = shape_hw[0] * shape_hw[1] / 1e6
    n = max(1, int(frames))
    if mode == "auto":
        chunk, stride, low, est = select(shape_hw, n, budget)
        fits = est * scale + margin_gb <= budget
        return int(chunk), int(stride), bool(low), float(est), bool(fits)
    low = mode == "on"
    ordered = sorted(chunks, reverse=True)
    for chunk in ordered:
        est = estimate(megapixels, min(chunk, n), low)
        if est * scale + margin_gb <= budget:
            return int(chunk), max(1, int(chunk) // 2), low, float(est), True
    chunk = ordered[-1]
    est = estimate(megapixels, min(chunk, n), low)
    return int(chunk), max(1, int(chunk) // 2), low, float(est), False


def sanitize_name(name):
    """A clip name that is safe in a file name on every platform."""
    text = re.sub(r"[^A-Za-z0-9._ -]+", "_", str(name or "")).strip(" ._-")
    return text[:80] or "clip"


def default_name(input_dir):
    """The folder's name, or its parent's when it is called input, frames or rgb (upstream's raw_clip_name)."""
    norm = os.path.normpath(str(input_dir))
    base = os.path.basename(norm)
    if base.lower() in ("input", "frames", "rgb"):
        base = os.path.basename(os.path.dirname(norm)) or base
    return sanitize_name(base)


def parse_outputs(text):
    """`cutout,matte` to a list in that order; bad_input for anything else."""
    parts = [p.strip().lower() for p in str(text or "").split(",") if p.strip()]
    if not parts:
        raise CkError("bad_input", "--outputs must name cutout, matte or both.")
    for p in parts:
        if p not in ("cutout", "matte"):
            raise CkError("bad_input", "--outputs holds only cutout and matte, not '%s'." % p)
    return [k for k in ("cutout", "matte") if k in parts]


def frame_filename(name, kind, index, ext):
    """`<name>_cutout_00007.exr`: the number is the frame's place in the shot, from 0."""
    return "%s_%s_%05d.%s" % (name, kind, index, ext.lstrip("."))


def output_ext(kind, fmt):
    return "exr" if (kind == "cutout" and fmt == "exr") else "png"


def spread_frames(n, k=REVIEW_FRAMES):
    """Up to k frame numbers spread over a shot of n frames, first and last included."""
    if n <= 0:
        return []
    if n <= k:
        return list(range(n))
    return sorted(set(int(round(i * (n - 1) / float(k - 1))) for i in range(k)))


def grey_value(px, scale=1.0):
    """One pixel of a hint to a single grey value: the alpha of a 4-channel pixel, the luma of a 3-channel one (the same
    weights as cv2's BGR2GRAY), the only channel of a 1-channel one. `px` is in BGR(A) order."""
    n = len(px)
    if n == 4:
        v = px[3]
    elif n == 3:
        v = 0.114 * px[0] + 0.587 * px[1] + 0.299 * px[2]
    elif n in (1, 2):
        v = px[0]
    else:
        raise CkError("bad_input", "A hint image has %d channels." % n)
    return max(0.0, min(1.0, v / float(scale)))


def dtype_scale(dtype_name):
    """What 1.0 is in a hint's pixel type."""
    if dtype_name == "uint8":
        return 255.0
    if dtype_name == "uint16":
        return 65535.0
    return 1.0


def parse_upstream_line(line):
    """Events from one line upstream prints: the prepass, the Hann windows, the window being done."""
    events = []
    text = line.strip()
    if "prepass" in text:
        events.append({"event": "phase", "phase": "prepass"})
    m = re.search(r"Hann stage1:", text)
    if m:
        events.append({"event": "phase", "phase": "windows"})
    m = re.search(r"window (\d+)/(\d+)", text)
    if m:
        events.append({"event": "progress", "phase": "windows", "done": int(m.group(1)), "total": int(m.group(2))})
    return events


def classify_error(exc_name, message):
    """(code, text) for an exception: a card that ran out of memory, missing weights, anything else."""
    low = str(message).lower()
    if "outofmemory" in exc_name.lower() or "out of memory" in low or "cuda error: out of memory" in low:
        return "out_of_memory", (
            "The graphics card ran out of memory. Use a smaller picture (lower the resolution), close other programs "
            "that use the card, or use a card with more memory."
        )
    if exc_name == "FileNotFoundError" and "missing runtime asset" in low:
        return "weights_missing", "A CorridorKey model file is missing: " + str(message).split("\n")[0][:300]
    return "failed", (str(message).strip().split("\n")[0] or exc_name)[:500]


def list_frames(frame_dir):
    """The frame files of a folder, sorted, with one extension: bad_input when there are none or they are mixed."""
    try:
        names = sorted(n for n in os.listdir(frame_dir) if os.path.splitext(n)[1].lower() in FRAME_EXTENSIONS)
    except OSError as e:
        raise CkError("bad_input", "The frames folder cannot be read: %s" % e)
    if not names:
        raise CkError("bad_input", "The frames folder holds no .exr, .png, .jpg or .jpeg frames: %s" % frame_dir)
    exts = set(os.path.splitext(n)[1].lower() for n in names)
    if len(exts) > 1:
        raise CkError("bad_input", "The frames folder mixes %s files: use one kind." % ", ".join(sorted(exts)))
    return [os.path.join(frame_dir, n) for n in names]


def ck_layout(ck):
    """The folders of the install (the same names as ck-install.ts ckLayout)."""
    ck = os.path.abspath(ck)
    models = os.path.join(ck, "models")
    return {
        "dir": ck,
        "code": os.path.join(ck, "code"),
        "lib": os.path.join(ck, "lib"),
        "models": models,
        "hf": os.path.join(ck, "hf"),
        "moge_src": os.path.join(ck, "code", "third_party", "MoGe"),
    }


def model_status(ck):
    """Each model file: present, its size (a folder: the sum of its files), where. weights_ok = all present."""
    lay = ck_layout(ck)
    out = {}
    ok = True
    for key, rel, kind, must in MODEL_FILES:
        p = os.path.join(lay["models"], *rel.split("/"))
        entry = {"path": p, "present": False, "bytes": 0}
        try:
            if kind == "file":
                entry["bytes"] = os.path.getsize(p)
                entry["present"] = entry["bytes"] > 0
            elif os.path.isdir(p):
                total = 0
                have = True
                for m in must:
                    try:
                        total += os.path.getsize(os.path.join(p, m))
                    except OSError:
                        have = False
                entry["bytes"] = total
                entry["present"] = have
        except OSError:
            pass
        ok = ok and entry["present"]
        out[key] = entry
    return out, ok


def setup_paths(ck):
    """What -I leaves out of sys.path: upstream's source, its MoGe, and utils3d (installed from source into lib/)."""
    lay = ck_layout(ck)
    for p in (lay["lib"], lay["moge_src"], lay["code"]):
        if os.path.isdir(p) and p not in sys.path:
            sys.path.insert(0, p)
    os.environ.setdefault("HF_HUB_OFFLINE", "1")
    os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
    os.environ.setdefault("HF_HOME", lay["hf"])
    return lay


def _inside(path, parent):
    try:
        a = os.path.realpath(path)
        b = os.path.realpath(parent)
        return a != b and os.path.commonpath([a, b]) == b
    except Exception:
        return False


def remove_inside(path, parent):
    """Deletes a folder or file, only when it is inside `parent` (never parent itself, never through a link out)."""
    if not path or not os.path.lexists(path) or not _inside(path, parent):
        return False
    try:
        if os.path.islink(path) or os.path.isfile(path):
            os.remove(path)
        else:
            shutil.rmtree(path, ignore_errors=True)
        return True
    except OSError:
        return False


# ---------------------------------------------------------------------------------------------------------------------
# upstream's prints
# ---------------------------------------------------------------------------------------------------------------------


class _Tee(object):
    """sys.stdout while a command runs: lines go to stderr (the log) and the ones we know become phase and progress events."""

    encoding = "utf-8"

    def __init__(self):
        self._buf = ""

    def write(self, s):
        if not isinstance(s, str):
            s = str(s)
        try:
            sys.stderr.write(s)
        except Exception:
            pass
        self._buf += s
        while "\n" in self._buf:
            line, self._buf = self._buf.split("\n", 1)
            for ev in parse_upstream_line(line):
                if ev["event"] == "phase":
                    phase(ev["phase"])
                else:
                    emit(ev)
        check_cancel()
        return len(s)

    def flush(self):
        try:
            sys.stderr.flush()
        except Exception:
            pass

    def isatty(self):
        return False

    def fileno(self):
        return 2


# ---------------------------------------------------------------------------------------------------------------------
# numpy and cv2 are loaded once a command needs them
# ---------------------------------------------------------------------------------------------------------------------

np = None
cv2 = None


def load_numeric():
    global np, cv2
    if np is None:
        import numpy

        np = numpy
    if cv2 is None:
        import cv2 as _cv2

        cv2 = _cv2
        _patch_unicode_paths()


def _patch_unicode_paths():
    """cv2.imread cannot open a path with characters outside the ANSI code page on Windows; upstream's readers use it
    for the input frames, so it is replaced by one that reads the bytes itself for such paths."""
    plain = cv2.imread

    def imread(path, flags=cv2.IMREAD_COLOR):
        p = os.fspath(path)
        if p.isascii():
            return plain(p, flags)
        try:
            data = np.fromfile(p, dtype=np.uint8)
        except OSError:
            return None
        if data.size == 0:
            return None
        return cv2.imdecode(data, flags)

    cv2.imread = imread


def imwrite(path, img, params=None):
    """cv2.imwrite that also takes a path with any characters in it."""
    ext = os.path.splitext(path)[1]
    ok, buf = cv2.imencode(ext, img, params or [])
    if not ok:
        raise RuntimeError("could not encode " + path)
    buf.tofile(path)


def imread_unchanged(path):
    data = np.fromfile(path, dtype=np.uint8)
    if data.size == 0:
        return None
    return cv2.imdecode(data, cv2.IMREAD_UNCHANGED)


# ---------------------------------------------------------------------------------------------------------------------
# hints
# ---------------------------------------------------------------------------------------------------------------------


def to_grey(img):
    """A hint image as one channel: alpha for 4 channels (ae_segment's mattes are white RGB with the matte in alpha),
    luma for 3, the channel itself for 1. 8 and 16-bit images keep their depth, float becomes 16-bit."""
    if img.ndim == 2:
        grey = img
    elif img.shape[2] == 4:
        grey = img[:, :, 3]
    elif img.shape[2] == 3:
        grey = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    else:
        grey = img[:, :, 0]
    if grey.dtype == np.uint8 or grey.dtype == np.uint16:
        return np.ascontiguousarray(grey)
    return np.ascontiguousarray((np.clip(grey.astype(np.float32), 0.0, 1.0) * 65535.0 + 0.5).astype(np.uint16))


def convert_hint(src, dst, native_hw):
    """Converts one hint to a grey PNG. Returns True when it marks anything (some pixel above zero)."""
    img = imread_unchanged(src)
    if img is None:
        raise CkError("bad_input", "The hint image cannot be read: %s" % src)
    if tuple(img.shape[:2]) != tuple(native_hw):
        raise CkError(
            "bad_input",
            "The hint %s is %dx%d but the shot is %dx%d: a hint must have the shot's size."
            % (os.path.basename(src), img.shape[1], img.shape[0], native_hw[1], native_hw[0]),
        )
    grey = to_grey(img)
    imwrite(dst, grey, [cv2.IMWRITE_PNG_COMPRESSION, 1])
    return bool(grey.any())


def convert_hints(first, hint_dir, count, native_hw, work):
    """Single-channel grey PNGs of the hints in <work>/hint, for upstream, which would read a colour matte through BGR2GRAY
    and so ignore its alpha. Returns (first_path, dir_path), each None when not asked for.

    An empty hint is refused (bad_input) before the GPU is used: a first-frame hint with no alpha at all, or a hint folder
    in which every frame is empty, tells the model nothing and would give a minutes-long run with a meaningless matte.
    A folder with some empty frames is fine (the subject may be out of shot for a while)."""
    base = os.path.join(work, "hint")
    first_out = None
    dir_out = None
    if first:
        if not os.path.isfile(first):
            raise CkError("bad_input", "The first-frame hint is not a file: %s" % first)
        os.makedirs(base, exist_ok=True)
        first_out = os.path.join(base, "first.png")
        if not convert_hint(first, first_out, native_hw):
            raise CkError(
                "bad_input",
                "The hint is empty: the hint layer has no alpha at the first frame, so it marks no subject. "
                "Check that the hint layer is visible at the start of the run and has something in it.",
            )
    if hint_dir:
        files = list_frames(hint_dir)
        if len(files) < count:
            raise CkError("bad_input", "The hint folder has %d frames for a shot of %d." % (len(files), count))
        dir_out = os.path.join(base, "frames")
        os.makedirs(dir_out, exist_ok=True)
        marked = 0
        for i in range(count):
            check_cancel()
            if convert_hint(files[i], os.path.join(dir_out, "h_%05d.png" % i), native_hw):
                marked += 1
        if count > 0 and marked == 0:
            raise CkError(
                "bad_input",
                "The hint is empty: none of the %d hint frames has any alpha, so no frame marks a subject. "
                "Check that the hint layer is visible and has something in it during the run." % count,
            )
    return first_out, dir_out


# ---------------------------------------------------------------------------------------------------------------------
# writers: the image-sequence stand-ins for upstream's two writers
# ---------------------------------------------------------------------------------------------------------------------


class _Collector(object):
    """Frames written and the matte's numbers per frame (coverage, semi-transparent share, change since the last frame)."""

    def __init__(self, total, outputs):
        self.total = total
        self.lead = "cutout" if "cutout" in outputs else "matte"
        self.lock = threading.Lock()
        self.written = {}
        self.coverage = {}
        self.semi = {}
        self.delta = {}
        self.prev = None

    def frame_written(self, kind, index):
        with self.lock:
            self.written[kind] = self.written.get(kind, 0) + 1
            n = self.written[kind]
        if kind == self.lead:
            phase("write")
            emit({"event": "progress", "phase": "write", "done": n, "total": self.total})

    def alpha_frame(self, index, a):
        """a: float32 HxW in 0..1. Frames arrive in order."""
        self.coverage[index] = float(a.mean())
        self.semi[index] = float(((a > 0.02) & (a < 0.98)).mean())
        prev = self.prev
        self.delta[index] = float(np.abs(a - prev).mean()) if prev is not None and prev.shape == a.shape else 0.0
        self.prev = a


class _SeqWriter(object):
    """A background thread that writes batches of frames as numbered files. write_many() is upstream's interface."""

    kind = "cutout"

    def __init__(self, directory, name, kind, ext, collector, with_stats, channels):
        self.dir = directory
        self.name = name
        self.kind = kind
        self.ext = ext
        self.col = collector
        self.with_stats = with_stats
        self.channels = channels
        self.index = 0
        self.err = None
        self.q = queue.Queue(maxsize=2)
        os.makedirs(directory, exist_ok=True)
        self.thread = threading.Thread(target=self._worker, daemon=True)
        self.thread.start()

    def write_many(self, frames):
        check_cancel()
        if self.err is not None:
            raise self.err
        arr = np.ascontiguousarray(frames)
        if arr.ndim != 4 or arr.shape[-1] != self.channels:
            raise ValueError("expected NHWC frames with %d channels, got %s" % (self.channels, arr.shape))
        self._put((self.index, arr), raise_on_cancel=True)
        self.index += arr.shape[0]

    def write(self, frame):
        self.write_many(frame[None])

    def _put(self, item, raise_on_cancel=False):
        """queue.put that cannot hang: a worker that has stopped (an error, a cancel) takes nothing more, and a blocking put
        cannot be interrupted by a signal on Windows."""
        while self.thread.is_alive():
            try:
                self.q.put(item, timeout=0.5)
                return
            except queue.Full:
                if raise_on_cancel:
                    check_cancel()
                    if self.err is not None:
                        raise self.err

    def release(self):
        self._put(None)
        self.thread.join(timeout=60)
        if self.err is not None and not _CANCELLED.is_set():
            raise self.err

    def _worker(self):
        try:
            while True:
                item = self.q.get()
                if item is None:
                    return
                first, arr = item
                for j in range(arr.shape[0]):
                    if _CANCELLED.is_set():
                        return
                    i = first + j
                    img, alpha = self.encode(arr[j])
                    path = os.path.join(self.dir, frame_filename(self.name, self.kind, i, self.ext))
                    self.save(path, img)
                    if self.with_stats:
                        self.col.alpha_frame(i, alpha)
                    self.col.frame_written(self.kind, i)
        except BaseException as exc:
            self.err = exc
            # unblock a write_many() waiting on a full queue
            try:
                while True:
                    self.q.get_nowait()
            except Exception:
                pass

    def encode(self, frame):
        raise NotImplementedError

    def save(self, path, img):
        raise NotImplementedError


class CutoutExrWriter(_SeqWriter):
    """Upstream's EXR cutout: float32 BGRA, straight, scene-linear, half float on disk, not clamped (finite)."""

    def encode(self, frame):
        img = np.clip(frame, -65504.0, 65504.0)
        return img, np.clip(frame[..., 3], 0.0, 1.0)

    def save(self, path, img):
        imwrite(path, img, [cv2.IMWRITE_EXR_TYPE, cv2.IMWRITE_EXR_TYPE_HALF, cv2.IMWRITE_EXR_COMPRESSION, cv2.IMWRITE_EXR_COMPRESSION_ZIP])


class CutoutPngWriter(_SeqWriter):
    """Upstream's video-path cutout: uint16 BGRA, straight, sRGB-coded, despilled, as a 16-bit PNG."""

    def encode(self, frame):
        return frame, frame[..., 3].astype(np.float32) / 65535.0

    def save(self, path, img):
        imwrite(path, img, [cv2.IMWRITE_PNG_COMPRESSION, 3])


class MattePngWriter(_SeqWriter):
    """The matte: 16-bit RGBA PNG, white RGB, the matte in alpha. Takes upstream's alpha either way: float32 N,H,W,1 (EXR
    path) or uint16 N,H,W,3 (video path, the matte in all three channels)."""

    def encode(self, frame):
        if frame.dtype == np.uint16:
            a16 = frame[..., 0]
        else:
            a16 = (np.clip(frame[..., 0], 0.0, 1.0) * 65535.0 + 0.5).astype(np.uint16)
        h, w = a16.shape
        img = np.full((h, w, 4), 65535, dtype=np.uint16)
        img[..., 3] = a16
        return img, a16.astype(np.float32) / 65535.0

    def save(self, path, img):
        imwrite(path, img, [cv2.IMWRITE_PNG_COMPRESSION, 3])


class WriterSet(object):
    """The replacements for corridorkey.runtime.ExrSequenceWriter and ThreadedVideoWriter, and the writers they made."""

    def __init__(self, out_dir, name, fmt, total, outputs):
        self.out_dir = out_dir
        self.name = name
        self.fmt = fmt
        self.total = total
        self.outputs = outputs
        self.col = _Collector(total, outputs)
        self.made = {}

    def _make(self, kind, channels):
        # The stats come from the matte when there is one (cheapest), else from the cutout's alpha.
        stats_kind = "matte" if "matte" in self.outputs else "cutout"
        directory = os.path.join(self.out_dir, kind)
        if kind == "matte":
            w = MattePngWriter(directory, self.name, "matte", "png", self.col, stats_kind == "matte", channels)
        elif self.fmt == "exr":
            w = CutoutExrWriter(directory, self.name, "cutout", "exr", self.col, stats_kind == "cutout", channels)
        else:
            w = CutoutPngWriter(directory, self.name, "cutout", "png", self.col, stats_kind == "cutout", channels)
        self.made[kind] = w
        return w

    def exr_factory(self, dir_path, fps, size, *, channels=3, dtype="half", maxsize=2, frame_name="frame"):
        return self._make("cutout" if frame_name == "cutout" else "matte", channels)

    def video_factory(self, path, fps, size, cfg, *, maxsize=2, channels=3, color_trc=None):
        return self._make("cutout" if channels == 4 else "matte", channels)


# ---------------------------------------------------------------------------------------------------------------------
# the review sheet and the stats
# ---------------------------------------------------------------------------------------------------------------------


def _round(values, digits=5):
    return [round(float(v), digits) for v in values]


def build_stats(col, total, width, height, profile, name):
    idx = list(range(total))
    cov = [col.coverage.get(i, 0.0) for i in idx]
    semi = [col.semi.get(i, 0.0) for i in idx]
    delta = [col.delta.get(i, 0.0) for i in idx]
    n = max(1, len(idx))
    return {
        "schema": 1,
        "name": name,
        "frames": total,
        "width": width,
        "height": height,
        "profile": profile,
        "coverage": _round(cov),
        "semi": _round(semi),
        "delta": _round(delta),
        "summary": {
            "coverage_min": round(min(cov), 5) if cov else 0.0,
            "coverage_max": round(max(cov), 5) if cov else 0.0,
            "coverage_mean": round(sum(cov) / n, 5),
            "semi_mean": round(sum(semi) / n, 5),
            "delta_mean": round(sum(delta) / n, 5),
            "delta_max": round(max(delta), 5) if delta else 0.0,
            "empty_frames": sum(1 for c in cov if c < 0.001),
            "full_frames": sum(1 for c in cov if c > 0.999),
        },
    }


def _srgb_to_linear(x):
    return np.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4)


def _linear_to_srgb(x):
    x = np.maximum(x, 0.0)
    return np.where(x <= 0.0031308, x * 12.92, 1.055 * np.power(x, 1.0 / 2.4) - 0.055)


def _checker(h, w, size=48):
    y, x = np.indices((h, w))
    m = (((y // size) + (x // size)) % 2 == 0).astype(np.float32)
    g = m * 0.75 + (1.0 - m) * 0.5
    return np.stack([g, g, g], axis=-1)


def _tile(rgb_srgb):
    """float HxWx3 RGB 0..1 (display) to a BGR uint8 tile no wider than REVIEW_TILE_WIDTH."""
    h, w = rgb_srgb.shape[:2]
    scale = min(1.0, REVIEW_TILE_WIDTH / float(w))
    img = (np.clip(rgb_srgb, 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8)
    if scale < 1.0:
        img = cv2.resize(img, (max(1, int(round(w * scale))), max(1, int(round(h * scale)))), interpolation=cv2.INTER_AREA)
    return img[:, :, ::-1].copy()


def make_review(path, frames, plate_paths, linear_in, out, name, fmt, outputs):
    """A PNG sheet: REVIEW_FRAMES rows spread over the shot, each plate | matte | cutout over a checker (display-referred)."""
    rows = []
    picks = spread_frames(frames)
    for i in picks:
        plate = cv2.imread(plate_paths[i], cv2.IMREAD_UNCHANGED)
        if plate is None:
            raise RuntimeError("plate frame %d cannot be read" % i)
        if plate.ndim == 3 and plate.shape[2] == 4:
            plate = plate[:, :, :3]
        raw = plate[:, :, ::-1].astype(np.float32)
        if plate.dtype == np.uint8:
            raw /= 255.0
        elif plate.dtype == np.uint16:
            raw /= 65535.0
        if linear_in:
            plate_lin = raw
            plate_rgb = np.clip(_linear_to_srgb(raw), 0.0, 1.0)
        else:
            plate_rgb = np.clip(raw, 0.0, 1.0)
            plate_lin = _srgb_to_linear(plate_rgb)
        h, w = plate_rgb.shape[:2]
        bg_lin = _srgb_to_linear(_checker(h, w))
        alpha = None
        fg_lin = None
        if "cutout" in outputs:
            cut = imread_unchanged(os.path.join(out, "cutout", frame_filename(name, "cutout", i, output_ext("cutout", fmt))))
            if cut is not None and cut.ndim == 3 and cut.shape[2] == 4:
                if cut.dtype == np.uint16:
                    rgb = cut[:, :, 2::-1].astype(np.float32) / 65535.0
                    fg_lin = _srgb_to_linear(rgb)
                    alpha = cut[:, :, 3].astype(np.float32) / 65535.0
                else:
                    fg_lin = cut[:, :, 2::-1].astype(np.float32)
                    alpha = np.clip(cut[:, :, 3], 0.0, 1.0).astype(np.float32)
        if alpha is None and "matte" in outputs:
            m = imread_unchanged(os.path.join(out, "matte", frame_filename(name, "matte", i, "png")))
            if m is not None and m.ndim == 3 and m.shape[2] == 4:
                alpha = m[:, :, 3].astype(np.float32) / 65535.0
        if alpha is None:
            raise RuntimeError("no output frame %d to review" % i)
        if fg_lin is None:
            # matte only: the plate through the matte (its own colour, no despill)
            fg_lin = plate_lin
        comp = fg_lin * alpha[..., None] + bg_lin * (1.0 - alpha[..., None])
        comp_srgb = np.clip(_linear_to_srgb(comp), 0.0, 1.0)
        matte_rgb = np.repeat(alpha[..., None], 3, axis=2)
        tiles = [_tile(plate_rgb), _tile(matte_rgb), _tile(comp_srgb)]
        label = "frame %d" % i
        cv2.putText(tiles[0], label, (8, 22), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (0, 0, 0), 3, cv2.LINE_AA)
        cv2.putText(tiles[0], label, (8, 22), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (255, 255, 255), 1, cv2.LINE_AA)
        gap = np.full((tiles[0].shape[0], 4, 3), 40, dtype=np.uint8)
        rows.append(np.concatenate([tiles[0], gap, tiles[1], gap, tiles[2]], axis=1))
    rgap = np.full((4, rows[0].shape[1], 3), 40, dtype=np.uint8)
    sheet = rows[0]
    for r in rows[1:]:
        sheet = np.concatenate([sheet, rgap, r], axis=0)
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    imwrite(path, sheet, [cv2.IMWRITE_PNG_COMPRESSION, 3])


# ---------------------------------------------------------------------------------------------------------------------
# the key run
# ---------------------------------------------------------------------------------------------------------------------


def run_key(o):
    """One shot through CorridorKey. `o` holds the key command's options (see main). Returns the answer's fields."""
    t_start = time.time()
    fmt = o["format"]
    outputs = o["outputs"]
    lay = setup_paths(o["ck"])
    frames = list_frames(o["input"])
    name = sanitize_name(o["name"]) if o.get("name") else default_name(o["input"])
    work = os.path.abspath(o["temp"])
    os.makedirs(work, exist_ok=True)
    out = os.path.abspath(o["output"])
    notes = []
    mine = [os.path.join(work, n) for n in ("hint", "up", "up-out")]
    try:
        phase("prepare")
        load_numeric()
        try:
            import torch
        except Exception as e:
            raise CkError("import_failed", "torch could not be imported: %s" % e)
        if not torch.cuda.is_available():
            raise CkError("cuda_missing", "CorridorKey needs an NVIDIA graphics card with CUDA, and none is available to this process.")
        cc = torch.cuda.get_device_capability(0)
        if cc[0] + cc[1] / 10.0 < MIN_COMPUTE_CAPABILITY:
            raise CkError("gpu_too_old", "CorridorKey needs an NVIDIA RTX 30-series card or newer (compute capability 8.0); this one is %d.%d." % cc)
        status, weights_ok = model_status(o["ck"])
        if not weights_ok:
            missing = [k for k, v in status.items() if not v["present"]]
            raise CkError("weights_missing", "CorridorKey's model files are missing: %s." % ", ".join(missing))
        if not os.path.isdir(os.path.join(lay["code"], "corridorkey")):
            raise CkError("weights_missing", "CorridorKey's code is missing from %s." % lay["code"])
        try:
            import corridorkey.runtime as rt
            import corridorkey.video_io as vio
        except Exception as e:
            raise CkError("import_failed", "CorridorKey's code could not be imported: %s" % e)

        device = torch.cuda.get_device_name(0)
        free_b, total_b = torch.cuda.mem_get_info()
        gib = float(2 ** 30)
        reserve = resolve_reserve(o["reserve_gb"], total_b / gib)
        torch.cuda.set_per_process_memory_fraction(memory_fraction(total_b / gib, reserve), 0)
        torch.cuda.reset_peak_memory_stats()

        # Shape of the shot and the hints, before the model is loaded (cheap, and a wrong hint fails early).
        meta = vio.probe_frame_dir_meta(
            o["input"], num_frames=-1, shape_quantum=128, fps=float(o["fps"]), exr_linear=bool(o["linear"]), model_scale=1.0
        )
        n = int(meta["num_frames"])
        native_hw = tuple(meta["native_hw"])
        first_hint, dir_hint = convert_hints(o.get("hint_first"), o.get("hint_dir"), n, native_hw, work)

        paths = rt.RuntimePaths(
            package_root=pathlib.Path(lay["code"]).resolve(),
            weights=pathlib.Path(status["corridorkey"]["path"]).resolve(),
            foundation_stats=pathlib.Path(status["foundation_stats"]["path"]).resolve(),
            rvm_ckpt=pathlib.Path(status["rvm"]["path"]).resolve(),
            moge_checkpoint=pathlib.Path(status["moge"]["path"]).resolve(),
            cradio_dir=pathlib.Path(status["cradio"]["path"]).resolve(),
        )
        phase("load")
        t_load = time.time()
        model = rt.load_model(paths, device="cuda")
        load_seconds = time.time() - t_load
        check_cancel()

        # The profile: what is free now (the model is loaded; what this process holds counts as available, as upstream
        # does), less the reserve, over the overshoot.
        free_b, total_b = torch.cuda.mem_get_info()
        avail_gb = (free_b + torch.cuda.memory_reserved()) / gib
        budget = budget_gb(avail_gb, reserve, o["overshoot"])
        chunk, stride, low_vram, est, fits = pick_profile(
            tuple(meta["shape_hw"]),
            n,
            budget,
            o["low_vram"],
            rt.select_vram_profile,
            rt.estimate_peak_vram_gb,
            rt._VRAM_PEAK_GB[o["low_vram"] == "on"][0],
            rt._VRAM_MARGIN_SCALE,
            rt._VRAM_MARGIN_GB,
        )
        log("profile: %.1f GB available, budget %.1f GB -> chunk %d stride %d low_vram %s (estimate %.1f GB, fits %s)" % (avail_gb, budget, chunk, stride, low_vram, est, fits))
        if not fits:
            notes.append("Even the smallest window is estimated to need more than the %.1f GB budget: the run may run out of memory." % budget)

        up_temp = os.path.join(work, "up")
        up_out = os.path.join(work, "up-out")
        cfg = rt.InferenceConfig(
            hann_chunk=chunk,
            hann_stride=stride,
            auto_vram=False,
            low_vram=low_vram,
            carry_hint=True,
            hint_quality=float(o["hint_quality"]),
            frame_dir_fps=float(o["fps"]),
            frame_dir_linear=bool(o["linear"]),
            despill_strength=float(o["despill"]),
            output_format="exr" if fmt == "exr" else "video",
            exr_dtype="half",
            outputs=set(("cutout" if k == "cutout" else "alpha") for k in outputs),
            temp_dir=pathlib.Path(up_temp),
        )
        writers = WriterSet(out, name, fmt, n, outputs)
        rt.ExrSequenceWriter = writers.exr_factory
        rt.ThreadedVideoWriter = writers.video_factory
        phase("prepass")
        rt.run_inference(
            model,
            o["input"],
            up_out,
            cfg,
            vio.WriterConfig(),
            initial_hint_path=first_hint,
            hint_video_path=dir_hint,
        )
        check_cancel()
        peak_gb = torch.cuda.max_memory_reserved() / gib

        # Every frame there?
        result_outputs = {}
        for kind in outputs:
            ext = output_ext(kind, fmt)
            d = os.path.join(out, kind)
            have = [f for f in os.listdir(d) if f.startswith("%s_%s_" % (name, kind)) and f.endswith("." + ext)] if os.path.isdir(d) else []
            if len(have) < n:
                raise RuntimeError("only %d of %d %s frames were written" % (len(have), n, kind))
            result_outputs[kind] = {
                "dir": d,
                "first": 0,
                "count": n,
                "ext": ext,
                "pattern": "%s_%s_%%05d.%s" % (name, kind, ext),
            }
        height, width = native_hw
        phase("finish")
        profile = {
            "chunk": chunk,
            "stride": stride,
            "low_vram": low_vram,
            "mode": o["low_vram"],
            "budget_gb": round(budget, 2),
            "estimate_gb": round(est, 2),
            "fits": fits,
        }
        stats_path = o.get("stats")
        if stats_path:
            try:
                os.makedirs(os.path.dirname(os.path.abspath(stats_path)), exist_ok=True)
                with open(stats_path, "w", encoding="utf-8", newline="\n") as f:
                    json.dump(build_stats(writers.col, n, width, height, profile, name), f, separators=(",", ":"))
            except Exception as e:
                notes.append("The stats file could not be written: %s" % e)
                stats_path = None
        review_path = o.get("review")
        if review_path:
            try:
                make_review(review_path, n, meta["frame_paths"], bool(o["linear"]), out, name, fmt, outputs)
            except Exception as e:
                log(traceback.format_exc())
                notes.append("The review sheet could not be made: %s" % e)
                review_path = None
        return {
            "ok": True,
            "name": name,
            "format": fmt,
            "frames": n,
            "width": width,
            "height": height,
            "outputs": result_outputs,
            "chunk": chunk,
            "stride": stride,
            "low_vram": low_vram,
            "budget_gb": round(budget, 2),
            "estimate_gb": round(est, 2),
            "vram_peak_gb": round(peak_gb, 2),
            "load_seconds": round(load_seconds, 1),
            "seconds": round(time.time() - t_start, 1),
            "review_path": review_path,
            "stats_path": stats_path,
            "device": device,
            "notes": notes,
        }
    finally:
        for p in mine:
            remove_inside(p, work)


# ---------------------------------------------------------------------------------------------------------------------
# commands
# ---------------------------------------------------------------------------------------------------------------------


def _version(*dists):
    try:
        from importlib import metadata
    except Exception:
        return None
    for d in dists:
        try:
            return metadata.version(d)
        except Exception:
            continue
    return None


def cmd_probe(a):
    lay = ck_layout(a.ck)
    status, weights_ok = model_status(a.ck)
    info = {
        "ok": True,
        "helper": HELPER_VERSION,
        "python": sys.version.split()[0],
        "platform": sys.platform,
        "ck": lay["dir"],
        "code_present": os.path.isdir(os.path.join(lay["code"], "corridorkey")),
        "moge_present": os.path.isdir(lay["moge_src"]),
        "utils3d_present": os.path.isdir(os.path.join(lay["lib"], "utils3d")),
        "weights": status,
        "weights_ok": weights_ok,
        "hf_home": os.environ.get("HF_HOME") or lay["hf"],
        "transformers": _version("transformers"),
        "numpy": _version("numpy"),
        "opencv": _version("opencv-python", "opencv-python-headless", "opencv-contrib-python"),
        "cuda_visible_devices": os.environ.get("CUDA_VISIBLE_DEVICES"),
    }
    try:
        import torch
    except Exception as e:
        info.update({"ok": False, "error": "import_failed", "message": "torch could not be imported: %s" % e})
        return info
    info["torch"] = torch.__version__
    info["cuda_version"] = getattr(torch.version, "cuda", None)
    info["cuda_available"] = bool(torch.cuda.is_available())
    info["device"] = None
    info["device_count"] = 0
    if info["cuda_available"]:
        try:
            info["device_count"] = torch.cuda.device_count()
            info["device"] = torch.cuda.get_device_name(0)
            cc = torch.cuda.get_device_capability(0)
            info["compute_capability"] = "%d.%d" % cc
            free_b, total_b = torch.cuda.mem_get_info()
            info["free_mb"] = int(free_b // 2 ** 20)
            info["total_mb"] = int(total_b // 2 ** 20)
            info["gpu_ok"] = (cc[0] + cc[1] / 10.0) >= MIN_COMPUTE_CAPABILITY and info["total_mb"] >= MIN_MEMORY_MIB
        except Exception as e:
            # CUDA says it is there but the card cannot be asked (a bad CUDA_VISIBLE_DEVICES, a driver in trouble).
            info["cuda_available"] = False
            info["cuda_error"] = str(e)[:300]
    return info


def synth_frame(i, w=SELFTEST_SIZE[0], h=SELFTEST_SIZE[1]):
    """Frame i of the selftest clip: (display-coded RGB float HxWx3, true alpha HxW). A grey disc with a soft edge
    drifting 3 px a frame over a green screen."""
    yy, xx = np.indices((h, w)).astype(np.float32)
    cx, cy, r = w / 2.0 - 10 + 3.0 * i, h / 2.0, 80.0
    d = np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2)
    alpha = np.clip((r - d) / 4.0 + 0.5, 0.0, 1.0).astype(np.float32)
    rng = np.random.RandomState(7 + i)
    plate = np.empty((h, w, 3), dtype=np.float32)
    for c in range(3):
        plate[..., c] = SELFTEST_PLATE_SRGB[c]
    plate *= (1.0 + 0.06 * (yy / h - 0.5))[..., None]
    plate += rng.normal(0.0, 0.004, plate.shape).astype(np.float32)
    shade = 0.30 + 0.35 * ((xx - (cx - r)) / (2 * r)).clip(0.0, 1.0)
    disc = np.stack([shade * 1.0, shade * 0.9, shade * 0.85], axis=-1).astype(np.float32)
    img = disc * alpha[..., None] + plate * (1.0 - alpha[..., None])
    return np.clip(img, 0.0, 1.0), alpha


def cmd_selftest(a):
    """Keys the synthetic clip and checks the matte: the disc found (IoU of alpha > 0.5), the screen clear."""
    lay = ck_layout(a.ck)
    t0 = time.time()
    load_numeric()
    base = os.path.join(lay["dir"], "selftest", "run-%d" % os.getpid())
    inp = os.path.join(base, "in", "clip")
    os.makedirs(inp, exist_ok=True)
    try:
        truth = []
        for i in range(SELFTEST_FRAMES):
            img, alpha = synth_frame(i)
            imwrite(os.path.join(inp, "f_%05d.png" % i), (img[:, :, ::-1] * 255.0 + 0.5).astype(np.uint8), [cv2.IMWRITE_PNG_COMPRESSION, 1])
            truth.append(alpha)
        o = {
            "ck": a.ck,
            "input": inp,
            "output": os.path.join(base, "out"),
            "format": "png16",
            "linear": False,
            "outputs": ["matte"],
            "despill": 0.5,
            "hint_first": None,
            "hint_dir": None,
            "hint_quality": 0.95,
            "fps": 24.0,
            "temp": os.path.join(base, "tmp"),
            "reserve_gb": a.reserve_gb,
            "overshoot": a.overshoot,
            "low_vram": "auto",
            "review": None,
            "stats": None,
            "name": "selftest",
        }
        res = run_key(o)
        ious = []
        outside = []
        for i in range(SELFTEST_FRAMES):
            m = imread_unchanged(os.path.join(base, "out", "matte", frame_filename("selftest", "matte", i, "png")))
            if m is None or m.ndim != 3 or m.shape[2] != 4:
                raise RuntimeError("the selftest matte frame %d is missing" % i)
            got = m[:, :, 3].astype(np.float32) / 65535.0
            want = truth[i] > 0.5
            have = got > 0.5
            union = float(np.logical_or(want, have).sum())
            ious.append(float(np.logical_and(want, have).sum()) / union if union else 1.0)
            # away from the disc's edge: truth below 0.001 and not within a few pixels of it
            far = cv2.dilate((truth[i] > 0.001).astype(np.uint8), np.ones((15, 15), np.uint8)) == 0
            outside.append(float(got[far].mean()))
        iou = sum(ious) / len(ious)
        leak = sum(outside) / len(outside)
        seconds = round(time.time() - t0, 1)
        answer = {
            "ok": True,
            "iou": round(iou, 4),
            "outside_alpha": round(leak, 4),
            "seconds": seconds,
            "vram_peak_gb": res["vram_peak_gb"],
            "device": res["device"],
            "chunk": res["chunk"],
            "low_vram": res["low_vram"],
        }
        limit = float(a.seconds_limit)
        if iou < SELFTEST_MIN_IOU or leak > SELFTEST_MAX_OUTSIDE:
            answer.update({"ok": False, "error": "failed", "message": "The test clip was keyed badly: overlap %.2f (needs %.2f), alpha outside the subject %.3f (at most %.2f)." % (iou, SELFTEST_MIN_IOU, leak, SELFTEST_MAX_OUTSIDE)})
        elif seconds > limit:
            answer.update({"ok": False, "error": "failed", "message": "The test clip took %.0f s, more than the %.0f s allowed: this card is too slow or busy." % (seconds, limit)})
        return answer
    finally:
        remove_inside(base, lay["dir"])
        sd = os.path.join(lay["dir"], "selftest")
        try:
            os.rmdir(sd)
        except OSError:
            pass


def cmd_key(a):
    o = {
        "ck": a.ck,
        "input": a.input,
        "output": a.output,
        "format": a.format,
        "linear": bool(a.linear),
        "outputs": parse_outputs(a.outputs),
        "despill": a.despill,
        "hint_first": a.hint_first,
        "hint_dir": a.hint_dir,
        "hint_quality": a.hint_quality,
        "fps": a.fps,
        "temp": a.temp,
        "reserve_gb": a.reserve_gb,
        "overshoot": a.overshoot,
        "low_vram": a.low_vram,
        "review": a.review,
        "stats": a.stats,
        "name": a.name,
    }
    if not 0.0 <= o["despill"] <= 1.0:
        raise CkError("bad_input", "--despill must be between 0 and 1.")
    if not 0.0 <= o["hint_quality"] <= 1.0:
        raise CkError("bad_input", "--hint-quality must be between 0 and 1.")
    if o["fps"] <= 0 or (o["reserve_gb"] is not None and o["reserve_gb"] < 0) or o["overshoot"] < 1.0:
        raise CkError("bad_input", "--fps must be above 0, --reserve-gb at least 0 and --overshoot at least 1.")
    if not os.path.isdir(o["input"]):
        raise CkError("bad_input", "The frames folder does not exist: %s" % o["input"])
    return run_key(o)


def cmd_contract(a):
    """Checks of the pure helpers, for the tests (no torch, no numpy)."""
    checks = []

    def eq(label, got, want):
        checks.append({"label": label, "ok": got == want, "got": got, "want": want})

    eq("budget", budget_gb(30.0, 4.0, 1.3), 20.0)
    eq("budget floor", budget_gb(2.0, 4.0, 1.3), 0.0)
    eq("budget overshoot below 1", budget_gb(10.0, 0.0, 0.5), 10.0)
    eq("fraction", round(memory_fraction(32.0, 4.0), 4), 0.875)
    eq("fraction small card", memory_fraction(4.0, 4.0), 0.25)
    eq("fraction unknown", memory_fraction(0.0, 4.0), 1.0)
    eq("auto reserve 4 GB card", auto_reserve_gb(4.0), 1.0)
    eq("auto reserve 6 GB card", auto_reserve_gb(6.0), 1.0)
    eq("auto reserve 12 GB card", round(auto_reserve_gb(12.0), 2), 1.8)
    eq("auto reserve 32 GB card", auto_reserve_gb(32.0), 4.0)
    eq("auto reserve explicit wins", resolve_reserve(2.0, 32.0), 2.0)
    eq("auto reserve default", resolve_reserve(None, 32.0), 4.0)
    eq("reserve arg", (reserve_arg("auto"), reserve_arg("2.5")), (None, 2.5))
    # a 6 GB card keeps 5 GB for torch under auto, above CorridorKey's 2.7 GB of weights (the old fixed 4 GB gave 2)
    eq("fraction 6 GB card auto", round(memory_fraction(6.0, auto_reserve_gb(6.0)) * 6.0, 2), 5.0)

    table = {False: 2.0, True: 1.0}

    def est(mp, frames, low):
        return table[low] * frames / 8.0 * mp

    sel_calls = []

    def sel(shape, n, b):
        sel_calls.append((tuple(shape), n, b))
        return 40, 20, True, 7.5

    eq("pick auto", pick_profile((1024, 1024), 96, 12.0, "auto", sel, est, (8, 24, 80), 1.1, 0.3), (40, 20, True, 7.5, True))
    eq("auto passes the shape", sel_calls, [((1024, 1024), 96, 12.0)])
    eq("pick auto does not fit", pick_profile((1024, 1024), 96, 2.0, "auto", sel, est, (8, 24, 80), 1.1, 0.3)[4], False)
    # est(1.048576, chunk, low) = 2 * chunk/8 * 1.048576 normal, half that low-vram
    eq("pick off", pick_profile((1024, 1024), 96, 8.0, "off", sel, est, (8, 24, 80), 1.1, 0.3)[:3], (24, 12, False))
    eq("pick on", pick_profile((1024, 1024), 96, 8.0, "on", sel, est, (8, 24, 80), 1.1, 0.3)[:3], (24, 12, True))
    eq("pick short shot", pick_profile((1024, 1024), 5, 8.0, "off", sel, est, (8, 24, 80), 1.1, 0.3)[:3], (80, 40, False))
    eq("pick nothing fits", pick_profile((1024, 1024), 96, 0.1, "off", sel, est, (8, 24, 80), 1.1, 0.3)[0:3], (8, 4, False))
    eq("pick nothing fits flag", pick_profile((1024, 1024), 96, 0.1, "off", sel, est, (8, 24, 80), 1.1, 0.3)[4], False)

    # An empty hint is refused before the GPU is used (needs numpy and cv2: skipped on a bare Python).
    try:
        load_numeric()
        have_numeric = True
    except Exception:
        have_numeric = False
    if have_numeric:
        import tempfile

        hint_work = tempfile.mkdtemp(prefix="ck_contract_")
        try:
            hd = os.path.join(hint_work, "h")
            os.makedirs(hd)
            blank = np.zeros((8, 8, 4), np.uint8)
            some = blank.copy()
            some[2:6, 2:6, 3] = 255
            imwrite(os.path.join(hd, "a_0.png"), blank)
            imwrite(os.path.join(hd, "a_1.png"), some)
            imwrite(os.path.join(hd, "e_0.png"), blank)
            imwrite(os.path.join(hd, "e_1.png"), blank)

            def hint_error(first, folder, count):
                try:
                    convert_hints(first, folder, count, (8, 8), os.path.join(hint_work, "w"))
                    return "no error"
                except CkError as e:
                    return e.code + ": " + e.message[:24]

            eq("hint first empty", hint_error(os.path.join(hd, "a_0.png"), None, 0), "bad_input: The hint is empty: the h")
            eq("hint first fine", hint_error(os.path.join(hd, "a_1.png"), None, 0), "no error")
            only_blank = os.path.join(hint_work, "blank")
            os.makedirs(only_blank)
            imwrite(os.path.join(only_blank, "b_0.png"), blank)
            imwrite(os.path.join(only_blank, "b_1.png"), blank)
            eq("hint folder all empty", hint_error(None, only_blank, 2), "bad_input: The hint is empty: none ")
            eq("hint folder some empty", hint_error(None, hd, 2), "no error")
        finally:
            shutil.rmtree(hint_work, ignore_errors=True)

    eq("sanitize", sanitize_name('a:b*c?"d<e>f|g'), "a_b_c_d_e_f_g")
    eq("sanitize empty", sanitize_name("  .. "), "clip")
    eq("sanitize keeps", sanitize_name("Shot 04_5h-v2.1"), "Shot 04_5h-v2.1")
    eq("default name", default_name(os.path.join("jobs", "key_ab12", "input")), "key_ab12")
    eq("default name plain", default_name(os.path.join("x", "plate01")), "plate01")
    eq("outputs", parse_outputs("matte,cutout"), ["cutout", "matte"])
    try:
        parse_outputs("fg")
        eq("outputs bad", "no error", "bad_input")
    except CkError as e:
        eq("outputs bad", e.code, "bad_input")
    eq("filename", frame_filename("shot", "cutout", 7, "exr"), "shot_cutout_00007.exr")
    eq("filename matte", frame_filename("shot", "matte", 123456, ".png"), "shot_matte_123456.png")
    eq("ext cutout exr", output_ext("cutout", "exr"), "exr")
    eq("ext cutout png", output_ext("cutout", "png16"), "png")
    eq("ext matte exr", output_ext("matte", "exr"), "png")
    eq("spread 96", spread_frames(96), [0, 32, 63, 95])
    eq("spread 3", spread_frames(3), [0, 1, 2])
    eq("spread 1", spread_frames(1), [0])
    eq("spread 0", spread_frames(0), [])

    eq("grey alpha", grey_value([10, 20, 30, 255], 255.0), 1.0)
    eq("grey alpha 0", grey_value([255, 255, 255, 0], 255.0), 0.0)
    eq("grey white rgb", round(grey_value([255, 255, 255], 255.0), 4), 1.0)
    eq("grey luma", round(grey_value([0, 255, 0], 255.0), 3), 0.587)
    eq("grey red", round(grey_value([0, 0, 255], 255.0), 3), 0.299)
    eq("grey one", grey_value([32768], 65535.0) > 0.49, True)
    eq("scale", [dtype_scale("uint8"), dtype_scale("uint16"), dtype_scale("float32")], [255.0, 65535.0, 1.0])

    eq("window line", parse_upstream_line("      window 2/5 [16:96]"), [{"event": "progress", "phase": "windows", "done": 2, "total": 5}])
    eq("prepass line", parse_upstream_line("    RVM continuous prepass: T=96"), [{"event": "phase", "phase": "prepass"}])
    eq("stage line", parse_upstream_line("    Hann stage1: chunk=80, stride=40, windows=2"), [{"event": "phase", "phase": "windows"}])
    eq("other line", parse_upstream_line("  Auto VRAM"), [])

    eq("oom class", classify_error("OutOfMemoryError", "CUDA out of memory. Tried to allocate 2 GiB")[0], "out_of_memory")
    eq("oom text", classify_error("RuntimeError", "CUDA error: out of memory")[0], "out_of_memory")
    eq("oom advice", "resolution" in classify_error("RuntimeError", "out of memory")[1], True)
    eq("missing asset", classify_error("FileNotFoundError", "missing runtime asset(s): x")[0], "weights_missing")
    eq("other error", classify_error("ValueError", "bad\nmore"), ("failed", "bad"))

    lay = ck_layout(os.path.join("r", "ck"))
    eq("layout", [os.path.basename(lay[k]) for k in ("code", "lib", "models", "hf")], ["code", "lib", "models", "hf"])
    eq("moge path", os.path.relpath(lay["moge_src"], lay["code"]).replace("\\", "/"), "third_party/MoGe")
    status, ok = model_status(os.path.join("no", "such", "ck"))
    eq("weights absent", (ok, sorted(status)), (False, ["corridorkey", "cradio", "foundation_stats", "moge", "rvm"]))
    eq("inside", (_inside(os.path.join("a", "b", "c"), os.path.join("a", "b")), _inside(os.path.join("a", "b"), os.path.join("a", "b"))), (True, False))

    bad = [c for c in checks if not c["ok"]]
    if bad:
        return {"ok": False, "error": "failed", "message": "%d of %d contract checks failed" % (len(bad), len(checks)), "failed": bad}
    return {"ok": True, "checks": len(checks)}


# ---------------------------------------------------------------------------------------------------------------------
# entry point
# ---------------------------------------------------------------------------------------------------------------------


class _Parser(argparse.ArgumentParser):
    def error(self, message):
        # The caller reads JSON, not usage text.
        emit({"ok": False, "error": "bad_input", "message": message})
        log(self.format_usage())
        os._exit(1)


def build_parser():
    p = _Parser(prog="chroma_key.py", description="CorridorKey 2.0 for chroma-ae-mcp (see the module's docstring).")
    sub = p.add_subparsers(dest="cmd", required=True, parser_class=_Parser)
    s = sub.add_parser("probe", help="the machine, the install and the model files; loads no model")
    s.add_argument("--ck", required=True, help="the CorridorKey folder (<root>/ck)")
    s = sub.add_parser("selftest", help="keys a synthetic clip and checks the matte")
    s.add_argument("--ck", required=True)
    s.add_argument("--seconds-limit", type=float, default=600.0, dest="seconds_limit")
    s.add_argument("--reserve-gb", type=reserve_arg, default=None, dest="reserve_gb", help="GB left for other programs; default auto (15%% of the card, 1 to 4 GB)")
    s.add_argument("--overshoot", type=float, default=DEFAULT_OVERSHOOT)
    s = sub.add_parser("key", help="key one shot")
    s.add_argument("--ck", required=True)
    s.add_argument("--input", required=True, help="a folder of frames (exr, png or jpg)")
    s.add_argument("--output", required=True, help="writes <output>/cutout and <output>/matte")
    s.add_argument("--format", required=True, choices=("exr", "png16"))
    s.add_argument("--linear", action="store_true", help="the input frames are scene-linear (EXR plates)")
    s.add_argument("--outputs", default="cutout,matte", help="cutout, matte or both (comma separated)")
    s.add_argument("--despill", type=float, default=0.5)
    s.add_argument("--hint-first", dest="hint_first", default=None)
    s.add_argument("--hint-dir", dest="hint_dir", default=None)
    s.add_argument("--hint-quality", dest="hint_quality", type=float, default=0.95)
    s.add_argument("--fps", type=float, default=24.0)
    s.add_argument("--temp", required=True, help="a folder for scratch files; the helper deletes only what it made in it")
    s.add_argument("--reserve-gb", type=reserve_arg, default=None, dest="reserve_gb", help="GB left for other programs; default auto (15%% of the card, 1 to 4 GB)")
    s.add_argument("--overshoot", type=float, default=DEFAULT_OVERSHOOT)
    s.add_argument("--low-vram", dest="low_vram", choices=("auto", "on", "off"), default="auto")
    s.add_argument("--review", default=None, help="a PNG sheet of frames spread over the shot")
    s.add_argument("--stats", default=None, help="a JSON file with the matte's numbers per frame and the profile")
    s.add_argument("--name", default=None, help="the clip name in the output file names")
    sub.add_parser("contract", help="checks of the pure helpers (no torch)")
    return p


def main(argv=None):
    _use_utf8(sys.stderr)
    args = build_parser().parse_args(argv)
    protect_stdout()
    install_signals()
    commands = {"probe": cmd_probe, "selftest": cmd_selftest, "key": cmd_key, "contract": cmd_contract}
    code = 0
    try:
        if args.cmd == "contract":
            answer = commands["contract"](args)
        else:
            if hasattr(args, "ck"):
                setup_paths(args.ck)
            answer = commands[args.cmd](args)
        if not answer.get("ok", False):
            code = 1
    except Cancelled:
        answer = {"ok": False, "error": "cancelled", "message": "cancelled"}
        code = 1
    except CkError as e:
        answer = {"ok": False, "error": e.code, "message": e.message}
        code = 1
    except BaseException as e:
        log(traceback.format_exc())
        c, text = classify_error(type(e).__name__, str(e))
        answer = {"ok": False, "error": c, "message": text}
        code = 1
    if _CANCELLED.is_set() and answer.get("error") != "cancelled":
        answer = {"ok": False, "error": "cancelled", "message": "cancelled"}
        code = 1
    emit(answer)
    try:
        sys.stderr.flush()
    except Exception:
        pass
    # Not sys.exit: a CUDA teardown or a writer thread must not keep a finished helper alive.
    os._exit(code)


if __name__ == "__main__":
    main()
