# Offline platform checks

**Linux x64 only.** Windows Server 2025, Windows 11 and macOS 26/27 are blocked, not passed. They lack a verified disposable, unprivileged graphical session with private loopback. The workflow reports those gaps without scheduling their app jobs. The local launcher refuses them before installing or starting anything.

A green source run means a recorded engine and an actual window worked in the reported session. It does not mean an installer works, that a download is trusted or that an account can trade. Do not use a broker, key, saved data folder, agent subscription, real order or personal desktop to close a gap.

## Local run

1. Use a reviewed clean commit and a disposable non-root account. Never run proposed fork code on a personal machine. Keep the machine's normal display, home, credentials, services and files outside the test. Use the native CPU and filesystem. Do not copy `node_modules` between machines.
2. In a separate preparation area, populate a dedicated npm cache using **only** each pair of manifests and lockfiles: `npm ci --ignore-scripts --no-audit --no-fund`, then `npm --prefix desktop ci --ignore-scripts --no-audit --no-fund`. Use a clean npm configuration without tokens and only reviewed public registry dependencies. Stage the Electron archive for the locked version and native CPU in the `@electron/get` cache. The cache subdirectory is the hex SHA-256 of `https://github.com/electron/electron/releases/download/v<VERSION>`; the file is `electron-v<VERSION>-<platform>-<arch>.zip`. Electron checks its bundled checksum. Do not run install scripts with network access. Keep packaging tools separate and verify their release checksums too.
3. Use Node 24 LTS including npm under the same prefix, and Git. Linux needs unprivileged user namespaces, Bubblewrap, strace with `--seccomp-bpf` (optionally staged at `PLATFORM_STRACE`), Xvfb, xauth, the X keyboard tools, fonts and Electron's runtime libraries. Set `PLATFORM_CACHE` and `PLATFORM_ELECTRON` to the staged npm and Electron cache roots (defaults on Linux: `~/.npm` and `~/.cache/electron`). Only lock-addressed content and the one archive are copied. Disconnect the guest. Run `npm run platform` at the repository root. `npm run platform -- source` omits the package step; `npm run platform -- cli` runs the command compatibility checks only. Never replace the command with an ordinary `npm start` or `desktop` launch.
4. Record the single JSON result. Nonzero means incomplete or failed, including an unavailable display. Never paste child output, the switch-off code, account names, a database or a profile into CI. No uploads. Erase test data and revert the guest when finished.

On disposable Ubuntu 26.04 desktop jobs only, a privileged setup step allows Chromium to create its own sandbox inside Bubblewrap. AppArmor grants `sys_admin` and `sys_chroot` in the nested user namespace for the exact test Electron path, not a verified binary identity. Pull request code can replace that file. The job checks the profile and requires the system-wide user namespace restriction to stay enabled. CLI jobs and local commands do not change policy. Stock Ubuntu may refuse the nested sandbox locally; record that refusal rather than turning off either sandbox.

The Linux launcher exports the committed tree without Git credentials, settings or untracked files. It provides only selected tools, a private X server, process and network namespaces, temporary storage and empty configuration. An outside listener must be unreachable and private loopback must work before npm runs. Refusal is not a waiver. Do not disable Chromium's sandbox, forward the host display, pass through host sockets or set an environment variable claiming isolation.

The launcher audits descendant network destinations, agent program executions and keyring syscalls without retaining traces. The temporary root and desktop installs load the native binding but substitute failing credential functions that flag even a caught lookup. A failed audit, malformed report, leaked worker, workspace change or interruption fails the run. A missing sandbox tool blocks it. On command failure, `details` reports the child exit status (or `unknown`), recognized error classes and fixed test IDs. Before the debugger opens, isolated Electron failures can add `electron-early-exit`, `electron-signal`, `electron-missing-library`, `electron-sandbox-refused` or `electron-unknown` to `details.errors`. These are diagnostic hints, never raw process output. Lists include only recognised tests and classes. They may be incomplete; an empty list does not indicate success. `exceptions` lists the named skips. The two source-only omissions (package fuses and initial configuration) are required passes against an installed candidate.

The worker reinstalls both locks offline (including desktop postinstall), runs `npm run check`, `npm test`, a fresh `recordedRun` through `npm start` on port zero with scratch risk, planner and schedule files (not `--llm-config`), then `npm run ibkr:paper -- --stand-in --once --data <another-empty-folder>`. It checks the local dashboard, the recorded AAPL fill and a normal shutdown through the watchdog launcher with lock reuse. The IBKR connection must be confirmed with no error. Desktop checks run through npm: `check`, `test` (watchdog requests), `test:dependencies` and `test:e2e`, which builds the app. The main journey checks recorded state, second-engine refusal, HALT **while** the old engine closes, persistence after restart and release on quit. A simulated Real schedule in that suite still uses fixtures. Never give it an existing store.

