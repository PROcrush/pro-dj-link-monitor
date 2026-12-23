// One presentation loop for the desktop and the browser. This module owns
// visual state only. It never requests a fresh snapshot or publishes timing.
(function () {
  'use strict';

  const interval = 1000 / 60;

  function duration(value) {
    if (value == null) return '--:--.---';
    const ms = Math.max(0, Math.round(value));
    return String(Math.floor(ms / 60000)).padStart(2, '0') + ':' +
      String(Math.floor(ms / 1000) % 60).padStart(2, '0') + '.' + String(ms % 1000).padStart(3, '0');
  }

  function writeText(element, value) {
    if (element && element.textContent !== value) element.textContent = value;
  }

  function create({prepare, onError = (deck, wave, err) => console.warn('Waveform draw failed', err)}) {
    const clock = globalThis.LinkDisplayClock.create();
    const painters = new WeakMap();
    let snapshot;
    let targets = [];
    let requested = null;
    let expiry = null;
    let nextAt = 0;
    let dirty = false;

    function request() {
      if (requested === null && !document.hidden) requested = window.requestAnimationFrame(frame);
    }

    function invalidate(nextSnapshot) {
      // Repainting after resize, navigation or a slider change must never make
      // an old playback position fresh again.
      if (nextSnapshot !== snapshot) {
        snapshot = nextSnapshot;
        clock.sync(snapshot, performance.now());
      }
      dirty = true;
      if (expiry !== null) window.clearTimeout(expiry);
      expiry = null;
      request();
    }

    function bind(target) {
      const {canvas, deck, settings} = target;
      target.painter = null;
      target.progress = undefined;
      target.initialized = false;
      const wave = deck.waveform;
      if (!canvas || !wave?.points?.length) return;
      try {
        let painter = painters.get(canvas);
        if (!painter) {
          painter = globalThis.LinkWaveformPainter.create(canvas);
          painters.set(canvas, painter);
        }
        painter.update(deck, settings, String(snapshot.startedAt) + '/' + snapshot.heavyRevision);
        target.painter = painter;
      } catch (error) {
        painters.delete(canvas);
        onError(deck, wave, error);
      }
    }

    function draw(target, timing) {
      const {progress, remainingMs, elapsedMs} = timing;
      const {deck, remaining, elapsed, percent, bar} = target;
      writeText(elapsed, duration(elapsedMs));
      writeText(remaining, (remainingMs == null ? '' : '-') + duration(remainingMs));
      if (percent) writeText(percent, progress == null ? '—' : (progress * 100).toFixed(1) + '%');
      const urgent = remainingMs != null && remainingMs <= 30000 && deck.stateClass === 'playing';
      if (target.urgent !== urgent) {
        remaining.classList.toggle('urgent', urgent);
        target.urgent = urgent;
      }
      if (target.progress === progress) return;
      target.progress = progress;
      bar.style.transform = 'scaleX(' + (progress ?? 0) + ')';
      if (target.painter) {
        try {
          target.painter.draw(progress);
        } catch (error) {
          target.painter = null;
          painters.delete(target.canvas);
          onError(deck, deck.waveform, error);
        }
      }
    }

    function frame(timestamp) {
      requested = null;
      if (document.hidden) return;
      // Keep fractional phase on 90/120/144 Hz displays, but never catch up a
      // backlog after sleep. Ordinary 60 Hz frame jitter must not halve the rate.
      if (timestamp + 2 < nextAt) return request();
      nextAt = timestamp >= nextAt + interval ? timestamp + interval : nextAt + interval;
      if (dirty) {
        dirty = false;
        targets = prepare() || [];
        for (const target of targets) bind(target);
      }
      let moving = false;
      let deadline = Infinity;
      const now = performance.now();
      for (const target of targets) {
        const deck = target.deck;
        const timing = Array.isArray(snapshot?.decks) ? clock.sample(deck.id, now) : deck;
        if (target.lastElapsed !== timing.elapsedMs || !target.initialized) {
          draw(target, timing);
          target.initialized = true;
          target.lastElapsed = timing.elapsedMs;
        }
        if (timing.moving) moving = true;
        const until = clock.expiresAt(deck.id);
        if (until >= now) deadline = Math.min(deadline, until);
      }
      if (moving) request();
      else {
        nextAt = 0;
        // Paused or stale snapshots need only a single expiry check.
        if (Number.isFinite(deadline)) {
          expiry = window.setTimeout(() => { expiry = null; request(); }, Math.ceil(deadline - now) + 1);
        }
      }
    }

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        if (requested !== null) window.cancelAnimationFrame(requested);
        if (expiry !== null) window.clearTimeout(expiry);
        requested = expiry = null;
        nextAt = 0;
      } else invalidate(snapshot);
    });
    return {invalidate};
  }

  globalThis.LinkDisplayFrames = {create, duration};
})();
