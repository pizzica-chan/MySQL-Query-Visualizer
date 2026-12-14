/* eslint-disable @typescript-eslint/no-explicit-any -- node-sql-parser の AST を扱う */

/**
 * SELECT DISTINCT の ORDER BY に、SELECT の列に無い列を書いた SQL。
 *
 * MySQL 8.4 の既定の sql_mode には ONLY_FULL_GROUP_BY が入っていて（MySQL 8.4 リファレンスの Server SQL Modes）、このとき MySQL は DISTINCT の SELECT の
 * ORDER BY で SELECT の列に無い列を使うとエラー 3065（ER_FIELD_IN_ORDER_NOT_SELECT）にする。DISTINCT で重複を除いたあとの
 * 1 行には、その列の値が 1 つに決まらないため。SQL パーサーは受け付けるので、MySQL では動かない SQL の作用を説明してしまう。
 *
 * 次の判定は MySQL 8.4（既定の sql_mode）で実際に実行して確かめた。
 * - ORDER BY の式が SELECT の式と同じなら書ける（`SELECT DISTINCT a + b … ORDER BY a + b`）
 * - それ以外は、式の中の列がどれも SELECT に列そのものとして書いてあれば書ける（`SELECT DISTINCT a, b … ORDER BY a + b`）。
 *   SELECT の別名も使える。`SELECT DISTINCT a + 1 … ORDER BY a` は、a を列そのものとしては選んでいないのでエラー
 * - GROUP BY が無ければ、主キーの列を選んでいてもエラーになる（関数従属は見ない）。WHERE で値を 1 つに絞っていてもエラー
 * - 集約関数・ウィンドウ関数・ANY_VALUE() の中の列は対象外
 * - ORDER BY のサブクエリの中の列でも、この SELECT の表を参照していればエラー。外側の問い合わせの表なら書ける
 * - 派生テーブルと WITH の本体と UNION の括弧で囲んだブランチでもエラー。式の中のサブクエリ（IN・EXISTS・比較など）では、
 *   LIMIT が無いと ORDER BY を使わないのでエラーにならず、LIMIT があるとエラーになる
 * - sql_mode から ONLY_FULL_GROUP_BY を外すとエラーにならない。このツールは既定の sql_mode で判定する
 *
 * GROUP BY か集約関数のある SELECT は調べない。GROUP BY の列が主キーなどで、ほかの列の値が 1 つに決まる（関数従属）なら、
 * MySQL は SELECT の列に無い列でも並べ替えられる（`SELECT DISTINCT id … GROUP BY id ORDER BY b` は、id が主キーなら書ける）。
 * 表の定義は SQL から分からないので、調べると正しい SQL をエラーにしてしまう。同じ理由で、GROUP BY に無い列を使ったときの
 * エラー 1055 も調べない。
 *
 * 表の定義が分からないので、正しい SQL をエラーにしないよう、判定できないものは調べない。
 * - SELECT に `*` があれば調べない。`表.*` があれば、その表の列と、表を書いていない列は調べない
 * - 表を書いていない列は、外側の問い合わせの列かもしれないので、外側を参照できる SELECT では調べない
 * - SELECT に表を書かずに選んだ列は、ORDER BY でどの表を書いても、その列とみなす（どの表の列かは、表の定義で決まる）
 */
export function findDistinctOrderByOutsideSelect(ast: any): any | null {
  return visit(ast, false);
}

/** SELECT のブロックを探す。hasOuter は、そのブロックが外側の問い合わせの列を参照できるか */
function visit(node: any, hasOuter: boolean): any | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = visit(item, hasOuter);
      if (found) return found;
    }
    return null;
  }
  if (node.type === 'select') return visitSelectChain(node, hasOuter, 'statement');
  if (node.ast) return visit(node.ast, hasOuter);
  // UPDATE と DELETE。表の並び（JOIN する派生テーブル）と WITH の本体のほかは、式の中のサブクエリ
  for (const cte of node.with ?? []) {
    const stmt = cte?.stmt?.ast ?? cte?.stmt;
    const found = stmt?.type === 'select' ? visitSelectChain(stmt, false, 'derived') : null;
    if (found) return found;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key === 'with') continue;
    const found = (key === 'table' || key === 'from') && Array.isArray(value) ? visitFromItems(value, hasOuter) : visitExpressions(value);
    if (found) return found;
  }
  return null;
}

