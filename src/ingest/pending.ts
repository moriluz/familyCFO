import type { DB } from '../db/connection.js';
import { localDate } from './normalize.js';

/** Calendar days either side of a pending charge that still count as the same purchase. */
export const PENDING_DATE_WINDOW_DAYS = 3;
/** When Cal leaves the pending description blank, match a completed row only if the timestamps are this close. */
const BLANK_DESCRIPTION_MS = 3 * 60 * 1000;
const MIN_PREFIX_LEN = 4;

export interface PendingMatchInput {
  accountId: string;
  date: string;
  description: string;
  originalAmount: number;
  chargedAmount?: number;
  identifier: string;
  status?: string | null;
}

export interface SupersededPending {
  pendingId: number;
  completedId: number;
  date: string;
  description: string;
  amount: number;
}

/** A completed row can differ from its pending by a few agorot (Cal re-prices foreign/rounded charges). */
export const PENDING_AMOUNT_TOLERANCE = 0.5;

/** The most a pending and a completed amount may differ and still be one purchase: ≤ ₪0.5 and ≤ 1% of the amount. */
export function amountTolerance(amount: number): number {
  return Math.max(0.005, Math.min(PENDING_AMOUNT_TOLERANCE, Math.abs(amount) * 0.01));
}

export interface CandidateRow {
  id: number;
  charged_amount?: number;
  date: string;
  description: string;
  identifier?: string;
  original_amount: number;
  category_id: number | null;
  category_source: string | null;
  member_id: number | null;
  business_id: number | null;
  business_share_pct: number | null;
  notes: string | null;
  excluded: number;
  kind: string | null;
  kind_source: string | null;
}

function isPendingStatus(status: string | null | undefined, chargedAmount?: number): boolean {
  return status === 'pending' || (status == null && chargedAmount === 0);
}

function noonUtc(ymd: string): number {
  const [y, m, d] = ymd.split('-').map(Number);
  return Date.UTC(y, m - 1, d, 12, 0, 0);
}

export function localDaysApart(a: string, b: string): number {
  return Math.abs(noonUtc(localDate(a)) - noonUtc(localDate(b))) / 86_400_000;
}

