const test = require('node:test');
const assert = require('node:assert/strict');
const {
  VirtualCdjProbe, isFlexiblePlayer, makeAnnouncePacket, makeClaimStage2Packet, makeClaimStage3Packet
} = require('../src/prolink/virtualCdj.cjs');

function device(id, name = 'CDJ-3000', type = 1) {
  return {id, name, type, ip: `192.0.2.${id}`, mac: '10:20:30:40:50:60'};
}

// UDP 50000 mixer assignment and completion packets, including the unicast
// subtype on the actual assignment. See DJ Link Ecosystem Analysis / Startup.
function mixerReply(type) {
  const mixer = device(33, 'DJM-2000nexus', 2);
  const size = {1: 0x2f, 3: 0x27, 5: 0x26}[type];
  const packet = makeAnnouncePacket(mixer).subarray(0, size);
  packet[0x0a] = type;
  packet[0x0b] = type === 3 ? 1 : 0;
  packet.writeUInt16BE(size, 0x22);
  if (type === 1) packet.set([192, 0, 2, 33, 16, 32, 48, 64, 80, 96, 1], 0x24);
  if (type === 3) packet.set([3, 1, 0], 0x24);
  if (type === 5) packet.set([33, 1], 0x24);
  return packet;
}

function setup(t, devices = [], deferSend = () => false) {
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_800_000_000_000});
  const sent = [];
  const ready = [];
  const conflicts = [];
  const probe = new VirtualCdjProbe({
    socket: {
      setBroadcast(value) { assert.equal(value, true); },
      send(packet, port, address, callback) {
        sent.push({packet, port, address, callback});
        if (!deferSend(packet)) callback(null);
      }
    },
    getDevices: () => devices,
    interfaceAddress: '192.0.2.70',
    interfaceNetmask: '255.255.255.128',
    interfaceMac: 'aa:bb:cc:dd:ee:ff',
    onReady: (id) => ready.push(id),
    onConflict: (reason) => conflicts.push(reason)
  });
  t.after(() => probe.stop());
  function advance(ms) {
    for (let remaining = ms; remaining > 0; remaining -= 100) t.mock.timers.tick(Math.min(remaining, 100));
  }
  function receive(peer) {
    probe.handlePacket(makeAnnouncePacket(peer), {address: peer.ip});
  }
  return {probe, ready, conflicts, sent, advance, receive};
}

test('waits for an external device, observes for 3 s, then broadcasts once per step only on the chosen subnet', (t) => {
  const {probe, ready, sent, advance, receive} = setup(t);
  assert.equal(probe.start(), true);
  receive({...device(7, 'PDL-MONITOR'), ip: '192.0.2.70'});
  probe.handlePacket(makeAnnouncePacket(device(3)), {address: '192.0.2.2'});
  advance(10000);
  receive(device(1));
  advance(2000);
  receive(device(2));
  advance(999);
  assert.equal(sent.length, 0);
  assert.equal(probe.getState().deviceId, null);
  advance(1);
  advance(3500);
  assert.deepEqual(sent.map(({packet}) => packet[0x0a]), [10, 10, 10, 0, 0, 0, 2, 2, 2, 4, 4, 4]);
  assert.equal(sent[6].packet[0x2e], 7);
  assert.equal(sent[6].packet[0x31], 1);
  assert.equal(probe.getState().ready, false);
  assert.deepEqual(ready, []);
  advance(100);
  assert.equal(probe.getState().ready, true);
  assert.equal(sent[12].packet[0x0a], 6);
  assert.equal(sent[12].packet[0x30], 3);
  assert.equal(sent[12].packet[0x35], 0x64);
  advance(3000);
  assert.equal(sent.length, 15);
  assert.ok(sent.every(({port, address}) => port === 50000 && address === '192.0.2.127'));
  assert.deepEqual(ready, [7]);
  probe.stop();
  advance(6000);
  assert.equal(sent.length, 15);
});

