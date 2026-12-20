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

  it("the settings menu has the SAM 3 section: licence, an unticked checkbox, and Download off until it is ticked", () => {
    const client = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "panel", "client");
    const html = fs.readFileSync(path.join(client, "index.html"), "utf8");
    expect(html).toContain('id="sam3-section"');
    expect(html).toContain("I accept Meta's SAM License");
    expect(html.match(/<input id="sam3-accept"[^>]*>/)?.[0]).not.toContain("checked");
    expect(html.match(/<button id="sam3-download"[^>]*>/)?.[0]).toContain("disabled");
    const js = fs.readFileSync(path.join(client, "panel.js"), "utf8");
    expect(js).toContain('download.disabled = sam3Busy || !!v.blocked || !el("sam3-accept").checked;');
    expect(js).toContain('postSam3({ action: "download", accept_license: el("sam3-accept").checked === true });');
  });

  it("the settings menu has a SAM 2.1 section with Install, and an \"i\" beside SAM 2.1 and SAM 3 that says what each is and its size", () => {
    const client = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "panel", "client");
    const html = fs.readFileSync(path.join(client, "index.html"), "utf8");
    const menu = html.slice(html.indexOf('id="settings-menu"'), html.indexOf('id="settings-status"'));
    expect(menu).toContain('id="sam2-section"');
    expect(menu.indexOf('id="sam2-section"')).toBeLessThan(menu.indexOf('id="sam3-section"'));
    expect(menu).toMatch(/<button id="sam2-install"[^>]*>Install<\/button>/);
    for (const [id, name] of [["sam2-info", "SAM 2.1"], ["sam3-info", "SAM 3"]]) {
      const btn = menu.match(new RegExp(`<button id="${id}"[^>]*>`))?.[0] ?? "";
      expect(btn).toContain(`aria-label="About ${name}"`);
      expect(btn).toContain('aria-describedby="info-tip"');
    }
    // the tooltip sits outside the menu, whose scroll box would clip it
    expect(menu).not.toContain('id="info-tip"');
    expect(html).toMatch(/<div id="info-tip" class="info-tip" role="tooltip" hidden><\/div>/);
    const js = fs.readFileSync(path.join(client, "panel.js"), "utf8");
    expect(js).toContain('postSam2({ action: "install" });');
    expect(js).toMatch(/function openSettings\(\)[^}]*refreshSam2\(\)/);
    // what each is, and how big it is here
    expect(js).toMatch(/function sam2InfoText\(v\)[\s\S]*?Install downloads about " \+ aboutGb\(v\.size\.download_bytes\)/);
    expect(js).toMatch(/function sam3InfoText\(v\)[\s\S]*?"Download: " \+ aboutGb\(v\.size\.sam3_bytes\)/);
    const service = fs.readFileSync(path.join(client, "service.js"), "utf8");
    expect(service).toContain('reqUrl === "/admin/sam2"');
    expect(service).toContain("answerSam2(mcpSam2.sam2.install());");
  });
});
