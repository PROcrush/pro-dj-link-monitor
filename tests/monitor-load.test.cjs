const test = require('node:test');
const assert = require('node:assert/strict');
const {ProLinkMonitor} = require('../src/prolink/monitor.cjs');
const {makeAnnouncePacket} = require('../src/prolink/virtualCdj.cjs');
const {PROLINK_HEADER} = require('../src/prolink/parser.cjs');

const full = {
  monitorMode: 'full', interfaceId: 'en5', interfaceAddress: '192.0.2.70',
  interfaceNetmask: '255.255.255.0', interfaceMac: 'aa:bb:cc:dd:ee:ff'
};

function result(options) {
  const style = options.waveformMode === 'auto' ? 'three-band' : options.waveformMode;
  return {
    metadata: options.metadata ? {title: 'T' + options.trackId, artist: 'Artist', key: 'Am'} : null,
    waveforms: [{kind: 'big', style, pointCount: 1, totalTimeMs: 4000, points: [[3, 5, 7]]}],
    beatGrid: options.beatGrid ? {beatCount: 2, beats: [[0, 1, 120], [500, 2, 120]]} : null,
    cues: options.cues ? {cueCount: 1, cues: [{label: 'A', positionMs: 500}]} : null
  };
}

// All sockets and bridge outputs are replaced before starting the monitor.
async function setup(t, {options = full, read = result} = {}) {
  t.mock.timers.enable({apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now()});
  const calls = [];
  const sent = [];
  const monitor = new ProLinkMonitor({readTrack: async opts => {
    calls.push({...opts, at: Date.now()});
    return read(opts);
  }});
  monitor.bindPort = async port => monitor.sockets.set(port, {
    setBroadcast() {}, close(done) { done(); },
    send(packet, port, host, done) { sent.push({port, host}); done?.(null); }
  });
  monitor.bridge.start = async () => {};
  monitor.bridge.stop = async () => {};
  await monitor.start(options);
  t.after(() => monitor.stop());
  function announce(id, name = 'CDJ-3000', ip = '192.0.2.' + id) {
    const bytes = makeAnnouncePacket({id, name, type: 1, ip, mac: '00:11:22:33:44:55'});
    monitor.handleMessage(50000, bytes, {address: ip, port: 50000});
  }
  // Ordinary queue tests use a parked, cued player. Exercise real playback separately.
  function status(id, trackId, source = 2, emergency = false, playState = 6, slot = 3, packetNum = 0, flags = 0) {
    const bytes = Buffer.alloc(0xcc);
    PROLINK_HEADER.copy(bytes);
    bytes[0x0a] = 0x0a;
    bytes[0x21] = id;
    bytes[0x28] = source;
    bytes[0x29] = slot;
    bytes[0x2a] = 1;
    bytes.writeUInt32BE(trackId, 0x2c);
    bytes.writeUInt16BE(12800, 0x92);
    bytes[0x7b] = playState;
    bytes[0x89] = flags;
    bytes[0xba] = Number(emergency);
    bytes.writeUInt32BE(packetNum, 0xc8);
    monitor.handleMessage(50002, bytes, {address: '192.0.2.' + id, port: 50002});
  }
  async function advance(ms) {
    for (let n = ms; n > 0; n -= 50) {
      t.mock.timers.tick(Math.min(n, 50));
      await Promise.resolve();
      await Promise.resolve();
    }
  }
  return {monitor, calls, sent, announce, status, advance};
}

for (const options of [{}, {...full, monitorMode: 'passive', virtualCdjEnabled: true}, {...full, interfaceId: 'all'}]) {
  test('no CDJ writes or DB reads in ' + JSON.stringify(options), async (t) => {
    const {monitor, calls, sent, announce, status, advance} = await setup(t, {options});
    announce(2);
    status(1, 7);
    assert.equal(monitor.getVjState().decks[0].bpm, 128);
    assert.equal(monitor.getVjState().linkStatus.mode, 'passive');
    assert.equal(monitor.forceRefresh().refreshed, 0);
    assert.equal(monitor.buildBridgeOptions().forceRefresh().refreshed, 0);
    monitor.setWaveformMode('blue');
    await advance(7500);
    assert.equal(calls.length + sent.length, 0);
  });
}

test('four cued tracks on one USB serialize after handshake and stop polling on success', async (t) => {
  const {monitor, calls, sent, announce, status, advance} = await setup(t);
  announce(2);
  for (let i = 1; i <= 4; i++) status(i, i);
  await advance(6500);
  assert.equal(monitor.forceRefresh().refreshed, 0);
  assert.equal(calls.length, 0);
  await advance(100);
  assert.equal(monitor.getVjState().linkStatus.ready, true);
  assert.equal(sent.length, 13);
  for (let i = 0; i < 20; i++) {
    announce(2);
    for (let id = 1; id <= 4; id++) status(id, id);
    await advance(500);
  }
  assert.equal(calls.length, 4);
  for (const [i, call] of calls.entries()) {
    assert.equal(call.host, '192.0.2.2');
    assert.equal(call.localAddress, full.interfaceAddress);
    assert.equal(call.posingPlayer, 2);
    assert.ok(call.cues && call.beatGrid && call.metadata && call.waveform);
    if (i) assert.ok(call.at - calls[i - 1].at >= 2000);
  }
  for (const deck of monitor.getVjState().decks) {
    assert.equal(deck.title, 'T' + deck.id);
    assert.equal(deck.cues.cueCount, 1);
    assert.equal(deck.beatGrid.beatCount, 2);
    assert.equal(deck.waveform.style, 'three-band');
  }
  for (let n = 0; n < 20; n++) {
    for (let i = 1; i <= 4; i++) status(i, i);
    await advance(200);
  }
  assert.equal(calls.length, 4);
});

