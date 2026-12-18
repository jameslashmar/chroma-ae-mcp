// qa/evidence-text.mjs — keeps paths, file names and user names out of the free text the
// live evidence report takes from the smoke test (a stop reason, a failure note, a skip reason).
// Pure: no file access, no After Effects. Used by qa/live-evidence.mjs.

const PATH = "<path>";
const EXT = "aep|aepx|aet|ffx|jsx|jsxbin|mov|mp4|m4v|avi|mkv|mxf|mp3|wav|aif|aiff|png|jpg|jpeg|gif|tif|tiff|psd|ai|exr|dpx|tga|bmp|svg|json|log|txt|csv|srt|vtt|xml|zip";

/** The guard's own stop reason says which project was open; the report only says it was not a scratch one. */
const GUARD = /Refusing to run QA harness: open project[\s\S]*/;

export function cleanEvidenceText(value, max = 300) {
  let s = String(value ?? "");
  s = s.replace(GUARD, "Refusing to run QA harness: the open project is not a QA scratch project");
  // Anything quoted that looks like a path or a file name.
  s = s.replace(/(["'`])((?:(?!\1)[^\n])*?)\1/g, (whole, _q, inner) => (/[\\/]/.test(inner) || new RegExp(`\\.(?:${EXT})$`, "i").test(inner) || /^~|^%\w+%/.test(inner) ? `"${PATH}"` : whole));
  // file:// URLs, Windows drive and UNC paths (spaces allowed up to a file extension, else to the next space).
  s = s.replace(/file:\/\/\/?\S+/gi, PATH);
  s = s.replace(new RegExp(`[A-Za-z]:[\\\\/][^\\n"'<>|]*?\\.(?:${EXT})\\b`, "gi"), PATH);
  s = s.replace(/[A-Za-z]:[\\/][^\s"'<>|]*/g, PATH);
  s = s.replace(/\\\\[^\s\\/"']+[\\/][^\s"'<>|]*/g, PATH);
  // macOS / Linux absolute paths, home-relative and environment-variable paths.
  s = s.replace(new RegExp(`/(?:Users|home|Volumes|private|var|tmp|mnt|opt|Library|Applications)/[^\\n"'<>|]*?\\.(?:${EXT})\\b`, "g"), PATH);
  s = s.replace(/\/(?:Users|home|Volumes|private|var|tmp|mnt|opt|Library|Applications|_work)(?:\/[^\s"'<>|]*)?/g, PATH);
  s = s.replace(/~[\\/][^\s"'<>|]*/g, PATH);
  s = s.replace(/%[A-Za-z_]+%[\\/][^\s"'<>|]*/g, PATH);
  // A bare file name.
  s = s.replace(new RegExp(`[^\\s"'<>|\\\\/]+\\.(?:${EXT})\\b`, "gi"), PATH);
  return s.slice(0, max);
}
