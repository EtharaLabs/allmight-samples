'use strict';
const db = require('../db');
const tz = require('../tz');
const secrets = require('../secrets');
const ticketsModel = require('./tickets');
const eventsModel = require('./events');

const WINDOW_BEFORE_MS = 3 * 60 * 60 * 1000;
const WINDOW_AFTER_MS = 6 * 60 * 60 * 1000;

function makeDeviceKey(deviceId, secret) {
  return `swdev_${deviceId}_${secret}`;
}

/** Authenticate a `Authorization: Bearer <key>` header (R13.1). */
async function authenticateDevice(headerValue) {
  if (typeof headerValue !== 'string') return null;
  const m = /^Bearer\s+(.+)$/i.exec(headerValue.trim());
  if (!m) return null;
  const key = m[1].trim();
  const parts = /^swdev_(\d{1,18})_([A-Za-z0-9_-]{8,128})$/.exec(key);
  if (!parts) return null;
  const device = await db.one(
    'select id, event_id, label, key_hash, revoked from app_devices where id = $1',
    [Number(parts[1])],
  );
  if (!device || device.revoked) return null;
  if (!secrets.verifyDeviceKey(key, device.key_hash)) return null;
  return device;
}

function truncSecond(date) {
  return new Date(Math.floor(date.getTime() / 1000) * 1000);
}

/**
 * Apply a list of scans for one device/event (R13.3, R13.4).
 * @param {object} device {id, event_id}
 * @param {Array} inputs [{scanId, token, gate, scannedAt}]
 * @param {boolean} isBatch whether scan_id de-duplication applies
 */
