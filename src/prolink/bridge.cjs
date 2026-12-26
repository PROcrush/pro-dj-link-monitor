const fs = require('node:fs');
const path = require('node:path');
const dgram = require('node:dgram');
const http = require('node:http');
const {WebSocket, WebSocketServer} = require('ws');
const {
  TCNET_PORTS,
  makeOptInPacket,
  makeStatusPacket,
  makeTimePacket,
  makeMetricsPacket,
  makeMetadataPacket,
  makeApplicationDataPacket
} = require('./tcnet.cjs');
const {LtcDemoOutput} = require('./ltcDemo.cjs');

const OSC_FAST_INTERVAL_MS = 180;
const ARENA_INTERVAL_MS = 90;
const ARENA_API_CLIP_TTL_MS = 5000;
const ARENA_TEMPO_MIN_INTERVAL_MS = 450;
const ARENA_TEMPO_REFRESH_MS = 2000;
const ARENA_RESYNC_MIN_INTERVAL_MS = 1000;
const ARENA_PIONEER_NODE_ID = 0xff03;
const ARENA_PIONEER_NODE_NAME = 'BRIDGE22';
const ARENA_PIONEER_NODE_OPTIONS = 7;
const ARENA_PIONEER_VENDOR = 'PIONEER DJ CORP';
const ARENA_PIONEER_APP_NAME = 'PRODJLINK BRIDGE';
const ARENA_PIONEER_APP_VERSION = [1, 1, 67];
const ARENA_PIONEER_MIN_NODE_COUNT = 2;
const ARENA_PIONEER_SOURCE_PORT_OFFSET = 10_000;
const ARENA_PIONEER_STATUS_INTERVAL_MS = 500;
const ARENA_PIONEER_METRICS_INTERVAL_MS = 180;
const ARENA_PIONEER_METADATA_INTERVAL_MS = 2500;
const ARENA_PIONEER_OPT_IN_INTERVAL_MS = 1000;
const ARENA_PIONEER_APPDATA_RESPONSE_INTERVAL_MS = 2000;
const ARENA_PIONEER_STALE_MS = 5000;
const ARENA_PIONEER_PEER_TTL_MS = 5000;
const ARENA_PIONEER_BROADCAST_HOST = '255.255.255.255';
const DEFAULT_TIMECODE_FPS = 25;
const SOURCE_TIMEOUT_MS = 1500;
const SOURCE_CONFIRM_MS = 150;
const LOOPBACK_HOST = '127.0.0.1';
const TRUSTED_LAN_BIND_HOST = '0.0.0.0';

class BridgeService {
  constructor() {
    this.wsServer = null;
    this.httpServer = null;
    this.webConsoleWsServer = null;
    this.pendingSnapshots = new WeakMap();
      this.oscSocket = null;
      this.arenaPioneerSocket = null;
      this.oscCache = new Map();
      this.oscSentAt = new Map();
      this.arenaPioneerLayers = new Map();
      this.arenaPioneerMetadataSentAt = new Map();
      this.arenaPioneerPeers = new Map();
      this.arenaSource = null;
      this.ltcDemoSource = null;
      this.arenaApiClip = null;
      this.arenaApiPending = false;
      this.arenaApiLastSentAt = 0;
      this.arenaApiTempoPending = false;
      this.arenaApiLastTempoSentAt = 0;
      this.arenaApiLastTempo = null;
      this.arenaApiLastBeat = null;
      this.arenaApiLastResyncAt = 0;
      this.arenaPioneerSeq = 0;
      this.arenaPioneerStartedAtMs = 0;
      this.arenaPioneerLastOptInAt = 0;
      this.arenaPioneerLastStatusAt = 0;
      this.arenaPioneerLastMetricsAt = 0;
      this.arenaPioneerLastTimeAt = 0;
      this.arenaPioneerLastAppDataResponseAt = 0;
      this.options = {};
      this.ltcDemo = new LtcDemoOutput();
    this.closing = false;
    this.outputGeneration = 0;
    this.lastMonitorState = null;
    this.state = {
      websocket: {enabled: false, host: null, port: null, clients: 0, lastError: null},
      webConsole: {enabled: false, host: null, port: null, url: null, clients: 0, lastError: null},
      osc: {enabled: false, host: null, port: null, lastError: null},
      arenaPioneer: {enabled: false, host: null, controlPort: null, timePort: null, sourceDeck: null, peers: 0, lastError: null},
      ltcDemo: this.ltcDemo.getState(),
      timecode: {enabled: false, mode: null, fps: null, sourceDeck: null, timecode: null, lastError: null}
    };
  }

  async start(options = {}) {
    await this.stop({restoreAudio: true});
    try {
      await this.open(options);
    } catch (error) {
      await this.stop({restoreAudio: true});
      throw error;
    }
    return this.getState();
  }

  async reconfigure(options = {}) {
    const previousOptions = this.options;
    const next = this.normalizeOptions(options);
    const webOnly = !this.closing && Object.keys(next).every(key =>
      key.startsWith('web') || typeof next[key] === 'function' || next[key] === previousOptions[key]);
    if (webOnly) return this.reconfigureWebListeners(previousOptions, next);
    const restoreAudio = shouldRestoreAudioForReconfigure(previousOptions, options);
    try {
      await this.stop({restoreAudio});
    } catch (error) {
      try {
        await this.open(previousOptions);
      } catch (rollbackError) {
        await this.stop({restoreAudio: false}).catch(() => {});
        error.message = `${error.message}; output rollback failed: ${rollbackError.message}`;
      }
      throw error;
    }
    try {
      await this.open(options);
      return this.getState();
    } catch (error) {
      await this.stop({restoreAudio: shouldRestoreAudioAfterFailedOpen(previousOptions, options)});
      try {
        await this.open(previousOptions);
      } catch (rollbackError) {
        await this.stop({restoreAudio: true});
        error.message = `${error.message}; output rollback failed: ${rollbackError.message}`;
      }
      throw error;
    }
  }

  async reconfigureWebListeners(previous, next) {
    const raw = previous.websocketEnabled !== next.websocketEnabled || previous.websocketPort !== next.websocketPort;
    const web = previous.webConsoleEnabled !== next.webConsoleEnabled ||
      previous.webConsolePort !== next.webConsolePort || previous.webConsoleHost !== next.webConsoleHost;
    const replace = async options => {
      await this.closeWebListeners(raw, web);
      this.options = options;
      if (raw && options.websocketEnabled) await this.startWebSocket(options.websocketPort, options.websocketHost);
      if (web && options.webConsoleEnabled) await this.startWebConsole(options.webConsolePort, options.webConsoleHost);
    };
    try {
      await replace(next);
    } catch (error) {
      try {
        await replace(previous);
      } catch (rollbackError) {
        await this.closeWebListeners(raw, web);
        error.message += ` (Web rollback failed: ${rollbackError.message})`;
      }
      throw error;
    }
    return this.getState();
  }

  closeWebListeners(raw, web) {
    const tasks = [];
    if (raw) {
      terminateWebSocketClients(this.wsServer);
      tasks.push(closeResource(this.wsServer));
      this.wsServer = null;
      this.state.websocket = {enabled: false, host: null, port: null, clients: 0, lastError: null};
    }
    if (web) {
      terminateWebSocketClients(this.webConsoleWsServer);
      tasks.push(closeResource(this.httpServer), closeResource(this.webConsoleWsServer));
      this.httpServer = null;
      this.webConsoleWsServer = null;
      this.state.webConsole = {enabled: false, host: null, port: null, url: null, clients: 0, lastError: null};
    }
    return Promise.all(tasks);
  }

