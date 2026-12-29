import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CalendarPlus, Check, FilePlus2, FlaskConical, Gauge as GaugeIcon, GitCompareArrows, HandCoins, Landmark, Lightbulb, PiggyBank, Plus, Repeat,
  Save, Scissors, Sunset, Trash2, TrendingDown, Wallet,
} from 'lucide-react';
import { api, type RetirementSnapshot, type SavedScenario, type ScenarioComparison, type WhatIfChange, type WhatIfResult } from '../api';
import { useFilters } from '../state';
import { day, money, monthName, SCHEDULED_KIND_LABELS } from '../format';
import { Empty, ErrorBox, Field, Loading, Money, PageHeader, SectionTitle, Segmented, Stat } from '../components/ui';
import { CompareChart, ScenarioChart } from '../components/charts';
import { DayDetails } from '../components/DayDetails';
import { CHART_COLORS } from '@/lib/visuals';
import { cn } from '@/lib/utils';

/** The scenario being edited. The draft is kept in the browser; "שמור" stores it (by name) in the database. */
interface Scenario { months: 3 | 6 | 12; changes: WhatIfChange[]; savedId?: number; name: string }
const STORAGE_KEY = 'whatif-scenario';
const DEFAULTS: Scenario = { months: 6, changes: [], name: '' };

function loadScenario(): Scenario {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') }; } catch { return DEFAULTS; }
}

/** The settings chosen on the retirement page (kept in the browser there), in the API's terms. */
function retirementSettings(): Record<string, number | boolean | undefined> {
  try {
    const r = JSON.parse(localStorage.getItem('retirement-scenario') ?? '{}');
    const n = (v: unknown) => (v === '' || v == null || !Number.isFinite(Number(v)) ? undefined : Number(v));
    return {
      memberId: n(r.memberId), retireAge: n(r.retireAge), pensionAge: n(r.pensionAge), multiplier: n(r.multiplier),
      realReturn: n(r.realReturn) != null ? n(r.realReturn)! / 100 : undefined, taxFactor: r.tax ? 1.15 : undefined, useKeren: r.keren !== false,
      monthlySpend: n(r.spend), otherIncome: n(r.otherIncome), monthlySaving: n(r.saving),
    };
  } catch { return {}; }
}

const newId = () => Math.random().toString(36).slice(2, 9);
const sameChanges = (a: WhatIfChange[], b: WhatIfChange[]) => JSON.stringify(a) === JSON.stringify(b);

/** The value after `ms` without changes — so typing an amount doesn't recompute on every key. */
function useDebounced<T>(value: T, ms = 350): T {
  const [v, setV] = useState(value);
  useEffect(() => { const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value, ms]);
  return v;
}

const TYPE_LABELS: Record<WhatIfChange['type'], string> = {
  scheduled: 'שינוי בהכנסה / הוצאה קבועה', recurring: 'הכנסה או הוצאה חודשית חדשה', one_off: 'אירוע חד-פעמי', category: 'קיצוץ בהוצאות משתנות',
};
const TYPE_ICONS = { scheduled: Repeat, recurring: CalendarPlus, one_off: HandCoins, category: Scissors } as const;
const ageText = (a: number | null) => (a == null ? 'לא לפני הפנסיה' : `גיל ${a}`);

