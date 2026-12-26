const {isIPv4} = require('node:net');
const dgram = require('node:dgram');
const fs = require('node:fs/promises');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {PORTS, parsePacket} = require('./parser.cjs');
const {BridgeService} = require('./bridge.cjs');
const {TCNET_PORTS, parseTcnetPacket, makeOptInPacket, makeRequestPacket} = require('./tcnet.cjs');
const {VirtualCdjProbe, isFlexiblePlayer} = require('./virtualCdj.cjs');
const {LinkHealth} = require('./linkHealth.cjs');
const {TrackQueue} = require('./trackQueue.cjs');
const {SharedMedia, isLateStatus} = require('./sharedMedia.cjs');
const {requestTrackData} = require('./dbserver.cjs');
const {computeDeckTiming} = require('./timing.cjs');

const MAX_EVENTS = 120;
const MAX_WAVEFORM_FAILURES = 240;
const MAX_TCNET_CAPTURE = 800;
const STATE_EMIT_INTERVAL_MS = 250;
const TIMING_WATCHDOG_INTERVAL_MS = 250;
const WATCHDOG_STATE_EMIT_INTERVAL_MS = 1000;
const DESKTOP_WAVEFORM_POINT_LIMIT = 6000;
const LIVE_WAVEFORM_POINT_LIMIT = 2200;
const HEAVY_STATE_RESEND_INTERVAL_MS = 2000;
const DB_REQUEST_TIMEOUT_MS = 6500;
const PROLINK_CONNECTION_STALE_MS = 10000;
const TCNET_REQUEST_TYPES = [2, 4, 12, 16, 32];
const TCNET_REQUEST_LAYERS = [1, 2, 3, 4];
const TCNET_PASSIVE_UNICAST_PORTS = [TCNET_PORTS.bridgeUnicast, TCNET_PORTS.defaultUnicast];

class ProLinkMonitor extends EventEmitter {
  constructor({readTrack = requestTrackData} = {}) {
    super();
    this.running = false;
    this.stopping = false;
    this.stopPromise = null;
    this.startPromise = null;
    this.stopRequested = false;
    this.sockets = new Map();
    this.options = {};
    this.startedAt = null;
    this.packetCounters = emptyCounters();
    this.devices = new Map();
    this.statuses = new Map();
    this.mediaSlots = new Map();
    this.tcnetNodes = new Map();
    this.tcnetLayers = new Map();
    this.tcnetCapture = [];
    this.metadata = new Map();
    this.cues = new Map();
    this.beatGrids = new Map();
    this.artwork = new Map();
    this.waveforms = new Map();
    this.waveformChunks = new Map();
    this.events = [];
    this.errors = [];
    this.waveformFailures = [];
    this.waveformFailureCount = 0;
    this.waveformFailureLogPath = null;
    this.waveformFailureLogWritePromise = Promise.resolve();
    this.flushTimer = null;
    this.timingWatchdogTimer = null;
    this.timingValidity = new Map();
    this.lastWatchdogStateEmittedAt = 0;
    this.bridge = new BridgeService();
    this.virtualCdj = null;
    this.tcnetOptInTimer = null;
    this.tcnetStartedAtMs = null;
    this.tcnetSeq = 0;
    this.requestedTcnetKeys = new Set();
    this.dbRequests = new Map();
    this.linkHealth = new LinkHealth();
    this.sharedMedia = new SharedMedia(id => this.withSourceAliases([id]));
    this.trackQueue = new TrackQueue(
      options => readTrack({
        ...options, onCommand: kind => this.linkHealth.observeCommand(options.targetPlayer, kind)
      }),
      (...args) => this.handleTrackRead(...args),
      (id, key) => this.isCurrentDbTrackData(this.statuses.get(id), key),
      (id) => !this.protectedSources().includes(id)
    );
    this.linkWarning = '';
    this.heavyRevision = 0;
    this.lastEmittedHeavyRevision = -1;
    this.lastHeavyStateEmittedAt = 0;
    this.outputReconfigurePromise = Promise.resolve();
  }

  async start(options = {}) {
    if (this.stopping) await this.stop();
    if (this.startPromise) return this.startPromise;
    if (this.running) await this.stop();
    this.stopRequested = false;
    const startPromise = this.performStart(options);
    this.startPromise = startPromise;
    try {
      await startPromise;
    } finally {
      if (this.startPromise === startPromise) this.startPromise = null;
    }
  }

  async performStart(options = {}) {
    const full = options.monitorMode === 'full' && options.interfaceId && options.interfaceId !== 'all'
      && options.virtualCdjEnabled !== false && options.interfaceAddress && options.interfaceAddress !== '0.0.0.0';
    this.linkWarning = '';
    this.options = {
      monitorMode: full ? 'full' : 'passive',
      waveformMode: normalizeWaveformMode(options.waveformMode),
      interfaceNetmask: options.interfaceNetmask || '',
      interfaceId: options.interfaceId || 'all',
      interfaceAddress: options.interfaceAddress || '0.0.0.0',
      interfaceMac: options.interfaceMac || '',
      tcnetEnabled: Boolean(options.tcnetEnabled),
      tcnetNodeEnabled: Boolean(options.tcnetNodeEnabled),
      tcnetUnicastPort: Number(options.tcnetUnicastPort || TCNET_PORTS.defaultUnicast),
      virtualCdjEnabled: Boolean(full),
      virtualCdjId: clampNumber(options.virtualCdjId, 1, 15, 7),
      ...normalizeOutputOptions(options)
    };
    this.startedAt = new Date().toISOString();
    this.packetCounters = emptyCounters();
    this.linkHealth.reset();
    this.startedMode = this.options.monitorMode;
    this.linkAtStop = null;
    this.lastProbeCounts = null;
    this.sharedMedia = new SharedMedia(id => this.withSourceAliases([id]));
    this.devices.clear();
    this.statuses.clear();
    this.mediaSlots.clear();
    this.tcnetNodes.clear();
    this.tcnetLayers.clear();
    this.tcnetCapture = [];
    this.metadata.clear();
    this.cues.clear();
    this.beatGrids.clear();
    this.artwork.clear();
    this.waveforms.clear();
    this.waveformChunks.clear();
    this.events = [];
    this.errors = [];
    this.requestedTcnetKeys.clear();
    this.trackQueue.clear();
    this.dbRequests.clear();
    this.heavyRevision = 0;
    this.lastEmittedHeavyRevision = -1;
    this.lastHeavyStateEmittedAt = 0;
    this.tcnetStartedAtMs = Date.now();
    this.tcnetSeq = 0;
    this.timingValidity.clear();
    this.lastWatchdogStateEmittedAt = 0;

    try {
      // Settle every bind before cleanup. Otherwise a late successful bind
      // can keep receiving traffic after another port failed.
      const bindings = await Promise.allSettled(this.getListenPorts().map(port => this.bindPort(port)));
      const failed = bindings.find(binding => binding.status === 'rejected');
      if (failed) throw failed.reason;
      if (this.stopRequested) throw monitorStartCancelled();
      await this.bridge.start(this.buildBridgeOptions(this.options));
      if (this.stopRequested) throw monitorStartCancelled();
      this.linkHealth.event('info', full ? '开始完整监看，等待设备广播' : '开始被动监听');
      this.startVirtualCdjProbe();
      this.startTcnetNode();
      this.running = true;
      this.startTimingWatchdog();
      this.emitState();
    } catch (error) {
      await this.performStop();
      if (error.code === 'MONITOR_START_CANCELLED') return;
      throw error;
    }
  }

  async stop() {
    if (this.stopPromise) return this.stopPromise;
    if (this.running) {
      this.linkAtStop = this.getLinkStatus();
      this.linkHealth.event('info', '已停止监听');
    }
    this.stopRequested = true;
    this.running = false;
    this.stopping = true;
    const stopPromise = this.finishRequestedStop();
    this.stopPromise = stopPromise;
    try {
      await stopPromise;
    } finally {
      if (this.stopPromise === stopPromise) this.stopPromise = null;
      this.stopping = false;
    }
  }

  async finishRequestedStop() {
    const startPromise = this.startPromise;
    if (startPromise) await startPromise.catch(() => {});
    await this.performStop();
  }

  async performStop() {
    this.stopTimingWatchdog();
    this.stopTcnetNode();
    this.trackQueue.clear();
    if (this.virtualCdj) {
      const {startupSent, sent} = this.virtualCdj.getState();
      this.lastProbeCounts = {startupSent, sent};
      this.virtualCdj.stop();
      this.virtualCdj = null;
    }
    await this.outputReconfigurePromise.catch(() => {});
    let bridgeStopError = null;
    try {
      await this.bridge.stop();
    } catch (error) {
      bridgeStopError = error;
      this.errors.push({timestamp: new Date().toISOString(), port: 'outputs', message: error.message});
    }

    const sockets = Array.from(this.sockets.values());
    this.sockets.clear();

    await Promise.all(
      sockets.map(
        (socket) =>
          new Promise((resolve) => {
            try {
              socket.close(resolve);
            } catch (_error) {
              resolve();
            }
          })
      )
    );

    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.emitState();
    if (bridgeStopError) throw bridgeStopError;
  }

  buildBridgeOptions(options = this.options) {
    return {
      ...options,
      forceRefresh: () => this.forceRefresh(),
      getTcnetCaptureJsonl: () => this.getTcnetCaptureJsonl(),
      sendTcnetPacketFromPort: (packet, target, localPort) => this.sendTcnetPacketFromPort(packet, target, localPort),
      recordArenaPioneerPacket: (packet, target) => this.recordArenaPioneerOutbound(packet, target)
    };
  }

  reconfigureOutputs(options = {}) {
    if (!this.running || this.stopping) return this.getVjState();
    const patch = {...options};
    this.outputReconfigurePromise = this.outputReconfigurePromise
      .catch(() => {})
      .then(() => this.applyOutputConfiguration(patch));
    return this.outputReconfigurePromise;
  }

