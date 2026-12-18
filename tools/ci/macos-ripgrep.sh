#!/usr/bin/env bash
# Install a pinned, digest-verified ripgrep on macOS runners without Homebrew.
# tools/ci/windows-workflow-prerequisites.ts pins the same ripgrep version for Windows.
set -euo pipefail

version=15.2.0

if rg --version >/dev/null 2>&1; then
  rg --version
  exit 0
fi

case "$(uname -m)" in
  x86_64)
    target=x86_64-apple-darwin
    sha256=af7825fcc69a2afc7a7aea55fc9af90e26421d8f20fe59df32e233c0b8a231c1
    ;;
  arm64)
    target=aarch64-apple-darwin
    sha256=3750b2e93f37e0c692657da574d7019a101c0084da05a790c83fd335bad973e4
    ;;
  *)
    echo "macos-ripgrep: unsupported architecture: $(uname -m)" >&2
    exit 1
    ;;
esac

name="ripgrep-${version}-${target}"
temp_root="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
download_dir="$(mktemp -d "${temp_root%/}/threadnote-ripgrep-XXXXXX")"
trap 'rm -rf "$download_dir"' EXIT

curl --fail --location --silent --show-error --proto '=https' --tlsv1.2 \
  --retry 3 --connect-timeout 20 --max-time 120 \
  --output "$download_dir/$name.tar.gz" \
  "https://github.com/BurntSushi/ripgrep/releases/download/${version}/${name}.tar.gz"

(cd "$download_dir" && printf '%s  %s\n' "$sha256" "$name.tar.gz" | shasum -a 256 -c -)

tar -xzf "$download_dir/$name.tar.gz" -C "$download_dir"
bin_dir="${temp_root%/}/ripgrep-${version}/bin"
mkdir -p "$bin_dir"
install -m 0755 "$download_dir/$name/rg" "$bin_dir/rg"
"$bin_dir/rg" --version

if [[ -n "${GITHUB_PATH:-}" ]]; then
  printf '%s\n' "$bin_dir" >> "$GITHUB_PATH"
else
  echo "ripgrep installed in $bin_dir"
fi