test('recognizes supported models conservatively and avoids occupied virtual IDs', (t) => {
  for (const name of ['CDJ-3000', 'cdj-3000x ', 'XDJ-AZ']) assert.equal(isFlexiblePlayer(name), true);
  for (const name of ['CDJ-2000NXS2', 'CDJ-3000 simulator', 'XDJ-XZ', '']) assert.equal(isFlexiblePlayer(name), false);
  const {probe, ready, advance} = setup(t, [device(5), device(7, 'beat-link'), device(33, 'DJM-A9', 3)]);
  probe.start();
  advance(6600);
  assert.deepEqual(ready, [8]);
});

for (const type of [0x01, 0x03]) {
  test(`yields during number negotiation on mixer packet 0x0${type}`, t => {
    const {probe, sent, conflicts, ready, advance} = setup(t, [device(1)], p => p[0x0a] === 0 && p[0x24] === 1);
    const packet = mixerReply(type);
    const remote = {address: '192.0.2.33'};
    probe.start();
    probe.handlePacket(packet, remote);  // We have not begun a claim yet.
    advance(3900);
    assert.equal(sent.length, 4);
    probe.handlePacket(packet.subarray(0, -1), remote);
    assert.equal(conflicts.length, 0);
    probe.handlePacket(packet, remote);
    sent.at(-1).callback(null);  // Completion of the in-flight claim must not restart it.
    advance(5000);
    assert.match(conflicts[0], /编号分配/);
    assert.equal(probe.getState().enabled, false);
    assert.equal(sent.length, 4);
    assert.deepEqual(ready, []);
  });
}

test('normal confirmation is not a conflict and delayed mixer replies cannot disturb a settled probe', t => {
  const {probe, conflicts, ready, advance} = setup(t, [device(1)]);
  const remote = {address: '192.0.2.33'};
  probe.start();
  advance(5700);
  probe.handlePacket(mixerReply(0x05), remote);
  advance(900);
  for (const type of [0x01, 0x03, 0x05]) probe.handlePacket(mixerReply(type), remote);
  assert.deepEqual(ready, [7]);
  assert.deepEqual(conflicts, []);
  assert.equal(probe.getState().ready, true);
});

test('a second monitor must not claim a different number and read the same player concurrently', t => {
  const peer = device(7, 'PDL-MONITOR');
  const {probe, ready, sent, conflicts, advance, receive} = setup(t, [device(1)]);
  probe.start();
  advance(1500);
  receive(peer);
  advance(7000);
  assert.deepEqual(ready, []);
  assert.equal(sent.length, 0);
  assert.match(conflicts[0], /另一台/);
});

test('also honors a peer already seen while the output bridge was starting', t => {
  const {probe, ready, sent, conflicts, advance} = setup(t, [device(1, 'CDJ-2000NXS2'), device(2, 'PDL-MONITOR')]);
  probe.start();
  advance(7000);
  assert.equal(sent.length, 0);
  assert.deepEqual(ready, []);
  assert.match(conflicts[0], /另一台/);
});

test('an active duplicate discovered after packet loss stops further announcements', t => {
  const {probe, ready, sent, conflicts, advance, receive} = setup(t, [device(1)]);
  probe.start();
  advance(6600);
  assert.deepEqual(ready, [7]);
  receive(device(8, 'PDL-MONITOR'));
  advance(2000);
  assert.equal(sent.length, 13);
  assert.equal(probe.getState().ready, false);
  assert.match(conflicts[0], /另一台/);
});

test('mixers and software alone never start a claim or shorten the player observation window', t => {
  const peers = [device(33, 'DJM-A9', 3), device(17, 'rekordbox', 4), device(7, 'beat-link')];
  const {probe, ready, sent, advance, receive} = setup(t, peers);
  probe.start();
  for (let i = 0; i < 12; i++) {
    for (const peer of peers) receive(peer);
    advance(1000);
  }
  assert.equal(probe.getState().enabled, true);
  assert.equal(probe.getState().deviceId, null);
  assert.equal(sent.length, 0);
  receive(device(1));
  advance(2999);
  assert.equal(sent.length, 0);
  advance(1);
  assert.equal(sent.length, 1);
  advance(3600);
  assert.deepEqual(ready, [8]);
  assert.equal(sent.length, 13);
});

