import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DB } from '../src/db/connection.js';
import { listScheduled, suggestScheduledItems } from '../src/analytics/scheduled.js';
import { addAccount, addTx, testDb } from './helpers.js';

describe('suggested scheduled items vs. items the user renamed', () => {
  let db: DB;
  beforeEach(() => {
    db = testDb();
    addAccount(db, 'bank:1', 'bank');
    for (const d of ['2026-08-14', '2026-09-14', '2026-10-14'])
      addTx(db, { account: 'bank:1', date: d, description: 'ATM WITHDRAWAL 065', amount: -2000, kind: 'expense' });
    db.exec(`INSERT INTO recurring_series (merchant_key, account_id, kind, typical_amount, last_amount, typical_day, occurrences)
      VALUES ('atm withdrawal', 'bank:1', 'bill', 2000, 2000, 14, 3)`);
  });
  afterEach(() => db.close());

  it('suggests a new series once', () => {
    suggestScheduledItems(db);
    expect(listScheduled(db).filter(i => i.kind === 'fixed_expense')).toHaveLength(1);
  });

  it('does not re-suggest a series the user confirmed under another name', () => {
    db.exec(`INSERT INTO scheduled_items (name, kind, amount, day_of_month, bank_account_id, match_pattern, status)
      VALUES ('Cash for cleaner', 'fixed_expense', -2000, 14, 'bank:1', 'atm withdrawal', 'confirmed')`);
    suggestScheduledItems(db);
    expect(listScheduled(db).filter(i => i.kind === 'fixed_expense').map(i => i.name)).toEqual(['Cash for cleaner']);
  });

  it('still suggests it for a different account', () => {
    addAccount(db, 'bank:2', 'bank');
    db.exec(`INSERT INTO scheduled_items (name, kind, amount, day_of_month, bank_account_id, match_pattern, status)
      VALUES ('Cash for cleaner', 'fixed_expense', -2000, 14, 'bank:2', 'atm withdrawal', 'confirmed')`);
    suggestScheduledItems(db);
    expect(listScheduled(db).filter(i => i.bank_account_id === 'bank:1')).toHaveLength(1);
  });
});
