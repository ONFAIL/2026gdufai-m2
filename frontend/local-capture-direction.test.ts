import { expect, it } from 'vitest';
import { parseLocalCaptureText } from './src/utils/local-capture-parser';

const anchor = '2026-11-16';

it('本地解析把贷款/借款到账记为收入', () => {
  for (const text of ['在某平台贷款200元', '向朋友借款 500 元', '借到 500 元', '借给我 500 元']) {
    expect(parseLocalCaptureText(text, anchor).direction).toBe('income');
  }
});

it('本地解析把还贷/利息/借出记为支出', () => {
  for (const text of [
    '还贷款 200 元', '借款利息 50 元', '借给朋友 500 元', '贷款给朋友 500 元',
    '贷款咨询费 200 元', '贷款服务费 200 元', '贷款评估费 200 元',
    '贷款担保费 200 元', '贷款管理费 200 元',
  ]) {
    expect(parseLocalCaptureText(text, anchor).direction).toBe('expense');
  }
});

it('利息收入保留收入', () => {
  for (const text of ['借款利息收入 50 元', '利息收益 50 元', '利息所得 50 元']) {
    expect(parseLocalCaptureText(text, anchor).direction).toBe('income');
  }
});

it('服务费/咨询费收入保留收入', () => {
  for (const text of ['服务费收入 500 元', '咨询费收入 500 元', '管理费收入 500 元']) {
    expect(parseLocalCaptureText(text, anchor).direction).toBe('income');
  }
});