test('shared tracks update every deck including late arrivals and only fetch missing waveform styles', async t => {
  const {monitor, calls, announce, status, advance} = await setup(t);
  for (const id of [1, 2, 3]) announce(id, 'CDJ-2000NXS2');
  await advance(6600);
  status(2, 0, 0, false, 0, 0);
  status(1, 42);
  status(2, 42);
  await advance(1250);
  status(3, 42);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].posingPlayer, 4);
  for (const deck of monitor.getVjState().decks.slice(0, 3)) {
    assert.equal(deck.title, 'T42');
    assert.equal(deck.cues.cueCount, 1);
    assert.equal(deck.waveform.style, 'three-band');
  }
  monitor.setWaveformMode('blue');
  monitor.setWaveformMode('rgb');
  for (let i = 0; i < 5; i++) {
    for (let id = 1; id <= 3; id++) { announce(id, 'CDJ-2000NXS2'); status(id, 42); }
    await advance(500);
  }
  assert.equal(calls.length, 2);
  assert.equal(calls[1].waveformMode, 'rgb');
  assert.equal(calls[1].metadata || calls[1].beatGrid || calls[1].cues || calls[1].waveformFallback, false);
  monitor.setWaveformMode('auto');
  await advance(700);
  assert.equal(calls.length, 2);
  for (const deck of monitor.getVjState().decks.slice(0, 3)) {
    assert.equal(deck.waveforms.length, 2);
    assert.equal(deck.artist, 'Artist');
    assert.equal(deck.cues.cueCount, 1);
  }
  for (let id = 1; id <= 3; id++) status(id, 42);
  for (let i = 0; i < 20; i++) monitor.buildBridgeOptions().forceRefresh();
  await advance(1000);
  assert.equal(calls.length, 3);
});

test('failed discovery backs off by source even on track changes and pauses until manual recovery', async t => {
  let available = false;
  const {monitor, calls, announce, status, advance} = await setup(t, {read: opts => available ? result(opts) : null});
  announce(2);
  await advance(6600);
  status(2, 0, 0, false, 0, 0);
  status(1, 1);
  await advance(1250);
  for (let i = 0; i < 20; i++) {
    announce(2);
    status(1, 2);
    status(2, 3);
    monitor.forceRefresh();
    await advance(200);
  }
  assert.equal(calls.length, 1);
  for (let i = 0; i < 60; i++) {
    announce(2);
    status(1, 2);
    status(2, 3);
    await advance(1000);
  }
  assert.equal(calls.length, 3);
  assert.ok(calls[1].at - calls[0].at >= 10000);
  assert.ok(calls[2].at - calls[1].at >= 20000);
  assert.match(monitor.getVjState().linkStatus.message, /暂停/);
  available = true;
  monitor.forceRefresh();
  for (let i = 0; i < 6; i++) {
    status(1, 2);
    status(2, 3);
    await advance(500);
  }
  assert.equal(calls.length, 5);
  assert.equal(monitor.getVjState().decks[1].title, 'T3');
});

test('retunes, conflicting players and stop abort pending reads without stale updates', async t => {
  const pending = [];
  const {monitor, calls, sent, announce, status, advance} = await setup(t, {
    read: opts => new Promise(resolve => pending.push(() => resolve(result(opts))))
  });
  announce(2);
  await advance(6600);
  status(2, 0, 0, false, 0, 0);
  status(1, 1);
  status(2, 1);
  await advance(1250);
  status(1, 2);
  assert.equal(calls[0].signal.aborted, false);
  status(2, 2);
  assert.equal(calls[0].signal.aborted, true);
  pending.shift()();
  await advance(1000);
  status(1, 2);
  status(2, 2);
  announce(2);
  await advance(1100);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].trackId, 2);
  assert.equal(monitor.getVjState().decks[0].title, '');
  announce(7, 'beat-link');
  const count = sent.length;
  assert.equal(calls[1].signal.aborted, true);
  pending.shift()();
  await advance(5000);
  assert.equal(sent.length, count);
  assert.equal(monitor.getVjState().linkStatus.mode, 'passive');
  assert.equal(monitor.forceRefresh().refreshed, 0);
  assert.equal(monitor.getVjState().decks[0].title, '');
  await monitor.stop();
  await monitor.start(full);
  announce(2);
  await advance(6600);
  status(2, 0, 0, false, 0, 0);
  status(1, 3);
  await advance(1250);
  await monitor.stop();
  assert.equal(calls[2].signal.aborted, true);
  pending.shift()();
  await advance(2000);
  assert.equal(monitor.getVjState().decks[0].title, '');
});

test('wrong subnet, missing source and emergency mode prevent database traffic', async t => {
  const {monitor, calls, sent, announce, status, advance} = await setup(t);
  announce(1, 'CDJ-3000', '192.0.3.1');
  await advance(3500);
  assert.equal(sent.length, 0);
  announce(1);
  await advance(6600);
  status(1, 1, 2);
  await advance(600);
  status(1, 1, 2, true);
  announce(2);
  await advance(600);
  assert.equal(calls.length, 0);
  const before = sent.length;
  status(1, 1, 2);
  status(3, 3, 2);
  await advance(3500);
  assert.equal(calls.length, 0);
  assert.equal(sent.length, before);
  assert.equal(monitor.getLinkStatus().mode, 'passive');
  assert.match(monitor.getLinkStatus().message, /紧急/);
});

