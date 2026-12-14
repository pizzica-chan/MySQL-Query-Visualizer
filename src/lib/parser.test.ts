import { describe, expect, it } from 'vitest';
import {
  parseMySqlQuery,
  SAMPLE_SQL,
  UPDATE_SAMPLE_SQL,
  DELETE_SAMPLE_SQL,
  UNION_SAMPLE_SQL,
} from './parser';
import { assertParseInvariants } from './fixtures/parse-invariants';
import { SQL_TEST_CASES, collectConditionTypes, tableNames } from './fixtures/sql-cases';
import { SYNTAX_SAMPLES } from './fixtures/syntax-samples';
import type { ConditionNode } from './types';
import { collectAllNestedQueries, getUpdateTargetTables } from './query-utils';

function flattenConditionLabels(node: ConditionNode | undefined): string[] {
  if (!node) return [];
  return [node.label, ...(node.children ?? []).flatMap(flattenConditionLabels)];
}

const ALL_CATEGORIES = [
  'basic',
  'complex',
  'dirty',
  'edge',
  'update',
  'delete',
  'union',
  'subquery',
  'regression',
  'error',
] as const;

describe('parseMySqlQuery', () => {
  describe('SAMPLE_SQL（ゴールデン）', () => {
    it('サンプルクエリをエラーなく解析し構造が一致する', () => {
      const result = parseMySqlQuery(SAMPLE_SQL);
      expect(result.success).toBe(true);
      if (!result.success) return;

      expect(result.query.statementType).toBe('SELECT');
      expect(result.query.tables).toHaveLength(7);
      expect(result.query.joins).toHaveLength(6);
      expect(result.query.tables.some((t) => t.isDerived)).toBe(true);
      expect(result.query.where?.type).toBe('and');
      expect(result.query.having).toBeDefined();
      expect(result.query.limit).toBe('100');
      expect(result.query.groupBy).toHaveLength(9);
      expect(result.query.orderBy).toHaveLength(2);

      const wTypes = collectConditionTypes(result.query.where);
      expect(wTypes).toContain('or');
      expect(wTypes).toContain('like');
      expect(wTypes).toContain('in');
      expect(wTypes).toContain('between');
      expect(wTypes).toContain('exists');
      expect(result.query.having?.label).toContain('SUM(oi.quantity)');

      const nested = collectAllNestedQueries(result.query);
      expect(nested.length).toBeGreaterThanOrEqual(4);
      expect(nested.some((q) => q.tables.some((t) => t.table === 'payments'))).toBe(true);
      expect(nested.some((q) => q.tables.some((t) => t.table === 'banned_users'))).toBe(true);

      expect(result.query.where?.sourceSpan).toBeDefined();
      expect(result.query.tables[0]?.sourceSpan).toBeDefined();
      expect(result.query.joins[0]?.sourceSpan).toBeDefined();
      expect(result.query.columns[0]?.sourceSpan).toBeDefined();
      expect(result.query.groupBy[0]?.sourceSpan).toBeDefined();
      expect(result.query.orderBy[0]?.sourceSpan).toBeDefined();
      expect(result.query.limitSpan).toBeDefined();

      expect(() => assertParseInvariants(result.query, 'SAMPLE_SQL')).not.toThrow();
    });
  });

  describe('UPDATE_SAMPLE_SQL（ゴールデン）', () => {
    it('UPDATEサンプルをエラーなく解析し構造が一致する', () => {
      const result = parseMySqlQuery(UPDATE_SAMPLE_SQL);
      expect(result.success).toBe(true);
      if (!result.success) return;

      expect(result.query.statementType).toBe('UPDATE');
      expect(result.query.tables).toHaveLength(3);
      expect(result.query.joins).toHaveLength(2);
      expect(result.query.setClauses).toHaveLength(4);
      expect(result.query.where?.type).toBe('and');
      // 複数のテーブルを使う UPDATE には ORDER BY と LIMIT を書けない（MySQL 8.4 リファレンス 15.2.17）
      expect(result.query.limit).toBeUndefined();
      expect(result.query.setClauses?.some((s) => s.table === 'u')).toBe(true);
      expect(result.query.setClauses?.some((s) => s.table === 'oi')).toBe(true);

      expect(() => assertParseInvariants(result.query, 'UPDATE_SAMPLE_SQL')).not.toThrow();
    });
  });

  describe('DELETE_SAMPLE_SQL（ゴールデン）', () => {
    it('DELETEサンプルをエラーなく解析し構造が一致する', () => {
      const result = parseMySqlQuery(DELETE_SAMPLE_SQL);
      expect(result.success).toBe(true);
      if (!result.success) return;

      expect(result.query.statementType).toBe('DELETE');
      expect(result.query.tables).toHaveLength(3);
      expect(result.query.joins).toHaveLength(2);
      expect(result.query.deleteTargets).toHaveLength(2);
      expect(result.query.deleteTargets?.map((d) => d.name).sort().join(',')).toBe('oi,u');
      expect(result.query.where?.type).toBe('and');
      // 複数のテーブルを使う DELETE には ORDER BY と LIMIT を書けない（MySQL 8.4 リファレンス 15.2.2）
      expect(result.query.limit).toBeUndefined();

      const wTypes = collectConditionTypes(result.query.where);
      expect(wTypes).toContain('or');
      expect(wTypes).toContain('is_null');
      const labels = flattenConditionLabels(result.query.where);
      expect(labels.some((l) => l.toUpperCase().includes('NOT LIKE'))).toBe(true);

      expect(() => assertParseInvariants(result.query, 'DELETE_SAMPLE_SQL')).not.toThrow();
    });
  });

  describe('UNION_SAMPLE_SQL（ゴールデン）', () => {
    it('UNIONサンプルを全ブランチ解析し構造が一致する', () => {
      const result = parseMySqlQuery(UNION_SAMPLE_SQL);
      expect(result.success).toBe(true);
      if (!result.success) return;

      expect(result.query.unionBranches).toHaveLength(3);
      expect(result.query.unionBranches?.[1]?.operator).toBe('UNION ALL');
      expect(result.query.unionBranches?.[2]?.operator).toBe('UNION');
      expect(tableNames(result.query).join()).toBe('users,orders,order_items,products');
      expect(result.query.unionBranches?.[0]?.query.joins.length).toBeGreaterThanOrEqual(3);
      expect(result.query.unionBranches?.[1]?.query.tables[0]?.table).toBe('archived_users');
      expect(result.query.unionBranches?.[1]?.query.joins.length).toBeGreaterThanOrEqual(1);
      expect(result.query.unionBranches?.[2]?.query.tables[0]?.table).toBe('guest_users');
      expect(result.query.unionBranches?.[2]?.query.joins.length).toBeGreaterThanOrEqual(1);

      const branch2Where = result.query.unionBranches?.[2]?.query.where;
      const types = collectConditionTypes(branch2Where);
      expect(types).toContain('exists');
      expect(types).toContain('in');

      expect(() => assertParseInvariants(result.query, 'UNION_SAMPLE_SQL')).not.toThrow();

      for (const branch of result.query.unionBranches ?? []) {
        expect(branch.sourceSpan?.start).toBeGreaterThanOrEqual(0);
        expect(branch.sourceSpan?.end).toBeGreaterThan(branch.sourceSpan!.start);
        expect(UNION_SAMPLE_SQL.slice(branch.sourceSpan!.start, branch.sourceSpan!.end)).toMatch(
          /SELECT/i,
        );
      }
    });
  });

  it('IN / EXISTS 内サブクエリに sourceSpan を付与する', () => {
    const sql =
      "SELECT id FROM users u WHERE u.id IN (SELECT user_id FROM orders WHERE total > 100)";
    const result = parseMySqlQuery(sql);
    expect(result.success).toBe(true);
    if (!result.success) return;

    const inNode = result.query.where?.children?.[0] ?? result.query.where;
    expect(inNode?.type).toBe('in');
    const nested = inNode?.nestedQuery;
    expect(nested?.sourceSpan).toBeDefined();
    expect(sql.slice(nested!.sourceSpan!.start, nested!.sourceSpan!.end)).toMatch(/SELECT/i);

    const existsResult = parseMySqlQuery(
      'SELECT id FROM users u WHERE EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id)',
    );
    expect(existsResult.success).toBe(true);
    if (!existsResult.success) return;
    const existsNode = existsResult.query.where;
    expect(existsNode?.nestedQuery?.sourceSpan).toBeDefined();
  });

  describe.each(ALL_CATEGORIES)('category: %s', (category) => {
    const cases = SQL_TEST_CASES.filter((c) => c.category === category);

    it.each(cases)('$name', (testCase) => {
      const result = parseMySqlQuery(testCase.sql);

      if (testCase.expectSuccess) {
        expect(result.success, `parse failed: ${!result.success ? result.error.message : ''}`).toBe(true);
        if (!result.success) return;
        testCase.assert?.(result.query);
        expect(() => assertParseInvariants(result.query, testCase.name)).not.toThrow();
      } else {
        expect(result.success).toBe(false);
        if (!result.success && testCase.errorContains) {
          expect(result.error.message).toContain(testCase.errorContains);
        }
      }
    });
  });

  describe('JOIN条件の詳細', () => {
    it('各JOINに ON 条件文字列が付く', () => {
      const result = parseMySqlQuery(`
        SELECT * FROM a
        INNER JOIN b ON a.id = b.a_id
        LEFT JOIN c ON c.b_id = b.id
      `);
      expect(result.success).toBe(true);
      if (!result.success) return;

      expect(result.query.joins[0]?.condition).toBe('a.id = b.a_id');
      expect(result.query.joins[0]?.type).toBe('INNER JOIN');
      expect(result.query.joins[1]?.type).toBe('LEFT JOIN');
      expect(result.query.joins[0]?.sourceId).not.toBe(result.query.joins[0]?.targetId);
    });

    it('JOIN の source/target は実在テーブル ID を指す', () => {
      const result = parseMySqlQuery('SELECT * FROM a JOIN b ON a.id = b.a_id JOIN c ON c.b_id = b.id');
      expect(result.success).toBe(true);
      if (!result.success) return;

      const ids = new Set(result.query.tables.map((t) => t.id));
      for (const join of result.query.joins) {
        expect(ids.has(join.sourceId)).toBe(true);
        expect(ids.has(join.targetId)).toBe(true);
      }
    });
  });

  describe('LIMIT / OFFSET', () => {
    it('LIMIT OFFSET を limit と offset に分解する', () => {
      const result = parseMySqlQuery('SELECT id FROM t LIMIT 50 OFFSET 10');
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.query.limit).toBe('50');
      expect(result.query.offset).toBe('10');
    });

    it('LIMIT offset, count 形式は MySQL 順（先が offset）で分解する', () => {
      const result = parseMySqlQuery('SELECT id FROM t LIMIT 100, 120');
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.query.offset).toBe('100');
      expect(result.query.limit).toBe('120');
    });
  });

  describe('WHERE条件ツリー', () => {
    it('LIKE条件は like タイプになる', () => {
      const result = parseMySqlQuery("SELECT id FROM t WHERE name LIKE '%foo%'");
      expect(result.success).toBe(true);
      if (!result.success) return;

      const labels = flattenConditionLabels(result.query.where);
      expect(labels.some((l) => l.includes('LIKE'))).toBe(true);
      expect(result.query.where?.type).toBe('like');
    });

    it('IN条件は in タイプになる', () => {
      const result = parseMySqlQuery('SELECT id FROM t WHERE status IN (1, 2, 3)');
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.query.where?.type).toBe('in');
    });
  });

  describe('テーブルメタデータ', () => {
    it('エイリアスが displayName に反映される', () => {
      const result = parseMySqlQuery('SELECT u.id FROM users u');
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.query.tables[0]?.alias).toBe('u');
      expect(result.query.tables[0]?.displayName).toBe('u');
    });

    it('スキーマ付きテーブル名を解釈する', () => {
      const result = parseMySqlQuery('SELECT id FROM mydb.users');
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.query.tables[0]?.schema).toBe('mydb');
      expect(result.query.tables[0]?.table).toBe('users');
    });
  });

  it('バッククォート付き列参照を正しく文字列化する', () => {
    const result = parseMySqlQuery('SELECT `u`.`id`, `u`.`name` FROM users u');
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.query.columns.map((c) => c.expression)).toEqual(['u.id', 'u.name']);
  });
});

