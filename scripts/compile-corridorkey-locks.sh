#!/usr/bin/env bash
# Regenerates the hash-pinned lock files of the CorridorKey environment: panel/tools/corridorkey/req-ck-*.txt.
# Same method as compile-segment-locks.sh (uv 0.13.12, Python 3.12, wheels only, every file hashed), so the
# installer runs the same command for both: uv pip install --require-hashes --no-build -r <lock> <index options>.
#
# Usage: scripts/compile-corridorkey-locks.sh <path to uv 0.13.12>
#
# torch and torchvision are exactly the SAM cu128 locks' versions, so both environments share one uv cache and
# the wheels are hard-linked, not downloaded or stored twice. Keep them in step with compile-segment-locks.sh.
# CorridorKey needs transformers 4 (its C-RADIO code predates 5) and numpy 1, which SAM's locks cannot take.
set -euo pipefail

UV="${1:?usage: compile-corridorkey-locks.sh <path to uv 0.13.12>}"
"$UV" --version | grep -q '^uv 0\.13\.12' || { echo "need uv 0.13.12, got: $("$UV" --version)" >&2; exit 1; }
cd "$(dirname "$0")/../panel/tools/corridorkey"
export UV_NO_CONFIG=1 UV_PYTHON_DOWNLOADS=never

PYPI=https://pypi.org/simple
TORCH_INDEX=https://download.pytorch.org/whl/cu128

# The ONE list of inputs. The first block is CorridorKey's own requirements.txt (upstream, minus utils3d, which is
# installed from a pinned source archive instead of git); moderngl is utils3d's (it also needs numpy and scipy).
# The last block holds security floors from scripts/audit-python-pins.mjs: the newest patched release inside
# CorridorKey's constraints (transformers <5, numpy <2). Add a line here, never to a lock file.
INPUTS=(
  "torch==2.11.0+cu128"
  "torchvision==0.26.0+cu128"
  "transformers>=4.57,<5"
  "numpy>=1.26,<2"
  "opencv-python>=4.11"
  "timm>=1.0"
  "safetensors>=0.6"
  "huggingface-hub>=0.36"
  "einops>=0.8"
  "scipy>=1.16"
  "pillow>=11"
  "tqdm>=4.67"
  "moderngl"
  # security floors
)

# compile <lock name> <python platform> <title>
compile() {
  local name="$1" platform="$2" title="$3"
  local index_args=(--index-url "$PYPI" --extra-index-url "$TORCH_INDEX" --index-strategy unsafe-best-match)
  local inputs
  inputs=$(printf '%s\n' "${INPUTS[@]}")
  local args=(pip compile - --python-platform "$platform" --python-version 3.12 --generate-hashes --no-build
    "${index_args[@]}" --emit-index-url --emit-index-annotation -o "$name.txt")
  # uv reads an existing output file as preferences, so a rerun keeps the other pins unless an input changed.
  printf '%s\n' "$inputs" | "$UV" "${args[@]}" >/dev/null
  local body
  body=$(sed '1,2d' "$name.txt")
  {
    echo "# chroma-ae-mcp CorridorKey 2.0 environment: $title."
    echo "# Generated $(date -u +%Y-%m-%d) by scripts/compile-corridorkey-locks.sh with $("$UV" --version | cut -d' ' -f1-2),"
    echo "# environment UV_NO_CONFIG=1 UV_PYTHON_DOWNLOADS=never, inputs on stdin:"
    printf '%s\n' "$inputs" | sed 's/^/#   /'
    echo "# Exact command, run in panel/tools/corridorkey:"
    echo "#   uv ${args[*]}"
    echo "# Installed with: uv pip install --require-hashes --no-build -r $name.txt ${index_args[*]}"
    printf '%s\n' "$body"
  } > "$name.txt"
  echo "$name.txt: $(grep -c '^[a-z0-9]' "$name.txt") packages, $(wc -c < "$name.txt") bytes"
}

compile req-ck-win-cu128   x86_64-pc-windows-msvc   "Windows x64, NVIDIA GPU with compute capability 8.0 or newer (CUDA 12.8)"
compile req-ck-linux-cu128 x86_64-unknown-linux-gnu "Linux x64 (manylinux_2_28), NVIDIA GPU with compute capability 8.0 or newer (CUDA 12.8)"
