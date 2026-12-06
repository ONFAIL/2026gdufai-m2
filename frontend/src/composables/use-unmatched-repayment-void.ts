import { ref } from 'vue';
import { voidTransaction } from '../api';
import type { TransactionItem } from '../types/contract';

export interface UnmatchedRepaymentVoidDeps {
  /** 作废成功后刷新列表（含进度条与汇总）。 */
  refresh: () => Promise<void>;
  /** 401 时唤起登录弹窗。 */
  onUnauthorized: () => void;
}

/**
 * 账单明细里作废「未匹配原账单的还款」。
 * 已匹配原账单的还款与含已确认还款的负债原单仍由后端拦截。
 */
export function useUnmatchedRepaymentVoid(deps: UnmatchedRepaymentVoidDeps) {
  const voidingId = ref<string | null>(null);
  const actionError = ref<string | null>(null);

  const isVoidable = (tx: TransactionItem): boolean =>
    (tx.entryType ?? 'normal') === 'repayment' && !tx.matchedTransactionId && tx.status === 'confirmed';

  async function voidRepayment(tx: TransactionItem): Promise<void> {
    // 同一时刻只允许一条作废请求：另一条进行中的 finally 不能提前清掉当前行的禁用态。
    if (voidingId.value !== null) return;
    const confirmed = typeof globalThis.confirm === 'function'
      ? globalThis.confirm('作废这笔未匹配原账单的还款记录？作废后不计入收支与负债。')
      : true;
    if (!confirmed) return;
    actionError.value = null;
    voidingId.value = tx.id;
    try {
      await voidTransaction(tx.id);
      await deps.refresh();
    } catch (err) {
      const failure = err as { code?: string; message?: string };
      if (failure.code === 'UNAUTHORIZED') deps.onUnauthorized();
      else actionError.value = failure.message ?? '作废失败，请稍后重试。';
    } finally {
      voidingId.value = null;
    }
  }

  return { voidingId, actionError, isVoidable, voidRepayment };
}