test('a broken track keeps its partial data and gives the next USB track a turn after backoff', async t => {
  const {monitor, calls, announce, status, advance} = await setup(t, {
    read: opts => {
      if (opts.trackId !== 1) return result(opts);
      const err = new Error('Session interrupted');
      err.partialData = {metadata: {title: 'Already read'}};
      throw err;
    }
  });
  announce(2);
  await advance(6600);
  announce(2);
  status(2, 0, 0, false, 0, 0);
  status(1, 1);
  status(2, 2);
  await advance(1250);
  assert.equal(monitor.getVjState().decks[0].title, 'Already read');
  assert.equal(monitor.getVjState().decks[0].db.state, 'failed');
  for (let i = 0; i < 11; i++) {
    announce(2);
    status(1, 1);
    status(2, 2);
    await advance(1000);
  }
  assert.deepEqual(calls.map(r => r.trackId), [1, 2]);
  assert.equal(monitor.getVjState().decks[1].title, 'T2');
});

test('a sleeping or stale player is checked again before a retry leaves the queue', async t => {
  const {monitor, calls, announce, status, advance} = await setup(t, {read: () => null});
  announce(2);
  await advance(6600);
  announce(2);
  status(2, 0, 0, false, 0, 0);
  status(1, 50);
  await advance(1250);
  monitor.stopTimingWatchdog();
  await advance(9900);
  assert.equal(calls.length, 1);
});

test('a manual style returning to auto, or formats already tried, require no extra session', async t => {
  const {monitor, calls, announce, status, advance} = await setup(t, {
    options: {...full, waveformMode: 'rgb'},
    read: opts => opts.trackId === 1 ? result(opts) : {...result(opts), waveforms: []}
  });
  announce(2);
  await advance(6600);
  status(2, 1);
  await advance(400);
  monitor.setWaveformMode('auto');
  await advance(550);
  assert.equal(calls.length, 1);
  status(2, 2);
  await advance(400);
  monitor.setWaveformMode('blue');
  await advance(600);
  assert.equal(calls.length, 2);
  assert.equal(monitor.getVjState().decks[1].title, 'T2');
});

test('a hung source does not block another IP or allow overlap on the same IP', async t => {
  const {calls, announce, status, advance} = await setup(t, {
    read: opts => opts.targetPlayer === 2 ? new Promise(() => {}) : result(opts)
  });
  announce(2);
  announce(3);
  await advance(6600);
  status(2, 0, 0, false, 0, 0);
  status(1, 10, 2);
  status(2, 11, 2);
  status(3, 12, 3);
  await advance(1500);
  assert.deepEqual(calls.map(call => call.targetPlayer), [3, 2]);
});

test('manual passive switch aborts a hung read while keeping listeners, diagnostics and outputs alive', async t => {
  const {monitor, sent, calls, announce, status, advance} = await setup(t, {read: () => new Promise(() => {})});
  announce(2);
  await advance(6600);
  status(2, 124);
  status(1, 123);
  await advance(1250);
  const before = monitor.getVjState().linkHealth;
  assert.deepEqual([before.active, before.queued, before.received, before.reads], [1, 1, 3, 1]);
  let finish;
  monitor.bridge.reconfigure = () => new Promise(resolve => { finish = resolve; });
  const reconfig = monitor.reconfigureOutputs({webConsolePort: 7002});
  await advance(50);
  const snapshot = monitor.goPassive();
  finish();
  await reconfig;
  assert.equal(monitor.options.monitorMode, 'passive');
  assert.equal(monitor.options.webConsolePort, 7002);
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(snapshot.running, true);
  assert.equal(snapshot.linkStatus.mode, 'passive');
  assert.equal(snapshot.linkHealth.active + snapshot.linkHealth.queued, 0);
  const packets = sent.length;
  status(1, 125);
  announce(2);
  monitor.forceRefresh();
  await advance(8000);
  assert.equal(sent.length, packets);
  assert.equal(calls.length, 1);
  assert.equal(monitor.getState().linkHealth.received, 5);
  assert.equal(monitor.getVjState().decks[0].bpm, 128);
  await monitor.stop();
  assert.equal(monitor.getVjState().linkHealth.devices[0].online, false);
  await monitor.start({});
  assert.equal(monitor.getState().linkHealth.reads, 0);
});

test('status without an announcement still reserves an ID and forces retreat on a late collision', async t => {
  const {monitor, announce, status, advance, calls, sent} = await setup(t);
  announce(2, 'CDJ-2000NXS2');
  status(1, 4);
  await advance(6600);
  assert.equal(monitor.virtualCdj.deviceId, 3);
  status(3, 1);
  await advance(3000);
  assert.equal(sent.length, 13);
  assert.equal(calls.length, 0);
  assert.equal(monitor.getVjState().linkStatus.mode, 'passive');
  assert.match(monitor.getVjState().linkHealth.events[0].message, /冲突/);
});

test('reserves the referenced USB player even if only the playing deck sent an announcement', async t => {
  const {monitor, announce, status, advance, sent, calls} = await setup(t);
  announce(1, 'CDJ-2000NXS2');
  status(1, 42, 2);
  await advance(6800);
  assert.equal(monitor.virtualCdj.deviceId, 3);
  assert.equal(monitor.getLinkStatus().ready, true);
  assert.equal(calls.length, 0);
  status(1, 43, 3);
  await advance(4000);
  assert.equal(sent.length, 13);
  assert.equal(monitor.getLinkStatus().mode, 'passive');
  assert.match(monitor.getLinkStatus().message, /3 冲突/);
});