  async applyOutputConfiguration(options = {}) {
    if (!this.running || this.stopping) return this.getVjState();
    const previousOptions = this.options;
    const nextOptions = {
      ...previousOptions,
      ...normalizeOutputOptions({...previousOptions, ...options})
    };

    try {
      if (typeof this.bridge.reconfigure === 'function') {
        await this.bridge.reconfigure(this.buildBridgeOptions(nextOptions));
      } else {
        await this.bridge.start(this.buildBridgeOptions(nextOptions));
      }
      // An in-flight output change must not undo a protection or waveform change.
      Object.assign(this.options, normalizeOutputOptions(nextOptions));
      this.emitState();
      return this.getVjState();
    } catch (error) {
      this.errors.push({timestamp: new Date().toISOString(), port: 'outputs', message: error.message});
      this.emitState();
      throw error;
    }
  }

  clearLog() {
    this.events = [];
    this.tcnetCapture = [];
    this.emitState();
  }

  setWaveformFailureLogPath(filePath) {
    this.waveformFailureLogPath = filePath || null;
    if (!this.waveformFailureLogPath) return this.waveformFailureLogWritePromise;
    const targetPath = this.waveformFailureLogPath;
    return this.queueWaveformFailureLogWrite(() => sanitizePersistentWaveformFailureLog(targetPath));
  }

  async exportWaveformFailureLog(filePath) {
    // A user-triggered export may contain the detailed entries held in memory.
    // The automatic persistent log is separately privacy-minimized on every write.
    let logText = this.waveformFailures.map((entry) => JSON.stringify(entry)).join('\n');
    if (logText) logText += '\n';
    if (!logText && this.waveformFailureLogPath) {
      try {
        await this.waveformFailureLogWritePromise;
        logText = await fs.readFile(this.waveformFailureLogPath, 'utf8');
      } catch (_error) {
        logText = '';
      }
    }
    await fs.writeFile(filePath, logText, 'utf8');
  }

  async clearWaveformFailureLog() {
    this.waveformFailures = [];
    this.waveformFailureCount = 0;
    if (this.waveformFailureLogPath) {
      const targetPath = this.waveformFailureLogPath;
      await this.queueWaveformFailureLogWrite(async () => {
        await fs.mkdir(path.dirname(targetPath), {recursive: true});
        await fs.writeFile(targetPath, '', 'utf8');
      });
    }
    this.emitState();
  }

  recordRendererWaveformFailure(issue = {}) {
    this.recordWaveformFailure('renderer-draw-error', {
      deviceId: issue.deckId,
      trackId: issue.trackId,
      source: 'renderer'
    }, {
      trackKey: issue.trackKey,
      source: 'renderer',
      stage: 'draw',
      message: issue.message,
      title: issue.title,
      artist: issue.artist,
      dbKey: issue.dbKey,
      waveformKind: issue.waveformKind,
      waveformStyle: issue.waveformStyle,
      pointCount: issue.pointCount
    });
  }

  recordWaveformFailure(reason, status = {}, details = {}) {
    const entry = {
      timestamp: new Date().toISOString(),
      reason: String(reason || 'unknown'),
      deckId: firstNumber(status.deviceId, status.layerId, details.deckId),
      trackKey: trackReferenceKey(status) || details.trackKey || '',
      trackId: firstNumber(status.trackId, details.trackId),
      trackDeviceId: firstNumber(status.trackDeviceId, details.trackDeviceId),
      trackSlot: firstNumber(status.trackSlot, details.trackSlot),
      trackType: firstNumber(status.trackType, details.trackType),
      host: String(details.host || status.source || ''),
      source: String(details.source || status.source || ''),
      stage: String(details.stage || ''),
      title: String(details.title || status.title || ''),
      artist: String(details.artist || status.artist || ''),
      dbKey: String(details.dbKey || ''),
      dbPort: firstNumber(details.dbPort),
      waveformKind: String(details.waveformKind || details.kind || ''),
      waveformStyle: String(details.waveformStyle || details.style || ''),
      pointCount: firstNumber(details.pointCount),
      waveformCount: firstNumber(details.waveformCount),
      message: String(details.message || '').slice(0, 280)
    };

    this.waveformFailureCount += 1;
    this.waveformFailures.push(entry);
    if (this.waveformFailures.length > MAX_WAVEFORM_FAILURES) {
      this.waveformFailures.splice(0, this.waveformFailures.length - MAX_WAVEFORM_FAILURES);
    }
    this.appendWaveformFailure(entry);
    this.scheduleEmit();
    return entry;
  }

  appendWaveformFailure(entry) {
    if (!this.waveformFailureLogPath) return;
    const targetPath = this.waveformFailureLogPath;
    const persistentEntry = sanitizeWaveformFailureForDisk(entry);
    return this.queueWaveformFailureLogWrite(async () => {
      await fs.mkdir(path.dirname(targetPath), {recursive: true});
      await fs.appendFile(targetPath, `${JSON.stringify(persistentEntry)}\n`, 'utf8');
    });
  }

  queueWaveformFailureLogWrite(operation) {
    const queued = this.waveformFailureLogWritePromise
      .catch(() => {})
      .then(operation);
    this.waveformFailureLogWritePromise = queued.catch((error) => {
      this.errors.push({timestamp: new Date().toISOString(), port: 'waveform-log', message: error.message});
    });
    return queued;
  }

  forceRefresh() {
    return {refreshed: this.scheduleDbTrackData(true)};
  }

  setWaveformMode(mode) {
    const next = normalizeWaveformMode(mode);
    if (this.options.waveformMode !== next) {
      this.options.waveformMode = next;
      this.scheduleDbTrackData();
    }
    return this.getVjState();
  }

  goPassive(reason = '') {
    if (!this.running && !this.startPromise && !this.options.virtualCdjEnabled) return this.getVjState();
    this.virtualCdj?.stop();
    this.options.monitorMode = 'passive';
    this.options.virtualCdjEnabled = false;
    this.trackQueue.clear();
    for (const [id, request] of this.dbRequests) {
      if (request.state === 'pending') this.dbRequests.delete(id);
    }
    this.linkWarning = reason;
    this.linkHealth.event(reason ? 'warn' : 'info', reason || '已切回被动监听，停止主动读取');
    this.emitState();
    return this.getVjState();
  }

  linkDiagnostics() {
    const probe = this.virtualCdj?.getState() || this.lastProbeCounts;
    const health = this.linkHealth.snapshot(this);
    const link = this.linkAtStop || this.getLinkStatus();
    const {borrowers, held} = this.sharedMedia;
    const sources = new Set([...borrowers.values(), ...held.keys()]);
    return {
      ...health,
      mode: link.mode,
      traffic: {
        startedMode: this.startedMode || 'passive',
        startupPackets: probe?.startupSent || 0,
        keepAlivePackets: probe?.sent || 0,
        dbCommands: this.linkHealth.dbCommands,
        cancelledReads: Math.max(0, health.reads - health.active - health.successes - health.failures),
        recentCommands: this.linkHealth.recentCommands.map(entry => ({...entry})),
        protectedSources: [...(link.protectedSources || [])],
        sharedMedia: [...sources].map(source => ({
          source,
          borrowers: [...borrowers].filter(([, owner]) => owner === source).map(([id]) => id),
          pendingDepartures: [...(held.get(source)?.leaving || [])]
        }))
      }
    };
  }

  getLinkStatus() {
    const probe = this.virtualCdj?.getState();
    if (!this.running || !probe?.enabled) {
      return {mode: 'passive', ready: !this.linkWarning, message: this.linkWarning || '只接收广播，曲名、波形和时间可能缺失。'};
    }
    let message = probe.reason || `完整监看 · 虚拟碟机 ${probe.deviceId} 号`;
    if (this.trackQueue.paused) message = '部分曲库连续无响应，已暂停读取。请在 30 秒后手动刷新。';
    const protectedSources = this.protectedSources();
    if (protectedSources.length) message = protectedSources.join('、') + ' 号共享介质保护中 · 已暂停该来源的曲库读取';
    const refreshAllowed = !protectedSources.length || [...this.trackQueue.tracks.values()]
      .some(track => !protectedSources.includes(track.options.targetPlayer));
    return {mode: 'full', ready: probe.ready, message, protectedSources, refreshAllowed};
  }

  protectedSources() {
    const ids = new Set([...this.sharedMedia.held.keys(), ...this.sharedMedia.borrowers.values()]);
    return this.withSourceAliases([...ids].filter(id => this.sharedMedia.blocked(id, this.statuses)));
  }

  withSourceAliases(ids) {
    // Two player numbers can point at one physical database endpoint.
    const hosts = new Set(ids.map(id => this.devices.get(id)?.ip).filter(Boolean));
    const result = new Set(ids);
    for (const [id, device] of this.devices) if (hosts.has(device.ip)) result.add(id);
    return [...result].sort((a, b) => a - b);
  }

