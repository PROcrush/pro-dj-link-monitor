const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const {EventEmitter} = require('node:events');
const {requestTrackData, requestTrackCues} = require('../src/prolink/dbserver.cjs');
const {TrackQueue} = require('../src/prolink/trackQueue.cjs');

const track = {
  host: '192.0.2.1', localAddress: '192.0.2.8', targetPlayer: 1, posingPlayer: 3,
  trackId: 42, slot: 3, trackType: 1, artwork: false, timeoutMs: 2000
};
const waveOnly = {...track, metadata: false, beatGrid: false, cues: false};
const threeDetail = 0x37565750;
const rgbDetail = 0x35565750;
const rgbPreview = 0x34565750;
const threePreview = 0x36565750;

test('reads metadata, one detailed waveform, beat grid and cues in one bound DB session', async (t) => {
  const db = mockPlayer(t);
  const result = await requestTrackData({...track, waveformMode: 'auto'});
  assert.deepEqual(db.sockets.map((socket) => socket.options), [
    {host: track.host, port: 12523, localAddress: track.localAddress},
    {host: track.host, port: 40000, localAddress: track.localAddress}
  ]);
  assert.deepEqual(db.requests, [0, 0x2002, 0x3000, threeDetail, 0x2204, 0x2b04, 0x0100]);
  assert.equal(result.dbPort, 40000);
  assert.equal(result.metadata.title, 'Test');
  assert.equal(result.waveforms.length, 1);
  assert.equal(result.waveform, result.waveforms[0]);
  assert.equal(result.waveform.style, 'three-band');
  assert.equal(result.waveform.kind, 'big');
  assert.ok(result.waveform.totalTimeMs > 0);
  assert.equal(result.beatGrid.beatCount, 1);
  assert.equal(result.cues.cues[0].label, 'A');
});

test('waveform-only reads prefer the chosen format and skip all other data', async (t) => {
  const db = mockPlayer(t);
  for (const [mode, id] of [['rgb', rgbDetail], ['blue', 0x2904], ['three-band', threeDetail]]) {
    const result = await requestTrackData({...waveOnly, waveformMode: mode});
    assert.equal(result.waveform.kind, 'big');
    assert.equal(result.waveform.style, mode);
    assert.deepEqual(db.requests.splice(0), [0, id, 0x0100]);
    assert.equal(result.metadata, null);
    assert.equal(result.beatGrid, null);
    assert.equal(result.cues, null);
  }
});

test('a cached alternative limits reads to the selected detail and preview', async (t) => {
  const unavailable = new Set([rgbDetail, rgbPreview]);
  const db = mockPlayer(t, {unavailable});
  const query = {...waveOnly, waveformMode: 'rgb', waveformFallback: false};
  const missing = await requestTrackData(query);
  assert.deepEqual(missing.waveforms, []);
  assert.deepEqual(db.requests.splice(0), [0, rgbDetail, rgbPreview, 0x0100]);

  unavailable.delete(rgbPreview);
  const result = await requestTrackData(query);
  assert.equal(result.waveform.style, 'rgb');
  assert.equal(result.waveform.kind, 'small');
  assert.deepEqual(db.requests, [0, rgbDetail, rgbPreview, 0x0100]);
});

test('auto falls back to the next detail, then to preview when no detail is usable', async (t) => {
  const unavailable = new Set([threeDetail]);
  const db = mockPlayer(t, {unavailable});
  const result = await requestTrackData(waveOnly);
  assert.equal(result.waveform.style, 'rgb');
  assert.equal(result.waveform.kind, 'big');
  assert.deepEqual(db.requests.splice(0), [0, threeDetail, rgbDetail, 0x0100]);

  unavailable.add(rgbDetail).add(0x2904);
  const preview = await requestTrackData(waveOnly);
  assert.equal(preview.waveform.style, 'three-band');
  assert.equal(preview.waveform.kind, 'small');
  assert.deepEqual(db.requests, [0, threeDetail, rgbDetail, 0x2904, threePreview, 0x0100]);
});

test('unsupported waveforms do not prevent beat grid and cue reads', async (t) => {
  const unavailable = new Set([threeDetail, rgbDetail, 0x2904, threePreview, rgbPreview, 0x2004]);
  const db = mockPlayer(t, {unavailable});
  const result = await requestTrackData(track);
  assert.equal(result.waveform, null);
  assert.deepEqual(result.waveforms, []);
  assert.equal(result.cues.cueCount, 1);
  assert.equal(result.beatGrid.beatCount, 1);
  assert.deepEqual(db.requests, [0, 0x2002, 0x3000, ...unavailable, 0x2204, 0x2b04, 0x0100]);
});

