// What the API runs on a new workspace computer, through the provider. Generic
// Ubuntu with sudo: no provider names here.
import { createHash } from 'node:crypto'

const TEAMMATE_SKEL = '/etc/brigade-teammate-skel'

/**
 * Root helper the runner may call through sudo, and nothing else as root. It
 * manages teammate Linux users and shares account logins with them without
 * ever reading a login file.
 */
export const TEAMMATE_HELPER = `#!/bin/sh
# Brigade teammate helper. Called by the brigade runner through sudo.
set -eu
GROUP=brigade-teammates
ACCOUNTS=/var/lib/brigade/accounts
fail() { echo "brigade-teammate: $1" >&2; exit 2; }
user_ok() { echo "$1" | grep -Eq '^bt-[a-z0-9]{1,28}$' || fail "bad user"; }
profile_user_ok() { echo "$1" | grep -Eq '^bp-[a-z0-9]{1,28}$' || fail "bad user"; }
browser_user_ok() { echo "$1" | grep -Eq '^b[tp]-[a-z0-9]{1,28}$' || fail "bad user"; }
id_ok() { echo "$1" | grep -Eq '^[A-Za-z0-9_-]{1,64}$' || fail "bad id"; }
cred() { case "$1" in claude_code) echo .credentials.json ;; codex) echo auth.json ;; *) fail "bad provider" ;; esac; }
# <Chrome's Preferences file>: its colors dark, unless its profile chose already. Run as the teammate.
CHROME_DARK='
import json, os, sys
path = sys.argv[1]
try:
    prefs = json.load(open(path))
except FileNotFoundError:
    prefs = {}
theme = prefs.setdefault("browser", {}).setdefault("theme", {})
if "color_scheme2" not in theme:
    theme["color_scheme2"] = 2
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + ".brigade", "w") as f:
        json.dump(prefs, f)
    os.replace(path + ".brigade", path)
'
# <accounts dir> <accountId> <user> <group> <mode> <file>...: each file of the account's folder
# given to user:group with mode, changed through the file opened, never by its path again: a
# teammate may rename entries of these group-writable folders at any time, so neither the folder
# nor a file is reached through a link, and only a regular file with no other name is changed.
SHARE_FILES='
import grp, os, pwd, stat, sys
root, account, user, group, mode = sys.argv[1:6]
uid = pwd.getpwnam(user).pw_uid
gid = grp.getgrnam(group).gr_gid
flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC
top = os.open(root, flags | os.O_DIRECTORY)
try:
    try:
        here = os.open(account, flags | os.O_DIRECTORY, dir_fd=top)
    except FileNotFoundError:
        sys.exit(0)
    try:
        for name in sys.argv[6:]:
            try:
                fd = os.open(name, flags | os.O_NONBLOCK, dir_fd=here)
            except OSError:
                continue
            try:
                info = os.fstat(fd)
                if stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                    os.fchown(fd, uid, gid)
                    os.fchmod(fd, int(mode, 8))
            finally:
                os.close(fd)
    finally:
        os.close(here)
finally:
    os.close(top)
'
# <user>: the address of the teammate's own accessibility bus, which carries only its own apps, for
# agent-desktop run as the teammate (the runner's desktop.ts): a session bus of its own in
# /run/brigade-a11y/<user>, where D-Bus starts the accessibility bus on the first ask. Started with
# its browser, in the browser's cgroup, so it stops with it. Prints nothing when it can't: the
# browser starts as before, and only computer use on it goes without.
a11y() {
  D="/run/brigade-a11y/$1"
  install -d -m 755 /run/brigade-a11y
  install -d -o "$1" -g "$1" -m 700 "$D"
  as_bus() {
    (cd / && runuser -u "$AU" -- env -i HOME="/home/$AU" USER="$AU" LOGNAME="$AU" PATH=/usr/bin:/bin \\
      LANG=C.UTF-8 XDG_RUNTIME_DIR="$D" DBUS_SESSION_BUS_ADDRESS="unix:path=$D/session" "$@")
  }
  AU=$1
  if ! as_bus timeout 5 dbus-send --session --print-reply --dest=org.freedesktop.DBus / \\
    org.freedesktop.DBus.GetId >/dev/null 2>&1; then
    rm -f "$D/session"
    as_bus setsid -f dbus-daemon --session --nofork --address="unix:path=$D/session" \\
      >/dev/null 2>&1 </dev/null || return 0
    I=0
    while [ ! -S "$D/session" ] && [ $I -lt 20 ]; do sleep 0.25; I=$((I + 1)); done
  fi
  A=$(as_bus timeout 10 dbus-send --session --print-reply=literal --dest=org.a11y.Bus /org/a11y/bus \\
    org.a11y.Bus.GetAddress 2>/dev/null | tr -d ' \\n') || return 0
  echo "$A" | grep -Eq "^unix:path=$D/[A-Za-z0-9/_.-]+(,guid=[0-9a-f]+)?\$" && echo "$A"
  return 0
}

case "\${1:-}" in
  ensure-user) # <user>: a Linux user with a private home
    user_ok "$2"
    if ! id "$2" >/dev/null 2>&1; then
      SKEL=/etc/skel
      if [ -d ${TEAMMATE_SKEL} ]; then SKEL=${TEAMMATE_SKEL}; fi
      useradd -m -k "$SKEL" -s /bin/bash -U -G "$GROUP" "$2"
    fi
    chmod 700 "/home/$2"
    # Headless teammate users never play audio: mask PipeWire/WirePlumber before linger starts them.
    # Run as the teammate itself so symlinks inside its home can never redirect root writes.
    if [ -d "/home/$2" ]; then
      runuser -u "$2" -- env -i HOME="/home/$2" PATH=/usr/bin:/bin sh -c '
        D="$HOME/.config/systemd/user"
        mkdir -p "$D"
        for U in pipewire.service pipewire.socket pipewire-pulse.service pipewire-pulse.socket wireplumber.service filter-chain.service; do
          [ -e "$D/$U" ] || [ -L "$D/$U" ] || ln -sf /dev/null "$D/$U"
        done
      ' 2>/dev/null || true
    fi
    ;;
  ensure-profile-user) # <bp-user>: a Linux user for a shared browser profile, private home
    profile_user_ok "$2"
    id "$2" >/dev/null 2>&1 || useradd -m -s /bin/bash -U -G "$GROUP" "$2"
    chmod 700 "/home/$2"
    ;;
  browser-socket-dir) # <sessionId> <teammateUser> <profileUser>: dir for a thread's filtered CDP socket
    id_ok "$2"
    user_ok "$3"
    profile_user_ok "$4"
    id "$3" >/dev/null 2>&1 || fail "no such user"
    id "$4" >/dev/null 2>&1 || fail "no such user"
    install -d -m 755 /run/brigade-browser "/run/brigade-browser/$2"
    install -d -o "$4" -g "$3" -m 2750 "/run/brigade-browser/$2/$3"
    chmod 2750 "/run/brigade-browser/$2/$3"
    ;;
  browser-socket-drop) # <sessionId> [teammateUser]: remove a thread's filtered CDP socket dir
    id_ok "$2"
    if [ -n "\${3:-}" ]; then
      user_ok "$3"
      rm -rf "/run/brigade-browser/$2/$3"
      rmdir "/run/brigade-browser/$2" 2>/dev/null || true
    else
      rm -rf "/run/brigade-browser/$2"
    fi
    ;;
  remove-profile-user) # <bp-user>: stop its Chrome and remove its browser profile data
    profile_user_ok "$2"
    id "$2" >/dev/null 2>&1 || exit 0
    pkill -TERM -u "$2" 2>/dev/null || true
    sleep 1
    pkill -KILL -u "$2" 2>/dev/null || true
    rm -rf "/home/$2/.browser" "/home/$2/.browser-tabs" "/home/$2/.browser.log"
    ;;
  share-account) # <accountId>: after a sign-in, let teammate users use the login
    id_ok "$2"
    D="$ACCOUNTS/$2"
    [ -d "$D" ] || exit 0
    chown -R brigade:"$GROUP" "$D"
    chmod -R g+rwX,o-rwx "$D"
    find "$D" -type d -exec chmod g+s {} +
    # The long-lived token stays the runner's alone, whatever the chmod above found.
    python3 -I -c "$SHARE_FILES" "$ACCOUNTS" "$2" brigade "$GROUP" 600 .oauth-token
    ;;
  share-login) # <accountId>: a login file a harness rewrote as a teammate (0600, its owner) shared again
    id_ok "$2"
    # Only these files, never through a link, never the token: nothing else changes.
    python3 -I -c "$SHARE_FILES" "$ACCOUNTS" "$2" brigade "$GROUP" 660 \\
      auth.json auth.json.lock .credentials.json
    ;;
  link-account) # <user> <accountId> <provider>: a private config dir sharing only the login file
    user_ok "$2"; id_ok "$3"; F=$(cred "$4")
    D="/home/$2/.accounts/$3"
    install -d -o "$2" -g "$2" -m 700 "/home/$2/.accounts" "$D"
    if [ ! -L "$D/$F" ]; then
      [ -f "$D/$F" ] && mv -f "$D/$F" "$ACCOUNTS/$3/$F" && chown brigade:"$GROUP" "$ACCOUNTS/$3/$F" && chmod 660 "$ACCOUNTS/$3/$F"
      ln -sfn "$ACCOUNTS/$3/$F" "$D/$F"
      chown -h "$2:$2" "$D/$F"
    fi
    ;;
  library-view) # <user>: the teammate's own library mirror, which only it (and the runner) reads
    user_ok "$2"
    id "$2" >/dev/null 2>&1 || fail "no such user"
    install -d -o brigade -g "$2" -m 2750 "/var/lib/brigade/library/$2"
    ;;
  browser) # <user> <port> <title> [url]: Chrome on the desktop, its own profile (bt-* or bp-*)
    browser_user_ok "$2"
    echo "$3" | grep -Eq '^[0-9]{4,5}$' || fail "bad port"
    echo "$4" | grep -Eq '^[A-Za-z0-9 ._-]{1,60}$' || fail "bad title"
    URL="\${5:-}"
    if [ -n "$URL" ]; then echo "$URL" | grep -Eq '^https?://[^[:space:]]+$' || fail "bad url"; fi
    U=$(id -u "$2")
    # Only the teammate's own user may reach its browser's debugging port.
    for T in iptables ip6tables; do
      command -v "$T" >/dev/null || continue
      "$T" -C OUTPUT -o lo -p tcp --dport "$3" -m owner ! --uid-owner "$U" -j REJECT 2>/dev/null ||
        "$T" -I OUTPUT -o lo -p tcp --dport "$3" -m owner ! --uid-owner "$U" -j REJECT
    done
    # Its windows show on the computer's desktop, where a person can take over.
    AUTH=$(ps -o args= -C Xorg | sed -n 's/.* -auth \\([^ ]*\\).*/\\1/p' | head -1)
    DISPLAY=:0 XAUTHORITY="$AUTH" xhost "+SI:localuser:$2" >/dev/null || fail "no desktop"
    install -d -o "$2" -g "$2" -m 700 "/home/$2/.browser"
    # A resumed computer has a new hostname, and Chrome refuses a profile still locked by
    # its last run "on another computer". With none of the teammate's Chromes running,
    # that lock is stale: remove it, as the teammate.
    if ! pgrep -u "$2" -f "user-data-dir=/home/$2/.browser" >/dev/null; then
      runuser -u "$2" -- rm -f "/home/$2/.browser/SingletonLock" "/home/$2/.browser/SingletonCookie" \\
        "/home/$2/.browser/SingletonSocket"
      # Dark, as the rest of the desktop (Chrome follows neither GTK's settings nor the
      # desktop's without a session bus): set once in its profile, so a later choice in its
      # Appearance settings stays. Web pages that have a dark style show it.
      runuser -u "$2" -- python3 -I -c "$CHROME_DARK" "/home/$2/.browser/Default/Preferences" \\
        2>/dev/null || true
    fi
    # On its own accessibility bus, which agent-desktop reads (computer use on the browser's own
    # interface). Chrome turns its pages' accessibility on only once something reads them.
    A11Y=$(a11y "$2" 2>/dev/null || true)
    cd /
    # Chrome's output goes to ~/.browser.log, written as the teammate, so the runner can
    # say why it did not start. A stopped computer cuts Chrome off: no "Restore pages?"
    # bubble after that, since the tabs it would restore belong to no thread.
    setsid -f runuser -u "$2" -- env -i HOME="/home/$2" USER="$2" LOGNAME="$2" DISPLAY=:0 \\
      PATH=/usr/bin:/bin LANG=C.UTF-8 \\
      \${A11Y:+"AT_SPI_BUS_ADDRESS=$A11Y"} \${A11Y:+ACCESSIBILITY_ENABLED=1} \\
      sh -c 'exec "$@" >"$HOME/.browser.log" 2>&1' sh \\
      google-chrome --user-data-dir="/home/$2/.browser" \\
      --remote-debugging-port="$3" --no-first-run --no-default-browser-check \\
      --hide-crash-restore-bubble \\
      --password-store=basic --class="brigade-$2" --window-name="$4" \${URL:+"$URL"} \\
      >/dev/null 2>&1 </dev/null
    ;;
  containers) # <user>: the teammate's own rootless Docker, under its user session; prints its uid
    user_ok "$2"
    U=$(id -u "$2") || fail "no such user"
    # No rootless Docker on this computer: nothing to start, and no uid printed.
    command -v dockerd-rootless-setuptool.sh >/dev/null && command -v newuidmap >/dev/null || exit 0
    grep -q "^$2:" /etc/subuid || fail "no subordinate ids for $2"
    # A user manager that outlives any login: it runs the daemon.
    loginctl enable-linger "$2"
    I=0
    while [ ! -S "/run/user/$U/bus" ] && [ $I -lt 60 ]; do sleep 0.25; I=$((I + 1)); done
    [ -S "/run/user/$U/bus" ] || fail "no user session for $2"
    cd /
    runuser -u "$2" -- env -i HOME="/home/$2" USER="$2" LOGNAME="$2" PATH=/usr/bin:/bin:/usr/sbin:/sbin \\
      XDG_RUNTIME_DIR="/run/user/$U" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$U/bus" \\
      sh -c 'systemctl --user is-active --quiet docker.service ||
        dockerd-rootless-setuptool.sh install --force >"$HOME/.docker-setup.log" 2>&1' ||
      fail "rootless Docker did not start for $2 (see its ~/.docker-setup.log)"
    I=0
    while [ ! -S "/run/user/$U/docker.sock" ] && [ $I -lt 120 ]; do sleep 0.25; I=$((I + 1)); done
    [ -S "/run/user/$U/docker.sock" ] || fail "no Docker socket for $2"
    echo "$U"
    ;;
  user-services) # <user>: its systemd, which outlives any login, for the user services it had
    # on the computer this one replaced (the runner's teammate-backups.ts); prints its uid
    user_ok "$2"
    U=$(id -u "$2") || fail "no such user"
    loginctl enable-linger "$2"
    I=0
    while [ ! -S "/run/user/$U/bus" ] && [ $I -lt 60 ]; do sleep 0.25; I=$((I + 1)); done
    [ -S "/run/user/$U/bus" ] || fail "no user session for $2"
    echo "$U"
    ;;
  clipboard) # get|set: the desktop's clipboard as UTF-8, on stdout or from stdin
    AUTH=$(ps -o args= -C Xorg | sed -n 's/.* -auth \\([^ ]*\\).*/\\1/p' | head -1)
    [ -n "$AUTH" ] || fail "no desktop"
    export DISPLAY=:0 XAUTHORITY="$AUTH"
    case "\${2:-}" in
      get) timeout 3 xclip -o -selection clipboard 2>/dev/null || true ;;
      set) # both selections: Shift+Insert pastes PRIMARY in terminals, CLIPBOARD in browsers
        T=$(mktemp)
        trap 'rm -f "$T"' EXIT
        head -c 1000000 >"$T"
        for S in clipboard primary; do
          xclip -i -selection "$S" "$T" >/dev/null 2>&1 </dev/null
        done
        ;;
      *) fail "bad clipboard command" ;;
    esac
    ;;
  egress-counts) # what the egress limits stopped since they were last set (brigade-egress)
    [ -x /usr/local/sbin/brigade-egress ] || exit 0
    exec /usr/local/sbin/brigade-egress counts
    ;;
  stop-process) # <user> <pid>: a miner the runner found (abuse.ts), killed. Only a process of
    # the teammate's own uid or of its subordinate ones (its rootless containers' users).
    user_ok "$2"
    echo "$3" | grep -Eq '^[0-9]{1,10}$' || fail "bad pid"
    PU=$(awk '/^Uid:/ { print $2 }' "/proc/$3/status" 2>/dev/null) || fail "no such process"
    [ -n "$PU" ] || fail "no such process"
    OK=0
    [ "$PU" = "$(id -u "$2")" ] && OK=1
    if [ $OK = 0 ]; then
      R=$(grep "^$2:" /etc/subuid | head -1 | cut -d: -f2,3)
      if [ -n "$R" ]; then
        S=\${R%%:*}
        N=\${R#*:}
        [ "$PU" -ge "$S" ] && [ "$PU" -lt $((S + N)) ] && OK=1
      fi
    fi
    [ $OK = 1 ] || fail "not $2's"
    kill -KILL "$3"
    ;;
  prune-system-docker) # the computer's own Docker, beside the teammates' rootless ones: images,
    # stopped containers, networks and build cache nothing uses, when the disk fills. Never volumes.
    command -v docker >/dev/null && systemctl is-active --quiet docker || exit 0
    docker system prune --all --force | tail -1
    ;;
  *) fail "unknown command" ;;
esac
`

