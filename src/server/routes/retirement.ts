import type { FastifyInstance } from 'fastify';
import type { DB } from '../../db/connection.js';
import { retirementOverview } from '../../analytics/retirement.js';

type Q = Record<string, string | undefined>;
const num = (v: string | undefined) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);

/** Early-retirement plan (300/400 rule): what is saved, the target and the saving needed. All inputs are optional query params. */
export function retirementRoutes(app: FastifyInstance, db: DB): void {
  app.get('/api/retirement', async req => {
    const q = req.query as Q;
    return retirementOverview(db, {
      memberId: num(q.member), retireAge: num(q.retireAge), pensionAge: num(q.pensionAge), monthlySpend: num(q.spend),
      multiplier: num(q.multiplier), realReturn: num(q.realReturn), taxFactor: num(q.taxFactor), otherIncome: num(q.otherIncome), monthlySaving: num(q.saving), scopeMemberId: num(q.scope), useKeren: q.keren !== '0',
    });
  });
}
