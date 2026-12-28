import type { DB } from '../db/connection.js';
import { addDays, cycleFor, cycleStartDay, dayInMonth, merchantKey, round, spendOf, today, type Tx } from './common.js';
import { spendBaseline } from './cashflow.js';
import { savingsCapacity } from './planning.js';
import { bankBalances, forecastInput, projectForecast, scheduledDates, type AccountForecast, type ForecastEvent, type ForecastInput } from './forecast.js';
import type { ScheduledItem } from './scheduled.js';
import { matchPlanned } from './planned.js';
import { retirementOverview, type RetirementParams } from './retirement.js';

/**
 * A change to try on the forecast. Amounts are ILS; `from` is the first day it applies (default: tomorrow).
 * - scheduled: an existing scheduled item (salary, rent, loan...) gets a new monthly amount, or stops.
 * - recurring: a new monthly income (+) or expense (−).
 * - one_off: a single income (+) or expense (−) on a date.
 * - category: spend less (or more, with a negative cut) in a category's everyday (non-fixed) spending;
 *   categoryId null = all everyday spending. `pct` of its typical month, or a monthly `amount`.
 */
export type WhatIfChange = {
  id?: string; from?: string;
  /** an expense change also changes the spend in retirement (default: yes, unless it has an end date) */
  inRetirement?: boolean;
} & (
  | { type: 'scheduled'; scheduledId: number; amount?: number; stop?: boolean }
  | { type: 'recurring'; name: string; amount: number; dayOfMonth: number; accountId?: string; until?: string; intervalMonths?: number }
  | { type: 'one_off'; name: string; amount: number; date: string; accountId?: string }
  | { type: 'category'; categoryId: number | null; pct?: number; amount?: number }
);

export interface WhatIfImpact {
  id?: string;
  label: string;
  /** signed change of the monthly net (+ = more money left every month) once the change applies */
  monthly: number;
  /** signed one-time amount */
  oneOff: number;
  /** change of the monthly household spend (+ = spending more); income changes leave it alone */
  spend: number;
  note?: string;
}

type SlimForecast = Pick<AccountForecast, 'points' | 'lowest' | 'startBalance'> & { end: number; belowBuffer: string | null };

export interface WhatIfResult {
  asOf: string;
  horizonEnd: string;
  buffer: number;
  dailyRate: number;
  base: SlimForecast;
  scenario: SlimForecast;
  /** scenario events (no daily estimate); `changed` = not in the base forecast */
  events: (ForecastEvent & { changed: boolean })[];
  /** base events the scenario dropped (a stopped or changed item) */
  removed: ForecastEvent[];
  months: { month: string; base: number; scenario: number }[];
  impacts: WhatIfImpact[];
  monthlyDelta: number;
  oneOffTotal: number;
  capacity: { before: number; after: number };
  /** the earliest retirement age before and after (needs a birth year in Settings) */
  retirement: RetirementEffect | null;
  warnings: string[];
  /** for the editor: what can be changed and the typical amounts */
  scheduled: { id: number; name: string; kind: ScheduledItem['kind']; amount: number; dayOfMonth: number; intervalMonths: number; bankAccountId: string | null }[];
  categories: { categoryId: number | null; name: string; parentId: number | null; monthly: number }[];
  accounts: { id: string; name: string }[];
}

const CARD_CHARGE_DAY = 10;

/** Typical monthly everyday (non-fixed) spend per category over the last cycles; a parent includes its children. */
function categoryAverages(db: DB, memberId?: number) {
  const { history } = spendBaseline(db, { memberId }, 6);
  const n = Math.max(1, history.length);
  const sums = new Map<number | null, { name: string; parentId: number | null; total: number }>();
  for (const h of history) {
    for (const c of h.byCategory) {
      const add = (id: number | null, name: string, parentId: number | null) => {
        const e = sums.get(id) ?? { name, parentId, total: 0 };
        e.total += c.dynamic;
        sums.set(id, e);
      };
      add(c.categoryId, c.name, c.parentId);
      if (c.parentId != null) add(c.parentId, c.parentName ?? '', null);
    }
  }
  const total = history.reduce((s, h) => s + h.dynamic, 0) / n;
  return [
    { categoryId: null, name: 'כל ההוצאות המשתנות', parentId: null, monthly: round(total) },
    ...[...sums.entries()].filter(([id]) => id != null)
      .map(([categoryId, v]) => ({ categoryId, name: v.name, parentId: v.parentId, monthly: round(v.total / n) }))
      .filter(c => c.monthly > 0)
      .sort((a, b) => b.monthly - a.monthly),
  ];
}