test('counts status-only decks once without assuming a legacy model when announcements are missed', async t => {
  const {monitor, announce, status, advance, sent, calls} = await setup(t);
  announce(2);
  for (let id = 1; id <= 5; id++) status(id, id, 2);
  await advance(6600);
  assert.equal(monitor.getLinkStatus().mode, 'full');
  assert.equal(monitor.virtualCdj.deviceId, 7);
  status(6, 6, 2);
  await advance(4000);
  assert.equal(monitor.getLinkStatus().mode, 'passive');
  assert.match(monitor.getLinkStatus().message, /超过 5/);
  assert.equal(sent.length, 13);
  assert.equal(calls.length, 0);
});

test('a full legacy network withdraws before the first broadcast even with missing announcements', async t => {
  const {monitor, announce, status, advance, sent, calls} = await setup(t);
  announce(1, 'CDJ-2000NXS2');
  for (let id = 1; id <= 3; id++) status(id, id, 4);
  await advance(7000);
  assert.equal(monitor.getLinkStatus().mode, 'passive');
  assert.match(monitor.getLinkStatus().message, /超过 3/);
  assert.equal(sent.length + calls.length, 0);
});

test('avoids local software claims, ignores our own broadcasts, and yields if another local app joins', async t => {
  const {monitor, announce, advance, sent} = await setup(t);
  const socket = monitor.sockets.get(50000);
  const send = socket.send;
  socket.send = (bytes, port, host, done) => {
    monitor.handleMessage(port, bytes, {address: full.interfaceAddress, port});
    send(bytes, port, host, done);
  };
  announce(2, 'beat-link', full.interfaceAddress);
  await advance(7000);
  assert.equal(sent.length, 0);
  assert.equal(monitor.devices.size, 0);
  announce(1, 'CDJ-2000NXS2');
  await advance(8100);
  assert.equal(monitor.virtualCdj.deviceId, 3);
  assert.equal(monitor.virtualCdj.ready, true);
  assert.equal(sent.length, 14);
  assert.equal(monitor.devices.size, 1);
  announce(3, 'beat-link', full.interfaceAddress);
  await advance(4000);
  assert.equal(sent.length, 14);
  assert.equal(monitor.getLinkStatus().mode, 'passive');
  assert.match(monitor.getLinkStatus().message, /3 冲突/);
});

test('a Cue timeout preserves loaded data for late arrivals and only retries the missing step', async t => {
  const {monitor, calls, announce, status, advance} = await setup(t, {
    read(opts) {
      if (opts.metadata) {
        const {metadata, beatGrid, waveforms} = result(opts);
        throw Object.assign(new Error('Cue timeout'), {partialData: {metadata, beatGrid, waveform: waveforms[0], waveforms}});
      }
      return {cues: result(opts).cues, waveforms: []};
    }
  });
  announce(2);
  await advance(6600);
  status(2, 0, 0, false, 0, 0);
  status(1, 4);
  await advance(1250);
  status(2, 4);
  const partial = monitor.getVjState();
  assert.equal(partial.linkHealth.failures, 1);
  assert.equal(partial.decks[1].title, 'T4');
  assert.equal(partial.decks[1].waveform.style, 'three-band');
  assert.equal(partial.decks[1].db.state, 'failed');
  for (let i = 0; i < 10; i++) {
    announce(2);
    status(1, 4);
    status(2, 4);
    await advance(1000);
  }
  assert.equal(calls.length, 2);
  const retry = calls[1];
  assert.deepEqual([retry.metadata, retry.waveform, retry.beatGrid, retry.cues], [false, false, false, true]);
  for (const deck of monitor.getVjState().decks.slice(0, 2)) {
    assert.equal(deck.title, 'T4');
    assert.equal(deck.beatGrid.beatCount, 2);
    assert.equal(deck.waveform.style, 'three-band');
    assert.equal(deck.cues.cueCount, 1);
    assert.equal(deck.db.state, 'ready');
  }
});

// Accelerated soak test. Four decks each get a different song from player 2
// every 30 seconds, with five unchanged status broadcasts per second in between.
for (const scenario of ['passive', 'full', 'playing', 'unavailable']) {
  test('30 simulated minutes on shared USB / ' + scenario, async t => {
    let active = 0;
    let peak = 0;
    const {monitor, calls, sent, announce, status, advance} = await setup(t, {
      options: scenario === 'passive' ? {...full, monitorMode: 'passive'} : full,
      read: async options => {
        active++;
        peak = Math.max(active, peak);
        await new Promise(resolve => setTimeout(resolve, 250));
        active--;
        return scenario === 'unavailable' ? null : result(options);
      }
    });
    for (let step = 0; step < 1800 * 5; step++) {
      for (let id = 1; id <= 4; id++) {
        if (step % 7 === 0) announce(id);
        status(id, 4 * Math.floor(step / 150) + id, 2, false, ['playing', 'passive'].includes(scenario) ? 3 : 6);
      }
      await advance(200);
    }
    const health = monitor.getVjState().linkHealth;
    assert.equal(health.received, 41144);
    assert.ok(health.events.length <= 24);
    assert.equal(peak, ['playing', 'passive'].includes(scenario) ? 0 : 1);
    assert.equal(calls.length, {passive: 0, playing: 0, full: 240, unavailable: 3}[scenario]);
    assert.equal(health.active, 0);
    if (scenario === 'passive') assert.equal(sent.length, 0);
    if (scenario === 'full') assert.equal(health.successes, 240);
    if (scenario === 'unavailable') assert.equal(health.paused, true);
  });
}

