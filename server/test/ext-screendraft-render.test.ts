/**
 * The screen draft must never reach a render: the host scan of a comp tree, what the render settings mean for it, the
 * preflight finding and the refusal / note the render tools get from draftRenderCheck.
 */
import { describe, expect, it } from "vitest";
import { PanelHost } from "../src/panel-host.js";
import { QuarantineStore } from "../src/quarantine.js";
import { SingleWriterQueue } from "../src/queue.js";
import type { ToolContext } from "../src/tools/common.js";
import { draftFindings, newScanState, normaliseOptions, AePreflightSchema } from "../src/tools/ext/preflight.js";
import { draftRenderCheck, draftRenderVerdict, guideLayersShow, type DraftScan } from "../src/tools/ext/screendraft-render.js";
import { FakeProject, GUARD, loadHost } from "./support/fake-ae.js";

const CORNERS = [[160, 90], [320, 90], [320, 180], [160, 180]];

function projectWithDraftInPrecomp(guide: string | null) {
  const project = new FakeProject();
  const inner = project.addComp("Inner", 480, 270, 4);
  const outer = project.addComp("Delivery", 480, 270, 4);
  outer.layers.add(inner);
  const host = loadHost(project, ["layers.jsx", "compspace.jsx", "screendraft.jsx"]);
  host.G.GetSettingsFormat = { STRING: 1 };
  host.G.RQItemStatus = { QUEUED: 3015 };
  host.A.screendraftCreate({ comp_id: inner.id, corners: CORNERS, time: 0, expect: GUARD });
  const item = project.renderQueue.items.add(outer);
  item.status = 3015; // QUEUED
  item.getSettings = () => (guide === null ? {} : { "Guide Layers": guide });
  return { project, inner, outer, host };
}

describe("screendraftScan (host)", () => {
  it("finds the draft in a comp nested in the rendered one, with the queue item's Guide Layers setting", () => {
    const { host, inner, outer } = projectWithDraftInPrecomp("Current Settings");
    const r = JSON.parse(JSON.stringify(host.A.screendraftScan({ comp_ids: [outer.id], queue: false })));
    expect(r.hits).toHaveLength(1);
    expect(r.hits[0]).toMatchObject({ comp_id: inner.id, comp_name: "Inner", root_comp_id: outer.id });
    expect(r.hits[0].layers).toHaveLength(5);
    expect(r.queue).toEqual([{ index: 1, comp_id: outer.id, guide_layers: "Current Settings" }]);
  });

  it("with queue true it starts from the queued items' comps; a comp without a draft has no hits", () => {
    const { host, inner } = projectWithDraftInPrecomp("All Off");
    const q = JSON.parse(JSON.stringify(host.A.screendraftScan({ queue: true })));
    expect(q.hits).toHaveLength(1);
    expect(q.roots).toBe(1);
    host.A.screendraftRemove({ comp_id: inner.id, expect: GUARD });
    expect(JSON.parse(JSON.stringify(host.A.screendraftScan({ queue: true }))).hits).toEqual([]);
  });
});