/** Which bank account pays a category's everyday spend, and through which card (share of the last 90 days). */
function paymentRoutes(txs: Tx[], categoryId: number | null, asOf: string, accounts: Set<string>) {
  const recent = txs.filter(t => t.date >= addDays(asOf, -90) && t.date <= asOf && !t.fixed && spendOf(t) > 0
    && (categoryId == null || t.categoryId === categoryId || t.categoryParentId === categoryId));
  const routes = new Map<string, { bankId: string; cardId: string | null; spend: number }>();
  for (const t of recent) {
    const viaCard = t.accountKind === 'card' && !t.accountIsDebit;
    const bankId = t.accountKind === 'bank' ? t.accountId : t.billingBankAccountId;
    if (!bankId || !accounts.has(bankId)) continue;
    const key = `${bankId}|${viaCard ? t.accountId : ''}`;
    const r = routes.get(key) ?? { bankId, cardId: viaCard ? t.accountId : null, spend: 0 };
    r.spend += spendOf(t);
    routes.set(key, r);
  }
  const total = [...routes.values()].reduce((s, r) => s + r.spend, 0);
  return total > 0 ? [...routes.values()].map(r => ({ ...r, share: r.spend / total })) : [];
}

const monthsOf = (from: string, to: string) => {
  const out: string[] = [];
  for (let d = new Date(`${from.slice(0, 7)}-01T12:00:00Z`); d.toISOString().slice(0, 7) <= to.slice(0, 7); d.setUTCMonth(d.getUTCMonth() + 1)) {
    out.push(d.toISOString().slice(0, 7));
  }
  return out;
};

