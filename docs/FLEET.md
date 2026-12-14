# Running several hidden After Effects (fleet)

The fleet runs several hidden After Effects behind one MCP front door. Each one has no window and nobody is watching it. Use the fleet to run agent jobs in parallel, or to keep agents off the After Effects you are working in.

Windows only. On macOS After Effects has no `-m` switch to start a second copy, and no `-noui`. `fleet.cjs` refuses to run on macOS and Linux.

## What it does

- Starts `AfterFX.exe -m -noui` one or more times, each on its own port.
- Serves one MCP at `http://127.0.0.1:7800/mcp` and sends each session to one of the hidden After Effects.
- Keeps each session on one After Effects. Its project, comp ids and undo history stay put. Another session gets its own After Effects and its own project.
- Leaves your own After Effects alone. The fleet never uses port 7790, so the two can run at the same time.

## Requirements

- Windows.
- Node 18 or newer on your system Node. `fleet.cjs` has no dependencies.
- The Chroma AE MCP extension. `fleet.cjs` ships in it, next to `stdio-relay.cjs`, at `%APPDATA%\Adobe\CEP\extensions\london.chroma.aemcp\tools\fleet.cjs`.

## Start the fleet

```
node "%APPDATA%\Adobe\CEP\extensions\london.chroma.aemcp\tools\fleet.cjs" --count 2
```

From the repo, run `node panel/tools/fleet.cjs --count 2`.

The fleet runs in the foreground. It prints when each instance is ready, about 12 to 17 s after it starts (measured with After Effects 26.3).

| Option | What it does |
|---|---|
| `--count N` | How many hidden After Effects to start, from 1 to 8. Default 2. |
| `--port P` | The front door's port. Default 7800. The instances use P+1 to P+N. |
| `--ae 2026` or `--ae "C:\...\AfterFX.exe"` | Which After Effects to start. Default: the newest one installed under `C:\Program Files\Adobe`. |

## Stop the fleet

- Press Ctrl+C in the fleet's window.
- Or, from another terminal, run `node fleet.cjs --stop`. It finds the running fleet from `fleet.json` and refuses if none is running.
- Closing the fleet's console window also stops the fleet, at once and without asking. So does SIGTERM.

Either way, the fleet stops every After Effects it started, with their CEP engines, and nothing else. If the fleet itself is ended (from Task Manager, say), Windows ends the After Effects it started too.

aerender often exits and leaves its render engine (`AfterFX.com`, about 3 GB) running idle. The hidden After Effects ends that engine 10 s later, but a stop or a restart within those 10 s would leave it running: its aerender has gone, so it is no longer part of the After Effects being stopped. So whenever a hidden After Effects exits (a stop, `ae_fleet` `restart` or a crash), the fleet ends the engines that its aerender jobs left. An engine counts only when all of these hold:

- its parent was the aerender of one of that instance's jobs, and that aerender is no longer running;
- the job started while that After Effects ran;
- the engine's command line names the job's project;
- the engine started after the job did.

A stop waits for this before the fleet exits; the console says which engine it ended. After a crash, aerender can go on rendering with no After Effects behind it. The fleet then looks again every 30 s and ends that engine once aerender finishes, and a stop takes one last look. When that After Effects exited, the fleet also removes the instance's `aerender-mirror` folder, which its service could not remove because it was ended first. It does so after the engine sweep, never while an aerender job of that instance is still running or a newer After Effects runs on the same port, and a stop waits for it; a folder that cannot be removed is named in one console line. A fleet ended from Task Manager cannot do any of this.

