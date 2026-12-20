import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const register = require("../../panel/tools/register.cjs");

const tmpDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** A fake machine: its own home, a node binary on PATH, the relay, and a recording exec. */
function fakeEnv(platform: string = process.platform) {
  const home = tempDir("chroma-reg-home-");
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  const nodeName = platform === "win32" ? "node.exe" : "node";
  fs.writeFileSync(path.join(bin, nodeName), "");
  const relayPath = path.join(home, "ext", "tools", "stdio-relay.cjs");
  fs.mkdirSync(path.dirname(relayPath), { recursive: true });
  fs.writeFileSync(relayPath, "");
  const execs: Array<{ file: string; args: string[] }> = [];
  const env = {
    platform,
    home,
    appData: path.join(home, "AppData", "Roaming"),
    pathEnv: bin,
    dirs: { node: [], claude: [] },
    relayPath,
    exec: async (file: string, args: string[]) => {
      execs.push({ file, args });
      return { status: 0, stdout: "ok", stderr: "" };
    },
  };
  return { env, execs, node: path.join(bin, nodeName), relayPath };
}

/** Where register.cjs keeps Claude Desktop's config on the fake machine's platform. */
function desktopFile(env: { platform: string; home: string; appData: string }): string {
  if (env.platform === "win32") return path.join(env.appData, "Claude", "claude_desktop_config.json");
  if (env.platform === "darwin") return path.join(env.home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  return path.join(env.home, ".config", "Claude", "claude_desktop_config.json");
}

describe("register.cjs config editing", () => {
  it("adds, replaces and removes the chroma-ae table in Codex's TOML, leaving the rest alone", () => {
    const table = register.codexTable("C:\\Program Files\\nodejs\\node.exe", "C:\\ext\\tools\\stdio-relay.cjs");
    expect(table).toEqual([
      "[mcp_servers.chroma-ae]",
      "command = 'C:\\Program Files\\nodejs\\node.exe'",
      "args = ['C:\\ext\\tools\\stdio-relay.cjs']",
    ]);
    const original = 'model = "o3"\n\n[mcp_servers.other]\ncommand = "x"\n';
    const added = register.upsertTomlTable(original, table);
    expect(added).toBe(original + "\n" + table.join("\n") + "\n");
    const withSub = added.replace(/\n$/, "") + "\n\n[mcp_servers.chroma-ae.env]\nA = '1'\n\n[profiles.x]\nmodel = 'y'\n";
    const replaced = register.upsertTomlTable(withSub, ["[mcp_servers.chroma-ae]", "command = 'n'"]);
    expect(replaced).toContain("[mcp_servers.other]");
    expect(replaced).toContain("[profiles.x]");
    expect(replaced).not.toContain("A = '1'");
    expect(replaced.match(/chroma-ae/g)).toHaveLength(1);
    const removed = register.upsertTomlTable(replaced, null);
    expect(removed).not.toContain("chroma-ae");
    expect(removed).toContain("[mcp_servers.other]");
    expect(register.tomlString("it's")).toBe('"it\'s"');
  });

  it("registers Claude Desktop, Cursor and Codex with the relay, backing up, and removes them again", async () => {
    const { env, node, relayPath } = fakeEnv();
    const desktop = desktopFile(env);
    fs.mkdirSync(path.dirname(desktop), { recursive: true });
    fs.writeFileSync(desktop, JSON.stringify({ mcpServers: { blender: { command: "uvx" } }, theme: "dark" }));

    expect(register.status(env).every((c: any) => !c.registered)).toBe(true);
    for (const id of ["claude-desktop", "cursor", "codex"]) await register.setRegistered(id, true, {}, env);

    const d = JSON.parse(fs.readFileSync(desktop, "utf8"));
    // Only Claude Desktop's entry asks the relay for the core toolset.
    expect(d.mcpServers["chroma-ae"]).toEqual({ command: node, args: [relayPath], env: { CHROMA_AE_MCP_TOOLSET: "core" } });
    expect(d.mcpServers.blender).toEqual({ command: "uvx" });
    expect(d.theme).toBe("dark");
    expect(fs.existsSync(desktop + ".chroma-bak")).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(env.home, ".cursor", "mcp.json"), "utf8")).mcpServers["chroma-ae"].args).toEqual([relayPath]);
    expect(fs.readFileSync(path.join(env.home, ".codex", "config.toml"), "utf8")).toContain("[mcp_servers.chroma-ae]");

    const st = Object.fromEntries(register.status(env).map((c: any) => [c.id, c.registered]));
    expect(st).toEqual({ "claude-code": false, "claude-desktop": true, cursor: true, codex: true });

    for (const id of ["claude-desktop", "cursor", "codex"]) await register.setRegistered(id, false, {}, env);
    expect(register.status(env).every((c: any) => !c.registered)).toBe(true);
    expect(JSON.parse(fs.readFileSync(desktop, "utf8")).mcpServers.blender).toBeDefined();
  });

  it("writes CHROMA_AE_MCP_TOOLSET=core into the Claude Desktop entry only", async () => {
    const { env, execs, node, relayPath } = fakeEnv();
    fs.writeFileSync(path.join(env.pathEnv, process.platform === "win32" ? "claude.exe" : "claude"), "");
    for (const id of ["claude-desktop", "cursor", "codex", "claude-code"]) await register.setRegistered(id, true, { port: 7790, token: "t" }, env);

    const desktop = JSON.parse(fs.readFileSync(desktopFile(env), "utf8"));
    expect(desktop.mcpServers["chroma-ae"].env).toEqual({ CHROMA_AE_MCP_TOOLSET: "core" });
    const cursor = JSON.parse(fs.readFileSync(path.join(env.home, ".cursor", "mcp.json"), "utf8"));
    expect(cursor.mcpServers["chroma-ae"]).toEqual({ command: node, args: [relayPath] });
    expect(fs.readFileSync(path.join(env.home, ".codex", "config.toml"), "utf8")).not.toContain("TOOLSET");
    // Claude Code goes through the relay with no toolset: it gets core there as it did over HTTP.
    expect(execs.map((e) => e.args.join(" ")).join(" | ")).not.toContain("TOOLSET");
    expect(register.setupText("claude-code", { port: 7790, token: "t" }, env).text).not.toContain("TOOLSET");
    expect(register.setupText("cursor", {}, env).text).not.toContain("TOOLSET");
    expect(register.setupText("codex", {}, env).text).not.toContain("TOOLSET");
    expect(register.setupText("claude-desktop", {}, env).text).toContain("CHROMA_AE_MCP_TOOLSET");
  });

  it("keeps the user's own env and toolset choice when Claude Desktop is registered again", async () => {
    const { env, node, relayPath } = fakeEnv();
    const file = desktopFile(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { "chroma-ae": { command: "old", args: ["x"], env: { CHROMA_AE_MCP_PORT: "7791", CHROMA_AE_MCP_TOOLSET: "full" } } } }));
    await register.setRegistered("claude-desktop", true, {}, env);
    let entry = JSON.parse(fs.readFileSync(file, "utf8")).mcpServers["chroma-ae"];
    expect(entry).toEqual({ command: node, args: [relayPath], env: { CHROMA_AE_MCP_PORT: "7791", CHROMA_AE_MCP_TOOLSET: "full" } });

    // An entry with no toolset (never set, or removed on purpose: the two cannot be told apart) is NOT given core
    // again by a plain re-registration. Its other env and keys are kept.
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { "chroma-ae": { command: "old", disabled: false, env: { CHROMA_AE_MCP_PORT: "7791" } } } }));
    const message = await register.setRegistered("claude-desktop", true, {}, env);
    entry = JSON.parse(fs.readFileSync(file, "utf8")).mcpServers["chroma-ae"];
    expect(entry).toEqual({ command: node, args: [relayPath], disabled: false, env: { CHROMA_AE_MCP_PORT: "7791" } });
    // The message describes the env that was written, not what was intended.
    // No variable: Claude Desktop gets core by default through the relay, and the message says so.
    expect(message).toContain("core toolset by default");
    expect(message).toContain("CHROMA_AE_MCP_TOOLSET=full");
    expect(message).not.toContain("lists all tools");
    expect(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers["chroma-ae"].env).not.toHaveProperty("CHROMA_AE_MCP_TOOLSET");

    // No env at all: still no env key and no core.
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { "chroma-ae": { command: "old" } } }));
    await register.setRegistered("claude-desktop", true, {}, env);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers["chroma-ae"]).toEqual({ command: node, args: [relayPath] });
  });

  it("the panel's explicit Claude Desktop action adds core to an existing entry, keeping its other keys, with a backup", async () => {
    const { env, node, relayPath } = fakeEnv();
    const file = desktopFile(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const original = { theme: "dark", mcpServers: { blender: { command: "uvx" }, "chroma-ae": { command: "old", disabled: false, env: { CHROMA_AE_MCP_PORT: "7791" } } } };
    fs.writeFileSync(file, JSON.stringify(original));

    let st = register.status(env).find((c: any) => c.id === "claude-desktop");
    expect(st).toMatchObject({ registered: true, toolset: "unset" });
    expect(register.desktopState(env)).toEqual({ registered: true, toolset: "unset" });

    const message = await register.setRegistered("claude-desktop", true, { toolset: "core" }, env);
    const written = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(written.mcpServers["chroma-ae"]).toEqual({
      command: node,
      args: [relayPath],
      disabled: false,
      env: { CHROMA_AE_MCP_PORT: "7791", CHROMA_AE_MCP_TOOLSET: "core" },
    });
    expect(written.mcpServers.blender).toEqual({ command: "uvx" });
    expect(written.theme).toBe("dark");
    expect(JSON.parse(fs.readFileSync(file + ".chroma-bak", "utf8"))).toEqual(original);
    expect(message).toContain("core toolset");
    expect(message).toMatch(/Quit Claude Desktop .* reopen/);
    st = register.status(env).find((c: any) => c.id === "claude-desktop");
    expect(st).toMatchObject({ registered: true, toolset: "core" });

    // A value the user set is never overwritten, even by the explicit action.
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { "chroma-ae": { command: "old", env: { CHROMA_AE_MCP_TOOLSET: "full" } } } }));
    const keep = await register.setRegistered("claude-desktop", true, { toolset: "core" }, env);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers["chroma-ae"].env).toEqual({ CHROMA_AE_MCP_TOOLSET: "full" });
    expect(keep).toContain("CHROMA_AE_MCP_TOOLSET=full kept");
    expect(register.desktopState(env)).toEqual({ registered: true, toolset: "full" });
  });

  it("adds a new Claude Desktop entry with core, and reports no registration before that", async () => {
    const { env } = fakeEnv();
    expect(register.desktopState(env)).toEqual({ registered: false, toolset: "unset" });
    const message = await register.setRegistered("claude-desktop", true, { toolset: "core" }, env);
    expect(message).toMatch(/^Added to Claude Desktop with the core toolset/);
    expect(register.desktopState(env)).toEqual({ registered: true, toolset: "core" });
    expect(register.status(env).filter((c: any) => c.id !== "claude-desktop").every((c: any) => c.toolset === undefined)).toBe(true);
  });

  it("is wired into the panel: a Claude Desktop button that calls the explicit action", () => {
    const panelDir = path.resolve(__dirname, "../../panel/client");
    const js = fs.readFileSync(path.join(panelDir, "panel.js"), "utf8");
    const html = fs.readFileSync(path.join(panelDir, "index.html"), "utf8");
    expect(html).toContain('id="write-desktop-btn"');
    expect(js).toMatch(/setRegistered\("claude-desktop", true, \{ toolset: "core" \}\)/);
    // An existing entry without the variable still gets the pin button (the client name the relay relies on is unconfirmed).
    expect(js).toContain('entry.toolset === "unset"');
    expect(js).toContain("Use the core toolset in Claude Desktop");
    expect(js).toContain("should get the core toolset");
    expect(js).toContain("pins core in the config");
    expect(js).toContain("CHROMA_AE_MCP_TOOLSET=full");
    expect(js).toMatch(/restart Claude Desktop/i);
    // Node 17.7.2 in the panel: no optional chaining, let/const or arrows in the new code.
    expect(js.slice(js.indexOf("function bindDesktopAction"), js.indexOf("function bindDesktopAction") + 900)).not.toMatch(/=>|\blet\b|\bconst\b|\?\./);
  });

  it("registers Claude Code through its CLI with the relay and no token, replacing an old entry", async () => {
    const { env, execs, node, relayPath } = fakeEnv();
    fs.writeFileSync(path.join(env.pathEnv, process.platform === "win32" ? "claude.exe" : "claude"), "");
    const token = "c".repeat(64);
    const message = await register.setRegistered("claude-code", true, { port: 7790, token }, env);
    expect(execs.map((e) => e.args.slice(0, 2).join(" "))).toEqual(["mcp remove", "mcp add"]);
    expect(execs[1].args).toEqual(["mcp", "add", "--scope", "user", "chroma-ae", "--", node, relayPath]);
    expect(execs.map((e) => e.args.join(" ")).join(" | ")).not.toContain(token);
    expect(message).toContain("through the relay");
  });

  it("without Node, registers Claude Code the direct way (http with the token) and says it reaches only the main port", async () => {
    const { env, execs } = fakeEnv();
    fs.writeFileSync(path.join(env.pathEnv, process.platform === "win32" ? "claude.exe" : "claude"), "");
    const noNode = { ...env, pathEnv: env.pathEnv, dirs: { node: [], claude: [] } };
    fs.rmSync(path.join(env.pathEnv, process.platform === "win32" ? "node.exe" : "node"));
    const token = "c".repeat(64);
    const message = await register.setRegistered("claude-code", true, { port: 7790, token }, noNode);
    expect(execs[1].args).toEqual(["mcp", "add", "--scope", "user", "--transport", "http", "chroma-ae", "http://127.0.0.1:7790/mcp", "--header", `Authorization: Bearer ${token}`]);
    expect(message).toContain("Claude Code is connected directly and reaches only the After Effects on the main port.");
  });

  it("with { direct: true } keeps the http form even when Node is found (a new token for a direct entry)", async () => {
    const { env, execs } = fakeEnv();
    fs.writeFileSync(path.join(env.pathEnv, process.platform === "win32" ? "claude.exe" : "claude"), "");
    const token = "e".repeat(64);
    await register.setRegistered("claude-code", true, { port: 7791, token, direct: true }, env);
    expect(execs[1].args).toEqual(["mcp", "add", "--scope", "user", "--transport", "http", "chroma-ae", "http://127.0.0.1:7791/mcp", "--header", `Authorization: Bearer ${token}`]);
  });

  it("explains a missing Node or Claude Code CLI, and never leaks the token in errors", async () => {
    const { env } = fakeEnv();
    const noNode = { ...env, pathEnv: "", home: tempDir("chroma-reg-empty-") };
    await expect(register.setRegistered("cursor", true, {}, noNode)).rejects.toThrow(/Node\.js was not found/);
    await expect(register.setRegistered("claude-code", true, { port: 7790, token: "x" }, noNode)).rejects.toThrow(/CLI was not found/);
    const token = "d".repeat(64);
    const failing = { ...env, exec: async () => ({ status: 1, stdout: `bad header Bearer ${token} and again ${token}`, stderr: "" }) };
    fs.writeFileSync(path.join(env.pathEnv, process.platform === "win32" ? "claude.exe" : "claude"), "");
    let msg = "";
    try {
      await register.setRegistered("claude-code", true, { port: 7790, token, direct: true }, failing);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/claude mcp add failed/);
    expect(msg).not.toContain(token);
  });

  it("restores the old Claude Code http entry when the new add fails", async () => {
    const { env } = fakeEnv();
    fs.writeFileSync(path.join(env.pathEnv, process.platform === "win32" ? "claude.exe" : "claude"), "");
    const oldToken = "a".repeat(64);
    const claudeJsonPath = path.join(env.home, ".claude.json");
    const oldEntry = { type: "http", url: "http://127.0.0.1:7790/mcp", headers: { Authorization: `Bearer ${oldToken}` } };
    fs.writeFileSync(claudeJsonPath, JSON.stringify({ mcpServers: { "chroma-ae": oldEntry } }));
    const calls: string[][] = [];
    const flaky = {
      ...env,
      exec: async (_f: string, args: string[]) => {
        calls.push(args);
        // like the real CLI, the remove takes the entry out of the file
        if (args[1] === "remove") fs.writeFileSync(claudeJsonPath, JSON.stringify({ mcpServers: {} }));
        if (args[1] === "add") return { status: 1, stdout: "", stderr: "boom" };
        return { status: 0, stdout: "", stderr: "" };
      },
    };
    await expect(register.setRegistered("claude-code", true, { port: 7790, token: "b".repeat(64) }, flaky)).rejects.toThrow(/old registration was restored/);
    // Restore now writes the raw old entry straight back into ~/.claude.json
    // (through the same backup-first, atomic-rename path the other three
    // hosts use) instead of reconstructing a second `claude mcp add` call,
    // so there is no third exec call to check -- only "mcp remove" then the
    // failing "mcp add".
    expect(calls.map((c) => c.slice(0, 2).join(" "))).toEqual(["mcp remove", "mcp add"]);
    const restored = JSON.parse(fs.readFileSync(claudeJsonPath, "utf8"));
    expect(restored.mcpServers["chroma-ae"]).toEqual(oldEntry);
    expect(fs.existsSync(claudeJsonPath + ".chroma-bak")).toBe(true);
  });

  it("restores a non-http old Claude Code entry too (register.cjs's own stdio pattern, applied by hand)", async () => {
    const { env, relayPath, node } = fakeEnv();
    fs.writeFileSync(path.join(env.pathEnv, process.platform === "win32" ? "claude.exe" : "claude"), "");
    const claudeJsonPath = path.join(env.home, ".claude.json");
    // The shape the restore logic used to only handle for `http`: a `stdio`
    // entry, e.g. one a user set up by hand with `claude mcp add -- node
    // stdio-relay.cjs` before the http-based flow existed.
    const oldEntry = { type: "stdio", command: node, args: [relayPath] };
    fs.writeFileSync(claudeJsonPath, JSON.stringify({ mcpServers: { "chroma-ae": oldEntry } }));
    const flaky = {
      ...env,
      exec: async (_f: string, args: string[]) => {
        if (args[1] === "remove") fs.writeFileSync(claudeJsonPath, JSON.stringify({ mcpServers: {} }));
        return args[1] === "add" ? { status: 1, stdout: "", stderr: "boom" } : { status: 0, stdout: "", stderr: "" };
      },
    };
    await expect(register.setRegistered("claude-code", true, { port: 7790, token: "b".repeat(64) }, flaky)).rejects.toThrow(/old registration was restored/);
    const restored = JSON.parse(fs.readFileSync(claudeJsonPath, "utf8"));
    expect(restored.mcpServers["chroma-ae"]).toEqual(oldEntry);
  });

  it("refuses to edit TOML where chroma-ae is defined in another form, and accepts a header comment", () => {
    const table = ["[mcp_servers.chroma-ae]", "command = 'n'"];
    const inline = '[mcp_servers]\nchroma-ae = { command = "x" }\n';
    expect(() => register.upsertTomlTable(inline, table)).toThrow(/by hand/);
    expect(() => register.upsertTomlTable('mcp_servers.chroma-ae.command = "x"\n', null)).toThrow(/by hand/);
    const commented = "[mcp_servers.chroma-ae] # relay\ncommand = 'old'\n";
    const out = register.upsertTomlTable(commented, table);
    expect(out.match(/chroma-ae/g)).toHaveLength(1);
    expect(out).toContain("command = 'n'");
  });

  it("keeps the first backup, writes through symlinks, and explains non-plain JSON", async () => {
    const { env } = fakeEnv();
    const cursor = path.join(env.home, ".cursor", "mcp.json");
    fs.mkdirSync(path.dirname(cursor), { recursive: true });
    fs.writeFileSync(cursor, JSON.stringify({ mcpServers: { a: { command: "a" } } }));
    await register.setRegistered("cursor", true, {}, env);
    await register.setRegistered("cursor", false, {}, env);
    expect(JSON.parse(fs.readFileSync(cursor + ".chroma-bak", "utf8"))).toEqual({ mcpServers: { a: { command: "a" } } });

    fs.writeFileSync(cursor, "{ // note\n}");
    await expect(register.setRegistered("cursor", true, {}, env)).rejects.toThrow(/plain JSON/);
    fs.writeFileSync(cursor, "[]");
    await expect(register.setRegistered("cursor", true, {}, env)).rejects.toThrow(/plain JSON/);

    const real = path.join(env.home, "dotfiles", "mcp.json");
    fs.mkdirSync(path.dirname(real), { recursive: true });
    fs.writeFileSync(real, "{}");
    fs.rmSync(cursor);
    try {
      fs.symlinkSync(real, cursor);
    } catch {
      return; // symlinks not permitted here
    }
    await register.setRegistered("cursor", true, {}, env);
    expect(fs.lstatSync(cursor).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(real, "utf8")).mcpServers["chroma-ae"]).toBeDefined();
  });
});

