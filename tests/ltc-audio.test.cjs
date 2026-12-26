const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  renderLtcPcm,
  decodeGeneratedBitsFromPcm,
  bitsToTimecode,
  formatTimecode,
  msToTimecodeParts
} = require('../src/prolink/ltcAudio.cjs');
const {LtcDemoOutput, buildAudioPlayerCommand} = require('../src/prolink/ltcDemo.cjs');
const {resolveMacAudioHelperPath} = require('../src/prolink/macAudioHelperPath.cjs');

test('renders decodable 25fps LTC audio from millisecond time', () => {
  const pcm = renderLtcPcm({
    startMs: 3723_400,
    durationMs: 1000,
    fps: 25,
    sampleRate: 48000,
    channels: 2
  });

  const bits = decodeGeneratedBitsFromPcm(pcm, {fps: 25, sampleRate: 48000, channels: 2});
  assert.equal(formatTimecode(bitsToTimecode(bits)), '01:02:03:10');
});

for (const fps of [24, 25, 30]) {
  test('decodes every LTC sync word and frame at ' + fps + ' fps, including pitch and midnight wrap', () => {
    for (const [startMs, speed, seconds] of [[0, 100, 60], [86399250, 106, 40], [12345, 94, 10]]) {
      const pcm = renderLtcPcm({startMs, durationMs: seconds * 1000, fps, playbackRate: speed / 100});
      assert.equal(pcm.length, seconds * 48000 * 4);
      for (let frameIndex = 0; frameIndex < seconds * fps; frameIndex++) {
        const bits = decodeGeneratedBitsFromPcm(pcm, {fps, frameIndex});
        assert.equal(bits.slice(64).join(''), '0011111111111101');
        const {hours, minutes, seconds: sec, frames} = bitsToTimecode(bits);
        const expected = Math.floor((startMs * fps + frameIndex * speed * 10) / 1000) % (86400 * fps);
        assert.equal(((hours * 60 + minutes) * 60 + sec) * fps + frames, expected, 'frame ' + frameIndex);
      }
    }
  });
}

test('formats timecode parts for demo status', () => {
  assert.equal(formatTimecode(msToTimecodeParts(2500, 25)), '00:00:02:12');
  assert.equal(formatTimecode(msToTimecodeParts(2500, 30)), '00:00:02:15');
});

test('selects platform-specific LTC demo audio player commands', () => {
  assert.equal(buildAudioPlayerCommand('/tmp/a.wav', 'darwin').command, '/usr/bin/afplay');
  const windows = buildAudioPlayerCommand('C:\\Temp\\a.wav', 'win32');
  assert.equal(windows.command, 'powershell.exe');
  assert.equal(windows.args.includes('-Command'), true);
});

test('defaults LTC demo to Arena SMPTE 2 and rejects unsupported inputs', () => {
  const output = new LtcDemoOutput();
  output.start({enabled: true, arenaSmpteInput: 'SMPTE 4'});
  assert.equal(output.getState().arenaTarget.smpteInput, 'SMPTE 2');
});

for (const action of ['hold', 'stop', 'retarget']) {
  test('a delayed Arena setup cannot connect a clip after ' + action, async () => {
    const output = new LtcDemoOutput({platform: 'darwin'});
    const requests = [];
    let release;
    output.writeAndPlaySegment = async () => {};
    output.arenaRequest = (method, url) => {
      requests.push(method + ' ' + url);
      if (requests.length === 1) return new Promise(resolve => { release = resolve; });
      return Promise.resolve();
    };
    const options = {enabled: true, routeAudioToVirtual: false, arenaLayer: 1, arenaClip: 2};
    output.start(options);
    output.update({deck: 1, elapsedMs: 1234});
    if (action === 'hold') output.hold();
    else await output.stop({restoreAudio: false});
    if (action === 'retarget') output.start({...options, arenaLayer: 3, arenaClip: 7});
    release();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, ['PUT /api/v1/composition/layers/1/clips/2']);
    assert.equal(output.getState().arenaConfigured, false);
    if (action === 'retarget') {
      output.update({deck: 2, elapsedMs: 2000});
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(requests.slice(1), [
        'PUT /api/v1/composition/layers/3/clips/7',
        'POST /api/v1/composition/layers/3/clips/7/connect'
      ]);
      assert.equal(output.getState().arenaConfigured, true);
    }
    await output.stop({restoreAudio: false});
  });
}