  normalizeOptions(options) {
    const arenaPioneerRequested = Boolean(options.arenaPioneerEnabled);
    return {
      websocketEnabled: options.websocketEnabled !== false,
      websocketPort: Number(options.websocketPort || 7071),
      websocketHost: LOOPBACK_HOST,
      webConsoleEnabled: options.webConsoleEnabled !== false,
      webConsolePort: Number(options.webConsolePort || 7072),
      webConsoleLanEnabled: Boolean(options.webConsoleLanEnabled),
      webConsoleHost: options.webConsoleLanEnabled ? TRUSTED_LAN_BIND_HOST : LOOPBACK_HOST,
      forceRefresh: typeof options.forceRefresh === 'function' ? options.forceRefresh : null,
      getTcnetCaptureJsonl: typeof options.getTcnetCaptureJsonl === 'function' ? options.getTcnetCaptureJsonl : null,
      sendTcnetPacketFromPort: typeof options.sendTcnetPacketFromPort === 'function' ? options.sendTcnetPacketFromPort : null,
      recordArenaPioneerPacket: typeof options.recordArenaPioneerPacket === 'function' ? options.recordArenaPioneerPacket : null,
      oscEnabled: Boolean(options.oscEnabled),
      oscHost: options.oscHost || '127.0.0.1',
      oscPort: Number(options.oscPort || 9000),
      arenaPioneerRequested,
      arenaPioneerEnabled: arenaPioneerRequested,
      arenaPioneerHost: options.arenaPioneerHost || ARENA_PIONEER_BROADCAST_HOST,
      arenaPioneerControlPort: clampInteger(options.arenaPioneerControlPort, 1, 65535, TCNET_PORTS.control),
      arenaPioneerTimePort: clampInteger(options.arenaPioneerTimePort, 1, 65535, TCNET_PORTS.time),
      arenaPioneerListenerPort: clampInteger(options.arenaPioneerListenerPort, 1, 65535, TCNET_PORTS.defaultUnicast),
      arenaTimecodeEnabled: Boolean(options.arenaTimecodeEnabled),
      arenaApiEnabled: options.arenaApiEnabled !== false,
      arenaClipPositionEnabled: Boolean(options.arenaClipPositionEnabled),
      arenaApiHost: options.arenaApiHost || '127.0.0.1',
      arenaApiPort: clampInteger(options.arenaApiPort, 1, 65535, 8080),
      arenaLayer: clampInteger(options.arenaLayer, 1, 999, 1),
      arenaClip: clampInteger(options.arenaClip, 1, 999, 1),
      timecodeFps: normalizeTimecodeFps(options.timecodeFps),
      timecodeOffsetMs: clampInteger(options.timecodeOffsetMs, -3_600_000, 3_600_000, 0),
      timecodeDemoEnabled: Boolean(options.timecodeDemoEnabled),
      timecodeDemoConfigureArena: options.timecodeDemoConfigureArena !== false,
      timecodeDemoSegmentSeconds: clampInteger(options.timecodeDemoSegmentSeconds, 5, 600, 60),
      timecodeDemoSmpteInput: options.timecodeDemoSmpteInput || 'SMPTE 2',
      timecodeDemoRouteAudio: options.timecodeDemoRouteAudio !== false,
      timecodeDemoVirtualAudioName: String(options.timecodeDemoVirtualAudioName || ''),
      timecodeDemoVirtualAudioId: String(options.timecodeDemoVirtualAudioId || ''),
      timecodeDemoSourceMode: normalizeLtcSourceMode(options.timecodeDemoSourceMode),
      timecodeDemoOutputLayer: 'M'
    };
  }

  async open(options = {}) {
    this.closing = true;
    this.options = this.normalizeOptions(options);
    const listeners = [];
    if (this.options.timecodeDemoEnabled) {
      this.ltcDemo.start({
        enabled: true,
        fps: this.options.timecodeFps,
        segmentSeconds: this.options.timecodeDemoSegmentSeconds,
        configureArena: this.options.timecodeDemoConfigureArena,
        arenaApiHost: this.options.arenaApiHost,
        arenaApiPort: this.options.arenaApiPort,
        arenaLayer: this.options.arenaLayer,
        arenaClip: this.options.arenaClip,
        arenaSmpteInput: this.options.timecodeDemoSmpteInput,
        routeAudioToVirtual: this.options.timecodeDemoRouteAudio,
        virtualAudioDeviceName: this.options.timecodeDemoVirtualAudioName,
        virtualAudioEndpointId: this.options.timecodeDemoVirtualAudioId,
        timecodeOffsetMs: this.options.timecodeOffsetMs,
        outputLayer: this.options.timecodeDemoOutputLayer,
        sourceMode: this.options.timecodeDemoSourceMode
      });
      if (typeof this.ltcDemo.waitUntilReady === 'function') await this.ltcDemo.waitUntilReady();
      this.state.ltcDemo = this.ltcDemo.getState();
    }
    if (this.options.oscEnabled || this.options.arenaTimecodeEnabled || this.options.arenaPioneerEnabled || this.options.timecodeDemoEnabled) {
      const modes = [];
      if (this.options.arenaPioneerEnabled) modes.push('arena-pioneer-tcnet');
      if (this.options.arenaTimecodeEnabled && this.options.arenaApiEnabled) modes.push('arena-api-bpm');
      else if (this.options.arenaTimecodeEnabled) modes.push('arena-osc');
      else if (this.options.oscEnabled) modes.push('osc');
      if (this.options.timecodeDemoEnabled) modes.push('audio-ltc-demo');
      this.state.timecode = {
        enabled: true,
        mode: modes.join('+'),
        fps: this.options.timecodeFps,
        sourceDeck: null,
        timecode: null,
        clipPositionEnabled: this.options.arenaClipPositionEnabled,
        ltcDemoSourceMode: this.options.timecodeDemoSourceMode,
        ltcDemoOutputLayer: this.options.timecodeDemoOutputLayer,
        lastError: null
      };
    }
    if (this.options.websocketEnabled) listeners.push(this.startWebSocket(this.options.websocketPort, this.options.websocketHost));
    if (this.options.webConsoleEnabled) listeners.push(this.startWebConsole(this.options.webConsolePort, this.options.webConsoleHost));
    if (this.options.oscEnabled) this.startOsc(this.options.oscHost, this.options.oscPort);
    if (this.options.arenaPioneerEnabled) listeners.push(this.startArenaPioneerTcnet());
    await Promise.all(listeners);
    this.closing = false;
  }

  async stop(options = {}) {
    this.closing = true;
    this.outputGeneration += 1;
    const restoreAudio = options.restoreAudio !== false;
    const oscSocket = this.oscSocket;
    const arenaPioneerSocket = this.arenaPioneerSocket;
    this.oscSocket = null;
    this.arenaPioneerSocket = null;

    const closeTasks = [
      this.closeWebListeners(true, true),
      closeResource(oscSocket),
      closeResource(arenaPioneerSocket),
      this.ltcDemo ? this.ltcDemo.stop({restoreAudio}) : Promise.resolve()
    ];

      this.oscCache.clear();
      this.oscSentAt.clear();
      this.arenaPioneerLayers.clear();
      this.arenaPioneerMetadataSentAt.clear();
      this.arenaPioneerPeers.clear();
      this.arenaSource = null;
      this.ltcDemoSource = null;
      this.arenaApiClip = null;
      this.arenaApiPending = false;
      this.arenaApiLastSentAt = 0;
      this.arenaApiTempoPending = false;
      this.arenaApiLastTempoSentAt = 0;
      this.arenaApiLastTempo = null;
      this.arenaApiLastBeat = null;
      this.arenaApiLastResyncAt = 0;
      this.arenaPioneerSeq = 0;
      this.arenaPioneerStartedAtMs = 0;
      this.arenaPioneerLastOptInAt = 0;
      this.arenaPioneerLastStatusAt = 0;
      this.arenaPioneerLastMetricsAt = 0;
      this.arenaPioneerLastTimeAt = 0;
      this.arenaPioneerLastAppDataResponseAt = 0;
    this.state = {
      websocket: {enabled: false, host: null, port: null, clients: 0, lastError: null},
      webConsole: {enabled: false, host: null, port: null, url: null, clients: 0, lastError: null},
      osc: {enabled: false, host: null, port: null, lastError: null},
      arenaPioneer: {enabled: false, host: null, controlPort: null, timePort: null, sourceDeck: null, peers: 0, lastError: null},
      ltcDemo: this.ltcDemo ? this.ltcDemo.getState() : {enabled: false},
      timecode: {enabled: false, mode: null, fps: null, sourceDeck: null, timecode: null, lastError: null}
    };
    const closeResults = await Promise.allSettled(closeTasks);
    if (this.ltcDemo) this.state.ltcDemo = this.ltcDemo.getState();
    const ltcStopResult = closeResults.at(-1);
    if (ltcStopResult?.status === 'rejected') {
      const error = ltcStopResult.reason instanceof Error
        ? ltcStopResult.reason
        : new Error(String(ltcStopResult.reason || 'LTC audio restore failed'));
      this.state.ltcDemo = {...this.state.ltcDemo, lastError: error.message};
      this.state.timecode.lastError = `LTC Demo: ${error.message}`;
      throw error;
    }
  }

  getState() {
    if (this.wsServer) this.state.websocket.clients = this.wsServer.clients.size;
    if (this.webConsoleWsServer) this.state.webConsole.clients = this.webConsoleWsServer.clients.size;
    if (this.state.arenaPioneer) this.state.arenaPioneer.peers = this.getArenaPioneerPeers().length;
    if (this.ltcDemo) this.state.ltcDemo = this.ltcDemo.getState();
    return this.state;
  }

  observeTcnetPacket(packet) {
    if (this.closing || !packet?.source) return;
    const name = String(packet.tcnetNode?.nodeName || packet.common?.nodeName || '').trim();
    const appName = String(packet.tcnetNode?.appName || '').trim();
    const looksLikeArena = name.toLowerCase().includes('arena') || appName.toLowerCase().includes('arena');
    if (!looksLikeArena) return;

    if (packet.tcnetNode?.listenerPort) {
      const node = packet.tcnetNode;
      const peer = {
        nodeId: node.nodeId,
        nodeName: name || 'Arena',
        appName,
        source: packet.source,
        sourcePort: packet.sourcePort,
        listenerPort: node.listenerPort,
        nodeType: node.nodeType,
        nodeTypeName: node.nodeTypeName,
        protocolVersion: `${node.versionMajor}.${node.versionMinor}`,
        lastSeenAt: Date.now()
      };
      this.arenaPioneerPeers.set(`${peer.source}:${peer.nodeId}`, peer);
      if (this.state.arenaPioneer) this.state.arenaPioneer.peers = this.getArenaPioneerPeers().length;
    }

    this.respondToArenaPioneerApplicationData(packet);
    this.respondToArenaPioneerRequest(packet);
  }