describe("register.cjs setup text (the panel's Copy button)", () => {
  it("gives Claude Code a claude mcp add command for the relay, without the token", () => {
    const { env, node, relayPath } = fakeEnv();
    const s = register.setupText("claude-code", { port: 7790, token: "abc123" }, env);
    expect(s.kind).toBe("command");
    expect(s.via).toBe("relay");
    expect(s.text).toBe(`claude mcp add --scope user chroma-ae -- "${node}" "${relayPath}"`);
    expect(s.text).not.toContain("abc123");
    expect(s.where).toBe(
      "Paste it into a terminal, then start a new Claude Code session. If Claude Code says the entry already exists, run claude mcp remove chroma-ae --scope user first."
    );
  });

  it.each(["win32", "darwin"])("quotes the relay command's paths for %s, with spaces in the folders", (platform) => {
    const { env, node, relayPath } = fakeEnv(platform);
    // Folders with a space, as in "C:\\Program Files\\nodejs" or "~/Library/Application Support".
    const spaced = path.join(env.home, "Program Files", "nodejs");
    fs.mkdirSync(spaced, { recursive: true });
    const nodeSpaced = path.join(spaced, platform === "win32" ? "node.exe" : "node");
    fs.copyFileSync(node, nodeSpaced);
    const relaySpaced = path.join(env.home, "Application Support", "ext", "tools", "stdio-relay.cjs");
    fs.mkdirSync(path.dirname(relaySpaced), { recursive: true });
    fs.copyFileSync(relayPath, relaySpaced);
    // The folder goes in dirs.node (not split on ":"), so a Windows path works for the darwin shape too.
    const moved = { ...env, platform, pathEnv: "", dirs: { node: [spaced], claude: [] }, relayPath: relaySpaced };
    const s = register.setupText("claude-code", { port: 7790, token: "t" }, moved);
    expect(s.text).toBe(`claude mcp add --scope user chroma-ae -- "${nodeSpaced}" "${relaySpaced}"`);
    expect(s.text.startsWith("claude mcp add --scope user chroma-ae -- \"")).toBe(true);
  });

  it("falls back to the direct http command when Node is missing, and says in one sentence what that means", () => {
    const { env } = fakeEnv();
    const noNode = { ...env, pathEnv: "" };
    const s = register.setupText("claude-code", { port: 7790, token: "abc123" }, noNode);
    expect(s.via).toBe("direct");
    expect(s.text).toBe(
      'claude mcp add --scope user --transport http chroma-ae http://127.0.0.1:7790/mcp --header "Authorization: Bearer abc123"'
    );
    expect(s.where).toBe(
      "Paste it into a terminal, then start a new Claude Code session. Node.js was not found, so Claude Code is connected directly and reaches only the After Effects on the main port. If Claude Code says the entry already exists, run claude mcp remove chroma-ae --scope user first."
    );
  });

  it("falls back to the direct command when the relay file is missing too", () => {
    const { env, relayPath } = fakeEnv();
    fs.rmSync(relayPath);
    expect(register.setupText("claude-code", { port: 7790, token: "t" }, env).via).toBe("direct");
  });

  it("gives Codex a codex mcp add command for the relay, without the token", () => {
    const { env, node, relayPath } = fakeEnv();
    const s = register.setupText("codex", { port: 7790, token: "abc123" }, env);
    expect(s.text).toBe(`codex mcp add chroma-ae -- "${node}" "${relayPath}"`);
    expect(s.text).not.toContain("abc123");
  });

  it("gives Claude Desktop and Cursor an entry that pastes inside mcpServers", () => {
    const { env, node, relayPath } = fakeEnv();
    for (const id of ["claude-desktop", "cursor"]) {
      const s = register.setupText(id, { port: 7790, token: "abc123" }, env);
      expect(s.kind).toBe("config");
      const entry: Record<string, unknown> = { command: node, args: [relayPath] };
      if (id === "claude-desktop") entry.env = { CHROMA_AE_MCP_TOOLSET: "core" };
      expect(JSON.parse("{" + s.text + "}")).toEqual({ "chroma-ae": entry });
      expect(s.where).toContain("mcpServers");
    }
  });

  it("says so when Node is missing", () => {
    const { env } = fakeEnv();
    env.pathEnv = "";
    expect(() => register.setupText("cursor", {}, env)).toThrow(/Node\.js was not found/);
  });
});

