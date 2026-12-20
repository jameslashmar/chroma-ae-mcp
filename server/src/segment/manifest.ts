/**
 * server/src/segment/manifest.ts
 *
 * Everything the segmentation runtime installer (install.ts) downloads, pinned: uv per platform with the sha256 of
 * its official release asset, the Python uv installs, one hash-checked lock file per platform and torch build, and
 * the SAM 2.1 weights at a fixed Hugging Face commit with every file's size and hash. Each value says where it comes
 * from. Changing one means regenerating or re-measuring what it names (scripts/compile-segment-locks.sh for the
 * lock files).
 *
 * Sizes are bytes, measured 2026-12-02: uv and Python archives by download, wheels from the package indexes (the
 * wheel each lock installs on its platform; unpacked = the sum of the zip's uncompressed sizes), weights from the
 * Hugging Face API. "approx" marks the few that are estimates.
 */

// ---------- uv ----------

export const UV_VERSION = "0.13.12";

/** Where the runtime can be installed. Anything else is unsupported (see unsupportedReason). */
export type PlatformKey = "win-x64" | "mac-arm64" | "linux-x64";

export interface UvAsset {
  /** Rust target triple of the release asset. */
  target: string;
  url: string;
  /** From the release's own `<asset>.sha256` file (github.com/astral-sh/uv/releases/tag/0.13.12). */
  sha256: string;
  /** Download size. */
  bytes: number;
  archive: "zip" | "tar.gz";
  /** Leading folders tar drops on extraction: the tarballs hold `uv-<target>/uv`, the zip holds `uv.exe` at its top. */
  strip: number;
  /** The executable, relative to the folder it is extracted into. */
  exe: string;
  /** Extracted size of the whole archive (uv, uvx and on Windows uvw), from the archive listing. */
  disk_bytes: number;
}

const UV_RELEASE = `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}`;

export const UV_ASSETS: Record<PlatformKey, UvAsset> = {
  "win-x64": {
    target: "x86_64-pc-windows-msvc",
    url: `${UV_RELEASE}/uv-x86_64-pc-windows-msvc.zip`,
    sha256: "12c4aa5774d2924cbc8b9b7a6b351951f9dfc5d7f11995742ed558434114bd1d",
    bytes: 15_723_714,
    archive: "zip",
    strip: 0,
    exe: "uv.exe",
    disk_bytes: 33_649_552,
  },
  "mac-arm64": {
    target: "aarch64-apple-darwin",
    url: `${UV_RELEASE}/uv-aarch64-apple-darwin.tar.gz`,
    sha256: "d905e1a64548255c3ed1235fc933e5f7d0d5b7351d2b458c715d47577fe1412c",
    bytes: 14_648_604,
    archive: "tar.gz",
    strip: 1,
    exe: "uv",
    disk_bytes: 28_857_200,
  },
  "linux-x64": {
    target: "x86_64-unknown-linux-gnu",
    url: `${UV_RELEASE}/uv-x86_64-unknown-linux-gnu.tar.gz`,
    sha256: "0bc2e0afabc7791518b20545e54bc5dec8c401b4063ce4b5060133a73210f8ee",
    bytes: 17_324_785,
    archive: "tar.gz",
    strip: 1,
    exe: "uv",
    disk_bytes: 39_339_848,
  },
};

// ---------- Python ----------

/**
 * The exact CPython uv installs (`uv python install 3.12.16`). uv 0.13.12 takes it from python-build-standalone
 * release 20261201 through releases.astral.sh and checks the archive against the sha256 compiled into uv, so
 * pinning uv pins these bytes too.
 */
export const PYTHON_VERSION = "3.12.16";
export const PYTHON_BUILD = "20261201";

export const PYTHON_DOWNLOAD_BYTES: Record<PlatformKey, number> = {
  "win-x64": 22_379_892,
  "mac-arm64": 25_272_624,
  "linux-x64": 34_760_539,
};

/** Installed size: Windows measured on the spike (66,033,736); macOS and Linux approx (about 3x the archive). */
export const PYTHON_DISK_BYTES: Record<PlatformKey, number> = {
  "win-x64": 66_033_736,
  "mac-arm64": 76_000_000,
  "linux-x64": 105_000_000,
};

