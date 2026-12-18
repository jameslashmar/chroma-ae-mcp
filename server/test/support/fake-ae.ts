/**
 * A small simulated After Effects DOM for running panel/host/*.jsx under
 * node:vm in tests: keyframed properties, a layer stack (add, move,
 * precompose, track mattes old and new), markers, project items, folders and
 * the render queue. It follows AE's behaviour where the host code depends on
 * it (keys replace at the same time, roving only on spatial properties and
 * middle keys, indexes shift when layers move); everything else is simple.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";

export const PropertyType = { PROPERTY: 6812, INDEXED_GROUP: 6813, NAMED_GROUP: 6814 };
export const PropertyValueType = {
  NO_VALUE: 6412,
  ThreeD_SPATIAL: 6413,
  ThreeD: 6414,
  TwoD_SPATIAL: 6415,
  TwoD: 6416,
  OneD: 6417,
  COLOR: 6418,
  CUSTOM_VALUE: 6419,
  MARKER: 6420,
  LAYER_INDEX: 6421,
  MASK_INDEX: 6422,
  SHAPE: 6423,
  TEXT_DOCUMENT: 6424,
};
export const KeyframeInterpolationType = { LINEAR: 6612, BEZIER: 6613, HOLD: 6614 };
export const TrackMatteType = { NO_TRACK_MATTE: 5012, ALPHA: 5013, ALPHA_INVERTED: 5014, LUMA: 5015, LUMA_INVERTED: 5016 };
export const LightType = { PARALLEL: 4412, SPOT: 4413, POINT: 4414, AMBIENT: 4415 };
export const MaskMode = { NONE: 6812, ADD: 6813, SUBTRACT: 6814, INTERSECT: 6815, LIGHTEN: 6816, DARKEN: 6817, DIFFERENCE: 6818 };

export class KeyframeEase {
  constructor(public speed: number, public influence: number) {}
}

export class MarkerValue {
  duration = 0;
  chapter = "";
  url = "";
  label = 0;
  cuePointName = "";
  constructor(public comment: string) {}
}

export class TextDocument {
  font = "ArialMT";
  fontFamily = "Arial";
  fontStyle = "Regular";
  fontLocation = "";
  fontObject: { isSubstitute: boolean } | undefined;
  fontSize = 72;
  applyFill = true;
  fillColor = [1, 1, 1];
  applyStroke = false;
  strokeColor = [0, 0, 0];
  fauxItalic = false;
  constructor(public text: string) {}
}

export class Shape {
  vertices: number[][] = [];
  inTangents: number[][] = [];
  outTangents: number[][] = [];
  closed = true;
}

/** ExtendScript's File, looking at the real disk. */
export class FakeFile {
  constructor(public fsName: string) {}
  /** Paths that count as existing without touching the disk (tests of presets). */
  static virtual = new Set<string>();
  get exists() {
    return FakeFile.virtual.has(this.fsName) || fs.existsSync(this.fsName);
  }
}

export class ImportOptions {
  sequence = false;
  /** True like a cautious default: a script that wants numbered order has to say so. */
  forceAlphabetical = true;
  constructor(public file: FakeFile) {}
  /** True unless a test lists the file name in `ImportOptions.refuse`. */
  canImportAs(_type: unknown) {
    return !ImportOptions.refuse.some((n) => this.file.fsName.includes(n));
  }
  static refuse: string[] = [];
}

export class CompItem {}
export class FolderItem {}
export class FootageItem {}
export class SolidSource {}
export class PlaceholderSource {}
export class FileSource {}

interface Key {
  time: number;
  value: unknown;
  inI: number;
  outI: number;
  inEase: KeyframeEase[];
  outEase: KeyframeEase[];
  roving: boolean;
  /** Spatial only: Auto Bezier, Continuous and the tangents, as AE keeps them per key. */
  spatialAuto?: boolean;
  spatialContinuous?: boolean;
  inTangent?: number[];
  outTangent?: number[];
  /** Temporal Continuous and Auto Bezier, per key. */
  tc?: boolean;
  tab?: boolean;
}

/**
 * The spatial interpolation AE gives keys set by script: "linear" when Preferences > General > "Default Spatial
 * Interpolation to Linear" is on (it was on the machine measured, AE 26.2.1), else "auto" (Auto Bezier, tangents
 * pointing along the path). Temporal interpolation is linear either way. Tests that need the other default set this
 * and put it back.
 */
export const keyDefaults = { spatial: "linear" as "linear" | "auto" };

/** Changes made to keys' interpolation (setInterpolationTypeAtKey and the spatial setters), for tests that count them. */
export const keyChanges = { count: 0 };

/**
 * Arrays the host code builds come from the vm's realm, where `instanceof
 * Array` (bound to this realm's Array) is false. AE has one realm, so copy
 * them into this one on the way in.
 */
let strictRefs = false;
let strictAddRefs = false;
const invalid = () => new Error("Object is invalid");

const local = (v: unknown): unknown => (Array.isArray(v) ? Array.from(v, local) : v);

const lerp = (a: unknown, b: unknown, u: number): unknown => {
  if (typeof a === "number" && typeof b === "number") return a + (b - a) * u;
  if (Array.isArray(a) && Array.isArray(b)) return a.map((x, i) => (x as number) + (((b[i] as number) ?? x) - (x as number)) * u);
  return u < 1 ? a : b;
};