describe("what the render settings mean", () => {
  it("All Off leaves guide layers out; anything else read lets them in; unknown is unknown", () => {
    expect(guideLayersShow("All Off")).toBe(false);
    expect(guideLayersShow("Current Settings")).toBe(true);
    expect(guideLayersShow(null)).toBeNull();
    expect(guideLayersShow(undefined)).toBeNull();
  });

  const scan = (guide: string | null): DraftScan => ({
    hits: [{ comp_id: 5, comp_name: "Inner", root_comp_id: 7, layers: [{ id: 1, name: "Screen draft outline" }] }],
    queue: [{ index: 1, comp_id: 7, guide_layers: guide }],
    roots: 1,
    comps_scanned: 2,
  });

  it("refuses when the settings render guide layers, naming the comp, the layers and the fix", () => {
    const v = draftRenderVerdict(scan("Current Settings"));
    expect(v.refuse).toMatch(/Comp "Inner" \(nested in the rendered comp 7\) holds a screen draft \("Screen draft outline"\)/);
    expect(v.refuse).toMatch(/ae_screen_draft remove \(comp_id 5\)/);
    expect(v.refuse).toMatch(/Nothing was started/);
  });

  it("notes it, and says guide layers are left out, only when the queue items that render it are All Off", () => {
    const v = draftRenderVerdict(scan("All Off"));
    expect(v.refuse).toBeNull();
    expect(v.note).toMatch(/still in comp "Inner"/);
    expect(v.note).toMatch(/The render settings leave guide layers out, so it does not show/);
    expect(draftRenderVerdict(null)).toMatchObject({ refuse: null, note: null });
  });

  it("says the setting could not be read when it is null, and does not claim guide layers are left out", () => {
    const v = draftRenderVerdict(scan(null));
    expect(v.refuse).toBeNull();
    expect(v.note).toMatch(/Guide Layers setting of the render queue item could not be read/);
    expect(v.note).toMatch(/ae_screen_draft remove \(comp_id 5\)/);
    expect(v.note).toMatch(/Guide Layers is All Off/);
    expect(v.note).not.toMatch(/leave guide layers out/);
  });

  it("says the setting is not known when no queue item renders the comp (aerender by name, a batch spec), naming spec templates", () => {
    const noItem: DraftScan = { ...scan("All Off"), queue: [] };
    const v = draftRenderVerdict(noItem);
    expect(v.refuse).toBeNull();
    expect(v.note).toMatch(/No render queue item renders this comp, so the Guide Layers setting that will be used could not be read here/);
    expect(v.note).toMatch(/depends on the render settings template/);
    expect(v.note).toMatch(/Guide Layers is All Off/);
    expect(v.note).not.toMatch(/leave guide layers out/);
    expect(draftRenderVerdict(noItem, { templates: ["Guides On"] }).note).toMatch(/render settings template "Guides On"/);
  });
});

describe("the preflight finding", () => {
  const stateWith = (guide: string | null) => {
    const s = newScanState(normaliseOptions(AePreflightSchema.parse({})));
    s.drafts = { hits: [{ comp_id: 5, comp_name: "Inner", root_comp_id: 7, layers: [{ id: 1, name: "Screen draft UL" }, { id: 2, name: "Screen draft outline" }] }], queue: [{ index: 1, comp_id: 7, guide_layers: guide }], roots: 1, comps_scanned: 2 };
    return s;
  };

  it("is a blocker when the render settings can include guide layers, a warning otherwise", () => {
    const blocker = draftFindings(stateWith("Current Settings"));
    expect(blocker).toHaveLength(1);
    expect(blocker[0]).toMatchObject({ severity: "blocker", code: "screen_draft_left", where: { comp_id: 5, comp: "Inner" }, fix: { tool: "ae_screen_draft", args: { action: "remove", comp_id: 5 } } });
    expect(blocker[0].message).toMatch(/"Screen draft UL", "Screen draft outline"/);
    expect(blocker[0].message).toMatch(/would show in the output/);
    expect(draftFindings(stateWith("All Off"))[0].severity).toBe("warning");
  });

  it("is nothing when there is no draft", () => {
    const s = stateWith("All Off");
    s.drafts = { hits: [], queue: [], roots: 1, comps_scanned: 1 };
    expect(draftFindings(s)).toEqual([]);
    s.drafts = null;
    expect(draftFindings(s)).toEqual([]);
  });
});

describe("draftRenderCheck", () => {
  const ctxWith = (answer: unknown): ToolContext => {
    const queue = new SingleWriterQueue();
    const quarantine = new QuarantineStore(`${process.env.TEMP ?? "/tmp"}/chroma-draft-q-${Math.random()}.json`);
    const bridge = new PanelHost({
      evalScript: async (script: string) => {
        if (!script.includes("screendraftScan")) throw new Error(`Unexpected script: ${script}`);
        if (answer instanceof Error) throw answer;
        return { ok: true, result: answer, durationMs: 1 };
      },
      queue,
      quarantine,
    });
    return { bridge, queue, quarantine };
  };

  it("returns the refusal for a draft under settings that render guide layers", async () => {
    const answer: DraftScan = { hits: [{ comp_id: 5, comp_name: "Inner", root_comp_id: 7, layers: [{ id: 1, name: "Screen draft outline" }] }], queue: [{ index: 1, comp_id: 7, guide_layers: "Current Settings" }], roots: 1, comps_scanned: 2 };
    const v = await draftRenderCheck(ctxWith(answer), "ae_render_queue_render", { queue: true });
    expect(v.refuse).toMatch(/ae_screen_draft remove/);
  });

  it("never throws: a read that fails is no verdict", async () => {
    const v = await draftRenderCheck(ctxWith(new Error("AE is busy")), "ae_render_queue_render", { queue: true });
    expect(v).toMatchObject({ refuse: null, note: null });
  });
});
