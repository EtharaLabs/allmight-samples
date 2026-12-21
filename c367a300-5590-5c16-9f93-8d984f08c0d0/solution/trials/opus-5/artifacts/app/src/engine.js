'use strict';
// The whole of R5, R6, R7 and R13: replays a household's entire history and
// produces its open lots, its realized rows and its dividends.

const { Dec, Rat, roundRat, shareOf } = require('./num');
const dates = require('./dates');

const KIND_RANK = {
  split: 0,
  corporate_action: 1,
  buy: 2,
  reinvest: 2,
  transfer: 3,
  sell: 4,
  dividend: 5,
};

function cmpOrd(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length - b.length;
}

function cmpLot(a, b) {
  if (a.acqDate !== b.acqDate) return a.acqDate < b.acqDate ? -1 : 1;
  if (a.lotId !== b.lotId) return a.lotId < b.lotId ? -1 : 1;
  return cmpOrd(a.ord, b.ord);
}

// basis per share, descending (HIFO), ties kept in FIFO order
function cmpHifo(a, b) {
  const [an, ad] = a.qty.toRat();
  const [bn, bd] = b.qty.toRat();
  const left = a.basis * ad * bn;
  const right = b.basis * bd * an;
  if (left !== right) return left > right ? -1 : 1;
  return cmpLot(a, b);
}

class Engine {
  constructor(data) {
    this.data = data;
    this.lotLists = new Map(); // `${accountId}:${securityId}` -> lots in FIFO order
    this.lotsByOrigin = new Map(); // `${securityId}|${lotId}` -> Set(lot)
    this.claims = new Map(); // acquisition txn id -> [claim]
    this.claimedQty = new Map(); // acquisition txn id -> Dec
    this.realized = [];
    this.dividends = [];
    this.shorts = [];
    this.nextLotSeq = 1;
  }

  key(accountId, securityId) {
    return accountId + ':' + securityId;
  }

  list(accountId, securityId) {
    const k = this.key(accountId, securityId);
    let l = this.lotLists.get(k);
    if (!l) {
      l = [];
      this.lotLists.set(k, l);
    }
    return l;
  }

  originSet(securityId, lotId) {
    const k = securityId + '|' + lotId;
    let s = this.lotsByOrigin.get(k);
    if (!s) {
      s = new Set();
      this.lotsByOrigin.set(k, s);
    }
    return s;
  }

  insertLot(lot) {
    const l = this.list(lot.accountId, lot.securityId);
    let i = l.length;
    while (i > 0 && cmpLot(l[i - 1], lot) > 0) i--;
    l.splice(i, 0, lot);
    this.originSet(lot.securityId, lot.lotId).add(lot);
    return lot;
  }

  removeLot(lot) {
    const l = this.list(lot.accountId, lot.securityId);
    const i = l.indexOf(lot);
    if (i >= 0) l.splice(i, 1);
    const s = this.lotsByOrigin.get(lot.securityId + '|' + lot.lotId);
    if (s) s.delete(lot);
  }

  // Divides m shares off a lot by the share rule; the divided-off part keeps
  // its place immediately before the rest (R6.4/R7.3).
  divide(lot, m) {
    if (m.cmp(lot.qty) === 0) return [lot, null];
    const partBasis = shareOf(lot.basis, m, lot.qty);
    const part = {
      lotId: lot.lotId,
      accountId: lot.accountId,
      securityId: lot.securityId,
      acqDate: lot.acqDate,
      holdStart: lot.holdStart,
      qty: m,
      basis: partBasis,
      served: lot.served,
      washAdjusted: lot.washAdjusted,
      ord: lot.ord.concat([0]),
    };
    lot.qty = lot.qty.sub(m);
    lot.basis = lot.basis - partBasis;
    lot.ord = lot.ord.concat([1]);
    const l = this.list(lot.accountId, lot.securityId);
    const i = l.indexOf(lot);
    l.splice(i < 0 ? l.length : i, 0, part);
    this.originSet(part.securityId, part.lotId).add(part);
    return [part, lot];
  }

  methodFor(accountId, date) {
    const changes = this.data.methodChanges.get(accountId);
    let best = null;
    if (changes) {
      for (const c of changes) {
        if (c.effective_from <= date) {
          if (!best || c.effective_from > best.effective_from || (c.effective_from === best.effective_from && c.id > best.id)) {
            best = c;
          }
        }
      }
    }
    if (best) return best.lot_method;
    const acc = this.data.accountsById.get(accountId);
    return acc ? acc.lot_method : 'FIFO';
  }