describe('parseMySqlQuery 統計', () => {
  it('成功ケースが一定数以上ある', () => {
    const successCount = SQL_TEST_CASES.filter((c) => c.expectSuccess).length;
    expect(successCount).toBeGreaterThanOrEqual(45);
  });

  it('失敗ケースが一定数以上ある', () => {
    const errorCount = SQL_TEST_CASES.filter((c) => !c.expectSuccess).length;
    expect(errorCount).toBeGreaterThanOrEqual(5);
  });

  it('union / subquery / regression カテゴリが存在する', () => {
    const cats = new Set(SQL_TEST_CASES.map((c) => c.category));
    expect(cats.has('union')).toBe(true);
    expect(cats.has('subquery')).toBe(true);
    expect(cats.has('regression')).toBe(true);
  });
});

describe('UPDATE の SET の左辺に、データベース名付きの列（db.tbl.col）を書いた形', () => {
  function setClausesOf(sql: string) {
    const result = parseMySqlQuery(sql);
    if (!result.success) throw new Error(result.error.message);
    return result.query.setClauses ?? [];
  }

  it('構文の誤りにせず、SET の項目にデータベース名を残す', () => {
    expect(setClausesOf('UPDATE s.o SET s.o.v = 1').map((set) => set.label)).toEqual(['s.o.v = 1']);
  });

  it('複数の項目・空白を挟んだ形・JOIN・右辺のサブクエリ・修飾の無い項目が混ざっても、項目ごとに戻す', () => {
    const sets = setClausesOf('UPDATE s.o JOIN s2.p ON s2.p.a = s.o.a SET s2.p.v = 1, s . o . k = (SELECT MAX(x.a) FROM x), o.c = 3 WHERE s.o.id > 0');
    expect(sets.map((set) => set.label)).toEqual(['s2.p.v = 1', 's.o.k = (SELECT 1列 FROM x)', 'o.c = 3']);
    expect(sets.map((set) => set.schema)).toEqual(['s2', 's', undefined]);
  });

  it('バッククォートで囲んだ名前と、文字列の中の db.tbl.col = は、書いたとおりに扱う', () => {
    expect(setClausesOf("UPDATE `my db`.`売上` SET `my db`.`売上`.v = 'a.b.c = 1'").map((set) => set.label)).toEqual([
      "`my db`.売上.v = 'a.b.c = 1'",
    ]);
  });

  it('前の項目の列の名前がバッククォートの中に WHERE・括弧・カンマを含んでも、後ろの項目のデータベース名を戻す', () => {
    for (const column of ['`where`', '`a(b`', '`a,b`']) {
      expect(setClausesOf(`UPDATE s.o SET o.${column} = 1, s.o.v = 2`).map((set) => set.schema)).toEqual([undefined, 's']);
    }
  });

  it('表の名前が set でも、UPDATE の前に WITH があっても、SET の句を見つける', () => {
    expect(setClausesOf('UPDATE s.`set` SET s.`set`.v = 1').map((set) => set.schema)).toEqual(['s']);
    expect(setClausesOf('WITH c AS (SELECT 1 AS a) UPDATE s.o JOIN c ON c.a = s.o.a SET s.o.v = 1').map((set) => set.label)).toEqual([
      's.o.v = 1',
    ]);
  });

  it('同じ名前の表が 2 つのデータベースにあるとき、データベース名で更新対象の表を決める', () => {
    const result = parseMySqlQuery('UPDATE s.o JOIN s2.o ON s2.o.a = s.o.a SET s2.o.v = 1');
    if (!result.success) throw new Error(result.error.message);
    expect(getUpdateTargetTables(result.query).map((table) => `${table.schema}.${table.table}`)).toEqual(['s2.o']);
  });
});

