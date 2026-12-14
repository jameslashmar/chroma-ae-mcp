# Usage log

The server keeps a small local log of tool use, so you can see which tools are used, which fail and what the agent had to do by hand. It never leaves your machine.

## Where it is

One JSON line per tool call goes to `<data dir>/usage/usage-YYYY-MM.jsonl`. The data folder is `%LOCALAPPDATA%\chroma-ae-mcp` on Windows and `~/Library/Application Support/chroma-ae-mcp` on macOS. It keeps the current month and the 3 before it; older files are deleted.

Set `CHROMA_AE_MCP_USAGE_LOG=off` in the service's environment to turn it off.

## What a line holds

- **Every call:** the time, the tool name, how long it took, whether it worked and, if not, the error kind and a short message, plus the toolset and the client name.
- **Messages are cleaned first:** quoted names and values become `"…"`, file paths become `<path>` and long numbers become `#`.
- **Soft failures:** a tool that returns `ok: false` without an error (many do) is logged as `result_ok: false` with its code and a cleaned message, and the report counts it as a failure.
- **Picture checks:** a write whose picture was checked records `verdict` (`pass`, `warn`, `fail` or `not_verified`) and nothing else of the check. A `fail` or `not_verified` write comes back as `ok: false` with the code `picture_check_failed`, so it also counts as a soft failure, and the report has a line with the totals. The panel log writes such a call as `failed: picture_check_failed`, not `ok`.
- **`ae_run_jsx`:** the `label` you or the agent wrote, not the code (only its length).
- **`ae_search_tools`:** the query as typed, the group, the number of hits, and the best hit's name and score.
- **Waits:** calls that waited on purpose (`wait_seconds`) also record the wait time.
- **Result size:** `result_chars`, the size of the text returned to the client (a number, never the text), so the report can show which tools send the biggest results.

No other arguments and no results are recorded. The labels and queries are your own project wording, so the report starts with a line saying it is not for pasting publicly.

## Reading it

```
node panel/tools/usage-report.cjs [--days 7] [--dir <usage dir>]
```

It shows calls per day, top tools, failures, the slowest tools, what `ae_run_jsx` was used for, searches that found nothing or only a weak match, and refusals while AE was busy.
