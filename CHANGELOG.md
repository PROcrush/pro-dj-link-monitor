# Changelog

All notable changes from the first public release onward will be documented in
this file. The format follows Keep a Changelog and versions follow Semantic
Versioning where practical.

## [Unreleased]

### Changed

- Reject occupied PRO DJ LINK ports and release partially bound listeners.
  Leave touch audio port 50004 free. Withdraw during mixer number assignment
  or when another PDL-MONITOR announces on a different host.
- Include a bounded command history and virtual player packet counts in the
  manual diagnostics export. Keep them off the LAN viewer stream.
- Suspend reads across a shared USB or SD source during playback and loading.
  Cancel active work and wait for stable idle reports before resuming one
  session at a time. New track details may be delayed while protected.
- Stop the virtual player and database on emergency reports. Skip virtual
  player startup and keep-alives when only a mixer or software is present.
- Draw desktop and web playheads locally at up to 60 FPS with cached waveform
  tiles, a 20-second follow view and peak-preserving overview. Use existing
  desktop waveform detail without raising the LAN point budget.

### Fixed

- Require fresh owner and borrower status before querying shared media.
  Guard USB 2, same-host player numbers and late empty-deck packets.
- Preserve failure limits through temporary track ID loss and avoid repeating
  completed empty reads after a late session error. Use the non-rekordbox
  metadata command for unanalyzed files and audio CDs.
- Preserve a completed result across a brief gap in track identity only when
  the same source and track return. Reset precise pitch on a real track change.
- Keep a failing track's retry limit even when another track succeeds.

## [2.0.0-rc.1] - 2026-12-23

These changes address potential sources of player load after reports of freezes.
The root cause and hardware behavior remain unverified. The earlier v1.4.4
downloads do not include these changes.

### Added

- Default Passive Listening receives PRO DJ LINK packets without claiming a
  player number or connecting to DBServer. Full Monitoring requires a specific
  interface and supports a one-click return to passive listening.
- Live Monitor, Device Diagnostics and Output Settings views, network adapter
  refresh while stopped, and deck focus using keys 1–4 and Esc.
- Device availability, incoming packet rate, database reads, queue state and
  recent events in a redacted JSON diagnostic report.

### Changed

- Virtual CDJ startup observes occupied numbers, spaces out subnet broadcasts
  and withdraws on conflicts, capacity limits, failed broadcasts or peer loss.
- Database reads share track results, serialize by source, skip emergency or
  stale data and cancel obsolete work. Repeated failures trigger backoff and a
  per-source pause.
- A single session requests metadata, the first usable waveform, beat grid and
  cues. Later failures can preserve completed fields. Cached waveform formats
  are reused when switching views.
- Desktop and web refresh requests require Full Monitoring to be ready.

### Dependencies

- Updated `ws` from 8.21.0 to 8.22.0.
- Updated Electron from 42.5.1 to 43.8.3.

## [1.4.4] - 2026-08-01

### Added

- Initial public repository structure, licensing and contribution guidance.
- Cross-platform CI for the Node.js test suite.
- Unsigned preview packages for macOS Apple Silicon and Windows x64, with
  SHA-256 checksums.

### Documentation

- Added complete English and Simplified Chinese README entry points.
- Documented that CDJ-3000X and CDJ-1500X are untested with unknown
  compatibility. Documented a strict three-player maximum for models earlier
  than CDJ-3000 and a five-player maximum for CDJ-3000 and later generations
  while the Virtual CDJ compatibility layer is active.
- Added PROcrush creator attribution to the repository, visible application UI,
  About panel, package metadata and license notice.

### Security

- Local web outputs default to loopback; trusted-LAN access requires an
  explicit opt-in.
- Persistent waveform diagnostics are privacy-reduced before being written to
  disk.

[Unreleased]: https://github.com/PROcrush/pro-dj-link-monitor/compare/v2.0.0-rc.1...HEAD
[2.0.0-rc.1]: https://github.com/PROcrush/pro-dj-link-monitor/releases/tag/v2.0.0-rc.1
[1.4.4]: https://github.com/PROcrush/pro-dj-link-monitor/releases/tag/v1.4.4
