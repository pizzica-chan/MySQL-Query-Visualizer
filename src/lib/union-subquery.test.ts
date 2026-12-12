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

describe('括弧で囲んだ SELECT の集合演算を、さらに括弧の中に書いた形', () => {
  function errorOf(sql: string) {
    const result = parseMySqlQuery(sql);
    if (result.success) throw new Error(`解析できてしまった: ${sql}`);
    return result.error;
  }

  it.each([
    ['IN', 'SELECT id FROM users WHERE id IN ((SELECT a FROM x) UNION (SELECT b FROM y))', 'UNION'],
    ['NOT IN と UNION ALL', 'SELECT id FROM users WHERE id NOT IN ((SELECT a FROM x) UNION ALL (SELECT b FROM y))', 'UNION ALL'],
    ['= ANY', 'SELECT id FROM users WHERE id = ANY ((SELECT a FROM x) UNION (SELECT b FROM y))', 'UNION'],
    ['比較の右辺', 'SELECT id FROM users WHERE id = ((SELECT a FROM x) UNION (SELECT b FROM y) LIMIT 1)', 'UNION'],
    ['SELECT 列', 'SELECT a, ((SELECT a FROM x) INTERSECT (SELECT b FROM y) LIMIT 1) AS v FROM t', 'INTERSECT'],
    ['UPDATE の SET', 'UPDATE users SET v = ((SELECT a FROM x) EXCEPT (SELECT b FROM y) LIMIT 1)', 'EXCEPT'],
    ['DELETE の WHERE', 'DELETE FROM users WHERE id IN ((SELECT a FROM x) UNION (SELECT b FROM y))', 'UNION'],
    ['JOIN の ON', 'SELECT * FROM t JOIN u ON u.a IN ((SELECT a FROM x) UNION (SELECT b FROM y))', 'UNION'],
  ])('%s: 構文の誤りではなく、未対応と書き、演算子の語を指す', (_label, sql, keyword) => {
    const error = errorOf(sql);
    expect(error.message).toContain(`式の中のサブクエリで、括弧で囲んだ SELECT を「${keyword}」でつなぐ書き方`);
    expect(error.message).toContain('には対応していません');
    expect(error.message).not.toContain('構文を解釈できません');
    expect(sql.slice(error.span!.start, error.span!.end)).toBe(keyword);
  });

  it.each([
    ['FROM', 'SELECT * FROM (((SELECT a FROM x) UNION (SELECT b FROM y))) d'],
    ['FROM のカンマの後ろ', 'SELECT * FROM t, (((SELECT a FROM x) UNION (SELECT b FROM y))) d'],
    ['LEFT JOIN', 'SELECT * FROM t LEFT JOIN (((SELECT a FROM x) UNION (SELECT b FROM y))) d ON d.a = t.a'],
  ])('%s の派生テーブルで括弧を重ねたときは、派生テーブルの書き方として案内する', (_label, sql) => {
    const message = errorOf(sql).message;
    expect(message).toContain('FROM の派生テーブルで');
    expect(message).toContain('外側の括弧を 1 組にすると解析できます');
    // 案内どおりに外側の括弧を 1 組にすると読める
    expect(parseMySqlQuery(sql.replace('(((', '((').replace(')))', '))')).success).toBe(true);
  });

  it('サブクエリの中の WHERE では、外側の FROM に引きずられず、式の書き方として案内する', () => {
    expect(
      errorOf('SELECT * FROM t WHERE t.a IN (SELECT a FROM u WHERE u.k = (((SELECT a FROM x) UNION (SELECT b FROM y) LIMIT 1)))').message,
    ).toContain('式の中のサブクエリで');
  });

  it('同じ文字が文字列の中にあるだけなら、この案内を出さない', () => {
    expect(errorOf("SELECT id FROM users WHERE note = '((SELECT x) UNION' AND id IN (1 UNION 2)").message).not.toContain('対応していません');
  });

  it('パーサーが読める形（EXISTS、括弧 1 組の派生テーブル、文の最上位）は、そのまま解析する', () => {
    for (const sql of [
      'SELECT id FROM users WHERE EXISTS ((SELECT a FROM x) UNION (SELECT b FROM y))',
      'SELECT * FROM ((SELECT a FROM x) UNION (SELECT b FROM y)) d',
      '(SELECT a FROM x) UNION ALL (SELECT b FROM y)',
    ]) {
      expect(parseMySqlQuery(sql).success, sql).toBe(true);
    }
  });
});