test('a selected format can use its own preview, with legacy cue fallback on unsupported extended cues', async (t) => {
  const db = mockPlayer(t, {unavailable: new Set([rgbDetail, 0x2b04])});
  const result = await requestTrackData({...waveOnly, waveformMode: 'rgb', cues: true});
  assert.equal(result.waveform.style, 'rgb');
  assert.equal(result.waveform.kind, 'small');
  assert.equal(result.cues.sourceStyle, 'legacy');
  assert.deepEqual(db.requests, [0, rgbDetail, rgbPreview, 0x2b04, 0x2104, 0x0100]);
});

test('a withdrawn read cannot even open a discovery socket', async t => {
  const db = mockPlayer(t);
  await assert.rejects(requestTrackData({...track, assertReadable() { throw new Error('withdrawn'); }}), /withdrawn/);
  assert.equal(db.sockets.length, 0);
});

test('loss of shared-media clearance mid-session cancels the next command without a failure or retry storm', async t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: Date.now()});
  let allowed = true;
  const db = mockPlayer(t, {interrupt(id) {
    if (id === 0x2002) allowed = false;
    return false;
  }});
  const notices = [];
  const queue = new TrackQueue(requestTrackData, (_, state) => notices.push(state), () => true, () => allowed);
  t.after(() => queue.clear());
  queue.sync(new Map([['song', {host: track.host, decks: [1], options: track, shared: true}]]), 'auto');
  t.mock.timers.tick(1200);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(30000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(db.requests, [0, 0x2002]);
  assert.equal(db.sockets.length, 2);
  assert.deepEqual(notices, ['pending']);
});

test('an empty extended cue list ends the query without a redundant legacy read', async (t) => {
  const db = mockPlayer(t, {emptyCues: true});
  const result = await requestTrackCues(track);
  assert.equal(result.cues.cueCount, 0);
  assert.deepEqual(db.requests, [0, 0x2b04, 0x0100]);
});

test('an unavailable service never opens a DB session', async (t) => {
  const db = mockPlayer(t, {port: 0xffff});
  assert.equal(await requestTrackData(track), null);
  assert.deepEqual(db.requests, []);
  assert.equal(db.sockets.length, 1);
});

test('a failed setup releases the session and never requests metadata', async (t) => {
  const db = mockPlayer(t, {target: 2});
  await assert.rejects(requestTrackData(track), /Unexpected dbserver setup/);
  assert.deepEqual(db.requests, [0]);
});

test('an unrelated transaction aborts the session instead of trying more formats', async (t) => {
  const db = mockPlayer(t, {interrupt: (id, socket) => {
    if (id !== threeDetail) return false;
    socket.emit('data', message(1234, 0x4003, []));
    return true;
  }});
  await assert.rejects(requestTrackData(waveOnly), /wrong transaction id/);
  assert.deepEqual(db.requests, [0, threeDetail]);
});

test('a late protocol error preserves acquired fields without attempting legacy cues', async (t) => {
  const db = mockPlayer(t, {interrupt: (id, socket) => {
    if (id !== 0x2b04) return false;
    socket.emit('data', message(1234, 0x4003, []));
    return true;
  }});
  await assert.rejects(requestTrackData(track), (error) => {
    assert.match(error.message, /wrong transaction id/);
    const data = error.partialData;
    assert.equal(data.dbPort, 40000);
    assert.equal(data.metadata.title, 'Test');
    assert.equal(data.waveform.style, 'three-band');
    assert.deepEqual(data.waveforms, [data.waveform]);
    assert.equal(data.beatGrid.beatCount, 1);
    assert.ok(!('cues' in data));
    return true;
  });
  assert.deepEqual(db.requests, [0, 0x2002, 0x3000, threeDetail, 0x2204, 0x2b04]);
});

test('an I/O error stops fallback and all subsequent queries', async (t) => {
  const db = mockPlayer(t, {interrupt: (id, socket) => {
    if (id !== threeDetail) return false;
    socket.emit('error', new Error('Connection lost'));
    return true;
  }});
  await assert.rejects(requestTrackData(track), (error) => {
    assert.match(error.message, /Connection lost/);
    assert.equal(error.partialData.metadata.title, 'Test');
    assert.deepEqual(Object.keys(error.partialData).sort(), ['dbPort', 'metadata']);
    return true;
  });
  assert.deepEqual(db.requests, [0, 0x2002, 0x3000, threeDetail]);
});