describe('MySQL で書ける構文の見本（fixtures/syntax-samples.ts）', () => {
  // 見本はどれも MySQL で書ける（npm run check:mysql が本物の MySQL で確かめる）。読めないなら、
  // 「構文を解釈できません」のように SQL を直すよう案内せず、対応していないと書く
  it.each(SYNTAX_SAMPLES.map((sample) => [sample.name, sample.sql] as const))('%s', (_name, sql) => {
    const result = parseMySqlQuery(sql);
    if (!result.success) expect(result.error.message).toMatch(/未対応|対応していません|のみ対応/);
    else assertParseInvariants(result.query, sql);
  });
});

describe('引用符の要る名前の表示（SET の左辺・式の中のサブクエリ）', () => {
  it('SET の左辺の列の名前を、引用符で囲んで表示する', () => {
    const result = parseMySqlQuery('UPDATE emp e SET e.`my v` = 1');
    if (!result.success) throw new Error(result.error.message);
    expect(result.query.setClauses?.[0]?.label).toBe('e.`my v` = 1');
  });

  it('式の中のサブクエリの要約で、表の名前を引用符で囲んで表示する', () => {
    const result = parseMySqlQuery('SELECT (SELECT 1 FROM `x c.y`) AS v FROM t');
    if (!result.success) throw new Error(result.error.message);
    expect(result.query.columns[0]?.expression).toBe('(SELECT 1列 FROM `x c.y`)');
  });
});

describe('式の中の IN (…) と NOT (…) の表示', () => {
  it.each([
    ['IF(t.a IN (1, 2), 1, 0)', 'IF(t.a IN (1, 2), 1, 0)'],
    ['COALESCE(t.a IN (1, 2), 3)', 'COALESCE(t.a IN (1, 2), 3)'],
    ['(t.a IN (1, 2)) = 1', '(t.a IN (1, 2)) = 1'],
    ['(t.a NOT IN (1, 2)) = 1', '(t.a NOT IN (1, 2)) = 1'],
    ['(NOT (t.a)) = t.b', '(NOT(t.a)) = t.b'],
  ])('SELECT %s', (expr, expected) => {
    const result = parseMySqlQuery(`SELECT ${expr} AS v FROM t`);
    if (!result.success) throw new Error(result.error.message);
    expect(result.query.columns[0]?.expression).toBe(expected);
  });
});