/**
 * Root helper for each thread's own namespaces: a network per thread, where its
 * teammates' processes run (their commands, its preview, a person's terminal),
 * whose localhost reaches what its containers publish (each teammate has one
 * rootless Docker for all its threads, the runner's docker-proxy.ts); and, joined by the same processes,
 * its own /tmp, /var/tmp and /dev/shm, processes and IPC (its holder). Two
 * threads can then use the same ports, their containers' published ones too,
 * and the same socket and lock files, without seeing or stopping each other.
 * The runner calls it through sudo; `run` and `enter` keep the runner's
 * environment (sudoers SETENV), as `sudo -E -u <teammate>` does.
 */
export const THREAD_HELPER = `#!/bin/sh
# Brigade thread helper. Called by the brigade runner through sudo.
set -eu
fail() { echo "brigade-thread: $1" >&2; exit 2; }
user_ok() { echo "$1" | grep -Eq '^bt-[a-z0-9]{1,28}$' && id "$1" >/dev/null 2>&1 || fail "bad user"; }
thread_ok() { echo "$1" | grep -Eq '^[A-Za-z0-9_-]{1,64}$' || fail "bad thread"; }
STATE=/run/brigade-threads
# systemd-resolved answers there too (DNSStubListenerExtra, from the setup's file): the host's
# loopback address the namespaces reach through their default route.
DNS=10.231.255.254
RESOLVED_FILE=/etc/systemd/resolved.conf.d/brigade-threads.conf
# A thread's own /tmp and /var/tmp, on disk: kept while it is quiet, deleted with its folder.
TMPS=/var/lib/brigade/thread-tmp
# 10.231.0.0/16 in /30s: thread n is 10.231.x.(y+2) in its namespace, .(y+1) on the host's side.
addr() { B=$(($1 * 4)); echo "10.231.$((B / 256)).$((B % 256 + $2))"; }
index() { cat "$STATE/$1" 2>/dev/null || fail "no network for thread $1"; }
netns() { [ -e "/run/netns/bt-$1" ] || fail "no network for thread $1"; echo "/run/netns/bt-$1"; }
lock() { install -d -m 755 "$STATE"; exec 9>"$STATE/.lock"; flock 9; }
# Each teammate's rootless Docker: one on the host's network for all its threads (a unit of its
# own systemd, brigade-docker), behind a proxy of its own (brigade-docker-proxy, the runner's
# docker-proxy.js) with a socket in each of its threads' folders here.
DOCKER_RUN=/run/brigade-docker
DOCKER_PROXY=/opt/brigade/runner/dist/docker-proxy.js
RUNNER=/opt/brigade/bin/brigade-runner
# The Node.js the runner runs on, from its wrapper (its installer's choice: the computer's own
# when recent enough, else a copy in /opt/brigade/node).
runner_node() {
  RN=$(sed -n 's|^ *"\\([^"]*\\)" "/opt/brigade/runner/dist/index.js".*|\\1|p' "$RUNNER" 2>/dev/null | head -1)
  [ -x "$RN" ] || RN=/opt/brigade/node/bin/node
  echo "$RN"
}
# Where thread n's containers publish their ports on the host: a loopback address of its own.
# Rootless Docker publishes a port number once per loopback address, but only once for all other
# addresses (it reaches its containers through its own 127.0.0.1 for those).
loop_addr() { echo "127.231.$(($1 / 256)).$(($1 % 256))"; }
# <user> <command>...: as the teammate, with its own systemd.
as_user() {
  AU=$1
  AUI=$(id -u "$AU")
  shift
  (cd / && runuser -u "$AU" -- env -i HOME="/home/$AU" USER="$AU" LOGNAME="$AU" \\
    PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin XDG_RUNTIME_DIR="/run/user/$AUI" \\
    DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$AUI/bus" "$@")
}
# <user>: mask desktop audio daemons (PipeWire/WirePlumber) so linger does not start them per teammate.
# Runs as the teammate itself so symlinks inside its home can never redirect root writes.
mask_audio() {
  [ -d "/home/$1" ] || return 0
  as_user "$1" sh -c '
    D="$HOME/.config/systemd/user"
    mkdir -p "$D"
    for U in pipewire.service pipewire.socket pipewire-pulse.service pipewire-pulse.socket wireplumber.service filter-chain.service; do
      [ -e "$D/$U" ] || [ -L "$D/$U" ] || ln -sf /dev/null "$D/$U"
    done
  ' 2>/dev/null || true
  if [ -S "/run/user/$(id -u "$1")/bus" ]; then
    as_user "$1" systemctl --user daemon-reload 2>/dev/null || true
    as_user "$1" systemctl --user stop pipewire.service pipewire.socket pipewire-pulse.service pipewire-pulse.socket wireplumber.service filter-chain.service 2>/dev/null || true
  fi
}
# <user>: its systemd, which outlives any login: it runs the teammate's Docker and (legacy) proxy.
user_session() {
  mask_audio "$1"
  loginctl enable-linger "$1"
  SI=0
  while [ ! -S "/run/user/$(id -u "$1")/bus" ] && [ $SI -lt 60 ]; do sleep 0.25; SI=$((SI + 1)); done
  [ -S "/run/user/$(id -u "$1")/bus" ] || fail "no user session for $1"
}
# One change at a time to a teammate's Docker sockets: two turns, or a turn and a terminal, may
# ask at once. Held until the helper exits. <user>
docker_lock() {
  install -d -m 755 "$DOCKER_RUN"
  exec 8>"$DOCKER_RUN/.$1.lock"
  flock 8
}
# <user> <address>: "<protocol> <port>" for each port the teammate's running containers publish
# on that address, read as the teammate. Nothing while its Docker is stopped.
docker_ports() {
  DS="unix:///run/user/$(id -u "$1")/docker.sock"
  DIDS=$(as_user "$1" timeout 20 docker -H "$DS" ps -q 2>/dev/null) || return 0
  [ -n "$DIDS" ] || return 0
  # shellcheck disable=SC2086
  as_user "$1" timeout 20 docker -H "$DS" inspect --format \\
    '{{range $p, $b := .NetworkSettings.Ports}}{{range $b}}{{.HostIp}} {{.HostPort}} {{$p}}{{"\\n"}}{{end}}{{end}}' \\
    $DIDS 2>/dev/null | awk -v a="$2" 'NF == 3 && $1 == a && $2 ~ "^[0-9]+$" && $2 > 0 && $2 < 65536 &&
      $3 ~ "^[0-9]+/(tcp|udp)$" { split($3, p, "/"); print p[2], $2 }' | sort -u
}
# <thread> <user>: what the teammate's containers publish on the thread's address, the thread's:
# its localhost (and that address) reach them through the host's side of its pair, which sends
# them on; no other thread reaches them. Only containers that run, of a teammate with a Docker
# socket in the thread (docker): those are its own. Nothing left otherwise.
docker_rules() {
  DI=$(cat "$STATE/$1" 2>/dev/null) || return 0
  DH=$(addr "$DI" 1)
  DL=$(loop_addr "$DI")
  DC="BD-$DI-$(id -u "$2")"
  DNC="BD-$(id -u "$2")"
  DP=""
  [ ! -f "$DOCKER_RUN/$1/$2.address" ] || DP=$(docker_ports "$2" "$DL")
  iptables -t nat -N "$DC" 2>/dev/null || iptables -t nat -F "$DC"
  iptables -N "$DC" 2>/dev/null || iptables -F "$DC"
  iptables -t nat -C PREROUTING -i "btn$DI" -j "$DC" 2>/dev/null || iptables -t nat -A PREROUTING -i "btn$DI" -j "$DC"
  iptables -C INPUT -i "btn$DI" -j "$DC" 2>/dev/null || iptables -I INPUT 1 -i "btn$DI" -j "$DC"
  DN=""
  if [ -e "/run/netns/bt-$1" ]; then
    DN="bt-$1"
    ip netns exec "$DN" iptables -t nat -N "$DNC" 2>/dev/null || ip netns exec "$DN" iptables -t nat -F "$DNC"
    ip netns exec "$DN" iptables -t nat -C OUTPUT -j "$DNC" 2>/dev/null ||
      ip netns exec "$DN" iptables -t nat -A OUTPUT -j "$DNC"
  fi
  echo "$DP" | while read -r PR PO; do
    [ -n "$PO" ] || continue
    iptables -t nat -A "$DC" -d "$DH" -p "$PR" --dport "$PO" -j DNAT --to-destination "$DL"
    iptables -A "$DC" -d "$DL" -p "$PR" --dport "$PO" -j ACCEPT
    [ -n "$DN" ] || continue
    for D in 127.0.0.1 "$DL"; do
      ip netns exec "$DN" iptables -t nat -A "$DNC" -d "$D" -p "$PR" --dport "$PO" -j DNAT --to-destination "$DH"
    done
  done
}
# <thread> <user>: those rules gone, their chains too.
docker_rules_drop() {
  DI=$(cat "$STATE/$1" 2>/dev/null) || return 0
  DC="BD-$DI-$(id -u "$2")"
  DNC="BD-$(id -u "$2")"
  iptables -t nat -D PREROUTING -i "btn$DI" -j "$DC" 2>/dev/null || true
  iptables -D INPUT -i "btn$DI" -j "$DC" 2>/dev/null || true
  for TB in nat filter; do iptables -t $TB -F "$DC" 2>/dev/null && iptables -t $TB -X "$DC" 2>/dev/null || true; done
  if [ -e "/run/netns/bt-$1" ]; then
    ip netns exec "bt-$1" iptables -t nat -D OUTPUT -j "$DNC" 2>/dev/null || true
    ip netns exec "bt-$1" iptables -t nat -F "$DNC" 2>/dev/null &&
      ip netns exec "bt-$1" iptables -t nat -X "$DNC" 2>/dev/null || true
  fi
}
# Whether the installed docker-proxy supports --shared (one daemon for all teammates).
shared_proxy() {
  grep -q -- '--shared' "$DOCKER_PROXY" 2>/dev/null
}
# <folder>: the shared system Docker proxy listening in that thread folder: started if needed,
# told otherwise (it scans /run/brigade-docker again on SIGHUP). Waits for its socket.
docker_proxy_shared() {
  DPU=brigade-docker-proxy.service
  systemctl is-active --quiet $DPU || rm -f "$1/docker.sock"
  PI=0
  while [ ! -S "$1/docker.sock" ]; do
    [ $PI -lt 100 ] || fail "the shared Docker proxy did not start (journalctl -u $DPU)"
    if systemctl is-active --quiet $DPU; then
      [ $((PI % 20)) -ne 0 ] || systemctl kill -s HUP $DPU 2>/dev/null || true
    else
      systemctl reset-failed $DPU 2>/dev/null || true
      systemd-run --quiet --collect --unit=$DPU -p Restart=on-failure \\
        -p Environment=MALLOC_ARENA_MAX=2 \\
        "$(runner_node)" "$DOCKER_PROXY" --shared 2>/dev/null || true
    fi
    sleep 0.1
    PI=$((PI + 1))
  done
}
# <user> <folder>: the teammate's legacy per-user proxy (when an older runner lacks --shared).
docker_proxy() {
  DPU=brigade-docker-proxy.service
  # A stopped proxy's socket answers nobody.
  as_user "$1" systemctl --user is-active --quiet $DPU || rm -f "$2/docker.sock"
  PI=0
  while [ ! -S "$2/docker.sock" ]; do
    [ $PI -lt 100 ] || fail "the Docker proxy of $1 did not start (journalctl --user-unit $DPU)"
    if as_user "$1" systemctl --user is-active --quiet $DPU; then
      [ $((PI % 20)) -ne 0 ] || as_user "$1" systemctl --user kill -s HUP $DPU 2>/dev/null || true
    else
      as_user "$1" systemctl --user reset-failed $DPU 2>/dev/null || true
      # Started again if it fails: a thread's docker commands would fail until its next turn.
      as_user "$1" systemd-run --user --quiet --collect --unit=$DPU -p Restart=on-failure \\
        "$(runner_node)" "$DOCKER_PROXY" 2>/dev/null || true
    fi
    sleep 0.1
    PI=$((PI + 1))
  done
}
# Threads reach the internet (masqueraded) and the host's DNS resolver, never each other.
host_rules() {
  ip addr add "$DNS/32" dev lo 2>/dev/null || true
  # systemd-resolved reads its listener there (the setup's file) only when it starts: a resumed
  # computer's runs from before the file came back, and no thread resolves a name. Restarted,
  # it reads it.
  if [ -f "$RESOLVED_FILE" ] && systemctl is-active --quiet systemd-resolved &&
    [ -z "$(ss -Hlnu src "$DNS" sport = :53)" ]; then
    systemctl restart systemd-resolved
  fi
  iptables -N BRIGADE-THREADS 2>/dev/null || true
  iptables -C FORWARD -j BRIGADE-THREADS 2>/dev/null || iptables -I FORWARD 1 -j BRIGADE-THREADS
  if ! iptables -C BRIGADE-THREADS -i 'btn+' -o 'btn+' -j DROP 2>/dev/null; then
    iptables -F BRIGADE-THREADS
    iptables -A BRIGADE-THREADS -i 'btn+' -o 'btn+' -j DROP
    iptables -A BRIGADE-THREADS -i 'btn+' -j ACCEPT
    iptables -A BRIGADE-THREADS -o 'btn+' -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
  fi
  iptables -t nat -C POSTROUTING -s 10.231.0.0/16 ! -o 'btn+' -j MASQUERADE 2>/dev/null ||
    iptables -t nat -A POSTROUTING -s 10.231.0.0/16 ! -o 'btn+' -j MASQUERADE
  for P in udp tcp; do
    iptables -C INPUT -i 'btn+' -d "$DNS" -p $P --dport 53 -j ACCEPT 2>/dev/null ||
      iptables -I INPUT 1 -i 'btn+' -d "$DNS" -p $P --dport 53 -j ACCEPT
  done
}

# The thread's network namespace and its pair of interfaces. Its address stays the thread's while
# it is taken down (down), so that the runner's stays right when it comes back.
make_net() {
  I=$(cat "$STATE/$1" 2>/dev/null || true)
  if [ -z "$I" ] || [ -e "/sys/class/net/btn$I" ]; then
    I=1
    while [ -e "/sys/class/net/btn$I" ] || grep -qsx "$I" "$STATE"/*; do I=$((I + 1)); done
  fi
  [ "$I" -lt 16383 ] || fail "no address left"
  H=$(addr "$I" 1)
  G=$(addr "$I" 2)
  N="bt-$1"
  ip netns del "$N" 2>/dev/null || true
  ip netns add "$N"
  ip link add "btn$I" type veth peer name "btp$I"
  ip link set "btp$I" netns "$N"
  ip addr add "$H/30" dev "btn$I"
  sysctl -qw "net.ipv4.conf.btn$I.route_localnet=1"
  ip link set "btn$I" up
  ip -n "$N" link set lo up
  ip -n "$N" link set "btp$I" name eth0
  ip -n "$N" addr add "$G/30" dev eth0
  ip -n "$N" link set eth0 up
  ip -n "$N" route add default via "$H"
  ip netns exec "$N" sysctl -qw net.ipv4.conf.eth0.route_localnet=1
  # What the host sends to its address reaches its loopback: an app listening on localhost
  # answers the runner (its preview's proxy, the harness's bridge).
  ip netns exec "$N" iptables -t nat -A PREROUTING -i eth0 -d "$G" -p tcp -j DNAT --to-destination 127.0.0.1
  # /etc/resolv.conf names systemd-resolved's stub (127.0.0.53), which is the host's.
  for P in udp tcp; do
    ip netns exec "$N" iptables -t nat -A OUTPUT -d 127.0.0.53 -p $P --dport 53 -j DNAT --to-destination "$DNS"
  done
  ip netns exec "$N" iptables -t nat -A POSTROUTING -o eth0 -s 127.0.0.0/8 -j SNAT --to-source "$G"
  echo "$I" >"$STATE/$1"
}
# The thread's holder: pid 1 of its own mount, PID and IPC namespaces, in its network, which its
# teammates' processes join (enter). Its pid, while it is still that thread's.
holder() {
  [ -f "$STATE/$1.holder" ] && read -r U P <"$STATE/$1.holder" || return 1
  [ "$(awk '/^PPid:/ { print $2 }' "/proc/$P/status" 2>/dev/null)" = "$U" ] &&
    [ "$(stat -L -c %i "/proc/$P/ns/net" 2>/dev/null)" = "$(stat -L -c %i "/run/netns/bt-$1" 2>/dev/null)" ] ||
    return 1
  echo "$P"
}
# A unit of its own, as the thread's Docker: it outlives the runner's restarts. Ready once its /tmp
# is the thread's.
start_holder() {
  T="$TMPS/$1"
  UNIT="brigade-thread-$1"
  install -d -m 755 "$TMPS" "$T"
  install -d -m 1777 "$T/tmp" "$T/var-tmp"
  systemctl stop "$UNIT" 2>/dev/null || true
  systemctl reset-failed "$UNIT" 2>/dev/null || true
  systemd-run --quiet --unit="$UNIT" --collect -p KillSignal=SIGKILL -p NetworkNamespacePath="/run/netns/bt-$1" \\
    unshare --mount --pid --ipc --fork --mount-proc --propagation private -- "$0" holder "$1"
  I=0
  while [ "$I" -lt 50 ]; do
    U=$(systemctl show -p MainPID --value "$UNIT")
    P=$(cut -d' ' -f1 "/proc/$U/task/$U/children" 2>/dev/null || true)
    if [ -n "$P" ] && [ "$(stat -c %i "/proc/$P/root/tmp" 2>/dev/null)" = "$(stat -c %i "$T/tmp")" ]; then
      echo "$U $P" >"$STATE/$1.holder"
      return 0
    fi
    sleep 0.1
    I=$((I + 1))
  done
  systemctl stop "$UNIT" 2>/dev/null || true
  return 1
}
# Boat restores a resumed computer's disk lazily: its system folders (/home/*, /opt/brigade,
# /var/lib/brigade...) are at first mounts of its ascii-lazyfs over the disk, which it moves aside on
# the host (retires) once their files are all there, and may cut off later. A holder started before
# keeps them in its own mount table, as a move reaches no other namespace, whatever its
# propagation: its thread goes on through them, and on Nov 22 every path under one failed once
# lazyfs cut it ("can't cd to" the thread's own folder). The holder's lazyfs mounts the host no
# longer has at the same place (same device, same mount point), topmost first; /tmp and /var/tmp,
# its own, aside (sync_holder binds them again).
lazy_gone() { # <host's mountinfo> <holder's mountinfo>
  awk 'NR == FNR { if ($0 ~ / - [^ ]+ ascii-lazyfs/) host[$3 " " $5] = 1; next }
    $0 ~ / - [^ ]+ ascii-lazyfs/ && !(($3 " " $5) in host) && $5 != "/tmp" && $5 != "/var/tmp" { print $5 }' \\
    "$1" "$2" | tac
}
# Whether two paths are the same folder, both answering within 3 seconds (a hung lazyfs does not).
same() { # <path> <path>
  S=$(timeout -s KILL 3 stat -L -c %d:%i "$1" "$2" 2>/dev/null) || return 1
  set -- $S
  [ "$#" = 2 ] && [ "$1" = "$2" ]
}
# Whether the thread's holder still has what the host retired, or a /tmp or /var/tmp no longer the
# thread's on the disk (they were on one of those, or were cut off with it).
holder_stale() { # <thread> <pid>
  [ -n "$(lazy_gone /proc/self/mountinfo "/proc/$2/mountinfo")" ] ||
    ! same "/proc/$2/root/tmp" "$TMPS/$1/tmp" || ! same "/proc/$2/root/var/tmp" "$TMPS/$1/var-tmp"
}
# Whether the thread runs anything besides its holder and the sleep it waits on: the processes of
# its PID namespace, in the holder's own /proc. Busy when that cannot be read.
holder_busy() { # <pid>
  L=$(ls "/proc/$1/root/proc" 2>/dev/null) || return 0
  for Q in $L; do
    case "$Q" in *[!0-9]* | 1) continue ;; esac
    [ "$(awk '/^PPid:/ { print $2 }' "/proc/$1/root/proc/$Q/status" 2>/dev/null)" = 1 ] &&
      [ "$(tr '\\0' ' ' <"/proc/$1/root/proc/$Q/cmdline" 2>/dev/null)" = "sleep 2147483647 " ] && continue
    return 0
  done
  return 1
}
# Which of the holder's mounts were cut off: those that answer "not connected", as when lazyfs
# aborted them. One that does not answer in time (a stall, a hang) or fails otherwise is kept: a
# stall may pass, a hang lazyfs ends by cutting it off, and the next command tries again. All at
# once first, then one by one when that fails.
holder_cut() { # <pid> <mount point>...
  Q=$1
  shift
  [ "$#" -gt 0 ] || return 0
  W=""
  for M in "$@"; do W="$W /proc/$Q/root$M"; done
  LC_ALL=C timeout -s KILL 3 stat -f -c %t $W >/dev/null 2>&1 && return 0
  for M in "$@"; do
    case "$(LC_ALL=C timeout -s KILL 3 stat -f -c %t "/proc/$Q/root$M" 2>&1 >/dev/null)" in
      *"not connected"*) echo "$M" ;;
    esac
  done
}
# What sync_holder does for the holder, in G (the mounts to unmount) and B (/tmp or /var/tmp to bind
# again), without taking from a running process what it still uses: a process keeps a mount
# detached under it, but the path of its folder no longer resolves (getcwd fails) and a new client
# no longer finds the sockets it listens on in /tmp. So while the thread runs something (its
# preview, a turn), only what was cut off (holder_cut), which no process can use anyway; once it
# runs nothing (as its next turn starts), all of it. Under the lock, which every command entering
# a holder not in line takes (enter): nothing enters between the plan and what sync_holder does.
# Whether there is anything to do.
sync_plan() { # <thread> <pid>
  G=$(lazy_gone /proc/self/mountinfo "/proc/$2/mountinfo")
  B=""
  I=""
  if holder_busy "$2"; then
    G=$(holder_cut "$2" $G)
    B=$(holder_cut "$2" /tmp /var/tmp)
  else
    I=1
    same "/proc/$2/root/tmp" "$TMPS/$1/tmp" || B=/tmp
    same "/proc/$2/root/var/tmp" "$TMPS/$1/var-tmp" || B="$B /var/tmp"
  fi
  [ -n "$G$B" ]
}
# The lock (enter's) let go once the command is in the thread's namespaces, where sync_plan sees
# it: by a watcher on the host, which shares the lock's open file (flock -u lets go of it for both),
# once nsenter (this process, which it becomes) has forked the command, or once it is gone, or after
# 10 seconds. Not by the command itself, whose first step in the thread a stalled mount there could
# hold, and the lock with it.
handoff() {
  sh -c 'I=0
    while [ "$I" -lt 100 ] && [ -d "/proc/$1" ]; do
      for C in $(cat "/proc/$1/task/$1/children" 2>/dev/null); do [ "$C" = $$ ] || break 2; done
      sleep 0.1
      I=$((I + 1))
    done
    flock -u 9' sh "$$" </dev/null >/dev/null 2>&1 &
}
# The holder's mounts brought in line with the host's (sync_plan), under the lock: what the host
# retired unmounted in it too, lazily as the host did; then the thread's /tmp and /var/tmp from the
# disk bound over the old ones, which stay beneath, out of reach, until the holder ends: never for
# a moment the host's. The holder's PID namespace too, for its /proc, which umount reads; for 20
# seconds at most, and without the lock's file (its sh, mount and umount are the holder's, which a
# stalled mount could hold). An idle holder that this leaves out of line (its /tmp folder was
# deleted under it: nothing can be bound over a deleted folder) is started again instead, with
# nothing running in it to lose (its pid changes), once those folders are there. Fails when /tmp
# or /var/tmp is not the thread's on the disk after.
sync_holder() { # <thread> <pid>
  holder_stale "$1" "$2" && sync_plan "$1" "$2" || return 0
  X=0
  [ -z "$B" ] || install -d -m 1777 "$TMPS/$1/tmp" "$TMPS/$1/var-tmp" || { X=1; B=""; }
  timeout -s KILL 20 nsenter --target "$2" --mount --pid -- sh -c '
    for M in $1; do umount -l "$M" 2>/dev/null || true; done
    E=0
    for V in $2; do
      if [ "$V" = /tmp ]; then S=$0/tmp; else S=$0/var-tmp; fi
      mount --bind "$S" "$V" 2>/dev/null || E=1
    done
    exit $E
  ' "$TMPS/$1" "$G" "$B" 9>&- || X=1
  for V in $B; do
    if [ "$V" = /tmp ]; then same "/proc/$2/root/tmp" "$TMPS/$1/tmp" || X=1
    else same "/proc/$2/root/var/tmp" "$TMPS/$1/var-tmp" || X=1; fi
  done
  [ "$X" = 0 ] || [ -z "$I" ] || [ ! -d "$TMPS/$1/tmp" ] || [ ! -d "$TMPS/$1/var-tmp" ] ||
    ! start_holder "$1" || X=0
  return "$X"
}

case "\${1:-}" in
  up) # <thread>: its network namespace, made if needed; prints its address there
    thread_ok "$2"
    lock
    host_rules
    [ -f "$STATE/$2" ] && [ -e "/run/netns/bt-$2" ] || make_net "$2"
    addr "$(index "$2")" 2
    ;;
  isolate) # <thread>: after up, its holder, started if needed: its /tmp, processes and IPC its own
    thread_ok "$2"
    netns "$2" >/dev/null
    lock
    holder "$2" >/dev/null || start_holder "$2" || fail "the holder of thread $2 did not start"
    ;;
  holder) # <thread>: the holder itself (start_holder), pid 1 of the thread's new namespaces
    [ $$ -eq 1 ] || fail "not in new namespaces"
    thread_ok "$2"
    # A new mount namespace has all of the host's: the threads' network pins too, two of each, one
    # on the /run/netns bind mount and one under it. Dropped: the bind mount with its own, then
    # those it covered.
    umount -l /run/netns 2>/dev/null || true
    awk '$5 ~ "^/run/netns/" { print $5 }' /proc/self/mountinfo | while read -r M; do
      umount -l "$M" 2>/dev/null || true
    done
    mount --bind "$TMPS/$2/tmp" /tmp
    mount --bind "$TMPS/$2/var-tmp" /var/tmp
    mount -t tmpfs -o nosuid,nodev,mode=1777 tmpfs /dev/shm
    # It reaps what the thread's processes leave behind. Its unit's SIGKILL ends them all.
    trap '' TERM INT HUP
    while :; do
      sleep 2147483647 &
      wait $! || true
    done
    ;;
  run) # <thread> <user> <command>...: the command as the teammate, in the thread's namespace
    thread_ok "$2"
    user_ok "$3"
    N=$(netns "$2")
    U=$3
    shift 3
    # sudo set USER and LOGNAME to its target, this helper's root: the teammate's, as with sudo -u.
    exec nsenter --net="$N" -- setpriv --reuid="$U" --regid="$U" --init-groups --inh-caps=-all -- \\
      env USER="$U" LOGNAME="$U" "$@"
    ;;
  enter) # <thread> <user> <command>...: as run, in all the thread's namespaces (isolate), made again
    # if a quiet thread's were taken down (down)
    thread_ok "$2"
    user_ok "$3"
    if ! P=$(holder "$2"); then
      lock
      host_rules
      [ -f "$STATE/$2" ] && [ -e "/run/netns/bt-$2" ] || make_net "$2"
      P=$(holder "$2") || { start_holder "$2" && P=$(holder "$2"); } || fail "the holder of thread $2 did not start"
      handoff
    elif holder_stale "$2" "$P"; then
      # Started while boat restored the disk: in line with the host first (sync_holder), under the
      # lock even when nothing can be done yet, and until the command is in (handoff), so that none
      # enters while it is done (by sync, or another command) nor is left out of what that sees.
      # A command that fails to be goes on as before.
      lock
      sync_holder "$2" "$P" || echo "brigade-thread: the holder of thread $2 could not be brought in line" >&2
      P=$(holder "$2") || { start_holder "$2" && P=$(holder "$2"); } || fail "the holder of thread $2 did not start"
      handoff
    fi
    U=$3
    shift 3
    # Without the lock's file: the command could take the lock itself.
    exec nsenter --target "$P" --net --mount --ipc --pid -- \\
      setpriv --reuid="$U" --regid="$U" --init-groups --inh-caps=-all -- env USER="$U" LOGNAME="$U" "$@" 9>&-
    ;;
  sync) # [<thread>]: sync_holder for that thread's holder, else for every thread's: the runner's, once
    # boat has restored the disk, so a quiet thread nobody enters lets go of its mounts too
    [ -z "\${2:-}" ] || thread_ok "$2"
    lock
    R=0
    for F in "$STATE"/*.holder; do
      [ -f "$F" ] || continue
      N=$(basename "$F" .holder)
      [ -z "\${2:-}" ] || [ "$N" = "$2" ] || continue
      P=$(holder "$N") || continue
      sync_holder "$N" "$P" || { echo "brigade-thread: the holder of thread $N could not be brought in line" >&2; R=1; }
    done
    exit "$R"
    ;;
  down) # <thread> [purge]: its holder and network taken down when none of its processes is left (exit
    # 3 otherwise), its address kept; with purge (its folder is gone), its address and /tmp too
    thread_ok "$2"
    lock
    N="bt-$2"
    if [ -e "/run/netns/$N" ]; then
      # Aside meanwhile: a command entering now waits for the lock, and finds it gone.
      [ ! -f "$STATE/$2.holder" ] || mv "$STATE/$2.holder" "$STATE/$2.holder.down"
      U=""
      P=""
      [ ! -f "$STATE/$2.holder.down" ] || read -r U P <"$STATE/$2.holder.down"
      for Q in $(ip netns pids "$N"); do
        [ "$Q" = "$U" ] || [ "$Q" = "$P" ] && continue
        # The holder's own sleep, which it waits on
        [ "$(awk '/^PPid:/ { print $2 }' "/proc/$Q/status" 2>/dev/null)" = "$P" ] &&
          [ "$(tr '\\0' ' ' <"/proc/$Q/cmdline" 2>/dev/null)" = "sleep 2147483647 " ] && continue
        [ ! -f "$STATE/$2.holder.down" ] || mv "$STATE/$2.holder.down" "$STATE/$2.holder"
        echo "brigade-thread: thread $2 still runs processes" >&2
        exit 3
      done
      systemctl stop "brigade-thread-$2" 2>/dev/null || true
      ip netns del "$N"
    fi
    rm -f "$STATE/$2.holder" "$STATE/$2.holder.down"
    if [ "\${3:-}" = purge ]; then
      rm -f "$STATE/$2"
      rm -rf "\${TMPS:?}/$2"
    fi
    ;;
  docker) # <thread> <user>: the teammate's Docker, for the thread: a socket of the proxy in the
    # thread's folder, which starts that Docker on first use (docker-proxy.js), and what the
    # thread's containers publish its own (docker_rules). Prints that socket. Nothing without Docker.
    thread_ok "$2"
    user_ok "$3"
    netns "$2" >/dev/null
    command -v dockerd-rootless.sh >/dev/null && command -v newuidmap >/dev/null || exit 0
    grep -q "^$3:" /etc/subuid || fail "no subordinate ids for $3"
    docker_lock "$3"
    R="$DOCKER_RUN/$2/$3"
    install -d -m 755 "$DOCKER_RUN" "$DOCKER_RUN/$2"
    if shared_proxy; then
      # Stop any legacy per-user proxy of this teammate first so it cannot unlink the shared
      # proxy's sockets, then migrate this teammate's own legacy folders to root-owned 0750 dirs
      # marked .shared. Other teammates' legacy folders have no .shared marker and stay untouched.
      if [ -S "/run/user/$(id -u "$3")/bus" ]; then
        as_user "$3" systemctl --user stop brigade-docker-proxy.service 2>/dev/null || true
      fi
      for AF in "$DOCKER_RUN"/*/"$3".address; do
        [ -f "$AF" ] || continue
        MT=\${AF#"$DOCKER_RUN/"}
        MT=\${MT%%/*}
        MD="$DOCKER_RUN/$MT/$3"
        [ -d "$MD" ] && [ ! -L "$MD" ] || continue
        [ -f "$DOCKER_RUN/$MT/$3.shared" ] && continue
        chown root:"$3" "$MD" 2>/dev/null || true
        chmod 750 "$MD"
        rm -f "$MD/docker.sock"
        : >"$DOCKER_RUN/$MT/$3.shared"
      done
      # Owned by root:<user> (0750): the teammate reaches its socket inside, never replaces it.
      install -d -o root -g "$3" -m 750 "$R"
      chown root:"$3" "$R" 2>/dev/null || true
      chmod 750 "$R"
      # Beside the teammate's folder, never in it: root writes no file the teammate could have
      # made a link to another.
      loop_addr "$(index "$2")" >"$DOCKER_RUN/$2/$3.address"
      : >"$DOCKER_RUN/$2/$3.shared"
      docker_proxy_shared "$R"
    else
      user_session "$3"
      # The teammate helper's containers enables Docker with the teammate's systemd (a computer
      # without threads' networks): here it starts on first use only.
      as_user "$3" systemctl --user disable --quiet docker.service 2>/dev/null || true
      install -d -o "$3" -g "$3" -m 700 "$R"
      # Beside the teammate's folder, never in it: root writes no file the teammate could have
      # made a link to another.
      loop_addr "$(index "$2")" >"$DOCKER_RUN/$2/$3.address"
      docker_proxy "$3" "$R"
    fi
    lock
    docker_rules "$2" "$3"
    echo "$R/docker.sock"
    ;;
  docker-start) # <user>: start the teammate's rootless Docker on first use (called by the shared proxy)
    user_ok "$2"
    [ -z "\${SUDO_USER:-}" ] || [ "$SUDO_USER" = brigade ] || fail "not allowed"
    command -v dockerd-rootless.sh >/dev/null && command -v newuidmap >/dev/null || fail "no rootless Docker"
    grep -q "^$2:" /etc/subuid || fail "no subordinate ids for $2"
    docker_lock "$2"
    user_session "$2"
    as_user "$2" systemctl --user disable --quiet docker.service 2>/dev/null || true
    if ! as_user "$2" systemctl --user is-active --quiet brigade-docker.service; then
      U=$(id -u "$2")
      as_user "$2" systemctl --user reset-failed brigade-docker.service 2>/dev/null || true
      ERR=$(as_user "$2" systemd-run --user --quiet --collect --no-block --unit=brigade-docker \\
        -p Type=notify -p NotifyAccess=all -p Delegate=yes -p KillMode=mixed \\
        -E PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin \\
        -E "XDG_RUNTIME_DIR=/run/user/$U" \\
        -E "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$U/bus" \\
        dockerd-rootless.sh --ip=127.0.0.1 2>&1) || {
          echo "$ERR" | grep -Eqi 'already (exists|loaded)' || fail "$ERR"
        }
    fi
    ;;
  docker-ports) # <thread> <user>: docker_rules, as the teammate's containers start and stop. Its
    # proxy calls it too (sudo), for itself only.
    thread_ok "$2"
    user_ok "$3"
    [ -z "\${SUDO_USER:-}" ] || [ "$SUDO_USER" = brigade ] || [ "$SUDO_USER" = "$3" ] || fail "not yours"
    lock
    docker_rules "$2" "$3"
    ;;
  docker-stop) # <thread> <user> [purge]: the teammate's Docker socket in the thread gone, and the
    # thread's ports with it (the runner stops or removes its containers first). With purge, what
    # an older helper's Docker of the thread kept too.
    thread_ok "$2"
    user_ok "$3"
    docker_lock "$3"
    rm -rf "\${DOCKER_RUN:?}/$2/$3" "$DOCKER_RUN/$2/$3.address" "$DOCKER_RUN/$2/$3.shared"
    rmdir "$DOCKER_RUN/$2" 2>/dev/null || true
    systemctl kill -s HUP brigade-docker-proxy.service 2>/dev/null || true
    if [ -S "/run/user/$(id -u "$3")/bus" ]; then
      as_user "$3" systemctl --user kill -s HUP brigade-docker-proxy.service 2>/dev/null || true
    fi
    lock
    docker_rules_drop "$2" "$3"
    # An older helper's: a Docker per thread and teammate, its images in the teammate's home.
    systemctl stop "brigade-docker-$2-$3" 2>/dev/null || true
    D="/home/$3/.local/share/brigade-docker/$2"
    if [ "\${4:-}" = purge ] && [ -d "$D" ]; then
      # As the teammate, mapped to its subordinate ids as Docker was: no more than it can reach.
      T=$(mktemp -d)
      chown "$3" "$T"
      runuser -u "$3" -- env XDG_RUNTIME_DIR="$T" rootlesskit --state-dir="$T/rk" rm -rf -- "$D"
      rm -rf "$T"
    fi
    ;;
  docker-down) # <user>: the teammate's Docker stopped, its containers with it, when none of its
    # threads uses it (the runner's containers.ts); its proxy starts it again on next use
    user_ok "$2"
    [ -S "/run/user/$(id -u "$2")/bus" ] || exit 0
    as_user "$2" systemctl --user stop brigade-docker.service docker.service 2>/dev/null || true
    lock
    for F in "$DOCKER_RUN"/*/"$2".address; do
      [ -f "$F" ] || continue
      T=\${F#"$DOCKER_RUN/"}
      docker_rules "\${T%%/*}" "$2"
    done
    ;;
  browser) # <thread> <user>: in the thread's namespace, the teammate's browser port (the teammate
    # helper's \`browser\`) reaches its Chrome on the host's loopback, for the teammate's user only
    thread_ok "$2"
    user_ok "$3"
    I=$(index "$2")
    H=$(addr "$I" 1)
    N="bt-$2"
    P=$((20000 + $(id -u "$3")))
    T() { ip netns exec "$N" iptables "$@"; }
    T -t nat -C OUTPUT -d 127.0.0.1 -p tcp --dport "$P" -m owner --uid-owner "$3" -j DNAT --to-destination "$H" 2>/dev/null ||
      T -t nat -A OUTPUT -d 127.0.0.1 -p tcp --dport "$P" -m owner --uid-owner "$3" -j DNAT --to-destination "$H"
    T -C OUTPUT -d "$H" -p tcp --dport "$P" -m owner ! --uid-owner "$3" -j REJECT 2>/dev/null ||
      T -A OUTPUT -d "$H" -p tcp --dport "$P" -m owner ! --uid-owner "$3" -j REJECT
    iptables -t nat -C PREROUTING -i "btn$I" -d "$H" -p tcp --dport "$P" -j DNAT --to-destination 127.0.0.1 2>/dev/null ||
      iptables -t nat -A PREROUTING -i "btn$I" -d "$H" -p tcp --dport "$P" -j DNAT --to-destination 127.0.0.1
    iptables -C INPUT -i "btn$I" -d 127.0.0.1 -p tcp --dport "$P" -j ACCEPT 2>/dev/null ||
      iptables -I INPUT 1 -i "btn$I" -d 127.0.0.1 -p tcp --dport "$P" -j ACCEPT
    ;;
  browser-mcp) # <thread> <user> <port>: in the thread's namespace, the runner's shared browser MCP
    # hub port reaches the host's loopback, for the teammate's user only
    thread_ok "$2"
    user_ok "$3"
    echo "\${4:-}" | grep -Eq '^[0-9]{4,5}$' && [ "$4" -ge 1024 ] && [ "$4" -le 65535 ] || fail "bad port"
    I=$(index "$2")
    H=$(addr "$I" 1)
    N="bt-$2"
    P="$4"
    T() { ip netns exec "$N" iptables "$@"; }
    T -t nat -C OUTPUT -d 127.0.0.1 -p tcp --dport "$P" -m owner --uid-owner "$3" -j DNAT --to-destination "$H" 2>/dev/null ||
      T -t nat -A OUTPUT -d 127.0.0.1 -p tcp --dport "$P" -m owner --uid-owner "$3" -j DNAT --to-destination "$H"
    T -C OUTPUT -d "$H" -p tcp --dport "$P" -m owner ! --uid-owner "$3" -j REJECT 2>/dev/null ||
      T -A OUTPUT -d "$H" -p tcp --dport "$P" -m owner ! --uid-owner "$3" -j REJECT
    iptables -t nat -C PREROUTING -i "btn$I" -d "$H" -p tcp --dport "$P" -j DNAT --to-destination 127.0.0.1 2>/dev/null ||
      iptables -t nat -A PREROUTING -i "btn$I" -d "$H" -p tcp --dport "$P" -j DNAT --to-destination 127.0.0.1
    iptables -C INPUT -i "btn$I" -d 127.0.0.1 -p tcp --dport "$P" -j ACCEPT 2>/dev/null ||
      iptables -I INPUT 1 -i "btn$I" -d 127.0.0.1 -p tcp --dport "$P" -j ACCEPT
    ;;
  *) fail "unknown command" ;;
esac
`