describe('括弧の無い集合演算を、括弧 2 組以上で囲んだ形', () => {
  function derivedOf(sql: string) {
    const result = parseMySqlQuery(sql);
    if (!result.success) throw new Error(`${sql}\n${result.error.message}`);
    const derived = result.query.tables.find((table) => table.derivedQuery);
    if (!derived) throw new Error(`派生テーブルが無い: ${sql}`);
    return derived;
  }

  it.each([
    ['FROM', 'SELECT * FROM ((SELECT a FROM x UNION SELECT b FROM y)) d'],
    ['括弧 3 組', 'SELECT * FROM (((SELECT a FROM x UNION SELECT b FROM y))) d'],
    ['空白を挟んだ括弧と AS', 'SELECT * FROM ( ( SELECT a FROM x UNION SELECT b FROM y ) ) AS d WHERE d.a > 1'],
    ['JOIN', 'SELECT * FROM t JOIN ((SELECT a FROM x UNION SELECT b FROM y)) d ON d.a = t.a'],
    ['LEFT JOIN', 'SELECT * FROM t LEFT JOIN ((SELECT a FROM x UNION SELECT b FROM y)) d ON d.a = t.a'],
    ['カンマ結合と UNION ALL', 'SELECT * FROM t, ((SELECT a FROM x UNION ALL SELECT b FROM y)) d'],
    ['UPDATE', 'UPDATE t JOIN ((SELECT a FROM x UNION SELECT b FROM y)) d ON d.a = t.a SET t.v = 1'],
    ['DELETE', 'DELETE t FROM t JOIN ((SELECT a FROM x UNION SELECT b FROM y)) d ON d.a = t.a'],
  ])('%s: 派生テーブルの 2 本目のブランチの表も読む', (_label, sql) => {
    const derived = derivedOf(sql);
    expect(derived.derivedQuery!.unionBranches).toHaveLength(2);
    expect(derived.derivedQuery!.unionBranches![1]!.query.tables.map((table) => table.table)).toEqual(['y']);
    // 派生テーブルの範囲は、いちばん外側の括弧から別名まで
    expect(sql.slice(derived.sourceSpan!.start, derived.sourceSpan!.end)).toMatch(/^\(\s*\(.*\)\s*\)( AS)? d$/);
  });

  it('後ろの ORDER BY と LIMIT は、集合演算の結果全体に掛かるものとして読む', () => {
    const derived = derivedOf('SELECT * FROM ((SELECT a FROM x UNION SELECT b FROM y) ORDER BY 1 LIMIT 2) d');
    expect(derived.derivedQuery!.unionBranches).toHaveLength(2);
    expect(derived.derivedQuery!.unionTail?.limit).toBe('2');
  });

  it.each([
    ['IN', 'SELECT id FROM users WHERE id IN ((SELECT a FROM x UNION SELECT b FROM y))'],
    ['EXISTS', 'SELECT id FROM users WHERE EXISTS ((SELECT a FROM x UNION SELECT b FROM y))'],
    ['比較の右辺', 'SELECT id FROM users WHERE id = ((SELECT a FROM x UNION SELECT b FROM y LIMIT 1))'],
    ['IN と後ろの ORDER BY', 'SELECT id FROM users WHERE id IN ((SELECT a FROM x UNION SELECT b FROM y) ORDER BY 1)'],
  ])('式の中の %s でも、2 本目のブランチの表を読む', (_label, sql) => {
    const result = parseMySqlQuery(sql);
    if (!result.success) throw new Error(result.error.message);
    expect(result.query.where?.label).toContain('UNION SELECT 1列 FROM y');
  });

  it('WITH の AS の後ろでも、2 本目のブランチの表を読む', () => {
    const result = parseMySqlQuery('WITH c AS ((SELECT a FROM x UNION SELECT b FROM y)) SELECT * FROM c');
    if (!result.success) throw new Error(result.error.message);
    expect(result.query.ctes?.[0]?.query?.unionBranches?.[1]?.query.tables.map((table) => table.table)).toEqual(['y']);
  });

  it('関数の引数の括弧（COALESCE((…))）と、文字列の中の括弧は外さない', () => {
    for (const sql of [
      'SELECT COALESCE(((SELECT a FROM x UNION SELECT b FROM y LIMIT 1)), 0) FROM t',
      "SELECT * FROM ((SELECT a FROM x WHERE n = '(' UNION SELECT b FROM y)) d",
    ]) {
      expect(parseMySqlQuery(sql).success, sql).toBe(true);
    }
  });

  it('サロゲートペアの文字があっても、派生テーブルの範囲がずれない', () => {
    const sql = "SELECT * FROM ((SELECT '𠮷' AS a FROM x UNION SELECT b FROM y)) d WHERE d.a = '𠮷'";
    const derived = derivedOf(sql);
    expect(sql.slice(derived.sourceSpan!.start, derived.sourceSpan!.end)).toBe("((SELECT '𠮷' AS a FROM x UNION SELECT b FROM y)) d");
  });

  it('内側の集合演算が自分の ORDER BY や LIMIT を持ち、後ろにも続くときは、未対応と書く', () => {
    const sql = 'SELECT * FROM ((SELECT a FROM x UNION SELECT b FROM y ORDER BY a LIMIT 5) ORDER BY 1 LIMIT 2) d';
    const result = parseMySqlQuery(sql);
    if (result.success) throw new Error('解析できてしまった');
    expect(result.error.message).toContain('には対応していません');
    expect(result.error.message).not.toContain('構文を解釈できません');
    expect(sql.slice(result.error.span!.start, result.error.span!.end)).toBe(
      '((SELECT a FROM x UNION SELECT b FROM y ORDER BY a LIMIT 5) ORDER BY 1 LIMIT 2)',
    );
  });
});