Before Ctrl+C and `--stop` stop anything, the fleet asks each hidden After Effects whether a render is running (a render queue render, or an aerender job started by `ae_aerender_start` or a render batch, including the seconds between two items of a batch and a job started before the panel's service last reloaded) and whether its project has unsaved changes (the same `ae_status` read an agent would do).

- `--stop` lists the instances that are rendering, have unsaved changes, or could not answer, and stops nothing. `--stop --force` stops them anyway: the render and the unsaved work are lost.
- Ctrl+C with such instances prints which ones and does not stop. Press Ctrl+C again within 10 s to stop them anyway. Ctrl+C with nothing rendering and nothing unsaved stops at once.

## If it will not start

- It refuses a port that is already in use.
- It refuses to start while another fleet is running.
- `fleet.json` survives a reboot or a crash. The fleet records its own process start time and a random id in it, and counts the file as live only when its pid is running and that process was started when the file says. A file that fails the check is stale: the fleet says so in one line, removes it and starts. `--stop` then reports that no fleet is running and sends nothing, so the token never goes to a process that only holds the old pid or port.
- If an earlier fleet left hidden After Effects running, it tells you. End them in Task Manager, on the Details tab, under `AfterFX.exe`.

## Register in Claude Code

```
claude mcp add --scope user --transport http chroma-ae-fleet http://127.0.0.1:7800/mcp --header "Authorization: Bearer <token>"
```

- The token is the same as the panel's. It is in `%LOCALAPPDATA%\chroma-ae-mcp\token`. You can also click **Copy setup command** in the panel, then change the name and port.
- The name `chroma-ae-fleet` keeps this entry apart from the `chroma-ae` entry for your own After Effects.
- Add `--header "X-Chroma-Toolset: full"` to list every tool by name. This costs more, as it does with the normal registration.

## Sessions

- Claude Code's HTTP connection gets its own session. The fleet gives it an `Mcp-Session-Id`.
- Clients of MCP revision 2026-07-28 have no sessions. The fleet keeps them together by an `X-Chroma-Session` header if they send one. If they send none, it uses the client name. So two such clients with the same name share one After Effects, unless each has its own header: `--header "X-Chroma-Session: <name>"`.
- A session named only by the client name is marked **shared**, because it can be several chats of that client. `ae_fleet` `list` shows `shared: true`, and `restart` of its own instance needs `force`. Clients that send neither a name nor a session header are in the same case: they all share one session called `(unnamed)`, so they should send `X-Chroma-Session`.
- The stdio relay (`stdio-relay.cjs`, used by Claude Desktop) sends its own `X-Chroma-Session` on every request: a random id made once per relay process. Each relay process is therefore its own session, and chats of a client that starts one relay per chat no longer land on one After Effects. The panel's own service ignores the header.
- A client such as Claude Desktop may serve several chats through one relay process, so the relay also sends `X-Chroma-Session-Shared: 1` unless the client is `claude-code` (one relay per chat), and until it knows the name. A session carrying that header counts as shared, like one named only by its client name, and follows the latest request. Only a relay for `claude-code` is not shared.
- `--header "X-Chroma-Instance: 7801"` pins a registration to one instance.
- A new session goes to the instance with the fewest active sessions. It prefers one that is ready and not busy.
- A session counts on an instance for 30 minutes after its last call. A session that has run a tool on the instance's current After Effects keeps counting there for as long as the fleet remembers it (24 hours unseen, or until its `DELETE`): its project is open there however long it has been idle. This applies to choosing an instance and to the restart guard. A session that only moved there and never ran a tool ages out after 30 minutes. Both end when the instance restarts.
- Claude Code subagents share their parent's MCP connection. One Claude Code session, with all its subagents, is therefore one session on one After Effects. To spread work, run separate Claude Code sessions, or move a session with `ae_fleet` `use`.

## The `ae_fleet` tool

The fleet adds `ae_fleet` to the tool list. It has three actions.

- `list` takes a fresh look at every ready instance first (an instance that does not answer in time shows its last known state), then shows: port, pid, After Effects version, whether it is busy, whether a render is running (`rendering`), how many sessions it has, and which one is yours. It shows `shared: true` for a session named only by its client name. It also warns about an instance that does not read popups (`popups_read: false`): restart that instance to get them back.
- `use` with `port` moves this session to another instance. The other instance has a different project, so ids from before mean nothing there.
- `restart` with `port` (default: your own instance) restarts a stuck instance and answers once the new one is ready, about 13 s. Before it kills anything it takes a fresh look at the instance, and without `force: true` it refuses with:
  - `rendering`: a render queue render or an aerender job is running, or a render batch is between two items. A restart ends it and loses its output.
  - `busy`: a call is running, or the instance did not answer `/health` just now.
  - `unsaved_changes`: the project has unsaved changes (the reply names it), or the instance could not say within a few seconds.
  - `in_use`: another session uses that instance (see Sessions for who counts).
  - `shared_session`: this session is named only by its client name, so other chats of the same client may be using this After Effects.

  `force: true` skips all of these. The render and its output, unsaved work and other sessions' projects are then lost, so an agent uses it only when the user has said so.

## Crashes and restarts

- If a hidden After Effects crashes or is killed, the fleet restarts it, with a growing wait between tries.
- After 5 failed starts in a row, the fleet stops trying until you run `ae_fleet` `restart`.
- A session that ran tools on it gets one error saying After Effects restarted and its project is gone, on its next call there, also if it moved to another instance and back in between. Nothing runs for that call. The session then carries on with the new one. A JSON-RPC batch with a `tools/call` in it gets the same error for each call, nothing from the batch is sent, and the notice counts as shown.
- After a crash the old CEP engine can go on answering `/health` for a while. The fleet counts a start as ready only when the answer comes from a service that cannot be the earlier one: its service pid differs from the one recorded for the earlier start, and its start time is not before this start was launched. Until then no call is sent to it.
- A call that was running when After Effects died gets an error saying its outcome is unknown. That session is not told a second time.
- Calls never time out, because renders can take minutes.

## Nobody is at a hidden After Effects

- Tools that need a screen refuse there: `ae_ui_screenshot`, `ae_open_panel` and `ae_view`.
- `ae_ask_user` tells the agent to ask you in the chat.
- `ae_snapshot_frame` renders frames as usual.
- Popup reading only looks at that instance's own After Effects. A popup it finds is reported to the agent, which asks you in the chat, then answers it with `ae_dialog_respond`. If an instance cannot tell which After Effects process is its own, it does not read or answer popups at all, so it never touches yours. It asks for that process a few times when the lookup fails, and `ae_fleet` `list` marks an instance that still has none. The fleet does not pass `CHROMA_AE_MCP_FORCE_START` to its After Effects, because that variable skips the lookup.
- A popup that nobody can press blocks an instance. A restart of that instance gets it unstuck, but it needs `force: true` (the instance cannot say whether its project is saved), it loses unsaved work in that After Effects, and it is your decision: an agent asks you first.

A hidden After Effects showed no popups at all in tests (After Effects 26.3). Every one of its windows is hidden, the main window too.

- A project with missing footage opened without the Missing Footage warning. The tool's result lists the missing files instead.
- A render over an existing file replaced it without asking. So `ae_render_queue_render` with `overwrite: true` overwrites files there with no prompt.
- Whether a popup that a hidden instance does raise can be read at all is not known. If an instance stops answering and `ae_dialogs` shows nothing, tell the user. A restart with `ae_fleet` (it needs `force` then) is the way out, and it loses that instance's unsaved work.

## Files

- `fleet.json` in the data folder (`%LOCALAPPDATA%\chroma-ae-mcp`) lists the ports, pids, states, whether each instance is rendering and whether it reads popups while the fleet runs, with the fleet's own pid, process start time and random id. It never holds the token. The fleet removes it on exit.
- Each hidden After Effects keeps its own runtime files in `%LOCALAPPDATA%\chroma-ae-mcp\instances\<port>\`: `service.log`, `owner.json`, `quarantine.json`, session state and render job records.
- An instance never takes another port: taking the next free port (the default for an After Effects of your own, `"next_free_port": false` in `config.json` turns it off) does not apply in an instance, which keeps retrying the port it was given. Instances are not siblings of your own After Effects either: the services of a person's After Effects (the base port and `ports\<port>\`) never look in `instances\`, and an instance looks in no other folder.
- The token, settings, saved skills and other user content stay shared.
- Watching a folder for new assets (`ae_import_assets` with watch) is kept per instance. It is never written to the shared settings.
- The segmentation runtime is shared. Install or remove it from your own After Effects, not from a fleet instance. See [SEGMENTATION.md](SEGMENTATION.md).

## Memory

Each instance is a full After Effects and uses as much memory as one, so start only as many as the machine can hold.

Measured with After Effects 26.3, an empty project and nothing rendering: about 4.5 GB of committed memory per instance. After Effects itself takes 3.6 GB (2.5 GB in use), and the CEP engines of the panels you have installed take about 0.9 GB more: every CEP extension loads in each hidden instance too. Rendering takes more.

## Limits

- Windows only.
- Use one session per After Effects at a time. Two sessions on one instance share one project and one write queue.
- Hidden instances read the same After Effects preferences as yours.
- Plug-ins that show their own windows or licence prompts may block a hidden instance. A restart with `ae_fleet` needs `force` and loses its unsaved work.
- The fleet does not save projects for you.
- Closing the fleet's console window, or SIGTERM, stops the fleet at once: it does not ask about renders or unsaved work (Ctrl+C and `--stop` do).
