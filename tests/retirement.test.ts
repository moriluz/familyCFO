import { describe, expect, it } from 'vitest';
import { earliestRetireAge, inflowNet, retirementOverview, retirementPlan, type RetirementInputs } from '../src/analytics/retirement.js';
import { testDb } from './helpers.js';

const base: RetirementInputs = {
  age: 40, retireAge: 55, pensionAge: 64, monthlySpend: 15000, multiplier: 300, realReturn: 0,
  monthlyPension: 0, taxFactor: 1, liquidAssets: 0,
};

describe('early-retirement plan (300 rule)', () => {
  it('is spend × multiplier when retiring at the pension age with no pension', () => {
    const plan = retirementPlan({ ...base, retireAge: 64 });
    expect(plan.target).toBe(4_500_000);
    expect(plan.classicTarget).toBe(4_500_000);
  });

  it('adds the tax allowance', () => {
    expect(retirementPlan({ ...base, retireAge: 64, taxFactor: 1.15 }).target).toBe(5_175_000);
  });

  it('funds the years before the pension from the portfolio and only the gap after it', () => {
    // 9 bridge years × 12 × 15,000 = 1.62M; pension covers 10,000 → the gap of 5,000 × 300 = 1.5M
    const plan = retirementPlan({ ...base, monthlyPension: 10000 });
    expect(plan.bridgeNeed).toBe(1_620_000);
    expect(plan.portfolioAtPensionAge).toBe(1_500_000);
    expect(plan.target).toBe(3_120_000);
  });

  it('funds held for the pension age reduce the portfolio needed then, never below zero', () => {
    // gap 5,000 × 300 = 1.5M, minus 400k held (no return)
    expect(retirementPlan({ ...base, monthlyPension: 10000, heldAssets: 400_000 }).portfolioAtPensionAge).toBe(1_100_000);
    expect(retirementPlan({ ...base, monthlyPension: 10000, heldAssets: 400_000 }).heldAtPensionAge).toBe(400_000);
    const over = retirementPlan({ ...base, monthlyPension: 10000, heldAssets: 5_000_000 });
    expect(over.portfolioAtPensionAge).toBe(0);
    expect(over.heldAtPensionAge).toBe(1_500_000);
  });

  it('a pension above the spend leaves only the bridge', () => {
    expect(retirementPlan({ ...base, monthlyPension: 20000 }).portfolioAtPensionAge).toBe(0);
  });

  it('splits the shortfall across the months left (no return)', () => {
    const plan = retirementPlan({ ...base, retireAge: 64, age: 44, liquidAssets: 500_000 });
    // 20 years = 240 months, 4.0M missing
    expect(plan.shortfall).toBe(4_000_000);
    expect(plan.requiredMonthly).toBeCloseTo(4_000_000 / 240, 0);
    expect(plan.requiredYearly).toBeCloseTo(200_000, -1);
    expect(plan.progressPct).toBeCloseTo(11.1, 1);
  });

  it('needs less saving with a return, and nothing once the assets alone get there', () => {
    const flat = retirementPlan({ ...base, retireAge: 64, age: 44 });
    const grown = retirementPlan({ ...base, retireAge: 64, age: 44, realReturn: 0.04 });
    expect(grown.requiredMonthly).toBeLessThan(flat.requiredMonthly);
    expect(retirementPlan({ ...base, retireAge: 64, age: 44, liquidAssets: 9_000_000 }).requiredMonthly).toBe(0);
  });

  it('finds the earliest age for a given monthly saving', () => {
    const b = { ...base, age: 40, monthlyPension: 10000, liquidAssets: 1_000_000 };
    const low = earliestRetireAge(b, 5000);
    const high = earliestRetireAge(b, 20000);
    expect(high).not.toBeNull();
    expect(high!).toBeLessThanOrEqual(low ?? 64);
    expect(earliestRetireAge({ ...b, monthlySpend: 1_000_000 }, 0)).toBeNull();
  });
});