test('a stalled response hits the request deadline, destroys the socket and never retries', async (t) => {
  const db = mockPlayer(t, {interrupt: (id) => id === threeDetail});
  await assert.rejects(requestTrackData({...track, timeoutMs: 40}), (error) => {
    assert.match(error.message, /timeout/);
    assert.equal(error.partialData.metadata.title, 'Test');
    assert.ok(!('waveforms' in error.partialData));
    return true;
  });
  assert.deepEqual(db.requests, [0, 0x2002, 0x3000, threeDetail]);
});

test('after a Cue timeout the next session retries only Cue, even when all earlier reads returned unavailable', async t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: Date.now()});
  const unavailable = new Set([0x2002, threeDetail, rgbDetail, 0x2904, threePreview, rgbPreview, 0x2004, 0x2204]);
  let stall = true;
  const db = mockPlayer(t, {unavailable, interrupt: id => stall && id === 0x2b04});
  const notices = [];
  const queue = new TrackQueue(requestTrackData, (item, state, decks, error) => {
    notices.push({state, error, data: item.data});
  }, () => true);
  t.after(() => queue.clear());
  async function advance(ms) {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  }
  queue.sync(new Map([['song', {host: track.host, decks: [1], options: track}]]), 'auto');
  await advance(350);
  assert.deepEqual(db.requests.splice(0), [0, ...unavailable, 0x2b04]);
  await advance(track.timeoutMs);
  const failure = notices.at(-1);
  assert.equal(failure.state, 'failed');
  assert.match(failure.error.message, /timeout/);
  assert.deepEqual(failure.error.completedReads, ['metadata', 'waveform', 'beatGrid']);
  assert.equal(failure.error.partialData, undefined);
  stall = false;
  await advance(9999);
  assert.deepEqual(db.requests, []);
  await advance(1);
  assert.deepEqual(db.requests, [0, 0x2b04, 0x0100]);
  assert.equal(notices.at(-1).state, 'ready');
  assert.equal(notices.at(-1).data.cues.cueCount, 1);
  assert.equal(db.sockets.length, 4);
});

test('empty replies are separate from positive data, skipped steps and interrupted searches', async t => {
  const db = mockPlayer(t, {
    unavailable: new Set([threeDetail, 0x2204]),
    interrupt(id, socket) {
      if (id !== rgbDetail && id !== 0x2b04) return false;
      socket.emit('error', new Error('Connection lost'));
      return true;
    }
  });
  await assert.rejects(requestTrackData({...track, waveform: false}), error => {
    assert.equal(error.partialData.metadata.title, 'Test');
    assert.deepEqual(error.completedReads, ['beatGrid']);
    return true;
  });
  assert.deepEqual(db.requests.splice(0), [0, 0x2002, 0x3000, 0x2204, 0x2b04]);
  await assert.rejects(requestTrackData(waveOnly), error => {
    assert.deepEqual(error.completedReads, []);
    return true;
  });
  assert.deepEqual(db.requests, [0, threeDetail, rgbDetail]);
});

test('aborts both before discovery and in flight without starting another read', async (t) => {
  const controller = new AbortController();
  const db = mockPlayer(t, {interrupt: (id) => {
    if (id !== 0x2b04) return false;
    queueMicrotask(() => controller.abort());
    return true;
  }});
  await assert.rejects(requestTrackData({...track, signal: AbortSignal.abort()}), {name: 'AbortError'});
  assert.equal(db.sockets.length, 0);
  await assert.rejects(requestTrackData({...track, signal: controller.signal}), (error) => {
    assert.equal(error.name, 'AbortError');
    assert.ok(!('partialData' in error));
    assert.ok(!('completedReads' in error));
    return true;
  });
  assert.deepEqual(db.requests, [0, 0x2002, 0x3000, threeDetail, 0x2204, 0x2b04]);
});

test('an abort during port discovery prevents the session from opening', async (t) => {
  const controller = new AbortController();
  const db = mockPlayer(t, {onDiscovery: () => controller.abort()});
  await assert.rejects(requestTrackData({...track, signal: controller.signal}), {name: 'AbortError'});
  assert.equal(db.sockets.length, 1);
  assert.deepEqual(db.requests, []);
});

