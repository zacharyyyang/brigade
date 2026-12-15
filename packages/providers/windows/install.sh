#!/usr/bin/env bash
# Sets this Linux machine up to run a Windows VM with winvm (docs/windows-vms.md). Run once, on
# the machine a template is built on; its copies have it all already. Settings, from the
# environment: VERSION (dockur/windows' name: 11, 11l, 10, 2025, ...), RAM_SIZE, CPU_CORES,
# DISK_SIZE, USERNAME, LANGUAGE, REGION, KEYBOARD, PROFILES (profiles/<name>.ps1, run after the
# install).
set -euo pipefail
SRC=$(cd "$(dirname "$0")" && pwd)
ROOT=${WINVM_ROOT:-/opt/winvm}

[ -r /dev/kvm ] && [ -w /dev/kvm ] || { echo 'winvm needs KVM (/dev/kvm): nested virtualization' >&2; exit 1; }
docker info >/dev/null 2>&1 || { echo 'winvm needs Docker' >&2; exit 1; }

command -v qemu-img >/dev/null || {
  sudo DEBIAN_FRONTEND=noninteractive apt-get update -q
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -q qemu-utils
}

sudo mkdir -p "$ROOT"
sudo chown "$(id -u):$(id -g)" "$ROOT"
cp -r "$SRC/compose.yml" "$SRC/oem" "$SRC/profiles" "$ROOT/"
sudo install -m 755 "$SRC/winvm" /usr/local/bin/winvm

if [ ! -f "$ROOT/winvm.env" ]; then
  umask 077
  # The password of Windows' administrator. SSH goes by key; this is for RDP and the viewer, which
  # listen on 127.0.0.1 only. Every copy of the template shares it: it is no secret from whoever
  # has the machine.
  password=$(head -c 18 /dev/urandom | base64 | tr -d '/+=' | head -c 20)
  cat >"$ROOT/winvm.env" <<ENV
IMAGE=${IMAGE:-dockurr/windows:6.06@sha256:16fd7c39a3e48bb946d29c59dc6015942e5b900a1fa5d7e5552053bfc48ee2ea}
VERSION=${VERSION:-11}
RAM_SIZE=${RAM_SIZE:-8G}
CPU_CORES=${CPU_CORES:-6}
DISK_SIZE=${DISK_SIZE:-64G}
USERNAME=${USERNAME:-tester}
PASSWORD=$password
LANGUAGE=${LANGUAGE:-English}
REGION=${REGION:-en-US}
KEYBOARD=${KEYBOARD:-en-US}
SSH_PORT=${SSH_PORT:-2222}
PROFILES="${PROFILES:-}"
ENV
fi
echo "winvm is set up in $ROOT; next: winvm build"