export class FakeProperty {
  propertyType = PropertyType.PROPERTY;
  canVaryOverTime = true;
  canSetExpression = true;
  expression = "";
  expressionEnabled = false;
  propertyIndex = 1;
  parentProperty: FakeGroup | null = null;
  keys: Key[] = [];
  /** Strict mode: set when a sibling was removed, until the property is fetched from its parent again. */
  stale = false;
  constructor(
    public name: string,
    public matchName: string,
    public propertyValueType: number,
    public staticValue: unknown,
    public isSpatial = false
  ) {}
  private live() {
    if (this.stale) throw invalid();
  }
  get numKeys() {
    this.live();
    return this.keys.length;
  }
  private k(i: number): Key {
    const key = this.keys[i - 1];
    if (!key) throw new Error(`Key index ${i} out of range`);
    return key;
  }
  keyTime(i: number) {
    return this.k(i).time;
  }
  keyValue(i: number) {
    return this.k(i).value;
  }
  /** Set for a layer's own properties: .value follows the comp's current time, as AE's does. */
  clock?: () => number;
  get value() {
    this.live();
    return this.keys.length ? this.valueAtTime(this.clock ? this.clock() : 0, false) : this.staticValue;
  }
  setValue(v: unknown) {
    this.live();
    if (this.keys.length) throw new Error("Can't setValue on a keyframed property");
    this.staticValue = local(v);
  }
  setValueAtTime(t: number, raw: unknown) {
    this.live();
    const v = local(raw);
    const at = this.keys.findIndex((k) => Math.abs(k.time - t) < 1e-9);
    const ease = [new KeyframeEase(0, 16.666667)];
    const key: Key = { time: t, value: v, inI: KeyframeInterpolationType.LINEAR, outI: KeyframeInterpolationType.LINEAR, inEase: ease, outEase: ease, roving: false };
    if (this.isSpatial) {
      const dims = Array.isArray(v) ? v.length : 1;
      const auto = keyDefaults.spatial === "auto";
      key.spatialAuto = auto;
      key.spatialContinuous = true;
      key.inTangent = Array.from({ length: dims }, () => (auto ? -1 : 0));
      key.outTangent = Array.from({ length: dims }, () => (auto ? 1 : 0));
    }
    if (at >= 0) this.keys[at] = { ...this.keys[at], value: v };
    else {
      this.keys.push(key);
      this.keys.sort((a, b) => a.time - b.time);
    }
  }
  setValuesAtTimes(ts: number[], vs: unknown[]) {
    if (ts.length !== vs.length) throw new Error("setValuesAtTimes: lengths differ");
    ts.forEach((t, i) => this.setValueAtTime(t, vs[i]));
  }
  setValueAtKey(i: number, raw: unknown) {
    this.k(i).value = local(raw);
  }
  removeKey(i: number) {
    this.k(i);
    this.keys.splice(i - 1, 1);
  }
  nearestKeyIndex(t: number) {
    let best = 1;
    this.keys.forEach((k, i) => {
      if (Math.abs(k.time - t) < Math.abs(this.keys[best - 1].time - t)) best = i + 1;
    });
    return best;
  }
  valueAtTime(t: number, _pre: boolean) {
    const ks = this.keys;
    if (!ks.length) return this.staticValue;
    if (t <= ks[0].time) return ks[0].value;
    if (t >= ks[ks.length - 1].time) return ks[ks.length - 1].value;
    for (let i = 0; i + 1 < ks.length; i++) {
      const a = ks[i];
      const b = ks[i + 1];
      if (t >= a.time && t <= b.time) {
        if (a.outI === KeyframeInterpolationType.HOLD) return a.value;
        return lerp(a.value, b.value, (t - a.time) / (b.time - a.time));
      }
    }
    return ks[ks.length - 1].value;
  }
  setInterpolationTypeAtKey(i: number, inI: number, outI?: number) {
    keyChanges.count++;
    this.k(i).inI = inI;
    this.k(i).outI = outI ?? inI;
  }
  keyInInterpolationType(i: number) {
    return this.k(i).inI;
  }
  keyOutInterpolationType(i: number) {
    return this.k(i).outI;
  }
  setTemporalEaseAtKey(i: number, inE: KeyframeEase[], outE?: KeyframeEase[]) {
    this.k(i).inEase = inE;
    this.k(i).outEase = outE ?? inE;
  }
  keyInTemporalEase(i: number) {
    return this.k(i).inEase;
  }
  keyOutTemporalEase(i: number) {
    return this.k(i).outEase;
  }
  keyRoving(i: number) {
    return this.k(i).roving;
  }
  setRovingAtKey(i: number, on: boolean) {
    if (!this.isSpatial) throw new Error("Roving is only for spatial properties");
    if (i === 1 || i === this.keys.length) throw new Error("The first and last keys can't rove");
    this.k(i).roving = on;
  }
  keySpatialContinuous(i?: number) {
    return i === undefined ? false : (this.k(i).spatialContinuous ?? false);
  }
  keySpatialAutoBezier(i?: number) {
    return i === undefined ? false : (this.k(i).spatialAuto ?? false);
  }
  private spatialOnly(what: string) {
    if (!this.isSpatial) throw new Error(`${what}: not a spatial property`);
  }
  setSpatialAutoBezierAtKey(i: number, on: boolean) {
    this.spatialOnly("setSpatialAutoBezierAtKey");
    keyChanges.count++;
    this.k(i).spatialAuto = on;
  }
  setSpatialContinuousAtKey(i: number, on: boolean) {
    this.spatialOnly("setSpatialContinuousAtKey");
    keyChanges.count++;
    this.k(i).spatialContinuous = on;
  }
  setSpatialTangentsAtKey(i: number, inT: number[], outT?: number[]) {
    this.spatialOnly("setSpatialTangentsAtKey");
    keyChanges.count++;
    this.k(i).inTangent = local(inT) as number[];
    this.k(i).outTangent = local(outT ?? inT) as number[];
  }
  keyTemporalContinuous(i?: number) {
    return (i ? this.k(i).tc : undefined) ?? false;
  }
  keyTemporalAutoBezier(i?: number) {
    return (i ? this.k(i).tab : undefined) ?? false;
  }
  setTemporalContinuousAtKey(i: number, on: boolean) {
    this.k(i).tc = on;
  }
  setTemporalAutoBezierAtKey(i: number, on: boolean) {
    this.k(i).tab = on;
  }
  keyInSpatialTangent(i?: number) {
    return i === undefined ? [0, 0, 0] : (this.k(i).inTangent ?? [0, 0, 0]);
  }
  remove() {
    this.live();
    this.parentProperty?.detach(this);
  }
  canAddToMotionGraphicsTemplate(_comp: FakeComp) {
    return this.propertyValueType !== PropertyValueType.CUSTOM_VALUE;
  }
  addToMotionGraphicsTemplate(comp: FakeComp) {
    comp.controllers.push(this.name);
  }
  addToMotionGraphicsTemplateAs(comp: FakeComp, name: string) {
    comp.controllers.push(name);
  }
  keyOutSpatialTangent(i?: number) {
    return i === undefined ? [0, 0, 0] : (this.k(i).outTangent ?? [0, 0, 0]);
  }
}

