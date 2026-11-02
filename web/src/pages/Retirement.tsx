import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarClock, Flag, Gift, HandCoins, Landmark, PiggyBank, Plus, Sunset, Target, Trash2 } from 'lucide-react';
import { api, type ExpectedInflow, type RetirementOverview, type RetirementView } from '../api';
import { useFilters } from '../state';
import { fullDate, money, todayIso } from '../format';
import { Empty, ErrorBox, Field, Loading, Money, PageHeader, Progress, SectionTitle, Segmented, Stat } from '../components/ui';
import { cn } from '@/lib/utils';

/** Scenario inputs, kept in the browser; blank = the server's default (your average spend, 400, 4% real return...). */
interface Scenario {
  memberId?: number; retireAge: number; pensionAge: number; spend: string; multiplier: 300 | 400; realReturn: number; tax: boolean; keren: boolean; otherIncome: string; saving: string; view: RetirementView;
}
const DEFAULTS: Scenario = { retireAge: 55, pensionAge: 64, spend: '', multiplier: 400, realReturn: 4, tax: false, keren: true, otherIncome: '', saving: '', view: 'expected' };
const STORAGE_KEY = 'retirement-scenario';

function loadScenario(): Scenario {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') }; } catch { return DEFAULTS; }
}

function queryOf(s: Scenario, scope?: number): string {
  const q = new URLSearchParams({ retireAge: String(s.retireAge), pensionAge: String(s.pensionAge), multiplier: String(s.multiplier),
    realReturn: String(s.realReturn / 100), taxFactor: s.tax ? '1.15' : '1', keren: s.keren ? '1' : '0' });
  if (s.memberId) q.set('member', String(s.memberId));
  if (scope) q.set('scope', String(scope));
  if (s.spend) q.set('spend', s.spend);
  if (s.otherIncome) q.set('otherIncome', s.otherIncome);
  if (s.saving) q.set('saving', s.saving);
  return q.toString();
}

const ageLabel = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));