  respondToArenaPioneerApplicationData(packet) {
    const appData = packet?.tcnetApplicationData;
    if (!this.options.arenaPioneerEnabled || !this.arenaPioneerSocket || !appData) return;
    if (appData.identifier1 !== 0xff || appData.identifier2 !== 0xff) return;
    const now = Date.now();
    if (now - this.arenaPioneerLastAppDataResponseAt < ARENA_PIONEER_APPDATA_RESPONSE_INTERVAL_MS) return;
    this.arenaPioneerLastAppDataResponseAt = now;
    const payload = Buffer.alloc(Math.max(20, appData.payloadSize || 20));
    payload.writeUInt16LE(0, 0);
    payload.writeUInt16LE(this.options.arenaPioneerListenerPort || TCNET_PORTS.defaultUnicast, 2);

    const packetOut = makeApplicationDataPacket({
        nodeId: ARENA_PIONEER_NODE_ID,
        nodeName: ARENA_PIONEER_NODE_NAME,
        seq: this.nextArenaPioneerSeq(),
        nodeType: 2,
        nodeOptions: ARENA_PIONEER_NODE_OPTIONS,
        identifier1: appData.identifier1,
      identifier2: appData.identifier2,
      packetSignature: appData.packetSignature || 0x0abc0000,
      payload
    });

    if (packet.sourcePort) this.sendArenaPioneerResponsePacket(packetOut, packet.sourcePort, packet.source, packet.localPort);
  }

  respondToArenaPioneerRequest(packet) {
    const request = packet?.tcnetRequest;
    if (!this.options.arenaPioneerEnabled || !this.arenaPioneerSocket || !request) return;
    const layer = this.getArenaPioneerLayerForRequest(request.layerId);
    let packetOut = null;

    if (request.dataType === 2) {
      packetOut = makeMetricsPacket({
        nodeId: ARENA_PIONEER_NODE_ID,
        nodeName: ARENA_PIONEER_NODE_NAME,
        seq: this.nextArenaPioneerSeq(),
        nodeType: 2,
        nodeOptions: ARENA_PIONEER_NODE_OPTIONS,
        layerId: layer.id,
        state: layer.state,
        syncMaster: layer.syncMaster,
        beatMarker: layer.beatMarker,
        trackLengthMs: layer.totalTimeMs,
        positionMs: layer.timeMs,
        speedPercent: layer.speedPercent,
        beatNumber: layer.beatNumber,
        bpm: layer.bpm,
        trackId: layer.trackId
      });
    } else if (request.dataType === 4) {
      packetOut = makeMetadataPacket({
        nodeId: ARENA_PIONEER_NODE_ID,
        nodeName: ARENA_PIONEER_NODE_NAME,
        seq: this.nextArenaPioneerSeq(),
        nodeType: 2,
        nodeOptions: ARENA_PIONEER_NODE_OPTIONS,
        layerId: layer.id,
        artist: layer.artist,
        title: layer.title,
        trackId: layer.trackId
      });
    }

    if (!packetOut) return;
    const ports = new Set([packet.sourcePort]);
    for (const peer of this.getArenaPioneerPeers().filter((item) => item.source === packet.source)) {
      if (peer.listenerPort) ports.add(peer.listenerPort);
    }
    for (const port of ports) {
      if (!port) continue;
      if (port === packet.sourcePort) this.sendArenaPioneerResponsePacket(packetOut, port, packet.source, packet.localPort);
      else this.sendArenaPioneerPacket(packetOut, port, packet.source);
    }
  }

  getArenaPioneerLayerForRequest(layerId) {
    const id = clampInteger(layerId, 1, 8, 1);
    return this.arenaPioneerLayers.get(id) || {
      id,
      name: `D${id}`,
      source: id,
      state: 0,
      playing: false,
      syncMaster: false,
      onAir: false,
      beatMarker: 0,
      beatNumber: 0,
      bpm: 0,
      timeMs: 0,
      totalTimeMs: 0,
      speedPercent: 100,
      trackId: id,
      title: '',
      artist: ''
    };
  }

  getArenaPioneerPeers() {
    const now = Date.now();
    for (const [key, peer] of this.arenaPioneerPeers) {
      if (now - peer.lastSeenAt > ARENA_PIONEER_PEER_TTL_MS) this.arenaPioneerPeers.delete(key);
    }
    return Array.from(this.arenaPioneerPeers.values());
  }

  broadcastState(state) {
    const publicState = sanitizePublicMonitorState(state);
    this.lastMonitorState = publicState;
    if (this.wsServer) this.state.websocket.clients = this.wsServer.clients.size;
    if (this.webConsoleWsServer) this.state.webConsole.clients = this.webConsoleWsServer.clients.size;
    if (!this.wsServer?.clients.size && !this.webConsoleWsServer?.clients.size) return;
    const payload = JSON.stringify({type: 'state', payload: publicState});
    this.broadcastToWebSocketServer(this.wsServer, payload);
    this.broadcastToWebSocketServer(this.webConsoleWsServer, payload);
  }

    publishStatus(status, canonicalTiming = null) {
      if (this.closing || !status) return;
      const deck = status.deviceId || 0;
      if (!deck) return;
      const timing = resolvePublishedTiming(status, canonicalTiming, this.options);
      const bpm = normalizeArenaBpm(firstFiniteNumber(status.effectiveBpm, status.trackBpm, status.bpm));
      const beatInMeasure = normalizeBeatInMeasure(firstFiniteNumber(status.beatInMeasure, beatToMeasure(status.beat)));
      if (this.options.oscEnabled && this.oscSocket) {
        this.sendOscChanged(`/vj/deck/${deck}/bpm`, status.effectiveBpm || status.trackBpm || 0, OSC_FAST_INTERVAL_MS);
        this.sendOscChanged(`/vj/deck/${deck}/beat`, status.beat || 0, OSC_FAST_INTERVAL_MS);
        this.sendOscChanged(`/vj/deck/${deck}/bar`, status.beatInMeasure || 0, OSC_FAST_INTERVAL_MS);
        this.sendOscChanged(`/vj/deck/${deck}/playing`, status.isPlayingFlag ? 1 : 0, Number.POSITIVE_INFINITY);
        this.sendOscChanged(`/vj/deck/${deck}/master`, status.isMaster ? 1 : 0, Number.POSITIVE_INFINITY);
        this.sendOscChanged(`/vj/deck/${deck}/onair`, status.isOnAir ? 1 : 0, Number.POSITIVE_INFINITY);
        this.sendOscChanged(`/vj/deck/${deck}/sync`, status.isSync ? 1 : 0, Number.POSITIVE_INFINITY);
        this.sendOscChanged(`/vj/deck/${deck}/timingValid`, timing ? 1 : 0, Number.POSITIVE_INFINITY);
        if (timing) {
          this.sendOscChanged(`/vj/deck/${deck}/elapsed`, timing.elapsedMs, OSC_FAST_INTERVAL_MS);
          if (timing.remainingMs !== null) this.sendOscChanged(`/vj/deck/${deck}/remaining`, timing.remainingMs, OSC_FAST_INTERVAL_MS);
          if (timing.progress !== null) this.sendOscChanged(`/vj/deck/${deck}/progress`, timing.progress, OSC_FAST_INTERVAL_MS);
          this.sendOscChanged(`/vj/deck/${deck}/timecode`, timing.timecode, OSC_FAST_INTERVAL_MS);
          this.sendOscChanged(`/vj/deck/${deck}/timecode/frame`, timing.frame, OSC_FAST_INTERVAL_MS);
        }
        this.sendOscChanged(`/vj/deck/${deck}/title`, status.title || '', Number.POSITIVE_INFINITY);
        this.sendOscChanged(`/vj/deck/${deck}/artist`, status.artist || '', Number.POSITIVE_INFINITY);
        this.sendOscChanged(`/vj/deck/${deck}/key`, status.key || '', Number.POSITIVE_INFINITY);
      }
      const outputTiming = {
        deck,
        trackKey: canonicalTiming?.trackKey || status.trackKey || '',
        elapsedMs: timing?.elapsedMs ?? null,
        totalMs: timing?.totalMs ?? null,
        remainingMs: timing?.remainingMs ?? null,
        progress: timing?.progress ?? null,
        frame: timing?.frame ?? null,
        timecode: timing?.timecode ?? null,
        source: timing?.source || 'none',
        stale: timing?.stale ?? true,
        bpm,
        beatInMeasure
      };
      if (this.options.arenaTimecodeEnabled) this.publishArenaTimecode(status, outputTiming);
      if (this.options.arenaPioneerEnabled) {
        if (timing) this.publishArenaPioneerTcnet(status, outputTiming);
        else this.invalidateArenaPioneerDeck(deck);
      }
      if (this.options.timecodeDemoEnabled) this.publishLtcDemo(status, outputTiming);
    }

