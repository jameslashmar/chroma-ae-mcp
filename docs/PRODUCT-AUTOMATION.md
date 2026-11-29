# Product automation: contract v1

An agent using the chroma-ae MCP can drive another Chroma After Effects product (Gulp first, then VoxMark) through the product's own, licensed panel code, with chroma-ae's safety rails around each call. The product owns its actions and its documentation. chroma-ae discovers them, exposes them as tools and serves the product's skills.

This file is the canonical copy of the contract. It started from the draft of 2026-11-28 and was corrected while chroma-ae's side was built; [Changes from the draft](#changes-from-the-draft) lists what moved.

## 1. What the product ships

Inside its CEP extension bundle folder (the folder that holds `CSXS/manifest.xml`):

```
<bundle root>/
  CSXS/manifest.xml
  mcp/
    actions.json                      # the manifest below
    skills/<skill-folder>/SKILL.md    # Agent Skills format, optional references/*.md
```

A build without `mcp/actions.json` (Gulp's trial build strips `mcp/` and the listener) is simply not discovered.

### `mcp/actions.json`

```json
{
  "schema": 1,
  "product": "gulp",
  "name": "Gulp",
  "version": "2.2.0",
  "panel_extension_id": "com.chroma.afx.gulp.panel",
  "actions": [
    {
      "name": "scan_folder",
      "title": "Scan a render folder",
      "description": "One or two sentences an agent reads to decide when to call it.",
      "writes": false,
      "timeout_ms": 120000,
      "input_schema": {
        "type": "object",
        "properties": {
          "folder": { "type": "string", "description": "The render folder." },
          "depth": { "type": "integer", "minimum": 0, "maximum": 6 }
        },
        "required": ["folder"],
        "additionalProperties": false
      },
      "output_schema": { "type": "object" }
    }
  ]
}
```

| Field | Rule |
|---|---|
| `schema` | The number `1`. Anything else is refused (a manifest for a newer contract says so). |
| `product` | Lowercase letter first, then lowercase letters and digits, with single `_` between words; at most 40 characters (`/^[a-z][a-z0-9]*(_[a-z0-9]+)*$/`: `gulp`, `vox_mark`; not `vox__mark` or `gulp_`, whose skill prefix could not be a skill name). Stable once released. |
| `name` | Display name, 1-80 characters, no control characters. |
| `version` | 1-40 characters of `0-9 A-Z a-z . + -`. Compared as dotted numbers (`2.10.0` > `2.9.1`; `2.2` equals `2.2.0`; `2.2.0-beta.1` is older than `2.2.0`). |
| `panel_extension_id` | The CEP extension that answers the events. It must be an installed extension **of the same bundle** (same folder) as `mcp/actions.json`. chroma-ae may ask CEP to open it. |
| `actions` | At most 100. May be empty (a product with skills only). |
| action `name` | Lowercase letter first, then lowercase letters, digits and `_`; at most 64 characters; unique. Stable once released: add a new name instead of changing what one means. |
| action `title` | Optional, 1-120 characters, no control characters. Defaults to `name`. |
| action `description` | Required, 1-1024 characters. Line breaks (`
`, `
`) and tabs are allowed, other control characters are not. |
| action `writes` | Required boolean: `true` if the action can change the AE project. chroma-ae then requires `expect`, makes a checkpoint and a before/after receipt. |
| action `timeout_ms` | Optional integer, 1000-1800000. Default 120000. See [deadlines](#deadlines). |
| action `input_schema` | Required. A JSON Schema object with `"type": "object"`, in the subset below. chroma-ae checks arguments against it before sending anything. |
| action `output_schema` | Optional object, for documentation. Not checked. |

Other fields are allowed and ignored, so a product can add optional fields freely. Any problem rejects the **whole manifest**: chroma-ae ignores it and reports why in `ae_products` and `ae_diagnostics`. Limits: `actions.json` at most 1 MiB; a schema at most 16 schema levels deep and 2000 schema nodes; and, counting everything in it (`default`, `examples` and unchecked keywords included), at most 40 JSON levels and 20000 values per `input_schema` or `output_schema`.

A product name is also refused when its skill prefix would cover one of chroma-ae's own skills (the prefix equals a built-in skill name, or a built-in name starts with the prefix and a hyphen): `ae`, `chroma` and `captions` are taken.

### The input schema subset

chroma-ae validates these keywords (JSON Schema 2020-12 meaning):

- `type`: `string`, `number`, `integer`, `boolean`, `object`, `array`, `null`, or an array of them.
- `enum`: 1-200 values, each a string, number, boolean or null. Mixed strings and numbers are fine (`["recommended", "keep", 8, 16, 32]`); values compare exactly, so `8` and `"8"` differ.
- `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`: numbers (the 2020-12 form; a boolean `exclusiveMinimum` is refused).
- `items` (one schema, not the array form), `properties`, `required`, `additionalProperties` (`false` or a schema).
- `default`, `description`, `title`: kept for the agent to read. **chroma-ae never applies defaults**; the product does.

Annotations (`$schema`, `$id`, `$comment`, `examples`, `deprecated`, `readOnly`, `writeOnly`, `format`, `contentMediaType`, `contentEncoding`) are ignored. Any other keyword (`pattern`, `minLength`, `oneOf`, `$ref` and so on) is accepted but not checked by chroma-ae: `ae_products` lists it in the action's `schema_notes`, and the product must check it itself. `$ref` is never resolved.

chroma-ae may check less than the schema says, never more. So where a schema node also uses an applicator chroma-ae does not check (`patternProperties`, `allOf`, `anyOf`, `oneOf`, `not`, `$ref`, `if`/`then`/`else`, `dependentSchemas`, `unevaluatedProperties`, `propertyNames`), it does not enforce that node's `additionalProperties`; and where a node has `prefixItems` or `contains`, it does not apply `items`.

### Skills

- Agent Skills format: `SKILL.md` with frontmatter `name` (lowercase letters, digits and single hyphens, at most 64 characters) and `description` (at most 1024 characters), in the same portable YAML subset as chroma-ae's own skills ([SKILLS.md](SKILLS.md), "Adding or changing a skill").
- **The name must be the product's skill prefix, or start with the prefix and a hyphen.** The skill prefix is the product name with `_` turned into `-`: product `gulp` gives `gulp-import-shot`, product `vox_mark` gives `vox-mark-transcribe`. The folder name does not matter; the skill is served under its frontmatter name.
- Names must be unique: chroma-ae's own skills win, then the first product in name order. A name that fits a longer installed product's prefix belongs to that product (product `gulp` cannot ship `gulp-pro-x` while product `gulp_pro` is installed).
- Only `.md` files are served (`SKILL.md` and anything under its folder, such as `references/*.md`). Path segments are letters, digits, `.`, `_` and `-`, not starting with a dot; other files are skipped. Symlinks or junctions that lead out of the skill folder are skipped.
- Limits: 2 MiB per file, 512 files and 16 MiB per skill, 25 skills and 8 MiB per product, 32 MiB for all product skills together, and 100 skills per server in all (chroma-ae's five count), so at most 95 product skills. Files are measured before they are read, and reading stops at a limit. At most 100 entries of `mcp/skills/` are looked at per product, and 2048 files and folders inside one skill. A file that breaks a rule is skipped and reported; a `SKILL.md` that breaks one rejects its skill.
- Text is served as UTF-8 with a leading BOM removed and CRLF turned into LF; the digests and sizes are of that text.
- Claude Code shows a product skill as `/chroma-ae:gulp-import-shot`. Do not quote literal values containing `<` or `>` in skill text: Claude Code escapes them, so an agent would copy `&lt;…&gt;`.

## 2. Transport: CEP events, APPLICATION scope

chroma-ae's background service sends; the product's panel (or a background extension of the product) listens. Data is always sent as a JSON **string**. A listener must accept `event.data` either as a string (parse it) or as an object (some CEP builds parse JSON data before delivering it).

**Send every event as a full CSEvent.** CEP silently drops an event whose `appId` is `""`, or whose `appId` or `extensionId` key is missing: no error, and the other side never sees it. Either build it with Adobe's `new CSEvent(type, "APPLICATION")` from `CSInterface.js` (both keys present and `undefined`), or set both: the host's `appId` (`"AEFT"`) and your own extension id. chroma-ae does the second. VoxMark's first pongs and acks vanished this way (2026-11-29).

| Event type | Direction | Data |
|---|---|---|
| `london.chroma.automation.ping` | chroma-ae → all | `{ "v": 1, "id": "…" }` |
| `london.chroma.automation.pong` | product → chroma-ae | `{ "v": 1, "id": "…", "product": "gulp", "version": "2.2.0", "licensed": true, "ready": true, "busy": false }` |
| `london.chroma.automation.request` | chroma-ae → product | `{ "v": 1, "id": "…", "product": "gulp", "action": "scan_folder", "args": { }, "deadline_ms": 120000 }` |
| `london.chroma.automation.ack` | product → chroma-ae | `{ "v": 1, "id": "…", "product": "gulp", "accepted": true }`, or `accepted: false` with `"error": { "code": "…", "message": "…", "next_steps": [ ] }` |
| `london.chroma.automation.progress` | product → chroma-ae | `{ "v": 1, "id": "…", "pct": 40, "note": "Reading EXR headers" }` (`pct` and `note` optional) |
| `london.chroma.automation.response` | product → chroma-ae | `{ "v": 1, "id": "…", "product": "gulp", "ok": true, "result": { "comp_id": 12, "warnings": [ ], "undo_steps": 4 }, "wrote": true }` or `{ …, "ok": false, "error": { "code": "…", "message": "…", "next_steps": [ ] }, "wrote": false }` |

### Rules for both sides

- Every event carries `"v": 1` and the `id` of the ping or request it answers, **echoed exactly as sent, type kept**. chroma-ae always sends string ids of at most 128 characters and compares them as strings: a number echo of `"123"` is not a match. Events with another `v`, an unknown `id` or unparseable data are ignored, as is a data string over 4 MiB.
- The product answers a `ping` with one `pong` per ping. `busy` is true while the panel is running an action.
- The product ignores a `request` whose `product` isn't its own. chroma-ae ignores an `ack` or `response` whose `product` isn't the one it asked.
- **`accepted: false`** means the product will not start and **no response follows**: chroma-ae resolves the call from the ack. Use it for an unknown action, `busy`, `not_licensed`, `unsupported_version`, or `invalid_args` found by the schema check before starting.
- **`accepted: true`** means **exactly one** `response` follows. A refusal found after the accept comes as that response with `ok: false` and `wrote`: Gulp uses `not_found` (no such folder, nothing buildable), `invalid_args` (a folder that is not absolute, an unknown or ambiguous pass, an ambiguous multi-version folder), `cancelled` (the deadline) and `failed`.
- **A repeated request id** (chroma-ae's one retry, below) gets a re-ack and, if that id has already finished, the stored response again. The product never runs an id twice.
- A `progress` or a `response` that arrives before any `ack` counts as the ack.
- chroma-ae uses the first ack and the first response for an id and ignores later ones.

### Ack, opening the panel, retry

1. chroma-ae sends the `request` and waits **2 s** for the ack.
2. No ack: it asks CEP to open `panel_extension_id` once (`requestOpenExtension`), then pings every 500 ms for **up to 15 s** until a `pong` from that product says `ready: true` (a cold launch plus the product's own checks take a few seconds).
3. Then (or when the 15 s pass without a ready pong) it sends the request **once more, with the same id**, and waits 2 s for the ack.
4. Still no ack: the call fails with `panel_not_ready`, which names the last pong it saw (`licensed: false`, `ready: false` or `busy: true`, or none). Its outcome is `not_applied`, since nothing is known to have run; but a request can sit in CEP's queue and arrive late (on macOS a panel's event loop stops while AE runs a long ExtendScript). So for a writing action chroma-ae (a) quarantines the call if any late ack, progress or response arrives for it, and (b) if the agent sends the **same** write again (same product, action, `args` and `project_path`) within 10 minutes, sends it with the **same request id** as before, so the product treats it as the repeat it is and never runs it twice. The result then shows `request_id` beside `op_id`.

An ack that arrives late at any point in this counts, and the call goes on from there. chroma-ae never sends a request more than twice.

### Deadlines

- `deadline_ms` in the request is the call's timeout: the action's `timeout_ms`, or the `timeout_ms` the agent passed to `ae_product_call`.
- The deadline runs **from the ack**.
- chroma-ae waits **10 s past** `deadline_ms` before it calls a timeout, so a product that gives up cleanly just before its deadline is heard: Gulp stops 5 s before `deadline_ms` and answers `cancelled` (with `wrote: false` when the build had not started, which is `not_applied`, not a quarantine).
- Each `progress` event moves the deadline to at least 60 s after it arrived. The product sends a progress event at least every 20 s during long phases (Gulp: every 10 s while an action runs), so three missed beats end the wait. `pct` is optional (Gulp sends it only while reading headers).
- Hard cap: twice the timeout after the ack, never more than 30 min, and never less than the timeout plus the 10 s grace (so at the largest timeout, 30 min, the cap is 30 min 10 s).
- Respect `deadline_ms`: finish or give up cleanly before it, or send `progress` so chroma-ae keeps waiting. A product may also treat `deadline_ms` as a hard limit and ignore its own progress (Gulp does); chroma-ae still hears its `cancelled`.

### `wrote` and the write outcomes

`wrote` says whether the AE project was changed, and is true even on failure if the project was partly changed. Every response must carry it. chroma-ae maps it to its write outcomes:

| Response | Outcome |
|---|---|
| `ok: true`, `wrote: true` | `applied` |
| `ok: true`, `wrote: false` (a dry run, nothing to do) | `no_op` |
| `ok: false`, `wrote: false` | `not_applied` |
| `ok: false`, `wrote: true` | `unknown`, quarantined |
| no response before the deadline | `unknown`, quarantined |
| `ack` with `accepted: false` | `not_applied` |
| no ack (`panel_not_ready`) | `not_applied` |

A response without a boolean `wrote` is treated as `wrote: true` when `ok` is true (with a warning in the result) and as `unknown` when `ok` is false. A response without a boolean `ok` is treated as an error (`bad_response`) whose outcome is unknown.

`dry_run` is just an action argument: a dry run answers `ok: true, wrote: false` and comes back as `no_op`.

## 3. Rules for the product while it runs an action

1. Run the real code path, including the licence check. Unlicensed: `error.code = "not_licensed"`, nothing written.
2. Never open a modal dialog or prompt during an automation action. If the action needs a choice, it must come in `args` (or fail with `invalid_args` naming the field). Never press OK on the user's behalf on a destructive prompt.
3. Do the AE writes of one action in as few `evalScript` calls and undo groups as you can, each undo group named after the action (`Gulp: import shot`). An action **may take several Ctrl+Z steps** (Gulp's comp is built by its AEGP in its own undo entry, plus JSX entries for the post-steps: about 3-8 in all). Say how many with the optional `undo_steps` (a non-negative integer, in the response or in its `result`; Gulp puts it in `import_shot`'s result); chroma-ae passes it to the agent and points to its checkpoint as the way back, never to one undo.
4. Return what you made, with ids: `{ "comp_id": 12, "items": [ { "id": 34, "name": "…" } ] }`. chroma-ae checks them in a separate read: a `comp_id` that is not a comp, or an item id that is not in the project, is a receipt mismatch.
5. Error codes: `not_licensed`, `invalid_args`, `not_found`, `busy` (the panel is already doing something), `failed` (with `wrote`), `cancelled`, `unsupported_version`. A code is lowercase letters, digits and `_` (at most 64 characters); anything else is shown as `failed`. `message` is cut at 2000 characters, `next_steps` at 10 strings of 500.
6. Respect `deadline_ms` (above).
7. Read-only actions (`writes: false`) must not change the project, the selection or the time. If one answers `wrote: true`, chroma-ae flags it in the result.
8. Warnings for the agent go in `warnings`, an array of strings, in the response or in its `result` (Gulp: deduplicated lines from its log). chroma-ae passes the `result` through unchanged and also lists the warnings as `product_warnings` in the tool result (on errors too), deduplicated, at most 50 lines of 500 characters.

## 4. What chroma-ae does

### Discovery

- It lists the installed CEP extensions (`__adobe_cep__.getExtensions()`, each with its `basePath`; without one, it walks up from `mainPath` to the folder with `CSXS/manifest.xml`), reads `mcp/actions.json` in each bundle once, and validates it.
- Two bundles claiming the same `product`: the newest `version` wins and `ae_products` says which one was ignored.
- The result is cached. A change to the installed extensions, or to the size or time of a product's `actions.json`, its `mcp/skills/` folder or a `SKILL.md`, is picked up on the next call, checked at most every 2 s; `ae_products { rescan: true }` reads everything again; a pong whose version differs from the manifest also triggers a re-read. Product skills are re-read with it. An edit to a reference file alone is picked up on a rescan.
- Problems (a bad manifest, a bad skill) are listed in `ae_products` and in the `Products` section of `ae_diagnostics`.

### Tools

- **`ae_products { rescan?, ping?, product? }`**: each installed product with its version, folder, actions (name, the `gulp.scan_folder` alias, title, description, writes, timeout, input schema) and skills, and its panel's state from a ping: `ready`, `busy`, `not_ready`, `not_licensed`, `not_answering` (the panel may be closed; `ae_product_call` opens it) or `not_checked`. It never touches the AE project.
- **`ae_product_call { product, action, args?, expect?, idempotency_key?, timeout_ms? }`** runs one action:
  1. Checks `args` against the action's `input_schema`. Nothing is sent on a problem (`invalid_args`).
  2. For `writes: true`: requires `expect` (`project_path`, optional `comp_id`, as every chroma-ae write), checks it in AE before sending, makes the automatic checkpoint, and reads the project items before.
  3. Holds chroma-ae's single-writer queue **for the whole action**, reads and writes alike, so no other MCP call reaches AE meanwhile. Other calls wait; once an action has held AE for 15 s, a waiting call is refused with `product_busy` (kind `queued`, nothing sent) at its next check, within 5 s.
  4. Sends the request and waits as above.
  5. For writes: reads the project items again (a separate evalScript), and the comp and items the product returned, and builds the receipt: `changes` (items added, removed, renamed, moved), `receipt.matches` and `mismatches`.
  6. Maps the outcome (table above). `unknown` puts the call's `op_id` in quarantine: every write tool refuses until the state has been read and `ae_acknowledge { op_id, note }` clears it.
  - Errors from the product come back with their `code`, `message` and `next_steps`, plus chroma-ae's own next steps (for `panel_not_ready`: open the product's panel and check it is licensed).
  - `idempotency_key` works as for every chroma-ae write: a resend with the same key and arguments returns the first answer and sends nothing. A read action's answer is never replayed (it carries `read_only: true`): a second scan with the same key scans again.
  - The session tracker (`ae_session_changes`) logs a product action as an agent write but never as one Ctrl+Z step.
  - A product answer that arrives after a timeout is logged. A late ack (other than `accepted: false`), progress or response after `panel_not_ready` for a writing action quarantines it, since the action may have run.
  - A read action (`writes: false`) also holds the queue, but takes no checkpoint, no guard and no receipt. A read that times out is not quarantined.
- **Search and invoke aliases.** Each action is also an entry `<product>.<action>` (`gulp.scan_folder`) for `ae_search_tools` (group `products`) and `ae_get_tool_schema`, and can be run with `ae_invoke_tool { name: "gulp.scan_folder", arguments: { args, expect?, idempotency_key?, timeout_ms? } }`, which runs `ae_product_call` exactly. The aliases are not listed in `tools/list`.

### Skills

Product skills are served over MCP (the Skills extension, revision 2026-07-28) next to chroma-ae's own: `skills/list`, `skills/get`, `resources/list` and `resources/read` on `skill://<skill-name>/<path>`, with SHA-256 digests and sizes computed when they are read. Every answer that includes or comes from a product skill (`skills/list`, `resources/list`, `skills/get`, `resources/read`) carries `ttlMs` 10000 instead of 300000, because a product can be installed or updated while After Effects runs. Clients on the older revisions do not get them, as for chroma-ae's own skills.

## 5. Pilot

Gulp: `scan_folder` (read-only, timeout 120000 ms: what Gulp finds in a render folder: sequences, beauty and AOVs, frame range, fps, colour space) and `import_shot` (writes, timeout 300000 ms: builds the comp from a render folder with Gulp's real import path; it has a `dry_run` argument). Gulp's session scopes the exact arguments and results.

## Changes from the draft

1. **Skill names** start with the product's skill prefix (the product name with `_` turned into `-`). The draft said "start with the product name", which is impossible for a product name with `_`. For the same reason a product name has no double, leading or trailing `_`.
2. **`ae_product_call`** takes `timeout_ms`, not `dry_run`. A dry run is an action argument and maps to `no_op`.
3. **Ack**: `accepted: false` ends the call (no response follows); `accepted: true` promises exactly one response; a repeated id gets a re-ack and the stored response; a progress or response before the ack counts as the ack.
4. **Pong** carries `busy`.
5. **Opening the panel**: wait up to 15 s for a pong with `ready: true` (pinging every 500 ms), then retry once with the same id; the retry is sent at the end of the 15 s even without a ready pong.
6. **Deadlines**: `deadline_ms` is the call's timeout; the deadline runs from the ack; each progress event extends it to at least 60 s ahead; hard cap twice the timeout, at most 30 min. Timeouts are 1000-1800000 ms, default 120000.
7. **Undo**: an action may take several undo steps; `undo_steps` is passed through; the checkpoint is the way back. The draft asked for one undo group.
8. **`wrote` is required**; a missing `wrote` or `ok` is handled as described above.
9. **`event.data`** may arrive as a string or an object; events must carry `v: 1`; data over 4 MiB is ignored.
10. **`panel_extension_id`** must be an extension of the same bundle.
11. **Limits**: manifest size, action count, field lengths, timeouts, schema depth and size, skill files and counts, as listed above. Any manifest problem rejects the whole manifest.
12. **Problems are reported** in `ae_products` and `ae_diagnostics` (the draft said `ae_status`).
13. **The aliases** take `{ args, expect?, idempotency_key?, timeout_ms? }` under `arguments`.
14. **Late answers**: logged after a timeout; after `panel_not_ready` on a writing action they quarantine it.
15. **The queue**: other calls waiting behind a product action are refused with `product_busy` once it has held AE for 15 s.
16. **Error codes** are normalised (format, lengths), and a read-only action that reports `wrote: true` is flagged.
17. **Ids** are echoed with their type kept; chroma-ae sends strings.
18. **Refusals after an accept** come as a response with `ok: false` and `wrote` (Gulp's codes listed above); `unsupported_version` is an ack refusal.
19. **Deadline grace**: chroma-ae waits 10 s past `deadline_ms`, so a product's own `cancelled` arrives first.
20. **Warnings** (`warnings` in the response or its `result`) are passed through as `product_warnings`, and `undo_steps` may sit in the `result`.
21. **Retrying a write after `panel_not_ready`** reuses the earlier request id for the same write within 10 minutes, so a request that was only delayed in CEP is never run twice.
22. **Schema checks never over-check**: `additionalProperties` and `items` are not enforced where an unchecked applicator or `prefixItems` could widen them.
23. **More limits**: per product 25 skills and 8 MiB of skill text; 40 JSON levels and 20000 values per schema; product names whose skill prefix covers a built-in skill (`ae`, `chroma`, `captions`) are refused; a skill name that fits a longer product's prefix belongs to that product.
