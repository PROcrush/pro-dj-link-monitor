'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {create} = require('../src/prolink/displayClock.js');
const {computeDeckTiming} = require('../src/prolink/timing.cjs');

const missing = {elapsedMs: null, remainingMs: null, progress: null, moving: false};

function deck(fields = {}) {
  return {
    id: 1, connected: true, playing: true, state: 'Playing', trackKey: '2:3:1:42',
    timingSource: 'absolute', timingValid: true, timingStale: false, timingSourceAgeMs: 0,
    elapsedMs: 1000, totalMs: 10000, pitchPercent: 0, ...fields
  };
}

function snapshot(...decks) {
  return {running: true, startedAt: 'session-1', decks};
}

test('one second at 60 Hz uses four snapshots without changing the input or relying on a browser or timers', () => {
  const browser = {};
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/prolink/displayClock.js'), 'utf8'), browser);
  const clock = browser.LinkDisplayClock.create();
  for (let frame = 0; frame < 60; frame++) {
    const at = frame * 1000 / 60;
    if (frame % 15 === 0) {
      const input = Object.freeze(deck({pitchPercent: 10, elapsedMs: 1000 + at * 1.1}));
      clock.sync(Object.freeze(snapshot(input)), at);
    }
    const sample = clock.sample(1, at);
    const expected = 1000 + at * 1.1;
    assert.ok(Math.abs(sample.elapsedMs - expected) < 1e-6);
    assert.equal(sample.elapsedMs + sample.remainingMs, 10000);
    assert.equal(sample.progress, sample.elapsedMs / 10000);
    assert.equal(sample.moving, true);
  }
});

test('predictions and expiry match canonical timing without double-counting source age', () => {
  const clock = create();
  for (const [status, limit, grid] of [
    [{positionMs: 500, positionLastSeen: 1000}, 1000],
    [{beat: 2, beatLastSeen: 1000}, 2500, {beats: [[0], [500]]}],
    [{elapsedMs: 500, lastSeen: 1000}, 2500]
  ]) {
    const canonical = nowMs => computeDeckTiming({...status, isPlayingFlag: true, precisePitchPercent: -12}, grid, {nowMs});
    const start = canonical(1200);
    clock.sync(snapshot(deck({
      timingSource: start.source, timingSourceAgeMs: start.sourceAgeMs,
      elapsedMs: start.elapsedMs, pitchPercent: -12
    })), 6000);
    for (const dt of [0, 200, limit - 200, limit - 199]) {
      assert.equal(clock.sample(1, 6000 + dt).elapsedMs, canonical(1200 + dt).elapsedMs);
    }
    clock.clear();
  }
});

test('minor timing corrections converge smoothly in either direction independent of sample rate', () => {
  for (const jitter of [-30, 30]) {
    const clock = create();
    clock.sync(snapshot(deck()), 100);
    clock.sync(snapshot(deck({elapsedMs: 1250 + jitter})), 350);
    assert.equal(clock.sample(1, 349).elapsedMs, 1250);
    assert.equal(clock.sample(1, 350).elapsedMs, 1250);
    assert.equal(clock.sample(1, 450).elapsedMs, 1350 + jitter / 2);
    assert.equal(clock.sample(1, 550).elapsedMs, 1450 + jitter);
    assert.equal(clock.sample(1, 650).elapsedMs, 1550 + jitter);
  }
});

test('seeks, loop wraps, pauses, track and session changes take effect on the next frame', () => {
  const clock = create();
  clock.sync(snapshot(deck()), 0);
  clock.sync(snapshot(deck({elapsedMs: 5400})), 250);
  assert.equal(clock.sample(1, 250).elapsedMs, 5400);
  clock.sync(snapshot(deck({state: 'Looping', elapsedMs: 5390})), 275);
  assert.equal(clock.sample(1, 275).elapsedMs, 5390);
  clock.sync(snapshot(deck({elapsedMs: 5400, trackKey: '2:3:1:89'})), 300);
  assert.equal(clock.sample(1, 300).elapsedMs, 5400);
  clock.sync({...snapshot(deck({elapsedMs: 5450, trackKey: '2:3:1:89'})), startedAt: 'session-2'}, 310);
  assert.equal(clock.sample(1, 310).elapsedMs, 5450);
  clock.sync({...snapshot(deck({state: 'Paused', playing: false, elapsedMs: 5460, trackKey: '2:3:1:89'})), startedAt: 'session-2'}, 340);
  assert.equal(clock.sample(1, 440).elapsedMs, 5460);
  assert.equal(clock.sample(1, 440).moving, false);
});