/** Apply the changes to a forecast input; returns the new input and each change's effect. */
export function applyChanges(input: ForecastInput, changes: WhatIfChange[], ctx: {
  categories: ReturnType<typeof categoryAverages>;
}): { input: ForecastInput; impacts: WhatIfImpact[]; warnings: string[] } {
  const { asOf, horizonEnd } = input;
  const tomorrow = addDays(asOf, 1);
  const accountIds = new Set(input.accounts.map(a => a.id));
  const defaultAccount = input.accounts[0]?.id;
  let scheduled = [...input.scheduled];
  const extraEvents: NonNullable<ForecastInput['extraEvents']> = [];
  const rateAdjust: NonNullable<ForecastInput['rateAdjust']> = [];
  const impacts: WhatIfImpact[] = [];
  const warnings: string[] = [];
  const accountOr = (id?: string) => (id && accountIds.has(id) ? id : defaultAccount);

  for (const c of changes) {
    const from = c.from && c.from > asOf ? c.from : tomorrow;
    const keeps = c.inRetirement ?? !(c.type === 'recurring' && c.until);
    const spendIf = (v: number) => (keeps ? round(v) : 0);
    if (c.type === 'scheduled') {
      const item = scheduled.find(s => s.id === c.scheduledId);
      if (!item) { warnings.push('פריט קבוע שנבחר לא נמצא'); continue; }
      const interval = item.interval_months ?? 1;
      const sign = Math.sign(item.amount) || -1;
      const newAmount = c.stop ? 0 : sign * Math.abs(c.amount ?? Math.abs(item.amount));
      const before = { ...item, end_date: [item.end_date ?? '9999-12-31', addDays(from, -1)].sort()[0] };
      // the copy keeps the original's pattern, so rows that already posted this month still cancel it
      const after: ScheduledItem = { ...item, id: -item.id, amount: newAmount, start_date: [item.start_date ?? from, from].sort().pop()!,
        match_pattern: item.match_pattern ?? merchantKey(item.name), amount_mode: 'fixed' };
      scheduled = scheduled.flatMap(s => (s.id !== item.id ? [s] : c.stop ? [before] : [before, after]));
      impacts.push({ id: c.id, label: c.stop ? `${item.name} — מפסיק` : `${item.name}: ${Math.abs(item.amount).toLocaleString('he-IL')} ← ${Math.abs(newAmount).toLocaleString('he-IL')}`,
        monthly: round((newAmount - item.amount) / interval), oneOff: 0, spend: item.amount < 0 ? spendIf(-(newAmount - item.amount) / interval) : 0,
        note: interval > 1 ? `כל ${interval} חודשים` : undefined });
    } else if (c.type === 'recurring') {
      const accountId = accountOr(c.accountId);
      if (!accountId || !c.amount) continue;
      const pseudo = { day_of_month: c.dayOfMonth || 1, start_date: from, end_date: c.until ?? null, interval_months: c.intervalMonths ?? 1 } as ScheduledItem;
      for (const date of scheduledDates(pseudo, asOf, horizonEnd)) extraEvents.push({ date, accountId, name: c.name || (c.amount > 0 ? 'הכנסה חדשה' : 'הוצאה חדשה'), amount: c.amount });
      impacts.push({ id: c.id, label: c.name || (c.amount > 0 ? 'הכנסה חדשה' : 'הוצאה חדשה'), monthly: round(c.amount / (c.intervalMonths || 1)), oneOff: 0,
        spend: c.amount < 0 ? spendIf(-c.amount / (c.intervalMonths || 1)) : 0, note: c.until ? `עד ${c.until}` : undefined });
    } else if (c.type === 'one_off') {
      const accountId = accountOr(c.accountId);
      if (!accountId || !c.amount) continue;
      const date = c.date > asOf ? c.date : tomorrow;
      extraEvents.push({ date, accountId, name: c.name || (c.amount > 0 ? 'הכנסה חד-פעמית' : 'הוצאה חד-פעמית'), amount: c.amount });
      impacts.push({ id: c.id, label: c.name || 'חד-פעמי', monthly: 0, oneOff: c.amount, spend: 0, note: date > horizonEnd ? 'אחרי סוף התחזית' : undefined });
    } else if (c.type === 'category') {
      const cat = ctx.categories.find(x => x.categoryId === c.categoryId);
      const typical = cat?.monthly ?? 0;
      const cut = round(c.amount ?? (typical * (c.pct ?? 0)) / 100);
      if (!cut) continue;
      const routes = paymentRoutes(input.txs, c.categoryId, asOf, accountIds);
      if (!routes.length && defaultAccount) routes.push({ bankId: defaultAccount, cardId: null, spend: 0, share: 1 });
      const fromMonth = from.slice(0, 7);
      const [y, m] = fromMonth.split('-').map(Number);
      const daysInFromMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
      const firstMonthShare = (daysInFromMonth - Number(from.slice(8, 10)) + 1) / daysInFromMonth;
      const name = `קיצוץ: ${cat?.name ?? 'קטגוריה'}`;
      for (const r of routes) {
        if (!r.cardId) {
          // paid from the bank directly (Bit, cash, debit card): less everyday spend from `from` on
          rateAdjust.push({ accountId: r.bankId, from, perDay: -(cut * r.share) / 30 });
          continue;
        }
        // card purchases: the saving shows up on the next statements
        const day = input.cardCharges.find(x => x.cardAccountId === r.cardId)?.typicalChargeDay
          ?? input.scheduled.find(s => s.kind === 'card_charge' && s.card_account_id === r.cardId)?.day_of_month ?? CARD_CHARGE_DAY;
        for (const month of monthsOf(fromMonth, horizonEnd)) {
          const [yy, mm] = month.split('-').map(Number);
          const date = dayInMonth(yy, mm, day); // month0 = mm: the month after the purchases
          const share = month === fromMonth ? firstMonthShare : 1;
          extraEvents.push({ date, accountId: r.bankId, name, amount: round(cut * r.share * share), estimated: true });
        }
      }
      impacts.push({ id: c.id, label: name, monthly: cut, oneOff: 0, spend: spendIf(-cut),
        note: typical ? `${Math.round((cut / typical) * 100)}% מחודש רגיל (₪${Math.round(typical).toLocaleString('he-IL')})` : 'אין היסטוריה בקטגוריה' });
    }
  }
  return { input: { ...input, scheduled, extraEvents: [...(input.extraEvents ?? []), ...extraEvents], rateAdjust: [...(input.rateAdjust ?? []), ...rateAdjust] }, impacts, warnings };
}

const eventKey = (e: ForecastEvent) => `${e.date}|${e.accountId}|${e.name}|${e.amount}`;

function slim(total: AccountForecast, buffer: number): SlimForecast {
  return {
    points: total.points, lowest: total.lowest, startBalance: total.startBalance,
    end: total.points[total.points.length - 1]?.expected ?? total.startBalance,
    belowBuffer: total.points.find(p => p.expected < buffer)?.date ?? null,
  };
}

