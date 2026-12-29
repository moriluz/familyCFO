import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DB } from '../src/db/connection.js';
import { monthPlan } from '../src/analytics/commitments.js';
import { loadTransactions } from '../src/analytics/common.js';
import { alreadyPosted, dynamicDailyRate } from '../src/analytics/forecast.js';
import { listScheduled } from '../src/analytics/scheduled.js';
import { addAccount, addTx, testDb } from './helpers.js';

describe('scheduled payments with the same description', () => {
  let db: DB;
  beforeEach(() => {
    db = testDb();
    addAccount(db, 'bank:1', 'bank');
    db.exec(`INSERT INTO categories (id, name, kind) VALUES (24, 'Kindergarten', 'expense'), (77, 'Rent', 'expense');
      INSERT INTO scheduled_items (id, name, kind, amount, day_of_month, bank_account_id, category_id, match_pattern, status)
      VALUES (20, 'Kindergarten', 'fixed_expense', -5650, 1, 'bank:1', 24, 'cheque', 'confirmed'),
             (6, 'Rent', 'fixed_expense', -16500, 10, 'bank:1', 77, 'cheque', 'confirmed')`);
  });
  afterEach(() => db.close());

  it('does not split a cleared kindergarten cheque or suppress the pending rent forecast', () => {
    addTx(db, { account: 'bank:1', date: '2026-11-02', description: 'cheque', amount: -5650, kind: 'expense', categoryId: 24 });
    const plan = monthPlan(db, {}, { cycleKey: '2026-11', asOf: '2026-11-08' });
    expect(plan.commitments.find(c => c.id === 20)).toMatchObject({ actual: 5650, state: 'paid' });
    expect(plan.commitments.find(c => c.id === 6)).toMatchObject({ actual: 0, state: 'pending', txIds: [] });
    const txs = loadTransactions(db);
    for (const item of listScheduled(db)) expect(alreadyPosted(item, '2026-11-10', txs)).toBe(item.id === 20);
  });

  it('sums multiple kindergarten payments independently from rent', () => {
    for (const amount of [3500, 5500]) addTx(db, { account: 'bank:1', date: '2026-08-02', description: 'cheque', amount: -amount, kind: 'expense', categoryId: 24 });
    addTx(db, { account: 'bank:1', date: '2026-08-05', description: 'cheque', amount: -16500, kind: 'expense', categoryId: 77 });
    const plan = monthPlan(db, {}, { cycleKey: '2026-08', asOf: '2026-08-31' });
    expect(plan.commitments.find(c => c.id === 20)).toMatchObject({ actual: 9000, state: 'paid' });
    expect(plan.commitments.find(c => c.id === 6)).toMatchObject({ actual: 16500, state: 'paid' });
  });

  it.each(['item', 'transaction'] as const)('preserves text matching when the %s category is null', side => {
    if (side === 'item') db.exec('UPDATE scheduled_items SET category_id = NULL');
    addTx(db, { account: 'bank:1', date: '2026-11-02', description: 'cheque', amount: -5650, kind: 'expense', categoryId: side === 'item' ? 24 : undefined });
    const plan = monthPlan(db, {}, { cycleKey: '2026-11', asOf: '2026-11-08' });
    expect(plan.commitments.every(c => c.actual > 0)).toBe(true);
    const txs = loadTransactions(db);
    expect(listScheduled(db).every(item => alreadyPosted(item, '2026-11-10', txs))).toBe(true);
  });

  it('only excludes category-compatible scheduled text from dynamic spending', () => {
    addTx(db, { account: 'bank:1', date: '2026-10-15', description: 'cheque', amount: -900, kind: 'expense', categoryId: 24 });
    const txs = loadTransactions(db).map(t => ({ ...t, fixed: false }));
    const rent = listScheduled(db).filter(item => item.id === 6);
    expect(dynamicDailyRate(txs, 'bank:1', rent, '2026-11-08')).toBe(10);
    expect(dynamicDailyRate(txs.map(t => ({ ...t, categoryId: null })), 'bank:1', rent, '2026-11-08')).toBe(0);
    expect(dynamicDailyRate(txs, 'bank:1', rent.map(item => ({ ...item, category_id: null })), '2026-11-08')).toBe(0);
  });
});
