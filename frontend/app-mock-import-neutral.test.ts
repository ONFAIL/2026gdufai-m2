import { afterEach, describe, expect, it } from 'vitest';
import { mockImportBatch } from './src/mock/import';
import { mockListTransactions } from './src/mock/db';
import { storeTransactions } from './src/mock/store';
import type { ImportRecord } from './src/types/contract';

const initialCount = storeTransactions.length;

afterEach(() => {
  storeTransactions.splice(initialCount);
});

const base = {
  userId: 'u_demo',
  amount: 150,
  merchant: null,
  chatAt: '2026-11-16T20:00:00+08:00',
  modality: 'text' as const,
  sourceRef: null,
  confidence: 0.9
};

let sequence = 0;

function rec(text: string, patch: Partial<ImportRecord> = {}): ImportRecord {
  sequence += 1;
  return {
    ...base,
    recordId: `rec-neutral-${sequence}`,
    idempotencyKey: `key-neutral-${sequence}`,
    direction: null,
    occurredAt: '2026-11-16T12:00:00+08:00',
    rawText: text,
    ...patch
  };
}

async function importOne(text: string, patch: Partial<ImportRecord> = {}) {
  const record = rec(text, patch);
  const result = await mockImportBatch({
    version: 1,
    batchId: `b-${record.recordId}`,
    sentAt: '2026-11-16T20:00:00+08:00',
    records: [record]
  });
  return result.results[0]!;
}

describe('mock 导入的中性/负债归类', () => {
  it('还款走中性记录并归入本金还款，不计入普通收支', async () => {
    const item = await importOne('还款 150 元');

    expect(item.status).toBe('confirmed');
    expect(item.direction).toBe('expense');
    expect(item.category).toMatchObject({ name: '本金还款', kind: 'liability' });
    const normal = mockListTransactions({ limit: 20 });
    expect(normal.items.some((tx) => tx.id === item.transactionId)).toBe(false);
    const all = mockListTransactions({ entryType: 'all', limit: 50 });
    expect(all.items).toContainEqual(expect.objectContaining({ entryType: 'repayment' }));
  });

  it('贷款/借款走负债到账（loan）', async () => {
    const loan = await importOne('贷款 200 元');
    expect(loan.category).toMatchObject({ name: '贷款', kind: 'liability' });
    expect(loan.direction).toBe('income');

    const borrowing = await importOne('向朋友借款 100 元');
    expect(borrowing.category).toMatchObject({ name: '借款', kind: 'liability' });
    expect(borrowing.direction).toBe('income');

    const all = mockListTransactions({ entryType: 'loan', limit: 20 });
    expect(all.items.map((tx) => tx.id)).toEqual(
      expect.arrayContaining([loan.transactionId, borrowing.transactionId])
    );
  });

  it('利息走普通支出，不误标为负债', async () => {
    const item = await importOne('贷款利息 5 元');
    expect(item.direction).toBe('expense');
    expect(item.category).toMatchObject({ name: '贷款利息', kind: 'expense' });
  });

  it('方向已给出时仍按原文识别还款/贷款（对齐后端）', async () => {
    const repayment = await importOne('还款 150 元', { direction: 'expense' });
    expect(repayment.category).toMatchObject({ name: '本金还款', kind: 'liability' });
    expect(repayment.direction).toBe('expense');

    const loan = await importOne('贷款 200 元', { direction: 'income' });
    expect(loan.category).toMatchObject({ name: '贷款', kind: 'liability' });
    expect(loan.direction).toBe('income');
  });

  it('借出资金按普通支出处理，不记成贷款到账', async () => {
    const item = await importOne('贷款给朋友 500 元');
    expect(item.direction).toBe('expense');
    expect(item.category?.name).not.toBe('贷款');
    expect(item.category?.name).not.toBe('借款');

    const all = mockListTransactions({ entryType: 'all', limit: 50 });
    expect(all.items.find((tx) => tx.id === item.transactionId)?.entryType ?? 'normal').toBe('normal');
  });

  it('裸手续费不误判为贷款利息', async () => {
    const item = await importOne('提现手续费 5 元');
    expect(item.direction).toBe('expense');
    expect(item.category?.name).not.toBe('贷款利息');
  });

  it('无方向且无关键词时保留 MISSING_DIRECTION 追问', async () => {
    const item = await importOne('买了点东西');
    expect(item.status).toBe('pending_followup');
    expect(item.feedback).toContainEqual({
      field: 'direction',
      code: 'MISSING_DIRECTION',
      severity: 'blocking'
    });
  });
});
