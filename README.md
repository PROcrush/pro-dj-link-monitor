# PRO DJ LINK Monitor — Unofficial

[English](README.md) | [简体中文](README.zh-CN.md)

[![CI](https://github.com/PROcrush/pro-dj-link-monitor/actions/workflows/ci.yml/badge.svg)](https://github.com/PROcrush/pro-dj-link-monitor/actions/workflows/ci.yml)

An open-source macOS and Windows monitor for DJ playback state, waveforms and
timecode-oriented VJ workflows on PRO DJ LINK networks.

> This is an independent, unofficial interoperability project. It is not
> affiliated with, endorsed by, sponsored by, licensed by or certified by
> AlphaTheta Corporation, Pioneer Corporation/Pioneer DJ, TC Supply or
> Resolume B.V.

## 2.0.0-rc.1 · Pre-release

**Start with Passive Listening (被动监听).** This build defaults to receiving
PRO DJ LINK traffic without announcing a virtual player or querying a player's
database. Opening the desktop app alone does not start monitoring.

Reports of players becoming unresponsive prompted changes to discovery and
database reads. The cause remains unconfirmed. This candidate still needs
testing with the affected hardware and firmware. Keep Full Monitoring off
production networks until you have checked your exact setup away from a show.

### [Download 2.0 RC1](https://github.com/PROcrush/pro-dj-link-monitor/releases/tag/v2.0.0-rc.1)

| Platform | Packages |
| --- | --- |
| macOS · Apple Silicon (arm64) | [DMG](https://github.com/PROcrush/pro-dj-link-monitor/releases/download/v2.0.0-rc.1/PRO-DJ-LINK-Monitor-2.0.0-rc.1-mac-arm64.dmg) · [ZIP](https://github.com/PROcrush/pro-dj-link-monitor/releases/download/v2.0.0-rc.1/PRO-DJ-LINK-Monitor-2.0.0-rc.1-mac-arm64.zip) |
| Windows · x64 | [Installer](https://github.com/PROcrush/pro-dj-link-monitor/releases/download/v2.0.0-rc.1/PRO-DJ-LINK-Monitor-2.0.0-rc.1-win-x64-setup.exe) · [Portable](https://github.com/PROcrush/pro-dj-link-monitor/releases/download/v2.0.0-rc.1/PRO-DJ-LINK-Monitor-2.0.0-rc.1-win-x64-portable.exe) |

Verify the [SHA-256 checksums](https://github.com/PROcrush/pro-dj-link-monitor/releases/download/v2.0.0-rc.1/SHA256SUMS.txt) before opening a download. The Mac
app is ad hoc signed and has no Developer ID signature or notarization.
The Windows builds are unsigned. Gatekeeper or SmartScreen may show a warning.

Check the version in About before testing. The older v1.4.4 preview lacks
these safeguards.

## Quick start with DJ equipment

1. Connect the computer and the players or mixer to the same trusted wired LAN
   switch. For a source checkout, run `npm ci`, then `npm start` from the project
   directory. Allow Local Network access on macOS or the firewall prompt for a
   trusted private network on Windows.
2. While stopped, click **刷新网卡** if you have just plugged in an adapter. Select the wired IPv4 interface. Leave **被动监听** selected and
   click **开始监听**.
3. Open **设备诊断** (Device Diagnostics). Check the device numbers, the age of
   the latest announcements and the incoming packet rate. An online player
   can still lack track details or timing if it does not send them to the monitor.
4. In **实时监看** (Live Monitor), use **1–4** to focus a deck and **Esc** to
   return to the grid. The four deck panels show BPM, playback state, master and
   on-air indicators, timing, artist, musical key, waveforms, beat grid and cues
   when those fields are available.
5. For track titles and waveforms, first stop monitoring. In a test setup,
   choose a specific wired interface and **完整监看** (Full Monitoring), then
   click **开始监听**. Wait for the virtual player to be ready before using **刷新曲库**
   to reread track data. Selecting all interfaces only allows passive listening.
6. Use **输出设置** (Output Settings) for the Web Console, OSC, Resolume Arena
   and LTC routing. Local WebSocket and Web Console access use loopback by
   default. Enable LAN access only for trusted viewers.

**If a player becomes slow or unresponsive**, click **切回被动** to stop
virtual player announcements and cancel database reads.
Use **停止监听** to end monitoring and its outputs. Note whether the symptom began
on launch, after clicking Start or during a track change. Avoid repeated
refreshes and do not reproduce a failure during a performance.

## What the modes send

| Mode | PRO DJ LINK traffic | Available information |
| --- | --- | --- |
| Passive Listening · 被动监听 | Receives existing packets only. No Virtual CDJ or DBServer requests. | Device announcements, beats and any available status or position packets. Titles, cues, waveforms and exact time may be missing. |
| Full Monitoring · 完整监看 | Announces a virtual player on the selected subnet and opens TCP connections to eligible library sources. | Adds track metadata, waveforms, beat grids and cues when the source supports them. |

Neither mode sends CDJ load, play, pause, master or sync commands.
Passive listening applies to PRO DJ LINK. Web, WebSocket, OSC, Arena and LTC
outputs have separate settings. Timing stays unavailable when no valid source
exists. The monitor never substitutes `00:00:00:00` for missing time.

### Shared media protection in RC4

The download links above still point to RC1. The following changes apply to
2.0.0-rc.4. If playback stutters, stop monitoring and export diagnostics.
Disconnect the computer only if it is dedicated to monitoring. Keep the player and mixer links in place.
Investigate outside a live performance.

- When a deck uses another player's USB or SD media over LINK, playback,
  loading, looping or an on-air indication on a participating deck suspends
  database reads for the entire source. In-flight reads are cancelled. Refresh,
  retries and waveform style changes respect the same hold. Other sources
  remain independent.
- Protect an identified source even during an incomplete LINK load. A single
  empty report cannot confirm a departure. Moving positions and out-of-order
  playback reports can veto an idle status. Every connection and subsequent
  DB command rechecks permission, including after a status gap.
- Previously loaded data stays visible for the same track. Titles, waveforms,
  beat grids and cues for new tracks can be delayed. After a hold, allow at
  least three seconds of continuously reported idle status. Missing status alone
  cannot release a hold. Require fresh status from the USB owner and borrowers.
  Announcements and position packets alone are insufficient. Shared reads wait at least 1.2 seconds to settle, with
  at least two seconds between sessions.
- A change in reported name, creation date or total capacity invalidates
  cached data for that slot. Identical or missing media details can still
  make a replacement indistinguishable until another track change.
- Full Monitoring still sends virtual player startup and keep-alive packets.
  Use Passive Listening to avoid active player communication. Emergency mode
  stops the virtual player and all database reads and returns to passive.
  Diagnostics record protection transitions. The hardware cause and the effect
  on real playback remain unverified.

### Multiple computers on the same network

- Use Full Monitoring on one computer only. A keep-alive from another
  PDL-MONITOR or an explicit mixer channel assignment during startup causes
  a return to passive listening. For extra screens use the web viewer.
- If another app owns a required UDP port, startup stops and releases the
  ports it acquired. Leave performance software running during shows.
- If playback stutters, stop monitoring and export Device Diagnostics before
  restarting. Check the report for the installed version.

### Other Full Monitoring safeguards

- After detecting a player, the monitor observes player numbers for three seconds
  before claiming an unused number. It spaces out startup packets and sends one
  broadcast per step to the selected subnet. Database reads wait for startup
  to finish.
- A number conflict, insufficient free numbers, too many players, loss of all
  players or a failed announcement causes a return to passive listening. The
  monitor skips database reads for decks or sources with stale data.
- Decks using the same track from the same library share a read. Different
  tracks run one at a time per source, with a 500 ms minimum gap for non-shared sources. The client
  uses one DBServer session for metadata, the first usable waveform, beat grid
  and cues. Automatic waveform selection prefers detailed data. Switching
  styles reuses cached data and requests only the missing style when possible.
- After consecutive source failures or repeated failures of one loaded track,
  automatic retries wait 10 and 20 seconds. The third failure pauses that source or track. Check the equipment, then wait at
  least 30 seconds before using **刷新曲库**. Stop, track changes and mode fallback
  cancel reads that are no longer needed.

## Device compatibility and requirements

- Use macOS or Windows and a wired IPv4 interface. Source development requires
  Node.js 22.12 or later. Linux is unsupported.
- Full Monitoring allows up to **three physical players** if any player requires
  a standard number (1–4), including earlier CDJs. The virtual player needs a
  free number. A network with only recognized CDJ-3000, CDJ-3000X or XDJ-AZ
  players uses a **five-player** limit. The desktop shows decks 1–4.
- **CDJ-3000X and CDJ-1500X remain untested.** A model name or capacity rule
  does not establish compatibility. Check firmware, player numbers, USB sharing
  and mixer or switch topology with the actual equipment.
- Resolume Arena, BlackHole and VB-CABLE are supplied and licensed separately.
  Continuous LTC output can use a Windows WASAPI endpoint such as VB-CABLE or
  an installed macOS virtual audio device. Experimental TCNet capture remains
  available in the protocol modules.

## Develop from source

```sh
npm ci
npm test
npm start
```

The tests exercise protocol and queue behavior. Confirm playback stability,
native audio routing and LTC lock on the target equipment before show use.

## Network surfaces

| Surface | Default | Bind/destination | Notes |
| --- | --- | --- | --- |
| PRO DJ LINK UDP | receive while running | IPv4 wildcard bind, selected subnet filtering when configured | Ports 50000, 50001 and 50002. Only Full Monitoring announces on 50000. |
| DBServer TCP | Full Monitoring only | source IP bound to the selected interface | Port 12523 for discovery, then the returned service port |
| TCNet UDP capture | off in the desktop configuration | local interfaces | Experimental ports 60000, 60001, 60002, 65023 and 65024 |
| WebSocket | enabled | `127.0.0.1:7071` | Local JSON state output |
| Web Console | enabled | `127.0.0.1:7072` | LAN binding requires explicit trusted-LAN opt-in |
| OSC | disabled | `127.0.0.1:9000` | User-configurable destination |
| Arena Web API | disabled | `127.0.0.1:8080` | BPM/downbeat fallback without continuous clip scrubbing by default |
| Audio LTC | disabled | selected audio endpoint | Virtual/physical routing must be explicitly configured |

The trusted-LAN Web Console does not provide account authentication or TLS.
Never forward ports 7071/7072 to the public internet or use them on an
untrusted Wi-Fi/VLAN. See [SECURITY.md](SECURITY.md).

## Timing and outputs

Deck timing is computed once and shared by the desktop UI, LAN viewer, OSC,
Arena and LTC outputs. Recent absolute-position packets take priority.
Beat-grid timing can provide a fallback. Paused decks hold their last valid
anchor instead of continuing to drift.

The app interpolates timers, progress and playheads locally, targeting 60 FPS in
foreground desktop and web views. Follow mode shows about 20 seconds. Desktop
uses up to 6,000 cached waveform points. LAN snapshots retain the 2,200-point
limit. Display frames and view changes never poll a deck or drive OSC, LTC or
WebSocket output. Interpolation stops on pause or stale timing. Returning to a
hidden view resumes from the latest valid position.

Automatic LTC and Arena timecode keep a tied source through a crossfade.
A higher priority clock needs at least 150 ms of confirmation. A valid
playing deck can take over immediately when the current clock fails.
Beat pulses alone cannot refresh an old numbered beat. Players 5 and 6
also signal timing loss to outputs. The desktop still shows four decks.
Changing only Web Console or WebSocket settings keeps other outputs alive.
Slow clients skip intermediate snapshots.

The 48 kHz LTC encoders support 24, 25 and 30 fps. macOS still uses
segments, with pitch-aware labels and corrections for seeks and loops.
Check segment transitions and audio latency with the intended device and Arena.

### OSC fields

- `/vj/deck/{deck}/timingValid`
- `/vj/deck/{deck}/timecode`
- `/vj/deck/{deck}/timecode/frame`
- `/vj/arena/sourceDeck`
- `/vj/arena/timingValid`
- `/vj/arena/timecode`
- `/vj/arena/elapsed`
- `/vj/arena/progress`

`LTC delay compensation` applies only to generated LTC audio and never shifts
canonical deck, OSC or TCNet time.

## Build applications

### macOS Apple Silicon

```sh
npm run package:mac
```

### macOS Intel

```sh
npm run package:mac:x64
```

Public macOS distribution requires Developer ID signing and notarization. The
macOS LTC helper is compiled with `/usr/bin/swift`, so Xcode Command Line Tools
are required for that development path.

### Windows x64

Use a native Windows 10/11 environment with Visual Studio 2022 Build Tools
(Desktop development with C++) and CMake.

```bat
npm run package:win
```

The prepackage step builds the matching WASAPI helper. Windows ARM64 scripts
exist but remain experimental until validated on real ARM64 hardware. See
[`src/windows-audio-helper/README.md`](src/windows-audio-helper/README.md).

The NSIS installer/portable outer stub may be reported as 32-bit even though
the packaged Electron application and helper are x86-64.

## Repository layout

```text
src/main.cjs                    Electron main process
src/renderer/                   Desktop UI
src/prolink/                    Protocol, timing and output modules
src/windows-audio-helper/       Native WASAPI LTC helper source
tests/                          Main regression suite
labs/timecode-consistency/      Isolated timing/capture experiments
labs/ltc-audio-timecode/        LTC rendering and routing experiments
docs/                           Publish-safe architecture/research notes
```

Generated packages, native binaries, WAV files and live packet captures are
intentionally excluded from Git. Clone optional BlackHole source separately
from its official repository when running the macOS driver lab.

## Capture and diagnostic privacy

In **设备诊断**, click **导出诊断** to save the redacted JSON report. It includes device
numbers and model labels, announcement age, packet and read counters, queued
work, recent read duration and events. The JSON file also records the app
version, export time and monitoring mode at export or stop. It omits IP and MAC
addresses, track titles, local paths and raw exceptions.

The export-only `traffic` section includes virtual player startup and keep-alive
counts, protected source numbers, a total count of DB application commands
and the last 64 command times, source numbers and types. One read can send
multiple commands. Discovery, setup and teardown are excluded from that count.
RC4 also records the initial mode, cancelled reads and source/borrower
numbers, including departures awaiting confirmation. Stopping monitoring
preserves the last running mode and the protected source list.

During a fresh passive session the read count should stay at zero. Switching
from full to passive cancels pending work and keeps the counters from the
earlier part of the session. Cancelled reads count as attempts only. Paused or
delayed work can remain queued. Export before restarting monitoring, which
resets the counters.

Review the report before sharing. Include the app version, operating system,
player models and firmware, player numbers, USB source, monitoring mode and
whether audio stopped or only the display froze. Raw TCNet or PRO DJ LINK
captures, waveform logs and full state exports can contain private network or
track data. Keep those files out of public issues.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) before submitting a change. The project
keeps a strict no-CDJ-control safety boundary and requires tests for protocol,
timing and output lifecycle changes.

## Acknowledgements

Protocol interoperability work builds on public research by the Deep Symmetry
community and related open-source projects. See
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for source, license and
attribution details.

## Creator

Created and maintained by [PROcrush](https://github.com/PROcrush), with
contributions welcomed from the open-source community.

## License

Original project code is available under the MIT License. The separately
identified `src/prolink/virtualCdj.cjs` file is distributed under EPL-2.0
because its startup templates and logic are adapted from Deep Symmetry's
beat-link project. See [LICENSE](LICENSE),
[LICENSES/EPL-2.0.txt](LICENSES/EPL-2.0.txt) and
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

All product names and trademarks belong to their respective owners.
