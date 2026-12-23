import { describe, expect, it } from 'vitest';
import { analyzeEffectiveInnerJoins } from './join-effective-inner';
import { parseMySqlQuery } from './parser';
import { buildQueryEffect } from './query-effect';
import type { ConditionNode, ParsedQuery } from './types';

function parse(sql: string): ParsedQuery {
  const result = parseMySqlQuery(sql);
  if (!result.success) throw new Error(`${result.error.message}: ${sql}`);
  return result.query;
}

/** 条件の木を、かたまりごとに [ ] で囲んで書く */
function tree(node: ConditionNode | undefined): string {
  if (!node) return '';
  if (node.type === 'and' || node.type === 'or') return `[${node.children!.map(tree).join(` ${node.type.toUpperCase()} `)}]`;
  if (node.type === 'not') return `[NOT ${node.children!.map(tree).join()}]`;
  return node.label;
}

describe('SQL パーサーが読めない書き方の書き換え', () => {
  it.each([
    ['a <=> NULL', 'a <=> NULL'],
    ['a <=> b AND NOT c <=> 1', '[a <=> b AND [NOT c <=> 1]]'],
    ['a + 1 <=> b * 2 OR a = 1', '[a + 1 <=> b * 2 OR a = 1]'],
    ['(1, 2) <=> (a, b)', '(1, 2) <=> (a, b)'],
    ['a <=> b <=> c', '(a <=> b) <=> c'],
    ["BINARY a = 'x'", "BINARY a = 'x'"],
    ["a SOUNDS LIKE 'x' AND b", "[a SOUNDS LIKE 'x' AND b]"],
    ["1 MEMBER OF (a->'$.x')", "1 MEMBER OF (a -> '$.x')"],
    ['a = 1 IS TRUE', '(a = 1) IS TRUE'],
    ['a IN (1, 2) = 1', '(a IN (1, 2)) = 1'],
    ['a BETWEEN 1 AND 2 IN (1)', 'a BETWEEN 1 AND (2 IN (1))'],
    ['a = 1 IS NOT UNKNOWN', '(a = 1) IS NOT NULL'],
    ['a = 1 XOR b = 2 AND c = 3', '(a = 1) XOR (b = 2) AND (c = 3)'],
    ['a = 1 || b = 2 && c = 3', '[a = 1 OR [b = 2 AND c = 3]]'],
    ['a = .5 OR b = -.5e2', '[a = 0.5 OR b = -0.5e2]'],
    [`a = 'it''s' "a ""q"" 'x'"`, `a = 'it''sa "q" ''x'''`],
    ["a > {d '2020-01-01'}", "a > DATE '2020-01-01'"],
    ['a = (SELECT (b) FROM o)', 'a = (SELECT 1列 FROM o)'],
    ['a = 1 AND NOT b || c', '[[a = 1 AND [NOT b]] OR c]'],
    ['NOT a || b', '[[NOT a] OR b]'],
    ['a BETWEEN 1 AND 2 || b', '[a BETWEEN 1 AND 2 OR b]'],
    ['a | 1 || b << 1 = 2', '[a | 1 OR b << 1 = 2]'],
    ["a LIKE 'x' IS NOT NULL", "(a LIKE 'x') IS NOT NULL"],
    ['BINARY -1 = a', 'BINARY -1 = a'],
    ['b = --a', 'b = - (- a)'],
    ['CASE (a + 1) WHEN 1 THEN b END = 1', 'CASE (a + 1) WHEN 1 THEN b END = 1'],
    ['CASE a OR b WHEN 1 AND c THEN a || b ELSE a AND b END = 1', 'CASE a OR b WHEN (1 AND c) THEN (a || b) ELSE (a AND b) END = 1'],
    ['CAST(a AND b AS SIGNED) = 1', 'CAST((a AND b) AS SIGNED) = 1'],
  ])('WHERE %s', (condition, expected) => {
    expect(tree(parse(`SELECT 1 FROM t WHERE ${condition}`).where)).toBe(expected);
  });

  it.each([
    ['SELECT @r := a = 1 OR b FROM t', '@r := a = 1 OR b'],
    ['SELECT SUBSTRING(c FROM 2 FOR 3) FROM t', 'SUBSTRING(c, 2, 3)'],
    ['SELECT LAG(a) RESPECT NULLS OVER (ORDER BY a) FROM t', 'LAG(a) OVER (ORDER BY a)'],
    ['SELECT SUM(a) OVER (w2 ROWS CURRENT ROW) FROM t WINDOW w AS (PARTITION BY b), w2 AS (w ORDER BY c)', 'SUM(a) OVER (PARTITION BY b ORDER BY c ROWS CURRENT ROW)'],
    ['SELECT CAST(c AS CHAR(3) CHARACTER SET latin1) FROM t', 'CAST(c AS CHAR(3) CHARACTER SET LATIN1)'],
    ["SELECT CAST(c AS CHAR CHARSET 'latin1') FROM t", 'CAST(c AS CHAR CHARACTER SET LATIN1)'],
    ['SELECT CONVERT(c, CHAR CHARACTER SET latin1) FROM t', 'CONVERT(c, CHAR CHARACTER SET LATIN1)'],
    ['SELECT CONVERT(a = 1 OR b, SIGNED) FROM t', 'CONVERT((a = 1 OR b), SIGNED)'],
    ['SELECT CAST(CAST(t.a <=> 1 AS REAL) AS NCHAR ( 3 )) FROM t', 'CAST(CAST(t.a <=> 1 AS REAL) AS NCHAR(3))'],
    ["SELECT CAST(a AT TIME ZONE '+00:00' AS DATETIME) FROM t", "CAST(a AT TIME ZONE '+00:00' AS DATETIME)"],
    ['SELECT CHAR(77, t.a USING utf8mb4) FROM t', 'CHAR(77, t.a USING UTF8MB4)'],
    ['SELECT WEIGHT_STRING(c as char(3)) FROM t', 'WEIGHT_STRING(c AS CHAR(3))'],
    [
      "SELECT JSON_VALUE(t.c, '$.a' RETURNING DECIMAL(4, 2) DEFAULT -1 ON EMPTY ERROR ON ERROR) FROM t",
      "JSON_VALUE(t.c, '$.a' RETURNING DECIMAL(4,2) DEFAULT -1 ON EMPTY ERROR ON ERROR)",
    ],
    ['SELECT EXTRACT(MICROSECOND FROM t.a) FROM t', 'EXTRACT(MICROSECOND FROM t.a)'],
    ["SELECT 17 MEMBER OF('[17]') FROM t", "17 MEMBER OF ('[17]')"],
    ['SELECT ST_COLLECT(DISTINCT g) OVER (PARTITION BY a) FROM t', 'ST_COLLECT(DISTINCT g) OVER (PARTITION BY a)'],
  ])('列 %s', (sql, expected) => {
    expect(parse(sql).columns[0]!.expression).toBe(expected);
  });

  it('ORDER BY・GROUP BY・IN・SET に書いた論理演算', () => {
    const query = parse('SELECT a FROM t WHERE a IN (b = 1 OR c, 2) GROUP BY a OR b ORDER BY a > 1 AND b DESC, c');
    expect(query.where!.label).toBe('a IN ((b = 1 OR c), 2)');
    expect(query.groupBy.map((item) => item.text)).toEqual(['(a OR b)']);
    expect(query.orderBy.map((item) => item.text)).toEqual(['(a > 1 AND b) DESC', 'c']);
    expect(parse('UPDATE t SET a = b = 1 OR c').setClauses![0]!.value).toBe('(b = 1 OR c)');
  });

  it('派生テーブルの列の別名を、中の列の別名にする', () => {
    const query = parse('SELECT d.m FROM (SELECT a, SUM(b) x FROM t GROUP BY a) AS d (m, `n n`)');
    expect(query.tables[0]!.alias).toBe('d');
    expect(query.tables[0]!.derivedQuery!.columns.map((column) => column.alias)).toEqual(['m', 'n n']);
  });

  it('列の数の決まらない「*」に付けた別名は、対応していないと書く', () => {
    const sql = 'SELECT d.m FROM (SELECT * FROM t WHERE a <=> 1) d (m, n)';
    const result = parseMySqlQuery(sql);
    if (result.success) throw new Error('解析に成功した');
    expect(result.error.message).toContain('1 行 51 列: 「*」のある派生テーブルに付けた列の別名');
    expect(sql.slice(result.error.span!.start, result.error.span!.end)).toBe('(m, n)');
  });

  it('TABLE 文を SELECT * として読む', () => {
    const query = parse('SELECT a FROM t UNION TABLE o');
    expect(query.unionBranches!.map((branch) => branch.query.tables[0]!.table)).toEqual(['t', 'o']);
    expect(parse('TABLE t ORDER BY a LIMIT 1').limit).toBe('1');
  });

  it('VALUES 文を、SELECT をつないだものとして読む', () => {
    const query = parse('VALUES ROW(1, a <=> b), ROW(3, 4) ORDER BY column_0 LIMIT 1');
    expect(query.unionBranches!.map((branch) => branch.query.columns.map((column) => [column.expression, column.alias]))).toEqual([
      [['1', 'column_0'], ['a <=> b', 'column_1']],
      [['3', undefined], ['4', undefined]],
    ]);
    const derived = parse("SELECT v.x FROM (VALUES ROW(1, 'a'), ROW(2, 'b')) AS v (x, y)").tables[0]!.derivedQuery!;
    expect(derived.columns.map((column) => column.alias)).toEqual(['x', 'y']);
  });

  it('JSON_TABLE を、前の表の行ごとに求める派生テーブルとして読む', () => {
    const sql = "SELECT j.x FROM t, JSON_TABLE(t.c, '$[*]' COLUMNS (x INT PATH '$')) AS j WHERE j.x <=> 1";
    const query = parse(sql);
    const table = query.tables[1]!;
    expect(table).toMatchObject({ alias: 'j', isDerived: true, isJsonTable: true });
    expect(table.derivedQuery!.columns[0]!.expression).toBe("JSON_TABLE(t.c, '$[*]' COLUMNS (x INT PATH '$'))");
    expect(sql.slice(table.derivedQuery!.sourceSpan!.start, table.derivedQuery!.sourceSpan!.end)).toBe("JSON_TABLE(t.c, '$[*]' COLUMNS (x INT PATH '$'))");
    const lines = buildQueryEffect(query, 'japanese').sections.flatMap((section) => section.lines ?? []).map((line) => line.text);
    expect(lines).toContain('t の行ごとに JSON を行に展開し、j（派生テーブル） として組み合わせる（JSON_TABLE）');
  });

  it('条件の範囲は、元の SQL の書いたとおりの所を指す', () => {
    const sql = "SELECT a FROM t WHERE BINARY  a = 'x' 'y' AND b  <=>\n c AND d = 1 IS TRUE";
    const spans = parse(sql).where!.children!.flatMap((node) => (node.type === 'and' ? node.children! : [node]));
    expect(spans.map((node) => sql.slice(node.sourceSpan!.start, node.sourceSpan!.end))).toEqual(["BINARY  a = 'x' 'y'", 'b  <=>\n c', 'd = 1 IS TRUE']);
  });

  it('<=> は、相手の無い行も残すので、実質 INNER JOIN の根拠にしない', () => {
    const count = (condition: string) => analyzeEffectiveInnerJoins(parse(`SELECT 1 FROM a LEFT JOIN b ON b.i = a.i WHERE ${condition}`)).length;
    expect(count('b.x <=> a.x')).toBe(0);
    expect(count('b.x <=> 1 AND BINARY b.y = 1')).toBe(1);
    expect(count('b.x SOUNDS LIKE a.x')).toBe(1);
  });

  it('CTE を順に読む SQL で、同じ CTE の中身を何度も写さない', () => {
    const ctes = Array.from({ length: 40 }, (_, i) => `c${i} AS (SELECT a FROM ${i === 0 ? 't' : `c${i - 1}`})`);
    const query = parse(`WITH ${ctes.join(', ')} SELECT * FROM c39`);
    const seen = new Set<ParsedQuery>();
    const visit = (current: ParsedQuery) => {
      if (seen.has(current)) return;
      seen.add(current);
      current.tables.forEach((table) => table.derivedQuery && visit(table.derivedQuery));
      current.ctes?.forEach((cte) => visit(cte.query));
    };
    visit(query);
    expect(seen.size).toBe(41);
  });
});