  async exportJson(filePath) {
    const state = this.getVjState();
    await fs.writeFile(filePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  }

  async exportTcnetCapture(filePath) {
    await fs.writeFile(filePath, this.getTcnetCaptureJsonl(), 'utf8');
  }

  getTcnetCaptureJsonl() {
    const lines = this.tcnetCapture
      .slice()
      .reverse()
      .map((entry) => JSON.stringify(entry))
      .join('\n');
    return lines ? `${lines}\n` : '';
  }

  getState(options = {}) {
    const eventLimit = normalizeLimit(options.eventLimit, MAX_EVENTS);
    const waveformPointLimit = normalizeLimit(options.waveformPointLimit, 0);
    return {
      running: this.running,
      linkStatus: this.getLinkStatus(),
      linkHealth: this.linkHealth.snapshot(this),
      startedAt: this.startedAt,
      options: this.options,
      packetCounters: this.packetCounters,
      devices: Array.from(this.devices.values()).sort((a, b) => a.id - b.id),
      statuses: Array.from(this.statuses.values()).sort((a, b) => a.deviceId - b.deviceId),
      mediaSlots: Array.from(this.mediaSlots.values()).sort((a, b) => {
        if (a.deviceId !== b.deviceId) return a.deviceId - b.deviceId;
        return a.slot - b.slot;
      }),
      tcnetNodes: Array.from(this.tcnetNodes.values()).sort((a, b) => a.nodeId - b.nodeId),
      tcnetLayers: Array.from(this.tcnetLayers.values()).sort((a, b) => a.id - b.id),
      tcnetCapture: this.getTcnetCaptureEntries(80),
      metadata: Array.from(this.metadata.values()).sort((a, b) => (a.layerId || 0) - (b.layerId || 0)),
      cues: Array.from(this.cues.values()).sort((a, b) => (a.layerId || 0) - (b.layerId || 0)),
      beatGrids: Array.from(this.beatGrids.values()).sort((a, b) => (a.layerId || 0) - (b.layerId || 0)),
      artwork: Array.from(this.artwork.values()).sort((a, b) => (a.layerId || 0) - (b.layerId || 0)),
      waveforms: this.getWaveformsForState(waveformPointLimit).sort((a, b) => {
        if (a.layerId !== b.layerId) return a.layerId - b.layerId;
        const kindCompare = String(a.kind || '').localeCompare(String(b.kind || ''));
        if (kindCompare !== 0) return kindCompare;
        return String(a.style || '').localeCompare(String(b.style || ''));
      }),
      dbRequests: Array.from(this.dbRequests.values()).sort((a, b) => {
        if ((a.deviceId || 0) !== (b.deviceId || 0)) return (a.deviceId || 0) - (b.deviceId || 0);
        return String(a.key || '').localeCompare(String(b.key || ''));
      }),
      bridge: this.bridge.getState(),
      virtualCdj: this.virtualCdj ? this.virtualCdj.getState() : {enabled: false},
      events: this.events.slice(0, eventLimit),
      errors: this.errors.slice(-12),
      waveformFailures: this.getWaveformFailureState(50)
    };
  }

  getWaveformsForState(pointLimit) {
    return Array.from(this.waveforms.values()).map((waveform) => cloneWaveformForState(waveform, pointLimit));
  }

  getVjState(options = {}) {
    const waveformPointLimit = normalizeLimit(options.waveformPointLimit, DESKTOP_WAVEFORM_POINT_LIMIT);
    const includeHeavy = options.includeHeavy !== false;
    return {
      profile: 'vj',
      running: this.running,
      linkStatus: this.getLinkStatus(),
      linkHealth: this.linkHealth.snapshot(this),
      startedAt: this.startedAt,
      heavyRevision: this.heavyRevision,
      interface: {
        id: this.options.interfaceId || 'all',
        address: this.options.interfaceAddress || '0.0.0.0'
      },
      outputs: this.bridge.getState(),
      decks: this.getVjDecks(waveformPointLimit, includeHeavy),
      health: {
        ok: this.errors.length === 0,
        errors: this.errors.slice(-3),
        waveformFailures: this.getWaveformFailureState(8),
        tcnetCapture: this.getTcnetCaptureState(8)
      }
    };
  }

  getTcnetCaptureState(limit = 8) {
    return {
      total: this.tcnetCapture.length,
      recent: this.getTcnetCaptureEntries(limit)
    };
  }

  getTcnetCaptureEntries(limit = 20) {
    return this.tcnetCapture.slice(0, limit).map((entry) => {
      const {rawHex, ...summary} = entry;
      return summary;
    });
  }

  getWaveformFailureState(limit = 20) {
    return {
      total: this.waveformFailureCount,
      path: this.waveformFailureLogPath || '',
      recent: this.waveformFailures.slice(-limit)
    };
  }

    getVjDecks(waveformPointLimit, includeHeavy = true) {
      const nowMs = Date.now();
      const devices = Array.from(this.devices.values()).filter((item) => isRecentProlinkRecord(item, nowMs));
      const statuses = Array.from(this.statuses.values()).filter((item) => isRecentProlinkRecord(item, nowMs));
      const layers = Array.from(this.tcnetLayers.values());
      const metadata = Array.from(this.metadata.values());
      const cues = includeHeavy ? Array.from(this.cues.values()) : [];
      const beatGrids = Array.from(this.beatGrids.values());
      const waveforms = includeHeavy ? this.getWaveformsForState(waveformPointLimit) : [];
      const protectedSources = this.options.monitorMode === 'full' ? this.protectedSources() : [];
      const dbRequests = Array.from(this.dbRequests.values());
      const waveformsByDeck = buildWaveformGroups(waveforms);
      const metadataByDeck = new Map(metadata.map((item) => [Number(item.layerId || item.deviceId), item]));
      const cuesByDeck = new Map(cues.map((item) => [Number(item.layerId || item.deviceId), item]));
      const beatGridByDeck = new Map(beatGrids.map((item) => [Number(item.layerId || item.deviceId), item]));
      const dbRequestByDeck = new Map(dbRequests.map((item) => [Number(item.deviceId), item]));
      const ids = new Set([1, 2, 3, 4]);

      for (const device of devices) if (device.id >= 1 && device.id <= 4) ids.add(Number(device.id));
      for (const status of statuses) if (status.deviceId >= 1 && status.deviceId <= 4) ids.add(Number(status.deviceId));

      return Array.from(ids)
        .filter((id) => Number.isFinite(id) && id >= 1 && id <= 4)
        .sort((a, b) => a - b)
        .map((id) => {
          const device = devices.find((item) => Number(item.id) === id) || null;
          const status = statuses.find((item) => Number(item.deviceId) === id) || {};
          const prolinkConnected = Boolean(device || status.deviceId);
          const layer = layers.find((item) => Number(item.id || item.layerId) === id) || {};
          const deckLayer = prolinkConnected ? layer : {};
          const rawMeta = metadataByDeck.get(id) || null;
          const rawWaveforms = waveformsByDeck.get(id) || [];
          const rawCues = cuesByDeck.get(id) || null;
          const rawBeatGrid = beatGridByDeck.get(id) || null;
          const meta = dataMatchesDeckTrack(rawMeta, status) ? rawMeta : {};
          const deckWaveforms = rawWaveforms.filter((item) => dataMatchesDeckTrack(item, status));
          const waveform = chooseWaveform(deckWaveforms);
          const cueList = dataMatchesDeckTrack(rawCues, status) ? slimCueList(rawCues) : null;
          const matchingBeatGrid = dataMatchesDeckTrack(rawBeatGrid, status) ? rawBeatGrid : null;
          const beatGrid = includeHeavy && matchingBeatGrid ? slimBeatGrid(matchingBeatGrid) : null;
          const dbRequest = trackReferenceKey(status) ? slimDbRequest(dbRequestByDeck.get(id)) : null;
          const totalMs = firstNumber(
            status.trackLengthMs,
            status.totalTimeMs,
            status.durationMs,
            meta.trackLengthMs,
            waveform?.totalTimeMs,
            deckLayer.trackLengthMs,
            deckLayer.totalTimeMs
          );
          const timing = this.computeStatusTiming(status, {
            nowMs,
            beatGrid: matchingBeatGrid,
            totalMs
          });
          const rawState = prolinkConnected
            ? status.playStateName || deckLayer.stateName || (status.lastBeatPacket ? 'Beat' : device ? 'Linked' : 'No Link')
            : 'No Link';

          const trackKey = trackReferenceKey(status);
          const deck = {
            id,
            trackKey,
            connected: prolinkConnected,
            name: device?.name || `Deck ${id}`,
            title: meta.title || status.title || status.trackTitle || deckLayer.title || '',
            artist: meta.artist || status.artist || deckLayer.artist || '',
            key: meta.key || status.key || '',
            bpm: firstNumber(status.effectiveBpm, deckLayer.bpm, status.trackBpm, meta.tempo),
            pitchPercent: firstNumber(status.precisePitchPercent, status.effectivePitch, status.sliderPitch, deckLayer.speedPercent),
            state: rawState,
            stateLabel: statusNameZh(rawState),
            playing: Boolean(status.isPlayingFlag) || ['Playing', 'Looping', 'Beat'].includes(rawState),
            master: Boolean(status.isMaster || deckLayer.syncMaster),
            onAir: Boolean(status.isOnAir || deckLayer.onAir),
            sync: Boolean(status.isSync),
            beatInMeasure: firstNumber(deckLayer.beatMarker, status.beatInMeasure),
            beatNumber: firstNumber(status.beat, deckLayer.beatNumber),
            elapsedMs: timing.elapsedMs,
            remainingMs: timing.remainingMs,
            totalMs: timing.totalMs,
            progress: timing.progress,
            timecode: timing.timecode,
            timecodeFrame: timing.frame,
            timingSource: timing.source,
            timingSourceAgeMs: timing.sourceAgeMs,
            timingStale: timing.stale,
            timingValid: timing.elapsedMs !== null,
            readDeferred: protectedSources.includes(status.trackDeviceId),
            db: dbRequest
          };
          if (includeHeavy) {
            deck.waveform = waveform ? {...waveform, playheadRatio: timing.progress} : null;
            deck.waveforms = deckWaveforms;
            deck.cues = cueList;
            deck.beatGrid = beatGrid;
          }
          return deck;
        });
    }

  getListenPorts() {
    const ports = [PORTS.announce, PORTS.beat, PORTS.status];
    if (this.options.tcnetEnabled) {
      ports.push(TCNET_PORTS.control, TCNET_PORTS.time, TCNET_PORTS.sync, ...TCNET_PASSIVE_UNICAST_PORTS);
      if (this.options.tcnetNodeEnabled) ports.push(this.options.tcnetUnicastPort);
    }
    return Array.from(new Set(ports));
  }

  bindPort(port) {
    return new Promise((resolve, reject) => {
      // Do not compete with another DJ application's unicast listener.
      const linkPort = [PORTS.announce, PORTS.beat, PORTS.status].includes(port);
      const socket = dgram.createSocket({type: 'udp4', reuseAddr: !linkPort});

      socket.on('message', (message, remote) => {
        this.handleMessage(port, message, remote);
      });

      socket.once('error', (error) => {
        try { socket.close(); } catch { /* Bind may already have closed it. */ }
        if (linkPort && error.code === 'EADDRINUSE') {
          error.message = 'UDP ' + port + ' 已被其他软件占用，未启动监听。请勿在演出时关闭正在使用的 DJ 软件。';
        }
        this.errors.push({
          timestamp: new Date().toISOString(),
          port,
          message: error.message
        });
        reject(error);
      });

      socket.bind({port, address: '0.0.0.0', exclusive: linkPort}, () => {
        socket.removeAllListeners('error');
        socket.on('error', (error) => {
          this.errors.push({
            timestamp: new Date().toISOString(),
            port,
            message: error.message
          });
          this.scheduleEmit();
        });
        this.sockets.set(port, socket);
        resolve();
      });
    });
  }

  sendTcnetPacketFromPort(message, target = {}, localPort) {
    const socket = this.sockets.get(Number(localPort));
    const port = Number(target.port || 0);
    const host = target.host || target.address || '';
    if (!socket || !port || !host) return false;
    socket.send(message, port, host, (error) => {
      if (error) {
        this.errors.push({timestamp: new Date().toISOString(), port: localPort, message: error.message});
        this.scheduleEmit();
      }
    });
    return true;
  }

  handleMessage(localPort, message, remote) {
    if (this.stopping || this.stopRequested) return;
    const tcnetUnicastPort = this.options.tcnetUnicastPort || TCNET_PORTS.defaultUnicast;
    const isTcnet =
      localPort === TCNET_PORTS.control ||
      localPort === TCNET_PORTS.time ||
      localPort === TCNET_PORTS.sync ||
      localPort === tcnetUnicastPort ||
      TCNET_PASSIVE_UNICAST_PORTS.includes(localPort);
    if (!isTcnet) {
      const {interfaceAddress, interfaceNetmask} = this.options;
      if (interfaceNetmask && !sameSubnet(remote.address, interfaceAddress, interfaceNetmask)) return;
      if (localPort === PORTS.announce) this.virtualCdj?.handlePacket(message, remote);
    }
    const packet = isTcnet ? parseTcnetPacket(message, {
      localPort,
      address: remote.address,
      sourcePort: remote.port
    }) : parsePacket(message, {
      localPort,
      address: remote.address,
      sourcePort: remote.port
    });

    if (!isTcnet && remote.address === this.options.interfaceAddress) {
      // Other software on this host may occupy a player ID. Never count it
      // as a physical deck or give its traffic to the database reader.
      this.virtualCdj?.reserve(packet.status?.deviceId || packet.beat?.deviceId);
      return;
    }

    this.packetCounters.total += 1;
    this.packetCounters.byPort[String(localPort)] = (this.packetCounters.byPort[String(localPort)] || 0) + 1;
    if (packet.valid) this.packetCounters.valid += 1;
    else this.packetCounters.invalid += 1;

    if (isTcnet) {
      this.recordTcnetCapture(packet, message);
      this.updateTcnet(packet);
    }
    else {
      this.linkHealth.observePacket(packet);
      if (packet.valid && this.virtualCdj?.enabled) {
        this.reservePlaybackIds(packet.status || packet.beat);
      }
      if (packet.device) this.upsertDevice(packet.device, packet);
      if (packet.status) this.upsertStatus(packet.status, packet);
      if (packet.beat) this.upsertBeat(packet.beat, packet);
      if (packet.media) this.upsertMedia(packet.media, packet);
    }

    this.events.unshift(toEvent(packet));
    if (this.events.length > MAX_EVENTS) this.events.length = MAX_EVENTS;
    this.scheduleEmit();
  }

  upsertDevice(device, packet) {
    // Never follow a database address different from the announcing peer.
    if (device.ip !== packet.source) return;
    const old = this.devices.get(device.id);
    if (old && old.ip !== device.ip && isRecentProlinkRecord(old) && device.id >= 1 && device.id <= 6) {
      this.virtualCdj?.withdraw('发现重复的实体播放器编号，已转为只监听');
    }
    this.devices.set(device.id, {...device, lastSeen: packet.timestamp, source: packet.source});
    this.scheduleDbTrackData();
  }

  upsertStatus(status, packet) {
    const previous = this.statuses.get(status.deviceId) || {};
    if (isLateStatus(previous, status)) {
      if (this.options.monitorMode === 'full') this.guardSharedActivity(status, true);
      return;
    }
    const previousTrackKey = trackReferenceKey(previous);
    const nextTrackKey = trackReferenceKey(status);
    const trackChanged = previousTrackKey !== nextTrackKey;
    if (this.options.monitorMode === 'full') {
      const source = this.devices.get(previous.trackDeviceId);
      const key = dbTrackDataKey(previous, source?.ip);
      if (key && status.playState !== 0 && (!nextTrackKey || (status.playState === 2 && !trackChanged))) {
        this.trackQueue.remember(status.deviceId, key);
      }
      if (status.playState === 0) this.trackQueue.forget(status.deviceId);
    }
    const base = trackChanged ? clearStatusTrackFields(previous) : previous;
    if (trackChanged) {
      this.timingValidity.delete(status.deviceId);
      this.clearDeckTrackData(status.deviceId);
      this.dbRequests.delete(status.deviceId);
    }
    this.statuses.set(status.deviceId, {
      ...base,
      ...status,
      lastStatusSeen: packet.timestamp,
      beatLastSeen: chooseBeatLastSeen(base, status, packet.timestamp),
      lastSeen: packet.timestamp,
      source: packet.source
    });
    const next = this.statuses.get(status.deviceId);
    if (this.options.monitorMode === 'full') {
      const before = new Set(this.sharedMedia.held.keys());
      this.sharedMedia.observe(next, this.statuses);
      for (const id of this.sharedMedia.held.keys()) {
        if (!before.has(id)) this.linkHealth.event('warn', id + ' 号共享介质忙，暂停该来源所有曲库读取');
      }
      for (const id of before) {
        if (!this.sharedMedia.held.has(id)) this.linkHealth.event('info', id + ' 号共享介质保护结束');
      }
      if (next.isEmergencyMode) this.goPassive('播放器进入紧急模式，已停止虚拟播放器和全部曲库读取');
    }
    this.publishCanonicalStatus(next);
    this.scheduleDbTrackData();
  }

  upsertBeat(beat, packet) {
    if (!beat.deviceId) return;
    const previous = this.statuses.get(beat.deviceId) || {};
    const next = {
      ...previous,
      deviceId: beat.deviceId,
      trackBpm: beat.trackBpm ?? previous.trackBpm,
      beatInMeasure: beat.beatInMeasure ?? previous.beatInMeasure,
      positionMs: beat.positionMs ?? previous.positionMs,
      positionLastSeen: beat.positionMs !== undefined && beat.positionMs !== null ? packet.timestamp : previous.positionLastSeen,
      trackLengthMs: beat.trackLengthMs ?? previous.trackLengthMs,
      trackLengthSeconds: beat.trackLengthSeconds ?? previous.trackLengthSeconds,
      effectiveBpm: beat.effectiveBpm ?? previous.effectiveBpm,
      precisePitchPercent: beat.pitchPercent ?? previous.precisePitchPercent,
      playStateName: previous.playStateName || 'Beat',
      lastBeatPacket: beat,
      // A beat pulse carries the bar position, not an absolute beat number.
      // Correlate it only when a new numbered status arrives.
      lastBeatPulse: beat.packetType === 0x28
        ? {at: packet.timestamp, beatInMeasure: beat.beatInMeasure} : previous.lastBeatPulse,
      lastPrecisePacket: beat.packetType === 0x0b ? beat : previous.lastPrecisePacket,
      lastSeen: packet.timestamp,
      source: packet.source
    };
    this.statuses.set(beat.deviceId, next);
    if (this.options.monitorMode === 'full' && Number.isFinite(beat.positionMs) &&
        Number.isFinite(previous.positionMs) && beat.positionMs !== previous.positionMs) {
      this.guardSharedActivity(next);
    }
    this.publishCanonicalStatus(next);
  }

  guardSharedActivity(status, late = false) {
    const blocked = this.sharedMedia.observeActivity(status, late);
    const reason = late ? '收到乱序忙碌状态' : '播放位置变化';
    for (const id of blocked) this.linkHealth.event('warn', id + ' 号共享介质' + reason + '，已暂停读取');
    if (blocked.length) this.scheduleDbTrackData();
  }

  publishCanonicalStatus(status, nowMs = Date.now()) {
    const timing = this.computeStatusTiming(status, {nowMs});
    const deviceId = Number(status?.deviceId || 0);
    if (deviceId) this.timingValidity.set(deviceId, timing.elapsedMs !== null);
    this.bridge.publishStatus(status, timing);
    return timing;
  }

  startTimingWatchdog() {
    this.stopTimingWatchdog();
    this.timingWatchdogTimer = setInterval(() => this.runTimingWatchdog(), TIMING_WATCHDOG_INTERVAL_MS);
  }

  stopTimingWatchdog() {
    if (this.timingWatchdogTimer) clearInterval(this.timingWatchdogTimer);
    this.timingWatchdogTimer = null;
  }

  runTimingWatchdog(nowMs = Date.now()) {
    if (!this.running || this.stopping) return;
    let timingChanged = false;
    for (const status of this.statuses.values()) {
      const deviceId = Number(status?.deviceId || 0);
      if (!deviceId) continue;
      const computed = this.computeStatusTiming(status, {nowMs});
      const timing = isRecentProlinkRecord(status, nowMs) ? computed : unavailableTiming(computed);
      const valid = timing.elapsedMs !== null;
      const previousValid = this.timingValidity.get(deviceId);
      if (previousValid === undefined) {
        this.timingValidity.set(deviceId, valid);
        continue;
      }
      if (previousValid === valid) continue;
      this.timingValidity.set(deviceId, valid);
      this.bridge.publishStatus(status, timing);
      timingChanged = true;
    }

    const hasLiveRecords = this.statuses.size > 0 || this.devices.size > 0;
    const periodicStateDue = hasLiveRecords && nowMs - this.lastWatchdogStateEmittedAt >= WATCHDOG_STATE_EMIT_INTERVAL_MS;
    if (timingChanged || periodicStateDue) {
      this.lastWatchdogStateEmittedAt = nowMs;
      this.scheduleDbTrackData();
      this.emitState();
    }
  }

  computeStatusTiming(status, options = {}) {
    const nowMs = options.nowMs ?? Date.now();
    const deviceId = Number(status?.deviceId || 0);
    const beatGrid = options.beatGrid !== undefined
      ? options.beatGrid
      : Array.from(this.beatGrids.values()).find((item) =>
        Number(item.layerId || item.deviceId) === deviceId && dataMatchesDeckTrack(item, status)
      ) || null;
    const metadata = Array.from(this.metadata.values()).find((item) =>
      Number(item.layerId || item.deviceId) === deviceId && dataMatchesDeckTrack(item, status)
    ) || null;
    const waveform = Array.from(this.waveforms.values()).find((item) =>
      Number(item.layerId || item.deviceId) === deviceId && dataMatchesDeckTrack(item, status) && firstNumber(item.totalTimeMs) !== null
    ) || null;
    const totalMs = firstNumber(
      options.totalMs,
      status?.trackLengthMs,
      status?.totalTimeMs,
      status?.durationMs,
      metadata?.trackLengthMs,
      waveform?.totalTimeMs
    );
    const timing = computeDeckTiming({
      ...status,
      trackKey: trackReferenceKey(status)
    }, beatGrid, {
      nowMs,
      fps: this.options.timecodeFps,
      // The UI offset compensates the physical LTC audio path only.
      offsetMs: 0,
      totalMs
    });

    if (timing.elapsedMs !== null && timing.source !== 'hold') {
      status.lastCanonicalElapsedMs = timing.elapsedMs;
      status.lastCanonicalSeen = nowMs;
    }
    return timing;
  }

  scheduleDbTrackData(refresh = false) {
    if (!this.running || this.stopping || this.stopRequested || this.options.monitorMode !== 'full') return 0;
    const probe = this.virtualCdj?.getState();
    if (!probe?.enabled || !probe.ready) return 0;

    const wanted = new Map();
    const now = Date.now();
    for (const status of this.statuses.values()) {
      if (!trackReferenceKey(status) || status.playState === 2) continue;
      const targetPlayer = status.trackDeviceId;
      const source = this.devices.get(targetPlayer);
      if (!this.canReadSource(status, source, now)) continue;
      if (source.ip === this.options.interfaceAddress || targetPlayer === probe.deviceId) continue;

      // Use an observed, free standard number on legacy players. Only the
      // known flexible models allow the same-number database convention.
      let posingPlayer = probe.deviceId;
      if (posingPlayer > 4 && targetPlayer <= 15) {
        if (!isFlexiblePlayer(source.name)) continue;
        posingPlayer = targetPlayer;
      }
      const key = dbTrackDataKey(status, source.ip);
      if (!wanted.has(key)) {
        wanted.set(key, {
          host: source.ip,
          decks: [],
          options: {
            targetPlayer, posingPlayer, slot: status.trackSlot, trackType: status.trackType,
            trackId: status.trackId, localAddress: this.options.interfaceAddress, timeoutMs: DB_REQUEST_TIMEOUT_MS
          }
        });
      }
      wanted.get(key).decks.push(status.deviceId);
    }
    const shared = new Set(this.withSourceAliases([...this.sharedMedia.borrowers.values()]));
    const blocked = new Set(this.protectedSources());
    for (const entry of wanted.values()) {
      entry.shared = shared.has(entry.options.targetPlayer);
      entry.blocked = blocked.has(entry.options.targetPlayer);
      if (entry.blocked) {
        for (const id of entry.decks) {
          if (this.dbRequests.get(id)?.state === 'pending') this.dbRequests.delete(id);
        }
      }
    }
    return this.trackQueue.sync(wanted, this.options.waveformMode, refresh);
  }

  isCurrentDbTrackData(status, key) {
    const current = this.statuses.get(status?.deviceId);
    if (!current || trackReferenceKey(current) !== trackReferenceKey(status)) return false;
    const source = this.devices.get(current.trackDeviceId);
    return this.canReadSource(current, source) && dbTrackDataKey(current, source.ip) === key;
  }

  canReadSource(status, source, now = Date.now()) {
    if (!source?.ip || source.type === 3 || !isRecentProlinkRecord(source, now)) return false;
    if (!isRecentProlinkRecord(status, now) || now - Date.parse(status.lastStatusSeen) > PROLINK_CONNECTION_STALE_MS) return false;
    return !status.isEmergencyMode && !this.statuses.get(status.trackDeviceId)?.isEmergencyMode;
  }

  handleTrackRead(track, state, decks, error) {
    if (!this.running || this.stopRequested) return;
    this.linkHealth.observeRead(track, state, error);
    const {data, host, key} = track;
    for (const id of decks) {
      const status = this.statuses.get(id);
      if (!status || !this.isCurrentDbTrackData(status, key)) continue;
      this.markDbRequest(key, status, {
        stage: 'metadata-waveform', state: state === 'partial' ? 'failed' : state, host, posingPlayer: track.options.posingPlayer,
        message: error?.message || '', dbPort: data?.dbPort, title: data?.metadata?.title || '',
        waveformCount: data?.waveforms?.length || 0, beatCount: data?.beatGrid?.beatCount || 0,
        cueCount: data?.cues?.cueCount || 0
      });
      if (state === 'ready') {
        this.clearDeckTrackData(id);
        this.applyDbTrackData(status, data, key);
      } else if (state === 'partial') {
        this.applyDbTrackData(status, track.partial, key);
      } else if (error) {
        if (error.partialData) this.applyDbTrackData(status, error.partialData, key);
        this.recordWaveformFailure('db-request-error', status, {
          stage: 'metadata-waveform', host, dbKey: key, message: error.message
        });
      }
    }
    if (error) this.errors.push({timestamp: new Date().toISOString(), port: 'dbserver', message: error.message});
    this.scheduleEmit();
  }

  applyDbCueData(status, data, key) {
    if (!data.cues?.cues) return;
    this.cues.set(String(status.deviceId), {
      ...data.cues,
      id: status.deviceId,
      layerId: status.deviceId,
      deviceId: status.deviceId,
      trackId: status.trackId,
      trackDeviceId: status.trackDeviceId,
      trackSlot: status.trackSlot,
      trackType: status.trackType,
      dbKey: key,
      dbPort: data.dbPort,
      source: status.source,
      lastSeen: new Date().toISOString()
    });
    this.markHeavyChanged();
    this.scheduleEmit(true);
  }

  markDbRequest(key, status, update) {
    this.dbRequests.set(status.deviceId, {
      ...update,
      key,
      deviceId: status.deviceId,
      trackId: status.trackId,
      trackDeviceId: status.trackDeviceId,
      trackSlot: status.trackSlot,
      trackType: status.trackType,
      updatedAt: new Date().toISOString()
    });
  }

  applyDbTrackData(status, data, key) {
    const metadata = data.metadata ? {
      ...data.metadata,
      id: status.deviceId,
      layerId: status.deviceId,
      deviceId: status.deviceId,
      trackId: status.trackId,
      trackDeviceId: status.trackDeviceId,
      trackSlot: status.trackSlot,
      trackType: status.trackType,
      source: status.source,
      dbKey: key,
      dbPort: data.dbPort,
      artworkId: data.artwork?.id || data.metadata?.artworkId || 0,
      hasArtwork: Boolean(data.artwork?.dataUrl),
      lastSeen: new Date().toISOString()
    } : null;

    if (metadata) {
      this.metadata.set(`db:${status.deviceId}`, metadata);
      const previous = this.statuses.get(status.deviceId) || {};
      this.statuses.set(status.deviceId, {
        ...previous,
        title: metadata.title || previous.title,
        artist: metadata.artist ?? previous.artist,
        album: metadata.album ?? previous.album,
        key: metadata.key ?? previous.key,
        artworkId: metadata.artworkId || previous.artworkId,
        hasArtwork: metadata.hasArtwork || previous.hasArtwork,
        trackLengthMs: metadata.trackLengthMs || previous.trackLengthMs
      });
    }

    if (data.cues?.cues) this.applyDbCueData(status, data, key);

    if (data.beatGrid?.beats) {
      this.beatGrids.set(String(status.deviceId), {
        ...data.beatGrid,
        id: status.deviceId,
        layerId: status.deviceId,
        deviceId: status.deviceId,
        trackId: status.trackId,
        dbKey: key,
        dbPort: data.dbPort,
        source: status.source,
        lastSeen: new Date().toISOString()
      });
    }

    if (data.artwork?.dataUrl) {
      this.artwork.set(String(status.deviceId), {
        ...data.artwork,
        layerId: status.deviceId,
        deviceId: status.deviceId,
        trackId: status.trackId,
        dbKey: key,
        dbPort: data.dbPort,
        source: status.source,
        lastSeen: new Date().toISOString()
      });
    }

    const dbWaveforms = Array.isArray(data.waveforms) && data.waveforms.length ? data.waveforms : [data.waveform].filter(Boolean);
    const preciseTrackLengthMs = dbWaveforms.find((waveform) => waveform?.totalTimeMs)?.totalTimeMs || null;
    if (preciseTrackLengthMs) {
      const previous = this.statuses.get(status.deviceId) || {};
      this.statuses.set(status.deviceId, {
        ...previous,
        trackLengthMs: previous.trackLengthMs || preciseTrackLengthMs,
        waveformTrackLengthMs: preciseTrackLengthMs
      });
    }

    let storedWaveformCount = 0;
    for (const waveform of dbWaveforms) {
      if (!waveform?.points?.length) {
        this.recordWaveformFailure('db-empty-waveform-points', status, {
          stage: 'metadata-waveform',
          dbKey: key,
          dbPort: data.dbPort,
          waveformKind: waveform?.kind,
          waveformStyle: waveform?.style,
          pointCount: waveform?.pointCount || waveform?.points?.length || 0,
          waveformCount: dbWaveforms.length,
          message: 'Waveform entry contained no renderable points'
        });
        continue;
      }
      const waveformKey = `${status.deviceId}:${waveform.kind || 'wave'}:${waveform.style || 'dbserver'}`;
      this.waveforms.set(waveformKey, {
        ...waveform,
        layerId: status.deviceId,
        deviceId: status.deviceId,
        trackId: status.trackId,
        trackDeviceId: status.trackDeviceId,
        trackSlot: status.trackSlot,
        trackType: status.trackType,
        source: status.source,
        dbKey: key,
        dbPort: data.dbPort,
        lastSeen: new Date().toISOString()
      });
      storedWaveformCount += 1;
    }

    if (!storedWaveformCount) {
      this.recordWaveformFailure('db-no-usable-waveform', status, {
        stage: 'metadata-waveform',
        dbKey: key,
        dbPort: data.dbPort,
        waveformCount: dbWaveforms.length,
        message: dbWaveforms.length ? 'No returned waveform had renderable points' : 'CDJ returned metadata but no waveform payload'
      });
    }

    const currentStatus = this.statuses.get(status.deviceId);
    if (currentStatus) this.publishCanonicalStatus(currentStatus);
    this.markHeavyChanged();
    this.scheduleEmit(true);
  }

  clearDeckTrackData(deviceId) {
    const id = Number(deviceId);
    for (const [key, item] of this.metadata.entries()) {
      if (Number(item.layerId || item.deviceId) === id) this.metadata.delete(key);
    }
    for (const key of Array.from(this.cues.keys())) {
      if (Number(key) === id) this.cues.delete(key);
    }
    for (const key of Array.from(this.beatGrids.keys())) {
      if (Number(key) === id) this.beatGrids.delete(key);
    }
    for (const key of Array.from(this.artwork.keys())) {
      if (Number(key) === id) this.artwork.delete(key);
    }
    for (const key of Array.from(this.waveforms.keys())) {
      if (key.startsWith(`${id}:`)) this.waveforms.delete(key);
    }
    for (const key of Array.from(this.waveformChunks.keys())) {
      if (key.startsWith(`${id}:`)) this.waveformChunks.delete(key);
    }
    this.markHeavyChanged();
  }

  markHeavyChanged() {
    this.heavyRevision = (this.heavyRevision + 1) % Number.MAX_SAFE_INTEGER;
  }

  upsertMedia(media, packet) {
    const key = `${media.deviceId}:${media.slot}`;
    const previous = this.mediaSlots.get(key);
    this.mediaSlots.set(key, {
      ...media,
      lastSeen: packet.timestamp,
      source: packet.source
    });
    // Space and library counts can change on the same drive. Only discard
    // loaded data on a change of identity, not on every slot announcement.
    if (!previous || ['name', 'createdDate', 'totalBytes'].every(field => previous[field] === media[field])) return;
    this.trackQueue.forgetMedia(media.deviceId, media.slot);
    for (const [id, status] of this.statuses) {
      if (status.trackDeviceId !== media.deviceId || status.trackSlot !== media.slot) continue;
      this.clearDeckTrackData(id);
      this.dbRequests.delete(id);
      // Preserve playback and ownership for the guard. Wait for a new
      // track status even if the replacement has exactly the same track ID.
      const next = {...clearStatusTrackFields(status), trackId: 0, beat: null, beatNumber: null};
      this.statuses.set(id, next);
      this.publishCanonicalStatus(next);
    }
    this.scheduleDbTrackData();
  }

  updateTcnet(packet) {
    if (typeof this.bridge.observeTcnetPacket === 'function') this.bridge.observeTcnetPacket(packet);

    if (packet.tcnetNode) {
      this.upsertTcnetNode(packet.tcnetNode, packet);
      return;
    }

    if (packet.tcnetNodeOut) {
      this.tcnetNodes.delete(packet.tcnetNodeOut.nodeId);
      return;
    }

    if (packet.tcnetStatus?.layers) {
      for (const layer of packet.tcnetStatus.layers) {
        this.upsertTcnetLayer({
          ...layer,
          nodeId: packet.common?.nodeId,
          sourceName: packet.common?.nodeName,
          listenerPort: packet.tcnetStatus.listenerPort
        }, packet);
      }
      return;
    }

    if (packet.tcnetTime?.layers) {
      for (const layer of packet.tcnetTime.layers) this.upsertTcnetLayer(layer, packet);
      return;
    }

    const data = packet.tcnetData;
    if (!data) return;

    if (data.metrics) {
      this.upsertTcnetLayer(data.metrics, packet);
      return;
    }

    if (data.metadata) {
      const metadata = {
        ...data.metadata,
        dataTypeName: data.dataTypeName,
        lastSeen: packet.timestamp,
        source: packet.source
      };
      this.metadata.set(metadataKey(metadata), metadata);
      this.upsertTcnetLayer({
        id: metadata.layerId,
        layerId: metadata.layerId,
        trackId: metadata.trackId,
        artist: metadata.artist,
        title: metadata.title,
        key: metadata.key
      }, packet);
      return;
    }

    if (data.cues) {
      const cueData = {
        ...data.cues,
        dataTypeName: data.dataTypeName,
        lastSeen: packet.timestamp,
        source: packet.source
      };
      this.cues.set(String(cueData.layerId), cueData);
      this.upsertTcnetLayer({
        id: cueData.layerId,
        layerId: cueData.layerId,
        loopInMs: cueData.loopInMs,
        loopOutMs: cueData.loopOutMs,
        cueCount: cueData.cues.length,
        cues: cueData.cues
      }, packet);
      return;
    }

    if (data.waveform) {
      const waveform = this.mergeWaveform(data.waveform, packet, data.dataTypeName);
      this.upsertTcnetLayer({
        id: waveform.layerId,
        layerId: waveform.layerId,
        [`${waveform.kind}WaveformPoints`]: waveform.pointCount,
        waveformKind: waveform.kind
      }, packet);
    }
  }

  recordArenaPioneerOutbound(message, target = {}) {
    const packet = parseTcnetPacket(message, {
      address: this.options.interfaceAddress || '',
      sourcePort: null,
      localPort: target.localPort || target.port || null
    });
    this.recordTcnetCapture(packet, message, {
      direction: 'out',
      target: target.host || '',
      targetPort: target.port || null
    });
  }

  recordTcnetCapture(packet, message, extra = {}) {
    const dataPacket = packet.tcnetData || null;
    const appPacket = packet.tcnetApplicationData || packet.tcnetApplicationSpecificData || packet.tcnetFile || null;
    const notification = packet.tcnetNotification || null;
    const entry = {
      direction: 'in',
      timestamp: packet.timestamp,
      localPort: packet.localPort,
      source: packet.source,
      sourcePort: packet.sourcePort,
      length: packet.length,
      valid: packet.valid,
      type: packet.type,
      typeName: packet.typeName,
      summary: packet.summary,
      nodeId: packet.common?.nodeId ?? appPacket?.nodeId ?? null,
      nodeName: packet.common?.nodeName || appPacket?.nodeName || '',
      seq: packet.common?.seq ?? appPacket?.seq ?? null,
      nodeType: packet.common?.nodeType ?? appPacket?.nodeType ?? null,
      nodeTypeName: packet.common?.nodeTypeName || appPacket?.nodeTypeName || '',
      nodeOptions: packet.common?.nodeOptions ?? appPacket?.nodeOptions ?? null,
      protocolVersion: packet.common ? `${packet.common.versionMajor}.${packet.common.versionMinor}` : '',
      listenerPort: packet.tcnetNode?.listenerPort ?? packet.tcnetStatus?.listenerPort ?? packet.tcnetNodeOut?.listenerPort ?? null,
      requestDataType: packet.tcnetRequest?.dataType ?? null,
      requestDataTypeName: packet.tcnetRequest?.dataTypeName || '',
      layerId: packet.tcnetRequest?.layerId ?? dataPacket?.layerId ?? null,
      dataType: dataPacket?.dataType ?? null,
      dataTypeName: dataPacket?.dataTypeName || '',
      applicationIdentifier1: appPacket?.identifier1 ?? null,
      applicationIdentifier2: appPacket?.identifier2 ?? null,
      notificationCode: notification?.code ?? null,
      notificationRelatedType: notification?.relatedType ?? null,
      notificationRelatedTypeName: notification?.relatedTypeName || '',
      notificationRawBodyHex: notification?.rawBodyHex || '',
      packetSignature: appPacket?.packetSignature ?? null,
      totalPackets: appPacket?.totalPackets ?? dataPacket?.waveform?.totalPackets ?? null,
      packetNo: appPacket?.packetNo ?? dataPacket?.waveform?.packetNo ?? null,
      payloadSize: appPacket?.payloadSize ?? null,
      payloadPreviewHex: appPacket?.payloadPreviewHex || '',
      rawHex: Buffer.isBuffer(message) ? message.toString('hex') : Buffer.from(message || []).toString('hex'),
      ...extra
    };

    this.tcnetCapture.unshift(entry);
    if (this.tcnetCapture.length > MAX_TCNET_CAPTURE) this.tcnetCapture.length = MAX_TCNET_CAPTURE;
  }

  mergeWaveform(waveform, packet, dataTypeName) {
    const key = `${waveform.layerId}:${waveform.kind}:${waveform.style || dataTypeName || 'tcnet'}`;
    const totalPackets = Math.max(1, waveform.totalPackets || 1);
    let points = Array.isArray(waveform.points) ? waveform.points : [];

    if (totalPackets > 1) {
      const chunks = this.waveformChunks.get(key) || new Map();
      chunks.set(waveform.packetNo || chunks.size + 1, waveform.points);
      this.waveformChunks.set(key, chunks);
      points = Array.from(chunks.keys())
        .sort((a, b) => a - b)
        .flatMap((packetNo) => chunks.get(packetNo));
    }

    if (!points.length) {
      this.recordWaveformFailure('tcnet-empty-waveform-points', {
        deviceId: waveform.layerId,
        source: packet.source
      }, {
        stage: dataTypeName || 'tcnet-waveform',
        source: packet.source,
        waveformKind: waveform.kind,
        waveformStyle: waveform.style,
        pointCount: waveform.pointCount || 0,
        message: 'TCNet waveform packet contained no renderable points'
      });
    }

    const next = {
      layerId: waveform.layerId,
      kind: waveform.kind,
      dataTypeName,
      dataSize: waveform.dataSize,
      totalPackets,
      packetsReceived: totalPackets > 1 ? this.waveformChunks.get(key)?.size || 1 : 1,
      pointCount: points.length,
      points,
      lastSeen: packet.timestamp,
      source: packet.source
    };
    this.waveforms.set(key, next);
    return next;
  }

  upsertTcnetNode(node, packet) {
    const existing = this.tcnetNodes.get(node.nodeId) || {};
    const next = {
      ...existing,
      ...node,
      id: node.nodeId,
      lastSeen: packet.timestamp,
      source: packet.source,
      sourcePort: packet.sourcePort
    };
    this.tcnetNodes.set(node.nodeId, next);
    this.requestTcnetData(next);
  }

  upsertTcnetLayer(layer, packet) {
    const id = Number(layer.id || layer.layerId);
    if (!Number.isFinite(id) || id <= 0) return;
    const previous = this.tcnetLayers.get(id) || {};
    const next = {
      ...previous,
      ...layer,
      id,
      layerId: id,
      lastSeen: packet.timestamp,
      source: packet.source || previous.source
    };
    this.tcnetLayers.set(id, next);
    this.bridge.publishLayer(next);
  }

  reservePlaybackIds(status) {
    if (!status || !this.virtualCdj?.enabled) return;
    // The playing deck and the USB source can have different numbers, and
    // we may hear about both before receiving either device announcement.
    const type = status.packetType ?? status.lastBeatPacket?.packetType;
    const player = Boolean(status.lastStatusSeen || status.playState !== undefined || type === 0x28 || type === 0x0b);
    this.virtualCdj.reserve(status.deviceId, {player});
    if (trackReferenceKey(status)) this.virtualCdj.reserve(status.trackDeviceId, {player: true});
  }

  startVirtualCdjProbe() {
    if (!this.options.virtualCdjEnabled) return;
    const socket = this.sockets.get(PORTS.announce);
    this.virtualCdj = new VirtualCdjProbe({
      socket,
      getDevices: () => Array.from(this.devices.values()).filter(device => isRecentProlinkRecord(device)),
      interfaceNetmask: this.options.interfaceNetmask,
      onReady: (id) => {
        this.linkHealth.event('info', `虚拟播放器 ${id} 号已就绪`);
        this.scheduleDbTrackData();
        this.scheduleEmit();
      },
      onConflict: (reason) => this.goPassive(reason),
      interfaceAddress: this.options.interfaceAddress,
      interfaceMac: this.options.interfaceMac,
      deviceId: this.options.virtualCdjId,
      deviceName: 'PDL-MONITOR'
    });

    if (!this.virtualCdj.start()) {
      this.options.monitorMode = 'passive';
      this.options.virtualCdjEnabled = false;
      this.linkWarning = this.virtualCdj.getState().reason;
      this.linkHealth.event('warn', this.linkWarning);
    }
    for (const status of this.statuses.values()) {
      if (isRecentProlinkRecord(status)) this.reservePlaybackIds(status);
    }
  }

  startTcnetNode() {
    if (!this.options.tcnetEnabled || !this.options.tcnetNodeEnabled) return;
    const socket = this.sockets.get(TCNET_PORTS.control);
    if (!socket) return;
    this.sendTcnetOptIn();
    this.tcnetOptInTimer = setInterval(() => this.sendTcnetOptIn(), 1000);
  }

  stopTcnetNode() {
    if (this.tcnetOptInTimer) clearInterval(this.tcnetOptInTimer);
    this.tcnetOptInTimer = null;
  }

  sendTcnetOptIn() {
    const socket = this.sockets.get(TCNET_PORTS.control);
    if (!socket) return;

    const packet = makeOptInPacket({
      nodeId: 0x0f10,
      nodeName: 'PDLMON',
      seq: this.nextTcnetSeq(),
      nodeType: 4,
      listenerPort: this.options.tcnetUnicastPort,
      nodeCount: this.tcnetNodes.size,
      uptimeSeconds: Math.floor((Date.now() - (this.tcnetStartedAtMs || Date.now())) / 1000),
      vendor: 'Local',
      appName: 'PDL Monitor'
    });

    try {
      socket.setBroadcast(true);
      socket.send(packet, TCNET_PORTS.control, '255.255.255.255');
      for (const node of this.tcnetNodes.values()) {
        if (node.source && node.listenerPort) socket.send(packet, node.listenerPort, node.source);
      }
    } catch (error) {
      this.errors.push({timestamp: new Date().toISOString(), port: TCNET_PORTS.control, message: error.message});
    }
  }

  requestTcnetData(node) {
    if (!this.options.tcnetNodeEnabled || !node.source || !node.listenerPort) return;
    const socket = this.sockets.get(TCNET_PORTS.control);
    if (!socket) return;

    for (const dataType of TCNET_REQUEST_TYPES) {
      for (const layerId of TCNET_REQUEST_LAYERS) {
        const key = `${node.nodeId}:${dataType}:${layerId}`;
        if (this.requestedTcnetKeys.has(key)) continue;
        this.requestedTcnetKeys.add(key);
        const packet = makeRequestPacket({
          nodeId: 0x0f10,
          nodeName: 'PDLMON',
          seq: this.nextTcnetSeq(),
          nodeType: 4,
          dataType,
          layerId
        });
        socket.send(packet, node.listenerPort, node.source);
      }
    }
  }

  nextTcnetSeq() {
    this.tcnetSeq = (this.tcnetSeq + 1) & 0xff;
    return this.tcnetSeq;
  }

    scheduleEmit(force = false) {
      if (force && this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
      }
      if (this.flushTimer) return;
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        this.emitState();
      }, STATE_EMIT_INTERVAL_MS);
    }

    emitState() {
      const now = Date.now();
      const includeHeavy =
        this.heavyRevision !== this.lastEmittedHeavyRevision ||
        now - this.lastHeavyStateEmittedAt >= HEAVY_STATE_RESEND_INTERVAL_MS;
      const state = this.getVjState({includeHeavy});
      if (includeHeavy) {
        this.lastEmittedHeavyRevision = this.heavyRevision;
        this.lastHeavyStateEmittedAt = now;
      }
      this.emit('state', state);
      this.bridge.broadcastState(includeHeavy ? limitBridgeWaveforms(state) : state);
    }
}