// ---------- packages ----------

/** What every lock installs; the other packages are their dependencies (exact versions in each lock file). */
export const PACKAGE_VERSIONS = {
  torch: "2.11.0",
  torchvision: "0.26.0",
  transformers: "5.25.0",
  accelerate: "1.16.0",
  "huggingface-hub": "2.5.0",
  numpy: "2.5.5",
  pillow: "13.0.0",
} as const;

export type Backend = "cu128" | "cu126" | "cpu" | "mps";
export type Device = "cuda" | "mps" | "cpu";

export type LockKey = "win-cu128" | "win-cu126" | "win-cpu" | "mac-arm64" | "linux-cu128" | "linux-cu126" | "linux-cpu";

export const PYPI_INDEX = "https://pypi.org/simple";

export interface LockSpec {
  key: LockKey;
  /** File name in panel/tools/segment (beside chroma_segment.py). */
  file: string;
  platform: PlatformKey;
  backend: Backend;
  device: Device;
  /** `uv pip compile --python-platform` it was resolved for. */
  python_platform: string;
  torch: string;
  torchvision: string;
  /** The same index options at compile and install time; the lock file repeats the URLs (--emit-index-url). */
  index_url: string;
  extra_index_urls: string[];
  index_strategy: "first-index" | "unsafe-best-match";
  /** Packages in the lock. */
  packages: number;
  /** Wheels this platform downloads. */
  download_bytes: number;
  /** Those wheels unpacked: the venv's size (the uv cache holds the same files, hardlinked or cloned). */
  disk_bytes: number;
  /** Longest file path inside site-packages (the long-path check uses it). */
  deepest_path_chars: number;
}

const TORCH_INDEX = "https://download.pytorch.org/whl";

function lock(
  key: LockKey,
  platform: PlatformKey,
  backend: Backend,
  pythonPlatform: string,
  localVersion: string,
  packages: number,
  downloadBytes: number,
  diskBytes: number,
  deepest: number
): LockSpec {
  const suffix = localVersion ? `+${localVersion}` : "";
  return {
    key,
    file: `req-${key}.txt`,
    platform,
    backend,
    device: backend === "cpu" ? "cpu" : backend === "mps" ? "mps" : "cuda",
    python_platform: pythonPlatform,
    torch: `${PACKAGE_VERSIONS.torch}${suffix}`,
    torchvision: `${PACKAGE_VERSIONS.torchvision}${suffix}`,
    index_url: PYPI_INDEX,
    extra_index_urls: localVersion ? [`${TORCH_INDEX}/${localVersion}`] : [],
    index_strategy: localVersion ? "unsafe-best-match" : "first-index",
    packages,
    download_bytes: downloadBytes,
    disk_bytes: diskBytes,
    deepest_path_chars: deepest,
  };
}

/**
 * One lock per platform and torch build. Torch comes from PyTorch's own index where PyPI has the wrong build:
 * PyPI's Windows torch is CPU-only and its Linux torch 2.11.0 is built for CUDA 13 (cuda-toolkit 13.0.2).
 * macOS and Windows CPU use PyPI alone.
 */
export const LOCKS: Record<LockKey, LockSpec> = {
  "win-cu128": lock("win-cu128", "win-x64", "cu128", "x86_64-pc-windows-msvc", "cu128", 45, 2_823_997_707, 4_603_516_223, 119),
  "win-cu126": lock("win-cu126", "win-x64", "cu126", "x86_64-pc-windows-msvc", "cu126", 45, 2_666_423_217, 4_358_839_603, 119),
  "win-cpu": lock("win-cpu", "win-x64", "cpu", "x86_64-pc-windows-msvc", "", 45, 180_169_579, 644_745_340, 119),
  "mac-arm64": lock("mac-arm64", "mac-arm64", "mps", "aarch64-apple-darwin", "", 44, 139_355_000, 545_852_810, 137),
  "linux-cu128": lock("linux-cu128", "linux-x64", "cu128", "x86_64-unknown-linux-gnu", "cu128", 63, 4_016_967_239, 7_078_772_000, 119),
  "linux-cu126": lock("linux-cu126", "linux-x64", "cu126", "x86_64-unknown-linux-gnu", "cu126", 63, 3_607_544_622, 6_395_659_604, 119),
  "linux-cpu": lock("linux-cpu", "linux-x64", "cpu", "x86_64-unknown-linux-gnu", "cpu", 44, 258_827_801, 940_157_917, 119),
};

