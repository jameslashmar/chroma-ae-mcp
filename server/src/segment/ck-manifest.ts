/**
 * server/src/segment/ck-manifest.ts
 *
 * What the CorridorKey install (ck-install.ts) downloads, pinned, and what a machine needs to run it. CorridorKey 2.0
 * is Corridor Digital's AI green and blue screen keyer (github.com/nikopueringer/CorridorKey2.0). Like SAM's manifest.ts,
 * everything here is a fixed commit or revision with a size and a sha256, so the install checks every byte it keeps:
 *
 *   code      the GitHub archive of CorridorKey2.0 at one commit (the code, with MoGe vendored in third_party/MoGe)
 *   utils3d   the GitHub archive of EasternJournalist/utils3d at one commit (MoGe imports it; CorridorKey's own
 *             requirements pull it with git+, which needs git, so the pure-Python package folder is used from its archive)
 *   files     every weight and model file: CorridorKey's two safetensors, C-RADIOv4 (its code files and weights), MoGe-2
 *             ViT-B's model.pt, and the RVM checkpoint. Hugging Face files by commit-pinned URL, RVM from Google's bucket
 *   locks     the Python packages, hash-pinned: panel/tools/corridorkey/req-ck-<win|linux>-cu128.txt, with the same
 *             torch 2.11.0+cu128 as SAM's cu128 locks, so the one uv cache holds torch once and both venvs hard-link it
 *
 * The pins come from the pins file agent P wrote on 2026-12-20 (sizes and hashes measured from the trial copy; every
 * Hugging Face file's hash is the hub's own LFS oid, or measured where the file is not in LFS).
 *
 * CorridorKey runs on an NVIDIA GPU of compute capability 8.0 or newer (RTX 30-series and later; its second stage
 * uses bfloat16 autocast) with at least 8000 MiB, on Windows x64 or Linux x64. There is no Mac build.
 */

import * as path from "node:path";
import { locateToolScript } from "../tools/ext/dialogs.js";
import { PACKAGE_VERSIONS, PYPI_INDEX, type PlatformKey } from "./manifest.js";

// ---------- pins ----------

/** One GitHub source archive (tar.gz), checked against its sha256 and size. */
export interface CkArchive {
  repo: string;
  commit: string;
  url: string;
  bytes: number;
  sha256: string;
  /** Tar's --strip-components: the archive's one top folder. */
  strip: number;
}

export const CK_CODE: CkArchive = {
  repo: "nikopueringer/CorridorKey2.0",
  commit: "485f5e9ab759ead6138cc990776184b59d6ea971",
  url: "https://codeload.github.com/nikopueringer/CorridorKey2.0/tar.gz/485f5e9ab759ead6138cc990776184b59d6ea971",
  bytes: 164049,
  sha256: "f55fe73b9d2ab28f16efa6ba9de9ecdf18f7644b192000b06489b159bc30d2e0",
  strip: 1,
};

export const CK_UTILS3D: CkArchive & { package_dir: string } = {
  repo: "EasternJournalist/utils3d",
  commit: "83bfa5bda008803f6521ce9547f94023b8afeddd",
  url: "https://codeload.github.com/EasternJournalist/utils3d/tar.gz/83bfa5bda008803f6521ce9547f94023b8afeddd",
  bytes: 375625,
  sha256: "b0f1dc8daa595fcdd1f0a2122ef86e15155eaac38240cb71f9bd7d30f20b4dea",
  strip: 1,
  /** The folder of the archive (below its top folder) that is the importable package. */
  package_dir: "utils3d",
};

export type CkSource = "corridorkey" | "cradio" | "moge" | "rvm";

/** One file to download into <ck>/models/<dest>. */
export interface CkFile {
  source: CkSource;
  /** Below <ck>/models, forward slashes: where the wrapper (chroma_key.py) looks for it. */
  dest: string;
  bytes: number;
  sha256: string;
  url: string;
}