function emptyCounters() {
  return {
    total: 0,
    valid: 0,
    invalid: 0,
    byPort: {
      50000: 0,
      50001: 0,
      50002: 0,
      50004: 0,
      60000: 0,
      60001: 0,
      60002: 0,
      65023: 0,
      65024: 0
    }
  };
}

function toEvent(packet) {
  const detail =
    packet.device?.name ||
    packet.status?.playStateName ||
    packet.media?.name ||
    packet.tcnetNode?.appName ||
    packet.tcnetData?.dataTypeName ||
    (packet.tcnetApplicationData ? 'application-data' : '') ||
    (packet.tcnetApplicationSpecificData ? 'application-specific-data' : '') ||
    (packet.tcnetFile ? 'file-data' : '') ||
    packet.tcnetTime?.layers?.find((layer) => layer.onAir)?.name ||
    packet.beat?.packetTypeName ||
    packet.typeName;

  return {
    timestamp: packet.timestamp,
    port: packet.localPort,
    source: packet.source,
    length: packet.length,
    type: packet.typeHex || packet.typeName || '',
    family: packet.family || '',
    summary: packet.summary,
    detail: detail || ''
  };
}

function metadataKey(metadata) {
  if (metadata.trackId) return `track:${metadata.trackId}`;
  return `layer:${metadata.layerId}`;
}

