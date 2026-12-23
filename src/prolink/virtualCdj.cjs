// SPDX-License-Identifier: EPL-2.0
// Protocol startup templates and claim logic adapted from Deep Symmetry's
// beat-link VirtualCdj.java. See THIRD_PARTY_NOTICES.md and LICENSES/EPL-2.0.txt.

const {isIPv4} = require('node:net');
const {PROLINK_HEADER, PORTS, hasProlinkHeader, parseAnnounce} = require('./parser.cjs');

const OBSERVATION_MS = 3000;
const PEER_EXPIRY_MS = 10000;
const ANNOUNCE_INTERVAL_MS = 1500;
const STARTUP_STEP_MS = 300;

const HELLO_TEMPLATE = Buffer.from([
  0x51, 0x73, 0x70, 0x74, 0x31, 0x57, 0x6d, 0x4a, 0x4f, 0x4c, 0x0a, 0x00, 0x62, 0x65, 0x61, 0x74,
  0x2d, 0x6c, 0x69, 0x6e, 0x6b, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x01, 0x04, 0x00, 0x26, 0x01, 0x40
]);

const CLAIM_STAGE_1_TEMPLATE = Buffer.from([
  0x51, 0x73, 0x70, 0x74, 0x31, 0x57, 0x6d, 0x4a, 0x4f, 0x4c, 0x00, 0x00, 0x62, 0x65, 0x61, 0x74,
  0x2d, 0x6c, 0x69, 0x6e, 0x6b, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x01, 0x03, 0x00, 0x2c, 0x0d, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00
]);

const CLAIM_STAGE_2_TEMPLATE = Buffer.from([
  0x51, 0x73, 0x70, 0x74, 0x31, 0x57, 0x6d, 0x4a, 0x4f, 0x4c, 0x02, 0x00, 0x62, 0x65, 0x61, 0x74,
  0x2d, 0x6c, 0x69, 0x6e, 0x6b, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x01, 0x03, 0x00, 0x32, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0d, 0x00,
  0x01, 0x00
]);

const CLAIM_STAGE_3_TEMPLATE = Buffer.from([
  0x51, 0x73, 0x70, 0x74, 0x31, 0x57, 0x6d, 0x4a, 0x4f, 0x4c, 0x04, 0x00, 0x62, 0x65, 0x61, 0x74,
  0x2d, 0x6c, 0x69, 0x6e, 0x6b, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x01, 0x03, 0x00, 0x26, 0x0d, 0x00
]);

function isFlexiblePlayer(name) {
  return /^(CDJ-3000X?|XDJ-AZ)$/i.test(String(name || '').trim());
}

function isPhysicalPlayer(device) {
  if (device.id < 1 || device.id > 6) return false;
  if (/^(DJM-|rekordbox|PDL-MONITOR|beat-link)/i.test(device.name)) return false;
  return ![2, 3, 4].includes(device.type) || /^(CDJ|XDJ)-/i.test(device.name);
}

function directedBroadcast(ip, netmask) {
  if (!isIPv4(ip) || !isIPv4(netmask)) return null;
  const address = ipToBuffer(ip).readUInt32BE();
  const mask = ipToBuffer(netmask).readUInt32BE();
  const hosts = ~mask >>> 0;
  // Reject noncontiguous masks, /31, /32 and the limited broadcast address.
  if ((hosts & (hosts + 1)) || hosts < 3 || !(address & hosts) || (address & hosts) === hosts) return null;
  const broadcast = (address | hosts) >>> 0;
  if (!mask || broadcast === 0xffffffff) return null;
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(broadcast);
  return bytes.join('.');
}

