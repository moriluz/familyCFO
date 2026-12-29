import type { DB } from '../db/connection.js';
import { round, today } from './common.js';
import { spendBaseline } from './cashflow.js';
import { savingsCapacity } from './planning.js';
import { netWorth } from './networth.js';
import { toIls } from './fx.js';

/**
 * Early-retirement plan by the "300 rule" (bizportal): the portfolio must be `monthly spend × 300` (a 4% yearly
 * withdrawal), or × 400 (3%) for the conservative case. Everything is in today's money (real returns).
 *
 * Retiring before the pension age splits the need in two:
 *  1. the bridge — years from retirement to the pension age, paid from liquid assets (drawn down, not kept);
 *  2. from the pension age — the pension covers part of the spend, and only the gap is funded by the portfolio (× multiplier).
 * The target at the retirement date is the bridge's present value plus the present value of the portfolio needed at the pension age.
 */
export interface RetirementInputs {
  age: number;
  retireAge: number;
  pensionAge: number;
  /** desired monthly spend in retirement */
  monthlySpend: number;
  /** 300 or 400 */
  multiplier: number;
  /** real yearly return on the portfolio, e.g. 0.04 */
  realReturn: number;
  /** monthly pension (and other income) from the pension age, without further deposits */
  monthlyPension: number;
  /** capital-gains tax allowance on the liquid portfolio: 1.15 or 1 */
  taxFactor: number;
  /** liquid assets that will be available at retirement */
  liquidAssets: number;
  /** funds kept for after the pension age (today's value): they grow to it and reduce the portfolio needed then */
  heldAssets?: number;
  /** money expected before retirement (after tax, times its probability): `months` from now */
  inflows?: { months: number; value: number }[];
}

export interface RetirementPlan {
  yearsToRetire: number;
  bridgeYears: number;
  /** spend × multiplier, ignoring the pension — the plain rule */
  classicTarget: number;
  /** portfolio needed at the pension age to cover what the pension doesn't */
  portfolioAtPensionAge: number;
  /** the part of that portfolio already covered by the held funds, grown to the pension age */
  heldAtPensionAge: number;
  /** the bridge's cost at retirement */
  bridgeNeed: number;
  /** total needed on the retirement date */
  target: number;
  /** liquid assets grown to the retirement date with no further saving */
  projectedAssets: number;
  shortfall: number;
  requiredMonthly: number;
  requiredYearly: number;
  progressPct: number;
  /** the inflows' value on the retirement date (included in projectedAssets) */
  inflowsValue: number;
}

const monthlyRate = (yearly: number) => Math.pow(1 + yearly, 1 / 12) - 1;

/** Present value of `monthly` paid for `months` months at the monthly rate `rm`. */
function annuityPv(monthly: number, months: number, rm: number): number {
  if (months <= 0) return 0;
  return rm === 0 ? monthly * months : monthly * (1 - Math.pow(1 + rm, -months)) / rm;
}

export function retirementPlan(i: RetirementInputs): RetirementPlan {
  const yearsToRetire = Math.max(0, i.retireAge - i.age);
  const bridgeYears = Math.max(0, i.pensionAge - i.retireAge);
  const rm = monthlyRate(i.realReturn);
  const months = Math.round(yearsToRetire * 12);

  const gap = Math.max(0, i.monthlySpend - i.monthlyPension);
  const bridgeMonths = Math.round(bridgeYears * 12);
  const monthsToPension = Math.round(Math.max(0, i.pensionAge - i.age) * 12);
  const heldAtPensionAge = (i.heldAssets ?? 0) * Math.pow(1 + rm, monthsToPension);
  const portfolioAtPensionAge = Math.max(0, gap * i.multiplier - heldAtPensionAge);
  const bridgeNeed = annuityPv(i.monthlySpend, bridgeMonths, rm);
  const target = (bridgeNeed + portfolioAtPensionAge / Math.pow(1 + rm, bridgeMonths)) * i.taxFactor;

  const growth = Math.pow(1 + rm, months);
  // an inflow helps only if it lands before the retirement date, and then grows like the rest
  const inflowsAtRetirement = (i.inflows ?? []).filter(f => f.months <= months)
    .reduce((s, f) => s + f.value * Math.pow(1 + rm, months - Math.max(0, f.months)), 0);
  const projectedAssets = i.liquidAssets * growth + inflowsAtRetirement;
  const shortfall = Math.max(0, target - projectedAssets);
  // monthly deposits at the end of each month: FV = c × ((1+rm)^n − 1) / rm
  const annuityFactor = months === 0 ? 0 : rm === 0 ? months : (growth - 1) / rm;
  const requiredMonthly = shortfall === 0 ? 0 : annuityFactor > 0 ? shortfall / annuityFactor : shortfall;

  return {
    yearsToRetire,
    bridgeYears,
    classicTarget: round(i.monthlySpend * i.multiplier * i.taxFactor),
    portfolioAtPensionAge: round(portfolioAtPensionAge),
    heldAtPensionAge: round(Math.min(heldAtPensionAge, gap * i.multiplier)),
    bridgeNeed: round(bridgeNeed),
    target: round(target),
    projectedAssets: round(projectedAssets),
    shortfall: round(shortfall),
    requiredMonthly: round(requiredMonthly),
    requiredYearly: round(requiredMonthly * 12),
    inflowsValue: round(inflowsAtRetirement),
    progressPct: target > 0 ? Math.min(100, round((i.liquidAssets / target) * 100)) : 100,
  };
}

