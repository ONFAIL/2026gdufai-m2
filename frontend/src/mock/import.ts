import type {
  CategoryItem,
  Direction,
  FeedbackItem,
  ImportBatch,
  ImportRecord,
  ImportResult,
  ImportResultItem,
} from '../types/contract';
import { normalizeIsoOffset, toDateKey } from '../utils/datetime';
import { yuanToCents } from '../utils/money';
import { appendMockTransaction } from './db';
import { MOCK_CATEGORIES } from './data';
import {
  confirmedByIdempotencyKey,
  evaluateRefund,
  findCategoryByNameAndKind,
  followupRoundByKey,
  nextMockTransactionId,
} from './refund';

type NeutralIntent = 'repayment' | 'loan' | 'interest';
const NEUTRAL_REPAYMENT = /还款|还贷|偿还|还借|还花呗|还白条|还信用卡|分期还/;
const NEUTRAL_LOAN = /贷款|借款|网贷|放款|下款|借入|借到|借钱/;
const LOAN_LENDING_OUT = /(借给|借出|借款给|借钱给|贷款给|放款给|贷给|放贷给)(?!我)/;
const LOAN_COST =
  /(?:贷款|借款|借呗|花呗|信用卡)[^，。；\n]{0,8}(?:利息|手续费|服务费|咨询费|评估费|担保费|管理费)|(?:利息|手续费|服务费|咨询费|评估费|担保费|管理费)[^，。；\n]{0,8}(?:贷款|借款)/;
/** 按原文识别中性/负债意图，对齐后端 detectSpecialEntry 不看 direction 的口径。 */
function detectNeutralIntent(record: ImportRecord): NeutralIntent | null {
  const text = record.rawText;
  if (LOAN_LENDING_OUT.test(text)) return null;
  if (NEUTRAL_REPAYMENT.test(text)) return 'repayment';
  if (LOAN_COST.test(text)) return 'interest';
  if (NEUTRAL_LOAN.test(text)) return 'loan';
  return null;
}

function findMockCategoryByName(name: string): CategoryItem | null {
  for (const cat of MOCK_CATEGORIES) if (cat.name === name) return cat;
  return null;
}

/** 中性/负债意图对应的类别：还款→本金还款、贷款→贷款、借款→借款、利息→贷款利息。 */
function resolveNeutralCategory(intent: NeutralIntent, record: ImportRecord): CategoryItem | null {
  if (intent === 'repayment') return findMockCategoryByName('本金还款');
  if (intent === 'interest') return findMockCategoryByName('贷款利息');
  const isLoan = /贷款|网贷|放款|下款/.test(record.rawText);
  return findMockCategoryByName(isLoan ? '贷款' : '借款');
}

function inferDirection(record: ImportRecord): Direction | null {
  if (record.direction !== null) return record.direction;
  const text = record.rawText;
  if (LOAN_LENDING_OUT.test(text)) return 'expense';
  if (/还款|还贷|偿还|还借款|还本金|利息|手续费/.test(text)) return 'expense';
  if (/贷款|借款|网贷|放款|下款|借入|借到|借钱/.test(text)) return 'income';
  return null;
}

function inferCategory(record: ImportRecord, dir: Direction): CategoryItem {
  const text = `${record.merchant ?? ''} ${record.rawText}`;
  if (dir === 'income') {
    return findCategoryByNameAndKind('工资', 'income');
  }
  if (text.includes('地铁') || text.includes('打车') || text.includes('公交')) {
    return findCategoryByNameAndKind('交通', 'expense');
  }
  if (text.includes('书') || text.includes('课')) {
    return findCategoryByNameAndKind('教育', 'expense');
  }
  if (text.includes('超市') || text.includes('买')) {
    return findCategoryByNameAndKind('购物', 'expense');
  }
  return findCategoryByNameAndKind('餐饮', 'expense');
}

