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

- **Read and write** the project, comps, layers, effects, keyframes, expressions and text. Every write is guarded, one undo step, checkpointed and read back.
- **Build** layers of every kind, precomps, mattes, shapes, masks and text animators, with hundreds of properties set in one undo step.
- **Look at motion**: render frames and contact sheets, graph a property's value and speed, and review a comp's animation the way an animator would, with ready easing fixes.
- **Track, key and composite**: point and planar tracking, stabilizing, object removal, screen replacement, green-screen keys (Keylight, or CorridorKey on your NVIDIA GPU), and mattes from SAM 3 or SAM 2.1 run on this machine.
- **Produce versions**: one comp per data row, social reframes, and saved recipes for house rigs and lower thirds.
- **Work to sound, deliver and render**: beats and VO markers, render checks, MOGRTs, and renders through the render queue, aerender or Media Encoder.
- **Ask you** in the chat, and read and answer After Effects popups.

All of it in detail, with every tool by group: [docs/TOOLS.md](docs/TOOLS.md).

## Install

1. **Install the ZXP** from the [latest release](https://github.com/jameslashmar/chroma-ae-mcp/releases/latest) with the [aescripts ZXP Installer](https://aescripts.com/learn/zxp-installer/) (or Anastasiy's). The certificate is self-signed, so expect a one-time warning.
2. **Start After Effects.** The MCP service starts by itself about 30 s later.
3. **Open Window > Extensions > Chroma AE MCP.** It should show **Connected**.
4. **Under Register with**, pick your AI (Claude Code, Claude Desktop, Cursor or Codex), click **Copy**, and paste it where the line under the button says.
5. **Restart the client** (in Claude Code, `/mcp`). The `ae_*` tools appear.

Claude Code, Claude Desktop, Cursor and Codex go through a small relay that needs Node 18 or newer; without Node, Claude Code is registered directly with the token and reaches only the first After Effects. The panel's controls, updates, the token, registering by hand and toolsets: [docs/INSTALL.md](docs/INSTALL.md).

## Status

**v0.14.0** (2026-12-20; see the [releases](https://github.com/jameslashmar/chroma-ae-mcp/releases)). The panel [updates itself](docs/INSTALL.md#updates) from GitHub releases.

- **201 tools.** Every client gets a core list of 37 by default, and three of them (`ae_search_tools`, `ae_get_tool_schema`, `ae_invoke_tool`) reach the rest. 8,969 unit tests and the ExtendScript lint pass, and CI runs the in-panel MCP end to end on AE's own Node (17.7.2).
- **New in 0.14.0:** AI keying with CorridorKey 2.0 (`ae_key`, run on your NVIDIA GPU; you install it in the panel and accept its licence there), and **Move** for the panel's AI models folder, so SAM and CorridorKey can go to another drive without installing again. [Notes](docs/releases/0.14.0.md), [KEYING.md](docs/KEYING.md).
- **New in 0.13.0:** tools that check the picture and say so when it is wrong (`picture_check_failed`, `not_verified`), a screen insert refused when its corners are off the screen or its track is too weak, `ae_screen_draft` (a rectangle with four nulls you seat on the screen), masks in comp pixels with a proof image, and fills that are measured. [Notes](docs/releases/0.13.0.md).
- **Also in 0.13.0 (0.12.0 was not released on its own):** SAM 3 in the panel's SAM section, SAM on the GPU the install chose, and a second After Effects on the same computer takes the next free port by default (`"next_free_port": false` turns it off), and Claude Code is registered through the relay so each chat reaches the right one. [Notes](docs/releases/0.12.0.md).
- **New in 0.11.0:** hidden After Effects behind one MCP for agent jobs ([fleet](#several-hidden-after-effects-fleet), Windows only), aerender on Windows with any number of CEP extensions, no false "Connected" in a second After Effects, and an off-by-default `next_free_port` setting. [Notes](docs/releases/0.11.0.md).
- **Live-tested** for 0.14.0 on its final code (`e98656c`) on Windows in After Effects 26.3 (672 of 672 checks, 13 skipped), with CorridorKey run on an RTX 5090 and an RTX 4090 and the AI models folder moved to another drive and back. Cards under 24 GB are untested. [Notes](docs/releases/0.14.0.md#tested).
- **Live-tested** for 0.13.0 on its final code (`49678a9`) on Windows in After Effects 26.3 (669 of 669 checks, 13 skipped), and before a review's fixes on `5fcd544` on Windows in After Effects 27.0 (683 of 683 checks, 5 skipped) and, on `87f7c4c` (`5fcd544` differs only in the occlusion re-judge's overscan fix), in After Effects 2026 (680 of 680, 8 skipped), with Ask first off and renders in After Effects. The smoke plates are synthetic; the occlusion check and the fills were also run by hand on real footage (U-Haul Walk, Laptop, License Plate, Picture Frame, Markers On Sticks): the occlusion and texture thresholds were tuned on them, the others are first values from synthetic plates. Not run: macOS, After Effects 2025. [Notes](docs/releases/0.13.0.md#tested).
- For 0.12.0, on its final code (`8fc8871`): on Windows in After Effects 27.0 (634 of 634 checks, 6 skipped); before `main` was merged in, also on Windows 11 in After Effects 27.0.1 (634 of 634 checks, 6 skipped), run on port 7791 in a second After Effects beside another After Effects on 7790. Also run live: two After Effects of the same version, Claude Desktop through the relay, no Node, and Premiere Pro 2026 Dynamic Link beside a second After Effects. Not run: macOS, Cursor and Codex. [Notes](docs/releases/0.12.0.md#tested).
- For 0.11.0, on its final code: on Windows in After Effects 26.3 (623 of 623 checks) and on macOS in 26.0 (622 of 622).

Earlier releases and what each was tested on: [docs/RELEASES.md](docs/RELEASES.md). Known issues: [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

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

AE's ExtendScript DOM is complete, so `ae_run_jsx` can do almost anything. The typed tools exist where they add something it cannot: read-back, stale-frame and pixel checks; the guard, checkpoints and undo hygiene; known AE traps encoded once; large bounded reads; and work ExtendScript can't do at all (pixel analysis, tracking, background renders).

## Safety

- **Every write names the project and comp it expects**, and is refused if AE has something else open.
- **One undo step per write**, with an automatic checkpoint copy of the `.aep` first and a read-back receipt after.
- **A write that times out is quarantined**: nothing more is written until someone checks and calls `ae_acknowledge`.
- **Popups are never suppressed**, AE is never killed mid-script, and the bridge only answers localhost with the token.

Full details, including what can't be undone: [docs/SAFETY.md](docs/SAFETY.md).

## Several hidden After Effects (fleet)

Run several hidden After Effects behind one MCP front door, to run agent jobs in parallel or to keep agents off the one you are editing. Windows only. Start it with `node "%APPDATA%\Adobe\CEP\extensions\london.chroma.aemcp\tools\fleet.cjs" --count 2`. See [docs/FLEET.md](docs/FLEET.md).

## Usage log

The server logs each tool call on this machine (tool, time, outcome, size and client; no arguments and no results), so you can see which tools are used and which fail. It never leaves the machine, and `CHROMA_AE_MCP_USAGE_LOG=off` turns it off. What it records and how to read it: [docs/USAGE-LOG.md](docs/USAGE-LOG.md).

## Troubleshooting

- **Tools fail with `unreachable`:** check that the panel shows Connected. The service starts about 30 s after After Effects.
- **401 errors:** the token was regenerated. A Claude Code entry that goes through the relay needs nothing; for a direct entry, copy the setup command from the panel again.
- **Something is stuck:** click **Save diagnostics** in the gear menu. The file says which call is in flight and which popup is open.

Everything else, from the Store build of Claude Desktop to aerender and CEP extensions: [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

## Roadmap

Next: tool groups by name, a render in After Effects that can be stopped, and delivery checks (sampled-frame render checks, broadcast-safe levels, codec tags read without ffprobe). Several items come from [premiere-pro-mcp](https://github.com/leancoderkavy/premiere-pro-mcp) (MIT). The full list, with what is open: [docs/ROADMAP.md](docs/ROADMAP.md).

## Docs

**Using it**
- [INSTALL.md](docs/INSTALL.md): installing, the panel's controls, updates, the token, registering by hand and toolsets.
- [TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md): connecting, tokens, stuck calls, several After Effects, rendering.
- [TOOLS.md](docs/TOOLS.md): what it can do, every tool by group, the motion guidance, and where the MCP keeps its files.
- [SKILLS.md](docs/SKILLS.md): the skills served over MCP (MCP 2026-07-28), how Claude Code loads them, and how to add one.
- [SAFETY.md](docs/SAFETY.md): the safety model in full, and the outside programs a tool may use, each only with your OK.
- [SEGMENTATION.md](docs/SEGMENTATION.md): object segmentation with SAM 3 and SAM 2.1: installing the helper, moving the AI models folder, disk and GPU needs, privacy and limits.
- [KEYING.md](docs/KEYING.md): AI keying with CorridorKey (`ae_key`): installing it and accepting its licences, hints, colour, GPUs, security notes and limits.
- [FLEET.md](docs/FLEET.md): several hidden After Effects behind one MCP (Windows).
- [USAGE-LOG.md](docs/USAGE-LOG.md): the local log of tool use.
- [RELEASES.md](docs/RELEASES.md): what each release added and what it was tested on.

**Building on it**
- [DEVELOP.md](docs/DEVELOP.md): building, the dev install, releasing and QA.
- `CLAUDE.md`: the ExtendScript and CEP rules every change must follow, and how to verify a change.
- [BUILDERS.md](docs/BUILDERS.md): how to add a tool group, with the AE 26 behaviour we have measured. Read it before writing code.
- [LIVE-EVIDENCE.md](docs/LIVE-EVIDENCE.md): the live After Effects report every pull request that changes AE code must carry.
- [PRODUCT-AUTOMATION.md](docs/PRODUCT-AUTOMATION.md): the contract between chroma-ae and other Chroma products (Gulp, VoxMark).
- [QA-HARNESS.md](docs/QA-HARNESS.md) and [CI-RUNNER.md](docs/CI-RUNNER.md): the QA harness, and the self-hosted runner with After Effects.

**Background**
- [ROADMAP.md](docs/ROADMAP.md): open items and what was done up to 0.9.1.
- [FEATURES.md](docs/FEATURES.md): the full feature list, the gaps, and what to borrow.
- `SPEC.md`: the original design. [V02-PANEL-MCP.md](docs/V02-PANEL-MCP.md): how the MCP runs inside the panel.
- [HANDOVER.md](docs/HANDOVER.md): notes from the 0.3.0 and 0.4 work, waves 1 to 5: what each package added, how it was checked, what is impossible by script and what is used instead.

## Credits

Ideas and small pieces are borrowed (MIT) from [Engine-Room-Games/after-effects-mcp](https://github.com/Engine-Room-Games/after-effects-mcp) and [JUNKDOGE-JOE/after-effects-mcp](https://github.com/JUNKDOGE-JOE/after-effects-mcp). See `ATTRIBUTION.md`.

## License

Copyright (c) 2026 Chroma Studios. Licensed under the GNU Affero General Public License v3.0 (`AGPL-3.0-only`); see `LICENSE`. If you distribute a modified version, or run one for others over a network, you must make its source available under the same licence. Code borrowed from other projects keeps its MIT licence; the notices are in `ATTRIBUTION.md`.