    publishLayer(layer) {
      if (this.closing || !this.oscSocket || !layer) return;
      const id = layer.id || layer.layerId || 0;
      if (!this.options.oscEnabled) return;
      const layerTimeMs = firstFiniteNumber(layer.timeMs, layer.positionMs);
      this.sendOscChanged(`/vj/layer/${id}/timingValid`, layerTimeMs !== null ? 1 : 0, Number.POSITIVE_INFINITY);
      if (layerTimeMs !== null) {
        this.sendOscChanged(`/vj/layer/${id}/time`, layerTimeMs, OSC_FAST_INTERVAL_MS);
        this.sendOscChanged(`/vj/layer/${id}/timecode`, layer.timecode || formatTimecode(layerTimeMs, this.options.timecodeFps), OSC_FAST_INTERVAL_MS);
      }
      this.sendOscChanged(`/vj/layer/${id}/beat`, layer.beatMarker || layer.beatNumber || 0, OSC_FAST_INTERVAL_MS);
      this.sendOscChanged(`/vj/layer/${id}/onair`, layer.onAir || 0, Number.POSITIVE_INFINITY);
  }

    publishArenaTimecode(status, timing) {
      const decision = selectOutputSource(this.arenaSource, status, timing, true);
      this.arenaSource = decision.source;
      if (decision.action === 'ignore') return;
      const layer = this.options.arenaLayer;
      const clip = this.options.arenaClip;
      if (this.oscSocket) {
        this.sendOscChanged('/vj/arena/sourceDeck', timing.deck, Number.POSITIVE_INFINITY);
        this.sendOscChanged('/vj/arena/timingValid', timing.elapsedMs !== null ? 1 : 0, Number.POSITIVE_INFINITY);
        if (timing.timecode !== null) this.sendOscChanged('/vj/arena/timecode', timing.timecode, ARENA_INTERVAL_MS);
        if (timing.elapsedMs !== null) this.sendOscChanged('/vj/arena/elapsed', timing.elapsedMs, ARENA_INTERVAL_MS);
        if (timing.progress !== null) this.sendOscChanged('/vj/arena/progress', timing.progress, ARENA_INTERVAL_MS);
        if (this.options.arenaClipPositionEnabled && timing.progress !== null) {
          this.sendOscChanged(`/composition/layers/${layer}/clips/${clip}/transport/position`, timing.progress, ARENA_INTERVAL_MS);
        }
      }
      if (this.options.arenaApiEnabled) {
        if (this.options.arenaClipPositionEnabled && timing.progress !== null) this.sendArenaApiPosition(layer, clip, timing.progress);
        this.sendArenaApiTempoAndBeat(timing);
      }
      this.state.timecode.sourceDeck = timing.deck;
      this.state.timecode.timecode = timing.timecode ?? null;
      this.state.timecode.bpm = timing.bpm || null;
      this.state.timecode.beatInMeasure = timing.beatInMeasure || null;
      this.state.timecode.clipPositionEnabled = this.options.arenaClipPositionEnabled;
    }

    publishLtcDemo(status, timing) {
      if (!this.ltcDemo) return;
      const decision = this.resolveLtcDemoSource(status, timing);
      if (decision.action === 'ignore') return;
      if (decision.action === 'hold') {
        const ltcDemo = this.ltcDemo.hold({
          sourceDeck: decision.deck || timing.deck,
          timecode: timing.timecode,
          bpm: timing.bpm || null,
          beatInMeasure: timing.beatInMeasure || null,
          outputLayer: this.options.timecodeDemoOutputLayer,
          sourceMode: this.options.timecodeDemoSourceMode,
          lastSeenAt: new Date().toISOString()
        });
        this.state.ltcDemo = ltcDemo;
        if (this.state.timecode?.enabled) {
          this.state.timecode.sourceDeck = ltcDemo.sourceDeck;
          this.state.timecode.timecode = ltcDemo.timecode;
          this.state.timecode.bpm = ltcDemo.bpm || null;
          this.state.timecode.beatInMeasure = ltcDemo.beatInMeasure || null;
          this.state.timecode.ltcDemoPlaying = false;
          this.state.timecode.ltcDemoSourceMode = this.options.timecodeDemoSourceMode;
          this.state.timecode.ltcDemoOutputLayer = this.options.timecodeDemoOutputLayer;
          if (this.state.timecode.lastError?.startsWith('LTC Demo:')) this.state.timecode.lastError = null;
        }
        return;
      }
      const ltcDemo = this.ltcDemo.update(timing, {
        deck: timing.deck,
        trackKey: timing.trackKey || status.trackKey || '',
        trackId: status.trackId || '',
        title: status.title || '',
        artist: status.artist || '',
        playbackRate: playbackRateFromStatus(status)
      });
      this.state.ltcDemo = ltcDemo;
      if (this.state.timecode?.enabled) {
        this.state.timecode.sourceDeck = ltcDemo.sourceDeck;
        this.state.timecode.timecode = ltcDemo.timecode;
        this.state.timecode.bpm = ltcDemo.bpm || null;
          this.state.timecode.beatInMeasure = ltcDemo.beatInMeasure || null;
          this.state.timecode.ltcDemoPlaying = Boolean(ltcDemo.playing);
          this.state.timecode.ltcDemoSourceMode = this.options.timecodeDemoSourceMode;
          this.state.timecode.ltcDemoOutputLayer = this.options.timecodeDemoOutputLayer;
          if (ltcDemo.lastError) this.state.timecode.lastError = ltcDemo.lastError;
        else if (this.state.timecode.lastError?.startsWith('LTC Demo:') || this.state.timecode.lastError?.startsWith('Arena SMPTE:')) {
          this.state.timecode.lastError = null;
        }
      }
    }

    resolveLtcDemoSource(status = {}, timing = {}) {
      const deck = Number(timing.deck || status.deviceId || 0);
      if (!deck) return {action: 'ignore', deck: null};
      const sourceMode = normalizeLtcSourceMode(this.options.timecodeDemoSourceMode);
      if (sourceMode.startsWith('deck-')) {
        const targetDeck = Number(sourceMode.slice(5));
        if (deck !== targetDeck) return {action: 'ignore', deck};
        const playing = isDeckActivelyPlaying(status) && Number.isFinite(timing.elapsedMs);
        return {action: playing ? 'active' : 'hold', deck};
      }

      const decision = selectOutputSource(this.ltcDemoSource, status, timing, false);
      this.ltcDemoSource = decision.source;
      return {action: decision.action, deck};
    }

    sendArenaApiTempoAndBeat(timing) {
      const generation = this.outputGeneration;
      const now = Date.now();
      const tempo = normalizeArenaBpm(timing.bpm);
      const beatInMeasure = normalizeBeatInMeasure(timing.beatInMeasure);
      const previousBeat = this.arenaApiLastBeat?.deck === timing.deck ? this.arenaApiLastBeat.beatInMeasure : null;
      const beatChanged = beatInMeasure !== null && beatInMeasure !== previousBeat;
      if (beatInMeasure !== null && beatChanged) {
        this.arenaApiLastBeat = {deck: timing.deck, beatInMeasure, seenAt: now};
      }

      const tempoDue = tempo !== null &&
        now - this.arenaApiLastTempoSentAt >= ARENA_TEMPO_MIN_INTERVAL_MS &&
        (this.arenaApiLastTempo === null || Math.abs(tempo - this.arenaApiLastTempo) >= 0.05 || now - this.arenaApiLastTempoSentAt >= ARENA_TEMPO_REFRESH_MS);
      const resyncDue = beatChanged && beatInMeasure === 1 && now - this.arenaApiLastResyncAt >= ARENA_RESYNC_MIN_INTERVAL_MS;
      if (this.arenaApiTempoPending || (!tempoDue && !resyncDue)) return;

      const tempocontroller = {};
      if (tempoDue) tempocontroller.tempo = {value: tempo};
      if (resyncDue) tempocontroller.resync = {value: true};
      this.arenaApiTempoPending = true;
      this.arenaApiLastTempoSentAt = now;
      if (resyncDue) this.arenaApiLastResyncAt = now;

      this.putArenaCompositionPatch({tempocontroller})
        .then(() => {
          if (generation !== this.outputGeneration) return;
          if (tempoDue) this.arenaApiLastTempo = tempo;
          if (this.state.timecode?.lastError?.startsWith('Arena API:')) this.state.timecode.lastError = null;
        })
        .catch((error) => {
          if (generation !== this.outputGeneration) return;
          if (this.state.timecode) this.state.timecode.lastError = `Arena API: ${error.message}`;
        })
        .finally(() => {
          if (generation === this.outputGeneration) this.arenaApiTempoPending = false;
        });
    }