const P = (name: string, matchName: string, type: number, value: unknown) => new FakeProperty(name, matchName, type, value);

/** What addProperty makes inside shape contents, keyed by match name. */
const SHAPE_FACTORY: Record<string, (n: number) => FakeGroup> = {
  "ADBE Vector Group": (n) =>
    new FakeGroup(`Group ${n}`, "ADBE Vector Group", [
      new FakeGroup("Contents", "ADBE Vectors Group", [], true),
      new FakeGroup("Transform", "ADBE Vector Transform Group", [P("Position", "ADBE Vector Position", PropertyValueType.TwoD, [0, 0])]),
    ]),
  "ADBE Vector Shape - Rect": (n) =>
    new FakeGroup(`Rectangle Path ${n}`, "ADBE Vector Shape - Rect", [
      P("Size", "ADBE Vector Rect Size", PropertyValueType.TwoD, [100, 100]),
      P("Position", "ADBE Vector Rect Position", PropertyValueType.TwoD_SPATIAL, [0, 0]),
      P("Roundness", "ADBE Vector Rect Roundness", PropertyValueType.OneD, 0),
    ]),
  "ADBE Vector Shape - Ellipse": (n) =>
    new FakeGroup(`Ellipse Path ${n}`, "ADBE Vector Shape - Ellipse", [
      P("Size", "ADBE Vector Ellipse Size", PropertyValueType.TwoD, [100, 100]),
      P("Position", "ADBE Vector Ellipse Position", PropertyValueType.TwoD_SPATIAL, [0, 0]),
    ]),
  "ADBE Vector Shape - Star": (n) =>
    new FakeGroup(`Polystar Path ${n}`, "ADBE Vector Shape - Star", [
      P("Type", "ADBE Vector Star Type", PropertyValueType.OneD, 1),
      P("Points", "ADBE Vector Star Points", PropertyValueType.OneD, 5),
      P("Position", "ADBE Vector Star Position", PropertyValueType.TwoD_SPATIAL, [0, 0]),
      P("Rotation", "ADBE Vector Star Rotation", PropertyValueType.OneD, 0),
      P("Inner Radius", "ADBE Vector Star Inner Radius", PropertyValueType.OneD, 50),
      P("Outer Radius", "ADBE Vector Star Outer Radius", PropertyValueType.OneD, 100),
    ]),
  "ADBE Vector Shape - Group": (n) => new FakeGroup(`Path ${n}`, "ADBE Vector Shape - Group", [P("Path", "ADBE Vector Shape", PropertyValueType.SHAPE, new Shape())]),
  "ADBE Vector Graphic - Fill": (n) =>
    new FakeGroup(`Fill ${n}`, "ADBE Vector Graphic - Fill", [
      P("Color", "ADBE Vector Fill Color", PropertyValueType.COLOR, [1, 0, 0, 1]),
      P("Opacity", "ADBE Vector Fill Opacity", PropertyValueType.OneD, 100),
    ]),
  "ADBE Vector Graphic - Stroke": (n) =>
    new FakeGroup(`Stroke ${n}`, "ADBE Vector Graphic - Stroke", [
      P("Color", "ADBE Vector Stroke Color", PropertyValueType.COLOR, [1, 1, 1, 1]),
      P("Stroke Width", "ADBE Vector Stroke Width", PropertyValueType.OneD, 2),
      P("Opacity", "ADBE Vector Stroke Opacity", PropertyValueType.OneD, 100),
    ]),
};

class FakeMask extends Object {}

const TEXT_ANIM_PROPS: Record<string, [string, number, unknown]> = {
  "ADBE Text Position 3D": ["Position", PropertyValueType.ThreeD_SPATIAL, [0, 0, 0]],
  "ADBE Text Scale 3D": ["Scale", PropertyValueType.ThreeD, [100, 100, 100]],
  "ADBE Text Rotation": ["Rotation", PropertyValueType.OneD, 0],
  "ADBE Text Opacity": ["Opacity", PropertyValueType.OneD, 100],
  "ADBE Text Fill Color": ["Fill Color", PropertyValueType.COLOR, [1, 0, 0, 1]],
  "ADBE Text Tracking Amount": ["Tracking Amount", PropertyValueType.OneD, 0],
  "ADBE Text Blur": ["Blur", PropertyValueType.TwoD, [0, 0]],
};

