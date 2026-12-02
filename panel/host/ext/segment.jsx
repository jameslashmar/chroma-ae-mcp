// panel/host/ext/segment.jsx
//
// Host functions for ae_segment. Every name starts with "segment" because other groups add functions to the same
// object.
//
// - segmentRead (read): the '<name> SEG <obj>' layers of a run and their sequences; every layer that looks like an
//   ae_segment layer (any name), and the occluder's own layers ('<x> FG' matted by '<x> MATTE', '<x> EDGE',
//   '<x> REFLECTIONS'), which the render leaves out of the shot it segments
// - segmentApply (guarded write): imports one matte sequence per object (numbered order, the comp's frame rate and
//   pixel shape, straight alpha) into the project folder 'Chroma MCP', and adds '<name> SEG <obj>' layers at the top
//   of the comp, switched off, starting at the run's first frame; with replace_existing the run's earlier SEG
//   layers (and their sequences when nothing else uses them) go first
// - segmentFootageIn (read): how many footage items still read files inside each folder (an old run's folder is
//   deleted from disk only when none do)
//
// Rules:
// - ES3 only: no let, const, class, arrow functions, template strings, or chained ternaries.
// - Reads never change time, selection, solo, resolution or the active item.
// - Writes check the guard first, validate everything that can fail before A.withUndo, and open and close the
//   undo group in the same call.