    sendArenaApiPosition(layer, clip, progress) {
      const generation = this.outputGeneration;
      const normalized = Math.max(0, Math.min(1, Number(progress || 0)));
      const now = Date.now();
      if (this.arenaApiPending || now - this.arenaApiLastSentAt < ARENA_INTERVAL_MS) return;
      this.arenaApiPending = true;
      this.arenaApiLastSentAt = now;

      this.resolveArenaClipMax(layer, clip, generation)
        .then((maxMs) => {
          if (generation !== this.outputGeneration) return null;
          if (!Number.isFinite(maxMs) || maxMs <= 0) return null;
          const positionMs = Math.max(0, Math.min(maxMs, normalized * maxMs));
          return this.putArenaClipPosition(layer, clip, positionMs);
        })
        .then(() => {
          if (generation !== this.outputGeneration) return;
          if (this.state.timecode?.lastError?.startsWith('Arena API:')) this.state.timecode.lastError = null;
        })
        .catch((error) => {
          if (generation !== this.outputGeneration) return;
          if (this.state.timecode) this.state.timecode.lastError = `Arena API: ${error.message}`;
        })
        .finally(() => {
          if (generation === this.outputGeneration) this.arenaApiPending = false;
        });
    }

    resolveArenaClipMax(layer, clip, generation = this.outputGeneration) {
      const key = `${layer}:${clip}`;
      const now = Date.now();
      if (this.arenaApiClip?.key === key && now - this.arenaApiClip.fetchedAt < ARENA_API_CLIP_TTL_MS) {
        return Promise.resolve(this.arenaApiClip.maxMs);
      }

      return this.arenaApiRequest('GET', `/api/v1/composition/layers/${layer}/clips/${clip}`)
        .then((body) => {
          if (generation !== this.outputGeneration) return null;
          const maxMs = Number(body?.transport?.position?.max || 0);
          this.arenaApiClip = {key, maxMs, fetchedAt: Date.now()};
          return maxMs;
        });
    }

    putArenaClipPosition(layer, clip, positionMs) {
      return this.arenaApiRequest('PUT', `/api/v1/composition/layers/${layer}/clips/${clip}`, {
        transport: {
          position: {
            value: positionMs
          }
        }
      });
    }

    putArenaCompositionPatch(body) {
      return this.arenaApiRequest('PUT', '/api/v1/composition', body);
    }

