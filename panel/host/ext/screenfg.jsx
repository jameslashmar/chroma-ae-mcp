// panel/host/ext/screenfg.jsx
//
// Host functions for ae_screen_foreground: keeping what passes in front of a
// replaced green or blue screen (a hand, a finger, a pen) over the insert.
// Every name starts with "screenfg".
//
// - screenfgInfo (read): the comp, the insert layer (its effects, its motion
//   blur, its pin's corner values on every frame of its span), the plate layer,
//   and the parts of an earlier build found by name
// - screenfgApply (guarded write), mode "build": one undo group that makes
//     '<name> KEY'   a precomp of a duplicate of the plate with Keylight on it
//                    (Replace Method Source; off until the server has measured)
//     '<name> AREA'  a precomp of a duplicate of the insert, grown by Minimax:
//                    the KEY layer's alpha matte, so the key only acts where the
//                    insert is
//     '<name> WRAP'  a comp of two KEY layers: blur(1 - alpha) times alpha, the
//                    band just inside the subject's edge (a luma matte)
//     '<name> wrap OUT (old screen)'  the insert filled with the old screen's
//                    colour, blurred, in Subtract, through the WRAP matte
//     '<name> wrap IN (new screen)'   the insert blurred, in Add, through the
//                    WRAP matte
//   and optionally CC Force Motion Blur on the insert with the shutter centred
//   on the frame (phase = -angle / 2), because the track sits on the middle of
//   the plate's blur; mode "set": the measured values on those parts
// - screenfgRead (read): the read-back for the receipt, in a separate call
//
// Rules: ES3 only; reads change nothing; the write checks the guard first and
// validates before A.withUndo; effects are looked up again after every
// addProperty; a failed build removes what it made in the same call.

