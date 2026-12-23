import { describe, expect, it } from 'vitest';
import { parseMySqlQuery } from './parser';
import type { ConditionNode } from './types';

/** 条件木を `OR(a, AND(b, c))` の形の文字列にする */
function show(node: ConditionNode | undefined): string {
  if (!node) return '-';
  if (node.type === 'and' || node.type === 'or') {
    return `${node.operator}(${(node.children ?? []).map(show).join(', ')})`;
  }
  if (node.type === 'not') return `NOT(${(node.children ?? []).map(show).join(', ')})`;
  return node.label;
}

function whereOf(sql: string): string {
  const result = parseMySqlQuery(sql);
  if (!result.success) throw new Error(result.error.message);
  return show(result.query.where ?? result.query.having);
}

describe('計算の優先順位（MySQL 8.4 リファレンス 14.4.1）', () => {
  // [式, いちばん外側の演算子の左, 右]
  it.each([
    ['a | b + c', 'a', 'b + c'],
    ['a & b << c', 'a', 'b << c'],
    ['a * b ^ c', 'a', 'b ^ c'],
    ['a - b - c', 'a - b', 'c'],
    ['a + b * c | d & e', 'a + b * c', 'd & e'],
  ])('%s', (expression, left, right) => {
    const result = parseMySqlQuery(`SELECT 1 FROM t WHERE ${expression}`);
    if (!result.success) throw new Error(result.error.message);
    expect([result.query.where!.left, result.query.where!.right]).toEqual([left, right]);
  });
});

describe('AND と OR の優先順位（MySQL 8.4 リファレンス 14.4.1）', () => {
  it.each([
    ['t.a = 1 OR t.b = 2 AND t.c = 3', 'OR(t.a = 1, AND(t.b = 2, t.c = 3))'],
    ['t.a = 1 AND t.b = 2 OR t.c = 3 AND t.d = 4', 'OR(AND(t.a = 1, t.b = 2), AND(t.c = 3, t.d = 4))'],
    ['(t.a = 1 OR t.b = 2) AND t.c = 3', 'AND(OR(t.a = 1, t.b = 2), t.c = 3)'],
    ['t.a = 1 OR t.b = 2 AND (t.c = 3 OR t.d = 4) AND t.e = 5', 'OR(t.a = 1, AND(t.b = 2, OR(t.c = 3, t.d = 4), t.e = 5))'],
    ['NOT t.a = 1 OR t.b = 2 AND t.c = 3', 'OR(NOT(t.a = 1), AND(t.b = 2, t.c = 3))'],
    ['t.a BETWEEN 1 AND 5 OR t.b = 2 AND t.c = 3', 'OR(t.a BETWEEN 1 AND 5, AND(t.b = 2, t.c = 3))'],
  ])('WHERE %s', (condition, expected) => {
    expect(whereOf(`SELECT t.a FROM t WHERE ${condition}`)).toBe(expected);
  });

  it('HAVING・サブクエリの中・UPDATE・DELETE でも AND を先に結び付ける', () => {
    const expected = 'OR(t.a = 1, AND(t.b = 2, t.c = 3))';
    expect(whereOf('UPDATE t SET t.a = 1 WHERE t.a = 1 OR t.b = 2 AND t.c = 3')).toBe(expected);
    expect(whereOf('DELETE FROM t WHERE t.a = 1 OR t.b = 2 AND t.c = 3')).toBe(expected);
    expect(whereOf('SELECT t.a FROM t GROUP BY t.a HAVING COUNT(*) > 1 OR SUM(t.b) > 2 AND MAX(t.c) > 3')).toBe(
      'OR(COUNT(*) > 1, AND(SUM(t.b) > 2, MAX(t.c) > 3))',
    );
    const result = parseMySqlQuery('SELECT t.a FROM t WHERE EXISTS (SELECT 1 FROM u WHERE u.a = 1 OR u.b = 2 AND u.c = 3)');
    if (!result.success) throw new Error(result.error.message);
    expect(show(result.query.where?.nestedQuery?.where)).toBe('OR(u.a = 1, AND(u.b = 2, u.c = 3))');
  });

  it('組み直しても、条件全体の範囲は元の SQL の条件全体を指す', () => {
    const sql = 'SELECT t.a FROM t WHERE t.a = 1 OR t.b = 2 AND t.c = 3';
    const result = parseMySqlQuery(sql);
    if (!result.success) throw new Error(result.error.message);
    const span = result.query.where!.sourceSpan!;
    expect(sql.slice(span.start, span.end)).toBe('t.a = 1 OR t.b = 2 AND t.c = 3');
  });

  // SQL パーサーは || と XOR を比較より強く結び付けるので、前後の比較を括弧で囲んでから読ませる
  it.each([
    ['t.a = 1 || t.b = 2', ['t.a = 1', 't.b = 2']],
    ['t.a = 1 XOR t.b = 2', undefined],
  ])('括弧の無い %s も、比較を先に求める', (condition, children) => {
    const result = parseMySqlQuery(`SELECT t.a FROM t WHERE ${condition}`);
    if (!result.success) throw new Error(result.error.message);
    expect(result.query.where!.children?.map((child) => child.label)).toEqual(children);
    if (!children) expect(result.query.where!.label).toBe('(t.a = 1) XOR (t.b = 2)');
  });

  // SQL パーサーは IF(x, a OR b, c) を (x, a) OR b と c の 2 つの引数として読み、構文木の中身が画面に出ていた
  it.each([
    'IF(t.x, t.a OR t.b, t.c)',
    'IF(t.x AND t.y, t.a = 1 OR t.b OR t.c, t.d AND t.e)',
    'COALESCE(t.a, t.b, t.c && t.d, t.e)',
  ])('%s の引数を、書いたとおりに分ける', (call) => {
    const result = parseMySqlQuery(`SELECT ${call} FROM t WHERE ${call} = 1`);
    if (!result.success) throw new Error(result.error.message);
    expect(result.query.columns[0]!.expression).toBe(call);
    expect(result.query.where!.label).toBe(`${call} = 1`);
  });
});

