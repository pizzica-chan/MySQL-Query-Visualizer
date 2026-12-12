import { describe, expect, it } from 'vitest';
import { assertParseInvariants } from './fixtures/parse-invariants';
import { collectConditionTypes, findCondition } from './fixtures/sql-cases';
import {
  parseMySqlQuery,
  UNION_SAMPLE_SQL,
  SAMPLE_SQL,
  UPDATE_SAMPLE_SQL,
  DELETE_SAMPLE_SQL,
} from './parser';
import { collectAllNestedQueries, countNestedItems, hasUnion } from './query-utils';

describe('UNION / サブクエリ', () => {
  it('UNION_SAMPLE_SQL を全ブランチ解析する', () => {
    const result = parseMySqlQuery(UNION_SAMPLE_SQL);
    expect(result.success).toBe(true);
    if (!result.success) return;

    expect(hasUnion(result.query)).toBe(true);
    expect(result.query.unionBranches?.length).toBe(3);
    expect(result.query.unionBranches?.[1]?.operator).toBe('UNION ALL');
    expect(result.query.unionBranches?.[2]?.operator).toBe('UNION');
    expect(() => assertParseInvariants(result.query)).not.toThrow();
  });

  it('各 UNION ブランチは独立した ParsedQuery を持つ', () => {
    const result = parseMySqlQuery(UNION_SAMPLE_SQL);
    expect(result.success).toBe(true);
    if (!result.success) return;

    const branches = result.query.unionBranches ?? [];
    const tableSets = branches.map((b) => b.query.tables.map((t) => t.table).join(','));
    expect(tableSets[0]).toBe('users,orders,order_items,products');
    expect(tableSets[1]).toContain('archived_users');
    expect(tableSets[2]).toContain('guest_users');
    expect(branches[0]?.query.joins.length).toBeGreaterThanOrEqual(3);
    expect(branches[1]?.query.tables.some((t) => t.isDerived)).toBe(true);
    expect(new Set(branches.map((b) => b.id)).size).toBe(3);
  });

  it('IN (SELECT ...) のサブクエリを展開する', () => {
    const result = parseMySqlQuery(
      'SELECT id FROM users u WHERE u.id IN (SELECT user_id FROM orders WHERE total > 100)',
    );
    expect(result.success).toBe(true);
    if (!result.success) return;

    const inNode = findCondition(result.query.where, (n) => n.type === 'in');
    expect(inNode?.nestedQuery).toBeDefined();
    expect(inNode?.nestedQuery?.tables[0]?.table).toBe('orders');
    expect(inNode?.nestedQuery?.where).toBeDefined();
  });

  it('NOT IN (SELECT ...) のサブクエリを展開する', () => {
    const result = parseMySqlQuery(
      'SELECT id FROM users WHERE id NOT IN (SELECT user_id FROM banned_users)',
    );
    expect(result.success).toBe(true);
    if (!result.success) return;

    const inNode = findCondition(
      result.query.where,
      (n) => n.type === 'in' && n.operator === 'NOT IN',
    );
    expect(inNode?.nestedQuery?.tables[0]?.table).toBe('banned_users');
  });

  it('EXISTS サブクエリを展開する', () => {
    const result = parseMySqlQuery(
      'SELECT id FROM users u WHERE EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id)',
    );
    expect(result.success).toBe(true);
    if (!result.success) return;

    const nested = collectAllNestedQueries(result.query);
    expect(nested.length).toBeGreaterThanOrEqual(1);
    expect(nested.some((q) => q.tables.some((t) => t.table === 'orders'))).toBe(true);
  });

  it('NOT EXISTS サブクエリを展開する', () => {
    const result = parseMySqlQuery(
      'SELECT id FROM users u WHERE NOT EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id)',
    );
    expect(result.success).toBe(true);
    if (!result.success) return;

    const ex = findCondition(
      result.query.where,
      (n) => n.type === 'exists' && n.label.toUpperCase().includes('NOT'),
    );
    expect(ex?.nestedQuery?.tables[0]?.table).toBe('orders');
  });

  it('スカラー比較サブクエリを展開する', () => {
    const result = parseMySqlQuery(
      'SELECT id FROM users WHERE score = (SELECT MAX(score) FROM users)',
    );
    expect(result.success).toBe(true);
    if (!result.success) return;

    const sq = findCondition(result.query.where, (n) => n.type === 'subquery');
    expect(sq?.operator).toBe('=');
    expect(sq?.nestedQuery?.columns.some((c) => c.expression.includes('MAX'))).toBe(true);
  });

  it('派生テーブルを展開する', () => {
    const result = parseMySqlQuery(
      'SELECT * FROM (SELECT id FROM users) t JOIN orders o ON o.uid = t.id',
    );
    expect(result.success).toBe(true);
    if (!result.success) return;

    const derived = result.query.tables.find((t) => t.isDerived);
    expect(derived).toBeDefined();
    expect(derived?.derivedQuery?.tables[0]?.table).toBe('users');
    expect(result.query.joins).toHaveLength(1);
  });

  it('UNION ブランチ内の NOT EXISTS も収集する', () => {
    const result = parseMySqlQuery(UNION_SAMPLE_SQL);
    expect(result.success).toBe(true);
    if (!result.success) return;

    const nested = collectAllNestedQueries(result.query);
    expect(nested.some((q) => q.tables.some((t) => t.table === 'orders'))).toBe(true);

    const branch2 = result.query.unionBranches?.[2]?.query;
    expect(collectConditionTypes(branch2?.where)).toContain('exists');
  });

  it('全サンプル SQL が UNION/サブクエリ検出可能', () => {
    const samples = [
      { sql: SAMPLE_SQL, expectUnion: false, expectSubqueries: true },
      { sql: UPDATE_SAMPLE_SQL, expectUnion: false, expectSubqueries: false },
      { sql: DELETE_SAMPLE_SQL, expectUnion: false, expectSubqueries: false },
      { sql: UNION_SAMPLE_SQL, expectUnion: true, expectSubqueries: true },
    ];

    for (const { sql, expectUnion, expectSubqueries } of samples) {
      const result = parseMySqlQuery(sql);
      expect(result.success).toBe(true);
      if (!result.success) continue;
      expect(hasUnion(result.query)).toBe(expectUnion);
      if (expectSubqueries) {
        expect(collectAllNestedQueries(result.query).length).toBeGreaterThan(0);
      }
      expect(() => assertParseInvariants(result.query)).not.toThrow();
    }
  });

  it('countNestedItems が UNION サンプルで正しい数を返す', () => {
    const result = parseMySqlQuery(UNION_SAMPLE_SQL);
    expect(result.success).toBe(true);
    if (!result.success) return;

    const { unions, subqueries } = countNestedItems(result.query);
    expect(unions).toBe(3);
    expect(subqueries).toBeGreaterThanOrEqual(1);
  });
});

