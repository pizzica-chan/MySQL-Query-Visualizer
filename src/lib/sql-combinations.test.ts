import { describe, expect, it } from 'vitest';
import { assertParseInvariants } from './fixtures/parse-invariants';
import { buildCombinedSqlCases, NAMINGS, type CombinedSqlCase } from './fixtures/sql-combinations';
import { parseMySqlQuery } from './parser';
import { NO_JOIN_CONDITION } from './join-condition';
import type { JoinEdge, ParsedQuery } from './types';

/** 解析結果の中の、すべての表（TableRef）の名前。サブクエリ・派生テーブル・CTE・ブランチの中までたどる */
export function collectTableNamesDeep(query: ParsedQuery): Set<string> {
  const names = new Set<string>();
  const seen = new Set<object>();
  const walk = (value: unknown): void => {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    const record = value as Record<string, unknown>;
    if (typeof record.table === 'string' && typeof record.displayName === 'string') names.add(record.table.toLowerCase());
    Object.values(record).forEach(walk);
  };
  walk(query);
  return names;
}

/** 解析結果の中の、元 SQL の範囲（SourceSpan）のうち、SQL の外を指すもの */
export function collectSpansOutsideSql(query: ParsedQuery, sql: string): string[] {
  const problems: string[] = [];
  const seen = new Set<object>();
  const walk = (value: unknown, path: string): void => {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${path}[${index}]`));
      return;
    }
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const span = child as { start?: unknown; end?: unknown } | null;
      if (/span$/i.test(key) && span && typeof span.start === 'number' && typeof span.end === 'number') {
        if (span.start < 0 || span.end > sql.length || span.start > span.end) {
          problems.push(`${path}.${key} = ${span.start}..${span.end}（SQL は ${sql.length} 文字）`);
        }
        continue;
      }
      walk(child, `${path}.${key}`);
    }
  };
  walk(query, 'query');
  return problems;
}

/**
 * 結合の問題。条件の無い結合（NO_JOIN_CONDITION）は、CROSS JOIN・INNER JOIN（カンマ結合を含む）・NATURAL JOIN だけ。
 * MySQL では JOIN・CROSS JOIN・INNER JOIN は同じ構文で、ON の無い INNER JOIN はクロス結合になる（MySQL 8.4 リファレンス 15.2.13.2）。
 * SQL に NATURAL と書いたのに、NATURAL の結合が無いのも問題
 */
export function collectJoinProblems(query: ParsedQuery, sql: string): string[] {
  const problems: string[] = [];
  let naturalCount = 0;
  const seen = new Set<object>();
  const walk = (value: unknown): void => {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    const record = value as Record<string, unknown>;
    if (typeof record.sourceId === 'string' && typeof record.targetId === 'string') {
      const join = record as unknown as JoinEdge;
      if (join.isNatural) naturalCount += 1;
      else if (join.condition === NO_JOIN_CONDITION && join.type !== 'CROSS JOIN' && join.type !== 'INNER JOIN') problems.push(`条件の無い ${join.type}`);
    }
    Object.values(record).forEach(walk);
  };
  walk(query);
  if (/\bNATURAL\b/i.test(sql) && naturalCount === 0) problems.push('NATURAL の結合が無い');
  return problems;
}

/** 1 件の SQL の問題。問題が無ければ null */
function problemOf({ sql, expectedTables }: CombinedSqlCase): string | null {
  const result = parseMySqlQuery(sql);
  if (!result.success) {
    // 作った SQL はどれも MySQL で書ける。読めないなら、構文の誤りではなく未対応と書く
    return result.error.message.includes('対応していません') ? null : `構文の誤りとして扱った: ${result.error.message}`;
  }
  try {
    assertParseInvariants(result.query);
  } catch (error) {
    return `解析結果の構造が壊れている: ${(error as Error).message}`;
  }
  const found = collectTableNamesDeep(result.query);
  const missing = expectedTables.filter((name) => !found.has(name));
  if (missing.length) return `表が解析結果から消えた: ${missing.join(', ')}`;
  const joinProblems = collectJoinProblems(result.query, sql);
  if (joinProblems.length) return `結合の誤り: ${joinProblems.join(' / ')}`;
  const outside = collectSpansOutsideSql(result.query, sql);
  if (outside.length) return `SQL の外を指す範囲: ${outside.slice(0, 3).join(' / ')}`;
  return null;
}

describe('SQL の部品の組み合わせ', () => {
  const cases = buildCombinedSqlCases(NAMINGS);

  it('組み合わせの数が、部品を足し忘れて減っていない', () => {
    expect(cases.length).toBeGreaterThan(2000);
  });

  it('すべての組み合わせを、構文の誤りにせずに読み、書いた表を解析結果に残す', () => {
    const problems = cases.flatMap((testCase) => {
      const problem = problemOf(testCase);
      return problem ? [`${testCase.name}\n    ${testCase.sql}\n    → ${problem}`] : [];
    });
    expect(problems, `${problems.length} 件\n${problems.join('\n')}`).toEqual([]);
  }, 120_000);
});
