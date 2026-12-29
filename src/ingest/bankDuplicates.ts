import type { DB } from '../db/connection.js';
import { localDate } from './normalize.js';
import { carryUserFields, localDaysApart, normalizeDescription, retargetAndDeletePending, type CandidateRow } from './pending.js';

/**
 * A bank (non-card) transaction can come back in a later scrape under a different identity: Mizrahi
 * rewrites the description ("הפקדת שיק מסניף אחר" → "הפקדת שיק בסלולר"), renumbers the reference, or
 * books the row a day later. The identifier hash changes with all of those, so the old row is left
 * behind and the same money is counted twice.
 *
 * The rule is deliberately narrow — a row is the "same" transaction only when ALL of these hold:
 *   - same bank account and the exact same amount (never zero),
 *   - dates at most BANK_DUPLICATE_WINDOW_DAYS apart, and not the identical description on the identical day
 *     (that case is the same-description matcher's job),
 *   - the old row was NOT returned by the scrape that brought the new one: it is not among the incoming
 *     identifiers, although the scrape's date range covers it (so the bank would have listed it),
 *   - one-to-one: each old row absorbs at most one new row.
 * Two real payments of the same amount stay two rows, because a real old row is listed again by the next scrape.
 */
export const BANK_DUPLICATE_WINDOW_DAYS = 1;
/** A row last touched this long before another row was created was not part of that scrape. */
const UNTOUCHED_MS = 60_000;
/** Rows touched within this of a scrape's start belong to the same scrape batch. */
const BATCH_MS = 120_000;

export interface BankRenameInput {
  accountId: string;
  date: string;
  description: string;
  chargedAmount: number;
  identifier: string;
  status?: string | null;
  txnType?: string | null;
}

export interface ScrapeRange { from: string; to: string }

const isAccountKindBank = (db: DB, accountId: string): boolean =>
  db.prepare(`SELECT kind FROM accounts WHERE id = ?`).pluck().get(accountId) === 'bank';

/** Local-date range (YYYY-MM-DD) of an incoming batch, or undefined when it is empty. */
export function scrapeRange(dates: string[]): ScrapeRange | undefined {
  const days = dates.map(localDate).sort();
  return days.length ? { from: days[0], to: days[days.length - 1] } : undefined;
}

/**
 * Ingest time: the stored row that an incoming bank transaction really is, when the bank changed its
 * description / reference / date between scrapes. `incoming` is every identifier of the current scrape,
 * `claimed` the rows already matched by earlier incoming transactions.
 */
export function findBankRenameMatch(
  db: DB, t: BankRenameInput, claimed: Set<number>, incoming: Set<string>, range: ScrapeRange | undefined,
): number | undefined {
  if (!range || !t.chargedAmount || t.txnType === 'installments') return undefined;
  if (t.status === 'pending' || !isAccountKindBank(db, t.accountId)) return undefined;
  const rows = db.prepare(`
    SELECT id, date, description, identifier FROM transactions
    WHERE account_id = ? AND ABS(charged_amount - ?) < 0.005 AND identifier != ?
      AND COALESCE(status, '') != 'pending' AND COALESCE(txn_type, '') != 'installments'
  `).all(t.accountId, t.chargedAmount, t.identifier) as { id: number; date: string; description: string; identifier: string }[];
  const tDay = localDate(t.date);
  return rows
    .filter(r => !claimed.has(r.id) && !incoming.has(r.identifier))
    .filter(r => localDaysApart(r.date, t.date) <= BANK_DUPLICATE_WINDOW_DAYS)
    // the scrape covers the old row's day, so the bank would have listed it again if it still existed
    .filter(r => localDate(r.date) >= range.from && localDate(r.date) <= range.to)
    .filter(r => localDate(r.date) !== tDay || normalizeDescription(r.description) !== normalizeDescription(t.description))
    .sort((a, b) => localDaysApart(a.date, t.date) - localDaysApart(b.date, t.date) || a.id - b.id)[0]?.id;
}

export interface SupersededBank {
  keptId: number;
  removedId: number;
  date: string;
  description: string;
  amount: number;
}

interface BankRow extends CandidateRow {
  account_id: string;
  charged_amount: number;
  created_at: string;
  updated_at: string;
  bank_identifier: string | null;
}

const ts = (s: string): number => Date.parse(`${s.replace(' ', 'T')}Z`);

