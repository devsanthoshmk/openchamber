#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail

source_repo=$(cd "$(dirname "$0")/.." && pwd)
app=${OPENCHAMBER_TERMUX_HOME:-"$HOME/acode/apps/openchamber"}
releases="$app/releases"
mkdir -p "$releases"
exec 9>"$releases/update.lock"
flock -n 9 || exit 0

# The base is always a published stable release, not the tip of upstream main.
version=${1:-$(npm view @openchamber/web dist-tags.latest)}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 1
# Tip of the recovery commits carried on top of the base release tag.
patch_commit=d0ba064
release="$releases/$version-recovery-$patch_commit"
select_release() {
  if [[ $(readlink "$releases/current" || true) != "$release" ]]; then
    ln -sfn "$release" "$releases/.next"
    mv -Tf "$releases/.next" "$releases/current"
    printf 'Staged OpenChamber %s with durable recovery for the next start.\n' "$version"
  fi
}
if [[ -f "$release/.verified" ]]; then
  select_release
  exit 0
fi

scratch=$(mktemp -d "${TMPDIR:?}/openchamber-update.XXXXXX")
cleanup() {
  git -C "$source_repo" worktree remove --force "$scratch/source" 2>/dev/null || true
  rm -rf -- "$scratch"
}
trap cleanup EXIT

upstream_ref="refs/termux-update/v$version"
git -C "$source_repo" fetch --no-tags https://github.com/openchamber/openchamber.git "refs/tags/v$version:$upstream_ref"
git -C "$source_repo" worktree add --detach "$scratch/source" "$upstream_ref"
git -C "$scratch/source" cherry-pick --no-commit "$upstream_ref..$patch_commit"

test_tools="$scratch/test-tools"
web="$scratch/source/packages/web"
[[ $(node -p "require(process.argv[1]).version" "$web/package.json") == "$version" ]]
schema_version=$(node -p "require(process.argv[1]).dependencies['@opencode/schema']" "$web/package.json")
npm install --prefix "$test_tools" --no-audit --no-fund --ignore-scripts \
  typescript@5.9.3 vitest@4.1.4 zod@4.6.7 supertest@7 "@opencode/schema@$schema_version"
ln -s "$test_tools/node_modules" "$scratch/source/node_modules"
(
  cd "$web"
  "$test_tools/node_modules/.bin/vitest" run --maxWorkers=1 \
    server/lib/opencode/restart-resume.test.js \
    server/lib/opencode/restart-session-recovery.test.js \
    server/lib/opencode/session-runtime.test.js
)

# Keep official UI and native assets. Emit only the three patched server modules.
mkdir -p "$scratch/release"
npm install --prefix "$scratch/release" --no-audit --no-fund --ignore-scripts --save-exact "@openchamber/web@$version"
package="$scratch/release/node_modules/@openchamber/web"
node --input-type=commonjs - "$test_tools" "$web" "$package" <<'JS'
const fs = require('node:fs');
const path = require('node:path');
const [tools, source, target] = process.argv.slice(2);
const ts = require(path.join(tools, 'node_modules/typescript'));
for (const file of ['server/runtime', 'server/lib/opencode/session-runtime', 'server/lib/opencode/interrupted-turns']) {
  const filename = `${file}.ts`;
  const built = ts.transpileModule(fs.readFileSync(path.join(source, filename), 'utf8'), {
    fileName: filename,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    reportDiagnostics: true,
  });
  if (built.diagnostics.length) throw new Error(ts.formatDiagnosticsWithColorAndContext(built.diagnostics, {
    getCurrentDirectory: process.cwd, getCanonicalFileName: (name) => name, getNewLine: () => '\n',
  }));
  fs.writeFileSync(path.join(target, 'build', `${file}.js`), built.outputText);
}
JS

binary=${OPENCHAMBER_TERMUX_OPENCODE_BINARY:-"$app/.data/bin/opencode-bun-2.4.2"}
python3 "$source_repo/scripts/termux-recovery-smoke.py" "$package" "$binary" "$scratch/smoke"

# Publish only complete, verified installations. The live process keeps its own
# resolved package path, so this change takes effect at its next normal start.
touch "$scratch/release/.verified"
mv -T "$scratch/release" "$release"
select_release