/** Measured on the spike (Windows, cu128, RTX 3080 Ti): the venv took 4.46 GiB with opencv in it; torch downloaded in 52 s and first imported with CUDA in 31 s, cold. */
export const MEASURED_WIN_CU128 = { venv_gib: 4.46, torch_download_s: 52, first_cuda_import_s: 31 } as const;

// ---------- NVIDIA ----------

export interface CudaBuild {
  backend: "cu128" | "cu126";
  /** Lowest compute capability with kernels in the build (major.minor as a number). */
  min_compute_capability: number;
  /** Highest one with kernels in the build; a newer GPU is untested (no PTX to fall back on). */
  max_compute_capability: number;
  /** TORCH_CUDA_ARCH_LIST of the 2.11.0 wheels. */
  archs: { win32: string; linux: string };
  /** Driver of the CUDA toolkit's GA release: older drivers run it through minor-version compatibility. */
  toolkit_driver: { win32: string; linux: string };
}

/**
 * Arch lists from pytorch/pytorch v2.11.0: .ci/pytorch/windows/internal/cuda_config.bat lines 9-16 and
 * .ci/manywheel/build_cuda.sh lines 107-111. cu128 has no Maxwell, Pascal or Volta kernels; cu126 does, and
 * download.pytorch.org/whl/cu126 has torch 2.11.0+cu126 and torchvision 0.26.0+cu126 for Windows and Linux
 * (cp312), so a GPU below 7.5 gets cu126 rather than the CPU.
 * Toolkit drivers: NVIDIA's CUDA toolkit release notes, table "CUDA Toolkit and Corresponding Driver Versions".
 */
export const CUDA_BUILDS: Record<"cu128" | "cu126", CudaBuild> = {
  cu128: {
    backend: "cu128",
    min_compute_capability: 7.5,
    max_compute_capability: 12.9,
    archs: { win32: "7.5;8.0;8.6;9.0;10.0;12.0", linux: "7.5;8.0;8.6;9.0;10.0;12.0" },
    toolkit_driver: { win32: "570.65", linux: "570.26" },
  },
  cu126: {
    backend: "cu126",
    min_compute_capability: 5.0,
    max_compute_capability: 9.0,
    archs: { win32: "5.0;6.0;6.1;7.0;7.5;8.0;8.6;9.0", linux: "5.0;6.0;7.0;7.5;8.0;8.6;9.0" },
    toolkit_driver: { win32: "560.76", linux: "560.28.03" },
  },
};

/**
 * CUDA 12 minor-version compatibility: any CUDA 12.x build runs on driver 525 or newer (NVIDIA's release notes,
 * table "Minor Version Compatibility": 12.x >= 525). Below that the GPU cannot run either build: CPU.
 */
export const CUDA12_MIN_DRIVER_MAJOR = 525;

// ---------- models ----------

export type ModelName = "tiny" | "small" | "base-plus" | "large";

export interface ModelFile {
  path: string;
  bytes: number;
  /** sha256 of the content (Git LFS oid) for the weights. */
  sha256?: string;
  /** Git blob sha1 ("blob <size>\0" + content) for the small JSON files, which are not in LFS. */
  git_oid?: string;
}

export interface ModelSpec {
  name: ModelName;
  repo: string;
  /** Commit of the repo's main branch on 2026-12-02 (huggingface.co/api/models/<repo> "sha"; last change 2025-08-15). */
  revision: string;
  license: "apache-2.0";
  /** What the helper's fetch takes (allow_patterns *.json, *.safetensors), from the API's tree at that revision. */
  files: ModelFile[];
  bytes: number;
}