// The real DB client communicates only with an in-memory EventEmitter in these tests.
function mockPlayer(t, options = {}) {
  const sockets = [];
  const requests = [];
  t.mock.method(net, 'createConnection', (connection) => {
    const socket = new EventEmitter();
    sockets.push(socket);
    socket.options = connection;
    socket.setNoDelay = () => {};
    socket.destroy = () => {
      socket.destroyed = true;
      socket.emit('close');
    };
    socket.write = (bytes, done) => {
      assert.ok(!socket.destroyed);
      done();
      if (connection.port === 12523) {
        options.onDiscovery?.();
        if (!socket.destroyed) socket.emit('data', number(options.port ?? 40000, 2).subarray(1));
        return;
      }
      if (bytes.length === 5) return socket.emit('data', number(1));
      const tx = bytes.readUInt32BE(6);
      const type = bytes.readUInt16BE(11);
      const id = type === 0x2c04 ? bytes.readUInt32BE(43) : type;
      requests.push(id);
      if (id === 0x0100 || options.interrupt?.(id, socket)) return;
      const respond = (replyType, ...args) => socket.emit('data', message(tx, replyType, args));
      if (options.unavailable?.has(id)) return respond(0x4003);
      if (id === 0) {
        assert.equal(bytes.readUInt32BE(33), track.posingPlayer);
        return respond(0x4000, 0, options.target ?? 1);
      }
      assert.equal(bytes[33], track.posingPlayer);
      if (options.media && [0x2002, 0x2202, 0x3000].includes(id)) {
        assert.equal(bytes[35], options.media.slot);
        assert.equal(bytes[36], options.media.trackType);
      }
      if (id === 0x2002 || id === 0x2202) return respond(0x4000, 0, 1);
      if (id === 0x3000) {
        respond(0x4001);
        respond(0x4101, 0, 42, 10, 'Test', 0, 0, 4);
        return respond(0x4201);
      }
      if (id === 0x2b04) {
        if (options.emptyCues) return respond(0x4e02, 0, 0, 0, Buffer.alloc(0), 0);
        const cue = Buffer.alloc(0x52);
        cue.writeUInt32LE(cue.length);
        cue[4] = 1;
        return respond(0x4e02, 0, 0, cue.length, cue, 1);
      }
      if (id === 0x2104) return respond(0x4702, 0, 0, 36, Buffer.alloc(36));
      if (id === 0x2204) return respond(0x4602, 0, 0, 36, Buffer.alloc(36));
      if (id === 0x2904) return respond(0x4a02, 0, 0, 25, Buffer.alloc(25, 1));
      if (type === 0x2c04) return respond(0x4f02, 0, 0, 34, Buffer.alloc(34, 1));
      return respond(0x4003);
    };
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  });
  t.after(() => assert.ok(sockets.every((socket) => socket.destroyed), 'all DB sockets were destroyed'));
  return {requests, sockets};
}

function number(value, size = 4) {
  const bytes = Buffer.alloc(size + 1);
  bytes[0] = size === 4 ? 0x11 : size === 2 ? 0x10 : 0x0f;
  bytes.writeUIntBE(value, 1, size);
  return bytes;
}

function message(tx, type, args) {
  const tags = Buffer.alloc(12);
  const fields = args.map((value, index) => {
    if (Buffer.isBuffer(value)) {
      tags[index] = 3;
      if (!value.length) return value;
      return Buffer.concat([Buffer.from([0x14]), number(value.length).subarray(1), value]);
    }
    if (typeof value === 'string') {
      tags[index] = 2;
      return Buffer.concat([Buffer.from([0x26]), number(value.length + 1).subarray(1), Buffer.from(value + '\0', 'utf16le').swap16()]);
    }
    tags[index] = 6;
    return number(value);
  });
  return Buffer.concat([
    number(0x872349ae), number(tx), number(type, 2), number(args.length, 1),
    Buffer.from([0x14, 0, 0, 0, 12]), tags, ...fields
  ]);
}