    arenaApiRequest(method, requestPath, body = null) {
      return new Promise((resolve, reject) => {
        const payload = body ? JSON.stringify(body) : null;
        const request = http.request({
          host: this.options.arenaApiHost,
          port: this.options.arenaApiPort,
          path: requestPath,
          method,
          timeout: 800,
          headers: payload ? {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload)
          } : {}
        }, (response) => {
          let text = '';
          response.setEncoding('utf8');
          response.on('data', (chunk) => {
            text += chunk;
          });
          response.on('end', () => {
            if (response.statusCode >= 400) {
              reject(new Error(`${response.statusCode} ${text.slice(0, 120)}`.trim()));
              return;
            }

            if (!text) {
              resolve(null);
              return;
            }

            try {
              resolve(JSON.parse(text));
            } catch (error) {
              reject(new Error(`Invalid JSON from Arena API: ${error.message}`));
            }
          });
        });

        request.on('timeout', () => request.destroy(new Error('request timeout')));
        request.on('error', reject);
        if (payload) request.write(payload);
        request.end();
      });
    }

    publishArenaPioneerTcnet(status, timing) {
      if (!this.arenaPioneerSocket || !timing.deck) return;
      const now = Date.now();
      const layer = tcnetLayerFromStatus(status, timing);
      this.arenaPioneerLayers.set(layer.id, {...(this.arenaPioneerLayers.get(layer.id) || {}), ...layer, lastSeen: now});
      for (const [id, item] of this.arenaPioneerLayers) {
        if (now - item.lastSeen > ARENA_PIONEER_STALE_MS) this.arenaPioneerLayers.delete(id);
      }

      const layers = Array.from(this.arenaPioneerLayers.values());
      const peers = this.getArenaPioneerPeers();
      const nodeCount = Math.max(ARENA_PIONEER_MIN_NODE_COUNT, layers.length);
      const source = chooseArenaPioneerSource(layers);
      if (source) {
        this.state.arenaPioneer.sourceDeck = source.deck || source.source || source.id;
        if (this.state.timecode.enabled) {
          this.state.timecode.sourceDeck = source.deck || source.source || source.id;
          this.state.timecode.timecode = formatTimecode(source.timeMs, this.options.timecodeFps);
          this.state.timecode.bpm = source.bpm || null;
          this.state.timecode.beatInMeasure = source.beatMarker || null;
        }
      }

      if (now - this.arenaPioneerLastOptInAt >= ARENA_PIONEER_OPT_IN_INTERVAL_MS) {
        this.arenaPioneerLastOptInAt = now;
        const packet = makeOptInPacket({
          nodeId: ARENA_PIONEER_NODE_ID,
          nodeName: ARENA_PIONEER_NODE_NAME,
          seq: this.nextArenaPioneerSeq(),
          nodeType: 2,
          nodeOptions: ARENA_PIONEER_NODE_OPTIONS,
          listenerPort: this.options.arenaPioneerListenerPort,
          nodeCount,
          uptimeSeconds: Math.floor((now - (this.arenaPioneerStartedAtMs || now)) / 1000),
          vendor: ARENA_PIONEER_VENDOR,
          appName: ARENA_PIONEER_APP_NAME,
          appVersion: ARENA_PIONEER_APP_VERSION
        });
        this.sendArenaPioneerPacket(packet, this.options.arenaPioneerControlPort, ARENA_PIONEER_BROADCAST_HOST);
        this.sendArenaPioneerToPeerPorts(packet, peers);
      }

      if (now - this.arenaPioneerLastStatusAt >= ARENA_PIONEER_STATUS_INTERVAL_MS) {
        this.arenaPioneerLastStatusAt = now;
        const packet = makeStatusPacket({
          nodeId: ARENA_PIONEER_NODE_ID,
          nodeName: ARENA_PIONEER_NODE_NAME,
          seq: this.nextArenaPioneerSeq(),
          nodeType: 2,
          nodeOptions: ARENA_PIONEER_NODE_OPTIONS,
          listenerPort: this.options.arenaPioneerListenerPort,
          nodeCount,
          layers
        });
        this.sendArenaPioneerPacket(packet, this.options.arenaPioneerControlPort, ARENA_PIONEER_BROADCAST_HOST);
        this.sendArenaPioneerToPeerPorts(packet, peers);
      }

      if (now - this.arenaPioneerLastTimeAt >= ARENA_INTERVAL_MS) {
        this.arenaPioneerLastTimeAt = now;
        const packet = makeTimePacket({
          nodeId: ARENA_PIONEER_NODE_ID,
          nodeName: ARENA_PIONEER_NODE_NAME,
          seq: this.nextArenaPioneerSeq(),
          nodeType: 2,
          nodeOptions: ARENA_PIONEER_NODE_OPTIONS,
          fps: this.options.timecodeFps,
          layers
        });
        this.sendArenaPioneerPacket(packet, this.options.arenaPioneerTimePort, ARENA_PIONEER_BROADCAST_HOST);
        this.sendArenaPioneerToPeerPorts(packet, peers);
      }

      if (now - this.arenaPioneerLastMetricsAt >= ARENA_PIONEER_METRICS_INTERVAL_MS) {
        this.arenaPioneerLastMetricsAt = now;
        for (const item of layers) {
          const packet = makeMetricsPacket({
            nodeId: ARENA_PIONEER_NODE_ID,
            nodeName: ARENA_PIONEER_NODE_NAME,
            seq: this.nextArenaPioneerSeq(),
            nodeType: 2,
            nodeOptions: ARENA_PIONEER_NODE_OPTIONS,
            layerId: item.id,
            state: item.state,
            syncMaster: item.syncMaster,
            beatMarker: item.beatMarker,
            trackLengthMs: item.totalTimeMs,
            positionMs: item.timeMs,
            speedPercent: item.speedPercent,
            beatNumber: item.beatNumber,
            bpm: item.bpm,
            trackId: item.trackId
          });
          this.sendArenaPioneerToPeerPorts(packet, peers);
        }
      }

      for (const item of layers) {
        const metadataKey = `${item.id}:${item.trackId}:${item.artist}:${item.title}`;
        const sentAt = this.arenaPioneerMetadataSentAt.get(metadataKey) || 0;
        if (now - sentAt < ARENA_PIONEER_METADATA_INTERVAL_MS) continue;
        this.arenaPioneerMetadataSentAt.set(metadataKey, now);
        const packet = makeMetadataPacket({
          nodeId: ARENA_PIONEER_NODE_ID,
          nodeName: ARENA_PIONEER_NODE_NAME,
          seq: this.nextArenaPioneerSeq(),
          nodeType: 2,
          nodeOptions: ARENA_PIONEER_NODE_OPTIONS,
          layerId: item.id,
          artist: item.artist,
          title: item.title,
          trackId: item.trackId
        });
        this.sendArenaPioneerToPeerPorts(packet, peers);
      }
    }

    invalidateArenaPioneerDeck(deck) {
      const deviceId = Number(deck || 0);
      if (!deviceId) return;
      const hadLayer = this.arenaPioneerLayers.delete(deviceId);
      const wasSource = this.state.arenaPioneer.sourceDeck === deviceId || this.state.timecode?.sourceDeck === deviceId;
      if (!hadLayer && !wasSource) return;
      const layers = Array.from(this.arenaPioneerLayers.values());
      const source = chooseArenaPioneerSource(layers);
      this.state.arenaPioneer.sourceDeck = source?.deck || source?.source || source?.id || null;
      if (this.state.timecode?.sourceDeck === deviceId || !source) {
        this.state.timecode.sourceDeck = source?.deck || source?.source || source?.id || null;
        this.state.timecode.timecode = source ? formatTimecode(source.timeMs, this.options.timecodeFps) : null;
      }
      if (!this.arenaPioneerSocket) return;

      const peers = this.getArenaPioneerPeers();
      const packet = makeStatusPacket({
        nodeId: ARENA_PIONEER_NODE_ID,
        nodeName: ARENA_PIONEER_NODE_NAME,
        seq: this.nextArenaPioneerSeq(),
        nodeType: 2,
        nodeOptions: ARENA_PIONEER_NODE_OPTIONS,
        listenerPort: this.options.arenaPioneerListenerPort,
        nodeCount: Math.max(ARENA_PIONEER_MIN_NODE_COUNT, layers.length),
        layers
      });
      this.arenaPioneerLastStatusAt = Date.now();
      this.sendArenaPioneerPacket(packet, this.options.arenaPioneerControlPort, ARENA_PIONEER_BROADCAST_HOST);
      this.sendArenaPioneerToPeerPorts(packet, peers);
    }

    async startArenaPioneerTcnet() {
      const socket = dgram.createSocket({type: 'udp4', reuseAddr: true});
      this.arenaPioneerSocket = socket;
      this.arenaPioneerStartedAtMs = Date.now();
      const sourcePort = arenaPioneerSourcePortFromListener(this.options.arenaPioneerListenerPort);
      this.state.arenaPioneer = {
        enabled: true,
        host: this.options.arenaPioneerHost,
        controlPort: this.options.arenaPioneerControlPort,
        timePort: this.options.arenaPioneerTimePort,
        sourcePort,
        sourceDeck: null,
        peers: this.getArenaPioneerPeers().length,
        lastError: null
      };
      await new Promise((resolve, reject) => {
        const onInitialError = (error) => {
          this.state.arenaPioneer.lastError = error.message;
          reject(error);
        };
        socket.once('error', onInitialError);
        socket.bind(sourcePort, () => {
          socket.off('error', onInitialError);
          socket.on('error', (error) => {
            this.state.arenaPioneer.lastError = error.message;
          });
          try {
            socket.setBroadcast(true);
            resolve();
          } catch (error) {
            this.state.arenaPioneer.lastError = error.message;
            reject(error);
          }
        });
      });
    }

    sendArenaPioneerPacket(packet, port, host = this.options.arenaPioneerHost) {
      if (!this.arenaPioneerSocket) return;
      if (this.options.recordArenaPioneerPacket) {
        this.options.recordArenaPioneerPacket(packet, {host, port});
      }
      if (host === ARENA_PIONEER_BROADCAST_HOST) {
        try {
          this.arenaPioneerSocket.setBroadcast(true);
        } catch (error) {
          this.state.arenaPioneer.lastError = error.message;
        }
      }
      this.arenaPioneerSocket.send(packet, port, host, (error) => {
        if (error) this.state.arenaPioneer.lastError = error.message;
      });
    }

    sendArenaPioneerResponsePacket(packet, port, host, localPort) {
      if (this.options.recordArenaPioneerPacket) {
        this.options.recordArenaPioneerPacket(packet, {host, port, localPort});
      }
      if (
        localPort &&
        this.options.sendTcnetPacketFromPort &&
        this.options.sendTcnetPacketFromPort(packet, {host, port}, localPort)
      ) {
        return;
      }
      this.sendArenaPioneerPacket(packet, port, host);
    }

    sendArenaPioneerToPeers(packet, peers = this.getArenaPioneerPeers()) {
      for (const peer of peers) {
        if (!peer.source || !peer.listenerPort) continue;
        this.sendArenaPioneerPacket(packet, peer.listenerPort, peer.source);
      }
    }

    sendArenaPioneerToPeerPorts(packet, peers = this.getArenaPioneerPeers()) {
      for (const peer of peers) {
        if (!peer.source) continue;
        const ports = new Set([peer.listenerPort, peer.sourcePort]);
        for (const port of ports) {
          if (port) this.sendArenaPioneerPacket(packet, port, peer.source);
        }
      }
    }

    nextArenaPioneerSeq() {
      this.arenaPioneerSeq = (this.arenaPioneerSeq + 1) & 0xff;
      return this.arenaPioneerSeq;
    }

  async startWebSocket(port, host = LOOPBACK_HOST) {
    const server = new WebSocketServer({
      host,
      port,
      verifyClient: ({req}) => isRawWebSocketOriginAllowed(req)
    });
    this.wsServer = server;
    server.on('connection', (client) => {
      client.on('error', () => client.terminate());
      this.state.websocket.clients = server.clients.size;
    });
    this.state.websocket = {enabled: true, host, port, clients: 0, lastError: null};
    await waitForListening(server, (error) => {
      this.state.websocket.lastError = error.message;
    });
    server.on('error', (error) => {
      this.state.websocket.lastError = error.message;
    });
  }

  async startWebConsole(port, host = LOOPBACK_HOST) {
    const html = createRemoteMonitorHtml();
    const webConsoleWsServer = new WebSocketServer({noServer: true});
    this.webConsoleWsServer = webConsoleWsServer;
    webConsoleWsServer.on('connection', (client) => {
      client.on('error', () => client.terminate());
      this.state.webConsole.clients = webConsoleWsServer.clients.size;
      if (this.lastMonitorState) {
        this.sendSnapshot(client, JSON.stringify({type: 'state', payload: sanitizePublicMonitorState(this.lastMonitorState)}));
      }
    });
    webConsoleWsServer.on('error', (error) => {
      this.state.webConsole.lastError = error.message;
    });

    this.httpServer = http.createServer((request, response) => this.handleWebConsoleRequest(request, response, html));
    this.httpServer.on('upgrade', (request, socket, head) => {
      this.handleWebConsoleUpgrade(request, socket, head, webConsoleWsServer);
    });

    this.state.webConsole = {enabled: true, host, port, url: `http://${host}:${port}`, clients: 0, lastError: null};
    const server = this.httpServer;
    server.listen(port, host);
    await waitForListening(server, (error) => {
      this.state.webConsole.lastError = error.message;
    });
    server.on('error', (error) => {
      this.state.webConsole.lastError = error.message;
    });
  }

  handleWebConsoleUpgrade(request, socket, head, webConsoleWsServer = this.webConsoleWsServer) {
    if (!isWebConsoleOriginAllowed(request)) {
      rejectWebConsoleUpgrade(socket, 403, 'Forbidden');
      return false;
    }

    const url = parseWebConsoleRequestUrl(request);
    if (!url) {
      rejectWebConsoleUpgrade(socket, 400, 'Bad Request');
      return false;
    }
    if (url.pathname !== '/ws' || !webConsoleWsServer) {
      rejectWebConsoleUpgrade(socket, 404, 'Not Found');
      return false;
    }

    webConsoleWsServer.handleUpgrade(request, socket, head, (client) => {
      webConsoleWsServer.emit('connection', client, request);
    });
    return true;
  }

  handleWebConsoleRequest(request, response, html = createRemoteMonitorHtml()) {
    if (!isWebConsoleOriginAllowed(request)) {
      response.writeHead(403, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      response.end('Forbidden');
      return;
    }

    const url = parseWebConsoleRequestUrl(request);
    if (!url) {
      response.writeHead(400, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      response.end('Bad Request');
      return;
    }
    if (url.pathname === '/state.json') {
      const body = JSON.stringify(sanitizePublicMonitorState(this.lastMonitorState || {running: false}));
      response.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      response.end(body);
      return;
    }

    if (url.pathname === '/tcnet-capture.jsonl') {
      const body = this.options.getTcnetCaptureJsonl ? this.options.getTcnetCaptureJsonl() : '';
      response.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      response.end(body);
      return;
    }

    if (url.pathname === '/refresh') {
      if (request.method === 'OPTIONS') {
        response.writeHead(204, {
          'Cache-Control': 'no-store',
          Allow: 'POST, OPTIONS'
        });
        response.end();
        return;
      }

      if (request.method !== 'POST') {
        response.writeHead(405, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          Allow: 'POST, OPTIONS'
        });
        response.end(JSON.stringify({ok: false, error: 'Use POST /refresh'}));
        return;
      }

      const monitor = this.lastMonitorState;
      if (!monitor?.running || monitor.linkStatus?.mode !== 'full' || monitor.linkStatus.ready !== true ||
          monitor.linkStatus.refreshAllowed === false) {
        response.writeHead(409, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        response.end(JSON.stringify({ok: false, error: '完整监看尚未就绪'}));
        return;
      }

      try {
        const result = this.options.forceRefresh ? this.options.forceRefresh() : {refreshed: 0};
        response.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        response.end(JSON.stringify({ok: true, result}));
      } catch (error) {
        response.writeHead(500, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        response.end(JSON.stringify({ok: false, error: error.message}));
      }
      return;
    }

    if (url.pathname === '/' || url.pathname === '/index.html') {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      response.end(html);
      return;
    }

    response.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8'});
    response.end('Not found');
  }

  broadcastToWebSocketServer(server, payload) {
    if (!server) return;
    for (const client of server.clients) this.sendSnapshot(client, payload);
  }

  sendSnapshot(client, payload) {
    if (client.readyState !== WebSocket.OPEN) return;
    // Each client owns one in-flight write and at most the latest snapshot.
    // Never queue a backlog of stale positions behind a large waveform.
    if (this.pendingSnapshots.has(client)) {
      this.pendingSnapshots.set(client, payload);
      return;
    }
    this.pendingSnapshots.set(client, null);
    client.send(payload, error => {
      const next = this.pendingSnapshots.get(client);
      this.pendingSnapshots.delete(client);
      if (!error && next) this.sendSnapshot(client, next);
    });
  }

  startOsc(host, port) {
    this.oscSocket = dgram.createSocket('udp4');
    this.oscSocket.on('error', (error) => {
      this.state.osc.lastError = error.message;
    });
    this.state.osc = {enabled: true, host, port, lastError: null};
  }

    sendOsc(address, value) {
      const message = encodeOscMessage(address, value);
      this.oscSocket.send(message, this.state.osc.port, this.state.osc.host, (error) => {
        if (error) this.state.osc.lastError = error.message;
      });
    }

    sendOscChanged(address, value, minIntervalMs = 0) {
      const previous = this.oscCache.get(address);
      const now = Date.now();
      const lastSentAt = this.oscSentAt.get(address) || 0;
      if (previous === value && now - lastSentAt < minIntervalMs) return;
      if (previous === value && minIntervalMs === Number.POSITIVE_INFINITY) return;
      this.oscCache.set(address, value);
      this.oscSentAt.set(address, now);
      this.sendOsc(address, value);
    }
  }

let remoteMonitorHtml;
function createRemoteMonitorHtml() {
  // Keep the public route a single, self-contained document, including in app.asar.
  if (!remoteMonitorHtml) {
    const read = name => fs.readFileSync(path.join(__dirname, name), 'utf8');
    const modules = ['displayClock.js', 'waveformPainter.js', 'displayFrames.js'].map(read).join('\n');
    remoteMonitorHtml = read('webMonitor.html').replace('/* LINK_DISPLAY_MODULES */', () => modules);
  }
  return remoteMonitorHtml;
}

function encodeOscMessage(address, value) {
  const type = Number.isInteger(value) ? 'i' : typeof value === 'number' ? 'f' : 's';
  const parts = [oscString(address), oscString(`,${type}`)];

  if (type === 'i') {
    const buf = Buffer.alloc(4);
    buf.writeInt32BE(value);
    parts.push(buf);
  } else if (type === 'f') {
    const buf = Buffer.alloc(4);
    buf.writeFloatBE(value);
    parts.push(buf);
  } else {
    parts.push(oscString(String(value)));
  }

  return Buffer.concat(parts);
}

function oscString(value) {
  const raw = Buffer.from(`${value}\0`, 'utf8');
  const padding = (4 - (raw.length % 4)) % 4;
  return Buffer.concat([raw, Buffer.alloc(padding)]);
}

function formatTimecode(ms, fps = DEFAULT_TIMECODE_FPS) {
  const frameRate = normalizeTimecodeFps(fps);
  const totalFrames = Math.max(0, Math.floor((Number(ms || 0) * frameRate) / 1000));
  const frames = totalFrames % frameRate;
  const totalSeconds = Math.floor(totalFrames / frameRate);
  const seconds = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const minutes = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);
  return [hours, minutes, seconds, frames].map((part) => String(part).padStart(2, '0')).join(':');
}

function timecodeFrame(ms, fps = DEFAULT_TIMECODE_FPS) {
  const frameRate = normalizeTimecodeFps(fps);
  return Math.max(0, Math.floor((Number(ms || 0) * frameRate) / 1000));
}

function normalizeTimecodeFps(value) {
  const numeric = Math.round(Number(value || DEFAULT_TIMECODE_FPS));
  if ([24, 25, 30].includes(numeric)) return numeric;
  return DEFAULT_TIMECODE_FPS;
}

function normalizeLtcSourceMode(value) {
  const text = String(value || 'auto').trim().toLowerCase();
  return /^deck-[1-4]$/.test(text) ? text : 'auto';
}

function firstFiniteNumber(...values) {
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue;
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
  }
  return null;
}

