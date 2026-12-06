import { describe, expect, it, vi } from 'vitest';
import { createCaptureFlow } from './src/composables/useCaptureFlow';
import { mockImportBatch } from './src/mock/import';
import { parseCaptureEdit } from './src/components/capture/capture-form';
import type { CaptureDraft, ImportBatch, ImportRecord } from '@gduf/capture-flow';

const sentAt = '2026-11-17T19:00:00+08:00';
const draft: CaptureDraft = {
  rawText: '虚构测试：午饭 24.5 元', amount: 24.5, merchant: null,
  direction: 'expense', occurredAt: '2026-11-16T12:00:00+08:00',
  modality: 'text', sourceRef: null, confidence: null,
};

function result(record: ImportRecord, status: 'confirmed' | 'pending_followup' | 'rejected' = 'confirmed') {
  return {
    recordId: record.recordId, status, transactionId: status === 'confirmed' ? `tx_${record.recordId}` : null,
    direction: record.direction, occurredAt: record.occurredAt, category: null, confidence: null,
    feedback: status === 'pending_followup' ? [{ field: 'amount', code: 'MISSING_AMOUNT', severity: 'blocking' }] : [],
  };
}

function setup(client: (batch: ImportBatch) => Promise<unknown>, isMock = true) {
  let counter = 0;
  return createCaptureFlow({ importBatch: client, newId: () => `ui-${++counter}`, isMock: () => isMock, now: () => sentAt });
}