describe('NOT (x) の後ろの比較と計算（MySQL 8.4 リファレンス 14.4.1）', () => {
  // MySQL の NOT は比較や計算より弱く結び付くので、NOT (x) = b は NOT ((x) = b) になる。
  // パーサーは NOT (x) を関数の呼び出しとして読み、(NOT x) = b にしていた。
  it.each([
    ['NOT (t.a IS NULL) = t.b', 'NOT((t.a IS NULL) = t.b)'],
    ['NOT (t.a) = t.b', 'NOT(t.a = t.b)'],
    ['NOT (t.a) + 1 = t.b', 'NOT(t.a + 1 = t.b)'],
    ['NOT (t.a) LIKE t.b', 'NOT(t.a LIKE t.b)'],
    ['NOT (t.a) IS NULL', 'NOT(t.a IS NULL)'],
    ['NOT (t.a) = t.b OR t.c = 1', 'OR(NOT(t.a = t.b), t.c = 1)'],
  ])('WHERE %s', (condition, expected) => {
    expect(whereOf(`SELECT t.a FROM t WHERE ${condition}`)).toBe(expected);
  });

  it('括弧で囲んだ (NOT (x)) = b は、NOT の結果を比べる', () => {
    expect(whereOf('SELECT t.a FROM t WHERE (NOT (t.a)) = t.b')).toBe('(NOT(t.a)) = t.b');
  });

  it('組み直した NOT の範囲は、NOT から比較の終わりまでを指す', () => {
    const sql = 'SELECT t.a FROM t WHERE NOT (t.a IS NULL) = t.b';
    const result = parseMySqlQuery(sql);
    if (!result.success) throw new Error(result.error.message);
    const span = result.query.where!.sourceSpan!;
    expect(sql.slice(span.start, span.end)).toBe('NOT (t.a IS NULL) = t.b');
  });

  // 比較や計算の右側の NOT は、既定の MySQL では構文エラー。sql_mode に HIGH_NOT_PRECEDENCE を入れると書けて、
  // NOT が比較や計算より先に結び付く（MySQL 8.4 で確かめた）。書ける設定があるので、エラーにせずその意味で読む
  it.each([
    ['t.a = NOT (t.b)', 't.a = NOT(t.b)'],
    ['t.a + NOT (t.b) = 1', 't.a + NOT(t.b) = 1'],
    ["t.a LIKE NOT ('x')", "t.a LIKE NOT('x')"],
  ])('比較や計算の右側の WHERE %s は、NOT を先に求める', (condition, expected) => {
    expect(whereOf(`SELECT t.a FROM t WHERE ${condition}`)).toBe(expected);
  });
});
