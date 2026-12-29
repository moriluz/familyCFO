import { describe, expect, it } from 'vitest';
import { normalizeTransactions, type ScrapedTransaction } from '../src/ingest/normalize.js';
import { saveTransactions } from '../src/db/ingestRepo.js';
import { supersedeBankDuplicates } from '../src/ingest/bankDuplicates.js';
import { supersedePendingDuplicates } from '../src/ingest/pending.js';
import { findStalePending } from '../src/analytics/alerts.js';
import { monthPlan } from '../src/analytics/commitments.js';
import { loadTransactions } from '../src/analytics/common.js';
import { alreadyPosted } from '../src/analytics/forecast.js';
import { listScheduled } from '../src/analytics/scheduled.js';
import type { DB } from '../src/db/connection.js';
import { addAccount, addTx, testDb } from './helpers.js';

const bankRow = (over: Partial<ScrapedTransaction> = {}): ScrapedTransaction => ({
  type: 'normal' as ScrapedTransaction['type'],
  date: '2026-11-21T22:00:00.000Z', // 22.11 Israel
  processedDate: '2026-11-21T22:00:00.000Z',
  originalAmount: 10000,
  originalCurrency: 'ILS',
  chargedAmount: 10000,
  description: 'הפקדת שיק מסניף אחר',
  identifier: '84659581',
  status: 'completed' as ScrapedTransaction['status'],
  ...over,
});
/** An older row that every scrape returns: it gives the scrape a date range that reaches back before the rows under test. */
const anchor = () => bankRow({ date: '2026-11-09T22:00:00.000Z', processedDate: '2026-11-09T22:00:00.000Z', description: 'משכורת', identifier: 'S1', originalAmount: 30000, chargedAmount: 30000 });
const scrape = (db: DB, account: string, rows: ScrapedTransaction[]) => saveTransactions(db, normalizeTransactions(account, rows));
const count = (db: DB) => db.prepare(`SELECT COUNT(1) FROM transactions`).pluck().get();