/**
 * Root script for what teammates may send out of a cloud computer (docs/abuse.md): no mail
 * straight to mail servers (port 25), no cloud metadata (169.254.0.0/16), no bursts of new
 * connections (a scan), no mining pool's protocol (stratum, XMRig's login). It covers
 * teammates' own processes on the host (their rootless Docker included: its network is a
 * process of theirs) and their threads' namespaces (traffic out of a btn interface), never
 * the runner's, root's or the provider's. In the mangle table, so the filter rules of the
 * thread helper and Docker neither reorder nor flush it.
 *
 * `apply` at each boot (brigade-egress.service: iptables rules do not survive one) and with
 * each setup; `counts` prints "<rule> <packets>" for each kind it stopped since then, which
 * the runner reads through the teammate helper (egress-counts) and reports (abuse.ts).
 */
export const EGRESS_SCRIPT = `#!/bin/sh
# Brigade's egress limits for teammates. Run as root.
set -eu
CHAIN=BRIGADE-EGRESS
HEAD=BRIGADE-EGRESS-HEAD
GROUP=brigade-teammates
# New connections a source may open each second, once its burst is spent: a scan opens
# thousands; an install, a build or a browser rarely tens. Each thread's namespace is a source
# of its own; teammates' processes on the host share the host's address.
RATE=100/sec
BURST=1000
# What a mining pool's client sends first, in the clear: stratum's methods, XMRig's login.
MINING='mining.subscribe mining.authorize mining.submit "agent":"XMRig "rx/0"'

# <iptables|ip6tables> <family>: the chains filled again, hooked once.
rules() {
  T=$1
  $T -t mangle -N $CHAIN 2>/dev/null || $T -t mangle -F $CHAIN
  $T -t mangle -N $HEAD 2>/dev/null || $T -t mangle -F $HEAD
  $T -t mangle -A $CHAIN -p tcp --dport 25 -m conntrack --ctstate NEW -m comment --comment smtp -j DROP
  if [ "$2" = 4 ]; then
    $T -t mangle -A $CHAIN -d 169.254.0.0/16 -m comment --comment metadata -j DROP
  fi
  $T -t mangle -A $CHAIN -m conntrack --ctstate NEW -m hashlimit --hashlimit-name "brigade-new$2" \\
    --hashlimit-mode srcip --hashlimit-above $RATE --hashlimit-burst $BURST \\
    -m comment --comment scan -j DROP
  # Only a connection's first bytes are read: its handshake, not what it downloads. Without
  # connection accounting or string matching in the kernel, no mining rule.
  if $T -t mangle -A $CHAIN -p tcp -m conntrack --ctstate ESTABLISHED -m connbytes \\
    --connbytes 0:4096 --connbytes-dir original --connbytes-mode bytes -j $HEAD 2>/dev/null; then
    for S in $MINING; do
      $T -t mangle -A $HEAD -m string --algo bm --string "$S" -m comment --comment mining -j DROP ||
        echo "brigade-egress: no mining rule for $S ($T)" >&2
    done
  else
    echo "brigade-egress: no mining rules ($T)" >&2
  fi
  $T -t mangle -C OUTPUT ! -o lo -m owner --gid-owner $GROUP --suppl-groups -j $CHAIN 2>/dev/null ||
    $T -t mangle -A OUTPUT ! -o lo -m owner --gid-owner $GROUP --suppl-groups -j $CHAIN
  $T -t mangle -C FORWARD -i 'btn+' -j $CHAIN 2>/dev/null ||
    $T -t mangle -A FORWARD -i 'btn+' -j $CHAIN
}

case "\${1:-}" in
  apply)
    getent group $GROUP >/dev/null || groupadd $GROUP
    # connbytes counts bytes only with conntrack's accounting on.
    modprobe nf_conntrack 2>/dev/null || true
    sysctl -qw net.netfilter.nf_conntrack_acct=1 2>/dev/null || true
    rules iptables 4
    if command -v ip6tables >/dev/null && ip6tables -t mangle -nL >/dev/null 2>&1; then
      rules ip6tables 6
    fi
    ;;
  counts)
    for T in iptables ip6tables; do
      command -v $T >/dev/null || continue
      $T -t mangle -nvxL $CHAIN 2>/dev/null || true
      $T -t mangle -nvxL $HEAD 2>/dev/null || true
    done | awk '{ for (i = 1; i < NF; i++) if ($i == "/*") { n[$(i + 1)] += $1 } }
      END { for (k in n) print k, n[k] }' | sort
    ;;
  *) echo "usage: brigade-egress apply|counts" >&2; exit 2 ;;
esac
`