(function (G) {
  var A = G.__chromaAe;
  if (!A) {
    return;
  }

  var MAX_FRAMES = 3000;
  var KEYLIGHT = "Keylight 906";
  var KL_VIEW = "Keylight 906-0002";
  var KL_COLOUR = "Keylight 906-0004";
  var KL_CLIP_BLACK = "Keylight 906-0012";
  var KL_CLIP_WHITE = "Keylight 906-0013";
  // Screen Despot White: small opaque leftovers inside the screen (a tracking marker's light rim) taken out.
  var KL_DESPOT_WHITE = "Keylight 906-0018";
  var KL_REPLACE = "Keylight 906-0019";
  var SHIFT = "ADBE Shift Channels";
  var INVERT = "ADBE Invert";
  var BOX = "ADBE Box Blur2";
  var MINIMAX = "ADBE Minimax";
  // Minimax's Channel menu on AE 27: 1 Color, 2 Alpha, 3 Red, 4 Green, 5 Blue, 6 Alpha and Color (measured: only 2 and
  // 6 grow the alpha). The AREA is a matte, so it is the alpha that must grow; 1 left the AREA exactly the insert's.
  var MINIMAX_ALPHA = 2;
  var FILL = "ADBE Fill";
  var FORCE_MB = "CC Force Motion Blur";
  // Change To Color, before Keylight: tracking markers on the screen turned to the key colour so they key out with it.
  // Its Hue tolerance covers about +-tolerance x 180 degrees (measured on AE 27.0: 0.1 changed hues 10 degrees off, not 20).
  var CTC = "ADBE Change To Color";
  var PIN_MATCHES = ["CC Power Pin", "ADBE Corner Pin"];
  // Shift Channels' menu: 1 Alpha ... 9 Full On (measured on AE 27.0).
  var SHIFT_ALPHA = 1;
  var SHIFT_FULL_ON = 9;
  var SUFFIX = {
    key: " KEY",
    area: " AREA",
    wrap: " WRAP",
    wrap_in: " wrap IN (new screen)",
    wrap_out: " wrap OUT (old screen)",
    // Plain (black-and-white) markers: a sequence of them painted out, laid over the plate just before Keylight
    // (Calculations; the layer itself off), or a hold-out on top of the KEY comp in Silhouette Alpha.
    markers: " MARKERS",
    markers_paint: " MARKERS paint"
  };
  var CALC = "ADBE Calculations";
  var CALC_LAYER = "ADBE Calculations-0006";
  var CALC_OPACITY = "ADBE Calculations-0008";

  // Silhouette Alpha (the scripting enum is spelt SILHOUETE on most versions).
  function silhouetteAlpha() {
    if (typeof BlendingMode === "undefined") return null;
    if (BlendingMode.SILHOUETE_ALPHA !== undefined) return BlendingMode.SILHOUETE_ALPHA;
    if (BlendingMode.SILHOUETTE_ALPHA !== undefined) return BlendingMode.SILHOUETTE_ALPHA;
    return null;
  }

  // The KEY comp's keyed plate: the layer with Keylight (a MARKERS layer may sit above it).
  function keyInnerOf(keyComp) {
    if (!keyComp) return null;
    for (var i = 1; i <= keyComp.numLayers; i++) if (lastEffect(keyComp.layer(i), KEYLIGHT)) return keyComp.layer(i);
    return keyComp.numLayers >= 1 ? keyComp.layer(1) : null;
  }

  function markersLayerOf(keyComp, name) {
    if (!keyComp) return null;
    for (var i = 1; i <= keyComp.numLayers; i++) if (keyComp.layer(i).name === name + SUFFIX.markers) return keyComp.layer(i);
    return null;
  }

  // The markers' paint on the KEY comp's plate: Calculations named '<name> MARKERS paint'.
  function markersPaintOf(inner, name) {
    if (!inner) return null;
    var fx = fxOf(inner);
    if (!fx) return null;
    for (var i = 1; i <= fx.numProperties; i++) {
      var e = fx.property(i);
      if (e.matchName === CALC && e.name === name + SUFFIX.markers_paint) return e;
    }
    return null;
  }

  // Whether a layer's own pixels are the comp's: its source the comp's size and pixel shape, laid at the centre at 100%,
  // unrotated, 2D, nothing keyed or driven. Calculations reads a second layer in the first layer's own pixels, so the
  // paint (made from the KEY comp's renders) lines up only then.
  function layerIsComp(l, comp) {
    try {
      if (l.threeDLayer) return false;
      var src = l.source;
      if (!src || src.width !== comp.width || src.height !== comp.height) return false;
      if (Math.abs((src.pixelAspect || 1) - comp.pixelAspect) > 1e-3) return false;
      var tg = l.property("ADBE Transform Group");
      var names = ["ADBE Anchor Point", "ADBE Position", "ADBE Scale", "ADBE Rotate Z"];
      for (var i = 0; i < names.length; i++) {
        var p = tg.property(names[i]);
        if (!p || p.numKeys > 0 || p.expressionEnabled) return false;
        if (p.dimensionsSeparated) return false;
      }
      var a = tg.property("ADBE Anchor Point").value;
      var pos = tg.property("ADBE Position").value;
      var sc = tg.property("ADBE Scale").value;
      var rot = tg.property("ADBE Rotate Z").value;
      var near = function (x, y) {
        return Math.abs(x - y) < 0.01;
      };
      return near(a[0], src.width / 2) && near(a[1], src.height / 2) && near(pos[0], comp.width / 2) && near(pos[1], comp.height / 2) && near(sc[0], 100) && near(sc[1], 100) && near(rot, 0);
    } catch (e) {
      return false;
    }
  }

  // Whether the tool may take x away: it carries the tool's mark, or (a layer or item made before the mark existed) no
  // comment at all and the exact name looked for, inside the tool's own KEY comp. Anything with another comment is the
  // user's own and is left.
  function madeByTool(x) {
    if (marked(x)) return true;
    try {
      var c = x.comment;
      return c === undefined || c === null || String(c) === "";
    } catch (e) {
      return false;
    }
  }

  // Removes the MARKERS layer from the KEY comp (and the paint on its plate), and its sequence when nothing else uses it.
  // A layer of that name that carries someone else's comment is not the tool's: nothing is removed.
  function dropMarkers(keyComp, name) {
    var l = markersLayerOf(keyComp, name);
    if (l && !madeByTool(l)) return false;
    var paint = markersPaintOf(keyInnerOf(keyComp), name);
    if (paint) paint.remove();
    if (!l) return !!paint;
    var src = l.source;
    l.remove();
    try {
      if (src && src instanceof FootageItem && src.usedIn.length === 0 && madeByTool(src)) src.remove();
    } catch (eR) {}
    return true;
  }

  function fail(kind, message, extra) {
    var e = new Error(message);
    e.__kind = kind;
    if (extra) {
      if (extra.actual !== undefined) e.__actual = extra.actual;
      if (extra.expected !== undefined) e.__expected = extra.expected;
    }
    throw e;
  }

  function assertGuard(expect) {
    if (!expect || expect.project_path === undefined) {
      fail("guard", "Mutation refused: no expect.project_path given.");
    }
    var g = A.checkGuard({ expect: expect });
    if (!g.ok) {
      fail("guard", "Target guard refused mutation: the open project or comp does not match expect. Stop and re-read state.", {
        expected: expect,
        actual: { project_path: g.project_path, comp_id: g.comp_id, comp_is_valid: g.comp_is_valid }
      });
    }
  }

  function isNum(v) {
    return typeof v === "number" && isFinite(v);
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

  function findLayer(comp, sel) {
    var i;
    if (!sel) fail("bad_args", "layer selector missing");
    if (sel.id !== undefined && sel.id !== null) {
      for (i = 1; i <= comp.numLayers; i++) {
        if (comp.layer(i).id === sel.id) return comp.layer(i);
      }
      fail("not_found", "No layer with id " + sel.id + " in comp " + comp.id);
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

  function layerByIndexId(comp, sel, what) {
    if (!sel || typeof sel.index !== "number" || typeof sel.id !== "number") fail("bad_args", what + " needs both an index and an id");
    if (sel.index < 1 || sel.index > comp.numLayers) fail("not_found", what + ": layer index " + sel.index + " out of range");
    var l = comp.layer(sel.index);
    if (l.id !== sel.id) fail("guard", what + ": layer " + sel.index + " is not the layer read earlier (id " + sel.id + "); the stack changed. Re-read and retry.");
    return l;
  }

  function layerById(comp, id) {
    for (var i = 1; i <= comp.numLayers; i++) {
      if (comp.layer(i).id === id) return comp.layer(i);
    }
    return null;
  }

  function compByName(name) {
    var found = null;
    for (var i = 1; i <= app.project.numItems; i++) {
      var it = app.project.item(i);
      if (it instanceof CompItem && it.name === name) {
        if (found) return { many: true };
        found = it;
      }
    }
    return found;
  }

  function layerByName(comp, name) {
    var found = null;
    for (var i = 1; i <= comp.numLayers; i++) {
      if (comp.layer(i).name === name) {
        if (found) return { many: true };
        found = comp.layer(i);
      }
    }
    return found;
  }

  function fxOf(layer) {
    return layer.property("ADBE Effect Parade");
  }

  function effectsOf(layer, matchName) {
    var out = [];
    var fx = fxOf(layer);
    if (!fx) return out;
    for (var i = 1; i <= fx.numProperties; i++) {
      if (fx.property(i).matchName === matchName) out.push(i);
    }
    return out;
  }

  // The last effect with this match name, looked up fresh.
  function lastEffect(layer, matchName) {
    var idx = effectsOf(layer, matchName);
    if (idx.length === 0) return null;
    return fxOf(layer).property(idx[idx.length - 1]);
  }

  function addEffect(layer, matchName) {
    var fx = fxOf(layer);
    if (!fx) fail("bad_args", "Layer \"" + layer.name + "\" takes no effects");
    var made = null;
    try {
      made = fx.addProperty(matchName);
    } catch (e) {
      made = null;
    }
    if (!made) fail("failed", "The effect " + matchName + " could not be added on this AE.");
    return lastEffect(layer, matchName);
  }

  function removeEffects(layer, matchName) {
    var idx = effectsOf(layer, matchName);
    for (var k = idx.length - 1; k >= 0; k--) fxOf(layer).property(idx[k]).remove();
    return idx.length;
  }

  function param(effect, matchName, what) {
    var p = null;
    try {
      p = effect.property(matchName);
    } catch (e) {
      p = null;
    }
    if (!p) fail("failed", what + ": the parameter " + matchName + " was not found on this AE.");
    return p;
  }

  function setParam(layer, effectMatch, paramMatch, value) {
    var e = lastEffect(layer, effectMatch);
    if (!e) fail("failed", effectMatch + " is not on \"" + layer.name + "\"");
    param(e, paramMatch, effectMatch).setValue(value);
  }

  function valueOf(p) {
    var v = null;
    try {
      v = p.value;
    } catch (e) {
      v = null;
    }
    if (v !== null && typeof v === "object" && v.length !== undefined) {
      var a = [];
      for (var i = 0; i < v.length; i++) a.push(Number(v[i]));
      return a;
    }
    return v;
  }

  function pinOf(layer) {
    for (var k = 0; k < PIN_MATCHES.length; k++) {
      var e = lastEffect(layer, PIN_MATCHES[k]);
      if (e) return { effect: e, kind: PIN_MATCHES[k] };
    }
    return null;
  }

  // The first four two-dimensional parameters of a pin effect: its corners, in whatever order it keeps them.
  function pinCornerProps(effect) {
    var out = [];
    for (var i = 1; i <= effect.numProperties && out.length < 4; i++) {
      var p = effect.property(i);
      var t = null;
      try {
        t = p.propertyValueType;
      } catch (e) {
        t = null;
      }
      if (t === PropertyValueType.TwoD_SPATIAL || t === PropertyValueType.TwoD) out.push(p);
    }
    return out;
  }

  function sourceKind(l) {
    var s = null;
    try {
      s = l.source;
    } catch (e) {
      s = null;
    }
    if (!s) return "none";
    if (s instanceof CompItem) return "comp";
    if (s instanceof FootageItem) return "footage";
    return "other";
  }

  function hasVideo(l) {
    var v = true;
    try {
      v = l.hasVideo !== false;
    } catch (e) {
      v = true;
    }
    return v;
  }

  function opacityKeyed(l) {
    var n = 0;
    try {
      n = l.property("ADBE Transform Group").property("ADBE Opacity").numKeys;
    } catch (e) {
      n = 0;
    }
    return n > 0;
  }

  function baseName(insertName) {
    var s = String(insertName);
    if (s.length > 7 && s.substring(s.length - 7) === " INSERT") return s.substring(0, s.length - 7);
    return s;
  }

  function namesFor(name) {
    return {
      key: name + SUFFIX.key,
      area: name + SUFFIX.area,
      wrap: name + SUFFIX.wrap,
      wrap_in: name + SUFFIX.wrap_in,
      wrap_out: name + SUFFIX.wrap_out
    };
  }

  function ours(name, l) {
    var n = namesFor(name);
    return l.name === n.key || l.name === n.area || l.name === n.wrap || l.name === n.wrap_in || l.name === n.wrap_out;
  }

  function endsWith(s, suffix) {
    s = String(s);
    return s.length >= suffix.length && s.substring(s.length - suffix.length) === suffix;
  }

  // What a screen replacement made, for any screen: an insert (ae_screen_replace), a copy of one (its wrap IN and OUT),
  // its reflections (a copy of the plate with Levels, in Screen), or this tool's parts. Two screens replaced on one
  // plate stack as [A INSERT, B INSERT, plate]: the first layer below A was taken for the plate, and A's key was
  // pulled from B's picture.
  function screenPart(l) {
    var n = String(l.name);
    if (endsWith(n, " INSERT") || endsWith(n, " reflections")) return true;
    for (var k in SUFFIX) {
      if (SUFFIX.hasOwnProperty(k) && endsWith(n, SUFFIX[k])) return true;
    }
    var s = null;
    try {
      s = l.source;
    } catch (e) {
      s = null;
    }
    return !!(s && s instanceof CompItem && endsWith(s.name, " INSERT"));
  }

  // The plate when none is named: the first enabled layer below the insert with a picture that no screen replacement
  // made.
  function guessPlate(comp, ins, name) {
    for (var i = ins.index + 1; i <= comp.numLayers; i++) {
      var l = comp.layer(i);
      if (!l.enabled || !hasVideo(l) || ours(name, l) || screenPart(l)) continue;
      var k = sourceKind(l);
      if (k === "footage" || k === "comp") return l;
    }
    return null;
  }

  function parentName(l) {
    var p = null;
    try {
      p = l.parent;
    } catch (e) {
      p = null;
    }
    return p ? String(p.name) : null;
  }

  function brief(l) {
    if (!l) return null;
    return { index: l.index, id: l.id, name: l.name, locked: l.locked === true, enabled: l.enabled === true, source_kind: sourceKind(l), parent: parentName(l), three_d: l.threeDLayer === true };
  }

  // The KEY and AREA comps are precomps of copies of the plate and the insert: a copy loses a parent that stays in this
  // comp (AE cannot parent across comps), and a 3D one is seen through the precomp's own camera, so either would sit off
  // the layer it copies and the key would be pulled from the wrong pixels.
  function refuseUncopyable(l, what, part) {
    var pn = parentName(l);
    if (pn !== null) fail("refused", "The " + what + " \"" + l.name + "\" has a parent (\"" + pn + "\"): its copy in the " + part + " comp would lose it and sit off the " + what + ". Unparent it first, or precompose it with its parent.");
    if (l.threeDLayer === true) fail("refused", "The " + what + " \"" + l.name + "\" is a 3D layer: its copy in the " + part + " comp would be seen through that comp's camera, not this comp's. Make it 2D, or precompose it, first.");
  }

  function effectList(l) {
    var out = [];
    var fx = fxOf(l);
    if (!fx) return out;
    for (var i = 1; i <= fx.numProperties && i <= 40; i++) {
      var e = fx.property(i);
      out.push({ index: i, match: e.matchName, name: e.name, enabled: e.enabled === true });
    }
    return out;
  }

  function forceMbFacts(l) {
    var e = lastEffect(l, FORCE_MB);
    if (!e) return null;
    var f = { enabled: e.enabled === true, override: null, angle: null, phase: null };
    try {
      f.override = Number(e.property("CC Force Motion Blur-0002").value);
      f.angle = Number(e.property("CC Force Motion Blur-0003").value);
      f.phase = Number(e.property("CC Force Motion Blur-0005").value);
    } catch (eP) {}
    return f;
  }

  // What the build makes carries this comment (the Project panel's and the timeline's Comment column), so a comp or a
  // layer that only has a part's name (the user's own "Phone KEY") is never taken for a part, nor removed with them.
  var MADE_BY = "Chroma AE MCP: an ae_screen_foreground part";

  function mark(x) {
    try {
      x.comment = MADE_BY;
    } catch (e) {}
  }

  function marked(x) {
    try {
      return String(x.comment) === MADE_BY;
    } catch (e) {
      return false;
    }
  }

  function existingParts(comp, name) {
    var n = namesFor(name);
    var out = { layers: {}, comps: {} };
    var keys = ["key", "area", "wrap", "wrap_in", "wrap_out"];
    for (var k = 0; k < keys.length; k++) {
      var l = layerByName(comp, n[keys[k]]);
      if (l && l.many) out.layers[keys[k]] = { many: true };
      else out.layers[keys[k]] = l ? { index: l.index, id: l.id, source_id: l.source ? l.source.id : null, marked: marked(l) } : null;
    }
    // A part comp is this comp's: the source of its own part layer, or one of that name no comp uses (left by a
    // removed layer) that this tool made. Another screen's parts can carry the same names (two phones, both "Phone
    // screen"): found by name alone, the HD phone 01's call took phone 02's KEY, AREA and WRAP comps and removed them;
    // and an unused comp of the user's with that name was taken for a part and then removed with remove: true.
    var cks = ["key", "area", "wrap"];
    for (var c = 0; c < cks.length; c++) {
      var own = layerByName(comp, n[cks[c]]);
      var src = own && !own.many && own.source instanceof CompItem && own.source.name === n[cks[c]] ? own.source : null;
      if (!src) {
        var it = compByName(n[cks[c]]);
        if (it && !it.many && it.usedIn.length === 0 && marked(it)) src = it;
      }
      out.comps[cks[c]] = src ? { id: src.id, marked: marked(src) } : null;
    }
    return out;
  }

  // What an earlier build copied from its insert: the AREA comp's layer, wrap OUT and wrap IN are duplicates of the
  // insert made once, at the build, and a re-tune only sets their parameters. For each: its source, its span on this
  // comp's time, and for wrap IN how far its pin corners and Position are from the insert's on the insert's frames (px).
  // After a track fix (the insert re-keyed, or a new insert written) they keyed, matted and wrapped the old quad; and a
  // second insert of the same name (a `range` write) took the first one's parts and switched its key off.
  function partCopies(comp, ex, frames) {
    var out = [];
    var specs = [["wrap_in", ex.layers.wrap_in], ["wrap_out", ex.layers.wrap_out]];
    for (var i = 0; i < specs.length; i++) {
      var ref = specs[i][1];
      var l = ref && !ref.many ? layerById(comp, ref.id) : null;
      if (l) out.push({ part: specs[i][0], layer: l, offset: 0 });
    }
    var areaL = ex.layers.area && !ex.layers.area.many ? layerById(comp, ex.layers.area.id) : null;
    var areaC = null;
    try {
      areaC = ex.comps.area ? app.project.itemByID(ex.comps.area.id) : null;
    } catch (eA) {
      areaC = null;
    }
    if (areaL && areaC && areaC instanceof CompItem && areaC.numLayers >= 1) out.push({ part: "area", layer: areaC.layer(1), offset: Number(areaL.startTime) || 0 });
    var rows = [];
    for (var k = 0; k < out.length; k++) {
      var c = out[k];
      var src = null;
      try {
        src = c.layer.source;
      } catch (eS) {
        src = null;
      }
      var row = { part: c.part, source_id: src ? src.id : null, in_point: c.offset + Number(c.layer.inPoint), out_point: c.offset + Number(c.layer.outPoint) };
      var pin = c.part === "wrap_in" && frames.length ? pinOf(c.layer) : null;
      if (pin) {
        var props = pinCornerProps(pin.effect);
        var pos = c.layer.property("ADBE Transform Group").property("ADBE Position");
        var d = 0;
        for (var f = 0; f < frames.length; f++) {
          var t = frames[f].t;
          for (var q = 0; q < props.length && q < frames[f].c.length; q++) {
            var v = props[q].valueAtTime(t, false);
            d = Math.max(d, Math.abs(Number(v[0]) - frames[f].c[q][0]), Math.abs(Number(v[1]) - frames[f].c[q][1]));
          }
          var pv = pos.valueAtTime(t, false);
          d = Math.max(d, Math.abs(Number(pv[0]) - frames[f].p[0]), Math.abs(Number(pv[1]) - frames[f].p[1]));
        }
        row.pin_px = d;
      }
      rows.push(row);
    }
    return rows;
  }

  // The layer directly above the insert that the insert mattes: ae_screen_replace's '<name> reflections' (a copy of the
  // plate in Screen mode, the glass's glare). What crosses the screen goes above it. Null when there is none.
  function glassOver(comp, ins) {
    if (ins.index <= 1) return null;
    var up = comp.layer(ins.index - 1);
    var m = null;
    try {
      m = up.trackMatteLayer;
    } catch (e) {
      m = null;
    }
    return m && m.id === ins.id ? up : null;
  }

  // A layer of this comp, not a part, that shows `sourceId`: the insert the parts were copied from.
  function ownerOf(comp, name, sourceId) {
    for (var i = 1; i <= comp.numLayers; i++) {
      var l = comp.layer(i);
      var s = null;
      try {
        s = l.source;
      } catch (e) {
        s = null;
      }
      if (s && s.id === sourceId && !ours(name, l)) return { index: l.index, id: l.id, name: l.name };
    }
    return null;
  }

  // All five layers and three comps by their names: a set this tool made, even before parts were marked.
  function wholeSet(ex) {
    var all = ["key", "area", "wrap", "wrap_in", "wrap_out"];
    for (var i = 0; i < all.length; i++) {
      var l = ex.layers[all[i]];
      if (!l || l.many) return false;
    }
    return !!(ex.comps.key && ex.comps.area && ex.comps.wrap);
  }

  // Whether ae_screen_replace masked the insert to the screen's own outline (its "Screen shape" mask).
  function hasShapeMask(layer) {
    try {
      var mp = layer.property("ADBE Mask Parade");
      for (var i = 1; mp && i <= mp.numProperties; i++) if (mp.property(i).name === "Screen shape") return true;
    } catch (e) {}
    return false;
  }

  function layerVec(l, match, t) {
    try {
      var v = l.property("ADBE Transform Group").property(match).valueAtTime(t, false);
      return [Number(v[0]), Number(v[1])];
    } catch (e) {
      return null;
    }
  }

  function layerNum(l, match, t) {
    try {
      var v = Number(l.property("ADBE Transform Group").property(match).valueAtTime(t, false));
      return isNum(v) ? v : null;
    } catch (e) {
      return null;
    }
  }

  // Whether a property can change over time (keys or an expression): read on every frame, else once.
  function moves(p) {
    try {
      return p.numKeys > 0 || (p.expressionEnabled === true && String(p.expression) !== "");
    } catch (e) {
      return true;
    }
  }

  // A project setting, or undefined where this AE has none.
  function projectSetting(key) {
    var v;
    try {
      v = app.project[key];
    } catch (e) {
      v = undefined;
    }
    return v;
  }

  // args: { comp_id, insert: selector, plate?: selector, name? }
  A.screenfgInfo = function (args) {
    var comp = requireComp(args.comp_id);
    var ins = findLayer(comp, args.insert);
    var name = args.name ? String(args.name) : baseName(ins.name);
    var plate = args.plate ? findLayer(comp, args.plate) : guessPlate(comp, ins, name);
    var fps = Number(comp.frameRate);
    if (!(fps > 0)) fps = 25;
    var shutterAngle = null;
    var shutterPhase = null;
    try {
      shutterAngle = Number(comp.shutterAngle);
      shutterPhase = Number(comp.shutterPhase);
    } catch (eS) {}
    var pin = pinOf(ins);
    var frames = [];
    var truncated = false;
    // The comp's frames the layer shows, on the frame grid: from the first at or after its in point to the last before
    // its out point. ae_screen_replace cuts an insert under motion blur half a frame before its first key; sampled from
    // there, every pin, every hold-out render and the MARKERS layer's start fell between frames, where the plate shows
    // the frame before, and the hold-out landed a frame late.
    var f0 = Math.ceil(Math.max(0, ins.inPoint) * fps - 1e-6);
    var t0Info = f0 / fps;
    // How many frames the layer shows; its pins are read on the first MAX_FRAMES of them.
    var spanFrames = Math.max(0, Math.ceil(Math.min(comp.duration, ins.outPoint) * fps - 1e-6) - f0);
    if (pin) {
      var props = pinCornerProps(pin.effect);
      var tgI = ins.property("ADBE Transform Group");
      var pos = tgI.property("ADBE Position");
      // Anchor Point, Scale and Rotation too, on every frame when they change: ae_screen_replace's motion_blur
      // "transform_pin" keys the track's turn and size on the layer itself and leaves the pin only the rest.
      var anc = tgI.property("ADBE Anchor Point");
      var scl = tgI.property("ADBE Scale");
      var rot = tgI.property("ADBE Rotate Z");
      var ancMoves = moves(anc);
      var sclMoves = moves(scl);
      var rotMoves = moves(rot);
      var n = spanFrames;
      if (n > MAX_FRAMES) {
        n = MAX_FRAMES;
        truncated = true;
      }
      for (var f = 0; f < n; f++) {
        var t = (f0 + f) / fps;
        var cs = [];
        for (var c = 0; c < props.length; c++) {
          var v = props[c].valueAtTime(t, false);
          cs.push([Number(v[0]), Number(v[1])]);
        }
        var pv = pos.valueAtTime(t, false);
        var fr = { t: t, c: cs, p: [Number(pv[0]), Number(pv[1])] };
        if (ancMoves) {
          var av = anc.valueAtTime(t, false);
          fr.a = [Number(av[0]), Number(av[1])];
        }
        if (sclMoves) {
          var sv = scl.valueAtTime(t, false);
          fr.s = [Number(sv[0]), Number(sv[1])];
        }
        if (rotMoves) fr.r = Number(rot.valueAtTime(t, false));
        frames.push(fr);
      }
    }
    var keylightOnPlate = plate ? effectsOf(plate, KEYLIGHT).length > 0 : false;
    var src = null;
    try {
      src = ins.source;
    } catch (eSrc) {
      src = null;
    }
    var srcPar = 1;
    try {
      if (src && Number(src.pixelAspect) > 0) srcPar = Number(src.pixelAspect);
    } catch (ePa) {
      srcPar = 1;
    }
    // Colour: how the wrap's Add and Subtract blend, and what AE does to an imported PNG (the markers' paint).
    var bpc = projectSetting("bitsPerChannel");
    var lb = projectSetting("linearBlending");
    var ws = projectSetting("workingSpace");
    var lz = projectSetting("linearizeWorkingSpace");
    // An earlier build's parts, and what they copied from their insert (this one, as it is now, or another).
    var ex = existingParts(comp, name);
    ex.copies = partCopies(comp, ex, frames);
    ex.owner = null;
    var insSrcId = src ? src.id : null;
    for (var pc = 0; pc < ex.copies.length; pc++) {
      var copySrc = ex.copies[pc].source_id;
      if (copySrc !== null && copySrc !== insSrcId) {
        ex.owner = ownerOf(comp, name, copySrc);
        if (ex.owner) break;
      }
    }
    return {
      comp: {
        id: comp.id,
        name: comp.name,
        width: comp.width,
        height: comp.height,
        pixel_aspect: comp.pixelAspect,
        fps: fps,
        duration: comp.duration,
        motion_blur: comp.motionBlur === true,
        shutter_angle: shutterAngle,
        shutter_phase: shutterPhase,
        bits_per_channel: bpc === undefined ? null : Number(bpc),
        linear_blending: lb === undefined ? null : lb === true,
        working_space: ws === undefined ? null : String(ws),
        linearize_working_space: lz === undefined ? null : lz === true
      },
      ae_version: String(app.version),
      can_set_track_matte: typeof ins.setTrackMatte === "function",
      has_subtract: typeof BlendingMode !== "undefined" && BlendingMode.SUBTRACT !== undefined,
      name: name,
      insert: {
        index: ins.index,
        id: ins.id,
        name: ins.name,
        locked: ins.locked === true,
        enabled: ins.enabled === true,
        parent: parentName(ins),
        three_d: ins.threeDLayer === true,
        in_point: ins.inPoint,
        out_point: ins.outPoint,
        source_kind: sourceKind(ins),
        source_pixel_aspect: srcPar,
        source_id: src ? src.id : null,
        motion_blur: ins.motionBlur === true,
        opacity_keyed: opacityKeyed(ins),
        effects: effectList(ins),
        pin: pin ? pin.kind : null,
        force_mb: forceMbFacts(ins),
        shape_mask: hasShapeMask(ins),
        // The layer's anchor, scale and rotation at its first frame, for the frames that do not carry their own (they
        // do when it changes): with the Position per frame they carry the pin's corners from the layer's own pixels
        // into the comp's.
        anchor: layerVec(ins, "ADBE Anchor Point", t0Info),
        scale: layerVec(ins, "ADBE Scale", t0Info),
        rotation: layerNum(ins, "ADBE Rotate Z", t0Info),
        frames: frames,
        frames_truncated: truncated,
        span_frames: spanFrames
      },
      plate: brief(plate),
      plate_has_keylight: keylightOnPlate,
      existing: ex
    };
  };

  // ---------- the write ----------

  function removeQuiet(thing) {
    try {
      thing.remove();
    } catch (e) {}
  }

  function setForceMb(ins, mb) {
    var e = lastEffect(ins, FORCE_MB);
    var added = false;
    var before = forceMbFacts(ins);
    if (!e) {
      e = addEffect(ins, FORCE_MB);
      added = true;
    }
    e = lastEffect(ins, FORCE_MB);
    param(e, "CC Force Motion Blur-0002", FORCE_MB).setValue(1);
    e = lastEffect(ins, FORCE_MB);
    param(e, "CC Force Motion Blur-0003", FORCE_MB).setValue(mb.angle);
    e = lastEffect(ins, FORCE_MB);
    param(e, "CC Force Motion Blur-0005", FORCE_MB).setValue(mb.phase);
    return { added: added, before: before, angle: mb.angle, phase: mb.phase };
  }

  function checkNumber(v, lo, hi, what) {
    if (!isNum(v) || v < lo || v > hi) fail("bad_args", what + " must be a number from " + lo + " to " + hi + " (got " + v + ")");
  }

  function checkColour(c, what) {
    if (!c || c.length !== 3) fail("bad_args", what + " must be [r, g, b] in 0..1");
    for (var i = 0; i < 3; i++) checkNumber(c[i], 0, 1, what);
  }

  function build(comp, a) {
    var ins = layerByIndexId(comp, a.insert, "The insert layer");
    var plate = layerByIndexId(comp, a.plate, "The plate layer");
    var name = String(a.name);
    var n = namesFor(name);
    if (ins.id === plate.id) fail("bad_args", "The insert and the plate are the same layer.");
    if (ins.locked) fail("refused", "The insert layer \"" + ins.name + "\" is locked; unlock it first.");
    if (plate.locked) fail("refused", "The plate layer \"" + plate.name + "\" is locked; unlock it first.");
    if (typeof ins.setTrackMatte !== "function") fail("refused", "Layer-based track mattes are needed (After Effects 23 or later).");
    if (typeof BlendingMode === "undefined" || BlendingMode.SUBTRACT === undefined) fail("refused", "This AE has no Subtract blending mode.");
    if (opacityKeyed(ins)) fail("refused", "The insert's Opacity is keyframed; the wrap layers copy it and set their own opacity. Remove the keys or bake them into the insert comp first.");
    if (effectsOf(plate, KEYLIGHT).length > 0) fail("refused", "The plate \"" + plate.name + "\" already has Keylight on it: the key here is made on a copy of the plate as it was shot. Turn that Keylight off or name the unkeyed plate.");
    refuseUncopyable(plate, "plate", "KEY");
    refuseUncopyable(ins, "insert", "AREA");
    var keysToCheck = ["key", "area", "wrap", "wrap_in", "wrap_out"];
    for (var k = 0; k < keysToCheck.length; k++) {
      if (layerByName(comp, n[keysToCheck[k]])) fail("exists", "A layer named \"" + n[keysToCheck[k]] + "\" is already in the comp; the parts of an earlier call are re-tuned, not rebuilt (the server reads them first).");
    }
    var cks = ["key", "area", "wrap"];
    for (var c = 0; c < cks.length; c++) {
      if (compByName(n[cks[c]])) fail("exists", "A comp named \"" + n[cks[c]] + "\" is already in the project; rename or remove it, or pass another name.");
    }
    checkNumber(a.grow_px, 0, 200, "grow_px");
    checkNumber(a.map_radius, 0, 200, "map_radius");
    checkNumber(a.light_radius, 0, 500, "light_radius");
    if (a.insert_mb) {
      checkNumber(a.insert_mb.angle, 0, 720, "insert_mb.angle");
      checkNumber(a.insert_mb.phase, -360, 360, "insert_mb.phase");
    }
    // ae_screen_replace's '<name> reflections' (the glass's glare, a plate copy in Screen mode the insert mattes) sits
    // directly above the insert: the parts go above it, or the hand in front got the glare screened over it again.
    var glass = glassOver(comp, ins);
    var glassId = glass ? glass.id : null;

    return A.withUndo("ae_screen_foreground: build", function () {
      var madeLayers = [];
      var madeComps = [];
      var mbOut = null;
      try {
        // KEY: the plate as it is composited (its own effects and transform kept), keyed in a precomp.
        var dup = plate.duplicate();
        try {
          dup.audioEnabled = false;
        } catch (eAu) {}
        var dupIndex = dup.index;
        var keyComp = comp.layers.precompose([dupIndex], n.key, true);
        madeComps.push(keyComp);
        var keyLayer = comp.layer(dupIndex);
        madeLayers.push(keyLayer);
        keyLayer.name = n.key;
        var keyInner = keyComp.layer(1);
        keyInner.enabled = true;
        addEffect(keyInner, KEYLIGHT);
        setParam(keyInner, KEYLIGHT, KL_REPLACE, 2);
        setParam(keyInner, KEYLIGHT, KL_CLIP_BLACK, 0);
        setParam(keyInner, KEYLIGHT, KL_CLIP_WHITE, 100);
        setParam(keyInner, KEYLIGHT, KL_VIEW, 11);
        lastEffect(keyInner, KEYLIGHT).enabled = false;

        // AREA: where the insert is, grown, as the KEY layer's alpha matte.
        ins = layerById(comp, a.insert.id);
        var ad = ins.duplicate();
        var adIndex = ad.index;
        var areaComp = comp.layers.precompose([adIndex], n.area, true);
        madeComps.push(areaComp);
        var areaLayer = comp.layer(adIndex);
        madeLayers.push(areaLayer);
        areaLayer.name = n.area;
        var areaInner = areaComp.layer(1);
        areaInner.enabled = true;
        removeEffects(areaInner, FORCE_MB);
        addEffect(areaInner, MINIMAX);
        setParam(areaInner, MINIMAX, "ADBE Minimax-0001", 2);
        setParam(areaInner, MINIMAX, "ADBE Minimax-0002", a.grow_px);
        setParam(areaInner, MINIMAX, "ADBE Minimax-0003", MINIMAX_ALPHA);
        areaLayer.enabled = false;
        keyLayer = layerById(comp, keyLayer.id);
        keyLayer.setTrackMatte(areaLayer, TrackMatteType.ALPHA);

        // WRAP: blur(1 - alpha) x alpha of the key, opaque, as a luma matte.
        var wrapComp = app.project.items.addComp(n.wrap, comp.width, comp.height, comp.pixelAspect, comp.duration, comp.frameRate);
        madeComps.push(wrapComp);
        var lo = wrapComp.layers.add(keyComp);
        lo.name = "1 - alpha, blurred";
        addEffect(lo, SHIFT);
        setParam(lo, SHIFT, "ADBE Shift Channels-0001", SHIFT_FULL_ON);
        setParam(lo, SHIFT, "ADBE Shift Channels-0002", SHIFT_ALPHA);
        setParam(lo, SHIFT, "ADBE Shift Channels-0003", SHIFT_ALPHA);
        setParam(lo, SHIFT, "ADBE Shift Channels-0004", SHIFT_ALPHA);
        addEffect(lo, INVERT);
        setParam(lo, INVERT, "ADBE Invert-0001", 1);
        addEffect(lo, BOX);
        setParam(lo, BOX, "ADBE Box Blur2-0001", a.map_radius);
        setParam(lo, BOX, "ADBE Box Blur2-0002", 3);
        setParam(lo, BOX, "ADBE Box Blur2-0004", 1);
        var hi = wrapComp.layers.add(keyComp);
        hi.name = "alpha";
        addEffect(hi, SHIFT);
        setParam(hi, SHIFT, "ADBE Shift Channels-0001", SHIFT_FULL_ON);
        setParam(hi, SHIFT, "ADBE Shift Channels-0002", SHIFT_ALPHA);
        setParam(hi, SHIFT, "ADBE Shift Channels-0003", SHIFT_ALPHA);
        setParam(hi, SHIFT, "ADBE Shift Channels-0004", SHIFT_ALPHA);
        hi.blendingMode = BlendingMode.MULTIPLY;
        var wrapLayer = comp.layers.add(wrapComp);
        madeLayers.push(wrapLayer);
        wrapLayer.name = n.wrap;
        wrapLayer.enabled = false;
        // With "Create Layers at Composition Start Time" off, layers.add starts the layer at the CTI: the matte would
        // be the KEY of seconds before, and none before the CTI. On the comp's own time, as KEY and AREA are.
        wrapLayer.startTime = 0;
        wrapLayer.inPoint = 0;
        wrapLayer.outPoint = comp.duration;

        // The two wrap layers: copies of the insert (its pin and keys), blurred, through the WRAP matte.
        ins = layerById(comp, a.insert.id);
        var wo = ins.duplicate();
        madeLayers.push(wo);
        wo.name = n.wrap_out;
        removeEffects(wo, FORCE_MB);
        addEffect(wo, FILL);
        setParam(wo, FILL, "ADBE Fill-0002", [0, 1, 0, 1]);
        addEffect(wo, BOX);
        setParam(wo, BOX, "ADBE Box Blur2-0001", a.light_radius);
        setParam(wo, BOX, "ADBE Box Blur2-0002", 3);
        setParam(wo, BOX, "ADBE Box Blur2-0004", 0);
        wo.blendingMode = BlendingMode.SUBTRACT;
        wo.property("ADBE Transform Group").property("ADBE Opacity").setValue(0);
        wo.setTrackMatte(wrapLayer, TrackMatteType.LUMA);
        ins = layerById(comp, a.insert.id);
        var wi = ins.duplicate();
        madeLayers.push(wi);
        wi.name = n.wrap_in;
        removeEffects(wi, FORCE_MB);
        addEffect(wi, BOX);
        setParam(wi, BOX, "ADBE Box Blur2-0001", a.light_radius);
        setParam(wi, BOX, "ADBE Box Blur2-0002", 3);
        setParam(wi, BOX, "ADBE Box Blur2-0004", 0);
        wi.blendingMode = BlendingMode.ADD;
        wi.property("ADBE Transform Group").property("ADBE Opacity").setValue(0);
        wi.setTrackMatte(wrapLayer, TrackMatteType.LUMA);

        // Order, top down: wrap IN, wrap OUT, WRAP, KEY, AREA, the insert's reflections (when it has them), the insert.
        ins = layerById(comp, a.insert.id);
        var base = glassId !== null ? layerById(comp, glassId) : null;
        areaLayer.moveBefore(base ? base : ins);
        keyLayer.moveBefore(areaLayer);
        wrapLayer.moveBefore(keyLayer);
        wo.moveBefore(wrapLayer);
        wi.moveBefore(wo);
        // Marked as this tool's: only marked parts are adopted or removed on their own (a whole set is, marked or not).
        for (var im = 0; im < madeComps.length; im++) mark(madeComps[im]);
        for (var il = 0; il < madeLayers.length; il++) mark(madeLayers[il]);

        if (a.insert_mb) mbOut = setForceMb(layerById(comp, a.insert.id), a.insert_mb);
      } catch (err) {
        for (var r = madeLayers.length - 1; r >= 0; r--) removeQuiet(madeLayers[r]);
        for (var q = madeComps.length - 1; q >= 0; q--) removeQuiet(madeComps[q]);
        throw err;
      }
      return {
        built: true,
        name: name,
        comps: { key: { id: keyComp.id, name: keyComp.name }, area: { id: areaComp.id, name: areaComp.name }, wrap: { id: wrapComp.id, name: wrapComp.name } },
        layers: {
          wrap_in: { index: wi.index, id: wi.id },
          wrap_out: { index: wo.index, id: wo.id },
          wrap: { index: wrapLayer.index, id: wrapLayer.id },
          key: { index: keyLayer.index, id: keyLayer.id },
          area: { index: areaLayer.index, id: areaLayer.id },
          insert: { index: layerById(comp, a.insert.id).index, id: a.insert.id }
        },
        inner: { key: keyComp.layer(1).id, area: areaComp.layer(1).id, wrap_blur: wrapComp.layer(2).id },
        insert_mb: mbOut
      };
    });
  }

  // The parts as the server read them: every one must still be there.
  function resolveParts(comp, p) {
    var names = ["wrap_in", "wrap_out", "wrap", "key", "area", "insert"];
    var out = {};
    for (var i = 0; i < names.length; i++) {
      var sel = p.layers ? p.layers[names[i]] : null;
      if (!sel) fail("bad_args", "parts.layers." + names[i] + " missing");
      out[names[i]] = layerByIndexId(comp, sel, "The " + names[i].replace("_", " ") + " layer");
    }
    var keyComp = requireComp(p.comps.key);
    var areaComp = requireComp(p.comps.area);
    var wrapComp = requireComp(p.comps.wrap);
    out.key_inner = keyInnerOf(keyComp);
    out.key_comp = keyComp;
    out.area_inner = areaComp.numLayers >= 1 ? areaComp.layer(1) : null;
    out.wrap_blur = null;
    for (var w = 1; w <= wrapComp.numLayers; w++) {
      if (effectsOf(wrapComp.layer(w), INVERT).length > 0) out.wrap_blur = wrapComp.layer(w);
    }
    if (!out.key_inner || !lastEffect(out.key_inner, KEYLIGHT)) fail("not_found", "The KEY comp has no layer with Keylight; rebuild (remove the parts and call again).");
    if (!out.area_inner || !lastEffect(out.area_inner, MINIMAX)) fail("not_found", "The AREA comp has no layer with Minimax; rebuild.");
    if (!out.wrap_blur || !lastEffect(out.wrap_blur, BOX)) fail("not_found", "The WRAP comp has no blurred layer; rebuild.");
    if (!lastEffect(out.wrap_out, FILL) || !lastEffect(out.wrap_out, BOX) || !lastEffect(out.wrap_in, BOX)) fail("not_found", "A wrap layer lost its effects; rebuild.");
    return out;
  }

  function setParams(comp, a) {
    var parts = resolveParts(comp, a.parts);
    var k = a.keylight || null;
    var wr = a.wrap || null;
    if (k) {
      if (k.colour !== undefined) checkColour(k.colour, "keylight.colour");
      if (k.clip_black !== undefined) checkNumber(k.clip_black, 0, 100, "keylight.clip_black");
      if (k.clip_white !== undefined) checkNumber(k.clip_white, 0, 100, "keylight.clip_white");
      if (k.despot_white !== undefined) checkNumber(k.despot_white, 0, 50, "keylight.despot_white");
    }
    if (wr) {
      if (wr.opacity !== undefined) checkNumber(wr.opacity, 0, 100, "wrap.opacity");
      if (wr.colour !== undefined) checkColour(wr.colour, "wrap.colour");
      if (wr.map_radius !== undefined) checkNumber(wr.map_radius, 0, 200, "wrap.map_radius");
      if (wr.light_radius !== undefined) checkNumber(wr.light_radius, 0, 500, "wrap.light_radius");
    }
    if (a.grow_px !== undefined) checkNumber(a.grow_px, 0, 200, "grow_px");
    var mk = a.markers;
    if (mk) {
      checkColour(mk.from, "markers.from");
      checkColour(mk.to, "markers.to");
      checkNumber(mk.hue_tolerance, 0, 2, "markers.hue_tolerance");
      checkNumber(mk.softness, 0, 1, "markers.softness");
    }
    if (a.insert_mb) {
      checkNumber(a.insert_mb.angle, 0, 720, "insert_mb.angle");
      checkNumber(a.insert_mb.phase, -360, 360, "insert_mb.phase");
      if (parts.insert.locked) fail("refused", "The insert layer is locked; unlock it to change its motion blur.");
    }
    if (wr && wr.opacity !== undefined && (opacityKeyed(parts.wrap_in) || opacityKeyed(parts.wrap_out))) fail("refused", "A wrap layer's Opacity is keyframed; remove the keys first.");
    // Every layer the set writes, before anything changes: AE refuses a script's write to a locked layer, and part way
    // through a re-tune's reset Keylight was already off, leaving the green plate over the insert.
    var writes = [];
    if (k || mk !== undefined) writes.push(parts.key_inner);
    if (wr && (wr.opacity !== undefined || wr.light_radius !== undefined || wr.colour !== undefined)) writes.push(parts.wrap_in, parts.wrap_out);
    if (wr && wr.map_radius !== undefined) writes.push(parts.wrap_blur);
    if (a.grow_px !== undefined) writes.push(parts.area_inner);
    if (a.plain_markers === null && a.name !== undefined) writes.push(parts.key_inner, markersLayerOf(parts.key_comp, String(a.name)));
    for (var wl = 0; wl < writes.length; wl++) {
      var lw = writes[wl];
      if (!lw || lw.locked !== true) continue;
      var inComp = null;
      try {
        inComp = lw.containingComp;
      } catch (eCc) {
        inComp = null;
      }
      fail("refused", "\"" + lw.name + "\"" + (inComp && inComp.id !== comp.id ? " in \"" + inComp.name + "\"" : "") + " is locked; unlock it first.");
    }
    return A.withUndo("ae_screen_foreground: set", function () {
      var done = [];
      var mbOut = null;
      if (k) {
        var inner = parts.key_inner;
        if (k.colour !== undefined) {
          setParam(inner, KEYLIGHT, KL_COLOUR, [k.colour[0], k.colour[1], k.colour[2]]);
          done.push("keylight.colour");
        }
        if (k.clip_black !== undefined) {
          setParam(inner, KEYLIGHT, KL_CLIP_BLACK, k.clip_black);
          done.push("keylight.clip_black");
        }
        if (k.clip_white !== undefined) {
          setParam(inner, KEYLIGHT, KL_CLIP_WHITE, k.clip_white);
          done.push("keylight.clip_white");
        }
        if (k.despot_white !== undefined) {
          setParam(inner, KEYLIGHT, KL_DESPOT_WHITE, k.despot_white);
          done.push("keylight.despot_white");
        }
        if (k.enabled !== undefined) {
          lastEffect(inner, KEYLIGHT).enabled = k.enabled === true;
          done.push("keylight.enabled");
        }
      }
      if (wr) {
        if (wr.opacity !== undefined) {
          parts.wrap_in.property("ADBE Transform Group").property("ADBE Opacity").setValue(wr.opacity);
          parts.wrap_out.property("ADBE Transform Group").property("ADBE Opacity").setValue(wr.opacity);
          done.push("wrap.opacity");
        }
        if (wr.colour !== undefined) {
          setParam(parts.wrap_out, FILL, "ADBE Fill-0002", [wr.colour[0], wr.colour[1], wr.colour[2], 1]);
          done.push("wrap.colour");
        }
        if (wr.map_radius !== undefined) {
          setParam(parts.wrap_blur, BOX, "ADBE Box Blur2-0001", wr.map_radius);
          done.push("wrap.map_radius");
        }
        if (wr.light_radius !== undefined) {
          setParam(parts.wrap_in, BOX, "ADBE Box Blur2-0001", wr.light_radius);
          setParam(parts.wrap_out, BOX, "ADBE Box Blur2-0001", wr.light_radius);
          done.push("wrap.light_radius");
        }
      }
      if (a.grow_px !== undefined) {
        setParam(parts.area_inner, MINIMAX, "ADBE Minimax-0002", a.grow_px);
        // An AREA built before the channel was right grows its colour only: set it to the alpha here too.
        setParam(parts.area_inner, MINIMAX, "ADBE Minimax-0003", MINIMAX_ALPHA);
        done.push("grow_px");
      }
      if (a.plain_markers === null && a.name !== undefined) {
        if (dropMarkers(parts.key_comp, String(a.name))) done.push("plain_markers.removed");
      }
      if (mk === null) {
        if (removeEffects(parts.key_inner, CTC) > 0) done.push("markers.removed");
      } else if (mk) {
        var ki = parts.key_inner;
        if (!lastEffect(ki, CTC)) {
          addEffect(ki, CTC);
          // Just before Keylight, after the plate's own effects (a grade, a LUT): its From and To were measured on the
          // plate as rendered with them, and the markers must be the key colour when Keylight sees them. At the top of
          // the stack it compared the ungraded plate with a graded colour, and the grade then moved its To colour.
          lastEffect(ki, CTC).moveTo(lastEffect(ki, KEYLIGHT).propertyIndex);
        }
        setParam(ki, CTC, "ADBE Change To Color-0001", [mk.from[0], mk.from[1], mk.from[2]]);
        setParam(ki, CTC, "ADBE Change To Color-0002", [mk.to[0], mk.to[1], mk.to[2]]);
        setParam(ki, CTC, "ADBE Change To Color-0003", 3);
        setParam(ki, CTC, "ADBE Change To Color-0004", 1);
        setParam(ki, CTC, "ADBE Change To Color-0005", mk.hue_tolerance);
        setParam(ki, CTC, "ADBE Change To Color-0008", mk.softness);
        done.push("markers");
      }
      if (a.insert_mb) mbOut = setForceMb(parts.insert, a.insert_mb);
      return { set: done, insert_mb: mbOut };
    });
  }

  // The comps (and layers of `comp`) that use `item` other than the layers and comps going with it.
  function othersUsing(item, comp, layers, comps) {
    var out = [];
    var users = item.usedIn;
    for (var u = 0; u < users.length; u++) {
      var user = users[u];
      var going = false;
      for (var j = 0; !going && j < comps.length; j++) if (comps[j].id === user.id) going = true;
      if (going) continue;
      if (user.id !== comp.id) {
        out.push(user.name);
        continue;
      }
      for (var i = 1; i <= comp.numLayers; i++) {
        var l = comp.layer(i);
        var src = null;
        try {
          src = l.source;
        } catch (eS) {
          src = null;
        }
        if (!src || src.id !== item.id) continue;
        var gone = false;
        for (var g = 0; !gone && g < layers.length; g++) if (layers[g].id === l.id) gone = true;
        if (!gone) out.push(comp.name + " (layer \"" + l.name + "\")");
      }
    }
    return out;
  }

  // Removes the parts by id (layers, then the three comps): only what carries this tool's names, and of a part set
  // that is not whole only what this tool marked as made by it (a comp or layer of the user's with a part's name stays).
  function removeParts(comp, a) {
    var name = String(a.name);
    var p = a.parts || {};
    var whole = wholeSet(existingParts(comp, name));
    var left = [];
    var layers = [];
    var names = ["wrap_in", "wrap_out", "wrap", "key", "area"];
    for (var i = 0; i < names.length; i++) {
      var id = p.layers && p.layers[names[i]] ? p.layers[names[i]].id : null;
      if (id === null || id === undefined) continue;
      var l = layerById(comp, id);
      if (l && ours(name, l)) {
        if (!whole && !marked(l)) {
          left.push(l.name);
          continue;
        }
        if (l.locked) fail("refused", "\"" + l.name + "\" is locked; unlock it first.");
        layers.push(l);
      }
    }
    var comps = [];
    var n = namesFor(name);
    var cks = ["key", "area", "wrap"];
    for (var c = 0; c < cks.length; c++) {
      var cid = p.comps ? p.comps[cks[c]] : null;
      if (cid === null || cid === undefined) continue;
      var it = null;
      try {
        it = app.project.itemByID(cid);
      } catch (eI) {
        it = null;
      }
      if (!it || !(it instanceof CompItem) || it.name !== n[cks[c]]) continue;
      if (!whole && !marked(it)) left.push(it.name);
      else comps.push(it);
    }
    // A part comp goes only when nothing but the parts going with it uses it: a copy of this comp (Ctrl+D,
    // ae_variants' comp.duplicate()) holds layers of the same three comps, and AE removes those layers with the comp,
    // silently, in every comp. Read until nothing changes: a kept WRAP keeps the KEY it holds.
    var kept = [];
    var changed = true;
    while (changed) {
      changed = false;
      for (var ci = comps.length - 1; ci >= 0; ci--) {
        var others = othersUsing(comps[ci], comp, layers, comps);
        if (others.length === 0) continue;
        kept.push({ name: comps[ci].name, id: comps[ci].id, used_in: others });
        comps.splice(ci, 1);
        changed = true;
      }
    }
    if (layers.length === 0 && comps.length === 0) return { no_op: true, removed: { layers: [], comps: [] }, kept: kept, left: left };
    return A.withUndo("ae_screen_foreground: remove", function () {
      var gone = { layers: [], comps: [] };
      for (var r = 0; r < layers.length; r++) {
        gone.layers.push(layers[r].name);
        layers[r].remove();
      }
      for (var q = 0; q < comps.length; q++) {
        if (comps[q].name === n.key) {
          if (dropMarkers(comps[q], name)) gone.layers.push(name + SUFFIX.markers);
        }
        gone.comps.push(comps[q].name);
        comps[q].remove();
      }
      return { removed: gone, kept: kept, left: left };
    });
  }

  // The plain markers: a PNG sequence (the markers painted out with the screen round them, its alpha their clean
  // pixels). When the KEY comp's plate is laid 1:1 in it, the sequence's layer is off and Calculations lays it over
  // the plate just before Keylight, so the markers key exactly as the screen beside them (a glare's haze included);
  // otherwise it goes on top of the KEY comp in Silhouette Alpha and cuts them out of the key. args: { parts, name,
  // plain_markers: { first_file, fps, start, pixel_aspect, cut? } }; an earlier MARKERS layer and paint are replaced.
  // cut: true when the server could not write the paint through what AE's colour management does to an imported PNG.
  function markersApply(comp, a) {
    var parts = resolveParts(comp, a.parts);
    var name = String(a.name);
    var pm = a.plain_markers;
    if (!pm) fail("bad_args", "plain_markers missing");
    var first = new File(String(pm.first_file || ""));
    if (!first.exists) fail("not_found", "The markers' hold-out sequence is not on disk: " + pm.first_file);
    checkNumber(pm.fps, 1, 240, "plain_markers.fps");
    checkNumber(pm.start, -100000, 100000, "plain_markers.start");
    var inner = parts.key_inner;
    var paint = pm.cut !== true && layerIsComp(inner, parts.key_comp);
    var mode = silhouetteAlpha();
    if (!paint && mode === null) fail("refused", "This AE has no Silhouette Alpha blending mode.");
    if (inner.locked) fail("refused", "The KEY comp's plate is locked; unlock it first.");
    return A.withUndo("ae_screen_foreground: markers", function () {
      // The new sequence and layer are built first, under a working name; the old ones go only once these exist, so a
      // throw while importing or laying the new one leaves the old hold-out as it was.
      var io = new ImportOptions(first);
      io.sequence = true;
      io.forceAlphabetical = true;
      var seq = null;
      var l = null;
      var e = null;
      try {
        seq = app.project.importFile(io);
        mark(seq);
        try {
          seq.mainSource.conformFrameRate = pm.fps;
        } catch (eFr) {}
        try {
          seq.mainSource.alphaMode = AlphaMode.STRAIGHT;
        } catch (eAm) {}
        try {
          if (isNum(pm.pixel_aspect) && pm.pixel_aspect > 0) seq.pixelAspect = pm.pixel_aspect;
        } catch (ePa) {}
        seq.name = name + " markers hold-out";
        try {
          seq.parentFolder = parts.key_comp.parentFolder;
        } catch (eF) {}
        l = parts.key_comp.layers.add(seq);
        mark(l);
        l.name = name + SUFFIX.markers + " (new)";
        l.startTime = pm.start;
        l.moveToBeginning();
        if (paint) {
          l.enabled = false;
          e = addEffect(inner, CALC);
          e.name = name + SUFFIX.markers_paint + " (new)";
        } else {
          l.blendingMode = mode;
        }
      } catch (eBuild) {
        try {
          if (e) e.remove();
        } catch (eE) {}
        try {
          if (l) l.remove();
        } catch (eL) {}
        try {
          if (seq) seq.remove();
        } catch (eS) {}
        throw eBuild;
      }
      var replaced = dropMarkers(parts.key_comp, name);
      // The new layer and paint again by id and by name: removing the old ones may have moved them.
      var newId = l.id;
      for (var q = 1; q <= parts.key_comp.numLayers; q++) {
        if (parts.key_comp.layer(q).id === newId) l = parts.key_comp.layer(q);
      }
      l.name = name + SUFFIX.markers;
      l.moveToBeginning();
      var how = "cut";
      if (paint) {
        var fx = fxOf(inner);
        e = null;
        for (var w = 1; w <= fx.numProperties; w++) {
          if (fx.property(w).matchName === CALC && fx.property(w).name === name + SUFFIX.markers_paint + " (new)") e = fx.property(w);
        }
        e.name = name + SUFFIX.markers_paint;
        param(e, CALC_LAYER, "Calculations").setValue(l.index);
        param(e, CALC_OPACITY, "Calculations").setValue(1);
        // Just before Keylight: the plate's own effects (and Change To Color) first, as the paint was rendered.
        var kl = lastEffect(inner, KEYLIGHT);
        // The new effect itself, not the one named like it: an old paint that was kept (the old layer carried the
        // user's comment) has the same name and comes first.
        if (kl) e.moveTo(kl.propertyIndex);
        how = "paint";
      }
      return { mode: how, replaced: replaced, layer: { index: l.index, id: l.id, name: l.name }, sequence: { id: seq.id, name: seq.name, duration: seq.duration, frame_rate: seq.frameRate } };
    });
  }

  // args: { comp_id, expect, mode: "build" | "set" | "markers" | "remove", ... }
  A.screenfgApply = function (args) {
    assertGuard(args.expect);
    var comp = requireComp(args.comp_id);
    if (args.mode === "build") return build(comp, args);
    if (args.mode === "set") return setParams(comp, args);
    if (args.mode === "markers") return markersApply(comp, args);
    if (args.mode === "remove") return removeParts(comp, args);
    fail("bad_args", "mode must be build, set, markers or remove");
    return null;
  };

  // ---------- read-back ----------

  var READ_PARAMS = {};
  READ_PARAMS[KEYLIGHT] = [KL_VIEW, KL_COLOUR, KL_CLIP_BLACK, KL_CLIP_WHITE, KL_REPLACE, KL_DESPOT_WHITE];
  READ_PARAMS[SHIFT] = ["ADBE Shift Channels-0001", "ADBE Shift Channels-0002", "ADBE Shift Channels-0003", "ADBE Shift Channels-0004"];
  READ_PARAMS[INVERT] = ["ADBE Invert-0001"];
  READ_PARAMS[BOX] = ["ADBE Box Blur2-0001", "ADBE Box Blur2-0002", "ADBE Box Blur2-0004"];
  READ_PARAMS[MINIMAX] = ["ADBE Minimax-0001", "ADBE Minimax-0002", "ADBE Minimax-0003"];
  READ_PARAMS[FILL] = ["ADBE Fill-0002"];
  READ_PARAMS[FORCE_MB] = ["CC Force Motion Blur-0002", "CC Force Motion Blur-0003", "CC Force Motion Blur-0005"];
  READ_PARAMS[CTC] = ["ADBE Change To Color-0001", "ADBE Change To Color-0002", "ADBE Change To Color-0003", "ADBE Change To Color-0005", "ADBE Change To Color-0008"];

  function describe(l) {
    if (!l) return null;
    var fxs = [];
    var fx = fxOf(l);
    for (var i = 1; fx && i <= fx.numProperties && i <= 40; i++) {
      var e = fx.property(i);
      var ps = {};
      var want = READ_PARAMS[e.matchName];
      if (want) {
        for (var j = 0; j < want.length; j++) {
          var p = null;
          try {
            p = e.property(want[j]);
          } catch (eP) {
            p = null;
          }
          if (p) ps[want[j]] = valueOf(p);
        }
      }
      fxs.push({ match: e.matchName, enabled: e.enabled === true, params: ps });
    }
    var matteId = null;
    var matteType = "none";
    try {
      matteId = l.trackMatteLayer ? l.trackMatteLayer.id : null;
      var tm = l.trackMatteType;
      if (tm === TrackMatteType.ALPHA) matteType = "alpha";
      else if (tm === TrackMatteType.ALPHA_INVERTED) matteType = "alpha_inverted";
      else if (tm === TrackMatteType.LUMA) matteType = "luma";
      else if (tm === TrackMatteType.LUMA_INVERTED) matteType = "luma_inverted";
    } catch (eM) {}
    var opacity = null;
    try {
      opacity = Number(l.property("ADBE Transform Group").property("ADBE Opacity").value);
    } catch (eO) {}
    return { index: l.index, id: l.id, name: l.name, enabled: l.enabled === true, blending_mode: blendName(l), matte_id: matteId, matte_type: matteType, opacity: opacity, source_id: l.source ? l.source.id : null, effects: fxs };
  }

  function blendName(l) {
    var m = null;
    try {
      m = l.blendingMode;
    } catch (e) {
      return null;
    }
    if (typeof BlendingMode === "undefined") return null;
    if (m === BlendingMode.NORMAL) return "normal";
    if (m === BlendingMode.ADD) return "add";
    if (m === BlendingMode.SUBTRACT) return "subtract";
    if (m === BlendingMode.MULTIPLY) return "multiply";
    if (m === silhouetteAlpha()) return "silhouette_alpha";
    return "other";
  }

  // args: { comp_id, layer_ids: { name: id }, comps?: { key, area, wrap } }
  A.screenfgRead = function (args) {
    var comp = requireComp(args.comp_id);
    var out = { layers: {}, inner: {}, order: [] };
    var ids = args.layer_ids || {};
    for (var k in ids) {
      if (ids.hasOwnProperty(k)) out.layers[k] = describe(layerById(comp, ids[k]));
    }
    for (var i = 1; i <= comp.numLayers && i <= 200; i++) out.order.push(comp.layer(i).id);
    var cs = args.comps || {};
    var key = null;
    var area = null;
    var wrap = null;
    try {
      key = cs.key ? app.project.itemByID(cs.key) : null;
      area = cs.area ? app.project.itemByID(cs.area) : null;
      wrap = cs.wrap ? app.project.itemByID(cs.wrap) : null;
    } catch (eI) {}
    out.inner.key = key && key.numLayers >= 1 ? describe(keyInnerOf(key)) : null;
    var ml = key && args.name !== undefined ? markersLayerOf(key, String(args.name)) : null;
    out.inner.markers = ml ? describe(ml) : null;
    if (ml) {
      try {
        out.inner.markers.start = ml.startTime;
        out.inner.markers.frames = Math.round(ml.source.duration * ml.source.frameRate);
        out.inner.markers.layer_index = ml.index;
      } catch (eMk) {}
      try {
        var kin = keyInnerOf(key);
        var pfx = markersPaintOf(kin, String(args.name));
        var klx = kin ? lastEffect(kin, KEYLIGHT) : null;
        out.inner.markers.paint = pfx
          ? { enabled: pfx.enabled === true, index: pfx.propertyIndex, keylight_index: klx ? klx.propertyIndex : null, second_layer: pfx.property(CALC_LAYER).value, opacity: pfx.property(CALC_OPACITY).value }
          : null;
      } catch (ePt) {
        out.inner.markers.paint = null;
      }
    }
    out.inner.area = area && area.numLayers >= 1 ? describe(area.layer(1)) : null;
    out.inner.wrap = [];
    if (wrap) {
      for (var w = 1; w <= wrap.numLayers; w++) out.inner.wrap.push(describe(wrap.layer(w)));
    }
    out.comps = { key: key ? { id: key.id, width: key.width, height: key.height } : null, area: area ? { id: area.id } : null, wrap: wrap ? { id: wrap.id, width: wrap.width, height: wrap.height } : null };
    return out;
  };
})($.global);
