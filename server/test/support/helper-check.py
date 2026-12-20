"""Checks of chroma_segment.py's SAM 3 logic that need nothing but the standard library: no torch, no model.
Run as: python -I helper-check.py <folder of chroma_segment.py>. Prints {"checks": n} and exits 0 when all hold."""
import fnmatch
import json
import os
import random
import shutil
import sys
import tempfile
import types

sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import chroma_segment as cs  # noqa: E402

checks = 0


def check(cond, what):
    global checks
    checks += 1
    if not cond:
        raise AssertionError(what)


def refuses(job, n, code, part):
    global checks
    checks += 1
    try:
        cs.validate_job(job, n)
    except cs.JobError as e:
        if e.code != code or part not in str(e):
            raise AssertionError("expected %s containing %r, got %s %s" % (code, part, e.code, e))
        return
    raise AssertionError("not refused: %r" % (job,))


# ---- request validation
ok = cs.validate_job({"objects": [{"id": 1, "name": "hand", "text": "  the   hand ", "region": {"box": [0, 0, 50, 50]}, "select": {"mode": "nearest", "point": [10, 10], "n": 2}}]}, 10)
o = ok["objects"][0]
check(o["text"] == "the hand" and ok["text"] is True and ok["max_instances"] == cs.DEFAULT_TEXT_INSTANCES, "a text object is normalised")
check(o["select"]["mode"] == "nearest" and o["select"]["n"] == 2 and o["select"]["frame"] == 0 and o["select"]["implicit"] is False, "select is normalised")
check(ok["edge_carry"] is None, "edge_carry is left to the model's default")
implicit = cs.validate_job({"objects": [{"id": 1, "name": "hand", "text": "hand"}]}, 10)["objects"][0]
check(implicit["select"]["mode"] == "all" and implicit["select"]["implicit"] is True, "no select is keep-all and marked implicit")
check(cs.validate_job({"objects": [{"id": 1, "name": "a", "prompts": [{"frame": 0, "box": [0, 0, 5, 5]}]}]}, 10)["text"] is False, "a box job is not a text job")
refuses({"objects": [{"id": 1, "name": "a", "text": "x"}, {"id": 2, "name": "b", "prompts": [{"frame": 0, "box": [0, 0, 5, 5]}]}]}, 10, "bad_request", "either text objects or box")
refuses({"objects": [{"id": 1, "name": "a", "text": "x", "select": {"mode": "nearest"}}]}, 10, "bad_request", "needs select.point")
refuses({"objects": [{"id": 1, "name": "a", "text": "x", "select": {"mode": "inside"}}]}, 10, "bad_request", "needs select.box")
refuses({"objects": [{"id": 1, "name": "a", "text": "x", "select": {"mode": "ids"}}]}, 10, "bad_request", "needs select.ids")
refuses({"objects": [{"id": 1, "name": "a", "text": "x", "select": {"mode": "sideways"}}]}, 10, "bad_request", "select.mode")
refuses({"objects": [{"id": 1, "name": "a", "text": "x", "prompts": [{"frame": 0, "box": [0, 0, 5, 5]}]}]}, 10, "bad_request", "text and prompts")
refuses({"objects": [{"id": 1, "name": "a", "text": "x"}, {"id": 2, "name": "b", "text": "X"}]}, 10, "bad_request", "given twice")
refuses({"objects": [{"id": 1, "name": "a", "text": "   "}]}, 10, "bad_request", "short phrase")
refuses({"objects": [{"id": 1, "name": "a", "text": "x" * 200}]}, 10, "bad_request", "short phrase")
refuses({"objects": [{"id": 1, "name": "a", "text": "x"}], "max_instances": 99}, 10, "bad_request", "max_instances")
refuses({"objects": [{"id": 1, "name": "a", "text": "x", "select": {"mode": "nearest", "point": [1, 1], "frame": 99}}]}, 10, "bad_request", "outside the 10 frames")
refuses({"objects": [{"id": 1, "name": "a", "text": "x", "region": {"box": [5, 5, 1, 1]}}]}, 10, "bad_request", "x1 > x0")
refuses({"objects": [{"id": 1, "name": "a", "text": "x", "min_score": 2}]}, 10, "bad_request", "min_score")
refuses({"objects": [{"id": 1, "name": "a", "text": "x"}], "outputs": [{"kind": "soft16", "dir": "/tmp/out", "base": "m"}]}, 10, "bad_request", "needs {obj} or {id}")