test('cancels stale LTC segment work when output is held before playback starts', async () => {
  const output = new LtcDemoOutput();
  const playedFiles = [];
  output.ensureAudioRoute = async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return {manual: true, supported: true, reason: 'test'};
  };
  output.replacePlayer = (filePath) => {
    playedFiles.push(filePath);
  };
  output.start({
    enabled: true,
    configureArena: false,
    routeAudioToVirtual: false,
    segmentSeconds: 5,
    tempDir: path.join(os.tmpdir(), `prodjlink-ltc-test-${Date.now()}`)
  });

  output.update({deck: 2, elapsedMs: 1000, bpm: 120, beatInMeasure: 1}, {deck: 2, trackId: 'abc'});
  output.hold({sourceDeck: 2, timecode: '00:00:01:00'});
  await new Promise((resolve) => setTimeout(resolve, 80));

  assert.deepEqual(playedFiles, []);
  assert.equal(output.getState().playing, false);
  await output.stop({restoreAudio: false});
});

async function segmentedOutput(t, segmentSeconds) {
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'prodjlink-segment-'));
  const output = new LtcDemoOutput({platform: 'darwin'});
  const files = [];
  output.replacePlayer = file => {
    files.push(file);
    output.player = {kill() { this.killed = true; }};
  };
  output.start({enabled: true, configureArena: false, routeAudioToVirtual: false, segmentSeconds, tempDir, fps: 25});
  t.after(async () => {
    await output.stop({restoreAudio: false});
    await fs.rm(tempDir, {recursive: true, force: true});
  });
  async function sync(elapsedMs, rate = 1, trackId = 1) {
    output.update({deck: 1, elapsedMs}, {playbackRate: rate, trackId});
    await Promise.all([...output.pendingSegmentTasks]);
    assert.equal(output.getState().lastError, null);
  }
  return {output, files, sync};
}

test('segmented LTC follows pitch for 40 seconds, seeks, and restarts immediately on a track switch', async t => {
  const {files, sync} = await segmentedOutput(t, 60);
  await sync(1000, 1.06);
  const pcm = (await fs.readFile(files[0])).subarray(44);
  const bits = decodeGeneratedBitsFromPcm(pcm, {frameIndex: 1000, fps: 25});
  assert.equal(formatTimecode(bitsToTimecode(bits)), '00:00:43:10');
  t.mock.timers.tick(40000);
  await sync(43400, 1.06);
  assert.equal(files.length, 1);
  await sync(41400, 1.06);
  assert.equal(files.length, 2, 'a two-second loop needs a new segment');
  t.mock.timers.tick(100);
  await sync(500, 1, 2);
  assert.equal(files.length, 3);
  t.mock.timers.tick(1300);
  await sync(1800, 0.94, 2);
  assert.equal(files.length, 4, 'pitch changes must re-anchor playback');
});

test('five-second LTC segments do not restart every 1.2 seconds', async t => {
  const {files, sync} = await segmentedOutput(t, 5);
  await sync(0);
  for (let i = 1; i <= 44; i++) {
    t.mock.timers.tick(100);
    await sync(i * 100);
  }
  assert.equal(files.length, 1);
  t.mock.timers.tick(200);
  await sync(4600);
  assert.equal(files.length, 2);
});

test('scrubbing bounds segment restarts and stop removes only the generated LTC files', async t => {
  const {output, files, sync} = await segmentedOutput(t, 5);
  await sync(1000);
  const folder = path.dirname(files[0]);
  await fs.writeFile(path.join(folder, 'keep.wav'), 'unrelated');
  for (let i = 1; i <= 10; i++) {
    t.mock.timers.tick(25);
    await sync(1000 + i * 500);
  }
  assert.equal(files.length, 2);
  await output.stop({restoreAudio: false});
  assert.deepEqual(await fs.readdir(folder), ['keep.wav']);
});

