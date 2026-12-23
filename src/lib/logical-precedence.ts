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

/** 計算の演算子。優先順位の低い順（14.4.1）。SQL パーサーは `a | b + c` を `(a | b) + c`、`a * b ^ c` を `(a * b) ^ c` と読む */
const ARITHMETIC_LEVELS: string[][] = [['|'], ['&'], ['<<', '>>'], ['+', '-'], ['*', '/', '%', 'DIV', 'MOD'], ['^']];
const ARITHMETIC_OPERATORS = new Set(ARITHMETIC_LEVELS.flat());

function isNode(value: unknown): value is AstNode {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function operatorIn(node: unknown, operators: ReadonlySet<string>): string | null {
  if (!isNode(node) || node.type !== 'binary_expr' || typeof node.operator !== 'string') return null;
  const op = node.operator.toUpperCase();
  return operators.has(op) ? op : null;
}

function logicalOperator(node: unknown): string | null {
  return operatorIn(node, LOGICAL_OPERATORS);
}

/** 括弧の無い論理演算か計算の並びを、オペランドと演算子が交互に並ぶ列にする */
function flatten(node: AstNode, operators: ReadonlySet<string>, items: Array<AstNode | string>, isRoot: boolean): void {
  if (operatorIn(node, operators) === null || (!isRoot && node.parentheses)) {
    items.push(node);
    return;
  }
  flatten(node.left as AstNode, operators, items, false);
  items.push(node.operator as string);
  flatten(node.right as AstNode, operators, items, false);
}

function joinLoc(left: AstNode, right: AstNode): AstNode['loc'] {
  if (!left.loc || !right.loc) return left.loc ?? right.loc;
  return { start: left.loc.start, end: right.loc.end };
}

function build(items: Array<AstNode | string>, levels: string[][]): AstNode {
  for (const level of levels) {
    const splitAt: number[] = [];
    for (let i = 1; i < items.length; i += 2) {
      if (level.includes((items[i] as string).toUpperCase())) splitAt.push(i);
    }
    if (splitAt.length === 0) continue;
    let start = 0;
    let result: AstNode | null = null;
    let pendingOperator = '';
    for (const index of [...splitAt, items.length]) {
      const segment = build(items.slice(start, index), levels);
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

/** 値の並びの 1 項を、混ざっている前の値と分ける */
function splitItem(item: unknown): unknown[] {
  if (Array.isArray(item)) return item.flatMap(splitItem);
  if (logicalOperator(item) === null) return [item];
  const node = item as AstNode;
  const before = splitItem(node.left);
  const own = before.pop() as AstNode;
  if (before.length > 0) {
    node.left = own;
    node.loc = joinLoc(own, node.right as AstNode);
  }
  return [...before, node];
}

/**
 * 関数の 2 つ目からの引数に書いた論理演算を、正しい引数に戻す（root をその場で書き換える）。
 * SQL パーサーは `IF(x, a OR b, c)` を `(x, a) OR b` と `c` の 2 つの引数として読み、左側を配列にする。
 * そのままだと、構文木の中身が式として画面に出る
 */
export function splitMergedArguments(root: unknown): void {
  const seen = new WeakSet<object>();
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (!Array.isArray(value)) {
      const node = value as AstNode;
      if (node.type === 'expr_list' && Array.isArray(node.value)) node.value = node.value.flatMap(splitItem);
    }
    Object.values(value).forEach(visit);
  };
  visit(root);
}

/** node の中の論理演算と計算の並びを、MySQL の優先順位どおりに組み直す（node をその場で書き換える） */
export function fixOperatorPrecedence(root: unknown): void {
  const seen = new WeakSet<object>();
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    const node = value as AstNode;
    for (const [operators, levels] of [[LOGICAL_OPERATORS, LOGICAL_LEVELS], [ARITHMETIC_OPERATORS, ARITHMETIC_LEVELS]] as const) {
      if (operatorIn(node, operators) === null) continue;
      const items: Array<AstNode | string> = [];
      flatten(node, operators, items, true);
      if (items.length > 3) {
        const rebuilt = build(items, levels);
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

/** 二項演算の、演算子の結び付く強さ。大きいほど強く結び付く。表に無い演算子は調べない */
const BINDING_STRENGTH = new Map<string, number>([
  ...LOGICAL_LEVELS.flatMap((level, i) => level.map((op) => [op, i + 1] as const)),
  ...['=', '<=>', '<>', '!=', '<', '<=', '>', '>=', 'IS', 'IS NOT'].map((op) => [op, 5] as const),
  ...['LIKE', 'REGEXP', 'RLIKE', 'IN', 'BETWEEN'].flatMap((op) => [[op, 6], [`NOT ${op}`, 6]] as const),
  ...['SOUNDS LIKE', 'MEMBER OF'].map((op) => [op, 6] as const),
  ...ARITHMETIC_LEVELS.flatMap((level, i) => level.map((op) => [op, i + 7] as const)),
]);
const NOT_STRENGTH = 4;
const PREDICATE_STRENGTH = 6;

/** 括弧の無い二項演算の結び付く強さ。括弧で囲んだ式と、二項演算でない式は null */
function bindingStrength(node: unknown): number | null {
  if (!isNode(node) || node.parentheses) return null;
  if (node.type === 'unary_expr' && String(node.operator).toUpperCase() === 'NOT') return NOT_STRENGTH;
  if (node.type !== 'binary_expr') return null;
  return BINDING_STRENGTH.get(String(node.operator).toUpperCase()) ?? null;
}

/** MySQL の優先順位では、括弧が無ければその位置に来ない式を探す。見つけたら true を返した時点で終える */
function findMisbound(root: unknown, report: (operand: AstNode) => boolean): void {
  const seen = new WeakSet<object>();
  let stopped = false;
  /** least より弱く結び付く式が、括弧なしで来ているか */
  const checkOperand = (operand: unknown, least: number): void => {
    const strength = bindingStrength(operand);
    if (!stopped && strength !== null && strength < least) stopped = report(operand as AstNode);
  };
  const visit = (value: unknown): void => {
    if (stopped || !value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    const node = value as AstNode;
    if (node.type === 'unary_expr' && String(node.operator).toUpperCase() === 'NOT') checkOperand(node.expr, NOT_STRENGTH);
    const own = node.type === 'binary_expr' ? (BINDING_STRENGTH.get(String(node.operator).toUpperCase()) ?? null) : null;
    if (own !== null && own > NOT_STRENGTH) {
      // 述語（LIKE・IN・BETWEEN など）は続けて書けないので、左にも述語より強い式だけが来る
      checkOperand(node.left, own === PREDICATE_STRENGTH ? own + 1 : own);
      const isBetween = /BETWEEN$/i.test(String(node.operator));
      const [first, last] = isBetween ? ((node.right as AstNode).value as unknown[]) : [node.right, null];
      checkOperand(first, own + 1);
      if (isBetween) checkOperand(last, own);
    }
    for (const child of Object.values(node)) visit(child);
  };
  visit(root);
}

/**
 * SQL パーサーが演算子を MySQL と違う順に結び付けたか。`BINARY -1` を列 BINARY から 1 を引く式として読んだときも true
 */
export function hasMisreadOperator(root: unknown): boolean {
  let found = false;
  findMisbound(root, () => (found = true));
  return found || hasColumnNamed(root, 'BINARY');
}

/** 表の名前を付けない列 name があるか。予約語なら、バッククォートで囲まないと列の名前にならない */
function hasColumnNamed(root: unknown, name: string): boolean {
  const seen = new WeakSet<object>();
  const visit = (value: unknown): boolean => {
    if (!value || typeof value !== 'object' || seen.has(value)) return false;
    seen.add(value);
    const node = value as AstNode & { column?: unknown };
    if (node.type === 'column_ref' && typeof node.column === 'string' && node.column.toUpperCase() === name) return true;
    return Object.values(value).some(visit);
  };
  return visit(root);
}

/**
 * `||` `&&` `XOR` を、比較や算術より強く結び付けた木を見つける。MySQL ではこれらは比較より弱いので、
 * 括弧の無い論理演算が比較の片側に来ることはない。見つけたら、その演算子を返す（無ければ null）。
 * 組み直しでは直せない（比較との境目から誤っている）ので、呼び出し側でエラーにする
 */
export function findMisboundLogicalOperator(root: unknown): string | null {
  let found: string | null = null;
  findMisbound(root, (operand) => (found = logicalOperator(operand)) !== null);
  return found;
}