# ---- choosing instances
def inst(iid, score, c, box=None, frames=(0,)):
    box = box or [c[0] - 10, c[1] - 10, c[0] + 10, c[1] + 10]
    return {"iid": iid, "score": score, "score_max": score, "track_mean": None, "frames": {f: {"box": box, "c": c, "area": 400.0} for f in frames}}


def text_obj(**kw):
    return cs.validate_job({"objects": [dict({"id": 1, "name": "hand", "text": "hand"}, **kw)]}, 10)["objects"][0]


insts = [inst(0, 0.90, [100, 100]), inst(1, 0.95, [300, 100]), inst(2, 0.60, [500, 300])]
ids = lambda r: [i["iid"] for i in r[0]]  # noqa: E731
check(ids(cs.pick_instances(insts, text_obj())) == [0, 1, 2], "all keeps every instance")
check(ids(cs.pick_instances(insts, text_obj(select={"mode": "best", "n": 2}))) == [0, 1], "best keeps the n highest scores, in id order")
check(ids(cs.pick_instances(insts, text_obj(select={"mode": "best"}))) == [1], "best keeps one by default")
check(ids(cs.pick_instances(insts, text_obj(min_score=0.8))) == [0, 1], "min_score drops the weak ones")
kept, dropped = cs.pick_instances(insts, text_obj(min_score=0.8))
check([d[0]["iid"] for d in dropped] == [2] and "min_score" in dropped[0][1], "a dropped instance says why")
check(ids(cs.pick_instances(insts, text_obj(select={"mode": "nearest", "point": [310, 90]}))) == [1], "nearest picks the instance whose mask is nearest the point")
check(ids(cs.pick_instances(insts, text_obj(select={"mode": "nearest", "point": [310, 90], "n": 2}))) == [0, 1], "nearest n=2 takes the two nearest")
check(ids(cs.pick_instances(insts, text_obj(select={"mode": "inside", "box": [400, 200, 600, 400]}))) == [2], "inside keeps the instance whose centre is in the box")
check(ids(cs.pick_instances(insts, text_obj(select={"mode": "inside", "box": [0, 0, 20, 20]}))) == [], "inside keeps nothing when no centre is in the box")
check(ids(cs.pick_instances(insts, text_obj(region={"box": [0, 0, 350, 200]}))) == [0, 1], "a region limits where instances are accepted")
check(ids(cs.pick_instances(insts, text_obj(region={"box": [0, 0, 350, 200]}, select={"mode": "best"}))) == [1], "region first, then select")
check(ids(cs.pick_instances(insts, text_obj(select={"mode": "ids", "ids": [2, 0, 7]}))) == [0, 2], "ids keeps the ones named")
# prompts in half-size pixels are scaled to the frames' pixels
check(ids(cs.pick_instances(insts, text_obj(select={"mode": "nearest", "point": [155, 45]}), 2.0, 2.0)) == [1], "select.point is in the prompts' pixels")
# an instance away on the select frame is judged on its nearest frame
moving = [inst(0, 0.9, [100, 100], frames=(5, 6)), inst(1, 0.9, [400, 100], frames=(0, 1, 2))]
check(ids(cs.pick_instances(moving, text_obj(select={"mode": "nearest", "point": [110, 100], "frame": 0}))) == [0], "an instance not on the frame counts from its nearest frame")
check(cs.text_choice_needed(text_obj(), insts) is True, "several instances and no select: the caller must choose")
check(cs.text_choice_needed(text_obj(), insts[:1]) is False, "one instance needs no choice")
check(cs.text_choice_needed(text_obj(select={"mode": "all"}), insts) is False, "an explicit all is a choice")
view = cs.instance_view(insts[1], 2.0, 2.0, True, "hand")
check(view["layer_name"] == "hand_1" and view["box_first"] == [145, 45, 155, 55] and view["first"] == 0 and view["ranges"] == [[0, 0]], "an instance's view is in the prompts' pixels")

# ---- NMS stand-in
ious = [[1, 0.9, 0.0], [0.9, 1, 0.0], [0.0, 0.0, 1]]
check(cs.greedy_nms(ious, [0.6, 0.8, 0.7], 0.1) == [1, 2], "greedy NMS keeps the higher of two overlapping detections")
check(cs.greedy_nms(ious, [0.6, 0.8, 0.7], 0.95) == [0, 1, 2], "nothing overlaps above 0.95")

