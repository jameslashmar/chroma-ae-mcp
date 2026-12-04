// panel/host/ext/rigeffect.jsx
//
// Host functions for custom effects (pseudo effects), all prefixed "rigEffect":
// - rigEffectInspect (read): a layer's effects, with the Expression Controls'
//   kind, value, items, keys and expression
// - rigEffectApply (guarded write): apply an .ffx the server wrote to one layer,
//   find the new effect by match name, keep the selection, drop a stray solid
// - rigEffectConvertPlan (read): everything convert would do, changing nothing
// - rigEffectConvert (guarded write): apply the .ffx, copy each loose Expression
//   Control (value or keys, expression) onto its new parameter, rewrite every
//   expression that named a converted control, remove the old controls
// - rigEffectState (read): the read-back of the new effect, the touched
//   expressions evaluated, and any expression still naming an old control
// - rigEffectRead (read): an applied effect's parameters
// - rigEffectRewriteText (pure): the expression rewrite, exposed for tests
//
// Rules:
// - ES3 only: no let, const, class, arrow functions, template strings, or chained ternaries.
// - Writes check the guard and validate everything before the undo group opens;
//   one undo group per call (A.withUndo); the read-back runs in its own call.
// - Reads never touch time, selection or the active item: expressions are
//   evaluated with valueAtTime only.
// - No Property object is held across applyPreset, addProperty or remove():
//   references are kept as index paths and looked up again before each use.
// - No RegExp is ever built from a control, layer or comp name: expressions are
//   tokenised and the decoded string literals are compared.