const PREPROCESSOR = { path: "preprocessor_config.json", bytes: 683, git_oid: "8499e53cb79bf1786a890021550e6994b9808f39" };
const PROCESSOR = { path: "processor_config.json", bytes: 95, git_oid: "7556f607c3581a19f545de09d8b3fc98502b9f36" };
const VIDEO_PREPROCESSOR = { path: "video_preprocessor_config.json", bytes: 705, git_oid: "aceb9b5b612e726cea11ae4db21c0964629aac3a" };

function model(name: ModelName, revision: string, config: ModelFile, weights: ModelFile): ModelSpec {
  const files = [config, weights, PREPROCESSOR, PROCESSOR, VIDEO_PREPROCESSOR];
  return {
    name,
    repo: `facebook/sam2.1-hiera-${name}`,
    revision,
    license: "apache-2.0",
    files,
    bytes: files.reduce((s, f) => s + f.bytes, 0),
  };
}

/** Ungated, Apache-2.0. Sizes match the spike's downloads (156 / 323 / 898 MB for tiny / base-plus / large). */
export const MODELS: Record<ModelName, ModelSpec> = {
  tiny: model(
    "tiny",
    "de431c4043854a71d8101e17995dfe596bf101a5",
    { path: "config.json", bytes: 5695, git_oid: "e8fa1e6d6d31299bba32d2f5759c2d156c8a6bd1" },
    { path: "model.safetensors", bytes: 155_908_064, sha256: "48c14467e5cf9e51870511feb72c89688e82dd74523142c0538b663e193ac2a7" }
  ),
  small: model(
    "small",
    "ee5bba1d82bb8749febdf90f45e84b687142ba03",
    { path: "config.json", bytes: 5698, git_oid: "be32655f86eff2add48c6f0b234187ca83df32bd" },
    { path: "model.safetensors", bytes: 184_305_280, sha256: "0a4067b11ce1e23d5229203f11c718a823060d15a4b23fa2372a7d4b77cbbc60" }
  ),
  "base-plus": model(
    "base-plus",
    "b7320756a13354e7530a63935656d35b2f91a290",
    { path: "config.json", bytes: 5705, git_oid: "d533fd56f99f6111e55b12b430d73bf5717ba5d0" },
    { path: "model.safetensors", bytes: 323_476_296, sha256: "2012733a0de5d03efd1bba550a2847c4551be9ef2e0d497c83074df66189f780" }
  ),
  large: model(
    "large",
    "665f8e2ad61cf5f53d65644ff27c8ee525124610",
    { path: "config.json", bytes: 5705, git_oid: "62a1dd93657b383ec1e9bad75699747951d307c7" },
    { path: "model.safetensors", bytes: 897_897_416, sha256: "dc407dce21301fd94abb395c5099b4f2c455fdc8a8f261ac3d0ea6d4cd197230" }
  ),
};

export const MODEL_NAMES = Object.keys(MODELS) as ModelName[];

// ---------- SAM 3 ----------

/** A model ae_segment_setup can install: a SAM 2.1 size or SAM 3. */
export type SetupModelName = ModelName | "sam3";

export const SAM3_REPO = "facebook/sam3";
export const SAM3_PAGE_URL = "https://huggingface.co/facebook/sam3";

/**
 * The commit of facebook/sam3's main branch that an install fetches (the same constant is SAM3_REVISION in
 * panel/tools/segment/chroma_segment.py; a test checks they agree). The repository is gated: a person asks for access
 * on its model page and Meta approves by hand. null would refuse every SAM 3 install with sam3_revision_unset.
 */
export const SAM3_REVISION: string | null = "3c879f39826c281e95690f02c7821c4de09afae7";

/**
 * A public, unmodified copy of Meta's files: the eight transformers files of facebook/sam3 at SAM3_REVISION, byte for
 * byte, with Meta's LICENSE from the same commit. Not gated, so it downloads with no Hugging Face account. The helper
 * pins the same two constants (a test checks they agree). facebook/sam3 is used only when this copy is gone.
 */
export const SAM3_MIRROR_REPO = "Madbadx/sam3-mirror";
export const SAM3_MIRROR_REVISION = "75a86d9aefe72dde06902f745ee90884ef5796ce";

