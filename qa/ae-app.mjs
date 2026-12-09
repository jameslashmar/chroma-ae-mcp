// qa/ae-app.mjs — which After Effects app a macOS QA script quits and reopens.
//
// The app is named after its year ("Adobe After Effects 2027"), or "(Beta)". A script that names
// one year restarts the wrong After Effects when another is the one serving the panel, so the name
// comes from what is running: the process whose bundle serves the service, matched to the
// service's version when more than one After Effects runs. With none running, the newest installed.

/** "27.0x78" -> 2027; null for anything else. */
export function aeYear(aeVersion) {
  const m = /^(\d+)\./.exec(String(aeVersion ?? "").trim());
  if (!m) return null;
  const major = parseInt(m[1], 10);
  return major >= 20 && major <= 60 ? 2000 + major : null;
}

/**
 * The app name to quit and open, from `ps -axo command=` lines, the service's AE version and the
 * names in /Applications. Never null: falls back to the newest "Adobe After Effects <year>".
 */
export function pickAeAppMac({ psLines = [], aeVersion = null, installed = [] }) {
  const running = [];
  for (const line of psLines) {
    const m = /\/([^/]*After Effects[^/]*)\.app\/Contents\/MacOS\/After Effects(?:\s|$)/.exec(line);
    if (m && !running.includes(m[1])) running.push(m[1]);
  }
  const year = aeYear(aeVersion);
  if (running.length) return (year && running.find((n) => n.includes(String(year)))) || running[0];
  const years = installed.filter((n) => /^Adobe After Effects \d{4}$/.test(n)).sort().reverse();
  if (year && years.includes(`Adobe After Effects ${year}`)) return `Adobe After Effects ${year}`;
  return years[0] ?? "Adobe After Effects 2027";
}