describe('retirementOverview', () => {
  it('has no plan until a member has a birth year', () => {
    const db = testDb();
    const o = retirementOverview(db, {}, '2026-10-04');
    expect(o.views.certain.plan).toBeNull();
    expect(o.member).toBeNull();
  });

  it('counts liquid assets and funds that unlock before retirement, not pension', () => {
    const db = testDb();
    db.prepare(`UPDATE members SET birth_year = 1986 WHERE id = 1`).run();
    const add = (name: string, type: string, liquidity: string | null, value: number, annuity: number | null = null) => {
      const id = Number(db.prepare(`INSERT INTO assets (name, type, liquidity_date, expected_annuity) VALUES (?, ?, ?, ?)`).run(name, type, liquidity, annuity).lastInsertRowid);
      db.prepare(`INSERT INTO asset_snapshots (asset_id, date, value, currency) VALUES (?, '2026-09-30', ?, 'ILS')`).run(id, value);
    };
    add('pension', 'pension', null, 800_000, 9000);
    add('study soon', 'keren_hishtalmut', '2029-09-30', 60_000);
    add('study late', 'keren_hishtalmut', '2045-01-01', 30_000);
    add('home', 'real_estate', null, 2_000_000);
    const o = retirementOverview(db, { retireAge: 55 }, '2026-10-04');
    expect(o.age).toBeCloseTo(40.75, 1);
    // the keren hishtalmut is spent on the bridge by default, even the one that unlocks after retirement
    expect(o.liquidAssets).toBe(90_000);
    expect(o.liquidItems.filter(i => i.early).map(i => i.name)).toEqual(['study late']);
    expect(o.laterItems).toEqual([]);
    expect(o.monthlyPension).toBe(9000);
    expect(o.views.certain.plan!.yearsToRetire).toBeCloseTo(14.25, 1);
  });

  it('keeps the keren hishtalmut for after the pension age when asked, and it lowers the portfolio needed then', () => {
    const db = testDb();
    db.prepare(`UPDATE members SET birth_year = 1986 WHERE id = 1`).run();
    const id = Number(db.prepare(`INSERT INTO assets (name, type, liquidity_date) VALUES ('study', 'keren_hishtalmut', '2029-09-30')`).run().lastInsertRowid);
    db.prepare(`INSERT INTO asset_snapshots (asset_id, date, value, currency) VALUES (?, '2026-09-30', 90000, 'ILS')`).run(id);
    const params = { retireAge: 55, realReturn: 0, monthlySpend: 15000, multiplier: 300 as const };
    const spent = retirementOverview(db, params, '2026-10-04');
    const kept = retirementOverview(db, { ...params, useKeren: false }, '2026-10-04');
    expect(kept.liquidAssets).toBe(0);
    expect(kept.inputs.heldAssets).toBe(90_000);
    expect(kept.heldItems.map(i => i.name)).toEqual(['study']);
    expect(kept.views.certain.plan!.portfolioAtPensionAge).toBe(spent.views.certain.plan!.portfolioAtPensionAge - 90_000);
  });
});

describe('expected inflows (RSU)', () => {
  it('taxes the grant value as income and the gain above it at the gain rate', () => {
    // 180k grant that is worth 240k: 180k × 50% + 60k × 25% = 105k tax
    expect(inflowNet(240_000, 180_000, 50, 25)).toBe(135_000);
    // below the grant value the whole amount is ordinary income
    expect(inflowNet(100_000, 180_000, 50, 25)).toBe(50_000);
    expect(inflowNet(100_000, null, 50, 25)).toBe(50_000);
  });

  it('counts an inflow only when it lands before the retirement date', () => {
    const b = { ...base, age: 40, retireAge: 50 };
    const lands = retirementPlan({ ...b, inflows: [{ months: 60, value: 300_000 }] });
    const after = retirementPlan({ ...b, inflows: [{ months: 130, value: 300_000 }] });
    expect(lands.inflowsValue).toBe(300_000);
    expect(lands.requiredMonthly).toBeLessThan(retirementPlan(b).requiredMonthly);
    expect(after.inflowsValue).toBe(0);
    expect(after.requiredMonthly).toBe(retirementPlan(b).requiredMonthly);
  });

  it('grows an inflow from its date', () => {
    const plan = retirementPlan({ ...base, age: 40, retireAge: 42, realReturn: 0.05, inflows: [{ months: 12, value: 100_000 }] });
    expect(plan.inflowsValue).toBeCloseTo(105_000, -1);
  });

  it('weights the overview views: certain ignores it, expected uses the probability, full uses all', () => {
    const db = testDb();
    db.prepare(`UPDATE members SET birth_year = 1986 WHERE id = 1`).run();
    db.prepare(`INSERT INTO expected_inflows (name, date, amount, grant_value, probability) VALUES ('RSU', '2029-01-01', 200000, 200000, 0.5)`).run();
    const o = retirementOverview(db, { retireAge: 55, realReturn: 0, monthlySaving: 5000 }, '2026-10-04');
    expect(o.inflows[0].netIls).toBe(100_000);
    expect(o.views.certain.plan!.inflowsValue).toBe(0);
    expect(o.views.expected.plan!.inflowsValue).toBe(50_000);
    expect(o.views.full.plan!.inflowsValue).toBe(100_000);
    expect(o.savingNow).toBe(5000);
  });
});
