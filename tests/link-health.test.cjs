const test = require('node:test');
const assert = require('node:assert/strict');
const {parsePacket, PROLINK_HEADER} = require('../src/prolink/parser.cjs');
const {TrackQueue} = require('../src/prolink/trackQueue.cjs');
const {LinkHealth} = require('../src/prolink/linkHealth.cjs');

function setup(t) {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 1_800_000_000_000});
  const health = new LinkHealth();
  const requests = [];
  const queue = new TrackQueue(
    ({signal}) => new Promise((resolve, reject) => requests.push({signal, resolve, reject})),
    (track, state, decks, error) => health.observeRead(track, state, error),
    () => true
  );
  const monitor = {running: true, devices: new Map(), trackQueue: queue};
  t.after(() => queue.clear());
  return {health, requests, monitor, queue, snapshot: () => health.snapshot(monitor)};
}

function demand(key, decks = [1]) {
  return [key, {host: '192.0.2.1', decks, options: {targetPlayer: 2}}];
}

test('counts valid PRO DJ LINK packets in a rolling second and resets all counters', (t) => {
  const {health, snapshot} = setup(t);
  const packet = parsePacket(Buffer.concat([PROLINK_HEADER, Buffer.from([0x28])]), {localPort: 50001});
  health.observePacket(parsePacket(Buffer.alloc(8)));
  health.observePacket(packet);
  health.observePacket(packet);
  t.mock.timers.tick(700);
  health.observePacket(packet);
  assert.equal(snapshot().received, 3);
  assert.equal(snapshot().packetsPerSecond, 3);
  t.mock.timers.tick(300);
  assert.equal(snapshot().packetsPerSecond, 1);
  t.mock.timers.tick(1000);
  assert.equal(snapshot().packetsPerSecond, 0);
  assert.equal(snapshot().received, 3);
  health.event('info', '开始监听');
  health.reset();
  assert.deepEqual(snapshot(), {
    devices: [], packetsPerSecond: 0, received: 0, reads: 0, successes: 0, failures: 0,
    active: 0, queued: 0, paused: false, lastReadMs: null, events: []
  });
});

test('device status uses accepted announcements and exports model names without private data', (t) => {
  const {monitor, snapshot} = setup(t);
  const lastSeen = new Date().toISOString();
  monitor.devices.set(33, {id: 33, type: 3, name: 'DJM-A9', lastSeen});
  monitor.devices.set(1, {id: 1, type: 1, name: 'CDJ-2000NXS2', lastSeen, ip: '192.0.2.1', mac: 'aa:bb:cc:11:22:33'});
  monitor.devices.set(41, {id: 41, type: 4, name: 'Private laptop', lastSeen});
  t.mock.timers.tick(10000);
  assert.deepEqual(snapshot().devices, [
    {id: 1, name: 'CDJ-2000NXS2', type: 'CDJ/XDJ', ageMs: 10000, online: true},
    {id: 33, name: 'DJM-A9', type: 'Mixer', ageMs: 10000, online: true},
    {id: 41, name: 'rekordbox', type: 'rekordbox', ageMs: 10000, online: true}
  ]);
  t.mock.timers.tick(1);
  assert.ok(snapshot().devices.every(device => !device.online));
  monitor.devices.get(1).lastSeen = new Date().toISOString();
  assert.equal(snapshot().devices[0].online, true);
  monitor.running = false;
  assert.equal(snapshot().devices[0].online, false);
});

test('counts each read once, including when a deck joins during a refresh', async (t) => {
  const {queue, requests, snapshot} = setup(t);
  queue.sync(new Map([demand('key')]), 'auto');
  assert.equal(snapshot().queued, 1);
  t.mock.timers.tick(350);
  assert.equal(snapshot().active, 1);
  assert.equal(snapshot().queued, 0);
  t.mock.timers.tick(75);
  requests[0].resolve({metadata: {title: 'Secret'}, waveforms: []});
  await Promise.resolve();
  queue.sync(new Map([demand('key', [1, 2])]), 'auto');
  assert.equal(snapshot().reads, 1);
  assert.equal(snapshot().successes, 1);
  assert.equal(snapshot().lastReadMs, 75);
  queue.sync(new Map([demand('key', [1, 2])]), 'auto', true);
  t.mock.timers.tick(500);
  queue.sync(new Map([demand('key', [1, 2, 3])]), 'auto');
  assert.equal(snapshot().reads, 2);
  assert.equal(snapshot().active, 1);
  assert.equal(snapshot().successes, 1);
  t.mock.timers.tick(10);
  requests[1].resolve({metadata: {title: 'Secret'}, waveforms: []});
  await Promise.resolve();
  assert.equal(snapshot().successes, 2);
  assert.equal(snapshot().lastReadMs, 10);
  assert.doesNotMatch(JSON.stringify(snapshot()), /Secret|192\.0\.2/);
});

test('changing tracks and stopping remove cancelled reads from activity immediately', async (t) => {
  const {queue, requests, snapshot} = setup(t);
  queue.sync(new Map([demand('one'), demand('two', [2])]), 'auto');
  t.mock.timers.tick(350);
  assert.equal(snapshot().active, 1);
  assert.equal(snapshot().queued, 1);
  queue.sync(new Map([demand('two', [2])]), 'auto');
  assert.ok(requests[0].signal.aborted);
  assert.equal(snapshot().active, 0);
  requests[0].resolve({});
  await Promise.resolve();
  t.mock.timers.tick(500);
  assert.equal(snapshot().active, 1);
  queue.clear();
  assert.equal(snapshot().active, 0);
  assert.equal(snapshot().queued, 0);
  requests[1].reject(new Error('cancelled'));
  await Promise.resolve();
  assert.equal(snapshot().reads, 2);
  assert.equal(snapshot().successes + snapshot().failures, 0);
  assert.equal(snapshot().lastReadMs, null);
});

test('backoff and pauses stay visible without forwarding exceptions or track contents', async (t) => {
  const {queue, requests, snapshot} = setup(t);
  queue.sync(new Map([demand('key')]), 'auto');
  for (const wait of [350, 10000, 20000]) {
    t.mock.timers.tick(wait);
    const error = new Error('timeout 192.0.2.1 /Users/private/file');
    error.partialData = {metadata: {title: 'Secret'}};
    requests.at(-1).reject(error);
    await Promise.resolve();
    assert.equal(snapshot().active, 0);
    assert.equal(snapshot().queued, 1);
  }
  const state = snapshot();
  assert.equal(state.failures, 3);
  assert.equal(state.paused, true);
  assert.match(state.events[0].message, /2 号设备.*超时.*部分数据/);
  assert.doesNotMatch(JSON.stringify(state), /192|private|Secret|timeout/);
});

test('emergency transitions are deduplicated and event history is bounded and isolated', (t) => {
  const {health, snapshot} = setup(t);
  for (const isEmergencyMode of [true, true, false, false]) {
    health.observePacket({valid: true, status: {deviceId: 2, isEmergencyMode}});
  }
  assert.deepEqual(snapshot().events.map(event => event.level), ['info', 'error']);
  for (let index = 0; index < 32; index++) health.event('info', '开始监看');
  health.event('warn', '192.0.2.1');
  health.event('warn', 'aa:bb:cc:11:22:33');
  health.event('warn', '/Users/private/file');
  const view = snapshot();
  assert.equal(view.events.length, 24);
  assert.doesNotMatch(JSON.stringify(view.events), /192\.0\.2|aa:bb|private/);
  view.events[0].message = 'modified';
  assert.notEqual(snapshot().events[0].message, 'modified');
});