class VirtualCdjProbe {
  constructor({socket, getDevices = () => [], interfaceAddress, interfaceMac, interfaceNetmask,
    deviceId = 7, deviceName = 'PDL-MONITOR', onReady = () => {}, onConflict = () => {}}) {
    this.socket = socket;
    this.getDevices = getDevices;
    this.interfaceAddress = interfaceAddress;
    this.interfaceMac = interfaceMac;
    this.broadcast = directedBroadcast(interfaceAddress, interfaceNetmask);
    this.preferredId = deviceId;
    this.deviceId = null;
    this.deviceName = deviceName;
    this.onReady = onReady;
    this.onConflict = onConflict;
    this.devices = new Map();
    this.playerEvidence = new Map();
    this.occupied = new Set();
    this.timer = null;
    this.generation = 0;
    this.enabled = false;
    this.ready = false;
    this.reason = '';
    this.sent = 0;
    this.startupSent = 0;
  }

  start() {
    this.stop();
    this.deviceId = null;
    this.devices.clear();
    this.playerEvidence.clear();
    this.occupied.clear();
    this.sent = this.startupSent = 0;
    if (!this.socket || !this.broadcast || !/^([\da-f]{2}:){5}[\da-f]{2}$/i.test(this.interfaceMac)
        || this.interfaceMac === '00:00:00:00:00:00') {
      this.reason = '网卡地址、掩码或 MAC 不可用，已转为只监听';
      return false;
    }
    this.enabled = true;
    this.reason = '等待发现播放器';
    for (const device of this.getDevices()) this.observeDevice(device);
    return true;
  }

  stop() {
    this.generation += 1;
    clearTimeout(this.timer);
    this.timer = null;
    this.enabled = false;
    this.ready = false;
    this.reason = '';
  }

  withdraw(reason) {
    if (!this.enabled) return;
    this.stop();
    this.reason = reason;
    this.onConflict(reason);
  }

  getState() {
    return {
      enabled: this.enabled,
      ready: this.ready,
      reason: this.reason,
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      sent: this.sent,
      startupSent: this.startupSent,
      interfaceAddress: this.interfaceAddress || null
    };
  }

  handlePacket(message, remote) {
    if (!this.enabled || !Buffer.isBuffer(message) || !hasProlinkHeader(message)) return;
    // Broadcasts can loop back. Other DJ software on this computer shares
    // the same IP, so only ignore our own named handshake and keep-alives.
    if (remote?.address === this.interfaceAddress &&
        message.toString('ascii', 0x0c, 0x20).split('\0', 1)[0] === this.deviceName) return;
    const type = message[0x0a];
    // A mixer with channel-specific ports controls numbering. Don't compete
    // for a channel. 0x05 is normal completion, including on plain switches.
    if (this.deviceId && !this.ready &&
        ((type === 0x01 && message.length === 0x2f && message[0x0b] === 0) ||
         (type === 0x03 && message.length === 0x27 && message[0x0b] === 1)) &&
        message.readUInt16BE(0x22) === message.length) {
      return this.withdraw('检测到混音台接管播放器编号分配，已转为只监听');
    }
    // Stage 2 carries the number at 0x2e. Final claims, keep-alives and
    // device-number defenses (0x08) carry it at 0x24. Never defend our ID.
    if (type === 0x06) {
      const device = parseAnnounce(message);
      if (device && device.ip === remote?.address) this.observeDevice(device);
    } else if (type === 0x02 && message.length >= 0x32 && message[0x0b] === 0) {
      this.reserve(message[0x2e]);
    } else if ((type === 0x04 && message.length >= 0x26) || (type === 0x08 && message.length >= 0x29)) {
      this.reserve(message[0x24]);
    }
  }

  reserve(id, {player = false} = {}) {
    if (!this.enabled || !id) return;
    this.occupied.add(id);
    if (id === this.deviceId) return this.withdraw(`播放器编号 ${id} 冲突，已转为只监听`);
    if (player && id >= 1 && id <= 6) {
      const first = !this.playerEvidence.has(id);
      this.playerEvidence.set(id, Date.now());
      if (first) this.observePlayers();
    }
  }

  expireDevices() {
    const oldest = Date.now() - PEER_EXPIRY_MS;
    for (const [id, peer] of this.devices) {
      if (peer.seenAt < oldest) this.devices.delete(id);
    }
    for (const [id, seenAt] of this.playerEvidence) {
      if (seenAt < oldest) this.playerEvidence.delete(id);
    }
  }

