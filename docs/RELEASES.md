# Releases

What each release added and what it was tested on. The full notes are on each [GitHub release](https://github.com/jameslashmar/chroma-ae-mcp/releases), and from 0.10.0 also in [releases/](releases/). Releases before 0.8.0 are listed in [ROADMAP.md](ROADMAP.md#done).

## What each release added

- **0.13.0** (2026-12-14): tools that check the picture and say so when it is wrong (`picture_check_failed`, `not_verified`; the write is kept), a screen insert refused when its corners are off the screen or its track is too weak or ended early, `ae_screen_draft` (a rectangle with four nulls the user seats, 200 tools), masks and paths in comp pixels with a proof image, a matte edge check, and fills measured against their surroundings. Notes: [releases/0.13.0.md](releases/0.13.0.md).
- **0.12.0** (2026-12-14): a second After Effects on the same computer takes the next free port by default (`"next_free_port": false` turns it off), and Claude Code is registered through the relay so each chat reaches the right one; `qa/ci-live.mjs` reads the log of the service it talks to. Notes: [releases/0.12.0.md](releases/0.12.0.md).
- **0.11.0** (2026-12-14): hidden After Effects behind one MCP for agent jobs, Windows only (`ae_fleet`, see [FLEET.md](FLEET.md)); aerender on Windows starts with any number of CEP extensions; the panel no longer shows a false "Connected" in a second After Effects, and names the open project; and an off-by-default `next_free_port` setting. Notes: [releases/0.11.0.md](releases/0.11.0.md).
- **0.10.1** (2026-12-09): After Effects 2027 on macOS reads popups again (the main window was taken for one). Notes: [releases/0.10.1.md](releases/0.10.1.md).
- **0.10.0** (2026-12-07): planar tracking and object removal on real footage, automatic roto with SAM 2.1 (`ae_segment`, run on this machine), objects picked by name in Cryptomatte passes, custom effects that hold a rig's controls (`ae_rig_effect`), and everything the MCP writes for a project in one `Chroma/MCP` folder. Notes: [releases/0.10.0.md](releases/0.10.0.md).
- **0.9.1** (2026-11-30): questions are asked in the chat, never in the panel, and a popup that no Chroma call raised (your own work, another script or plug-in) is left to you (#31). Adding to the render queue with a template the machine doesn't have no longer leaves a stray item behind.
- **0.9.0** (2026-11-29): other Chroma products, Gulp first, plug in with their own actions and skills (`ae_products`, `ae_product_call`; see [PRODUCT-AUTOMATION.md](PRODUCT-AUTOMATION.md)). Gulp's side ships in Gulp 2.2.0.
- **0.8.0** (2026-11-28): write outcomes and idempotency keys, `ae_plan`, popups answered as they appear, MCP 2026-07-28 with Skills over MCP (`/chroma-ae:<skill>` in Claude Code), and a Code Mode switch.

## What each release was tested on

- **0.12.0:** the full smoke run on its final code (`ff791f3`) on Windows 11 in After Effects 27.0.1 with panel 0.12.0: 634 of 634 checks passed, 6 skipped, 0 failed. It ran on port 7791 in a second After Effects while another After Effects (26.2.1, 0.11.0 panel) held port 7790, and the relay and the switch of Claude Code's entry were checked there too. Not tested live: macOS; Claude Desktop, Cursor and Codex through the relay with two After Effects open; this version as the second After Effects beside a 0.10.x panel; two After Effects of the same version; the no-Node fallback in a live After Effects; Premiere Pro Dynamic Link with a second After Effects open. Details: [releases/0.12.0.md](releases/0.12.0.md#tested).
- **0.11.0:** the full smoke run on its final code on Windows in After Effects 26.3 (623 of 623 checks) and on macOS in 26.0 (622 of 622), and earlier on Windows in 26.2.1 (631 of 631) and 27.0.1 (634 of 634). Not tested live: the relay's routing to the After Effects that has the project open, a Premiere Pro Dynamic Link session next to it, and the macOS process lookup changes.
- **0.10.1** changes only the macOS side. It passed the full smoke run in After Effects 27.0.1 on macOS, where a real popup was also read and answered.
- **Up to 0.10.0:** each release passed the full smoke run on AE 26.3 on Windows as live evidence (0.8.0 also on AE 27.0). 0.9.0 was also tested jointly with Gulp, and ran on macOS in After Effects 26.3 (status, project reads, scripts, the render queue, snapshots).
- The unit tests pass on macOS in CI.

Every pull request that changes After Effects code carries its own live evidence: [LIVE-EVIDENCE.md](LIVE-EVIDENCE.md). Test details and what is still open: [ROADMAP.md](ROADMAP.md).
