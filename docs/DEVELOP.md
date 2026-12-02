# Develop (Chroma)

```powershell
cd server; npm install; npm run build; npm test; npm run bundle   # bundle -> panel/client/mcp-bundle.cjs
node scripts/lint-jsx.mjs                                         # ES3, no chained ternaries, ASCII only in panel/host
pwsh scripts/install-dev.ps1                                      # junction panel/ into CEP extensions, PlayerDebugMode=1
node qa/smoke-mcp.mjs --dir <a fresh /_work/qa/ folder>           # live: most tools against the running AE (see qa/README.md for what is covered)
```

- Read `CLAUDE.md` and `docs/BUILDERS.md` before writing code: they hold the ExtendScript rules and the AE 26 traps we have measured.
- Restart AE after any manifest change. For code changes, reload the service page at `http://localhost:8097` (the panel is on `8096`); no AE restart is needed. That covers `core.jsx` too: ExtendScript keeps `__chromaAe` across the reload, but the boot evaluates `core.jsx` again when its size or modified time differs from the copy it loaded (`buildBootScript` in `panel/client/common.js`); the `host/ext/*.jsx` files load on every boot.
- Commit the output of `npm run bundle`: CI checks that the bundle is up to date.
- Host code can be tested without AE: `server/test/support/fake-ae.ts` is a small simulated AE DOM, and `host-jsx*.test.ts` run `panel/host/*.jsx` against it under `node:vm`. It follows AE where the host code depends on it, but only a live run in AE proves the code.
- **Never install the ZXP on a machine that has the dev junction.** An installer could delete through it into the repo. Run `install-dev.ps1 -Uninstall` first.
- **A system-wide install hides the dev junction.** With the same bundle id in `C:\Program Files (x86)\Common Files\Adobe\CEP\extensions` (for example a ZXP install of a release), CEP loads that copy and ignores the per-user junction in `%APPDATA%\Adobe\CEP\extensions`, so AE runs the release, not your checkout. Move that folder out of `extensions` for the dev run (and back afterwards), then restart AE (Emre, 2026-11-21).

## Releasing

1. Bump `VERSION`, and to the same number `version` in `server/package.json` and `server/package-lock.json`, `SERVER_VERSION` in `server/src/mcp-rpc.ts` and the versions in `panel/CSXS/manifest.xml`. Then run `npm run bundle` in `server/` and commit `panel/client/mcp-bundle.cjs` with the bump: the panel's MCP is that bundle, which carries its own copy of `SERVER_VERSION`, and `package.ps1` ships it as it is, so without a rebuild the release reports the old version and CI's bundle check fails. `test/version.test.ts` fails until all of them match; a dev install reads the checked-in manifest.
2. Put `ZXPSignCmd.exe` in `build/` (gitignored). Copies live in `AFX-VoxMark/build/` and `AFX_Gulp/builds/signing/win/`.
3. Run `op-sa op run --env-file scripts/release.env -- pwsh -NoProfile -File scripts/package.ps1`. It stages the panel, stamps the version, signs, verifies and prints the SHA256. The certificate passphrase is in 1Password: Release Signing / "Chroma AE MCP ZXP cert".
4. Tag `vX.Y.Z` on the build commit, then create the GitHub release with the `.zxp` and its SHA256.

## QA

- **Live smoke test** (`qa/smoke-mcp.mjs`): most tools against a running AE in a throwaway project (the 24 wave 4 and 5 tools have no steps yet; see `qa/README.md`). It refuses to start unless AE has an empty, QA-owned or `/_work/qa` project open.
- **Product scenarios** (`qa/runner.js`): runs a product's real ExtendScript (**VoxMark**, **Gulp**) in a real AE against throwaway projects, loading it the way the product does, and asserts AE state in separate calls.
  ```
  node qa/runner.js qa/scenarios/voxmark      # report: qa/out/report.md + junit.xml
  ```
- **Self-hosted runner** (`qa/ci-live.mjs`, `.github/workflows/ae-live.yml`): runs the smoke test on a machine with AE. Ready, but no runner is registered yet (`docs/CI-RUNNER.md`).

Details in `qa/README.md` and `docs/QA-HARNESS.md`.