/**
 * Brigade's wallpaper for the cloud computers' desktop, on the public media bucket (R2
 * brigade-media, media.brigade.lol), not in the repository. A new one goes at a new key, with
 * its SHA-256 here: the computers check it before using it.
 */
export const DESKTOP_WALLPAPER = {
  url: 'https://media.brigade.lol/cloud/wallpaper-v1.png',
  sha256: '72c5366903c6000c453d4ee976d88e29141e39c83f084f0233f9751ddd2337cf',
}

/**
 * Brigade's wallpaper on the provider's desktop (boat's ascii-desktop, run as `user`), as root:
 * downloaded to /var/lib/brigade and checked against its SHA-256, then put in ascii-desktop's own
 * place for it (~/.config/boat/wallpaper.png, which wins over its default), written as that user,
 * never as root in a folder it owns. ascii-desktop reads it when it starts, and again when it
 * changes. A wallpaper someone put there stays: it is replaced only while it is the one Brigade
 * put last (its hash, in wallpaper.put, recorded only once that one is in place). Exits 1 when
 * the wallpaper could not be put, so the boot's run tries again. Its folder: the first argument
 * (tests), else /var/lib/brigade.
 */
export const WALLPAPER_SCRIPT = `#!/bin/sh
set -u
D="\${1:-/var/lib/brigade}"
WANT=${DESKTOP_WALLPAPER.sha256}
WALL="$D/wallpaper.png"
# Only the provider's desktop has a place for it.
id user >/dev/null 2>&1 && command -v ascii-desktop >/dev/null || exit 0
hash() { sha256sum "$1" 2>/dev/null | cut -d' ' -f1; }
if [ "$(hash "$WALL")" != "$WANT" ]; then
  curl -fsSL --retry 3 --max-time 60 ${DESKTOP_WALLPAPER.url} -o "$WALL.new" || true
  if [ "$(hash "$WALL.new")" != "$WANT" ]; then
    rm -f "$WALL.new"
    echo "brigade-wallpaper: the wallpaper could not be downloaded" >&2
    exit 1
  fi
  chmod 644 "$WALL.new"
  mv -f "$WALL.new" "$WALL"
fi
PUT=$(cat "$D/wallpaper.put" 2>/dev/null || true)
# As the desktop's user: 0 once it is there, 3 when someone else's stays.
sudo -H -u user sh -c '
  F="$HOME/.config/boat/wallpaper.png"
  HAD=$(sha256sum "$F" 2>/dev/null | cut -d" " -f1)
  [ "$HAD" = "$3" ] && exit 0
  [ -z "$HAD" ] || [ "$HAD" = "$2" ] || exit 3
  mkdir -p "$HOME/.config/boat" && cp "$1" "$F.new" && mv -f "$F.new" "$F"' sh "$WALL" "$PUT" "$WANT"
case $? in
  0) echo "$WANT" >"$D/wallpaper.put" ;;
  3) ;;
  *) exit 1 ;;
esac
`