/** The earliest whole age at which saving `monthly` a month reaches the target, or null before the pension age. */
export function earliestRetireAge(base: Omit<RetirementInputs, 'retireAge'>, monthly: number): number | null {
  const rm = monthlyRate(base.realReturn);
  for (let retireAge = Math.ceil(base.age); retireAge <= base.pensionAge; retireAge++) {
    const plan = retirementPlan({ ...base, retireAge });
    const months = Math.round(plan.yearsToRetire * 12);
    const saved = monthly * (months === 0 ? 0 : rm === 0 ? months : (Math.pow(1 + rm, months) - 1) / rm);
    if (plan.projectedAssets + saved >= plan.target) return retireAge;
  }
  return null;
}

export interface RetirementParams {
  memberId?: number;
  retireAge?: number;
  pensionAge?: number;
  monthlySpend?: number;
  multiplier?: number;
  realReturn?: number;
  taxFactor?: number;
  /** extra monthly income from the pension age (e.g. Bituach Leumi) besides the pension funds */
  otherIncome?: number;
  /** what you really put aside each month; default: the estimate from income and spending */
  monthlySaving?: number;
  /** the header's member filter: only that member's assets, spending and expected inflows, and they are the one retiring */
  scopeMemberId?: number;
  /** true (default): the keren hishtalmut pays for the early years, even before it unlocks; false: it is kept for after the pension age */
  useKeren?: boolean;
  /** what-if: money added to (or taken from) the liquid assets, e.g. a one-off purchase */
  extraLiquid?: number;
}

type Row = Record<string, any>;

export interface ExpectedInflow {
  id: number; name: string; date: string; amount: number; grantValue: number | null; currency: string; memberId: number | null;
  probability: number; ordinaryTaxPct: number; gainTaxPct: number; notes: string | null;
}

/** Net of tax, in ILS: the part up to the grant value is taxed as ordinary income, the rest as a gain. */
export function inflowNet(amountIls: number, grantIls: number | null, ordinaryTaxPct: number, gainTaxPct: number): number {
  const ordinary = Math.min(amountIls, grantIls ?? amountIls);
  const gain = Math.max(0, amountIls - ordinary);
  return amountIls - ordinary * ordinaryTaxPct / 100 - gain * gainTaxPct / 100;
}

