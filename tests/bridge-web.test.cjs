const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const {createRemoteMonitorHtml} = require('../src/prolink/bridge.cjs');

// Run the same script served over HTTP. Keep the browser and network boundaries in memory.
function viewer() {
  const html = createRemoteMonitorHtml();
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const controls = {};
  const requests = [];
  const socket = {};
  for (const [, id] of html.matchAll(/\sid="([^"]+)"/g)) {
    controls[id] = {
      id,
      addEventListener(event, handler) { this[event] = handler; },
      replaceChildren() {}
    };
  }
  const context = {
    performance,
    document: {addEventListener() {}, querySelectorAll: () => Object.values(controls)},
    window: {addEventListener() {}, requestAnimationFrame: () => 1},
    location: {protocol: 'http:', host: 'localhost'},
    WebSocket: class {
      addEventListener(event, handler) { socket[event] = handler; }
    },
    clearTimeout() {},
    setTimeout() {},
    async fetch(url, options) {
      requests.push([options.method, url]);
      return {ok: true, json: async () => ({ok: true, result: {refreshed: 1}})};
    }
  };
  const page = vm.runInNewContext(script + '\n({state, canRefresh, buildDecks})', context);
  socket.open();
  return {
    controls, requests,
    canRefresh: page.canRefresh,
    disconnect: socket.close,
    receive(payload) {
      socket.message({data: JSON.stringify({type: 'state', payload})});
      return page.buildDecks(page.state.monitor)[0];
    }
  };
}

test('Web viewer keeps display changes local and only refreshes a connected, ready full session', async () => {
  const {controls, requests, canRefresh, receive, disconnect} = viewer();
  const full = {running: true, linkStatus: {mode: 'full', ready: true}, decks: []};
  receive(full);
  assert.equal(canRefresh(), true);
  controls.waveformModeSelect.value = 'rgb';
  controls.waveformModeSelect.change();
  controls.waveformViewSelect.value = 'follow';
  controls.waveformViewSelect.change();
  controls.layoutSelect.value = 'top-bottom';
  controls.layoutSelect.change();
  assert.deepEqual(requests, []);
  const first = controls.refreshButton.click();
  await controls.refreshButton.click();
  await first;
  assert.deepEqual(requests, [['POST', '/refresh']]);

  for (const linkStatus of [null, {mode: 'passive', ready: true}, {mode: 'full', ready: false}, {mode: 'full', ready: true, refreshAllowed: false}]) {
    receive({...full, linkStatus});
    assert.equal(canRefresh(), false);
    await controls.refreshButton.click();
  }
  receive(full);
  disconnect();
  assert.equal(canRefresh(), false);
  await controls.refreshButton.click();
  assert.equal(requests.length, 1);
});

test('Web viewer carries waveform and cue data only across light updates for the same deck, session and track', () => {
  const {receive} = viewer();
  const deck = {id: 1, connected: true, trackKey: '1:3:1:7'};
  const base = {running: true, startedAt: 'first', heavyRevision: 1, decks: [deck]};
  const waveform = {style: 'blue', points: [[1, 2]], playheadRatio: 0.8};
  const heavy = {...base, decks: [{...deck, waveform, waveforms: [waveform], cues: {hotCueCount: 1}, beatGrid: {beatCount: 2}}]};
  receive(heavy);
  const light = receive({...base, decks: [{...deck, progress: 0, elapsedMs: 0}]});
  assert.equal(light.waveform.style, 'blue');
  assert.equal(light.waveform.playheadRatio, 0);
  assert.equal(light.cueList.hotCueCount, 1);
  assert.equal(light.beatGrid.beatCount, 2);
  const invalid = receive({...base, decks: [{...deck, timingValid: false, elapsedMs: 9, remainingMs: 21, progress: 0.3}]});
  assert.equal(invalid.elapsedMs, null);
  assert.equal(invalid.remainingMs, null);
  assert.equal(invalid.waveform.playheadRatio, null);

  for (const update of [
    {startedAt: 'restart'},
    {heavyRevision: 2},
    {decks: [{...deck, trackKey: '1:3:1:8'}]},
    {decks: [{...deck, connected: false}]},
    {decks: [{...deck, waveforms: [], cues: null, beatGrid: null}]}
  ]) {
    receive(heavy);
    const next = receive({...base, ...update});
    assert.equal(next.waveform, null);
    assert.equal(next.cueList, null);
    assert.equal(next.beatGrid, null);
  }
});
