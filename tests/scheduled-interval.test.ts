import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DB } from '../src/db/connection.js';
import { upcomingCardCharges } from '../src/analytics/cards.js';
import { monthPlan } from '../src/analytics/commitments.js';
import { loadTransactions } from '../src/analytics/common.js';
import { projectForecast } from '../src/analytics/forecast.js';
import { inferIntervalMonths, isDueInMonth } from '../src/analytics/interval.js';
import { detectRecurring } from '../src/analytics/recurring.js';
import { listScheduled, suggestCardCommitments, type ScheduledItem } from '../src/analytics/scheduled.js';
import { addAccount, addTx, testDb } from './helpers.js';

/** Real Tel Aviv arnona purchase dates from Cal 1271 (including a one-month Feb/Mar cluster). */
const ARNONA_DATES = ['2026-02-24', '2026-03-26', '2026-05-27', '2026-07-28', '2026-09-23'];

describe('bimonthly scheduled interval', () => {
  it('infers a ~60-day cadence even when one pair is a month apart', () => {
    expect(inferIntervalMonths(ARNONA_DATES)).toBe(2);
    expect(inferIntervalMonths(['2026-06-03', '2026-07-03', '2026-08-03', '2026-09-03'])).toBe(1);
    expect(inferIntervalMonths(['2026-09-23'])).toBe(1);
  });

  it('is due every other month from start_date', () => {
    const item = { interval_months: 2, start_date: '2026-09-23', end_date: null };
    expect(isDueInMonth(item, '2026-09')).toBe(true);
    expect(isDueInMonth(item, '2026-10')).toBe(false);
    expect(isDueInMonth(item, '2026-11')).toBe(true);
    expect(isDueInMonth(item, '2026-12')).toBe(false);
    expect(isDueInMonth(item, '2027-01')).toBe(true);
    expect(isDueInMonth({ interval_months: 1, start_date: null, end_date: null }, '2026-12')).toBe(true);
    expect(isDueInMonth({ interval_months: 2, start_date: null, end_date: null }, '2026-11')).toBe(false);
  });
});

describe('suggestCardCommitments cadence', () => {
  let db: DB;
  beforeEach(() => {
    db = testDb();
    addAccount(db, 'visaCal:1271', 'card');
    const cat = Number(db.prepare(`INSERT INTO categories (name, kind, default_fixed, discretionary) VALUES ('ארנונה', 'expense', 1, 0)`).run().lastInsertRowid);
    const amounts = [-1884.63, -1270.47, -1269.3, -1310, -1285];
    const charged = ['2026-03-02', '2026-04-02', '2026-06-02', '2026-08-02', '2026-10-02'];
    ARNONA_DATES.forEach((date, i) => {
      addTx(db, { account: 'visaCal:1271', date, processedDate: charged[i], description: 'עיריית תל אביב-יפו-ארנונה', amount: amounts[i], kind: 'expense', categoryId: cat });
    });
  });
  afterEach(() => db.close());

  it('suggests arnona as a ₪1,285 charge every two months, not monthly', () => {
    expect(suggestCardCommitments(db, loadTransactions(db), '2026-11-22')).toBe(1);
    const [item] = listScheduled(db).filter(i => i.kind === 'fixed_expense');
    expect(item).toMatchObject({
      name: 'עיריית תל אביב-יפו-ארנונה',
      amount: -1285,
      day_of_month: 27,
      interval_months: 2,
      start_date: '2026-09-23',
      card_account_id: 'visaCal:1271',
      status: 'suggested',
    });
  });
});

describe('detectRecurring bimonthly cadence', () => {
  it('detects a ~60-day bank bill that only hits 2 of the last 4 months', () => {
    const db = testDb();
    addAccount(db, 'bank:1', 'bank');
    for (const [d, amt] of [['2026-05-27', -1269.3], ['2026-07-28', -1310], ['2026-09-23', -1285]] as const) {
      addTx(db, { account: 'bank:1', date: d, description: 'עיריית תל אביב-יפו-ארנונה', amount: amt, kind: 'expense' });
    }
    const series = detectRecurring(loadTransactions(db), '2026-11-22');
    expect(series).toHaveLength(1);
    expect(series[0]).toMatchObject({ cadence: 'bimonthly', typicalAmount: 1285, typicalDay: 27, nextExpectedDate: '2026-11-27' });
    db.close();
  });

  it('still detects a monthly subscription as monthly', () => {
    const db = testDb();
    addAccount(db, 'isracard:1', 'card');
    for (const m of ['06', '07', '08', '09']) addTx(db, { account: 'isracard:1', date: `2026-${m}-03`, description: 'NETFLIX COM', amount: -64.9, kind: 'expense' });
    const series = detectRecurring(loadTransactions(db), '2026-09-20');
    expect(series).toHaveLength(1);
    expect(series[0]).toMatchObject({ cadence: 'monthly', typicalAmount: 64.9, typicalDay: 3 });
    db.close();
  });
});