/**
 * The desktop's look, for everyone on the computer: GTK apps (Chrome, Files) dark, as the
 * provider's own bar and dock are, and Brigade's wallpaper on the provider's desktop (boat's
 * ascii-desktop, run as `user`). Teammates' Chromes start with no session bus (the helper's
 * `browser`), so they follow GTK's settings files rather than the desktop's settings service:
 * both are set. /etc/xdg comes after /etc/gtk-*: these files win over the image's own, which
 * stay as they are. Each user's own settings still win over these.
 * The wallpaper: brigade-wallpaper (WALLPAPER_SCRIPT), run by the setup and again at each boot
 * until it is in place.
 */
const DESKTOP_LOOK = `# The desktop's look: dark apps, Brigade's wallpaper.
for V in 3.0 4.0; do
  sudo install -d /etc/xdg/gtk-$V
  sudo tee /etc/xdg/gtk-$V/settings.ini >/dev/null <<'GTK'
[Settings]
gtk-theme-name=Yaru-dark
gtk-application-prefer-dark-theme=1
GTK
done
if [ -d /etc/dconf/db ]; then
  sudo install -d /etc/dconf/db/local.d /etc/dconf/profile
  [ -f /etc/dconf/profile/user ] || printf 'user-db:user\\nsystem-db:local\\n' | sudo tee /etc/dconf/profile/user >/dev/null
  sudo tee /etc/dconf/db/local.d/10-brigade-look >/dev/null <<'DCONF'
[org/gnome/desktop/interface]
color-scheme='prefer-dark'
gtk-theme='Yaru-dark'
DCONF
  ! command -v dconf >/dev/null || sudo dconf update
fi
# Brigade's wallpaper, at each boot until it is in place (a download that failed is tried again).
sudo tee /usr/local/sbin/brigade-wallpaper >/dev/null <<'WALLPAPER'
${WALLPAPER_SCRIPT}WALLPAPER
sudo chmod 755 /usr/local/sbin/brigade-wallpaper
sudo tee /etc/systemd/system/brigade-wallpaper.service >/dev/null <<'UNIT'
[Unit]
Description=Brigade's wallpaper on the desktop
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/brigade-wallpaper

[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable brigade-wallpaper.service 2>/dev/null
sudo /usr/local/sbin/brigade-wallpaper || true
`