test('real loopback TCP reassembles split DB frames and closes both ends after abort or timeout',
  {timeout: 15000}, async (t) => {
    const {once} = require('node:events');
    const host = '127.0.0.1';
    const server = net.createServer();
    const sockets = new Set();
    const closed = [];
    function watch(socket) {
      sockets.add(socket);
      closed.push(new Promise((resolve) => socket.once('close', () => {
        sockets.delete(socket);
        resolve();
      })));
    }
    t.after(async () => {
      for (const socket of sockets) socket.destroy();
      if (server.listening) await new Promise((resolve) => server.close(resolve));
    });
    server.listen(0, host);
    await once(server, 'listening');

    const connect = net.createConnection;
    const discovery = Buffer.concat([number(15).subarray(1), Buffer.from('RemoteDBServer\0')]);
    const greeting = number(1);
    const setup = message(0xfffffffe, 0, [track.posingPlayer]);
    const detail = message(1, 0x2904, [0x03010301, track.trackId, 0]);
    let controller;
    let outcome;
    const exchanges = [];
    const peerErrors = [];
    t.mock.method(net, 'createConnection', (options) => {
      assert.equal(options.host, host);
      assert.equal(options.localAddress, host);
      assert.ok([12523, 40000].includes(options.port));
      const client = connect({...options, port: server.address().port});
      watch(client);
      const steps = options.port === 12523 ? [[discovery, number(40000, 2).subarray(1)]] : [
        [greeting, number(1)],
        [setup, message(0xfffffffe, 0x4000, [0, track.targetPlayer])],
        [detail, message(1, 0x4a02, [0, 0, 25, Buffer.alloc(25, 1)])]
      ];
      server.once('connection', (peer) => {
        watch(peer);
        peer.on('error', (error) => {
          // Some platforms report a reset when an interrupted client closes.
          if (error.code !== 'ECONNRESET' || outcome === 'success') peerErrors.push(error);
        });
        let bytes = Buffer.alloc(0);
        peer.on('data', (chunk) => {
          if (!steps.length) return; // No reply to teardown.
          bytes = Buffer.concat([bytes, chunk]);
          if (bytes.length < steps[0][0].length) return;
          const [expected, reply] = steps.shift();
          exchanges.push({expected, received: bytes});
          bytes = Buffer.alloc(0);
          // Wait for the first byte to reach the real client before writing
          // the rest, so TCP coalescing cannot turn this into a single read.
          client.once('data', () => {
            if (expected === detail && outcome === 'abort') controller.abort();
            else if (expected === detail && outcome === 'timeout') t.mock.timers.tick(5000);
            else peer.write(reply.subarray(1));
          });
          peer.write(reply.subarray(0, 1));
        });
      });
      return client;
    });

    for (outcome of ['success', 'abort', 'timeout']) {
      // Advance only the deadline, after observing the split response.
      if (outcome === 'timeout') t.mock.timers.enable({apis: ['setTimeout']});
      controller = new AbortController();
      const read = requestTrackData({
        ...waveOnly, host, localAddress: host, waveformMode: 'blue',
        timeoutMs: 5000, signal: controller.signal
      });
      if (outcome === 'success') {
        const result = await read;
        assert.equal(result.waveform.style, 'blue');
        assert.equal(result.waveform.pointCount, 6);
      } else if (outcome === 'abort') {
        await assert.rejects(read, {name: 'AbortError'});
      } else {
        await assert.rejects(read, /dbserver request timeout/);
      }
      await Promise.all(closed);
      assert.equal(sockets.size, 0);
      assert.deepEqual(peerErrors, []);
      assert.equal(closed.length, 4); // Discovery and data, client and server.
      assert.equal(exchanges.length, 4);
      for (const {expected, received} of exchanges) assert.deepEqual(received, expected);
      closed.length = exchanges.length = 0;
    }
  });

test('diagnostic command counts measure actual application requests and exclude session framing', async t => {
  const db = mockPlayer(t);
  const observed = [];
  await requestTrackData({...track, onCommand: kind => observed.push(kind)});
  assert.deepEqual(observed, ['metadata', 'menu', 'waveform', 'beatGrid', 'cues']);
  assert.equal(db.requests.length, observed.length + 2);
});

for (const media of [{slot: 3, trackType: 2}, {slot: 1, trackType: 5}]) {
  test('non-rekordbox metadata uses the correct request without probing both variants / ' + media.trackType, async t => {
    const db = mockPlayer(t, {media});
    const result = await requestTrackData({...track, ...media, waveform: false, beatGrid: false, cues: false});
    assert.deepEqual(db.requests, [0, 0x2202, 0x3000, 0x0100]);
    assert.equal(result.metadata.title, 'Test');
  });
}
