import { joinGroupQueries } from './join-group';
import { collectSubqueryRefsExcludingUnionBranches, type SubqueryRef } from './query-utils';
import type { ParsedQuery } from './types';

/**
 * 「サブクエリ」の欄に出すサブクエリ。SQL の同じ場所に書いたものは 1 つにまとめる。
 * - UNION の最初のブランチは最上位と unionBranches[0] の両方が持つ。そのまま集めると、その中のサブクエリが 2 つずつ出る
 * - 1 つの CTE を 2 回読むと（`FROM c x JOIN c y`）、中身も 2 つ出る。見出しには CTE の名前を出す
 */
export function collectDisplayedSubqueries(root: ParsedQuery): SubqueryRef[] {
  const start: ParsedQuery = root.unionBranches
    ? { ...root, tables: [], joins: [], where: undefined, having: undefined, embeddedSubqueries: undefined }
    : root;
  const refs = collectSubqueryRefsExcludingUnionBranches(start);

  const cteNames = new Map<ParsedQuery, string>();
  for (const query of [root, ...(root.unionBranches ?? []).map((branch) => branch.query), ...refs.map((ref) => ref.query)]) {
    for (const table of query.tables) {
      if (table.cteName && table.derivedQuery) cteNames.set(table.derivedQuery, table.cteName);
    }
    for (const branch of query.unionBranches ?? []) {
      for (const table of branch.query.tables) {
        if (table.cteName && table.derivedQuery) cteNames.set(table.derivedQuery, table.cteName);
      }
    }
  }

  const groups = joinGroupQueries([root, ...(root.unionBranches ?? []).map((branch) => branch.query), ...refs.map((ref) => ref.query)]);
  const seen = new Set<string>();
  return refs
    .filter(({ query: { sourceSpan } }) => {
      if (!sourceSpan) return true;
      const key = `${sourceSpan.start}:${sourceSpan.end}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(({ query, title }) => {
      const cteName = cteNames.get(query);
      if (groups.has(query)) return { query, title: `まとめて結合する表 ${title}` };
      return { query, title: cteName ? `${cteName}（CTE）` : title };
    });
}
