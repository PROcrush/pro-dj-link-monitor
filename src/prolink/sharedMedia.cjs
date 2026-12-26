'use strict';

// Sources are player numbers. The owner, every borrower, and any other
// playing deck using the same physical endpoint must all be accounted for.
const IDLE_MS = 3000;
const STATUS_GAP_MS = 1500;
const PARKED = new Set([0x00, 0x05, 0x06, 0x0e, 0x11]);
const SHARED_SLOTS = new Set([2, 3, 7]); // SD, USB and USB 2

function fresh(status, now) {
  const age = now - Date.parse(status?.lastStatusSeen);
  return age >= 0 && age <= STATUS_GAP_MS;
}

function reportsIdle(status) {
  return PARKED.has(status.playState) &&
    !status.isPlayingFlag && !status.isOnAir && !status.isEmergencyMode;
}

function parked(status, now) {
  return fresh(status, now) && reportsIdle(status);
}

function borrowedSource({deviceId, trackDeviceId, trackSlot, playState}) {
  // During a LINK load the owner can be known before the slot or track.
  return trackDeviceId && trackDeviceId !== deviceId &&
    (SHARED_SLOTS.has(trackSlot) || (!trackSlot && playState !== 0)) ? trackDeviceId : null;
}

function confirmedOtherTrack(status, sourceId) {
  return status?.trackDeviceId && status.trackDeviceId !== sourceId &&
    status.trackSlot && status.trackId;
}

// Some players always report zero. For advancing counters use unsigned
// arithmetic across wrap and allow a restarted player to resync after a gap.
function isLateStatus(previous, status, now = Date.now()) {
  if (status.isEmergencyMode || !fresh(previous, now) ||
      !Number.isInteger(previous.packetNum) || !Number.isInteger(status.packetNum)) return false;
  return ((status.packetNum - previous.packetNum) >>> 0) > 0x80000000;
}

class SharedMedia {
  constructor(aliases = id => [id]) {
    this.aliases = aliases;
    this.borrowers = new Map();
    this.held = new Map();
    this.seen = new Map();
    this.moving = new Set();
  }

  // Position changes and out-of-order busy reports may veto idle, but
  // neither should replace a newer track or grant permission to read.
  observeActivity(status, late = false) {
    if (late && reportsIdle(status)) return [];
    const {deviceId} = status;
    const added = [];
    const possibleOwner = late && borrowedSource(status);
    if (possibleOwner && this.borrowers.get(deviceId) !== possibleOwner) {
      if (!this.held.has(possibleOwner)) {
        this.held.set(possibleOwner, {since: null, leaving: new Set()});
        added.push(possibleOwner);
      }
      this.held.get(possibleOwner).leaving.add(deviceId);
    }
    for (const id of new Set([...this.borrowers.values(), ...this.held.keys()])) {
      const hold = this.held.get(id);
      const uncertainExit = hold?.leaving.has(deviceId) && !confirmedOtherTrack(status, id);
      if (this.borrowers.get(deviceId) !== id && !uncertainExit &&
          !this.aliases(id).includes(deviceId)) continue;
      this.moving.add(deviceId);
      if (hold) {
        hold.since = null;
        hold.departureOnly = false;
      } else {
        this.held.set(id, {since: null, leaving: new Set()});
        added.push(id);
      }
    }
    return added;
  }

  observe(status, statuses, now = Date.now()) {
    const {deviceId, trackDeviceId, trackSlot} = status;
    if (!deviceId) return;
    const gap = now - this.seen.get(deviceId) > STATUS_GAP_MS;
    this.seen.set(deviceId, now);
    this.moving.delete(deviceId);
    const previous = this.borrowers.get(deviceId);
    if (borrowedSource(status)) {
      this.borrowers.set(deviceId, trackDeviceId);
    } else if ((trackDeviceId && trackSlot && status.trackId) || status.playState === 0) {
      this.borrowers.delete(deviceId);
    }
    // A single late empty packet must not let unrelated players count down
    // the hold. Require continued reports from the player that just left.
    const current = this.borrowers.get(deviceId);
    if (previous && previous !== current) {
      // A cued, readable source has no busy hold. Treat the first report
      // of a departure as provisional even in that case. Never credit time
      // accumulated before this borrower left (including a second departure).
      const hold = this.held.get(previous) || {leaving: new Set(), departureOnly: true};
      hold.leaving.add(deviceId);
      hold.since = null;
      this.held.set(previous, hold);
    }
    if (current) this.held.get(current)?.leaving.delete(deviceId);

    const shared = new Set(this.borrowers.values());
    for (const id of new Set([...shared, ...this.held.keys()])) {
      const hold = this.held.get(id);
      const discontinuity = gap && (this.aliases(id).includes(deviceId) || current === id || hold?.leaving.has(deviceId));
      const missing = hold && [...hold.leaving].some(deck => {
        const peer = statuses.get(deck);
        if (!fresh(peer, now)) return true;
        if (confirmedOtherTrack(peer, id)) return false;
        return this.moving.has(deck) || peer.playState !== 0 || !parked(peer, now);
      });
      if (missing || !this.idle(id, statuses, now)) {
        if (hold) {
          hold.since = null;
          hold.departureOnly = false;
        } else this.held.set(id, {since: null, leaving: new Set()});
      } else if (discontinuity && !hold) {
        // No other packet may have arrived during the stale interval to
        // create a hold. Count idle time from this first fresh report.
        this.held.set(id, {since: now, leaving: new Set()});
      } else if (hold?.departureOnly && !hold.leaving.size && !discontinuity) {
        // A brief empty report was corrected by the same idle borrower.
        this.held.delete(id);
      } else if (hold) {
        if (discontinuity) hold.departureOnly = false;
        if (hold.since == null || discontinuity) hold.since = now;
        if (now - hold.since >= IDLE_MS) this.held.delete(id);
      }
    }
  }

  idle(id, statuses, now) {
    // A device announcement, beat or position update is not a parked report.
    if (!parked(statuses.get(id), now)) return false;
    for (const alias of this.aliases(id)) {
      if (this.moving.has(alias)) return false;
      const peer = statuses.get(alias);
      if (alias !== id && peer?.lastStatusSeen && !parked(peer, now)) return false;
    }
    for (const [deck, source] of this.borrowers) {
      if (source === id && (this.moving.has(deck) || !parked(statuses.get(deck), now))) return false;
    }
    return true;
  }

  blocked(id, statuses, now = Date.now()) {
    return this.held.has(id) || !this.idle(id, statuses, now);
  }
}

module.exports = {SharedMedia, isLateStatus};
