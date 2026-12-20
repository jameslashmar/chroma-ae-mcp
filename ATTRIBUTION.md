# Attribution & Third-Party Notices

`chroma-ae-mcp` borrows ideas, architectural patterns, and measured ExtendScript behaviors from two open-source reference implementations under the MIT License, and caption ideas from the open-source skills listed in sections 3 and 4. Whole files have not been copied; specific mechanisms and discoveries have been adapted with attribution. This repository is licensed AGPL-3.0-only.

---

## 1. Engine-Room-Games/after-effects-mcp

### Ideas and Architecture Borrowed:
- **Measured AE 2026 & ExtendScript Behavioral Discoveries** (`reference/engine-room/docs/fragile-areas-ae.md`, `fragile-areas-bridge.md`):
  - *Single-Call Undo Groups*: An undo group opened in one `evalScript` and closed in another is discarded by After Effects, creating individual undo steps for every write. All mutations must begin and end in the same evalScript call.
  - *Read-Back Staleness*: Reading properties in the same script as a write returns stale cached values. Read-backs must be executed in a separate `evalScript` call.
  - *ExtendScript Chained Ternary Bug*: ExtendScript parses chained ternaries left-associatively (`a ? b : c ? d : e` evaluates as `((a ? b : c) ? d : e)`), silently returning incorrect values. Linter enforcement against chained ternaries.
  - *`saveFrameToPng` Asynchronous Caching*: `saveFrameToPng` returns before bytes are flushed to disk and can silently return stale image buffers from previous renders.
  - *`app.executeCommand` CEP No-Op*: `app.executeCommand` fails silently through CEP due to lack of focus; DOM methods must be used instead.
  - *`$.evalFile` Scope*: Evaluates into the caller's scope rather than the global scope.
- **Undo Group Counter and Wrapper** (`packages/jsx/core.jsx`):
  - `withUndo` pattern tracking a nesting counter so every mutation group cleanly closes even if exceptions occur.
- **Error Line Mapping** (`packages/jsx/raw.jsx`):
  - Measuring wrapped preamble length to accurately map ExtendScript error line numbers back to user-submitted code.
- **State Snapshots & Receipts** (`packages/jsx/snapshot.jsx`):
  - Taking before/after state diffs across mutations to return structured before/after receipts.
- **Bridge Client & Error Separation** (`packages/mcp-server/src/bridge/writeQueue.ts`, `httpClient.ts`):
  - Single-writer serialization queue for single-threaded ExtendScript.
  - Distinct categorization and recovery paths for `timeout`, `unreachable`, `queued`, and `auth` errors.
  - Loopback authentication: Generating a 32-byte hex token in `%LOCALAPPDATA%` / `~/Library/Application Support` with restricted file permissions and rejecting browser-origin requests.

### MIT License Notice:

```
MIT License

Copyright (c) 2026 Engine Room

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## 2. JUNKDOGE-JOE/after-effects-mcp

### Ideas and Architecture Borrowed:
- **Never Abort In-Flight evalScript** (`plugin/host/jsx-bridge.js`):
  - Killing or timing out an in-flight `evalScript` wedges the ExtendScript bridge, preventing subsequent scripts from running until AE is restarted. The queue must block until AE finishes execution.
- **Drain-Sentinel Timeout Architecture** (`plugin/host/jsx-bridge.js`):
  - Using lightweight sentinel calls (`1+1`) to verify when the ExtendScript bridge has drained and is safe to accept new requests after slow or hanging evaluations.

### MIT License Notice:

```
MIT License

Copyright (c) 2026 ae-mcp contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## 3. Caption tools (ideas only; no code or text copied)