async function processScans(device, inputs, isBatch) {
  return db.transaction(async (tx) => {
    await tx.lock(db.LOCK.EVENT, device.event_id);
    const event = await eventsModel.load(device.event_id, tx);
    const startMs = event ? event.startsAt.getTime() : null;

    const results = new Array(inputs.length).fill(null);
    const seenScanIds = new Map(); // scan_id -> {token, gate, scannedAt, ticketId}
    const accepted = []; // {index, ticketId, scannedAt, gate}
    const ticketCache = new Map();

    async function loadTicket(id) {
      if (ticketCache.has(id)) return ticketCache.get(id);
      const row = await ticketsModel.loadRaw(id, tx);
      const ticket = row ? ticketsModel.decorate(row, event ? event.venue.timezone : 'UTC') : null;
      ticketCache.set(id, ticket);
      return ticket;
    }

    for (let i = 0; i < inputs.length; i++) {
      const input = inputs[i];
      const scannedAt = truncSecond(input.scannedAt);

      if (isBatch) {
        let prior = seenScanIds.get(input.scanId);
        if (!prior) {
          const stored = await tx.one(
            `select scan_id, token, gate, scanned_at, ticket_id from app_scan_records
              where event_id = $1 and scan_id = $2`,
            [device.event_id, input.scanId],
          );
          if (stored) {
            prior = {
              token: stored.token,
              gate: stored.gate,
              scannedAt: truncSecond(stored.scanned_at),
              ticketId: stored.ticket_id === null ? null : Number(stored.ticket_id),
            };
          }
        }
        if (prior) {
          const same = prior.token === input.token
            && prior.gate === input.gate
            && prior.scannedAt.getTime() === scannedAt.getTime();
          results[i] = same
            ? { result: 'duplicate', reason: null, ticketId: prior.ticketId }
            : { result: 'refused', reason: 'scan_id_reused', ticketId: null, noRecord: true };
          if (!same) {
            const resolved = await ticketsModel.resolveToken(input.token, tx);
            results[i].ticketId = resolved ? resolved.ticketId : null;
          }
          continue;
        }
      }

      let resolved;
      if (input.ticketIdOverride !== undefined && input.ticketIdOverride !== null) {
        const direct = await loadTicket(input.ticketIdOverride);
        resolved = direct ? { ticketId: direct.id, version: direct.tokenVersion, kind: 'door' } : null;
      } else {
        resolved = await ticketsModel.resolveToken(input.token, tx);
      }
      let ticket = null;
      if (resolved) ticket = await loadTicket(resolved.ticketId);

      let reason = null;
      if (!resolved || !ticket) {
        reason = 'invalid';
      } else if (ticket.eventId !== device.event_id) {
        reason = 'wrong_event';
      } else if (event && event.status === 'cancelled') {
        reason = 'cancelled';
      } else if (ticket.status === 'refund_pending' || ticket.status === 'refunded') {
        reason = 'refunded';
      } else if (resolved.version !== ticket.tokenVersion) {
        reason = 'transferred';
      } else if (startMs === null
          || scannedAt.getTime() < startMs - WINDOW_BEFORE_MS
          || scannedAt.getTime() >= startMs + WINDOW_AFTER_MS) {
        reason = 'outside_window';
      }

      if (reason) {
        results[i] = {
          result: 'refused',
          reason,
          ticketId: reason === 'invalid' ? null : (ticket ? ticket.id : null),
        };
      } else {
        results[i] = { result: 'accepted', reason: null, ticketId: ticket.id };
        accepted.push({ index: i, ticketId: ticket.id, scannedAt, gate: input.gate });
      }

      if (isBatch) {
        seenScanIds.set(input.scanId, {
          token: input.token,
          gate: input.gate,
          scannedAt,
          ticketId: results[i].ticketId,
        });
      }
    }

    // Decide each ticket's admission: earliest scan time wins; an admission
    // already recorded keeps a tie, and within one request the earlier row does.
    const admissions = new Map();
    for (const id of new Set(accepted.map((a) => a.ticketId))) {
      const ticket = await loadTicket(id);
      admissions.set(id, {
        at: ticket && ticket.admission ? ticket.admission.at : null,
        gate: ticket && ticket.admission ? ticket.admission.gate : null,
        winnerIndex: null,
        changed: false,
      });
    }
    for (const a of accepted) {
      const cur = admissions.get(a.ticketId);
      if (cur.at === null || a.scannedAt.getTime() < cur.at.getTime()) {
        cur.at = a.scannedAt;
        cur.gate = a.gate;
        cur.winnerIndex = a.index;
        cur.changed = true;
      }
    }
    for (const [ticketId, adm] of admissions) {
      if (!adm.changed) continue;
      await tx.query(
        `insert into app_admissions (ticket_id, event_id, scanned_at, gate, device_id)
         values ($1, $2, $3, $4, $5)
         on conflict (ticket_id) do update
           set scanned_at = excluded.scanned_at, gate = excluded.gate, device_id = excluded.device_id`,
        [ticketId, device.event_id, adm.at, adm.gate, device.id],
      );
    }

    // Shape the response rows.
    const out = inputs.map((input, i) => {
      const r = results[i];
      const adm = r.ticketId !== null && admissions.has(r.ticketId) ? admissions.get(r.ticketId) : null;
      let result = r.result;
      let admittedAt = null;
      let gate = null;
      if (result === 'accepted') {
        result = adm && adm.winnerIndex === i ? 'admitted' : 'already_admitted';
        admittedAt = adm && adm.at ? tz.toRfc3339(adm.at) : null;
        gate = adm ? adm.gate : null;
      } else if (result === 'duplicate') {
        admittedAt = adm && adm.at ? tz.toRfc3339(adm.at) : null;
        gate = adm ? adm.gate : null;
      }
      return {
        scan_id: isBatch ? input.scanId : (input.scanId === undefined ? null : input.scanId),
        result,
        reason: r.reason === undefined ? null : r.reason,
        ticket_id: r.ticketId === null || r.ticketId === undefined ? null : r.ticketId,
        admitted_at: admittedAt,
        gate,
      };
    });

    // For duplicates and already-admitted rows the admission may come from the
    // ticket rather than this request; fill it in.
    for (let i = 0; i < out.length; i++) {
      if ((out[i].result === 'duplicate' || out[i].result === 'already_admitted') && !out[i].admitted_at) {
        const id = out[i].ticket_id;
        if (id !== null) {
          const ticket = await loadTicket(id);
          if (ticket && ticket.admission) {
            out[i].admitted_at = tz.toRfc3339(ticket.admission.at);
            out[i].gate = ticket.admission.gate;
          }
        }
      }
    }

    if (isBatch) {
      for (let i = 0; i < inputs.length; i++) {
        if (results[i].noRecord) continue;
        if (results[i].result === 'duplicate') continue;
        await tx.query(
          `insert into app_scan_records (event_id, scan_id, token, gate, scanned_at, result, reason, ticket_id)
           values ($1, $2, $3, $4, $5, $6, $7, $8)
           on conflict (event_id, scan_id) do nothing`,
          [device.event_id, inputs[i].scanId, inputs[i].token, inputs[i].gate,
            truncSecond(inputs[i].scannedAt), out[i].result, out[i].reason, out[i].ticket_id],
        );
      }
    }

    return out;
  });
}

/** R13.5: the door check-in button scans one ticket at gate `Door`. */
async function doorCheckIn(eventId, ticketId, now) {
  const pseudoDevice = { id: null, event_id: eventId };
  const results = await processScans(pseudoDevice, [{
    scanId: undefined,
    token: null,
    gate: 'Door',
    scannedAt: now || new Date(),
    ticketIdOverride: ticketId,
  }], false);
  return results[0];
}

module.exports = {
  makeDeviceKey,
  authenticateDevice,
  processScans,
  doorCheckIn,
  truncSecond,
};
