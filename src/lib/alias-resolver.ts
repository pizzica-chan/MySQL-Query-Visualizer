import { exprForText, replaceRefs, type ExprText } from './expr-text';
import { displayIdentifier, findQualifierReferences } from './sql-lex';
import type { ConditionNode, JoinEdge, JoinEdgeExprs, ParsedQuery, SetClause, DeleteTarget, SqlFragment, TableRef } from './types';

export interface AliasResolutionOptions {
  /**
   * 同じ実テーブルを複数回参照する（自己結合）とき、その別名を実テーブル名へ潰さない。
   * 表示上は潰しても別途エイリアスを併記できるが、比較では u1 と u2 が同一名になり
   * 「出力列や条件がどちらのインスタンスに掛かるか」の違いが消えてしまうため、比較側では true にする。
   */
  keepSelfJoinAliases?: boolean;
  /**
   * 外側の問い合わせの別名（内部で使う）。相関サブクエリの `WHERE e.mgr = d.mgr` の d は外側の表なので、
   * 外側の別名でも置き換える。置き換えないと、実テーブル名で表示したときに、その別名だけが残る
   */
  outerAliases?: Map<string, string>;
  /**
   * 外側の問い合わせの表を指す名前（小文字）と、置き換えたあとの名前（内部で使う。keepSelfJoinAliases のときだけ）。
   * 別名の無い表も入れる
   */
  outerNames?: Map<string, string>;
}

/**
 * 内側と同じ名前になる外側の表に付ける印。相関サブクエリで外側と同じ表を読むとき、どちらも実テーブル名にすると、
 * `s.a < x.a` と `x.a < s.a` が同じ `t1.a < t1.a` になり、比較で違いが消える。外側へ 1 つ離れるごとに 1 つ付ける
 */
const OUTER_MARK = '（外側）';

function physicalTableName(table: TableRef): string {
  return table.schema ? `${table.schema}.${table.table}` : table.table;
}

/** 置き換えに書く実テーブル名。空白などを含む名前は、式の表示と同じく引用符で囲む */
function displayedPhysicalName(table: TableRef): string {
  const name = displayIdentifier(table.table);
  return table.schema ? `${displayIdentifier(table.schema)}.${name}` : name;
}