  checkPlayers() {
    // A recently seen deck still counts when its announcement was missed.
    // Only a model announcement is evidence that the lower limit applies.
    this.expireDevices();
    const players = Array.from(this.devices.values()).filter(isPhysicalPlayer);
    let count = players.length;
    for (const id of this.playerEvidence.keys()) if (!this.devices.has(id)) count++;
    const legacy = players.some((player) => !isFlexiblePlayer(player.name));
    const limit = legacy ? 3 : 5;
    if (count > limit) return this.withdraw(`实体播放器超过 ${limit} 台，已转为只监听`);
    if (legacy && this.deviceId > 4) return this.withdraw('发现需要 1–4 号的播放器，已转为只监听');
    // Still require an external announcement. A mixer or software peer alone
    // cannot start or sustain the virtual player on an otherwise idle link.
    if (!this.devices.size || !count) {
      if (this.deviceId) this.withdraw('已失去所有播放器，已转为只监听');
      return null;
    }
    return {legacy};
  }

  observeDevice(device) {
    if (!this.enabled || !device?.id) return;
    if (device.ip === this.interfaceAddress) {
      if (device.name !== this.deviceName) this.reserve(device.id);
      return;
    }
    // Separate monitors have independent DB queues even with distinct IDs.
    // Only another monitor's keep-alive counts, not its startup probes.
    if (device.name === 'PDL-MONITOR') {
      return this.withdraw('检测到另一台电脑已开启完整监看，已转为只监听');
    }
    this.reserve(device.id);
    if (!this.enabled) return;
    this.devices.set(device.id, {...device, seenAt: Date.parse(device.lastSeen) || Date.now()});
    this.observePlayers();
  }

  observePlayers() {
    if (this.checkPlayers() && !this.timer && !this.deviceId) {
      this.reason = '正在检查播放器编号';
      this.timer = setTimeout(() => this.claim(), OBSERVATION_MS);
    }
  }

  claim() {
    if (!this.enabled) return;
    this.expireDevices();
    for (const device of this.getDevices()) {
      if (!this.devices.has(device.id)) this.observeDevice(device);
    }
    if (!this.enabled) return;
    const players = this.checkPlayers();
    if (!players) {
      this.timer = null;
      if (this.enabled) this.reason = '等待发现播放器';
      return;
    }
    const candidates = players.legacy ? [1, 2, 3, 4] : [7, 8, 9, 10, 11, 12, 13, 14, 15];
    if (candidates.includes(this.preferredId)) candidates.unshift(this.preferredId);
    this.deviceId = candidates.find((id) => !this.occupied.has(id)) || null;
    if (!this.deviceId) return this.withdraw('没有空闲播放器编号，已转为只监听');
    this.reason = `正在申请播放器编号 ${this.deviceId}`;
    const packets = makeStartupPackets({
      id: this.deviceId, name: this.deviceName, ip: this.interfaceAddress, mac: this.interfaceMac, autoAssign: true
    });
    // Chain timers so a stalled event loop cannot flush twelve packets at once.
    const step = () => {
      if (!this.enabled) return;
      if (this.startupSent === packets.length) return this.send();
      if (!this.checkPlayers()) return;
      this.sendRaw(packets[this.startupSent], () => {
        this.startupSent += 1;
        this.timer = setTimeout(step, STARTUP_STEP_MS);
      });
    };
    step();
  }

  send() {
    if (!this.enabled || !this.checkPlayers()) return;
    const packet = makeAnnouncePacket({
      id: this.deviceId,
      name: this.deviceName,
      type: 0x01,
      peerCount: this.devices.size + 1,
      ip: this.interfaceAddress,
      mac: this.interfaceMac
    });

    this.sendRaw(packet, () => {
      this.sent += 1;
      // A delayed first send must not authorize DB access after peer expiry.
      if (!this.ready && !this.checkPlayers()) return;
      this.timer = setTimeout(() => this.send(), ANNOUNCE_INTERVAL_MS);
      if (!this.ready) {
        this.ready = true;
        this.reason = '';
        this.onReady(this.deviceId);
      }
    });
  }

