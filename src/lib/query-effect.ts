import type { ConditionNode, JoinEdge, ParsedQuery, SelectColumn, SetClause, SourceSpan, SqlFragment, TableRef } from './types';
import { formatJoinDisplayType } from './parser';
import { expandJoinGroups, joinGroupQueries } from './join-group';
import { collectSubqueriesExcludingUnionBranches, getUpdateTargetTables, hasUnion } from './query-utils';
import {
  effectiveInnerAnalysisByJoinId,
  formatEffectiveInnerJoinScopeLine,
  isCartesianJoin,
  isInnerLikeJoin,
  type EffectiveInnerAnalysis,
  type EffectiveInnerReason,
} from './join-effective-inner';
import { joinConditionDisplayText } from './join-condition';
import { resolveJoinLayoutSources } from './join-graph-layout';
import { displayIdentifier, maskNonCode, readBalancedParenEnd } from './sql-lex';

export type EffectAction = 'select' | 'update' | 'delete';

export type EffectLineKind = 'target' | 'scope' | 'filter' | 'aggregate' | 'change' | 'info';

export type ConditionEffectType = 'and' | 'or' | 'not' | 'leaf' | 'join';

export interface ConditionEffectNode {
  id: string;
  type: ConditionEffectType;
  label?: string;
  text?: string;
  sourceSpan?: SourceSpan;
  children?: ConditionEffectNode[];
}

export interface TablePresenceJoin {
  type: string;
  condition: ConditionEffectNode;
}

export interface TablePresenceEntry {
  tableLabel: string;
  tableSourceSpan?: SourceSpan;
  join?: TablePresenceJoin;
}

export interface TablePresenceGroup {
  label: string;
  kind: 'required' | 'optional';
  entries: TablePresenceEntry[];
}

export interface EffectLine {
  text: string;
  sourceSpan?: SourceSpan;
  /** 集約セクションの GROUP BY 見出し（クリック不可・ラベル表示） */
  aggregateLabel?: boolean;
  /** 集約セクションで GROUP BY 配下の列としてインデント表示 */
  aggregateIndent?: boolean;
}

export interface QueryEffectFilterPart {
  label: string;
  root: ConditionEffectNode;
}

export interface QueryEffectSection {
  kind: EffectLineKind;
  title?: string;
  lines?: EffectLine[];
  presenceGroups?: TablePresenceGroup[];
  /** 行の絞り込み: 結合条件と WHERE を分けて表示 */
  filterParts?: QueryEffectFilterPart[];
  conditionRoot?: ConditionEffectNode;
}

export type QueryEffectMode = 'sql' | 'japanese';

export interface QueryEffect {
  action: EffectAction;
  actionLabel: string;
  headline: string;
  summary: string;
  sections: QueryEffectSection[];
}