describe('UNION のサブクエリの要約', () => {
  function whereLabel(sql: string): string {
    const result = parseMySqlQuery(sql);
    if (!result.success) throw new Error(result.error.message);
    return result.query.where!.label;
  }

  it('IN のサブクエリが UNION ALL なら、2 本目のブランチの表も要約に出す', () => {
    expect(
      whereLabel('SELECT id FROM users WHERE id IN (SELECT user_id FROM orders UNION ALL SELECT user_id FROM returns WHERE kind = 1)'),
    ).toBe('id IN (SELECT 1列 FROM orders UNION ALL SELECT 1列 FROM returns)');
  });

  it('3 本のブランチと、演算子の違い（UNION・UNION ALL）をそのまま出す', () => {
    expect(
      whereLabel('SELECT id FROM users WHERE id IN (SELECT a FROM x UNION SELECT b FROM y UNION ALL SELECT c FROM z)'),
    ).toBe('id IN (SELECT 1列 FROM x UNION SELECT 1列 FROM y UNION ALL SELECT 1列 FROM z)');
  });

  it('EXISTS・比較の右辺・NOT IN でも、2 本目のブランチを出す', () => {
    expect(whereLabel('SELECT 1 FROM t WHERE EXISTS (SELECT 1 FROM a UNION SELECT 1 FROM b)')).toContain('UNION SELECT 1列 FROM b');
    expect(whereLabel('SELECT 1 FROM t WHERE x = (SELECT max(v) FROM a UNION SELECT 1 FROM b LIMIT 1)')).toContain('UNION SELECT 1列 FROM b');
    expect(whereLabel('SELECT 1 FROM t WHERE x NOT IN (SELECT v FROM a UNION ALL SELECT w FROM b)')).toContain('UNION ALL SELECT 1列 FROM b');
  });

  it('SELECT 列と UPDATE の SET の右辺のサブクエリでも、2 本目のブランチを出す', () => {
    const select = parseMySqlQuery('SELECT (SELECT v FROM a UNION SELECT w FROM b LIMIT 1) AS x FROM t');
    if (!select.success) throw new Error(select.error.message);
    expect(select.query.columns[0]!.expression).toContain('UNION SELECT 1列 FROM b');

    const update = parseMySqlQuery('UPDATE t SET x = (SELECT v FROM a UNION SELECT w FROM b LIMIT 1) WHERE id = 1');
    if (!update.success) throw new Error(update.error.message);
    expect(update.query.setClauses![0]!.value).toContain('UNION SELECT 1列 FROM b');
  });

  it('UNION でないサブクエリの要約は変わらない', () => {
    expect(whereLabel('SELECT id FROM users WHERE id IN (SELECT user_id FROM orders o JOIN items i ON i.id = o.item_id)')).toBe(
      'id IN (SELECT 1列 FROM orders)',
    );
  });
});
