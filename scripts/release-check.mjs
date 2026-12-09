#!/usr/bin/env node
// scripts/release-check.mjs: can this release go out? Checked before anything is signed.
//
//   node scripts/release-check.mjs vX.Y.Z [--main <sha>] [--wait <minutes>] [--dry-run]
//
// The Release workflow's first job runs it (.github/workflows/release.yml), and anyone can
// run it by hand before starting the workflow (docs/DEVELOP.md, "Releasing"). It refuses
// the release unless:
//   - the tag is vX.Y.Z (a suffix such as -beta.1 makes a pre-release) and VERSION at the
//     release commit says X.Y.Z;
//   - the release commit is on main. It is the pushed tag's commit, or main's latest commit
//     when the tag doesn't exist yet (the workflow then makes the tag there);
//   - docs/releases/X.Y.Z.md on main holds the release notes, without the SHA256 line
//     (the workflow adds it);
//   - the tag has no release yet;
//   - CI's required jobs passed on the release commit. --wait gives them that many minutes
//     to finish (CI on a fresh merge takes about 15).
// --dry-run (build and sign only, nothing published) reports the notes, release and CI
// checks but doesn't fail on them.
// Writes tag, version, sha, prerelease and tag_exists to $GITHUB_OUTPUT when that is set.
// Plain Node 20, no dependencies; needs git, and gh (signed in, or GH_TOKEN in Actions).

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * CI jobs that must pass on the release commit: the ones branch protection requires on a
 * pull request, less Live evidence (pull requests only), plus the packaging job.
 * Names as GitHub shows them; keep in step with .github/workflows/ci.yml.
 */
export const REQUIRED_CI = [
  "windows-latest / Node 20",
  "windows-latest / Node 22",
  "windows-latest / Node 24",
  "Panel MCP on AE's CEP Node (17.7.2)",
  "Dependency audit",
  "Package ZXP (throwaway certificate)",
];

const TAG_RE = /^v(\d+\.\d+\.\d+)(-[0-9A-Za-z.-]+)?$/;

/** "v1.2.3" -> { version: "1.2.3", prerelease: false }; "v1.2.3-beta.1" -> prerelease. null when not a release tag. */
export function parseTag(tag) {
  const m = TAG_RE.exec(String(tag ?? ""));
  if (!m) return null;
  return { version: m[1] + (m[2] ?? ""), prerelease: Boolean(m[2]) };
}

/** The commit `ref` names in `git ls-remote` output; an annotated tag's peeled `^{}` line wins. */
export function commitFromLsRemote(out, ref) {
  let direct = null;
  let peeled = null;
  for (const line of String(out ?? "").split("\n")) {
    const [sha, name] = line.trim().split(/\s+/);
    if (!sha || !name) continue;
    if (name === `${ref}^{}`) peeled = sha;
    else if (name === ref) direct = sha;
  }
  return peeled ?? direct;
}

/** Problems with the release notes text (empty list = fine). */
export function notesProblems(text, version) {
  const p = [];
  const t = String(text ?? "").trim();
  if (t.length < 20) p.push(`docs/releases/${version}.md on main is missing or empty: write the release notes there first`);
  else if (/ZXP SHA256/i.test(t)) p.push(`docs/releases/${version}.md has a ZXP SHA256 line: take it out, the workflow adds it`);
  return p;
}

/**
 * Where CI stands on a commit, from the check runs GitHub lists for it.
 * Uses the latest run of each name (a re-run replaces a failure).
 * Returns { failed: ["name: conclusion"], pending: [names], ok: boolean }.
 */
