#!/usr/bin/env node

/**
 * scripts/audit-python-pins.mjs
 *
 * Checks every package pinned in the hash-locked Python environments (panel/tools/segment/req-*.txt and
 * panel/tools/corridorkey/req-*.txt) against the OSV vulnerability database (https://api.osv.dev, PyPI).
 * Run it when a lock is regenerated, and now and then between releases: a lock never moves by itself, so a
 * new advisory is only seen here.
 *
 * Usage: node scripts/audit-python-pins.mjs [--offline] [--ignore ID[,ID...]] [--json]
 *
 * Output: one block per lock listing each advisory (id, CVE aliases, package and pinned version, the fixed
 * version, severity, one-line summary). Exit code 1 when an advisory has a fixed version newer than the pin,
 * 0 otherwise (nothing found, only advisories with no fix yet, or everything named in --ignore). With
 * --offline, or when api.osv.dev cannot be reached, it prints "skipped (no network)" and exits 0, so a
 * machine without a connection never fails on it. It is not part of `npm test` for that reason.
 *
 * The script cannot know a lock's constraints. A fix that needs transformers 5 or numpy 2 inside the
 * CorridorKey environment shows as fixable here; decide it by hand and pass its id to --ignore.
 * Only a package's own pin is queried: no dependency resolution happens here, and no network call carries
 * anything but package names and versions.
 *
 * No dependencies: Node 18 or newer (global fetch).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOCK_DIRS = ["panel/tools/segment", "panel/tools/corridorkey"];
const OSV = "https://api.osv.dev/v1";
const BATCH = 500;

const argv = process.argv.slice(2);
const offline = argv.includes("--offline");
const asJson = argv.includes("--json");
const ignore = new Set();
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--ignore" && argv[i + 1]) for (const id of argv[++i].split(",")) ignore.add(id.trim());
}

/** PEP 503 name normalisation. */
const norm = (n) => n.toLowerCase().replace(/[-_.]+/g, "-");

/** `name==version` pins of a lock file (the local version, +cu128, is kept for display and dropped for the query). */
function parseLock(file) {
  const pins = [];
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)==([^\s\\]+)/.exec(line);
    if (m) pins.push({ name: norm(m[1]), version: m[2] });
  }
  return pins;
}

/** Compares two PEP 440-ish versions: numeric segments numerically, a pre-release (a, b, rc, dev) below its release. */
function cmpVersion(a, b) {
  const split = (v) => {
    const s = v.split("+")[0].toLowerCase();
    const parts = s.match(/\d+|[a-z]+/g) ?? [];
    return parts.map((p) => (/^\d+$/.test(p) ? { n: Number(p) } : { s: p }));
  };
  const A = split(a);
  const B = split(b);
  for (let i = 0; i < Math.max(A.length, B.length); i++) {
    const x = A[i];
    const y = B[i];
    if (!x && !y) return 0;
    // A missing segment is a release (0); a letter segment is a pre-release, which sorts below it.
    if (!x) return y.s ? 1 : y.n === 0 ? 0 : -1;
    if (!y) return x.s ? -1 : x.n === 0 ? 0 : 1;
    if (x.n !== undefined && y.n !== undefined) {
      if (x.n !== y.n) return x.n < y.n ? -1 : 1;
    } else if (x.s !== undefined && y.s !== undefined) {
      if (x.s !== y.s) return x.s < y.s ? -1 : 1;
    } else {
      return x.s !== undefined ? -1 : 1;
    }
  }
  return 0;
}