export interface WhatIfOptions {
  memberId?: number;
  months?: number;
  asOf?: string;
  /** the early-retirement settings (as on /retirement); the scenario's saving and spend replace the averages */
  retirement?: RetirementParams;
}

export interface RetirementEffect {
  member: string;
  retireAge: number;
  before: RetirementSnapshot;
  after: RetirementSnapshot;
}
interface RetirementSnapshot { earliestAge: number | null; requiredMonthly: number; target: number; saving: number; spend: number }

const snapshot = (o: ReturnType<typeof retirementOverview>): RetirementSnapshot => ({
  earliestAge: o.views.expected.earliestAge,
  requiredMonthly: o.views.expected.plan?.requiredMonthly ?? 0,
  target: o.views.expected.plan?.target ?? 0,
  saving: o.savingNow,
  spend: o.inputs.monthlySpend,
});

/** What every scenario shares: the forecast as it is, the averages, the savings capacity and the retirement plan. */
function prepare(db: DB, opts: WhatIfOptions) {
  const months = Math.min(24, Math.max(1, opts.months ?? 6));
  const { input } = forecastInput(db, { memberId: opts.memberId, horizonDays: months * 30, asOf: opts.asOf });
  const categories = categoryAverages(db, opts.memberId);
  const base = projectForecast(input);
  const capacity = savingsCapacity(db, { memberId: opts.memberId }, input.asOf).monthlyCapacity;
  const retirementParams: RetirementParams = { ...opts.retirement, scopeMemberId: opts.memberId };
  const retirement = retirementOverview(db, retirementParams, input.asOf);
  return { db, input, categories, base, capacity, retirementParams, retirement };
}

/** One scenario against the shared base. */
function run(prep: ReturnType<typeof prepare>, changes: WhatIfChange[]) {
  const { db, input, base, capacity, retirement } = prep;
  const applied = applyChanges(input, changes, { categories: prep.categories });
  const scenario = applied.impacts.length ? projectForecast(applied.input) : base;
  const monthlyDelta = round(applied.impacts.reduce((s, i) => s + i.monthly, 0));
  const spendDelta = round(applied.impacts.reduce((s, i) => s + i.spend, 0));
  const oneOffTotal = round(applied.impacts.reduce((s, i) => s + i.oneOff, 0));

  let retirementEffect: RetirementEffect | null = null;
  if (retirement.member && retirement.age != null) {
    const before = snapshot(retirement);
    const after = applied.impacts.length
      ? snapshot(retirementOverview(db, { ...prep.retirementParams, monthlySaving: Math.max(0, before.saving + monthlyDelta),
        monthlySpend: Math.max(0, before.spend + spendDelta), extraLiquid: oneOffTotal }, input.asOf))
      : before;
    retirementEffect = { member: retirement.member.name, retireAge: retirement.inputs.retireAge, before, after };
  }
  return { applied, scenario, monthlyDelta, spendDelta, oneOffTotal, capacity: { before: capacity, after: round(capacity + monthlyDelta) }, retirement: retirementEffect };
}

const monthEnd = (points: { date: string; expected: number }[], month: string) =>
  [...points].reverse().find(p => p.date.slice(0, 7) === month)?.expected ?? 0;

/** The forecast with and without the changes, and what they do to every month. */
export function whatIf(db: DB, changes: WhatIfChange[], opts: WhatIfOptions = {}): WhatIfResult {
  const prep = prepare(db, opts);
  const { input, base } = prep;
  const r = run(prep, changes);
  const { scenario } = r;
  const baseKeys = new Set(base.events.map(eventKey));
  const scenarioKeys = new Set(scenario.events.map(eventKey));
  return {
    asOf: input.asOf,
    horizonEnd: input.horizonEnd,
    buffer: input.buffer,
    dailyRate: base.total.dailyRate,
    base: slim(base.total, input.buffer),
    scenario: slim(scenario.total, input.buffer),
    events: scenario.events.filter(e => e.source !== 'dynamic').map(e => ({ ...e, changed: !baseKeys.has(eventKey(e)) })),
    removed: base.events.filter(e => e.source !== 'dynamic' && !scenarioKeys.has(eventKey(e))),
    months: monthsOf(input.asOf, input.horizonEnd).map(month => ({ month, base: monthEnd(base.total.points, month), scenario: monthEnd(scenario.total.points, month) })),
    impacts: r.applied.impacts,
    monthlyDelta: r.monthlyDelta,
    oneOffTotal: r.oneOffTotal,
    capacity: r.capacity,
    retirement: r.retirement,
    warnings: [...r.applied.warnings, ...scenario.warnings.filter(w => !base.warnings.includes(w))],
    scheduled: input.scheduled.filter(s => s.kind !== 'card_charge' && s.bank_account_id)
      .map(s => ({ id: s.id, name: s.name, kind: s.kind, amount: s.amount, dayOfMonth: s.day_of_month, intervalMonths: s.interval_months ?? 1, bankAccountId: s.bank_account_id })),
    categories: prep.categories,
    accounts: input.accounts.map(a => ({ id: a.id, name: a.display_name ?? a.id })),
  };
}