const MORE_FACTORY: Record<string, (n: number) => FakeGroup | FakeProperty> = {
  "ADBE Mask Atom": (n) => {
    const g = new FakeGroup(`Mask ${n}`, "ADBE Mask Atom", [
      P("Mask Path", "ADBE Mask Shape", PropertyValueType.SHAPE, new Shape()),
      P("Mask Feather", "ADBE Mask Feather", PropertyValueType.TwoD, [0, 0]),
      P("Mask Opacity", "ADBE Mask Opacity", PropertyValueType.OneD, 100),
      P("Mask Expansion", "ADBE Mask Offset", PropertyValueType.OneD, 0),
    ]) as FakeGroup & { maskMode: number; inverted: boolean };
    g.maskMode = MaskMode.ADD;
    g.inverted = false;
    return g;
  },
  "ADBE Text Animator": (n) =>
    new FakeGroup(`Animator ${n}`, "ADBE Text Animator", [
      new FakeGroup("Selectors", "ADBE Text Selectors", [], true),
      new FakeGroup("Properties", "ADBE Text Animator Properties", [], true),
    ]),
  "ADBE Text Selector": (n) =>
    new FakeGroup(`Range Selector ${n}`, "ADBE Text Selector", [
      P("Start", "ADBE Text Percent Start", PropertyValueType.OneD, 0),
      P("End", "ADBE Text Percent End", PropertyValueType.OneD, 100),
      P("Offset", "ADBE Text Percent Offset", PropertyValueType.OneD, 0),
      new FakeGroup("Advanced", "ADBE Text Range Advanced", [
        P("Units", "ADBE Text Range Units", PropertyValueType.OneD, 1),
        P("Based On", "ADBE Text Range Type2", PropertyValueType.OneD, 1),
        P("Amount", "ADBE Text Selector Max Amount", PropertyValueType.OneD, 100),
        P("Shape", "ADBE Text Range Shape", PropertyValueType.OneD, 1),
        P("Ease High", "ADBE Text Levels Max Ease", PropertyValueType.OneD, 0),
        P("Ease Low", "ADBE Text Levels Min Ease", PropertyValueType.OneD, 0),
        P("Randomize Order", "ADBE Text Randomize Order", PropertyValueType.OneD, 0),
      ]),
    ]),
};
// The Fill effect (a colour control for templates).
MORE_FACTORY["ADBE Fill"] = () => new FakeGroup("Fill", "ADBE Fill", [P("Color", "ADBE Fill-0002", PropertyValueType.COLOR, [1, 0, 0, 1])]);
for (const [mn, [name, type, value]] of Object.entries(TEXT_ANIM_PROPS)) MORE_FACTORY[mn] = () => P(name, mn, type, value);
void FakeMask;

export class FakeGroup {
  propertyType: number;
  parentProperty: FakeGroup | null = null;
  stale = false;
  constructor(public name: string, public matchName: string, public props: Array<FakeProperty | FakeGroup>, indexed = false) {
    this.propertyType = indexed ? PropertyType.INDEXED_GROUP : PropertyType.NAMED_GROUP;
    for (const p of props) p.parentProperty = this;
  }
  get numProperties() {
    if (this.stale) throw invalid();
    return this.props.length;
  }
  property(sel: string | number) {
    if (this.stale) throw invalid();
    const found = typeof sel === "number" ? this.props[sel - 1] ?? null : this.props.find((p) => p.matchName === sel || p.name === sel) ?? null;
    // Fetching a child again is how a script gets a usable reference after the tree changed.
    if (found) found.stale = false;
    return found;
  }
  addProperty(matchName: string) {
    if (this.stale) throw invalid();
    const make = SHAPE_FACTORY[matchName] ?? MORE_FACTORY[matchName];
    if (!make || (this.propertyType !== PropertyType.INDEXED_GROUP && this.matchName !== "ADBE Effect Parade")) throw new Error(`Can't add ${matchName} to ${this.name}`);
    const made = make(this.props.filter((p) => p.matchName === matchName).length + 1);
    made.parentProperty = this;
    // Strict mode: AE invalidates the references a script holds to the group's other children (and theirs) when one is added.
    if (strictAddRefs) {
      for (const c of this.props) {
        c.stale = true;
        if (c instanceof FakeGroup) c.staleAll();
      }
    }
    this.props.push(made);
    return made;
  }
  detach(p: FakeProperty | FakeGroup) {
    this.props = this.props.filter((x) => x !== p);
    // Strict mode: AE invalidates the references a script holds into a group whose children changed.
    if (strictRefs) {
      p.stale = true;
      this.staleAll();
    }
  }
  private staleAll() {
    this.stale = true;
    for (const c of this.props) {
      c.stale = true;
      if (c instanceof FakeGroup) c.staleAll();
    }
  }
  remove() {
    if (this.stale) throw invalid();
    this.parentProperty?.detach(this);
  }
}

let nextId = 1000;