# ---- the cache: what a complete SAM 3 snapshot holds
have = lambda *names: (lambda f: f in names)  # noqa: E731
check(cs.snapshot_complete(cs.SAM3_REPO, have("config.json", "model.safetensors", "tokenizer.json", "processor_config.json")), "a full snapshot")
check(cs.snapshot_complete(cs.SAM3_REPO, have("config.json", "model.safetensors", "vocab.json", "video_preprocessor_config.json")), "other tokenizer and processor files count")
check(not cs.snapshot_complete(cs.SAM3_REPO, have("config.json", "model.safetensors", "processor_config.json")), "no tokenizer: incomplete")
check(not cs.snapshot_complete(cs.SAM3_REPO, have("config.json", "tokenizer.json", "processor_config.json")), "no weights: incomplete")
check(cs.snapshot_complete("facebook/sam2.1-hiera-large", have("config.json", "model.safetensors", "processor_config.json")), "SAM 2.1's rule is unchanged")
check(cs.resolve_repo("sam3") == "facebook/sam3" and cs.family_of("facebook/sam3", True) == "text" and cs.family_of("facebook/sam3") == "tracker" and cs.family_of("facebook/sam2.1-hiera-large") == "sam2", "models and their classes")

# ---- SAM 3 is found in either source's cache folder
hubdir = tempfile.mkdtemp(prefix="chroma_seg_hub_")
try:
    def put(repo, rev, names=("config.json", "model.safetensors", "tokenizer.json", "processor_config.json")):
        d = os.path.join(hubdir, "models--" + repo.replace("/", "--"), "snapshots", rev)
        os.makedirs(d)
        for name in names:
            open(os.path.join(d, name), "w").close()
        return d

    check(cs.sam3_snapshot(hub_cache=hubdir) is None, "an empty cache holds no SAM 3")
    other = put(cs.SAM3_REPO, "1" * 40)
    check(cs.sam3_snapshot(hub_cache=hubdir) == other and cs.sam3_snapshot("1" * 40, hub_cache=hubdir) == other, "another complete commit of facebook/sam3")
    meta = put(cs.SAM3_REPO, cs.SAM3_REVISION)
    check(cs.sam3_snapshot(hub_cache=hubdir) == meta, "the pinned commit first")
    check(cs.sam3_snapshot(cs.SAM3_MIRROR_REVISION, hub_cache=hubdir) == meta, "either pinned commit names the same files")
    copy = put(cs.SAM3_MIRROR_REPO, cs.SAM3_MIRROR_REVISION)
    check(cs.sam3_snapshot(hub_cache=hubdir) == copy and cs.sam3_snapshot(cs.SAM3_REVISION, hub_cache=hubdir) == copy, "the public copy's folder")
    check(cs.sam3_snapshot("2" * 40, hub_cache=hubdir) is None, "a commit that is not there")
finally:
    shutil.rmtree(hubdir, ignore_errors=True)


def hub_error(name, status=None, base=Exception):
    e = type(name, (base,), {})("x")
    if status is not None:
        e.response = types.SimpleNamespace(status_code=status)
    return e


gone = type("EntryNotFoundError", (Exception,), {})
check(all(cs.repo_gone(hub_error(n)) for n in ("RepositoryNotFoundError", "RevisionNotFoundError", "GatedRepoError", "RemoteEntryNotFoundError")), "a deleted or gated copy is gone")
check(all(cs.repo_gone(hub_error("HfHubHTTPError", s)) for s in (401, 403, 404, 410, 451)), "so are those answers")
check(not any(cs.repo_gone(hub_error("HfHubHTTPError", s)) for s in (429, 500, 503)), "a busy or broken hub is not")
check(not cs.repo_gone(hub_error("ConnectError")) and not cs.repo_gone(hub_error("LocalEntryNotFoundError", base=gone)), "nor is no network")

# ---- device policy, with a stand-in for torch
cs.sam3_classes = lambda: (True, None)


def fake_torch(vram_gb):
    props = types.SimpleNamespace(total_memory=int(vram_gb * 2**30))
    cuda = types.SimpleNamespace(get_device_properties=lambda i: props)
    return types.SimpleNamespace(cuda=cuda, bfloat16="bf16", float16="fp16", float32="fp32")