function evaluateRecord(record: ImportRecord): ImportResultItem {
  const existing = confirmedByIdempotencyKey.get(record.idempotencyKey);
  if (existing) {
    return {
      ...existing,
      recordId: record.recordId,
      status: 'duplicate',
      feedback: [{ field: null, code: 'DUPLICATE_RECORD', severity: 'warning' }],
    };
  }

  const normalizedOccurredAt = normalizeIsoOffset(record.occurredAt);
  const amountMissing = record.amount === null || record.amount <= 0;
  const isRefund = record.rawText.includes('退款');

  // 退款走契约 §1.8 显式原单匹配；金额/时间不全时先按普通追问补齐。
  if (isRefund && record.amount !== null && record.amount > 0 && normalizedOccurredAt) {
    return evaluateRefund(record, record.amount, normalizedOccurredAt);
  }

  const feedback: FeedbackItem[] = [];
  const neutralIntent = isRefund ? null : detectNeutralIntent(record);
  const effectiveDirection: Direction | null =
    neutralIntent === null
      ? inferDirection(record)
      : neutralIntent === 'loan'
        ? 'income'
        : 'expense';
  if (!isRefund && neutralIntent === null && effectiveDirection === null) {
    feedback.push({ field: 'direction', code: 'MISSING_DIRECTION', severity: 'blocking' });
  }
  if (amountMissing) {
    feedback.push({ field: 'amount', code: 'MISSING_AMOUNT', severity: 'blocking' });
  }
  if (!normalizedOccurredAt) {
    feedback.push({ field: 'occurredAt', code: 'MISSING_TIME', severity: 'blocking' });
  }

  const cat =
    (neutralIntent === null ? null : resolveNeutralCategory(neutralIntent, record)) ??
    inferCategory(record, effectiveDirection ?? 'expense');
  const categoryRef = { id: cat.id, name: cat.name, kind: cat.kind };
  const entryType =
    neutralIntent === 'repayment' ? 'repayment' : neutralIntent === 'loan' ? 'loan' : 'normal';

  if (feedback.length > 0) {
    const nextRound = (followupRoundByKey.get(record.idempotencyKey) ?? 0) + 1;
    followupRoundByKey.set(record.idempotencyKey, nextRound);
    if (nextRound >= 3) {
      return {
        recordId: record.recordId,
        status: 'rejected',
        transactionId: null,
        direction: effectiveDirection ?? 'expense',
        occurredAt: normalizedOccurredAt,
        category: categoryRef,
        confidence: record.confidence,
        feedback,
      };
    }
    return {
      recordId: record.recordId,
      status: 'pending_followup',
      transactionId: null,
      direction: effectiveDirection ?? 'expense',
      occurredAt: normalizedOccurredAt,
      category: categoryRef,
      confidence: record.confidence,
      feedback,
    };
  }

  const txId = nextMockTransactionId();
  const amountCents = yuanToCents(String(record.amount)) ?? 0;
  const finalOccurredAt = normalizedOccurredAt as string;
  appendMockTransaction({
    id: txId,
    entryType,
    matchedTransactionId: null,
    settledAt: null,
    direction: effectiveDirection ?? 'expense',
    amountCents,
    merchant: record.merchant,
    rawText: record.rawText,
    occurredAt: finalOccurredAt,
    occurredDate: toDateKey(finalOccurredAt),
    category: { id: cat.id, name: cat.name, color: cat.color, icon: cat.icon },
    categoryConfidence: record.confidence ?? 0.9,
    sourceModality: record.modality,
    sourceRef: record.sourceRef,
    status: 'confirmed',
    anomalyFlag: false,
  });

  const confirmedItem: ImportResultItem = {
    recordId: record.recordId,
    status: 'confirmed',
    transactionId: txId,
    direction: effectiveDirection ?? 'expense',
    occurredAt: finalOccurredAt,
    category: categoryRef,
    confidence: record.confidence ?? 0.9,
    feedback: record.merchant ? [] : [{ field: 'merchant', code: 'MERCHANT_DEFAULTED', severity: 'warning' }],
  };
  confirmedByIdempotencyKey.set(record.idempotencyKey, confirmedItem);
  followupRoundByKey.delete(record.idempotencyKey);
  return confirmedItem;
}

/**
 * 模拟多模态批次入站状态机（对齐契约反馈码、duplicate 成功复用及满 3 轮永久 rejected）。
 * @param batch 入站请求批次
 */
export async function mockImportBatch(batch: ImportBatch): Promise<ImportResult> {
  const results: ImportResultItem[] = [];
  for (const record of batch.records) {
    results.push(evaluateRecord(record));
  }
  return {
    batchId: batch.batchId,
    results,
  };
}