type BlockKind = 'statement' | 'derived' | 'expression';

/** UNION でつないだ SELECT の並びを調べ、中のサブクエリへ進む */
function visitSelectChain(head: any, hasOuter: boolean, kind: BlockKind): any | null {
  const chain: any[] = [];
  for (let branch = head; branch; branch = branch._next) chain.push(branch);
  for (const branch of chain) {
    // UNION のとき、括弧の無いブランチの ORDER BY は UNION 全体のもの（括弧の無い最後のブランチに付く）
    const ownOrderBy = chain.length === 1 || Boolean(branch.parentheses_symbol);
    // 式の中のサブクエリでは、LIMIT が無いと MySQL は ORDER BY を使わない
    const orderByUsed = kind !== 'expression' || Boolean(branch.limit?.value?.length);
    if (ownOrderBy && orderByUsed) {
      const found = checkBlock(branch, hasOuter);
      if (found) return found;
    }
    const found = visitChildren(branch, hasOuter);
    if (found) return found;
  }
  for (const cte of head.with ?? []) {
    const stmt = cte?.stmt?.ast ?? cte?.stmt;
    const found = stmt?.type === 'select' ? visitSelectChain(stmt, false, 'derived') : null;
    if (found) return found;
  }
  return null;
}

/** 1 つの SELECT の中の、派生テーブルと式の中のサブクエリへ進む */
function visitChildren(select: any, hasOuter: boolean): any | null {
  for (const [key, value] of Object.entries(select)) {
    if (key === 'loc' || key === '_next' || key === 'with') continue;
    const found = key === 'from' && Array.isArray(value) ? visitFromItems(value, hasOuter) : visitExpressions(value);
    if (found) return found;
  }
  return null;
}

/** FROM の表の並び。派生テーブルと、ON の中のサブクエリへ進む */
function visitFromItems(items: any[], hasOuter: boolean): any | null {
  for (const item of items) {
    const derived = item?.expr?.ast;
    if (derived?.type === 'select') {
      const lateral = String(item.prefix ?? '').toUpperCase() === 'LATERAL';
      const found = visitSelectChain(derived, hasOuter || lateral, 'derived');
      if (found) return found;
    }
    const found = visitExpressions(item?.on);
    if (found) return found;
  }
  return null;
}

/** 式の中のサブクエリ。外側の問い合わせの列を参照できる */
function visitExpressions(node: any): any | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = visitExpressions(item);
      if (found) return found;
    }
    return null;
  }
  if (node.type === 'select') return visitSelectChain(node, true, 'expression');
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc') continue;
    const found = visitExpressions(value);
    if (found) return found;
  }
  return null;
}

interface ColumnRef {
  node: any;
  table: string | null;
  column: string;
}

function columnName(node: any): string {
  const column = node.column;
  return String(typeof column === 'string' ? column : (column?.expr?.value ?? '')).toLowerCase();
}

function columnRefOf(node: any): ColumnRef | null {
  if (node?.type !== 'column_ref') return null;
  const column = columnName(node);
  if (!column) return null;
  return { node, table: node.table ? String(node.table).toLowerCase() : null, column };
}

/** FROM の表の名前（別名があれば別名）。JOIN の表も含む */
function fromNames(select: any): Set<string> {
  const names = new Set<string>();
  for (const item of select?.from ?? []) {
    const name = item?.as ?? item?.table;
    if (typeof name === 'string') names.add(name.toLowerCase());
  }
  return names;
}

/** 位置と括弧を除いた、式を比べるための形 */
function canonical(node: any): string {
  return JSON.stringify(node, (key, value) => {
    if (key === 'loc' || key === 'parentheses') return undefined;
    if ((key === 'column' || key === 'table') && typeof value === 'string') return value.toLowerCase();
    return value;
  });
}