export interface ScenarioComparison {
  asOf: string;
  horizonEnd: string;
  buffer: number;
  base: SlimForecast & { retirement: RetirementSnapshot | null; capacity: number };
  scenarios: (SlimForecast & { key: string; name: string; monthlyDelta: number; oneOffTotal: number; capacity: number; retirement: RetirementSnapshot | null })[];
  months: { month: string; base: number; [key: string]: number | string }[];
}

/** Several scenarios side by side against the same forecast. */
export function compareScenarios(db: DB, scenarios: { key: string; name: string; changes: WhatIfChange[] }[], opts: WhatIfOptions = {}): ScenarioComparison {
  const prep = prepare(db, opts);
  const { input, base } = prep;
  const runs = scenarios.map(s => ({ s, r: run(prep, s.changes) }));
  return {
    asOf: input.asOf,
    horizonEnd: input.horizonEnd,
    buffer: input.buffer,
    base: { ...slim(base.total, input.buffer), capacity: prep.capacity, retirement: prep.retirement.member && prep.retirement.age != null ? snapshot(prep.retirement) : null },
    scenarios: runs.map(({ s, r }) => ({
      ...slim(r.scenario.total, input.buffer), key: s.key, name: s.name, monthlyDelta: r.monthlyDelta, oneOffTotal: r.oneOffTotal,
      capacity: r.capacity.after, retirement: r.retirement?.after ?? null,
    })),
    months: monthsOf(input.asOf, input.horizonEnd).map(month => ({
      month, base: monthEnd(base.total.points, month),
      ...Object.fromEntries(runs.map(({ s, r }) => [s.key, monthEnd(r.scenario.total.points, month)])),
    })),
  };
}

/**
 * Make a change real: a scheduled item gets its new amount (from a later date: the item ends the day
 * before and a new one starts), a new monthly item or a one-off income becomes a scheduled item, a
 * one-off expense becomes a planned expense, and a category cut becomes that category's budget.
 */
