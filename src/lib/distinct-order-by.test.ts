import { describe, expect, it } from 'vitest';
import { DISTINCT_ORDER_BY_ACCEPTED, DISTINCT_ORDER_BY_ERRORS } from './fixtures/distinct-order-by-cases';
import { parseMySqlQuery } from './parser';

describe('DISTINCT の SELECT の、SELECT の列に無い列での ORDER BY', () => {
  it.each(DISTINCT_ORDER_BY_ERRORS)('%s はエラーにする', (sql, column) => {
    const result = parseMySqlQuery(sql);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain(`「${column}」は SELECT の列に無いので`);
    expect(sql.slice(result.error.span!.start, result.error.span!.end)).toBe(column);
  });

  it.each(DISTINCT_ORDER_BY_ACCEPTED)('%s は受け付ける', (sql) => {
    const result = parseMySqlQuery(sql);
    expect(result.success ? '' : result.error.message).toBe('');
  });
});