/** 同じ実テーブルを 2 回以上参照しているときの、その正規化名の集合。派生テーブルの別名も 1 つと数える */
function selfJoinedPhysicalNames(tables: TableRef[]): Set<string> {
  const counts = new Map<string, number>();
  for (const t of tables) {
    // 派生テーブルの別名と同じ名前の実テーブルも、置き換えると見分けられなくなる（`FROM (…) o JOIN o x`）
    const key = (t.isDerived ? (t.alias ?? '') : physicalTableName(t)).toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const duplicated = new Set<string>();
  for (const [key, count] of counts) {
    if (count > 1) duplicated.add(key);
  }
  return duplicated;
}

export function buildAliasMap(
  tables: TableRef[],
  options: AliasResolutionOptions = {},
): Map<string, string> {
  const selfJoined = options.keepSelfJoinAliases ? selfJoinedPhysicalNames(tables) : null;
  const map = new Map<string, string>();
  for (const t of tables) {
    if (!t.alias || t.isDerived) continue;
    const physical = physicalTableName(t);
    if (selfJoined?.has(physical.toLowerCase())) continue;
    map.set(t.alias, displayedPhysicalName(t));
  }
  return map;
}

/**
 * 式の中の別名の参照（`u.id` の u）を実テーブル名へ置き換える。置き換えた式も、表の参照の位置を持つ。
 * 参照は、解析のときに記録した位置（expr が text と同じ文字列のとき）を使い、記録が無ければ text を読み直して探す。
 * 記録した位置を使えば、MySQL のシステム変数（`@@session.sql_mode` の session）や、データベース名・パッケージ名付きの
 * 関数（`s.f(1)` の s）を、別名と同じ名前でも置き換えない。文字列・コメントの中（`note = 'u.name'`）と、引用符で囲んだ名前の中も置き換えない
 */
export function resolveAliasesInExpr(text: string, expr: ExprText | undefined, aliasMap: Map<string, string>): ExprText {
  const source = exprForText(text, expr, findQualifierReferences);
  if (!text || aliasMap.size === 0) return source;
  // 別名の参照は大文字小文字を区別しない（`u` と `U` は同じ別名）。MySQL の別名と、Oracle の引用符で囲まない名前がそうなる
  const tableByAlias = new Map([...aliasMap].map(([alias, table]) => [alias.toLowerCase(), table]));
  return replaceRefs(source, (ref) => {
    // データベース名（Oracle ではスキーマ名）付きの参照（`db.u.x`）の u は、別名ではなく表の名前なので置き換えない。
    // 外側の表の印だけは付ける
    if (ref.schema !== undefined) {
      const outer = tableByAlias.get(`${ref.schema}.${ref.name}`.toLowerCase());
      const mark = outer?.slice(outer.replaceAll(OUTER_MARK, '').length);
      if (!mark) return undefined;
      const text = `${source.text.slice(ref.start, ref.end)}${mark}`;
      return { text, refs: [{ name: `${ref.name}${mark}`, start: 0, end: text.length, schema: ref.schema }] };
    }
    const tableName = tableByAlias.get(ref.name.toLowerCase());
    return tableName === undefined ? undefined : physicalNameExpr(tableName);
  });
}

/**
 * 置き換えに書く実テーブル名（buildAliasMap の値。`mydb.users` や、引用符で囲んだ名前）を、表の参照の式にする。
 * データベース名（Oracle ではスキーマ名）付きなら、表の名前の部分を、データベース名を持つ参照にする
 */
function physicalNameExpr(tableName: string): ExprText {
  // 名前は displayedPhysicalName が組み立てたもの。「名前.」の形にして読めば、データベース名と表の名前に分かれる
  const parts = findQualifierReferences(`${tableName}.x`);
  const table = parts[parts.length - 1];
  if (!table) return { text: tableName, refs: [] };
  const schema = parts.length > 1 ? parts[parts.length - 2]!.name : undefined;
  return {
    text: tableName,
    refs: [{ name: table.name, start: table.start, end: table.end, ...(schema !== undefined ? { schema } : {}) }],
  };
}

/** 文字列だけを置き換える（表の参照の位置を持たない値に使う） */
export function resolveAliasesInText(text: string, aliasMap: Map<string, string>): string {
  return resolveAliasesInExpr(text, undefined, aliasMap).text;
}

function resolveStandaloneAlias(name: string, aliasMap: Map<string, string>): string {
  const direct = aliasMap.get(name);
  if (direct) return direct;
  // 別名の参照は大文字小文字を区別しない（SET / DELETE 対象の `U` と `u` は同じ）
  const lowered = name.toLowerCase();
  for (const [alias, physical] of aliasMap) {
    if (alias.toLowerCase() === lowered) return physical;
  }
  return name;
}

function resolveConditionNode(
  node: ConditionNode,
  aliasMap: Map<string, string>,
  options: AliasResolutionOptions,
): ConditionNode {
  const label = resolveAliasesInExpr(node.label, node.exprs?.label, aliasMap);
  const left = node.left ? resolveAliasesInExpr(node.left, node.exprs?.left, aliasMap) : undefined;
  const right = node.right ? resolveAliasesInExpr(node.right, node.exprs?.right, aliasMap) : undefined;
  return {
    ...node,
    label: label.text,
    left: left?.text,
    right: right?.text,
    exprs: { label, ...(left ? { left } : {}), ...(right ? { right } : {}) },
    children: node.children?.map((child) => resolveConditionNode(child, aliasMap, options)),
    nestedQuery: node.nestedQuery
      ? applyAliasResolution(node.nestedQuery, true, options)
      : undefined,
  };
}

function resolveTableRef(
  table: TableRef,
  options: AliasResolutionOptions,
  aliasMap: Map<string, string>,
): TableRef {
  // 別名を残したテーブル（自己結合）は表示名も別名のままにする。
  // 条件式が `u1.id` のままなのに表示名だけ `users` にすると、
  // どちらのインスタンスの話か読み取れなくなる
  const keepsAlias = Boolean(table.alias) && !aliasMap.has(table.alias!);
  const displayName =
    table.isDerived || keepsAlias
      ? table.displayName
      : table.schema
        ? `${table.schema}.${table.table}`
        : table.table;
  return {
    ...table,
    displayName,
    derivedQuery: table.derivedQuery
      ? applyAliasResolution(table.derivedQuery, true, options)
      : undefined,
  };
}

function resolveJoin(
  join: JoinEdge,
  aliasMap: Map<string, string>,
  options: AliasResolutionOptions,
): JoinEdge {
  const condition = resolveAliasesInExpr(join.condition, join.exprs?.condition, aliasMap);
  const left = join.conditionParts ? resolveAliasesInExpr(join.conditionParts.left, join.exprs?.left, aliasMap) : undefined;
  const right = join.conditionParts ? resolveAliasesInExpr(join.conditionParts.right, join.exprs?.right, aliasMap) : undefined;
  const exprs: JoinEdgeExprs = { condition, ...(left ? { left } : {}), ...(right ? { right } : {}) };
  return {
    ...join,
    layoutCondition: join.layoutCondition ?? join.condition,
    layoutConditionParts: join.layoutConditionParts ?? join.conditionParts,
    layoutConditionRoot: join.layoutConditionRoot ?? join.conditionRoot,
    layoutExprs: join.layoutExprs ?? join.exprs,
    condition: condition.text,
    exprs,
    conditionParts: join.conditionParts
      ? {
          left: left!.text,
          operator: join.conditionParts.operator,
          right: right!.text,
        }
      : undefined,
    conditionRoot: join.conditionRoot
      ? resolveConditionNode(join.conditionRoot, aliasMap, options)
      : undefined,
  };
}

function resolveSetClause(set: SetClause, aliasMap: Map<string, string>): SetClause {
  const label = resolveAliasesInExpr(set.label, set.exprs?.label, aliasMap);
  return {
    ...set,
    label: label.text,
    exprs: { ...set.exprs, label },
    table: set.table ? resolveStandaloneAlias(set.table, aliasMap) : undefined,
  };
}

function resolveFragment(fragment: SqlFragment, aliasMap: Map<string, string>): SqlFragment {
  const text = resolveAliasesInExpr(fragment.text, fragment.exprs?.text, aliasMap);
  return { ...fragment, text: text.text, exprs: { text } };
}

function resolveDeleteTarget(target: DeleteTarget, aliasMap: Map<string, string>): DeleteTarget {
  const resolvedName = resolveStandaloneAlias(target.name, aliasMap);
  return {
    name: resolvedName,
    label: resolvedName,
  };
}

/**
 * 外側の問い合わせの別名を足す。内側の表の名前（別名か、別名の無い表の名前）と同じものは、内側の表を指すので足さない
 * （`WHERE EXISTS (SELECT 1 FROM dept e WHERE e.id = 1)` の e は、外側の e ではなく dept）
 */
function withOuterAliases(
  own: Map<string, string>,
  tables: TableRef[],
  outer: Map<string, string> | undefined,
): Map<string, string> {
  if (!outer || outer.size === 0) return own;
  const shadowed = new Set(tables.map((t) => (t.alias ?? t.table).toLowerCase()));
  const merged = new Map(own);
  for (const [alias, physical] of outer) {
    if (!shadowed.has(alias.toLowerCase()) && !merged.has(alias)) merged.set(alias, physical);
  }
  return merged;
}

/**
 * 比較用の名前の対応。map は式の中の名前の置き換え、names は入れ子の問い合わせに渡す、この問い合わせから見える表の名前。
 * 外側の表のうち、置き換えたあとの名前がこの問い合わせの表と同じになるものには、印（OUTER_MARK）を付ける
 */
function scopedNames(
  own: Map<string, string>,
  tables: TableRef[],
  outer: Map<string, string> = new Map(),
): { map: Map<string, string>; names: Map<string, string> } {
  const names = new Map<string, string>();
  for (const table of tables) {
    const resolved = (table.alias && own.get(table.alias)) ?? table.alias ?? displayedPhysicalName(table);
    names.set((table.alias ?? table.table).toLowerCase(), resolved);
    if (!table.alias && table.schema) names.set(physicalTableName(table).toLowerCase(), resolved);
  }
  const used = new Set([...names.values()].map((name) => name.toLowerCase()));
  const map = new Map(own);
  for (const [name, resolved] of outer) {
    if (names.has(name)) continue;
    const marked = used.has(resolved.replaceAll(OUTER_MARK, '').toLowerCase()) ? `${resolved}${OUTER_MARK}` : resolved;
    names.set(name, marked);
    map.set(name, marked);
  }
  return { map, names };
}

/** 解析結果の表示・比較用にエイリアスを実テーブル名へ置換する */
export function applyAliasResolution(
  query: ParsedQuery,
  enabled: boolean,
  options: AliasResolutionOptions = {},
): ParsedQuery {
  if (!enabled) return query;

  // UNION のブランチは、この問い合わせの内側ではなく隣にあるので、この問い合わせの別名を渡さない
  const branchOptions = options;
  const own = buildAliasMap(query.tables, options);
  let aliasMap: Map<string, string>;
  // 入れ子の問い合わせ（サブクエリ・派生テーブル）には、この問い合わせの別名を外側の別名として渡す
  if (options.keepSelfJoinAliases) {
    const scoped = scopedNames(own, query.tables, options.outerNames);
    aliasMap = scoped.map;
    options = { ...options, outerNames: scoped.names };
  } else {
    aliasMap = withOuterAliases(own, query.tables, options.outerAliases);
    options = { ...options, outerAliases: aliasMap };
  }

  return {
    ...query,
    tables: query.tables.map((table) => resolveTableRef(table, options, aliasMap)),
    joins: query.joins.map((j) => resolveJoin(j, aliasMap, options)),
    where: query.where ? resolveConditionNode(query.where, aliasMap, options) : undefined,
    having: query.having ? resolveConditionNode(query.having, aliasMap, options) : undefined,
    columns: query.columns.map((col) => {
      const expression = resolveAliasesInExpr(col.expression, col.exprs?.expression, aliasMap);
      return { ...col, expression: expression.text, exprs: { expression } };
    }),
    setClauses: query.setClauses?.map((s) => resolveSetClause(s, aliasMap)),
    deleteTargets: query.deleteTargets?.map((d) => resolveDeleteTarget(d, aliasMap)),
    groupBy: query.groupBy.map((g) => resolveFragment(g, aliasMap)),
    orderBy: query.orderBy.map((o) => resolveFragment(o, aliasMap)),
    unionBranches: query.unionBranches?.map((branch) => ({
      ...branch,
      query: applyAliasResolution(branch.query, true, branchOptions),
    })),
    embeddedSubqueries: query.embeddedSubqueries?.map((sub) => applyAliasResolution(sub, true, options)),
  };
}

export function formatTableLabel(table: TableRef, resolved: boolean): { primary: string; aliasNote?: string } {
  if (table.isDerived) {
    return { primary: table.displayName, aliasNote: table.alias };
  }
  if (!resolved || !table.alias) {
    return { primary: table.displayName };
  }
  const primary = table.schema ? `${table.schema}.${table.table}` : table.table;
  return { primary, aliasNote: table.alias };
}