t = fake_torch(24)
check(cs.sam3_device_problem(t, "cuda", t.bfloat16) is None, "a 24 GB GPU runs it")
check(cs.sam3_device_problem(fake_torch(12), "cuda", "bf16", "text", 1500) is None, "a 12 GB GPU runs the text model with the state on the GPU")
small = cs.sam3_device_problem(fake_torch(2), "cuda", "bf16", "text")
check(small is not None and small[0] == "sam3_gpu_too_small", "a 2 GB GPU is refused")
fp32 = cs.sam3_device_problem(fake_torch(4), "cuda", "fp32", "text")
check(fp32 is not None and fp32[0] == "sam3_gpu_too_small", "fp32 needs twice the weights' memory: 4 GB is too little")
mps = cs.sam3_device_problem(t, "mps", "fp32")
check(mps is not None and mps[0] == "sam3_device_unsupported" and "Apple" in mps[1], "Apple GPUs are refused")
check(cs.sam3_device_problem(t, "cpu", "fp32") is None, "the CPU is allowed (slowly)")
# the state's memory per object-frame, measured with the real weights: about 4.7 MB for a text job, 1 MB for a box job
check(abs(cs.sam3_need_gb("text", 2, 1000) - cs.sam3_need_gb("text", 2) - 1000 * 4.7 / 1024.0) < 1e-9, "a text job's state is 4.7 MB per instance-frame")
check(abs(cs.sam3_need_gb("tracker", 2, 1000) - cs.sam3_need_gb("tracker", 2) - 1000 * 1.0 / 1024.0) < 1e-9, "a box job's state is 1 MB per object-frame")
eight = cs.sam3_device_problem(fake_torch(8), "cuda", "bf16", "text", 1500)
check(eight is not None and eight[0] == "sam3_gpu_too_small", "8 GB is too little for 1500 instance-frames of text state on the GPU")
check(cs.sam3_device_problem(fake_torch(8), "cuda", "bf16", "text", cs.SAM3_TEXT_STATE_ON_CPU_ABOVE) is None, "8 GB runs a text job at the most state it keeps on the GPU")
check(cs.sam3_device_problem(fake_torch(8), "cuda", "bf16", "tracker", 1500) is None, "8 GB runs a box job with 1500 object-frames on the GPU")
# where a text job keeps its state: the GPU up to 600 instance-frames (75 frames at 8 instances), then the CPU
check(cs.SAM3_TEXT_STATE_ON_CPU_ABOVE == 600 and cs.text_state_device(75, 8, "cuda") == "cuda" and cs.text_state_device(76, 8, "cuda") == "cpu", "the text state moves to the CPU above 600 instance-frames")
check(cs.text_state_device(300, 2, "cuda") == "cuda", "a short job with few instances keeps it on the GPU")
cs.sam3_classes = lambda: (False, "this transformers (5.0) has no Sam3VideoModel")
missing = cs.sam3_device_problem(t, "cuda", "bf16")
check(missing is not None and missing[0] == "sam3_unavailable", "an old transformers is refused")

# ---- a text job writes mattes only when it keeps instances and nothing waits for a choice
check(cs.text_writes_mattes([{"id": 1}], []) is True, "kept instances, no choice pending: mattes are written")
check(cs.text_writes_mattes([{"id": 1}, {"id": 2}], ["ball"]) is False, "needs_choice: no mattes are written")
check(cs.text_writes_mattes([], []) is False, "nothing kept: no mattes")
# a text job's instance ids count up from above the caller's ids: with phrases 1 and 2 and SAM 3 instance ids 5 and 105,
# obj.id * 100 + iid gave both 205; the union layers of a combined run keep the caller's ids
check(cs.first_instance_oid([{"id": 1}, {"id": 2}]) == 3 and cs.first_instance_oid([{"id": 7}, {"id": 3}]) == 8, "instance ids start above every caller id")

# ---- the kernel stand-in's connected components, when this Python has torch and numpy (the helper's runtime does)
try:
    import numpy  # noqa: F401
    import torch
except Exception:
    torch = None
