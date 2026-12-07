// panel/host/ext/segment.jsx
//
// Host functions for ae_segment. Every name starts with "segment" because other groups add functions to the same
// object.
//
// - segmentRead (read): the '<name> SEG <obj>' layers of a run and their sequences; every layer of ours (a sequence
//   in a run folder with the tool's marker: a user's layer that only has ' SEG ' in its name is not listed, so the
//   render never switches it off), and the occluder's own layers ('<x> FG' matted by '<x> MATTE', '<x> EDGE',
//   '<x> REFLECTIONS'), which the render leaves out of the shot it segments
// - segmentApply (guarded write, all or nothing): imports one matte sequence per object (numbered order, the comp's
//   frame rate and pixel shape, straight alpha) into the project folder 'Chroma MCP', and adds '<name> SEG <obj>'
//   layers at the top of the comp, switched off, starting exactly on the run's first frame. With replace_existing an
//   earlier layer of the same object gets the new sequence in place (it keeps its effects and track-matte users);
//   the run's other earlier layers, and sequences nothing reads any more, go (last, after everything that can fail).
//   Only layers showing a sequence of ours (its run folder has the tool's marker) count as the run's, and only when
//   the object part of the name is exactly the object's (run 'a SEG b' with object 'c' is not run 'a' with object
//   'b SEG c'): a user's layer that shares the name is never touched.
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

  var MARKER = ".chroma-segment.json";

  // Where a layer's sequence of ours is: { dir: the run folder (it has the tool's marker), obj: the object's folder
  // name }, or null. The file sits in <run folder>/<obj>/. A layer of the user's that only shares the name is null.
  function runPlaceOf(l) {
    var src = null;
    try {
      src = l.source;
    } catch (e) {
      src = null;
    }
    if (!src || !(src instanceof FootageItem)) return null;
    var path = fileOf(src);
    if (!path) return null;
    var parts = String(path).replace(/\\/g, "/").split("/");
    if (parts.length < 3) return null;
    var obj = parts[parts.length - 2];
    parts.length = parts.length - 2;
    var dir = parts.join("/");
    try {
      if (new File(dir + "/" + MARKER).exists === true) return { dir: dir, obj: obj };
    } catch (e2) {}
    return null;
  }

  // True when a layer shows a sequence this tool wrote.
  function isOurs(l) {
    return runPlaceOf(l) !== null;
  }

  // The run name a marker holds ("name": the marker is one flat JSON object and ExtendScript has no JSON parser), or
  // null when it has none (an earlier marker) or cannot be read.
  function markerName(dir) {
    try {
      var f = new File(dir + "/" + MARKER);
      f.encoding = "UTF-8";
      if (!f.open("r")) return null;
      var text = f.read();
      f.close();
      var m = /"name"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(String(text));
      if (!m) return null;
      return m[1].replace(/\\(u[0-9a-fA-F]{4}|.)/g, function (all, c) {
        if (c.length === 5) return String.fromCharCode(parseInt(c.substring(1), 16));
        if (c === "n") return "\n";
        if (c === "t") return "\t";
        if (c === "r") return "\r";
        return c;
      });
    } catch (e) {
      return null;
    }
  }

  // The name as a file or folder name (segment.ts fileSafe): the folder a run's object is written to.
  function fileSafe(str) {
    var base = String(str)
      .replace(/[\\\/:*?"<>|\u0000-\u001f]/g, "_")
      .replace(/\s+/g, " ")
      .replace(/^\s+|\s+$/g, "");
    if (/^\.*$/.test(base)) return "_";
    var t = base.replace(/\.+$/, function (dots) {
      var r = "";
      for (var i = 0; i < dots.length; i++) r += "_";
      return r;
    });
    return /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i.test(t) ? "_" + t : t;
  }

  // The layers of one run: '<name> SEG <obj>' showing a sequence of ours, and exactly this run's: the run folder's
  // marker names the run when it can (a run 'a SEG b' with object 'c' is not run 'a' with object 'b SEG c'), else the
  // object's folder must be the file-safe form of what follows '<name> SEG '.
  function runLayers(comp, name) {
    var out = [];
    var prefix = name + SEG;
    for (var i = 1; i <= comp.numLayers; i++) {
      var l = comp.layer(i);
      var ln = String(l.name);
      if (!startsWith(ln, prefix) || ln.length <= prefix.length) continue;
      var place = runPlaceOf(l);
      if (!place) continue;
      var run = markerName(place.dir);
      if (run !== null) {
        if (run !== name) continue;
      } else if (place.obj !== fileSafe(ln.substring(prefix.length))) {
        continue;
      }
      out.push(l);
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
      if (String(s.name).indexOf(SEG) > 0 && sourceInfo(s) !== null && isOurs(s)) out.seg_layers.push(brief(s));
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

  // A layer's in and out points set to [a, b], in an order After Effects takes (in must stay before out at each step).
  function setSpan(l, a, b) {
    if (!isNum(a) || !isNum(b) || b <= a) return;
    if (a < l.outPoint) {
      l.inPoint = a;
      l.outPoint = b;
    } else {
      l.outPoint = b;
      l.inPoint = a;
    }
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
  //
  // All or nothing: a throw half way takes out what this write added and gives the layers it changed their sequence
  // back, so the run can be written again. With replace_existing an earlier layer of the same object keeps its place,
  // its effects and the layers that use it as a track matte: only its sequence is swapped for the new one.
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
    var old = runLayers(comp, name);
    for (i = 0; i < objs.length; i++) {
      var o = objs[i];
      if (!o || !o.obj) fail("bad_args", "objects[" + i + "] has no obj");
      var f = new File(String(o.first_file || ""));
      if (!f.exists) fail("not_found", "The first matte frame of '" + o.obj + "' is not on disk: " + o.first_file);
      files.push(f);
      var clash = layerNamed(comp, name + SEG + o.obj);
      if (clash && !isOurs(clash)) fail("bad_args", "'" + clash.name + "' is in the comp but ae_segment did not make it: rename it, or give the run another name.");
      // Ours but another run's (run 'a SEG b' with object 'c' makes the name of run 'a' with object 'b SEG c'): two
      // layers of one name, and a later replace_existing could not tell them apart.
      var mine = false;
      for (var q = 0; clash && q < old.length; q++) {
        if (old[q].id === clash.id) mine = true;
      }
      if (clash && !mine) fail("bad_args", "'" + clash.name + "' in the comp belongs to another ae_segment run: give this run another name.");
    }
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
      var imported = [];
      var added = [];
      var swapped = [];
      var madeFolder = null;
      var k;
      try {
        var folder = rootFolderNamed(folderName);
        if (!folder) {
          folder = app.project.items.addFolder(folderName);
          madeFolder = folder;
        }
        var seqs = [];
        for (k = 0; k < objs.length; k++) {
          var seq = importSequence(files[k], args.fps, args.pixel_aspect);
          imported.push(seq);
          seq.name = name + SEG + objs[k].obj;
          try {
            seq.parentFolder = folder;
          } catch (eF) {}
          seqs.push(seq);
        }
        var layers = [];
        var sequences = [];
        var reused = {};
        // The first object ends up on top among the new layers; an earlier layer of an object stays where it is.
        for (k = objs.length - 1; k >= 0; k--) {
          var label = name + SEG + objs[k].obj;
          var l = null;
          for (i = 0; i < old.length; i++) {
            if (old[i].name === label && reused[old[i].id] !== true) {
              l = old[i];
              break;
            }
          }
          if (l) {
            swapped.push({ layer: l, source: l.source, start: l.startTime, inP: l.inPoint, outP: l.outPoint, enabled: l.enabled });
            reused[l.id] = true;
            l.replaceSource(seqs[k], false);
          } else {
            l = comp.layers.add(seqs[k]);
            added.push(l);
            l.name = label;
          }
          l.startTime = startTime;
          // replaceSource keeps the layer's old in and out points: a longer run would stay trimmed to the earlier one.
          if (reused[l.id] === true) setSpan(l, startTime, startTime + seqs[k].duration);
          l.enabled = false;
          sequences.unshift({ obj: objs[k].obj, id: seqs[k].id, name: seqs[k].name, file: fileOf(seqs[k]), frames: Math.round(seqs[k].duration * args.fps) });
          layers.unshift({ obj: objs[k].obj, id: l.id, name: l.name, reused: reused[l.id] === true });
        }
        // Last, once nothing that can fail is left (the rollback cannot put a removed layer or item back): earlier
        // layers of the run whose object is not in it any more go; then the sequences nothing reads now. A removal
        // that fails leaves its layer or item where it is and is reported, it does not undo the write.
        var removedLayers = [];
        var removedItems = [];
        var notRemoved = [];
        var oldSources = [];
        for (k = 0; k < swapped.length; k++) oldSources.push(swapped[k].source);
        for (k = 0; k < old.length; k++) {
          if (reused[old[k].id] === true) continue;
          var gone = String(old[k].name);
          try {
            var src = old[k].source;
            old[k].remove();
            removedLayers.push(gone);
            oldSources.push(src);
          } catch (eS) {
            notRemoved.push(gone);
          }
        }
        for (k = 0; k < oldSources.length; k++) {
          var s = oldSources[k];
          try {
            if (s && s instanceof FootageItem && s.usedIn && s.usedIn.length === 0) {
              var item = { name: s.name, file: fileOf(s) };
              s.remove();
              removedItems.push(item);
            }
          } catch (eI) {
            // An invalid item cannot say its name: the guard keeps this from reaching the rollback.
            var itemName = "(an item)";
            try {
              itemName = String(s.name);
            } catch (eN) {}
            notRemoved.push(itemName);
          }
        }
        try {
          for (k = 0; k < layers.length; k++) {
            for (var j = 1; j <= comp.numLayers; j++) {
              if (comp.layer(j).id === layers[k].id) layers[k].index = j;
            }
          }
        } catch (eX) {}
        result = {
          layers: layers,
          sequences: sequences,
          removed_layers: removedLayers,
          removed_items: removedItems,
          not_removed: notRemoved,
          replaced: old.length > 0,
          folder: { id: folder.id, name: folder.name, created: madeFolder !== null }
        };
      } catch (e) {
        for (k = 0; k < added.length; k++) {
          try {
            added[k].remove();
          } catch (e1) {}
        }
        for (k = 0; k < swapped.length; k++) {
          try {
            swapped[k].layer.enabled = swapped[k].enabled;
            swapped[k].layer.replaceSource(swapped[k].source, false);
            swapped[k].layer.startTime = swapped[k].start;
            setSpan(swapped[k].layer, swapped[k].inP, swapped[k].outP);
          } catch (e2) {}
        }
        for (k = 0; k < imported.length; k++) {
          try {
            imported[k].remove();
          } catch (e3) {}
        }
        if (madeFolder) {
          try {
            if (madeFolder.numItems === 0) madeFolder.remove();
          } catch (e4) {}
        }
        throw e;
      }
    });
    return result;
  };
})($.global);