test('paused, held, stale and untrusted positions do not advance', () => {
  const clock = create();
  for (const fields of [
    {playing: false}, {state: 'Paused'}, {state: 'Cued'}, {state: 'Platter Held'},
    {state: 'Emergency Loop'}, {timingSource: 'hold'}, {timingSourceAgeMs: null},
    {timingStale: true, timingSourceAgeMs: 420}
  ]) {
    clock.sync(snapshot(deck(fields)), 500);
    assert.equal(clock.sample(1, 900).elapsedMs, 1000);
    assert.equal(clock.sample(1, 900).moving, false);
  }
  assert.deepEqual(clock.sample(1, 1081), missing);
  clock.sync(snapshot(deck({playing: false, timingSource: 'hold', timingSourceAgeMs: 4000})), 1200);
  assert.equal(clock.sample(1, 6200).elapsedMs, 1000);
});

test('true zero, unknown duration and the end of a track are independent across decks', () => {
  const clock = create();
  clock.sync(snapshot(deck({elapsedMs: 0}), deck({id: 2, elapsedMs: 500, totalMs: null}),
    deck({id: 3, pitchPercent: 200, elapsedMs: 9800}), deck({id: 4, pitchPercent: -50})), 80);
  assert.deepEqual(clock.sample(1, 80), {elapsedMs: 0, remainingMs: 10000, progress: 0, moving: true});
  assert.deepEqual(clock.sample(2, 180), {elapsedMs: 600, remainingMs: null, progress: null, moving: true});
  assert.deepEqual(clock.sample(3, 180), {elapsedMs: 10000, remainingMs: 0, progress: 1, moving: false});
  assert.equal(clock.sample(4, 180).elapsedMs, 1050);
  clock.sync(snapshot(deck()), 240);
  assert.deepEqual(clock.sample(2, 250), missing);
});

test('lost decks, invalid timing, stop and clear discard old positions rather than restarting at zero', () => {
  const clock = create();
  assert.deepEqual(clock.sample(1, 0), missing);
  for (const fields of [
    {connected: false}, {timingValid: false}, {elapsedMs: null}, {elapsedMs: NaN},
    {timingSource: 'none'}, {timingSourceAgeMs: 1001}
  ]) {
    clock.sync(snapshot(deck()), 0);
    clock.sync(snapshot(deck(fields)), 100);
    assert.deepEqual(clock.sample(1, 150), missing);
  }
  clock.sync(snapshot(deck()), 0);
  clock.clear();
  assert.deepEqual(clock.sample(1, 50), missing);
  clock.sync(snapshot(deck()), 0);
  clock.sync({...snapshot(deck()), running: false}, 50);
  assert.deepEqual(clock.sample(1, 100), missing);
});

test('stationary and moving clocks expose a per-deck deadline in the local frame timebase', () => {
  const clock = create();
  assert.equal(clock.expiresAt(1), Infinity);
  clock.sync(snapshot(
    deck({state: 'Looping', timingSourceAgeMs: 250}),
    deck({id: 2, state: 'Paused', playing: false, timingSource: 'beat-grid', timingSourceAgeMs: 100}),
    deck({id: 3, timingStale: true, timingSourceAgeMs: 950}),
    deck({id: 4, playing: false, timingSource: 'hold', timingSourceAgeMs: 6000})
  ), 100);
  assert.equal(clock.expiresAt(1), 850);
  assert.equal(clock.expiresAt(2), 2500);
  assert.equal(clock.expiresAt(3), 150);
  assert.equal(clock.expiresAt(4), Infinity);
  for (const id of [1, 2, 3]) {
    const last = clock.sample(id, clock.expiresAt(id));
    assert.equal(last.moving, id === 1);
    assert.notEqual(last.elapsedMs, null);
    assert.deepEqual(clock.sample(id, clock.expiresAt(id) + 1), missing);
  }
  clock.sync(snapshot(deck({timingSourceAgeMs: 0})), 2000);
  assert.equal(clock.expiresAt(1), 3000);
  assert.equal(clock.expiresAt(2), Infinity);
  clock.clear();
  assert.equal(clock.expiresAt(1), Infinity);
});