  usdCentsFromAmount(amountDec, currency, date) {
    const rate = this.data.fx.rate(currency, date);
    if (!rate) return null;
    const [an, ad] = amountDec.toRat();
    return roundRat(an * 100n * rate.n, ad * rate.d);
  }

  // R13.1 "convert": round to the cent in the security's currency, then take
  // that amount's USD value.
  convert(valueDec, currency, date) {
    const rate = this.data.fx.rate(currency, date);
    if (!rate) return null;
    const [vn, vd] = valueDec.toRat();
    const centsInCurrency = roundRat(vn * 100n, vd);
    return roundRat(centsInCurrency * rate.n, rate.d);
  }

  run() {
    const events = this.data.events;
    for (const ev of events) {
      if (ev.type === 'txn') this.applyTxn(ev.txn);
      else this.applyAction(ev.action);
    }
    return this.result();
  }

  applyTxn(t) {
    switch (t.kind) {
      case 'buy':
      case 'reinvest':
        this.applyAcquisition(t);
        break;
      case 'split':
        this.applySplit(t);
        break;
      case 'transfer':
        this.applyTransfer(t);
        break;
      case 'sell':
        this.applySale(t);
        break;
      case 'dividend':
        this.applyDividend(t);
        break;
      default:
        break;
    }
  }

  applyAcquisition(t) {
    const sec = this.data.securitiesById.get(t.securityId);
    const basis = this.usdCentsFromAmount(t.amount, sec.currency, t.date);
    const lot = {
      lotId: t.id,
      accountId: t.accountId,
      securityId: t.securityId,
      acqDate: t.date,
      holdStart: t.date,
      qty: t.quantity,
      basis: basis === null ? 0n : basis,
      served: false,
      washAdjusted: false,
      ord: [0],
    };
    this.insertLot(lot);
    const claims = this.claims.get(t.id);
    if (claims && claims.length) {
      let rest = lot;
      for (const claim of claims) {
        if (!rest) break;
        let target;
        if (claim.qty.cmp(rest.qty) >= 0) {
          target = rest;
          rest = null;
        } else {
          const [part, remainder] = this.divide(rest, claim.qty);
          target = part;
          rest = remainder;
        }
        this.applyReplacement(target, claim);
      }
      this.claims.delete(t.id);
    }
  }

  applyReplacement(lot, claim) {
    lot.served = true;
    if (!claim.iraNoAdjust) {
      lot.basis += claim.disallowed;
      lot.holdStart = dates.addDays(lot.holdStart, -claim.shiftDays);
      if (claim.disallowed !== 0n) lot.washAdjusted = true;
    }
  }

  applySplit(t) {
    if (!t.splitNew || !t.splitOld) return;
    const n = BigInt(t.splitNew);
    const m = BigInt(t.splitOld);
    const l = this.list(t.accountId, t.securityId);
    for (const lot of l) {
      lot.qty = lot.qty.mulRatioExact(n, m);
    }
  }

  applyTransfer(t) {
    const src = this.list(t.accountId, t.securityId);
    if (!src.length) {
      this.shorts.push({ id: t.id, kind: 'transfer' });
      return;
    }
    const moving = src.splice(0, src.length);
    for (const lot of moving) {
      lot.accountId = t.toAccountId;
      const dst = this.list(lot.accountId, lot.securityId);
      let i = dst.length;
      while (i > 0 && cmpLot(dst[i - 1], lot) > 0) i--;
      dst.splice(i, 0, lot);
    }
  }

  applyDividend(t) {
    const sec = this.data.securitiesById.get(t.securityId);
    const cents = this.usdCentsFromAmount(t.amount, sec.currency, t.date);
    const acc = this.data.accountsById.get(t.accountId);
    this.dividends.push({
      date: t.date,
      securityId: t.securityId,
      cents: cents === null ? 0n : cents,
      ira: acc.account_type === 'ira',
    });
  }

