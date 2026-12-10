#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
arch="${1:-x64}"
version="$(node -p "JSON.parse(require('fs').readFileSync('package.json', 'utf8')).version")"
case "$arch" in
  x64) target=x86_64-unknown-linux-gnu; expected='x86-64' ;;
  arm64) target=aarch64-unknown-linux-gnu; expected='ARM aarch64' ;;
  *) echo "Usage: bash scripts/build-linux-portable.sh [x64|arm64]" >&2; exit 2 ;;
esac

binary="$root/src-tauri/target/$target/release/indiebiz-manager"
[[ -f "$binary" ]] || { echo "Missing Linux binary: $binary" >&2; exit 1; }
file "$binary" | grep -q "$expected" || { echo "Unexpected Linux binary architecture for $arch" >&2; file "$binary" >&2; exit 1; }

out="$root/artifacts/linux/$arch"
payload="$out/OpsDeck"
[[ ! -e "$payload" ]] || { echo "Portable output already exists: $payload" >&2; exit 1; }
mkdir -p "$payload"
cp "$binary" "$payload/indiebiz-manager"
chmod 755 "$payload/indiebiz-manager"
cp LICENSE PRIVACY.md "$payload/"
sed -e "s/{{VERSION}}/$version/g" -e "s/{{ARCH}}/$arch/g" packaging/linux/PORTABLE_README.txt > "$payload/PORTABLE_README.txt"
cat > "$payload/Start-OpsDeck.sh" <<'SH'
#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
exec ./indiebiz-manager "$@"
SH
chmod 755 "$payload/Start-OpsDeck.sh"

archive="$out/OpsDeck_${version}_linux_${arch}_portable.tar.gz"
tar -czf "$archive" -C "$out" OpsDeck
(
  cd "$out"
  sha256sum ./*.tar.gz > SHA256SUMS.txt
)
python3 - "$out" "$arch" "$target" <<'PY'
import datetime,hashlib,json,pathlib,sys
out=pathlib.Path(sys.argv[1]);p=next(out.glob('*.tar.gz'))
result={'architecture':sys.argv[2],'rustTarget':sys.argv[3],'file':p.name,'size':p.stat().st_size,'sha256':hashlib.sha256(p.read_bytes()).hexdigest(),'builtAtUtc':datetime.datetime.now(datetime.timezone.utc).isoformat()}
(out/'build-info.json').write_text(json.dumps(result,indent=2)+'\n')
PY
echo "LINUX_PORTABLE_READY $archive"
