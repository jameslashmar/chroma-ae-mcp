// panel/host/ext/occluder.jsx
//
// Host functions for ae_occluder_matte. Every name starts with "occluder" because other groups add functions to
// the same object.
//
// - occluderRead (read): the '<name> FG', '<name> MATTE', '<name> EDGE' and '<name> REFLECTIONS' layers, the
//   FG's track matte, and the sequences
// - occluderSegRead (read): seg_layer's layers (a '<name> SEG <obj>' from ae_segment): timing, transform, and the
//   source sequence's first file, size, frame rate and length, so the server reads the matte from the PNGs
// - occluderApply (guarded write): imports the two sequences the server wrote, adds the solid inside as
//   '<name> MATTE', a copy of the plate as '<name> FG' directly above the insert (luma-matted by it), and the soft
//   edge (RGBA, straight alpha) as '<name> EDGE' above them; with a reflections sequence, '<name> REFLECTIONS'
//   in Add mode directly above the insert, under the FG; with replace_existing, the earlier layers (and their
//   sequence items) go first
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

  function layerById(comp, id) {
    for (var i = 1; i <= comp.numLayers; i++) {
      if (comp.layer(i).id === id) return comp.layer(i);
    }
    return null;
  }

  // By id, index, or a name only one layer has.
  function findLayer(comp, sel) {
    var i;
    if (!sel) fail("bad_args", "layer selector missing");
    if (sel.id !== undefined && sel.id !== null) {
      var l = layerById(comp, sel.id);
      if (!l) fail("not_found", "No layer with id " + sel.id + " in comp " + comp.id);
      return l;
    }
    if (sel.index !== undefined && sel.index !== null) {
      if (sel.index < 1 || sel.index > comp.numLayers) fail("not_found", "Layer index " + sel.index + " out of range");
      return comp.layer(sel.index);
    }
    if (sel.name !== undefined && sel.name !== null) {
      var count = 0;
      var found = null;
      for (i = 1; i <= comp.numLayers; i++) {
        if (comp.layer(i).name === sel.name) {
          count++;
          if (!found) found = comp.layer(i);
        }
      }
      if (count === 0) fail("not_found", "No layer named \"" + sel.name + "\"");
      if (count > 1) fail("bad_args", count + " layers are named \"" + sel.name + "\"; select by id or index");
      return found;
    }
    fail("bad_args", "layer selector needs id, index or name");
    return null;
  }

  function layerByName(comp, name) {
    for (var i = 1; i <= comp.numLayers; i++) {
      if (comp.layer(i).name === name) return comp.layer(i);
    }
    return null;
  }

  function isNum(v) {
    return typeof v === "number" && isFinite(v);
  }

  function describe(comp, name) {
    var fg = layerByName(comp, name + " FG");
    var mt = layerByName(comp, name + " MATTE");
    var ed = layerByName(comp, name + " EDGE");
    var rf = layerByName(comp, name + " REFLECTIONS");
    var out = { fg: null, matte: null, edge: null, reflections: null, sequence: null };
    if (fg) {
      var tm = null;
      try {
        tm = fg.trackMatteLayer ? fg.trackMatteLayer.id : null;
      } catch (e1) {
        tm = null;
      }
      out.fg = { index: fg.index, id: fg.id, name: fg.name, enabled: fg.enabled === true, track_matte_type: fg.trackMatteType, matte_layer_id: tm, source_id: fg.source ? fg.source.id : null };
    }
    if (mt) {
      var src = mt.source;
      out.matte = { index: mt.index, id: mt.id, name: mt.name, enabled: mt.enabled === true, start_time: mt.startTime, source_id: src ? src.id : null };
      if (src) {
        var path = null;
        try {
          path = src.mainSource && src.mainSource.file ? src.mainSource.file.fsName : null;
        } catch (e2) {
          path = null;
        }
        var fr = null;
        try {
          fr = src.frameRate;
        } catch (e3) {
          fr = null;
        }
        out.sequence = { id: src.id, name: src.name, duration: src.duration, frame_rate: fr, frames: fr ? Math.round(src.duration * fr) : null, file: path };
      }
    }
    if (ed) {
      var es = ed.source;
      var efr = null;
      try {
        efr = es ? es.frameRate : null;
      } catch (e4) {
        efr = null;
      }
      out.edge = { index: ed.index, id: ed.id, name: ed.name, enabled: ed.enabled === true, source_id: es ? es.id : null, frames: es && efr ? Math.round(es.duration * efr) : null };
    }
    if (rf) {
      var rs = rf.source;
      var rfr = null;
      try {
        rfr = rs ? rs.frameRate : null;
      } catch (e5) {
        rfr = null;
      }
      var bm = null;
      try {
        bm = rf.blendingMode;
      } catch (e6) {
        bm = null;
      }
      out.reflections = { index: rf.index, id: rf.id, name: rf.name, enabled: rf.enabled === true, blending: bm, source_id: rs ? rs.id : null, frames: rs && rfr ? Math.round(rs.duration * rfr) : null };
    }
    return out;
  }

  // A PNG sequence from its first frame, at the comp's frame rate and pixel shape.
  function importSequence(first, fps, pixelAspect, straight) {
    var io = new ImportOptions(first);
    io.sequence = true;
    io.forceAlphabetical = true;
    var seq = app.project.importFile(io);
    try {
      seq.mainSource.conformFrameRate = fps;
    } catch (eFr) {}
    if (straight) {
      // Straight alpha (PNG): the colour is the occluder's own, not premultiplied.
      try {
        seq.mainSource.alphaMode = AlphaMode.STRAIGHT;
      } catch (eAm) {}
    }
    // Drawn in comp pixels: it must have the comp's pixel shape, or AE rescales it.
    try {
      if (isNum(pixelAspect) && pixelAspect > 0) seq.pixelAspect = pixelAspect;
    } catch (ePa) {}
    return seq;
  }

  var PROBE_PREFIX = "_chroma_import_probe_";

  // args: { file, expect }. Imports a ramp PNG into a temporary comp of its size (one undo group), so the server
  // can render it and see what AE's colour management does to an imported PNG. occluderProbeEnd removes both.
  A.occluderProbeBegin = function (args) {
    assertGuard(args.expect);
    var f = new File(String(args.file || ""));
    if (!f.exists) fail("not_found", "The probe image is not on disk: " + args.file);
    var made = null;
    A.withUndo("Chroma AE MCP: import probe", function () {
      var item = app.project.importFile(new ImportOptions(f));
      item.name = PROBE_PREFIX + "image";
      var comp = null;
      try {
        comp = app.project.items.addComp(PROBE_PREFIX + "comp", item.width, item.height, 1, 1 / 24, 24);
        comp.layers.add(item);
      } catch (e) {
        try {
          if (comp) comp.remove();
        } catch (e2) {}
        try {
          item.remove();
        } catch (e3) {}
        throw e;
      }
      made = { comp_id: comp.id, item_id: item.id };
    });
    return made;
  };

  // args: { comp_id, item_id, expect }. Removes the probe's comp and image, and only those.
  A.occluderProbeEnd = function (args) {
    assertGuard(args.expect);
    var removed = [];
    A.withUndo("Chroma AE MCP: import probe (remove)", function () {
      var ids = [args.comp_id, args.item_id];
      for (var i = 0; i < ids.length; i++) {
        var it = null;
        try {
          it = app.project.itemByID(ids[i]);
        } catch (e) {
          it = null;
        }
        if (it && String(it.name).indexOf(PROBE_PREFIX) === 0) {
          it.remove();
          removed.push(ids[i]);
        }
      }
    });
    return { removed: removed };
  };

  // Whether the layer's transform leaves its pixels where they are: the anchor point on the position, scale 100%, no
  // rotation, none of them keyed. Null when it cannot be read.
  function transformDefault(l) {
    try {
      var t = l.property("ADBE Transform Group");
      var ap = t.property("ADBE Anchor Point");
      var pos = t.property("ADBE Position");
      var sc = t.property("ADBE Scale");
      var ro = t.property("ADBE Rotate Z");
      if (ap.numKeys > 0 || pos.numKeys > 0 || sc.numKeys > 0 || ro.numKeys > 0) return false;
      if (pos.dimensionsSeparated === true) {
        var px = t.property("ADBE Position_0");
        var py = t.property("ADBE Position_1");
        if ((px && px.numKeys > 0) || (py && py.numKeys > 0)) return false;
      }
      var a = ap.value;
      var p = pos.value;
      var s = sc.value;
      if (Math.abs(a[0] - p[0]) > 0.01 || Math.abs(a[1] - p[1]) > 0.01) return false;
      if (Math.abs(s[0] - 100) > 0.01 || Math.abs(s[1] - 100) > 0.01) return false;
      if (Math.abs(ro.value) > 0.001) return false;
      return true;
    } catch (e) {
      return null;
    }
  }

  // A layer as a segmentation matte: its timing, transform and source (the sequence's first file, size, frame
  // rate and length), so the server can read its PNGs frame by frame.
  function segInfo(l) {
    var src = null;
    try {
      src = l.source;
    } catch (e0) {
      src = null;
    }
    var s = null;
    if (src) {
      var kind = "other";
      if (src instanceof CompItem) kind = "comp";
      else if (src instanceof FootageItem) kind = "footage";
      try {
        if (src.mainSource instanceof SolidSource) kind = "solid";
      } catch (e1) {}
      var file = null;
      if (kind === "footage") {
        try {
          if (src.file) file = src.file.fsName;
        } catch (e2) {
          file = null;
        }
        if (!file) {
          try {
            if (src.mainSource && src.mainSource.file) file = src.mainSource.file.fsName;
          } catch (e3) {
            file = null;
          }
        }
      }
      var still = false;
      try {
        still = src.mainSource && src.mainSource.isStill === true;
      } catch (e4) {
        still = false;
      }
      var fr = null;
      try {
        fr = src.frameRate;
      } catch (e5) {
        fr = null;
      }
      var dur = 0;
      try {
        dur = src.duration;
      } catch (e6) {
        dur = 0;
      }
      s = { id: src.id, name: src.name, kind: kind, file: file, is_still: still === true, width: src.width, height: src.height, frame_rate: isNum(fr) && fr > 0 ? fr : null, frames: isNum(fr) && fr > 0 && isNum(dur) ? Math.round(dur * fr) : null };
    }
    var remap = false;
    try {
      remap = l.timeRemapEnabled === true;
    } catch (e7) {
      remap = false;
    }
    var parented = false;
    try {
      parented = !!l.parent;
    } catch (e8) {
      parented = false;
    }
    return {
      id: l.id,
      index: l.index,
      name: l.name,
      enabled: l.enabled === true,
      start_time: l.startTime,
      in_point: l.inPoint,
      out_point: l.outPoint,
      stretch: isNum(l.stretch) ? l.stretch : 100,
      time_remap: remap,
      three_d: l.threeDLayer === true,
      parented: parented,
      transform_default: transformDefault(l),
      source: s
    };
  }

  // args: { comp_id, layers: [selector, ...] } (read). The seg layers for ae_occluder_matte's seg_layer.
  A.occluderSegRead = function (args) {
    var comp = requireComp(args.comp_id);
    var sels = args.layers || [];
    if (!sels.length) fail("bad_args", "layers is empty");
    var out = [];
    for (var i = 0; i < sels.length; i++) out.push(segInfo(findLayer(comp, sels[i])));
    return { layers: out, comp: { width: comp.width, height: comp.height, fps: comp.frameRate } };
  };

  // args: { comp_id, name, insert_id? }
  A.occluderRead = function (args) {
    var comp = requireComp(args.comp_id);
    var d = describe(comp, String(args.name));
    d.num_layers = comp.numLayers;
    var ins = args.insert_id !== undefined && args.insert_id !== null ? layerById(comp, args.insert_id) : null;
    d.insert_index = ins ? ins.index : null;
    return d;
  };

  // args: { comp_id, name, plate: selector, insert: { id }, first_file, edge_first_file?, reflections_first_file?, fps, start_time, pixel_aspect, frames, replace_existing, expect }
  A.occluderApply = function (args) {
    assertGuard(args.expect);
    var comp = requireComp(args.comp_id);
    var name = String(args.name || "");
    if (!name) fail("bad_args", "name is empty");
    var plate = findLayer(comp, args.plate);
    var insert = layerById(comp, args.insert && args.insert.id);
    if (!insert) fail("not_found", "The insert layer (id " + (args.insert && args.insert.id) + ") is not in the comp.");
    if (typeof plate.duplicate !== "function") fail("bad_args", "This AE has no Layer.duplicate.");
    if (typeof plate.setTrackMatte !== "function") fail("bad_args", "Track mattes by layer need After Effects 23 or later.");
    if (!isNum(args.fps) || args.fps <= 0) fail("bad_args", "fps is not a number > 0");
    if (!isNum(args.start_time)) fail("bad_args", "start_time is not a number");
    var first = new File(String(args.first_file || ""));
    if (!first.exists) fail("not_found", "The first matte frame is not on disk: " + args.first_file);
    var edgeFirst = null;
    if (args.edge_first_file) {
      edgeFirst = new File(String(args.edge_first_file));
      if (!edgeFirst.exists) fail("not_found", "The first edge frame is not on disk: " + args.edge_first_file);
    }
    var reflFirst = null;
    if (args.reflections_first_file) {
      reflFirst = new File(String(args.reflections_first_file));
      if (!reflFirst.exists) fail("not_found", "The first reflections frame is not on disk: " + args.reflections_first_file);
      if (typeof BlendingMode === "undefined" || BlendingMode.ADD === undefined) fail("bad_args", "This AE has no BlendingMode.ADD.");
    }
    var oldFg = layerByName(comp, name + " FG");
    var oldMt = layerByName(comp, name + " MATTE");
    var oldEd = layerByName(comp, name + " EDGE");
    var oldRf = layerByName(comp, name + " REFLECTIONS");
    if ((oldFg || oldMt || oldEd || oldRf) && args.replace_existing !== true) fail("bad_args", "A '" + name + " FG', '" + name + " MATTE', '" + name + " EDGE' or '" + name + " REFLECTIONS' layer is already in the comp: pass replace_existing, or another name.");
    if (oldFg && oldFg.locked) fail("bad_args", "'" + oldFg.name + "' is locked.");
    if (oldMt && oldMt.locked) fail("bad_args", "'" + oldMt.name + "' is locked.");
    if (oldEd && oldEd.locked) fail("bad_args", "'" + oldEd.name + "' is locked.");
    if (oldRf && oldRf.locked) fail("bad_args", "'" + oldRf.name + "' is locked.");
    var result = null;
    A.withUndo("Chroma AE MCP: occluder matte", function () {
      var removedItems = [];
      // The earlier sequences go too when nothing else uses them.
      var dropLayer = function (l) {
        if (!l) return;
        var src = l.source;
        l.remove();
        if (src && src instanceof FootageItem && src.usedIn && src.usedIn.length === 0) {
          removedItems.push(src.name);
          src.remove();
        }
      };
      dropLayer(oldEd);
      dropLayer(oldMt);
      dropLayer(oldRf);
      if (oldFg) oldFg.remove();
      // The reflections first, directly above the insert (added in Add mode: the glass's light over the picture).
      var refl = null;
      if (reflFirst) {
        var rseq = importSequence(reflFirst, args.fps, args.pixel_aspect, false);
        rseq.name = name + " reflections";
        refl = comp.layers.add(rseq);
        refl.name = name + " REFLECTIONS";
        refl.startTime = args.start_time;
        refl.blendingMode = BlendingMode.ADD;
        refl.moveBefore(insert);
      }
      var seq = importSequence(first, args.fps, args.pixel_aspect, false);
      seq.name = name + " matte";
      var mt = comp.layers.add(seq);
      mt.name = name + " MATTE";
      mt.startTime = args.start_time;
      var fg = plate.duplicate();
      fg.name = name + " FG";
      fg.enabled = true;
      fg.moveBefore(refl ? refl : insert);
      mt.moveBefore(fg);
      fg.setTrackMatte(mt, TrackMatteType.LUMA);
      mt.enabled = false;
      var edge = null;
      if (edgeFirst) {
        var eseq = importSequence(edgeFirst, args.fps, args.pixel_aspect, true);
        eseq.name = name + " edge";
        edge = comp.layers.add(eseq);
        edge.name = name + " EDGE";
        edge.startTime = args.start_time;
        edge.moveBefore(mt);
      }
      result = {
        fg: { index: fg.index, id: fg.id, name: fg.name },
        matte: { index: mt.index, id: mt.id, name: mt.name },
        edge: edge ? { index: edge.index, id: edge.id, name: edge.name } : null,
        reflections: refl ? { index: refl.index, id: refl.id, name: refl.name, blending: BlendingMode.ADD } : null,
        sequence: { id: seq.id, name: seq.name, frames: Math.round(seq.duration * args.fps) },
        removed_items: removedItems,
        replaced: !!(oldFg || oldMt || oldEd || oldRf),
        luma_type: TrackMatteType.LUMA
      };
    });
    return result;
  };
})($.global);