export const CK_FILES: CkFile[] = [
  { source: "corridorkey", dest: "corridorkey/corridorkey_v2.safetensors", bytes: 2661698720, sha256: "c43596de98cc8866d577c8a9f9ea239acdf3f7a130ff24e25db4375a50590436", url: "https://huggingface.co/nikopueringer/CorridorKey2.0/resolve/cf44a8db3f024bb49fd59daa408848ccf05f7477/corridorkey_v2.safetensors" },
  { source: "corridorkey", dest: "corridorkey/foundation_stats.safetensors", bytes: 18864, sha256: "924783ceddd293fd470126332ce328166faea6c4c8d2f36402d5b95187166af3", url: "https://huggingface.co/nikopueringer/CorridorKey2.0/resolve/cf44a8db3f024bb49fd59daa408848ccf05f7477/foundation_stats.safetensors" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/README.md", bytes: 14000, sha256: "af7881b8207e7060b8df5b8df4df4e87e628faffc188b494836bbec086233b33", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/README.md" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/adaptor_attn.py", bytes: 1796, sha256: "baa112b58158d75077e9bba8baba51b2c75f6a6deed2d8046aa5e5f2d5cb669a", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/adaptor_attn.py" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/adaptor_base.py", bytes: 1693, sha256: "f9d285cc76e70f977f9c78e748f610765f0bd068a13f86d804c07c765cece577", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/adaptor_base.py" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/adaptor_generic.py", bytes: 3747, sha256: "3d1b5a015ff3754a9eb64cd56b4d04cae01e537a1ffa606adaf904c55fff07a1", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/adaptor_generic.py" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/adaptor_mlp.py", bytes: 4025, sha256: "e75a9ed1f7f58c749dec5a510d699f36f32fdb7f3b61cd8a7e3ccd5afd2c9b77", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/adaptor_mlp.py" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/adaptor_module_factory.py", bytes: 3278, sha256: "2beac17dc5824c7d9f925dc782cdd4b49bd15cf206bf1cbaa9108a8966e33316", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/adaptor_module_factory.py" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/adaptor_registry.py", bytes: 1371, sha256: "16963e07de300e5f3cbd5e343aed111d04e4e55a50e07f50ccc2ab930883ea1e", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/adaptor_registry.py" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/cls_token.py", bytes: 1787, sha256: "64ee35f128380c3bb9bc1a913e98ac328220be88964f2092686c637ef866fc79", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/cls_token.py" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/common.py", bytes: 7160, sha256: "6cc79e1f7b61f4917602d2efc9e0a833fa74d60563f6aac74e4625de23723bab", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/common.py" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/config.json", bytes: 7571, sha256: "6e49e911ff6e980125c208b10ed4b51bb4a92061862cbb8947473f1b33f88fd4", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/config.json" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/dinov2_arch.py", bytes: 35529, sha256: "5433d08522c28f46a69e710da1a86fc1d76fc03562dbb9b2b49baf5db21195d3", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/dinov2_arch.py" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/dual_hybrid_vit.py", bytes: 7179, sha256: "86853ae2ed28c902529cd9b78201350e7dba1cf54ea9e57578241ecc0d88d867", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/dual_hybrid_vit.py" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/enable_cpe_support.py", bytes: 6557, sha256: "3c1e3df656960f5c83b38ba5f632fc5b335edf1d6de67731396a865aaa5ce1ed", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/enable_cpe_support.py" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/enable_damp.py", bytes: 1290, sha256: "7e2a0b6f8934ac6e4a4768e5ca84cb4ff09ba3726a470f1cf046bd5169b2e334", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/enable_damp.py" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/enable_spectral_reparam.py", bytes: 11004, sha256: "b8e703400604ee5f9cdfac0de9b857b7f5126aad8bba03604b04f52f7641d6cb", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/enable_spectral_reparam.py" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/eradio_model.py", bytes: 58289, sha256: "bf76c60b991813eef45c76246cd7dcee3fefbf39bde3d2b6ac8576067012d05f", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/eradio_model.py" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/extra_models.py", bytes: 5763, sha256: "a938b96715266d2f65325e56d0d8e42465d23e944e905d2820023472785c55a9", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/extra_models.py" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/extra_timm_models.py", bytes: 9892, sha256: "d7364d5abf5b617782366948f0e593d7a2df275b076094afa1ebc5276a9f7102", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/extra_timm_models.py" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/feature_normalizer.py", bytes: 4399, sha256: "a74401f5220c2e5960d39addce9ba40f481efca9ab44bb9d96535ed23e1ef62b", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/feature_normalizer.py" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/forward_intermediates.py", bytes: 5604, sha256: "eb5a562d11edc655876eeb95bc1c3b4c7484b963dae41a3f76f7acd2a6906b9e", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/forward_intermediates.py" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/hf_model.py", bytes: 7935, sha256: "d28c0a0238ca8854a9af5a9f003761332bfc9182601b3b7466d9242be91ee96f", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/hf_model.py" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/input_conditioner.py", bytes: 1492, sha256: "72062d3b71877e1469e069cf090e5f35d6ad7abaeb451e56502f7f32dc6c1075", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/input_conditioner.py" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/model.safetensors", bytes: 1724986512, sha256: "23e0c117de49d4ce909150fe6658d470829e6639647c7a5b035ce82e0d5b763c", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/model.safetensors" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/open_clip_adaptor.py", bytes: 1623, sha256: "c2eb9166de48f5eb5f90f8a750e8ebe67da93698e794dc0bbdab5f013bab8e66", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/open_clip_adaptor.py" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/preprocessor_config.json", bytes: 331, sha256: "6ca88d165592015b02a183d26a20fc96748e837d1cb21bde5f611141aca593cf", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/preprocessor_config.json" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/radio_model.py", bytes: 14018, sha256: "2be659f5cd5b9db9c49db70387b65253c74bc16b3eb86e976f0f693271d4b183", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/radio_model.py" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/siglip2_adaptor.py", bytes: 3307, sha256: "1f40f7d77beefd69ad86aac61b12c82ed915b4012e6bea1628fc8abe80782851", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/siglip2_adaptor.py" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/utils.py", bytes: 1109, sha256: "3b83163ce2650ef04973538dd79716ab015d24344ea25d52cfb0c37b093ba4ba", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/utils.py" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/vit_patch_generator.py", bytes: 11475, sha256: "092e9a0b8eca4fee162484ef3ef77b399f686e5e0ffc7be85fb2d69bc2f9ebd9", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/vit_patch_generator.py" },
  { source: "cradio", dest: "cradio/C-RADIOv4-SO400M/vitdet.py", bytes: 6318, sha256: "5b83b4c7b90b797d854a6da2fd4093ce9210a52533d3f7ba6bf505793b6c68c3", url: "https://huggingface.co/nvidia/C-RADIOv4-SO400M/resolve/c0457f5dc26ca145f954cd4fc5bb6114e5705ad8/vitdet.py" },
  { source: "moge", dest: "moge/model.pt", bytes: 419110160, sha256: "16b8110e86d5dc5a849db120ca96ef3a223fd30b0c9146d1d81db504073da5f6", url: "https://huggingface.co/Ruicheng/moge-2-vitb-normal/resolve/ca5f0e07ff01d3e5a364c1d954ed12ee1814b368/model.pt" },
  { source: "rvm", dest: "rvm/pretrain_rvm_small16_256_204031069.npz", bytes: 270086372, sha256: "8821ba9f5d983b9a3746bb5fe86b9c2ea834fe9985ab7b02438b917438bf2ede", url: "https://storage.googleapis.com/representations4d/checkpoints/pretrain_rvm_small16_256_204031069.npz" },
];

