# Windows VMs

A Windows to test on, ready in minutes: a boat VM made from a **Windows template**, a snapshot of a VM where
Windows was installed once. Installing Windows takes a quarter of an hour at best (and took over an hour, plus 40
minutes for Windows' own OpenSSH, on a smaller nested VM in November); a copy of a template boots the Windows
already installed. Built for testing Brigade.app and the
runner on Windows by hand, and generic: nothing in a template is Brigade's, and another boat account can make VMs
from a template shared with it.

Code: `packages/providers/src/boat/windows.ts` (making and driving copies), `packages/providers/windows/` (what runs
on the Linux VM: `winvm`, its compose file, Windows' setup and the profiles), `packages/providers/scripts/windows.ts`
(building, trying and sharing templates).

## How it works

boat has Linux VMs only, with nested virtualization (KVM). Windows runs inside one, in QEMU, in the container of
[dockur/windows](https://github.com/dockur/windows), which downloads Windows from Microsoft and installs it
unattended.

- **`winvm`** (on the Linux VM, `/usr/local/bin/winvm`, everything else in `/opt/winvm`) runs it: `build` installs
  Windows, runs the profiles and seals; `up` boots Windows and waits until it answers over SSH; `down` shuts it down
  cleanly; `reset` goes back to the template; `ssh`, `cp` and `profile` run commands, copy files and run a
  PowerShell script in it; `status` says where it is, as JSON.
- **The disk**: `storage/base.qcow2` is the template's Windows, never written to; Windows runs on
  `storage/data.qcow2`, an overlay on it. `winvm reset` deletes the overlay: back to the template in seconds,
  without a new VM. qcow2 holds what Windows wrote only, so a template is its used size, not the disk's 64 GB.
- **Reaching Windows**: its ports listen on the Linux VM's 127.0.0.1 only: SSH on 2222 (PowerShell as the shell,
  with the key in `/opt/winvm/ssh`), RDP on 3389, and Windows' screen in a browser on 8006 (dockur's web viewer,
  which `viewer()` hosts on a public address with a token). The administrator is `tester`; its password, for RDP and
  the viewer, is in `/opt/winvm/winvm.env`. Every copy of a template shares the key, the password and Windows' host
  key: none is a secret from whoever has the VM, and nothing else reaches them.
- **What the base install does** (`windows/oem/setup.ps1`, run once at the end of Windows' setup): OpenSSH from its
  pinned MSI (seconds, against 40 minutes for Windows' optional feature), no sleep or hibernation, no automatic
  updates by policy (a test VM must not restart in the middle of a test: rebuild the template to move to a newer
  Windows), long paths, no reserved storage. Nothing else: a template looks like a fresh PC. Defender stays on, as
  on people's PCs: tamper protection ignores turning its scanning off, and Windows blocks excluding C:\ as
  malicious.
- **Profiles** (`windows/profiles/<name>.ps1`) add to a template, run over SSH once Windows is installed, before
  sealing: `dev` puts Git and Node.js on the PATH. Leave it out to test Brigade.app's installer, which brings its own
  and must work without them.

A copy comes up in this order (`create`): boat makes the VM from the template (`from`, seconds), the VM is ready,
boat finishes copying the template's files in behind it (`hydrated`), then `winvm up` boots Windows. Windows' disk
is one large file read all over at boot, so it boots once the copy is done rather than read through boat's lazy
restore. Windows does not start by itself: after a stop and a start of the VM, `boot()` boots it again.

## Building a template

```bash
BOAT_API_KEY=… pnpm --filter @brigade/providers windows build windows-11            # Windows 11 Pro
BOAT_API_KEY=… pnpm --filter @brigade/providers windows build windows-11-dev --profiles dev
```

Options: `--version` (dockur's names: `11`, `11l` for LTSC, `10`, `2025` for Windows Server…), `--profiles`
(comma-separated), `--ram` and `--cores` (default 8G and 6, on a large VM of 8 vCPU and 16 GB), `--language`,
`--keep` (keep the build VM). It makes a large boat VM, installs `winvm` there, builds, stops the VM so its disk is
saved, saves it as a named snapshot (`windows-11`) and deletes the build VM. Saving a name again replaces that
template for every later copy; copies already made keep theirs.

`windows list` lists the account's templates; `windows try <template>` makes a copy, times each step, runs a command
in Windows, resets it and checks the reset dropped a file, then deletes it.

## Using one

From code (`windowsFromEnv` in `@brigade/providers`):

```ts
const windows = windowsFromEnv(env)!
const vm = await windows.create({ template: 'windows-11', name: 'test-1', key: 'test-1' })
const { exitCode, stdout } = await windows.run(vm, 'Get-ComputerInfo | Select-Object OsName')
await windows.reset(vm) // back to the template's Windows, booted
const { url } = await windows.viewer(vm) // Windows' screen in a browser (a token in it: never logged)
await windows.destroy(vm)
```

`run` sends the script as `-EncodedCommand`, so no shell on the way reads its quotes or `$`; Windows caps a command
line, so a script of about 12,000 characters at most (copy a longer one in with `winvm cp` and run the file). One
command runs for 600 seconds at most (boat's limit).

By hand, on the VM (boat's SSH or desktop): `winvm ssh` for a PowerShell prompt, `winvm cp ./Brigade-Setup.exe
win:C:/Users/tester/Downloads/`, then `winvm ssh 'Start-Process C:/Users/tester/Downloads/Brigade-Setup.exe'`, and
watch the screen at http://127.0.0.1:8006 in the VM's own browser.

## Other accounts

A template is a boat named snapshot, which boat lets its owner share: `windows share windows-11 <file>` writes a
code (`bsh_…`) to the file, shown once. Any boat account makes VMs from it with `create({ template: 'bsh_…' })`,
billed to that account; the VMs get none of the owner's secrets (`noEnv`). Saving the template again changes what
the code makes; deleting it revokes its codes. Everything on the template's disk is shared: never put a secret in
a profile.

Not in the product yet: nothing in the API or the dashboard makes Windows VMs for a workspace. Offering them to
customers needs, beyond this:

- **Licensing**: the templates' Windows is not activated (it runs with a watermark). Before giving Windows desktops
  to customers, check Microsoft's licensing for hosting them on a third party's hardware (Windows client editions
  are restricted on shared hosting; Windows Server is licensed for it): building a Server template is `--version
2025`.
- **Costs**: each copy is a boat VM, counted like a thread's machine (docs/vm-costs.md) once the API makes them.
- **Starts**: a copy is a start at boat, against the account's limits (60 an hour, 200 a day on the $20 plan).

## Measured

On boat, December 2026, Windows 11 Pro (`windows-11`, no profile), large VMs (8 vCPU, 16 GB):

- **Building** (`winvm build` on the VM): 15 minutes. Downloading Windows 30 seconds, installing it 12 minutes,
  sealing 3 (cleaning and TRIM 2, compacting the disk 0.5). The template disk is 14 GB (13.5 GB used on C:); the
  named snapshot, with the Linux VM and Docker's image, 21.3 GiB. Stopping the VM took 5 seconds, saving it 10.
- **A copy** (`windows try`): made in seconds, ready (boat) after 4 seconds, its disk copied in after 2.0 minutes,
  Windows answering over SSH after 2.3 minutes. Windows itself boots in about 20 seconds.
- **A reset**: back to the template and booted again in 0.6 minutes.
- **The `dev` profile**: 39 seconds (Git 2.56 and Node.js 24 installed and on the PATH).