  sendRaw(packet, onSent) {
    const generation = this.generation;
    const complete = (error) => {
      if (generation !== this.generation) return;
      if (error) this.withdraw('虚拟播放器广播失败，已转为只监听');
      else onSent();
    };
    try {
      this.socket.setBroadcast(true);
      this.socket.send(packet, PORTS.announce, this.broadcast, complete);
    } catch (error) {
      complete(error);
    }
  }
}

function makeStartupPackets(device) {
  const packets = [];

  for (let counter = 1; counter <= 3; counter += 1) {
    packets.push(makeHelloPacket(device));
  }

  for (let counter = 1; counter <= 3; counter += 1) {
    packets.push(makeClaimStage1Packet(device, counter));
  }

  for (let counter = 1; counter <= 3; counter += 1) {
    packets.push(makeClaimStage2Packet(device, counter));
  }

  for (let counter = 1; counter <= 3; counter += 1) {
    packets.push(makeClaimStage3Packet(device, counter));
  }

  return packets;
}

function makeHelloPacket(device) {
  const packet = Buffer.from(HELLO_TEMPLATE);
  writeName(packet, 0x0c, 20, device.name);
  return packet;
}

function makeClaimStage1Packet(device, counter) {
  const packet = Buffer.from(CLAIM_STAGE_1_TEMPLATE);
  writeName(packet, 0x0c, 20, device.name);
  macToBuffer(device.mac).copy(packet, 0x26);
  packet[0x24] = counter;
  return packet;
}

function makeClaimStage2Packet(device, counter) {
  const packet = Buffer.from(CLAIM_STAGE_2_TEMPLATE);
  writeName(packet, 0x0c, 20, device.name);
  ipToBuffer(device.ip).copy(packet, 0x24);
  macToBuffer(device.mac).copy(packet, 0x28);
  packet[0x2e] = device.id;
  packet[0x2f] = counter;
  packet[0x31] = device.autoAssign ? 0x01 : 0x02;
  return packet;
}

function makeClaimStage3Packet(device, counter) {
  const packet = Buffer.from(CLAIM_STAGE_3_TEMPLATE);
  writeName(packet, 0x0c, 20, device.name);
  packet[0x24] = device.id;
  packet[0x25] = counter;
  return packet;
}

function makeAnnouncePacket(device) {
  const packet = Buffer.alloc(0x36);
  PROLINK_HEADER.copy(packet, 0);
  packet[0x0a] = 0x06;
  packet[0x0b] = 0x00;
  writeName(packet, 0x0c, 20, device.name);
  packet[0x20] = 0x01;
  packet[0x21] = 0x02;
  packet.writeUInt16BE(0x0036, 0x22);
  packet[0x24] = device.id;
  packet[0x25] = device.type;
  macToBuffer(device.mac).copy(packet, 0x26);
  ipToBuffer(device.ip).copy(packet, 0x2c);
  packet[0x30] = Math.min(255, device.peerCount || 1);
  packet[0x34] = device.type;
  // CDJ-3000 players on channels 5 and 6 need the extended compatibility byte.
  packet[0x35] = 0x64;
  return packet;
}

function writeName(packet, offset, length, value) {
  packet.fill(0, offset, offset + length);
  Buffer.from(String(value || '').slice(0, length), 'ascii').copy(packet, offset);
}

function macToBuffer(mac) {
  return Buffer.from(
    String(mac || '00:00:00:00:00:00')
      .split(':')
      .map((item) => Number.parseInt(item, 16) || 0)
  );
}

function ipToBuffer(ip) {
  return Buffer.from(
    String(ip || '0.0.0.0')
      .split('.')
      .map((item) => Number.parseInt(item, 10) || 0)
  );
}

module.exports = {
  VirtualCdjProbe,
  isFlexiblePlayer,
  makeAnnouncePacket,
  makeStartupPackets,
  makeHelloPacket,
  makeClaimStage1Packet,
  makeClaimStage2Packet,
  makeClaimStage3Packet
};