describe("Code Mode for Claude Code (the gear menu's experimental switch)", () => {
  const VAR = "CLAUDE_CODE_EXPERIMENTAL_CODE_MODE";
  function codeEnv() {
    const { env } = fakeEnv();
    return { env, file: path.join(env.home, ".claude", "settings.json") };
  }
  const read = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));

  it("is off with no settings.json, and switching it off writes nothing", () => {
    const { env, file } = codeEnv();
    expect(register.codeModeState(env)).toEqual({ ok: true, enabled: false, file });
    expect(register.setCodeMode(env, false)).toEqual({ ok: true, enabled: false, file });
    expect(fs.existsSync(file)).toBe(false);
  });

  it("switches on (creating settings.json) and off again, leaving nothing behind", () => {
    const { env, file } = codeEnv();
    expect(register.setCodeMode(env, true)).toEqual({ ok: true, enabled: true, file });
    expect(read(file)).toEqual({ env: { [VAR]: "1" } });
    expect(fs.existsSync(file + ".chroma-bak")).toBe(false);
    expect(register.setCodeMode(env, false).enabled).toBe(false);
    expect(read(file)).toEqual({});
  });

  it("keeps every other setting and env variable, and backs up the original once", () => {
    const { env, file } = codeEnv();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const original = { model: "opus", permissions: { allow: ["Bash(git status)"] }, env: { OTHER: "x" } };
    fs.writeFileSync(file, JSON.stringify(original, null, 2) + "\n");
    register.setCodeMode(env, true);
    expect(read(file)).toEqual({ ...original, env: { OTHER: "x", [VAR]: "1" } });
    expect(read(file + ".chroma-bak")).toEqual(original);
    register.setCodeMode(env, false);
    expect(read(file)).toEqual(original);
    expect(read(file + ".chroma-bak")).toEqual(original);
  });

  it("writes nothing when it is already as asked", () => {
    const { env, file } = codeEnv();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const text = '{"env":{"' + VAR + '":"1"}}';
    fs.writeFileSync(file, text);
    expect(register.setCodeMode(env, true).enabled).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe(text);
  });

  it('reads "true" as on, and switching on writes the documented "1"', () => {
    const { env, file } = codeEnv();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ env: { [VAR]: "true" } }));
    expect(register.codeModeState(env).enabled).toBe(true);
    register.setCodeMode(env, true);
    expect(read(file).env[VAR]).toBe("1");
  });

  it("refuses a settings.json that isn't plain JSON, or whose env isn't an object, and leaves it unchanged", () => {
    const { env, file } = codeEnv();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ // a comment\n}");
    const state = register.codeModeState(env);
    expect(state.ok).toBe(false);
    expect(state.error).toMatch(/isn't plain JSON/);
    expect(() => register.setCodeMode(env, true)).toThrow(/isn't plain JSON/);
    expect(fs.readFileSync(file, "utf8")).toBe("{ // a comment\n}");
    fs.writeFileSync(file, JSON.stringify({ env: ["not", "an", "object"] }));
    expect(() => register.setCodeMode(env, true)).toThrow(/"env" isn't an object/);
    expect(read(file)).toEqual({ env: ["not", "an", "object"] });
  });

  it("follows CLAUDE_CONFIG_DIR, as Claude Code does", () => {
    const { env } = codeEnv();
    const dir = path.join(env.home, "elsewhere");
    const moved = { ...env, claudeConfigDir: dir };
    expect(register.claudeSettingsPath(moved)).toBe(path.join(dir, "settings.json"));
    register.setCodeMode(moved, true);
    expect(read(path.join(dir, "settings.json")).env[VAR]).toBe("1");
    expect(fs.existsSync(path.join(env.home, ".claude", "settings.json"))).toBe(false);
    const saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = dir;
    try {
      expect(register.defaultEnv().claudeConfigDir).toBe(dir);
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = saved;
    }
  });
});
describe("Claude Code's chroma-ae entry: relay or direct, and the upgrade", () => {
  const LINE =
    "Claude Code now reaches every open After Effects (its chroma-ae entry goes through the relay). Start a new Claude Code session to use it.";
  const OLD_TOKEN = "a".repeat(64);
  const httpEntry = (port = 7790, extra: Record<string, string> = {}) => ({
    type: "http",
    url: `http://127.0.0.1:${port}/mcp`,
    headers: { Authorization: `Bearer ${OLD_TOKEN}`, ...extra },
  });

  /**
   * A fake machine whose `claude` CLI is a stub that edits the fake ~/.claude.json the way `claude mcp` does
   * (user scope = the top-level mcpServers). Nothing here starts a real process or touches a real config.
   */
  function claudeMachine(opts: { entry?: unknown; projects?: unknown; failAdd?: boolean; withClaude?: boolean; withNode?: boolean; configDir?: boolean } = {}) {
    const m = fakeEnv();
    const { env } = m;
    if (opts.withClaude !== false) fs.writeFileSync(path.join(env.pathEnv, process.platform === "win32" ? "claude.exe" : "claude"), "");
    if (opts.withNode === false) fs.rmSync(m.node);
    const cfgDir = opts.configDir ? path.join(env.home, "custom-claude") : env.home;
    fs.mkdirSync(cfgDir, { recursive: true });
    const file = path.join(cfgDir, ".claude.json");
    const cfg: Record<string, unknown> = { numStartups: 3 };
    if (opts.entry !== undefined) cfg.mcpServers = { other: { command: "x" }, "chroma-ae": opts.entry };
    if (opts.projects !== undefined) cfg.projects = opts.projects;
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
    const calls: string[][] = [];
    const exec = async (_f: string, args: string[]) => {
      calls.push(args);
      const now = JSON.parse(fs.readFileSync(file, "utf8"));
      if (args[1] === "remove") {
        if (now.mcpServers) delete now.mcpServers["chroma-ae"];
      } else if (args[1] === "add") {
        if (opts.failAdd) return { status: 1, stdout: "", stderr: `could not add (header Bearer ${OLD_TOKEN})` };
        const dash = args.indexOf("--");
        const envIdx = args.indexOf("-e");
        now.mcpServers = now.mcpServers || {};
        now.mcpServers["chroma-ae"] = {
          type: "stdio",
          command: args[dash + 1],
          args: args.slice(dash + 2),
          env: envIdx >= 0 && envIdx < dash ? { [args[envIdx + 1].split("=")[0]]: args[envIdx + 1].split("=")[1] } : {},
        };
      }
      fs.writeFileSync(file, JSON.stringify(now, null, 2));
      return { status: 0, stdout: "", stderr: "" };
    };
    const envOut = opts.configDir ? { ...env, exec, claudeJsonDir: cfgDir } : { ...env, exec };
    return { ...m, env: envOut, calls, file, read: () => JSON.parse(fs.readFileSync(file, "utf8")) };
  }

  it("tells a direct entry from a relay entry, and anything else from both", () => {
    const d = register.describeClaudeCodeEntry;
    expect(d(httpEntry(7790))).toEqual({ kind: "http", port: 7790, toolset: "" });
    expect(d({ type: "http", url: "http://localhost:7795/mcp" })).toEqual({ kind: "http", port: 7795, toolset: "" });
    expect(d(httpEntry(7790, { "X-Chroma-Toolset": "FULL" })).toolset).toBe("full");
    expect(d(httpEntry(7790, { "x-chroma-toolset": "core" })).toolset).toBe("core");
    expect(d({ type: "stdio", command: "C:\\Program Files\\nodejs\\node.exe", args: ["C:\\ext\\tools\\stdio-relay.cjs"] }).kind).toBe("relay");
    expect(d({ type: "stdio", command: "/usr/local/bin/node", args: ["/Users/a/ext/tools/stdio-relay.cjs"], env: {} }).kind).toBe("relay");
    expect(d({ command: "node", args: ["server/dist/index.js"] }).kind).toBe("other");
    expect(d({ type: "http", url: "https://example.com/mcp" }).kind).toBe("other");
    expect(d({ type: "sse", url: "http://127.0.0.1:7790/sse" }).kind).toBe("other");
    expect(d(undefined).kind).toBe("none");
    expect(d(null).kind).toBe("none");
  });

  it("reports which kind of entry Claude Code has in the status row", () => {
    const direct = claudeMachine({ entry: httpEntry() });
    expect(register.status(direct.env).find((c: any) => c.id === "claude-code")).toMatchObject({ registered: true, entry: "http" });
    const relay = claudeMachine({ entry: { type: "stdio", command: "n", args: ["/x/stdio-relay.cjs"] } });
    expect(register.status(relay.env).find((c: any) => c.id === "claude-code")).toMatchObject({ registered: true, entry: "relay" });
    const none = claudeMachine();
    expect(register.status(none.env).find((c: any) => c.id === "claude-code").entry).toBeUndefined();
  });

  it("upgrades a direct entry for the main port to the relay, once, and says so", async () => {
    const m = claudeMachine({ entry: httpEntry(7790) });
    const r = await register.upgradeClaudeCodeEntry({ basePort: 7790 }, m.env);
    expect(r).toEqual({ status: "upgraded", reason: "", message: LINE });
    expect(m.calls).toEqual([
      ["mcp", "remove", "chroma-ae", "--scope", "user"],
      ["mcp", "add", "--scope", "user", "chroma-ae", "--", m.node, m.relayPath],
    ]);
    expect(register.claudeCodeState(m.env).kind).toBe("relay");
    expect(m.read().mcpServers.other).toEqual({ command: "x" });
    // A second look finds the relay entry and does nothing.
    const again = await register.upgradeClaudeCodeEntry({ basePort: 7790 }, m.env);
    expect(again).toMatchObject({ status: "skipped", reason: "already_relay" });
    expect(m.calls).toHaveLength(2);
  });

  it("carries a full toolset header over as CHROMA_AE_MCP_TOOLSET=full, and a core one as nothing", async () => {
    const full = claudeMachine({ entry: httpEntry(7790, { "X-Chroma-Toolset": "full" }) });
    expect((await register.upgradeClaudeCodeEntry({ basePort: 7790 }, full.env)).status).toBe("upgraded");
    expect(full.calls[1]).toEqual(["mcp", "add", "--scope", "user", "chroma-ae", "-e", "CHROMA_AE_MCP_TOOLSET=full", "--", full.node, full.relayPath]);
    expect(full.read().mcpServers["chroma-ae"].env).toEqual({ CHROMA_AE_MCP_TOOLSET: "full" });
    const core = claudeMachine({ entry: httpEntry(7790, { "X-Chroma-Toolset": "core" }) });
    await register.upgradeClaudeCodeEntry({ basePort: 7790 }, core.env);
    expect(core.calls[1].join(" ")).not.toContain("TOOLSET");
  });

  it("puts the old entry back and warns once when the add fails, without the old token in the message", async () => {
    const old = httpEntry(7790);
    const m = claudeMachine({ entry: old, failAdd: true });
    const r = await register.upgradeClaudeCodeEntry({ basePort: 7790 }, m.env);
    expect(r.status).toBe("failed");
    expect(r.message).toContain("could not be switched to the relay");
    expect(r.message).toContain("old registration was restored");
    expect(r.message).toContain("still reaches only the After Effects on port 7790");
    expect(r.message).not.toContain(OLD_TOKEN);
    expect(m.read().mcpServers["chroma-ae"]).toEqual(old);
    expect(m.calls.map((c) => c[1])).toEqual(["remove", "add"]);
  });

  it("does nothing when there is no entry, it is a relay entry already, or it is not the direct entry for this computer's main port", async () => {
    const cases: Array<[string, unknown, number, string]> = [
      ["no entry", undefined, 7790, "no_entry"],
      ["relay", { type: "stdio", command: "n", args: ["/x/stdio-relay.cjs"] }, 7790, "already_relay"],
      ["hand-written stdio", { type: "stdio", command: "node", args: ["server/dist/index.js"] }, 7790, "other_entry"],
      ["remote http", { type: "http", url: "https://example.com/mcp" }, 7790, "other_entry"],
      ["http for another port", httpEntry(7795), 7790, "other_port"],
    ];
    for (const [name, entry, base, reason] of cases) {
      const m = claudeMachine({ entry });
      const before = fs.readFileSync(m.file, "utf8");
      const r = await register.upgradeClaudeCodeEntry({ basePort: base }, m.env);
      expect(r, name).toMatchObject({ status: "skipped", reason, message: "" });
      expect(m.calls, name).toEqual([]);
      expect(fs.readFileSync(m.file, "utf8"), name).toBe(before);
    }
  });

  it("does nothing without Node (the direct entry stays) or without the claude CLI", async () => {
    const old = httpEntry(7790);
    const noNode = claudeMachine({ entry: old, withNode: false });
    expect(await register.upgradeClaudeCodeEntry({ basePort: 7790 }, noNode.env)).toMatchObject({ status: "skipped", reason: "no_node" });
    expect(noNode.calls).toEqual([]);
    expect(noNode.read().mcpServers["chroma-ae"]).toEqual(old);
    const noClaude = claudeMachine({ entry: old, withClaude: false });
    expect(await register.upgradeClaudeCodeEntry({ basePort: 7790 }, noClaude.env)).toMatchObject({ status: "skipped", reason: "no_claude" });
    expect(noClaude.calls).toEqual([]);
  });

  it("leaves project and local scope entries alone: only the user-scope entry is read and changed", async () => {
    const projectOnly = { "/work/a": { mcpServers: { "chroma-ae": httpEntry(7790) } } };
    const onlyProject = claudeMachine({ projects: projectOnly });
    const before = fs.readFileSync(onlyProject.file, "utf8");
    expect(await register.upgradeClaudeCodeEntry({ basePort: 7790 }, onlyProject.env)).toMatchObject({ status: "skipped", reason: "no_entry" });
    expect(onlyProject.calls).toEqual([]);
    expect(fs.readFileSync(onlyProject.file, "utf8")).toBe(before);

    const both = claudeMachine({ entry: httpEntry(7790), projects: projectOnly });
    expect((await register.upgradeClaudeCodeEntry({ basePort: 7790 }, both.env)).status).toBe("upgraded");
    expect(both.read().projects).toEqual(projectOnly);
    // Every call names the user scope.
    for (const c of both.calls) expect(c.slice(c.indexOf("--scope"), c.indexOf("--scope") + 2)).toEqual(["--scope", "user"]);
  });

  it("never rejects: a CLI that cannot run is a failed upgrade with the old entry back", async () => {
    const old = httpEntry(7790);
    const m = claudeMachine({ entry: old });
    const broken = { ...m.env, exec: async () => ({ status: null, stdout: "", stderr: "", error: new Error("spawn failed") }) };
    const r = await register.upgradeClaudeCodeEntry({ basePort: 7790 }, broken);
    expect(r.status).toBe("failed");
    expect(m.read().mcpServers["chroma-ae"]).toEqual(old);
  });

  it("reads and writes .claude.json in CLAUDE_CONFIG_DIR when it is set, and in the home folder when not", async () => {
    expect(register.claudeJsonPath({ home: "/h", claudeJsonDir: "" })).toBe(path.join("/h", ".claude.json"));
    expect(register.claudeJsonPath({ home: "/h", claudeJsonDir: "/c" })).toBe(path.join("/c", ".claude.json"));
    const old = httpEntry(7790);
    const m = claudeMachine({ entry: old, configDir: true });
    expect(m.file).toContain("custom-claude");
    expect(register.claudeCodeState(m.env).kind).toBe("http");
    expect(register.status(m.env).find((c: any) => c.id === "claude-code")).toMatchObject({ registered: true, entry: "http" });
    expect((await register.upgradeClaudeCodeEntry({ basePort: 7790 }, m.env)).status).toBe("upgraded");
    expect(m.read().mcpServers["chroma-ae"].args).toEqual([m.relayPath]);
    expect(fs.existsSync(path.join(m.env.home, ".claude.json"))).toBe(false);
    // A failed add restores into the same folder, not the home folder.
    const f = claudeMachine({ entry: old, configDir: true, failAdd: true });
    const r = await register.upgradeClaudeCodeEntry({ basePort: 7790 }, f.env);
    expect(r.message).toContain("old registration was restored");
    expect(f.read().mcpServers["chroma-ae"]).toEqual(old);
    expect(fs.existsSync(path.join(f.env.home, ".claude.json"))).toBe(false);
    expect(register.defaultEnv().claudeJsonDir).toBe(process.env.CLAUDE_CONFIG_DIR || "");
  });

  it("two upgrades at once end with one relay entry and one switch", async () => {
    const m = claudeMachine({ entry: httpEntry(7790) });
    const slow = { ...m.env, exec: async (f: string, a: string[]) => { await new Promise((r) => setTimeout(r, 20)); return m.env.exec(f, a); } };
    const [a, b] = await Promise.all([register.upgradeClaudeCodeEntry({ basePort: 7790 }, slow), register.upgradeClaudeCodeEntry({ basePort: 7790 }, slow)]);
    expect([a.status, b.status].sort()).toEqual(["skipped", "upgraded"]);
    expect([a, b].find((x: any) => x.status === "skipped")).toMatchObject({ reason: "busy", message: "" });
    expect(m.calls.map((c) => c[1])).toEqual(["remove", "add"]);
    expect(m.read().mcpServers["chroma-ae"].args).toEqual([m.relayPath]);
    expect(fs.existsSync(m.file + ".chroma-lock")).toBe(false);
    expect(fs.existsSync(m.file + ".chroma-switch")).toBe(false);
  });

  it("a Register click during a switch is refused with a readable message, not run beside it", async () => {
    const m = claudeMachine({ entry: httpEntry(7790) });
    fs.writeFileSync(m.file + ".chroma-lock", JSON.stringify({ pid: process.pid, at: Date.now() }));
    await expect(register.setRegistered("claude-code", true, { port: 7790, token: "b".repeat(64) }, m.env)).rejects.toThrow(/right now/);
    expect(m.calls).toEqual([]);
  });

  it("an add that fails with 'already exists' while a relay entry is there does not put the old entry back", async () => {
    const m = claudeMachine({ entry: httpEntry(7790) });
    const relayEntry = { type: "stdio", command: m.node, args: [m.relayPath], env: {} };
    const racing = {
      ...m.env,
      exec: async (_f: string, args: string[]) => {
        m.calls.push(args);
        if (args[1] === "remove") return { status: 0, stdout: "", stderr: "" };
        // another process added the relay entry between our remove and our add
        const now = m.read();
        now.mcpServers["chroma-ae"] = relayEntry;
        fs.writeFileSync(m.file, JSON.stringify(now));
        return { status: 1, stdout: "", stderr: "MCP server chroma-ae already exists in user config" };
      },
    };
    const r = await register.upgradeClaudeCodeEntry({ basePort: 7790 }, racing);
    expect(r).toMatchObject({ status: "skipped", reason: "already_relay" });
    expect(m.read().mcpServers["chroma-ae"]).toEqual(relayEntry);
    // The same through a Register click: the error says the entry was left alone.
    await expect(register.setRegistered("claude-code", true, {}, racing)).rejects.toThrow(/left as it is now/);
    expect(m.read().mcpServers["chroma-ae"]).toEqual(relayEntry);
  });

  it("writes the old entry to a journal before the remove, and repairs a switch cut off after it", async () => {
    const old = httpEntry(7790);
    const m = claudeMachine({ entry: old });
    // The process dies right after the remove: the exec for the add never returns an answer.
    const dying = {
      ...m.env,
      exec: async (f: string, a: string[]) => {
        if (a[1] === "add") throw new Error("process gone");
        return m.env.exec(f, a);
      },
    };
    const r = await register.upgradeClaudeCodeEntry({ basePort: 7790 }, dying);
    expect(r.status).toBe("failed");
    // Simulate the real death: no restore ran, the lock and the journal stay behind.
    const cut = claudeMachine({ entry: old });
    const journal = JSON.stringify({ old, pid: 99999999, at: Date.now() });
    const cfg = cut.read();
    delete cfg.mcpServers["chroma-ae"];
    fs.writeFileSync(cut.file, JSON.stringify(cfg));
    fs.writeFileSync(cut.file + ".chroma-switch", journal);
    fs.writeFileSync(cut.file + ".chroma-lock", JSON.stringify({ pid: 99999999, at: Date.now() }));
    expect(register.claudeCodeState(cut.env).kind).toBe("none");
    const fixed = await register.repairClaudeCodeEntry(cut.env);
    expect(fixed.status).toBe("repaired");
    expect(fixed.message).toContain("put back");
    expect(cut.read().mcpServers["chroma-ae"]).toEqual(old);
    expect(cut.read().mcpServers.other).toEqual({ command: "x" });
    expect(fs.existsSync(cut.file + ".chroma-switch")).toBe(false);
    expect(fs.existsSync(cut.file + ".chroma-lock")).toBe(false);
    // Nothing more to do on the next start.
    expect((await register.repairClaudeCodeEntry(cut.env)).status).toBe("skipped");
  });

  it("the journal holds the old entry while the CLI runs, and a repair leaves an existing entry alone", async () => {
    const old = httpEntry(7790);
    const m = claudeMachine({ entry: old });
    let seen: any = null;
    const peek = {
      ...m.env,
      exec: async (f: string, a: string[]) => {
        if (a[1] === "remove") seen = JSON.parse(fs.readFileSync(m.file + ".chroma-switch", "utf8"));
        return m.env.exec(f, a);
      },
    };
    expect((await register.upgradeClaudeCodeEntry({ basePort: 7790 }, peek)).status).toBe("upgraded");
    expect(seen.old).toEqual(old);
    expect(fs.existsSync(m.file + ".chroma-switch")).toBe(false);
    // A leftover journal with an entry present is dropped, the entry kept.
    fs.writeFileSync(m.file + ".chroma-switch", JSON.stringify({ old, pid: 1, at: 1 }));
    expect((await register.repairClaudeCodeEntry(m.env)).status).toBe("skipped");
    expect(register.claudeCodeState(m.env).kind).toBe("relay");
    expect(fs.existsSync(m.file + ".chroma-switch")).toBe(false);
  });

  it("a repair waits while a live switch holds the lock", async () => {
    const old = httpEntry(7790);
    const m = claudeMachine({ entry: old });
    const cfg = m.read();
    delete cfg.mcpServers["chroma-ae"];
    fs.writeFileSync(m.file, JSON.stringify(cfg));
    fs.writeFileSync(m.file + ".chroma-switch", JSON.stringify({ old, pid: process.pid, at: Date.now() }));
    fs.writeFileSync(m.file + ".chroma-lock", JSON.stringify({ pid: process.pid, at: Date.now() }));
    expect((await register.repairClaudeCodeEntry(m.env)).status).toBe("skipped");
    expect(register.claudeCodeState(m.env).kind).toBe("none");
    expect(fs.existsSync(m.file + ".chroma-switch")).toBe(true);
  });

  it("a lock that is older than the timeout, or whose owner is gone, is taken over; a fresh live one is not", async () => {
    const old = httpEntry(7790);
    // Old by the clock, owner alive: stale after the timeout.
    const a = claudeMachine({ entry: old });
    fs.writeFileSync(a.file + ".chroma-lock", JSON.stringify({ pid: process.pid, at: 1 }));
    const longAgo = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(a.file + ".chroma-lock", longAgo, longAgo);
    expect((await register.upgradeClaudeCodeEntry({ basePort: 7790 }, a.env)).status).toBe("upgraded");
    // Fresh, but the owner process is gone.
    const b = claudeMachine({ entry: old });
    fs.writeFileSync(b.file + ".chroma-lock", JSON.stringify({ pid: 99999999, at: Date.now() }));
    expect((await register.upgradeClaudeCodeEntry({ basePort: 7790 }, b.env)).status).toBe("upgraded");
    // Fresh and alive: respected, and the timeout can be tuned per env.
    const c = claudeMachine({ entry: old });
    fs.writeFileSync(c.file + ".chroma-lock", JSON.stringify({ pid: process.pid, at: Date.now() }));
    expect(await register.upgradeClaudeCodeEntry({ basePort: 7790 }, c.env)).toMatchObject({ status: "skipped", reason: "busy" });
    const past = new Date(Date.now() - 5000);
    fs.utimesSync(c.file + ".chroma-lock", past, past);
    expect((await register.upgradeClaudeCodeEntry({ basePort: 7790 }, { ...c.env, lockStaleMs: 1000 })).status).toBe("upgraded");
  });

  it("a lock file with no owner in it yet (being written) is respected until the grace passes", async () => {
    const m = claudeMachine({ entry: httpEntry(7790) });
    fs.writeFileSync(m.file + ".chroma-lock", "");
    expect(await register.upgradeClaudeCodeEntry({ basePort: 7790 }, m.env)).toMatchObject({ status: "skipped", reason: "busy" });
    expect(m.calls).toEqual([]);
    // Left empty by a crash: taken over once it is older than the grace (10 s, or the timeout if shorter).
    const past = new Date(Date.now() - 11_000);
    fs.utimesSync(m.file + ".chroma-lock", past, past);
    expect((await register.upgradeClaudeCodeEntry({ basePort: 7790 }, m.env)).status).toBe("upgraded");
    expect(fs.existsSync(m.file + ".chroma-lock")).toBe(false);
  });

  it("a switch whose lock was taken over meanwhile leaves the new holder's lock in place", async () => {
    const m = claudeMachine({ entry: httpEntry(7790) });
    const other = JSON.stringify({ pid: process.pid, at: Date.now(), id: "someone-else" });
    const takenOver = {
      ...m.env,
      exec: async (f: string, a: string[]) => {
        // Another process judged this switch's lock stale and now holds its own.
        if (a[1] === "add") fs.writeFileSync(m.file + ".chroma-lock", other);
        return m.env.exec(f, a);
      },
    };
    expect((await register.upgradeClaudeCodeEntry({ basePort: 7790 }, takenOver)).status).toBe("upgraded");
    expect(fs.readFileSync(m.file + ".chroma-lock", "utf8")).toBe(other);
  });

  it("a failed add whose restore also fails keeps the journal, does not claim the old port still works, and the next start repairs it", async () => {
    const old = httpEntry(7790);
    const m = claudeMachine({ entry: old });
    let good = "";
    const broken = {
      ...m.env,
      exec: async (f: string, a: string[]) => {
        if (a[1] !== "add") return m.env.exec(f, a);
        m.calls.push(a);
        // The add fails and leaves .claude.json unreadable, so the restore cannot write it either.
        good = fs.readFileSync(m.file, "utf8");
        fs.writeFileSync(m.file, "{ half written");
        return { status: 1, stdout: "", stderr: "could not add" };
      },
    };
    const r = await register.upgradeClaudeCodeEntry({ basePort: 7790 }, broken);
    expect(r).toMatchObject({ status: "failed", reason: "add_failed" });
    expect(r.message).toContain("could not be restored now; it is put back the next time After Effects starts the service");
    expect(r.message).not.toContain("still reaches");
    expect(r.message).not.toContain(OLD_TOKEN);
    expect(JSON.parse(fs.readFileSync(m.file + ".chroma-switch", "utf8")).old).toEqual(old);
    expect(fs.existsSync(m.file + ".chroma-lock")).toBe(false);
    // Next service start, with the file readable again and no entry: the old one goes back.
    fs.writeFileSync(m.file, good);
    expect(register.claudeCodeState(m.env).kind).toBe("none");
    const fixed = await register.repairClaudeCodeEntry(m.env);
    expect(fixed.status).toBe("repaired");
    expect(m.read().mcpServers["chroma-ae"]).toEqual(old);
    expect(fs.existsSync(m.file + ".chroma-switch")).toBe(false);
  });

  it("a Register click with no claude CLI fails before writing a journal, so no later start restores a removed entry", async () => {
    const old = httpEntry(7790);
    const m = claudeMachine({ entry: old, withClaude: false });
    await expect(register.setRegistered("claude-code", true, { port: 7790, token: "b".repeat(64) }, m.env)).rejects.toThrow(/Claude Code CLI was not found/);
    expect(m.calls).toEqual([]);
    expect(fs.existsSync(m.file + ".chroma-switch")).toBe(false);
    expect(fs.existsSync(m.file + ".chroma-lock")).toBe(false);
    // The user then removes the entry by hand; a service start must not bring it back.
    const cfg = m.read();
    delete cfg.mcpServers["chroma-ae"];
    fs.writeFileSync(m.file, JSON.stringify(cfg));
    expect((await register.repairClaudeCodeEntry(m.env)).status).toBe("skipped");
    expect(register.claudeCodeState(m.env).kind).toBe("none");
  });

  it("a remove that throws leaves the journal only when the entry is gone", async () => {
    const old = httpEntry(7790);
    // The CLI dies before touching the file: the entry is still there, so no journal is left.
    const kept = claudeMachine({ entry: old });
    const dies = { ...kept.env, exec: async () => { throw new Error("spawn EPERM"); } };
    await expect(register.setRegistered("claude-code", true, {}, dies)).rejects.toThrow(/spawn EPERM/);
    expect(kept.read().mcpServers["chroma-ae"]).toEqual(old);
    expect(fs.existsSync(kept.file + ".chroma-switch")).toBe(false);
    // The CLI removed the entry and then died: the journal stays for the repair.
    const gone = claudeMachine({ entry: old });
    const diesAfter = {
      ...gone.env,
      exec: async (f: string, a: string[]) => {
        await gone.env.exec(f, a);
        throw new Error("killed");
      },
    };
    await expect(register.setRegistered("claude-code", true, {}, diesAfter)).rejects.toThrow(/killed/);
    expect(register.claudeCodeState(gone.env).kind).toBe("none");
    expect(JSON.parse(fs.readFileSync(gone.file + ".chroma-switch", "utf8")).old).toEqual(old);
    expect((await register.repairClaudeCodeEntry(gone.env)).status).toBe("repaired");
    expect(gone.read().mcpServers["chroma-ae"]).toEqual(old);
  });

  // ---- the panel's new-token handling (panel.js reregisterClaudeCode, run with stubs) ----
  const panelSource = fs.readFileSync(path.resolve(__dirname, "../../panel/client/panel.js"), "utf8");
  function reregisterWith(entryKind: string | undefined, registered = true, tokenOk = true) {
    const start = panelSource.indexOf("function reregisterClaudeCode()");
    const end = panelSource.indexOf("  // The button asks first", start);
    const src = panelSource.slice(start, end);
    const logs: string[] = [];
    const setCalls: unknown[][] = [];
    const reg = {
      status: () => [{ id: "claude-code", registered, entry: entryKind }],
      setRegistered: (...a: unknown[]) => {
        setCalls.push(a);
        return Promise.resolve("done");
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const make = new Function("loadRegister", "register", "logUi", "common", "sessionToken", "boundPort", "paths", "renderRegister", src + "; return reregisterClaudeCode;");
    const fn = make(() => reg, reg, (_l: string, t: string) => logs.push(t), { isValidToken: () => tokenOk }, "n".repeat(64), 7790, { tokenPath: "T" }, () => {});
    return { run: fn as () => void, logs, setCalls };
  }

  it("a new token re-registers a direct entry (kept direct), and needs nothing for a relay entry", async () => {
    const direct = reregisterWith("http");
    direct.run();
    await new Promise((r) => setTimeout(r, 0));
    expect(direct.setCalls).toEqual([["claude-code", true, { port: 7790, token: "n".repeat(64), direct: true }]]);
    expect(direct.logs.join("\n")).toContain("registered again with the new token");

    const relay = reregisterWith("relay");
    relay.run();
    await new Promise((r) => setTimeout(r, 0));
    expect(relay.setCalls).toEqual([]);
    expect(relay.logs.join("\n")).toContain("goes through the relay");

    const none = reregisterWith(undefined, false);
    none.run();
    expect(none.setCalls).toEqual([]);
    expect(none.logs).toEqual([]);
  });

  it("the new-token confirmation is true for both kinds of entry", () => {
    expect(panelSource).toContain("A Claude Code entry that holds the token (a direct one) is registered again automatically.");
    expect(panelSource).toContain("Entries that go through the relay (Claude Code, Claude Desktop, Cursor, Codex) need nothing.");
    expect(panelSource).not.toContain("Claude Code's chroma-ae entry is registered again automatically.");
  });
});

describe("register.cjs finds Node in the usual install folders", () => {
  /** A fake machine for findNode: an empty PATH, a home folder, and node files put where a version manager would. */
  function machine(platform: string, vars: Record<string, string> = {}) {
    const home = tempDir("chroma-reg-find-");
    const appData = path.join(home, "AppData", "Roaming");
    const put = (...parts: string[]): string => {
      const file = path.join(...parts);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "");
      return file;
    };
    // The system folders in the list (C:\\Program Files\\nodejs, /usr/local/bin) are the real machine's; leave them
    // out so a Node installed on the machine running the test cannot change the result. Only the fake home counts.
    const find = (): string | null => {
      const all: string[] = register.usualDirs(platform, home, appData, vars).node;
      const node = all.filter((d) => d.startsWith(os.tmpdir()));
      return register.findNode({ platform, home, appData, pathEnv: "", dirs: { node, claude: [] } });
    };
    return { home, appData, put, find };
  }

  it("keeps the old folders first: the main nvm-windows link wins over the newer ones", () => {
    const m = machine("win32", {});
    expect(register.usualDirs("win32", m.home, m.appData, {}).node.slice(0, 2)).toEqual([
      "C:\\Program Files\\nodejs",
      path.join(m.appData, "nvm", "current"),
    ]);
    const old = m.put(m.appData, "nvm", "current", "node.exe");
    m.put(m.home, "scoop", "shims", "node.exe");
    expect(m.find()).toBe(old);
    const mac = register.usualDirs("darwin", m.home, m.appData, {}).node;
    expect(mac.slice(0, 4)).toEqual(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", path.join(m.home, ".volta", "bin")]);
  });

  it("finds Node under nvm-windows (NVM_SYMLINK, or the newest folder in NVM_HOME), Volta, and scoop", () => {
    const link = tempDir("chroma-reg-link-");
    const viaLink = machine("win32", { NVM_SYMLINK: link });
    const linked = viaLink.put(link, "node.exe");
    expect(viaLink.find()).toBe(linked);

    const nvmHome = tempDir("chroma-reg-nvmhome-");
    const viaHome = machine("win32", { NVM_HOME: nvmHome });
    viaHome.put(nvmHome, "v9.11.2", "node.exe");
    viaHome.put(nvmHome, "v18.20.4", "node.exe");
    const newest = viaHome.put(nvmHome, "v20.5.0", "node.exe");
    viaHome.put(nvmHome, "latest", "node.exe");
    expect(viaHome.find()).toBe(newest);

    const local = path.join(tempDir("chroma-reg-local2-"), "Local");
    const viaVolta = machine("win32", { LOCALAPPDATA: local });
    expect(viaVolta.find()).toBeNull();
    const vNode = viaVolta.put(local, "Volta", "bin", "node.exe");
    expect(viaVolta.find()).toBe(vNode);

    const scoop = machine("win32");
    expect(scoop.find()).toBeNull();
    const shim = scoop.put(scoop.home, "scoop", "shims", "node.exe");
    expect(scoop.find()).toBe(shim);
  });

  it("falls back to Volta's default folder under the home folder when LOCALAPPDATA is not set", () => {
    const m = machine("win32");
    const node = m.put(m.home, "AppData", "Local", "Volta", "bin", "node.exe");
    expect(m.find()).toBe(node);
  });

  it("picks the highest nvm version by number, not by text", () => {
    const m = machine("darwin");
    expect(m.find()).toBeNull();
    m.put(m.home, ".nvm", "versions", "node", "v9.11.2", "bin", "node");
    m.put(m.home, ".nvm", "versions", "node", "v18.20.4", "bin", "node");
    const newest = m.put(m.home, ".nvm", "versions", "node", "v20.5.0", "bin", "node");
    m.put(m.home, ".nvm", "versions", "node", "v100.0.0-rc", "bin", "node");
    expect(m.find()).toBe(newest);
    const higher = m.put(m.home, ".nvm", "versions", "node", "v100.0.0", "bin", "node");
    expect(m.find()).toBe(higher);
  });

  it.each([
    [["Library", "Application Support", "fnm", "aliases", "default", "bin"]],
    [[".local", "share", "fnm", "aliases", "default", "bin"]],
    [[".asdf", "shims"]],
    [[".local", "bin"]],
  ])("finds Node in %j on macOS and Linux", (parts: string[]) => {
    for (const platform of ["darwin", "linux"]) {
      const m = machine(platform);
      expect(m.find()).toBeNull();
      const node = m.put(m.home, ...parts, "node");
      expect(m.find()).toBe(node);
    }
  });

  it("looks at the folders in a fixed order: PATH-like old ones, then nvm, fnm, asdf, ~/.local/bin", () => {
    const m = machine("linux");
    const dirs: string[] = register.usualDirs("linux", m.home, m.appData, {}).node;
    m.put(m.home, ".nvm", "versions", "node", "v20.5.0", "bin", "node");
    const after: string[] = register.usualDirs("linux", m.home, m.appData, {}).node;
    expect(after.slice(0, 4)).toEqual(dirs.slice(0, 4));
    expect(after.slice(4)).toEqual([
      path.join(m.home, ".nvm", "versions", "node", "v20.5.0", "bin"),
      path.join(m.home, ".local", "share", "fnm", "aliases", "default", "bin"),
      path.join(m.home, "Library", "Application Support", "fnm", "aliases", "default", "bin"),
      path.join(m.home, ".asdf", "shims"),
      path.join(m.home, ".local", "bin"),
    ]);
  });
});