/** 集約関数の呼び出し（MySQL 8.4 リファレンス 14.19.1） */
const AGGREGATE_CALL_RE =
  /(?<![\w$.`\u0080-\uFFFF])(?:COUNT|SUM|AVG|MIN|MAX|GROUP_CONCAT|BIT_AND|BIT_OR|BIT_XOR|STD|STDDEV|STDDEV_POP|STDDEV_SAMP|VARIANCE|VAR_POP|VAR_SAMP|JSON_ARRAYAGG|JSON_OBJECTAGG|ST_COLLECT)\s*\(/giu;
const COUNT_DISTINCT_PATTERN = /(?<![\w$.`\u0080-\uFFFF])COUNT\s*\(\s*DISTINCT\b/iu;

/**
 * 行をグループにまとめる集約関数を含むか。OVER の付く呼び出しはウィンドウ関数で、行をまとめずに各行へ値を付けるので数えない。
 * 文字列リテラルの中の `SUM(` は関数ではないので、maskNonCode で隠してから探す
 */
function hasGroupingAggregate(col: Pick<SelectColumn, 'expression'>): boolean {
  const masked = maskNonCode(col.expression);
  for (const match of masked.matchAll(AGGREGATE_CALL_RE)) {
    const callEnd = readBalancedParenEnd(masked, match.index + match[0].length - 1);
    if (callEnd !== null && /^\s*OVER\b/i.test(masked.slice(callEnd))) continue;
    return true;
  }
  return false;
}

/** GROUP BY が無くても、SELECT の列か HAVING に集約関数があれば、全体を 1 グループにまとめる */
function groupsWholeResult(query: ParsedQuery): boolean {
  const aggregatesIn = (node: ConditionNode | undefined): boolean =>
    node !== undefined &&
    (node.children?.length ? node.children.some(aggregatesIn) : hasGroupingAggregate({ expression: node.label }));
  return query.groupBy.length === 0 && (query.columns.some(hasGroupingAggregate) || aggregatesIn(query.having));
}

function columnLabel(col: SelectColumn): string {
  return col.alias ?? col.expression;
}

function hasStarProjection(columns: SelectColumn[]): boolean {
  return columns.some((c) => c.expression === '*' || /\.\*$/.test(c.expression));
}

function formatSelectColumnSql(col: SelectColumn): string {
  return col.alias ? `${col.expression} AS ${displayIdentifier(col.alias)}` : col.expression;
}

function formatOrderByClause(query: ParsedQuery): EffectLine | null {
  if (query.orderBy.length === 0) return null;
  return {
    text: `ORDER BY ${query.orderBy.map((o) => o.text).join(', ')}`,
    sourceSpan: query.orderBy[0]?.sourceSpan,
  };
}

function formatLimitClauseLine(query: ParsedQuery): EffectLine | null {
  if (!query.limit && !query.offset) return null;

  let text: string;
  if (query.limitCommaOffset && query.offset != null && query.limit != null) {
    text = `LIMIT ${query.offset}, ${query.limit}`;
  } else if (query.offset != null && query.limit != null) {
    text = `LIMIT ${query.limit} OFFSET ${query.offset}`;
  } else if (query.limit != null) {
    text = `LIMIT ${query.limit}`;
  } else {
    text = `OFFSET ${query.offset}`;
  }

  return {
    text,
    sourceSpan: query.limitSpan ?? query.offsetSpan,
  };
}

function describeDistinctLineJapanese(query: ParsedQuery): string {
  if (!query.distinct) return '';

  if (query.groupBy.length > 0) {
    return 'DISTINCT — 集約後、SELECT 列の組み合わせが同じ行を1行にまとめる';
  }

  if (hasStarProjection(query.columns)) {
    return 'DISTINCT — 行全体（すべての列）が同じものを1行にまとめる';
  }

  const cols = query.columns.map(columnLabel).join(', ');
  return `DISTINCT — ${cols} の組み合わせが同じ行を1行にまとめる`;
}

function describePostProcessLinesJapanese(query: ParsedQuery): EffectLine[] {
  const lines: EffectLine[] = [];
  const distinctLine = describeDistinctLineJapanese(query);
  if (distinctLine) lines.push({ text: distinctLine });
  if (query.orderBy.length > 0) {
    lines.push({
      text: `並び順 — ${query.orderBy.map((o) => positionItemText(o.text, query)).join(', ')}`,
      sourceSpan: query.orderBy[0]?.sourceSpan,
    });
  }
  if (query.offset) {
    lines.push({
      text: `先頭スキップ — ${query.offset} 行を飛ばしてから取得`,
      sourceSpan: query.offsetSpan,
    });
  }
  if (query.limit) {
    lines.push({
      text: query.offset
        ? `件数上限 — スキップ後最大 ${query.limit} 行`
        : `件数上限 — 最大 ${query.limit} 行`,
      sourceSpan: query.limitSpan,
    });
  }
  return lines;
}

function describePostProcessLines(query: ParsedQuery, mode: QueryEffectMode): EffectLine[] {
  if (mode === 'japanese') return describePostProcessLinesJapanese(query);

  const lines: EffectLine[] = [];
  if (query.distinct) {
    lines.push({ text: 'DISTINCT' });
  }
  const orderBy = formatOrderByClause(query);
  if (orderBy) lines.push(orderBy);
  const limit = formatLimitClauseLine(query);
  if (limit) lines.push(limit);
  return lines;
}

function formatLimitSummary(query: ParsedQuery): string {
  if (query.limit && query.offset) {
    return ` — ${query.offset} 行スキップ後最大 ${query.limit} 行`;
  }
  if (query.limit) return ` — 最大 ${query.limit} 行`;
  if (query.offset) return ` — ${query.offset} 行スキップ後`;
  return '';
}

/** ORDER BY と GROUP BY の項目が、SELECT の列の位置（`ORDER BY 2`）なら、その列を書き添える */
function positionItemText(item: string, query: ParsedQuery): string {
  const position = /^\s*(\d+)(?:\s+(?:ASC|DESC))?\s*$/i.exec(item);
  if (!position) return item;
  const column = query.columns[Number(position[1]) - 1];
  // 列の位置は 1 から数える整数（MySQL 8.4 Reference Manual の SELECT: Column positions are integers and begin with 1。非推奨）
  return column ? `${item}（SELECT の ${position[1]} 列目: ${column.alias ?? column.expression}）` : item;
}

function describeAggregateLinesJapanese(query: ParsedQuery): EffectLine[] {
  if (query.statementType !== 'SELECT') return [];

  const countDistinctCols = query.columns.filter((c) => COUNT_DISTINCT_PATTERN.test(c.expression));
  const lines: EffectLine[] = [];

  if (query.groupBy.length > 0) {
    lines.push({
      text: `${query.groupBy.map((g) => positionItemText(g.text, query)).join(', ')} ごとに集約 — 1グループ = 結果の1行`,
      sourceSpan: query.groupBy[0]?.sourceSpan,
    });
    // WITH ROLLUP は、グループごとの行に加えて小計と総計の行（super-aggregate row）を作る。
    // 書かないと、結果の行がグループの数より多い理由が分からない（MySQL 8.4 Reference Manual「GROUP BY Modifiers」）
    if (query.groupByModifier) {
      lines.push({ text: `${query.groupByModifier} — 小計と総計の行も加わる` });
    }
  } else if (groupsWholeResult(query)) {
    lines.push({ text: '集約関数のみ — 全体を1グループとして計算（結果は最大1行）' });
  }

  for (const col of countDistinctCols) {
    lines.push({
      text: `${columnLabel(col)} — 重複値を除いて数える（COUNT DISTINCT）`,
      sourceSpan: col.sourceSpan,
    });
  }

  return lines;
}

function describeAggregateLines(query: ParsedQuery, mode: QueryEffectMode): EffectLine[] {
  if (mode === 'japanese') return describeAggregateLinesJapanese(query);

  if (query.statementType !== 'SELECT') return [];

  const lines: EffectLine[] = [];

  if (query.groupBy.length > 0) {
    lines.push({ text: 'GROUP BY', aggregateLabel: true });
    for (const g of query.groupBy) {
      lines.push({ text: g.text, sourceSpan: g.sourceSpan, aggregateIndent: true });
    }
    if (query.groupByModifier) lines.push({ text: query.groupByModifier, aggregateIndent: true });
  }

  const aggregateCols = query.columns.filter(hasGroupingAggregate);
  for (const col of aggregateCols) {
    lines.push({
      text: formatSelectColumnSql(col),
      sourceSpan: col.sourceSpan,
    });
  }

  return lines;
}

function describeUnionCombination(query: ParsedQuery): string[] {
  if (!query.unionBranches || query.unionBranches.length < 2) return [];

  const operators = query.unionBranches
    .slice(1)
    .map((b) => b.operator ?? 'UNION')
    .filter((op, i, arr) => arr.indexOf(op) === i);

  if (operators.length === 1 && operators[0] === 'UNION ALL') {
    return ['UNION ALL — 各 SELECT の結果をそのまま縦に連結（重複も残る）'];
  }
  if (operators.length === 1 && operators[0] === 'UNION') {
    return ['UNION — 各 SELECT の結果を縦に連結し、完全に同じ行は1行にまとめる'];
  }

  // EXCEPT と INTERSECT は連結ではない。UNION と同じ説明にすると、行を除く・絞る演算が行を足す演算に見える。
  // ALL を付けなければ重複を除く（MySQL 8.4 リファレンス 15.2.4 EXCEPT Clause、15.2.8 INTERSECT Clause）
  const notes = operators.map((op) => SET_OPERATOR_NOTES[op] ?? `${op} — 集合演算で前の結果と組み合わせる`);
  // INTERSECT は UNION と EXCEPT より先に評価される（MySQL 8.4 リファレンス 15.2.14 Set Operations with UNION, INTERSECT, and EXCEPT）
  const mixesIntersect =
    operators.some((op) => op.startsWith('INTERSECT')) && operators.some((op) => !op.startsWith('INTERSECT'));
  return mixesIntersect
    ? [...notes, 'INTERSECT は、括弧が無ければ UNION と EXCEPT より先に計算される']
    : notes;
}

/** 集合演算子ごとの説明 */
const SET_OPERATOR_NOTES: Record<string, string> = {
  'UNION ALL': 'UNION ALL — 前の結果に、この SELECT の結果をそのまま縦に連結（重複も残る）',
  UNION: 'UNION — 前の結果に、この SELECT の結果を縦に連結し、完全に同じ行は1行にまとめる',
  EXCEPT: 'EXCEPT — 前の結果から、この SELECT の結果にもある行を除く（残った行の重複は1行にまとめる）',
  'EXCEPT ALL': 'EXCEPT ALL — 前の結果から、この SELECT の結果にもある行を 1 行につき 1 行ずつ除く（同じ行が前に 3 行、この SELECT に 1 行あれば、2 行残る）',
  INTERSECT: 'INTERSECT — 前の結果とこの SELECT の結果の両方にある行だけを残す（重複は1行にまとめる）',
  'INTERSECT ALL': 'INTERSECT ALL — 前の結果とこの SELECT の結果の両方にある行だけを残す（同じ行は、前とこの SELECT のうち少ないほうの行数だけ残る）',
};

const JOIN_SCOPE: Record<string, (left: string, right: string, condition: string) => string> = {
  'INNER JOIN': (l, r, c) =>
    `${l} と ${r} を INNER JOIN — 結合条件「${c}」を満たす組み合わせのみ残る`,
  JOIN: (l, r, c) => `${l} と ${r} を JOIN — 結合条件「${c}」を満たす組み合わせのみ残る`,
  'STRAIGHT JOIN': (l, r, c) =>
    `${l} と ${r} を STRAIGHT JOIN — 結合条件「${c}」を満たす組み合わせのみ残る（FROM 句の記述順で結合）`,
  'LEFT JOIN': (l, r, c) =>
    `${l} の行をすべて残し ${r} を LEFT JOIN — 結合条件「${c}」（${r} が無くても ${l} は残る）`,
  'RIGHT JOIN': (l, r, c) =>
    `${r} の行をすべて残し ${l} を RIGHT JOIN — 結合条件「${c}」`,
  'FULL JOIN': (l, r, c) => `${l} と ${r} を FULL JOIN — 結合条件「${c}」`,
  'CROSS JOIN': (l, r, c) =>
    `${l} と ${r} を CROSS JOIN — 結合条件「${c}」を満たす組み合わせのみ残る`,
};

const MULTI_SOURCE_JOIN_SCOPE: Record<string, (sources: string, target: string, condition: string) => string> = {
  'INNER JOIN': (s, r, c) =>
    `${s} と ${r} を INNER JOIN — 結合条件「${c}」を満たす組み合わせのみ残る`,
  JOIN: (s, r, c) => `${s} と ${r} を JOIN — 結合条件「${c}」を満たす組み合わせのみ残る`,
  'STRAIGHT JOIN': (s, r, c) =>
    `${s} と ${r} を STRAIGHT JOIN — 結合条件「${c}」を満たす組み合わせのみ残る（FROM 句の記述順で結合）`,
  'LEFT JOIN': (s, r, c) =>
    `${s} を基点に ${r} を LEFT JOIN — 結合条件「${c}」（${r} が無い組み合わせも LEFT 側は残る）`,
  'RIGHT JOIN': (s, r, c) =>
    `${r} を基点に ${s} を RIGHT JOIN — 結合条件「${c}」`,
  'FULL JOIN': (s, r, c) => `${s} と ${r} を FULL JOIN — 結合条件「${c}」`,
  'CROSS JOIN': (s, r, c) =>
    `${s} と ${r} を CROSS JOIN — 結合条件「${c}」を満たす組み合わせのみ残る`,
};

const ACTION_LABELS: Record<ParsedQuery['statementType'], { action: EffectAction; label: string; verb: string }> = {
  SELECT: { action: 'select', label: '表示', verb: '表示される' },
  UPDATE: { action: 'update', label: '更新', verb: '更新される' },
  DELETE: { action: 'delete', label: '削除', verb: '削除される' },
};

function derivedTableLabelAlreadyPresent(name: string): boolean {
  return /派生テーブル/.test(name);
}

/** WITH の名前を読む表の書き方。別名を付けたときは「c（CTE、x）」。書かないと、同じ CTE を 2 回読む結合で見分けられない */
function cteLabel(table: TableRef): string {
  return table.alias && table.alias !== table.cteName ? `${table.cteName}（CTE、${table.alias}）` : `${table.cteName}（CTE）`;
}

function tablePrimaryName(table: TableRef): string {
  // WITH で定義した CTE も、解析結果では派生テーブル（isDerived）として持つ。ほかの欄と同じく「r（CTE）」と書き、派生テーブルと書かない
  if (table.cteName) return cteLabel(table);
  if (table.joinGroupNames) return table.displayName;
  if (table.isDerived) {
    const base = table.alias || table.table;
    return derivedTableLabelAlreadyPresent(base) ? base : `${base}（派生テーブル）`;
  }
  // schema 付きの表は schema も書く。対象テーブルの欄（displayName）と同じ名前にする
  const physical = table.schema ? `${table.schema}.${table.table}` : table.table;
  if (table.alias && table.alias !== table.table) {
    return `${physical}（${table.alias}）`;
  }
  return physical;
}

function tableRefByName(tables: TableRef[], name: string): TableRef | undefined {
  return tables.find((t) => t.alias === name || t.table === name || t.displayName === name);
}

function formatSummaryTableList(tables: TableRef[], multiSuffix = ''): string {
  if (tables.length === 0) return 'テーブル';
  const names = tables.map((t) => tablePrimaryName(t));
  if (names.length === 1) return names[0]!;
  if (names.length === 2) return `${names[0]} と ${names[1]}`;
  return `${names[0]} など ${names.length} テーブル${multiSuffix}`;
}

function deleteTargetTables(query: ParsedQuery): TableRef[] {
  if (!query.deleteTargets?.length) return [];
  const tables: TableRef[] = [];
  const seen = new Set<string>();
  for (const [index, target] of query.deleteTargets.entries()) {
    const table = query.tables.find((t) => t.id === query.deleteTargetTableIds?.[index]) ?? tableRefByName(query.tables, target.name);
    if (table && !seen.has(table.id)) {
      seen.add(table.id);
      tables.push(table);
    }
  }
  return tables;
}

function updatedTargetTables(query: ParsedQuery): TableRef[] {
  return getUpdateTargetTables(query);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function tableQualifierPrefixes(table: TableRef): string[] {
  const prefixes = new Set<string>();
  if (table.alias) prefixes.add(table.alias);
  if (!table.isDerived) {
    if (table.schema) prefixes.add(`${table.schema}.${table.table}`);
    prefixes.add(table.table);
  }
  return [...prefixes];
}

function replaceTableQualifiersInExpression(expression: string, tables: TableRef[]): string {
  let result = expression;
  const replacements = expandJoinGroups(tables)
    .flatMap((table) =>
      tableQualifierPrefixes(table).map((prefix) => ({
        prefix,
        label: tablePrimaryName(table),
      })),
    )
    .sort((a, b) => b.prefix.length - a.prefix.length);

  for (const { prefix, label } of replacements) {
    const qualified = new RegExp(`(?<![\\w.])${escapeRegExp(prefix)}\\.`, 'g');
    result = result.replace(qualified, `${label}.`);
  }
  return result;
}

function formatSelectColumnLine(col: SelectColumn, tables: TableRef[]): string {
  const expression = replaceTableQualifiersInExpression(col.expression, tables);
  if (col.expression === '*') return '*（すべての列）';
  return col.alias ? `${expression} AS ${displayIdentifier(col.alias)}` : expression;
}

function formatSetClauseLine(set: SetClause, tables: TableRef[]): string {
  if (set.table) {
    const table = set.schema
      ? tables.find((t) => t.table === set.table && t.schema?.toLowerCase() === set.schema!.toLowerCase())
      : tableRefByName(tables, set.table);
    const tableName = table ? tablePrimaryName(table) : set.schema ? `${set.schema}.${set.table}` : set.table;
    return `${tableName}.${set.column} = ${set.value}`;
  }
  return set.label;
}

function describeOperationTarget(query: ParsedQuery): QueryEffectSection | null {
  if (query.statementType === 'SELECT') {
    if (query.columns.length === 0) return null;
    return {
      kind: 'target',
      title: '表示対象',
      lines: [
        ...query.columns.map((col) => ({
          text: formatSelectColumnLine(col, query.tables),
          sourceSpan: col.sourceSpan,
        })),
        ...(query.windows ?? []).map((w) => ({ text: `WINDOW ${w.text}` })),
      ],
    };
  }

  if (query.statementType === 'UPDATE') {
    if (!query.setClauses?.length) return null;
    return {
      kind: 'target',
      title: '更新対象',
      lines: query.setClauses.map((set) => ({ text: formatSetClauseLine(set, query.tables) })),
    };
  }

  if (query.statementType === 'DELETE') {
    const targets = deleteTargetTables(query);
    const tables = targets.length > 0 ? targets : query.tables.filter((t) => !t.isDerived);
    if (tables.length === 0) return null;
    return {
      kind: 'target',
      title: '削除対象',
      lines: tables.map((t) => ({ text: tablePrimaryName(t), sourceSpan: t.sourceSpan })),
    };
  }

  return null;
}

function tableLabel(table: TableRef): string {
  if (table.cteName) return cteLabel(table);
  if (table.joinGroupNames) return table.displayName;
  if (table.isDerived) {
    return derivedTableLabelAlreadyPresent(table.displayName)
      ? table.displayName
      : `${table.displayName}（派生テーブル）`;
  }
  return table.displayName;
}

/**
 * 対象テーブル欄の起点のテーブル。別名を付けたテーブルは、要約や参加テーブルの欄と同じく「users（u）」と書く。
 * 別名だけ（「u の行」）だと、要約の「users（u） の行」と別のテーブルに見える
 */
function scopeTableLabel(table: TableRef): string {
  if (!table.isDerived && table.alias && table.alias !== table.table) return tablePrimaryName(table);
  return tableLabel(table);
}

function mergeSameTypeGroups(
  nodes: ConditionEffectNode[],
  type: 'and' | 'or',
): ConditionEffectNode[] {
  return nodes.flatMap((node) => {
    if (node.type === type && node.children) {
      return node.children;
    }
    return [node];
  });
}

function tableName(_join: JoinEdge, tables: TableRef[], id: string): string {
  const t = tables.find((x) => x.id === id);
  return t ? tableLabel(t) : id;
}

function joinSourceLabels(join: JoinEdge, tables: TableRef[]): string[] {
  return resolveJoinLayoutSources(join, tables).map((id) => tableName(join, tables, id));
}

export interface TablePresenceClassification {
  required: TableRef[];
  optional: TableRef[];
  /** 外部結合だが実質 INNER になる表の id。あとの RIGHT JOIN で任意になる表も含む（画面の印は、必須の表にだけ付ける） */
  effectiveInnerTableIds: Set<string>;
}

function tableIndexInFrom(query: ParsedQuery, tableId: string): number {
  return query.tables.findIndex((t) => t.id === tableId);
}

/**
 * 結果の行に必ずレコードがある表（必須）と、相手が無くて NULL で埋まることがある表（任意）に分ける。
 *
 * FROM 句は左から順に結合するので、結合の順に、NULL で埋まりうる表を集める。
 * - LEFT JOIN は右の表が、RIGHT JOIN はそれより左の表すべてが、NULL で埋まりうる
 * - 内部結合は、前の結合で NULL になりうる表を必須に戻さない（`a LEFT JOIN b ON …, c` の b は任意のまま）。
 *   ON や WHERE が NULL の行を除くときは、もとの外部結合を実質 INNER JOIN と判定している（join-effective-inner.ts）
 */
export function classifyTablePresenceRequirement(query: ParsedQuery): TablePresenceClassification {
  const effectiveInnerByJoin = effectiveInnerAnalysisByJoinId(query);
  const optionalIds = new Set<string>();
  const effectiveInnerTableIds = new Set<string>();

  for (const join of query.joins) {
    const analysis = effectiveInnerByJoin.get(join.id);
    if (analysis && analysis.reasons.length > 0) {
      const nullableIds = join.type === 'LEFT JOIN' ? [join.targetId] : analysis.nullableTableIds;
      for (const id of nullableIds) effectiveInnerTableIds.add(id);
      continue;
    }
    if (join.type === 'LEFT JOIN' || join.type === 'FULL JOIN') optionalIds.add(join.targetId);
    if (join.type === 'RIGHT JOIN' || join.type === 'FULL JOIN') {
      const targetIdx = tableIndexInFrom(query, join.targetId);
      for (const table of query.tables.slice(0, Math.max(targetIdx, 0))) optionalIds.add(table.id);
    }
  }

  return {
    required: query.tables.filter((t) => !optionalIds.has(t.id)),
    optional: query.tables.filter((t) => optionalIds.has(t.id)),
    effectiveInnerTableIds,
  };
}

function tablePresenceLabel(table: TableRef): string {
  if (table.isDerived) return tableLabel(table);
  return tablePrimaryName(table);
}

function formatTableNameForPresence(
  table: TableRef,
  classification: TablePresenceClassification,
  markEffectiveInner: boolean,
): string {
  const name = tablePresenceLabel(table);
  if (markEffectiveInner && classification.effectiveInnerTableIds.has(table.id)) {
    return `${name}（実質 INNER JOIN）`;
  }
  return name;
}

function buildTablePresenceGroups(
  classification: TablePresenceClassification,
  mode: QueryEffectMode,
): TablePresenceGroup[] {
  const requiredLabel = mode === 'japanese' ? PRESENCE_REQUIRED_LABEL_JA : PRESENCE_REQUIRED_LABEL;
  const optionalLabel = mode === 'japanese' ? PRESENCE_OPTIONAL_LABEL_JA : PRESENCE_OPTIONAL_LABEL;

  return [
    {
      label: requiredLabel,
      kind: 'required',
      entries: classification.required.map((t) => ({
        tableLabel: formatTableNameForPresence(t, classification, true),
        tableSourceSpan: t.sourceSpan,
      })),
    },
    {
      label: optionalLabel,
      kind: 'optional',
      entries: classification.optional.map((t) => ({
        tableLabel: formatTableNameForPresence(t, classification, false),
        tableSourceSpan: t.sourceSpan,
      })),
    },
  ];
}

/** NATURAL JOIN の結合条件。解析結果の condition は「NATURAL JOIN」で、何が等しい行を結ぶかが読み取れない */
const NATURAL_CONDITION_LABEL = '同じ名前の列の値が等しい（NATURAL JOIN）';

function describeJoinJapanese(
  join: JoinEdge,
  tables: TableRef[],
  effectiveInner?: { nullableTable: TableRef; reasons: EffectiveInnerReason[] },
): string {
  const sourceLabels = joinSourceLabels(join, tables);
  const sourcesText = sourceLabels.join('、');
  const right = tableName(join, tables, join.targetId);
  const left = sourceLabels.length === 1 ? sourceLabels[0]! : sourcesText;
  // 結合の説明文は、実際の結合の種類（join.type）で選ぶ。表示用の名前（NATURAL LEFT JOIN）で引くと説明文に当たらず、
  // 行を残す側を書かない JOIN の説明になる（NATURAL LEFT JOIN と NATURAL RIGHT JOIN の説明から LEFT と RIGHT が消えていた）
  const joinType = join.type;
  const condition = join.isNatural ? NATURAL_CONDITION_LABEL : join.condition;

  if (effectiveInner) {
    const preservedLabel = join.type === 'LEFT JOIN' ? left : right;
    return formatEffectiveInnerJoinScopeLine({ ...join, condition }, preservedLabel, effectiveInner.nullableTable, effectiveInner.reasons);
  }

  // ON / USING の無い INNER JOIN（カンマ結合を含む）と STRAIGHT_JOIN も、MySQL では CROSS JOIN と同じく
  // すべての行の組み合わせを作る。「結合条件を満たす組み合わせのみ残る」と書くと、条件があるように読める
  if (isCartesianJoin(join)) {
    // LATERAL の派生テーブルは前の表の列を参照し、前の表の行を処理するたびに作り直される
    // （MySQL 8.4 Reference Manual「Lateral Derived Tables」）。どの行とも組み合わせる直積とは読めない
    const target = tables.find((t) => t.id === join.targetId);
    if (target?.isLateral) {
      return `${left} の行ごとに ${right} を作り直して組み合わせる（LATERAL — ${right} は前の表の列を参照できる）`;
    }
    // JSON_TABLE の 1 つ目の引数も、前の表の列を読める（14.17.6 JSON Table Functions）
    if (target?.isJsonTable) return `${left} の行ごとに JSON を行に展開し、${right} として組み合わせる（JSON_TABLE）`;
    const order = join.type === 'STRAIGHT JOIN' ? '（FROM 句の記述順で結合）' : '';
    return `${left} と ${right} の直積（すべての組み合わせ）${order}`;
  }

  if (sourceLabels.length > 1) {
    const fn = MULTI_SOURCE_JOIN_SCOPE[joinType] ?? MULTI_SOURCE_JOIN_SCOPE.JOIN;
    return fn(sourcesText, right, condition);
  }

  const fn = JOIN_SCOPE[joinType] ?? JOIN_SCOPE.JOIN;
  return fn(left, right, condition);
}

function crossJoinPhrase(join: JoinEdge, tables: TableRef[]): string {
  const sourceLabels = joinSourceLabels(join, tables);
  const right = tableName(join, tables, join.targetId);
  const left = sourceLabels.length === 1 ? sourceLabels[0]! : sourceLabels.join('、');
  const target = tables.find((t) => t.id === join.targetId);
  if (target?.isLateral) return `LATERAL — ${left} の行ごとに ${right} を作り直して組み合わせる`;
  if (target?.isJsonTable) return `JSON_TABLE — ${left} の行ごとに JSON を行に展開し、${right} として組み合わせる`;
  if (join.type === 'CROSS JOIN') return `CROSS JOIN — ${left} と ${right} のすべての組み合わせ`;
  return `${formatJoinDisplayType(join)} — ${left} と ${right} のすべての組み合わせ（結合条件が無いので CROSS JOIN と同じ）`;
}

/** 値の一覧（`(1, NULL)`）に NULL が書かれているか。文字列の中の NULL は数えない */
function listContainsNullLiteral(label: string): boolean {
  const masked = maskNonCode(label);
  const inList = /\bIN\s*\(/i.exec(masked);
  if (!inList) return false;
  const open = inList.index + inList[0].length - 1;
  const close = readBalancedParenEnd(masked, open);
  if (close === null) return false;
  // 一覧の中の括弧（`IFNULL(x, NULL)` のような関数の引数）は、一覧の値ではないので伏せる
  let items = masked.slice(open + 1, close - 1);
  for (let previous = ''; previous !== items; ) {
    previous = items;
    items = items.replace(/\([^()]*\)/g, (group) => ' '.repeat(group.length));
  }
  return /(?:^|,)\s*NULL\s*(?:,|$)/i.test(items);
}

function inConditionPhrase(node: ConditionNode): string {
  const isNotIn = node.operator === 'NOT IN' || /\bNOT\s+IN\b/i.test(node.label);

  // NOT IN の相手に NULL が 1 つでもあると、比べた結果が真にならず、どの行も残らない。見落としやすいので書き添える
  // （MySQL 8.4 Reference Manual「Comparison Functions and Operators」の IN() と NOT IN() の説明から）
  if (node.nestedQuery) {
    const prefix = isNotIn
      ? '別の SELECT が返した値のどれとも一致しない（その値に NULL が 1 つでもあると、どの行も残らない）'
      : '別の SELECT が返した値のどれかと一致';
    return `${prefix} — ${node.label}`;
  }

  if (isNotIn && listContainsNullLiteral(node.label)) {
    return `次の値のどれとも一致しない（一覧に NULL があるので、どの行も残らない） — ${node.label}`;
  }
  const prefix = isNotIn ? '次の値のどれとも一致しない' : '次の値のどれかと一致';
  return `${prefix} — ${node.label}`;
}

/** NULL と比べる比較演算子 */
const NULL_COMPARISON_OPERATORS = new Set(['=', '<>', '!=', '<', '>', '<=', '>=']);

/**
 * `x = NULL` のように NULL と比べる条件。結果は UNKNOWN になり、どの行でも真にならない。
 * NULL かどうかは IS NULL / IS NOT NULL で調べる（MySQL 8.4 Reference Manual「Working with NULL Values」）
 */
function comparesWithNullLiteral(node: ConditionNode): boolean {
  if (!NULL_COMPARISON_OPERATORS.has(node.operator ?? '')) return false;
  return /^NULL$/i.test(node.left?.trim() ?? '') || /^NULL$/i.test(node.right?.trim() ?? '');
}

function conditionPhrase(node: ConditionNode, mode: QueryEffectMode): string {
  if (mode === 'sql') return node.label;

  switch (node.type) {
    case 'exists': {
      const isNotExists = /\bNOT\s+EXISTS\b/i.test(node.label);
      const prefix = isNotExists ? '関連行が存在しないものだけ' : '関連行が存在するものだけ';
      return `${prefix} — ${node.label}`;
    }
    case 'in':
      return inConditionPhrase(node);
    case 'like':
      return `パターン一致 — ${node.label}`;
    // NOT BETWEEN は範囲の外の行を残す。否定を見ずに「範囲内」と書くと逆の意味の説明になる
    case 'between':
      return `${/\bNOT\b/i.test(node.operator ?? '') ? '範囲外' : '範囲内'} — ${node.label}`;
    default:
      // NOT LIKE は、パーサーが LIKE とは別の比較として返す
      if (/^NOT\s+LIKE$/i.test(node.operator ?? '')) return `パターンに一致しない — ${node.label}`;
      if (comparesWithNullLiteral(node)) {
        return `NULL と比べた結果は真にならない（NULL かどうかは IS NULL / IS NOT NULL で調べる） — ${node.label}`;
      }
      return node.label;
  }
}

/** WHERE / HAVING を AND / OR / NOT の入れ子ツリーに変換 */
export function buildConditionEffectTree(
  node: ConditionNode,
  mode: QueryEffectMode = 'sql',
): ConditionEffectNode {
  if (node.type === 'and' && node.children?.length) {
    if (node.children.length === 1) {
      return buildConditionEffectTree(node.children[0]!, mode);
    }
    return {
      id: node.id,
      type: 'and',
      label: 'すべて満たす（AND）',
      children: mergeSameTypeGroups(node.children.map((child) => buildConditionEffectTree(child, mode)), 'and'),
    };
  }
  if (node.type === 'or' && node.children?.length) {
    if (node.children.length === 1) {
      return buildConditionEffectTree(node.children[0]!, mode);
    }
    return {
      id: node.id,
      type: 'or',
      label: 'いずれかを満たす（OR）',
      children: mergeSameTypeGroups(node.children.map((child) => buildConditionEffectTree(child, mode)), 'or'),
    };
  }
  if (node.type === 'not') {
    const inner = node.children?.[0];
    return {
      id: node.id,
      type: 'not',
      label: '除外（NOT）',
      children: inner ? [buildConditionEffectTree(inner, mode)] : [],
    };
  }
  return {
    id: node.id,
    type: 'leaf',
    text: conditionPhrase(node, mode),
    sourceSpan: node.sourceSpan,
  };
}

export function collectLeafTexts(node: ConditionEffectNode): string[] {
  if (node.type === 'join') {
    const header = node.label ? [node.label] : [];
    return [...header, ...(node.children ?? []).flatMap(collectLeafTexts)];
  }
  if (node.type === 'leaf') return node.text ? [node.text] : [];
  return (node.children ?? []).flatMap(collectLeafTexts);
}

/** 結合条件ブロック（JOIN 種別 + ON 句）を抽出 */
export function collectJoinFilterNodes(root: ConditionEffectNode): ConditionEffectNode[] {
  if (root.type === 'join') return [root];
  if (root.type === 'and' || root.type === 'or' || root.type === 'not') {
    return (root.children ?? []).flatMap(collectJoinFilterNodes);
  }
  return [];
}

function effectiveInnerForJoin(
  join: JoinEdge,
  query: ParsedQuery,
  effectiveInnerByJoin: Map<string, EffectiveInnerAnalysis>,
): { nullableTable: TableRef; reasons: EffectiveInnerReason[] } | undefined {
  const analysis = effectiveInnerByJoin.get(join.id);
  if (!analysis || analysis.reasons.length === 0) return undefined;

  const nullableId =
    analysis.nullableTableIds[0] ??
    (join.type === 'LEFT JOIN' ? join.targetId : join.sourceId);
  const nullableTable = query.tables.find((t) => t.id === nullableId);
  if (!nullableTable) return undefined;

  return { nullableTable, reasons: analysis.reasons };
}

const SCOPE_SECTION_TITLE_JOIN = '結合するテーブル';
const SCOPE_SECTION_TITLE_JOIN_JA = '検索範囲';
const SCOPE_SECTION_TITLE_SINGLE = '対象テーブル';
const PRESENCE_REQUIRED_LABEL = '必須';
const PRESENCE_REQUIRED_LABEL_JA = 'レコード必須';
const PRESENCE_OPTIONAL_LABEL = '任意（外部結合）';
const PRESENCE_OPTIONAL_LABEL_JA = 'レコード任意（外部結合）';
const ROW_FILTER_TITLE = '行の絞り込み';
const ROW_FILTER_TITLE_JA = '行の絞り込み（WHERE）';

function scopeSectionTitle(query: ParsedQuery, mode: QueryEffectMode): string {
  if (query.joins.length === 0) return SCOPE_SECTION_TITLE_SINGLE;
  return mode === 'japanese' ? SCOPE_SECTION_TITLE_JOIN_JA : SCOPE_SECTION_TITLE_JOIN;
}

function effectiveInnerCauseLabel(reasons: EffectiveInnerReason[]): string {
  if (reasons.some((r) => r.kind === 'inner_join')) {
    return '後続の結合で必須';
  }
  const parts: string[] = [];
  if (reasons.some((r) => r.kind === 'where')) parts.push('WHERE');
  if (reasons.some((r) => r.kind === 'having')) parts.push('HAVING');
  if (parts.length === 0) return '後続条件で必須';
  return `${parts.join(' / ')} で必須`;
}

function effectiveInnerFilterTag(join: JoinEdge, reasons: EffectiveInnerReason[]): string {
  return `${join.type}（実質 INNER JOIN — ${effectiveInnerCauseLabel(reasons)}）`;
}

function joinFilterHeader(
  join: JoinEdge,
  effectiveInner?: { nullableTable: TableRef; reasons: EffectiveInnerReason[] },
): string {
  if (effectiveInner) {
    return effectiveInnerFilterTag(join, effectiveInner.reasons);
  }
  const typeLabel = formatJoinDisplayType(join);
  if (!join.isNatural && (join.type === 'INNER JOIN' || join.type === 'JOIN')) {
    return 'INNER JOIN';
  }
  return typeLabel;
}

function buildJoinConditionEffectNode(join: JoinEdge, mode: QueryEffectMode): ConditionEffectNode {
  if (join.conditionRoot) {
    return buildConditionEffectTree(join.conditionRoot, mode);
  }
  return {
    id: `join-cond-${join.id}`,
    type: 'leaf',
    text: joinConditionDisplayText(join.condition),
    sourceSpan: join.sourceSpan,
  };
}

/**
 * 任意の表の欄に、どの外部結合の条件を添えるか。1 つの欄に添えられる条件は 1 つで、どの外部結合の条件も必ずどこかに出す。
 * RIGHT JOIN は左側の表すべてが任意になるので、まだ条件を添えていない表のうち、条件が参照する表を優先して選ぶ。
 * 直前の表に決めると、その表が LEFT JOIN の相手のときに、RIGHT JOIN の条件が画面から消える
 */
function assignOptionalJoins(optionalJoins: JoinEdge[], query: ParsedQuery): Map<string, JoinEdge> {
  const assigned = new Map<string, JoinEdge>();
  for (const join of optionalJoins) {
    if (join.type === 'LEFT JOIN' || join.type === 'FULL JOIN') assigned.set(join.targetId, join);
  }
  for (const join of optionalJoins) {
    if (join.type !== 'RIGHT JOIN') continue;
    const free = query.tables.slice(0, Math.max(tableIndexInFrom(query, join.targetId), 0)).filter((t) => !assigned.has(t.id));
    const sources = resolveJoinLayoutSources(join, query.tables);
    const table = free.find((t) => sources.includes(t.id)) ?? free[free.length - 1];
    if (table) assigned.set(table.id, join);
  }
  return assigned;
}

function attachOptionalJoinsToPresenceGroups(
  groups: TablePresenceGroup[],
  query: ParsedQuery,
  classification: TablePresenceClassification,
  optionalJoins: JoinEdge[],
  mode: QueryEffectMode,
): TablePresenceGroup[] {
  const joinByTableId = assignOptionalJoins(optionalJoins, query);
  return groups.map((group) => {
    if (group.kind !== 'optional') return group;
    return {
      ...group,
      entries: group.entries.map((entry) => {
        const table = classification.optional.find(
          (t) => formatTableNameForPresence(t, classification, false) === entry.tableLabel,
        );
        if (!table) return entry;
        const join = joinByTableId.get(table.id);
        if (!join) return entry;
        return {
          ...entry,
          join: {
            type: formatJoinDisplayType(join),
            condition: buildJoinConditionEffectNode(join, mode),
          },
        };
      }),
    };
  });
}

function buildJoinFilterNode(
  join: JoinEdge,
  effectiveInner: { nullableTable: TableRef; reasons: EffectiveInnerReason[] } | undefined,
  mode: QueryEffectMode,
): ConditionEffectNode {
  return {
    id: `join-filter-${join.id}`,
    type: 'join',
    label: joinFilterHeader(join, effectiveInner),
    sourceSpan: join.sourceSpan,
    children: [buildJoinConditionEffectNode(join, mode)],
  };
}

/** INNER / 実質 INNER JOIN の ON だけが行の絞り込みに相当する */
function isJoinRowFilter(
  join: JoinEdge,
  effectiveInner?: { nullableTable: TableRef; reasons: EffectiveInnerReason[] },
): boolean {
  // 直積は行を絞り込まない。ON の無い INNER JOIN を「結合条件」の節に入れると、条件の無い項目が並ぶ
  if (isCartesianJoin(join)) return false;
  if (isInnerLikeJoin(join)) return true;
  return Boolean(effectiveInner);
}

function buildJoinFilterLeaves(
  query: ParsedQuery,
  effectiveInnerByJoin: Map<string, EffectiveInnerAnalysis>,
  mode: QueryEffectMode,
): ConditionEffectNode[] {
  return query.joins.flatMap((join) => {
    const effectiveInner = effectiveInnerForJoin(join, query, effectiveInnerByJoin);
    if (!isJoinRowFilter(join, effectiveInner)) return [];
    return [
      buildJoinFilterNode(join, effectiveInner, mode),
    ];
  });
}

function joinFilterPart(joinLeaves: ConditionEffectNode[]): QueryEffectFilterPart | null {
  if (joinLeaves.length === 0) return null;
  if (joinLeaves.length === 1) {
    return { label: '結合条件', root: joinLeaves[0]! };
  }
  return {
    label: '結合条件',
    root: {
      id: 'join-filter-root',
      type: 'and',
      label: 'すべて満たす（AND）',
      children: joinLeaves,
    },
  };
}

function describeRowFilterSection(query: ParsedQuery, mode: QueryEffectMode): QueryEffectSection | null {
  if (mode === 'japanese') {
    if (!query.where) return null;
    return {
      kind: 'filter',
      title: ROW_FILTER_TITLE_JA,
      conditionRoot: buildConditionEffectTree(query.where, mode),
    };
  }

  const effectiveInnerByJoin = effectiveInnerAnalysisByJoinId(query);
  const joinLeaves = buildJoinFilterLeaves(query, effectiveInnerByJoin, mode);
  const filterParts: QueryEffectFilterPart[] = [];

  const joinPart = joinFilterPart(joinLeaves);
  if (joinPart) filterParts.push(joinPart);

  if (query.where) {
    filterParts.push({
      label: 'WHERE',
      root: buildConditionEffectTree(query.where, mode),
    });
  }

  if (filterParts.length === 0) return null;

  return {
    kind: 'filter',
    title: ROW_FILTER_TITLE,
    filterParts,
  };
}

function pushStraightJoinHintLine(lines: EffectLine[], query: ParsedQuery): void {
  if (!query.straightJoinHint || query.joins.length === 0) return;
  lines.push({
    text: 'SELECT STRAIGHT_JOIN — FROM 句の記述順で結合する（結果集合は INNER JOIN と同じ）',
    sourceSpan: query.straightJoinHintSpan,
  });
}

function describeScope(query: ParsedQuery, mode: QueryEffectMode): QueryEffectSection | null {
  const lines: EffectLine[] = [];
  let presenceGroups: TablePresenceGroup[] | undefined;
  const effectiveInnerByJoin = effectiveInnerAnalysisByJoinId(query);

  for (const cte of query.ctes ?? []) {
    const columns = cte.columns ? `。列の名前は ${cte.columns.join(', ')}` : '';
    lines.push({
      text: `${cte.name}（CTE）— WITH で定義された一時結果セット${columns}${cte.unused ? '。この SQL のどこからも読まれていない' : ''}`,
      sourceSpan: cte.sourceSpan,
    });
  }
  if (query.tables.length === 0) {
    // FROM の無い SELECT（`SELECT 1 + 1`）は、表を読まずに式の値を 1 行だけ返す
    lines.push({
      text: query.statementType === 'SELECT' ? 'FROM が無いので、表を読まずに式の値を 1 行だけ返す' : '対象テーブルが指定されていません',
    });
  } else {
    if (query.joins.length === 0) {
      lines.push({ text: `${scopeTableLabel(query.tables[0]!)} の行` });
    } else if (mode === 'japanese') {
      const classification = classifyTablePresenceRequirement(query);
      presenceGroups = buildTablePresenceGroups(classification, mode);

      lines.push({
        text: `${scopeTableLabel(query.tables[0]!)} を起点に行の組み合わせを構成`,
        sourceSpan: query.tables[0]?.sourceSpan,
      });
      pushStraightJoinHintLine(lines, query);
      for (const join of query.joins) {
        const effectiveInner = effectiveInnerForJoin(join, query, effectiveInnerByJoin);
        lines.push({
          text: describeJoinJapanese(join, query.tables, effectiveInner),
          sourceSpan: join.sourceSpan,
        });
      }
    } else {
      const classification = classifyTablePresenceRequirement(query);
      const optionalJoins = query.joins.filter((join) => {
        if (isCartesianJoin(join)) return false;
        const effectiveInner = effectiveInnerForJoin(join, query, effectiveInnerByJoin);
        return !isJoinRowFilter(join, effectiveInner);
      });
      presenceGroups = attachOptionalJoinsToPresenceGroups(
        buildTablePresenceGroups(classification, mode),
        query,
        classification,
        optionalJoins,
        mode,
      );
      pushStraightJoinHintLine(lines, query);
      for (const join of query.joins) {
        if (isCartesianJoin(join)) {
          lines.push({ text: crossJoinPhrase(join, query.tables) });
        }
      }
    }
    pushTableModifierLines(lines, query);
  }

  if (lines.length === 0 && !presenceGroups) return null;

  return { kind: 'scope', title: scopeSectionTitle(query, mode), lines, presenceGroups };
}

/**
 * 表の後ろの PARTITION (…)。指定したパーティションの行だけを読む・対象にする
 * （MySQL 8.4 Reference Manual「Partition Selection」。SELECT・UPDATE・DELETE で書ける）
 */
function pushTableModifierLines(lines: EffectLine[], query: ParsedQuery): void {
  const verb = query.statementType === 'SELECT' ? '読む' : '対象にする';
  for (const table of query.tables) {
    for (const modifier of table.modifiers ?? []) {
      lines.push({
        text: `${tablePrimaryName(table)} の ${modifier.text} — 表のうち、指定したパーティションの行だけを${verb}`,
        sourceSpan: modifier.sourceSpan,
      });
    }
  }
}

function describeFilterSection(
  node: ConditionNode | undefined,
  title: string,
  mode: QueryEffectMode,
): QueryEffectSection | null {
  if (!node) return null;
  return {
    kind: 'filter',
    title,
    conditionRoot: buildConditionEffectTree(node, mode),
  };
}

function describeAggregation(query: ParsedQuery, mode: QueryEffectMode): QueryEffectSection[] {
  if (query.statementType !== 'SELECT') return [];

  const aggregateLines = describeAggregateLines(query, mode);
  if (query.groupBy.length === 0 && !groupsWholeResult(query)) {
    // 集約の無い SQL の HAVING は、SELECT の列を使って 1 行ずつ絞り込む（MySQL 8.4 Reference Manual の SELECT:
    // The MySQL extension permits HAVING to refer to columns in the SELECT list）
    const title = mode === 'japanese' ? 'HAVING 条件（集約が無いので、1 行ずつ絞り込む）' : 'HAVING';
    const rowHaving = describeFilterSection(query.having, title, mode);
    return rowHaving ? [rowHaving] : [];
  }

  // SQL の形の説明では、HAVING だけに集約関数があると、この節に書くものが無い
  const sections: QueryEffectSection[] =
    aggregateLines.length > 0 ? [{ kind: 'aggregate', title: '集約', lines: aggregateLines }] : [];

  const havingTitle =
    mode === 'japanese'
      ? '集約後の HAVING 条件（グループ単位でさらに絞り込み）'
      : 'HAVING';
  const having = describeFilterSection(query.having, havingTitle, mode);
  if (having) sections.push(having);

  return sections;
}

function describeChanges(query: ParsedQuery): QueryEffectSection | null {
  if (query.statementType === 'UPDATE' && query.setClauses?.length) {
    return {
      kind: 'change',
      title: '更新内容',
      lines: query.setClauses.map((s) => ({ text: s.label })),
    };
  }
  return null;
}

/** 行ロックの指定 1 つの説明。nested は、サブクエリの中に書いた指定か */
function lockingClauseLines({ text: clause, sourceSpan }: SqlFragment, nested: boolean): EffectLine[] {
  const where = nested ? 'サブクエリの中の' : '';
  const shared = /^(?:FOR\s+SHARE|LOCK)\b/i.test(clause);
  const lines: EffectLine[] = [
    {
      text: shared
        ? `${where}共有ロック（${clause}） — 読んだ行は、トランザクションが終わるまでほかのセッションが変更できない`
        : `${where}行ロック（${clause}） — 選んだ行は、トランザクションが終わるまでほかのセッションがロックも更新もできない`,
      sourceSpan,
    },
  ];
  // MySQL の OF の後ろは表の名前（`FOR UPDATE OF tbl_name`）。Oracle の FOR UPDATE OF は列の名前を書くので、文が違う
  const of = /^FOR\s+\w+\s+OF\s*(.+?)(?:\s+(?:NOWAIT|SKIP\s+LOCKED))?$/i.exec(clause)?.[1];
  if (of) lines.push({ text: `OF ${of} — 指定した表の行だけをロックする`, sourceSpan });
  if (/\sSKIP\s+LOCKED$/i.test(clause)) {
    lines.push({ text: 'SKIP LOCKED — ほかのトランザクションがロックしている行は、結果に入れずに飛ばす', sourceSpan });
  }
  if (/\sNOWAIT$/i.test(clause)) {
    lines.push({ text: 'NOWAIT — ロックできない行があれば、待たずにエラーにする', sourceSpan });
  }
  return lines;
}

/**
 * 行ロックの指定（FOR UPDATE など）。読んだ行をロックするのは、結果の行とは別の、この SQL の作用。
 * 外側の指定はサブクエリの中の表をロックしないので、サブクエリの中に書いた指定も分けて出す
 * （MySQL 8.4 Reference Manual「Locking Reads」: A locking read clause in an outer statement does not lock the rows of a
 * table in a nested subquery unless a locking read clause is also specified in the subquery。
 * 派生テーブルと WITH の中の表もロックしないことを、MySQL 8.4 の performance_schema.data_locks で確かめた）
 */
function describeLockingLines(query: ParsedQuery, mode: QueryEffectMode): EffectLine[] {
  const own = query.lockingClauses ?? [];
  const nestedQueries = collectSubqueriesExcludingUnionBranches(query).flatMap((sub) =>
    hasUnion(sub) ? sub.unionBranches!.map((branch) => branch.query) : [sub],
  );
  const nested = nestedQueries
    .flatMap((sub) => sub.lockingClauses ?? [])
    // WITH の中の指定は、参照するたびに同じものを持つので、1 つにまとめる
    .filter((clause, index, all) => all.findIndex((c) => c.sourceSpan?.start === clause.sourceSpan?.start) === index);
  if (mode === 'sql') {
    return [...own, ...nested].map(({ text, sourceSpan }) => ({ text, sourceSpan }));
  }
  const lines = own.flatMap((clause) => lockingClauseLines(clause, false));
  // 結合のまとまりの中の表は外側の指定でロックする（MySQL 8.4 の data_locks で確かめた）
  const groups = joinGroupQueries([query, ...nestedQueries]);
  if (own.length > 0 && nestedQueries.some((sub) => !groups.has(sub) && !sub.lockingClauses && sub.tables.some((t) => !t.isDerived))) {
    lines.push({ text: 'サブクエリの中で読む表の行は、この指定ではロックしない', sourceSpan: own[0]!.sourceSpan });
  }
  return [...lines, ...nested.flatMap((clause) => lockingClauseLines(clause, true))];
}

/**
 * UPDATE IGNORE / DELETE IGNORE。エラーで文を止めずに、その行を飛ばす（MySQL 8.4 Reference Manual の UPDATE:
 * Rows for which duplicate-key conflicts occur on a unique key value are not updated. Rows updated to values that would
 * cause data conversion errors are updated to the closest valid values instead。DELETE: The IGNORE modifier causes MySQL
 * to ignore ignorable errors during the process of deleting rows / Errors that are ignored … are returned as warnings）
 */
function describeIgnoreLines(query: ParsedQuery, mode: QueryEffectMode): EffectLine[] {
  const sourceSpan = query.dmlIgnoreSpan;
  if (!sourceSpan) return [];
  if (mode === 'sql') return [{ text: 'IGNORE', sourceSpan }];
  const text =
    query.statementType === 'UPDATE'
      ? 'IGNORE — 更新の途中でエラーになっても、文を止めない。一意キーの値が重複する行は更新せず、型に合わない値は、いちばん近い正しい値にして更新する（エラーは警告になる）'
      : 'IGNORE — 削除の途中で、無視できるエラーになっても、文を止めない（エラーは警告になる）';
  return [{ text, sourceSpan }];
}

/**
 * SELECT … INTO。行を返さずに、変数やサーバーのファイルに入れる（MySQL 8.4 Reference Manual「SELECT ... INTO Statement」）。
 * 変数に入れるときの 0 行（値は変わらず、警告 1329）と 2 行以上（エラー 1172）は、MySQL 8.4 で確かめた
 */
function describeIntoLines(query: ParsedQuery, mode: QueryEffectMode): EffectLine[] {
  const into = query.intoClause;
  if (!into) return [];
  const { text, sourceSpan } = into;
  if (mode === 'sql') return [{ text, sourceSpan }];
  if (/^INTO OUTFILE\b/i.test(text)) {
    return [{ text: `${text} — 結果の行を、MySQL サーバーのファイルに書き出す。行は返さない。同じ名前のファイルがあればエラーになる`, sourceSpan }];
  }
  if (/^INTO DUMPFILE\b/i.test(text)) {
    return [{ text: `${text} — 結果の 1 行を、区切りを付けずに MySQL サーバーのファイルに書き出す。行は返さない`, sourceSpan }];
  }
  return [
    { text: `${text} — 結果の行の値を変数に入れる。行は返さない`, sourceSpan },
    { text: '結果が 0 行なら変数の値は変わらず、2 行以上ならエラーになる', sourceSpan },
  ];
}

function describePostProcess(query: ParsedQuery, mode: QueryEffectMode): QueryEffectSection | null {
  const lines = [
    ...describeIgnoreLines(query, mode),
    ...describePostProcessLines(query, mode),
    ...describeIntoLines(query, mode),
    ...describeLockingLines(query, mode),
  ];
  return lines.length > 0 ? { kind: 'info', title: '後処理', lines } : null;
}

function primaryTarget(query: ParsedQuery): string {
  if (query.statementType === 'DELETE' && query.deleteTargets?.length) {
    return formatSummaryTableList(deleteTargetTables(query));
  }
  if (query.statementType === 'UPDATE') {
    return formatSummaryTableList(updatedTargetTables(query));
  }
  if (query.joins.length > 0) {
    return formatSummaryTableList(query.tables, 'の組み合わせ');
  }
  const main = query.tables[0];
  return main ? tablePrimaryName(main) : 'テーブル';
}

/** SELECT … INTO の行き先を、要約の文の終わりにする（「…の行が変数に入る」）。INTO が無ければ undefined */
function intoVerb(query: ParsedQuery): string | undefined {
  if (!query.intoClause) return undefined;
  return /^INTO (?:OUT|DUMP)FILE\b/i.test(query.intoClause.text) ? 'がサーバーのファイルに書き出される' : 'の値が変数に入る';
}

function buildSummary(query: ParsedQuery, meta: (typeof ACTION_LABELS)[ParsedQuery['statementType']]): string {
  // `SELECT 1` のように FROM の無い SELECT は、式の値が 1 行だけ返る
  if (query.statementType === 'SELECT' && query.tables.length === 0) {
    const condition = query.where ? 'WHERE 条件を満たすときだけ、' : '';
    return `${condition}式の値${intoVerb(query)?.replace(/^の値/, '') ?? `が 1 行の結果として${meta.verb}`}`;
  }
  // 「users の行」「users のうち、WHERE 条件を満たす行」。テーブル名と「行」の間に「の」を入れて文をつなぐ
  const primary = primaryTarget(query);
  // テーブル名や「（u）」の後ろは空白を空け、「組み合わせ」「3 テーブル」のような日本語の後ろは詰める
  const target = /[\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Han}ー]$/u.test(primary) ? `${primary}の` : `${primary} の`;
  const filtered = query.where ? 'うち、WHERE 条件を満たす' : '';
  const distinct = query.statementType === 'SELECT' && query.distinct ? '（重複行除外）' : '';
  const grouped =
    query.statementType === 'SELECT' && query.groupBy.length > 0
      ? '（グループ集約後）'
      : query.statementType === 'SELECT' &&
          groupsWholeResult(query)
        ? '（全体集約）'
        : '';
  const limit = formatLimitSummary(query);

  if (query.statementType === 'SELECT') {
    return `${target}${filtered}行${grouped}${distinct}${intoVerb(query) ?? `が結果として${meta.verb}`}${limit}`;
  }
  if (query.statementType === 'UPDATE') {
    return `${target}${filtered}行が${meta.verb}${limit}`;
  }
  return `${target}${filtered}行が${meta.verb}${limit}`;
}

export function buildQueryEffect(query: ParsedQuery, mode: QueryEffectMode = 'sql'): QueryEffect {
  const meta = ACTION_LABELS[query.statementType];
  const sections: QueryEffectSection[] = [];

  const target = describeOperationTarget(query);
  if (target) sections.push(target);

  const scope = describeScope(query, mode);
  if (scope) sections.push(scope);

  const where = describeRowFilterSection(query, mode);
  if (where) sections.push(where);

  sections.push(...describeAggregation(query, mode));

  const changes = describeChanges(query);
  if (changes) sections.push(changes);

  const post = describePostProcess(query, mode);
  if (post) sections.push(post);

  return {
    action: meta.action,
    actionLabel: meta.label,
    headline: `${meta.label}対象`,
    summary: buildSummary(query, meta),
    sections,
  };
}

export interface UnionQueryEffect {
  branches: Array<{ operator?: string; effect: QueryEffect }>;
  unionNotes: string[];
  /**
   * 集合演算の結果全体に掛かる ORDER BY・OFFSET・行制限。無ければ null。
   * 各ブランチの説明には出ないので、別に出さないと、並び順や件数の上限が画面から消える
   */
  wholeResult: QueryEffectSection | null;
}

export function buildUnionQueryEffect(
  query: ParsedQuery,
  mode: QueryEffectMode = 'sql',
): UnionQueryEffect | null {
  if (!hasUnion(query) || !query.unionBranches) return null;
  return {
    unionNotes: describeUnionCombination(query),
    branches: query.unionBranches.map((branch) => ({
      operator: branch.operator,
      effect: buildQueryEffect(branch.query, mode),
    })),
    wholeResult: describeUnionWholeResult(query, mode),
  };
}

function describeUnionWholeResult(query: ParsedQuery, mode: QueryEffectMode): QueryEffectSection | null {
  // 結果全体の ORDER BY / LIMIT は unionTail にある。最上位の orderBy / limit と DISTINCT は、最初のブランチのもの
  const tail = query.unionTail;
  const tailLines = tail
    ? describePostProcessLines(
        {
          ...query,
          distinct: false,
          orderBy: tail.orderBy,
          limit: tail.limit,
          limitSpan: tail.limitSpan,
          offset: tail.offset,
          offsetSpan: tail.offsetSpan,
          limitCommaOffset: tail.limitCommaOffset,
        },
        mode,
      )
    : [];
  const lines = [...tailLines, ...describeIntoLines(query, mode)];
  return lines.length > 0 ? { kind: 'info', title: '集合演算の結果全体の後処理', lines } : null;
}