/** Everything a CorridorKey install downloads and checks: the archives and the files. Tests pass their own. */
export interface CkManifest {
  code: CkArchive;
  utils3d: CkArchive & { package_dir: string };
  files: CkFile[];
}

export const CK_MANIFEST: CkManifest = { code: CK_CODE, utils3d: CK_UTILS3D, files: CK_FILES };

/** Bytes of all the model files. */
export const ckFileBytes = (m: CkManifest = CK_MANIFEST): number => m.files.reduce((s, f) => s + f.bytes, 0);

/** Pins that are not set yet (a placeholder or a malformed sha256 or size), as readable names; empty when every pin is set. */
export function ckPendingPins(m: CkManifest = CK_MANIFEST): string[] {
  const bad: string[] = [];
  const sha = (v: string) => /^[0-9a-f]{64}$/.test(v);
  for (const [name, a] of [["code", m.code], ["utils3d", m.utils3d]] as const) {
    if (!sha(a.sha256)) bad.push(`${name} sha256`);
    if (!(a.bytes > 0)) bad.push(`${name} bytes`);
    if (!/^[0-9a-f]{40}$/.test(a.commit)) bad.push(`${name} commit`);
  }
  for (const f of m.files) {
    if (!sha(f.sha256)) bad.push(`${f.dest} sha256`);
    if (!(f.bytes > 0)) bad.push(`${f.dest} bytes`);
  }
  return bad;
}