/** The licence's main limits in plain words, shown in the panel before a download. The licence text itself governs. */
export const SAM3_LICENSE_LIMITS = [
  "You may use, change and share it under the terms of the licence.",
  "Not for anyone under trade sanctions.",
  "Not for military, warfare, nuclear, espionage or weapons purposes.",
  "It comes with no warranty.",
];

/** Where the person installs SAM 3. No tool can. */
export const SAM3_PANEL_STEPS =
  `In After Effects, open the Chroma AE MCP panel's settings (gear) menu, open SAM, tick "Include SAM 3 (text prompts): I accept Meta's SAM License" and press Install (with SAM 2.1 already installed, tick it and press Add SAM 3). No Hugging Face account is needed.`;

/** Meta's own licence, not Apache-2.0: use, modification and distribution under its terms, with trade-control limits. */
export const SAM3_LICENSE = { name: "SAM License", url: "https://github.com/facebookresearch/sam3/blob/main/LICENSE" } as const;

/**
 * What the helper's fetch takes at SAM3_REVISION (its SAM3_FILES, by name), with each file's size and hash as SAM 2.1's
 * are pinned: sha256 for the weights (the Git LFS oid), the Git blob id for the rest. Read from a snapshot fetched at
 * that commit and matched against the hub's own listing of it (size, blob id, lfs sha256), 2026-12-17. Not taken:
 * sam3.pt (Meta's own checkpoint format, 3,450,062,241 bytes, which transformers does not load), README.md, LICENSE,
 * .gitattributes.
 */
export const SAM3_FILES: ModelFile[] = [
  { path: "config.json", bytes: 25_843, git_oid: "3e600e765b0f1b4c52680aed9ad242c9a90f7ed1" },
  { path: "model.safetensors", bytes: 3_439_938_512, sha256: "6d06f0a5f84e435071fe6603e61d0b4cc7b40e0d39d487cfd4d67d8cc11cc14a" },
  { path: "processor_config.json", bytes: 1_712, git_oid: "9d3bd6df8a54852cd56087a3ae019cce051de2b2" },
  { path: "tokenizer.json", bytes: 3_642_073, git_oid: "bd1e367764006ad6a2249b1dcc0b20879c7c211f" },
  { path: "tokenizer_config.json", bytes: 799, git_oid: "1f20c0274c5d4581b5ccdcbdddd7a22729b5c57b" },
  { path: "special_tokens_map.json", bytes: 588, git_oid: "cf0682d6de72c1547f41b4f6d7c59f62deffef94" },
  { path: "vocab.json", bytes: 862_328, git_oid: "182766ce89b439768edadda342519f33802f5364" },
  { path: "merges.txt", bytes: 524_619, git_oid: "76e821f1b6f0a9709293c3b6b51ed90980b3166b" },
];

/** The download and the disk SAM 3 takes: the sum of SAM3_FILES (3.44 GB; the weights are 860 M parameters in fp32). */
export const SAM3_BYTES = SAM3_FILES.reduce((s, f) => s + f.bytes, 0);

/** Only for the fallback, when the public copy is gone: what a person must do to fetch from facebook/sam3. */
export const SAM3_ACCESS_STEPS =
  "Make a Hugging Face account (huggingface.co), open " + SAM3_PAGE_URL + " and request access (it asks for contact details and agreement to the SAM License); Meta approves each request by hand, which can take time. Then log in on this computer once with `hf auth login` in a terminal.";

/**
 * The weights an install fetches unless asked for others: SAM 2.1 large on every device, the model ae_segment runs
 * unless a call or the segment.model setting names another (settings.ts DEFAULT_SEGMENT_MODEL). A smaller one only
 * when the user asks for it: its edges are rougher.
 */
export const DEFAULT_MODEL: Record<Device, ModelName> = { cuda: "large", mps: "large", cpu: "large" };

// ---------- limits ----------

/** The design's floor for free space on the install drive; raised when the platform's estimate needs more. */
export const MIN_FREE_BYTES = 8_000_000_000;