test('30 simulated minutes with five decks sharing one USB, packet loss, refreshes and late departures', async t => {
  const {monitor, calls, sent, announce, status, advance} = await setup(t);
  for (let i = 0; i < 9000; i++) {
    const playing = 1 + Math.floor(i / 40) % 5;
    const counter = (0xffffff00 + i) >>> 0;
    for (let deck = 1; deck <= 5; deck++) {
      if (i % 7 === 0) announce(deck);
      if (i % 100 < 10 && deck === 4) continue;
      const active = deck === playing;
      const onAir = active && i % 40 >= 20;
      status(deck, Math.floor(i / 40) * 5 + deck, 2, false, active && !onAir ? 3 : 6,
        3, deck % 2 ? 0 : counter, onAir ? 8 : 0);
      if (i % 37 === 0 && deck !== 2) status(deck, 0, 0, false, 0, 0, deck % 2 ? 0 : (counter - 1) >>> 0);
    }
    if (i % 20 === 0) {
      monitor.setWaveformMode(i % 40 === 0 ? 'blue' : 'rgb');
      assert.equal(monitor.buildBridgeOptions().forceRefresh().refreshed, 0);
    }
    await advance(200);
  }
  assert.equal(monitor.getLinkStatus().mode, 'full');
  assert.equal(monitor.getLinkStatus().ready, true);
  assert.equal(calls.length, 0);
  for (let i = 0; i < 75; i++) {
    for (let deck = 1; deck <= 5; deck++) {
      if (i % 7 === 0) announce(deck);
      status(deck, deck, 2, false, 6, 3, deck % 2 ? 0 : 9000 + i);
    }
    await advance(200);
  }
  assert.equal(calls.length, 5);
  for (let i = 1; i < calls.length; i++) assert.ok(calls[i].at - calls[i - 1].at >= 2000);
  const packets = sent.length;
  announce(6);
  await advance(3000);
  assert.equal(monitor.getLinkStatus().mode, 'passive');
  assert.equal(sent.length, packets);
});

test('a borrower playing from a different confirmed drive releases only its former source', async t => {
  const {monitor, calls, announce, status, advance} = await setup(t);
  announce(2);
  announce(3);
  await advance(6600);
  status(2, 22);
  status(1, 11, 2, false, 3);
  for (let i = 0; i < 15; i++) {
    announce(2);
    announce(3);
    status(2, 22);
    status(3, 33, 3);
    status(1, 44, 3, false, 3);
    monitor.upsertBeat({deviceId: 1, packetType: 0x0b, positionMs: i * 400},
      {timestamp: new Date().toISOString(), source: '192.0.2.1'});
    await advance(400);
  }
  assert.deepEqual(calls.map(call => call.targetPlayer), [2]);
  assert.deepEqual(monitor.getLinkStatus().protectedSources, [3]);
});