async function post(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

async function getVuln(id) {
  const res = await fetch(`${OSV}/vulns/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`vuln ${id}: HTTP ${res.status}`);
  return res.json();
}

/** The fixed versions of `vuln` for package `name` that lie above `version`, lowest first. */
function fixedVersions(vuln, name, version) {
  const fixed = new Set();
  for (const aff of vuln.affected ?? []) {
    if (!aff.package || norm(aff.package.name) !== name) continue;
    for (const r of aff.ranges ?? []) {
      if (r.type === "GIT") continue;
      for (const e of r.events ?? []) {
        if (e.fixed && cmpVersion(e.fixed, version) > 0) fixed.add(e.fixed);
      }
    }
  }
  return [...fixed].sort(cmpVersion);
}

function severity(vuln) {
  const db = vuln.database_specific?.severity;
  if (db) return String(db);
  // No named level: say which scoring system the vector is in (the vector itself is too long for a table).
  const s = vuln.severity?.[0];
  return s ? s.type : "";
}

const locks = [];
for (const dir of LOCK_DIRS) {
  const abs = path.join(root, dir);
  if (!fs.existsSync(abs)) continue;
  for (const f of fs.readdirSync(abs).filter((n) => /^req-.*\.txt$/.test(n)).sort()) {
    locks.push({ name: `${dir}/${f}`, pins: parseLock(path.join(abs, f)) });
  }
}
if (locks.length === 0) {
  console.log("no lock files found");
  process.exit(0);
}

if (offline) {
  console.log("skipped (no network): --offline");
  process.exit(0);
}

// One query per distinct package and version across all locks.
const distinct = new Map();
for (const l of locks) for (const p of l.pins) distinct.set(`${p.name}==${p.version.split("+")[0]}`, { name: p.name, version: p.version.split("+")[0] });
const keys = [...distinct.keys()];

let hits; // key -> [vuln id]
try {
  hits = new Map();
  for (let i = 0; i < keys.length; i += BATCH) {
    const slice = keys.slice(i, i + BATCH);
    const queries = slice.map((k) => ({ package: { name: distinct.get(k).name, ecosystem: "PyPI" }, version: distinct.get(k).version }));
    let results = (await post(`${OSV}/querybatch`, { queries })).results;
    // A query with many hits is paged: follow next_page_token for those.
    for (let q = 0; q < slice.length; q++) {
      const ids = new Set((results[q]?.vulns ?? []).map((v) => v.id));
      let token = results[q]?.next_page_token;
      while (token) {
        const more = await post(`${OSV}/query`, { ...queries[q], page_token: token });
        for (const v of more.vulns ?? []) ids.add(v.id);
        token = more.next_page_token;
      }
      hits.set(slice[q], [...ids]);
    }
  }
} catch (e) {
  if (e instanceof TypeError || e?.name === "TimeoutError" || /fetch failed/i.test(String(e))) {
    console.log(`skipped (no network): ${e.cause?.code ?? e.message}`);
    process.exit(0);
  }
  console.error(`OSV query failed: ${e.message}`);
  process.exit(2);
}

const vulnIds = [...new Set([...hits.values()].flat())];
const vulns = new Map();
try {
  for (let i = 0; i < vulnIds.length; i += 10) {
    await Promise.all(vulnIds.slice(i, i + 10).map(async (id) => vulns.set(id, await getVuln(id))));
  }
} catch (e) {
  console.error(`OSV query failed: ${e.message}`);
  process.exit(2);
}

let failing = 0;
const report = [];
for (const l of locks) {
  const rows = [];
  for (const p of l.pins) {
    const v = p.version.split("+")[0];
    for (const id of hits.get(`${p.name}==${v}`) ?? []) {
      const vuln = vulns.get(id);
      if (!vuln || vuln.withdrawn) continue;
      const fixed = fixedVersions(vuln, p.name, v);
      const cves = (vuln.aliases ?? []).filter((a) => a.startsWith("CVE-"));
      const ignored = ignore.has(id) || (vuln.aliases ?? []).some((a) => ignore.has(a));
      rows.push({
        id,
        aliases: cves,
        package: p.name,
        version: p.version,
        fixed: fixed[0] ?? null,
        severity: severity(vuln),
        summary: (vuln.summary ?? vuln.details ?? "").split("\n")[0].slice(0, 80),
        ignored,
      });
      if (fixed.length > 0 && !ignored) failing++;
    }
  }
  report.push({ lock: l.name, packages: l.pins.length, advisories: rows });
}

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
} else {
  for (const r of report) {
    console.log(`\n${r.lock}  (${r.packages} packages, ${r.advisories.length} advisories)`);
    if (r.advisories.length === 0) continue;
    const head = ["id", "cve", "package", "pinned", "fixed in", "severity", "summary"];
    const body = r.advisories.map((a) => [
      a.id + (a.ignored ? " (ignored)" : ""),
      a.aliases.join(",") || "-",
      a.package,
      a.version,
      a.fixed ?? "no fix yet",
      a.severity || "-",
      a.summary,
    ]);
    const w = head.map((h, c) => Math.max(h.length, ...body.map((b) => b[c].length)));
    const line = (cells) => "  " + cells.map((c, i) => c.padEnd(w[i])).join("  ").trimEnd();
    console.log(line(head));
    for (const b of body) console.log(line(b));
  }
  console.log(`\n${locks.length} locks, ${distinct.size} distinct pins, ${vulnIds.length} advisories, ${failing} with a newer fixed version.`);
}
process.exit(failing > 0 ? 1 : 0);