  applySale(t) {
    const sec = this.data.securitiesById.get(t.securityId);
    const acc = this.data.accountsById.get(t.accountId);
    const lots = this.list(t.accountId, t.securityId);
    const named = this.data.saleLots.get(t.id) || null;
    let picks = [];
    let short = false;

    if (named && named.length) {
      const wanted = new Map();
      for (const n of named) wanted.set(n.lotId, n.qty);
      const candidates = lots.filter((l) => wanted.has(l.lotId)).slice();
      candidates.sort(cmpLot);
      for (const lot of candidates) {
        const need = wanted.get(lot.lotId);
        if (!need || !need.isPositive()) continue;
        const take = need.cmp(lot.qty) <= 0 ? need : lot.qty;
        picks.push({ lot, qty: take });
        wanted.set(lot.lotId, need.sub(take));
      }
      for (const left of wanted.values()) {
        if (left.isPositive()) short = true;
      }
    } else {
      const method = this.methodFor(t.accountId, t.date);
      const order = lots.slice();
      if (method === 'HIFO') order.sort(cmpHifo);
      else order.sort(cmpLot);
      let need = t.quantity;
      for (const lot of order) {
        if (!need.isPositive()) break;
        const take = need.cmp(lot.qty) <= 0 ? need : lot.qty;
        if (!take.isPositive()) continue;
        picks.push({ lot, qty: take });
        need = need.sub(take);
      }
      if (need.isPositive()) short = true;
    }
    if (short) this.shorts.push({ id: t.id, kind: 'sell' });

    let totalQty = Dec.zero();
    for (const p of picks) totalQty = totalQty.add(p.qty);
    if (!totalQty.isPositive()) return;

    const proceedsTotal = this.usdCentsFromAmount(t.amount, sec.currency, t.date);
    let remainingProceeds = proceedsTotal === null ? 0n : proceedsTotal;
    let remainingQty = totalQty;

    const portions = [];
    for (const p of picks) {
      const lot = p.lot;
      const m = p.qty;
      const basisTaken = shareOf(lot.basis, m, lot.qty);
      const proceeds = shareOf(remainingProceeds, m, remainingQty);
      remainingProceeds -= proceeds;
      remainingQty = remainingQty.sub(m);

      const holdStart = lot.holdStart;
      const lotIdOfPortion = lot.lotId;
      if (m.cmp(lot.qty) === 0) {
        this.removeLot(lot);
      } else {
        lot.qty = lot.qty.sub(m);
        lot.basis -= basisTaken;
      }
      const portion = {
        saleId: t.id,
        date: t.date,
        accountId: t.accountId,
        securityId: t.securityId,
        quantity: m,
        holdStart,
        lotId: lotIdOfPortion,
        proceeds,
        basis: basisTaken,
        disallowed: 0n,
        ira: acc.account_type === 'ira',
        source: 'sale',
      };
      portions.push(portion);
      this.realized.push(portion);
    }

    if (acc.account_type === 'ira') return; // R13.9: never matched

    for (const portion of portions) {
      if (portion.proceeds < portion.basis) {
        this.matchWash(portion);
      }
    }
  }

  // R7.2 / R7.3
  matchWash(portion) {
    const D = portion.date;
    const from = dates.addDays(D, -30);
    const to = dates.addDays(D, 30);
    const acqs = this.data.acquisitionsBySecurity.get(portion.securityId);
    if (!acqs || !acqs.length) return;

    let unmatchedQty = portion.quantity;
    let unmatchedLoss = portion.basis - portion.proceeds;
    if (unmatchedLoss <= 0n) return;

    for (const acq of acqs) {
      if (acq.date < from) continue;
      if (acq.date > to) break;
      if (acq.id === portion.lotId) continue; // same transaction as the sold shares
      if (!unmatchedQty.isPositive() || unmatchedLoss <= 0n) break;

      if (acq.date <= D) {
        // Already applied: walk its open, unserved lots in FIFO order.
        const set = this.lotsByOrigin.get(portion.securityId + '|' + acq.id);
        if (!set || !set.size) continue;
        const candidates = [];
        for (const lot of set) {
          if (lot.served) continue;
          if (!lot.qty.isPositive()) continue;
          candidates.push(lot);
        }
        candidates.sort(cmpLot);
        for (const lot of candidates) {
          if (!unmatchedQty.isPositive() || unmatchedLoss <= 0n) break;
          const m = unmatchedQty.cmp(lot.qty) <= 0 ? unmatchedQty : lot.qty;
          const disallowed = shareOf(unmatchedLoss, m, unmatchedQty);
          const acc = this.data.accountsById.get(lot.accountId);
          const iraNoAdjust = acc && acc.account_type === 'ira';
          let target = lot;
          if (m.cmp(lot.qty) < 0) {
            const [part] = this.divide(lot, m);
            target = part;
          }
          this.applyReplacement(target, {
            disallowed,
            shiftDays: dates.diffDays(D, portion.holdStart),
            iraNoAdjust,
          });
          portion.disallowed += disallowed;
          unmatchedLoss -= disallowed;
          unmatchedQty = unmatchedQty.sub(m);
        }
      } else {
        // Not applied yet: its shares count in full, less earlier claims.
        const claimed = this.claimedQty.get(acq.id) || Dec.zero();
        const available = acq.quantity.sub(claimed);
        if (!available.isPositive()) continue;
        const m = unmatchedQty.cmp(available) <= 0 ? unmatchedQty : available;
        const disallowed = shareOf(unmatchedLoss, m, unmatchedQty);
        const acc = this.data.accountsById.get(acq.accountId);
        const iraNoAdjust = acc && acc.account_type === 'ira';
        let list = this.claims.get(acq.id);
        if (!list) {
          list = [];
          this.claims.set(acq.id, list);
        }
        list.push({
          qty: m,
          disallowed,
          shiftDays: dates.diffDays(D, portion.holdStart),
          iraNoAdjust,
        });
        this.claimedQty.set(acq.id, claimed.add(m));
        portion.disallowed += disallowed;
        unmatchedLoss -= disallowed;
        unmatchedQty = unmatchedQty.sub(m);
      }
    }
  }

