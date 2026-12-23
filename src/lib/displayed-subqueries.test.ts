import { describe, expect, it } from 'vitest';
import { collectDisplayedSubqueries } from './displayed-subqueries';
import { parseMySqlQuery } from './parser';
import { buildQueryEffect } from './query-effect';
import type { ParsedQuery } from './types';

function parse(sql: string): ParsedQuery {
  const result = parseMySqlQuery(sql);
  if (!result.success) throw new Error(result.error.message);
  return result.query;
}

/** 「見出し: SQL のその部分」の並び */
function displayed(sql: string): string[] {
  return collectDisplayedSubqueries(parse(sql)).map(
    ({ title, query }) => `${title}: ${sql.slice(query.sourceSpan!.start, query.sourceSpan!.end)}`,
  );
}

const scopeLines = (sql: string): string[] =>
  buildQueryEffect(parse(sql), 'japanese').sections.flatMap((section) => section.lines ?? []).map((line) => line.text);

const C = 'WITH c AS (SELECT a FROM t)';

describe('「サブクエリ」の欄に出すサブクエリ', () => {
  it.each([
    ['WHERE のサブクエリから読む CTE', `${C} SELECT 1 FROM u WHERE a IN (SELECT a FROM c)`, ['a IN: SELECT a FROM c', 'c（CTE）: SELECT a FROM t']],
    ['UPDATE から読む CTE', `${C} UPDATE u SET b = 1 WHERE a IN (SELECT a FROM c)`, ['a IN: SELECT a FROM c', 'c（CTE）: SELECT a FROM t']],
    ['DELETE から読む CTE', `${C} DELETE FROM u WHERE a IN (SELECT a FROM c)`, ['a IN: SELECT a FROM c', 'c（CTE）: SELECT a FROM t']],
    [
      'ほかの CTE から読む CTE',
      'WITH c AS (SELECT a FROM t), d AS (SELECT a FROM c JOIN c c2 USING (a)) SELECT a FROM d',
      ['d（CTE）: SELECT a FROM c JOIN c c2 USING (a)', 'c（CTE）: SELECT a FROM t'],
    ],
    ['2 回読む CTE の中身は 1 つだけ出す', `${C} SELECT 1 FROM c x JOIN c y ON x.a = y.a`, ['c（CTE）: SELECT a FROM t']],
    ['UNION の最初のブランチの派生テーブルは 1 つだけ出す', 'SELECT a FROM (SELECT a FROM t) d UNION SELECT a FROM u', ['d: SELECT a FROM t']],
    ['括弧で囲んだブランチの WITH', 'SELECT 1 UNION (WITH c AS (SELECT a FROM t) SELECT a FROM c)', ['c（CTE）: SELECT a FROM t']],
    [
      '同じ名前の CTE は、内側で定義したほうを読む',
      `${C} SELECT 1 FROM u, LATERAL (WITH c AS (SELECT b FROM v) SELECT b FROM c) z WHERE a IN (SELECT a FROM c)`,
      ['z: WITH c AS (SELECT b FROM v) SELECT b FROM c', 'c（CTE）: SELECT b FROM v', 'a IN: SELECT a FROM c', 'c（CTE）: SELECT a FROM t'],
    ],
    ['CTE の名前を別名にした表は、CTE ではない', `${C} SELECT c.a FROM u c`, []],
    ['RECURSIVE の無い CTE の本体で読む同じ名前の表は、CTE ではない', 'WITH c AS (SELECT a FROM c) SELECT a FROM c', ['c（CTE）: SELECT a FROM c']],
  ])('%s', (_name, sql, expected) => {
    expect(displayed(sql)).toEqual(expected);
  });

  it('CTE が CTE を 2 回ずつ読む SQL でも、中身を 1 回ずつ出す（段数に対して指数的に増えない）', () => {
    const names = Array.from({ length: 30 }, (_, i) => `c${i}`);
    const ctes = names.map((name, i) => (i === 0 ? `${name} AS (SELECT a FROM t)` : `${name} AS (SELECT x.a FROM c${i - 1} x JOIN c${i - 1} y USING (a))`));
    expect(displayed(`WITH ${ctes.join(', ')} SELECT a FROM c29`)).toHaveLength(30);
  });

  it('再帰する CTE は、自分を読む表も CTE として持つが、中身は持たない', () => {
    const query = parse('WITH RECURSIVE r AS (SELECT 1 n UNION ALL SELECT n + 1 FROM r WHERE n < 5) SELECT n FROM r');
    const self = query.ctes![0]!.query.unionBranches![1]!.query.tables[0]!;
    expect([self.cteName, self.derivedQuery]).toEqual(['r', undefined]);
    expect(query.ctes![0]!.unused).toBeUndefined();
  });

  it('括弧の中のブランチの WITH は、ほかのブランチからは見えない', () => {
    const query = parse('(WITH c AS (SELECT a FROM t) SELECT a FROM c) UNION SELECT a FROM c');
    expect(query.unionBranches!.map((branch) => branch.query.tables[0]!.cteName)).toEqual(['c', undefined]);
  });
});

describe('WITH の説明', () => {
  it('列の名前のリスト、別名、読まれていない CTE を書く', () => {
    const lines = scopeLines('WITH c (p, q) AS (SELECT a, b FROM t), d AS (SELECT 1) SELECT 1 FROM c x JOIN c y ON x.p = y.q');
    expect(lines).toContain('c（CTE）— WITH で定義された一時結果セット。列の名前は p, q');
    expect(lines).toContain('d（CTE）— WITH で定義された一時結果セット。この SQL のどこからも読まれていない');
    expect(lines).toContain('c（CTE、x） を起点に行の組み合わせを構成');
  });

  it('FROM の無い SELECT でも書く', () => {
    expect(scopeLines(`${C} SELECT (SELECT MAX(a) FROM c)`)).toContain('c（CTE）— WITH で定義された一時結果セット');
  });
});