function resolvePublishedTiming(status, canonicalTiming, options = {}) {
  const supplied = canonicalTiming !== null && canonicalTiming !== undefined;
  const elapsedMs = firstFiniteNumber(canonicalTiming?.elapsedMs);
  if (supplied && elapsedMs === null) return null;

  const resolvedElapsedMs = elapsedMs ?? firstFiniteNumber(
    status.positionMs,
    status.elapsedMs,
    status.playbackPositionMs,
    status.timeMs
  );
  if (resolvedElapsedMs === null) return null;

  const totalMs = firstFiniteNumber(canonicalTiming?.totalMs, status.trackLengthMs, status.totalMs, status.durationMs);
  const remainingMs = firstFiniteNumber(canonicalTiming?.remainingMs) ??
    (totalMs === null ? null : Math.max(0, totalMs - resolvedElapsedMs));
  const progress = firstFiniteNumber(canonicalTiming?.progress) ??
    (totalMs && totalMs > 0 ? Math.max(0, Math.min(1, resolvedElapsedMs / totalMs)) : null);
  const frame = firstFiniteNumber(canonicalTiming?.frame) ??
    timecodeFrame(resolvedElapsedMs + Number(options.timecodeOffsetMs || 0), options.timecodeFps);
  const timecode = canonicalTiming?.timecode ||
    formatTimecode(resolvedElapsedMs + Number(options.timecodeOffsetMs || 0), options.timecodeFps);

  return {
    elapsedMs: resolvedElapsedMs,
    totalMs,
    remainingMs,
    progress,
    frame,
    timecode,
    source: canonicalTiming?.source || 'explicit',
    stale: Boolean(canonicalTiming?.stale)
  };
}

function normalizeArenaBpm(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return Math.max(20, Math.min(500, Number(numeric.toFixed(2))));
}

function normalizeBeatInMeasure(value) {
  const numeric = Math.round(Number(value));
  if (!Number.isFinite(numeric) || numeric < 1) return null;
  return ((numeric - 1) % 4) + 1;
}

function isDeckActivelyPlaying(status = {}) {
  return Boolean(status.isPlayingFlag) || ['Playing', 'Looping', 'Beat'].includes(status.playStateName);
}

// Choose only from live updates. Retain a tied source through a crossfade,
// and require sustained higher priority before preempting a working clock.
// Arena can still follow BPM when no deck has a usable position.
function selectOutputSource(current, status, timing, allowTempo) {
  const now = Date.now();
  const deck = timing.deck;
  const playing = isDeckActivelyPlaying(status);
  const clock = playing && Number.isFinite(timing.elapsedMs);
  const role = status.isMaster ? 3 : status.isOnAir ? 2 : playing ? 1 : 0;
  const ignore = {action: 'ignore', source: current};
  if (!clock && !(allowTempo && role)) {
    if (current?.candidate?.deck === deck) current.candidate = null;
    return current?.deck === deck ? {action: 'hold', source: null} : ignore;
  }
  const priority = (clock ? 10 : 0) + role;
  const source = {deck, priority, lastSeen: now, clock};
  if (current && now - current.lastSeen < SOURCE_TIMEOUT_MS) {
    const candidate = current.candidate;
    if (current.deck === deck) {
      if (candidate?.priority > priority) source.candidate = candidate;
    } else if (priority <= current.priority) {
      if (candidate?.deck === deck) current.candidate = null;
      return ignore;
    } else if (current.clock === clock) {
      if (!candidate || now - candidate.lastSeen >= SOURCE_TIMEOUT_MS ||
          priority > candidate.priority || (candidate.deck === deck && priority !== candidate.priority)) {
        current.candidate = {deck, priority, since: now, lastSeen: now};
        return ignore;
      }
      if (candidate.deck !== deck) return ignore;
      candidate.lastSeen = now;
      if (now - candidate.since < SOURCE_CONFIRM_MS) return ignore;
    }
  }
  return {action: 'active', source};
}

function playbackRateFromStatus(status = {}) {
  const pitchPercent = firstFiniteNumber(status.precisePitchPercent, status.effectivePitch, status.sliderPitch);
  if (pitchPercent === null) return 1;
  return Math.max(0.25, Math.min(4, 1 + pitchPercent / 100));
}

function beatToMeasure(beat) {
  const numeric = Math.round(Number(beat));
  if (!Number.isFinite(numeric) || numeric < 1) return null;
  return ((numeric - 1) % 4) + 1;
}

