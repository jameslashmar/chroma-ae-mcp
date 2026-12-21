// panel/host/ext/key-ai.jsx
//
// Host functions for ae_key (CorridorKey). Every name starts with "key" because other groups add functions to the same
// object.
//
// - keyRead (read): the plate (and the hint layer) as the tool needs to decide how to feed CorridorKey: source file,
//   size and rate, time remap, stretch, whether the transform is the identity, masks, effects; and the layers an
//   earlier ae_key run of this plate left ('<plate> KEY', '<plate> KEY MATTE'), with the plate's own track matte.
//   Also the read-back after the write, in a call of its own.
// - keyApply (guarded write, all or nothing): imports the keyed sequences (straight alpha, the comp's frame rate) into
//   the project folder 'Chroma MCP' and adds the layers above the plate: a cut-out layer, and/or a matte layer that is
//   the plate's ALPHA track matte. When the keyer read the plate's own frames ("direct"), each new layer is a duplicate
//   of the plate with the keyed sequence swapped in, so it has exactly the plate's transform (keys, parent, 3D, motion
//   blur) without the plate's effects, masks or track matte. When the frames were rendered in comp space ("render"),
//   the new layer is a plain comp-sized layer.
// - keyPrepareCopy (write, on the throwaway copy of the comp only): sets the copy to full resolution; for a mask hint
//   also switches every mask of one layer off except the chosen ones, and the layer's effects off, so the copy renders
//   only the chosen masks into its alpha.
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

  var KEY_MARKER = ".chroma-key.json";
  var MAX_LIST = 200;
  var ISOLATE_PREFIX = "_chroma_plate_";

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

  function near(a, b, tol) {
    return isNum(a) && isNum(b) && Math.abs(a - b) <= tol;
  }

  function readProp(obj, name) {
    var v;
    try {
      v = obj[name];
    } catch (e) {
      v = undefined;
    }
    return v;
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

  // A layer from a selector { id } | { index } | { name }. A name that two layers share is refused.
  function findLayer(comp, sel) {
    var i;
    if (!sel) fail("bad_args", "No layer selector given");
    if (sel.id !== undefined && sel.id !== null) {
      for (i = 1; i <= comp.numLayers; i++) {
        if (comp.layer(i).id === sel.id) return comp.layer(i);
      }
      fail("not_found", "No layer with id " + sel.id + " in comp " + comp.name);
    }
    if (sel.index !== undefined && sel.index !== null) {
      if (sel.index < 1 || sel.index > comp.numLayers) fail("not_found", "No layer at index " + sel.index + " (the comp has " + comp.numLayers + ")");
      return comp.layer(sel.index);
    }
    if (sel.name !== undefined && sel.name !== null) {
      var hits = [];
      for (i = 1; i <= comp.numLayers; i++) {
        if (comp.layer(i).name === sel.name) hits.push(comp.layer(i));
      }
      if (hits.length === 0) fail("not_found", "No layer named \"" + sel.name + "\" in comp " + comp.name);
      if (hits.length > 1) fail("bad_args", hits.length + " layers are named \"" + sel.name + "\": select it by id or index");
      return hits[0];
    }
    fail("bad_args", "The layer selector needs an id, index or name");
    return null;
  }

  function layerNamed(comp, name) {
    var hits = [];
    for (var i = 1; i <= comp.numLayers; i++) {
      if (comp.layer(i).name === name) hits.push(comp.layer(i));
    }
    return hits;
  }

  function hasVideo(l) {
    return readProp(l, "hasVideo") !== false;
  }

  function sourceInfo(layer) {
    var src = null;
    try {
      src = layer.source;
    } catch (e) {
      src = null;
    }
    if (!src) return null;
    if (!(src instanceof FootageItem)) {
      var kind = src instanceof CompItem ? "comp" : "other";
      return { id: src.id, name: src.name, kind: kind, file: null, width: src.width, height: src.height, frame_rate: null, frames: null, is_still: false };
    }
    var fr = readProp(src, "frameRate");
    var dur = readProp(src, "duration");
    var frames = null;
    if (isNum(fr) && fr > 0 && isNum(dur)) frames = Math.round(dur * fr);
    var still = false;
    try {
      still = src.mainSource.isStill === true;
    } catch (eS) {
      still = false;
    }
    var file = fileOf(src);
    return {
      id: src.id,
      name: src.name,
      kind: file ? "file" : "solid",
      file: file,
      width: src.width,
      height: src.height,
      frame_rate: isNum(fr) ? fr : null,
      frames: frames,
      is_still: still
    };
  }

  function transformProp(layer, matchName) {
    var g = null;
    try {
      g = layer.property("ADBE Transform Group");
    } catch (e) {
      g = null;
    }
    if (!g) return null;
    var p = null;
    try {
      p = g.property(matchName);
    } catch (e2) {
      p = null;
    }
    return p;
  }

  function isAnimated(p) {
    if (!p) return false;
    try {
      if (p.numKeys > 0) return true;
    } catch (e) {}
    try {
      if (p.expressionEnabled === true) return true;
    } catch (e2) {}
    return false;
  }

  function valueOf(p) {
    try {
      return p.value;
    } catch (e) {
      return null;
    }
  }

  // Whether the layer lands on the comp pixel for pixel, the case where a hint rendered in comp space is the same size
  // and place as the layer's own frames. `reasons` says what is not.
  function transformInfo(layer, comp, src) {
    var reasons = [];
    var pa = comp.pixelAspect;
    if (!src || !isNum(src.width) || !isNum(src.height)) {
      reasons.push("no picture source");
      return { identity: false, reasons: reasons, anchor_keyed: false };
    }
    if (src.width !== comp.width || src.height !== comp.height) reasons.push("the picture is " + src.width + "x" + src.height + " and the comp " + comp.width + "x" + comp.height);
    if (isNum(pa) && Math.abs(pa - 1) > 1e-6) reasons.push("the comp's pixels are not square");
    if (readProp(layer, "threeDLayer") === true) reasons.push("3D layer");
    var par = null;
    try {
      par = layer.parent;
    } catch (eP) {
      par = null;
    }
    if (par) reasons.push("parented");
    var anchor = transformProp(layer, "ADBE Anchor Point");
    var pos = transformProp(layer, "ADBE Position");
    var scale = transformProp(layer, "ADBE Scale");
    var rot = transformProp(layer, "ADBE Rotate Z");
    var anchorKeyed = isAnimated(anchor);
    if (anchorKeyed || isAnimated(pos) || isAnimated(scale) || isAnimated(rot)) reasons.push("animated transform");
    var a = valueOf(anchor);
    var p = valueOf(pos);
    var s = valueOf(scale);
    var r = valueOf(rot);
    if (a && !(near(a[0], src.width / 2, 0.01) && near(a[1], src.height / 2, 0.01))) reasons.push("anchor point is not the centre");
    if (p && !(near(p[0], comp.width / 2, 0.01) && near(p[1], comp.height / 2, 0.01))) reasons.push("not centred in the comp");
    if (s && !(near(s[0], 100, 0.001) && near(s[1], 100, 0.001))) reasons.push("scaled");
    if (isNum(r) && Math.abs(r) > 1e-6) reasons.push("rotated");
    return { identity: reasons.length === 0, reasons: reasons, anchor_keyed: anchorKeyed };
  }

  function groupCount(layer, matchName) {
    var g = null;
    try {
      g = layer.property(matchName);
    } catch (e) {
      g = null;
    }
    if (!g) return 0;
    try {
      return g.numProperties;
    } catch (e2) {
      return 0;
    }
  }

  function maskList(layer) {
    var out = [];
    var g = null;
    try {
      g = layer.property("ADBE Mask Parade");
    } catch (e) {
      g = null;
    }
    if (!g) return out;
    var n = 0;
    try {
      n = g.numProperties;
    } catch (e2) {
      n = 0;
    }
    for (var i = 1; i <= n && i <= MAX_LIST; i++) {
      var m = null;
      try {
        m = g.property(i);
      } catch (e3) {
        m = null;
      }
      if (!m) continue;
      var mode = null;
      try {
        mode = m.maskMode;
      } catch (e4) {
        mode = null;
      }
      out.push({ index: i, name: String(m.name), mode: mode });
    }
    return out;
  }

  function matteInfo(l) {
    var m = null;
    try {
      m = l.trackMatteLayer ? l.trackMatteLayer : null;
    } catch (e) {
      m = null;
    }
    if (!m) return null;
    var t = null;
    try {
      t = l.trackMatteType;
    } catch (e2) {
      t = null;
    }
    return { id: m.id, name: m.name, type: t, is_alpha: t === TrackMatteType.ALPHA };
  }

  function layerDetail(layer, comp) {
    var src = sourceInfo(layer);
    var remap = false;
    try {
      remap = layer.timeRemapEnabled === true;
    } catch (e) {
      remap = false;
    }
    return {
      index: layer.index,
      id: layer.id,
      name: layer.name,
      enabled: layer.enabled === true,
      locked: layer.locked === true,
      has_video: hasVideo(layer),
      three_d: readProp(layer, "threeDLayer") === true,
      in_point: layer.inPoint,
      out_point: layer.outPoint,
      start_time: layer.startTime,
      stretch: layer.stretch,
      time_remap: remap,
      parented: readProp(layer, "parent") ? true : false,
      effects: groupCount(layer, "ADBE Effect Parade"),
      masks: maskList(layer),
      track_matte: matteInfo(layer),
      source: src,
      transform: transformInfo(layer, comp, src)
    };
  }

  // Where one of our sequences is: { dir: the run folder (it has the tool's marker), kind: "cutout" | "matte" }, or null.
  // The file sits in <run folder>/<kind>/.
  function keyPlaceOf(l) {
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
    var kind = parts[parts.length - 2];
    parts.length = parts.length - 2;
    var dir = parts.join("/");
    try {
      if (new File(dir + "/" + KEY_MARKER).exists === true) return { dir: dir, kind: kind };
    } catch (e2) {}
    return null;
  }

  function rootFolderNamed(name) {
    for (var i = 1; i <= app.project.numItems; i++) {
      var it = app.project.item(i);
      if (it instanceof FolderItem && it.name === name && it.parentFolder === app.project.rootFolder) return it;
    }
    return null;
  }

  function existingRow(l, kind) {
    var place = keyPlaceOf(l);
    return {
      kind: kind,
      id: l.id,
      index: l.index,
      name: l.name,
      enabled: l.enabled === true,
      locked: l.locked === true,
      start_time: l.startTime,
      in_point: l.inPoint,
      out_point: l.outPoint,
      ours: place !== null,
      source: sourceInfo(l)
    };
  }

  // args: { comp_id, layer: selector, hint_layer?: selector, names?: { cutout, matte }, folder_name? }. Changes nothing.
  A.keyRead = function (args) {
    var comp = requireComp(args.comp_id);
    var plate = findLayer(comp, args.layer);
    var fps = Number(comp.frameRate);
    if (!(fps > 0)) fps = 25;
    var out = {
      comp: {
        id: comp.id,
        name: comp.name,
        width: comp.width,
        height: comp.height,
        pixel_aspect: comp.pixelAspect,
        fps: fps,
        duration: comp.duration,
        work_area_start: comp.workAreaStart,
        work_area_duration: comp.workAreaDuration,
        num_layers: comp.numLayers
      },
      layer: layerDetail(plate, comp),
      hint_layer: null,
      existing: [],
      folder: null
    };
    if (args.hint_layer !== undefined && args.hint_layer !== null) out.hint_layer = layerDetail(findLayer(comp, args.hint_layer), comp);
    var names = args.names;
    var kinds = ["cutout", "matte"];
    for (var k = 0; k < kinds.length; k++) {
      if (!names || !names[kinds[k]]) continue;
      var hits = layerNamed(comp, String(names[kinds[k]]));
      for (var h = 0; h < hits.length && out.existing.length < MAX_LIST; h++) out.existing.push(existingRow(hits[h], kinds[k]));
    }
    if (args.folder_name) {
      var f = rootFolderNamed(String(args.folder_name));
      if (f) out.folder = { id: f.id, name: f.name };
    }
    return out;
  };

  // args: { copy_id, layer_index, layer_name, keep: [mask index, ...] | null, effects_off: bool, expect }. Only a plate copy
  // (see planarIsolateBegin) is touched, in one undo group, and only the copy: it is set to full resolution (a comp left
  // at Half would render smaller frames than the comp's size, and CorridorKey's frames, the hint and the keyed layer must
  // all be the comp's size); with `keep`, every mask of the layer whose index is not in it is switched off (the mask
  // hint renders only the chosen masks into its alpha); with `effects_off`, the layer's effects are switched off (a
  // mask hint must be the shape of the masks, not of an existing key or colour effect on the plate).
  A.keyPrepareCopy = function (args) {
    assertGuard(args.expect);
    var item = null;
    try {
      item = app.project.itemByID(args.copy_id);
    } catch (e) {
      item = null;
    }
    if (!item || !(item instanceof CompItem) || String(item.name).indexOf(ISOLATE_PREFIX) !== 0) {
      fail("guard", "Refused: item " + args.copy_id + " is not a plate copy, so it was not changed.");
    }
    if (!(args.layer_index >= 1 && args.layer_index <= item.numLayers)) fail("not_found", "The copy has no layer " + args.layer_index);
    var layer = item.layer(args.layer_index);
    if (String(layer.name) !== String(args.layer_name)) fail("not_found", "Layer " + args.layer_index + " of the copy is \"" + layer.name + "\", not \"" + args.layer_name + "\"");
    var keep = {};
    var i;
    var wantKeep = args.keep && args.keep.length !== undefined;
    if (wantKeep) {
      for (i = 0; i < args.keep.length; i++) keep[args.keep[i]] = true;
    }
    var out = { copy_id: item.id, layer: layer.name, full_res: false, effects_off: false, masks_on: 0, masks_off: 0 };
    A.withUndo("Chroma AE MCP: key copy", function () {
      try {
        item.resolutionFactor = [1, 1];
        out.full_res = true;
      } catch (eRes) {}
      if (args.effects_off === true) {
        try {
          layer.effectsActive = false;
          out.effects_off = true;
        } catch (eFx) {}
      }
      if (wantKeep) {
        var masks = layer.property("ADBE Mask Parade");
        for (i = 1; masks && i <= masks.numProperties; i++) {
          var m = masks.property(i);
          if (keep[i] === true) {
            out.masks_on++;
            continue;
          }
          m.maskMode = MaskMode.NONE;
          out.masks_off++;
        }
      }
    });
    return out;
  };

  // A numbered sequence from its first frame: numbered order (placeholders for missing frames), the comp's frame rate
  // and pixel shape, straight alpha.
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

  // A time on the comp's frame grid when it is within a hundredth of a frame of it: a layer that starts a hair after a
  // frame is off on that frame.
  function onFrameGrid(comp, t) {
    var fr = comp.frameRate;
    if (!isNum(fr) || fr <= 0) return t;
    var k = Math.round(t * fr);
    if (Math.abs(t * fr - k) < 0.01) return k / fr;
    return t;
  }

  // Takes what belongs to the plate off its duplicate: effects, masks and the track matte. The picture, transform,
  // parent, blending mode and motion blur stay: that is what keeps the keyed layer where the plate is.
  function stripDuplicate(l) {
    var fx = null;
    try {
      fx = l.property("ADBE Effect Parade");
    } catch (e) {
      fx = null;
    }
    while (fx && fx.numProperties > 0) fx.property(1).remove();
    var masks = null;
    try {
      masks = l.property("ADBE Mask Parade");
    } catch (e2) {
      masks = null;
    }
    while (masks && masks.numProperties > 0) masks.property(1).remove();
    try {
      if (l.trackMatteLayer && typeof l.removeTrackMatte === "function") l.removeTrackMatte();
    } catch (e3) {}
  }

  function removeLayerAndItem(layer, notRemoved, removedLayers, removedItems) {
    var gone = String(layer.name);
    var src = null;
    try {
      src = layer.source;
      layer.remove();
      removedLayers.push(gone);
    } catch (eS) {
      notRemoved.push(gone);
      return;
    }
    try {
      if (src && src instanceof FootageItem && src.usedIn && src.usedIn.length === 0) {
        var item = { name: src.name, file: fileOf(src) };
        src.remove();
        removedItems.push(item);
      }
    } catch (eI) {
      notRemoved.push(gone + " (its footage)");
    }
  }

  // args: { comp_id, plate_id, names: { cutout, matte }, cutout?: { first_file, frames }, matte?: { first_file, frames },
  // mode: "direct" | "render", fps, start_time (exact: first frame / fps), pixel_aspect, cutout_on, plate_enabled (true,
  // false or null: leave it), replace_existing, folder_name, expect }
  //
  // All or nothing: a throw half way takes out what this write added and gives the plate its switch and track matte
  // back, so the run can be written again.
  A.keyApply = function (args) {
    assertGuard(args.expect);
    var comp = requireComp(args.comp_id);
    var plate = findLayer(comp, { id: args.plate_id });
    if (!isNum(args.fps) || args.fps <= 0) fail("bad_args", "fps is not a number > 0");
    if (!isNum(args.start_time)) fail("bad_args", "start_time is not a number");
    var names = args.names || {};
    var wanted = [];
    var kinds = ["cutout", "matte"];
    var i;
    var k;
    for (i = 0; i < kinds.length; i++) {
      var want = args[kinds[i]];
      if (!want) continue;
      if (!names[kinds[i]]) fail("bad_args", "names." + kinds[i] + " is empty");
      var f = new File(String(want.first_file || ""));
      if (!f.exists) fail("not_found", "The first " + kinds[i] + " frame is not on disk: " + want.first_file);
      wanted.push({ kind: kinds[i], file: f, name: String(names[kinds[i]]), frames: want.frames });
    }
    if (!wanted.length) fail("bad_args", "Neither cutout nor matte was given");
    var direct = args.mode === "direct";
    if (plate.locked === true) fail("bad_args", "The plate layer \"" + plate.name + "\" is locked: unlock it first.");
    if (direct && typeof plate.duplicate !== "function") fail("bad_args", "This After Effects cannot duplicate a layer by script, so the keyed layers cannot take the plate's transform.");
    var wantsMatte = args.matte ? true : false;
    if (wantsMatte && typeof plate.setTrackMatte !== "function") fail("bad_args", "Layer-based track mattes need After Effects 23 or later. Key with outputs 'cutout' instead.");
    // Layers of an earlier run of this plate: ours are replaced when asked, anyone else's layer of that name stops the write.
    var old = [];
    for (i = 0; i < kinds.length; i++) {
      if (!names[kinds[i]]) continue;
      var hits = layerNamed(comp, String(names[kinds[i]]));
      for (var h = 0; h < hits.length; h++) {
        if (!keyPlaceOf(hits[h])) fail("bad_args", "'" + hits[h].name + "' is in the comp but ae_key did not make it: rename it, or key another plate.");
        if (hits[h].locked === true) fail("bad_args", "'" + hits[h].name + "' is locked.");
        old.push(hits[h]);
      }
    }
    if (old.length && args.replace_existing !== true) {
      var shown = [];
      for (i = 0; i < old.length && i < 8; i++) shown.push("'" + old[i].name + "'");
      fail("bad_args", shown.join(", ") + " already in the comp: pass replace_existing, or key another plate.");
    }
    var folderName = String(args.folder_name || "Chroma MCP");
    var startTime = onFrameGrid(comp, args.start_time);
    var before = { enabled: plate.enabled === true, matte: null, matte_type: null };
    try {
      if (plate.trackMatteLayer) {
        before.matte = plate.trackMatteLayer;
        before.matte_type = plate.trackMatteType;
      }
    } catch (eB) {}
    var result = null;
    A.withUndo("Chroma AE MCP: key", function () {
      var imported = [];
      var added = [];
      var madeFolder = null;
      var plateTouched = false;
      try {
        var folder = rootFolderNamed(folderName);
        if (!folder) {
          folder = app.project.items.addFolder(folderName);
          madeFolder = folder;
        }
        var made = {};
        var layers = [];
        var sequences = [];
        // The cut-out first: each new layer goes directly above the plate, so the matte (made second) sits nearest the
        // plate and the cut-out, the layer to look at, above it.
        for (k = 0; k < wanted.length; k++) {
          var w = wanted[k];
          var seq = importSequence(w.file, args.fps, args.pixel_aspect);
          imported.push(seq);
          seq.name = w.name;
          try {
            seq.parentFolder = folder;
          } catch (eF) {}
          var l = null;
          if (direct) {
            l = plate.duplicate();
            added.push(l);
            stripDuplicate(l);
            l.replaceSource(seq, false);
          } else {
            l = comp.layers.add(seq);
            added.push(l);
            l.moveBefore(plate);
          }
          l.name = w.name;
          l.startTime = startTime;
          setSpan(l, startTime, startTime + seq.duration);
          l.enabled = w.kind === "cutout" ? args.cutout_on === true : false;
          made[w.kind] = l;
        }
        if (wantsMatte) {
          plateTouched = true;
          plate.setTrackMatte(made.matte, TrackMatteType.ALPHA);
        }
        if (args.plate_enabled === true || args.plate_enabled === false) {
          plateTouched = true;
          plate.enabled = args.plate_enabled;
        }
        // Last, once nothing that can fail is left: an earlier run's layers and the footage nothing reads now.
        var removedLayers = [];
        var removedItems = [];
        var notRemoved = [];
        var clearedMatte = null;
        for (k = 0; k < old.length; k++) {
          try {
            var pm = plate.trackMatteLayer;
            if (!wantsMatte && pm && pm.id === old[k].id) clearedMatte = String(old[k].name);
          } catch (eM) {}
          removeLayerAndItem(old[k], notRemoved, removedLayers, removedItems);
        }
        for (k = 0; k < wanted.length; k++) {
          var lay = made[wanted[k].kind];
          layers.push({ kind: wanted[k].kind, id: lay.id, name: lay.name, index: lay.index, enabled: lay.enabled === true });
          sequences.push({ kind: wanted[k].kind, id: imported[k].id, name: wanted[k].name, file: fileOf(imported[k]), frames: Math.round(imported[k].duration * args.fps) });
        }
        var pmNow = matteInfo(plate);
        result = {
          layers: layers,
          sequences: sequences,
          removed_layers: removedLayers,
          removed_items: removedItems,
          not_removed: notRemoved,
          replaced: old.length > 0,
          plate: { id: plate.id, name: plate.name, enabled: plate.enabled === true, matte: pmNow ? { id: pmNow.id, name: pmNow.name } : null, previous_matte: before.matte ? { id: before.matte.id, name: before.matte.name } : null, cleared_matte: clearedMatte },
          folder: { id: folder.id, name: folder.name, created: madeFolder !== null }
        };
      } catch (e) {
        for (k = 0; k < added.length; k++) {
          try {
            added[k].remove();
          } catch (e1) {}
        }
        if (plateTouched) {
          try {
            plate.enabled = before.enabled;
          } catch (e2) {}
          try {
            if (before.matte) plate.setTrackMatte(before.matte, before.matte_type);
            else if (typeof plate.removeTrackMatte === "function") plate.removeTrackMatte();
          } catch (e3) {}
        }
        for (k = 0; k < imported.length; k++) {
          try {
            imported[k].remove();
          } catch (e4) {}
        }
        if (madeFolder) {
          try {
            if (madeFolder.numItems === 0) madeFolder.remove();
          } catch (e5) {}
        }
        throw e;
      }
    });
    return result;
  };
})($.global);
