#!/usr/bin/env bash
set -euo pipefail

# Build an unsigned Linux .deb. On other platforms use the documented Tauri build flow.
# --preflight skips the frontend build and labels all evidence non-final.
# --frontend-ready reuses a separately validated dist without modifying it.
mode=release
reuse_frontend=false
for arg in "$@"; do
  case "$arg" in
    --preflight) mode=preflight; reuse_frontend=true ;;
    --frontend-ready) reuse_frontend=true ;;
    --help|-h)
      printf '%s\n' 'Usage: bash scripts/native-build.sh [--preflight | --frontend-ready]' 'Default: build frontend, then release Linux .deb.' 'Optional environment: INDIEBIZ_NATIVE_SYSROOT, CARGO_TARGET_DIR, CARGO_BUILD_JOBS.'
      exit 0 ;;
    *) printf 'Unknown option: %s\n' "$arg" >&2; exit 2 ;;
  esac
done

project_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$project_root"
[[ "$(uname -s)" == Linux ]] || { printf '%s\n' 'This script builds Linux .deb packages only.' >&2; exit 2; }
for tool in cargo rustc node npm pkg-config python3 dpkg-deb; do
  command -v "$tool" >/dev/null || { printf 'Required tool missing: %s\n' "$tool" >&2; exit 2; }
done
[[ -x node_modules/.bin/tauri ]] || { printf '%s\n' 'Run npm ci before building.' >&2; exit 2; }

if [[ -n "${INDIEBIZ_NATIVE_SYSROOT:-}" ]]; then
  sysroot="$(cd "$INDIEBIZ_NATIVE_SYSROOT" && pwd)"
  export PKG_CONFIG_SYSROOT_DIR="$sysroot"
  export PKG_CONFIG_PATH="$sysroot/usr/lib/$(uname -m)-linux-gnu/pkgconfig:$sysroot/usr/lib/pkgconfig:$sysroot/usr/share/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
  export LIBRARY_PATH="$sysroot/usr/lib/$(uname -m)-linux-gnu:$sysroot/usr/lib${LIBRARY_PATH:+:$LIBRARY_PATH}"
fi
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-4}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$project_root/src-tauri/target}"
mkdir -p docs/evidence "$CARGO_TARGET_DIR"
evidence="docs/evidence/native-${mode}-build.txt"
manifest="docs/evidence/native-${mode}-bundle.json"
snapshot="$(mktemp)"
trap 'rm -f "$snapshot"' EXIT

{
  printf 'IndieBiz Linux bundle verification: %s\n' "$mode"
  printf 'Started: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'Project: %s\n' "$project_root"
  rustc --version
  cargo --version
  node --version
  printf '%s\n' 'Real development library versions (GTK, WebKit, JavaScriptCore, Soup):'
  pkg-config --modversion gtk+-3.0 webkit2gtk-4.1 javascriptcoregtk-4.1 libsoup-3.0
  cargo metadata --locked --no-deps --format-version 1 --manifest-path src-tauri/Cargo.toml >/dev/null
  if [[ "$reuse_frontend" == false ]]; then npm run build; fi
  [[ -f dist/index.html ]] || { printf '%s\n' 'No frontend dist found.' >&2; exit 2; }
  python3 - "$snapshot" <<'PY'
import hashlib,json,sys,time
from pathlib import Path
files={str(p):hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(Path('dist').rglob('*')) if p.is_file()}
source_paths=list(Path('src-tauri/src').rglob('*.rs'))+list(Path('src-tauri').glob('tauri*.conf.json'))+[Path(p) for p in ['package.json','package-lock.json','rust-toolchain.toml','src-tauri/Cargo.toml','src-tauri/Cargo.lock','src-tauri/build.rs','scripts/native-linux.desktop.hbs']]
sources={str(p):hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(source_paths) if p.is_file()}
Path(sys.argv[1]).write_text(json.dumps({'started_unix':time.time(),'frontend':files,'native_sources':sources}))
print('Frontend snapshot:',len(files),'files')
PY
  # The frontend was already built/snapshotted above. This override avoids a second concurrent build.
  node_modules/.bin/tauri build --ci --bundles deb --no-sign --config '{"build":{"beforeBuildCommand":""}}' -- --locked
  python3 - "$snapshot" "$manifest" "$mode" "$CARGO_TARGET_DIR" <<'PY'
import hashlib,json,subprocess,sys,time
from pathlib import Path
snapshot=json.loads(Path(sys.argv[1]).read_text())
now={str(p):hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(Path('dist').rglob('*')) if p.is_file()}
changed=now!=snapshot['frontend']
native_changed=any(not Path(p).is_file() or hashlib.sha256(Path(p).read_bytes()).hexdigest()!=digest for p,digest in snapshot['native_sources'].items())
version=json.loads(Path('package.json').read_text())['version']
artifacts=[]
for p in sorted((Path(sys.argv[4])/'release/bundle/deb').glob('*.deb')):
 if p.stat().st_mtime+2 < snapshot['started_unix']: continue
 actual_version=subprocess.check_output(['dpkg-deb','-f',str(p),'Version'],text=True).strip()
 if actual_version!=version: raise SystemExit('Debian package version differs from project version.')
 artifacts.append({'path':str(p.resolve()),'bytes':p.stat().st_size,'sha256':hashlib.sha256(p.read_bytes()).hexdigest(),'control':subprocess.check_output(['dpkg-deb','-f',str(p)],text=True)})
if not artifacts: raise SystemExit('Build did not produce a new matching .deb package.')
result={'mode':sys.argv[3],'final_frontend_unchanged':not changed,'final_native_sources_unchanged':not native_changed,'project_version':version,'generated_unix':time.time(),'frontend':snapshot['frontend'],'native_sources':snapshot['native_sources'],'artifacts':artifacts,'macos_verified':False,'windows_verified':False}
Path(sys.argv[2]).write_text(json.dumps(result,ensure_ascii=False,indent=2)+'\n')
print(json.dumps({'mode':result['mode'],'final_frontend_unchanged':not changed,'final_native_sources_unchanged':not native_changed,'artifacts':artifacts},ensure_ascii=False,indent=2))
if (changed or native_changed) and sys.argv[3]=='release':raise SystemExit('Frontend or native sources changed during build; package is not eligible for delivery. Rebuild after freezing the sources.')
PY
} 2>&1 | tee "$evidence"