### Packages

Use Windows `npm --prefix desktop run dist` only inside an approved isolated Windows environment. The existing target is per-user NSIS with publishing off. When Windows isolation is available, record the setup hash, compare the installed executable with the unpacked build, load the unpacked native keyring binding without constructing an entry, and run the same window tests against the installed executable. The two package rows must execute: security fuses and guarded initial configuration with retained edits. The default data lock must already be held in scratch storage before the config test launches. The expected refusal is not a trading startup.

For a later installed build, supply the absolute installed `AGENT_TRADER_DESKTOP_EXE` and independent lowercase `PLATFORM_SHA` for that executable, not the setup file. Use a dedicated installation directory containing only the app. Keep the installer hash separately. Never put a live profile in that directory. Recheck both hashes before reuse and repeat affected checks after any rebuild. An unpacked build is not an installation. No Linux or Mac package is built here.

### Hosted scope

Only public, free standard runners are eligible. The connected bootstrap runs the base revision’s launcher in a fresh directory. Its first introduction uses reviewed SHA-256 pins instead. A scheduled run compares HEAD to the previous successful scheduled revision and runs if that revision is unavailable. Pull requests and merge groups use Ubuntu 26.04 x64 on updated Node 24. Packaging changes and changed nights add command checks on Node 22.18.0 and 26 LTS. The source window runs the full suite even on ordinary changes. The blocked targets are `windows-2025`, `macos-26` and `xcode-27` (check for macOS 27 arm64 before counting it). Read actual image, CPU, revision and result, not just the job name. No saved checkout credentials, private runners, signing, publishing or artifact storage. Missing platform isolation must block the job. Do not treat a workflow definition as a result.

## Result sheet — copy for each commit and candidate

Use `open`, `blocked: reason`, `failed: reason` or `passed: evidence`. A skipped assertion never supplies coverage. Linux root exceptions cover only the Windows CLI shim and Windows ACL checks. Any other skip fails. Record separately: proposed head, tested commit and tree; date, actual OS/image, CPU, display protocol, Node/npm/Electron, lock versions, case counts and skip reasons; installer and installed executable SHA-256; exit and cleanup; missing manual evidence. Keep only public-safe summaries. Never transfer an unpublished candidate or use paid storage to fill a cell.

| Native target | Command | Source window | Installed | Hands-on | Download trust |
|---|---|---|---|---|---|
| Arch/Omarchy x64 (record snapshot date) | open | open | no package | open | open |
| Ubuntu 24.04 LTS x64 | open | open | no package | open | open |
| Ubuntu 26.04 LTS x64 | open | open | no package | open | open |
| Debian 13 x64 | open | open | no package | open | open |
| Fedora 45 x64 | open | open | no package | open | open |
| Windows 11 26H2 x64 | blocked | blocked | NSIS blocked | open | open |
| macOS 26 arm64 | blocked | blocked | no package | open | open |
| macOS 27 arm64 | blocked | blocked | no package | open | open |

Track Server 2025 separately: it is **not** Windows 11. Xvfb is neither native Wayland nor an interactive X11 desktop. Hosted Macs do not establish Finder or Gatekeeper acceptance. Do not use Wine, WSL, cross-builds or a local Mac guest as substitutes.

### Later guest work, not part of this command

1. After separate approval use clean KVM snapshots, one at a time, initially four vCPUs, 8 GiB RAM and 100 GB disk for Windows. Confirm Windows licence, virtual TPM 2.0 and Secure Boot capability first. Use NTFS and Windows Node. Disable shared drives, clipboard and microphone; use an isolated console. Check staged hashes inside before disconnecting. Revert after each app.
2. Test real Wayland separately from XWayland on Omarchy; check physical graphics and suspend there. Include interactive X11 where available. When Linux packages exist, install/remove the deb on Ubuntu and Debian and test the same AppImage directly with FUSE and sandboxing on all five distributions. Extraction is diagnostic only.
3. On Windows 11 use a standard user in an unlocked session. Check shortcuts, initial launch, normal quit, reopen, upgrade from the previous installer with edits and documented data retained, then uninstall and check documented leftovers. Label a simulated upgrade. Check picker, clipboard, keyboard shortcuts, theme and scaling with disposable content. A forced stop fails quit.
4. Build once per OS family and CPU from the final commit. Verify the same candidate on each target. Test origin metadata and security prompts separately from offline operation without bypassing warnings. Missing rights, an unavailable previous version or unapproved transfer leaves that result open.
