import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.ts';
import type { AppConfig } from '../../src/config/index.ts';
import { openDatabase } from '../../src/db/client.ts';
import { seedCategories } from '../../src/db/seed/categories.ts';

const USER = 'u_001';
const OTHER_USER = 'u_other';

const config: AppConfig = {
  port: 0,
  nodeEnv: 'test',
  databasePath: ':memory:',
  uploadDir: './uploads',
  authToken: null,
  demoUserId: USER
};

const db = openDatabase(':memory:');
seedCategories(db);
const app = buildApp({ config, db });

for (const userId of [USER, OTHER_USER]) {
  db.prepare('INSERT OR IGNORE INTO users (id, nickname, created_at) VALUES (?, ?, ?)').run(
    userId,
    userId,
    '2026-11-01T00:00:00+08:00'
  );
}

interface SeedTx {
  id: string;
  userId?: string;
  direction: 'expense' | 'income';
  amountCents: number;
  categoryId: number;
  entryType: 'normal' | 'loan' | 'repayment';
  matchedTransactionId?: string | null;
  principalCents?: number | null;
  status?: 'confirmed' | 'void';
}

function insertTx(tx: SeedTx): void {
  db.prepare(
    `INSERT INTO transactions
       (id, user_id, direction, direction_source, amount_cents, merchant, note, occurred_at, occurred_date,
        time_source, chat_at, category_id, category_source, category_confidence, status, source_modality,
        source_ref, anomaly_flag, idempotency_key, created_at, updated_at, entry_type, matched_transaction_id,
        principal_cents)
     VALUES (?, ?, ?, 'category', ?, '测试商户', NULL, ?, ?, 'explicit', NULL, ?, 'rule', 0.9, ?,
             'text', NULL, 0, ?, ?, ?, ?, ?, ?)`
  ).run(
    tx.id,
    tx.userId ?? USER,
    tx.direction,
    tx.amountCents,
    '2026-11-20T12:00:00+08:00',
    '2026-11-20',
    tx.categoryId,
    tx.status ?? 'confirmed',
    `key_${tx.id}`,
    '2026-11-20T00:00:00+08:00',
    '2026-11-20T00:00:00+08:00',
    tx.entryType,
    tx.matchedTransactionId ?? null,
    tx.principalCents ?? null
  );
}

// 未结清贷款 1000 元 + 已匹配还款 400 元 + 一条未匹配原账单的还款 150 元。
insertTx({ id: 'tx_loan_open', direction: 'income', amountCents: 100000, categoryId: 12, entryType: 'loan' });
insertTx({ id: 'tx_repay_matched', direction: 'expense', amountCents: 40000, categoryId: 17, entryType: 'repayment', matchedTransactionId: 'tx_loan_open', principalCents: 40000 });
insertTx({ id: 'tx_repay_unmatched', direction: 'expense', amountCents: 15000, categoryId: 17, entryType: 'repayment', matchedTransactionId: null });
// 另一个用户的未匹配还款：用于验证 user_id 隔离，而不是「id 不存在」。
insertTx({ id: 'tx_repay_row_other', userId: OTHER_USER, direction: 'expense', amountCents: 15000, categoryId: 17, entryType: 'repayment', matchedTransactionId: null });

afterAll(async () => {
  await app.close();
  db.close();
});

describe('未匹配原账单的还款可作废', () => {
  it('作废未匹配还款：200、幂等、从明细消失且统计与负债余额不变', async () => {
    const before = await app.inject({ method: 'GET', url: '/api/stats?dimension=month&month=2026-11' });
    const beforeLiability = await app.inject({ method: 'GET', url: '/api/stats/liability-balance' });
    expect(before.statusCode).toBe(200);
    expect(beforeLiability.statusCode).toBe(200);

    const first = await app.inject({ method: 'POST', url: '/api/transactions/tx_repay_unmatched/void' });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ id: 'tx_repay_unmatched', status: 'void' });
    const again = await app.inject({ method: 'POST', url: '/api/transactions/tx_repay_unmatched/void' });
    expect(again.statusCode).toBe(200);

    const after = await app.inject({ method: 'GET', url: '/api/stats?dimension=month&month=2026-11' });
    const afterLiability = await app.inject({ method: 'GET', url: '/api/stats/liability-balance' });
    // generatedAt/asOf 是响应时刻，跨秒/跨天会变化，比较业务字段即可
    const { generatedAt: _beforeGeneratedAt, ...beforeStats } = before.json() as { generatedAt: string };
    const { generatedAt: _afterGeneratedAt, ...afterStats } = after.json() as { generatedAt: string };
    expect(afterStats).toEqual(beforeStats);
    const { asOf: _beforeAsOf, ...beforeBalance } = beforeLiability.json() as { asOf: string };
    const { asOf: _afterAsOf, ...afterBalance } = afterLiability.json() as { asOf: string };
    expect(afterBalance).toEqual(beforeBalance);

    const list = await app.inject({ method: 'GET', url: '/api/transactions?entryType=all&limit=50' });
    const ids = (list.json() as { items: { id: string }[] }).items.map(item => item.id);
    expect(ids).not.toContain('tx_repay_unmatched');
    expect(ids).toContain('tx_repay_matched');
  });

  it('已匹配原账单的还款仍拒绝作废', async () => {
    const response = await app.inject({ method: 'POST', url: '/api/transactions/tx_repay_matched/void' });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'INVALID_QUERY_PARAM', field: 'entryType' } });
  });

  it('已有已确认还款的贷款原单仍拒绝作废', async () => {
    const response = await app.inject({ method: 'POST', url: '/api/transactions/tx_loan_open/void' });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'INVALID_QUERY_PARAM', field: 'entryType' } });
  });

  it('其他用户的未匹配还款作废返回 404', async () => {
    const response = await app.inject({ method: 'POST', url: '/api/transactions/tx_repay_row_other/void' });
    expect(response.statusCode).toBe(404);
    // 记录仍在另一用户名下，未被本次请求改动。
    const row = db.prepare('SELECT user_id, status FROM transactions WHERE id = ?').get('tx_repay_row_other') as { user_id: string; status: string };
    expect(row).toEqual({ user_id: OTHER_USER, status: 'confirmed' });
  });
});