function clampInteger(value, min, max, fallback) {
  const numeric = Math.round(Number(value));
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(min, Math.min(max, numeric));
}

function arenaPioneerSourcePortFromListener(listenerPort) {
  const port = Number(listenerPort) - ARENA_PIONEER_SOURCE_PORT_OFFSET;
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 0;
}

function tcnetLayerFromStatus(status, timing) {
  const deck = clampInteger(timing.deck, 1, 8, 1);
  const playing = isDeckActivelyPlaying(status);
  const paused = ['Paused', 'Cue Down', 'Hold'].includes(status.playStateName);
  const trackId = firstFiniteNumber(status.trackId) || stableTrackId(status, deck);
  const pitchPercent = firstFiniteNumber(status.precisePitchPercent, status.effectivePitch, status.sliderPitch);
  return {
    id: deck,
    deck,
    name: `D${deck}`,
    source: deck,
    state: playing ? 3 : paused ? 5 : status.trackId ? 6 : 0,
    playing,
    syncMaster: Boolean(status.isMaster),
    onAir: Boolean(status.isOnAir || status.isMaster),
    beatMarker: normalizeBeatInMeasure(timing.beatInMeasure) || 0,
    beatNumber: firstFiniteNumber(status.beat) || 0,
    bpm: normalizeArenaBpm(timing.bpm) || 0,
    timeMs: Math.max(0, Math.round(Number(timing.elapsedMs || 0))),
    totalTimeMs: Math.max(0, Math.round(Number(timing.totalMs || 0))),
    speedPercent: Math.max(1, Math.min(400, Number((100 + (pitchPercent || 0)).toFixed(2)))),
    trackId,
    title: status.title || status.trackTitle || '',
    artist: status.artist || ''
  };
}

function chooseArenaPioneerSource(layers) {
  return layers
    .slice()
    .sort((a, b) => arenaPioneerPriority(b) - arenaPioneerPriority(a) || a.id - b.id)[0] || null;
}

function arenaPioneerPriority(layer) {
  if (layer.syncMaster && layer.playing) return 40;
  if (layer.syncMaster) return 30;
  if (layer.onAir && layer.playing) return 25;
  if (layer.onAir) return 20;
  if (layer.playing) return 10;
  return 0;
}

function stableTrackId(status, deck) {
  const text = `${deck}|${status.trackDeviceId || ''}|${status.trackSlot || ''}|${status.trackType || ''}|${status.title || status.trackTitle || ''}|${status.artist || ''}`;
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash || deck;
}

function sanitizePublicMonitorState(state = {}) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return {running: false};
  const sanitized = {...state};
  if (Object.hasOwn(sanitized, 'waveformFailures')) {
    sanitized.waveformFailures = sanitizePublicWaveformFailureState(sanitized.waveformFailures);
  }
  if (sanitized.health && typeof sanitized.health === 'object' && !Array.isArray(sanitized.health)) {
    sanitized.health = {...sanitized.health};
    if (Object.hasOwn(sanitized.health, 'waveformFailures')) {
      sanitized.health.waveformFailures = sanitizePublicWaveformFailureState(sanitized.health.waveformFailures);
    }
  }
  return sanitized;
}

function sanitizePublicWaveformFailureState(state = {}) {
  const total = Number(state?.total);
  return {
    total: Number.isFinite(total) ? Math.max(0, Math.round(total)) : 0,
    recent: Array.isArray(state?.recent) ? state.recent.map(sanitizePublicWaveformFailureEntry) : []
  };
}

function sanitizePublicWaveformFailureEntry(entry = {}) {
  const sanitized = {reason: sanitizePublicDiagnosticLabel(entry.reason, 'unknown')};
  const timestampMs = Date.parse(entry.timestamp || '');
  if (Number.isFinite(timestampMs)) sanitized.timestamp = new Date(timestampMs).toISOString();
  addPublicDiagnosticNumber(sanitized, 'deckId', entry.deckId);
  addPublicDiagnosticLabel(sanitized, 'stage', entry.stage);
  addPublicDiagnosticLabel(sanitized, 'waveformKind', entry.waveformKind);
  addPublicDiagnosticLabel(sanitized, 'waveformStyle', entry.waveformStyle);
  addPublicDiagnosticNumber(sanitized, 'pointCount', entry.pointCount);
  addPublicDiagnosticNumber(sanitized, 'waveformCount', entry.waveformCount);
  return sanitized;
}

function addPublicDiagnosticLabel(target, key, value) {
  const sanitized = sanitizePublicDiagnosticLabel(value);
  if (sanitized) target[key] = sanitized;
}

function addPublicDiagnosticNumber(target, key, value) {
  const numeric = Number(value);
  if (Number.isFinite(numeric)) target[key] = numeric;
}

function sanitizePublicDiagnosticLabel(value, fallback = '') {
  const sanitized = String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return sanitized || fallback;
}

function parseWebConsoleRequestUrl(request) {
  try {
    return new URL(String(request?.url || '/'), 'http://localhost');
  } catch (_error) {
    return null;
  }
}

function isWebConsoleOriginAllowed(request) {
  const originHeader = getRequestHeader(request, 'origin');
  if (originHeader === undefined) return true;
  if (typeof originHeader !== 'string' || !originHeader.trim()) return false;

  const hostHeader = getRequestHeader(request, 'host');
  if (typeof hostHeader !== 'string' || !hostHeader.trim()) return false;

  try {
    const origin = new URL(originHeader.trim());
    if (!['http:', 'https:'].includes(origin.protocol)) return false;
    if (origin.username || origin.password || origin.search || origin.hash) return false;
    return origin.host.toLowerCase() === hostHeader.trim().toLowerCase();
  } catch (_error) {
    return false;
  }
}

function isRawWebSocketOriginAllowed(request) {
  const originHeader = getRequestHeader(request, 'origin');
  if (originHeader === undefined) return true;
  if (typeof originHeader !== 'string' || !originHeader.trim()) return false;

  try {
    const origin = new URL(originHeader.trim());
    if (!['http:', 'https:'].includes(origin.protocol)) return false;
    if (origin.username || origin.password || origin.search || origin.hash) return false;
    return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(origin.hostname.toLowerCase());
  } catch (_error) {
    return false;
  }
}

function getRequestHeader(request, name) {
  const headers = request?.headers;
  if (!headers || typeof headers !== 'object') return undefined;
  const direct = headers[name];
  if (direct !== undefined) return direct;
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
  return entry?.[1];
}

function rejectWebConsoleUpgrade(socket, statusCode, statusText) {
  const body = `${statusText}\n`;
  try {
    socket.write(
      `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
      'Connection: close\r\n' +
      'Content-Type: text/plain; charset=utf-8\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      '\r\n' +
      body
    );
  } catch (_error) {
    // The connection may already be closing; destruction below is authoritative.
  }
  socket.destroy();
}

function waitForListening(resource, onError = () => {}) {
  if (resource?.listening || resource?._server?.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const handleListening = () => {
      resource.off('error', handleError);
      resolve();
    };
    const handleError = (error) => {
      resource.off('listening', handleListening);
      onError(error);
      reject(error);
    };
    resource.once('listening', handleListening);
    resource.once('error', handleError);
  });
}

function terminateWebSocketClients(server) {
  if (!server?.clients) return;
  for (const client of server.clients) {
    try {
      if (typeof client.terminate === 'function') client.terminate();
      else client.close();
    } catch (_error) {
      // Closing is best effort; the server close below remains authoritative.
    }
  }
}

function closeResource(resource) {
  if (!resource || typeof resource.close !== 'function') return Promise.resolve();
  return new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, 2000);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      resource.close(finish);
      if (typeof resource.closeAllConnections === 'function') resource.closeAllConnections();
    } catch (_error) {
      finish();
    }
  });
}

function shouldRestoreAudioForReconfigure(previous = {}, next = {}) {
  if (!previous.timecodeDemoEnabled) return false;
  if (!next.timecodeDemoEnabled) return true;
  if (previous.timecodeDemoRouteAudio !== next.timecodeDemoRouteAudio) return true;
  if (String(previous.timecodeDemoVirtualAudioName || '') !== String(next.timecodeDemoVirtualAudioName || '')) return true;
  return String(previous.timecodeDemoVirtualAudioId || '') !== String(next.timecodeDemoVirtualAudioId || '');
}

function shouldRestoreAudioAfterFailedOpen(previous = {}, next = {}) {
  if (!next.timecodeDemoEnabled) return false;
  if (!previous.timecodeDemoEnabled) return true;
  if (previous.timecodeDemoRouteAudio !== next.timecodeDemoRouteAudio) return true;
  if (String(previous.timecodeDemoVirtualAudioName || '') !== String(next.timecodeDemoVirtualAudioName || '')) return true;
  return String(previous.timecodeDemoVirtualAudioId || '') !== String(next.timecodeDemoVirtualAudioId || '');
}

module.exports = {
  BridgeService,
  createRemoteMonitorHtml,
  encodeOscMessage,
  formatTimecode,
  isRawWebSocketOriginAllowed,
  sanitizePublicMonitorState,
  timecodeFrame
};