function dataMatchesDeckTrack(item, status) {
  if (!item) return false;
  const dataTrackId = firstNumber(item.trackId);
  if (dataTrackId === null) return true;
  const statusTrackId = firstNumber(status?.trackId);
  return statusTrackId !== null && dataTrackId === statusTrackId;
}

function isRecentProlinkRecord(record, nowMs = Date.now()) {
  if (!record) return false;
  const timestampMs = Date.parse(record.lastSeen || '');
  if (!Number.isFinite(timestampMs)) return true;
  return nowMs - timestampMs <= PROLINK_CONNECTION_STALE_MS;
}

function buildWaveformGroups(waveforms) {
  const grouped = new Map();
  for (const waveform of waveforms || []) {
    const id = Number(waveform.layerId || waveform.deviceId);
    if (!Number.isFinite(id)) continue;
    const list = grouped.get(id) || [];
    list.push(waveform);
    grouped.set(id, list);
  }
  return grouped;
}

function chooseWaveform(waveforms) {
  return (waveforms || []).slice().sort((a, b) => waveformScore(b) - waveformScore(a))[0] || null;
}

function waveformScore(waveform) {
  const styleScore = {
    'three-band': 90,
    rgb: 80,
    blue: 70
  };
  const base = styleScore[waveform.style] || (waveform.kind === 'big' ? 60 : 50);
  return base + (waveform.kind === 'big' ? 5 : 0);
}