if torch is not None:

    def flood(grid):
        h, w = len(grid), len(grid[0])
        size = [[0] * w for _ in range(h)]
        seen = [[False] * w for _ in range(h)]
        for y in range(h):
            for x in range(w):
                if grid[y][x] and not seen[y][x]:
                    seen[y][x] = True
                    todo, part = [(y, x)], []
                    while todo:
                        a, b = todo.pop()
                        part.append((a, b))
                        for dy in (-1, 0, 1):
                            for dx in (-1, 0, 1):
                                c, d = a + dy, b + dx
                                if 0 <= c < h and 0 <= d < w and grid[c][d] and not seen[c][d]:
                                    seen[c][d] = True
                                    todo.append((c, d))
                    for a, b in part:
                        size[a][b] = len(part)
        return size

    rng = random.Random(4)
    grids = [[[1 if rng.random() < 0.45 else 0 for _ in range(23)] for _ in range(19)] for _ in range(3)]
    labels, counts = cs.component_counts(torch.tensor(grids, dtype=torch.uint8)[:, None])
    check(all(counts[i, 0].tolist() == flood(grids[i]) for i in range(3)), "component_counts gives each pixel its 8-connected part's size, 0 off the mask")
    check(all(int(labels[i, 0, y, x]) == 0 for i in range(3) for y in range(19) for x in range(23) if not grids[i][y][x]), "labels are 0 off the mask")
    lab = labels[0, 0].tolist()
    check(all((lab[y][x] == lab[y][x + 1]) for y in range(19) for x in range(22) if grids[0][y][x] and grids[0][y][x + 1]), "neighbours share a label")

# ---- fetch takes the pinned commit and only SAM3_FILES (never sam3.pt), with stand-ins for huggingface_hub and tqdm
check(cs.SAM3_REVISION == "3c879f39826c281e95690f02c7821c4de09afae7", "the pinned commit")
listing = {"config.json": 25843, "model.safetensors": 3439938512, "processor_config.json": 1712, "tokenizer.json": 3642073, "tokenizer_config.json": 799, "special_tokens_map.json": 588, "vocab.json": 862328, "merges.txt": 524619, "sam3.pt": 3450062241, "README.md": 26038, "LICENSE": 7352, ".gitattributes": 1519}
taken = [f for f in listing if any(fnmatch.fnmatch(f, pat) for pat in cs.SAM3_FILES)]
check(sorted(taken) == sorted(cs.SAM3_FILES) and "sam3.pt" not in taken, "of the repository's files fetch takes SAM3_FILES alone, not sam3.pt")
calls = {}
snap = tempfile.mkdtemp(prefix="helper-check-")
try:
    for f in cs.SAM3_FILES + ("LICENSE",):
        with open(os.path.join(snap, f), "w") as fh:
            fh.write("x")

    def snapshot_download(repo, revision=None, allow_patterns=None, **kw):
        calls.update(kw, repo=repo, revision=revision, allow_patterns=allow_patterns)
        return snap

    class HfApi(object):
        def whoami(self):
            return {"name": "someone"}

        def auth_check(self, repo):
            return None

        def model_info(self, repo, revision=None, files_metadata=False, **kw):
            sib = [types.SimpleNamespace(rfilename=f, size=1, lfs=None) for f in cs.SAM3_FILES]
            return types.SimpleNamespace(siblings=sib)

    hub = types.ModuleType("huggingface_hub")
    hub.snapshot_download, hub.HfApi, hub.get_token = snapshot_download, HfApi, lambda: "stand-in"
    tq = types.ModuleType("tqdm")

    class _Bar(object):
        def __init__(self, *a, **kw):
            pass

    tq.tqdm = _Bar
    sys.modules["huggingface_hub"], sys.modules["tqdm"] = hub, tq
    sent = []
    rc = cs.cmd_fetch(types.SimpleNamespace(model="sam3", revision=None, source="meta"), types.SimpleNamespace(send=lambda o: sent.append(o)))
    check(rc == 0 and calls.get("revision") == cs.SAM3_REVISION and calls.get("allow_patterns") == list(cs.SAM3_FILES) + ["LICENSE"], "fetch asks for the pinned commit and the listed files")
    check(sent[-1].get("verified") is True and sent[-1].get("revision") == cs.SAM3_REVISION, "the fetched files are checked against the hub's listing")
    # the public copy: its own pinned commit, no token
    sent[:] = []
    calls.clear()
    rc = cs.cmd_fetch(types.SimpleNamespace(model="sam3", revision=None, source="mirror"), types.SimpleNamespace(send=lambda o: sent.append(o)))
    check(rc == 0 and calls.get("repo") == cs.SAM3_MIRROR_REPO and calls.get("revision") == cs.SAM3_MIRROR_REVISION and calls.get("token") is False, "the public copy is fetched with no token")

    def missing(*a, **kw):
        raise hub_error("RepositoryNotFoundError", 404)

    hub.HfApi = lambda: types.SimpleNamespace(model_info=missing)
    sent[:] = []
    rc = cs.cmd_fetch(types.SimpleNamespace(model="sam3", revision=None, source="mirror"), types.SimpleNamespace(send=lambda o: sent.append(o)))
    check(rc == 1 and sent[-1]["error"] == "mirror_gone", "a missing copy says so")

    def offline(*a, **kw):
        raise hub_error("ConnectError")

    hub.HfApi = lambda: types.SimpleNamespace(model_info=offline)
    sent[:] = []
    rc = cs.cmd_fetch(types.SimpleNamespace(model="sam3", revision=None, source="mirror"), types.SimpleNamespace(send=lambda o: sent.append(o)))
    check(rc == 1 and sent[-1]["error"] == "fetch_failed", "no network is a failed download, not a missing copy")

    # the hub answering before the download but not the check afterwards: the files are not judged either way
    def flaky(repo, revision=None, files_metadata=False, **kw):
        if files_metadata:
            raise hub_error("ConnectError")
        return types.SimpleNamespace(siblings=[])

    hub.HfApi = lambda: types.SimpleNamespace(model_info=flaky)
    sent[:] = []
    rc = cs.cmd_fetch(types.SimpleNamespace(model="sam3", revision=None, source="mirror"), types.SimpleNamespace(send=lambda o: sent.append(o)))
    check(rc == 0 and sent[-1].get("verified") is None and sent[-1].get("problems") == [] and sent[-1].get("hub_error") == "x", "a hub that cannot be asked after the download leaves verified None with the reason, not a mismatch")
