import { describe, expect, it } from 'vitest';
import { SQL_MODE_CASES } from './fixtures/sql-mode-cases';
import { parseMySqlQuery } from './parser';

// 既定の sql_mode ではエラーになるが、sql_mode を変えると書ける SQL は、エラーにしない。
// 読めない書き方は、SQL の誤りとは言わずに未対応と書く
describe('sql_mode を変えると書ける SQL', () => {
  const modeOf = (c: (typeof SQL_MODE_CASES)[number]) => c.add ?? `${c.remove} を外す`;

  it.each(SQL_MODE_CASES.filter((c) => !c.unsupported).map((c) => [modeOf(c), c.sql]))('%s: %s を受け付ける', (_mode, sql) => {
    const result = parseMySqlQuery(sql);
    expect(result.success ? '' : result.error.message).toBe('');
  });

  it.each(SQL_MODE_CASES.filter((c) => c.unsupported).map((c) => [modeOf(c), c.sql]))('%s: %s は未対応と書く', (_mode, sql) => {
    const result = parseMySqlQuery(sql);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain('対応していません');
  });
});