/** Lowercase, strip punctuation, collapse spaces — keeps merchant reference codes (they contain digits). */
export function normalizeDescription(value: string): string {
  return value
    .toLowerCase()
    .replace(/[*"'`’״׳.,()\-_/\\|#]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Same merchant after Cal tidies the name: exact match, or one description is a prefix of the other
 * (e.g. "aliexpress" vs "aliexpress Luxembourg LU", "סנט" vs "סנטר"). Blank names are not a match here.
 */
export function descriptionsMatch(a: string, b: string): boolean {
  const na = normalizeDescription(a);
  const nb = normalizeDescription(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const shorter = na.length <= nb.length ? na : nb;
  const longer = na.length <= nb.length ? nb : na;
  return shorter.length >= MIN_PREFIX_LEN && longer.startsWith(shorter);
}

function closeTimestamps(a: string, b: string): boolean {
  const da = Date.parse(a);
  const db = Date.parse(b);
  return Number.isFinite(da) && Number.isFinite(db) && Math.abs(da - db) <= BLANK_DESCRIPTION_MS;
}

/** A pending row and a completed row are the same purchase. */
export function isPendingCompletion(pending: { date: string; description: string }, completed: { date: string; description: string }): boolean {
  if (localDaysApart(pending.date, completed.date) > PENDING_DATE_WINDOW_DAYS) return false;
  if (descriptionsMatch(pending.description, completed.description)) return true;
  // Cal sometimes returns the pending row with an empty merchant name; the times still line up.
  if (!normalizeDescription(pending.description) && closeTimestamps(pending.date, completed.date)) return true;
  return false;
}

function closeness(pendingDate: string, completedDate: string): number {
  const days = localDaysApart(pendingDate, completedDate);
  const dt = Math.abs((Date.parse(pendingDate) || 0) - (Date.parse(completedDate) || 0));
  return days * 86_400_000 + dt;
}

/** An exact amount beats one that is a few agorot off, whatever the dates say. */
function amountGap(target: { originalAmount?: number }, row: { original_amount?: number }): number {
  if (target.originalAmount == null || row.original_amount == null) return 0;
  return Math.round(Math.abs(Math.abs(row.original_amount) - Math.abs(target.originalAmount)) * 100);
}

/** +1 credit / −1 charge. Cal stores some pending refunds with a negated original amount, so trust the charged amount. */
function directionOf(charged: number | undefined, original: number | undefined): number {
  return Math.sign(charged || 0) || Math.sign(original || 0);
}

function pickMatch<T extends { id: number; date: string; description: string; identifier?: string; original_amount?: number; charged_amount?: number }>(
  target: { date: string; description: string; originalAmount?: number; chargedAmount?: number },
  rows: T[],
  claimed: Set<number>,
  excludeIdentifiers?: Set<string>,
): T | undefined {
  const matches = rows
    .filter(r => !claimed.has(r.id) && !excludeIdentifiers?.has(r.identifier ?? ''))
    .filter(r => amountGap(target, r) <= Math.round(amountTolerance(target.originalAmount ?? 0) * 100))
    .filter(r => {
      const a = directionOf(target.chargedAmount, target.originalAmount);
      const b = directionOf(r.charged_amount, r.original_amount);
      return !a || !b || a === b;
    })
    .filter(r => isPendingCompletion(target, r))
    .sort((a, b) => amountGap(target, a) - amountGap(target, b)
      || closeness(target.date, a.date) - closeness(target.date, b.date) || a.id - b.id);
  return matches[0];
}

/**
 * When a completed scrape arrives, find the pending row it should replace (same account and
 * original amount, description and date close enough). Stale pendings outside the window are ignored.
 */
export function findPendingMatch(db: DB, t: PendingMatchInput, claimed: Set<number>, excludeIdentifiers?: Set<string>): number | undefined {
  if (isPendingStatus(t.status) || !t.originalAmount) return undefined;
  const rows = db.prepare(`
    SELECT id, date, description, identifier, original_amount, charged_amount
    FROM transactions
    WHERE account_id = ? AND ABS(ABS(original_amount) - ?) <= ?
      AND (status = 'pending' OR (status IS NULL AND charged_amount = 0))
      AND identifier != ?
  `).all(t.accountId, Math.abs(t.originalAmount), PENDING_AMOUNT_TOLERANCE, t.identifier) as CandidateRow[];
  return pickMatch(t, rows, claimed, excludeIdentifiers)?.id;
}

export function carryUserFields(db: DB, pending: CandidateRow, completedId: number, completed: CandidateRow): void {
  if (completed.category_id == null && pending.category_id != null) {
    db.prepare(`UPDATE transactions SET category_id = ?, category_source = ? WHERE id = ?`)
      .run(pending.category_id, pending.category_source, completedId);
  }
  if ((completed.notes == null || completed.notes === '') && pending.notes) {
    db.prepare(`UPDATE transactions SET notes = ? WHERE id = ?`).run(pending.notes, completedId);
  }
  if (completed.member_id == null && pending.member_id != null) {
    db.prepare(`UPDATE transactions SET member_id = ? WHERE id = ?`).run(pending.member_id, completedId);
  }
  if (completed.business_id == null && pending.business_id != null) {
    db.prepare(`UPDATE transactions SET business_id = ?, business_share_pct = ? WHERE id = ?`)
      .run(pending.business_id, pending.business_share_pct ?? 100, completedId);
  }
  db.prepare(`
    INSERT OR IGNORE INTO transaction_tags (transaction_id, tag_id)
    SELECT ?, tag_id FROM transaction_tags WHERE transaction_id = ?
  `).run(completedId, pending.id);
}

export function retargetAndDeletePending(db: DB, pendingId: number, completedId: number): void {
  db.prepare(`UPDATE transactions SET matched_txn_id = ? WHERE matched_txn_id = ?`).run(completedId, pendingId);
  if (db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='planned_items'`).get()) {
    db.prepare(`UPDATE planned_items SET matched_txn_id = ? WHERE matched_txn_id = ?`).run(completedId, pendingId);
  }
  if (db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='transaction_links'`).get()) {
    for (const col of ['from_txn_id', 'to_txn_id'] as const) {
      const links = db.prepare(`SELECT * FROM transaction_links WHERE ${col} = ?`).all(pendingId) as Record<string, unknown>[];
      for (const link of links) {
        db.prepare(`DELETE FROM transaction_links WHERE from_txn_id = ? AND to_txn_id = ?`).run(link.from_txn_id, link.to_txn_id);
        const fromId = col === 'from_txn_id' ? completedId : link.from_txn_id;
        const toId = col === 'to_txn_id' ? completedId : link.to_txn_id;
        if (fromId === toId) continue;
        db.prepare(`INSERT OR IGNORE INTO transaction_links (from_txn_id, to_txn_id, type, amount, status)
          VALUES (?, ?, ?, ?, ?)`).run(fromId, toId, link.type ?? 'payback', link.amount ?? 0, link.status ?? 'confirmed');
      }
    }
  }
  db.prepare(`DELETE FROM transaction_tags WHERE transaction_id = ?`).run(pendingId);
  db.prepare(`DELETE FROM transactions WHERE id = ?`).run(pendingId);
}

/**
 * Merge pending card rows that already have a completed counterpart (same account and amount,
 * description/date within the ingest window). User-set category, notes, tags, member and business
 * are copied onto the completed row when it doesn't already have them. The pending row is deleted.
 */
export function supersedePendingDuplicates(db: DB): SupersededPending[] {
  const pendings = db.prepare(`
    SELECT t.id, t.account_id, t.date, t.description, t.identifier, t.original_amount, t.charged_amount,
      t.category_id, t.category_source, t.member_id, t.business_id, t.business_share_pct,
      t.notes, t.excluded, t.kind, t.kind_source
    FROM transactions t
    JOIN accounts a ON a.id = t.account_id
    WHERE a.kind = 'card'
      AND (t.status = 'pending' OR (t.status IS NULL AND t.charged_amount = 0))
      AND t.original_amount != 0
    ORDER BY t.id
  `).all() as (CandidateRow & { account_id: string })[];

  const completedFor = db.prepare(`
    SELECT id, date, description, identifier, original_amount, charged_amount,
      category_id, category_source, member_id, business_id, business_share_pct,
      notes, excluded, kind, kind_source
    FROM transactions
    WHERE account_id = ? AND ABS(ABS(original_amount) - ?) <= ? AND id != ?
      AND COALESCE(status, '') != 'pending'
      AND NOT (status IS NULL AND charged_amount = 0)
  `);

  const result: SupersededPending[] = [];
  const claimed = new Set<number>();

  db.transaction(() => {
    for (const pending of pendings) {
      if (claimed.has(pending.id)) continue;
      const candidates = completedFor.all(pending.account_id, Math.abs(pending.original_amount),
        PENDING_AMOUNT_TOLERANCE, pending.id) as CandidateRow[];
      const match = pickMatch({ ...pending, originalAmount: pending.original_amount, chargedAmount: pending.charged_amount }, candidates, claimed);
      if (!match) continue;
      claimed.add(pending.id);
      claimed.add(match.id);
      carryUserFields(db, pending, match.id, match);
      retargetAndDeletePending(db, pending.id, match.id);
      result.push({
        pendingId: pending.id,
        completedId: match.id,
        date: pending.date,
        description: pending.description || match.description,
        amount: pending.original_amount,
      });
    }
  })();

  return result;
}