test('fresh status evidence can stand in for a missing player announcement alongside a mixer', t => {
  const mixer = device(33, 'DJM-A9', 3);
  const {probe, ready, sent, advance, receive, conflicts} = setup(t);
  probe.start();
  probe.reserve(1, {player: true});
  advance(4000);
  assert.equal(sent.length, 0); // Still require an external announcement.
  receive(mixer);
  advance(3000);
  probe.reserve(1, {player: true});
  advance(3600);
  assert.deepEqual(ready, [7]);
  receive(mixer);
  advance(7500);
  assert.match(conflicts[0], /失去所有/);
  assert.equal(probe.getState().enabled, false);
  assert.equal(sent.length, 17);
});

test('no further startup packets after a player disappears during a stalled handshake', t => {
  const mixer = device(33, 'DJM-A9', 3);
  const {probe, ready, sent, advance, receive, conflicts} = setup(t, [mixer], () => true);
  probe.start();
  probe.reserve(2, {player: true});
  advance(3000);
  assert.equal(sent.length, 1);
  advance(6800);
  receive(mixer);
  sent[0].callback(null);
  advance(300);
  assert.equal(sent.length, 1);
  assert.deepEqual(ready, []);
  assert.match(conflicts[0], /失去所有/);
});

test('stops keep-alives when the last physical player disappears even if the mixer stays online', t => {
  const mixer = device(33, 'DJM-A9', 3);
  const {probe, ready, sent, advance, receive, conflicts} = setup(t, [mixer, device(1)]);
  probe.start();
  for (let i = 0; i < 20; i++) {
    receive(mixer);
    advance(1000);
  }
  assert.deepEqual(ready, [7]);
  assert.equal(probe.getState().enabled, false);
  assert.match(conflicts[0], /失去所有/);
  assert.equal(sent.length, 15);
});

test('uses only a free standard ID on mixed, older or unknown players and respects simultaneous claims', (t) => {
  const {probe, ready, advance, receive} = setup(t, [device(1), device(4, 'CDJ-2000NXS2')]);
  probe.start();
  probe.handlePacket(makeClaimStage2Packet(device(2), 1), {address: '192.0.2.2'});
  advance(6600);
  assert.deepEqual(ready, [3]);
  probe.stop();
  probe.start();
  receive(device(2, 'unknown'));
  probe.handlePacket(makeClaimStage3Packet(device(3), 1), {address: '192.0.2.3'});
  advance(6600);
  assert.equal(probe.getState().enabled, false);
  assert.match(probe.getState().reason, /没有空闲/);
  assert.deepEqual(ready, [3]);
});

test('counts physical decks only and withdraws if the documented 3/5 player limits are exceeded', (t) => {
  const peers = [device(1), device(2), device(3), device(4), device(5), device(33, 'DJM-900', 3), device(17, 'rekordbox', 4)];
  const {probe, ready, conflicts, advance, receive} = setup(t, peers);
  probe.start();
  advance(6600);
  assert.deepEqual(ready, [7]);
  receive(device(6));
  assert.equal(probe.getState().ready, false);
  assert.match(conflicts[0], /超过 5/);
  peers[0] = device(1, 'CDJ-2000');
  probe.start();
  advance(6600);
  assert.match(conflicts[1], /超过 3/);
  assert.equal(probe.getState().startupSent, 0);
});

