import { findQualifierReferences } from './sql-lex';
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

function formatSubqueryInJoinLabel(query: ParsedQuery): string {
  const from = query.tables.map((t) => t.alias ?? t.table).join(', ');
  const firstCol = query.columns[0]?.expression;
  const cols =
    query.columns.length === 1 && (firstCol === '1' || firstCol === '*') ? firstCol! : `${query.columns.length}列`;
  const where = query.where ? ` WHERE ${formatJoinConditionLabel(query.where)}` : '';
  return `SELECT ${cols} FROM ${from}${where}`;
}

/** JOIN ON 条件の表示用文字列（サブクエリ内の相関参照を含む） */
export function formatJoinConditionLabel(node: ConditionNode): string {
  if (node.type === 'and' || node.type === 'or') {
    const parts = node.children?.map(formatJoinConditionLabel) ?? [];
    if (parts.length <= 1) return parts[0] ?? node.label;
    return parts.join(` ${node.operator} `);
  }

  if (node.type === 'not') {
    const inner = node.children?.[0];
    return inner ? `NOT (${formatJoinConditionLabel(inner)})` : 'NOT';
  }

  if (node.type === 'exists' && node.nestedQuery) {
    const op = /\bNOT\s+EXISTS\b/i.test(node.label) ? 'NOT EXISTS' : 'EXISTS';
    return `${op} (${formatSubqueryInJoinLabel(node.nestedQuery)})`;
  }

  if ((node.type === 'in' || node.type === 'subquery') && node.nestedQuery) {
    const op = node.operator ?? (node.type === 'in' ? 'IN' : '=');
    return `${node.left ?? ''} ${op} (${formatSubqueryInJoinLabel(node.nestedQuery)})`.trim();
  }

  return node.label;
}

/** JOIN 条件の意味解析用テキスト（USING は conditionRoot の等価条件に展開） */
export function resolveJoinConditionExpression(join: JoinEdge): string {
  const root = join.layoutConditionRoot ?? join.conditionRoot;
  if (root) return formatJoinConditionLabel(root);
  return join.layoutCondition ?? join.condition;
}

function addTableIdFromLeadingQualifier(expr: string, tables: TableRef[], ids: Set<string>): void {
  const match = expr.trim().match(/^(`?)([a-zA-Z_][\w$]*)\1\.(?:`?)([a-zA-Z_*][\w$]*)(?:`?)/);
  if (!match) return;
  const id = resolveNameToTableId(match[2]!, tables);
  if (id) ids.add(id);
}

function resolveNameToTableId(name: string, tables: TableRef[]): string | undefined {
  const normalized = name.trim();
  const byAlias = tables.find((t) => t.alias === normalized);
  if (byAlias) return byAlias.id;
  if (tables.some((t) => t.id === normalized)) return normalized;
  const byTable = tables.filter((t) => t.table === normalized || t.displayName === normalized);
  if (byTable.length === 1) return byTable[0]!.id;
  return undefined;
}

function collectTableIdsFromExpression(expr: string | undefined, tables: TableRef[], ids: Set<string>): void {
  if (!expr) return;

  addTableIdFromLeadingQualifier(expr, tables, ids);

  // 文字列・コメントの中（`note = 'u.x'`）と、引用符で囲んだ名前の中（`` `x u.y` ``）は参照ではない
  const qualifiers = new Set(findQualifierReferences(expr).map((reference) => reference.name.toLowerCase()));
  const referenced = (name: string) => qualifiers.has(name.toLowerCase());
  for (const table of tables) {
    if (!table.alias) continue;
    if (referenced(table.alias)) ids.add(table.id);
  }

  for (const table of tables.filter((t) => !t.alias)) {
    for (const term of [table.table, table.displayName].filter(Boolean) as string[]) {
      if (referenced(term)) ids.add(table.id);
    }
  }
}

function collectTableIdsFromConditionNode(
  node: ConditionNode,
  tables: TableRef[],
  ids: Set<string>,
): void {
  collectTableIdsFromExpression(node.left, tables, ids);
  collectTableIdsFromExpression(node.right, tables, ids);
  collectTableIdsFromExpression(node.label, tables, ids);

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
  collectTableIdsFromExpression(condition, tables, ids);

  if (join.layoutConditionParts ?? join.conditionParts) {
    const parts = join.layoutConditionParts ?? join.conditionParts!;
    collectTableIdsFromExpression(parts.left, tables, ids);
    collectTableIdsFromExpression(parts.right, tables, ids);
  }
}
