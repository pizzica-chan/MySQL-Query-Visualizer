import { buildAliasMap } from './alias-resolver';
import { exprForText, replaceRefs, type ExprText } from './expr-text';
import { displayIdentifier, findQualifierReferences } from './sql-lex';
import type { ConditionNode, JoinEdge, ParsedQuery, SqlFragment, TableRef } from './types';

/**
 * 比較の前に、実テーブル名にすると見分けられなくなる表の参照に印を付ける。
 *
 * 比較では別名を実テーブル名に置き換える（alias-resolver.ts）。相関サブクエリで外側と同じ表を読むと、
 * `s.a < x.a` と `x.a < s.a` がどちらも `t1.a < t1.a` になり、大小が逆の条件を「構文の違いなし」としていた。
 * 外側の表の参照を `t1（外側）` に書き換えておけば、alias-resolver.ts は別名と見なさず、そのまま残す。
 * 同じ問い合わせの中で同じ表を 2 回読むとき（自己結合）の別名は、alias-resolver.ts が残す
 */
const OUTER_MARK = '（外側）';

/** 表を指す名前（小文字）と、比較で使う名前 */
type Names = ReadonlyMap<string, string>;

const withoutMarks = (name: string) => name.replaceAll(OUTER_MARK, '');

function physicalName(table: TableRef): string {
  const name = displayIdentifier(table.table);
  return table.schema ? `${displayIdentifier(table.schema)}.${name}` : name;
}

function scopeOf(tables: TableRef[], outer: Names): { names: Names; rewrites: Names } {
  const aliases = buildAliasMap(tables, { keepSelfJoinAliases: true });
  const names = new Map<string, string>();
  const rewrites = new Map<string, string>();
  for (const table of tables) {
    const visible = (table.alias ?? table.table).toLowerCase();
    let resolved = (table.alias && aliases.get(table.alias)) ?? table.alias ?? physicalName(table);
    // `FROM (…) o JOIN o x` の x は、実テーブル名にすると派生テーブルの別名 o と重なる
    const collides = tables.some(
      (other) => other !== table && (other.alias ?? other.table).toLowerCase() === resolved.toLowerCase() && !aliases.has(other.alias ?? ''),
    );
    if (collides && table.alias) {
      resolved = `${resolved}（${table.alias.toLowerCase()}）`;
      rewrites.set(visible, resolved);
    }
    names.set(visible, resolved);
    if (!table.alias && table.schema) names.set(`${table.schema}.${table.table}`.toLowerCase(), resolved);
  }
  const used = new Set([...names.values()].map((name) => name.toLowerCase()));
  for (const [name, resolved] of outer) {
    // 内側の表が同じ名前なら、外側の表は見えない
    if (names.has(name)) continue;
    // 外側へ 1 つ離れるごとに印を 1 つ付ける
    const marked = used.has(withoutMarks(resolved).toLowerCase()) ? `${resolved}${OUTER_MARK}` : resolved;
    names.set(name, marked);
    if (marked.endsWith(OUTER_MARK)) rewrites.set(name, marked);
  }
  return { names, rewrites };
}

function rewriteExpr(text: string, expr: ExprText | undefined, rewrites: Names): ExprText {
  return replaceRefs(exprForText(text, expr, findQualifierReferences), (ref) => {
    const written = ref.schema !== undefined ? `${ref.schema}.${ref.name}` : ref.name;
    const marked = rewrites.get(written.toLowerCase());
    if (marked === undefined) return undefined;
    // データベース名付きの参照は、表の名前の部分だけが ref の範囲に入る。
    // 参照の名前も書き換えて、alias-resolver.ts がもとの別名と読まないようにする
    const marks = marked.slice(withoutMarks(marked).length);
    const replaced = ref.schema !== undefined ? `${displayIdentifier(ref.name)}${marks}` : marked;
    return { text: replaced, refs: [{ ...ref, name: replaced, start: 0, end: replaced.length }] };
  });
}

function rewriteFragment(fragment: SqlFragment, rewrites: Names): SqlFragment {
  const text = rewriteExpr(fragment.text, fragment.exprs?.text, rewrites);
  return { ...fragment, text: text.text, exprs: { text } };
}

function rewriteCondition(node: ConditionNode, scope: { names: Names; rewrites: Names }): ConditionNode {
  const label = rewriteExpr(node.label, node.exprs?.label, scope.rewrites);
  const left = node.left === undefined ? undefined : rewriteExpr(node.left, node.exprs?.left, scope.rewrites);
  const right = node.right === undefined ? undefined : rewriteExpr(node.right, node.exprs?.right, scope.rewrites);
  return {
    ...node,
    label: label.text,
    left: left?.text,
    right: right?.text,
    exprs: { label, ...(left ? { left } : {}), ...(right ? { right } : {}) },
    children: node.children?.map((child) => rewriteCondition(child, scope)),
    nestedQuery: node.nestedQuery && markOuterReferences(node.nestedQuery, scope.names),
  };
}

function rewriteJoin(join: JoinEdge, scope: { names: Names; rewrites: Names }): JoinEdge {
  const condition = rewriteExpr(join.condition, join.exprs?.condition, scope.rewrites);
  const parts = join.conditionParts;
  const left = parts && rewriteExpr(parts.left, join.exprs?.left, scope.rewrites);
  const right = parts && rewriteExpr(parts.right, join.exprs?.right, scope.rewrites);
  return {
    ...join,
    condition: condition.text,
    exprs: { condition, ...(left ? { left } : {}), ...(right ? { right } : {}) },
    conditionParts: parts && { ...parts, left: left!.text, right: right!.text },
    conditionRoot: join.conditionRoot && rewriteCondition(join.conditionRoot, scope),
  };
}

export function markOuterReferences(query: ParsedQuery, outer: Names = new Map()): ParsedQuery {
  const scope = scopeOf(query.tables, outer);
  const { names, rewrites } = scope;
  return {
    ...query,
    tables: query.tables.map((table) =>
      table.derivedQuery ? { ...table, derivedQuery: markOuterReferences(table.derivedQuery, names) } : table,
    ),
    joins: query.joins.map((join) => rewriteJoin(join, scope)),
    where: query.where && rewriteCondition(query.where, scope),
    having: query.having && rewriteCondition(query.having, scope),
    columns: query.columns.map((column) => {
      const expression = rewriteExpr(column.expression, column.exprs?.expression, rewrites);
      return { ...column, expression: expression.text, exprs: { expression } };
    }),
    setClauses: query.setClauses?.map((set) => {
      const label = rewriteExpr(set.label, set.exprs?.label, rewrites);
      const value = rewriteExpr(set.value, set.exprs?.value, rewrites);
      return { ...set, label: label.text, value: value.text, exprs: { label, value } };
    }),
    groupBy: query.groupBy.map((fragment) => rewriteFragment(fragment, rewrites)),
    orderBy: query.orderBy.map((fragment) => rewriteFragment(fragment, rewrites)),
    // WINDOW 句は alias-resolver.ts が置き換えないので、ここで別名を実テーブル名にする
    windows: query.windows?.map((fragment) => rewriteFragment(fragment, names)),
    // UNION のブランチは内側ではなく隣にあるので、この問い合わせの名前を渡さない
    unionBranches: query.unionBranches?.map((branch) => ({ ...branch, query: markOuterReferences(branch.query, outer) })),
    ctes: query.ctes?.map((cte) => ({ ...cte, query: markOuterReferences(cte.query, outer) })),
    embeddedSubqueries: query.embeddedSubqueries?.map((sub) => markOuterReferences(sub, names)),
  };
}
