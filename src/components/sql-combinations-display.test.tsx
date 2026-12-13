// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QueryEffectBanner } from './QueryEffectPanel';
import { SubqueryDetail } from './SubqueryDetail';
import { applyAliasResolution } from '../lib/alias-resolver';
import { buildCombinedSqlCases, NAMINGS } from '../lib/fixtures/sql-combinations';
import { parseMySqlQuery } from '../lib/parser';
import { collectSubqueryRefsExcludingUnionBranches } from '../lib/query-utils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * SQL の部品の組み合わせ（fixtures/sql-combinations.ts）を、画面と同じ部品で描画し、
 * SQL に書いた表の名前が画面から消えていないかを確かめる。
 * 解析結果に表が残っていても、画面に出す処理が 1 本目のブランチだけを描くなどして、表が見えなくなることがある
 * （UNION のサブクエリの 2 本目のブランチの表が、サブクエリのタブにも出ていなかった）。
 * 描くのは、文字を確かめるタブ（SQL構造・作用説明・サブクエリ）の中身。AnalysisResult と同じ props で描く。
 * JOIN 図（React Flow）は描かない。数千件を描くとメモリが足りなくなる
 */
let container: HTMLDivElement;
let root: Root;

beforeAll(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterAll(() => {
  act(() => root.unmount());
  container.remove();
});

/** タブごとの文字。読めない SQL なら null */
function renderTabTexts(sql: string, resolveAliases: boolean): { structure: string; narrative: string; nested: string } | null {
  const result = parseMySqlQuery(sql);
  if (!result.success) return null;
  // App と同じく、自己結合の別名は残して置き換える
  const query = applyAliasResolution(result.query, resolveAliases, { keepSelfJoinAliases: true });
  const subqueries = collectSubqueryRefsExcludingUnionBranches(query);
  act(() => {
    root.render(
      <>
        <div data-tab="structure">
          <QueryEffectBanner query={query} variant="structure" resolveAliases={resolveAliases} onSourceSpanSelect={() => {}} />
        </div>
        <div data-tab="narrative">
          <QueryEffectBanner query={query} variant="narrative" resolveAliases={resolveAliases} />
        </div>
        <div data-tab="nested">
          {subqueries.map(({ query: subquery, title }, index) => (
            <SubqueryDetail key={index} query={subquery} title={title} resolveAliases={resolveAliases} />
          ))}
        </div>
      </>,
    );
  });
  // textContent は要素の間を区切らずにつなぐ（別々の欄の t1 と t2 が t1t2 になる）ので、テキストのノードごとに改行で区切る
  const textOf = (tab: string) => {
    const element = container.querySelector(`[data-tab="${tab}"]`);
    if (!element) return '';
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const parts: string[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) parts.push(node.nodeValue ?? '');
    return parts.join('\n');
  };
  return { structure: textOf('structure'), narrative: textOf('narrative'), nested: textOf('nested') };
}

/**
 * text の中に、name が名前として出ているか。前後が英数字・_・$ なら数えない
 * （includes で探すと、1 文字の表の名前 o が、ほかの語の中の o に一致して、確かめたことにならない）。
 * 日本語の文字は前後にあってよい（画面の文は「oを起点に」のように、名前に日本語を続けて書く）
 */
function appearsAsName(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`).test(text);
}

describe('SQL の部品の組み合わせを画面に出したとき', () => {
  // 描画は解析より遅いので、名前の書き方と「別名を実テーブル名で表示」の組を 2 つに絞る
  it.each([
    { naming: NAMINGS[0]!, resolveAliases: false },
    { naming: NAMINGS[3]!, resolveAliases: true },
    { naming: NAMINGS[4]!, resolveAliases: true },
  ])(
    'SQL に書いた表の名前が、SQL構造・作用説明・サブクエリのどこかに出る（$naming.name、別名を実テーブル名で表示: $resolveAliases）',
    ({ naming, resolveAliases }) => {
      const problems: string[] = [];
      for (const { name, sql, expectedTables } of buildCombinedSqlCases([naming])) {
        const texts = renderTabTexts(sql, resolveAliases);
        if (!texts) continue; // 読めない SQL は sql-combinations.test.ts が確かめる
        const all = `${texts.structure}\n${texts.narrative}\n${texts.nested}`;
        const missing = expectedTables.filter((table) => !appearsAsName(all, table));
        if (missing.length) problems.push(`${name}\n    ${sql}\n    → 画面に出ない表: ${missing.join(', ')}`);
      }
      expect(problems, `${problems.length} 件\n${problems.join('\n')}`).toEqual([]);
    },
    600_000,
  );
});