(function (G) {
  var A = G.__chromaAe;
  if (!A) {
    return;
  }

  var MAX_COMPS = 1000;
  var MAX_LAYERS = 500;
  var MAX_NODES = 50000;
  // A scan of every expression freezes AE while it runs: past this it stops and says so.
  var SCAN_BUDGET_MS = 45000;
  var MAX_LISTED = 500;
  var MAX_STRING = 20000;
  var MAX_EFFECTS = 500;
  var MAX_PARAMS = 400;
  var MAX_SOURCES = 100;
  var MAX_KEYS = 5000;
  var MAX_WARNINGS = 50;
  var SNIPPET = 300;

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

  function layerById(comp, id) {
    for (var i = 1; i <= comp.numLayers; i++) {
      if (comp.layer(i).id === id) return comp.layer(i);
    }
    return null;
  }

  function clip(s, n) {
    s = String(s);
    if (s.length > n) return s.substring(0, n) + " ...[truncated]";
    return s;
  }

  function isNum(v) {
    return typeof v === "number" && isFinite(v);
  }

  function plain(v, limit) {
    if (v === null || v === undefined) return null;
    if (typeof v === "number" || typeof v === "string" || typeof v === "boolean") return v;
    if (typeof v.length === "number") {
      var out = [];
      var cap = limit ? limit : 16;
      for (var i = 0; i < v.length && i < cap; i++) out.push(plain(v[i]));
      return out;
    }
    return String(v);
  }

  function sameText(a, b) {
    return String(a).replace(/\r\n?|\n/g, "\n") === String(b).replace(/\r\n?|\n/g, "\n");
  }

  // ---------- control kinds (copied from rig.jsx, which keeps them private) ----------

  var KINDS = {
    slider: "ADBE Slider Control",
    angle: "ADBE Angle Control",
    checkbox: "ADBE Checkbox Control",
    color: "ADBE Color Control",
    point: "ADBE Point Control",
    point3d: "ADBE Point3D Control",
    layer: "ADBE Layer Control",
    dropdown: "ADBE Dropdown Control"
  };

  // The new-parameter type each kind of control may become.
  var KIND_TYPE = {
    slider: "slider",
    angle: "angle",
    checkbox: "checkbox",
    color: "color",
    point: "point",
    point3d: "point3d",
    layer: "layer",
    dropdown: "popup"
  };

  var ONE_D = { slider: 1, angle: 1, checkbox: 1, dropdown: 1, layer: 1 };

  function onlyParameter(fx) {
    for (var j = 2; j <= fx.numProperties; j++) {
      if (fx.property(j).matchName !== "ADBE Effect Built In Params") return false;
    }
    return true;
  }

  // The kind of Expression Control an effect is, or null. A Dropdown Control is a
  // Pseudo/@@ effect whose one parameter says isDropdownEffect; its match name
  // changes, so nothing may depend on it. skipMatch excludes our new effect.
  function kindOfEffect(fx, skipMatch) {
    var mn = "";
    try { mn = String(fx.matchName); } catch (e0) { return null; }
    if (skipMatch && mn === skipMatch) return null;
    for (var k in KINDS) {
      if (KINDS.hasOwnProperty(k) && KINDS[k] === mn) return k;
    }
    if (mn.indexOf("Pseudo/@@") === 0) {
      try {
        if (fx.property(1).isDropdownEffect === true && onlyParameter(fx)) return "dropdown";
      } catch (e1) {}
    }
    return null;
  }

  function parade(layer) {
    var par = null;
    try {
      par = layer.property("ADBE Effect Parade");
    } catch (e) {
      par = null;
    }
    return par;
  }

  function effectsNamed(par, name) {
    var out = [];
    for (var i = 1; i <= par.numProperties; i++) {
      var fx = par.property(i);
      if (fx && fx.name === name) out.push(fx);
    }
    return out;
  }

  function forceable(p) {
    try {
      return !(p.propertyValueType === PropertyValueType.CUSTOM_VALUE || p.propertyValueType === PropertyValueType.NO_VALUE);
    } catch (e) {
      return false;
    }
  }

  // The expression, whether it is on, and AE's error for it (after a valueAtTime).
  function exprState(p, force, time) {
    var s = { expression: "", enabled: false, error: "" };
    try {
      var ex = p.expression;
      if (ex !== undefined && ex !== null) s.expression = String(ex);
    } catch (e1) {}
    try {
      s.enabled = p.expressionEnabled === true;
    } catch (e2) {}
    if (force && s.expression.length > 0 && s.enabled && forceable(p)) {
      try {
        p.valueAtTime(time, false);
      } catch (e3) {
        try {
          s.thrown = clip(e3.message ? e3.message : e3, 300);
        } catch (e4) {
          s.thrown = "Expression evaluation threw an error";
        }
      }
    }
    try {
      var pe = p.expressionError;
      if (pe && String(pe).length > 0) s.error = clip(pe, 300);
    } catch (e5) {}
    return s;
  }

  function errorOf(st) {
    if (st.error.length > 0) return st.error;
    if (st.thrown) return st.thrown;
    return null;
  }

  function layerSize(layer, comp) {
    var w = null;
    var h = null;
    try { w = layer.width; h = layer.height; } catch (e0) { w = null; }
    if (!isNum(w) || !isNum(h)) {
      w = null;
      try {
        if (layer.source && isNum(layer.source.width) && isNum(layer.source.height)) {
          w = layer.source.width;
          h = layer.source.height;
        }
      } catch (e1) { w = null; }
    }
    if (w === null) {
      w = comp.width;
      h = comp.height;
    }
    return { width: w, height: h };
  }

  function layerInfo(comp, layer) {
    var locked = false;
    try { locked = layer.locked === true; } catch (e) { locked = false; }
    var sz = layerSize(layer, comp);
    return { id: layer.id, index: layer.index, name: layer.name, locked: locked, width: sz.width, height: sz.height };
  }

  // A point control's default is a fraction of the comp's size, so the read-back needs it.
  function compInfo(comp) {
    return { id: comp.id, name: comp.name, num_layers: comp.numLayers, width: comp.width, height: comp.height };
  }

  // ---------- tokeniser for expressions ----------

  var BEFORE_REGEX = { "return": 1, "typeof": 1, "case": 1, "in": 1, "instanceof": 1, "new": 1, "delete": 1, "void": 1, "throw": 1, "else": 1, "do": 1 };
  var OPS3 = ["===", "!=="];
  var OPS2 = ["==", "!=", "<=", ">=", "+=", "-=", "*=", "/=", "%=", "&&", "||", "++", "--", "=>"];

  function isIdentStart(code) {
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36 || code > 127;
  }

  function isIdentPart(code) {
    return isIdentStart(code) || (code >= 48 && code <= 57);
  }

  function hasBreak(s) {
    return s.indexOf("\n") >= 0 || s.indexOf("\r") >= 0;
  }

  // The escape that starts at text[j] (a backslash): { s: decoded, next: index after it }.
  function decodeEscape(text, j) {
    var n = text.length;
    if (j + 1 >= n) return { s: "", next: n };
    var c = text.charAt(j + 1);
    var hex;
    if (c === "n") return { s: "\n", next: j + 2 };
    if (c === "t") return { s: "\t", next: j + 2 };
    if (c === "r") return { s: "\r", next: j + 2 };
    if (c === "b") return { s: String.fromCharCode(8), next: j + 2 };
    if (c === "f") return { s: String.fromCharCode(12), next: j + 2 };
    if (c === "v") return { s: String.fromCharCode(11), next: j + 2 };
    if (c === "0") return { s: String.fromCharCode(0), next: j + 2 };
    if (c === "x" && j + 3 < n + 0) {
      hex = text.substring(j + 2, j + 4);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) return { s: String.fromCharCode(parseInt(hex, 16)), next: j + 4 };
    }
    if (c === "u") {
      hex = text.substring(j + 2, j + 6);
      if (/^[0-9A-Fa-f]{4}$/.test(hex)) return { s: String.fromCharCode(parseInt(hex, 16)), next: j + 6 };
    }
    if (c === "\n") return { s: "", next: j + 2 };
    if (c === "\r") {
      if (text.charAt(j + 2) === "\n") return { s: "", next: j + 3 };
      return { s: "", next: j + 2 };
    }
    return { s: c, next: j + 2 };
  }

  function regexAllowed(last) {
    if (last === null) return true;
    if (last.t === "id") return BEFORE_REGEX.hasOwnProperty(last.v);
    if (last.t === "p") return !(last.v === ")" || last.v === "]" || last.v === "}" || last.v === "++" || last.v === "--");
    return false;
  }

  // Tokens: { t: "id"|"str"|"num"|"re"|"tpl"|"p", v, s (start), e (end), nl (a line break before it), q }.
  // Comments and white space are skipped; string values are decoded.
  function tokenize(text) {
    var toks = [];
    var n = text.length;
    var i = 0;
    var nl = false;
    var last = null;
    var j;
    var code;
    var c;
    var d;
    var tok;
    while (i < n) {
      code = text.charCodeAt(i);
      c = text.charAt(i);
      if (code === 10 || code === 13 || code === 8232 || code === 8233) {
        nl = true;
        i++;
        continue;
      }
      if (code <= 32 || code === 160 || code === 65279) {
        i++;
        continue;
      }
      if (c === "/" && text.charAt(i + 1) === "/") {
        j = i + 2;
        while (j < n) {
          code = text.charCodeAt(j);
          if (code === 10 || code === 13) break;
          j++;
        }
        i = j;
        continue;
      }
      if (c === "/" && text.charAt(i + 1) === "*") {
        j = text.indexOf("*/", i + 2);
        if (j < 0) j = n;
        else j += 2;
        if (hasBreak(text.substring(i, j))) nl = true;
        i = j;
        continue;
      }
      tok = null;
      if (c === "\"" || c === "'") {
        j = i + 1;
        var buf = "";
        while (j < n) {
          d = text.charAt(j);
          if (d === "\\") {
            var esc = decodeEscape(text, j);
            buf += esc.s;
            j = esc.next;
            continue;
          }
          if (d === c) {
            j++;
            break;
          }
          buf += d;
          j++;
        }
        tok = { t: "str", v: buf, s: i, e: j, nl: nl, q: c };
      } else if (c === "`") {
        j = i + 1;
        while (j < n) {
          d = text.charAt(j);
          if (d === "\\") {
            j += 2;
            continue;
          }
          j++;
          if (d === "`") break;
        }
        if (j > n) j = n;
        if (hasBreak(text.substring(i, j))) nl = true;
        tok = { t: "tpl", v: "", s: i, e: j, nl: nl };
      } else if ((code >= 48 && code <= 57) || (c === "." && text.charCodeAt(i + 1) >= 48 && text.charCodeAt(i + 1) <= 57)) {
        j = i + 1;
        while (j < n && (isIdentPart(text.charCodeAt(j)) || text.charAt(j) === ".")) j++;
        tok = { t: "num", v: text.substring(i, j), s: i, e: j, nl: nl };
      } else if (isIdentStart(code)) {
        j = i + 1;
        while (j < n && isIdentPart(text.charCodeAt(j))) j++;
        tok = { t: "id", v: text.substring(i, j), s: i, e: j, nl: nl };
      } else if (c === "/" && regexAllowed(last)) {
        j = i + 1;
        var inClass = false;
        while (j < n) {
          d = text.charAt(j);
          if (d === "\n" || d === "\r") break;
          if (d === "\\") {
            j += 2;
            continue;
          }
          if (d === "[") inClass = true;
          else if (d === "]") inClass = false;
          else if (d === "/" && !inClass) {
            j++;
            break;
          }
          j++;
        }
        while (j < n && isIdentPart(text.charCodeAt(j))) j++;
        if (j > n) j = n;
        tok = { t: "re", v: "", s: i, e: j, nl: nl };
      } else {
        var op = text.substring(i, i + 3);
        var k;
        var found = "";
        for (k = 0; k < OPS3.length; k++) {
          if (op === OPS3[k]) found = op;
        }
        if (found === "") {
          op = text.substring(i, i + 2);
          for (k = 0; k < OPS2.length; k++) {
            if (op === OPS2[k]) found = op;
          }
        }
        if (found === "") found = c;
        j = i + found.length;
        tok = { t: "p", v: found, s: i, e: j, nl: nl };
      }
      toks.push(tok);
      last = tok;
      nl = false;
      i = j;
    }
    return toks;
  }

  function isP(tok, v) {
    return !!tok && tok.t === "p" && tok.v === v;
  }

  function isId(tok, v) {
    return !!tok && tok.t === "id" && (v === undefined || tok.v === v);
  }

  // The index of the bracket that closes the one at open, or -1.
  function matchClose(T, open) {
    var depth = 0;
    for (var k = open; k < T.length; k++) {
      if (T[k].t !== "p") continue;
      var v = T[k].v;
      if (v === "(" || v === "[" || v === "{") depth++;
      else if (v === ")" || v === "]" || v === "}") {
        depth--;
        if (depth === 0) return k;
      }
    }
    return -1;
  }

  function matchOpen(T, close) {
    var depth = 0;
    for (var k = close; k >= 0; k--) {
      if (T[k].t !== "p") continue;
      var v = T[k].v;
      if (v === ")" || v === "]" || v === "}") depth++;
      else if (v === "(" || v === "[" || v === "{") {
        depth--;
        if (depth === 0) return k;
      }
    }
    return -1;
  }

  // The call whose "(" is at index open: { kind: "str"|"num"|"empty"|"other", value, close }, or null.
  function callArg(T, open) {
    if (!isP(T[open], "(")) return null;
    var close = matchClose(T, open);
    if (close < 0) return null;
    var out = { kind: "other", value: null, close: close };
    if (close === open + 1) {
      out.kind = "empty";
      return out;
    }
    if (close === open + 2) {
      var t = T[open + 1];
      if (t.t === "str") {
        out.kind = "str";
        out.value = t.v;
      } else if (t.t === "num") {
        var nv = Number(t.v);
        if (!isNaN(nv)) {
          out.kind = "num";
          out.value = nv;
        }
      }
    }
    return out;
  }

  // Where the chain of names and calls that ends just before the "." at index dot starts, or -1.
  function chainStart(T, dot) {
    var pos = dot - 1;
    var guard = 0;
    while (pos >= 0 && guard < 60) {
      guard++;
      var t = T[pos];
      if (isP(t, ")")) {
        var open = matchOpen(T, pos);
        if (open < 1 || T[open - 1].t !== "id") return -1;
        pos = open - 1;
        t = T[pos];
      }
      if (t.t !== "id") return -1;
      if (pos >= 1 && isP(T[pos - 1], ".")) {
        pos = pos - 2;
        continue;
      }
      return pos;
    }
    return -1;
  }

  function stmtEnd(T, start) {
    var depth = 0;
    for (var k = start; k < T.length; k++) {
      var t = T[k];
      if (t.t === "p") {
        var v = t.v;
        if (v === "(" || v === "[" || v === "{") depth++;
        else if (v === ")" || v === "]" || v === "}") {
          if (depth === 0) return k;
          depth--;
        } else if (depth === 0 && (v === ";" || v === ",")) return k;
      }
      if (depth === 0 && k > start && t.nl && !isP(t, ".") && !isP(T[k - 1], ".")) return k;
    }
    return T.length;
  }

  function unknownDesc(why) {
    return { t: "unknown", why: why };
  }

  function layerFrom(comp, arg) {
    if (arg.kind === "str") return { t: "layer", comp: comp, by: "name", value: arg.value };
    if (arg.kind === "num") return { t: "layer", comp: comp, by: "index", value: arg.value };
    return { t: "layer", comp: comp, by: "other", value: null };
  }

  var REASSIGN = { "+=": 1, "-=": 1, "*=": 1, "/=": 1, "%=": 1, "++": 1, "--": 1 };

  function evalVariable(T, name, depth) {
    if (depth > 4) return unknownDesc("variables are nested too deep");
    var assigns = [];
    for (var k = 0; k < T.length; k++) {
      var tk = T[k];
      if (tk.t !== "id" || tk.v !== name) continue;
      if (k > 0 && isP(T[k - 1], ".")) continue;
      var nx = T[k + 1];
      if (!nx || nx.t !== "p") continue;
      if (nx.v === "=") assigns.push(k + 2);
      else if (REASSIGN.hasOwnProperty(nx.v)) assigns.push(-1);
    }
    if (assigns.length === 0) return unknownDesc("\"" + name + "\" is not assigned in this expression");
    if (assigns.length > 1) return unknownDesc("the variable \"" + name + "\" is assigned more than once");
    if (assigns[0] < 0) return unknownDesc("the variable \"" + name + "\" is changed in place");
    return evalChain(T, assigns[0], stmtEnd(T, assigns[0]), depth + 1);
  }

  // What the tokens [a, b) stand for: the own layer, a comp, a layer of a comp, or unknown.
  function evalChain(T, a, b, depth) {
    if (a >= b) return unknownDesc("the receiver is empty");
    var t = T[a];
    var cur = null;
    var pos = a + 1;
    var arg = null;
    if (t.t !== "id") return unknownDesc("the receiver is not a plain layer reference");
    if (t.v === "thisLayer") {
      cur = { t: "own" };
    } else if (t.v === "thisComp") {
      cur = { t: "comp", name: null };
    } else if (t.v === "comp" && isP(T[a + 1], "(")) {
      arg = callArg(T, a + 1);
      if (!arg || arg.close >= b) return unknownDesc("the receiver is not a plain layer reference");
      if (arg.kind !== "str") return unknownDesc("comp() is given a computed name");
      cur = { t: "comp", name: arg.value };
      pos = arg.close + 1;
    } else if (t.v === "layer" && isP(T[a + 1], "(")) {
      arg = callArg(T, a + 1);
      if (!arg || arg.close >= b) return unknownDesc("the receiver is not a plain layer reference");
      cur = layerFrom({ t: "comp", name: null }, arg);
      pos = arg.close + 1;
    } else {
      cur = evalVariable(T, t.v, depth);
    }
    if (cur.t === "unknown") return cur;
    while (pos < b) {
      if (isP(T[pos], ".") && isId(T[pos + 1], "layer") && isP(T[pos + 2], "(") && cur.t === "comp") {
        arg = callArg(T, pos + 2);
        if (!arg || arg.close >= b) return unknownDesc("the receiver is not a plain layer reference");
        cur = layerFrom(cur, arg);
        pos = arg.close + 1;
      } else {
        return unknownDesc("the receiver is not a plain layer reference");
      }
    }
    return cur;
  }

  function haveId(v) {
    return v !== undefined && v !== null;
  }

  function compReachOf(comp, own, holder) {
    if (!comp || comp.t !== "comp") return "maybe";
    if (comp.name === null) {
      if (haveId(own.comp_id) && haveId(holder.comp_id)) return own.comp_id === holder.comp_id ? "yes" : "no";
      if (own.comp_name !== holder.comp_name) return "no";
      return holder.comp_name_unique === false ? "maybe" : "yes";
    }
    if (comp.name !== holder.comp_name) return "no";
    return holder.comp_name_unique === false ? "maybe" : "yes";
  }

  // Whether the text sits on the holder layer. A layer id is unique only within its comp.
  function onHolder(own, holder) {
    if (own.layer_id !== holder.layer_id) return false;
    if (haveId(own.comp_id) && haveId(holder.comp_id)) return own.comp_id === holder.comp_id;
    return own.comp_name === holder.comp_name;
  }

  // Whether what desc stands for is the holder layer: "yes", "no" or "maybe".
  function reachOf(desc, own, holder) {
    if (desc.t === "own") return onHolder(own, holder) ? "yes" : "no";
    if (desc.t === "comp") return "no";
    if (desc.t === "layer") {
      var cr = compReachOf(desc.comp, own, holder);
      if (cr === "no") return "no";
      if (desc.by === "name") {
        if (desc.value !== holder.layer_name) return "no";
        if (holder.layer_name_unique === false) return "maybe";
        return cr;
      }
      if (desc.by === "index") {
        if (desc.value !== holder.layer_index) return "no";
        return cr;
      }
      return "maybe";
    }
    return "maybe";
  }

  function maybeWhy(desc) {
    if (desc.t === "unknown") return desc.why;
    if (desc.t === "layer" && desc.by === "other") return "the layer is picked by a computed value";
    return "the layer or comp names are not unique, so the layer cannot be told apart";
  }

  // What follows effect(...) at token index k.
  function accessorAt(T, k) {
    var t = T[k];
    var open = -1;
    if (isP(t, "(")) {
      open = k;
    } else if (isP(t, ".") && isId(T[k + 1], "param") && isP(T[k + 2], "(")) {
      open = k + 2;
    } else if (isP(t, ".") && isId(T[k + 1])) {
      return { kind: "member", member: T[k + 1].v, end: k + 1 };
    } else {
      return { kind: "none", end: k - 1 };
    }
    var call = callArg(T, open);
    if (!call) return { kind: "computed", end: open };
    if (call.kind === "str") return { kind: "value", end: call.close, str: open + 1 };
    if (call.kind === "num") {
      if (call.value === 1) return { kind: "value", end: call.close, str: -1 };
      return { kind: "badindex", end: call.close, index: call.value, str: -1 };
    }
    return { kind: "computed", end: call.close, str: -1 };
  }

  function accessorReason(acc) {
    if (acc.kind === "none") return "the control is used without (1) or (\"name\"), so it is not rewritten";
    if (acc.kind === "member") return "uses ." + acc.member + " of the effect, which a custom effect's control does not have";
    if (acc.kind === "badindex") return "uses the accessor (" + acc.index + "), but only (1) is the control's value";
    return "the accessor is computed, so it is not rewritten";
  }

  function lineOf(text, pos) {
    var line = 1;
    for (var i = 0; i < pos && i < text.length; i++) {
      if (text.charCodeAt(i) === 10) line++;
    }
    return line;
  }

  function pairsOf(map) {
    var out = [];
    if (!map) return out;
    for (var k in map) {
      if (Object.prototype.hasOwnProperty.call(map, k)) out.push({ from: k, to: String(map[k]) });
    }
    return out;
  }

  function quoted(s) {
    return "\"" + String(s).replace(/\\/g, "\\\\").replace(/"/g, "\\\"") + "\"";
  }

  // The pure rewrite. args: { text, own, holder, effect_name, map, by_index }.
  //   own:    { layer_id, layer_index, layer_name, comp_name, comp_id? } the layer the text sits on
  //   holder: { layer_id, layer_index, layer_name, comp_name, comp_id?, comp_name_unique?, layer_name_unique? }
  //   map:    { "<old control name>": "<new control name>" }
  //   by_index: { "<old effect index>": "<new control name>" } (optional)
  // Returns { text, changed, unresolved: [{ name, at, line, reason }], index_refs: [{ index, at, line,
  //   rewritten, certain, converted, reason? }] }.
  A.rigEffectRewriteText = function (args) {
    var text = String(args.text === undefined || args.text === null ? "" : args.text);
    var own = args.own || {};
    var holder = args.holder || {};
    var pairs = pairsOf(args.map);
    var byIndex = args.by_index || {};
    var effName = String(args.effect_name);
    var T = tokenize(text);
    var consumed = {};
    var reps = [];
    var unresolved = [];
    var indexRefs = [];
    var i;
    var p;

    function toName(name) {
      for (var q = 0; q < pairs.length; q++) {
        if (pairs[q].from === name) return pairs[q].to;
      }
      return null;
    }

    function note(name, pos, reason) {
      unresolved.push({ name: name, at: pos, line: lineOf(text, pos), reason: reason });
    }

    function replacement(ctl) {
      return "effect(" + quoted(effName) + ")(" + quoted(ctl) + ")";
    }

    for (i = 0; i < T.length; i++) {
      if (!isId(T[i], "effect") || !isP(T[i + 1], "(")) continue;
      var call = callArg(T, i + 1);
      if (!call) continue;
      if (call.kind === "str") consumed[i + 2] = true;
      var dotted = i > 0 && isP(T[i - 1], ".");
      var ctl = null;
      var idxCtl = null;
      if (call.kind === "str") {
        ctl = toName(call.value);
        if (ctl === null) {
          // Not an old control: the accessor's string is not a lookup of one either.
          var accSkip = accessorAt(T, call.close + 1);
          if (accSkip.str !== undefined && accSkip.str >= 0) consumed[accSkip.str] = true;
          continue;
        }
      } else if (call.kind === "num") {
        if (Object.prototype.hasOwnProperty.call(byIndex, String(call.value))) idxCtl = String(byIndex[String(call.value)]);
      }
      var desc;
      if (dotted) {
        var st = chainStart(T, i - 1);
        if (st < 0) desc = unknownDesc("the receiver is not a plain layer reference");
        else desc = evalChain(T, st, i - 1, 0);
      } else {
        desc = { t: "own" };
      }
      var reach = reachOf(desc, own, holder);
      var acc = accessorAt(T, call.close + 1);
      if (acc.str !== undefined && acc.str >= 0) consumed[acc.str] = true;
      var at = T[i].s;
      if (reach === "no") continue;
      if (call.kind === "str") {
        if (reach === "maybe") {
          note(call.value, at, maybeWhy(desc));
        } else if (acc.kind === "value") {
          reps.push({ s: T[i].s, e: T[acc.end].e, put: replacement(ctl) });
        } else {
          note(call.value, at, accessorReason(acc));
        }
      } else if (call.kind === "num") {
        var entry = { index: call.value, at: at, line: lineOf(text, at), rewritten: false, certain: reach === "yes", converted: idxCtl !== null };
        if (reach === "yes" && idxCtl !== null) {
          if (acc.kind === "value") {
            reps.push({ s: T[i].s, e: T[acc.end].e, put: replacement(idxCtl) });
            entry.rewritten = true;
          } else {
            entry.reason = accessorReason(acc);
            note("effect(" + call.value + ")", at, entry.reason);
          }
        } else if (reach === "maybe") {
          entry.reason = maybeWhy(desc);
        }
        indexRefs.push(entry);
      } else if (reach === "yes") {
        note(null, at, "effect() is given a computed name, so it cannot be checked");
      }
    }

    // A control named through some other kind of lookup, as in layer(...)("Effects")("Name").
    var holderNamed = onHolder(own, holder);
    if (!holderNamed) {
      for (i = 0; i < T.length; i++) {
        if (T[i].t === "str" && T[i].v === holder.layer_name) holderNamed = true;
      }
    }
    if (holderNamed && pairs.length > 0) {
      for (i = 2; i < T.length - 1; i++) {
        if (T[i].t !== "str" || consumed[i]) continue;
        if (toName(T[i].v) === null) continue;
        if (!isP(T[i - 1], "(") || !isP(T[i + 1], ")")) continue;
        if (!(isP(T[i - 2], ")") || isP(T[i - 2], "]"))) continue;
        note(T[i].v, T[i].s, "the control is named in a lookup other than effect(), so it is not rewritten");
      }
    }

    // Inside a template string's ${...} nothing is rewritten: say so when one names an old control.
    for (i = 0; i < T.length; i++) {
      if (T[i].t !== "tpl") continue;
      var body = text.substring(T[i].s, T[i].e);
      if (body.indexOf("${") < 0 || body.indexOf("effect") < 0) continue;
      for (p = 0; p < pairs.length; p++) {
        if (body.indexOf(pairs[p].from) >= 0) {
          note(pairs[p].from, T[i].s, "the control is read inside a template string, which is not rewritten");
          break;
        }
      }
    }

    reps.sort(function (a, b) { return b.s - a.s; });
    var out = text;
    for (p = 0; p < reps.length; p++) {
      out = out.substring(0, reps[p].s) + reps[p].put + out.substring(reps[p].e);
    }
    return { text: out, changed: reps.length, unresolved: unresolved, index_refs: indexRefs };
  };

  // ---------- scanning the project ----------

  function countCompsNamed(name) {
    var n = 0;
    var total = 0;
    try { total = app.project.numItems; } catch (e) { total = 0; }
    for (var i = 1; i <= total && i <= 20000; i++) {
      var it = null;
      try { it = app.project.item(i); } catch (e1) { it = null; }
      if (it && it instanceof CompItem && it.name === name) n++;
    }
    return n;
  }

  function ownInfo(comp, layer) {
    return { layer_id: layer.id, layer_index: layer.index, layer_name: layer.name, comp_name: comp.name, comp_id: comp.id };
  }

  function holderInfo(comp, layer) {
    var same = 0;
    for (var i = 1; i <= comp.numLayers; i++) {
      if (comp.layer(i).name === layer.name) same++;
    }
    var h = ownInfo(comp, layer);
    h.comp_name_unique = countCompsNamed(comp.name) <= 1;
    h.layer_name_unique = same <= 1;
    return h;
  }

  function walkNodes(group, names, matches, idxs, visit, S) {
    var n = 0;
    try {
      n = group.numProperties;
    } catch (e) {
      return;
    }
    for (var i = 1; i <= n; i++) {
      if (S.stop) return;
      if (S.nodes >= MAX_NODES) {
        S.truncated = true;
        S.stop = true;
        return;
      }
      if (S.nodes % 250 === 0 && new Date().getTime() > S.deadline) {
        S.truncated = true;
        S.timed_out = true;
        S.stop = true;
        return;
      }
      var p = null;
      try {
        p = group.property(i);
      } catch (e1) {
        p = null;
      }
      if (!p) continue;
      S.nodes++;
      var nm = "";
      var mn = "";
      try { nm = String(p.name); } catch (e2) {}
      try { mn = String(p.matchName); } catch (e3) {}
      names.push(nm);
      matches.push(mn);
      idxs.push(i);
      var leaf = false;
      try { leaf = p.propertyType === PropertyType.PROPERTY; } catch (e4) {}
      if (leaf) visit(p, names, matches, idxs);
      else walkNodes(p, names, matches, idxs, visit, S);
      names.pop();
      matches.pop();
      idxs.pop();
    }
  }

  // Calls onExpr({ comp, layer, prop, text, names, matches, idxs }) for every property with an expression.
  // The holder's comp goes first, so a scan that stops early has covered it.
  function scanExpressions(scope, holderComp, S, onExpr) {
    var comps = [holderComp];
    var i;
    if (scope !== "comp") {
      var total = 0;
      try { total = app.project.numItems; } catch (e) { total = 0; }
      for (i = 1; i <= total; i++) {
        var it = null;
        try { it = app.project.item(i); } catch (e1) { it = null; }
        if (it && it instanceof CompItem && it.id !== holderComp.id) {
          if (comps.length >= MAX_COMPS) {
            S.truncated = true;
            break;
          }
          comps.push(it);
        }
      }
    }
    S.comps = comps.length;
    for (var ci = 0; ci < comps.length; ci++) {
      if (S.stop) break;
      var comp = comps[ci];
      var nLayers = comp.numLayers;
      if (nLayers > MAX_LAYERS) {
        nLayers = MAX_LAYERS;
        S.truncated = true;
      }
      for (var li = 1; li <= nLayers; li++) {
        if (S.stop) break;
        var layer = comp.layer(li);
        S.layers++;
        walkNodes(layer, [], [], [], function (p, names, matches, idxs) {
          var ex = "";
          try {
            ex = p.expression;
            if (ex === undefined || ex === null) ex = "";
            ex = String(ex);
          } catch (e2) {
            ex = "";
          }
          if (ex.length === 0) return;
          onExpr({ comp: comp, layer: layer, prop: p, text: ex, names: names.slice(0), matches: matches.slice(0), idxs: idxs.slice(0) });
        }, S);
      }
    }
  }

  function newScan() {
    return { nodes: 0, truncated: false, timed_out: false, stop: false, comps: 0, layers: 0, deadline: new Date().getTime() + SCAN_BUDGET_MS };
  }

  function mayMention(text, pairs) {
    if (text.indexOf("effect") >= 0) return true;
    for (var i = 0; i < pairs.length; i++) {
      if (text.indexOf(pairs[i].from) >= 0) return true;
    }
    return false;
  }

  // ---------- the plan ----------

  function dimOk(kind, v) {
    if (ONE_D[kind] === 1) return isNum(v);
    if (v === null || v === undefined || typeof v.length !== "number") return false;
    var want = 2;
    if (kind === "point3d") want = 3;
    var okLen = v.length === want;
    if (kind === "color") okLen = v.length === 3 || v.length === 4;
    if (!okLen) return false;
    for (var i = 0; i < v.length; i++) {
      if (!isNum(v[i])) return false;
    }
    return true;
  }

  function checkEffectName(name) {
    if (typeof name !== "string" || name.length < 1 || name.length > 63) fail("bad_args", "effect.name must be a string of 1 to 63 characters");
    if (/["\\\r\n\t]/.test(name)) fail("bad_args", "effect.name has a quote, backslash or line break; expressions can't name it safely");
  }

  function checkParam(p, what) {
    if (!p || typeof p !== "object") fail("bad_args", what + " must be an object");
    if (!isNum(p.index) || Math.floor(p.index) !== p.index || p.index < 1) fail("bad_args", what + ".index must be a whole number from 1");
    if (typeof p.match_name !== "string" || p.match_name.length < 1) fail("bad_args", what + ".match_name must be a string");
    if (typeof p.name !== "string" || p.name.length < 1) fail("bad_args", what + ".name must be a string");
    if (/["\\\r\n\t]/.test(p.name)) fail("bad_args", what + ".name has a quote, backslash or line break");
    if (typeof p.type !== "string") fail("bad_args", what + ".type must be a string");
  }

  function checkParams(params) {
    if (!params || typeof params.length !== "number") fail("bad_args", "params must be a list");
    if (params.length > MAX_PARAMS) fail("bad_args", "At most " + MAX_PARAMS + " params");
    for (var i = 0; i < params.length; i++) checkParam(params[i], "params[" + i + "]");
  }

  function checkEffectArg(effect) {
    if (!effect || typeof effect !== "object") fail("bad_args", "effect { name, match_name } missing");
    checkEffectName(effect.name);
    if (typeof effect.match_name !== "string" || effect.match_name.length < 1) fail("bad_args", "effect.match_name must be a string");
  }

  function ffxProblem(path) {
    if (typeof path !== "string" || path.length === 0) return "ffx_path is missing";
    if (!/\.ffx$/i.test(path)) return "Not an animation preset (.ffx): " + path;
    var f = new File(path);
    if (!f.exists) return "No preset file at " + path;
    return null;
  }

  // Everything convert would do. Throws for arguments that are plainly wrong; the
  // refusals of a well-formed request (a locked layer, a mismatched kind) are
  // collected in plan.refusals so a dry run can list them all.
  function buildPlan(args, wantFile) {
    var comp = requireComp(args.comp_id);
    var layer = findLayer(comp, args.layer);
    var effect = args.effect;
    checkEffectArg(effect);
    var srcArgs = args.sources;
    if (!srcArgs || typeof srcArgs.length !== "number" || srcArgs.length < 1 || srcArgs.length > MAX_SOURCES) fail("bad_args", "Give 1 to " + MAX_SOURCES + " sources");
    var scope = "project";
    if (args.scope === "comp") scope = "comp";
    var plan = {
      comp: comp,
      layer: layer,
      effect: effect,
      scope: scope,
      refusals: [],
      sources: [],
      refs: [],
      unresolved: [],
      index_refs: [],
      warnings: [],
      scan: null,
      file: null
    };
    var i;
    var j;
    function refuse(code, message) {
      plan.refusals.push({ code: code, message: message });
    }
    var seenFrom = {};
    var seenName = {};
    var seenIndex = {};
    for (i = 0; i < srcArgs.length; i++) {
      var sa = srcArgs[i];
      if (!sa || typeof sa.from !== "string" || sa.from.length < 1) fail("bad_args", "sources[" + i + "].from must be a string");
      checkParam(sa.param, "sources[" + i + "].param");
      if (seenFrom["f:" + sa.from]) refuse("duplicate", "Control \"" + sa.from + "\" is listed twice");
      if (seenName["n:" + sa.param.name]) refuse("duplicate", "Parameter name \"" + sa.param.name + "\" is used twice");
      if (seenIndex["i:" + sa.param.index]) refuse("duplicate", "Parameter index " + sa.param.index + " is used twice");
      seenFrom["f:" + sa.from] = true;
      seenName["n:" + sa.param.name] = true;
      seenIndex["i:" + sa.param.index] = true;
    }
    var locked = false;
    try { locked = layer.locked === true; } catch (eL) { locked = false; }
    if (locked) refuse("locked", "Layer \"" + layer.name + "\" is locked; unlock it first");
    var par = parade(layer);
    if (!par) {
      refuse("no_effects", "Layer \"" + layer.name + "\" can't hold effects (cameras and lights can't)");
      return plan;
    }
    if (effectsNamed(par, effect.name).length > 0) {
      refuse("name_taken", "Layer \"" + layer.name + "\" already has an effect named \"" + effect.name + "\"; expressions would not know which one");
    }
    for (i = 1; i <= par.numProperties; i++) {
      var pfx = par.property(i);
      if (pfx && String(pfx.matchName) === effect.match_name) refuse("match_name_taken", "Layer \"" + layer.name + "\" already has an effect with match name " + effect.match_name);
    }
    if (wantFile) {
      var fp = ffxProblem(args.ffx_path);
      if (fp) refuse("ffx", fp);
      else plan.file = args.ffx_path;
    }
    var holder = holderInfo(comp, layer);
    plan.holder = holder;
    var pairs = [];
    var map = {};
    var byIndex = {};
    var skipIdx = {};
    for (i = 0; i < srcArgs.length; i++) {
      var s = srcArgs[i];
      var hits = effectsNamed(par, s.from);
      if (hits.length === 0) {
        refuse("no_control", "No effect named \"" + s.from + "\" on layer \"" + layer.name + "\"");
        continue;
      }
      if (hits.length > 1) {
        refuse("ambiguous", hits.length + " effects on \"" + layer.name + "\" are named \"" + s.from + "\"; rename one first");
        continue;
      }
      var fx = hits[0];
      var kind = kindOfEffect(fx, effect.match_name);
      if (kind === null) {
        refuse("not_control", "Effect \"" + s.from + "\" on \"" + layer.name + "\" is not an Expression Control (" + fx.matchName + ")");
        continue;
      }
      if (KIND_TYPE[kind] !== s.param.type) {
        refuse("type_mismatch", "Control \"" + s.from + "\" is a " + kind + " and can only become a " + KIND_TYPE[kind] + " parameter, not " + s.param.type);
        continue;
      }
      var src = { from: s.from, param: s.param, kind: kind, old_index: fx.propertyIndex, keys: 0, expression: "", enabled: false };
      var main = null;
      try { main = fx.property(1); } catch (eM) { main = null; }
      if (!main) {
        refuse("no_param", "Control \"" + s.from + "\" has no parameter to read");
        continue;
      }
      try { src.keys = main.numKeys; } catch (eK) { src.keys = 0; }
      try { src.expression = String(main.expression); } catch (eE) { src.expression = ""; }
      try { src.enabled = main.expressionEnabled === true; } catch (eEn) { src.enabled = false; }
      // The values and keys about to be copied must be numbers of the right size.
      var vOk = true;
      try {
        if (src.keys > MAX_KEYS) {
          refuse("too_many_keys", "Control \"" + s.from + "\" has " + src.keys + " keys; the most is " + MAX_KEYS);
          vOk = false;
        } else if (src.keys > 0) {
          for (j = 1; j <= src.keys; j++) {
            if (!dimOk(kind, main.keyValue(j))) vOk = false;
          }
          if (!vOk) refuse("bad_value", "A key of control \"" + s.from + "\" is not a finite " + kind + " value");
        } else if (!dimOk(kind, main.value)) {
          vOk = false;
          refuse("bad_value", "The value of control \"" + s.from + "\" is not a finite " + kind + " value");
        }
      } catch (eV) {
        vOk = false;
        refuse("bad_value", "Control \"" + s.from + "\" can't be read: " + clip(eV.message ? eV.message : eV, 200));
      }
      if (!vOk) continue;
      plan.sources.push(src);
      pairs.push(s.from);
      map[s.from] = s.param.name;
      byIndex[String(src.old_index)] = s.param.name;
      skipIdx[String(src.old_index)] = true;
    }
    if (plan.refusals.length > 0) return plan;

    var removedBelow = function (n) {
      var c = 0;
      for (var q = 0; q < plan.sources.length; q++) {
        if (plan.sources[q].old_index < n) c++;
      }
      return c;
    };
    var effectCount = par.numProperties;

    // The old controls' own expressions are moved, rewritten by the same rule.
    for (i = 0; i < plan.sources.length; i++) {
      var so = plan.sources[i];
      so.expression_new = so.expression;
      if (so.expression.length > 0) {
        var rr = A.rigEffectRewriteText({ text: so.expression, own: holder, holder: holder, effect_name: effect.name, map: map, by_index: byIndex });
        so.expression_new = rr.text;
        for (j = 0; j < rr.unresolved.length; j++) {
          plan.unresolved.push({
            comp_id: comp.id,
            comp_name: comp.name,
            layer_id: layer.id,
            layer_name: layer.name,
            path: "Effects > " + so.from,
            match_path: ["ADBE Effect Parade", "(old control)"],
            name: rr.unresolved[j].name,
            at: rr.unresolved[j].at,
            line: rr.unresolved[j].line,
            reason: rr.unresolved[j].reason,
            expression: clip(so.expression, SNIPPET)
          });
        }
        for (j = 0; j < rr.index_refs.length; j++) {
          plan.index_refs.push(indexRefEntry(rr.index_refs[j], comp, layer, "Effects > " + so.from, so.expression, effectCount, removedBelow));
        }
      }
    }

    var S = newScan();
    var pairList = pairsOf(map);
    scanExpressions(scope, comp, S, function (e) {
      // Properties of the old controls were handled above.
      if (e.comp.id === comp.id && e.layer.id === layer.id && e.matches[0] === "ADBE Effect Parade" && skipIdx[String(e.idxs[1])]) return;
      if (!mayMention(e.text, pairList)) return;
      var r = A.rigEffectRewriteText({ text: e.text, own: ownInfo(e.comp, e.layer), holder: holder, effect_name: effect.name, map: map, by_index: byIndex });
      var pathText = e.names.join(" > ");
      var k;
      for (k = 0; k < r.unresolved.length; k++) {
        plan.unresolved.push({
          comp_id: e.comp.id,
          comp_name: e.comp.name,
          layer_id: e.layer.id,
          layer_name: e.layer.name,
          path: pathText,
          match_path: e.matches,
          name: r.unresolved[k].name,
          at: r.unresolved[k].at,
          line: r.unresolved[k].line,
          reason: r.unresolved[k].reason,
          expression: clip(e.text, SNIPPET)
        });
      }
      for (k = 0; k < r.index_refs.length; k++) {
        plan.index_refs.push(indexRefEntry(r.index_refs[k], e.comp, e.layer, pathText, e.text, effectCount, removedBelow));
      }
      if (r.changed > 0) {
        var st = exprState(e.prop, true, e.comp.time);
        plan.refs.push({
          comp_id: e.comp.id,
          comp_name: e.comp.name,
          layer_id: e.layer.id,
          layer_name: e.layer.name,
          idxs: e.idxs,
          matches: e.matches,
          names: e.names,
          before: e.text,
          after: r.text,
          enabled: st.enabled,
          error_before: errorOf(st),
          count: r.changed
        });
      }
    });
    plan.scan = S;
    if (scope === "comp") plan.warnings.push("scope is comp: expressions in other comps (comp(\"...\").layer(...)) were not scanned");
    // Removing the old controls would break expressions the scan never saw, so a short scan refuses.
    if (S.truncated) {
      var why = S.timed_out ? "ran out of time (" + (SCAN_BUDGET_MS / 1000) + " s)" : "reached its limits (" + MAX_COMPS + " comps, " + MAX_LAYERS + " layers per comp, " + MAX_NODES + " properties)";
      var way = scope === "comp" ? "this comp is too big to convert safely" : "use scope: \"comp\" if no other comp reads these controls";
      refuse("scan_incomplete", "The search for expressions that read the controls " + why + " before it covered the project; " + way);
    }
    for (i = 0; i < plan.index_refs.length; i++) {
      var ir = plan.index_refs[i];
      if (ir.certain && !ir.converted && !ir.exists && plan.warnings.length < MAX_WARNINGS) {
        plan.warnings.push("Layer \"" + ir.layer_name + "\" (" + ir.path + ") uses effect(" + ir.index + "), but the layer has no effect " + ir.index);
      }
    }
    refuseShiftingIndexes(plan, refuse, par);
    return plan;
  }

  // An expression that reads one of the holder's other effects by index would read a different
  // effect once the old controls are gone, with no error to show it: refuse until it reads by name.
  function refuseShiftingIndexes(plan, refuse, holderPar) {
    var list = [];
    var i;
    for (i = 0; i < plan.index_refs.length; i++) {
      var ir = plan.index_refs[i];
      if (ir.certain && !ir.converted && ir.shifts) list.push(ir);
    }
    if (list.length === 0) return;
    var parts = [];
    for (i = 0; i < list.length && i < 5; i++) {
      var nm = "";
      try { nm = String(holderPar.property(list[i].index).name); } catch (e) { nm = ""; }
      parts.push("\"" + list[i].layer_name + "\" (" + list[i].path + ") reads effect(" + list[i].index + ")" + (nm.length > 0 ? ", \"" + nm + "\"," : "") + " which becomes effect(" + list[i].new_index + ")");
    }
    var more = list.length > 5 ? " and " + (list.length - 5) + " more" : "";
    refuse("index_shift", parts.join("; ") + more + " once the old controls are removed. Change these to read the effect by name first");
  }

  function indexRefEntry(r, comp, layer, pathText, text, effectCount, removedBelow) {
    var out = {
      comp_id: comp.id,
      layer_id: layer.id,
      layer_name: layer.name,
      path: pathText,
      index: r.index,
      at: r.at,
      line: r.line,
      certain: r.certain,
      converted: r.converted,
      rewritten: r.rewritten,
      exists: r.index >= 1 && r.index <= effectCount,
      old_index: r.index,
      new_index: r.index,
      shifts: false,
      expression: clip(text, SNIPPET)
    };
    if (r.reason) out.reason = r.reason;
    if (!r.converted && out.exists) {
      out.new_index = r.index - removedBelow(r.index);
      out.shifts = out.new_index !== r.index;
    }
    return out;
  }

  function joinRefusals(list) {
    var parts = [];
    for (var i = 0; i < list.length; i++) parts.push(list[i].message);
    return parts.join("; ");
  }

  function planOut(plan) {
    var i;
    var out = {
      ok: plan.refusals.length === 0,
      refusals: plan.refusals,
      layer: { id: plan.layer.id, index: plan.layer.index, name: plan.layer.name },
      comp: compInfo(plan.comp),
      effect: { name: plan.effect.name, match_name: plan.effect.match_name },
      scope: plan.scope,
      sources: [],
      references: [],
      references_count: 0,
      references_truncated: false,
      unresolved: [],
      unresolved_truncated: false,
      index_refs: [],
      index_refs_truncated: false,
      warnings: plan.warnings,
      scan_truncated: plan.scan ? plan.scan.truncated : false,
      scan: plan.scan ? { comps: plan.scan.comps, layers: plan.scan.layers, nodes: plan.scan.nodes } : null
    };
    for (i = 0; i < plan.sources.length; i++) {
      var s = plan.sources[i];
      out.sources.push({
        from: s.from,
        old_index: s.old_index,
        kind: s.kind,
        param: { index: s.param.index, name: s.param.name, type: s.param.type, match_name: s.param.match_name },
        num_keys: s.keys,
        expression: clip(s.expression, SNIPPET),
        expression_new: clip(s.expression_new, SNIPPET),
        expression_enabled: s.enabled
      });
    }
    for (i = 0; i < plan.refs.length; i++) {
      var r = plan.refs[i];
      out.references_count += r.count;
      if (out.references.length < MAX_LISTED) {
        out.references.push({
          comp_id: r.comp_id,
          comp_name: r.comp_name,
          layer_id: r.layer_id,
          layer_name: r.layer_name,
          path: r.names.join(" > "),
          match_path: r.matches,
          before: clip(r.before, SNIPPET),
          after: clip(r.after, SNIPPET),
          error_before: r.error_before,
          count: r.count
        });
      } else {
        out.references_truncated = true;
      }
    }
    for (i = 0; i < plan.unresolved.length; i++) {
      if (out.unresolved.length < MAX_LISTED) out.unresolved.push(plan.unresolved[i]);
      else out.unresolved_truncated = true;
    }
    for (i = 0; i < plan.index_refs.length; i++) {
      if (out.index_refs.length < MAX_LISTED) out.index_refs.push(plan.index_refs[i]);
      else out.index_refs_truncated = true;
    }
    return out;
  }

  // ---------- applying the preset ----------

  function layerIds(comp) {
    var ids = {};
    for (var i = 1; i <= comp.numLayers; i++) ids["l:" + comp.layer(i).id] = true;
    return ids;
  }

  function selectedIds(comp) {
    var out = [];
    for (var i = 1; i <= comp.numLayers; i++) {
      var sel = false;
      try { sel = comp.layer(i).selected === true; } catch (e) { sel = false; }
      if (sel) out.push(comp.layer(i).id);
    }
    return out;
  }

  function deselectAll(comp) {
    for (var i = 1; i <= comp.numLayers; i++) {
      try {
        if (comp.layer(i).selected === true) comp.layer(i).selected = false;
      } catch (e) {}
    }
  }

  function sameIds(a, b) {
    if (a.length !== b.length) return false;
    var seen = {};
    var i;
    for (i = 0; i < a.length; i++) seen["i:" + a[i]] = true;
    for (i = 0; i < b.length; i++) {
      if (!seen["i:" + b[i]]) return false;
    }
    return true;
  }

  // The layers a preset call made when nothing was selected: removed with their solid.
  function removeNewLayers(comp, before) {
    var fresh = [];
    var i;
    for (i = 1; i <= comp.numLayers; i++) {
      if (!before["l:" + comp.layer(i).id]) fresh.push(comp.layer(i));
    }
    var removed = [];
    for (i = 0; i < fresh.length; i++) {
      var rec = { id: fresh[i].id, name: fresh[i].name };
      var src = null;
      try { src = fresh[i].source; } catch (e0) { src = null; }
      try { fresh[i].remove(); } catch (e1) { rec.error = "could not remove the layer"; }
      try {
        if (src && src instanceof FootageItem && src.mainSource instanceof SolidSource && src.usedIn.length === 0) {
          src.remove();
          rec.source_removed = true;
        }
      } catch (e2) {}
      removed.push(rec);
    }
    return removed;
  }

  function removeEffectsFrom(comp, layerId, fromIndex) {
    var lay = layerById(comp, layerId);
    if (!lay) return;
    var par = parade(lay);
    if (!par) return;
    for (var i = par.numProperties; i >= fromIndex; i--) {
      try {
        var lay2 = layerById(comp, layerId);
        parade(lay2).property(i).remove();
      } catch (e) {}
    }
  }

  // One key per effect: match name and name. A preset's effect has a new match name.
  function effectKeys(par) {
    var keys = [];
    for (var i = 1; i <= par.numProperties; i++) {
      var p = par.property(i);
      keys.push(String(p.matchName) + "|" + String(p.name));
    }
    return keys;
  }

  // The indexes of the effects that were not in `before` (from effectKeys), lowest first, wherever AE put them.
  function newEffectIndexes(par, before) {
    var out = [];
    var b = 0;
    for (var i = 1; i <= par.numProperties; i++) {
      var p = par.property(i);
      var key = String(p.matchName) + "|" + String(p.name);
      if (b < before.length && key === before[b]) b++;
      else out.push(i);
    }
    return out;
  }

  function removeEffectIndexes(comp, layerId, idxs) {
    for (var i = idxs.length - 1; i >= 0; i--) {
      try {
        parade(layerById(comp, layerId)).property(idxs[i]).remove();
      } catch (e) {}
    }
  }

  // The parameter of fx for a HostParam: by match name, else by index when that one agrees.
  function findParam(fx, param) {
    var p = null;
    try { p = fx.property(param.match_name); } catch (e0) { p = null; }
    if (p) return { prop: p, by: "match_name" };
    return null;
  }

  // Applies the preset to one layer and finds the new effect. Must run inside the undo group.
  function applyEffect(comp, layerId, file, effect, params) {
    var layer = layerById(comp, layerId);
    var par0 = parade(layer);
    var countBefore = par0.numProperties;
    var keysBefore = effectKeys(par0);
    var idsBefore = layerIds(comp);
    var sel = selectedIds(comp);
    var applyError = null;
    var i;
    deselectAll(comp);
    try { layer.selected = true; } catch (eS) {}
    try {
      layer.applyPreset(file);
    } catch (eA) {
      applyError = eA;
    }
    deselectAll(comp);
    for (i = 0; i < sel.length; i++) {
      var back = layerById(comp, sel[i]);
      if (back) {
        try { back.selected = true; } catch (eB) {}
      }
    }
    var strays = removeNewLayers(comp, idsBefore);
    var restored = sameIds(sel, selectedIds(comp));
    if (applyError) {
      removeEffectIndexes(comp, layerId, newEffectIndexes(parade(layerById(comp, layerId)), keysBefore));
      fail("apply_failed", "AE could not apply the preset: " + clip(applyError.message ? applyError.message : applyError, 300));
    }
    var lay = layerById(comp, layerId);
    var par = parade(lay);
    var fresh = newEffectIndexes(par, keysBefore);
    var added = fresh.length;
    var hitIndex = -1;
    var seenMatch = "";
    for (i = 0; i < fresh.length; i++) {
      var mn = String(par.property(fresh[i]).matchName);
      if (seenMatch.length > 0) seenMatch += ", ";
      seenMatch += mn;
      if (mn === effect.match_name) {
        if (hitIndex >= 0) hitIndex = -2;
        else if (hitIndex === -1) hitIndex = fresh[i];
      }
    }
    if (added !== 1 || hitIndex < 0) {
      removeEffectIndexes(comp, layerId, fresh);
      if (added === 0) fail("apply_failed", "The preset added no effect to \"" + lay.name + "\"");
      fail("apply_failed", "The preset added " + added + " effect(s) (" + seenMatch + "), not the one effect with match name " + effect.match_name + "; they were removed again");
    }
    // Everything after this (a convert's old indexes, the rollback) expects the new effect last.
    var movedLast = false;
    if (hitIndex !== par.numProperties) {
      par.property(hitIndex).moveTo(par.numProperties);
      par = parade(layerById(comp, layerId));
      hitIndex = par.numProperties;
      movedLast = true;
    }
    var nameFixed = false;
    var fx = par.property(hitIndex);
    if (fx.name !== effect.name) {
      fx.name = effect.name;
      nameFixed = true;
    }
    // Look everything up again before reading the parameters.
    var lay3 = layerById(comp, layerId);
    var fx3 = parade(lay3).property(hitIndex);
    var found = 0;
    var mismatches = [];
    var foundMap = {};
    for (i = 0; i < params.length; i++) {
      var fp = findParam(fx3, params[i]);
      if (!fp) {
        mismatches.push({ index: params[i].index, match_name: params[i].match_name, problem: "not found by match name" });
        continue;
      }
      found++;
      foundMap["p:" + params[i].match_name] = true;
      var pi = -1;
      try { pi = fp.prop.propertyIndex; } catch (eP) { pi = -1; }
      if (pi !== params[i].index) mismatches.push({ index: params[i].index, match_name: params[i].match_name, problem: "property index is " + pi });
    }
    // AE ignores a layer control's default in the preset (it comes up None), so a "this layer"
    // control is pointed at the layer here, inside the same undo group.
    var selfSet = 0;
    var selfIndex = lay3.index;
    for (i = 0; i < params.length; i++) {
      if (params[i].self !== true) continue;
      var sp = findParam(fx3, params[i]);
      if (!sp) continue;
      try {
        sp.prop.setValue(selfIndex);
        selfSet++;
      } catch (eSelf) {
        mismatches.push({ index: params[i].index, match_name: params[i].match_name, problem: "could not be set to this layer: " + clip(eSelf.message ? eSelf.message : eSelf, 200) });
      }
    }
    return {
      effect_index: hitIndex,
      effect_name: String(parade(lay3).property(hitIndex).name),
      name_set: nameFixed,
      params_found: found,
      param_mismatches: mismatches,
      found_map: foundMap,
      layers_added: strays.length,
      stray_layers_removed: strays,
      selection_restored: restored,
      moved_last: movedLast,
      self_set: selfSet,
      count_before: countBefore
    };
  }

  function applyOut(comp, layerId, effect, ap) {
    var lay = layerById(comp, layerId);
    return {
      layer: { id: lay.id, index: lay.index, name: lay.name },
      effect: { index: ap.effect_index, name: ap.effect_name, match_name: effect.match_name },
      params_found: ap.params_found,
      param_mismatches: ap.param_mismatches,
      layers_added: ap.layers_added,
      stray_layers_removed: ap.stray_layers_removed,
      selection_restored: ap.selection_restored,
      moved_last: ap.moved_last,
      self_set: ap.self_set,
      name_set: ap.name_set
    };
  }

  A.rigEffectApply = function (args) {
    assertGuard(args.expect);
    var comp = requireComp(args.comp_id);
    var layer = findLayer(comp, args.layer);
    checkEffectArg(args.effect);
    var params = args.params || [];
    checkParams(params);
    var locked = false;
    try { locked = layer.locked === true; } catch (eL) { locked = false; }
    if (locked) fail("bad_args", "Layer \"" + layer.name + "\" is locked; unlock it first");
    var par = parade(layer);
    if (!par) fail("bad_args", "Layer \"" + layer.name + "\" can't hold effects (cameras and lights can't)");
    if (effectsNamed(par, args.effect.name).length > 0) {
      fail("bad_args", "Layer \"" + layer.name + "\" already has an effect named \"" + args.effect.name + "\"; expressions would not know which one");
    }
    for (var i = 1; i <= par.numProperties; i++) {
      if (String(par.property(i).matchName) === args.effect.match_name) fail("bad_args", "Layer \"" + layer.name + "\" already has an effect with match name " + args.effect.match_name);
    }
    var problem = ffxProblem(args.ffx_path);
    if (problem) fail("not_found", problem);
    var file = new File(args.ffx_path);
    var layerId = layer.id;
    return A.withUndo(args.label || "Apply custom effect", function () {
      var ap = applyEffect(comp, layerId, file, args.effect, params);
      return applyOut(comp, layerId, args.effect, ap);
    });
  };

  // ---------- convert ----------

  // The property at an index path whose match names agree, or null.
  function resolveLocator(layer, idxs, matches) {
    var p = layer;
    for (var i = 0; i < idxs.length; i++) {
      var nx = null;
      try { nx = p.property(idxs[i]); } catch (e) { nx = null; }
      if (!nx) return null;
      var mn = "";
      try { mn = String(nx.matchName); } catch (e2) { mn = ""; }
      if (matches && mn !== matches[i]) return null;
      p = nx;
    }
    return p;
  }

  function setExpression(prop, text, enabled) {
    prop.expression = text;
    if (!enabled) {
      try { prop.expressionEnabled = false; } catch (e) {}
    }
  }

  // Copies one key's attributes; returns how many steps AE refused.
  function copyKeyAttrs(src, dst, k, n, spatial) {
    var failed = 0;
    var inT = null;
    var outT = null;
    try {
      inT = src.keyInInterpolationType(k);
      outT = src.keyOutInterpolationType(k);
    } catch (e0) {
      return 1;
    }
    var bez = KeyframeInterpolationType.BEZIER;
    if (inT === bez || outT === bez) {
      try { dst.setTemporalEaseAtKey(k, src.keyInTemporalEase(k), src.keyOutTemporalEase(k)); } catch (e1) { failed++; }
    }
    try { dst.setInterpolationTypeAtKey(k, inT, outT); } catch (e2) { failed++; }
    try { dst.setTemporalContinuousAtKey(k, src.keyTemporalContinuous(k)); } catch (e3) { failed++; }
    try { dst.setTemporalAutoBezierAtKey(k, src.keyTemporalAutoBezier(k)); } catch (e4) { failed++; }
    if (spatial) {
      try { dst.setSpatialTangentsAtKey(k, src.keyInSpatialTangent(k), src.keyOutSpatialTangent(k)); } catch (e5) { failed++; }
      try { dst.setSpatialContinuousAtKey(k, src.keySpatialContinuous(k)); } catch (e6) { failed++; }
      try { dst.setSpatialAutoBezierAtKey(k, src.keySpatialAutoBezier(k)); } catch (e7) { failed++; }
      if (k > 1 && k < n) {
        try {
          if (src.keyRoving(k) === true) dst.setRovingAtKey(k, true);
        } catch (e8) { failed++; }
      }
    }
    return failed;
  }

  // Value or keys, then the expression, from an old control's parameter to the new one.
  function copyParam(src, dst, rewrittenExpr) {
    var out = { keys_copied: 0, keys_dropped: 0, attrs_failed: 0, expression_set: "", expression_enabled: false };
    var n = 0;
    var k;
    try { n = src.numKeys; } catch (e0) { n = 0; }
    if (n > 0) {
      var canVary = true;
      try { canVary = dst.canVaryOverTime !== false; } catch (e1) { canVary = true; }
      if (!canVary) {
        dst.setValue(src.keyValue(1));
        out.keys_dropped = n;
      } else {
        var times = [];
        var vals = [];
        for (k = 1; k <= n; k++) {
          times.push(src.keyTime(k));
          vals.push(src.keyValue(k));
        }
        for (k = 0; k < n; k++) dst.setValueAtTime(times[k], vals[k]);
        var spatial = false;
        try { spatial = src.isSpatial === true; } catch (e2) { spatial = false; }
        if (dst.numKeys !== n) fail("copy_failed", "The new parameter holds " + dst.numKeys + " keys, not " + n);
        for (k = 1; k <= n; k++) out.attrs_failed += copyKeyAttrs(src, dst, k, n, spatial);
        out.keys_copied = n;
      }
    } else {
      // The value under any expression: .value would copy the expression's result.
      var still = null;
      try { still = src.valueAtTime(0, true); } catch (e5) { still = src.value; }
      dst.setValue(still);
    }
    var ex = "";
    var en = false;
    try { ex = String(src.expression); } catch (e3) { ex = ""; }
    try { en = src.expressionEnabled === true; } catch (e4) { en = false; }
    if (ex.length > 0) {
      setExpression(dst, rewrittenExpr, en);
      out.expression_set = rewrittenExpr;
      out.expression_enabled = en;
    }
    return out;
  }

  function convertWrite(plan, args) {
    var comp = plan.comp;
    var layerId = plan.layer.id;
    var effect = plan.effect;
    var params = [];
    var i;
    for (i = 0; i < plan.sources.length; i++) params.push(plan.sources[i].param);
    var file = new File(plan.file);
    var done = [];
    var removedCount = 0;
    var ap = null;
    var out = null;
    try {
      ap = applyEffect(comp, layerId, file, effect, params);
      for (i = 0; i < plan.sources.length; i++) {
        if (!ap.found_map["p:" + plan.sources[i].param.match_name]) {
          fail("apply_mismatch", "The new effect has no parameter " + plan.sources[i].param.match_name + " (for \"" + plan.sources[i].from + "\"); nothing was converted");
        }
      }
      var converted = [];
      var keysTotal = 0;
      for (i = 0; i < plan.sources.length; i++) {
        var s = plan.sources[i];
        var lay = layerById(comp, layerId);
        var par = parade(lay);
        var oldFx = par.property(s.old_index);
        if (!oldFx || oldFx.name !== s.from) fail("changed", "Control \"" + s.from + "\" moved since the plan; nothing was converted");
        var srcProp = oldFx.property(1);
        var newFx = parade(layerById(comp, layerId)).property(ap.effect_index);
        var dst = newFx.property(s.param.match_name);
        var cp = copyParam(srcProp, dst, s.expression_new);
        keysTotal += cp.keys_copied;
        converted.push({
          from: s.from,
          to: s.param.name,
          index: s.param.index,
          match_name: s.param.match_name,
          kind: s.kind,
          keys_copied: cp.keys_copied,
          keys_dropped: cp.keys_dropped,
          attrs_failed: cp.attrs_failed,
          expression_set: cp.expression_set,
          expression_enabled: cp.expression_enabled
        });
        if (cp.keys_dropped > 0) plan.warnings.push("Control \"" + s.from + "\" had " + cp.keys_dropped + " keys, but its new parameter cannot be keyframed; only the first value was kept");
        if (cp.attrs_failed > 0) plan.warnings.push("AE refused " + cp.attrs_failed + " key setting(s) (ease, tangents or roving) copying \"" + s.from + "\"");
      }
      // The expressions that named the old controls.
      var touched = [];
      var rewriteFailures = [];
      var compCache = {};
      for (i = 0; i < plan.refs.length; i++) {
        var r = plan.refs[i];
        var rc = compCache["c:" + r.comp_id];
        if (!rc) {
          rc = requireComp(r.comp_id);
          compCache["c:" + r.comp_id] = rc;
        }
        var rl = layerById(rc, r.layer_id);
        var rp = rl ? resolveLocator(rl, r.idxs, r.matches) : null;
        if (!rp) {
          rewriteFailures.push({ comp_id: r.comp_id, layer_id: r.layer_id, path: r.names.join(" > "), reason: "the property could not be found again" });
          continue;
        }
        var nowText = "";
        try { nowText = String(rp.expression); } catch (eT) { nowText = ""; }
        if (!sameText(nowText, r.before)) {
          rewriteFailures.push({ comp_id: r.comp_id, layer_id: r.layer_id, path: r.names.join(" > "), reason: "the expression changed since the plan" });
          continue;
        }
        setExpression(rp, r.after, r.enabled);
        done.push(r);
        // The read-back runs after the old controls are gone: an effect of this layer below
        // one of them moves up by one for each removed control before it.
        var idxAfter = r.idxs.slice(0);
        if (r.comp_id === comp.id && r.layer_id === layerId && r.matches[0] === "ADBE Effect Parade" && idxAfter.length > 1) {
          var shift = 0;
          for (var q = 0; q < plan.sources.length; q++) {
            if (plan.sources[q].old_index < idxAfter[1]) shift++;
          }
          idxAfter[1] = idxAfter[1] - shift;
        }
        touched.push({
          comp_id: r.comp_id,
          comp_name: r.comp_name,
          layer_id: r.layer_id,
          layer_name: r.layer_name,
          path: r.matches,
          index_path: idxAfter,
          error_before: r.error_before
        });
      }
      // The old controls, highest index first.
      var order = plan.sources.slice(0);
      order.sort(function (a, b) { return b.old_index - a.old_index; });
      var removed = [];
      for (i = 0; i < order.length; i++) {
        var lay2 = layerById(comp, layerId);
        var fx2 = parade(lay2).property(order[i].old_index);
        if (!fx2 || fx2.name !== order[i].from) fail("changed", "Control \"" + order[i].from + "\" moved before it could be removed");
        fx2.remove();
        removedCount++;
        removed.push(order[i].from);
      }
      var layNow = layerById(comp, layerId);
      var parNow = parade(layNow);
      var newIndex = -1;
      for (i = 1; i <= parNow.numProperties; i++) {
        if (String(parNow.property(i).matchName) === effect.match_name) newIndex = i;
      }
      var touchedOut = touched;
      var touchedTrunc = false;
      if (touched.length > MAX_LISTED) {
        touchedOut = touched.slice(0, MAX_LISTED);
        touchedTrunc = true;
      }
      var po = planOut(plan);
      out = {
        layer: { id: layNow.id, index: layNow.index, name: layNow.name },
        effect: { index: newIndex, name: effect.name, match_name: effect.match_name },
        params_found: ap.params_found,
        param_mismatches: ap.param_mismatches,
        layers_added: ap.layers_added,
        stray_layers_removed: ap.stray_layers_removed,
        selection_restored: ap.selection_restored,
        moved_last: ap.moved_last,
        converted: converted,
        removed: removed,
        references_rewritten: touched.length,
        expressions_rewritten: touched.length,
        keys_copied: keysTotal,
        touched: touchedOut,
        touched_truncated: touchedTrunc,
        rewrite_failures: rewriteFailures,
        unresolved: po.unresolved,
        unresolved_truncated: po.unresolved_truncated,
        index_refs: po.index_refs,
        warnings: plan.warnings,
        scan_truncated: po.scan_truncated
      };
    } catch (e) {
      // Put back what can be put back: the expressions, then the new effect.
      var note = "";
      if (removedCount === 0) {
        for (i = done.length - 1; i >= 0; i--) {
          try {
            var dc = requireComp(done[i].comp_id);
            var dl = layerById(dc, done[i].layer_id);
            var dp = dl ? resolveLocator(dl, done[i].idxs, done[i].matches) : null;
            if (dp) setExpression(dp, done[i].before, done[i].enabled);
          } catch (eR) {}
        }
        if (ap) removeEffectsFrom(comp, layerId, ap.count_before + 1);
        note = " (rolled back)";
      } else {
        note = " (partly applied; use Undo)";
      }
      var msg = String(e && e.message ? e.message : e) + note;
      var err = new Error(msg);
      err.__kind = e && e.__kind ? e.__kind : "convert_failed";
      throw err;
    }
    return out;
  }

  A.rigEffectConvertPlan = function (args) {
    if (args.expect) assertGuard(args.expect);
    var plan = buildPlan(args, args.ffx_path !== undefined && args.ffx_path !== null);
    return planOut(plan);
  };

  A.rigEffectConvert = function (args) {
    assertGuard(args.expect);
    var plan = buildPlan(args, true);
    if (plan.refusals.length > 0) fail("bad_args", joinRefusals(plan.refusals));
    return A.withUndo(args.label || "Convert controls to custom effect", function () {
      return convertWrite(plan, args);
    });
  };

  // ---------- inspect, state, read ----------

  function keyRange(main, kind) {
    var n = 0;
    try { n = main.numKeys; } catch (e) { n = 0; }
    if (n < 1 || ONE_D[kind] !== 1 || n > MAX_KEYS) return null;
    var lo = null;
    var hi = null;
    for (var k = 1; k <= n; k++) {
      var v = null;
      try { v = main.keyValue(k); } catch (e2) { v = null; }
      if (!isNum(v)) continue;
      if (lo === null || v < lo) lo = v;
      if (hi === null || v > hi) hi = v;
    }
    if (lo === null) return null;
    return { min: lo, max: hi };
  }

  A.rigEffectInspect = function (args) {
    var comp = requireComp(args.comp_id);
    var layer = findLayer(comp, args.layer);
    var out = { comp: compInfo(comp), layer: layerInfo(comp, layer), effects: [], effects_truncated: false };
    out.layer.comp_name = comp.name;
    var par = parade(layer);
    if (!par) return out;
    var time = comp.time;
    for (var i = 1; i <= par.numProperties; i++) {
      if (out.effects.length >= MAX_EFFECTS) {
        out.effects_truncated = true;
        break;
      }
      var fx = par.property(i);
      if (!fx) continue;
      var kind = kindOfEffect(fx, null);
      var e = { index: fx.propertyIndex, name: String(fx.name), match_name: String(fx.matchName), kind: kind };
      try { e.enabled = fx.enabled === true; } catch (e0) {}
      if (kind !== null) {
        var main = null;
        try { main = fx.property(1); } catch (e1) { main = null; }
        if (main) {
          var nk = 0;
          try { nk = main.numKeys; } catch (e2) { nk = 0; }
          e.num_keys = nk;
          try {
            if (nk > 0) e.value = plain(main.valueAtTime(time, false));
            else e.value = plain(main.value);
          } catch (e3) {}
          if (nk > 0) {
            var kr = keyRange(main, kind);
            if (kr) {
              e.key_min = kr.min;
              e.key_max = kr.max;
            }
          }
          if (kind === "dropdown") {
            try {
              if (main.propertyParameters !== undefined) e.items = plain(main.propertyParameters, 100);
            } catch (e4) {}
          }
          var st = exprState(main, false, time);
          e.expression = clip(st.expression, MAX_STRING);
          e.expression_enabled = st.enabled;
        }
      }
      out.effects.push(e);
    }
    return out;
  };

  function paramEntry(p, time, extra) {
    var e = {
      index: 0,
      name: "",
      match_name: "",
      found: true,
      num_keys: 0,
      expression: "",
      expression_enabled: false,
      error: null
    };
    var k;
    try { e.index = p.propertyIndex; } catch (e0) {}
    try { e.name = String(p.name); } catch (e1) {}
    try { e.match_name = String(p.matchName); } catch (e2) {}
    try { e.num_keys = p.numKeys; } catch (e3) {}
    if (forceable(p)) {
      try { e.value = plain(p.value); } catch (e4) {}
    }
    var st = exprState(p, true, time);
    e.expression = clip(st.expression, MAX_STRING);
    e.expression_enabled = st.enabled;
    e.error = errorOf(st);
    if (extra) {
      for (k in extra) {
        if (extra.hasOwnProperty(k)) e[k] = extra[k];
      }
    }
    return e;
  }

  // Every parameter of an effect, groups included, in order.
  function effectParams(fx, time, S) {
    var out = [];
    function walk(group, path) {
      var n = 0;
      try { n = group.numProperties; } catch (e) { return; }
      for (var i = 1; i <= n; i++) {
        if (out.length >= MAX_PARAMS) {
          S.truncated = true;
          return;
        }
        var p = null;
        try { p = group.property(i); } catch (e1) { p = null; }
        if (!p) continue;
        var mn = "";
        try { mn = String(p.matchName); } catch (e2) {}
        if (mn === "ADBE Effect Built In Params") continue;
        var leaf = false;
        try { leaf = p.propertyType === PropertyType.PROPERTY; } catch (e3) {}
        if (leaf) {
          // AE lists a custom effect's groups flat: a group's start (named) and end (unnamed) and a
          // label (a start right before an end) are parameters with no value.
          var extra = { path: path.slice(0) };
          var nv = false;
          try { nv = p.propertyValueType === PropertyValueType.NO_VALUE; } catch (eNv) { nv = false; }
          if (nv) extra.no_value = true;
          out.push(paramEntry(p, time, extra));
        } else {
          var nm = "";
          try { nm = String(p.name); } catch (e4) {}
          out.push({ index: i, name: nm, match_name: mn, group: true, path: path.slice(0) });
          path.push(nm);
          walk(p, path);
          path.pop();
        }
      }
    }
    walk(fx, []);
    return out;
  }

  function effectEntry(fx) {
    return { index: fx.propertyIndex, name: String(fx.name), match_name: String(fx.matchName) };
  }

  A.rigEffectRead = function (args) {
    var comp = requireComp(args.comp_id);
    var layer = findLayer(comp, args.layer);
    var sel = args.effect;
    if (!sel) fail("bad_args", "effect { name } or { index } missing");
    var par = parade(layer);
    if (!par) fail("bad_args", "Layer \"" + layer.name + "\" has no effects");
    var fx = null;
    if (sel.index !== undefined && sel.index !== null) {
      if (sel.index < 1 || sel.index > par.numProperties) fail("not_found", "Effect index " + sel.index + " out of range");
      fx = par.property(sel.index);
    } else if (typeof sel.name === "string") {
      var hits = effectsNamed(par, sel.name);
      if (hits.length === 0) fail("not_found", "No effect named \"" + sel.name + "\" on layer \"" + layer.name + "\"");
      if (hits.length > 1) fail("bad_args", hits.length + " effects are named \"" + sel.name + "\"; select by index");
      fx = hits[0];
    } else {
      fail("bad_args", "effect needs a name or an index");
    }
    var S = { truncated: false };
    var out = { comp: compInfo(comp), layer: layerInfo(comp, layer), effect: effectEntry(fx), params: [] };
    var kind = kindOfEffect(fx, null);
    out.effect.kind = kind;
    out.params = effectParams(fx, comp.time, S);
    out.params_truncated = S.truncated;
    return out;
  };

  A.rigEffectState = function (args) {
    var comp = requireComp(args.comp_id);
    var layer = findLayer(comp, args.layer);
    var out = {
      comp: compInfo(comp),
      layer: layerInfo(comp, layer),
      layer_count: comp.numLayers,
      layer_effects: [],
      effect: { found: false, count: 0 },
      touched: [],
      stale_refs: [],
      stale_refs_truncated: false,
      scan_truncated: false
    };
    var time = comp.time;
    var i;
    var par = parade(layer);
    if (par) {
      for (i = 1; i <= par.numProperties && out.layer_effects.length < MAX_EFFECTS; i++) {
        var lfx = par.property(i);
        if (lfx) out.layer_effects.push(effectEntry(lfx));
      }
    }
    var want = args.effect && typeof args.effect.match_name === "string" ? args.effect.match_name : null;
    if (par && want !== null) {
      var hits = [];
      for (i = 1; i <= par.numProperties; i++) {
        if (String(par.property(i).matchName) === want) hits.push(i);
      }
      out.effect.count = hits.length;
      if (hits.length === 1) {
        var fx = par.property(hits[0]);
        var ent = effectEntry(fx);
        out.effect = { found: true, count: 1, index: ent.index, name: ent.name, match_name: ent.match_name, params: [] };
        var plist = args.params;
        if (plist && typeof plist.length === "number") {
          for (i = 0; i < plist.length && i < MAX_PARAMS; i++) {
            var pp = null;
            try { pp = fx.property(plist[i].match_name); } catch (e0) { pp = null; }
            if (pp) {
              out.effect.params.push(paramEntry(pp, time, { match_name: plist[i].match_name, found: true }));
            } else {
              out.effect.params.push({ index: plist[i].index, name: plist[i].name, match_name: plist[i].match_name, found: false });
            }
          }
        } else {
          var S0 = { truncated: false };
          out.effect.params = effectParams(fx, time, S0);
          out.effect.params_truncated = S0.truncated;
        }
      }
    }
    var touched = args.touched;
    if (touched && typeof touched.length === "number") {
      var compCache = {};
      for (i = 0; i < touched.length && i < MAX_LISTED; i++) {
        var t = touched[i];
        var te = { comp_id: t.comp_id, layer_id: t.layer_id, path: t.path, found: false, expression: "", expression_enabled: false, error: null };
        try {
          var tc = compCache["c:" + t.comp_id];
          if (!tc) {
            tc = requireComp(t.comp_id);
            compCache["c:" + t.comp_id] = tc;
          }
          var tl = layerById(tc, t.layer_id);
          var tp = null;
          if (tl) {
            if (t.index_path && typeof t.index_path.length === "number") tp = resolveLocator(tl, t.index_path, t.path);
            else tp = resolveByMatchNames(tl, t.path);
          }
          if (tp) {
            var ts = exprState(tp, true, tc.time);
            te.found = true;
            te.expression = clip(ts.expression, MAX_STRING);
            te.expression_enabled = ts.enabled;
            te.error = errorOf(ts);
            if (ts.thrown) te.thrown = ts.thrown;
          }
        } catch (e1) {
          te.message = clip(e1.message ? e1.message : e1, 200);
        }
        out.touched.push(te);
      }
    }
    var names = args.scan_names;
    if (names && typeof names.length === "number" && names.length > 0) {
      var map = {};
      for (i = 0; i < names.length; i++) map[String(names[i])] = "x";
      var pairList = pairsOf(map);
      var holder = holderInfo(comp, layer);
      var S = newScan();
      var scope = "project";
      if (args.scope === "comp") scope = "comp";
      scanExpressions(scope, comp, S, function (e) {
        if (!mayMention(e.text, pairList)) return;
        var r = A.rigEffectRewriteText({ text: e.text, own: ownInfo(e.comp, e.layer), holder: holder, effect_name: "x", map: map });
        if (r.changed === 0 && r.unresolved.length === 0) return;
        if (out.stale_refs.length >= MAX_LISTED) {
          out.stale_refs_truncated = true;
          return;
        }
        out.stale_refs.push({
          comp_id: e.comp.id,
          comp_name: e.comp.name,
          layer_id: e.layer.id,
          layer_name: e.layer.name,
          path: e.names.join(" > "),
          match_path: e.matches,
          count: r.changed + r.unresolved.length,
          expression: clip(e.text, SNIPPET)
        });
      });
      out.scan_truncated = S.truncated;
    }
    return out;
  };

  function resolveByMatchNames(layer, path) {
    if (!path || typeof path.length !== "number" || path.length < 1) return null;
    var p = layer;
    for (var i = 0; i < path.length; i++) {
      var nx = null;
      try { nx = p.property(path[i]); } catch (e) { nx = null; }
      if (!nx) return null;
      p = nx;
    }
    return p;
  }
})($.global);
