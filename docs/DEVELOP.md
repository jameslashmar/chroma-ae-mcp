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

The Release workflow (`.github/workflows/release.yml`) builds, signs and publishes a release on GitHub, so anyone with write access can release. Jay approves each run before the certificate is used.

1. **Bump the version in a pull request.** Bump `VERSION`, and to the same number `version` in `server/package.json` and `server/package-lock.json`, `SERVER_VERSION` in `server/src/mcp-rpc.ts` and the versions in `panel/CSXS/manifest.xml`. Then run `npm run bundle` in `server/` and commit `panel/client/mcp-bundle.cjs` with the bump: the panel's MCP is that bundle, which carries its own copy of `SERVER_VERSION`, and `package.ps1` ships it as it is, so without a rebuild the release reports the old version and CI's bundle check fails. `test/version.test.ts` fails until all of them match; a dev install reads the checked-in manifest. Update the release line at the top of `README.md` too.
2. **Write the release notes** in `docs/releases/X.Y.Z.md`, in the same pull request or a later one: Markdown as it should appear on the release page, with no title (the release is titled `vX.Y.Z`) and no SHA256 line (the workflow adds it). `docs/releases/0.10.0.md` is an example. The workflow reads the notes from `main`, so they can still be corrected after the version bump is merged.
3. **Merge, and let CI finish on `main`** for the merge commit. To check the release can go out, run `git fetch origin`, then `node scripts/release-check.mjs vX.Y.Z`. The workflow runs the same check first.
4. **Tag, if you want the tag signed.** Tag the merge commit and push the tag: `git tag -s vX.Y.Z -m "chroma-ae-mcp X.Y.Z" <commit>`, then `git push origin vX.Y.Z`. Without a pushed tag, the workflow makes an unsigned tag on `main`'s latest commit. Pushing a tag doesn't start anything.
5. **Start the release:** Actions > Release > Run workflow, with branch `main` and the tag `vX.Y.Z`, or `gh workflow run release.yml --ref main -f tag=vX.Y.Z`. The **Check** job refuses the release if any of these fails:
   - the commit is on `main`;
   - `VERSION` matches the tag;
   - the release notes are there;
   - the tag has no release yet;
   - CI passed on the commit. Check waits up to 30 minutes for it.
6. **Approve (Jay).** GitHub asks the `release` environment's reviewer to approve the **Sign** job: use Review deployments on the run page or the GitHub app. Approve only a run that was started on `main` and whose Check job passed.
   - **Sign** runs on a Windows runner. It fetches Adobe's ZXPSignCmd (`scripts/get-zxpsigncmd.ps1`: a pinned build, checked against its SHA256), then `scripts/package.ps1` stages, stamps, signs and verifies the ZXP.
   - **Publish** creates the release with the ZXP, the notes and the SHA256 line, plus a build provenance attestation. Anyone can check it with `gh attestation verify chroma-ae-mcp-X.Y.Z.zxp -R jameslashmar/chroma-ae-mcp`.
7. **Check the release page:** the downloaded ZXP's SHA256 matches the line in the notes.

**Dry run.** Tick "Dry run" (or pass `-f dry_run=true`) to build and sign with the real certificate without tagging or publishing. The ZXP is kept as the run's `zxp` artifact for 30 days. Use it after changing the workflow, the packaging or the certificate. Check only warns about the notes, an existing release and CI.

**Signing locally.** Use this for a hotfix from an older tag (the workflow releases only commits on `main`) or when GitHub Actions is down:
1. Fetch ZXPSignCmd into `build/`: `pwsh -NoProfile -File scripts/get-zxpsigncmd.ps1`.
2. Run `op-sa op run --env-file scripts/release.env -- pwsh -NoProfile -File scripts/package.ps1`. It stages the panel, stamps the version, signs, verifies and prints the SHA256. The certificate password is in 1Password: Release Signing / "Chroma AE MCP ZXP cert".
3. Tag `vX.Y.Z` on the build commit.
4. Create the GitHub release with the `.zxp`. End its notes with the line `` **ZXP SHA256:** `<hash>` ``.

### The release environment

The `release` environment (Settings > Environments) holds two secrets: the certificate (`ZXP_CERT_P12_BASE64`, the `.p12` in base64) and its password (`ZXP_CERT_PASSWORD`). It hands them only to runs from `main` (its deployment branch rule), after a required reviewer approves the run. `main` changes only through reviewed pull requests, so unreviewed code never sees the certificate. Keep it that way: if `main` stopped requiring a review, anyone with write access could merge a workflow that copies the certificate.

To replace the certificate or its password, run `op-sa op run --env-file scripts/release.env -- pwsh -NoProfile -File scripts/set-release-secrets.ps1`. If the environment is missing, the script creates it first: `main` only, with the person running the script as the reviewer.

## QA

- **Live smoke test** (`qa/smoke-mcp.mjs`): most tools against a running AE in a throwaway project (the 24 wave 4 and 5 tools have no steps yet; see `qa/README.md`). It refuses to start unless AE has an empty, QA-owned or `/_work/qa` project open.
- **Product scenarios** (`qa/runner.js`): runs a product's real ExtendScript (**VoxMark**, **Gulp**) in a real AE against throwaway projects, loading it the way the product does, and asserts AE state in separate calls.
  ```
  node qa/runner.js qa/scenarios/voxmark      # report: qa/out/report.md + junit.xml
  ```
- **Self-hosted runner** (`qa/ci-live.mjs`, `.github/workflows/ae-live.yml`): runs the smoke test on a machine with AE. Ready, but no runner is registered yet (`docs/CI-RUNNER.md`).

Details in `qa/README.md` and `docs/QA-HARNESS.md`.
