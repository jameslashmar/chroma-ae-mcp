// panel/host/ext/compspace.jsx
//
// Comp pixels to layer pixels, for ae_mask and ae_path_write (space: "comp").
//
// - compSpaceChain (read): a layer's transform chain at a time (the layer and its parents:
//   anchor, position, scale, rotation), whether any of it is animated, whether a 3D layer or a
//   camera is involved. The server maps a mask read back from the layer to comp pixels with it.
// - compSpaceProbe: the one place that asks After Effects to convert points, with expressions
//   (thisComp.layer(n).fromComp([x, y]) and .toComp) on Point Controls of a temporary null. It
//   needs an open undo group (call it inside A.withUndo) and removes the null again before it
//   returns, also when it throws.
// - compSpaceConvert, compSpaceSpecs: the batch conversion used inside a write's undo group.
//
// How the conversion is batched: comp to layer is a plane projective map (an affine map for a 2D
// layer, with any parents, rotation, scale and anchor; a homography for a 3D layer seen through a
// camera). Eight numbers describe it, so it is fitted from four probe points (the corners of a
// box around the input) and then applied to every vertex and every tangent end here in
// ExtendScript. The fit is checked against After Effects at up to 8 of the real input points
// (fromComp, or fromCompToSurface for a 3D layer, FIT_TOLERANCE_PX) and every checked point is converted back with toComp and must land
// within ROUND_TRIP_TOLERANCE_PX of the input. That is at most 4 + 8 + 8 = 20 expression
// evaluations in two probe batches, whatever the vertex count: the same for 4, 16 or 60 vertices
// (one expression per vertex and handle would be 12, 48 or 180 for the points alone, and as many
// again for the round trip).
//
// Rules:
// - ES3 only: no let, const, class, arrow functions, template strings, or chained ternaries.
// - Reads (compSpaceChain) change nothing. compSpaceProbe changes the comp (adds a null, removes it)
//   and so runs only inside the caller's undo group.
// - A refusal is A.refuse(code, message): the server reports it as not_applied.