describe('forecast and month plan skip off months', () => {
  const item = (over: Partial<ScheduledItem> = {}): ScheduledItem => ({
    id: 1, name: 'עיריית תל אביב-יפו-ארנונה', kind: 'fixed_expense', amount: -1285, amount_mode: 'fixed', day_of_month: 27,
    interval_months: 2, bank_account_id: 'bank:1', member_id: 1, category_id: null, match_pattern: 'עיריית תל אביב יפו ארנונה',
    card_account_id: null, liability_id: null, start_date: '2026-09-23', end_date: null, status: 'confirmed', ...over,
  });

  it('emits the ₪1,285 charge only every two months (₪642.5/month over a two-month horizon)', () => {
    const f = projectForecast({
      asOf: '2026-11-01', horizonEnd: '2027-02-28', cycleEnd: '2026-11-30', txs: [], buffer: 0,
      scheduled: [item()],
      accounts: [{ id: 'bank:1', display_name: 'Bank', owner_member_id: 1, last_scraped_at: null, balance: 10_000, balanceDate: '2026-11-01 07:00:00' }],
      cardCharges: [],
    });
    const arnona = f.events.filter(e => e.name.startsWith('עיריית'));
    expect(arnona.map(e => e.date)).toEqual(['2026-11-27', '2027-01-27']);
    expect(arnona.every(e => e.amount === -1285)).toBe(true);
    expect(arnona.reduce((s, e) => s + e.amount, 0) / 4).toBe(-642.5);
  });

  it('counts the item in the due month plan only', () => {
    const db = testDb();
    addAccount(db, 'bank:1', 'bank');
    db.prepare(`INSERT INTO scheduled_items (name, kind, amount, amount_mode, day_of_month, interval_months, bank_account_id, start_date, status)
      VALUES ('עיריית תל אביב-יפו-ארנונה', 'fixed_expense', -1285, 'fixed', 27, 2, 'bank:1', '2026-09-23', 'confirmed')`).run();
    const nov = monthPlan(db, {}, { cycleKey: '2026-11', asOf: '2026-11-22' });
    const dec = monthPlan(db, {}, { cycleKey: '2026-12', asOf: '2026-11-22' });
    expect(nov.commitments).toHaveLength(1);
    expect(nov.fixed.expected).toBe(1285);
    expect(dec.commitments).toHaveLength(0);
    expect(dec.fixed.expected).toBe(0);
    db.close();
  });

  it('projects a card-billed bimonthly payment only into due purchase months', () => {
    const db = testDb();
    addAccount(db, 'leumi:1', 'bank');
    addAccount(db, 'visaCal:1271', 'card', 1, 'leumi:1');
    db.prepare(`UPDATE accounts SET billing_bank_account_id = 'leumi:1' WHERE id = 'visaCal:1271'`).run();
    db.prepare(`INSERT INTO scheduled_items (name, kind, amount, amount_mode, day_of_month, interval_months, card_account_id, match_pattern, start_date, status)
      VALUES ('עיריית תל אביב-יפו-ארנונה', 'fixed_expense', -1285, 'fixed', 27, 2, 'visaCal:1271', 'עיריית תל אביב יפו ארנונה', '2026-09-23', 'confirmed')`).run();
    // last known statement: October (the September purchase already reported)
    addTx(db, { account: 'visaCal:1271', date: '2026-09-23', processedDate: '2026-10-02', description: 'עיריית תל אביב-יפו-ארנונה', amount: -1285, kind: 'expense' });
    addTx(db, { account: 'visaCal:1271', date: '2026-09-12', processedDate: '2026-10-02', description: 'סופר', amount: -80, kind: 'expense' });
    const charges = upcomingCardCharges(db, loadTransactions(db), '2026-11-22');
    const withArnona = charges.filter(c => c.fixedItems.some(f => f.name.startsWith('עיריית')));
    // November purchase is due, charged with the December statement; January purchase with February
    expect(withArnona.map(c => [c.chargeDate.slice(0, 7), c.projectedFixed])).toEqual(expect.arrayContaining([
      ['2026-12', 1285],
    ]));
    expect(charges.filter(c => c.chargeDate.startsWith('2026-11') || c.chargeDate.startsWith('2027-01'))
      .every(c => c.projectedFixed === 0 && c.fixedItems.every(f => !f.name.startsWith('עיריית')))).toBe(true);
    db.close();
  });
});