- **github/awesome-copilot, `skills/caption-qa`** (MIT, https://github.com/github/awesome-copilot):
  the idea of linting captions per standard (reading speed, line length, line count, time on screen,
  gaps, overlaps) and of fixing timing before rewording. Reimplemented in TypeScript in
  `server/src/caption-qa.ts` and the planner's fix order (`server/src/caption-rules.ts`), with our own
  numbers in `server/src/caption-standards.ts`.
- **vargHQ/skills, `caption-styles`** (MIT, https://github.com/vargHQ/skills): the families of social
  caption looks (pop, pill, fill sweep) behind `ae_captions`' `look` option. Our own timings and values.
- The numbers themselves are facts from the published guides (Netflix timed text style guide and timing
  guidelines, BBC subtitle guidelines, DCMP Captioning Key, W3C WCAG 2.2), linked from
  `server/src/caption-standards.ts` and the captions skill.

The MIT licence text is in section 1; the copyright notices are in each source repository.

## 4. Served guidance (MCP prompts and resources)

`server/guidance/` holds copies of two Chroma skills, served as MCP prompts and resources:
`motion-director` and `captions`. Each carries its own `NOTICE.md` listing the sources and licences
it draws on, including **heygen-com/hyperframes** (Apache-2.0, https://github.com/heygen-com/hyperframes)
and **clueso-ai/skills** (Apache-2.0) for caption workflow ideas. Both skills are written in Chroma's own
words; nothing is quoted at length.

## 5. Segmentation runtime (downloaded at install time, not shipped in this repo)

`ae_segment_setup` downloads these onto the user's machine, after the user allows it (see
`docs/SEGMENTATION.md`). None of them is part of this repository or of the panel bundle. Versions
are pinned in `server/src/segment/manifest.ts` and the lock files `panel/tools/segment/req-*.txt`;
every file is checked against a SHA-256 before use. Licences below are the upstream projects' own,
as generally published; only the SAM 2.1 weights' licence is recorded in this repo (`manifest.ts`),
and the rest were not re-verified against each release.

| Component | Version | Licence |
|---|---|---|
| SAM 2.1 weights (`facebook/sam2.1-hiera-*`, Hugging Face) | pinned revisions in `manifest.ts` | Apache-2.0 (per `manifest.ts`) |
| SAM 3 weights (`facebook/sam3`, Hugging Face; optional, gated) | commit pinned in `manifest.ts` once someone with access sets it | SAM License (Meta; custom, not Apache-2.0; <https://github.com/facebookresearch/sam3/blob/main/LICENSE>). Never redistributed here: each person downloads them under their own Hugging Face account and acceptance. |
| uv (Astral) | 0.13.12 | Apache-2.0 or MIT, at the user's option |
| CPython, as built by python-build-standalone | 3.12.16 (build 20261201) | Python Software Foundation License. The build also bundles third-party libraries (OpenSSL, SQLite, zlib and others) under their own licences; see the notices inside the downloaded distribution. |
| PyTorch | 2.11.0 | BSD-3-Clause |
| torchvision | 0.26.0 | BSD-3-Clause |
| transformers | 5.25.0 | Apache-2.0 |
| accelerate | 1.16.0 | Apache-2.0 |
| huggingface-hub | 2.5.0 | Apache-2.0 |
| safetensors | 0.8.0 | Apache-2.0 |
| numpy | 2.5.5 | BSD-3-Clause |
| Pillow | 13.0.0 | MIT-CMU (HPND) |
| NVIDIA CUDA runtime wheels (`nvidia-cublas-cu12`, `nvidia-cudnn-cu12`, `nvidia-cufft-cu12`, `nvidia-nccl-cu12`, `cuda-toolkit` and the other `nvidia-*` and `cuda-*` packages in `req-linux-cu126.txt` and `req-linux-cu128.txt`) | 12.6 / 12.8 builds | NVIDIA's proprietary software licence terms, which come with each wheel; not open source. On Windows, PyTorch's own CUDA wheel carries the CUDA libraries instead (the Windows locks list no `nvidia-*` packages). Not downloaded on a Mac or on a CPU install. |
| triton (CUDA locks on Linux) | 3.6.0 | MIT |

The locks also pull in these packages' dependencies (filelock, fsspec, jinja2, networkx, sympy,
pydantic, pyyaml, regex, tokenizers, tqdm and others; the exact list and versions are in each lock
file). Each is distributed under its own open-source licence, mostly MIT, BSD or Apache-2.0; their
licence files are inside the installed packages in the `seg/venv` folder. Removing the runtime
(`ae_segment_setup` with `action: "remove"`) deletes all of it.
