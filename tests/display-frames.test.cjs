'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function snapshot(fields = {}) {
  return {
    startedAt: 'session', running: true, heavyRevision: 1,
    decks: [{
      id: 1, connected: true, playing: true, state: 'Playing', stateClass: 'playing', trackKey: '2:3:1:42',
      elapsedMs: 1000, totalMs: 10000, timingValid: true, timingSource: 'absolute', timingSourceAgeMs: 0,
      waveform: {points: [[1, 2, 3]]}, ...fields
    }]
  };
}

// Use the scripts as loaded in a browser. Each tick is one display refresh,
// even when a callback schedules the following one.
function display() {
  let now = 0;
  let id = 0;
  let monitor;
  let onVisibility;
  const frames = new Map();
  const timers = new Map();
  const draws = [];
  const updates = [];
  const target = {
    canvas: {}, settings: {}, elapsed: {}, percent: {}, bar: {style: {}},
    remaining: {classList: {toggle() {}}}
  };
  const document = {
    hidden: false,
    addEventListener(name, fn) { if (name === 'visibilitychange') onVisibility = fn; }
  };
  const window = {
    requestAnimationFrame(fn) {
      assert.equal(frames.size, 0, 'only one pending animation frame');
      frames.set(++id, fn);
      return id;
    },
    cancelAnimationFrame(token) { frames.delete(token); },
    setTimeout(fn, ms) {
      assert.equal(timers.size, 0, 'only one pending expiry');
      timers.set(++id, {fn, at: now + ms});
      return id;
    },
    clearTimeout(token) { timers.delete(token); }
  };
  const context = vm.createContext({
    window, document, performance: {now: () => now},
    LinkWaveformPainter: {create: () => ({
      update() { updates.push(now); },
      draw(progress) { draws.push(progress); }
    })}
  });
  for (const script of ['displayClock', 'displayFrames']) {
    const source = fs.readFileSync(require.resolve('../src/prolink/' + script + '.js'), 'utf8');
    vm.runInContext(source, context, {filename: script + '.js'});
  }
  const view = context.LinkDisplayFrames.create({
    prepare() {
      target.deck = monitor?.decks[0];
      return target.deck ? [target] : [];
    },
    onError(_deck, _wave, error) { throw error; }
  });
  return {
    target, frames, timers, draws, updates,
    send(at, data) {
      now = at;
      monitor = data;
      view.invalidate(monitor);
    },
    hide(at, hidden) {
      now = at;
      document.hidden = hidden;
      onVisibility();
    },
    tick(at) {
      now = at;
      for (const [token, timer] of [...timers]) {
        if (timer.at > now) continue;
        timers.delete(token);
        timer.fn();
      }
      for (const [token, fn] of [...frames]) {
        frames.delete(token);
        fn(now);
      }
    }
  };
}

test('60, 90, 120 and 144 Hz displays draw 60 frames per second even with out-of-phase snapshots', () => {
  for (const hz of [60, 90, 120, 144]) {
    const view = display();
    view.send(0, snapshot());
    let nextPacket = 7;
    for (let i = 0; i < hz; i++) {
      const now = i * 1000 / hz;
      if (now >= nextPacket) {
        view.send(nextPacket, snapshot({elapsedMs: 1000 + nextPacket}));
        nextPacket += 250;
      }
      view.tick(now);
    }
    assert.equal(view.draws.length, 60, hz + ' Hz');
    assert.equal(view.updates.length, 5, 'bind only on the initial state and four new snapshots');
    assert.ok(view.draws.every((p, i) => !i || p > view.draws[i - 1]));
    assert.ok(view.draws.at(-1) > 0.198);
  }
});

test('a hidden view cancels work, accepts fresh snapshots and resumes without replaying old frames', () => {
  const view = display();
  view.send(0, snapshot());
  view.tick(0);
  view.hide(10, true);
  assert.equal(view.frames.size, 0);
  view.send(200, snapshot({elapsedMs: 3000}));
  view.tick(300);
  assert.deepEqual(view.draws, [0.1]);
  view.hide(400, false);
  view.tick(400);
  assert.deepEqual(view.draws, [0.1, 0.32]);
  view.hide(410, true);
  view.hide(2000, false);
  view.tick(2000);
  assert.equal(view.draws.at(-1), null);
  assert.equal(view.frames.size + view.timers.size, 0);
});

test('paused and stale decks wake once for expiry, with no continuous frames or extension on resize', () => {
  for (const state of [{state: 'Paused', playing: false}, {timingStale: true}]) {
    const view = display();
    const data = snapshot({...state, timingSourceAgeMs: 850});
    view.send(0, data);
    view.tick(0);
    assert.equal(view.frames.size, 0);
    assert.equal(view.timers.size, 1);
    view.send(100, data);
    view.tick(100);
    assert.deepEqual(view.draws, [0.1, 0.1], 'redraw a resized canvas even with a reused target');
    view.tick(150);
    assert.equal(view.target.elapsed.textContent, '00:01.000');
    view.tick(151);
    assert.equal(view.target.elapsed.textContent, '--:--.---');
    assert.equal(view.draws.at(-1), null);
    assert.equal(view.frames.size + view.timers.size, 0);
  }
});

test('resizing a moving view preserves its anchor and invalid timing clears all progress indicators', () => {
  const view = display();
  const data = snapshot();
  view.send(0, data);
  view.tick(0);
  view.send(200, data);
  view.tick(250);
  assert.equal(view.target.elapsed.textContent, '00:01.250');
  assert.equal(view.target.remaining.textContent, '-00:08.750');
  assert.equal(view.target.percent.textContent, '12.5%');
  assert.equal(view.target.bar.style.transform, 'scaleX(0.125)');
  view.send(300, snapshot({timingValid: false}));
  view.tick(300);
  assert.equal(view.target.elapsed.textContent, '--:--.---');
  assert.equal(view.target.remaining.textContent, '--:--.---');
  assert.equal(view.target.percent.textContent, '—');
  assert.equal(view.target.bar.style.transform, 'scaleX(0)');
  assert.equal(view.draws.at(-1), null);
  assert.equal(view.frames.size + view.timers.size, 0);
});

test('clearing the monitor or hiding a paused view cancels pending expiry', () => {
  const view = display();
  view.send(0, snapshot({playing: false}));
  view.tick(0);
  view.hide(10, true);
  assert.equal(view.frames.size + view.timers.size, 0);
  view.hide(100, false);
  view.tick(100);
  assert.equal(view.timers.size, 1);
  view.send(150, null);
  view.tick(150);
  assert.equal(view.frames.size + view.timers.size, 0);
});

test('a reused target drops its old waveform when the new track has no samples', () => {
  const view = display();
  view.send(0, snapshot());
  view.tick(0);
  view.send(250, snapshot({trackKey: '2:3:1:43', waveform: null, elapsedMs: 0}));
  view.tick(250);
  view.tick(300);
  assert.equal(view.target.elapsed.textContent, '00:00.050');
  assert.deepEqual(view.draws, [0.1]);
});
