# Install and set up

Installing the panel, connecting your AI to it, and what the panel's controls do. The short version is in the [README](../README.md#install).

## Install

1. **Install the ZXP.** Download `chroma-ae-mcp-<version>.zxp` from the [latest release](https://github.com/jameslashmar/chroma-ae-mcp/releases/latest) and install it with the [aescripts ZXP Installer](https://aescripts.com/learn/zxp-installer/) (or Anastasiy's). The certificate is self-signed ("Chroma AE MCP"), so expect a one-time warning.
2. **Start After Effects.** The MCP service starts by itself, invisibly, about 30 s after launch.
3. **Open Window > Extensions > Chroma AE MCP.** The panel should show **Connected**.
4. **Set up your AI.** Under **Register with**, pick one: **Code** (Claude Code), **Desktop** (Claude Desktop), **Cursor** or **Codex**.
   - **Copy** puts that one's setup on the clipboard, and the line under the button says where it goes: a terminal command for Claude Code and Codex, or an entry to add inside `"mcpServers"` in the config file for Claude Desktop and Cursor.
   - Pick the next one and copy again for each AI you use.
   - Once an AI is set up, **Register with** twirls closed and lists what is set up; click it to open it again.
5. **Restart the client** (in Claude Code, `/mcp`). The `ae_*` tools appear.

**What you need:** the MCP itself runs on the Node built into AE's CEP. Claude Code, Claude Desktop, Cursor and Codex go through a small stdio relay, which needs Node 16 or later on the machine. Without Node, Claude Code is registered directly instead, and reaches only the After Effects on port 7790.

## The panel

The panel shows this session's tool calls, queue, errors, median reply time and checkpoints, and a chart of the last 20 reply times. The header names the project open in this After Effects (`Untitled project` until it is saved; hover for the full path).

- **The Log** lists each tool call and checkpoint, and the service's own events (started, token loaded, warnings), newest first, with the raw service log inside it.
- **Layout:** from 600 px wide the panel has two columns, with the Log always open on the right. In one column the Log sits below the tiles and opens by itself when there is room; the corner-arrows button makes it fill the panel, and clicking it again puts the tiles back. When space runs out the chart is hidden first.

### Stop / Start

**Stop / Start**, left of the status badge, switches this After Effects' MCP off and on.

- **Stopped**, the badge reads Stopped. Every tool call that would touch AE is refused before it runs, and the agent is told you stopped it and to wait for Start.
- A call already running finishes first; calls waiting behind it are refused.
- The port stays with this AE, so agents get that message rather than "can't connect".
- Each AE launch starts with the MCP on.

### The gear menu

The gear in the panel's header opens **New token**, **Save diagnostics**, **Check for updates**, **Code Mode for Claude Code** and the version. It works with the arrow keys and Escape.

**Code Mode for Claude Code** (experimental, off by default) is a switch for [Claude Code's Code Mode](https://code.claude.com/docs/en/code-mode), in which Claude writes JavaScript that makes several tool calls in one step instead of one call at a time.

- **What it changes:** it adds or removes `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE` in the `env` block of Claude Code's `settings.json` (`~/.claude`, or `CLAUDE_CONFIG_DIR`). Nothing else in the file is touched, and the first change backs the file up as `settings.json.chroma-bak`.
- **Where it applies:** Claude Code terminal sessions started after the switch, on Claude Code 2.1.323 or later. Not the Desktop app or VS Code.
- **What it's good for:** with this MCP, a repetitive job (many layers, a batch of reads) runs as a few pieces of code instead of dozens of tool calls. Every call is still guarded and queued by the server as usual. Actions that change something (New token, Clear render lock) ask first in a dialog inside the panel, with Cancel selected.

## Updates

<img src="images/panel-update.png" width="240" align="right" alt="The panel with an update bar at the top: v0.4.2 is out, You have v0.4.1, with What's new and Update buttons">

The panel checks GitHub for a newer release when it opens, and again when you click **Check for updates** in the gear menu. When there is one, a bar at the top says so:

- **What's new** opens the release notes in your browser.
- **Update** downloads the release's `.zxp` to your Downloads folder, checks it against the release's SHA256 (nothing is installed if it doesn't match), and opens it, so the ZXP installer registered for `.zxp` files (the aescripts ZXP Installer, or Anastasiy's) installs it.
- **Restart After Effects** when the installer finishes.

Coming from 0.4.0, which has no update button, install 0.4.1 by hand once.

<br clear="right">

## The token

The token belongs to this machine and survives restarts. **New token** in the gear menu replaces it (after you confirm). A Claude Code entry that holds the token (the direct form, used when Node is not found) is registered again automatically. An entry that goes through the relay, which is Claude Code's by default now, Claude Desktop, Cursor and Codex read the token themselves and need nothing.

## Registering by hand

### Claude Code

**Copy setup command** in the panel gives this, to paste into a terminal:

```
claude mcp add --scope user chroma-ae -- <node> <stdio-relay.cjs>
```

The panel fills in the path of Node and of the relay that ships with it. The relay sends each chat to the After Effects that has its project open, so it keeps working when a second After Effects is open on another port, and the entry holds no token. Without Node, **Copy setup command** gives the direct form instead, which holds the token and reaches only port 7790:

```
claude mcp add --scope user --transport http chroma-ae http://127.0.0.1:7790/mcp --header "Authorization: Bearer <token>"
```

An existing direct entry for port 7790 is switched to the relay once, when a second After Effects first takes a port past 7790 (it needs Node, and `next_free_port` not turned off). A single After Effects never changes it. Start a new Claude Code session after the switch.

This gives the core toolset: 34 everyday tools, plus three tools that find and run all the others. For every tool listed by name, use the direct form with `--header "X-Chroma-Toolset: full"`, or set `CHROMA_AE_MCP_TOOLSET` to `full` in the relay entry's `env`. It costs about 200,000 tokens of tool schemas with every request.

### Claude Desktop (Chat and Cowork), Cursor, Codex

These can only launch a command, so they use the relay that ships with the panel. For Claude Desktop, open Settings > Developer > Edit Config, add this under `mcpServers`, then quit Claude Desktop from the tray and reopen it:

```json
"chroma-ae": {
  "command": "node",
  "args": ["<CEP extensions>/london.chroma.aemcp/tools/stdio-relay.cjs"],
  "env": { "CHROMA_AE_MCP_TOOLSET": "core" }
}
```

- `<CEP extensions>` is `%APPDATA%\Adobe\CEP\extensions` on Windows (escape backslashes as `\\` in JSON) and `~/Library/Application Support/Adobe/CEP/extensions` on macOS.
- The relay forwards to the same `/mcp` as Claude Code, so every client shares one write queue.
- **From the panel instead:** pick **Desktop** under **Register with** and press **Add to Claude Desktop (core toolset)**. It writes the entry above into `claude_desktop_config.json`, then you quit Claude Desktop from the tray and reopen it. Other servers and other settings are kept.
- The panel's buttons back up each config file as `<file>.chroma-bak` before changing it.

## Toolsets

The full list (199 tools as 143 entries, see [tool families](TOOLS.md#tool-families)) is about 903,000 characters, over 200,000 tokens. So every client gets the `core` toolset by default, Claude Code included: Claude Code 2.1.332 sent every full-list schema with each request (measured). Core is 34 everyday tools plus `ae_search_tools`, `ae_get_tool_schema` and `ae_invoke_tool`, about 73,000 characters, with shortened descriptions that keep every parameter. The other tools are reached through those three.

- **Relay clients** (Desktop, Cursor, Codex): the relay decides when the client connects. With `CHROMA_AE_MCP_TOOLSET` set in the entry's `env`, that value wins (`core` or `full`). With it unset, every client gets `core`, so an existing entry with no `CHROMA_AE_MCP_TOOLSET` line gets `core` after a restart, with no change to the config.
- **The full list in Desktop, Cursor or Codex:** set `CHROMA_AE_MCP_TOOLSET` to `full` in the entry's `env` and restart. The panel never overwrites a value you set. Its **Use the core toolset in Claude Desktop** button pins `core` in the config (backing it up first).
- **Claude Code** gets core too, through the relay or over HTTP, unless its direct entry sends `X-Chroma-Toolset: full` (the switch to the relay carries that over as `CHROMA_AE_MCP_TOOLSET=full`).
- **What the relay records:** one line on its stderr (the host's MCP log) naming the client and the choice, e.g. `toolset core (default core); client "local-agent-mode-chroma-ae"`. It also sends the client's name to the panel, whose [usage log](USAGE-LOG.md) records it (`node panel/tools/usage-report.cjs` shows calls per client).

Why core is the default, and how the two lists differ: [TOOLS.md](TOOLS.md#toolsets-full-and-core).

**Upgrading from 0.7.0:** if you removed `CHROMA_AE_MCP_TOOLSET` from your Claude Desktop entry to list all tools, set it to `full` (`"env": { "CHROMA_AE_MCP_TOOLSET": "full" }`) and restart Desktop. 0.7.0 told you to delete it; later releases give an entry without it the short `core` list.

## While After Effects is closed

The relay answers `tools/list` from the last list the panel served, and calling a tool says to start AE.

- The core list has its own cache file, `relay-tools-core-cache.json`, written the first time the panel serves a core list to the relay.
- Until then a core session answers from the full list's cache, `relay-tools-cache.json` (an upgrade from 0.7.0 already has it), and logs one line saying so.
- With neither cache, `tools/list` returns an error.

Something not connecting: [TROUBLESHOOTING.md](TROUBLESHOOTING.md).