export class FakeLayer {
  id = nextId++;
  enabled = true;
  inPoint = 0;
  outPoint: number;
  startTime = 0;
  stretch = 100;
  threeDLayer = false;
  parent: FakeLayer | null = null;
  nullLayer = false;
  adjustmentLayer = false;
  guideLayer = false;
  hasVideo = true;
  hasAudio = false;
  audioEnabled = true;
  locked = false;
  /** Layer.selected: applyPreset acts on the selected layers. Kept in _sel, the field ext-view.test's prototype patch uses too. */
  get selected(): boolean {
    return (this as unknown as { _sel?: boolean })._sel === true;
  }
  set selected(v: boolean) {
    (this as unknown as { _sel?: boolean })._sel = v;
  }
  label = 0;
  source: unknown = null;
  lightType: number | undefined;
  trackMatteType = TrackMatteType.NO_TRACK_MATTE;
  trackMatteLayer: FakeLayer | null = null;
  rect = { left: 0, top: 0, width: 100, height: 100 };
  reflect: { name: string };
  group: FakeGroup;
  /** False simulates AE before 23: no setTrackMatte, the matte is the layer above. */
  setTrackMatte?: (matte: FakeLayer, type: number) => void;
  removeTrackMatte?: () => void;
  constructor(public comp: FakeComp, public name: string, kind = "AVLayer") {
    this.reflect = { name: kind };
    this.outPoint = comp.duration;
    const transform = new FakeGroup("Transform", "ADBE Transform Group", [
      new FakeProperty("Anchor Point", "ADBE Anchor Point", PropertyValueType.ThreeD_SPATIAL, [0, 0, 0], true),
      new FakeProperty("Position", "ADBE Position", PropertyValueType.ThreeD_SPATIAL, [comp.width / 2, comp.height / 2, 0], true),
      new FakeProperty("Scale", "ADBE Scale", PropertyValueType.ThreeD, [100, 100, 100]),
      new FakeProperty("Rotation", "ADBE Rotate Z", PropertyValueType.OneD, 0),
      new FakeProperty("Opacity", "ADBE Opacity", PropertyValueType.OneD, 100),
    ]);
    const props: Array<FakeProperty | FakeGroup> = [
      new FakeProperty("Marker", "ADBE Marker", PropertyValueType.MARKER, null),
      transform,
      new FakeGroup("Effects", "ADBE Effect Parade", []),
      new FakeGroup("Masks", "ADBE Mask Parade", [], true),
    ];
    if (kind === "ShapeLayer") props.push(new FakeGroup("Contents", "ADBE Root Vectors Group", [], true));
    if (kind === "TextLayer") {
      props.push(
        new FakeGroup("Text", "ADBE Text Properties", [
          new FakeProperty("Source Text", "ADBE Text Document", PropertyValueType.TEXT_DOCUMENT, new TextDocument(name)),
          new FakeGroup("Animators", "ADBE Text Animators", [], true),
        ])
      );
    }
    this.group = new FakeGroup(name, "ADBE AV Layer", props);
    const clockAll = (g: FakeGroup) => {
      for (const c of g.props) {
        if (c instanceof FakeGroup) clockAll(c);
        else c.clock = () => comp.time;
      }
    };
    clockAll(this.group);
    this.bindMattes();
  }
  /**
   * Layer.applyPreset: acts on the comp's selected layers, or on a new solid when none is selected,
   * as AE does. What it adds comes from `project.presets[file.fsName]` (see PresetDef).
   */
  applyPreset(file: FakeFile) {
    const def = this.comp.project.presets[file.fsName];
    if (!def) throw new Error("Unable to apply the preset");
    let targets = this.comp.stack.filter((l) => l.selected);
    if (!targets.length) {
      const solid = this.comp.layers.addSolid([0.5, 0.5, 0.5], "Pale Gray Solid 1", this.comp.width, this.comp.height, 1) as FakeLayer;
      targets = [solid];
    }
    for (const t of targets) addPresetEffect(t, def);
  }
  private bindMattes() {
    if (this.comp.modernMattes) {
      this.setTrackMatte = (matte, type) => {
        this.trackMatteLayer = matte;
        this.trackMatteType = type;
      };
      this.removeTrackMatte = () => {
        this.trackMatteLayer = null;
        this.trackMatteType = TrackMatteType.NO_TRACK_MATTE;
      };
    }
  }
  /**
   * Strict mode precompose: AE leaves the moved layer a new object in the inner comp and the old one invalid.
   * Returns the new layer; every read or write on this one throws "Object is invalid" from then on.
   */
  moveInto(inner: FakeComp): FakeLayer {
    const fresh = Object.create(FakeLayer.prototype) as FakeLayer;
    Object.assign(fresh, this);
    fresh.comp = inner;
    fresh.bindMattes();
    const keys = new Set<string>([...Object.keys(this), "index", "containingComp", "isTrackMatte", "numProperties", "property", "transform", "sourceRectAtTime", "moveBefore", "moveAfter", "moveToEnd", "remove"]);
    for (const k of keys) {
      Object.defineProperty(this, k, {
        configurable: true,
        get() {
          throw invalid();
        },
        set() {
          throw invalid();
        },
      });
    }
    return fresh;
  }
  get index() {
    return this.comp.stack.indexOf(this) + 1;
  }
  get containingComp() {
    return this.comp;
  }
  get isTrackMatte() {
    if (this.comp.modernMattes) return this.comp.stack.some((l) => l.trackMatteLayer === this);
    const below = this.comp.stack[this.index];
    return Boolean(below && below.trackMatteType !== TrackMatteType.NO_TRACK_MATTE);
  }
  get numProperties() {
    return this.group.numProperties;
  }
  property(sel: string | number) {
    if (sel === "ADBE Layer Overrides") return this.overrides();
    return this.group.property(sel);
  }
  private overrideGroup: FakeGroup | null = null;
  /** A precomp layer of a templated comp has one Essential Property per controller. */
  private overrides() {
    const src = this.source as FakeComp | null;
    if (!(src instanceof FakeComp) || !src.controllers.length) return null;
    // A controller that comes from a text property holds a TextDocument; the others are plain values.
    this.overrideGroup ??= new FakeGroup(
      "Essential Properties",
      "ADBE Layer Overrides",
      src.controllers.map((c) => (src.textControllers.has(c) ? P(c, c, PropertyValueType.TEXT_DOCUMENT, new TextDocument("")) : P(c, c, PropertyValueType.OneD, 0)))
    );
    return this.overrideGroup;
  }
  transform(name: string) {
    return (this.group.property("ADBE Transform Group") as FakeGroup).property(name) as FakeProperty;
  }
  /** A test can give the box a time: left / top / width / height at t (text that grows, a shape that animates). */
  rectAt?: (t: number) => { left: number; top: number; width: number; height: number };
  /** Honours its arguments: the time picks the box when a test set rectAt. */
  sourceRectAtTime(t = 0, _extents = false) {
    return this.rectAt ? { ...this.rectAt(t) } : { ...this.rect };
  }
  /** Splits Position into X and Y (ADBE Position_0 / _1); ADBE Position keeps reading as one value. */
  separatePosition() {
    const tr = this.group.property("ADBE Transform Group") as FakeGroup;
    const pos = tr.property("ADBE Position") as FakeProperty & { dimensionsSeparated?: boolean };
    pos.dimensionsSeparated = true;
    const v = pos.staticValue as number[];
    for (const [name, mn, val] of [["X Position", "ADBE Position_0", v[0]], ["Y Position", "ADBE Position_1", v[1]]] as Array<[string, string, number]>) {
      const q = new FakeProperty(name, mn, PropertyValueType.OneD, val);
      q.parentProperty = tr;
      tr.props.push(q);
    }
  }
  private move(to: number) {
    const s = this.comp.stack;
    s.splice(s.indexOf(this), 1);
    s.splice(to, 0, this);
  }
  moveBefore(other: FakeLayer) {
    this.move(this.comp.stack.indexOf(other) - (this.comp.stack.indexOf(this) < this.comp.stack.indexOf(other) ? 1 : 0));
  }
  moveAfter(other: FakeLayer) {
    this.move(this.comp.stack.indexOf(other) + (this.comp.stack.indexOf(this) < this.comp.stack.indexOf(other) ? 0 : 1));
  }
  moveToEnd() {
    this.move(this.comp.stack.length - 1);
  }
  moveToBeginning() {
    this.move(0);
  }
  /** Layer.copyToComp: a new layer on top of `dest` with this one's transform values and camera options. */
  copyToComp(dest: FakeComp) {
    const copy = new FakeLayer(dest, this.name, this.reflect.name);
    copy.source = this.source;
    copy.rect = { ...this.rect };
    copy.enabled = this.enabled;
    copy.threeDLayer = this.threeDLayer;
    (copy as any).autoOrient = (this as any).autoOrient;
    for (const n of ["Anchor Point", "Position", "Scale", "Rotation", "Opacity"]) {
      const from = this.transform(n);
      const to = copy.transform(n);
      to.staticValue = local(from.staticValue);
      to.keys = from.keys.map((k) => ({ ...k, value: local(k.value) }));
    }
    const cam = this.group.property("ADBE Camera Options Group") as FakeGroup | null;
    if (cam) {
      const made = new FakeGroup(cam.name, cam.matchName, cam.props.map((p) => {
        const q = p as FakeProperty;
        const made2 = new FakeProperty(q.name, q.matchName, q.propertyValueType, local(q.staticValue));
        made2.keys = q.keys.map((k) => ({ ...k, value: local(k.value) }));
        return made2;
      }));
      made.parentProperty = copy.group;
      copy.group.props.push(made);
    }
    dest.stack.unshift(copy);
  }
  remove() {
    this.comp.stack = this.comp.stack.filter((l) => l !== this);
  }
}