function slimCueList(cueList) {
  if (!cueList) return null;
  return {
    cueCount: cueList.cueCount || 0,
    hotCueCount: cueList.hotCueCount || 0,
    memoryCount: cueList.memoryCount || 0,
    loopCount: cueList.loopCount || 0,
    cues: (cueList.cues || []).map((cue) => ({
      hotCueNumber: cue.hotCueNumber || 0,
      label: cue.label || '',
      kind: cue.kind || '',
      isLoop: Boolean(cue.isLoop),
      positionMs: firstNumber(cue.positionMs),
      loopMs: firstNumber(cue.loopMs),
      color: cue.color || ''
    }))
  };
}

function slimBeatGrid(beatGrid) {
  if (!beatGrid) return null;
  const downbeats = (beatGrid.beats || [])
    .filter((beat) => Number(beat?.[1]) === 1)
    .slice(0, 64)
    .map((beat) => Number(beat?.[0] || 0));
  return {
    beatCount: beatGrid.beatCount || beatGrid.beats?.length || 0,
    beats: beatGrid.beats || [],
    downbeats
  };
}

function slimDbRequest(request) {
  if (!request) return null;
  return {
    state: request.state || '',
    stage: request.stage || '',
    message: request.message || '',
    waveformCount: request.waveformCount || 0,
    updatedAt: request.updatedAt || ''
  };
}