/**
 * The root-owned parts of a workspace computer that change with Brigade: the
 * teammate and thread helpers, and the library folder. Run by the bootstrap,
 * and again on any computer whose runner reports another stamp (a runner
 * update cannot change root-owned files).
 */
const SETUP = `set -eu
getent group brigade-teammates >/dev/null || sudo groupadd brigade-teammates
sudo tee /usr/local/sbin/brigade-teammate >/dev/null <<'HELPER'
${TEAMMATE_HELPER}HELPER
sudo chmod 755 /usr/local/sbin/brigade-teammate
# Each thread's own network (the thread helper). Its \`run\` passes the runner's environment on,
# as sudo -E -u <teammate> does: sudo still drops what could change the helper itself (LD_*).
# A teammate's Docker proxy makes its own containers' ports its threads' (docker-ports).
sudo tee /usr/local/sbin/brigade-thread >/dev/null <<'HELPER'
${THREAD_HELPER}HELPER
sudo chmod 755 /usr/local/sbin/brigade-thread
sudo tee /etc/sudoers.d/brigade-thread >/dev/null <<'SUDOERS'
brigade ALL=(root) NOPASSWD:SETENV: /usr/local/sbin/brigade-thread
%brigade-teammates ALL=(root) NOPASSWD: /usr/local/sbin/brigade-thread docker-ports *
SUDOERS
sudo chmod 440 /etc/sudoers.d/brigade-thread
sudo visudo -cq
# The threads' namespaces reach the host's resolver at an address of its own: its stub on
# 127.0.0.53 answers only the host's loopback.
RESOLVED='[Resolve]
DNSStubListenerExtra=10.231.255.254'
if [ -d /etc/systemd/resolved.conf.d ] || systemctl is-active --quiet systemd-resolved; then
  if [ "$(cat /etc/systemd/resolved.conf.d/brigade-threads.conf 2>/dev/null)" != "$RESOLVED" ]; then
    sudo install -d /etc/systemd/resolved.conf.d
    echo "$RESOLVED" | sudo tee /etc/systemd/resolved.conf.d/brigade-threads.conf >/dev/null
    sudo systemctl try-restart systemd-resolved
  # Running without that listener (a resumed computer's, see the thread helper): restarted too.
  elif systemctl is-active --quiet systemd-resolved && [ -z "$(ss -Hlnu src 10.231.255.254 sport = :53)" ]; then
    sudo systemctl restart systemd-resolved
  fi
fi
# Containers for teammates: each runs its own rootless Docker (the helper's \`containers\`),
# never the root daemon, whose socket would make it root. Where Docker is installed.
if command -v dockerd-rootless-setuptool.sh >/dev/null; then
  NEED=""
  for P in uidmap slirp4netns dbus-user-session; do dpkg -s "$P" >/dev/null 2>&1 || NEED="$NEED $P"; done
  if [ -n "$NEED" ]; then
    sudo apt-get update -qq
    sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq $NEED >/dev/null
  fi
  # Ubuntu 24.04 may restrict user namespaces to profiled programs: allow rootlesskit's.
  if [ "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null)" = 1 ] &&
    [ ! -f /etc/apparmor.d/brigade-rootlesskit ]; then
    sudo tee /etc/apparmor.d/brigade-rootlesskit >/dev/null <<'APPARMOR'
abi <abi/4.0>,
include <tunables/global>

/usr/bin/rootlesskit flags=(unconfined) {
  userns,
  include if exists <local/brigade-rootlesskit>
}
APPARMOR
    sudo apparmor_parser -r /etc/apparmor.d/brigade-rootlesskit
  fi
fi
# The workspace library, mirrored by the runner: one folder per teammate user, made by the
# helper, holding only what that teammate may read. Teammates pass through, never list it.
sudo install -d -o brigade -g brigade-teammates -m 2710 /var/lib/brigade/library
sudo chmod 2710 /var/lib/brigade/library
# A stop or reboot signals the runner alone: it freezes running turns and stops their harnesses
# itself, so they go on after the restart. Whatever is left after a minute is killed.
sudo install -d /etc/systemd/system/brigade-runner.service.d
sudo tee /etc/systemd/system/brigade-runner.service.d/stop.conf >/dev/null <<'UNIT'
[Service]
KillMode=mixed
TimeoutStopSec=60
UNIT
# Previews in cgroups of their own (the runner's preview-cgroup.ts): the runner's cgroup is
# delegated to it, and it starts in runner/ beside them. When memory runs out, a preview goes
# before the runner or a turn: the runner and its harnesses inherit a low OOM score, and each
# preview raises its own. A process the kernel kills no longer stops the whole service (and
# every turn with it), as the default OOMPolicy=stop did. Taken up at the runner's next start.
sudo tee /etc/systemd/system/brigade-runner.service.d/cgroups.conf >/dev/null <<'UNIT'
[Service]
Delegate=memory cpu pids
DelegateSubgroup=runner
OOMScoreAdjust=-500
OOMPolicy=continue
UNIT
# Bound the runner daemon's own V8 heap and glibc malloc arenas without affecting its children
# (index.ts strips these from process.env right after startup).
sudo tee /etc/systemd/system/brigade-runner.service.d/memory.conf >/dev/null <<'UNIT'
[Service]
Environment=MALLOC_ARENA_MAX=2
Environment=NODE_OPTIONS=--max-old-space-size=384
Environment=BRIGADE_RUNNER_MEMORY_ENV=1
UNIT
# Mask PipeWire/WirePlumber on existing teammate users and stop any running audio daemons.
# Runs as each teammate so symlinks inside its home can never redirect root writes.
for H in /home/bt-*; do
  [ -d "$H" ] || continue
  TU=\${H#/home/}
  id "$TU" >/dev/null 2>&1 || continue
  sudo runuser -u "$TU" -- env -i HOME="$H" PATH=/usr/bin:/bin sh -c '
    D="$HOME/.config/systemd/user"
    mkdir -p "$D"
    for U in pipewire.service pipewire.socket pipewire-pulse.service pipewire-pulse.socket wireplumber.service filter-chain.service; do
      [ -e "$D/$U" ] || [ -L "$D/$U" ] || ln -sf /dev/null "$D/$U"
    done
  ' 2>/dev/null || true
  TUID=$(id -u "$TU")
  if [ -S "/run/user/$TUID/bus" ]; then
    sudo runuser -u "$TU" -- env -i HOME="$H" USER="$TU" LOGNAME="$TU" PATH=/usr/bin:/bin \\
      XDG_RUNTIME_DIR="/run/user/$TUID" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$TUID/bus" \\
      sh -c 'systemctl --user daemon-reload; systemctl --user stop pipewire.service pipewire.socket pipewire-pulse.service pipewire-pulse.socket wireplumber.service filter-chain.service' 2>/dev/null || true
  fi
done
# Swap for frozen previews (the runner's previews.ts gives their memory back to it): as much as
# the memory, at most 8 GiB, a tenth of the disk and a quarter of its free space. The rest is for
# thread folders and the caches of teammates' tools, which the runner frees as the disk fills
# (folders.ts, disk.ts): it cannot free this. Made at each boot: a resume brings back neither
# files at the root nor fstab lines, so it costs nothing at stop or resume, and a new size takes
# effect at the next one. Used before the image's own /swapfile.
# Swapping goes through zswap first: pages compressed in memory (about a third of their size),
# read back at memory speed, and written to the swap files only once they are cold, as a frozen
# preview's are. Without it, every page swapped waited on the disk: on an 8 GB computer with
# turns, previews and the provider's own services swapping together, everything waited on the
# disk a quarter of the time, and the runner's memory guard stopped preview after preview.
# Kernel settings, reset at each boot: set here, before anything else.
sudo tee /usr/local/sbin/brigade-swap >/dev/null <<'SWAP'
#!/bin/sh
set -eu
# zswap_on <its parameters' folder>: on, with what packs best; a kernel without one keeps its own.
zswap_on() {
  [ -w "$1/enabled" ] || return 0
  echo zstd >"$1/compressor" 2>/dev/null || true
  echo zsmalloc >"$1/zpool" 2>/dev/null || true
  echo 20 >"$1/max_pool_percent" 2>/dev/null || true
  echo Y >"$1/shrinker_enabled" 2>/dev/null || true
  echo Y >"$1/enabled" 2>/dev/null || true
}
zswap_on /sys/module/zswap/parameters
F=/brigade.swap
# swap_gib <memory KiB> <disk GiB> <free GiB>: the swap file's size in GiB.
swap_gib() {
  G=$(( ($1 + 524288) / 1048576 ))
  [ "$G" -le 8 ] || G=8
  [ "$G" -le $(( $2 / 10 )) ] || G=$(( $2 / 10 ))
  [ "$G" -le $(( $3 / 4 )) ] || G=$(( $3 / 4 ))
  echo "$G"
}
swapon --show=NAME --noheadings | grep -qx "$F" && exit 0
HAD=$(stat -c %s "$F" 2>/dev/null || echo 0)
# Free space in GiB, with the space of a swap file from an earlier boot, made again here.
FREE=$(( $(df --output=avail -B1 / | tail -1 | tr -dc 0-9) / 1073741824 + HAD / 1073741824 ))
DISK=$(( $(df --output=size -B1 / | tail -1 | tr -dc 0-9) / 1073741824 ))
GIB=$(swap_gib "$(awk '/^MemTotal:/ { print $2 }' /proc/meminfo)" "$DISK" "$FREE")
[ "$GIB" -ge 2 ] || { rm -f "$F"; echo "no room for swap"; exit 0; }
if [ "$HAD" -ne $((GIB * 1073741824)) ]; then
  rm -f "$F"
  fallocate -l "$GIB"G "$F"
fi
chmod 600 "$F"
mkswap "$F" >/dev/null
# A resumed computer may have it on already (the provider brings its swap back): then it is.
swapon --priority 10 "$F" || swapon --show=NAME --noheadings | grep -qx "$F"
SWAP
sudo chmod 755 /usr/local/sbin/brigade-swap
sudo tee /etc/systemd/system/brigade-swap.service >/dev/null <<'UNIT'
[Unit]
Description=Swap for Brigade's frozen previews
After=local-fs.target
Before=brigade-runner.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/brigade-swap

[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable brigade-swap.service 2>/dev/null
sudo systemctl restart brigade-swap.service
# What teammates may send out (EGRESS_SCRIPT): set at each boot, before the runner starts their
# commands. A kernel missing a match leaves that rule out; a failure leaves the setup going.
sudo tee /usr/local/sbin/brigade-egress >/dev/null <<'EGRESS'
${EGRESS_SCRIPT}EGRESS
sudo chmod 755 /usr/local/sbin/brigade-egress
sudo tee /etc/systemd/system/brigade-egress.service >/dev/null <<'UNIT'
[Unit]
Description=Brigade's limits on what teammates send out
After=network-pre.target
Before=brigade-runner.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/brigade-egress apply

[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable brigade-egress.service 2>/dev/null
sudo systemctl restart brigade-egress.service || echo "brigade-egress did not apply (journalctl -u brigade-egress)"
${DESKTOP_LOOK}`

