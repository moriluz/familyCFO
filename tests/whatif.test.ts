import { describe, expect, it } from 'vitest';
import { applyChangeToData, compareScenarios, whatIf } from '../src/analytics/whatif.js';
import { addAccount, addBalance, testDb } from './helpers.js';

function household() {
  const db = testDb();
  addAccount(db, 'bank:1', 'bank');
  addBalance(db, 'bank:1', 10_000, '2026-10-01T08:00:00Z');
  const add = db.prepare(`INSERT INTO scheduled_items (name, kind, amount, amount_mode, day_of_month, bank_account_id, status)
    VALUES (?, ?, ?, 'fixed', ?, 'bank:1', 'confirmed')`);
  const rent = Number(add.run('שכר דירה', 'fixed_expense', -5000, 5).lastInsertRowid);
  add.run('משכורת', 'income', 12_000, 10);
  return { db, rent };
}

const at = (r: ReturnType<typeof whatIf>, date: string) => ({
  base: r.base.points.find(p => p.date === date)!.expected,
  scenario: r.scenario.points.find(p => p.date === date)!.expected,
});

describe('what-if', () => {
  it('changes a scheduled item from a date on', () => {
    const { db, rent } = household();
    const r = whatIf(db, [{ type: 'scheduled', scheduledId: rent, amount: 5500, from: '2026-11-01' }], { months: 3, asOf: '2026-10-01' });
    expect(at(r, '2026-10-31')).toEqual({ base: 17_000, scenario: 17_000 });
    expect(at(r, '2026-11-30')).toEqual({ base: 24_000, scenario: 23_500 });
    expect(r.impacts[0].monthly).toBe(-500);
    expect(r.removed.map(e => e.date)).toContain('2026-11-05');
    expect(r.events.find(e => e.date === '2026-11-05')).toMatchObject({ amount: -5500, changed: true });
  });

  it('stops an item, adds income and a one-off', () => {
    const { db, rent } = household();
    const r = whatIf(db, [
      { type: 'scheduled', scheduledId: rent, stop: true },
      { type: 'recurring', name: 'פרילנס', amount: 1000, dayOfMonth: 20 },
      { type: 'one_off', name: 'רכב', amount: -20_000, date: '2026-11-15' },
    ], { months: 3, asOf: '2026-10-01' });
    expect(at(r, '2026-11-30').scenario - at(r, '2026-11-30').base).toBe(2 * 5000 + 2 * 1000 - 20_000);
    expect(r.monthlyDelta).toBe(6000);
    expect(r.oneOffTotal).toBe(-20_000);
    expect(at(r, '2026-11-15').scenario - at(r, '2026-11-14').scenario).toBe(-20_000);
  });
});

describe('what-if: apply, compare, retirement', () => {
  it('turns changes into scheduled items, planned expenses and budgets', () => {
    const { db, rent } = household();
    const opts = { asOf: '2026-10-01' };
    applyChangeToData(db, { type: 'scheduled', scheduledId: rent, amount: 5500, from: '2026-12-01' }, opts);
    const items = db.prepare(`SELECT name, amount, start_date, end_date FROM scheduled_items WHERE kind = 'fixed_expense' ORDER BY id`).all();
    expect(items).toEqual([
      { name: 'שכר דירה', amount: -5000, start_date: null, end_date: '2026-11-30' },
      { name: 'שכר דירה (מ-2026-12)', amount: -5500, start_date: '2026-12-01', end_date: null },
    ]);
    applyChangeToData(db, { type: 'recurring', name: 'פרילנס', amount: 1500, dayOfMonth: 20 }, opts);
    applyChangeToData(db, { type: 'one_off', name: 'מקרר', amount: -4000, date: '2026-11-10' }, opts);
    expect(db.prepare(`SELECT kind, amount, day_of_month FROM scheduled_items WHERE name = 'פרילנס'`).get()).toEqual({ kind: 'income', amount: 1500, day_of_month: 20 });
    expect(db.prepare(`SELECT description, amount, date, account_id FROM planned_items`).get()).toEqual({ description: 'מקרר', amount: 4000, date: '2026-11-10', account_id: 'bank:1' });

    // after applying, the plain forecast already has the changes
    const r = whatIf(db, [], { months: 3, asOf: '2026-10-01' });
    expect(r.base.points.find(p => p.date === '2026-12-30')!.expected).toBe(10_000 + 3 * 12_000 + 3 * 1500 - 2 * 5000 - 5500 - 4000);
  });

  it('refuses a budget for "all everyday spending"', () => {
    const { db } = household();
    expect(() => applyChangeToData(db, { type: 'category', categoryId: null, pct: 10 }, { asOf: '2026-10-01' })).toThrow();
  });

  it('compares scenarios against one base', () => {
    const { db, rent } = household();
    const c = compareScenarios(db, [
      { key: 'a', name: 'עוברים דירה', changes: [{ type: 'scheduled', scheduledId: rent, amount: 4000 }] },
      { key: 'b', name: 'בונוס', changes: [{ type: 'one_off', name: 'בונוס', amount: 10_000, date: '2026-10-20' }] },
    ], { months: 2, asOf: '2026-10-01' });
    expect(c.scenarios.map(s => s.monthlyDelta)).toEqual([1000, 0]);
    expect(c.scenarios[1].end - c.base.end).toBe(10_000);
    expect(c.months.find(m => m.month === '2026-11')).toMatchObject({ a: Number(c.months.find(m => m.month === '2026-11')!.base) + 2000 });
  });

  it('shows the earliest retirement age moving with the monthly saving', () => {
    const { db, rent } = household();
    db.prepare(`UPDATE members SET birth_year = 1990 WHERE id = 1`).run();
    const r = whatIf(db, [{ type: 'scheduled', scheduledId: rent, stop: true }], { months: 2, asOf: '2026-10-01', retirement: { memberId: 1, monthlySaving: 3000, monthlySpend: 9000 } });
    expect(r.retirement?.before).toMatchObject({ saving: 3000, spend: 9000 });
    expect(r.retirement?.after).toMatchObject({ saving: 8000, spend: 4000 });
    const ageOrMax = (a: number | null) => a ?? 99;
    expect(ageOrMax(r.retirement!.after.earliestAge)).toBeLessThanOrEqual(ageOrMax(r.retirement!.before.earliestAge));
  });
});

describe('what-if: retirement spend', () => {
  it('leaves a temporary expense out of the spend in retirement', () => {
    const { db } = household();
    db.prepare(`UPDATE members SET birth_year = 1990 WHERE id = 1`).run();
    const retirement = { memberId: 1, monthlySaving: 3000, monthlySpend: 9000 };
    const kindergarten = { type: 'recurring' as const, name: 'גן', amount: -2000, dayOfMonth: 1 };
    const opts = { months: 2, asOf: '2026-10-01', retirement };
    expect(whatIf(db, [kindergarten], opts).retirement?.after.spend).toBe(11_000);
    expect(whatIf(db, [{ ...kindergarten, until: '2029-08-31' }], opts).retirement?.after.spend).toBe(9000);
    expect(whatIf(db, [{ ...kindergarten, inRetirement: false }], opts).retirement?.after).toMatchObject({ spend: 9000, saving: 1000 });
  });
});
