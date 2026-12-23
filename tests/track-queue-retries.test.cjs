const test = require('node:test');
const assert = require('node:assert/strict');
const {TrackQueue} = require('../src/prolink/trackQueue.cjs');

const host = '192.0.2.2';

function demand(trackId, slot = 3, deck = 1) {
  return [`${host}:2:${slot}:1:${trackId}`, {
    host, decks: [deck], shared: true, options: {targetPlayer: 2, trackId, slot, trackType: 1}
  }];
}

function setup(t, read) {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 1_800_000_000_000});
  const calls = [];
  const queue = new TrackQueue(options => {
    calls.push(options);
    return read(options, calls.length);
  }, () => {}, () => true);
  t.after(() => queue.clear());
  const sync = (entries, refresh = false, mode = 'auto') => queue.sync(new Map(entries), mode, refresh);
  async function advance(...intervals) {
    for (const ms of intervals) {
      t.mock.timers.tick(ms);
      await Promise.resolve();
    }
  }
  return {queue, sync, calls, advance};
}

test('a missing track ID cannot lift a pause after another song on the same USB succeeds', async t => {
  let recovered = false;
  const {queue, sync, calls, advance} = setup(t, opts => opts.trackId === 11 && !recovered ? null : {});
  const bad = demand(11);
  sync([bad, demand(21, 3, 2)]);
  await advance(1200, 10000, 2000);
  sync([bad, demand(22, 3, 2)]);
  await advance(10000, 10000);
  assert.equal(queue.paused, true);
  sync([bad, demand(23, 3, 2)]);
  await advance(10000);
  assert.deepEqual(calls.map(c => c.trackId), [11, 21, 11, 22, 11, 23]);
  queue.remember(1, bad[0]);
  sync([demand(23, 3, 2)]);
  await advance(200);
  sync([bad]);
  assert.equal(queue.paused, true);
  await advance(19799);
  assert.equal(sync([bad], true), 0);
  await advance(1, 60000);
  assert.equal(calls.length, 6);
  recovered = true;
  assert.equal(sync([bad], true), 1);
  await advance(1);
  assert.equal(calls.length, 7);
  assert.equal(queue.paused, false);
});

test('switching songs or slots preserves the failed key’s deadline and budget until session reset', async t => {
  const {queue, sync, calls, advance} = setup(t, opts => opts.slot === 3 ? null : {});
  for (const wait of [1200, 2000, 10000]) {
    sync([demand(11)]);
    await advance(wait - 1);
    assert.notEqual(calls.at(-1)?.slot, 3);
    await advance(1);
    assert.equal(calls.at(-1).slot, 3);
    sync([demand(11, 2)]);
    await advance(10000);
    assert.equal(calls.at(-1).slot, 2);
  }
  sync([demand(11, 3, 4)]);
  await advance(60000);
  assert.equal(queue.paused, true);
  assert.equal(calls.length, 6);
  queue.clear();
  sync([demand(11)]);
  await advance(1200);
  assert.equal(calls.length, 7);
});

test('unloaded failures retain only bounded retry state, never old waveforms', async t => {
  const {queue, sync, advance} = setup(t, opts => {
    if (opts.slot === 2) return {};
    throw Object.assign(new Error('timeout'), {partialData: {waveforms: [{style: 'blue'}]}});
  });
  for (let id = 1; id <= 150; id++) {
    sync([demand(id)]);
    await advance(2000);
    sync([demand(id, 2)]);
    await advance(10000);
  }
  assert.equal(queue.retryHistory.size, 128);
  assert.ok(queue.retryHistory.has(demand(150)[0]));
  assert.ok(!queue.retryHistory.has(demand(1)[0]));
  for (const saved of queue.retryHistory.values()) {
    assert.deepEqual(Object.keys(saved).sort(), ['failures', 'retryAt']);
  }
  queue.clear();
  assert.equal(queue.retryHistory.size, 0);
});

test('a brief load gap retains partial waveform data and completed empty reads for the same song', async t => {
  const wave = {style: 'blue', points: [[1, 2]]};
  const {queue, sync, calls, advance} = setup(t, (opts, attempt) => {
    if (attempt === 1) throw Object.assign(new Error('Cue timeout'), {
      partialData: {waveform: wave, waveforms: [wave]}, completedReads: ['metadata', 'beatGrid']
    });
    return {cues: {cues: []}};
  });
  const song = demand(11);
  sync([song]);
  await advance(1200);
  queue.remember(1, song[0]);
  sync([]);
  await advance(200);
  sync([song]);
  await advance(9800);
  const retry = calls[1];
  assert.deepEqual([retry.metadata, retry.waveform, retry.beatGrid, retry.cues], [false, false, false, true]);
  assert.equal(queue.tracks.get(song[0]).data.waveform, wave);
});

test('empty steps are skipped across automatic retries but a manual refresh can probe them again', async t => {
  const {sync, calls, advance} = setup(t, (opts, attempt) => {
    if (attempt <= 3) throw Object.assign(new Error('Cue failed'), {
      completedReads: attempt === 1 ? ['metadata', 'waveform', 'beatGrid'] : []
    });
    return {};
  });
  sync([demand(11)]);
  await advance(1200, 10000, 20000, 30000);
  assert.equal(sync([demand(11)], true), 1);
  await advance(1);
  const all = [true, true, true, true];
  const cueOnly = [false, false, false, true];
  assert.deepEqual(calls.map(c => [c.metadata, c.waveform, c.beatGrid, c.cues]), [all, cueOnly, cueOnly, all]);
});

test('a failed refresh with a prior result still retries its missing step after a loading gap', async t => {
  const {queue, sync, calls, advance} = setup(t, (opts, attempt) => {
    if (attempt === 2) throw Object.assign(new Error('Cue timeout'), {
      completedReads: ['metadata', 'waveform', 'beatGrid']
    });
    return {cues: {cues: []}};
  });
  const song = demand(11);
  sync([song]);
  await advance(1200);
  sync([song], true);
  await advance(2000);
  queue.remember(1, song[0]);
  sync([]);
  await advance(200);
  sync([song]);
  await advance(9800);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].waveform, false);
  assert.equal(calls[2].cues, true);
});

test('changing waveform mode or cancelling does not carry empty response markers into the new read', async t => {
  let reject;
  const failure = Object.assign(new Error('Cue failed'), {completedReads: ['metadata', 'waveform', 'beatGrid']});
  const {sync, calls, advance} = setup(t, (opts, attempt) => {
    if (attempt === 1) throw failure;
    if (attempt === 2) return new Promise((_, fail) => { reject = fail; });
    return {};
  });
  const song = demand(11);
  sync([song]);
  await advance(1200);
  sync([song], false, 'rgb');
  await advance(10000);
  song[1].blocked = true;
  sync([song], false, 'rgb');
  assert.equal(calls[1].signal.aborted, true);
  reject(failure);
  await Promise.resolve();
  song[1].blocked = false;
  sync([song], false, 'rgb');
  await advance(2000);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(c => c.metadata && c.waveform && c.beatGrid && c.cues));
});
