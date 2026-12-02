#!/usr/bin/env bash
# Regenerates the hash-pinned lock files of the segmentation runtime: panel/tools/segment/req-*.txt.
# server/src/segment/manifest.ts names each file, its platform and its package indexes; keep both in step.
#
# Usage: scripts/compile-segment-locks.sh <path to uv 0.13.12>
#
# Every lock is resolved for one platform (--python-platform) and Python 3.12, wheels only (--no-build),
# with every file's sha256 (--generate-hashes). The installer runs
#   uv pip install --require-hashes --no-build -r <lock> <the same index options>
# so nothing outside these hashes can be installed and no package code runs at install time.
set -euo pipefail

UV="${1:?usage: compile-segment-locks.sh <path to uv 0.13.12>}"
"$UV" --version | grep -q '^uv 0\.13\.12' || { echo "need uv 0.13.12, got: $("$UV" --version)" >&2; exit 1; }
cd "$(dirname "$0")/../panel/tools/segment"
export UV_NO_CONFIG=1 UV_PYTHON_DOWNLOADS=never

PYPI=https://pypi.org/simple
TORCH_INDEX=https://download.pytorch.org/whl

# compile <lock name> <python platform> <torch local version: cu128|cu126|cpu|""> <title>
compile() {
  local name="$1" platform="$2" local_version="$3" title="$4"
  local suffix="" index_args=(--index-url "$PYPI")
  if [ -n "$local_version" ]; then
    suffix="+$local_version"
    index_args+=(--extra-index-url "$TORCH_INDEX/$local_version" --index-strategy unsafe-best-match)
  fi
  local inputs
  inputs=$(printf '%s\n' "torch==2.11.0$suffix" "torchvision==0.26.0$suffix" "transformers>=5.25,<5.26" accelerate huggingface-hub numpy pillow)
  local args=(pip compile - --python-platform "$platform" --python-version 3.12 --generate-hashes --no-build
    "${index_args[@]}" --emit-index-url --emit-index-annotation -o "$name.txt")
  # uv reads an existing output file as preferences, so a rerun keeps the other pins unless an input changed.
  printf '%s\n' "$inputs" | "$UV" "${args[@]}" >/dev/null
  local body
  body=$(sed '1,2d' "$name.txt")
  {
    echo "# chroma-ae-mcp segmentation runtime: $title."
    echo "# Generated $(date -u +%Y-%m-%d) by scripts/compile-segment-locks.sh with $("$UV" --version | cut -d' ' -f1-2),"
    echo "# environment UV_NO_CONFIG=1 UV_PYTHON_DOWNLOADS=never${MACOSX_DEPLOYMENT_TARGET:+ MACOSX_DEPLOYMENT_TARGET=$MACOSX_DEPLOYMENT_TARGET}, inputs on stdin:"
    printf '%s\n' "$inputs" | sed 's/^/#   /'
    echo "# Exact command, run in panel/tools/segment:"
    echo "#   uv ${args[*]}"
    echo "# Installed with: uv pip install --require-hashes --no-build -r $name.txt ${index_args[*]}"
    printf '%s\n' "$body"
  } > "$name.txt"
  echo "$name.txt: $(grep -c '^[a-z0-9]' "$name.txt") packages, $(wc -c < "$name.txt") bytes"
}

compile req-win-cu128   x86_64-pc-windows-msvc   cu128 "Windows x64, NVIDIA GPU with compute capability 7.5 or newer (CUDA 12.8)"
compile req-win-cu126   x86_64-pc-windows-msvc   cu126 "Windows x64, NVIDIA GPU with compute capability 5.0 to 7.0 (CUDA 12.6)"
compile req-win-cpu     x86_64-pc-windows-msvc   ""    "Windows x64 without a usable NVIDIA GPU (PyPI's Windows torch is CPU-only)"
compile req-mac-arm64   aarch64-apple-darwin     ""    "macOS 13 or newer on Apple silicon (PyPI torch, Metal through MPS; uv's default macOS target is 13.0)"
compile req-linux-cu128 x86_64-unknown-linux-gnu cu128 "Linux x64 (manylinux_2_28), NVIDIA GPU with compute capability 7.5 or newer (CUDA 12.8)"
compile req-linux-cu126 x86_64-unknown-linux-gnu cu126 "Linux x64 (manylinux_2_28), NVIDIA GPU with compute capability 5.0 to 7.0 (CUDA 12.6)"
compile req-linux-cpu   x86_64-unknown-linux-gnu cpu   "Linux x64 (manylinux_2_28) without a usable NVIDIA GPU"