export function ciState(checkRuns, required = REQUIRED_CI) {
  const latest = new Map();
  for (const r of checkRuns ?? []) {
    const prev = latest.get(r.name);
    if (!prev || Number(r.id) > Number(prev.id)) latest.set(r.name, r);
  }
  const failed = [];
  const pending = [];
  for (const name of required) {
    const r = latest.get(name);
    if (!r || r.status !== "completed") pending.push(name);
    else if (r.conclusion !== "success") failed.push(`${name}: ${r.conclusion}`);
  }
  return { failed, pending, ok: failed.length === 0 && pending.length === 0 };
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function gitOk(args) {
  try {
    execFileSync("git", args, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function repoPath() {
  return process.env.GITHUB_REPOSITORY ?? "{owner}/{repo}";
}

/** gh api GET; returns parsed JSON, or null on a 404. */
function ghApi(path) {
  try {
    return JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  } catch (e) {
    const msg = String(e.stderr ?? "") + String(e.stdout ?? "");
    if (/HTTP 404|Not Found/.test(msg)) return null;
    throw new Error(`gh api ${path} failed: ${msg.trim() || e.message}`);
  }
}

function parseArgs(argv) {
  const a = { tag: null, main: null, wait: 0, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === "--main") a.main = argv[++i];
    else if (v === "--wait") a.wait = Number(argv[++i]);
    else if (v === "--dry-run") a.dryRun = true;
    else if (!a.tag) a.tag = v;
    else throw new Error(`unexpected argument: ${v}`);
  }
  if (!(a.wait >= 0)) throw new Error("--wait takes a number of minutes");
  return a;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const inActions = Boolean(process.env.GITHUB_ACTIONS);
  const problems = [];
  const warnings = [];
  // In a dry run, what only matters for publishing is reported, not enforced.
  const soft = (msgs) => (args.dryRun ? warnings : problems).push(...msgs);

  const parsed = parseTag(args.tag);
  if (!parsed) {
    console.error(`Not a release tag: "${args.tag ?? ""}". Use vX.Y.Z, e.g. v0.10.1.`);
    process.exit(1);
  }
  const { version, prerelease } = parsed;
  const tag = args.tag;

  const mainSha = args.main ?? commitFromLsRemote(git(["ls-remote", "origin", "refs/heads/main"]), "refs/heads/main");
  if (!mainSha || !gitOk(["cat-file", "-e", `${mainSha}^{commit}`])) {
    console.error(`main's commit ${mainSha ?? "(unknown)"} isn't here: run git fetch origin first.`);
    process.exit(1);
  }

  const tagSha = commitFromLsRemote(git(["ls-remote", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`]), `refs/tags/${tag}`);
  const sha = tagSha ?? mainSha;
  if (!gitOk(["cat-file", "-e", `${sha}^{commit}`])) {
    console.error(`The tag's commit ${sha} isn't here: run git fetch origin --tags first.`);
    process.exit(1);
  }

  if (!gitOk(["merge-base", "--is-ancestor", sha, mainSha])) {
    problems.push(`${tag} points at ${sha.slice(0, 12)}, which is not on main. The workflow releases only commits on main (a hotfix from an older tag is signed locally: docs/DEVELOP.md).`);
  }

  let fileVersion = "";
  try {
    fileVersion = git(["show", `${sha}:VERSION`]).trim();
  } catch {
    fileVersion = "";
  }
  if (fileVersion !== version) problems.push(`VERSION at ${sha.slice(0, 12)} says "${fileVersion}", not ${version}: merge the version bump first.`);

  let notes = "";
  try {
    notes = git(["show", `${mainSha}:docs/releases/${version}.md`]);
  } catch {
    notes = "";
  }
  soft(notesProblems(notes, version));

  const existing = ghApi(`repos/${repoPath()}/releases/tags/${tag}`);
  if (existing) soft([`${tag} already has a release: ${existing.html_url}`]);

  const deadline = Date.now() + args.wait * 60_000;
  let ci;
  for (;;) {
    const res = ghApi(`repos/${repoPath()}/commits/${sha}/check-runs?per_page=100`);
    ci = ciState(res?.check_runs ?? []);
    if (ci.failed.length || ci.ok || Date.now() >= deadline) break;
    console.log(`Waiting for CI on ${sha.slice(0, 12)}: ${ci.pending.join(", ")}`);
    await sleep(30_000);
  }
  if (ci.failed.length) soft([`CI failed on ${sha.slice(0, 12)}: ${ci.failed.join("; ")}. Fix main, then release the fixed commit.`]);
  else if (ci.pending.length) {
    soft([
      `CI hasn't passed on ${sha.slice(0, 12)} yet (${ci.pending.join(", ")}). Wait for it, or start it with \`gh workflow run ci.yml --ref main\` if it never ran.`,
    ]);
  }

  const summary = [
    `Release ${tag}${prerelease ? " (pre-release)" : ""}${args.dryRun ? ", dry run" : ""}`,
    `  commit   ${sha}${tagSha ? ` (tag ${tag})` : " (main's latest commit; the tag will be made there)"}`,
    `  VERSION  ${fileVersion || "(missing)"}`,
    `  notes    docs/releases/${version}.md ${notes.trim() ? "found" : "missing"}`,
    `  CI       ${ci.ok ? "passed" : ci.failed.length ? "failed" : "not finished"}`,
  ].join("\n");
  console.log(summary);
  for (const w of warnings) console.log(inActions ? `::warning::${w}` : `warning: ${w}`);
  for (const p of problems) console.error(inActions ? `::error::${p}` : `problem: ${p}`);

  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `tag=${tag}\nversion=${version}\nsha=${sha}\nprerelease=${prerelease}\ntag_exists=${Boolean(tagSha)}\n`,
    );
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = [...problems.map((p) => `- ❌ ${p}`), ...warnings.map((w) => `- ⚠️ ${w}`)];
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## ${problems.length ? "Release refused" : "Release checks passed"}\n\n\`\`\`\n${summary}\n\`\`\`\n\n${lines.join("\n")}\n`);
  }
  if (!problems.length) console.log(args.dryRun ? "Dry run: checks done." : "Ready to release.");
  process.exit(problems.length ? 1 : 0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  main().catch((e) => {
    console.error(e.message ?? e);
    process.exit(1);
  });
}