/** 集約関数を使っているか。サブクエリの中と、ウィンドウ関数は除く */
function hasAggregate(node: any): boolean {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(hasAggregate);
  if (node.type === 'select') return false;
  if (node.type === 'aggr_func' && !node.over) return true;
  return Object.entries(node).some(([key, value]) => key !== 'loc' && hasAggregate(value));
}

function isExemptCall(node: any): boolean {
  if (node.type === 'aggr_func' || node.over) return true;
  if (node.type !== 'function') return false;
  const parts = node.name?.name;
  return Array.isArray(parts) && parts.length === 1 && String(parts[0]?.value ?? '').toUpperCase() === 'ANY_VALUE';
}

/**
 * ORDER BY の式の中の、この SELECT の表の列。集約関数・ウィンドウ関数・ANY_VALUE() の中は除く。
 * サブクエリの中では、表を書いた列のうち、サブクエリ自身の表ではなく blockNames の表を参照するものだけを集める
 */
function collectRefs(node: any, blockNames: Set<string>, shadowed: Set<string> | null, out: ColumnRef[]): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    node.forEach((item) => collectRefs(item, blockNames, shadowed, out));
    return;
  }
  if (node.type === 'select') {
    for (let branch = node; branch; branch = branch._next) {
      const inner = new Set([...(shadowed ?? []), ...fromNames(branch)]);
      for (const [key, value] of Object.entries(branch)) {
        if (key !== 'loc' && key !== '_next') collectRefs(value, blockNames, inner, out);
      }
    }
    return;
  }
  if (isExemptCall(node)) return;
  const ref = columnRefOf(node);
  if (ref) {
    if (ref.column === '*') return;
    if (shadowed) {
      if (ref.table && blockNames.has(ref.table) && !shadowed.has(ref.table)) out.push(ref);
      return;
    }
    if (!ref.table || blockNames.has(ref.table)) out.push(ref);
    return;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key !== 'loc') collectRefs(value, blockNames, shadowed, out);
  }
}

/** DISTINCT の SELECT の ORDER BY を調べ、SELECT の列に無い列の node を返す */
function checkBlock(select: any, hasOuter: boolean): any | null {
  if (!select.distinct || !Array.isArray(select.orderby) || !Array.isArray(select.columns)) return null;
  // GROUP BY か集約関数がある SELECT は、表の定義で結果が変わるので調べない（ファイルの先頭のコメント）
  const grouped = Array.isArray(select.groupby) ? select.groupby.length > 0 : Boolean(select.groupby?.columns?.length);
  if (grouped || select.having || hasAggregate(select.columns) || hasAggregate(select.orderby)) return null;
  const items = select.columns.map((column: any) => column?.expr);
  const selected = items.map(columnRefOf).filter((ref: ColumnRef | null): ref is ColumnRef => ref !== null);
  if (selected.some((ref: ColumnRef) => ref.column === '*' && !ref.table)) return null;
  const starTables = new Set(selected.filter((ref: ColumnRef) => ref.column === '*').map((ref: ColumnRef) => ref.table!));
  const aliases = new Set(
    select.columns.map((column: any) => column?.as).filter((as: unknown) => typeof as === 'string').map((as: string) => as.toLowerCase()),
  );
  const canonicalItems = new Set(items.map(canonical));
  const blockNames = fromNames(select);

  const covered = (ref: ColumnRef): boolean => {
    if (ref.table) {
      if (starTables.has(ref.table)) return true;
      return selected.some((s: ColumnRef) => s.column === ref.column && (!s.table || s.table === ref.table));
    }
    if (hasOuter || starTables.size > 0) return true;
    return aliases.has(ref.column) || selected.some((s: ColumnRef) => s.column === ref.column);
  };

  for (const order of select.orderby) {
    const expr = order?.expr;
    if (!expr || expr.type === 'number' || canonicalItems.has(canonical(expr))) continue;
    const refs: ColumnRef[] = [];
    collectRefs(expr, blockNames, null, refs);
    const missing = refs.find((ref) => !covered(ref));
    if (missing) return missing.node;
  }
  return null;
}