// ---------- requirements ----------

/**
 * The GPU CorridorKey is offered on: NVIDIA, compute capability 8.0 or newer (bf16), 8000 MiB or more (an 8 GB card reports
 * 8192 MiB). Upstream says 4 GB; Jay set 8 GB (2026-12-21) because the weights alone are 2.7 GB, the smallest window needs
 * more, and only 24 GB and 32 GB cards have been run. Cards from 8 GB to 24 GB are offered but untested.
 */
export const CK_GPU_REQUIREMENTS = { min_compute_capability: 8.0, min_memory_mib: 8000 } as const;

/** Why CorridorKey cannot be installed on this platform, or null. Windows x64 and Linux x64 only: it needs CUDA. */
export function ckUnsupportedReason(platform: NodeJS.Platform, arch: string): string | null {
  if (platform === "darwin") return "CorridorKey needs an NVIDIA GPU, and Macs have none it can use, so it is not offered here. Nothing was changed.";
  if ((platform === "win32" || platform === "linux") && arch === "x64") return null;
  return `CorridorKey runs on Windows x64 and Linux x64 with an NVIDIA GPU; this computer (${platform} ${arch}) is neither. Nothing was changed.`;
}

// ---------- locks ----------

/** A hash-pinned requirements file and what it makes: the fields install.ts's package step and long-path check read. */
export interface CkLockSpec {
  key: "win-cu128" | "linux-cu128";
  /** File name in panel/tools/corridorkey (beside chroma_key.py). */
  file: string;
  platform: PlatformKey;
  python_platform: string;
  torch: string;
  torchvision: string;
  index_url: string;
  extra_index_urls: string[];
  index_strategy: "unsafe-best-match";
  packages: number;
  /**
   * Wheels this platform downloads and the venv's unpacked size (measured from the lock's wheels by agent P; the torch shares below are estimates).
   */
  download_bytes: number;
  disk_bytes: number;
  /** The part of both that is torch and its CUDA libraries: already in the uv cache when SAM's cu128 runtime is installed. */
  torch_download_bytes: number;
  torch_disk_bytes: number;
  /** Longest file path below site-packages (torch's, as in SAM's locks). */
  deepest_path_chars: number;
}

const CU128_INDEX = "https://download.pytorch.org/whl/cu128";

function ckLock(key: CkLockSpec["key"], platform: PlatformKey, pythonPlatform: string, packages: number, download: number, disk: number, torchDownload: number, torchDisk: number): CkLockSpec {
  return {
    key,
    file: `req-ck-${key}.txt`,
    platform,
    python_platform: pythonPlatform,
    torch: `${PACKAGE_VERSIONS.torch}+cu128`,
    torchvision: `${PACKAGE_VERSIONS.torchvision}+cu128`,
    index_url: PYPI_INDEX,
    extra_index_urls: [CU128_INDEX],
    index_strategy: "unsafe-best-match",
    packages,
    download_bytes: download,
    disk_bytes: disk,
    torch_download_bytes: torchDownload,
    torch_disk_bytes: torchDisk,
    deepest_path_chars: 119,
  };
}