/** What a fake preset adds to a layer: one effect with these parameters, in order (index 1...). */
export interface PresetDef {
  match_name: string;
  /** The instance name AE gives it (default: name). */
  instance_name?: string;
  name?: string;
  /** Added to every parameter's property index, to simulate a listing that disagrees with the plan. */
  index_offset?: number;
  /** Add this many extra effects too. */
  extra_effects?: number;
  /** Put the effect at this 1-based position instead of last. */
  insert_at?: number;
  params: Array<{ name: string; match_name: string; type: number; value: unknown; spatial?: boolean; can_vary?: boolean }>;
}

function addPresetEffect(layer: FakeLayer, def: PresetDef) {
  const par = layer.group.property("ADBE Effect Parade") as FakeGroup;
  const make = (mn: string, name: string, params: PresetDef["params"], offset: number) => {
    const kids: Array<FakeProperty | FakeGroup> = params.map((q) => {
      const p = new FakeProperty(q.name, q.match_name, q.type, q.value, q.spatial === true);
      if (q.can_vary === false) p.canVaryOverTime = false;
      p.clock = () => layer.comp.time;
      return p;
    });
    kids.push(new FakeGroup("Compositing Options", "ADBE Effect Built In Params", []));
    const g = new FakeGroup(name, mn, kids);
    kids.forEach((k, i) => {
      if (k instanceof FakeProperty) Object.defineProperty(k, "propertyIndex", { configurable: true, get: () => i + 1 + offset });
    });
    Object.defineProperty(g, "propertyIndex", { configurable: true, get: () => par.props.indexOf(g) + 1 });
    // PropertyBase.moveTo, on this effect only: other tests rely on the plain fake having none.
    Object.assign(g, {
      moveTo(index: number) {
        if (index < 1 || index > par.props.length) throw new Error("moveTo: bad index");
        par.props = par.props.filter((x) => x !== g);
        par.props.splice(index - 1, 0, g);
      },
    });
    g.parentProperty = par;
    if (at !== undefined) par.props.splice(at - 1, 0, g);
    else par.props.push(g);
  };
  let at: number | undefined = def.insert_at;
  make(def.match_name, def.instance_name ?? def.name ?? "Custom", def.params, def.index_offset ?? 0);
  at = undefined;
  for (let i = 0; i < (def.extra_effects ?? 0); i++) make(`Extra/${i}`, `Extra ${i}`, [], 0);
}