describe('bank row that the bank re-described, re-numbered or re-dated', () => {
  it('keeps one row when the description and reference change (cheque deposit)', () => {
    const db = testDb();
    addAccount(db, 'mizrahi:1', 'bank');
    scrape(db, 'mizrahi:1', [anchor(), bankRow()]);
    const second = scrape(db, 'mizrahi:1', [anchor(), bankRow({ description: 'הפקדת שיק בסלולר (י)', identifier: '23043' })]);
    expect(second.insertedIds).toEqual([]);
    expect(count(db)).toBe(2);
    expect(db.prepare(`SELECT description, bank_identifier FROM transactions WHERE charged_amount = 10000`).get())
      .toEqual({ description: 'הפקדת שיק בסלולר (י)', bank_identifier: '23043' });
    // the next scrape matches it by its new identifier
    expect(scrape(db, 'mizrahi:1', [anchor(), bankRow({ description: 'הפקדת שיק בסלולר (י)', identifier: '23043' })]).insertedIds).toEqual([]);
    expect(count(db)).toBe(2);
  });

  it('keeps one row when the bank books it a day later, and keeps the user\'s category', () => {
    const db = testDb();
    addAccount(db, 'mizrahi:1', 'bank');
    const cat = Number(db.prepare(`INSERT INTO categories (name) VALUES ('הלוואות')`).run().lastInsertRowid);
    const loan = (over: Partial<ScrapedTransaction>) => bankRow({ originalAmount: -1021.51, chargedAmount: -1021.51, ...over });
    scrape(db, 'mizrahi:1', [anchor(), loan({ description: 'חיוב בגין פרעון הלוואה', identifier: '432401', date: '2026-11-20T22:00:00.000Z' })]);
    db.prepare(`UPDATE transactions SET category_id = ?, category_source = 'manual', notes = 'x' WHERE charged_amount = -1021.51`).run(cat);
    const second = scrape(db, 'mizrahi:1', [anchor(), loan({ description: 'הלוואה- פרעון', identifier: '432402', date: '2026-11-21T22:00:00.000Z' })]);
    expect(second.insertedIds).toEqual([]);
    expect(db.prepare(`SELECT category_id, notes, description FROM transactions WHERE charged_amount = -1021.51`).all())
      .toEqual([{ category_id: cat, notes: 'x', description: 'הלוואה- פרעון' }]);
  });

  it('does not merge two real cheques of the same amount: the old one is still returned by the scrape', () => {
    const db = testDb();
    addAccount(db, 'mizrahi:1', 'bank');
    scrape(db, 'mizrahi:1', [anchor(), bankRow()]);
    // second cheque the same day / next day, different reference — and the first one is listed again
    const second = scrape(db, 'mizrahi:1', [anchor(), bankRow(), bankRow({ identifier: '23043', description: 'הפקדת שיק בסלולר (י)' }),
      bankRow({ identifier: '55555', date: '2026-11-22T22:00:00.000Z' })]);
    expect(second.insertedIds.length).toBe(2);
    expect(count(db)).toBe(4);
    expect(scrape(db, 'mizrahi:1', [anchor(), bankRow(), bankRow({ identifier: '23043', description: 'הפקדת שיק בסלולר (י)' }),
      bankRow({ identifier: '55555', date: '2026-11-22T22:00:00.000Z' })]).insertedIds).toEqual([]);
    expect(count(db)).toBe(4);
  });

  it('is one-to-one: a single old row absorbs a single new row', () => {
    const db = testDb();
    addAccount(db, 'mizrahi:1', 'bank');
    scrape(db, 'mizrahi:1', [anchor(), bankRow()]);
    const second = scrape(db, 'mizrahi:1', [anchor(), bankRow({ identifier: 'A', description: 'הפקדת שיק א' }), bankRow({ identifier: 'B', description: 'הפקדת שיק ב' })]);
    expect(second.insertedIds.length).toBe(1);
    expect(count(db)).toBe(3);
  });

  it('leaves monthly same-amount rows, rows outside the scrape range, other amounts and card accounts alone', () => {
    const db = testDb();
    addAccount(db, 'mizrahi:1', 'bank');
    addAccount(db, 'visaCal:1', 'card');
    scrape(db, 'mizrahi:1', [anchor(), bankRow({ date: '2026-10-21T22:00:00.000Z', identifier: 'OCT' })]);
    // a month later: same amount, different description, but 31 days apart
    expect(scrape(db, 'mizrahi:1', [anchor(), bankRow({ description: 'אחר', identifier: 'NOV' })]).insertedIds.length).toBe(1);
    // the old row is dated before this scrape's range: the bank would not have listed it
    const solo = bankRow({ date: '2026-12-02T22:00:00.000Z', identifier: 'DEC', description: 'אחר' });
    const early = bankRow({ date: '2026-12-01T22:00:00.000Z', identifier: 'EARLY', description: 'הפקדה' });
    scrape(db, 'mizrahi:1', [early]);
    expect(scrape(db, 'mizrahi:1', [solo]).insertedIds.length).toBe(1);
    // a different amount is never the same row
    expect(scrape(db, 'mizrahi:1', [anchor(), bankRow({ originalAmount: 10001, chargedAmount: 10001, identifier: 'X', description: 'אחר' })]).insertedIds.length).toBe(1);
    // card accounts keep their own pending / identity logic
    const card = (identifier: string, description: string) => bankRow({ identifier, description, originalAmount: -90, chargedAmount: -90 });
    scrape(db, 'visaCal:1', [anchor(), card('c1', 'קפה')]);
    expect(scrape(db, 'visaCal:1', [anchor(), card('c2', 'מסעדה')]).insertedIds.length).toBe(1);
  });
});

