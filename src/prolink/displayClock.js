// Shared by the desktop and web views. Only the caller supplies snapshots and
// monotonic frame times. No display position is sent back to the monitor.
(function () {
  'use strict';

  const unavailable = Object.freeze({elapsedMs: null, remainingMs: null, progress: null, moving: false});
  const settleMs = 200;
  const stationary = new Set(['Empty', 'Loading', 'Paused', 'Cued', 'Cuing', 'Platter Held',
    'Searching', 'Spun Down', 'Ended', 'Emergency Loop']);

  function anchorFor(deck, now, previous) {
    if (!deck?.connected || deck.timingValid === false || deck.timingSource === 'none' ||
        !Number.isFinite(deck.elapsedMs) || deck.elapsedMs < 0) return null;

    // Match timing.cjs. The monitor already projected elapsedMs to the time
    // of its snapshot. Age consumes the remaining budget, never add it twice.
    const source = deck.timingSource;
    const limit = source === 'absolute' ? 1000 : source === 'beat-grid' || source === 'raw' ? 2500 : null;
    const age = deck.timingSourceAgeMs;
    const timed = limit !== null && Number.isFinite(age) && age >= 0;
    if (timed && age > limit) return null;
    const until = timed ? now + (limit - age) : Infinity;
    const total = Number.isFinite(deck.totalMs) && deck.totalMs > 0 ? deck.totalMs : null;
    const base = Math.min(deck.elapsedMs, total ?? Infinity);
    const playing = deck.playing && !stationary.has(deck.state) && timed && !deck.timingStale && base !== total;
    const pitch = Number.isFinite(deck.pitchPercent) ? deck.pitchPercent : 0;
    const speed = playing ? Math.max(0.25, Math.min(4, 1 + pitch / 100)) : 0;

    // Ease out only small arrival jitter on uninterrupted forward playback.
    // Jumps, loop wraps, track changes, pauses and restarts snap immediately.
    let correction = 0;
    if (speed && previous?.speed && previous.key === deck.trackKey && previous.source === source &&
        now >= previous.at && now <= previous.until && base >= previous.base) {
      const delta = position(previous, now) - base;
      if (Math.abs(delta) <= Math.min(80, speed * settleMs * 0.4)) correction = delta;
    }
    return {key: deck.trackKey, source, base, at: now, speed, total, correction, until};
  }

  function position(anchor, now) {
    // The frame timestamp can precede a snapshot delivered in the same frame.
    const dt = Math.max(0, now - anchor.at);
    const offset = anchor.correction * Math.max(0, 1 - dt / settleMs);
    return Math.min(anchor.total ?? Infinity, anchor.base + dt * anchor.speed + offset);
  }

  function create() {
    let session;
    let anchors = new Map();

    function clear() {
      anchors.clear();
      session = undefined;
    }

    function sync(monitor, nowMs) {
      if (!monitor?.running || !Number.isFinite(nowMs) || !Array.isArray(monitor.decks)) return clear();
      const next = new Map();
      for (const deck of monitor.decks) {
        if (deck?.id == null) continue;
        const previous = session === monitor.startedAt ? anchors.get(deck.id) : null;
        const anchor = anchorFor(deck, nowMs, previous);
        if (anchor) next.set(deck.id, anchor);
      }
      anchors = next;
      session = monitor.startedAt;
    }

    function sample(deckId, nowMs) {
      const anchor = anchors.get(deckId);
      if (!anchor || !Number.isFinite(nowMs) || nowMs > anchor.until) return unavailable;
      const elapsedMs = position(anchor, nowMs);
      const total = anchor.total;
      return {
        elapsedMs,
        remainingMs: total === null ? null : total - elapsedMs,
        progress: total === null ? null : elapsedMs / total,
        moving: anchor.speed > 0 && elapsedMs !== total
      };
    }

    // A stationary deck can sleep through animation frames. Its last valid
    // timestamp is inclusive, so the view can wake just after this instant.
    function expiresAt(deckId) {
      return anchors.get(deckId)?.until ?? Infinity;
    }

    return {sync, sample, clear, expiresAt};
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = {create};
  else globalThis.LinkDisplayClock = {create};
})();