test('segmented LTC starts from the latest deck position after slow audio activation', async t => {
  const {output, files, sync} = await segmentedOutput(t, 5);
  output.ensureAudioRoute = async () => {
    t.mock.timers.tick(900);
    output.update({deck: 1, elapsedMs: 8000}, {trackId: 1, playbackRate: 1});
    return {manual: true};
  };
  await sync(1000);
  const pcm = (await fs.readFile(files[0])).subarray(44);
  assert.equal(formatTimecode(bitsToTimecode(decodeGeneratedBitsFromPcm(pcm))), '00:00:08:00');
});

test('holds playback when canonical timing is unavailable instead of coercing null to zero', () => {
  const output = new LtcDemoOutput();
  let segmentWrites = 0;
  output.start({enabled: true, configureArena: false, routeAudioToVirtual: false});
  output.writeAndPlaySegment = async () => {
    segmentWrites += 1;
  };

  const state = output.update({deck: 1, elapsedMs: null}, {trackKey: '1:3:1:123'});

  assert.equal(segmentWrites, 0);
  assert.equal(state.playing, false);
  assert.equal(state.timecode, null);
  assert.match(state.lastError, /等待有效 Deck 时间/);
});

test('waits for pending audio activation before restoring on stop', async () => {
  const output = new LtcDemoOutput({platform: 'darwin'});
  const calls = [];
  let active = false;
  let releaseActivation;
  const activationBlocked = new Promise((resolve) => {
    releaseActivation = resolve;
  });
  output.audioRoute = {
    async activate() {
      calls.push('activate:start');
      await activationBlocked;
      active = true;
      calls.push('activate:done');
      return this.getState();
    },
    async restore() {
      calls.push(`restore:${active}`);
      active = false;
      return this.getState();
    },
    getState() {
      return {active};
    }
  };
  output.writeAndPlaySegment = async ({generation}) => {
    await output.ensureAudioRoute(generation);
  };
  output.start({enabled: true, configureArena: false, routeAudioToVirtual: true});
  output.update({deck: 1, elapsedMs: 1000}, {trackId: 'race'});
  await new Promise((resolve) => setImmediate(resolve));

  const stopping = output.stop({restoreAudio: true});
  releaseActivation();
  await stopping;

  assert.deepEqual(calls, ['activate:start', 'activate:done', 'restore:true']);
  assert.equal(active, false);
  assert.equal(output.getState().enabled, false);
});

test('applies delay compensation only inside the LTC output', async () => {
  const output = new LtcDemoOutput();
  output.writeAndPlaySegment = async () => {};
  output.start({
    enabled: true,
    configureArena: false,
    routeAudioToVirtual: false,
    timecodeOffsetMs: 1000
  });

  const state = output.update({deck: 1, elapsedMs: 2000}, {trackId: 'offset'});

  assert.equal(state.timecode, '00:00:03:00');
  await output.stop({restoreAudio: false});
});

test('keeps audio route state retryable when restoration fails', async () => {
  const output = new LtcDemoOutput({platform: 'darwin'});
  let active = true;
  let restoreCalls = 0;
  output.audioRoute = {
    async restore() {
      restoreCalls += 1;
      if (restoreCalls === 1) throw new Error('temporary CoreAudio failure');
      active = false;
      return this.getState();
    },
    getState() {
      return {active, originalOutputName: 'MacBook Pro Speakers', targetName: 'BlackHole 2ch'};
    }
  };
  output.start({enabled: true, configureArena: false, routeAudioToVirtual: true});

  await assert.rejects(output.stop({restoreAudio: true}), /temporary CoreAudio failure/);
  assert.equal(output.getState().audioRoute.active, true);
  assert.match(output.getState().lastError, /恢复系统音频输出失败/);

  await output.stop({restoreAudio: true});
  assert.equal(active, false);
  assert.equal(output.getState().enabled, false);
});

test('resolves packaged Swift helper outside app.asar', () => {
  const dirname = path.join(
    path.sep,
    'Applications',
    'PRO DJ LINK Monitor.app',
    'Contents',
    'Resources',
    'app.asar',
    'src',
    'prolink'
  );
  assert.equal(
    resolveMacAudioHelperPath(dirname),
    path.join(
      path.sep,
      'Applications',
      'PRO DJ LINK Monitor.app',
      'Contents',
      'Resources',
      'app.asar.unpacked',
      'src',
      'prolink',
      'macAudioDevice.swift'
    )
  );
});