export const CK_LOCKS: Record<CkLockSpec["key"], CkLockSpec> = {
  "win-cu128": ckLock("win-cu128", "win-x64", "x86_64-pc-windows-msvc", 33, 2_892_285_169, 4_815_954_549, 2_700_000_000, 4_400_000_000),
  "linux-cu128": ckLock("linux-cu128", "linux-x64", "x86_64-unknown-linux-gnu", 52, 4_110_968_922, 7_362_760_442, 3_900_000_000, 6_900_000_000),
};

export function ckLockFor(platform: NodeJS.Platform, arch: string): CkLockSpec | null {
  if (ckUnsupportedReason(platform, arch)) return null;
  return CK_LOCKS[platform === "win32" ? "win-cu128" : "linux-cu128"];
}

/** The lock file's folder: beside chroma_key.py. */
export const CK_SCRIPT = path.join("corridorkey", "chroma_key.py");

export function locateCkScript(startDir?: string): string | null {
  return locateToolScript(CK_SCRIPT, startDir);
}

// ---------- layout ----------

export interface CkLayout {
  /** <root>/ck */
  dir: string;
  code: string;
  /** <ck>/lib: holds the utils3d package folder, which chroma_key.py puts on sys.path. */
  lib: string;
  venv: string;
  venvPython: string;
  /** <ck>/models: the weights, by CkFile.dest. */
  models: string;
  /** <ck>/hf: HF_HOME for transformers' remote-code module cache; the run is offline. */
  hf: string;
  state: string;
  /** <root>/logs/ck-install.log */
  log: string;
  /** chroma_key.py, or null when this install of the extension does not have it. */
  script: string | null;
}

/** That platform's path functions (a Windows layout stays one in a test run elsewhere). */
const pathFor = (platform: NodeJS.Platform): path.PlatformPath => (platform === "win32" ? path.win32 : path.posix);

/** Where CorridorKey's files are inside the AI models folder. `script` is located unless the caller names it (tests). */
export function ckLayout(root: string, platform: NodeJS.Platform = process.platform, script?: string | null): CkLayout {
  const p = pathFor(platform);
  const dir = p.join(root, "ck");
  const venv = p.join(dir, "venv");
  return {
    dir,
    code: p.join(dir, "code"),
    lib: p.join(dir, "lib"),
    venv,
    venvPython: platform === "win32" ? p.join(venv, "Scripts", "python.exe") : p.join(venv, "bin", "python"),
    models: p.join(dir, "models"),
    hf: p.join(dir, "hf"),
    state: p.join(dir, "state.json"),
    log: p.join(root, "logs", "ck-install.log"),
    script: script !== undefined ? script : locateCkScript(),
  };
}

// ---------- sizes ----------

export interface CkSizes {
  download_bytes: number;
  disk_bytes: number;
  parts: { runtime: { download_bytes: number; disk_bytes: number }; packages: { download_bytes: number; disk_bytes: number }; code: number; models: number };
}

/**
 * What an install downloads and keeps here. `runtimeThere`: uv and Python are already in the folder (SAM's), so they
 * are not downloaded again. `torchShared`: SAM's cu128 runtime is installed, so torch's wheels are in the uv cache
 * already and the venv hard-links them (no download, no second copy).
 */