/**
 * Windows long paths. Without HKLM\SYSTEM\CurrentControlSet\Control\FileSystem LongPathsEnabled = 1 a path may
 * hold 259 characters. The deepest file is torch/include/ATen/native/transformers/cuda/mem_eff_attention/iterators/
 * predicated_tile_access_iterator_residual_last.h, 119 characters below site-packages in every Windows lock
 * (measured from the wheels and on the spike's venv; the design's "about 162" was not reproduced), and the uv cache
 * keeps the same tree 29 characters deeper than its own folder (archive-v0\<16-character id>\).
 */
export const WIN_MAX_PATH_CHARS = 259;
export const UV_CACHE_ARCHIVE_PREFIX_CHARS = "\\archive-v0\\0123456789abcdef\\".length;

// ---------- choices ----------

/** Why the runtime cannot be installed on this platform, or null. */
export function unsupportedReason(platform: NodeJS.Platform, arch: string): string | null {
  if (platform === "darwin" && arch === "x64") {
    return "Intel Macs are not supported: PyTorch stopped publishing macOS x86_64 builds after torch 2.2, and this runtime needs torch 2.11 (Apple silicon is supported).";
  }
  if (platform === "darwin" && arch === "arm64") return null;
  if (platform === "win32" && arch === "x64") return null;
  if (platform === "linux" && arch === "x64") return null;
  if (platform === "win32" && arch === "arm64") {
    return "Windows on ARM is not supported yet: there is no lock file for it (PyTorch's Windows ARM64 builds are CPU-only and untested here).";
  }
  return `This platform (${platform} ${arch}) is not supported: the runtime is built for Windows x64, macOS on Apple silicon and Linux x64.`;
}

export function platformKey(platform: NodeJS.Platform, arch: string): PlatformKey | null {
  if (unsupportedReason(platform, arch) !== null) return null;
  if (platform === "win32") return "win-x64";
  if (platform === "darwin") return "mac-arm64";
  return "linux-x64";
}

/** The lock for a platform and torch build, or null when that pair does not exist (MPS is macOS only, and macOS has only MPS). */
export function lockFor(platform: PlatformKey, backend: Backend): LockSpec | null {
  if (platform === "mac-arm64") return backend === "mps" ? LOCKS["mac-arm64"] : null;
  if (backend === "mps") return null;
  return LOCKS[`${platform === "win-x64" ? "win" : "linux"}-${backend}` as LockKey];
}

/** Bytes an install downloads and keeps, by part. */
export interface SizeEstimate {
  download_bytes: number;
  disk_bytes: number;
  parts: {
    uv: { download_bytes: number; disk_bytes: number };
    python: { download_bytes: number; disk_bytes: number };
    packages: { download_bytes: number; disk_bytes: number; lock: string };
    models: { download_bytes: number; disk_bytes: number; names: SetupModelName[] };
  };
}

export function estimateSizes(lockSpec: LockSpec, models: SetupModelName[]): SizeEstimate {
  const p = lockSpec.platform;
  const modelBytes = models.reduce((s, m) => s + (m === "sam3" ? SAM3_BYTES : MODELS[m].bytes), 0);
  const parts = {
    uv: { download_bytes: UV_ASSETS[p].bytes, disk_bytes: UV_ASSETS[p].disk_bytes },
    python: { download_bytes: PYTHON_DOWNLOAD_BYTES[p], disk_bytes: PYTHON_DISK_BYTES[p] },
    packages: { download_bytes: lockSpec.download_bytes, disk_bytes: lockSpec.disk_bytes, lock: lockSpec.file },
    models: { download_bytes: modelBytes, disk_bytes: modelBytes, names: models },
  };
  return {
    download_bytes: parts.uv.download_bytes + parts.python.download_bytes + parts.packages.download_bytes + parts.models.download_bytes,
    disk_bytes: parts.uv.disk_bytes + parts.python.disk_bytes + parts.packages.disk_bytes + parts.models.disk_bytes,
    parts,
  };
}

/** Free space an install needs: the design's 8 GB, or the estimate plus a quarter when that is more. */
export function requiredFreeBytes(estimate: SizeEstimate): number {
  return Math.max(MIN_FREE_BYTES, Math.ceil(estimate.disk_bytes * 1.25));
}
