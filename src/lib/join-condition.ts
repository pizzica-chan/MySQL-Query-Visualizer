import { exprForText, joinExpr, plainExpr, x, type ExprText } from './expr-text';
import { tableNamesOf } from './join-group';
import { displayIdentifier, findQualifierReferences } from './sql-lex';
import type { ConditionNode, JoinEdge, ParsedQuery, TableRef } from './types';

/**
 * ON / USING の無い結合（カンマ結合・CROSS JOIN・ON の無い JOIN）に、パーサーが条件の代わりに入れる印。
 * 比較や判定はこの値で行い、画面に出すときは joinConditionDisplayText を通す
 */
export const NO_JOIN_CONDITION = '(no condition)';

/** 条件の無い結合の表示。MySQL では ON の無い INNER JOIN も CROSS JOIN と同じく、すべての行の組み合わせを作る */
export const NO_JOIN_CONDITION_LABEL = '条件なし（すべての組み合わせ）';

/** 結合条件の表示用の文字列。条件が無ければ NO_JOIN_CONDITION_LABEL を返す */
export function joinConditionDisplayText(condition: string): string {
  const trimmed = condition.trim();
  return trimmed === '' || trimmed === NO_JOIN_CONDITION ? NO_JOIN_CONDITION_LABEL : condition;
}

/** 条件の文字列の式。記録した式が無いとき（文字列だけを書き換えた条件など）は、文字列を読み直して参照を探す */
function conditionTextExpr(text: string, expr: ExprText | undefined): ExprText {
  return exprForText(text, expr, findQualifierReferences);
}

function formatSubqueryInJoinExpr(query: ParsedQuery): ExprText {
  // 表の名前は、式の表示と同じく、引用符の要る名前を引用符で囲む。囲まないと、名前の中の「o.」を表の参照と読む
  const from = query.tables.map((t) => displayIdentifier(t.alias ?? t.table)).join(', ');
  const firstCol = query.columns[0]?.expression;
  const cols =
    query.columns.length === 1 && (firstCol === '1' || firstCol === '*') ? firstCol! : `${query.columns.length}列`;
  const where = query.where ? x` WHERE ${formatJoinConditionExpr(query.where)}` : '';
  return x`SELECT ${cols} FROM ${from}${where}`;
}

/**
 * JOIN ON 条件の表示用の式（サブクエリ内の相関参照を含む）。表の参照の位置も持つので、
 * 参照を探す処理は文字列を読み直さずに済む
 */
export function formatJoinConditionExpr(node: ConditionNode): ExprText {
  if (node.type === 'and' || node.type === 'or') {
    const parts = node.children?.map(formatJoinConditionExpr) ?? [];
    if (parts.length <= 1) return parts[0] ?? plainExpr(node.label);
    return joinExpr(parts, ` ${node.operator} `);
  }

  if (node.type === 'not') {
    const inner = node.children?.[0];
    return inner ? x`NOT (${formatJoinConditionExpr(inner)})` : plainExpr('NOT');
  }

  if (node.type === 'exists' && node.nestedQuery) {
    const op = /\bNOT\s+EXISTS\b/i.test(node.label) ? 'NOT EXISTS' : 'EXISTS';
    return x`${op} (${formatSubqueryInJoinExpr(node.nestedQuery)})`;
  }

  if ((node.type === 'in' || node.type === 'subquery') && node.nestedQuery) {
    const op = node.operator ?? (node.type === 'in' ? 'IN' : '=');
    const subquery = formatSubqueryInJoinExpr(node.nestedQuery);
    return node.left ? x`${conditionTextExpr(node.left, node.exprs?.left)} ${op} (${subquery})` : x`${op} (${subquery})`;
  }

  return conditionTextExpr(node.label, node.exprs?.label);
}

/** JOIN ON 条件の表示用文字列（サブクエリ内の相関参照を含む） */
export function formatJoinConditionLabel(node: ConditionNode): string {
  return formatJoinConditionExpr(node).text;
}

/** JOIN 条件の意味解析用テキスト（USING は conditionRoot の等価条件に展開） */
export function resolveJoinConditionExpression(join: JoinEdge): string {
  const root = join.layoutConditionRoot ?? join.conditionRoot;
  if (root) return formatJoinConditionLabel(root);
  return join.layoutCondition ?? join.condition;
}

/**
 * 式の中の表の参照を、表の id にして ids に足す。参照は、解析のときに記録した位置（expr が text と同じ文字列のとき）を使い、
 * 記録が無ければ text を読み直して探す。記録した位置なら、`@@session.x` の session やデータベース名付きの関数
 * `s.f(1)` の s を表の参照と読まない。文字列・コメントの中（`note = 'u.x'`）と、引用符で囲んだ名前の中も参照ではない
 */
function collectTableIdsFromExpression(
  text: string | undefined,
  expr: ExprText | undefined,
  tables: TableRef[],
  ids: Set<string>,
): void {
  if (!text) return;
  const qualifiers = new Set(exprForText(text, expr, findQualifierReferences).refs.map((ref) => ref.name.toLowerCase()));
  const referenced = (name: string) => qualifiers.has(name.toLowerCase());
  for (const table of tables) {
    if (!table.alias) continue;
    if (referenced(table.alias)) ids.add(table.id);
  }

  for (const table of tables.filter((t) => !t.alias)) {
    for (const term of tableNamesOf(table)) {
      if (referenced(term)) ids.add(table.id);
    }
  }
}

function collectTableIdsFromConditionNode(
  node: ConditionNode,
  tables: TableRef[],
  ids: Set<string>,
): void {
  collectTableIdsFromExpression(node.left, node.exprs?.left, tables, ids);
  collectTableIdsFromExpression(node.right, node.exprs?.right, tables, ids);
  collectTableIdsFromExpression(node.label, node.exprs?.label, tables, ids);

  if (node.nestedQuery) {
    collectTableIdsFromParsedQuery(node.nestedQuery, tables, ids);
  }

  node.children?.forEach((child) => collectTableIdsFromConditionNode(child, tables, ids));
}

function collectTableIdsFromParsedQuery(query: ParsedQuery, tables: TableRef[], ids: Set<string>): void {
  if (query.where) collectTableIdsFromConditionNode(query.where, tables, ids);
  if (query.having) collectTableIdsFromConditionNode(query.having, tables, ids);
  for (const join of query.joins) {
    collectTableIdsFromJoinCondition(join, tables, ids);
  }
}

/** JOIN ON 条件から参照されるテーブル id（サブクエリ内の相関参照を含む） */
export function collectTableIdsFromJoinCondition(
  join: JoinEdge,
  tables: TableRef[],
  ids: Set<string>,
): void {
  ids.add(join.targetId);

  const root = join.layoutConditionRoot ?? join.conditionRoot;
  if (root) {
    collectTableIdsFromConditionNode(root, tables, ids);
    return;
  }

  const condition = join.layoutCondition ?? join.condition;
  const exprs = join.layoutExprs ?? join.exprs;
  collectTableIdsFromExpression(condition, exprs?.condition, tables, ids);

  if (join.layoutConditionParts ?? join.conditionParts) {
    const parts = join.layoutConditionParts ?? join.conditionParts!;
    collectTableIdsFromExpression(parts.left, exprs?.left, tables, ids);
    collectTableIdsFromExpression(parts.right, exprs?.right, tables, ids);
  }
}
