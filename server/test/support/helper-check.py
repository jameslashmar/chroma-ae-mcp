"""Checks of chroma_segment.py's SAM 3 logic that need nothing but the standard library: no torch, no model.
Run as: python -I helper-check.py <folder of chroma_segment.py>. Prints {"checks": n} and exits 0 when all hold."""
import json
import sys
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
cs.sam3_classes = lambda: (False, "this transformers (5.0) has no Sam3VideoModel")
missing = cs.sam3_device_problem(t, "cuda", "bf16")
check(missing is not None and missing[0] == "sam3_unavailable", "an old transformers is refused")

# ---- fetch refuses without a pinned revision, before anything is downloaded
sent = []
out = types.SimpleNamespace(send=lambda o: sent.append(o))
cs.SAM3_REVISION = None
rc = cs.cmd_fetch(types.SimpleNamespace(model="sam3", revision=None), out)
check(rc == 1 and sent[-1]["error"] == "sam3_revision_unset", "fetch sam3 with no revision is refused")
check("hf auth login" in cs.HF_LOGIN_MESSAGE and "https://huggingface.co/facebook/sam3" in cs.HF_ACCESS_MESSAGE and "by hand" in cs.HF_ACCESS_MESSAGE, "the refusal texts say what to do")

print(json.dumps({"checks": checks}))
