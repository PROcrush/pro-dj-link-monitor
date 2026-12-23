const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const rendererDir = path.join(__dirname, '..', 'src', 'renderer');
const html = fs.readFileSync(path.join(rendererDir, 'index.html'), 'utf8');
const renderer = Array.from(html.matchAll(/<script src="([^"]+)"/g),
  ([, file]) => fs.readFileSync(path.join(rendererDir, file), 'utf8')).join('\n');
const adapter = {id: 'en5:192.0.2.1', name: 'en5', address: '192.0.2.1', mac: '02:00:00:00:00:01', netmask: '255.255.255.0'};

// Exercise the desktop handlers without Electron, a real adapter, or a database.
async function desktop() {
  const controls = {};
  for (const [, id] of html.matchAll(/\bid="([^"]+)"/g)) {
    const events = {};
    controls[id] = {
      value: '', classList: {toggle() {}, remove() {}, add() {}},
      querySelectorAll: () => [], querySelector: () => null,
      setAttribute(name, value) { this[name] = value; },
      removeAttribute(name) { delete this[name]; },
      addEventListener(name, handler) { events[name] = handler; },
      emit(name, value = this.value) { this.value = value; return events[name](); }
    };
  }
  controls.monitorModeSelect.value = html.match(/id="monitorModeSelect"[^>]*>\s*<option value="([^"]+)" selected/)[1];
  const calls = {starts: [], modes: [], refresh: 0};
  let monitor = {running: false, decks: []};
  let push;
  const markup = ['', '', '', ''];
  controls.deckGrid.children = markup.map((_, id) => ({
    set outerHTML(value) { markup[id] = value; }
  }));
  Object.defineProperty(controls.deckGrid, 'innerHTML', {
    set(value) { value.match(/<article[\s\S]*?<\/article>/g).forEach((part, id) => markup[id] = part); },
    get() { return markup.join(''); }
  });
  const prolink = {
    listInterfaces: async () => [adapter],
    getState: async () => monitor,
    onState(fn) { push = fn; },
    async start(options) {
      calls.starts.push(options);
      monitor = {running: true, startedAt: 'session', decks: [], linkStatus: {mode: options.monitorMode, ready: false}};
      return monitor;
    },
    async stop() { monitor = {running: false, decks: []}; return monitor; },
    async forceRefresh() { calls.refresh += 1; return monitor; },
    async setWaveformMode(mode) { calls.modes.push(mode); return monitor; }
  };
  const keys = {};
  const window = {
    prolink, localStorage: {getItem: () => null, setItem() {}},
    requestAnimationFrame() {}, addEventListener(name, fn) { keys[name] = fn; }, setTimeout() { return 1; }, alert: assert.fail
  };
  const context = vm.createContext({
    performance, window, document: {addEventListener() {}, body: {classList: {toggle() {}}}, querySelector: (selector) => controls[selector.slice(1)]}, console: {error: assert.fail}
  });
  await vm.runInContext(renderer, context);
  return {
    controls, calls, prolink,
    key(key, editing = false) { keys.keydown({key, target: {closest: () => editing}}); },
    focus: () => vm.runInContext('state.focus', context),
    update(extra) { monitor = {...monitor, ...extra}; push(monitor); },
    snapshot: () => vm.runInContext('state.monitor', context)
  };
}

test('startup and passive monitoring never request refresh or waveform data', async () => {
  const {controls, calls} = await desktop();
  assert.equal(calls.starts.length, 0);
  assert.equal(controls.monitorModeSelect.value, 'passive');
  assert.match(controls.linkStatus.textContent, /广播/);
  await controls.startButton.emit('click');
  assert.equal(calls.starts[0].monitorMode, 'passive');
  assert.equal(calls.starts[0].virtualCdjEnabled, false);
  assert.equal(controls.monitorModeSelect.disabled, true);
  assert.equal(controls.forceRefreshButton.disabled, true);
  assert.match(controls.deckGrid.innerHTML, /未请求曲库数据/);
  await controls.forceRefreshButton.emit('click');
  await controls.waveformModeSelect.emit('change', 'blue');
  assert.equal(calls.refresh, 0);
  assert.deepEqual(calls.modes, []);
  await controls.stopButton.emit('click');
  assert.equal(controls.monitorModeSelect.disabled, false);
  controls.monitorModeSelect.emit('change', 'full');
  controls.interfaceSelect.emit('change', 'all');
  assert.equal(controls.fullModeOption.disabled, true);
  assert.equal(controls.monitorModeSelect.value, 'passive');
  // Even a stale request to enter full mode on all interfaces must stay passive.
  controls.monitorModeSelect.value = 'full';
  await controls.startButton.emit('click');
  assert.equal(calls.starts[1].monitorMode, 'passive');
  assert.equal(calls.starts[1].virtualCdjEnabled, false);
});