/** Identifies the current setup; the runner reports the one last applied. */
export const SETUP_SHA = createHash('sha256').update(SETUP).digest('hex')

export const setupScript = () =>
  `${SETUP}echo ${SETUP_SHA} | sudo tee /var/lib/brigade/setup >/dev/null
`

const install = '/opt/brigade'
const runner = `${install}/bin/brigade-runner`

/**
 * Reinstall the runner from the API's bundle and restart it. For runners too
 * old to update themselves; newer ones run the installer on their own.
 */
export const reinstallScript = (apiUrl: string) => `set -eu
sudo -u brigade -H env BRIGADE_INSTALL_DIR=${install} sh -c 'curl -fsSL ${apiUrl}/runner/install.sh | sh'
sudo systemctl restart brigade-runner
`

/** Where startRunnerScript keeps its lock: a folder only root can enter. */
const LOCK_DIR = '/run/brigade-runner-install'

/** Whether the runner's install is whole, as a shell function (startRunnerScript). */
const WHOLE = `R=${runner}
# The wrapper, the runner's code and the Node.js the wrapper runs it with, which runs: as the
# brigade user, who can write it, never as the provider's user or root.
whole() {
  [ -x "$R" ] && [ -f ${install}/runner/dist/index.js ] || return 1
  N=$(awk -F'"' '/dist\\/index\\.js/ { print $2; exit }' "$R")
  [ -n "$N" ] && sudo -u brigade -H "$N" -e 0 >/dev/null 2>&1
}`

