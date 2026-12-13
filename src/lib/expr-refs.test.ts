import { describe, expect, it } from 'vitest';
import { applyAliasResolution } from './alias-resolver';
import { exprForText, type ExprText } from './expr-text';
import { SQL_TEST_CASES } from './fixtures/sql-cases';
import { NAMINGS, buildCombinedSqlCases } from './fixtures/sql-combinations';
import { SYNTAX_SAMPLES } from './fixtures/syntax-samples';
import { parseMySqlQuery } from './parser';
import { findQualifierReferences } from './sql-lex';
import type { ParsedQuery } from './types';

/** 引用符を外した名前（`` `a``b` `` → a`b） */
function unquote(text: string): string {
  return /^`.*`$/s.test(text) ? text.slice(1, -1).replace(/``/g, '`') : text;
}

/**
 * 解析結果のうち、表の参照の位置（exprs）を持つ値を調べる。
 * - 記録した式の文字列が同じ値の文字列と違う（あとで文字列だけを書き換えた）もの
 * - 参照の範囲の文字列が参照の名前と違うもの
 * - 文字列を読み直すと見つかる参照を、記録していないもの。読み直しにしか出てこなくてよいのは、
 *   関数の名前の修飾（`db.f(` の db）とシステム変数（`@@session.x` の session）だけ
 * - 文字列を持つのに、式を記録していないもの（missing）
 */
function inspectExprs(query: ParsedQuery): { problems: string[]; missing: string[] } {
  const problems: string[] = [];
  const missing: string[] = [];
  const seen = new Set<object>();
  const check = (path: string, text: string | undefined, expr: ExprText | undefined) => {
    if (text === undefined) return;
    if (!expr) {
      missing.push(`${path} ${JSON.stringify(text)}`);
      return;
    }
    if (expr.text !== text) {
      missing.push(`${path} ${JSON.stringify(text)} ≠ ${JSON.stringify(expr.text)}`);
      return;
    }
    for (const ref of expr.refs) {
      const slice = expr.text.slice(ref.start, ref.end);
      if (unquote(slice) !== ref.name) problems.push(`${path} の参照 ${JSON.stringify(slice)} ≠ ${ref.name}`);
      if (expr.text[ref.end] !== '.') problems.push(`${path} の参照 ${ref.name} の後ろが「.」ではない: ${JSON.stringify(text)}`);
    }
    const recorded = new Set(expr.refs.map((ref) => ref.start));
    for (const ref of exprForText(text, undefined, findQualifierReferences).refs) {
      if (recorded.has(ref.start)) continue;
      const functionQualifier = /^\s*\.\s*[^\s.()]+\s*\(/.test(text.slice(ref.end));
      const systemVariable = /@@\s*$/.test(text.slice(0, ref.start));
      if (!functionQualifier && !systemVariable) problems.push(`${path} の参照 ${ref.name}（${ref.start} 文字目）を記録していない: ${JSON.stringify(text)}`);
    }
  };
  const visit = (value: unknown, path: string): void => {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    const v = value as Record<string, any>;
    if ('sourceId' in v && 'targetId' in v) {
      check(`${path}.condition`, v.condition === '(no condition)' || v.isNatural ? undefined : v.condition, v.exprs?.condition);
      check(`${path}.conditionParts.left`, v.conditionParts?.left, v.exprs?.left);
      check(`${path}.conditionParts.right`, v.conditionParts?.right, v.exprs?.right);
    } else if ('type' in v && 'label' in v && 'id' in v) {
      for (const key of ['label', 'left', 'right'] as const) check(`${path}.${key}`, v[key], v.exprs?.[key]);
    } else if ('expression' in v) {
      check(`${path}.expression`, v.expression, v.exprs?.expression);
    } else if ('column' in v && 'label' in v && 'value' in v) {
      check(`${path}.label`, v.label, v.exprs?.label);
      check(`${path}.value`, v.value, v.exprs?.value);
    }
    for (const [key, child] of Object.entries(v)) {
      if (key === 'exprs' || key === 'layoutExprs') continue;
      visit(child, `${path}.${key}`);
    }
  };
  visit(query, 'q');
  for (const fragment of [...query.groupBy, ...query.orderBy]) check('q.groupBy/orderBy', fragment.text, fragment.exprs?.text);
  return { problems, missing };
}

const SQLS = [
  ...SQL_TEST_CASES.filter((c) => c.expectSuccess).map((c) => ({ name: c.name, sql: c.sql })),
  ...SYNTAX_SAMPLES.map((s) => ({ name: `見本: ${s.name}`, sql: s.sql })),
  ...buildCombinedSqlCases(NAMINGS).map((c) => ({ name: `組み合わせ: ${c.name}`, sql: c.sql })),
];

describe('表の参照の位置（expr-text.ts）', () => {
  // 部品の組み合わせを全件解析するので、ほかのテストと並んで動くと既定の 5 秒（vitest の testTimeout）を超える。上限を延ばす
  it('解析結果の式の文字列と、記録した参照の位置が食い違わない', () => {
    const problems: string[] = [];
    const missing: string[] = [];
    for (const { name, sql } of SQLS) {
      const result = parseMySqlQuery(sql);
      if (!result.success) continue;
      for (const [label, query] of [
        ['解析結果', result.query],
        ['別名を置き換えた結果', applyAliasResolution(result.query, true)],
        ['比較用に別名を置き換えた結果', applyAliasResolution(result.query, true, { keepSelfJoinAliases: true })],
      ] as const) {
        const found = inspectExprs(query);
        problems.push(...found.problems.map((p) => `${name}（${label}）: ${p}`));
        missing.push(...found.missing.map((p) => `${name}（${label}）: ${p}`));
      }
    }
    expect(problems).toEqual([]);
    expect(missing).toEqual([]);
  }, 60_000);
});