test('full mode uses the selected adapter, honours readiness and only requests actual style changes', async () => {
  const {controls, calls, update} = await desktop();
  controls.monitorModeSelect.emit('change', 'full');
  await controls.waveformModeSelect.emit('change', 'three-band');
  await controls.startButton.emit('click');
  const options = calls.starts[0];
  assert.equal(options.interfaceNetmask, adapter.netmask);
  assert.equal(options.interfaceId, adapter.id);
  assert.equal(options.monitorMode, 'full');
  assert.equal(options.virtualCdjEnabled, true);
  assert.equal(options.waveformMode, 'three-band');
  assert.equal(controls.forceRefreshButton.disabled, true);
  update({linkStatus: {mode: 'full', ready: true, protectedSources: [2], refreshAllowed: false}});
  assert.equal(controls.forceRefreshButton.disabled, true);
  await controls.forceRefreshButton.emit('click');
  assert.equal(calls.refresh, 0);
  update({linkStatus: {mode: 'full', ready: true, message: '已就绪'}});
  assert.equal(controls.forceRefreshButton.disabled, false);
  await controls.forceRefreshButton.emit('click');
  assert.equal(calls.refresh, 1);
  await controls.waveformModeSelect.emit('input', 'rgb');
  await controls.waveformModeSelect.emit('change', 'rgb');
  await controls.waveformViewSelect.emit('change', 'follow');
  await controls.waveformBrightness.emit('input', '113');
  await controls.waveformHeightScale.emit('change', '95');
  controls.layoutSelect.emit('change', 'top-bottom');
  assert.deepEqual(calls.modes, ['rgb']);
  update({linkStatus: {mode: 'passive', ready: false, message: '编号冲突'}});
  assert.equal(controls.linkStatus.textContent, '编号冲突');
  assert.equal(controls.monitorModeSelect.value, 'passive');
  assert.equal(controls.forceRefreshButton.disabled, true);
  await controls.waveformModeSelect.emit('change', 'blue');
  assert.deepEqual(calls.modes, ['rgb']);
});

test('a late waveform reply cannot restore an old track or an explicitly cleared waveform', async () => {
  const {controls, prolink, update, snapshot} = await desktop();
  controls.monitorModeSelect.emit('change', 'full');
  await controls.startButton.emit('click');
  const first = {id: 1, trackKey: 'old', waveform: {style: 'blue'}, waveforms: [{style: 'blue'}]};
  update({heavyRevision: 5, decks: [first]});
  update({decks: [{id: 1, trackKey: 'old'}]});
  assert.equal(snapshot().decks[0].waveform.style, 'blue');
  let finish;
  const old = snapshot();
  prolink.setWaveformMode = () => new Promise((resolve) => { finish = resolve; });
  const request = controls.waveformModeSelect.emit('change', 'rgb');
  update({decks: [{id: 1, trackKey: 'old', waveform: null, waveforms: []}]});
  assert.equal(snapshot().decks[0].waveform, null);
  assert.equal(snapshot().decks[0].waveforms.length, 0);
  update({decks: [{id: 1, trackKey: 'new'}]});
  finish(old);
  await request;
  assert.equal(snapshot().decks[0].trackKey, 'new');
  assert.equal(snapshot().decks[0].waveform, undefined);
});

test('standby, live focus shortcuts and diagnostics never start a second session', async () => {
  const {controls, calls, update, key, focus, prolink} = await desktop();
  assert.equal(controls.deckGrid.hidden, true);
  assert.equal(controls.listening.hidden, true);
  assert.equal(controls.stopButton.hidden, true);
  controls.monitorModeSelect.emit('change', 'full');
  await controls.startButton.emit('click');
  assert.equal(controls.listening.hidden, false);
  key('1');
  assert.equal(focus(), 0);
  update({
    decks: [{id: 1, connected: true, name: 'CDJ-3000', title: 'A < B'}],
    linkHealth: {reads: 5, devices: [{id: 1, name: 'CDJ-3000', online: true, ageMs: 200}]}
  });
  assert.equal(controls.listening.hidden, true);
  assert.match(controls.deckGrid.innerHTML, /A &lt; B/);
  key('2', true);
  assert.equal(focus(), 0);
  key('1');
  assert.equal(focus(), 1);
  key('Escape');
  assert.equal(focus(), 0);
  controls.healthNavButton.emit('click');
  assert.match(controls.deviceList.innerHTML, /CDJ-3000/);
  assert.match(controls.healthMetrics.innerHTML, /曲库请求<\/dt><dd>5/);
  key('2');
  assert.equal(focus(), 0);
  prolink.goPassive = async () => ({running: true, linkStatus: {mode: 'passive', ready: true}, decks: []});
  assert.equal(controls.passiveButton.hidden, false);
  await controls.passiveButton.emit('click');
  assert.equal(controls.passiveButton.hidden, true);
  assert.equal(controls.forceRefreshButton.disabled, true);
  controls.monitorNavButton.emit('click');
  await controls.stopButton.emit('click');
  assert.equal(controls.monitorModeSelect.value, 'passive');
  assert.equal(calls.starts.length, 1);
  assert.equal(calls.refresh, 0);
});

test('refreshing adapters never selects a different network for active monitoring', async () => {
  const {controls, calls, prolink} = await desktop();
  controls.monitorModeSelect.emit('change', 'full');
  prolink.listInterfaces = async () => [{...adapter, id: 'en3:192.0.2.1', name: 'en3'}];
  await controls.refreshInterfaces.emit('click');
  assert.equal(controls.interfaceSelect.value, 'all');
  assert.equal(controls.monitorModeSelect.value, 'passive');
  assert.equal(controls.fullModeOption.disabled, true);
  assert.equal(calls.starts.length, 0);
});
