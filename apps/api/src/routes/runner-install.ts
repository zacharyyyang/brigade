// The one-command runner install: `curl -fsSL <api>/runner/install.sh | sh`; on Windows,
// install.ps1 (runner-install-windows.ts).
// Installs Node.js if needed (checksum-verified) and the runner into ~/.brigade. No root.
// A Node.js older than NODE_VERSION is replaced: Node's security releases fix the runtime itself.
// A runner updates itself by running this same script (see apps/runner/src/updater.ts).
import { NODE_VERSION } from '@brigade/contracts'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { env } from '../config.js'
import { runnerBundleFile, runnerBundleSha256 } from '../platform/node.js'
import { windowsInstallScript } from './runner-install-windows.js'

/** Exit code of a runner that replaced itself: the wrapper starts the new one. */
export const UPDATED_EXIT_CODE = 75

/**
 * SHA-256 of the runner bundle this API serves, or null when it is not built.
 * Runners installed from another bundle update to it.
 */
export const runnerBundle = runnerBundleSha256

export const installScript = (apiUrl: string) => `#!/bin/sh
# Brigade runner installer. Installs into \${BRIGADE_INSTALL_DIR:-$HOME/.brigade}; needs curl and tar.
# An updating runner runs it in two steps (BRIGADE_INSTALL_STEP): stage, which downloads the new
# runner beside the running one, then swap, which puts it in place, once its turns are handed over.
set -eu
API="${apiUrl}"
NODE_VERSION="${NODE_VERSION}"
NODE_DIST="\${BRIGADE_NODE_DIST:-https://nodejs.org/dist}"
DIR="\${BRIGADE_INSTALL_DIR:-\${BRIGADE_HOME:-$HOME/.brigade}}"
STEP="\${BRIGADE_INSTALL_STEP:-all}"
# Each tool it needs, said by name: a bare "not found" halfway through tells the person nothing.
for TOOL in curl tar; do
  command -v "$TOOL" >/dev/null 2>&1 || {
    echo "The Brigade runner needs $TOOL, which this computer does not have. Install it (on Debian or Ubuntu: sudo apt install $TOOL), then run the command again." >&2
    exit 1
  }
done
mkdir -p "$DIR/bin"

# A Node.js at least as recent as NODE_VERSION.
node_ok() {
  [ -x "$1" ] && "$1" -e '
    const [a, b] = [process.versions.node, process.argv[1]].map((v) => v.split(".").map(Number))
    const d = a.map((n, i) => n - b[i]).find((n) => n !== 0) ?? 0
    process.exit(d >= 0 ? 0 : 1)' "\${NODE_VERSION#v}" 2>/dev/null
}
if node_ok "$(command -v node || true)"; then
  NODE="$(command -v node)"
elif node_ok "$DIR/node/bin/node"; then
  NODE="$DIR/node/bin/node"
else
  # Downloaded into node.new (the stage step of an update, while the runner works on its Node),
  # then put in place by any other step.
  if ! node_ok "$DIR/node.new/bin/node"; then
    # The .tar.gz, never the .tar.xz: tar unpacks that one only with xz, which minimal Debian and
    # Ubuntu installs leave out ("xz: Cannot exec"), and every tar unpacks gzip.
    case "$(uname -s)-$(uname -m)" in
      Linux-x86_64) P=linux-x64 ;;
      Linux-aarch64) P=linux-arm64 ;;
      Darwin-arm64) P=darwin-arm64 ;;
      Darwin-x86_64) P=darwin-x64 ;;
      *) echo "Unsupported platform: $(uname -s) $(uname -m)" >&2; exit 1 ;;
    esac
    F="node-$NODE_VERSION-$P.tar.gz"
    T=$(mktemp -d)
    echo "Installing Node.js $NODE_VERSION"
    curl -fsSL "$NODE_DIST/$NODE_VERSION/$F" -o "$T/$F"
    EXPECTED=$(curl -fsSL "$NODE_DIST/$NODE_VERSION/SHASUMS256.txt" | grep " $F\\$" | cut -d' ' -f1)
    ACTUAL=$( (sha256sum "$T/$F" 2>/dev/null || shasum -a 256 "$T/$F") | cut -d' ' -f1)
    [ -n "$EXPECTED" ] && [ "$EXPECTED" = "$ACTUAL" ] || { echo "Node.js checksum mismatch" >&2; exit 1; }
    rm -rf "$DIR/node.new" && mkdir -p "$DIR/node.new"
    tar -xf "$T/$F" -C "$DIR/node.new" --strip-components=1
    rm -rf "$T"
  fi
  if [ "$STEP" != stage ]; then
    # Two renames: a running runner keeps its Node, whose files stay until it exits.
    rm -rf "$DIR/node.old"
    [ ! -d "$DIR/node" ] || mv "$DIR/node" "$DIR/node.old"
    mv "$DIR/node.new" "$DIR/node"
    rm -rf "$DIR/node.old"
  fi
  NODE="$DIR/node/bin/node"
fi

if [ "$STEP" != swap ]; then
  echo "Installing the Brigade runner"
  T=$(mktemp -d)
  curl -fsSL -D "$T/headers" "$API/runner/bundle.tgz" -o "$T/runner.tgz"
  EXPECTED=$(sed -n 's/^[Xx]-[Bb]undle-[Ss]ha256: *\\([0-9a-f]*\\).*/\\1/p' "$T/headers" | tail -1)
  ACTUAL=$( (sha256sum "$T/runner.tgz" 2>/dev/null || shasum -a 256 "$T/runner.tgz") | cut -d' ' -f1)
  [ -z "$EXPECTED" ] || [ "$EXPECTED" = "$ACTUAL" ] || { echo "Runner bundle checksum mismatch" >&2; exit 1; }
  rm -rf "$DIR/runner.new" && mkdir -p "$DIR/runner.new"
  # -m: each file gets the time it was unpacked, not the bundle's fixed 1970 one. Boat's restore
  # after a cloud computer restarts (ascii-lazyfs) took a file of the same size and time for
  # unchanged, and brought back an older runner's copy: Pi's manifest from one release beside the
  # lockfile of another, which pnpm refused (ERR_PNPM_OUTDATED_LOCKFILE).
  tar -xmzf "$T/runner.tgz" -C "$DIR/runner.new" --strip-components=1
  # The bundle a runner was installed from: it updates when the API serves another.
  echo "$ACTUAL" > "$DIR/runner.new/.bundle-sha256"
  rm -rf "$T"
fi
[ "$STEP" != stage ] || { echo "Staged $DIR/runner.new"; exit 0; }
[ -f "$DIR/runner.new/.bundle-sha256" ] || { echo "No staged runner in $DIR/runner.new" >&2; exit 1; }
rm -rf "$DIR/runner.old" "$DIR/bin/shims"
[ ! -d "$DIR/runner" ] || mv "$DIR/runner" "$DIR/runner.old"
mv "$DIR/runner.new" "$DIR/runner"
rm -rf "$DIR/runner.old"
# Exit code ${UPDATED_EXIT_CODE}: the runner updated itself; start the new one.
cat > "$DIR/bin/brigade-runner.new" <<SH
#!/bin/sh
export BRIGADE_SUPERVISED=1
while :; do
  "$NODE" "$DIR/runner/dist/index.js" "\\$@"
  CODE=\\$?
  [ "\\$CODE" -eq ${UPDATED_EXIT_CODE} ] || exit "\\$CODE"
done
SH
chmod +x "$DIR/bin/brigade-runner.new"
mv "$DIR/bin/brigade-runner.new" "$DIR/bin/brigade-runner"
echo "Installed $DIR/bin/brigade-runner"
`

export const runnerInstall = new Hono()
  .get('/install.sh', (c) =>
    c.body(installScript(env.API_URL), 200, {
      'content-type': 'text/x-shellscript; charset=utf-8',
    }),
  )
  // Windows' (runner-install-windows.ts), which Brigade.app and an updating runner run there.
  .get('/install.ps1', (c) =>
    c.body(windowsInstallScript(env.API_URL), 200, {
      'content-type': 'text/plain; charset=utf-8',
    }),
  )
  .get('/bundle.tgz', async (c) => {
    const bundle = await runnerBundleFile()
    if (!bundle)
      throw new HTTPException(503, {
        message: 'The runner bundle is not built. Run: pnpm --filter @brigade/runner bundle',
      })
    return c.body(bundle.body, 200, {
      'content-type': 'application/gzip',
      ...(bundle.size !== null ? { 'content-length': String(bundle.size) } : {}),
      'x-bundle-sha256': bundle.sha256,
    })
  })