const monthsBetween = (from: string, to: string) =>
  (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + (Number(to.slice(8, 10)) - Number(from.slice(8, 10))) / 30;

export type ViewKey = 'certain' | 'expected' | 'full';
const VIEWS: ViewKey[] = ['certain', 'expected', 'full'];

export function retirementOverview(db: DB, p: RetirementParams = {}, asOf = today()) {
  const members = db.prepare(`SELECT id, name, birth_year FROM members WHERE birth_year IS NOT NULL ORDER BY id`).all() as Row[];
  const scope = p.scopeMemberId;
  const member = scope != null ? members.find(m => m.id === scope) ?? null : members.find(m => m.id === p.memberId) ?? members[0] ?? null;
  const year = Number(asOf.slice(0, 4));
  const age = member ? year - member.birth_year + (Number(asOf.slice(5, 7)) - 1) / 12 : null;

  const filter = scope != null ? { memberId: scope } : {};
  const baseline = spendBaseline(db, filter, 6, asOf);
  const averageSpend = round(baseline.fixed + baseline.dynamic);
  const capacity = savingsCapacity(db, filter, asOf);

  const retireAt = p.retireAge ?? 55;
  const pensionAge = p.pensionAge ?? 64;
  const nw = netWorth(db, asOf, scope);
  const retireDate = age == null ? asOf : `${year + Math.ceil(Math.max(0, retireAt - age))}${asOf.slice(4)}`;

  // what can pay for the bridge: bank, savings, brokerage, and funds that are liquid by the retirement date
  // the keren hishtalmut is a choice: spend it on the bridge (even if still locked) or keep it for after the pension age
  const useKeren = p.useKeren ?? true;
  const notLiquid = (t: string) => t === 'pension' || t === 'real_estate';
  const isKeren = (it: { type: string }) => it.type === 'keren_hishtalmut';
  const heldItems = useKeren ? [] : nw.items.filter(it => it.group === 'asset' && isKeren(it));
  const liquidItems = nw.items.filter(it => (it.group === 'bank' || it.group === 'asset' || it.group === 'card_debt')
    && !notLiquid(it.type) && !(it.type === 'kupat_gemel' && !it.liquidityDate)
    && (isKeren(it) ? useKeren : !it.liquidityDate || it.liquidityDate <= retireDate));
  const laterItems = nw.items.filter(it => it.group === 'asset' && !notLiquid(it.type) && !isKeren(it) && it.liquidityDate && it.liquidityDate > retireDate);
  const liquidAssets = round(liquidItems.reduce((s, it) => s + it.valueIls, 0) + (p.extraLiquid ?? 0));
  const heldAssets = round(heldItems.reduce((s, it) => s + it.valueIls, 0));

  const pensionAssets = nw.items.filter(it => it.type === 'pension');
  const annuity = db.prepare(`SELECT COALESCE(SUM(expected_annuity), 0) FROM assets WHERE archived = 0 AND type = 'pension' AND (? IS NULL OR owner_member_id = ?)`)
    .pluck().get(scope ?? null, scope ?? null) as number;
  const monthlyPension = round(annuity + (p.otherIncome ?? 0));

  // expected inflows (RSU tranches, bonuses): net of tax in ILS, each with how likely it is
  const inflows = (db.prepare(`SELECT * FROM expected_inflows WHERE (? IS NULL OR member_id = ?) ORDER BY date, id`).all(scope ?? null, scope ?? null) as Row[]).map(r => {
    const grossIls = toIls(db, r.amount, r.currency, asOf);
    const grantIls = r.grant_value == null ? null : toIls(db, r.grant_value, r.currency, asOf);
    const net = inflowNet(grossIls, grantIls, r.ordinary_tax_pct, r.gain_tax_pct);
    return {
      id: r.id as number, name: r.name as string, date: r.date as string, amount: r.amount as number, grantValue: r.grant_value as number | null,
      currency: r.currency as string, memberId: r.member_id as number | null, probability: r.probability as number, ordinaryTaxPct: r.ordinary_tax_pct as number,
      gainTaxPct: r.gain_tax_pct as number, notes: r.notes as string | null,
      grossIls: round(grossIls), netIls: round(net), passed: r.date <= asOf, months: monthsBetween(asOf, r.date),
    };
  });
  const upcoming = inflows.filter(f => !f.passed);
  const inflowsFor = (view: ViewKey) => view === 'certain' ? [] : upcoming.map(f => ({ months: f.months, value: f.netIls * (view === 'full' ? 1 : f.probability) }));

  const spend = p.monthlySpend ?? averageSpend;
  const base: Omit<RetirementInputs, 'retireAge'> = {
    age: age ?? 0, pensionAge, monthlySpend: spend, multiplier: p.multiplier ?? 400,
    realReturn: p.realReturn ?? 0.04, taxFactor: p.taxFactor ?? 1, monthlyPension, liquidAssets, heldAssets,
  };
  const estimatedSaving = round(Math.max(0, capacity.monthlyCapacity));
  const savingNow = round(Math.max(0, p.monthlySaving ?? estimatedSaving));

  const views = Object.fromEntries(VIEWS.map(view => {
    const inputs = { ...base, inflows: inflowsFor(view) };
    const plan = age == null ? null : retirementPlan({ ...inputs, retireAge: retireAt });
    const earliestAge = age == null ? null : earliestRetireAge(inputs, savingNow);
    return [view, { plan, earliestAge }];
  })) as Record<ViewKey, { plan: RetirementPlan | null; earliestAge: number | null }>;

  const ages = age == null ? [] : Array.from({ length: Math.max(0, pensionAge - Math.ceil(age)) + 1 }, (_, k) => Math.ceil(age) + k);
  const scenarios = ages.map(a => ({
    retireAge: a,
    ...Object.fromEntries(VIEWS.map(view => {
      const plan = retirementPlan({ ...base, inflows: inflowsFor(view), retireAge: a });
      return [view, { target: plan.target, requiredMonthly: plan.requiredMonthly, requiredYearly: plan.requiredYearly }];
    })),
  })) as ({ retireAge: number } & Record<ViewKey, { target: number; requiredMonthly: number; requiredYearly: number }>)[];

  return {
    asOf,
    member: member ? { id: member.id as number, name: member.name as string, birthYear: member.birth_year as number } : null,
    members: members.map(m => ({ id: m.id as number, name: m.name as string, birthYear: m.birth_year as number })),
    age: age == null ? null : round(age),
    inputs: { ...base, retireAge: retireAt, averageSpend },
    liquidAssets,
    useKeren,
    liquidItems: liquidItems.map(it => ({ name: it.name, type: it.type, valueIls: it.valueIls, early: !!it.liquidityDate && it.liquidityDate > retireDate, liquidityDate: it.liquidityDate ?? null })),
    heldItems: heldItems.map(it => ({ name: it.name, valueIls: it.valueIls })),
    laterItems: laterItems.map(it => ({ name: it.name, valueIls: it.valueIls, liquidityDate: it.liquidityDate })),
    pensionValue: round(pensionAssets.reduce((s, it) => s + it.valueIls, 0)),
    monthlyPension,
    inflows,
    views,
    scenarios,
    savingNow,
    estimatedSaving,
  };
}