export function ckSizes(lock: CkLockSpec, o: { runtimeThere: boolean; torchShared: boolean; uvBytes: number; uvDisk: number; pythonBytes: number; pythonDisk: number }, m: CkManifest = CK_MANIFEST): CkSizes {
  const runtime = o.runtimeThere ? { download_bytes: 0, disk_bytes: 0 } : { download_bytes: o.uvBytes + o.pythonBytes, disk_bytes: o.uvDisk + o.pythonDisk };
  const packages = {
    download_bytes: lock.download_bytes - (o.torchShared ? lock.torch_download_bytes : 0),
    disk_bytes: lock.disk_bytes - (o.torchShared ? lock.torch_disk_bytes : 0),
  };
  const code = m.code.bytes + m.utils3d.bytes;
  const models = ckFileBytes(m);
  return {
    download_bytes: runtime.download_bytes + packages.download_bytes + code + models,
    disk_bytes: runtime.disk_bytes + packages.disk_bytes + code * 4 + models,
    parts: { runtime, packages, code, models },
  };
}

// ---------- licences ----------

export interface CkLicense {
  name: string;
  url: string;
  /** What it means for the person, in plain sentences. The licence text governs. */
  summary: string;
}

/**
 * The licences the person accepts before Install, CorridorKey's first. Plain words from what each licence and card says
 * (2026-12-20); the linked text governs. MoGe-2 is shown both ways because its owner changed the licence on 2026-12-11.
 */
export const CK_LICENSES: CkLicense[] = [
  {
    name: "Corridor Key Licence 2.0 (CorridorKey)",
    url: "https://github.com/nikopueringer/CorridorKey2.0/blob/485f5e9ab759ead6138cc990776184b59d6ea971/LICENSE",
    summary:
      "You may use it for any lawful purpose, including commercial projects; the images you make with it are yours. " +
      "No repackaging, reselling or sublicensing it, and no paid API or inference service built on it. " +
      "Companies (with their group) over US $20 million revenue in their last fiscal year need a paid CorridorKey seat for each person who uses it (corridorkey.com). " +
      "Changed versions you release must be free and under the same licence. It is CC BY-NC-SA 4.0 with these additional terms.",
  },
  {
    name: "NVIDIA Open Model License (C-RADIOv4-SO400M)",
    url: "https://developer.download.nvidia.com/licenses/nvidia-open-model-license-agreement-june-2024.pdf",
    summary:
      "NVIDIA's model that CorridorKey reads images with (huggingface.co/nvidia/C-RADIOv4-SO400M). The licence allows commercial use of the model and of what it outputs, under its own terms.",
  },
  {
    name: "MoGe-2 ViT-B (MIT at the version installed; CC BY-NC-SA 4.0 since 2026-12-11)",
    url: "https://huggingface.co/Ruicheng/moge-2-vitb-normal/blob/ca5f0e07ff01d3e5a364c1d954ed12ee1814b368/README.md",
    summary:
      "Depth and normals from a single image. The copy installed is Ruicheng/moge-2-vitb-normal at a fixed revision, whose card says MIT, and CorridorKey's own notices say MIT. " +
      "On 2026-12-11 Microsoft moved these weights to huggingface.co/microsoft/moge-2-vitb-normal under CC BY-NC-SA 4.0, which is non-commercial. " +
      "Check which terms apply to your work before you use CorridorKey commercially.",
  },
  {
    name: "RVM small (Google DeepMind, CC BY 4.0)",
    url: "https://github.com/google-deepmind/representations4d",
    summary: "The video-matting checkpoint CorridorKey starts from. Its weights are CC BY 4.0 and its code Apache 2.0: use it freely, and credit Google DeepMind.",
  },
];

/** The text beside the tick box in the panel. */
export const CK_ACCEPT_TEXT = "I accept CorridorKey's licence and the model licences below.";

/** Where the person installs CorridorKey. No tool can: the licence is theirs to accept. */
export const CK_PANEL_STEPS =
  `In After Effects, open the Chroma AE MCP panel's settings (gear) menu, open AI models, find the CorridorKey row, tick "${CK_ACCEPT_TEXT.replace(/\.$/, "")}" and press Install. ` +
  "It needs an NVIDIA RTX 30-series or newer with 8 GB or more of card memory, and downloads about 8 GB. The model files alone take 2.7 GB of the card; cards under 24 GB are untested and may fail with out_of_memory on large frames (the install's self-test then fails and says so).";
