import { describe, expect, it } from 'vitest';
import { normalizeTransactions, type ScrapedTransaction } from '../src/ingest/normalize.js';
import { saveTransactions } from '../src/db/ingestRepo.js';
import { counterpartyOf, filterTx, loadTransactions } from '../src/analytics/common.js';
import { addAccount, testDb } from './helpers.js';

const row = (over: Partial<ScrapedTransaction> = {}): ScrapedTransaction => ({
  type: 'normal' as ScrapedTransaction['type'],
  identifier: 27135,
  date: '2026-01-01T22:00:00.000Z',
  processedDate: '2026-01-01T22:00:00.000Z',
  originalAmount: -10000,
  originalCurrency: 'ILS',
  chargedAmount: -10000,
  description: 'העברה באינטרנט',
  status: 'completed' as ScrapedTransaction['status'],
  ...over,
});

const detailed = () => row({
  memo: 'שם המוטב ישראל ישראלי, מהות החזר הלוואה, חשבון 12-345-678',
  rawTransaction: { MC02TnuaTeurEZ: 'העברה באינטרנט', additionalInformation: { 'שם המוטב': 'ישראל ישראלי', 'מהות': 'החזר הלוואה', 'חשבון': '12-345-678' } },
} as Partial<ScrapedTransaction>);

describe('Mizrahi transaction details (memo)', () => {
  it('re-scraping with details fills memo on the existing row without duplicating it or touching the category', () => {
    const db = testDb();
    addAccount(db, 'mizrahi:1', 'bank');
    saveTransactions(db, normalizeTransactions('mizrahi:1', [row()]));
    db.exec(`INSERT INTO categories (id, name, kind) VALUES (50, 'Loans', 'expense');
      UPDATE transactions SET category_id = 50, category_source = 'manual'`);

    expect(saveTransactions(db, normalizeTransactions('mizrahi:1', [detailed()]))).toEqual({ insertedIds: [], updated: 1 });
    const saved = db.prepare(`SELECT memo, category_id, category_source FROM transactions`).all() as Record<string, unknown>[];
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ memo: expect.stringContaining('ישראל ישראלי'), category_id: 50, category_source: 'manual' });

    const [tx] = loadTransactions(db);
    expect(tx.counterparty).toBe('ישראל ישראלי');
    expect(tx.memo).toContain('החזר הלוואה');
    expect(filterTx([tx], { search: 'ישראלי' })).toHaveLength(1);
  });

  it('a later scrape without details keeps the memo fetched earlier', () => {
    const db = testDb();
    addAccount(db, 'mizrahi:1', 'bank');
    saveTransactions(db, normalizeTransactions('mizrahi:1', [detailed()]));
    saveTransactions(db, normalizeTransactions('mizrahi:1', [row()]));
    expect(db.prepare(`SELECT memo FROM transactions`).pluck().get()).toContain('ישראל ישראלי');
    expect(loadTransactions(db)[0].counterparty).toBe('ישראל ישראלי');
  });

  it('counterpartyOf tolerates missing or malformed raw JSON', () => {
    expect(counterpartyOf(null)).toBeNull();
    expect(counterpartyOf('{"x":1}')).toBeNull();
    expect(counterpartyOf('{additionalInformation')).toBeNull();
    expect(counterpartyOf(JSON.stringify({ additionalInformation: { 'שם המשלם': ' יוסף כהן ' } }))).toBe('יוסף כהן');
  });
});