export default function WhatIf() {
  const qc = useQueryClient();
  const [scenario, setScenario] = useState<Scenario>(loadScenario);
  const [view, setView] = useState<'edit' | 'compare'>('edit');
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; bad?: boolean } | null>(null);
  const [retirement] = useState(retirementSettings);
  useEffect(() => { if (!notice) return; const t = setTimeout(() => setNotice(null), 6000); return () => clearTimeout(t); }, [notice]);

  const save = (next: Scenario) => {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch { /* private mode */ }
    return next;
  };
  const set = (patch: Partial<Scenario>) => setScenario(prev => save({ ...prev, ...patch }));
  const update = (id: string, patch: Partial<WhatIfChange>) =>
    setScenario(prev => save({ ...prev, changes: prev.changes.map(c => (c.id === id ? { ...c, ...patch } as WhatIfChange : c)) }));
  const remove = (id: string) => setScenario(prev => save({ ...prev, changes: prev.changes.filter(c => c.id !== id) }));
  const add = (c: WhatIfChange) => setScenario(prev => save({ ...prev, changes: [...prev.changes, c] }));

  const { filters } = useFilters();
  const member = filters.memberId ?? null;
  const body = useDebounced({ months: scenario.months, member, retirement, changes: scenario.changes.filter(c => c.enabled !== false) });
  const { data, isLoading, error, isFetching } = useQuery({
    queryKey: ['whatif', body], queryFn: () => api.post<WhatIfResult>('/whatif', body), placeholderData: prev => prev,
  });
  const { data: saved = [] } = useQuery({ queryKey: ['whatif-scenarios'], queryFn: () => api.get<SavedScenario[]>('/whatif/scenarios') });

  const fail = (e: unknown) => setNotice({ text: e instanceof Error ? e.message : String(e), bad: true });
  const store = useMutation({
    mutationFn: (s: Scenario) => {
      const payload = { name: s.name.trim(), months: s.months, changes: s.changes };
      return s.savedId ? api.put<SavedScenario>(`/whatif/scenarios/${s.savedId}`, payload) : api.post<SavedScenario>('/whatif/scenarios', payload);
    },
    onSuccess: row => { set({ savedId: row.id, name: row.name }); qc.invalidateQueries({ queryKey: ['whatif-scenarios'] }); setNotice({ text: `התרחיש "${row.name}" נשמר` }); },
    onError: fail,
  });
  const drop = useMutation({
    mutationFn: (id: number) => api.del(`/whatif/scenarios/${id}`),
    onSuccess: () => { set({ savedId: undefined }); qc.invalidateQueries({ queryKey: ['whatif-scenarios'] }); },
    onError: fail,
  });
  const apply = useMutation({
    mutationFn: (c: WhatIfChange) => api.post<{ message: string }>('/whatif/apply', { change: c, member }),
    onSuccess: (r, c) => {
      remove(c.id);
      setNotice({ text: `${r.message}. השינוי הוסר מהתרחיש כי הוא כבר חלק מהתחזית.` });
      for (const k of ['whatif', 'summary', 'forecast', 'scheduled', 'budgets', 'planned', 'month-plan', 'planning', 'income']) qc.invalidateQueries({ queryKey: [k] });
    },
    onError: fail,
  });

  if (isLoading) return <Loading />;
  if (error || !data) return <ErrorBox error={error} />;

  const current = saved.find(s => s.id === scenario.savedId);
  const dirty = !current || current.name !== scenario.name.trim() || current.months !== scenario.months || !sameChanges(current.changes, scenario.changes);
  const impactOf = (id: string) => data.impacts.find(i => i.id === id);
  const endDiff = data.scenario.end - data.base.end;
  const hasChanges = body.changes.length > 0;
  const nextMonth = (() => { const d = new Date(`${data.asOf.slice(0, 7)}-01T12:00:00Z`); d.setUTCMonth(d.getUTCMonth() + 1); return d.toISOString().slice(0, 10); })();

  // ready-made ideas from the household's own items
  const rent = data.scheduled.find(s => s.amount < 0 && /שכר דירה|שכירות|דירה/.test(s.name));
  const salary = data.scheduled.filter(s => s.kind === 'income').sort((a, b) => b.amount - a.amount)[0];
  const mortgage = data.scheduled.find(s => s.kind === 'mortgage' || s.kind === 'loan');
  const ideas: { label: string; change: WhatIfChange }[] = [
    ...(rent ? [{ label: `${rent.name} +5%`, change: { id: '', type: 'scheduled', scheduledId: rent.id, amount: Math.round(Math.abs(rent.amount) * 1.05), from: nextMonth } as WhatIfChange }] : []),
    ...(salary ? [{ label: `${salary.name} +10%`, change: { id: '', type: 'scheduled', scheduledId: salary.id, amount: Math.round(salary.amount * 1.1), from: nextMonth } as WhatIfChange }] : []),
    ...(mortgage ? [{ label: `${mortgage.name} מסתיים`, change: { id: '', type: 'scheduled', scheduledId: mortgage.id, stop: true, from: nextMonth } as WhatIfChange }] : []),
    { label: 'הכנסה נוספת ₪2,000 בחודש', change: { id: '', type: 'recurring', name: 'הכנסה נוספת', amount: 2000, dayOfMonth: 10, from: nextMonth } },
    { label: 'קיצוץ 10% בהוצאות המשתנות', change: { id: '', type: 'category', categoryId: null, pct: 10 } },
    { label: 'הוצאה גדולה ₪20,000', change: { id: '', type: 'one_off', name: 'הוצאה גדולה', amount: -20000, date: nextMonth } },
  ];

  const blank = (type: WhatIfChange['type']): WhatIfChange => {
    const id = newId();
    if (type === 'scheduled') return { id, type, scheduledId: data.scheduled[0]?.id ?? 0, from: nextMonth };
    if (type === 'recurring') return { id, type, name: '', amount: -1000, dayOfMonth: 10, from: nextMonth };
    if (type === 'one_off') return { id, type, name: '', amount: -5000, date: nextMonth };
    return { id, type, categoryId: data.categories[1]?.categoryId ?? null, pct: 10 };
  };

  return (
    <>
      <PageHeader title="מה אם" icon={FlaskConical}
        subtitle="נסו שינויים — שכר דירה, משכורת, הכנסה נוספת, קיצוץ בהוצאה — וראו איך משתנים התחזית, החיסכון והפרישה. שום דבר לא משתנה בנתונים עד שלוחצים ״החל״."
        actions={<Segmented value={view} onChange={setView}
          options={[{ value: 'edit' as const, label: <><FlaskConical className="h-3.5 w-3.5" />תרחיש</> }, { value: 'compare' as const, label: <><GitCompareArrows className="h-3.5 w-3.5" />השוואה</> }]} />} />

      {/* the scenario: pick a saved one, name it, save */}
      <div className="card mb-4 flex flex-wrap items-end gap-2.5">
        <Field label="תרחיש">
          <select className="input min-w-44" value={scenario.savedId ?? ''}
            onChange={e => {
              const s = saved.find(x => x.id === Number(e.target.value));
              setSelectedDate(null);
              setScenario(prev => save(s ? { months: ([3, 6, 12].includes(s.months) ? s.months : 6) as Scenario['months'], changes: s.changes, savedId: s.id, name: s.name } : { ...DEFAULTS, months: prev.months }));
            }}>
            <option value="">טיוטה (לא שמור)</option>
            {saved.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </Field>
        <Field label="שם">
          <input className="input min-w-44" value={scenario.name} placeholder="למשל: עוברים דירה" onChange={e => set({ name: e.target.value })} />
        </Field>
        <button className="btn btn-primary" disabled={!scenario.name.trim() || !dirty || store.isPending} onClick={() => store.mutate(scenario)}>
          <Save className="h-4 w-4" />{scenario.savedId ? 'שמור שינויים' : 'שמור תרחיש'}
        </button>
        {scenario.savedId != null && (
          <button className="btn" disabled={!scenario.name.trim() || store.isPending}
            onClick={() => store.mutate({ ...scenario, savedId: undefined, name: scenario.name.trim() === current?.name ? `${scenario.name.trim()} (עותק)` : scenario.name })}>
            <FilePlus2 className="h-4 w-4" />שמור כחדש
          </button>
        )}
        <button className="btn" onClick={() => { setSelectedDate(null); setScenario(prev => save({ ...DEFAULTS, months: prev.months })); }}>
          <Plus className="h-4 w-4" />חדש
        </button>
        {scenario.savedId != null && (
          <button className="btn-ghost btn-icon text-negative" aria-label="מחק תרחיש" title="מחק תרחיש"
            onClick={() => window.confirm(`למחוק את התרחיש "${current?.name ?? scenario.name}"?`) && drop.mutate(scenario.savedId!)}>
            <Trash2 className="h-4 w-4" />
          </button>
        )}
        {scenario.savedId != null && !dirty && <span className="flex items-center gap-1 pb-2 text-xs text-fg-subtle"><Check className="h-3.5 w-3.5" />שמור</span>}
      </div>

      {notice && (
        <div className={cn('mb-4 rounded-xl border px-3 py-2 text-sm', notice.bad ? 'border-negative/30 bg-negative/10 text-negative' : 'border-positive/30 bg-positive/10 text-positive')}>
          {notice.text}
        </div>
      )}

      {view === 'compare' ? (
        <CompareView saved={saved} draft={scenario} months={scenario.months} member={member} retirement={retirement} onMonths={months => set({ months })} />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 max-[22.5rem]:grid-cols-1 md:gap-4 lg:grid-cols-4">
            <Stat index={0} icon={Wallet} label={`יתרה צפויה ב-${day(data.horizonEnd)}`} value={data.scenario.end}
              tone={data.scenario.end < data.buffer ? 'bad' : undefined}
              hint={hasChanges ? <>בלי השינויים: <Money value={data.base.end} /> · <Money value={endDiff} colored /></> : 'התחזית הנוכחית'} />
            <Stat index={1} icon={TrendingDown} color="var(--chart-3)" label="הנקודה הנמוכה" value={data.scenario.lowest.amount}
              tone={data.scenario.lowest.amount < data.buffer ? 'bad' : 'good'}
              hint={<>ב-{day(data.scenario.lowest.date)}{hasChanges && <> · היום: <Money value={data.base.lowest.amount} /></>}</>} />
            <Stat index={2} icon={GaugeIcon} color="var(--chart-6)" label="השפעה על כל חודש" value={data.monthlyDelta}
              tone={data.monthlyDelta > 0 ? 'good' : data.monthlyDelta < 0 ? 'bad' : undefined}
              hint={<>בשנה: <Money value={data.monthlyDelta * 12} />{data.oneOffTotal !== 0 && <> · חד-פעמי: <Money value={data.oneOffTotal} /></>}</>} />
            <Stat index={3} icon={PiggyBank} color="var(--chart-5)" label="אפשר לחסוך בחודש" value={data.capacity.after}
              tone={data.capacity.after < 0 ? 'bad' : undefined}
              hint={hasChanges ? <>היום: <Money value={data.capacity.before} /></> : 'הכנסה צפויה פחות הוצאות רגילות'} />
          </div>

          <RetirementCard effect={data.retirement} hasChanges={hasChanges} />

          <div className="mt-4 grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)]">
            <div className="card min-w-0">
              <SectionTitle icon={FlaskConical}>השינויים בתרחיש</SectionTitle>
              {scenario.changes.length === 0 && (
                <div className="mb-3 rounded-xl border border-dashed p-3 text-sm text-fg-muted">
                  <div className="mb-2 flex items-center gap-1.5 font-medium text-fg"><Lightbulb className="h-4 w-4 text-primary" />רעיונות להתחלה</div>
                  <div className="flex flex-wrap gap-2">
                    {ideas.map(i => <button key={i.label} className="chip border px-2.5 hover:bg-accent" onClick={() => add({ ...i.change, id: newId() })}>{i.label}</button>)}
                  </div>
                </div>
              )}
              <div className="space-y-3">
                {scenario.changes.map(c => (
                  <ChangeEditor key={c.id} change={c} data={data} impact={impactOf(c.id)} applying={apply.isPending && apply.variables?.id === c.id}
                    onChange={patch => update(c.id, patch)} onRemove={() => remove(c.id)} onApply={() => apply.mutate(c)} />
                ))}
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                {(Object.keys(TYPE_LABELS) as WhatIfChange['type'][]).filter(t => t !== 'scheduled' || data.scheduled.length > 0).map(t => {
                  const Icon = TYPE_ICONS[t];
                  return <button key={t} className="btn btn-sm" onClick={() => add(blank(t))}><Plus className="h-3.5 w-3.5" /><Icon className="h-3.5 w-3.5" />{TYPE_LABELS[t]}</button>;
                })}
              </div>
              {data.warnings.length > 0 && (
                <ul className="mt-3 space-y-1 text-sm text-negative">{data.warnings.map(w => <li key={w}>• {w}</li>)}</ul>
              )}
            </div>

            <div className="card min-w-0">
              <SectionTitle icon={Landmark} action={<HorizonPicker value={scenario.months} onChange={months => set({ months })} />}>
                תחזית היתרה {isFetching && <span className="ms-2 text-xs font-normal text-fg-subtle">מחשב…</span>}
              </SectionTitle>
              <ScenarioChart base={data.base.points} scenario={data.scenario.points} buffer={data.buffer} events={data.events}
                selectedDate={selectedDate} onSelectDate={setSelectedDate} />
              {selectedDate && (
                <DayDetails date={selectedDate} events={data.events} points={data.scenario.points} dailyRate={data.dailyRate} onClose={() => setSelectedDate(null)} />
              )}
              {data.scenario.belowBuffer && (!data.base.belowBuffer || data.scenario.belowBuffer < data.base.belowBuffer) && (
                <p className="mt-2 text-sm text-negative">בתרחיש הזה היתרה יורדת מתחת לכרית (<Money value={data.buffer} />) כבר ב-{day(data.scenario.belowBuffer)}.</p>
              )}
              <p className="mt-2 text-xs leading-relaxed text-fg-subtle">
                אותה תחזית כמו בסקירה ובתזרים: הכנסות והוצאות קבועות, חיובי כרטיסים והוצאות שוטפות משוערות. חודשים רחוקים מבוססים על הממוצעים, אז ההפרש בין הקווים אמין יותר מהגובה שלהם.
              </p>

              <div className="-mx-3 mt-3 overflow-x-auto px-3 md:-mx-4 md:px-4">
                <table className="table">
                  <thead><tr><th>סוף חודש</th><th className="text-end">היום</th><th className="text-end">בתרחיש</th><th className="text-end">הפרש</th></tr></thead>
                  <tbody>
                    {data.months.map(m => (
                      <tr key={m.month}>
                        <td className="font-medium">{monthName(m.month)}</td>
                        <td className="text-end"><Money value={m.base} colored={m.base < 0} /></td>
                        <td className="text-end"><Money value={m.scenario} className="font-semibold" colored={m.scenario < 0} /></td>
                        <td className="text-end"><Money value={m.scenario - m.base} colored /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </>
      )}
    </>
  );
}

function HorizonPicker({ value, onChange }: { value: Scenario['months']; onChange: (m: Scenario['months']) => void }) {
  return <Segmented value={value} onChange={onChange} options={[{ value: 3 as const, label: '3 חודשים' }, { value: 6 as const, label: 'חצי שנה' }, { value: 12 as const, label: 'שנה' }]} />;
}

/** The early-retirement plan with the scenario's saving and spending (settings from the retirement page). */
function RetirementCard({ effect, hasChanges }: { effect: WhatIfResult['retirement']; hasChanges: boolean }) {
  if (!effect) {
    return (
      <div className="card mt-4 text-sm text-fg-muted">
        <Sunset className="me-1.5 inline h-4 w-4 text-primary" />
        כדי לראות איך התרחיש משפיע על גיל הפרישה צריך שנת לידה ב<Link to="/settings#members" className="underline">הגדרות ← בני הבית</Link>.
      </div>
    );
  }
  const { before, after } = effect;
  const earlier = before.earliestAge != null && after.earliestAge != null ? before.earliestAge - after.earliestAge
    : before.earliestAge == null && after.earliestAge != null ? 1 : before.earliestAge != null && after.earliestAge == null ? -1 : 0;
  const pair = (label: string, a: ReactNode, b: ReactNode, changed: boolean) => (
    <div className="rounded-lg bg-muted/40 px-3 py-2">
      <div className="label">{label}</div>
      <div className="text-sm">{changed ? <><span className="text-fg-subtle line-through decoration-fg-subtle/50">{a}</span> ← <span className="font-semibold">{b}</span></> : <span className="font-semibold">{b}</span>}</div>
    </div>
  );
  return (
    <div className="card mt-4">
      <SectionTitle icon={Sunset} color="var(--chart-4)" action={<Link to="/retirement" className="text-xs font-medium text-brand-600 hover:underline dark:text-brand-400">להגדרות הפרישה ←</Link>}>
        פרישה מוקדמת — {effect.member}
        {hasChanges && earlier !== 0 && (
          <span className={cn('ms-2 rounded-md px-1.5 py-0.5 text-xs font-semibold', earlier > 0 ? 'bg-positive/10 text-positive' : 'bg-negative/10 text-negative')}>
            {earlier > 0 ? 'מוקדם יותר' : 'מאוחר יותר'}
          </span>
        )}
      </SectionTitle>
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
        {pair('אפשר לפרוש', ageText(before.earliestAge), ageText(after.earliestAge), before.earliestAge !== after.earliestAge)}
        {pair('חיסכון חודשי', money(before.saving), money(after.saving), before.saving !== after.saving)}
        {pair('הוצאה חודשית בפרישה', money(before.spend), money(after.spend), before.spend !== after.spend)}
        {pair(`לחסוך בחודש לפרישה בגיל ${effect.retireAge}`, money(before.requiredMonthly), money(after.requiredMonthly), before.requiredMonthly !== after.requiredMonthly)}
      </div>
      <p className="mt-2 text-xs leading-relaxed text-fg-subtle">
        השינוי החודשי נוסף לחיסכון. הוצאה שעולה או יורדת משנה גם את ההוצאה בפרישה (ואת היעד) — אלא אם ביטלתם את ״נשארת גם בפרישה״ בשינוי. הוצאה או הכנסה חד-פעמית משנה את הנכסים הנזילים.
      </p>
    </div>
  );
}

/** Saved scenarios (and the current draft) side by side. */
function CompareView({ saved, draft, months, member, retirement, onMonths }: {
  saved: SavedScenario[]; draft: Scenario; months: Scenario['months']; member: number | null;
  retirement: Record<string, number | boolean | undefined>; onMonths: (m: Scenario['months']) => void;
}) {
  const draftChanged = draft.changes.length > 0 && (draft.savedId == null || !sameChanges(saved.find(s => s.id === draft.savedId)?.changes ?? [], draft.changes));
  const options = [
    ...(draftChanged ? [{ key: 'draft', name: draft.savedId ? `${draft.name || 'טיוטה'} (לא שמור)` : draft.name || 'הטיוטה', changes: draft.changes }] : []),
    ...saved.map(s => ({ key: `s${s.id}`, name: s.name, changes: s.changes })),
  ];
  const [picked, setPicked] = useState<string[]>(() => options.slice(0, 4).map(o => o.key));
  const chosen = options.filter(o => picked.includes(o.key)).slice(0, 6)
    .map(o => ({ ...o, changes: o.changes.filter(c => c.enabled !== false) }));
  const body = { months, member, retirement, scenarios: chosen };
  const { data, isFetching, error } = useQuery({
    queryKey: ['whatif-compare', body], queryFn: () => api.post<ScenarioComparison>('/whatif/compare', body), placeholderData: prev => prev, enabled: chosen.length > 0,
  });

  if (!options.length) return <Empty>אין עדיין תרחישים להשוות. בנו תרחיש בלשונית ״תרחיש״ ושמרו אותו בשם — ואז אפשר להשוות כמה תרחישים זה מול זה.</Empty>;
  const colorOf = (key: string) => CHART_COLORS[options.findIndex(o => o.key === key) % CHART_COLORS.length];
  const ret = (r: RetirementSnapshot | null) => (r ? ageText(r.earliestAge) : '—');

  return (
    <div className="space-y-4">
      <div className="card">
        <SectionTitle icon={GitCompareArrows} action={<HorizonPicker value={months} onChange={onMonths} />}>
          אילו תרחישים להשוות {isFetching && <span className="ms-2 text-xs font-normal text-fg-subtle">מחשב…</span>}
        </SectionTitle>
        <div className="flex flex-wrap gap-2">
          {options.map(o => (
            <label key={o.key} className={cn('chip cursor-pointer gap-1.5 border px-2.5', picked.includes(o.key) && 'border-primary/40 bg-primary/10')}>
              <input type="checkbox" checked={picked.includes(o.key)} disabled={!picked.includes(o.key) && picked.length >= 6}
                onChange={e => setPicked(p => (e.target.checked ? [...p, o.key] : p.filter(k => k !== o.key)))} />
              <span className="h-2.5 w-2.5 rounded-full" style={{ background: colorOf(o.key) }} />
              {o.name}
            </label>
          ))}
        </div>
      </div>

      {error ? <ErrorBox error={error} /> : !chosen.length ? <Empty>בחרו לפחות תרחיש אחד.</Empty> : !data ? <Loading /> : (
        <>
          <div className="card min-w-0">
            <CompareChart base={data.base.points} buffer={data.buffer}
              series={data.scenarios.map(s => ({ key: s.key, name: s.name, color: colorOf(s.key), points: s.points }))} />
          </div>
          <div className="card min-w-0">
            <div className="-mx-3 overflow-x-auto px-3 md:-mx-4 md:px-4">
              <table className="table">
                <thead><tr>
                  <th>תרחיש</th><th className="text-end">יתרה ב-{day(data.horizonEnd)}</th><th className="text-end">נקודה נמוכה</th>
                  <th className="text-end">השפעה חודשית</th><th className="text-end">חד-פעמי</th><th className="text-end">אפשר לחסוך בחודש</th><th className="text-end">פרישה מוקדמת</th>
                </tr></thead>
                <tbody>
                  <tr className="text-fg-muted">
                    <td>התחזית היום</td>
                    <td className="text-end"><Money value={data.base.end} /></td>
                    <td className="text-end"><Money value={data.base.lowest.amount} colored={data.base.lowest.amount < 0} /> <span className="text-xs">{day(data.base.lowest.date)}</span></td>
                    <td className="text-end">—</td><td className="text-end">—</td>
                    <td className="text-end"><Money value={data.base.capacity} /></td>
                    <td className="text-end">{ret(data.base.retirement)}</td>
                  </tr>
                  {data.scenarios.map(s => (
                    <tr key={s.key}>
                      <td className="font-medium"><span className="me-1.5 inline-block h-2.5 w-2.5 rounded-full" style={{ background: colorOf(s.key) }} />{s.name}</td>
                      <td className="text-end"><Money value={s.end} className="font-semibold" /> <span className="text-xs"><Money value={s.end - data.base.end} colored /></span></td>
                      <td className={cn('text-end', s.lowest.amount < data.buffer && 'text-negative')}><Money value={s.lowest.amount} /> <span className="text-xs text-fg-subtle">{day(s.lowest.date)}</span></td>
                      <td className="text-end"><Money value={s.monthlyDelta} colored /></td>
                      <td className="text-end">{s.oneOffTotal ? <Money value={s.oneOffTotal} colored /> : '—'}</td>
                      <td className="text-end"><Money value={s.capacity} colored={s.capacity < 0} /></td>
                      <td className="text-end">{ret(s.retirement)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
          <div className="card min-w-0">
            <SectionTitle icon={Landmark}>יתרה בסוף כל חודש</SectionTitle>
            <div className="-mx-3 overflow-x-auto px-3 md:-mx-4 md:px-4">
              <table className="table">
                <thead><tr><th>חודש</th><th className="text-end">היום</th>{data.scenarios.map(s => <th key={s.key} className="text-end">{s.name}</th>)}</tr></thead>
                <tbody>
                  {data.months.map(m => (
                    <tr key={m.month}>
                      <td className="font-medium">{monthName(m.month)}</td>
                      <td className="text-end"><Money value={m.base} /></td>
                      {data.scenarios.map(s => (
                        <td key={s.key} className="text-end"><Money value={Number(m[s.key])} colored={Number(m[s.key]) < 0} /> <span className="text-xs"><Money value={Number(m[s.key]) - m.base} colored /></span></td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/** What "החל" will do to the data, in words. */
function applyText(c: WhatIfChange, data: WhatIfResult): string | null {
  const from = c.from && c.from > data.asOf ? c.from : null;
  if (c.type === 'scheduled') {
    const item = data.scheduled.find(s => s.id === c.scheduledId);
    if (!item) return null;
    if (c.stop) return `"${item.name}" יסומן כמסתיים${from ? ` לפני ${from}` : ' היום'}.`;
    if (c.amount == null) return null;
    return from && from > nextDay(data.asOf)
      ? `"${item.name}" יסתיים לפני ${from}, ופריט חדש בסכום ${money(c.amount)} יתחיל ממנו.`
      : `הסכום של "${item.name}" יעודכן ל-${money(c.amount)}.`;
  }
  if (c.type === 'recurring') return c.amount ? `${c.amount > 0 ? 'הכנסה' : 'הוצאה'} קבועה "${c.name || 'חדשה'}" תתווסף ל״קבועות החודש״.` : null;
  if (c.type === 'one_off') return !c.amount ? null : c.amount < 0
    ? `"${c.name || 'הוצאה'}" תתווסף להוצאות הצפויות (ותותאם לחיוב האמיתי כשיגיע).`
    : `"${c.name || 'הכנסה'}" תתווסף לתחזית כהכנסה חד-פעמית ב-${c.date}.`;
  if (c.categoryId == null) return null;
  const cat = data.categories.find(x => x.categoryId === c.categoryId);
  const cut = c.amount ?? ((cat?.monthly ?? 0) * (c.pct ?? 0)) / 100;
  return `ייקבע תקציב של ${money(Math.max(0, Math.round((cat?.monthly ?? 0) - cut)))} בחודש ל"${cat?.name}".`;
}
const nextDay = (d: string) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };

/** Edit one change; the sign of new items is chosen with a toggle, the amount typed as a positive number. */
function ChangeEditor({ change: c, data, impact, applying, onChange, onRemove, onApply }: {
  change: WhatIfChange; data: WhatIfResult; impact?: WhatIfResult['impacts'][number]; applying: boolean;
  onChange: (patch: Partial<WhatIfChange>) => void; onRemove: () => void; onApply: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const Icon = TYPE_ICONS[c.type];
  const enabled = c.enabled !== false;
  const applyDescription = applyText(c, data);
  // only expenses move the spend in retirement
  const changesSpend = c.type === 'category' || (c.type === 'recurring' && c.amount < 0)
    || (c.type === 'scheduled' && (data.scheduled.find(s => s.id === c.scheduledId)?.amount ?? 0) < 0);
  const num = (v: string) => (v === '' ? undefined : Number(v));
  const accountField = (accountId: string | undefined) => data.accounts.length > 1 && (
    <Field label="חשבון">
      <select className="input" value={accountId ?? data.accounts[0]?.id} onChange={e => onChange({ accountId: e.target.value })}>
        {data.accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
      </select>
    </Field>
  );
  const signed = (amount: number) => (
    <>
      <Field label="סוג">
        <Segmented value={amount >= 0 ? 1 : -1} onChange={s => onChange({ amount: s * Math.abs(amount) })}
          options={[{ value: 1, label: 'הכנסה' }, { value: -1, label: 'הוצאה' }]} />
      </Field>
      <Field label="סכום">
        <input type="number" className="input" min={0} value={Math.abs(amount) || ''}
          onChange={e => onChange({ amount: (amount < 0 ? -1 : 1) * Math.abs(Number(e.target.value)) })} />
      </Field>
    </>
  );

  let fields: ReactNode;
  if (c.type === 'scheduled') {
    const item = data.scheduled.find(s => s.id === c.scheduledId);
    const current = Math.abs(item?.amount ?? 0);
    fields = (
      <>
        <Field label="מה משתנה">
          <select className="input" value={c.scheduledId} onChange={e => onChange({ scheduledId: Number(e.target.value), amount: undefined })}>
            {data.scheduled.map(s => <option key={s.id} value={s.id}>{s.name} ({SCHEDULED_KIND_LABELS[s.kind] ?? s.kind}, {money(Math.abs(s.amount))})</option>)}
          </select>
        </Field>
        <Field label={`סכום חדש (היום ${money(current)})`}>
          <input type="number" className="input" min={0} disabled={c.stop} placeholder={String(Math.round(current))} value={c.amount ?? ''}
            onChange={e => onChange({ amount: num(e.target.value) })} />
        </Field>
        <div className="col-span-full flex flex-wrap items-center gap-1.5">
          {[-10, -5, 5, 10].map(p => (
            <button key={p} className="chip border px-2 text-xs hover:bg-accent" disabled={c.stop}
              onClick={() => onChange({ amount: Math.round(current * (1 + p / 100)) })}>{p > 0 ? '+' : ''}{p}%</button>
          ))}
          <label className="ms-1 flex items-center gap-1.5 text-sm">
            <input type="checkbox" checked={!!c.stop} onChange={e => onChange({ stop: e.target.checked })} />
            מפסיק לגמרי
          </label>
        </div>
        <Field label="החל מ"><input type="date" className="input" value={c.from ?? ''} onChange={e => onChange({ from: e.target.value })} /></Field>
      </>
    );
  } else if (c.type === 'recurring') {
    fields = (
      <>
        <Field label="שם"><input className="input" value={c.name} placeholder="למשל: עבודה נוספת, גן ילדים" onChange={e => onChange({ name: e.target.value })} /></Field>
        {signed(c.amount)}
        <Field label="יום בחודש"><input type="number" className="input" min={1} max={31} value={c.dayOfMonth} onChange={e => onChange({ dayOfMonth: Number(e.target.value) || 1 })} /></Field>
        {accountField(c.accountId)}
        <Field label="החל מ"><input type="date" className="input" value={c.from ?? ''} onChange={e => onChange({ from: e.target.value })} /></Field>
        <Field label="עד (לא חובה)"><input type="date" className="input" value={c.until ?? ''} onChange={e => onChange({ until: e.target.value || undefined })} /></Field>
      </>
    );
  } else if (c.type === 'one_off') {
    fields = (
      <>
        <Field label="שם"><input className="input" value={c.name} placeholder="למשל: בונוס, רכב, חופשה" onChange={e => onChange({ name: e.target.value })} /></Field>
        {signed(c.amount)}
        <Field label="תאריך"><input type="date" className="input" value={c.date} onChange={e => onChange({ date: e.target.value })} /></Field>
        {accountField(c.accountId)}
      </>
    );
  } else {
    const cat = data.categories.find(x => x.categoryId === c.categoryId);
    const byPct = c.amount == null;
    fields = (
      <>
        <Field label="קטגוריה">
          <select className="input" value={c.categoryId ?? ''} onChange={e => onChange({ categoryId: e.target.value ? Number(e.target.value) : null })}>
            {data.categories.map(x => (
              <option key={x.categoryId ?? 'all'} value={x.categoryId ?? ''}>{x.parentId != null ? '  · ' : ''}{x.name} (~{money(x.monthly)} בחודש)</option>
            ))}
          </select>
        </Field>
        <Field label="איך">
          <Segmented value={byPct ? 'pct' : 'amount'}
            onChange={m => onChange(m === 'pct' ? { amount: undefined, pct: c.pct ?? 10 } : { amount: Math.round(((cat?.monthly ?? 0) * (c.pct ?? 10)) / 100) })}
            options={[{ value: 'pct', label: 'אחוז' }, { value: 'amount', label: '₪ בחודש' }]} />
        </Field>
        {byPct
          ? <Field label="כמה אחוז פחות"><input type="number" className="input" min={-100} max={100} value={c.pct ?? ''} onChange={e => onChange({ pct: num(e.target.value) })} /></Field>
          : <Field label="כמה פחות בחודש"><input type="number" className="input" value={c.amount ?? ''} onChange={e => onChange({ amount: num(e.target.value) ?? 0 })} /></Field>}
        <Field label="החל מ"><input type="date" className="input" value={c.from ?? ''} onChange={e => onChange({ from: e.target.value })} /></Field>
      </>
    );
  }

  return (
    <div className={cn('rounded-xl border p-3 transition-opacity', !enabled && 'opacity-55')}>
      <div className="mb-2 flex items-center gap-2">
        <input type="checkbox" checked={enabled} aria-label="כלול בתרחיש" onChange={e => onChange({ enabled: e.target.checked })} />
        <Icon className="h-4 w-4 text-primary" />
        <span className="min-w-0 flex-1 truncate text-sm font-semibold">{TYPE_LABELS[c.type]}</span>
        {enabled && impact && (
          <span className="text-xs text-fg-muted">
            {impact.monthly !== 0 && <><Money value={impact.monthly} colored /> בחודש</>}
            {impact.oneOff !== 0 && <><Money value={impact.oneOff} colored /> פעם אחת</>}
          </span>
        )}
        <button className="btn-ghost btn-icon -me-1" aria-label="הסר שינוי" onClick={onRemove}><Trash2 className="h-4 w-4" /></button>
      </div>
      <div className="grid grid-cols-2 gap-2.5">{fields}</div>
      {enabled && impact?.note && <div className="mt-2 text-xs text-fg-subtle">{impact.note}</div>}
      {changesSpend && (
        <label className="mt-2 flex items-center gap-1.5 text-xs text-fg-muted">
          <input type="checkbox" checked={c.inRetirement ?? !(c.type === 'recurring' && c.until)} onChange={e => onChange({ inRetirement: e.target.checked })} />
          ההוצאה הזאת נשארת גם בפרישה (משנה את יעד הפרישה)
        </label>
      )}
      <div className="mt-2.5 border-t pt-2.5">
        {confirming && applyDescription ? (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="min-w-0 flex-1">{applyDescription}</span>
            <button className="btn btn-primary btn-sm" disabled={applying} onClick={() => { onApply(); setConfirming(false); }}>כן, החל</button>
            <button className="btn btn-sm" onClick={() => setConfirming(false)}>ביטול</button>
          </div>
        ) : (
          <button className="btn-ghost text-xs font-medium text-brand-600 disabled:opacity-50 dark:text-brand-400" disabled={!applyDescription || applying}
            title={applyDescription ? undefined : c.type === 'category' ? 'תקציב אפשר לקבוע רק לקטגוריה מסוימת' : 'צריך קודם סכום'}
            onClick={() => setConfirming(true)}>
            <Check className="h-3.5 w-3.5" />{applying ? 'מחיל…' : 'החל על הנתונים'}
          </button>
        )}
      </div>
    </div>
  );
}
