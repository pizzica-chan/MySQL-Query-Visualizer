/**
 * node-sql-parser（5.4.0 の MySQL ビルド）の論理演算子の優先順位の誤りを直す。
 *
 * WHERE・ON・HAVING の中で、AND と OR を同じ優先順位として左から結び付ける。
 * `a = 1 OR b = 2 AND c = 3` が `(a = 1 OR b = 2) AND c = 3` の木になり、
 * MySQL の意味（`a = 1 OR (b = 2 AND c = 3)`）と違う条件として表示・比較してしまう。
 * MySQL の優先順位は AND（&&）> XOR > OR（||）（MySQL 8.4 リファレンス 14.4.1 Operator Precedence）。
 *
 * 括弧の無い論理演算の並びを左から順に取り出し、優先順位どおりに組み直す。
 * 括弧で囲んだ式（parentheses: true）は 1 つのかたまりとして扱う。正しく組まれた木を組み直しても形は変わらない。
 */

type AstNode = Record<string, unknown> & {
  type?: unknown;
  operator?: unknown;
  left?: unknown;
  right?: unknown;
  parentheses?: unknown;
  loc?: { start: { offset: number; line?: number; column?: number }; end: { offset: number; line?: number; column?: number } };
};

/** 優先順位の低い順 */
const LOGICAL_LEVELS: string[][] = [['OR', '||'], ['XOR'], ['AND', '&&']];
const LOGICAL_OPERATORS = new Set(LOGICAL_LEVELS.flat());

function isNode(value: unknown): value is AstNode {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function logicalOperator(node: unknown): string | null {
  if (!isNode(node) || node.type !== 'binary_expr' || typeof node.operator !== 'string') return null;
  const op = node.operator.toUpperCase();
  return LOGICAL_OPERATORS.has(op) ? op : null;
}

/** 括弧の無い論理演算の並びを、オペランドと演算子が交互に並ぶ列にする */
function flatten(node: AstNode, items: Array<AstNode | string>, isRoot: boolean): void {
  const op = logicalOperator(node);
  if (op === null || (!isRoot && node.parentheses)) {
    items.push(node);
    return;
  }
  flatten(node.left as AstNode, items, false);
  items.push(node.operator as string);
  flatten(node.right as AstNode, items, false);
}

function joinLoc(left: AstNode, right: AstNode): AstNode['loc'] {
  if (!left.loc || !right.loc) return left.loc ?? right.loc;
  return { start: left.loc.start, end: right.loc.end };
}

function build(items: Array<AstNode | string>): AstNode {
  for (const level of LOGICAL_LEVELS) {
    const splitAt: number[] = [];
    for (let i = 1; i < items.length; i += 2) {
      if (level.includes((items[i] as string).toUpperCase())) splitAt.push(i);
    }
    if (splitAt.length === 0) continue;
    let start = 0;
    let result: AstNode | null = null;
    let pendingOperator = '';
    for (const index of [...splitAt, items.length]) {
      const segment = build(items.slice(start, index));
      result = result
        ? { type: 'binary_expr', operator: pendingOperator, left: result, right: segment, loc: joinLoc(result, segment) }
        : segment;
      pendingOperator = items[index] as string;
      start = index + 1;
    }
    return result!;
  }
  return items[0] as AstNode;
}

/** node の中の論理演算の並びを、MySQL の優先順位どおりに組み直す（node をその場で書き換える） */
export function fixLogicalOperatorPrecedence(root: unknown): void {
  const seen = new WeakSet<object>();
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    const node = value as AstNode;
    if (logicalOperator(node) !== null) {
      const items: Array<AstNode | string> = [];
      flatten(node, items, true);
      if (items.length > 3) {
        const rebuilt = build(items);
        // 並び全体の範囲と括弧の印は、元の根の値を残す
        node.operator = rebuilt.operator;
        node.left = rebuilt.left;
        node.right = rebuilt.right;
      }
    }
    for (const child of Object.values(node)) visit(child);
  };
  visit(root);
}

/** `NOT (x)` を、SQL パーサーが NOT という名前の関数の呼び出しとして読んだもの（括弧で囲んでいないもの） */
export function isBareNotCall(node: unknown): node is AstNode & { args: { value: AstNode[] } } {
  if (!isNode(node) || node.type !== 'function' || node.parentheses) return false;
  const parts = (node.name as { name?: Array<{ type?: string; value?: unknown }> } | undefined)?.name;
  const args = (node.args as { value?: unknown } | undefined)?.value;
  return (
    Array.isArray(parts) &&
    parts.length === 1 &&
    parts[0]?.type === 'default' &&
    String(parts[0]?.value).toUpperCase() === 'NOT' &&
    Array.isArray(args) &&
    args.length === 1
  );
}

/** 論理演算子（AND・OR・XOR）でない二項演算。比較・算術・IS・LIKE・IN・BETWEEN など、どれも NOT より強く結び付く */
function isNonLogicalBinary(node: unknown): node is AstNode {
  return isNode(node) && node.type === 'binary_expr' && typeof node.operator === 'string' && logicalOperator(node) === null;
}

