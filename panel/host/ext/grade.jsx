// panel/host/ext/grade.jsx
//
// Host functions for ae_grade_match (shot-to-shot balancing with Lumetri Color):
// - gradeInfo (read): the comp (size, duration, frame duration, work area), the
//   layer asked for (span, switches) and the layer's Lumetri Color named as the
//   tool's (default "Chroma shot match") with its Basic Correction values
// - gradeLumetriApply (guarded write): adds that Lumetri Color at the top of the
//   layer's effects when it is missing, and sets the Basic Correction sliders
//   given, in one undo group
//
// Lumetri's parameters are resolved by display name (English After Effects),
// the first one-value parameter of each name: Basic Correction comes before
// Creative, which has a second "Saturation". The match names are undocumented.
//
// Rules:
// - ES3 only: no let, const, class, arrow functions, template strings, or chained ternaries.
// - The read never changes time, selection, solo, resolution or the active item.
// - The write checks the guard first, validates what can fail before A.withUndo,
//   and opens and closes the undo group in the same call. The read-back is a
//   separate call.

(function (G) {
  var A = G.__chromaAe;
  if (!A) {
    return;
  }

  var LUMETRI = "ADBE Lumetri";
  var DEFAULT_NAME = "Chroma shot match";
  var MAX_PARAMS = 400;
  var KEYS = ["temperature", "tint", "exposure", "contrast", "highlights", "shadows", "whites", "blacks", "saturation"];
  var NAMES = {
    temperature: "Temperature",
    tint: "Tint",
    exposure: "Exposure",
    contrast: "Contrast",
    highlights: "Highlights",
    shadows: "Shadows",
    whites: "Whites",
    blacks: "Blacks",
    saturation: "Saturation"
  };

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
      fail(
        "guard",
        "Target guard refused mutation: the open project or comp does not match expect. Stop and re-read state.",
        {
          expected: expect,
          actual: { project_path: g.project_path, comp_id: g.comp_id, comp_is_valid: g.comp_is_valid }
        }
      );
    }
  }

  function isNum(v) {
    return typeof v === "number" && v === v && v !== Infinity && v !== -Infinity;
  }

  function lower(s) {
    return String(s).replace(/^\s+|\s+$/g, "").toLowerCase();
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

  // By id, index, or a name only one layer has.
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

  function effectGroup(layer) {
    var p = null;
    try {
      p = layer.property("ADBE Effect Parade");
    } catch (e) {
      p = null;
    }
    return p;
  }

  // The effect with this name, or null: { index, matchName }.
  function findEffectByName(layer, name) {
    var fxs = effectGroup(layer);
    if (!fxs) return null;
    for (var i = 1; i <= fxs.numProperties; i++) {
      var fx = fxs.property(i);
      if (fx.name === name) return { index: i, matchName: fx.matchName };
    }
    return null;
  }

  function countLumetri(layer, skipIndex) {
    var fxs = effectGroup(layer);
    var n = 0;
    if (!fxs) return 0;
    for (var i = 1; i <= fxs.numProperties; i++) {
      if (i !== skipIndex && fxs.property(i).matchName === LUMETRI) n++;
    }
    return n;
  }

  function effectName(args) {
    if (args.effect_name === undefined || args.effect_name === null) return DEFAULT_NAME;
    if (typeof args.effect_name !== "string" || args.effect_name.length < 1 || args.effect_name.length > 60) fail("bad_args", "effect_name must be 1-60 characters");
    return args.effect_name;
  }

  // The Basic Correction sliders of a Lumetri Color: { key: { prop, index, name } }, and the names not found.
  function basicParams(fx) {
    var out = {};
    var missing = [];
    var k;
    for (var i = 1; i <= fx.numProperties && i <= MAX_PARAMS; i++) {
      var p = null;
      try {
        p = fx.property(i);
      } catch (e) {
        p = null;
      }
      if (!p || p.propertyType !== PropertyType.PROPERTY) continue;
      if (readProp(p, "propertyValueType") !== PropertyValueType.OneD) continue;
      for (k = 0; k < KEYS.length; k++) {
        if (out[KEYS[k]]) continue;
        if (lower(p.name) === lower(NAMES[KEYS[k]])) out[KEYS[k]] = { prop: p, index: i, name: p.name };
      }
    }
    for (k = 0; k < KEYS.length; k++) {
      if (!out[KEYS[k]]) missing.push(NAMES[KEYS[k]]);
    }
    return { params: out, missing: missing };
  }

  function paramNames(fx) {
    var out = [];
    for (var i = 1; i <= fx.numProperties && i <= 80; i++) {
      try {
        out.push(i + ":" + fx.property(i).name);
      } catch (e) {}
    }
    return out;
  }

  function effectState(layer, name) {
    var found = findEffectByName(layer, name);
    if (!found) return null;
    var fx = effectGroup(layer).property(found.index);
    var basic = basicParams(fx);
    var values = {};
    var keyed = [];
    for (var k = 0; k < KEYS.length; k++) {
      var hit = basic.params[KEYS[k]];
      if (!hit) continue;
      var v = null;
      try {
        v = hit.prop.value;
      } catch (eV) {
        v = null;
      }
      values[KEYS[k]] = isNum(v) ? v : null;
      if (hit.prop.numKeys > 0 || readProp(hit.prop, "expressionEnabled") === true) keyed.push(KEYS[k]);
    }
    var enabled = true;
    try {
      enabled = fx.enabled !== false;
    } catch (eEn) {
      enabled = true;
    }
    return { index: found.index, name: name, matchName: found.matchName, enabled: enabled, values: values, missing: basic.missing, keyed: keyed };
  }

  function layerInfo(comp, layer) {
    var fxs = effectGroup(layer);
    return {
      index: layer.index,
      id: layer.id,
      name: layer.name,
      in_point: layer.inPoint,
      out_point: layer.outPoint,
      enabled: layer.enabled !== false,
      locked: layer.locked === true,
      has_video: readProp(layer, "hasVideo") !== false,
      adjustment_layer: readProp(layer, "adjustmentLayer") === true,
      effects_total: fxs ? fxs.numProperties : 0
    };
  }

  // args: { comp_id, layer?: selector, effect_name? }. Changes nothing.
  A.gradeInfo = function (args) {
    var comp = requireComp(args.comp_id);
    var name = effectName(args);
    var out = {
      comp: {
        id: comp.id,
        name: comp.name,
        width: comp.width,
        height: comp.height,
        duration: comp.duration,
        frame_duration: comp.frameDuration,
        work_area_start: comp.workAreaStart,
        work_area_duration: comp.workAreaDuration,
        time: comp.time
      },
      layer: null,
      effect: null,
      other_lumetri: 0
    };
    if (args.layer) {
      var layer = findLayer(comp, args.layer);
      out.layer = layerInfo(comp, layer);
      out.effect = effectState(layer, name);
      out.other_lumetri = countLumetri(layer, out.effect ? out.effect.index : -1);
    }
    return out;
  };

  // args: { comp_id, layer: selector, effect_name?, values: { key: number }, expect, label? }
  // The named Lumetri Color is added at the top of the layer's effects when it is missing; the sliders given are set.
  A.gradeLumetriApply = function (args) {
    assertGuard(args.expect);
    var comp = requireComp(args.comp_id);
    var layer = findLayer(comp, args.layer);
    var name = effectName(args);
    var k;
    if (!args.values || typeof args.values !== "object") fail("bad_args", "values missing");
    var given = [];
    for (k = 0; k < KEYS.length; k++) {
      var v = args.values[KEYS[k]];
      if (v === undefined || v === null) continue;
      if (!isNum(v)) fail("bad_args", "values." + KEYS[k] + " is not a finite number");
      given.push(KEYS[k]);
    }
    for (var key in args.values) {
      if (args.values.hasOwnProperty(key) && !NAMES[key]) fail("bad_args", "values." + key + " is not a Basic Correction slider this tool sets");
    }
    if (given.length < 1) fail("bad_args", "values sets no slider");
    if (layer.locked === true) fail("bad_args", "Layer \"" + layer.name + "\" is locked; unlock it first.");
    if (readProp(layer, "hasVideo") === false) fail("bad_args", "Layer \"" + layer.name + "\" has no video, so it takes no colour effect.");
    if (!effectGroup(layer)) fail("bad_args", "Layer \"" + layer.name + "\" has no effects group.");
    var existing = findEffectByName(layer, name);
    if (existing && existing.matchName !== LUMETRI) {
      fail("bad_args", "Layer \"" + layer.name + "\" has an effect named \"" + name + "\" that is not Lumetri Color (" + existing.matchName + "). Rename it or pass another effect_name.");
    }
    if (existing) {
      // Checked before the undo group: a keyed or expression-driven slider cannot take one value.
      var pre = basicParams(effectGroup(layer).property(existing.index));
      for (k = 0; k < given.length; k++) {
        var h = pre.params[given[k]];
        if (!h) fail("not_found", "\"" + name + "\" has no parameter named " + NAMES[given[k]] + ".");
        if (h.prop.numKeys > 0) fail("bad_args", "\"" + name + "\" " + NAMES[given[k]] + " has keyframes; this tool sets one value. Remove its keyframes or pass another effect_name.");
        if (readProp(h.prop, "expressionEnabled") === true) fail("bad_args", "\"" + name + "\" " + NAMES[given[k]] + " has an expression; this tool sets one value. Remove the expression or pass another effect_name.");
      }
    }

    return A.withUndo(args.label || "Chroma AE MCP: shot match", function () {
      var added = false;
      var moved = false;
      var notes = [];
      var fx;
      if (existing) {
        fx = effectGroup(layer).property(existing.index);
      } else {
        var made = effectGroup(layer).addProperty(LUMETRI);
        try {
          made.name = name;
        } catch (eName) {}
        added = true;
        var idx = made.propertyIndex;
        if (idx !== 1) {
          try {
            made.moveTo(1);
            moved = true;
          } catch (eMove) {
            notes.push("The new Lumetri Color could not be moved to the top of the effects; it is effect " + idx + ".");
          }
        }
        // Adding and moving invalidate references: look it up again by name.
        var again = findEffectByName(layer, name);
        if (!again) fail("not_found", "The new Lumetri Color was not found under its name \"" + name + "\" after it was added.");
        fx = effectGroup(layer).property(again.index);
      }
      var basic = basicParams(fx);
      var missing = [];
      for (k = 0; k < given.length; k++) {
        if (!basic.params[given[k]]) missing.push(NAMES[given[k]]);
      }
      if (missing.length > 0) {
        if (added) {
          try {
            fx.remove();
          } catch (eRem) {}
        }
        fail("not_found", "Lumetri Color has no parameter named " + missing.join(", ") + " (After Effects in another language?). It has: " + paramNames(fx).join(", "));
      }
      var written = {};
      var clamped = [];
      var table = [];
      for (k = 0; k < given.length; k++) {
        var hit = basic.params[given[k]];
        var want = args.values[given[k]];
        var val = want;
        if (readProp(hit.prop, "hasMin") === true && val < hit.prop.minValue) val = hit.prop.minValue;
        if (readProp(hit.prop, "hasMax") === true && val > hit.prop.maxValue) val = hit.prop.maxValue;
        if (val !== want) clamped.push(given[k] + " " + want + " -> " + val + " (the parameter's limit)");
        hit.prop.setValue(val);
        written[given[k]] = val;
        table.push({ key: given[k], name: hit.name, index: hit.index });
      }
      var fin = findEffectByName(layer, name);
      return {
        layer: { index: layer.index, id: layer.id, name: layer.name },
        effect: { index: fin ? fin.index : null, name: name, matchName: LUMETRI },
        added: added,
        moved: moved,
        written: written,
        clamped: clamped,
        table: table,
        notes: notes
      };
    });
  };
})($.global);
