import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createPanelMcp } from "../src/panel-entry.js";

describe("createPanelMcp: the panel's Allow segmentation install switch", () => {
  it("reads and writes segment.allow_install in settings.json, and a hand edit shows the next time it is read", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-ae-panel-seg-"));
    try {
      const mcp = createPanelMcp({ dataDir, sessionTracking: false, evalScript: async () => ({ ok: true, result: {}, durationMs: 1 }) });
      const file = path.join(dataDir, "settings.json");
      expect(mcp.segmentSettings()).toEqual({ allow_install: false });
      expect(mcp.setAllowSegmentInstall(true)).toEqual({ allow_install: true });
      expect(JSON.parse(fs.readFileSync(file, "utf8")).segment.allow_install).toBe(true);
      expect(mcp.segmentSettings()).toEqual({ allow_install: true });
      // the person edits the file by hand while the panel runs
      const edited = JSON.parse(fs.readFileSync(file, "utf8"));
      edited.segment.allow_install = false;
      fs.writeFileSync(file, JSON.stringify(edited));
      const later = new Date(Date.now() + 5000);
      fs.utimesSync(file, later, later);
      expect(mcp.segmentSettings()).toEqual({ allow_install: false });
      mcp.stop();
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("the settings menu has the checkbox item, read when the menu opens and written through /admin/segment", () => {
    const client = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "panel", "client");
    const html = fs.readFileSync(path.join(client, "index.html"), "utf8");
    const item = html.match(/<button id="segment-install-btn"[^>]*>[^<]*<\/button>/)?.[0] ?? "";
    expect(item).toContain('role="menuitemcheckbox"');
    expect(item).toContain('aria-checked="false"');
    expect(item).toContain("Allow segmentation install");
    expect(item).toMatch(/title="[^"]*GB/);
    const js = fs.readFileSync(path.join(client, "panel.js"), "utf8");
    expect(js).toMatch(/function openSettings\(\)[^}]*refreshSegmentInstall\(\)/);
    expect(js).toContain('requestService("POST", "/admin/segment", { allow_install: want }');
  });

  it("the settings menu has one SAM section: Install, SAM 3 only with its licence ticked, and an \"i\" on what it is and its size", () => {
    const client = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "panel", "client");
    const html = fs.readFileSync(path.join(client, "index.html"), "utf8");
    const menu = html.slice(html.indexOf('id="settings-menu"'), html.indexOf('id="settings-status"'));
    expect(menu).toContain('id="sam-section"');
    expect(menu).not.toContain('id="sam2-section"');
    expect(menu).not.toContain('id="sam3-section"');
    expect(menu).toMatch(/<button id="sam-install"[^>]*>Install<\/button>/);
    // SAM 3's licence: a checkbox nobody ticked, inside the section
    expect(menu).toContain("I accept Meta's SAM License");
    expect(menu.match(/<input id="sam3-accept"[^>]*>/)?.[0]).not.toContain("checked");
    const info = menu.match(/<button id="sam-info"[^>]*>/)?.[0] ?? "";
    expect(info).toContain('aria-label="About SAM"');
    expect(info).toContain('aria-describedby="info-tip"');
    // the tooltip sits outside the menu, whose scroll box would clip it
    expect(menu).not.toContain('id="info-tip"');
    expect(html).toMatch(/<div id="info-tip" class="info-tip" role="tooltip" hidden><\/div>/);

    const js = fs.readFileSync(path.join(client, "panel.js"), "utf8");
    expect(js).toMatch(/function openSettings\(\)[^}]*refreshSam\(\)/);
    // Install: SAM 3 (with the runtime and SAM 2.1) only with the licence ticked, else SAM 2.1 and the runtime
    expect(js).toContain('if (!el("sam3-offer").hidden && accepted) postSam("/admin/sam3", { action: "download", accept_license: accepted });');
    expect(js).toContain('else postSam("/admin/sam2", { action: "install" });');
    // Add SAM 3 stays off until the licence is ticked
    expect(js).toContain("if (add3) install.disabled = samBusy || !accepted || !!s3.blocked;");
    // Remove all: SAM 3 first (the runtime's removal waits for it), then the rest
    expect(js).toContain('if (has3) postSam("/admin/sam3", { action: "remove" }, rest);');
    // what each is, and how big it is here
    expect(js).toMatch(/function samInfoText\(\)[\s\S]*?"Install downloads about " \+ aboutGb\(s2\.size\.download_bytes\)/);
    expect(js).toMatch(/function samInfoText\(\)[\s\S]*?"It adds " \+ aboutGb\(s3\.size\.sam3_bytes\)/);

    // where it goes: shown, and chosen with After Effects' folder dialog while nothing is installed there
    expect(menu).toMatch(/<button id="sam-folder-change"[^>]*>Change…<\/button>/);
    expect(js).toContain('pick.call(window.cep.fs, false, true, "Where to install SAM", sam2View.folder);');
    expect(js).toContain('postSam("/admin/sam2", { action: "folder", folder: String(r.data[0]) });');
    expect(js).toContain("var movable = s2.can_move && !running && !elsewhere && !samBusy && !!folderPicker();");
    const service = fs.readFileSync(path.join(client, "service.js"), "utf8");
    expect(service).toContain("answerSam2(mcpSam2.sam2.setFolder({ folder: wantedSam2.folder }));");
    expect(service).toContain('reqUrl === "/admin/sam2"');
    expect(service).toContain("answerSam2(mcpSam2.sam2.install());");
    expect(service).toContain('if (action === "download") answerSam3(mcpSam3.sam3.download({ accept_license: wantedSam3.accept_license }));');
  });
});