export class FakeComp extends CompItem {
  id = nextId++;
  pixelAspect = 1;
  frameRate = 25;
  time = 0;
  workAreaStart = 0;
  workAreaDuration: number;
  displayStartTime = 0;
  stack: FakeLayer[] = [];
  parentFolder: FakeFolder | null = null;
  markerProperty = new FakeProperty("Marker", "ADBE Marker", PropertyValueType.MARKER, null);
  modernMattes = true;
  motionGraphicsTemplateName = "";
  controllers: string[] = [];
  /** Names in `controllers` that are text properties (their Essential Property holds a TextDocument). */
  textControllers = new Set<string>();
  layers: Record<string, (...a: any[]) => any>;
  /** A test's own usedIn, when it sets one (for comps it does not build layers into). */
  private usedInSet: FakeComp[] | null = null;
  /** The comps with a layer of this comp in them, as AE's CompItem.usedIn (or what the test set). */
  get usedIn(): FakeComp[] {
    return this.usedInSet ?? (this.project?.all ?? []).filter((c): c is FakeComp => c instanceof FakeComp && c.stack.some((l) => l.source === this));
  }
  set usedIn(v: FakeComp[]) {
    this.usedInSet = v;
  }
  constructor(public project: FakeProject, public name: string, public width = 640, public height = 360, public duration = 3) {
    super();
    this.workAreaDuration = duration;
    const add = (l: FakeLayer) => {
      this.stack.unshift(l);
      return l;
    };
    this.layers = {
      addSolid: (color: number[], name: string, w: number, h: number, _pa: number, dur?: number) => {
        const item = project.addFootage(name, w, h, Object.assign(new SolidSource(), { color: local(color) }));
        const l = new FakeLayer(this, name);
        l.source = item;
        l.rect = { left: 0, top: 0, width: w, height: h };
        if (dur !== undefined) l.outPoint = dur;
        return add(l);
      },
      addNull: (dur?: number) => {
        const l = new FakeLayer(this, "Null 1");
        l.nullLayer = true;
        if (dur !== undefined) l.outPoint = dur;
        return add(l);
      },
      addText: (text: string) => add(new FakeLayer(this, text || "Text", "TextLayer")),
      addBoxText: (size: number[], text: string) => {
        const l = new FakeLayer(this, text || "Text", "TextLayer");
        l.rect = { left: -size[0] / 2, top: -size[1] / 2, width: size[0], height: size[1] };
        return add(l);
      },
      addShape: () => add(new FakeLayer(this, "Shape Layer 1", "ShapeLayer")),
      addCamera: (name: string) => add(new FakeLayer(this, name, "CameraLayer")),
      addLight: (name: string) => {
        const l = new FakeLayer(this, name, "LightLayer");
        l.lightType = LightType.POINT;
        return add(l);
      },
      add: (item: any, dur?: number) => {
        // AE refuses a comp that would hold itself, directly or through other comps (opt in: older tests build loops on purpose).
        if (project.refuseCircularLayers && item instanceof FakeComp && item.holds(this)) throw new Error("Cannot add a composition to itself or to a composition that it contains (circular reference)");
        const l = new FakeLayer(this, item.name);
        l.source = item;
        l.rect = { left: 0, top: 0, width: item.width, height: item.height };
        if (dur !== undefined) l.outPoint = dur;
        return add(l);
      },
      precompose: (indexes: number[], name: string, moveAll: boolean) => {
        const moving = indexes.map((i) => this.stack[i - 1]);
        const first = this.stack[indexes[0] - 1];
        const inner = project.addComp(name, moveAll ? this.width : first.rect.width, moveAll ? this.height : first.rect.height, this.duration);
        inner.frameRate = this.frameRate;
        const at = Math.min(...indexes) - 1;
        this.stack = this.stack.filter((l) => !moving.includes(l));
        if (project.strictRefs) {
          const made = new Map<FakeLayer, FakeLayer>();
          for (const l of moving) {
            const fresh = l.moveInto(inner);
            made.set(l, fresh);
            inner.stack.push(fresh);
          }
          // The moved layers keep their parents and mattes among themselves, as new objects.
          for (const fresh of made.values()) {
            if (fresh.parent && made.has(fresh.parent)) fresh.parent = made.get(fresh.parent) as FakeLayer;
            if (fresh.trackMatteLayer && made.has(fresh.trackMatteLayer)) fresh.trackMatteLayer = made.get(fresh.trackMatteLayer) as FakeLayer;
          }
        } else {
          for (const l of moving) {
            l.comp = inner;
            inner.stack.push(l);
          }
        }
        const pl = new FakeLayer(this, name);
        pl.source = inner;
        pl.rect = { left: 0, top: 0, width: inner.width, height: inner.height };
        this.stack.splice(at, 0, pl);
        return inner;
      },
    };
  }
  get numLayers() {
    return this.stack.length;
  }
  /** Whether this comp is `other` or holds it through layer sources. */
  holds(other: FakeComp, seen = new Set<FakeComp>()): boolean {
    if (this === other) return true;
    if (seen.has(this)) return false;
    seen.add(this);
    return this.stack.some((l) => l.source instanceof FakeComp && l.source.holds(other, seen));
  }
  remove() {
    this.project.all = this.project.all.filter((x) => x !== this);
  }
  get frameDuration() {
    return 1 / this.frameRate;
  }
  get motionGraphicsTemplateControllerCount() {
    return this.controllers.length;
  }
  getMotionGraphicsTemplateControllerName(i: number) {
    return this.controllers[i - 1];
  }
  setMotionGraphicsControllerName(i: number, name: string) {
    this.controllers[i - 1] = name;
  }
  exported: Array<{ overwrite: boolean; path?: string }> = [];
  exportAsMotionGraphicsTemplate(overwrite: boolean, path?: string) {
    this.exported.push({ overwrite, path });
    if (path) fs.writeFileSync(path, "mogrt");
    return true;
  }
  layer(sel: number | string) {
    if (typeof sel === "number") return this.stack[sel - 1] ?? null;
    return this.stack.find((l) => l.name === sel) ?? null;
  }
}

export class FakeFolder extends FolderItem {
  id = nextId++;
  parentFolder: FakeFolder | null = null;
  constructor(public project: FakeProject, public name: string) {
    super();
  }
  get children() {
    return this.project.all.filter((it: any) => it.parentFolder === this);
  }
  get numItems() {
    return this.children.length;
  }
  item(i: number) {
    return this.children[i - 1];
  }
  remove() {
    this.project.all = this.project.all.filter((x) => x !== this);
  }
}

export class FakeFootage extends FootageItem {
  id = nextId++;
  parentFolder: FakeFolder | null = null;
  duration = 0;
  footageMissing = false;
  file: { fsName: string } | null = null;
  project: FakeProject | null = null;
  constructor(public name: string, public width: number, public height: number, public mainSource: any) {
    super();
  }
  get usedIn() {
    return (this.project?.all ?? []).filter((c): c is FakeComp => c instanceof FakeComp && c.stack.some((l) => l.source === this));
  }
  remove() {
    if (this.project) this.project.all = this.project.all.filter((x) => x !== this);
  }
  replace(f: FakeFile) {
    this.file = { fsName: f.fsName };
    this.footageMissing = false;
  }
  replaceWithSequence(f: FakeFile) {
    this.file = { fsName: f.fsName };
    this.mainSource = Object.assign(new FileSource(), { isStill: false });
  }
}