describe('M1 确认界面流程适配', () => {
  it('仅修改金额不会截断识别时间的秒数，也不会覆盖其他未编辑字段', async () => {
    const client = vi.fn(async (batch: ImportBatch) => ({ batchId: batch.batchId, results: batch.records.map(record => result(record)) }));
    const flow = setup(client);
    const original = { ...draft, occurredAt: '2026-11-16T12:34:56+08:00', merchant: '虚构午餐店', confidence: 0.91 };
    flow.prepare([original]);
    const recordId = flow.snapshot.value.records[0]!.record.recordId;
    const edit = parseCaptureEdit('amount', '32.50');
    expect(edit).toEqual({ patch: { amount: 32.5 }, error: null });
    expect(flow.update(recordId, edit.patch!)).toBe(true);
    await flow.confirm();
    expect(client.mock.calls[0]?.[0].records[0]).toMatchObject({ ...original, amount: 32.5 });
  });

  it('编辑字段各自生成最小补丁，显式修改时间才归一化时间', () => {
    expect(parseCaptureEdit('merchant', '  虚构商户  ').patch).toEqual({ merchant: '虚构商户' });
    expect(parseCaptureEdit('merchant', '').patch).toEqual({ merchant: null });
    expect(parseCaptureEdit('direction', 'income').patch).toEqual({ direction: 'income' });
    expect(parseCaptureEdit('direction', null).patch).toEqual({ direction: null });
    expect(parseCaptureEdit('occurredAt', '2026-11-16T12:34:56').patch).toEqual({ occurredAt: '2026-11-16T12:34:56+08:00' });
    expect(parseCaptureEdit('occurredAt', '').patch).toEqual({ occurredAt: null });
  });

  it('无效输入不生成覆盖原值的补丁', () => {
    for (const [field, value] of [['amount', '12.345'], ['amount', '999999999999999999999'], ['occurredAt', '2026-02-31T12:00'], ['occurredAt', 'bad'], ['direction', 'unknown']] as const) {
      const edit = parseCaptureEdit(field, value);
      expect(edit.patch).toBeNull();
      expect(edit.error).toBeTruthy();
    }
  });

  it('草稿和修改不调用 M2，确认后按元与 +08:00 提交', async () => {
    const client = vi.fn(async (batch: ImportBatch) => ({ batchId: batch.batchId, results: batch.records.map(record => result(record)) }));
    const flow = setup(client);
    expect(flow.prepare([draft])).toBe(true);
    const first = flow.snapshot.value.records[0]!;
    flow.update(first.record.recordId, { amount: 32.5, merchant: '虚构咖啡店' });
    expect(client).not.toHaveBeenCalled();
    expect(flow.snapshot.value.phase).toBe('draft');
    await flow.confirm();
    const batch = client.mock.calls[0]![0];
    expect(batch.records[0]).toMatchObject({ amount: 32.5, merchant: '虚构咖啡店', sourceRef: null, userId: 'u_001' });
    expect(batch.records[0]?.occurredAt).toBe('2026-11-16T12:00:00+08:00');
    expect(flow.snapshot.value.phase).toBe('complete');
  });

  it('未注入可信上下文时阻止真实提交', async () => {
    const client = vi.fn(async () => ({}));
    const flow = setup(client, false);
    expect(flow.canPrepare.value).toBe(false);
    expect(flow.prepare([draft])).toBe(false);
    expect(flow.inputError.value).toContain('登录会话');
    await flow.confirm();
    expect(client).not.toHaveBeenCalled();
  });

  it('真实模式使用提供的身份，并阻止跨账号提交旧草稿', async () => {
    const client = vi.fn(async (batch: ImportBatch) => ({ batchId: batch.batchId, results: batch.records.map(record => result(record)) }));
    const flow = setup(client, false);
    const trusted = { sessionId: 's_verified', userId: 'u_verified', sentAt, chatAt: sentAt };
    flow.setContextProvider(() => trusted);
    expect(flow.prepare([draft])).toBe(true);
    flow.setContextProvider(() => ({ ...trusted, userId: 'u_other' }));
    await flow.confirm();
    expect(client).not.toHaveBeenCalled();
    expect(flow.inputError.value).toContain('会话已变化');
    flow.setContextProvider(() => trusted);
    await flow.confirm();
    expect(client.mock.calls[0]?.[0].records[0]?.userId).toBe('u_verified');
  });

  it('并发点击只发送一次，失败重试保留完全相同的载荷', async () => {
    let rejectFirst: (error: Error) => void = () => {};
    const client = vi.fn((batch: ImportBatch): Promise<unknown> => client.mock.calls.length === 1
      ? new Promise((_resolve, reject) => { rejectFirst = reject; })
      : Promise.resolve({ batchId: batch.batchId, results: batch.records.map(record => result(record)) }));
    const flow = setup(client);
    flow.prepare([draft]);
    const first = flow.confirm();
    const doubleClick = flow.confirm();
    await Promise.resolve();
    expect(client).toHaveBeenCalledTimes(1);
    rejectFirst(new Error('模拟网络断开'));
    await Promise.all([first, doubleClick]);
    expect(flow.snapshot.value.phase).toBe('retry');
    const submitted = JSON.stringify(client.mock.calls[0]?.[0]);
    expect(flow.update(flow.snapshot.value.records[0]!.record.recordId, { amount: 99 })).toBe(false);
    await flow.confirm();
    expect(JSON.stringify(client.mock.calls[1]?.[0])).toBe(submitted);
    expect(flow.snapshot.value.phase).toBe('complete');
  });

  it('批量部分完成后只重发待补充记录，保留其幂等键', async () => {
    const client = vi.fn(async (batch: ImportBatch) => ({
      batchId: batch.batchId,
      results: batch.records.map((record, index) => result(record, record.amount === null ? 'pending_followup' : index === 2 ? 'rejected' : 'confirmed')).reverse(),
    }));
    const flow = setup(client);
    flow.prepare([draft, { ...draft, amount: null }, { ...draft, rawText: '虚构退款样例' }]);
    await flow.confirm();
    expect(flow.snapshot.value.records.map(row => row.result?.status)).toEqual(['confirmed', 'pending_followup', 'rejected']);
    const pending = flow.snapshot.value.records[1]!;
    flow.update(pending.record.recordId, { amount: 18 });
    await flow.confirm();
    const resubmitted = client.mock.calls[1]![0].records;
    expect(resubmitted).toHaveLength(1);
    expect(resubmitted[0]).toMatchObject({ recordId: pending.record.recordId, idempotencyKey: pending.record.idempotencyKey, amount: 18 });
    expect(flow.snapshot.value.phase).toBe('complete');
  });

  it('现有 mock 能完成缺金额追问；测试与真实识别、入库无关', async () => {
    const flow = setup(mockImportBatch);
    flow.prepare([{ ...draft, amount: null }]);
    await flow.confirm();
    expect(flow.snapshot.value.phase).toBe('pending_followup');
    const pending = flow.snapshot.value.records[0]!;
    expect(pending.messages.some(message => message.code === 'MISSING_AMOUNT')).toBe(true);
    flow.update(pending.record.recordId, { amount: 18 });
    await flow.confirm();
    expect(flow.snapshot.value.records[0]?.result?.status).toBe('confirmed');
    expect(flow.snapshot.value.records[0]?.record.idempotencyKey).toBe(pending.record.idempotencyKey);
  });

  it('提交中不能放弃；失败后显式放弃只清本地状态，新草稿不复用旧幂等键', async () => {
    let reject!: (error: Error) => void;
    const client = vi.fn((_batch: ImportBatch) => new Promise<unknown>((_resolve, fail) => { reject = fail; }));
    const flow = setup(client);
    flow.prepare([draft]);
    const oldKey = flow.snapshot.value.records[0]!.record.idempotencyKey;
    const pending = flow.confirm(); await Promise.resolve();
    expect(flow.discard()).toBe(false);
    expect(flow.snapshot.value.phase).toBe('submitting');
    reject(new Error('虚构网络错误')); await pending;
    expect(flow.snapshot.value.phase).toBe('retry');
    expect(flow.discard()).toBe(true);
    expect(flow.snapshot.value).toMatchObject({ phase: 'empty', records: [], error: null });
    expect(client).toHaveBeenCalledTimes(1);
    expect(flow.prepare([draft])).toBe(true);
    expect(flow.snapshot.value.records[0]!.record.idempotencyKey).not.toBe(oldKey);
  });

  it('接受 M2 负债类别回执，不误判为收支方向无效', async () => {
    const client = vi.fn(async (batch: ImportBatch) => ({
      batchId: batch.batchId,
      results: batch.records.map(record => ({
        ...result(record), direction: 'income',
        category: { id: 12, name: '贷款', kind: 'liability' }
      }))
    }));
    const flow = setup(client);
    flow.prepare([{ ...draft, rawText: '在花呗贷款200元', amount: 200, merchant: '花呗', direction: 'income' }]);
    await flow.confirm();
    expect(flow.snapshot.value.phase).toBe('complete');
    expect(flow.snapshot.value.error).toBeNull();
    expect(flow.snapshot.value.records[0]?.result?.category?.kind).toBe('liability');
  });

  it('待追问记录修改方向后清除旧反馈并按新方向重发', async () => {
    let calls = 0;
    const client = vi.fn(async (batch: ImportBatch) => {
      calls += 1;
      return {
        batchId: batch.batchId,
        results: batch.records.map(record => calls === 1
          ? { ...result(record), status: 'pending_followup', transactionId: null,
              feedback: [{ field: 'direction', code: 'CATEGORY_KIND_MISMATCH', severity: 'blocking' }] }
          : { ...result(record), direction: 'income', category: { id: 12, name: '贷款', kind: 'liability' } })
      };
    });
    const flow = setup(client);
    flow.prepare([{ ...draft, rawText: '在花呗贷款200元', amount: 200, merchant: '花呗', direction: 'expense' }]);
    await flow.confirm();
    expect(flow.snapshot.value.phase).toBe('pending_followup');
    const recordId = flow.snapshot.value.records[0]!.record.recordId;
    expect(flow.snapshot.value.records[0]?.messages.some(message => message.field === 'direction')).toBe(true);
    expect(flow.update(recordId, { direction: 'income' })).toBe(true);
    expect(flow.snapshot.value.records[0]?.result?.direction).toBe('income');
    expect(flow.snapshot.value.records[0]?.messages.some(message => message.field === 'direction')).toBe(false);
    await flow.confirm();
    expect(client.mock.calls[1]?.[0].records[0]?.direction).toBe('income');
    expect(flow.snapshot.value.phase).toBe('complete');
  });
});