for (const kind of ['defense', 'stage 2', 'final claim', 'announcement']) {
  test(`withdraws immediately and only once on conflicting ${kind}`, (t) => {
    const {probe, ready, conflicts, sent, advance, receive} = setup(t, [device(1)]);
    probe.start();
    advance(kind === 'announcement' ? 6600 : 5100);
    const before = sent.length;
    const peer = device(7);
    const remote = {address: peer.ip};
    const defense = Buffer.from(makeAnnouncePacket(peer).subarray(0, 0x29));
    defense[0x0a] = 0x08;
    defense.writeUInt16BE(0x29, 0x22);
    defense[0x24] = 25;
    probe.handlePacket(defense, remote);
    probe.handlePacket(defense.subarray(0, 15), remote);
    probe.handlePacket(Buffer.alloc(54), remote);
    assert.equal(conflicts.length, 0);
    defense[0x24] = 7;
    if (kind === 'defense') probe.handlePacket(defense, remote);
    if (kind === 'stage 2') probe.handlePacket(makeClaimStage2Packet(peer, 1), remote);
    if (kind === 'final claim') probe.handlePacket(makeClaimStage3Packet(peer, 1), remote);
    if (kind === 'announcement') receive(peer);
    assert.match(probe.getState().reason, /7 冲突/);
    assert.equal(probe.getState().ready, false);
    assert.equal(probe.getState().enabled, false);
    receive(peer);
    advance(10000);
    assert.equal(sent.length, before);
    assert.deepEqual(ready, kind === 'announcement' ? [7] : []);
    assert.deepEqual(conflicts, [probe.getState().reason]);
  });
}

test('invalid interfaces stay passive, failed sends stop the session, and old callbacks cannot cancel a restart', (t) => {
  const {probe, advance, sent, conflicts} = setup(t, [device(1)], () => true);
  for (const mask of [undefined, '0.0.0.0', '255.0.255.0', '255.255.255.254', '255.255.255.255']) {
    const invalid = new VirtualCdjProbe({
      socket: {}, interfaceAddress: '192.0.2.70', interfaceNetmask: mask, interfaceMac: 'aa:bb:cc:dd:ee:ff'
    });
    assert.equal(invalid.start(), false);
    assert.ok(invalid.getState().reason);
  }
  probe.start();
  advance(3000);
  probe.stop();
  probe.start();
  sent[0].callback(new Error('stale error'));
  advance(3000);
  sent[1].callback(new Error('no route'));
  advance(6000);
  assert.equal(sent.length, 2);
  assert.equal(conflicts.length, 1);
  assert.equal(probe.getState().enabled, false);
});

test('the first keep-alive must succeed before authorizing database access', (t) => {
  const {probe, advance, sent, ready, conflicts} = setup(t, [device(1)], (packet) => packet[0x0a] === 6);
  probe.start();
  advance(6600);
  assert.equal(probe.getState().ready, false);
  sent[12].callback(new Error('send failed'));
  advance(6000);
  assert.deepEqual(ready, []);
  assert.equal(conflicts.length, 1);
  assert.equal(sent.length, 13);
});

test('a delayed first keep-alive callback cannot authorize reads for an expired player', t => {
  const {probe, advance, sent, ready, conflicts} = setup(t, [device(1)], packet => packet[0x0a] === 6);
  probe.start();
  advance(11000);
  sent[12].callback(null);
  assert.deepEqual(ready, []);
  assert.match(conflicts[0], /失去所有/);
  assert.equal(probe.getState().enabled, false);
});

test('stops broadcasting after every external device has disappeared', (t) => {
  const {probe, advance, sent, conflicts} = setup(t, [device(1)]);
  probe.start();
  advance(20000);
  assert.equal(probe.getState().enabled, false);
  assert.match(conflicts[0], /失去所有/);
  assert.equal(sent.length, 15);
});

test('another app can reserve a local ID without triggering a handshake or counting as a physical player', (t) => {
  const {probe, advance, sent, receive, ready, conflicts} = setup(t);
  const local = {address: '192.0.2.70'};
  const app = {...device(7, 'beat-link'), ip: local.address};
  probe.start();
  probe.handlePacket(makeClaimStage2Packet(app, 1), local);
  advance(4000);
  assert.equal(sent.length, 0);
  for (let i = 1; i <= 5; i++) receive(device(i));
  advance(6600);
  assert.deepEqual(ready, [8]);
  probe.handlePacket(makeClaimStage3Packet({...app, id: 8}, 1), local);
  assert.match(conflicts[0], /8 冲突/);
  assert.equal(probe.getState().enabled, false);
});
