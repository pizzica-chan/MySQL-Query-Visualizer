import type { ParsedQuery, TableRef } from './types';

/**
 * 結合のまとまり（`a LEFT JOIN (b JOIN c ON …) ON …` の括弧の中）は、1 つの表（TableRef の joinGroupNames）として持つ。
 * 派生テーブルと違い、外側の式から中の表の名前で列を読むので、名前で表を探す所では中の表まで広げる
 */
export function expandJoinGroups(tables: readonly TableRef[]): TableRef[] {
  return tables.flatMap((table) => (table.joinGroupNames ? expandJoinGroups(table.derivedQuery?.tables ?? []) : [table]));
}

/** 結合のまとまりの表示名。`(b LEFT JOIN c)` のように、中の結合を書く。nameOf はまとまりでない表の名前 */
export function joinGroupLabel({ tables, joins }: ParsedQuery, nameOf: (table: TableRef) => string): string {
  const parts = tables.map((table, i) => {
    const name = table.joinGroupNames && table.derivedQuery ? joinGroupLabel(table.derivedQuery, nameOf) : nameOf(table);
    const join = joins[i - 1];
    if (!join) return name;
    const type = join.type === 'INNER JOIN' ? 'JOIN' : join.type;
    return `${join.isNatural ? 'NATURAL ' : ''}${type} ${name}`;
  });
  return `(${parts.join(' ')})`;
}

/** この表を指す名前。結合のまとまりなら、中の表を指す名前のすべて（別名を実テーブル名に置き換えた後の名前も含む） */
export function tableNamesOf(table: TableRef): string[] {
  const members = table.joinGroupNames ? expandJoinGroups([table]) : [table];
  const names = members.flatMap((member) => [
    member.alias,
    member.table,
    member.displayName,
    member.schema ? `${member.schema}.${member.table}` : undefined,
  ]);
  return [...new Set([...(table.joinGroupNames ?? []), ...names])].filter((name): name is string => Boolean(name));
}

/** 結合のまとまりの中身。サブクエリとして書いたものではないので、サブクエリとして説明する所から除くのに使う */
export function joinGroupQueries(queries: readonly ParsedQuery[]): Set<ParsedQuery> {
  const groups = new Set<ParsedQuery>();
  const visit = ({ tables }: ParsedQuery): void => {
    for (const { joinGroupNames, derivedQuery } of tables) {
      if (!joinGroupNames || !derivedQuery) continue;
      groups.add(derivedQuery);
      visit(derivedQuery);
    }
  };
  queries.forEach(visit);
  return groups;
}
