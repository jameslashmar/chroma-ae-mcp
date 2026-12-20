// panel/host/ext/screendraft.jsx
//
// Host functions for ae_screen_draft: a draft rectangle of four nulls the USER drags onto a screen's corners, and the
// tool then reads the corners from where they ended up. Every name starts with "screendraft" because other groups add
// functions to the same object.
//
// - screendraftCreate (guarded write): one undo group that makes, at the top of the comp, five guide layers: four
//   2D nulls "Screen draft UL / UR / LR / LL" at the corners and one shape layer "Screen draft outline" whose closed
//   path follows the nulls by expression, so it redraws live while the user drags. With `keys` (follow_track) the
//   nulls get Position keyframes over the track's range. A draft that is already there is moved to the new corners
//   (unless `replace` is false: refused, nothing changed).
// - screendraftRead (read): the draft's layers (found by the comment each carries, not by name) with their transform
//   chain at a time, so the server can work out where each null sits in the comp. Changes nothing.
// - screendraftRemove (guarded write): takes the draft's five layers out again and nothing else.
// - screendraftScan (read): where a draft is in a comp tree and the render queue's Guide Layers settings. Changes nothing.
// - screendraftHide / screendraftShow: a tool call that WRITES switches the draft's layers off for the renders it makes to
//   measure the picture, and back on when the call ends: one undo entry each, per call, not per render (see the block below).
//   A call that only reads never calls them. The hide returns exactly the layers it switched off or took over ({comp_id, id}),
//   and the show finds them by that list, so a precomp's draft is switched on again even when the temporary copy comp the
//   call measured (which shared the precomp) is already deleted.
//
// How the tool finds its own layers: every layer it makes carries the comment
// "Chroma AE MCP: ae_screen_draft <UL|UR|LR|LL|outline>" and, after it, a JSON object with where the null was put
// (`at`, comp px), the time and the track it follows. A layer that only has the draft's name is the user's own.
//
// The outline's expression (the shape layer sits at the comp origin with an identity transform, so a comp point is
// also a point of the layer):
//   var n = ["Screen draft UL", ...]; for each: L = thisComp.layer(n[i]); fromComp(L.toComp(L.anchorPoint));
//   createPath(points, [], [], true)
//
// Rules:
// - ES3 only: no let, const, class, arrow functions, template strings, or chained ternaries.
// - Reads never change time, selection, solo, resolution or the active item.
// - A write checks the guard first, validates everything that can fail before A.withUndo, and opens and closes the
//   undo group in this one call. The read-back is a separate call (screendraftRead).