/**
 * `NOT (x) = b` を MySQL と同じく `NOT ((x) = b)` に組み直す（node をその場で書き換える）。
 * SQL パーサーは `NOT (x)` を関数の呼び出しとして読み、`(NOT x) = b` の木にする。
 * MySQL では NOT は比較や算術より弱く結び付く（MySQL 8.4 リファレンス 14.4.1 Operator Precedence。
 * HIGH_NOT_PRECEDENCE を有効にしたときだけ強くなる）。`SELECT NOT (1) = 2` は MySQL 8.4 で 1 を返し、
 * `(NOT 1) = 2` の 0 とは違う。
 * openParenOffset は、NOT の位置から、その後ろの「(」の位置を返す（組み直した比較の範囲を「(」から始めるため）
 */
export function fixNotCallPrecedence(root: unknown, openParenOffset: (notOffset: number) => number | null): void {
  const seen = new WeakSet<object>();
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    const node = value as AstNode;
    if (isNonLogicalBinary(node)) {
      // 括弧の無い左側をたどり、いちばん左の項を探す（`NOT (a) + 1 = b` の NOT (a)）
      let lowest: AstNode = node;
      while (isNonLogicalBinary(lowest.left) && !(lowest.left as AstNode).parentheses) lowest = lowest.left as AstNode;
      const notCall = lowest.left;
      if (isBareNotCall(notCall)) {
        const operand = notCall.args.value[0]!;
        operand.parentheses = true;
        lowest.left = operand;
        const notStart = notCall.loc?.start;
        const parenOffset = notStart ? openParenOffset(notStart.offset) : null;
        // 括弧で囲んでいたのは、NOT を含む全体（`(NOT (a) = b) + 1` の括弧は NOT の外側）
        const wrapped = Boolean(node.parentheses);
        const inner: AstNode = { ...node, parentheses: false };
        if (node.loc && parenOffset !== null) inner.loc = { start: { offset: parenOffset }, end: node.loc.end };
        for (const key of Object.keys(node)) delete node[key];
        Object.assign(node, {
          type: 'unary_expr',
          operator: 'NOT',
          expr: inner,
          ...(wrapped ? { parentheses: true } : {}),
          loc: notStart && inner.loc ? { start: notStart, end: inner.loc.end } : inner.loc,
        });
      }
    }
    for (const child of Object.values(node)) visit(child);
  };
  visit(root);
}

/**
 * MySQL では、NOT を比較や算術の右側（`a = NOT b`・`a + NOT b`・`- NOT a`・`BETWEEN NOT 1 AND 2`）に書けない（構文エラー）。
 * SQL パーサーは `NOT (x)` を関数の呼び出しとして読むので、この位置でも受け付けてしまう。見つけたら、その NOT の node を返す
 */
export function findMisplacedNotCall(root: unknown): AstNode | null {
  const seen = new WeakSet<object>();
  let found: AstNode | null = null;
  const visit = (value: unknown): void => {
    if (found || !value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    const node = value as AstNode;
    if (isNonLogicalBinary(node)) {
      const right = node.right as AstNode | undefined;
      // BETWEEN の範囲は、2 つの値の expr_list
      const operands = isNode(right) && right.type === 'expr_list' && /BETWEEN/i.test(String(node.operator)) ? (right.value as unknown[]) : [right];
      const hit = operands.find(isBareNotCall);
      if (hit) {
        found = hit as AstNode;
        return;
      }
    }
    if (isNode(node) && node.type === 'unary_expr' && node.operator !== 'NOT' && isBareNotCall(node.expr)) {
      found = node.expr as AstNode;
      return;
    }
    for (const child of Object.values(node)) visit(child);
  };
  visit(root);
  return found;
}

const COMPARISON_OR_ARITHMETIC =/^(?:=|<=>|<>|!=|<|<=|>|>=|\+|-|\*|\/|%|DIV|MOD|LIKE|NOT LIKE|REGEXP|NOT REGEXP|RLIKE|IS|IS NOT|IN|NOT IN)$/i;

/**
 * `||` `&&` `XOR` を、比較や算術より強く結び付けた木を見つける。MySQL ではこれらは比較より弱いので、
 * 括弧の無い論理演算が比較の片側に来ることはない。見つけたら、その演算子を返す（無ければ null）。
 * 組み直しでは直せない（比較との境目から誤っている）ので、呼び出し側でエラーにする
 */
export function findMisboundLogicalOperator(root: unknown): string | null {
  const seen = new WeakSet<object>();
  let found: string | null = null;
  const visit = (value: unknown): void => {
    if (found || !value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    const node = value as AstNode;
    if (node.type === 'binary_expr' && typeof node.operator === 'string' && COMPARISON_OR_ARITHMETIC.test(node.operator)) {
      for (const side of [node.left, node.right]) {
        const op = logicalOperator(side);
        if (op !== null && !(side as AstNode).parentheses) {
          found = op;
          return;
        }
      }
    }
    for (const child of Object.values(node)) visit(child);
  };
  visit(root);
  return found;
}
