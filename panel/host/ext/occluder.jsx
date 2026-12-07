// panel/host/ext/occluder.jsx
//
// Host functions for ae_occluder_matte. Every name starts with "occluder" because other groups add functions to
// the same object.
//
// - occluderRead (read): the '<name> FG', '<name> MATTE', '<name> EDGE' and '<name> REFLECTIONS' layers, the
//   FG's track matte, and the sequences
// - occluderApply (guarded write): imports the two sequences the server wrote, adds the solid inside as
//   '<name> MATTE', a copy of the plate as '<name> FG' directly above the insert (luma-matted by it), and the soft
//   edge (RGBA, straight alpha) as '<name> EDGE' above them; with a reflections sequence, '<name> REFLECTIONS'
//   in Add mode directly above the insert, under the FG; with replace_existing, the earlier layers (and their
//   sequence items) go first. When ae_screen_replace put its reflections layer on the insert (matted by it), the set
//   goes directly above that instead.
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

  // The layer directly above the insert that the insert mattes: ae_screen_replace's '<name> reflections' (a copy of the
  // plate in Screen mode, the glass's glare). What passes in front goes above it, or the glare was screened over the
  // person a second time. Null when there is none.
  function glassOver(comp, ins) {
    if (!ins || ins.index <= 1) return null;
    var up = comp.layer(ins.index - 1);
    var m = null;
    try {
      m = up.trackMatteLayer;
    } catch (e) {
      m = null;
    }
    return m && m.id === ins.id ? up : null;
  }

  function isNum(v) {
    return typeof v === "number" && isFinite(v);
  }

  // What occluderApply makes carries a comment (the timeline's and the Project panel's Comment column): its layers
  // name the insert they were made for, its sequences say they are this tool's. replace_existing takes away only
  // those, never a layer that only has a set's name (ae_matte's '<target> MATTE', another insert's set) or its item.
  var LAYER_MARK = "Chroma AE MCP: ae_occluder_matte, insert ";
  var ITEM_MARK = "Chroma AE MCP: ae_occluder_matte sequence";

  function commentOf(x) {
    try {
      return String(x.comment);
    } catch (e) {
      return "";
    }
  }

  function setComment(x, text) {
    try {
      x.comment = text;
    } catch (e) {}
  }

  // The earlier set's layers by name, and the names of those that are not an earlier set made for this insert: a
  // layer made by this tool (its mark) for this insert (the id in its mark, or the set sits on the insert as built:
  // the FG, or the REFLECTIONS under it, directly on `base`). Without `insert` only the mark is checked.
  function earlierSet(comp, name, insert, base) {
    var s = { fg: layerByName(comp, name + " FG"), mt: layerByName(comp, name + " MATTE"), ed: layerByName(comp, name + " EDGE"), rf: layerByName(comp, name + " REFLECTIONS"), foreign: [] };
    var onBase = false;
    if (base) {
      if (s.fg && s.fg.index === base.index - 1) onBase = true;
      if (s.fg && s.rf && s.rf.index === base.index - 1 && s.fg.index === s.rf.index - 1) onBase = true;
    }
    var all = [s.fg, s.mt, s.ed, s.rf];
    for (var i = 0; i < all.length; i++) {
      var l = all[i];
      if (!l) continue;
      var c = commentOf(l);
      var made = c.indexOf(LAYER_MARK) === 0;
      var forThis = !insert || onBase || c === LAYER_MARK + insert.id;
      if (!made || !forThis) s.foreign.push(l.name);
    }
    return s;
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
      out.fg = { index: fg.index, id: fg.id, name: fg.name, enabled: fg.enabled === true, locked: fg.locked === true, track_matte_type: fg.trackMatteType, matte_layer_id: tm, source_id: fg.source ? fg.source.id : null };
    }
    if (mt) {
      var src = mt.source;
      out.matte = { index: mt.index, id: mt.id, name: mt.name, enabled: mt.enabled === true, locked: mt.locked === true, start_time: mt.startTime, source_id: src ? src.id : null };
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
      out.edge = { index: ed.index, id: ed.id, name: ed.name, enabled: ed.enabled === true, locked: ed.locked === true, source_id: es ? es.id : null, frames: es && efr ? Math.round(es.duration * efr) : null };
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
      out.reflections = { index: rf.index, id: rf.id, name: rf.name, enabled: rf.enabled === true, locked: rf.locked === true, blending: bm, source_id: rs ? rs.id : null, frames: rs && rfr ? Math.round(rs.duration * rfr) : null };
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

  // args: { comp_id, name, insert_id?, plate? }. With `plate` (a selector): the plate the FG is copied from, or
  // plate_error when the selector finds none (a read never fails on it).
  A.occluderRead = function (args) {
    var comp = requireComp(args.comp_id);
    var d = describe(comp, String(args.name));
    d.num_layers = comp.numLayers;
    var ins = args.insert_id !== undefined && args.insert_id !== null ? layerById(comp, args.insert_id) : null;
    d.insert_index = ins ? ins.index : null;
    // What the set sits directly on: the insert, or the reflections layer ae_screen_replace put on it.
    var glassR = glassOver(comp, ins);
    d.base_index = glassR ? glassR.index : d.insert_index;
    d.screen_reflections = glassR ? { index: glassR.index, id: glassR.id, name: glassR.name } : null;
    // Layers with a set's name that an earlier call did not make for this insert: replace_existing leaves them, so the
    // call is refused (another name).
    d.foreign = earlierSet(comp, String(args.name), ins, glassR ? glassR : ins).foreign;
    if (args.plate) {
      try {
        var pl = findLayer(comp, args.plate);
        d.plate = { index: pl.index, id: pl.id, name: pl.name, locked: pl.locked === true };
      } catch (eP) {
        d.plate = null;
        d.plate_error = String(eP && eP.message ? eP.message : eP);
      }
    }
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
    // A locked layer refuses script writes: its copy (locked too) could not be renamed, moved or matted.
    if (plate.locked === true) fail("bad_args", "The plate layer \"" + plate.name + "\" is locked: unlock it first.");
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
    // The set goes directly on the insert, or on the reflections layer ae_screen_replace put on it.
    var glass = glassOver(comp, insert);
    var base = glass ? glass : insert;
    var earlier = earlierSet(comp, name, insert, base);
    var oldFg = earlier.fg;
    var oldMt = earlier.mt;
    var oldEd = earlier.ed;
    var oldRf = earlier.rf;
    // Only what an earlier call made for this insert is replaced: a layer that only has the name (ae_matte's
    // '<target> MATTE', a set made for another insert of the same name) stays, and so the call cannot go on.
    if (earlier.foreign.length) fail("bad_args", "'" + earlier.foreign[0] + "' is in the way: it has the name of a layer of this set but was not made by ae_occluder_matte for this insert (" + earlier.foreign.join(", ") + "): another tool's or the user's layer, a set made for another insert, or one made before sets were marked (delete that by hand). Pass another name.");
    if ((oldFg || oldMt || oldEd || oldRf) && args.replace_existing !== true) fail("bad_args", "A '" + name + " FG', '" + name + " MATTE', '" + name + " EDGE' or '" + name + " REFLECTIONS' layer is already in the comp: pass replace_existing, or another name.");
    if (oldFg && oldFg.locked) fail("bad_args", "'" + oldFg.name + "' is locked.");
    if (oldMt && oldMt.locked) fail("bad_args", "'" + oldMt.name + "' is locked.");
    if (oldEd && oldEd.locked) fail("bad_args", "'" + oldEd.name + "' is locked.");
    if (oldRf && oldRf.locked) fail("bad_args", "'" + oldRf.name + "' is locked.");
    var result = null;
    A.withUndo("Chroma AE MCP: occluder matte", function () {
      var removedItems = [];
      // The earlier sequences go too when nothing else uses them, and only this tool's.
      var dropLayer = function (l) {
        if (!l) return;
        var src = l.source;
        l.remove();
        if (src && src instanceof FootageItem && commentOf(src) === ITEM_MARK && src.usedIn && src.usedIn.length === 0) {
          removedItems.push(src.name);
          src.remove();
        }
      };
      // All or nothing: the new set is built first, beside the earlier one, and what this call made is taken away
      // again (newest first) if a step throws, so the comp is left as it was, the earlier set included.
      var made = [];
      var refl = null;
      var seq = null;
      var mt = null;
      var fg = null;
      var edge = null;
      try {
        // The reflections first, directly above the insert (added in Add mode: the glass's light over the picture).
        if (reflFirst) {
          var rseq = importSequence(reflFirst, args.fps, args.pixel_aspect, false);
          made.push(rseq);
          rseq.name = name + " reflections";
          refl = comp.layers.add(rseq);
          made.push(refl);
          refl.name = name + " REFLECTIONS";
          refl.startTime = args.start_time;
          refl.blendingMode = BlendingMode.ADD;
          refl.moveBefore(base);
        }
        seq = importSequence(first, args.fps, args.pixel_aspect, false);
        made.push(seq);
        seq.name = name + " matte";
        mt = comp.layers.add(seq);
        made.push(mt);
        mt.name = name + " MATTE";
        mt.startTime = args.start_time;
        fg = plate.duplicate();
        made.push(fg);
        fg.name = name + " FG";
        fg.enabled = true;
        fg.moveBefore(refl ? refl : base);
        mt.moveBefore(fg);
        fg.setTrackMatte(mt, TrackMatteType.LUMA);
        mt.enabled = false;
        if (edgeFirst) {
          var eseq = importSequence(edgeFirst, args.fps, args.pixel_aspect, true);
          made.push(eseq);
          eseq.name = name + " edge";
          edge = comp.layers.add(eseq);
          made.push(edge);
          edge.name = name + " EDGE";
          edge.startTime = args.start_time;
          edge.moveBefore(mt);
        }
        // Marked as this tool's: the layers with the insert they were made for, the sequences as its own.
        var layerMark = LAYER_MARK + insert.id;
        setComment(fg, layerMark);
        setComment(mt, layerMark);
        setComment(seq, ITEM_MARK);
        if (edge) {
          setComment(edge, layerMark);
          setComment(eseq, ITEM_MARK);
        }
        if (refl) {
          setComment(refl, layerMark);
          setComment(rseq, ITEM_MARK);
        }
        // The new set is in: the earlier one goes.
        dropLayer(oldEd);
        dropLayer(oldMt);
        dropLayer(oldRf);
        if (oldFg) oldFg.remove();
      } catch (eBuild) {
        for (var k = made.length - 1; k >= 0; k--) {
          try {
            made[k].remove();
          } catch (eUndo) {}
        }
        throw eBuild;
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