  applyAction(a) {
    const accounts = this.data.accounts
      .filter((acc) => {
        const l = this.lotLists.get(this.key(acc.id, a.securityId));
        return l && l.length;
      })
      .sort((x, y) => x.id - y.id);
    for (const acc of accounts) {
      const lots = this.list(acc.id, a.securityId).slice();
      lots.sort(cmpLot);
      if (a.kind === 'spinoff') this.applySpinoff(a, acc, lots);
      else if (a.kind === 'merger') this.applyMerger(a, acc, lots);
      else if (a.kind === 'return_of_capital') this.applyReturnOfCapital(a, acc, lots);
    }
  }

  applySpinoff(a, acc, lots) {
    const parentSec = this.data.securitiesById.get(a.securityId);
    const currency = parentSec.currency;
    const ratio = a.ratio;
    if (!ratio || !a.new_security_id) return;
    const newFmv = a.new_fmv || Dec.zero();
    const parentFmv = a.parent_fmv || Dec.zero();
    const cashInLieu = a.cash_in_lieu_price || Dec.zero();
    const rNew = Rat.fromDec(ratio).mul(Rat.fromDec(newFmv));
    const denom = rNew.add(Rat.fromDec(parentFmv));
    const alloc = denom.n === 0n ? new Rat(0n, 1n) : rNew.div(denom);

    for (const lot of lots) {
      const allocated = alloc.mulBigIntRounded(lot.basis);
      lot.basis -= allocated;
      const n = lot.qty.mul(ratio);
      const [wDec, fDec] = n.splitWhole();
      const w = wDec;
      const f = fDec;
      let fBasis = 0n;
      if (f.isPositive()) {
        fBasis = shareOf(allocated, f, n);
      }
      const newBasis = allocated - fBasis;
      if (w.isPositive()) {
        this.insertLot({
          lotId: lot.lotId,
          accountId: acc.id,
          securityId: a.new_security_id,
          acqDate: lot.acqDate,
          holdStart: lot.holdStart,
          qty: w,
          basis: newBasis,
          served: lot.served,
          washAdjusted: lot.washAdjusted,
          ord: lot.ord.slice(),
        });
      }
      if (f.isPositive()) {
        const cash = this.convert(f.mul(cashInLieu), currency, a.date);
        this.realized.push({
          saleId: a.id,
          actionId: a.id,
          date: a.date,
          accountId: acc.id,
          securityId: a.new_security_id,
          quantity: f,
          holdStart: lot.holdStart,
          lotId: lot.lotId,
          proceeds: cash === null ? 0n : cash,
          basis: fBasis,
          disallowed: 0n,
          ira: acc.account_type === 'ira',
          source: 'action',
        });
      }
    }
  }