test('shared USB playback blocks the entire host including the owner, refresh and style changes', async t => {
  const {monitor, calls, announce, status, advance} = await setup(t);
  announce(2);
  announce(3);
  await advance(6600);
  for (let i = 0; i < 24; i++) {
    announce(2);
    announce(3);
    status(1, 111, 2, false, 3);
    status(2, 200 + i, 2, false, 6);
    status(4, i % 2 ? 0 : 444, 2, false, 2);
    monitor.forceRefresh();
    monitor.setWaveformMode(i % 2 ? 'blue' : 'rgb');
    await advance(500);
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(monitor.getLinkStatus().protectedSources, [2]);
  assert.match(monitor.getLinkStatus().message, /共享/);
  status(3, 333, 3);
  await advance(2000);
  assert.deepEqual(calls.map(c => c.targetPlayer), [3]);
});

test('SD playback interrupts same-source work and discards late completion until sustained idle', async t => {
  let finish;
  const {monitor, calls, announce, status, advance} = await setup(t, {
    read: opts => calls.length === 1 ? new Promise(resolve => { finish = () => resolve(result(opts)); }) : result(opts)
  });
  announce(2);
  await advance(6600);
  announce(2);
  status(2, 10, 2, false, 6, 2);
  await advance(500);
  assert.equal(calls.length, 1);
  status(1, 11, 2, false, 4, 2);
  assert.equal(calls[0].signal.aborted, true);
  finish();
  await advance(4000);
  assert.equal(monitor.getVjState().decks[1].title, '');
  assert.equal(monitor.forceRefresh().refreshed, 0);
  for (let i = 0; i < 20; i++) {
    announce(2);
    status(1, 11, 2, false, i === 4 ? 3 : 6, 2);
    status(2, 10, 2, false, 6, 2);
    await advance(500);
    if (i <= 10) assert.equal(calls.length, 1);
  }
  assert.equal(calls.length, 3);
  assert.ok(calls[2].at - calls[1].at >= 2000);
  const ready = monitor.getVjState().decks;
  assert.equal(ready[0].title, 'T11');
  assert.equal(ready[1].title, 'T10');
  status(1, 11, 2, false, 3, 2);
  status(2, 10, 2, false, 3, 2);
  monitor.setWaveformMode('blue');
  monitor.forceRefresh();
  await advance(3000);
  assert.equal(calls.length, 3);
  assert.equal(monitor.getVjState().decks[1].waveform.style, 'three-band');
  assert.equal(monitor.getVjState().linkHealth.active, 0);
});

test('moving precise positions veto parked reports before dispatch and cancel a shared read in progress', async t => {
  const {monitor, calls, announce, status, advance} = await setup(t, {
    read: opts => new Promise(resolve => opts.signal.addEventListener('abort', () => resolve(result(opts))))
  });
  function position(deck, ms) {
    const bytes = Buffer.alloc(0x3c);
    PROLINK_HEADER.copy(bytes);
    bytes[0x0a] = 0x0b;
    bytes[0x21] = deck;
    bytes.writeUInt32BE(300, 0x24);
    bytes.writeUInt32BE(ms, 0x28);
    monitor.handleMessage(50001, bytes, {address: '192.0.2.' + deck, port: 50001});
  }
  announce(2);
  await advance(6600);
  status(2, 22);
  status(1, 11);
  for (let i = 0; i < 20; i++) {
    status(2, 22);
    position(1, 1000 + i * 100);
    if (i === 8) monitor.forceRefresh();
    await advance(100);
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(monitor.getLinkStatus().protectedSources, [2]);
  for (let i = 0; i < 7; i++) {
    announce(2);
    status(1, 11);
    status(2, 22);
    position(1, 2900);
    await advance(500);
    if (i < 6) assert.equal(calls.length, 0);
  }
  assert.equal(calls.length, 1);
  position(2, 1000);
  position(2, 1100);
  assert.equal(calls[0].signal.aborted, true);
  assert.deepEqual(monitor.getLinkStatus().protectedSources, [2]);
  assert.equal(monitor.linkDiagnostics().traffic.cancelledReads, 1);
  assert.equal(monitor.linkDiagnostics().failures, 0);
});

test('same-IP aliases share the hold and cannot be refreshed independently', async t => {
  const {monitor, calls, announce, status, advance} = await setup(t);
  announce(2);
  announce(3, 'CDJ-3000', '192.0.2.2');
  await advance(6600);
  status(1, 111, 2, false, 3);
  status(3, 333, 3);
  assert.deepEqual(monitor.getLinkStatus().protectedSources, [2, 3]);
  assert.equal(monitor.getLinkStatus().refreshAllowed, false);
  assert.equal(monitor.forceRefresh().refreshed, 0);
  await advance(2500);
  assert.equal(calls.length, 0);
  assert.equal(monitor.getVjState().decks[2].readDeferred, true);
});

test('brief loading gaps hide the previous song and restore only an exact cached match during playback', async t => {
  const {monitor, calls, announce, status, advance} = await setup(t);
  announce(2);
  await advance(6600);
  status(2, 0, 0, false, 0, 0);
  status(1, 31);
  await advance(1250);
  status(1, 31, 2, false, 3);
  const deck = () => monitor.getVjState().decks[0];
  assert.equal(deck().title, 'T31');
  for (let i = 0; i < 10; i++) {
    announce(2);
    status(1, 0, 2, false, 2);
    assert.equal(deck().waveform, null);
    await advance(200);
    status(1, 31, 2, false, 3);
    await advance(800);
    assert.equal(deck().waveform.style, 'three-band');
    assert.equal(deck().title, 'T31');
  }
  status(1, 0, 2, false, 2);
  status(1, 32, 2, false, 3);
  assert.equal(deck().waveform, null);
  assert.equal(deck().title, '');
  assert.equal(calls.length, 1);
});

test('separate player status gaps cannot combine to release a hold', async t => {
  const {monitor, calls, announce, status, advance} = await setup(t);
  announce(2);
  await advance(6600);
  status(1, 41, 2, false, 3);
  status(2, 42);
  for (let i = 0; i < 16; i++) {
    announce(2);
    const id = i % 2 + 1;
    status(id, 40 + id);
    await advance(1000);
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(monitor.getLinkStatus().protectedSources, [2]);
});

test('adding a borrower extends local timers to shared settle and cooldown deadlines', async t => {
  const {monitor, calls, announce, status, advance} = await setup(t);
  announce(2);
  await advance(6600);
  status(2, 12);
  await advance(300);
  status(1, 12);
  await advance(1150);
  assert.equal(calls.length, 0);
  status(2, 12);
  status(1, 12);
  await advance(100);
  assert.equal(calls.length, 1);
  announce(2);
  status(1, 0, 0, false, 0, 0);
  await advance(400);
  status(1, 12);
  monitor.forceRefresh();
  await advance(600);
  status(2, 12);
  status(1, 12);
  await advance(600);
  assert.equal(calls.length, 1);
  status(2, 12);
  status(1, 12);
  await advance(500);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].at - calls[0].at >= 2000);
});

test('successful songs on the same USB cannot reset another track’s failure limit', async t => {
  const {monitor, calls, announce, status, advance} = await setup(t, {read: opts => opts.trackId === 1 ? null : result(opts)});
  announce(2);
  await advance(6600);
  status(2, 0, 0, false, 0, 0);
  for (let i = 0; i < 100; i++) {
    announce(2);
    status(1, 1);
    status(2, 10 + Math.floor(i / 8));
    await advance(1000);
  }
  assert.equal(calls.filter(call => call.trackId === 1).length, 3);
  assert.ok(calls.filter(call => call.trackId !== 1).length > 3);
  assert.equal(monitor.getVjState().linkHealth.paused, true);
});

test('missing USB owner status is not idle, even with fresh announcements and increasing positions', async t => {
  const {monitor, calls, announce, status, advance} = await setup(t);
  announce(2);
  await advance(6600);
  status(1, 31, 2, false, 3);
  for (let i = 0; i < 16; i++) {
    announce(2);
    status(1, 31);
    monitor.upsertBeat({deviceId: 2, packetType: 0x0b, positionMs: 30000 + 500 * i}, {
      timestamp: new Date().toISOString(), source: '192.0.2.2'
    });
    if (i === 10) monitor.forceRefresh();
    await advance(500);
  }
  assert.equal(calls.length, 0);
  assert.equal(monitor.getLinkStatus().refreshAllowed, false);
  for (let i = 0; i < 8; i++) {
    announce(2);
    status(1, 31);
    status(2, 0, 0, false, 0, 0);
    await advance(500);
    if (i < 6) assert.equal(calls.length, 0);
  }
  assert.equal(calls.length, 1);
  assert.equal(monitor.getVjState().decks[0].title, 'T31');
});

for (const counters of [[101, 100], [0, 0]]) {
  test('one late empty status cannot release another deck’s USB hold / ' + counters, async t => {
    const {monitor, calls, announce, status, advance} = await setup(t);
    announce(2);
    await advance(6600);
    status(2, 41, 2, false, 3);
    status(1, 31, 2, false, 3, 3, counters[0]);
    await advance(50);
    status(1, 0, 0, false, 0, 0, counters[1]);
    for (let i = 0; i < 12; i++) {
      announce(2);
      status(2, 41, 2, false, 3);
      if (i === 8) monitor.forceRefresh();
      await advance(500);
    }
    assert.equal(calls.length, 0);
    if (counters[0]) assert.equal(monitor.statuses.get(1).trackId, 31);
    // Constant zero counters are legitimate. Repeated fresh departure reports
    // eventually release the old source without having to restart monitoring.
    for (let i = 0; i < 11; i++) {
      announce(2);
      status(1, 0, 0, false, 0, 0, counters[0] ? 102 + i : 0);
      status(2, 41, 2, false, 6);
      await advance(500);
    }
    assert.equal(calls.length, 1);
  });
}

test('one unnumbered departure from Cue cannot expose an active USB owner, even after a previous hold cleared', async t => {
  const {monitor, calls, announce, status, advance} = await setup(t);
  announce(2);
  await advance(6600);
  for (let i = 0; i < 20; i++) {
    announce(2);
    status(2, 200);
    status(1, 100, 2, false, i === 0 ? 3 : 6);
    await advance(500);
  }
  assert.equal(calls.length, 2);
  status(1, 0, 0, false, 0, 0);
  for (let i = 0; i < 12; i++) {
    announce(2);
    status(2, 201, 2, false, 3);
    if (i === 4) monitor.buildBridgeOptions().forceRefresh();
    await advance(500);
  }
  assert.deepEqual(calls.slice(2).map(c => c.trackId), []);
  assert.deepEqual(monitor.getLinkStatus().protectedSources, [2]);
  // Departure reports alone cannot release a busy owner.
  for (let i = 0; i < 16; i++) {
    announce(2);
    status(1, 0, 0, false, 0, 0);
    status(2, 201, 2, false, i < 8 ? 3 : 6);
    await advance(500);
    if (i < 14) assert.equal(calls.length, 2);
  }
  assert.deepEqual(calls.slice(2).map(c => c.trackId), [201]);
});

test('replacing a USB invalidates same-number tracks and pending reads only on that slot', async t => {
  let disk = 'A';
  let finish;
  const {monitor, calls, announce, status, advance} = await setup(t, {read: opts => {
    const data = result(opts);
    data.metadata.title = disk + opts.trackId;
    if (disk === 'B') return new Promise(resolve => { finish = () => resolve(data); });
    return data;
  }});
  function media(freeBytes) {
    monitor.upsertMedia({deviceId: 2, slot: 3, name: 'USB', createdDate: disk, totalBytes: '512', freeBytes},
      {timestamp: new Date().toISOString(), source: '192.0.2.2'});
  }
  announce(2);
  announce(3);
  await advance(6600);
  announce(2);
  announce(3);
  media('42');
  status(2, 8);
  status(3, 8, 3);
  await advance(1000);
  media('41');
  status(2, 8);
  await advance(500);
  assert.equal(calls.length, 2);
  assert.equal(monitor.getVjState().decks[1].title, 'A8');
  disk = 'B';
  media('42');
  await advance(1000);
  assert.equal(calls.length, 2, 'wait for a post-swap status before requesting track data');
  const decks = monitor.getVjState().decks;
  assert.notEqual(decks[1].title, 'A8');
  assert.ok(!decks[1].beatGrid && !decks[1].cues && !decks[1].waveform);
  assert.equal(decks[2].title, 'A8');
  status(2, 8);
  await advance(500);
  assert.equal(calls.length, 3);
  disk = 'C';
  media('42');
  assert.equal(calls[2].signal.aborted, true);
  finish();
  status(2, 8);
  await advance(1000);
  assert.equal(calls.length, 4);
  assert.equal(monitor.getVjState().decks[1].title, 'C8');
});

test('an incomplete LINK load protects the identified owner before the slot or track is known', async t => {
  const {monitor, calls, announce, status, advance} = await setup(t);
  announce(2);
  await advance(6600);
  for (let i = 0; i < 12; i++) {
    announce(2);
    status(2, 55);
    status(1, 0, 2, false, 2, 0);
    monitor.forceRefresh();
    await advance(300);
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(monitor.getLinkStatus().protectedSources, [2]);
});

test('a reset packet counter cannot hide playback just before a shared read', async t => {
  const {monitor, calls, announce, status, advance} = await setup(t);
  announce(2);
  await advance(6600);
  status(2, 22, 2, false, 6, 3, 200);
  status(1, 11, 2, false, 6, 3, 200);
  await advance(1100);
  status(1, 99, 2, false, 3, 3, 0);
  assert.equal(monitor.statuses.get(1).trackId, 11, 'do not overwrite a newer displayed track');
  await advance(200);
  assert.equal(calls.length, 0);
  assert.deepEqual(monitor.getLinkStatus().protectedSources, [2]);
  for (let i = 0; i < 10; i++) {
    announce(2);
    status(2, 22);
    status(1, 99, 2, false, 3);
    await advance(400);
  }
  assert.equal(calls.length, 0);
});

test('a shared source requires sustained idle again after all parked status reports lapse', async t => {
  const {monitor, calls, announce, status, advance} = await setup(t);
  announce(2);
  await advance(6600);
  status(2, 1);
  status(1, 1);
  await advance(2200);
  assert.equal(calls.length, 1);
  for (let step = 0; step < 7; step++) {
    announce(2);
    status(2, 5);
    status(1, 5);
    monitor.forceRefresh();
    await advance(500);
    if (step < 6) assert.equal(calls.length, 1);
  }
  assert.equal(calls.length, 2);
});

test('the first report after an isolated borrower gap cannot immediately re-enable a waiting refresh', async t => {
  const {monitor, calls, announce, status, advance} = await setup(t);
  announce(2);
  await advance(6600);
  status(2, 20);
  status(1, 20);
  await advance(1400);
  status(2, 20);
  await advance(250);
  assert.equal(calls.length, 1);
  assert.deepEqual(monitor.getLinkStatus().protectedSources, [2]);
  status(1, 20);
  assert.equal(monitor.forceRefresh().refreshed, 0);
  assert.deepEqual(monitor.getLinkStatus().protectedSources, [2]);
  for (let i = 0; i < 6; i++) {
    await advance(500);
    announce(2);
    status(1, 20);
    status(2, 20);
  }
  assert.deepEqual(monitor.getLinkStatus().protectedSources, []);
  assert.equal(calls.length, 1);
});

test('a playing alias of a shared USB owner also blocks that database endpoint', async t => {
  const {monitor, calls, announce, status, advance} = await setup(t);
  announce(2);
  announce(3, 'CDJ-3000', '192.0.2.2');
  await advance(6600);
  for (let i = 0; i < 12; i++) {
    announce(2);
    announce(3, 'CDJ-3000', '192.0.2.2');
    status(2, 12);
    status(1, 11);
    status(3, 13, 3, false, 3);
    await advance(500);
  }
  assert.equal(calls.length, 0);
  assert.equal(monitor.forceRefresh().refreshed, 0);
});

test('USB 2 playback also holds reads from the shared source', async t => {
  const {calls, announce, status, advance} = await setup(t);
  announce(2);
  await advance(6600);
  status(2, 21);
  status(1, 31, 2, false, 3, 7);
  await advance(1500);
  assert.equal(calls.length, 0);
});

test('diagnostic export keeps traffic evidence across stop without leaking track or network details', async t => {
  const {monitor, calls, announce, status, advance, sent} = await setup(t, {
    read(opts) {
      opts.onCommand('metadata');
      opts.onCommand('waveform');
      opts.onCommand('invalid command');
      return result(opts);
    }
  });
  announce(2);
  await advance(6600);
  status(2, 513237);
  await advance(500);
  assert.equal(calls.length, 1);
  status(1, 513237, 2, false, 3);
  await advance(250);
  const live = monitor.linkDiagnostics();
  assert.equal(live.mode, 'full');
  assert.equal(live.traffic.startedMode, 'full');
  assert.deepEqual(live.traffic.sharedMedia, [{source: 2, borrowers: [1], pendingDepartures: []}]);
  assert.deepEqual(live.traffic.protectedSources, [2]);
  assert.equal(live.traffic.startupPackets + live.traffic.keepAlivePackets, sent.length);
  assert.equal(live.traffic.dbCommands, 2);
  assert.equal(live.traffic.recentCommands.at(-1).source, 2);
  assert.equal(live.traffic.recentCommands.at(-1).kind, 'waveform');
  assert.doesNotMatch(JSON.stringify(live), /192\.0\.2|513237|00:11:22|invalid command/);
  assert.equal(monitor.getVjState().linkHealth.traffic, undefined);
  await monitor.stop();
  await advance(30_000);
  assert.equal(monitor.linkDiagnostics().mode, 'full');
  assert.deepEqual(monitor.linkDiagnostics().traffic.sharedMedia, live.traffic.sharedMedia);
  assert.equal(monitor.linkDiagnostics().traffic.dbCommands, 2);
  assert.equal(monitor.linkDiagnostics().traffic.startupPackets, 12);
  await monitor.start({});
  const clean = monitor.linkDiagnostics().traffic;
  assert.equal(clean.startedMode, 'passive');
  assert.deepEqual(clean.sharedMedia, []);
  assert.equal(clean.startupPackets + clean.keepAlivePackets + clean.dbCommands, 0);
  assert.deepEqual(clean.recentCommands, []);
});

test('export after stop does not misreport a previously idle USB as protected due to time passing', async t => {
  const {monitor, announce, status, advance} = await setup(t);
  announce(2);
  await advance(6600);
  status(2, 33);
  status(1, 33);
  assert.deepEqual(monitor.linkDiagnostics().traffic.protectedSources, []);
  await monitor.stop();
  await advance(5000);
  assert.deepEqual(monitor.linkDiagnostics().traffic.protectedSources, []);
});
