import { afterEach, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import TransactionsView from './src/views/TransactionsView.vue';
import { appendMockTransaction } from './src/mock/db';
import { storeTransactions } from './src/mock/store';
import type { TransactionItem } from './src/types/contract';
import { allNodes, dispatch, mountUi, visibleText } from './test-support/app-renderer';

const APPENDED_IDS = ['tx_void_unmatched', 'tx_void_matched'];

/** 还原共享 mock store，避免同 worker 的其他列表/统计用例读到测试数据。 */
function removeAppendedTransactions(): void {
  for (const id of APPENDED_IDS) {
    const index = storeTransactions.findIndex(tx => tx.id === id);
    if (index >= 0) storeTransactions.splice(index, 1);
  }
}

const repayment = (id: string, matchedTransactionId: string | null): TransactionItem => ({
  id,
  direction: 'expense',
  amountCents: 15000,
  merchant: matchedTransactionId === null ? '花呗还款' : '已匹配还款',
  rawText: '在花呗还款150元',
  occurredAt: '2026-11-20T12:00:00+08:00',
  occurredDate: '2026-11-20',
  category: { id: 8, name: '其他', color: '#64748B' },
  categoryConfidence: null,
  sourceModality: 'text',
  sourceRef: null,
  status: 'confirmed',
  anomalyFlag: null,
  entryType: 'repayment',
  settledAt: null,
  matchedTransactionId,
});

afterEach(() => {
  removeAppendedTransactions();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('未匹配原账单的还款可在明细里直接作废，已匹配的还款保持只读', async () => {
  vi.stubEnv('VITE_USE_MOCK', 'true');
  vi.stubGlobal('confirm', () => true);
  appendMockTransaction(repayment('tx_void_unmatched', null));
  appendMockTransaction(repayment('tx_void_matched', 'tx_loan_1'));

  const mounted = mountUi(TransactionsView, {});
  try {
    await new Promise(resolve => setTimeout(resolve, 0));
    await nextTick();
    const row = (id: string) => allNodes(mounted.root).find(node => node.kind === 'details' && node.props['data-tx-id'] === id);
    expect(row('tx_void_unmatched')).toBeDefined();
    expect(visibleText(row('tx_void_unmatched')!)).toContain('作废');
    expect(visibleText(row('tx_void_matched')!)).not.toContain('作废');

    const voidButton = allNodes(row('tx_void_unmatched')!).find(node => node.kind === 'button' && visibleText(node) === '作废');
    await dispatch(voidButton!, 'click');
    await new Promise(resolve => setTimeout(resolve, 0));
    await nextTick();

    expect(row('tx_void_unmatched')).toBeUndefined();
    expect(row('tx_void_matched')).toBeDefined();
  } finally {
    mounted.unmount();
  }
});