export class FakeProject {
  all: Array<FakeComp | FakeFolder | FakeFootage> = [];
  rootFolder: FakeFolder;
  file: { fsName: string } | null = null;
  dirty = false;
  /** LayerCollection.add throws for a circular comp reference, as AE does. Off by default. */
  refuseCircularLayers = false;
  /** Layers precomposed away and properties held across a sibling's removal throw "Object is invalid", as AE's do. Off by default. */
  strictRefs = false;
  /** addProperty invalidates the references held to the group's other children, as AE's does. Off by default. */
  strictAddRefs = false;
  renderQueue = makeRenderQueue();
  /** Presets Layer.applyPreset knows, by file path (also add the path to FakeFile.virtual). */
  presets: Record<string, PresetDef> = {};
  /** app.project.items: only addComp (name, w, h, pixel aspect, duration, frame rate). */
  items = {
    addComp: (name: string, w: number, h: number, _pa: number, dur: number, fps: number) => {
      // AE's own ranges: 4..30000 px, 1..99 fps, a duration above 0 and at most 3 hours.
      if (!(w >= 4 && w <= 30000 && h >= 4 && h <= 30000)) throw new Error(`Unable to call "addComp": width and height must be 4 to 30000 (got ${w} x ${h})`);
      if (!(fps >= 1 && fps <= 99)) throw new Error(`Unable to call "addComp": frame rate must be 1 to 99 (got ${fps})`);
      if (!(dur > 0 && dur <= 10800)) throw new Error(`Unable to call "addComp": duration must be above 0 and at most 10800 (got ${dur})`);
      const c = this.addComp(name, w, h, dur);
      c.frameRate = fps;
      return c;
    },
    addFolder: (name: string) => this.addFolder(name),
  };
  constructor() {
    this.rootFolder = new FakeFolder(this, "Root");
  }
  get numItems() {
    return this.all.length;
  }
  item(i: number) {
    return this.all[i - 1];
  }
  itemByID(id: number) {
    return this.all.find((it) => it.id === id) ?? null;
  }
  private place<T extends { parentFolder: FakeFolder | null }>(it: T, folder?: FakeFolder): T {
    it.parentFolder = folder ?? this.rootFolder;
    this.all.push(it as any);
    return it;
  }
  addComp(name: string, w = 640, h = 360, dur = 3, folder?: FakeFolder) {
    return this.place(new FakeComp(this, name, w, h, dur), folder);
  }
  /** Imports describe themselves from the file name: "<w>x<h>_<fps>fps_<frames>f[_audio].ext". */
  importFile(io: ImportOptions) {
    const name = io.file.fsName.split(/[\/]/).pop() as string;
    const m = /(\d+)x(\d+)_(\d+(?:\.\d+)?)fps_(\d+)f(_audio)?/.exec(name);
    const f = this.addFootage(name, m ? Number(m[1]) : 100, m ? Number(m[2]) : 100, Object.assign(new FileSource(), { isStill: false }));
    f.file = { fsName: io.file.fsName };
    Object.assign(f, { frameRate: m ? Number(m[3]) : 25, duration: m ? Number(m[4]) / Number(m[3]) : 1, hasVideo: true, hasAudio: Boolean(m?.[5]), imported_as_sequence: io.sequence });
    return f;
  }
  addFolder(name: string, folder?: FakeFolder) {
    return this.place(new FakeFolder(this, name), folder);
  }
  addFootage(name: string, w: number, h: number, source: unknown = new FileSource(), folder?: FakeFolder) {
    const f = this.place(new FakeFootage(name, w, h, source), folder);
    f.project = this;
    return f;
  }
}

export const RS_TEMPLATES = ["Best Settings", "Draft Settings", "Multi-Machine Settings"];
export const OM_TEMPLATES = ["Lossless", "AIFF 48kHz", "High Quality with Alpha"];

function makeRenderQueue() {
  const items: any[] = [];
  return {
    items: Object.assign(items, {
      add(comp: FakeComp) {
        // Like AE: applyTemplate throws on a name it doesn't have, after the item is already in the queue.
        const apply = (list: string[], target: { applied: string | null }) => (name: string) => {
          if (!list.includes(name)) throw new Error(`Unable to apply template "${name}"`);
          target.applied = name;
        };
        const om: any = { templates: OM_TEMPLATES, applied: null, file: null };
        om.applyTemplate = apply(OM_TEMPLATES, om);
        const item: any = {
          comp,
          templates: RS_TEMPLATES,
          applied: null,
          outputModule: () => om,
          remove: () => items.splice(items.indexOf(item), 1),
        };
        item.applyTemplate = apply(RS_TEMPLATES, item);
        items.push(item);
        return item;
      },
    }),
    get numItems() {
      return items.length;
    },
    item(i: number) {
      return items[i - 1];
    },
  };
}

const HOST_DIR = path.resolve(__dirname, "../../../panel/host");

/** Loads core.jsx and the given ext files into a fresh context over `project`. */
export function loadHost(project: FakeProject, extFiles: string[], extra: Record<string, unknown> = {}) {
  // `labels` (the name of each undo group) is not enumerable, so a test that compares the counters with toEqual still sees only them.
  const undo = { begun: 0, ended: 0 } as { begun: number; ended: number; labels: string[] };
  Object.defineProperty(undo, "labels", { value: [] as string[], enumerable: false });
  strictRefs = project.strictRefs;
  strictAddRefs = project.strictAddRefs;
  const G: Record<string, any> = {
    Array,
    CompItem,
    FolderItem,
    FootageItem,
    SolidSource,
    PlaceholderSource,
    TextDocument,
    MarkerValue,
    Shape,
    File: FakeFile,
    FileSource,
    KeyframeEase,
    PropertyType,
    PropertyValueType,
    KeyframeInterpolationType,
    TrackMatteType,
    LightType,
    MaskMode,
    ImportOptions,
    app: {
      project,
      version: "26.2.1",
      beginUndoGroup: (name?: string) => {
        undo.begun++;
        undo.labels.push(String(name));
      },
      endUndoGroup: () => undo.ended++,
      ...extra,
    },
  };
  G.$ = { global: G, os: "Windows 11" };
  vm.createContext(G);
  for (const f of ["core.jsx", ...extFiles.map((x) => `ext/${x}`)]) {
    vm.runInContext(fs.readFileSync(path.join(HOST_DIR, f), "utf8"), G, { filename: f });
  }
  return { A: G.__chromaAe, undo, G };
}

export const GUARD = { project_path: "<unsaved>" };