describe('one-time cleanup of stored bank duplicates', () => {
  const seed = (db: DB) => {
    addAccount(db, 'mizrahi:1', 'bank');
    const set = (id: number, created: string, updated: string) =>
      db.prepare(`UPDATE transactions SET created_at = ?, updated_at = ? WHERE id = ?`).run(created, updated, id);
    // an earlier row that the later scrape touched: it shows the scrape reached before the rows under test
    const early = addTx(db, { account: 'mizrahi:1', date: '2026-11-10', description: 'משכורת', amount: 30000 });
    set(early, '2026-11-12 10:00:00', '2026-12-03 10:56:44');
    return set;
  };

  it('merges a row the later scrape left behind, keeps the categorised one and adopts the new identity', () => {
    const db = testDb();
    const set = seed(db);
    const cat = Number(db.prepare(`INSERT INTO categories (name) VALUES ('הלוואות')`).run().lastInsertRowid);
    const oldCheque = addTx(db, { account: 'mizrahi:1', date: '2026-11-22', description: 'הפקדת שיק מסניף אחר', amount: 10000 });
    set(oldCheque, '2026-11-22 18:01:40', '2026-11-22 18:02:35');
    const newCheque = addTx(db, { account: 'mizrahi:1', date: '2026-11-22', description: 'הפקדת שיק בסלולר (י)', amount: 10000 });
    set(newCheque, '2026-12-03 10:56:44', '2026-12-03 10:56:44');
    const oldLoan = addTx(db, { account: 'mizrahi:1', date: '2026-11-21', description: 'חיוב בגין פרעון הלוואה', amount: -1021.51 });
    set(oldLoan, '2026-11-22 18:01:40', '2026-11-22 18:02:35');
    const newLoan = addTx(db, { account: 'mizrahi:1', date: '2026-11-22', description: 'הלוואה- פרעון', amount: -1021.51, categoryId: cat });
    set(newLoan, '2026-12-03 10:56:44', '2026-12-03 10:56:44');

    const merged = supersedeBankDuplicates(db);
    expect(merged.map(m => [m.keptId, m.removedId])).toEqual([[oldCheque, newCheque], [newLoan, oldLoan]]);
    const rows = db.prepare(`SELECT id, description, category_id FROM transactions ORDER BY id`).all();
    expect(rows).toEqual([
      { id: expect.any(Number), description: 'משכורת', category_id: null },
      { id: oldCheque, description: 'הפקדת שיק בסלולר (י)', category_id: null },
      { id: newLoan, description: 'הלוואה- פרעון', category_id: cat },
    ]);
    expect(supersedeBankDuplicates(db)).toEqual([]);
  });

  it('does not merge two rows that were saved by the same scrape, or an older row that later scrapes still touched', () => {
    const db = testDb();
    const set = seed(db);
    const a = addTx(db, { account: 'mizrahi:1', date: '2026-11-22', description: 'הפקדת שיק א', amount: 10000 });
    const b = addTx(db, { account: 'mizrahi:1', date: '2026-11-22', description: 'הפקדת שיק ב', amount: 10000 });
    set(a, '2026-12-03 10:56:44', '2026-12-03 10:56:44');
    set(b, '2026-12-03 10:56:45', '2026-12-03 10:56:45');
    const c = addTx(db, { account: 'mizrahi:1', date: '2026-11-23', description: 'הפקדת שיק ג', amount: 10000 });
    set(c, '2026-12-03 10:56:44', '2026-12-03 10:56:44'); // c is touched again by the scrape that creates d
    const d = addTx(db, { account: 'mizrahi:1', date: '2026-11-24', description: 'הפקדת שיק ד', amount: 10000 });
    set(d, '2026-12-04 08:00:00', '2026-12-04 08:00:00');
    db.prepare(`UPDATE transactions SET updated_at = '2026-12-04 08:00:00' WHERE id IN (?, ?, ?, ?)`).run(a, b, c, d);
    expect(supersedeBankDuplicates(db)).toEqual([]);
    expect(count(db)).toBe(5);
  });

  it('does not merge rows more than a day apart (monthly payments) or excluded rows', () => {
    const db = testDb();
    const set = seed(db);
    const oct = addTx(db, { account: 'mizrahi:1', date: '2026-10-22', description: 'ארנונה', amount: -800 });
    set(oct, '2026-10-23 08:00:00', '2026-10-23 08:00:00');
    const nov = addTx(db, { account: 'mizrahi:1', date: '2026-11-22', description: 'ארנונה חיוב', amount: -800 });
    set(nov, '2026-12-03 10:56:44', '2026-12-03 10:56:44');
    const hidden = addTx(db, { account: 'mizrahi:1', date: '2026-11-21', description: 'חיוב ישן', amount: -800 });
    set(hidden, '2026-11-22 18:00:00', '2026-11-22 18:00:00');
    db.prepare(`UPDATE transactions SET excluded = 1 WHERE id = ?`).run(hidden);
    expect(supersedeBankDuplicates(db)).toEqual([]);
  });
});