(function (G) {
  var A = G.__chromaAe;
  if (!A) {
    return;
  }

  var FIT_TOLERANCE_PX = 0.25;
  var ROUND_TRIP_TOLERANCE_PX = 0.5;
  var MAX_VERIFY_POINTS = 8;
  var MIN_FIT_SPAN_PX = 100;
  var AFFINE_LIMIT_PX = 0.001;
  var BOX_SKEW_LIMIT_PX = 0.001;
  var EDGE_ON_RATIO = 20;
  var MAX_POINTS = 5000;
  var MAX_CHAIN = 20;
  var PROBE_NAME = "Chroma comp-space probe";
  var KAPPA = 0.5522847498;

  function fail(kind, message) {
    var e = new Error(message);
    e.__kind = kind;
    throw e;
  }

  function isNum(v) {
    return typeof v === "number" && isFinite(v);
  }

  function has(v) {
    return v !== undefined && v !== null;
  }

  function isArray(v) {
    return Object.prototype.toString.call(v) === "[object Array]";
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
    if (has(sel.id)) {
      for (i = 1; i <= comp.numLayers; i++) {
        if (comp.layer(i).id === sel.id) return comp.layer(i);
      }
      fail("not_found", "No layer with id " + sel.id + " in comp " + comp.id);
    }
    if (has(sel.index)) {
      if (sel.index < 1 || sel.index > comp.numLayers) fail("not_found", "Layer index " + sel.index + " out of range");
      return comp.layer(sel.index);
    }
    if (has(sel.name)) {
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

  // ---------- reading the transform chain ----------

  function transformGroup(layer) {
    return layer.property("ADBE Transform Group");
  }

  function animatedProp(p) {
    var keyed = 0;
    try { keyed = p.numKeys; } catch (e0) { keyed = 0; }
    if (keyed > 0) return true;
    try {
      if (p.expressionEnabled === true) return true;
    } catch (e1) {}
    return false;
  }

  // Any property under a group with keys or an enabled expression.
  function groupAnimated(group, depth) {
    var n = 0;
    try { n = group.numProperties; } catch (e0) { return false; }
    for (var i = 1; i <= n; i++) {
      var node = null;
      try { node = group.property(i); } catch (e1) { node = null; }
      if (!node) continue;
      var leaf = true;
      try { leaf = node.propertyType === PropertyType.PROPERTY; } catch (e2) { leaf = true; }
      if (leaf) {
        if (animatedProp(node)) return true;
      } else if (depth < 3) {
        if (groupAnimated(node, depth + 1)) return true;
      }
    }
    return false;
  }

  function numbersAt(prop, time) {
    var v = prop.valueAtTime(time, false);
    if (isArray(v)) return v;
    return [v];
  }

  function positionAt(tg, time) {
    var pos = null;
    try { pos = tg.property("ADBE Position"); } catch (e0) { pos = null; }
    if (pos) {
      try {
        var v = numbersAt(pos, time);
        return [v[0], v[1]];
      } catch (e1) {}
    }
    var x = numbersAt(tg.property("ADBE Position_0"), time)[0];
    var y = numbersAt(tg.property("ADBE Position_1"), time)[0];
    return [x, y];
  }

  function isThreeD(layer) {
    try { return layer.threeDLayer === true; } catch (e) { return false; }
  }

  function linkOf(layer, time) {
    var tg = transformGroup(layer);
    var anchor = numbersAt(tg.property("ADBE Anchor Point"), time);
    var scale = numbersAt(tg.property("ADBE Scale"), time);
    var rot = numbersAt(tg.property("ADBE Rotate Z"), time)[0];
    var pos = positionAt(tg, time);
    return {
      name: layer.name,
      is_3d: isThreeD(layer),
      anchor: [anchor[0], anchor[1]],
      position: pos,
      scale: [scale[0], scale[1]],
      rotation: rot,
      animated: groupAnimated(tg, 0)
    };
  }

  // The front-most enabled camera layer that is on at the time, or null.
  function cameraAt(comp, time) {
    for (var i = 1; i <= comp.numLayers; i++) {
      var l = comp.layer(i);
      var cam = false;
      try { cam = String(l.reflect.name) === "CameraLayer"; } catch (e0) { cam = false; }
      if (!cam) continue;
      var on = true;
      try { on = l.enabled !== false && l.inPoint <= time && time < l.outPoint; } catch (e1) { on = true; }
      if (on) return l;
    }
    return null;
  }

  function readChain(comp, layer, time) {
    var out = { time: time, chain: [], is_3d: isThreeD(layer), camera: false, transform_animated: false, pure_2d: true, collapse: false };
    var cur = layer;
    var guard = 0;
    while (cur && guard < MAX_CHAIN) {
      var link = linkOf(cur, time);
      out.chain.push(link);
      if (link.animated) out.transform_animated = true;
      if (link.is_3d) out.pure_2d = false;
      var next = null;
      try { next = cur.parent; } catch (e0) { next = null; }
      cur = next;
      guard++;
    }
    try { out.collapse = layer.collapseTransformation === true; } catch (e1) { out.collapse = false; }
    if (out.is_3d) {
      var cam = cameraAt(comp, time);
      if (cam) {
        out.camera = true;
        if (groupAnimated(cam, 0)) out.transform_animated = true;
      }
    }
    return out;
  }

  A.compSpaceChain = function (args) {
    var comp = requireComp(args.comp_id);
    var layer = findLayer(comp, args.layer);
    var time = comp.time;
    if (has(args.time)) {
      if (!isNum(args.time)) fail("bad_args", "time must be a number of seconds");
      time = args.time;
    }
    var out = readChain(comp, layer, time);
    out.layer = { index: layer.index, id: layer.id, name: layer.name };
    out.comp = { width: comp.width, height: comp.height, duration: comp.duration, frame_rate: comp.frameRate };
    return out;
  };

  // What a mask on this layer may and may not do in comp space, checked before anything is written.
  A.compSpacePrecheck = function (layer) {
    var collapse = false;
    try { collapse = layer.collapseTransformation === true; } catch (e) { collapse = false; }
    if (collapse) {
      A.refuse("comp_space_collapsed", "\"" + layer.name + "\" has Collapse Transformations on: its masks sit in a space After Effects does not map to the comp the same way. Use space \"layer\", or turn the switch off. Nothing was changed.");
    }
  };

  // ---------- the probe: After Effects converts the points ----------

  function num(v) {
    return String(Number(v));
  }

  // A 3D layer: fromComp gives the point of the layer's own 3D space that lies behind the comp point, which is not the
  // point of its surface seen at that place; fromCompToSurface projects the comp point along the camera onto the
  // layer's surface (z = 0), the inverse of toComp for a point on the surface. A 2D layer has no depth: fromComp.
  function probeExpression(layerIndex, probe, threeD) {
    var fn = "fromComp";
    if (threeD === true) fn = "fromCompToSurface";
    if (probe.op === "to") fn = "toComp";
    return "var L = thisComp.layer(" + layerIndex + "); var r = L." + fn + "([" + num(probe.p[0]) + ", " + num(probe.p[1]) + "]); [r[0], r[1]];";
  }

  A.compSpaceProbeExpression = probeExpression;

  // probes: [{ op: "from" | "to", p: [x, y] }] -> [[x, y], ...] read at `time`. Inside the caller's undo group.
  // The unverified lines are the null, the Point Controls and the expressions: they run only in After Effects.
  A.compSpaceProbe = function (comp, layer, time, probes) {
    var nl = null;
    var out = [];
    var removeError = null;
    try {
      nl = comp.layers.addNull();
      nl.name = PROBE_NAME;
      try { nl.startTime = 0; } catch (e0) {}
      var layerIndex = layer.index;
      var threeD = isThreeD(layer);
      var i;
      for (i = 0; i < probes.length; i++) {
        var fx = nl.property("ADBE Effect Parade");
        fx.addProperty("ADBE Point Control");
        var ctl = nl.property("ADBE Effect Parade").property(i + 1).property(1);
        ctl.expression = probeExpression(layerIndex, probes[i], threeD);
      }
      for (i = 0; i < probes.length; i++) {
        var prop = nl.property("ADBE Effect Parade").property(i + 1).property(1);
        var err = "";
        try { err = String(prop.expressionError || ""); } catch (e1) { err = ""; }
        var v = prop.valueAtTime(time, false);
        try { err = String(prop.expressionError || err); } catch (e2) {}
        if (err !== "") A.refuse("comp_space_probe_failed", "After Effects could not evaluate the comp-to-layer expression: " + err.substring(0, 200) + ". Nothing was changed.");
        if (!isArray(v) || !isNum(v[0]) || !isNum(v[1])) A.refuse("comp_space_probe_failed", "After Effects returned no usable point for the comp-to-layer expression. Nothing was changed.");
        out.push([v[0], v[1]]);
      }
    } finally {
      if (nl) {
        try {
          nl.remove();
        } catch (eRemove) {
          removeError = eRemove;
        }
      }
    }
    if (removeError) {
      throw new Error("The temporary probe layer \"" + PROBE_NAME + "\" could not be removed (" + String(removeError.message || removeError) + "). Delete it by hand.");
    }
    return out;
  };

  // ---------- the model: a homography, fitted from four points ----------

  // Solves the 8x8 system M x = b by Gaussian elimination with partial pivoting. Null when singular.
  function solve8(M, b) {
    var n = 8;
    var i;
    var j;
    var k;
    for (i = 0; i < n; i++) M[i].push(b[i]);
    for (i = 0; i < n; i++) {
      var piv = i;
      for (j = i + 1; j < n; j++) {
        if (Math.abs(M[j][i]) > Math.abs(M[piv][i])) piv = j;
      }
      if (Math.abs(M[piv][i]) < 1e-12) return null;
      var tmp = M[i];
      M[i] = M[piv];
      M[piv] = tmp;
      for (j = i + 1; j < n; j++) {
        var f = M[j][i] / M[i][i];
        for (k = i; k <= n; k++) M[j][k] -= f * M[i][k];
      }
    }
    var x = [];
    for (i = 0; i < n; i++) x.push(0);
    for (i = n - 1; i >= 0; i--) {
      var s = M[i][n];
      for (j = i + 1; j < n; j++) s -= M[i][j] * x[j];
      x[i] = s / M[i][i];
    }
    return x;
  }

  // The homography h (8 numbers) that maps src[i] to dst[i] (4 points each). Null when the points are degenerate.
  function fitHomography(src, dst) {
    var M = [];
    var b = [];
    for (var i = 0; i < 4; i++) {
      var x = src[i][0];
      var y = src[i][1];
      var u = dst[i][0];
      var v = dst[i][1];
      M.push([x, y, 1, 0, 0, 0, -x * u, -y * u]);
      b.push(u);
      M.push([0, 0, 0, x, y, 1, -x * v, -y * v]);
      b.push(v);
    }
    return solve8(M, b);
  }

  function applyH(h, x, y) {
    var w = h[6] * x + h[7] * y + 1;
    if (!isFinite(w) || Math.abs(w) < 1e-12) return null;
    return [(h[0] * x + h[1] * y + h[2]) / w, (h[3] * x + h[4] * y + h[5]) / w];
  }

  // The ratio of the longest to the shortest stretch of the map at (x, y): large when a 3D layer is turned nearly edge-on.
  function stretchRatio(h, x, y) {
    var d = 10;
    var p0 = applyH(h, x, y);
    var px = applyH(h, x + d, y);
    var py = applyH(h, x, y + d);
    if (!p0 || !px || !py) return Infinity;
    var j00 = (px[0] - p0[0]) / d;
    var j10 = (px[1] - p0[1]) / d;
    var j01 = (py[0] - p0[0]) / d;
    var j11 = (py[1] - p0[1]) / d;
    var a = j00 * j00 + j10 * j10;
    var b = j00 * j01 + j10 * j11;
    var c = j01 * j01 + j11 * j11;
    var mid = (a + c) / 2;
    var rad = Math.sqrt(((a - c) * (a - c)) / 4 + b * b);
    var big = mid + rad;
    var small = mid - rad;
    if (!(small > 1e-18)) return Infinity;
    return Math.sqrt(big / small);
  }

  function dist(a, b) {
    var dx = a[0] - b[0];
    var dy = a[1] - b[1];
    return Math.sqrt(dx * dx + dy * dy);
  }

  // Up to MAX_VERIFY_POINTS indexes: the extremes, the first, the last and the middle, then evenly spread.
  function sampleIndexes(pts) {
    var picks = [];
    function add(i) {
      for (var q = 0; q < picks.length; q++) {
        if (picks[q] === i) return;
      }
      if (picks.length < MAX_VERIFY_POINTS) picks.push(i);
    }
    var iMinX = 0;
    var iMaxX = 0;
    var iMinY = 0;
    var iMaxY = 0;
    for (var i = 1; i < pts.length; i++) {
      if (pts[i][0] < pts[iMinX][0]) iMinX = i;
      if (pts[i][0] > pts[iMaxX][0]) iMaxX = i;
      if (pts[i][1] < pts[iMinY][1]) iMinY = i;
      if (pts[i][1] > pts[iMaxY][1]) iMaxY = i;
    }
    add(iMinX);
    add(iMaxX);
    add(iMinY);
    add(iMaxY);
    add(0);
    add(pts.length - 1);
    add(Math.floor(pts.length / 2));
    var step = Math.max(1, Math.floor(pts.length / MAX_VERIFY_POINTS));
    for (var s = 0; s < pts.length; s += step) add(s);
    picks.sort(function (p, q) { return p - q; });
    return picks;
  }

  function aspectOf(chain) {
    var aspect = 1;
    for (var i = 0; i < chain.length; i++) {
      var sx = Math.abs(chain[i].scale[0]);
      var sy = Math.abs(chain[i].scale[1]);
      if (sx > 1e-9 && sy > 1e-9) aspect = aspect * Math.max(sx / sy, sy / sx);
    }
    return aspect;
  }

  function roundTo(v, places) {
    var f = Math.pow(10, places);
    return Math.round(v * f) / f;
  }

  // Comp points -> layer points ([[x, y], ...] in, [[x, y], ...] out), verified. Inside the caller's undo group.
  // Returns { points, affine, matrix, h, probes, fit_max_px, round_trip_max_px, model, transform_animated, time }.
  A.compSpaceConvert = function (comp, layer, time, pts) {
    var i;
    if (!isArray(pts) || pts.length === 0) fail("bad_args", "No points to convert.");
    if (pts.length > MAX_POINTS) fail("bad_args", "At most " + MAX_POINTS + " points can be converted in one write.");
    for (i = 0; i < pts.length; i++) {
      if (!isArray(pts[i]) || pts[i].length !== 2 || !isNum(pts[i][0]) || !isNum(pts[i][1])) fail("bad_args", "Point " + (i + 1) + " is not a finite [x, y].");
    }
    var chain = readChain(comp, layer, time);
    var minX = pts[0][0];
    var maxX = pts[0][0];
    var minY = pts[0][1];
    var maxY = pts[0][1];
    for (i = 1; i < pts.length; i++) {
      if (pts[i][0] < minX) minX = pts[i][0];
      if (pts[i][0] > maxX) maxX = pts[i][0];
      if (pts[i][1] < minY) minY = pts[i][1];
      if (pts[i][1] > maxY) maxY = pts[i][1];
    }
    var cx = (minX + maxX) / 2;
    var cy = (minY + maxY) / 2;
    var hx = Math.max((maxX - minX) / 2, MIN_FIT_SPAN_PX / 2);
    var hy = Math.max((maxY - minY) / 2, MIN_FIT_SPAN_PX / 2);
    var fitSrc = [[cx - hx, cy - hy], [cx + hx, cy - hy], [cx + hx, cy + hy], [cx - hx, cy + hy]];
    var fitProbes = [];
    for (i = 0; i < 4; i++) fitProbes.push({ op: "from", p: fitSrc[i] });
    var fitDst = A.compSpaceProbe(comp, layer, time, fitProbes);
    var h = fitHomography(fitSrc, fitDst);
    if (!h) A.refuse("comp_space_edge_on", "\"" + layer.name + "\" cannot be mapped from the comp (it is edge-on or collapsed to a line at this time). Nothing was changed.");
    var j;
    for (j = 0; j < 8; j++) {
      if (!isNum(h[j])) A.refuse("comp_space_edge_on", "\"" + layer.name + "\" cannot be mapped from the comp (the conversion is not finite). Nothing was changed.");
    }
    if (chain.is_3d) {
      var ratio = stretchRatio(h, cx, cy) / aspectOf(chain.chain);
      if (!(ratio <= EDGE_ON_RATIO)) {
        A.refuse("comp_space_edge_on", "\"" + layer.name + "\" is turned nearly edge-on to the view at this time (stretch " + roundTo(ratio, 1) + " to 1), so comp pixels cannot be placed on it reliably. Nothing was changed.");
      }
    }
    var out = [];
    for (i = 0; i < pts.length; i++) {
      var q = applyH(h, pts[i][0], pts[i][1]);
      if (!q) A.refuse("comp_space_edge_on", "Point " + (i + 1) + " cannot be mapped onto \"" + layer.name + "\" (it lies on the horizon of the layer's plane). Nothing was changed.");
      out.push(q);
    }
    // Affine or perspective is judged in pixels, not by the size of the perspective terms: those are relative to the
    // coordinates (a term of 1e-5 at x 3000 is a 3 px question, 1e-9 at x 3000 is nothing), and noise of 1e-4 px in
    // After Effects' answers puts a perspective term of about 1e-6 on a plain 2D layer. The affine map is the best
    // one through the four fit corners; the conversion counts as affine when the projective map departs from it by
    // no more than AFFINE_LIMIT_PX anywhere over the fit box and at the input points. That is far under
    // FIT_TOLERANCE_PX (0.25), so a perspective that moves a point by a visible amount is still caught, and noise
    // that moves nothing by a thousandth of a pixel is not counted.
    var dxFit = 2 * hx;
    var dyFit = 2 * hy;
    var am0 = ((fitDst[1][0] - fitDst[0][0]) + (fitDst[2][0] - fitDst[3][0])) / (2 * dxFit);
    var am1 = ((fitDst[3][0] - fitDst[0][0]) + (fitDst[2][0] - fitDst[1][0])) / (2 * dyFit);
    var am3 = ((fitDst[1][1] - fitDst[0][1]) + (fitDst[2][1] - fitDst[3][1])) / (2 * dxFit);
    var am4 = ((fitDst[3][1] - fitDst[0][1]) + (fitDst[2][1] - fitDst[1][1])) / (2 * dyFit);
    var am2 = (fitDst[0][0] + fitDst[1][0] + fitDst[2][0] + fitDst[3][0]) / 4 - am0 * cx - am1 * cy;
    var am5 = (fitDst[0][1] + fitDst[1][1] + fitDst[2][1] + fitDst[3][1]) / 4 - am3 * cx - am4 * cy;
    var departure = 0;
    var judge = fitSrc.concat(pts);
    var aq;
    var hq;
    for (i = 0; i < judge.length; i++) {
      hq = applyH(h, judge[i][0], judge[i][1]);
      if (!hq) {
        departure = Infinity;
        break;
      }
      aq = [am0 * judge[i][0] + am1 * judge[i][1] + am2, am3 * judge[i][0] + am4 * judge[i][1] + am5];
      departure = Math.max(departure, dist(hq, aq));
    }
    var affine = departure <= AFFINE_LIMIT_PX;
    if (affine) {
      // The affine map answers, so that the matrix and the points agree (the verification below checks them against After Effects).
      for (i = 0; i < pts.length; i++) {
        out[i] = [am0 * pts[i][0] + am1 * pts[i][1] + am2, am3 * pts[i][0] + am4 * pts[i][1] + am5];
      }
    }
    // Six decimals: the fit's own floating-point noise (1e-14) is not part of the answer.
    for (i = 0; i < out.length; i++) out[i] = [roundTo(out[i][0], 6), roundTo(out[i][1], 6)];
    // Verify against After Effects at the real input points: the fitted model with fromComp, then the way back with toComp.
    var picks = sampleIndexes(pts);
    var verify = [];
    for (i = 0; i < picks.length; i++) verify.push({ op: "from", p: pts[picks[i]] });
    for (i = 0; i < picks.length; i++) verify.push({ op: "to", p: out[picks[i]] });
    var got = A.compSpaceProbe(comp, layer, time, verify);
    var fitMax = 0;
    var tripMax = 0;
    for (i = 0; i < picks.length; i++) {
      fitMax = Math.max(fitMax, dist(got[i], out[picks[i]]));
      tripMax = Math.max(tripMax, dist(got[picks.length + i], pts[picks[i]]));
    }
    if (!(fitMax <= FIT_TOLERANCE_PX)) {
      A.refuse("comp_space_round_trip", "The comp-to-layer conversion of \"" + layer.name + "\" does not match After Effects at its own points (off by " + roundTo(fitMax, 3) + " px, limit " + FIT_TOLERANCE_PX + "). Nothing was changed.");
    }
    if (!(tripMax <= ROUND_TRIP_TOLERANCE_PX)) {
      A.refuse("comp_space_round_trip", "Converting the layer points back to comp pixels with toComp is off by " + roundTo(tripMax, 3) + " px (limit " + ROUND_TRIP_TOLERANCE_PX + "), so the placement cannot be trusted. Nothing was changed.");
    }
    var res = {
      points: out,
      affine: affine,
      matrix: null,
      h: h,
      probes: 4 + verify.length,
      probe_batches: 2,
      fit_max_px: roundTo(fitMax, 4),
      round_trip_max_px: roundTo(tripMax, 4),
      model: "affine",
      transform_animated: chain.transform_animated,
      time: time,
      layer_3d: chain.is_3d,
      camera: chain.camera,
      fit_span: [dxFit, dyFit]
    };
    if (!affine) res.model = "projective";
    if (affine) res.matrix = [am0, am1, am2, am3, am4, am5];
    return res;
  };

  // ---------- mask specs: rectangle, ellipse and free path ----------

  function zeroPair(t) {
    return !t || (t[0] === 0 && t[1] === 0);
  }

  // The comp-space path a spec describes: vertices, tangents, closed. A rectangle and an ellipse are 4-vertex paths.
  function specPath(spec) {
    var n;
    var zero = [];
    var i;
    if (spec.shape === "rect" || spec.shape === "ellipse") {
      var l = spec.box[0];
      var t = spec.box[1];
      var w = spec.box[2];
      var hh = spec.box[3];
      if (spec.shape === "rect") {
        return { vertices: [[l, t], [l + w, t], [l + w, t + hh], [l, t + hh]], inT: [[0, 0], [0, 0], [0, 0], [0, 0]], outT: [[0, 0], [0, 0], [0, 0], [0, 0]], closed: true };
      }
      var cx = l + w / 2;
      var cy = t + hh / 2;
      var ox = (w / 2) * KAPPA;
      var oy = (hh / 2) * KAPPA;
      return {
        vertices: [[cx, t], [l + w, cy], [cx, t + hh], [l, cy]],
        inT: [[-ox, 0], [0, -oy], [ox, 0], [0, oy]],
        outT: [[ox, 0], [0, oy], [-ox, 0], [0, -oy]],
        closed: true
      };
    }
    n = spec.vertices.length;
    for (i = 0; i < n; i++) zero.push([0, 0]);
    var inT = spec.in_tangents;
    var outT = spec.out_tangents;
    if (!inT) inT = zero;
    if (!outT) outT = zero;
    return { vertices: spec.vertices, inT: inT, outT: outT, closed: spec.closed !== false };
  }

  function copyPair(p) {
    return [p[0], p[1]];
  }

  // specs: [{ shape, box | vertices, in_tangents?, out_tangents?, closed? }] in comp pixels.
  // Returns { specs: [layer-space spec], conversion, warnings } in the same order. Inside the caller's undo group.
  A.compSpaceSpecs = function (comp, layer, time, specs) {
    var paths = [];
    var pts = [];
    var map = [];
    var s;
    var i;
    for (s = 0; s < specs.length; s++) {
      var sp = specPath(specs[s]);
      paths.push(sp);
      var m = { v: [], inn: [], out: [] };
      for (i = 0; i < sp.vertices.length; i++) {
        m.v.push(pts.length);
        pts.push(copyPair(sp.vertices[i]));
        if (zeroPair(sp.inT[i])) {
          m.inn.push(-1);
        } else {
          m.inn.push(pts.length);
          pts.push([sp.vertices[i][0] + sp.inT[i][0], sp.vertices[i][1] + sp.inT[i][1]]);
        }
        if (zeroPair(sp.outT[i])) {
          m.out.push(-1);
        } else {
          m.out.push(pts.length);
          pts.push([sp.vertices[i][0] + sp.outT[i][0], sp.vertices[i][1] + sp.outT[i][1]]);
        }
      }
      map.push(m);
    }
    var conv = A.compSpaceConvert(comp, layer, time, pts);
    var P = conv.points;
    var warnings = [];
    var out = [];
    var perspectiveWarned = false;
    for (s = 0; s < specs.length; s++) {
      var path = paths[s];
      var mm = map[s];
      var lv = [];
      var lin = [];
      var lout = [];
      for (i = 0; i < path.vertices.length; i++) {
        var v = P[mm.v[i]];
        lv.push(copyPair(v));
        if (mm.inn[i] < 0) lin.push([0, 0]);
        else lin.push([P[mm.inn[i]][0] - v[0], P[mm.inn[i]][1] - v[1]]);
        if (mm.out[i] < 0) lout.push([0, 0]);
        else lout.push([P[mm.out[i]][0] - v[0], P[mm.out[i]][1] - v[1]]);
      }
      var spec = specs[s];
      var res = { shape: spec.shape };
      if (spec.shape === "rect" || spec.shape === "ellipse") {
        var m6 = conv.matrix;
        // A box stays a box when the off-diagonal terms move a corner by no more than BOX_SKEW_LIMIT_PX layer pixels
        // across the fit box (a relative test: noise in the terms scales with the span, not with the coordinates).
        // The written box then differs from the converted outline by that much, well inside the verification limits.
        var axisAligned = false;
        if (m6 && m6[0] > 0 && m6[4] > 0) {
          var span = conv.fit_span;
          axisAligned = Math.abs(m6[1]) * span[1] <= BOX_SKEW_LIMIT_PX && Math.abs(m6[3]) * span[0] <= BOX_SKEW_LIMIT_PX;
        }
        if (axisAligned) {
          var x0 = lv[0][0];
          var x1 = lv[0][0];
          var y0 = lv[0][1];
          var y1 = lv[0][1];
          for (i = 1; i < lv.length; i++) {
            if (lv[i][0] < x0) x0 = lv[i][0];
            if (lv[i][0] > x1) x1 = lv[i][0];
            if (lv[i][1] < y0) y0 = lv[i][1];
            if (lv[i][1] > y1) y1 = lv[i][1];
          }
          res.box = [x0, y0, x1 - x0, y1 - y0];
        } else if (conv.affine) {
          // Rotated, skewed or mirrored: the same shape as a 4-vertex path.
          res.shape = "path";
          res.vertices = lv;
          res.in_tangents = lin;
          res.out_tangents = lout;
          res.closed = true;
        } else {
          A.refuse("comp_space_box_perspective", "A " + spec.shape + " box cannot be kept a " + spec.shape + " on \"" + layer.name + "\": its transform at this time is a perspective view. Give the outline as a path, or use space \"layer\". Nothing was changed.");
        }
      } else {
        res.vertices = lv;
        res.in_tangents = lin;
        res.out_tangents = lout;
        res.closed = path.closed;
        if (!conv.affine && !perspectiveWarned) {
          warnings.push("The layer is seen in perspective: the vertices and handle ends land where asked (checked with toComp), but the curve between two vertices is not exactly the curve asked for.");
          perspectiveWarned = true;
        }
      }
      out.push(res);
    }
    return { specs: out, conversion: conv, warnings: warnings };
  };
})($.global);