function dbTrackDataKey(status, host) {
  const trackKey = trackReferenceKey(status);
  if (!trackKey || !host) return null;
  return `${host}:${trackKey}`;
}

function trackReferenceKey(status) {
  const trackId = Number(status?.trackId || 0);
  const trackDeviceId = Number(status?.trackDeviceId || 0);
  const trackSlot = Number(status?.trackSlot || 0);
  const trackType = Number(status?.trackType || 0);
  if (!trackId || !trackDeviceId || !trackSlot || !trackType) return null;
  return `${trackDeviceId}:${trackSlot}:${trackType}:${trackId}`;
}

function clearStatusTrackFields(status) {
  const next = {...status};
  for (const key of [
    'title',
    'artist',
    'album',
    'key',
    'artworkId',
    'hasArtwork',
    'trackLengthMs',
    'trackLengthSeconds',
    'waveformTrackLengthMs',
    'positionMs',
    'positionLastSeen',
    'precisePitchPercent',
    'effectiveBpm',
    'lastCanonicalElapsedMs',
    'lastCanonicalSeen',
    'lastBeatPacket',
    'lastBeatPulse',
    'beatLastSeen',
    'lastPrecisePacket'
  ]) {
    delete next[key];
  }
  return next;
}

function chooseBeatLastSeen(previous = {}, next = {}, packetTimestamp) {
  const nextBeat = firstNumber(next.beat, next.beatNumber);
  if (nextBeat === null) return previous.beatLastSeen;
  const previousSeenMs = Date.parse(previous.beatLastSeen || '');
  const packetMs = Date.parse(packetTimestamp || '');
  if (!Number.isFinite(previousSeenMs) || !Number.isFinite(packetMs)) return packetTimestamp;

  const previousBeat = firstNumber(previous.beat, previous.beatNumber);
  if (previousBeat === nextBeat) return previous.beatLastSeen;
  const pulse = previous.lastBeatPulse;
  const pulseMs = Date.parse(pulse?.at || '');
  if (pulseMs > previousSeenMs && pulseMs <= packetMs && packetMs - pulseMs <= 300 &&
      next.beatInMeasure >= 1 && next.beatInMeasure <= 4 && next.beatInMeasure === pulse.beatInMeasure) {
    return pulse.at;
  }
  return packetTimestamp;
}