describe('pending card rows a few agorot off', () => {
  it('turns a pending refund (negated original amount) into the completed refund of ₪150', () => {
    const db = testDb();
    addAccount(db, 'visaCal:1', 'card');
    const pending = addTx(db, { account: 'visaCal:1', date: '2026-11-22', description: 'טרמינל איקס', amount: 149.93, status: 'pending' });
    db.prepare(`UPDATE transactions SET original_amount = -149.93 WHERE id = ?`).run(pending);
    const done = addTx(db, { account: 'visaCal:1', date: '2026-11-22', description: 'טרמינל איקס', amount: 150 });
    db.prepare(`UPDATE transactions SET original_amount = 149.93 WHERE id = ?`).run(done);
    expect(supersedePendingDuplicates(db).map(m => [m.pendingId, m.completedId])).toEqual([[pending, done]]);
    expect(count(db)).toBe(1);
  });

  it('does not match a different amount (WOLT 448.70 vs 402) or a refund against a purchase', () => {
    const db = testDb();
    addAccount(db, 'visaCal:1', 'card');
    addTx(db, { account: 'visaCal:1', date: '2026-11-19', description: 'WOLT', amount: -448.7, status: 'pending' });
    addTx(db, { account: 'visaCal:1', date: '2026-11-19', description: 'WOLT', amount: -402 });
    addTx(db, { account: 'visaCal:1', date: '2026-11-20', description: 'חנות', amount: -150, status: 'pending' });
    addTx(db, { account: 'visaCal:1', date: '2026-11-20', description: 'חנות', amount: 150 });
    expect(supersedePendingDuplicates(db)).toEqual([]);
    expect(count(db)).toBe(4);
  });

  it('flags a pending row that never completed', () => {
    const db = testDb();
    addAccount(db, 'visaCal:1', 'card');
    addTx(db, { account: 'visaCal:1', date: '2026-11-19', description: 'WOLT', amount: -448.7, status: 'pending' });
    addTx(db, { account: 'visaCal:1', date: '2026-12-02', description: 'חדש', amount: -50, status: 'pending' });
    addTx(db, { account: 'visaCal:1', date: '2026-11-01', description: 'ישן', amount: -50 });
    expect(findStalePending(loadTransactions(db), '2026-12-03').map(t => t.description)).toEqual(['WOLT']);
  });
});

describe('a scheduled item settled by a differently worded payment', () => {
  const setup = (categoryId: number | undefined, amount = -16500): DB => {
    const db = testDb();
    addAccount(db, 'bank:1', 'bank');
    db.exec(`INSERT INTO categories (id, name, kind, default_fixed) VALUES (77, 'Rent', 'expense', 1), (24, 'Kindergarten', 'expense', 1);
      INSERT INTO scheduled_items (id, name, kind, amount, day_of_month, bank_account_id, category_id, match_pattern, status)
      VALUES (6, 'Rent', 'fixed_expense', -16500, 5, 'bank:1', 77, 'cheque', 'confirmed')`);
    addTx(db, { account: 'bank:1', date: '2026-12-03', description: 'העברת יומן לבנק זר', amount, kind: 'expense', categoryId });
    return db;
  };

  it('counts December rent paid by a foreign-bank transfer once it is categorised as rent', () => {
    const db = setup(77);
    const plan = monthPlan(db, {}, { cycleKey: '2026-12', asOf: '2026-12-03' });
    expect(plan.commitments.find(c => c.id === 6)).toMatchObject({ actual: 16500, state: 'paid' });
    expect(alreadyPosted(listScheduled(db)[0], '2026-12-05', loadTransactions(db))).toBe(true);
    db.close();
  });

  it('does not settle it for an uncategorised row, another category or a very different amount', () => {
    for (const db of [setup(undefined), setup(24), setup(77, -9000)]) {
      const plan = monthPlan(db, {}, { cycleKey: '2026-12', asOf: '2026-12-03' });
      expect(plan.commitments.find(c => c.id === 6)).toMatchObject({ state: 'pending' });
      expect(alreadyPosted(listScheduled(db)[0], '2026-12-05', loadTransactions(db))).toBe(false);
      db.close();
    }
  });
});