export default function Retirement() {
  const [scenario, setScenario] = useState<Scenario>(loadScenario);
  const set = (patch: Partial<Scenario>) => setScenario(prev => {
    const next = { ...prev, ...patch };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    return next;
  });
  // the header's member: that member's own assets, spending and expected money, and they are the one retiring
  const { filters } = useFilters();
  const query = queryOf(scenario, filters.memberId);
  const { data, isLoading, error } = useQuery({ queryKey: ['retirement', query], queryFn: () => api.get<RetirementOverview>(`/retirement?${query}`), placeholderData: prev => prev });

  if (isLoading) return <Loading />;
  if (error || !data) return <ErrorBox error={error} />;

  const { plan } = data.views[scenario.view];
  if (!data.member || !plan || data.age == null) {
    return (
      <>
        <PageHeader title="פרישה מוקדמת" icon={Sunset} />
        <Empty>כדי לתכנן פרישה צריך שנת לידה של בן הבית הנבחר. אפשר להוסיף אותה ב<Link to="/settings#members" className="underline">הגדרות ← בני הבית</Link>.</Empty>
      </>
    );
  }

  const { inputs } = data;
  const earliestAge = data.views[scenario.view].earliestAge;
  const onTrack = data.savingNow >= plan.requiredMonthly;
  const retireYear = Number(data.asOf.slice(0, 4)) + Math.ceil(plan.yearsToRetire);
  const rule = `× ${inputs.multiplier}`;

  return (
    <>
      <PageHeader title="פרישה מוקדמת" icon={Sunset}
        subtitle={<>לפי כלל ה-{scenario.multiplier}: הוצאה חודשית {rule} = היעד. עד גיל {inputs.pensionAge} הכסף מגיע מהנכסים הנזילים, ומשם הפנסיה מכסה חלק מההוצאה.</>} />

      <div className="card mb-4">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4 lg:grid-cols-6">
          {data.members.length > 1 && filters.memberId == null && (
            <Field label="מי פורש">
              <select className="input" value={data.member.id} onChange={e => set({ memberId: Number(e.target.value) })}>
                {data.members.map(m => <option key={m.id} value={m.id}>{m.name} ({m.birthYear})</option>)}
              </select>
            </Field>
          )}
          <Field label={`גיל פרישה (עכשיו ${ageLabel(data.age)})`}>
            <input type="number" className="input" min={Math.ceil(data.age)} max={scenario.pensionAge} value={scenario.retireAge}
              onChange={e => set({ retireAge: Number(e.target.value) || DEFAULTS.retireAge })} />
          </Field>
          <Field label="גיל קבלת פנסיה">
            <input type="number" className="input" min={55} max={70} value={scenario.pensionAge}
              onChange={e => set({ pensionAge: Number(e.target.value) || DEFAULTS.pensionAge })} />
          </Field>
          <Field label={`הוצאה חודשית בפרישה (ממוצע: ${money(inputs.averageSpend)})`}>
            <input type="number" className="input" placeholder={String(Math.round(inputs.averageSpend))} value={scenario.spend}
              onChange={e => set({ spend: e.target.value })} />
          </Field>
          <Field label={`חיסכון חודשי בפועל (הערכה מהתנועות: ${money(data.estimatedSaving)})`}>
            <input type="number" className="input" placeholder={String(Math.round(data.estimatedSaving))} value={scenario.saving}
              onChange={e => set({ saving: e.target.value })} />
          </Field>
          <Field label="הכנסה נוספת מגיל הפנסיה (ביטוח לאומי...)">
            <input type="number" className="input" placeholder="0" value={scenario.otherIncome} onChange={e => set({ otherIncome: e.target.value })} />
          </Field>
          <Field label="תשואה ריאלית בשנה (%)">
            <input type="number" className="input" step={0.5} min={0} max={10} value={scenario.realReturn}
              onChange={e => set({ realReturn: Number(e.target.value) })} />
          </Field>
          <div className="flex flex-wrap items-end gap-3 max-md:col-span-2">
            <Segmented value={scenario.multiplier} onChange={multiplier => set({ multiplier })}
              options={[{ value: 300, label: '× 300' }, { value: 400, label: '× 400' }]} />
            <label className="flex items-center gap-1.5 pb-2 text-sm">
              <input type="checkbox" checked={scenario.tax} onChange={e => set({ tax: e.target.checked })} />
              מס ×1.15
            </label>
            <label className="flex items-center gap-1.5 pb-2 text-sm">
              <input type="checkbox" checked={scenario.keren} onChange={e => set({ keren: e.target.checked })} />
              קרן השתלמות לפרישה מוקדמת
            </label>
          </div>
        </div>
      </div>

      {data.inflows.some(f => !f.passed) && (
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <Segmented value={scenario.view} onChange={view => set({ view })}
            options={[{ value: 'certain', label: 'רק מה שודאי' }, { value: 'expected', label: 'כולל צפוי (לפי הסתברות)' }, { value: 'full', label: 'הכול מתממש' }]} />
          {plan.inflowsValue > 0 && <span className="text-sm text-fg-muted">כניסות צפויות בשווי <Money value={plan.inflowsValue} /> ביום הפרישה, אחרי מס</span>}
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 max-[22.5rem]:grid-cols-1 md:gap-4 lg:grid-cols-4">
        <Stat index={0} icon={Target} label={`היעד לגיל ${scenario.retireAge} (${retireYear})`} value={plan.target}
          hint={<>הכלל הפשוט ({rule}, בלי פנסיה): <Money value={plan.classicTarget} /></>} />
        <Stat index={1} icon={PiggyBank} color="var(--chart-5)" label="מה יש היום (נזיל)" value={data.liquidAssets}
          hint={`${plan.progressPct}% מהיעד · עם תשואה: ${money(plan.projectedAssets)} בגיל הפרישה`} />
        <Stat index={2} icon={HandCoins} color="var(--chart-6)" label="לחסוך בחודש" value={plan.requiredMonthly}
          tone={plan.requiredMonthly === 0 ? 'good' : onTrack ? undefined : 'bad'}
          hint={data.savingNow > 0 ? <>החיסכון שלכם היום: <Money value={data.savingNow} /> בחודש</> : 'אין כרגע חיסכון חודשי'} />
        <Stat index={3} icon={CalendarClock} color="var(--chart-2)" label="לחסוך בשנה" value={plan.requiredYearly}
          hint={earliestAge != null ? `בקצב החיסכון הנוכחי אפשר לפרוש בגיל ${earliestAge}` : `בקצב החיסכון הנוכחי לא מגיעים ליעד לפני גיל ${inputs.pensionAge}`} />
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <div className="card min-w-0">
          <SectionTitle icon={Flag} color="var(--chart-3)">ההתקדמות</SectionTitle>
          <Progress value={data.liquidAssets} max={plan.target} />
          <div className="mt-1 flex justify-between text-sm text-fg-muted"><Money value={data.liquidAssets} /><Money value={plan.target} /></div>
          <div className="mt-4 space-y-2 border-t border-line-soft pt-3 text-sm">
            <div className="flex justify-between gap-2"><span>גשר של {ageLabel(plan.bridgeYears)} שנים עד הפנסיה ({money(inputs.monthlySpend)} בחודש)</span><Money value={plan.bridgeNeed} /></div>
            <div className="flex justify-between gap-2">
              <span>תיק בגיל {inputs.pensionAge}: הפער שהפנסיה ({money(inputs.monthlyPension)}) לא מכסה {rule}</span>
              <Money value={plan.portfolioAtPensionAge} />
            </div>
            {plan.heldAtPensionAge > 0 && (
              <div className="flex justify-between gap-2"><span>מתוך זה מכוסה על ידי קרן ההשתלמות השמורה (עם תשואה)</span><Money value={plan.heldAtPensionAge} /></div>
            )}
            <div className="text-xs text-fg-subtle">הסכום השני מהוון חזרה לגיל הפרישה{scenario.tax ? ', ואז מוכפל ב-1.15 למס' : ''}. כל הסכומים בכסף של היום.</div>
          </div>
        </div>

        <div className="card min-w-0">
          <SectionTitle icon={Landmark} color="var(--chart-4)">מה נספר ומה לא</SectionTitle>
          <ul className="space-y-1 text-sm">
            {data.liquidItems.map(i => (
              <li key={i.name} className="flex justify-between gap-2">
                <span className="truncate">{i.name}{i.early && i.liquidityDate && <span className="text-xs text-fg-subtle"> · ננעלת עד {fullDate(i.liquidityDate)}, נספרת בכל זאת</span>}</span>
                <Money value={i.valueIls} />
              </li>
            ))}
            {data.heldItems.map(i => (
              <li key={i.name} className="flex justify-between gap-2 text-fg-muted">
                <span className="truncate">{i.name} <span className="text-xs text-fg-subtle">· שמורה לגיל {inputs.pensionAge}</span></span>
                <Money value={i.valueIls} />
              </li>
            ))}
          </ul>
          {data.laterItems.length > 0 && (
            <p className="mt-3 text-xs text-fg-subtle">לא נספרו, כי יהיו נזילים רק אחרי הפרישה: {data.laterItems.map(i => `${i.name} (${fullDate(i.liquidityDate)})`).join(', ')}.</p>
          )}
          <p className="mt-3 border-t border-line-soft pt-3 text-xs leading-relaxed text-fg-subtle">
            פנסיה בשווי <Money value={data.pensionValue} /> לא נספרת בגשר כי היא נעולה. היא נכנסת רק דרך הקצבה הצפויה ({money(data.monthlyPension)} בחודש מגיל {inputs.pensionAge}, בלי הפקדות נוספות).
            דירת מגורים לא נספרת.
          </p>
        </div>
      </div>

      <Inflows inflows={data.inflows} memberId={data.member.id} />

      <div className="card mt-4">
        <SectionTitle icon={Sunset} color="var(--chart-1)">כמה צריך לחסוך לפי גיל פרישה</SectionTitle>
        <div className="overflow-x-auto">
          <table className="table w-full text-sm">
            <thead>
              <tr><th className="text-start">גיל</th><th className="text-end">יעד</th><th className="text-end">בחודש</th><th className="text-end">בשנה</th>{scenario.view !== 'certain' && <th className="text-end">בחודש, רק מה שודאי</th>}<th className="text-end">בהישג יד?</th></tr>
            </thead>
            <tbody>
              {data.scenarios.map(row => {
                const v = row[scenario.view];
                return (
                  <tr key={row.retireAge} className={cn('cursor-pointer', row.retireAge === scenario.retireAge && 'bg-primary/5 font-semibold')} onClick={() => set({ retireAge: row.retireAge })}>
                    <td>{row.retireAge}</td>
                    <td className="text-end"><Money value={v.target} /></td>
                    <td className="text-end"><Money value={v.requiredMonthly} /></td>
                    <td className="text-end"><Money value={v.requiredYearly} /></td>
                    {scenario.view !== 'certain' && <td className="text-end text-fg-subtle"><Money value={row.certain.requiredMonthly} /></td>}
                    <td className={cn('text-end', v.requiredMonthly <= data.savingNow ? 'text-positive' : 'text-fg-subtle')}>{v.requiredMonthly <= data.savingNow ? 'כן' : 'לא'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="mt-3 text-xs leading-relaxed text-fg-subtle">
          "בהישג יד" = הסכום הנדרש לא עולה על החיסכון החודשי שהזנתם (או ההערכה מההכנסות וההוצאות של החצי שנה האחרונה).
          ההוצאה הממוצעת כוללת החזרי הלוואות ומשכנתא, שעשויים להסתיים לפני הפרישה; אפשר להקטין את ההוצאה ידנית למעלה.
          החישוב מבוסס על מחקר טריניטי (שוק אמריקאי), לא לוקח בחשבון הוצאות רפואיות חריגות, ואינו ייעוץ פיננסי.
        </p>
      </div>
    </>
  );
}

const currencies = ['USD', 'ILS', 'EUR'];

/** Money that will probably arrive (RSU tranches, bonuses): each with a vest date, a probability and its tax. */
function Inflows({ inflows, memberId }: { inflows: ExpectedInflow[]; memberId: number }) {
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: ['retirement'] });
  const create = useMutation({ mutationFn: (body: Record<string, unknown>) => api.post('/expected-inflows', body), onSuccess: refresh });
  const patch = useMutation({ mutationFn: ({ id, body }: { id: number; body: Record<string, unknown> }) => api.patch(`/expected-inflows/${id}`, body), onSuccess: refresh });
  const remove = useMutation({ mutationFn: (id: number) => api.del(`/expected-inflows/${id}`), onSuccess: refresh });

  const [form, setForm] = useState({ name: 'RSU', total: '', grant: '', currency: 'USD', first: '', tranches: '4', probability: '70', ordinaryTax: '50', gainTax: '25' });
  const upd = (patch: Partial<typeof form>) => setForm(f => ({ ...f, ...patch }));
  const n = Math.max(1, Math.floor(Number(form.tranches) || 1));
  const canAdd = Number(form.total) > 0 && /^\d{4}-\d{2}-\d{2}$/.test(form.first);

  // yearly tranches: the total (and the value at grant) split equally, one per year from the first vest date
  const add = async () => {
    const total = Number(form.total), grant = form.grant === '' ? null : Number(form.grant);
    for (let k = 0; k < n; k++) {
      const date = `${Number(form.first.slice(0, 4)) + k}${form.first.slice(4)}`;
      await create.mutateAsync({
        name: n > 1 ? `${form.name} ${k + 1}/${n}` : form.name, date, memberId, amount: Math.round((total / n) * 100) / 100,
        grantValue: grant == null ? null : Math.round((grant / n) * 100) / 100, currency: form.currency,
        probability: Number(form.probability) / 100, ordinaryTaxPct: Number(form.ordinaryTax), gainTaxPct: Number(form.gainTax),
      });
    }
    upd({ total: '', grant: '' });
  };

  return (
    <div className="card mt-4">
      <SectionTitle icon={Gift} color="var(--chart-6)">כסף שצפוי להגיע (RSU, בונוסים)</SectionTitle>
      <p className="mb-3 text-xs leading-relaxed text-fg-subtle">
        כניסה נספרת רק אם היא מגיעה לפני יום הפרישה, אחרי מס, ולפי ההסתברות שהגדרתם. המס: החלק עד שווי המענק כהכנסה רגילה, והרווח מעליו במס רווח הון.
      </p>
      {inflows.length > 0 && (
        <div className="mb-4 overflow-x-auto">
          <table className="table w-full text-sm">
            <thead><tr><th className="text-start">שם</th><th className="text-start">תאריך</th><th className="text-end">שווי ברוטו</th><th className="text-end">נטו ב-₪</th><th className="text-end">הסתברות</th><th /></tr></thead>
            <tbody>
              {inflows.map(f => (
                <tr key={f.id} className={cn(f.passed && 'opacity-50')}>
                  <td>{f.name}</td>
                  <td>{fullDate(f.date)}{f.passed && ' (עבר)'}</td>
                  <td className="num text-end">{f.amount.toLocaleString('he-IL')} {f.currency}</td>
                  <td className="text-end"><Money value={f.netIls} /></td>
                  <td className="text-end">
                    <input type="number" className="input num w-20 py-1 text-end" min={0} max={100} defaultValue={Math.round(f.probability * 100)}
                      onBlur={e => Number(e.target.value) / 100 !== f.probability && patch.mutate({ id: f.id, body: { probability: Math.min(100, Math.max(0, Number(e.target.value))) / 100 } })} /> %
                  </td>
                  <td className="text-end"><button className="btn" aria-label={`מחיקת ${f.name}`} onClick={() => remove.mutate(f.id)}><Trash2 /></button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 lg:grid-cols-5">
        <Field label="שם"><input className="input" value={form.name} onChange={e => upd({ name: e.target.value })} /></Field>
        <Field label="שווי כולל (היום)"><input type="number" className="input" value={form.total} onChange={e => upd({ total: e.target.value })} placeholder="180000" /></Field>
        <Field label="שווי במועד המענק (מס רגיל)"><input type="number" className="input" value={form.grant} onChange={e => upd({ grant: e.target.value })} placeholder="כמו השווי הכולל" /></Field>
        <Field label="מטבע">
          <select className="input" value={form.currency} onChange={e => upd({ currency: e.target.value })}>{currencies.map(c => <option key={c}>{c}</option>)}</select>
        </Field>
        <Field label="הבשלה ראשונה"><input type="date" className="input" value={form.first} min={todayIso()} onChange={e => upd({ first: e.target.value })} /></Field>
        <Field label="מספר הבשלות שנתיות"><input type="number" className="input" min={1} max={10} value={form.tranches} onChange={e => upd({ tranches: e.target.value })} /></Field>
        <Field label="הסתברות (%)"><input type="number" className="input" min={0} max={100} value={form.probability} onChange={e => upd({ probability: e.target.value })} /></Field>
        <Field label="מס על שווי המענק (%)"><input type="number" className="input" value={form.ordinaryTax} onChange={e => upd({ ordinaryTax: e.target.value })} /></Field>
        <Field label="מס על הרווח מעליו (%)"><input type="number" className="input" value={form.gainTax} onChange={e => upd({ gainTax: e.target.value })} /></Field>
        <div className="flex items-end"><button className="btn" disabled={!canAdd || create.isPending} onClick={add}><Plus />הוספה{n > 1 ? ` (${n} הבשלות)` : ''}</button></div>
      </div>
      {!canAdd && <p className="mt-2 text-xs text-fg-subtle">כדי להוסיף צריך למלא שווי כולל ותאריך הבשלה ראשונה.</p>}
      {create.isError && <p className="mt-2 text-sm text-negative">ההוספה נכשלה: {String((create.error as Error)?.message ?? create.error)}</p>}
    </div>
  );
}
