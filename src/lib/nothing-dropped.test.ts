import { describe, expect, it } from 'vitest';
import { lexDdl } from './ddl-lexer';
import { QUERY_GRAMMAR_VALID, QUERY_NO_PROBLEMS } from './fixtures/query-grammar-samples';
import { SQL_TEST_CASES } from './fixtures/sql-cases';
import { SYNTAX_SAMPLES } from './fixtures/syntax-samples';
import { MYSQL_RESERVED_WORDS } from './mysql-reserved-words';
import { parseMySqlQuery } from './parser';
import { buildQueryEffect, buildUnionQueryEffect } from './query-effect';
import { collectSubqueriesExcludingUnionBranches } from './query-utils';

/**
 * SQL に書いた名前と値が、解析結果と画面の説明から抜け落ちていないかを、総当たりで確かめる。
 * 名前か値を 1 つだけ、ほかに出てこないものに置き換えて、解析結果と作用説明の中にそれがあるかを見る。
 * 抜け落ちても構文エラーにはならず、その句の無い SQL として説明してしまうので、個々の構文のテストでは気づけなかった
 * （WINDOW 句の後ろの LIMIT、SELECT … INTO、値と並べたサブクエリの IN、ブランチの WITH が抜け落ちていた）
 */
const NAME = 'zzq1';
const NUMBER = '98765';

/** 置き換えた SQL と、探す文字列 */
function* replacements(sql: string): Generator<{ sql: string; find: string }> {
  for (const token of lexDdl(sql).tokens) {
    const replace = (text: string, find: string) => ({ sql: sql.slice(0, token.start) + text + sql.slice(token.end), find });
    if (token.kind === 'number' && /^\d+$/.test(token.text)) yield replace(NUMBER, NUMBER);
    else if (token.kind === 'string') yield replace(`'${NAME}'`, NAME);
    else if (token.kind === 'quoted') yield replace(`\`${NAME}\``, NAME);
    else if (token.kind === 'word' && !MYSQL_RESERVED_WORDS.has(token.upper)) yield replace(NAME, NAME);
  }
}

const withoutPositions = (value: unknown): string =>
  JSON.stringify(value, (key, child: unknown) => (key === 'rawSql' || /span$/i.test(key) ? undefined : child)).toLowerCase();

/** 解析結果に残さないと決めたもの */
const DROPPED_ON_PURPOSE: readonly RegExp[] = [
  // 索引の指定は返す行を変えない（REMOVED_MODIFIER_HANDLING）
  /\b(?:USE|FORCE|IGNORE)\s+(?:INDEX|KEY)\b/i,
  // 括弧の中の ORDER BY は、括弧の後ろに ORDER BY を書くと使われない
  /^\(SELECT .* ORDER BY .*\) ORDER BY /i,
  // 名前が合わない削除の対象は、どの表のことか決まらない（MySQL では ERROR 1109）
  new RegExp(`^DELETE .*\\b${NAME}\\.\\w+(?:\\.\\*)?(?:,.*)? FROM `, 'i'),
  // ODBC の `{ OJ … }`・`{d '…'}` の、波括弧の後ろの語。MySQL は意味を持たせずに読み飛ばす
  new RegExp(`\\{ ?${NAME} `, 'i'),
  // 重ねて書いた COLLATE は、最後のものだけが効く
  /COLLATE \S+ COLLATE /i,
];

describe('SQL に書いた名前と値', () => {
  const sqls = [
    ...new Set([
      ...SQL_TEST_CASES.filter((testCase) => testCase.expectSuccess).map((testCase) => testCase.sql),
      ...SYNTAX_SAMPLES.map((sample) => sample.sql),
      ...QUERY_GRAMMAR_VALID,
      ...QUERY_NO_PROBLEMS,
    ]),
  ].filter((sql) => sql.length < 600 && parseMySqlQuery(sql).success);

  it('解析結果と作用説明のどこかに残る', { timeout: 60_000 }, () => {
    const dropped: string[] = [];
    const hidden: string[] = [];
    const leaked = new Set<string>();
    let tried = 0;
    for (const original of sqls) {
      for (const { sql, find } of replacements(original)) {
        const result = parseMySqlQuery(sql);
        if (!result.success) continue;
        tried += 1;
        // 式の文字列の中に構文木の JSON が入っていれば、知らない形の式をそのまま画面に出している
        if (withoutPositions(result.query).includes('\\"type\\":')) leaked.add(original);
        if (!withoutPositions(result.query).includes(find)) {
          if (!DROPPED_ON_PURPOSE.some((pattern) => pattern.test(sql))) dropped.push(sql);
          continue;
        }
        const queries = [result.query, ...collectSubqueriesExcludingUnionBranches(result.query)];
        const shown = queries.some((query) =>
          withoutPositions([buildQueryEffect(query, 'sql'), buildUnionQueryEffect(query, 'sql')]).includes(find),
        );
        // どこからも読まれていない CTE の中身は出さない（読まれていないことを書く）
        if (!shown && !withoutPositions(buildQueryEffect(result.query, 'sql')).includes('どこからも読まれていない')) hidden.push(sql);
      }
    }
    expect(dropped).toEqual([]);
    expect(hidden).toEqual([]);
    expect([...leaked]).toEqual([]);
    expect(tried).toBeGreaterThan(2000);
  });
});