/**
 * For a runner away from its running computer (cloud.ts's startRunnerService): its service
 * started, or, with `reinstall`, its install made whole again first when it is not. On Dec 4, a
 * resume's disk restore came back without 2,896 files, the runner's wrapper among them: systemd
 * tried to start it every 3 seconds (status 203/EXEC) for close to two hours, boat went on saving
 * the disk and answering commands, so nothing else stepped in, and threads stayed "starting up".
 * Only an install shown broken is installed again: a runner that crashes over and over with its
 * files all there may be one that just came back up, which the script cannot tell from here (a
 * restart count still going up can be its last retry, the one that connected). Installed as
 * bootstrapScript does it (the installer swaps the runner in last, so a failed one changes
 * nothing), and restarted only once the install is whole. One install at a time on the computer:
 * a lock in a folder only root can enter (in /run, where only root writes: /run/lock is anyone's,
 * and a lock file anyone can read, anyone can hold), which the kernel lets go of when the command
 * ends, however it ends. Prints "reinstalling" before it tries, "reinstalled" once it did;
 * "reinstall under way" when another one holds the lock.
 */
export const startRunnerScript = (apiUrl: string, reinstall: boolean) => `set -u
${WHOLE}
if [ ${reinstall ? 1 : 0} = 0 ] || whole; then
  exec sudo systemctl start brigade-runner
fi
# As root under the lock: 75 when another install holds it; a lock that cannot be taken for
# another reason fails as any install does.
sudo install -d -o root -g root -m 700 ${LOCK_DIR} || exit 1
sudo flock -n -E 75 ${LOCK_DIR}/lock sh -s <<'INSTALL'
set -u
${WHOLE}
echo reinstalling
install -d -o brigade -g brigade -m 755 ${install}
# The installer downloaded whole before it runs: piped into sh, a failed download ran nothing
# and succeeded.
sudo -u brigade -H env BRIGADE_INSTALL_DIR=${install} sh -c 'T=$(mktemp) && curl -fsSL ${apiUrl}/runner/install.sh -o "$T" && sh "$T"; S=$?; rm -f "$T"; exit $S' >&2 || exit 1
whole || { echo "the runner's install is still not whole" >&2; exit 1; }
systemctl restart brigade-runner || exit 1
echo reinstalled
INSTALL
S=$?
[ "$S" != 75 ] || { echo "reinstall under way"; exit 0; }
exit "$S"
`

/**
 * Every teammate's home given back to it (the helper's ensure-user), through the provider
 * once a resumed computer's disk is all there (cloud.ts). Only users that exist: ensure-user
 * would make one.
 */
export const GIVE_HOMES_BACK = `F=0
for H in /home/bt-*; do
  [ -d "$H" ] || continue
  U=\${H#/home/}
  id "$U" >/dev/null 2>&1 || continue
  sudo /usr/local/sbin/brigade-teammate ensure-user "$U" || F=1
done
for H in /home/bp-*; do
  [ -d "$H" ] || continue
  U=\${H#/home/}
  id "$U" >/dev/null 2>&1 || continue
  sudo /usr/local/sbin/brigade-teammate ensure-profile-user "$U" || F=1
done
exit $F
`

/**
 * Before a stop (cloud.ts's roomToStop): how full the disk is as boat counts it at the resume,
 * its size and what is available to users from df (ext4's reserve counted as used, as boat
 * does), and the bytes of what Brigade puts there itself and makes again after a resume: the
 * swap file (brigade-swap, at boot) and the runner's reserve (disk.ts, at its next check).
 * With `free`, those two are removed first, so the snapshot leaves them out; a swap file in use
 * stays when its pages do not fit back in memory. Prints "<size> <avail> <swap> <reserve>".
 */
export const diskBeforeStopScript = (free: boolean) => `sudo sh -s -- ${free ? 1 : 0} <<'ROOM'
set -u
S=/brigade.swap
R=/home/brigade/.brigade/state/disk-reserve
bytes() { if [ -f "$1" ]; then echo $(( $(stat -c %b "$1") * 512 )); else echo 0; fi; }
if [ "$1" = 1 ]; then
  if [ -f "$S" ]; then
    if swapon --show=NAME --noheadings | grep -qx "$S"; then
      timeout 120 swapoff "$S" && rm -f "$S"
    else
      rm -f "$S"
    fi
  fi
  rm -f "$R"
fi
echo $(df -B1 --output=size,avail / | tail -1) $(bytes "$S") $(bytes "$R")
ROOM
`

/** Brigade's swap file back after a stop that did not happen (cloud.ts's roomToStop). */
export const SWAP_BACK = 'sudo systemctl restart brigade-swap.service'

/**
 * Only at first provision. Excluding a path already in a snapshot can bring its old contents
 * back on resume. useradd seeds only new teammate homes, before the first checkout. Keep
 * the system skeleton untouched for shared browser profiles and other users.
 */
function teammateSkeleton(ignoreFile: string) {
  if (!/^\.[a-z0-9_-]+$/.test(ignoreFile)) throw new Error('Invalid snapshot ignore filename')
  return `sudo cp -a /etc/skel/. ${TEAMMATE_SKEL}
sudo tee ${TEAMMATE_SKEL}/${ignoreFile} >/dev/null <<'IGNORE'
/threads/**/node_modules/
/.local/share/pnpm/store/
IGNORE
`
}

/** Install the runner under its own Linux user, as a service that survives stop and resume. */
export function bootstrapScript(input: {
  apiUrl: string
  code: string
  snapshotIgnoreFile?: string
}) {
  return `set -eu
id brigade >/dev/null 2>&1 || sudo useradd -m -s /bin/bash brigade
getent group brigade-teammates >/dev/null || sudo groupadd brigade-teammates

${input.snapshotIgnoreFile ? teammateSkeleton(input.snapshotIgnoreFile) : ''}
# Runner and Node.js in /opt (readable by teammate users); its own data stays private.
sudo install -d -o brigade -g brigade -m 755 ${install}
sudo -u brigade -H env BRIGADE_INSTALL_DIR=${install} sh -c 'curl -fsSL ${input.apiUrl}/runner/install.sh | sh'
sudo install -d -o brigade -g brigade-teammates -m 2770 /var/lib/brigade/accounts
sudo chmod 755 /var/lib/brigade

${setupScript()}
# Teammate users: the runner may create them, run as them, and share logins with them. Nothing else as root.
sudo tee /etc/sudoers.d/brigade-runner >/dev/null <<'SUDOERS'
Defaults:brigade !requiretty
brigade ALL=(root) NOPASSWD: /usr/local/sbin/brigade-teammate
brigade ALL=(%brigade-teammates) NOPASSWD:SETENV: ALL
SUDOERS
sudo chmod 440 /etc/sudoers.d/brigade-runner
sudo visudo -cq

sudo -u brigade -H ${runner} link ${input.code} --api ${input.apiUrl} --name 'Cloud computer'
sudo tee /etc/systemd/system/brigade-runner.service >/dev/null <<'UNIT'
[Unit]
Description=Brigade runner
After=network-online.target
Wants=network-online.target

[Service]
User=brigade
WorkingDirectory=/home/brigade
Environment=HOME=/home/brigade
Environment=PATH=/usr/local/bin:/usr/bin:/bin
Environment=BRIGADE_CLOUD=1
Environment=BRIGADE_ACCOUNTS_DIR=/var/lib/brigade/accounts
Environment=BRIGADE_SHIM_DIR=${install}/bin/shims
ExecStart=${runner} start
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable brigade-runner
sudo systemctl restart brigade-runner
`
}