export function applyChangeToData(db: DB, c: WhatIfChange, opts: { asOf?: string; memberId?: number } = {}): { message: string } {
  const asOf = opts.asOf ?? today();
  const tomorrow = addDays(asOf, 1);
  const from = c.from && c.from > asOf ? c.from : tomorrow;
  const firstAccount = () => bankBalances(db).find(a => opts.memberId == null || a.owner_member_id === opts.memberId)?.id;
  // scheduled_items are unique by (kind, name, account): add the start month, then a number, to a taken name
  const freeName = (kind: string, name: string, accountId: string, suffix: string) => {
    const taken = (n: string) => db.prepare(`SELECT 1 FROM scheduled_items WHERE kind = ? AND name = ? AND bank_account_id IS ?`).get(kind, n, accountId) != null;
    if (!taken(name)) return name;
    let candidate = `${name} (${suffix})`;
    for (let i = 2; taken(candidate); i++) candidate = `${name} (${suffix} ${i})`;
    return candidate;
  };
  const insertScheduled = db.prepare(`INSERT INTO scheduled_items (name, kind, amount, amount_mode, day_of_month, interval_months,
    bank_account_id, member_id, category_id, match_pattern, liability_id, start_date, end_date, status)
    VALUES (@name, @kind, @amount, 'fixed', @day, @interval, @account, @member, @category, @pattern, @liability, @start, @end, 'confirmed')`);

  if (c.type === 'scheduled') {
    const item = db.prepare(`SELECT * FROM scheduled_items WHERE id = ?`).get(c.scheduledId) as ScheduledItem | undefined;
    if (!item) throw Object.assign(new Error('הפריט הקבוע לא נמצא'), { statusCode: 404 });
    const dayBefore = addDays(from, -1);
    if (c.stop) {
      db.prepare(`UPDATE scheduled_items SET end_date = ?, status = 'confirmed' WHERE id = ?`).run(dayBefore, item.id);
      return { message: `"${item.name}" מסתיים ב-${dayBefore}` };
    }
    const amount = (Math.sign(item.amount) || -1) * Math.abs(c.amount ?? Math.abs(item.amount));
    if (from <= tomorrow || (item.start_date && from <= item.start_date)) {
      db.prepare(`UPDATE scheduled_items SET amount = ?, amount_mode = 'fixed', status = 'confirmed' WHERE id = ?`).run(amount, item.id);
      return { message: `הסכום של "${item.name}" עודכן ל-₪${Math.abs(amount).toLocaleString('he-IL')}` };
    }
    db.transaction(() => {
      db.prepare(`UPDATE scheduled_items SET end_date = ?, status = 'confirmed' WHERE id = ?`).run(dayBefore, item.id);
      insertScheduled.run({ name: freeName(item.kind, item.name, item.bank_account_id ?? '', `מ-${from.slice(0, 7)}`), kind: item.kind, amount,
        day: item.day_of_month, interval: item.interval_months ?? 1, account: item.bank_account_id, member: item.member_id, category: item.category_id,
        pattern: item.match_pattern ?? merchantKey(item.name), liability: item.liability_id, start: from, end: item.end_date });
    })();
    return { message: `"${item.name}" עובר ל-₪${Math.abs(amount).toLocaleString('he-IL')} מ-${from}` };
  }
  if (c.type === 'recurring' || (c.type === 'one_off' && c.amount > 0)) {
    const account = c.accountId ?? firstAccount();
    if (!account || !c.amount) throw Object.assign(new Error('חסר חשבון או סכום'), { statusCode: 400 });
    const kind = c.amount > 0 ? 'income' : 'fixed_expense';
    const once = c.type === 'one_off';
    const date = once ? (c.date > asOf ? c.date : tomorrow) : from;
    const name = c.name.trim() || (c.amount > 0 ? 'הכנסה' : 'הוצאה');
    insertScheduled.run({ name: freeName(kind, name, account, date.slice(0, 7)), kind, amount: c.amount,
      day: once ? Number(date.slice(8, 10)) : Math.min(31, Math.max(1, c.dayOfMonth || 1)), interval: once ? 1 : c.intervalMonths ?? 1,
      account, member: opts.memberId ?? null, category: null, pattern: null, liability: null, start: date, end: once ? date : c.until ?? null });
    return { message: once ? `"${name}" נוספה לתחזית ב-${date}` : `"${name}" נוסף להכנסות ולהוצאות הקבועות` };
  }
  if (c.type === 'one_off') {
    const account = c.accountId ?? firstAccount();
    if (!account || !c.amount) throw Object.assign(new Error('חסר חשבון או סכום'), { statusCode: 400 });
    const date = c.date > asOf ? c.date : tomorrow;
    const name = c.name.trim() || 'הוצאה צפויה';
    db.prepare(`INSERT INTO planned_items (description, amount, date, account_id, installments, member_id, tag_ids)
      VALUES (?, ?, ?, ?, 1, ?, '[]')`).run(name, Math.abs(c.amount), date, account, opts.memberId ?? null);
    matchPlanned(db);
    return { message: `"${name}" נוספה להוצאות הצפויות ב-${date}` };
  }
  if (c.categoryId == null) throw Object.assign(new Error('אפשר לקבוע תקציב רק לקטגוריה מסוימת'), { statusCode: 400 });
  const typical = categoryAverages(db, opts.memberId).find(x => x.categoryId === c.categoryId)?.monthly ?? 0;
  const cut = c.amount ?? (typical * (c.pct ?? 0)) / 100;
  const budget = Math.max(0, Math.round(typical - cut));
  const effectiveFrom = cycleFor(from, cycleStartDay(db)).key;
  const memberId = opts.memberId ?? null;
  db.transaction(() => {
    db.prepare(`DELETE FROM budgets WHERE category_id = ? AND member_id IS ? AND effective_from = ?`).run(c.categoryId, memberId, effectiveFrom);
    db.prepare(`INSERT INTO budgets (category_id, member_id, monthly_amount, effective_from) VALUES (?, ?, ?, ?)`).run(c.categoryId, memberId, budget, effectiveFrom);
  })();
  return { message: `נקבע תקציב של ₪${budget.toLocaleString('he-IL')} בחודש מ-${effectiveFrom}` };
}
