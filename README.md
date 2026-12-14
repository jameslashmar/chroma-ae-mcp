# chroma-ae-mcp

[![CI](https://img.shields.io/github/actions/workflow/status/jameslashmar/chroma-ae-mcp/ci.yml?branch=main&label=CI&logo=githubactions&logoColor=white)](https://github.com/jameslashmar/chroma-ae-mcp/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/jameslashmar/chroma-ae-mcp?label=release&color=e34e9c)](https://github.com/jameslashmar/chroma-ae-mcp/releases/latest)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-3f4fa1.svg)](LICENSE)
[![After Effects](https://img.shields.io/badge/After%20Effects-2026%20(26.x)-674fa1.svg?logo=adobeaftereffects&logoColor=white)](https://www.adobe.com/products/aftereffects.html)
[![MCP](https://img.shields.io/badge/MCP-2026--07--28-43c0bc.svg)](https://modelcontextprotocol.io/specification/2026-07-28)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B%20%C2%B7%20CEP%2017.7-f37d5b.svg?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![Platform](https://img.shields.io/badge/platform-Windows%20%C2%B7%20macOS-f06465.svg)](#)

[![GitHub stars](https://img.shields.io/github/stars/jameslashmar/chroma-ae-mcp?style=flat&logo=github)](https://github.com/jameslashmar/chroma-ae-mcp/stargazers)
[![GitHub forks](https://img.shields.io/github/forks/jameslashmar/chroma-ae-mcp?style=flat&logo=github)](https://github.com/jameslashmar/chroma-ae-mcp/network/members)
[![Open issues](https://img.shields.io/github/issues/jameslashmar/chroma-ae-mcp.svg)](https://github.com/jameslashmar/chroma-ae-mcp/issues)
[![Last commit](https://img.shields.io/github/last-commit/jameslashmar/chroma-ae-mcp.svg)](https://github.com/jameslashmar/chroma-ae-mcp/commits/main)

## What is this?

An MCP server that lets Claude Code, Claude Desktop, Cursor and Codex drive **Adobe After Effects 2026 and 2027** (AE 26.x and 27.x; installs on 25.0 and later, CEP 12+) safely, alongside a person who is editing live. It runs **inside After Effects** and starts with it, so there is no separate server to install or run.

This is an internal Chroma tool, not a consumer product.

<table>
  <tr>
    <td align="center"><img src="docs/images/panel-log-closed.png" width="240" alt="The panel with the Log closed: session tiles, a reply-time chart, Register with, and Copy setup command"><br><sub>Log closed</sub></td>
    <td align="center"><img src="docs/images/panel-log-open.png" width="240" alt="The panel with the Log open below the tiles, listing recent tool calls and checkpoints"><br><sub>Log open</sub></td>
    <td align="center"><img src="docs/images/panel-log-full.png" width="240" alt="The panel with the Log filling the whole panel"><br><sub>Log filling the panel</sub></td>
  </tr>
</table>

## What it can do

- **Read** the project, comps, layers, effects and keyframes, in bounded, paged calls.
- **Write** values, keyframes, expressions, text, footage and effects. Every write is guarded, one undo step, checkpointed and read back.
- **Look at motion**: render frames, tile them into contact sheets, graph a property's value and speed, and review a comp's animation the way an animator would, with ready easing fixes.
- **Produce versions**: one comp per CSV/JSON row, social reframes to 16:9, 1:1, 4:5 and 9:16, assets dropped in a folder imported into a bin, and saved recipes ("skills") for house rigs and lower thirds.
- **Track and key** inside AE: a sub-pixel point tracker and a measured green-screen key, with nothing extra installed.
- **Composite**: track a plane with 1 to 8 points, stabilize a shot, remove something from it (a freeze, clone or filled-in clean plate, tracked back), make the patch match the shot's colour and grain, check it over time, replace a screen, and let masks and mattes follow a track. All of it is measured from rendered frames. A moving object (a hand, a person) gets its matte from SAM 2.1 run on this machine, in a helper installed only after you agree (about 5.9 GB on Windows with an NVIDIA GPU; nothing is uploaded; see [docs/SEGMENTATION.md](docs/SEGMENTATION.md)). Content-Aware Fill, Roto Brush (Object Matte in AE 2026 and 2027) and Mocha have no scripting; `docs/HANDOVER.md` says what is used instead.
- **Look after the project**: make comps, tidy the Project panel, read and set Project Settings, find, check and replace fonts, find cuts in an edit, and hand the view back to the user (open, select, park the playhead).
- **Build** layers of every kind, precomps, track mattes (AE 23+ layer mattes), shape contents, masks and text animators, align and distribute, and set hundreds of properties in one undo step.
- **Work to sound**: render a comp's audio in the background and read its level, hits, tempo and beats; put markers or pulses on the beats; turn a transcript into VO markers.
- **Deliver**: check a render by importing it back, version shots up to the latest file on disk, build Essential Graphics templates and export MOGRTs, purge unused items, and check a comp against the brief's fonts, brand colours and safe areas.
- **Ask the user** in the chat (never in the panel), with buttons, pictures or ease curves, and remember the project brief and their motion taste.
- **Render** through the render queue or `aerender` in the background (or, only when you agree to it for that render, in Adobe Media Encoder so After Effects stays free), **read and answer popups**, and **save a diagnostics file** when something is stuck.

## Status

**v0.11.0, released 2026-12-14** (signed ZXP on the [v0.11.0 release](https://github.com/jameslashmar/chroma-ae-mcp/releases/tag/v0.11.0)). The panel updates itself from GitHub releases (see [Updates](#updates)).

- **199 tools** in all, 143 entries in the full list (21 [tool families](docs/TOOLS.md#tool-families) stand in for 77 of them). Every client gets the core list of 37 by default: 34 everyday tools plus `ae_search_tools`, `ae_get_tool_schema` and `ae_invoke_tool`, which reach the rest. All of it passes the build, 8,055 unit tests and the ExtendScript lint; CI also runs the in-panel MCP end to end on AE's own Node (17.7.2).
- **New in 0.11.0:** hidden After Effects behind one MCP for agent jobs, Windows only (`ae_fleet`; see [Fleet](#several-hidden-after-effects-fleet)); aerender on Windows starts with any number of CEP extensions; the panel no longer shows a false "Connected" in a second After Effects and names the open project; and an off-by-default `next_free_port` setting. Notes: [docs/releases/0.11.0.md](docs/releases/0.11.0.md).
- **In 0.10.1:** After Effects 2027 on macOS reads popups again (the main window was taken for one). Notes: [docs/releases/0.10.1.md](docs/releases/0.10.1.md).
- **In 0.10.0:** planar tracking and object removal on real footage, automatic roto with SAM 2.1 (`ae_segment`, run on this machine), objects picked by name in Cryptomatte passes, custom effects that hold a rig's controls (`ae_rig_effect`), and everything the MCP writes for a project in one `Chroma/MCP` folder. Notes: [docs/releases/0.10.0.md](docs/releases/0.10.0.md).
- **In 0.9.1:** questions are asked in the chat, never in the panel, and a popup that no Chroma call raised (your own work, another script or plug-in) is left to you (#31). Adding to the render queue with a template the machine doesn't have no longer leaves a stray item behind.
- **In 0.9.0:** other Chroma products, Gulp first, plug in with their own actions and skills (`ae_products`, `ae_product_call`; see [Other Chroma products](#tools)). Gulp's side ships in Gulp 2.2.0.
- **In 0.8.0:** write outcomes and idempotency keys, `ae_plan`, popups answered as they appear, MCP 2026-07-28 with Skills over MCP (`/chroma-ae:<skill>` in Claude Code), and a Code Mode switch.
- **Live-tested:** 0.11.0 passed the full smoke run on its final code on Windows in After Effects 26.3 (623 of 623 checks) and on macOS in 26.0 (622 of 622), and earlier in 26.2.1 (631 of 631) and 27.0.1 (634 of 634); the relay routing, a Premiere Pro Dynamic Link session and the macOS process lookup changes are not tested live. Each release up to 0.10.0 on AE 26.3 on Windows (0.8.0 also on AE 27.0), with the full smoke run as live evidence; 0.9.0 also in a joint test against Gulp. 0.10.1 changes only the macOS side and passed the full smoke run in After Effects 27.0.1 on macOS, where a real popup was also read and answered; 0.9.0 ran on macOS in After Effects 26.3 (status, project reads, scripts, the render queue, snapshots). The unit tests pass on macOS in CI.
- Known issue: some background `aerender` jobs never start rendering; they now fail cleanly after 3 attempts. On Windows the aerender tools start aerender so that CEP extensions do not load in its engine (see [Troubleshooting](#troubleshooting)); only if that setup fails and 6 or more extensions start by themselves do they refuse straight away. `ae_render_queue_render` then renders inside After Effects (which locks its UI until the render ends), or, if you say yes when asked, queues the saved project in Adobe Media Encoder (`engine: media_encoder`; After Effects stays free, you check the preset in Media Encoder and press Start, and Media Encoder reports no progress back).

Test details, what is open and what each release added: [docs/ROADMAP.md](docs/ROADMAP.md).

## Roadmap

Several items come from [premiere-pro-mcp](https://github.com/leancoderkavy/premiere-pro-mcp) (MIT), which solved the same problems for Premiere; details and reasons are in [docs/ROADMAP.md](docs/ROADMAP.md).

**Next**
- [ ] VoxMark through `ae_product_call` (transcribe, import and export SRT), to the same contract as Gulp.
- [ ] Tool groups by name: `CHROMA_AE_MCP_TOOLSET=core,render,captions` and an explicit tool list, refusing unknown names at startup.
- [ ] A render started inside AE that can be stopped, and a guard against long H.264 renders in AE (both seen in the 0.7.0 live check).
- [ ] The rest of the 0.7.0 live checklist.

**0.10.0: delivery checks**
- [ ] `ae_verify_render` compares sampled frames of the render with the comp (black or stale frames, lost alpha, gamma shifts, wrong output module).
- [ ] A broadcast-safe check: luma outside 16–235, chroma over EBU R103, and where in the frame.
- [ ] Codec and colour tags read from MP4/MOV files without ffprobe (ProRes 4444 vs 422, `colr` primaries and transfer).
- [ ] Exported MOGRTs opened and their controls checked against Essential Graphics.

**Later**
- [ ] A watcher for Cinema 4D and render output folders that offers `ae_version_footage` when a new version lands.
- [ ] `ae_can_execute`: check one call (schema, busy, render gate, guard) without running it.
- [ ] macOS: popup reading and a live run on a Mac (CI now builds and tests on macOS).

---

## Install (users)

1. **Install the ZXP.** Download `chroma-ae-mcp-<version>.zxp` from the latest release and install it with the [aescripts ZXP Installer](https://aescripts.com/learn/zxp-installer/) (or Anastasiy's). The certificate is self-signed ("Chroma AE MCP"), so expect a one-time warning.
2. **Start After Effects.** The MCP service starts by itself, invisibly, about 30 s after launch.
3. **Open Window > Extensions > Chroma AE MCP.** The panel should show **Connected** (pictured above).
4. **Set up your AI.** Under **Register with**, pick one: **Code** (Claude Code), **Desktop** (Claude Desktop), **Cursor** or **Codex**. **Copy** then puts that one's setup on the clipboard, and the line under the button says where it goes: a terminal command for Claude Code and Codex, or an entry to add inside `"mcpServers"` in the config file for Claude Desktop and Cursor. Pick the next one and copy again for each AI you use. Once an AI is set up, **Register with** twirls closed and lists what is set up; click it to open it again.
5. **Restart the client** (in Claude Code, `/mcp`). The `ae_*` tools appear.

**What you need:** Claude Code needs nothing but AE: the MCP runs on the Node built into AE's CEP. Claude Desktop, Cursor and Codex go through a small stdio relay, which needs Node 16 or later on the machine.

**The panel** shows this session's tool calls, queue, errors, median reply time and checkpoints, and a chart of the last 20 reply times. The header names the project open in this After Effects (`Untitled project` until it is saved; hover for the full path). The **Log** lists each tool call and checkpoint, and the service's own events (started, token loaded, warnings), newest first, with the raw service log inside it. From 600 px wide the panel has two columns with the Log always open on the right. In one column the Log sits below the tiles and opens by itself when there is room; the corner-arrows button makes it fill the panel, and clicking it again puts the tiles back. When space runs out the chart is hidden first.

**Stop / Start**, left of the status badge, switches this After Effects' MCP off and on.
- **Stopped**, the badge reads Stopped. Every tool call that would touch AE is refused before it runs, and the agent is told you stopped it and to wait for Start.
- A call already running finishes first; calls waiting behind it are refused.
- The port stays with this AE, so agents get that message rather than "can't connect".
- Each AE launch starts with the MCP on.

**The gear** in the panel's header opens **New token**, **Save diagnostics**, **Check for updates**, **Code Mode for Claude Code** and the version. It works with the arrow keys and Escape.

**Code Mode for Claude Code** (experimental, off by default) is a switch for [Claude Code's Code Mode](https://code.claude.com/docs/en/code-mode), in which Claude writes JavaScript that makes several tool calls in one step instead of one call at a time.
- **What it changes:** it adds or removes `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE` in the `env` block of Claude Code's `settings.json` (`~/.claude`, or `CLAUDE_CONFIG_DIR`). Nothing else in the file is touched, and the first change backs the file up as `settings.json.chroma-bak`.
- **Where it applies:** Claude Code terminal sessions started after the switch, on Claude Code 2.1.323 or later. Not the Desktop app or VS Code.
- **What it's good for:** with this MCP, a repetitive job (many layers, a batch of reads) runs as a few pieces of code instead of dozens of tool calls. Every call is still guarded and queued by the server as usual. Actions that change something (New token, Clear render lock) ask first in a dialog inside the panel, with Cancel selected.

### Updates

<img src="docs/images/panel-update.png" width="240" align="right" alt="The panel with an update bar at the top: v0.4.2 is out, You have v0.4.1, with What's new and Update buttons">

The panel checks GitHub for a newer release when it opens, and again when you click **Check for updates** in the gear menu. When there is one, a bar at the top says so:

- **What's new** opens the release notes in your browser.
- **Update** downloads the release's `.zxp` to your Downloads folder, checks it against the release's SHA256 (nothing is installed if it doesn't match), and opens it, so the ZXP installer registered for `.zxp` files (the aescripts ZXP Installer, or Anastasiy's) installs it.
- **Restart After Effects** when the installer finishes.

Coming from 0.4.0, which has no update button, install 0.4.1 by hand once.

<br clear="right">

**The token** belongs to this machine and survives restarts. **New token** in the gear menu replaces it (after you confirm), and Claude Code's user-scope `chroma-ae` entry is registered again automatically. The relay clients read the token themselves and need nothing.

### Registering by hand

**Claude Code.** **Copy setup command** in the panel gives this, to paste into a terminal:

```
claude mcp add --scope user --transport http chroma-ae http://127.0.0.1:7790/mcp --header "Authorization: Bearer <token>"
```

This gives the core toolset: 34 everyday tools, plus three tools that find and run all the others. For every tool listed by name, add `--header "X-Chroma-Toolset: full"`. It costs about 200,000 tokens of tool schemas with every request.

**Claude Desktop (Chat and Cowork), Cursor, Codex.** These can only launch a command, so they use the relay that ships with the panel. For Claude Desktop, open Settings > Developer > Edit Config, add this under `mcpServers`, then quit Claude Desktop from the tray and reopen it:

```json
"chroma-ae": {
  "command": "node",
  "args": ["<CEP extensions>/london.chroma.aemcp/tools/stdio-relay.cjs"],
  "env": { "CHROMA_AE_MCP_TOOLSET": "core" }
}
```

- `<CEP extensions>` is `%APPDATA%\Adobe\CEP\extensions` on Windows (escape backslashes as `\\` in JSON) and `~/Library/Application Support/Adobe/CEP/extensions` on macOS.
- The relay forwards to the same `/mcp` as Claude Code, so every client shares one write queue.
- **Toolsets.** The full list (199 tools as 143 entries, see [tool families](docs/TOOLS.md#tool-families)) is about 903,000 characters, over 200,000 tokens. Every client gets the `core` toolset by default, Claude Code included: Claude Code 2.1.332 sent every full-list schema with each request (measured). Core is 34 everyday tools plus `ae_search_tools`, `ae_get_tool_schema` and `ae_invoke_tool`, about 73,000 characters, with shortened descriptions that keep every parameter. The other tools are reached through those three. In the panel, pick **Desktop** under **Register with** and press **Add to Claude Desktop (core toolset)**: it writes the entry above into `claude_desktop_config.json` (the file is backed up as `claude_desktop_config.json.chroma-bak` first, other servers and other settings are kept), then quit Claude Desktop from the tray and reopen it. The relay decides when the client connects. With `CHROMA_AE_MCP_TOOLSET` set in the entry's `env`, that value wins (`core` or `full`). With it unset, every client gets `core`. So an existing entry with no `CHROMA_AE_MCP_TOOLSET` line gets `core` after a restart, with no change to the config; the panel's **Use the core toolset in Claude Desktop** button pins it in the config anyway (it backs up the config first). To get the full list in Desktop, Cursor or Codex, set `CHROMA_AE_MCP_TOOLSET` to `full` in the entry's `env` and restart; the panel never overwrites a value you set. Claude Code connects over HTTP and gets core too, unless its entry sends `X-Chroma-Toolset: full`. The relay writes one line to its stderr (the host's MCP log) naming the client and the choice, e.g. `toolset core (default core); client "local-agent-mode-chroma-ae"`, and sends the client's name to the panel, whose usage log records it (`node panel/tools/usage-report.cjs` shows calls per client). The details are in [docs/TOOLS.md](docs/TOOLS.md).
- **When upgrading from 0.7.0 (paste into the release notes):** if you removed `CHROMA_AE_MCP_TOOLSET` from your Claude Desktop entry to list all tools, set it to `full` (`"env": { "CHROMA_AE_MCP_TOOLSET": "full" }`) and restart Desktop. 0.7.0 told you to delete it; this release gives an entry without it the short `core` list.
- While AE is closed the relay answers `tools/list` from the last list the panel served (the core list has its own cache file, `relay-tools-core-cache.json`, written the first time the panel serves a core list to the relay; until then a core session answers from the full list's cache `relay-tools-cache.json`, which an upgrade from 0.7.0 already has, and logs one line saying so; with neither cache, `tools/list` returns an error), and calling a tool says to start AE.
- The panel's buttons back up each config file as `<file>.chroma-bak` before changing it.

---

## How it works

```
Claude Code ───────────HTTP /mcp (Bearer)──► london.chroma.aemcp.service   (hidden CEP extension, starts with AE)
Claude Desktop, Cursor,                       ├─ MCP endpoint (stateless JSON-RPC, no SDK: AE's Node 17 is too old for it)
Codex ──stdio──► tools/stdio-relay.cjs ───┘   ├─ single-writer queue · guard · quarantine · receipts · checkpoints
                                              ├─ questions for the user (ae_ask_user), asked in the chat
                                              ├─ Node side: PNG and audio decode and analysis, aerender jobs, popups, asset watcher
                                              └─ evalScript ──► host/core.jsx + host/ext/*.jsx (ExtendScript)
                                            london.chroma.aemcp.panel   (Window > Extensions: status, log, register, questions, diagnostics)
```

**Why a thin guarded listener?** AE's ExtendScript DOM is complete, so `ae_run_jsx` can do almost anything. The typed tools exist where they add something `ae_run_jsx` cannot:
- verification (read-back, stale-frame checks, pixel checks);
- safety (guard, checkpoints, undo hygiene);
- a known AE trap, encoded once;
- large bounded reads;
- work ExtendScript can't do at all (pixel analysis, tracking, background renders).

## Safety

- **Every write names the project and comp it expects**, and is refused if AE has something else open.
- **One undo step per write**, with an automatic checkpoint copy of the `.aep` first and a read-back receipt after.
- **A write that times out is quarantined**: nothing more is written until someone checks and calls `ae_acknowledge`.
- **Popups are never suppressed**, AE is never killed mid-script, and the bridge only answers localhost with the token.

Full details, including what can't be undone: [docs/SAFETY.md](docs/SAFETY.md).

## Tools

199 tools, from reads and writes to planar tracking, object segmentation (SAM 2.1, run on this machine), captions (standards, QA, export and transcription), batch renders and delivery checks, plus Chroma's motion-director guidance and the `captions` guidance as MCP prompts and resources (`motion_director`, `motion_review`, `captions`). Clients on MCP 2026-07-28, such as Claude Code, also get seven skills over MCP (`/chroma-ae:<skill>`), see [docs/SKILLS.md](docs/SKILLS.md). The full list: [docs/TOOLS.md](docs/TOOLS.md).

**Other Chroma products.** Products such as Gulp publish their own actions and skills; chroma-ae finds them, lists them with `ae_products` and runs them with `ae_product_call`, with the same guard, checkpoint, queue, receipt and quarantine as its own writes, and serves their skills over MCP next to its own. The contract a product follows: [docs/PRODUCT-AUTOMATION.md](docs/PRODUCT-AUTOMATION.md).

**Output format and waiting.** Tool results are compact JSON (no indentation), which keeps them small for the model. To follow a render, call `ae_render_queue_render_status` or `ae_aerender_status` once with `wait_seconds` (0-30): it answers when the job changes or an output file appears, instead of you polling.

## Usage log

The server keeps a small local log of tool use, so you can see which tools are used, which fail and what the agent had to do by hand. One JSON line per tool call goes to `<data dir>/usage/usage-YYYY-MM.jsonl` (`%LOCALAPPDATA%\chroma-ae-mcp` on Windows, `~/Library/Application Support/chroma-ae-mcp` on macOS): the time, the tool name, how long it took, whether it worked and, if not, the error kind and a short message, plus the toolset and the client name. The message is cleaned first: quoted names and values become `"…"`, file paths become `<path>` and long numbers become `#`. A tool that returns `ok: false` without an error (many do) is logged as `result_ok: false` with its code and a cleaned message, and the report counts it as a failure. For `ae_run_jsx` it also keeps the `label` you or the agent wrote (not the code, only its length), and for `ae_search_tools` the query as typed, the group, the number of hits and the best hit's name and score. Calls that waited on purpose (`wait_seconds`) also record the wait time. Those labels and queries are your own project wording, so the report starts with a line saying it is not for pasting publicly. No other arguments and no results are recorded. The log never leaves your machine, and it keeps the current month and the 3 before it, and older files are deleted. Set `CHROMA_AE_MCP_USAGE_LOG=off` in the service's environment to turn it off.

Every line also has `result_chars`, the size of the text returned to the client (a number, never the text), so the report can show which tools send the biggest results.

Read it with `node panel/tools/usage-report.cjs [--days 7] [--dir <usage dir>]`: calls per day, top tools, failures, slowest tools, what `ae_run_jsx` was used for, searches that found nothing or only a weak match, and refusals while AE was busy.

## Several hidden After Effects (fleet)

Run several hidden After Effects behind one MCP front door, to run agent jobs in parallel or to keep agents off the one you are editing. Windows only. Start it with `node "%APPDATA%\Adobe\CEP\extensions\london.chroma.aemcp\tools\fleet.cjs" --count 2`. See [docs/FLEET.md](docs/FLEET.md).

## Develop

Building, the dev install, releasing and QA are in [docs/DEVELOP.md](docs/DEVELOP.md). Read `CLAUDE.md` and `docs/BUILDERS.md` before writing code.

---

## Troubleshooting

- **Tools fail with `unreachable`:** is AE running and the service up? The panel shows Connected, and `curl -H "Authorization: Bearer <token>" http://127.0.0.1:7790/health` answers. The service starts about 30 s after AE launches.
- **401 errors:** the token was regenerated. Pick **Code** under Register with, click **Copy setup command** and paste it into a terminal again.
- **401 errors in the Microsoft Store build of Claude Desktop:** a Store app (an MSIX package) gets a private overlay of AppData, so its relay can read an old copy of the token at `%LOCALAPPDATA%\Packages\<package>\LocalCache\Local\chroma-ae-mcp\token` instead of the file After Effects writes. Regenerating the token or restarting AE does not change that copy. The service now rewrites such a copy itself (only if it already exists) when it starts, when the token is regenerated, and when it rejects a request, and the log says `Updated the out-of-date token copy ...`. If the error stays: quit Claude Desktop from the tray, rename that `chroma-ae-mcp` folder to `chroma-ae-mcp.old`, and reopen Claude Desktop. Keep `chroma-ae` in `claude_desktop_config.json`.
- **Something is stuck:** click **Save diagnostics** in the gear menu (or ask for `ae_diagnostics`) and read the file it names: it says which eval is in flight, for how long, and which popup is open.
- **A call is refused with 'After Effects is busy':** a popup, a script or a render holds AE. Call `ae_status` (answers within 10 s, names the popup), answer the popup under the dialog rules, don't retry in a loop. Nothing was sent and nothing is quarantined.
- **'Not reachable':** run `node panel/tools/relay-diagnose.cjs` (exit 0 fine, 2 wrong, `--json` available). Codes: `no_token`, `panel_not_installed`, `ae_not_running`, `only_unsupported_ae`, `debug_mode_off` (development install only), `service_down`, `port_other_program`, `token_rejected`, `store_app_token_copy`, `other_ae_holds_port`, `service_busy`.
- **Premiere Pro or Media Encoder with linked comps:** their Dynamic Link starts a hidden After Effects (no window) to render the comps. The service doesn't start in it, so it can't take port 7790 from the After Effects on screen. `service.log` says "Dynamic Link copy of After Effects (...): Chroma AE MCP service not started". On Windows it is spotted by its parent process, `dynamiclinkmanager.exe`; the macOS check works the same way but hasn't been seen live yet.
- **Two After Effects versions running:** the first to start keeps port 7790. The other panel shows 'Other AE has the connection (2025)' and `service.log` names the owner.
- **`CHROMA_AE_MCP_DIAGNOSE=off`** (old one-line relay text) or `quick` (no process probes).
- **Port 7790 is busy:** the service retries every 5 s and never starts a second server. Check that an old AE instance isn't still running.
- **aerender and CEP extensions (Windows):** aerender's engine loads every auto-starting CEP extension and, on the machine where this was measured, exited during the start with 6 or more. The tools therefore start aerender so that CEP extensions do not load in its engine: while a render runs they keep a mirror folder (`aerender-mirror` in the data folder) of junctions to your real Common Files and profile folders, with an empty `Adobe\CEP\extensions`, and start aerender with the Common Files and profile environment variables pointing at it. The mirror is removed when the last aerender job has ended (only the junctions and the files it copied; a file After Effects wrote into it is left and listed as `cep_isolation_left` on the job). Nothing on disk is changed outside the data folder, and the job shows `cep_isolated`. Set `CHROMA_AE_MCP_AERENDER_PLAIN_ENV=1` to switch this off and start aerender as before. When the mirror cannot be built, or it is switched off, and 6 or more extensions start by themselves, the tools refuse with `too_many_cep_extensions`: render in AE (`ae_render_queue_render`), use Media Encoder, or turn off auto-starting extensions you don't need. If aerender is known to work on your machine, the agent can pass `allow_many_cep_extensions: true`.
- **Windows Firewall prompt when rendering:** `aerender` starts a background AE. Renders don't need network access, so cancelling the prompt is fine.
- **The ZXP installer can't parse the package:** `ExtensionManifest Version` must be the manifest *schema* version (7.0), not the CEP version (12.0).
- **Blank panel or JavaScript errors:** open `http://localhost:8097` (service) or `8096` (panel) in Chrome or Edge.

## Docs

- `docs/TOOLS.md`: every tool by group, the motion guidance, and where the MCP keeps its files.
- `docs/SKILLS.md`: the skills served over MCP (MCP 2026-07-28), how Claude Code loads them, and how to add one.
- `docs/PRODUCT-AUTOMATION.md`: the contract between chroma-ae and other Chroma products (Gulp, VoxMark): their manifest, the CEP events, deadlines, write outcomes and skills.
- `docs/SAFETY.md`: the safety model in full, and the outside programs a tool may use, each only with your OK.
- `docs/SEGMENTATION.md`: object segmentation with SAM 2.1: when to use it, installing and removing the helper, disk and GPU needs, privacy, limits and troubleshooting.
- `docs/FLEET.md`: running several hidden After Effects behind one MCP (Windows).
- `docs/DEVELOP.md`: building, releasing and QA.
- `docs/LIVE-EVIDENCE.md`: the live After Effects report every pull request that changes AE code must carry.
- `docs/ROADMAP.md`: test status, open items and what each release added.
- `SPEC.md`: the original design.
- `CLAUDE.md`: the ExtendScript and CEP rules every change must follow, and how to verify a change.
- `docs/BUILDERS.md`: how to add a tool group, with the AE 26 behaviour we have measured. Read it before writing code.
- `docs/FEATURES.md`: the full feature list, the gaps, and what to borrow.
- `docs/V02-PANEL-MCP.md`: how the MCP runs inside the panel.
- `docs/QA-HARNESS.md`: the QA harness plan.
- `docs/CI-RUNNER.md`: setting up the self-hosted runner with After Effects.
- `docs/HANDOVER.md`: notes from the 0.3.0 and 0.4 work, waves 1 to 5 included: what each package added, how it was checked, the AE behaviours relied on but not measured, what is impossible by script and what is used instead, and what was left open.

## Credits

Ideas and small pieces are borrowed (MIT) from [Engine-Room-Games/after-effects-mcp](https://github.com/Engine-Room-Games/after-effects-mcp) and [JUNKDOGE-JOE/after-effects-mcp](https://github.com/JUNKDOGE-JOE/after-effects-mcp). See `ATTRIBUTION.md`.

## License

Copyright (c) 2026 Chroma Studios. Licensed under the GNU Affero General Public License v3.0 (`AGPL-3.0-only`); see `LICENSE`. If you distribute a modified version, or run one for others over a network, you must make its source available under the same licence. Code borrowed from other projects keeps its MIT licence; the notices are in `ATTRIBUTION.md`.
