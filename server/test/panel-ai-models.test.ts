import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const client = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "panel", "client");
const html = fs.readFileSync(path.join(client, "index.html"), "utf8");
const js = fs.readFileSync(path.join(client, "panel.js"), "utf8");
const menu = html.slice(html.indexOf('id="settings-menu"'), html.indexOf('id="settings-status"'));

describe("the panel's AI models section (SAM, CorridorKey, one folder line)", () => {
  it("has an AI models heading over the SAM row, the CorridorKey row and one folder line", () => {
    expect(menu).toMatch(/<button id="ai-toggle"[^>]*>AI models /);
    const ai = menu.indexOf('id="ai-section"');
    expect(ai).toBeGreaterThan(0);
    const sam = menu.indexOf('id="sam-section"');
    const ck = menu.indexOf('id="ck-section"');
    const folder = menu.indexOf('id="ai-folder"');
    expect(ai).toBeLessThan(sam);
    expect(sam).toBeLessThan(ck);
    expect(ck).toBeLessThan(folder);
    // SAM has no folder line of its own any more
    expect(menu).not.toContain('id="sam-folder"');
    const info = menu.match(/<button id="ai-info"[^>]*>/)?.[0] ?? "";
    expect(info).toContain('aria-describedby="info-tip"');
    expect(js).toContain('var ids = ["ai-info", "sam-info", "ck-info"];');
  });

  it("the CorridorKey row: state, an \"i\", an unticked licence box with each licence as a link, Install, Cancel and Remove", () => {
    for (const id of ["ck-toggle", "ck-state", "ck-info", "ck-body", "ck-detail", "ck-bar", "ck-error", "ck-offer", "ck-accept", "ck-licenses", "ck-size", "ck-install", "ck-cancel", "ck-remove"]) {
      expect(menu).toContain(`id="${id}"`);
    }
    expect(menu.match(/<button id="ck-info"[^>]*>/)?.[0]).toContain('aria-label="About CorridorKey"');
    expect(menu).toContain("I accept CorridorKey's licence and the model licences below");
    expect(menu.match(/<input id="ck-accept"[^>]*>/)?.[0]).not.toContain("checked");
    expect(menu).toMatch(/<button id="ck-install"[^>]*>Install<\/button>/);
    // each licence: its name as a link button, then its summary lines
    expect(js).toContain("link.textContent = lic.name;");
    expect(js).toContain("openLink(lic.url);");
    expect(js).toContain("sum.textContent = String(summary || \"\");");
    // Install stays disabled until the box is ticked
    expect(js).toContain('install.disabled = samBusy || !el("ck-accept").checked || !!c.blocked || moving || samRunning();');
    // Install posts the route with accept_license
    expect(js).toContain('postSam("/admin/corridorkey", { action: "install", accept_license: el("ck-accept").checked === true });');
    expect(js).toContain('postSam("/admin/corridorkey", { action: "cancel" });');
    expect(js).toContain('postSam("/admin/corridorkey", { action: "remove" });');
    expect(js).toContain('title: "Remove CorridorKey?"');
    expect(js).toContain("SAM and the Python runtime it shares stay.");
    expect(js).toContain("SAM is not installed, so the shared Python runtime goes too.");
    // what the "i" says
    expect(js).toMatch(/function ckInfoText\(\)[\s\S]*?Corridor Digital's AI keyer for green and blue screen[\s\S]*?nothing is uploaded/);
    expect(js).toMatch(/function ckInfoText\(\)[\s\S]*?It would use the /);
    expect(js).toMatch(/function ckInfoText\(\)[\s\S]*?Install downloads about/);
    expect(js).toMatch(/function ckInfoText\(\)[\s\S]*?Licences you accept/);
  });

  it("hides the CorridorKey row for a platform, GPU or fleet block, and shows other blocks as the row's error line", () => {
    expect(js).toContain('var CK_HIDDEN_CODES = ["unsupported_platform", "no_gpu", "gpu_too_old", "gpu_too_small", "fleet_instance"];');
    expect(js).toContain('el("ck-section").hidden = !shown;');
    // the reason goes into the heading's "i" instead
    expect(js).toMatch(/function aiInfoText\(\)[\s\S]*?CorridorKey is not offered here: " \+ why/);
    // install_running, folder_moving, disk_space, long_paths, root_not_empty: the row's own error line
    expect(js).toContain("if (!error && !running && !elsewhere && !has && c.blocked) error = c.blocked.message;");
    // the heading says what is installed
    expect(js).toMatch(/function aiSummary\(\)[\s\S]*?"CorridorKey"[\s\S]*?"not installed"/);
  });

  it("the folder line: Change, Move and Use the default, each to /admin/segfolder, Move asked first, progress and Cancel", () => {
    expect(menu).toMatch(/<button id="ai-folder-change"[^>]*>Change…<\/button>/);
    expect(menu).toMatch(/<button id="ai-folder-move"[^>]*>Move…<\/button>/);
    expect(menu).toMatch(/<button id="ai-folder-default"[^>]*>Use the default<\/button>/);
    expect(menu).toMatch(/<button id="ai-move-cancel"[^>]*>Cancel<\/button>/);
    expect(menu).toContain('id="ai-move-bar"');
    expect(js).toContain('postSam("/admin/segfolder", { action: "change", folder: picked });');
    expect(js).toContain('else postSam("/admin/segfolder", { action: "move", folder: request });');
    expect(js).toContain('postSam("/admin/segfolder", { action: "default" });');
    expect(js).toContain('postSam("/admin/segfolder", { action: "cancel" });');
    // Change while can_change, Move while can_move, the default hidden when it is already the folder
    expect(js).toContain('el("ai-folder-change").hidden = !(idle && v.can_change);');
    expect(js).toContain('el("ai-folder-move").hidden = !(idle && v.can_move);');
    expect(js).toContain("!v.folder_default");
    // Move opens the folder dialog, then asks before posting
    expect(js).toContain('pick.call(window.cep.fs, false, true, title, segView.folder);');
    expect(js).toMatch(/function askMove[\s\S]*?confirmInPanel\(\{[\s\S]*?title: "Move the AI models\?"[\s\S]*?action: "move"/);
    expect(js).toContain("into the folder you chose (or a chroma-ae-mcp-seg folder inside it if it already holds files)");
    expect(js).toContain('"Moves " + moveWhat()');
    // phases in words, and the three endings
    expect(js).toContain('"Copying " + (m.bytes_done / 1e9).toFixed(1) + " of " + aboutGb(m.bytes_total)');
    expect(js).toContain('"Rebuilding the Python environments"');
    expect(js).toContain('"Checking the new folder"');
    expect(js).toContain('"Removing the old folder"');
    expect(js).toContain('"Moved to " + m.to');
    expect(js).toContain('"Cancelled: nothing was moved."');
    expect(js).toContain("v.recovered");
    expect(js).toContain("v.hf_home_outside");
    // the folder buttons wait for an install; installs and removes wait for a move
    expect(js).toContain("var installing = samRunning() || ckRunning() || samBusyElsewhere() || ckBusyElsewhere();");
    expect(js).toContain("if (moveRunning()) {");
  });

  it("polls every second while an install or a move runs, and reads all four routes when the menu opens", () => {
    expect(js).toContain("samRunning() || samBusyElsewhere() || ckRunning() || ckBusyElsewhere() || moveRunning()");
    expect(js).toContain('requestService("GET", "/admin/corridorkey"');
    expect(js).toContain('requestService("GET", "/admin/segfolder"');
    expect(js).toContain("samLoading = 4;");
  });

  it("keeps the panel script ES5: no arrow functions, template strings, let or const in the new code", () => {
    const section = js.slice(js.indexOf("// ---------- SAM (gear menu)"), js.indexOf("// One AI is chosen at a time"));
    expect(section).not.toMatch(/=>/);
    expect(section).not.toMatch(/`/);
    expect(section).not.toMatch(/\b(let|const)\s/);
  });
});