/**
 * One-time / repair pass for duplicates that already got stored. An older row A and a newer row B match
 * when the ingest rule above holds and A was not touched by the scrape that created B (A.updated_at is
 * older than B.created_at, while that scrape did touch rows dated before A — so it covered A's day).
 * The row with a category is kept (else the older one); user-set fields are carried over, and when the
 * older row is kept it adopts the newer row's identifier and description so later scrapes match it.
 * Excluded rows are left alone. Returns what was merged.
 */
export function supersedeBankDuplicates(db: DB): SupersededBank[] {
  const rows = db.prepare(`
    SELECT t.id, t.account_id, t.date, t.description, t.identifier, t.bank_identifier, t.original_amount, t.charged_amount,
      t.category_id, t.category_source, t.member_id, t.business_id, t.business_share_pct, t.notes, t.excluded,
      t.kind, t.kind_source, t.created_at, t.updated_at
    FROM transactions t JOIN accounts a ON a.id = t.account_id
    WHERE a.kind = 'bank' AND t.charged_amount != 0 AND t.excluded = 0
      AND COALESCE(t.status, '') != 'pending' AND COALESCE(t.txn_type, '') != 'installments'
      AND t.created_at IS NOT NULL AND t.updated_at IS NOT NULL
  `).all() as BankRow[];

  const byAccount = new Map<string, BankRow[]>();
  for (const r of rows) byAccount.set(r.account_id, [...(byAccount.get(r.account_id) ?? []), r]);

  const pairs: { older: BankRow; newer: BankRow; days: number }[] = [];
  for (const group of byAccount.values()) {
    const byAmount = new Map<string, BankRow[]>();
    for (const r of group) byAmount.set(r.charged_amount.toFixed(2), [...(byAmount.get(r.charged_amount.toFixed(2)) ?? []), r]);
    for (const same of byAmount.values()) {
      if (same.length < 2) continue;
      for (const older of same) for (const newer of same) {
        if (older.id === newer.id || older.identifier === newer.identifier) continue;
        // the newer row appeared in a scrape that did not return the older one
        if (!(ts(newer.created_at) - ts(older.updated_at) > UNTOUCHED_MS)) continue;
        const days = localDaysApart(older.date, newer.date);
        if (days > BANK_DUPLICATE_WINDOW_DAYS) continue;
        if (days === 0 && normalizeDescription(older.description) === normalizeDescription(newer.description)) continue;
        // …and that scrape reached further back than the older row (it touched an earlier-dated row)
        const batchStart = ts(newer.created_at);
        const covered = group.some(r => Math.abs(ts(r.updated_at) - batchStart) <= BATCH_MS
          && localDate(r.date) < localDate(older.date));
        if (!covered) continue;
        pairs.push({ older, newer, days });
      }
    }
  }

  pairs.sort((a, b) => a.days - b.days || a.newer.id - b.newer.id || a.older.id - b.older.id);
  const used = new Set<number>();
  const result: SupersededBank[] = [];
  const fullRow = db.prepare(`SELECT * FROM transactions WHERE id = ?`);

  db.transaction(() => {
    for (const { older, newer } of pairs) {
      if (used.has(older.id) || used.has(newer.id)) continue;
      used.add(older.id); used.add(newer.id);
      const keepNewer = older.category_id == null && newer.category_id != null;
      const [kept, removed] = keepNewer ? [newer, older] : [older, newer];
      const removedFull = fullRow.get(removed.id) as Record<string, unknown>;
      carryUserFields(db, removed, kept.id, kept);
      if (removed.kind_source === 'manual' && kept.kind_source !== 'manual' && removed.kind) {
        db.prepare(`UPDATE transactions SET kind = ?, kind_source = 'manual' WHERE id = ?`).run(removed.kind, kept.id);
      }
      retargetAndDeletePending(db, removed.id, kept.id); // re-points links / matches, then deletes the row
      if (!keepNewer) {
        // the bank now lists the row under the newer identity — adopt it so the next scrape matches by identifier
        db.prepare(`
          UPDATE transactions SET identifier = @identifier, bank_identifier = @bank_identifier, date = @date,
            processed_date = @processed_date, description = @description, memo = COALESCE(@memo, memo),
            raw_json = COALESCE(@raw_json, raw_json), updated_at = CURRENT_TIMESTAMP
          WHERE id = @id
        `).run({ ...removedFull, id: kept.id });
      }
      result.push({ keptId: kept.id, removedId: removed.id, date: removed.date, description: removed.description, amount: removed.charged_amount });
    }
  })();
  return result;
}