(function (G) {
  var A = G.__chromaAe;
  if (!A) {
    return;
  }

  var SEG = " SEG ";
  var MAX_OBJECTS = 16;
  var MAX_LIST = 500;

  function fail(kind, message) {
    var e = new Error(message);
    e.__kind = kind;
    throw e;
  }

  function assertGuard(expect) {
    if (!expect || expect.project_path === undefined) fail("guard", "Mutation refused: no expect.project_path given.");
    var g = A.checkGuard({ expect: expect });
    if (!g.ok) fail("guard", "Target guard refused mutation: the open project or comp does not match expect. Stop and re-read state.");
  }

  function requireComp(id) {
    var item = null;
    try {
      item = app.project.itemByID(id);
    } catch (e) {
      item = null;
    }
    if (!item || !(item instanceof CompItem)) fail("not_found", "No CompItem with id " + id);
    return item;
  }

  function isNum(v) {
    return typeof v === "number" && isFinite(v);
  }

  function startsWith(s, prefix) {
    return String(s).substring(0, prefix.length) === prefix;
  }

  function fileOf(item) {
    try {
      if (item && item.file) return item.file.fsName;
    } catch (e) {}
    try {
      if (item && item.mainSource && item.mainSource.file) return item.mainSource.file.fsName;
    } catch (e2) {}
    return null;
  }

  function sourceInfo(layer) {
    var src = null;
    try {
      src = layer.source;
    } catch (e) {
      src = null;
    }
    if (!src || !(src instanceof FootageItem)) return null;
    var fr = null;
    try {
      fr = src.frameRate;
    } catch (e2) {
      fr = null;
    }
    var dur = null;
    try {
      dur = src.duration;
    } catch (e3) {
      dur = null;
    }
    var frames = null;
    if (isNum(fr) && fr > 0 && isNum(dur)) frames = Math.round(dur * fr);
    return { id: src.id, name: src.name, file: fileOf(src), frame_rate: fr, frames: frames };
  }

  function brief(l) {
    return { index: l.index, id: l.id, name: l.name, enabled: l.enabled === true };
  }

  // The layers of one run: '<name> SEG <obj>'.
  function runLayers(comp, name) {
    var out = [];
    var prefix = name + SEG;
    for (var i = 1; i <= comp.numLayers; i++) {
      var l = comp.layer(i);
      if (startsWith(l.name, prefix) && String(l.name).length > prefix.length) out.push(l);
    }
    return out;
  }

  function layerNamed(comp, name) {
    for (var i = 1; i <= comp.numLayers; i++) {
      if (comp.layer(i).name === name) return comp.layer(i);
    }
    return null;
  }

  function matteOf(l) {
    try {
      return l.trackMatteLayer ? l.trackMatteLayer : null;
    } catch (e) {
      return null;
    }
  }

  // The occluder's sets: '<x> FG' track-matted by '<x> MATTE', with '<x> EDGE' and '<x> REFLECTIONS' when there.
  function occluderLayers(comp) {
    var out = [];
    var suffix = " FG";
    for (var i = 1; i <= comp.numLayers && out.length < MAX_LIST; i++) {
      var fg = comp.layer(i);
      var n = String(fg.name);
      if (n.length <= suffix.length || n.substring(n.length - suffix.length) !== suffix) continue;
      var base = n.substring(0, n.length - suffix.length);
      var mt = layerNamed(comp, base + " MATTE");
      var tm = matteOf(fg);
      if (!mt || !tm || tm.id !== mt.id) continue;
      out.push(brief(fg));
      out.push(brief(mt));
      var ed = layerNamed(comp, base + " EDGE");
      if (ed) out.push(brief(ed));
      var rf = layerNamed(comp, base + " REFLECTIONS");
      if (rf) out.push(brief(rf));
    }
    return out;
  }

  function rootFolderNamed(name) {
    for (var i = 1; i <= app.project.numItems; i++) {
      var it = app.project.item(i);
      if (it instanceof FolderItem && it.name === name && it.parentFolder === app.project.rootFolder) return it;
    }
    return null;
  }

  // args: { comp_id, name?, folder_name? }. Changes nothing.
  A.segmentRead = function (args) {
    var comp = requireComp(args.comp_id);
    var out = { num_layers: comp.numLayers, layers: [], seg_layers: [], occluder_layers: occluderLayers(comp), folder: null };
    var i;
    if (args.name !== undefined && args.name !== null && String(args.name) !== "") {
      var name = String(args.name);
      var mine = runLayers(comp, name);
      for (i = 0; i < mine.length; i++) {
        var l = mine[i];
        var row = brief(l);
        row.obj = String(l.name).substring(name.length + SEG.length);
        row.locked = l.locked === true;
        row.start_time = l.startTime;
        row.source = sourceInfo(l);
        out.layers.push(row);
      }
    }
    for (i = 1; i <= comp.numLayers && out.seg_layers.length < MAX_LIST; i++) {
      var s = comp.layer(i);
      if (String(s.name).indexOf(SEG) > 0 && sourceInfo(s) !== null) out.seg_layers.push(brief(s));
    }
    if (args.folder_name) {
      var f = rootFolderNamed(String(args.folder_name));
      if (f) out.folder = { id: f.id, name: f.name };
    }
    return out;
  };

  // A PNG sequence from its first frame: numbered order (placeholders for missing frames, as AE's Import dialog
  // does), the comp's frame rate and pixel shape, straight alpha.
  function importSequence(first, fps, pixelAspect) {
    var io = new ImportOptions(first);
    io.sequence = true;
    io.forceAlphabetical = false;
    var seq = app.project.importFile(io);
    try {
      seq.mainSource.conformFrameRate = fps;
    } catch (eFr) {}
    try {
      seq.mainSource.alphaMode = AlphaMode.STRAIGHT;
    } catch (eAm) {}
    try {
      if (isNum(pixelAspect) && pixelAspect > 0) seq.pixelAspect = pixelAspect;
    } catch (ePa) {}
    return seq;
  }

  // A time on the comp's frame grid when it is within a hundredth of a frame of it. A layer that starts even a hair
  // after a frame is off on that frame: 0.2917 s for frame 7 at 24 fps (7/24 rounded) showed every matte a frame late.
  function onFrameGrid(comp, t) {
    var fr = comp.frameRate;
    if (!isNum(fr) || fr <= 0) return t;
    var k = Math.round(t * fr);
    if (Math.abs(t * fr - k) < 0.01) return k / fr;
    return t;
  }

  // args: { comp_id, name, objects: [{ obj, first_file, frames }], fps, start_time (exact: first frame / fps),
  // pixel_aspect, replace_existing, folder_name, expect }
  A.segmentApply = function (args) {
    assertGuard(args.expect);
    var comp = requireComp(args.comp_id);
    var name = String(args.name || "");
    if (!name) fail("bad_args", "name is empty");
    if (!isNum(args.fps) || args.fps <= 0) fail("bad_args", "fps is not a number > 0");
    if (!isNum(args.start_time)) fail("bad_args", "start_time is not a number");
    var objs = args.objects;
    if (!objs || !objs.length) fail("bad_args", "objects is empty");
    if (objs.length > MAX_OBJECTS) fail("bad_args", "At most " + MAX_OBJECTS + " objects");
    var files = [];
    var i;
    for (i = 0; i < objs.length; i++) {
      var o = objs[i];
      if (!o || !o.obj) fail("bad_args", "objects[" + i + "] has no obj");
      var f = new File(String(o.first_file || ""));
      if (!f.exists) fail("not_found", "The first matte frame of '" + o.obj + "' is not on disk: " + o.first_file);
      files.push(f);
    }
    var old = runLayers(comp, name);
    if (old.length && args.replace_existing !== true) {
      var names = [];
      for (i = 0; i < old.length && i < 8; i++) names.push("'" + old[i].name + "'");
      fail("bad_args", names.join(", ") + " already in the comp: pass replace_existing, or another name.");
    }
    for (i = 0; i < old.length; i++) {
      if (old[i].locked) fail("bad_args", "'" + old[i].name + "' is locked.");
    }
    var folderName = String(args.folder_name || "Chroma MCP");
    var startTime = onFrameGrid(comp, args.start_time);
    var result = null;
    A.withUndo("Chroma AE MCP: segment", function () {
      var removedLayers = [];
      var removedItems = [];
      var k;
      for (k = 0; k < old.length; k++) {
        var src = null;
        try {
          src = old[k].source;
        } catch (eS) {
          src = null;
        }
        removedLayers.push(old[k].name);
        old[k].remove();
        // Its sequence too, when nothing else uses it.
        if (src && src instanceof FootageItem && src.usedIn && src.usedIn.length === 0) {
          removedItems.push({ name: src.name, file: fileOf(src) });
          src.remove();
        }
      }
      var folder = rootFolderNamed(folderName);
      var created = false;
      if (!folder) {
        folder = app.project.items.addFolder(folderName);
        created = true;
      }
      var layers = [];
      var sequences = [];
      // The first object ends up on top.
      for (k = objs.length - 1; k >= 0; k--) {
        var label = name + SEG + objs[k].obj;
        var seq = importSequence(files[k], args.fps, args.pixel_aspect);
        seq.name = label;
        try {
          seq.parentFolder = folder;
        } catch (eF) {}
        var l = comp.layers.add(seq);
        l.name = label;
        l.startTime = startTime;
        l.enabled = false;
        sequences.unshift({ obj: objs[k].obj, id: seq.id, name: seq.name, file: fileOf(seq), frames: Math.round(seq.duration * args.fps) });
        layers.unshift({ obj: objs[k].obj, id: l.id, name: l.name });
      }
      for (k = 0; k < layers.length; k++) {
        for (var j = 1; j <= comp.numLayers; j++) {
          if (comp.layer(j).id === layers[k].id) layers[k].index = j;
        }
      }
      result = {
        layers: layers,
        sequences: sequences,
        removed_layers: removedLayers,
        removed_items: removedItems,
        replaced: old.length > 0,
        folder: { id: folder.id, name: folder.name, created: created }
      };
    });
    return result;
  };

  function norm(p) {
    var s = String(p).replace(/\\/g, "/");
    if ($.os && String($.os).indexOf("Windows") >= 0) s = s.toLowerCase();
    if (s.length && s.charAt(s.length - 1) !== "/") s = s + "/";
    return s;
  }

  // args: { folders: [path] }. Changes nothing. counts[i]: the footage items whose file is inside folders[i].
  A.segmentFootageIn = function (args) {
    var folders = args.folders;
    if (!folders || !folders.length) fail("bad_args", "folders is empty");
    var want = [];
    var counts = [];
    var i;
    for (i = 0; i < folders.length && i < 50; i++) {
      want.push(norm(folders[i]));
      counts.push(0);
    }
    for (i = 1; i <= app.project.numItems; i++) {
      var it = app.project.item(i);
      if (!(it instanceof FootageItem)) continue;
      var p = fileOf(it);
      if (p === null) continue;
      var q = norm(p);
      q = q.substring(0, q.length - 1);
      for (var k = 0; k < want.length; k++) {
        if (startsWith(q, want[k])) counts[k]++;
      }
    }
    return { counts: counts };
  };
})($.global);