finally:
    sys.modules.pop("huggingface_hub", None)
    sys.modules.pop("tqdm", None)
    shutil.rmtree(snap, ignore_errors=True)

# ---- fetch refuses without a pinned revision, before anything is downloaded
sent = []
out = types.SimpleNamespace(send=lambda o: sent.append(o))
cs.SAM3_REVISION = None
rc = cs.cmd_fetch(types.SimpleNamespace(model="sam3", revision=None, source="meta"), out)
check(rc == 1 and sent[-1]["error"] == "sam3_revision_unset", "fetch sam3 with no revision is refused")
check("hf auth login" in cs.HF_LOGIN_MESSAGE and "https://huggingface.co/facebook/sam3" in cs.HF_ACCESS_MESSAGE and "by hand" in cs.HF_ACCESS_MESSAGE, "the refusal texts say what to do")

# ---- a text job follows an instance first found after frame 0 backward from there (the text pass runs forward)
plan = cs.backward_plan([(101, 0, 0, [1, 1, 5, 5]), (102, 1, 8, [10, 10, 40, 40]), (103, 2, 8, [50, 10, 80, 40]), (104, 3, 5, [0, 0, 9, 9])])
check([f for f, _ in plan] == [5, 8], "instances first found on frame 0 need nothing; the others are grouped by their first frame, earliest first")
check(plan[1][1] == [(102, 1, [10, 10, 40, 40]), (103, 2, [50, 10, 80, 40])], "a group lists its instances by object id with their boxes")
check(cs.backward_plan([(1, 0, 0, [0, 0, 1, 1])]) == [] and cs.backward_plan([]) == [], "no late instance: no backward pass")
if torch is not None:
    import threading

    h = w = 12
    seen_by = {5: range(2, 5), 8: range(3, 8)}  # the frames each seed frame's object is really on, before the seed
    log = {"ensure": [], "inputs": [], "sessions": 0, "iter": []}

    class FakeProc(object):
        video_processor = None

        def init_video_session(self, **kw):
            log["sessions"] += 1
            return types.SimpleNamespace(processed_frames=None, seeds=[])

        def add_inputs_to_inference_session(self, inference_session, frame_idx, obj_ids, input_boxes=None, **kw):
            log["inputs"].append((frame_idx, obj_ids, input_boxes))
            inference_session.seeds.append((frame_idx, obj_ids))

    class FakeTracker(object):
        def __call__(self, inference_session, frame_idx):
            return None

        def propagate_in_video_iterator(self, session, start_frame_idx=0, reverse=False, **kw):
            log["iter"].append((start_frame_idx, reverse))
            ids = [o for _, o in session.seeds]
            for f in range(start_frame_idx, -1, -1) if reverse else range(start_frame_idx, 20):
                masks = torch.full((len(ids), 1, h, w), -9.0)
                scores = torch.full((len(ids),), -8.0)
                for k, oid in enumerate(ids):
                    # the object is on its frames and on the seed frame; empty-but-"present" on frame 0 of the 8-group
                    # (a score above 0 with nothing in the mask: the frame must stay empty)
                    on = f == start_frame_idx or f in seen_by[start_frame_idx]
                    if on:
                        masks[k, 0, 2:6, 3:7] = 9.0
                        scores[k] = 5.0
                    elif f == 0 and start_frame_idx == 8:
                        scores[k] = 5.0
                yield types.SimpleNamespace(frame_idx=f, object_ids=ids, pred_masks=masks, object_score_logits=scores)

    class FakeEngine(object):
        def __init__(self):
            self.model, self.proc = FakeTracker(), FakeProc()

        def ensure(self, torch_, repo, revision, device, dtype, family="sam2"):
            log["ensure"].append((repo, revision, device, family))
            return 0.25, False

    saved_classes = cs.sam3_classes
    cs.sam3_classes = lambda: (True, None)
    try:
        store = {8: {1: "from the text pass"}}
        events = []
        secs, load_s, got = cs.track_backward(
            FakeEngine(), torch, cs.backward_plan([(102, 1, 8, [10, 10, 40, 40]), (103, 2, 8, [50, 10, 80, 40]), (104, 3, 5, [0, 0, 9, 9])]),
            ["f%d.png" % i for i in range(20)], 64, 48, "cpu", torch.float32, "rev", store, [h, w], threading.Event(), lambda *a, **kw: events.append(a),
        )
        check(log["ensure"] == [(cs.SAM3_REPO, "rev", "cpu", "tracker")] and load_s == 0.25, "the box tracker is loaded once, not the text model")
        check(log["sessions"] == 2 and log["iter"] == [(5, True), (8, True)], "one backward pass per seed frame, from the seed, in reverse")
        check(log["inputs"] == [(5, 104, [[[0.0, 0.0, 9.0, 9.0]]]), (8, 102, [[[10.0, 10.0, 40.0, 40.0]]]), (8, 103, [[[50.0, 10.0, 80.0, 40.0]]])], "each instance is prompted with its first frame's box on that frame")
        check(sorted(f for f in store if f != 8 and 1 in store[f]) == [3, 4, 5, 6, 7], "instance 1 has masks on the frames the tracker sees it before frame 8, none on 0-2")
        check(sorted(f for f in store if 3 in store[f]) == [2, 3, 4], "instance 3 (seed 5) has masks on frames 2-4")
        check(store[8] == {1: "from the text pass"} and 2 in store[3], "the seed frame itself stays the text pass's")
        check(0 not in store and 1 not in store, "a frame where the score says present but the mask is empty stays empty (frame 0 of the 8-group)")
        check(got == 5 * 2 + 3 and store[4][1].dtype == torch.float16 and tuple(store[4][1].shape) == (h, w), "frames written: both instances of the 8-group (5 each) and the one of the 5-group (3); fp16 at the mask size")
        check(events[-1] == ("backward", 13, 13), "the progress ends at the frames before the seeds, counted once per pass")
        cancel = threading.Event()
        cancel.set()
        try:
            cs.track_backward(FakeEngine(), torch, cs.backward_plan([(1, 0, 8, [1, 1, 3, 3])]), ["f%d.png" % i for i in range(20)], 64, 48, "cpu", torch.float32, "rev", {}, [h, w], cancel, lambda *a, **kw: None)
            check(False, "a cancelled job stops the backward pass")
        except cs.Cancelled:
            check(True, "a cancelled job stops the backward pass")
    finally:
        cs.sam3_classes = saved_classes

print(json.dumps({"checks": checks}))