(function (G) {
  var A = G.__chromaAe;
  if (!A) {
    return;
  }

  var MARK = "Chroma AE MCP: ae_screen_draft ";
  var ROLES = ["UL", "UR", "LR", "LL"];
  var NAMES = { UL: "Screen draft UL", UR: "Screen draft UR", LR: "Screen draft LR", LL: "Screen draft LL", outline: "Screen draft outline" };
  var LABEL_COLOUR = 11;
  var STROKE_COLOUR = [1, 0.45, 0, 1];
  var TOP_COLOUR = [1, 1, 1, 1];
  var MAX_KEYS = 3000;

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

  function isArr(v) {
    return Object.prototype.toString.call(v) === "[object Array]";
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
    if (!item || !(item instanceof CompItem)) fail("not_found", "No composition with id " + id);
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

  // The role a layer was made for, from its comment; null for any other layer.
  function roleOf(layer) {
    var c = "";
    try {
      c = String(layer.comment);
    } catch (e) {
      return null;
    }
    if (c.indexOf(MARK) !== 0) return null;
    var rest = c.substring(MARK.length);
    for (var i = 0; i < ROLES.length; i++) {
      if (rest.indexOf(ROLES[i]) === 0) return ROLES[i];
    }
    if (rest.indexOf("outline") === 0) return "outline";
    return null;
  }

  // The draft's layers by role, the roles with more than one layer, and whether any layer carries the mark.
  function findDraft(comp) {
    var out = { layers: {}, duplicates: [], any: false };
    for (var i = 1; i <= comp.numLayers; i++) {
      var l = comp.layer(i);
      var role = roleOf(l);
      if (role === null) continue;
      out.any = true;
      if (out.layers[role]) {
        out.duplicates.push(role);
      } else {
        out.layers[role] = l;
      }
    }
    return out;
  }

  function commentFor(role, info) {
    return MARK + role + " " + A.stringify(info);
  }

  function transformOf(layer) {
    return layer.property("ADBE Transform Group");
  }

  function outlineExpression() {
    var names = [];
    for (var i = 0; i < ROLES.length; i++) names.push("\"" + NAMES[ROLES[i]] + "\"");
    return (
      "var n = [" + names.join(", ") + "];\n" +
      "var p = [];\n" +
      "for (var i = 0; i < 4; i++) {\n" +
      "  var L = thisComp.layer(n[i]);\n" +
      "  p.push(fromComp(L.toComp(L.anchorPoint)));\n" +
      "}\n" +
      "createPath(p, [], [], true);"
    );
  }

  // The same as the outline's, for the two points UL and UR only (an open path).
  function topExpression() {
    return (
      "var n = [\"" + NAMES.UL + "\", \"" + NAMES.UR + "\"];\n" +
      "var p = [];\n" +
      "for (var i = 0; i < 2; i++) {\n" +
      "  var L = thisComp.layer(n[i]);\n" +
      "  p.push(fromComp(L.toComp(L.anchorPoint)));\n" +
      "}\n" +
      "createPath(p, [], [], false);"
    );
  }

  function clearKeys(prop) {
    var k = prop.numKeys;
    while (k >= 1) {
      prop.removeKey(k);
      k--;
    }
    try {
      if (prop.expressionEnabled) prop.expression = "";
    } catch (e) {}
  }

  function setNullPosition(layer, point, keys, roleIndex) {
    var pos = transformOf(layer).property("ADBE Position");
    clearKeys(pos);
    pos.setValue([point[0], point[1]]);
    if (keys && isArr(keys.times) && keys.times.length > 0) {
      var vals = [];
      for (var i = 0; i < keys.times.length; i++) vals.push([keys.corners[i][roleIndex][0], keys.corners[i][roleIndex][1]]);
      pos.setValuesAtTimes(keys.times, vals);
    }
  }

  function makeNull(comp, role, point, scalePct, info, keys, roleIndex) {
    var n = comp.layers.addNull(comp.duration);
    n.name = NAMES[role];
    n.guideLayer = true;
    n.label = LABEL_COLOUR;
    n.locked = false;
    n.shy = false;
    var tg = transformOf(n);
    tg.property("ADBE Scale").setValue([scalePct, scalePct]);
    setNullPosition(n, point, keys, roleIndex);
    n.comment = commentFor(role, info);
    return n;
  }

  function makeOutline(comp, points, strokeWidth, info) {
    var sh = comp.layers.addShape();
    sh.name = NAMES.outline;
    sh.guideLayer = true;
    sh.label = LABEL_COLOUR;
    sh.locked = false;
    sh.shy = false;
    // Marked first: a failure further down still leaves a layer that the draft's remove and read find, not an orphan.
    sh.comment = commentFor("outline", info);
    var tg = transformOf(sh);
    tg.property("ADBE Anchor Point").setValue([0, 0]);
    tg.property("ADBE Position").setValue([0, 0]);
    tg.property("ADBE Scale").setValue([100, 100]);
    tg.property("ADBE Rotate Z").setValue(0);
    // Adding a property to a group invalidates every reference held to the group's other children ("Object is invalid"),
    // so all the groups and paths are added first and every property is fetched again, by index, before it is used.
    var root = sh.property("ADBE Root Vectors Group");
    root.addProperty("ADBE Vector Group");
    root.addProperty("ADBE Vector Group");
    var i;
    for (i = 1; i <= 2; i++) {
      var contentsAdd = root.property(i).property("ADBE Vectors Group");
      contentsAdd.addProperty("ADBE Vector Shape - Group");
      contentsAdd.addProperty("ADBE Vector Graphic - Stroke");
    }
    // Group 1: the outline, a stroked closed path with no fill (the shape starts as the quad itself; the expression keeps it on
    // the nulls). Group 2: the TOP edge of the inserted picture, UL to UR, a second, thicker, white segment along it, so the
    // rectangle cannot be seated sideways by accident (portrait, rotated or mirrored screens included: orientation is the corner names).
    root.property(1).name = "Outline";
    root.property(2).name = "Top edge (UL to UR)";
    var stroke = root.property(1).property("ADBE Vectors Group").property(2);
    stroke.property("ADBE Vector Stroke Color").setValue(STROKE_COLOUR);
    stroke.property("ADBE Vector Stroke Width").setValue(strokeWidth);
    var topStroke = root.property(2).property("ADBE Vectors Group").property(2);
    topStroke.property("ADBE Vector Stroke Color").setValue(TOP_COLOUR);
    topStroke.property("ADBE Vector Stroke Width").setValue(strokeWidth * 3);
    var topShape = new Shape();
    topShape.vertices = [[points[0][0], points[0][1]], [points[1][0], points[1][1]]];
    topShape.inTangents = [[0, 0], [0, 0]];
    topShape.outTangents = [[0, 0], [0, 0]];
    topShape.closed = false;
    var topProp = root.property(2).property("ADBE Vectors Group").property(1).property("ADBE Vector Shape");
    topProp.setValue(topShape);
    topProp = root.property(2).property("ADBE Vectors Group").property(1).property("ADBE Vector Shape");
    topProp.expression = topExpression();
    var shp = new Shape();
    shp.vertices = [[points[0][0], points[0][1]], [points[1][0], points[1][1]], [points[2][0], points[2][1]], [points[3][0], points[3][1]]];
    shp.inTangents = [[0, 0], [0, 0], [0, 0], [0, 0]];
    shp.outTangents = [[0, 0], [0, 0], [0, 0], [0, 0]];
    shp.closed = true;
    var pathProp = root.property(1).property("ADBE Vectors Group").property(1).property("ADBE Vector Shape");
    pathProp.setValue(shp);
    pathProp = root.property(1).property("ADBE Vectors Group").property(1).property("ADBE Vector Shape");
    pathProp.expression = outlineExpression();
    return sh;
  }

  // A layer fetched again by its id: a reference kept across a call that adds, removes or reorders layers can be invalid.
  function layerById(comp, id) {
    for (var i = 1; i <= comp.numLayers; i++) {
      if (comp.layer(i).id === id) return comp.layer(i);
    }
    return null;
  }

  function layerBrief(l) {
    return { id: l.id, index: l.index, name: l.name };
  }

  function checkCorners(corners) {
    if (!isArr(corners) || corners.length !== 4) fail("bad_args", "corners must be four [x, y] points: UL, UR, LR, LL");
    for (var i = 0; i < 4; i++) {
      if (!isArr(corners[i]) || corners[i].length < 2 || !isNum(corners[i][0]) || !isNum(corners[i][1])) fail("bad_args", "corner " + (i + 1) + " is not a finite [x, y] point");
    }
  }

  // Every key is checked before the undo group opens: a malformed one would throw in the middle of the group, after some
  // nulls already exist.
  function checkKeys(keys) {
    for (var i = 0; i < keys.times.length; i++) {
      if (!isNum(keys.times[i])) fail("bad_args", "keys.times[" + i + "] is not a finite number");
      try {
        checkCorners(keys.corners[i]);
      } catch (e) {
        fail("bad_args", "keys.corners[" + i + "] is not four finite [x, y] points (UL, UR, LR, LL)");
      }
    }
  }

  A.screendraftCreate = function (args) {
    assertGuard(args.expect);
    var comp = requireComp(args.comp_id);
    checkCorners(args.corners);
    var time = isNum(args.time) ? args.time : 0;
    if (args.plate) findLayer(comp, args.plate);
    var keys = args.keys;
    if (keys) {
      if (!isArr(keys.times) || !isArr(keys.corners) || keys.times.length !== keys.corners.length) fail("bad_args", "keys.times and keys.corners must be lists of the same length");
      if (keys.times.length > MAX_KEYS) fail("bad_args", "keys over the limit of " + MAX_KEYS + " keyframes a null");
      checkKeys(keys);
    }
    var existing = findDraft(comp);
    if (existing.any && args.replace === false) {
      A.refuse("draft_exists", "This comp already has a screen draft. Pass replace true to move it to the new corners, or remove it first.");
    }
    var scalePct = Math.max(12, Math.min(60, Math.round(comp.width * 0.02)));
    var strokeWidth = Math.max(2, Math.round(comp.width / 640));
    var created = [];
    var moved = [];
    var layerIds = {};
    var existingIds = {};
    for (var er in existing.layers) {
      if (existing.layers.hasOwnProperty(er)) existingIds[er] = existing.layers[er].id;
    }
    A.withUndo("ae_screen_draft: create", function () {
      var i;
      for (i = 0; i < ROLES.length; i++) {
        var role = ROLES[i];
        var info = { at: [args.corners[i][0], args.corners[i][1]], time: time };
        if (args.track_id) info.track = args.track_id;
        var layer = existingIds[role] !== undefined ? layerById(comp, existingIds[role]) : null;
        if (layer) {
          try {
            layer.locked = false;
          } catch (eL) {}
          setNullPosition(layer, args.corners[i], keys, i);
          layer.comment = commentKeepingHide(layer, commentFor(role, info));
          moved.push(role);
        } else {
          layer = makeNull(comp, role, args.corners[i], scalePct, info, keys, i);
          created.push(role);
        }
        layerIds[role] = layer.id;
      }
      var oInfo = { time: time };
      var outline = existingIds.outline !== undefined ? layerById(comp, existingIds.outline) : null;
      if (outline) {
        try {
          outline.locked = false;
          var pp = outline.property("ADBE Root Vectors Group").property(1).property("ADBE Vectors Group").property(1).property("ADBE Vector Shape");
          pp.expression = outlineExpression();
          var topP = outline.property("ADBE Root Vectors Group").property(2).property("ADBE Vectors Group").property(1).property("ADBE Vector Shape");
          topP.expression = topExpression();
        } catch (eO) {
          // The outline was changed by hand beyond repair: make a new one.
          outline.remove();
          outline = null;
        }
      }
      if (outline) {
        outline.comment = commentKeepingHide(outline, commentFor("outline", oInfo));
        moved.push("outline");
      } else {
        outline = makeOutline(comp, args.corners, strokeWidth, oInfo);
        created.push("outline");
      }
      layerIds.outline = outline.id;
    });
    // The report is read from layers fetched again by id, after the undo group closed.
    var brief = {};
    for (var r in layerIds) {
      if (layerIds.hasOwnProperty(r)) {
        var fresh = layerById(comp, layerIds[r]);
        if (fresh) brief[r] = layerBrief(fresh);
      }
    }
    return {
      comp_id: comp.id,
      time: time,
      layers: brief,
      created: created,
      moved: moved,
      keys: keys ? keys.times.length : 0
    };
  };

  A.screendraftRead = function (args) {
    var comp = requireComp(args.comp_id);
    var time = comp.time;
    if (isNum(args.time)) time = args.time;
    var found = findDraft(comp);
    var out = {
      comp: { id: comp.id, width: comp.width, height: comp.height, duration: comp.duration, fps: comp.frameRate, time: comp.time },
      time: time,
      any: found.any,
      duplicates: found.duplicates,
      layers: {}
    };
    if (typeof A.compSpaceChain !== "function") fail("not_found", "compSpaceChain is not loaded, so the draft cannot be read");
    for (var r in found.layers) {
      if (!found.layers.hasOwnProperty(r)) continue;
      var l = found.layers[r];
      var rec = { id: l.id, index: l.index, name: l.name, comment: String(l.comment), guide: l.guideLayer === true, locked: l.locked === true, enabled: l.enabled === true };
      if (r !== "outline") {
        try {
          var c = A.compSpaceChain({ comp_id: comp.id, layer: { id: l.id }, time: time });
          rec.chain = c.chain;
          rec.is_3d = c.is_3d;
          rec.pure_2d = c.pure_2d;
          rec.transform_animated = c.transform_animated;
          rec.collapse = c.collapse;
        } catch (e) {
          rec.error = String(e && e.message ? e.message : e);
        }
      }
      out.layers[r] = rec;
    }
    return out;
  };

  // The draft's layers in a comp and in every comp nested in it (a precomp layer's source), with the render queue items'
  // "Guide Layers" render setting: what decides whether a guide layer reaches a render. Reads only.
  // args: comp_ids, comp_names (the roots), queue (true: the queued items' comps too; queue_indexes narrows them).
  function nestedDrafts(root, hits, seen, depth) {
    if (seen[root.id] || depth > 12 || hits.comps > 200) return;
    seen[root.id] = true;
    hits.comps++;
    var layers = [];
    for (var i = 1; i <= root.numLayers; i++) {
      var l = root.layer(i);
      if (roleOf(l) !== null) layers.push({ id: l.id, name: l.name });
      var src = null;
      try {
        src = l.source;
      } catch (e0) {
        src = null;
      }
      if (src && src instanceof CompItem) nestedDrafts(src, hits, seen, depth + 1);
    }
    if (layers.length > 0) hits.list.push({ comp_id: root.id, comp_name: root.name, root_comp_id: hits.root, layers: layers });
  }

  A.screendraftScan = function (args) {
    var roots = [];
    var i;
    var q = [];
    if (isArr(args.comp_ids)) {
      for (i = 0; i < args.comp_ids.length; i++) {
        var c1 = null;
        try {
          c1 = app.project.itemByID(args.comp_ids[i]);
        } catch (e1) {
          c1 = null;
        }
        if (c1 && c1 instanceof CompItem) roots.push(c1);
      }
    }
    if (isArr(args.comp_names)) {
      for (i = 1; i <= app.project.numItems; i++) {
        var it0 = app.project.item(i);
        if (it0 instanceof CompItem) {
          for (var n = 0; n < args.comp_names.length; n++) {
            if (it0.name === args.comp_names[n]) roots.push(it0);
          }
        }
      }
    }
    var rq = app.project.renderQueue;
    for (i = 1; i <= rq.numItems; i++) {
      var item = rq.item(i);
      var comp = null;
      var guide = null;
      try {
        comp = item.comp;
      } catch (e2) {
        comp = null;
      }
      try {
        guide = String(item.getSettings(GetSettingsFormat.STRING)["Guide Layers"]);
      } catch (e3) {
        guide = null;
      }
      var wanted = false;
      if (args.queue === true) {
        wanted = true;
        if (isArr(args.queue_indexes)) {
          wanted = false;
          for (var k = 0; k < args.queue_indexes.length; k++) {
            if (args.queue_indexes[k] === i) wanted = true;
          }
        } else {
          try {
            wanted = item.status === RQItemStatus.QUEUED;
          } catch (e4) {
            wanted = true;
          }
        }
      }
      if (comp) {
        q.push({ index: i, comp_id: comp.id, guide_layers: guide });
        if (wanted) roots.push(comp);
      }
    }
    var hits = [];
    var seen = {};
    var total = 0;
    for (i = 0; i < roots.length; i++) {
      var state = { list: [], comps: 0, root: roots[i].id };
      var mine = {};
      nestedDrafts(roots[i], state, mine, 0);
      total += state.comps;
      for (var h = 0; h < state.list.length; h++) hits.push(state.list[h]);
    }
    return { hits: hits, queue: q, roots: roots.length, comps_scanned: total };
  };

  // ---- switching the draft off for the renders of ONE tool call ----
  //
  // The server (draft-hide.ts) calls screendraftHide once when a tool call is about to render for measuring, and
  // screendraftShow once when the call ends (in a finally), so the user's Edit > Undo list gets one entry for each, not one per
  // render. A layer the hide switches off is marked in its own comment (the JSON the draft already carries) with
  // "hidden_by_tool": {"at": time in ms, "by": the call's session, "was_locked": whether it had to be unlocked}. The mark is
  // what makes a hide recoverable: if After Effects or the service dies between the two calls, the layers stay off, but they
  // are marked, and the next create / remove / writing measuring call finds the mark of a session that is no longer running
  // (it is not in active_sessions) and switches the layers back on. A layer the USER switched off has no mark and is left alone.
  // With no draft in the comp's tree nothing is touched and no undo group is made.
  function draftLayersIn(root, out, seen, depth, owners) {
    if (seen[root.id] || depth > 12 || out.length > 500) return;
    seen[root.id] = true;
    for (var i = 1; i <= root.numLayers; i++) {
      var l = root.layer(i);
      if (roleOf(l) !== null) {
        out.push(l);
        if (owners) owners.push(root.id);
      }
      var src = null;
      try {
        src = l.source;
      } catch (e0) {
        src = null;
      }
      if (src && src instanceof CompItem) draftLayersIn(src, out, seen, depth + 1, owners);
    }
  }

  var FLAG_RE = /"hidden_by_tool":\{"at":(\d+),"by":"([^"]*)","was_locked":(true|false)\}/;

  // The mark a hide left on a layer, or null.
  function flagOf(layer) {
    var c = "";
    try {
      c = String(layer.comment);
    } catch (e) {
      return null;
    }
    var m = FLAG_RE.exec(c);
    if (!m) return null;
    return { at: Number(m[1]), by: m[2], was_locked: m[3] === "true" };
  }

  function stripFlag(comment) {
    var s = String(comment);
    var a = s.replace(/,"hidden_by_tool":\{[^}]*\}/, "");
    if (a !== s) return a;
    return s.replace(/"hidden_by_tool":\{[^}]*\},?/, "");
  }

  function addFlag(comment, at, by, wasLocked) {
    var s = stripFlag(comment);
    var text = "\"hidden_by_tool\":{\"at\":" + Math.round(at) + ",\"by\":\"" + by + "\",\"was_locked\":" + (wasLocked ? "true" : "false") + "}";
    var last = s.length - 1;
    if (last >= 1 && s.charAt(last) === "}") {
      if (s.charAt(last - 1) === "{") return s.substring(0, last) + text + "}";
      return s.substring(0, last) + "," + text + "}";
    }
    return s + " {" + text + "}";
  }

  // A reused layer gets a new comment, but a hide that a measuring call still running put on it (hidden_by_tool) stays: that
  // call's show finds its layers by the mark, and without it the layer would stay switched off for good.
  function commentKeepingHide(layer, comment) {
    var flag = flagOf(layer);
    if (flag === null) return comment;
    return addFlag(comment, flag.at, flag.by, flag.was_locked);
  }

  function inList(list, v) {
    for (var i = 0; i < list.length; i++) {
      if (list[i] === v) return true;
    }
    return false;
  }

  function compOrNull(id) {
    var item = null;
    try {
      item = app.project.itemByID(id);
    } catch (e) {
      item = null;
    }
    if (!item || !(item instanceof CompItem)) return null;
    return item;
  }

  // args: comp_id, session (this call's id), active_sessions (the ids of calls running now), at (time in ms), label (the undo entry's name).
  // Switches off every enabled draft layer in the comp and in the comps nested in it, and marks each. Marked layers that are
  // already off: kept off and taken over by this session when their session is not running any more (a stale hide), left to
  // their call when it is still running. Returns the counts: found, hidden, stale (taken over), already, user_off, failed, and
  // `layers`: exactly the layers it switched off or took over, each {comp_id, id} (the comp the layer is in, which is not always
  // the comp asked about: a precomp's draft), so the show can find them again without walking a comp that may be gone.
  A.screendraftHide = function (args) {
    var out = { comp_id: args.comp_id, session: args.session, found: 0, hidden: 0, stale: 0, already: 0, user_off: 0, failed: 0, layers: [] };
    var comp = compOrNull(args.comp_id);
    if (!comp) {
      out.missing = true;
      return out;
    }
    var found = [];
    var owners = [];
    try {
      draftLayersIn(comp, found, {}, 0, owners);
    } catch (eScan) {
      found = [];
      owners = [];
    }
    out.found = found.length;
    var active = isArr(args.active_sessions) ? args.active_sessions : [];
    var at = isNum(args.at) ? args.at : new Date().getTime();
    var by = typeof args.session === "string" && args.session !== "" ? args.session : "unknown";
    var work = [];
    var k;
    for (k = 0; k < found.length; k++) {
      var l = found[k];
      var enabled = true;
      try {
        enabled = l.enabled === true;
      } catch (e1) {}
      var flag = flagOf(l);
      if (!enabled) {
        if (flag === null) {
          out.user_off++;
        } else if (inList(active, flag.by)) {
          out.already++;
        } else {
          out.stale++;
          work.push({ layer: l, adopt: flag, comp_id: owners[k] });
        }
      } else {
        work.push({ layer: l, adopt: null, comp_id: owners[k] });
      }
    }
    if (work.length === 0) return out;
    A.withUndo(args.label || "Hide screen draft while measuring", function () {
      for (var j = 0; j < work.length; j++) {
        var w = work[j];
        var layer = w.layer;
        var unlocked = false;
        var wasLocked = false;
        try {
          if (w.adopt) {
            layer.comment = addFlag(layer.comment, at, by, w.adopt.was_locked);
            out.layers.push({ comp_id: w.comp_id, id: layer.id });
            continue;
          }
          wasLocked = layer.locked === true;
          if (wasLocked) {
            layer.locked = false;
            unlocked = true;
          }
          // Marked before it is switched off: a layer that is off always carries the mark.
          layer.comment = addFlag(layer.comment, at, by, wasLocked);
          layer.enabled = false;
          out.hidden++;
          out.layers.push({ comp_id: w.comp_id, id: layer.id });
        } catch (e2) {
          out.failed++;
          try {
            layer.comment = stripFlag(layer.comment);
            if (unlocked) layer.locked = true;
          } catch (e3) {}
        }
      }
    });
    return out;
  };

  // args: comp_id, session, active_sessions, label. Switches the marked draft layers back on, in the comp and the comps nested
  // in it: those marked by `session` when it is given (the end of a call), else those whose session is not in active_sessions
  // (a stale hide). Each goes back to its own state: enabled, locked again where the hide had unlocked it, mark removed.
  // Nothing is touched, and no undo group is made, when no layer qualifies or the comp is gone (a temporary copy).
  // With `session` AND `layers` (the list the hide returned: [{comp_id, id}]) the layers are found by comp id and layer id and the
  // comp asked about is not looked at: a temporary copy of a comp shares its nested precomps with the original, the copy is
  // deleted before the call ends, and the draft inside the shared precomp must still be switched on. A layer or comp that is
  // gone is skipped and counted in `gone`; a layer now marked by another session is left to it.
  A.screendraftShow = function (args) {
    var out = { comp_id: args.comp_id, shown: 0, failed: 0 };
    var found = [];
    var byList = typeof args.session === "string" && args.session !== "" && isArr(args.layers);
    var comp = null;
    if (byList) {
      out.gone = 0;
      for (var q = 0; q < args.layers.length; q++) {
        var ref = args.layers[q];
        var owner = ref ? compOrNull(ref.comp_id) : null;
        var one = owner ? layerById(owner, ref.id) : null;
        if (one && roleOf(one) !== null) {
          found.push(one);
        } else {
          out.gone++;
        }
      }
    } else {
      comp = compOrNull(args.comp_id);
      if (!comp) {
        out.missing = true;
        return out;
      }
      try {
        draftLayersIn(comp, found, {}, 0, null);
      } catch (eScan) {
        found = [];
      }
    }
    var active = isArr(args.active_sessions) ? args.active_sessions : [];
    var todo = [];
    for (var k = 0; k < found.length; k++) {
      var flag = flagOf(found[k]);
      if (flag === null) continue;
      var mine = false;
      if (typeof args.session === "string" && args.session !== "") {
        mine = flag.by === args.session;
      } else {
        mine = !inList(active, flag.by);
      }
      if (mine) todo.push({ layer: found[k], flag: flag });
    }
    if (todo.length === 0) return out;
    A.withUndo(args.label || "Show screen draft again", function () {
      for (var j = todo.length - 1; j >= 0; j--) {
        var layer = todo[j].layer;
        try {
          if (layer.locked === true) layer.locked = false;
          layer.enabled = true;
          layer.comment = stripFlag(layer.comment);
          if (todo[j].flag.was_locked) layer.locked = true;
          out.shown++;
        } catch (e) {
          out.failed++;
        }
      }
    });
    return out;
  };

  A.screendraftRemove = function (args) {
    assertGuard(args.expect);
    var comp = requireComp(args.comp_id);
    // Every layer that carries the mark (a duplicate too), the outline first: its expression reads the nulls.
    var doomed = [];
    var i;
    for (i = comp.numLayers; i >= 1; i--) {
      var l = comp.layer(i);
      var role = roleOf(l);
      if (role !== null) doomed.push({ layer: l, role: role });
    }
    if (doomed.length === 0) {
      return { comp_id: comp.id, no_op: true, removed: [] };
    }
    var removed = [];
    A.withUndo("ae_screen_draft: remove", function () {
      var j;
      for (j = 0; j < doomed.length; j++) {
        if (doomed[j].role === "outline") {
          removed.push({ role: doomed[j].role, id: doomed[j].layer.id, name: doomed[j].layer.name });
          try {
            doomed[j].layer.locked = false;
          } catch (e0) {}
          doomed[j].layer.remove();
          doomed[j].done = true;
        }
      }
      for (j = 0; j < doomed.length; j++) {
        if (doomed[j].done) continue;
        removed.push({ role: doomed[j].role, id: doomed[j].layer.id, name: doomed[j].layer.name });
        try {
          doomed[j].layer.locked = false;
        } catch (e1) {}
        doomed[j].layer.remove();
      }
    });
    return { comp_id: comp.id, removed: removed };
  };
})($.global);
