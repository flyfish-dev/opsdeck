#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
[[ "$(uname -s)" == Darwin ]] || { echo 'macOS packages must be built on Darwin.' >&2; exit 1; }

version="$(node -p "JSON.parse(require('fs').readFileSync('package.json', 'utf8')).version")"
requested="${1:-all}"
targets=()
case "$requested" in
  all) targets=(aarch64-apple-darwin x86_64-apple-darwin) ;;
  arm64|aarch64) targets=(aarch64-apple-darwin) ;;
  x64|x86_64) targets=(x86_64-apple-darwin) ;;
  *) echo "Usage: bash scripts/build-macos.sh [all|arm64|x64]" >&2; exit 2 ;;
esac

for target in "${targets[@]}"; do
  arch=x64
  [[ "$target" == aarch64-apple-darwin ]] && arch=arm64
  echo "=== Building macOS $arch ($target) ==="
  rustup target add "$target"
  npm run tauri -- build --target "$target"

  bundle="$root/src-tauri/target/$target/release/bundle"
  app="$bundle/macos/OpsDeck.app"
  binary="$app/Contents/MacOS/indiebiz-manager"
  [[ -d "$app" && -f "$binary" ]] || { echo "Missing app bundle: $app" >&2; exit 1; }
  dmg="$(find "$bundle/dmg" -maxdepth 1 -name '*.dmg' -type f | head -1)"
  [[ -n "$dmg" && -f "$dmg" ]] || { echo "Missing DMG for $target" >&2; exit 1; }

  out="$root/artifacts/macos/$arch"
  [[ ! -e "$out" ]] || { echo "macOS output already exists: $out" >&2; exit 1; }
  mkdir -p "$out"
  cp "$dmg" "$out/"
  ditto -c -k --keepParent "$app" "$out/OpsDeck_${version}_${arch}.app.zip"
  file "$binary" | tee "$out/binary-architecture.txt"
  if [[ "$arch" == arm64 ]]; then
    grep -q 'arm64' "$out/binary-architecture.txt"
  else
    grep -q 'x86_64' "$out/binary-architecture.txt"
  fi

  (
    cd "$out"
    shasum -a 256 ./*.dmg ./*.zip > SHA256SUMS.txt
  )
  python3 - "$out" "$arch" "$target" <<'PY'
import datetime,hashlib,json,pathlib,sys
out=pathlib.Path(sys.argv[1])
result={
  'architecture':sys.argv[2],
  'rustTarget':sys.argv[3],
  'minimumSystem':'Current signed Tauri app requirements; verify on supported macOS releases before publishing',
  'signingStatus':'Local build only; Developer ID signing and notarization are still required for public distribution',
  'files':[],
  'builtAtUtc':datetime.datetime.now(datetime.timezone.utc).isoformat(),
}
for p in sorted(out.iterdir()):
  if p.suffix in ('.dmg','.zip'):
    result['files'].append({'name':p.name,'size':p.stat().st_size,'sha256':hashlib.sha256(p.read_bytes()).hexdigest()})
(out/'build-info.json').write_text(json.dumps(result,indent=2)+'\n')
PY
done

echo 'MACOS_PACKAGES_COMPLETE'