  applyMerger(a, acc, lots) {
    const targetSec = this.data.securitiesById.get(a.securityId);
    const currency = targetSec.currency;
    const cashOnly = !a.shares_per_share || a.shares_per_share.isZero();
    for (const lot of lots) {
      const q = lot.qty;
      const cRaw = this.convert(q.mul(a.cash_per_share || Dec.zero()), currency, a.date);
      const C = cRaw === null ? 0n : cRaw;
      if (cashOnly) {
        this.realized.push({
          saleId: a.id,
          actionId: a.id,
          date: a.date,
          accountId: acc.id,
          securityId: a.securityId,
          quantity: q,
          holdStart: lot.holdStart,
          lotId: lot.lotId,
          proceeds: C,
          basis: lot.basis,
          disallowed: 0n,
          ira: acc.account_type === 'ira',
          source: 'action',
        });
        this.removeLot(lot);
        continue;
      }
      const acquirerFmv = a.acquirer_fmv || Dec.zero();
      const vRaw = this.convert(q.mul(a.shares_per_share).mul(acquirerFmv), currency, a.date);
      const V = vRaw === null ? 0n : vRaw;
      const G = C + V - lot.basis;
      const R = G > 0n ? (G < C ? G : C) : 0n;
      if (C > 0n) {
        this.realized.push({
          saleId: a.id,
          actionId: a.id,
          date: a.date,
          accountId: acc.id,
          securityId: a.securityId,
          quantity: q,
          holdStart: lot.holdStart,
          lotId: lot.lotId,
          proceeds: C,
          basis: C - R,
          disallowed: 0n,
          ira: acc.account_type === 'ira',
          source: 'action',
        });
      }
      const newQty = q.mul(a.shares_per_share);
      const newBasis = lot.basis - C + R;
      this.removeLot(lot);
      if (newQty.isPositive() && a.acquirer_security_id) {
        this.insertLot({
          lotId: lot.lotId,
          accountId: acc.id,
          securityId: a.acquirer_security_id,
          acqDate: lot.acqDate,
          holdStart: lot.holdStart,
          qty: newQty,
          basis: newBasis,
          served: lot.served,
          washAdjusted: lot.washAdjusted,
          ord: lot.ord.slice(),
        });
      }
    }
  }

  applyReturnOfCapital(a, acc, lots) {
    const sec = this.data.securitiesById.get(a.securityId);
    const perShare = a.amount_per_share;
    if (!perShare) return;
    for (const lot of lots) {
      const distRaw = this.convert(lot.qty.mul(perShare), sec.currency, a.date);
      const dist = distRaw === null ? 0n : distRaw;
      if (dist <= lot.basis) {
        lot.basis -= dist;
      } else {
        const excess = dist - lot.basis;
        lot.basis = 0n;
        this.realized.push({
          saleId: a.id,
          actionId: a.id,
          date: a.date,
          accountId: acc.id,
          securityId: a.securityId,
          quantity: lot.qty,
          holdStart: lot.holdStart,
          lotId: lot.lotId,
          proceeds: excess,
          basis: 0n,
          disallowed: 0n,
          ira: acc.account_type === 'ira',
          source: 'action',
        });
      }
    }
  }

  result() {
    const openLots = [];
    for (const list of this.lotLists.values()) {
      for (const lot of list) {
        if (lot.qty.isPositive()) openLots.push(lot);
      }
    }
    for (const row of this.realized) {
      row.gain = row.proceeds - row.basis + row.disallowed;
      row.long = dates.isLongTerm(row.holdStart, row.date);
    }
    return {
      lots: openLots,
      lotLists: this.lotLists,
      realized: this.realized,
      dividends: this.dividends,
      shorts: this.shorts,
    };
  }
}

function buildEvents(transactions, actions) {
  const events = [];
  for (const t of transactions) {
    events.push({ type: 'txn', txn: t, date: t.date, rank: KIND_RANK[t.kind], id: t.id });
  }
  for (const a of actions) {
    events.push({ type: 'action', action: a, date: a.date, rank: KIND_RANK.corporate_action, id: a.id });
  }
  events.sort((x, y) => {
    if (x.date !== y.date) return x.date < y.date ? -1 : 1;
    if (x.rank !== y.rank) return x.rank - y.rank;
    if (x.id !== y.id) return x.id < y.id ? -1 : 1;
    return 0;
  });
  return events;
}

function run(data) {
  data.events = buildEvents(data.transactions, data.actions);
  const acqs = new Map();
  for (const t of data.transactions) {
    if (t.kind !== 'buy' && t.kind !== 'reinvest') continue;
    let arr = acqs.get(t.securityId);
    if (!arr) {
      arr = [];
      acqs.set(t.securityId, arr);
    }
    arr.push({ id: t.id, date: t.date, quantity: t.quantity, accountId: t.accountId });
  }
  for (const arr of acqs.values()) {
    arr.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  data.acquisitionsBySecurity = acqs;
  const engine = new Engine(data);
  return engine.run();
}

module.exports = { run, cmpLot, KIND_RANK };