function unavailableTiming(timing = {}) {
  return {
    ...timing,
    elapsedMs: null,
    remainingMs: null,
    progress: null,
    source: 'none',
    sourceAgeMs: null,
    stale: true,
    frame: null,
    timecode: null
  };
}

function monitorStartCancelled() {
  const error = new Error('Monitor start cancelled by stop request');
  error.code = 'MONITOR_START_CANCELLED';
  return error;
}

function firstNumber(...values) {
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue;
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
  }
  return null;
}

function statusNameZh(value) {
  const map = {
    Beat: '节拍中',
    Linked: '已连接',
    'No Link': '未连接',
    ConnectedNoBeat: '已连接 / 无节拍',
    Playing: '播放中',
    Looping: '循环中',
    'Emergency Loop': '紧急循环',
    Paused: '暂停',
    Idle: '空闲',
    'Cue Down': '按下Cue',
    'Platter Down': '按下盘面',
    FFWD: '快进',
    FFRV: '快退',
    Hold: '保持',
    Cued: 'Cue就绪',
    Loading: '载入中',
    Empty: '空',
    Stopped: '停止'
  };
  return map[value] || value || '-';
}

// Desktop uses detail already in memory. Preserve the smaller LAN payload,
// including the shared points array of the selected waveform.
function limitBridgeWaveforms(state) {
  const decks = state.decks.map(deck => {
    if (!deck.waveforms?.some(w => w.points?.length > LIVE_WAVEFORM_POINT_LIMIT)) return deck;
    const selected = deck.waveforms.findIndex(w => w.points === deck.waveform?.points);
    const waveforms = deck.waveforms.map(w => cloneWaveformForState(w, LIVE_WAVEFORM_POINT_LIMIT));
    const waveform = selected < 0 ? deck.waveform : {...waveforms[selected], playheadRatio: deck.waveform.playheadRatio};
    return {...deck, waveform, waveforms};
  });
  return {...state, decks};
}

function cloneWaveformForState(waveform, pointLimit) {
  if (!pointLimit || !Array.isArray(waveform?.points) || waveform.points.length <= pointLimit) return {...waveform};
  const points = downsamplePoints(waveform.points, pointLimit);
  return {
    ...waveform,
    points,
    pointCount: points.length,
    statePointCount: points.length,
    originalStatePointCount: waveform.pointCount || waveform.points.length
  };
}

function downsamplePoints(points, limit) {
  if (!Array.isArray(points) || points.length <= limit) return points;
  const step = points.length / limit;
  const output = [];
  for (let index = 0; index < limit; index += 1) {
    const start = Math.floor(index * step);
    const end = Math.max(start + 1, Math.floor((index + 1) * step));
    output.push(aggregatePoint(points, start, Math.min(points.length, end)));
  }
  return output;
}

function aggregatePoint(points, start, end) {
  const sample = points[start] || [0];
  const output = new Array(sample.length).fill(0);
  for (let index = start; index < end; index += 1) {
    const point = points[index] || sample;
    for (let part = 0; part < output.length; part += 1) {
      output[part] = Math.max(output[part], Number(point[part] || 0));
    }
  }
  return output;
}

async function sanitizePersistentWaveformFailureLog(filePath) {
  let existing = '';
  try {
    existing = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }

  const sanitizedLines = [];
  for (const line of existing.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        sanitizedLines.push(JSON.stringify(sanitizeWaveformFailureForDisk(entry)));
      }
    } catch (_error) {
      // Drop malformed legacy lines rather than retaining potentially private text.
    }
  }

  const sanitized = sanitizedLines.length ? `${sanitizedLines.join('\n')}\n` : '';
  if (sanitized === existing) return;
  await fs.mkdir(path.dirname(filePath), {recursive: true});
  await fs.writeFile(filePath, sanitized, 'utf8');
}

function sanitizeWaveformFailureForDisk(entry = {}) {
  const timestampMs = Date.parse(entry.timestamp || '');
  const sanitized = {
    timestamp: Number.isFinite(timestampMs) ? new Date(timestampMs).toISOString() : new Date().toISOString(),
    reason: sanitizeDiagnosticLabel(entry.reason, 'unknown')
  };
  addFiniteDiagnosticNumber(sanitized, 'deckId', entry.deckId);
  addDiagnosticLabel(sanitized, 'stage', entry.stage);
  addDiagnosticLabel(sanitized, 'waveformKind', entry.waveformKind);
  addDiagnosticLabel(sanitized, 'waveformStyle', entry.waveformStyle);
  addFiniteDiagnosticNumber(sanitized, 'pointCount', entry.pointCount);
  addFiniteDiagnosticNumber(sanitized, 'waveformCount', entry.waveformCount);
  return sanitized;
}

function addDiagnosticLabel(target, key, value) {
  const sanitized = sanitizeDiagnosticLabel(value);
  if (sanitized) target[key] = sanitized;
}

function addFiniteDiagnosticNumber(target, key, value) {
  const numeric = firstNumber(value);
  if (numeric !== null) target[key] = numeric;
}

function sanitizeDiagnosticLabel(value, fallback = '') {
  const sanitized = String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return sanitized || fallback;
}

function normalizeLimit(value, fallback) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(0, Math.round(numeric));
}

function normalizeWaveformMode(mode) {
  return ['three-band', 'rgb', 'blue'].includes(mode) ? mode : 'auto';
}

function sameSubnet(address, local, netmask) {
  if (![address, local, netmask].every(isIPv4)) return false;
  const peer = address.split('.');
  const own = local.split('.');
  return netmask.split('.').every((mask, index) => (peer[index] & mask) === (own[index] & mask));
}

function clampNumber(value, min, max, fallback) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.round(numeric)));
}

function normalizeOutputOptions(options = {}) {
  const fps = Math.round(Number(options.timecodeFps || 25));
  return {
    websocketEnabled: options.websocketEnabled !== false,
    websocketPort: clampNumber(options.websocketPort, 1024, 65535, 7071),
    webConsoleEnabled: options.webConsoleEnabled !== false,
    webConsolePort: clampNumber(options.webConsolePort, 1024, 65535, 7072),
    webConsoleLanEnabled: Boolean(options.webConsoleLanEnabled),
    oscEnabled: Boolean(options.oscEnabled),
    oscHost: options.oscHost || '127.0.0.1',
    oscPort: clampNumber(options.oscPort, 1, 65535, 9000),
    arenaPioneerEnabled: Boolean(options.arenaPioneerEnabled),
    arenaPioneerHost: options.arenaPioneerHost || '255.255.255.255',
    arenaPioneerControlPort: clampNumber(options.arenaPioneerControlPort, 1, 65535, TCNET_PORTS.control),
    arenaPioneerTimePort: clampNumber(options.arenaPioneerTimePort, 1, 65535, TCNET_PORTS.time),
    arenaPioneerListenerPort: clampNumber(options.arenaPioneerListenerPort, 1, 65535, TCNET_PORTS.defaultUnicast),
    arenaTimecodeEnabled: Boolean(options.arenaTimecodeEnabled),
    arenaApiEnabled: options.arenaApiEnabled !== false,
    arenaClipPositionEnabled: Boolean(options.arenaClipPositionEnabled),
    arenaApiHost: options.arenaApiHost || '127.0.0.1',
    arenaApiPort: clampNumber(options.arenaApiPort, 1, 65535, 8080),
    arenaLayer: clampNumber(options.arenaLayer, 1, 999, 1),
    arenaClip: clampNumber(options.arenaClip, 1, 999, 1),
    timecodeFps: [24, 25, 30].includes(fps) ? fps : 25,
    timecodeOffsetMs: clampNumber(options.timecodeOffsetMs, -3_600_000, 3_600_000, 0),
    timecodeDemoEnabled: Boolean(options.timecodeDemoEnabled),
    timecodeDemoConfigureArena: options.timecodeDemoConfigureArena !== false,
    timecodeDemoSegmentSeconds: clampNumber(options.timecodeDemoSegmentSeconds, 5, 600, 60),
    timecodeDemoSmpteInput: options.timecodeDemoSmpteInput || 'SMPTE 2',
    timecodeDemoRouteAudio: options.timecodeDemoRouteAudio !== false,
    timecodeDemoVirtualAudioName: String(options.timecodeDemoVirtualAudioName || ''),
    timecodeDemoVirtualAudioId: String(options.timecodeDemoVirtualAudioId || ''),
    timecodeDemoSourceMode: normalizeLtcSourceMode(options.timecodeDemoSourceMode)
  };
}

function normalizeLtcSourceMode(value) {
  const text = String(value || 'auto').trim().toLowerCase();
  return /^deck-[1-4]$/.test(text) ? text : 'auto';
}

module.exports = {ProLinkMonitor};
