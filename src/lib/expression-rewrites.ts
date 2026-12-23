/**
 * SQL パーサーが読めない書き方（`a <=> b`・`BINARY a`・`a = 1 IS TRUE`・派生テーブルの列の別名など）を、
 * 読める形に書き換えて渡し、読んだあとの構文木で元に戻す。書き換える所は query-grammar.ts が見つける。
 * 演算子は仮の名前の関数の呼び出し `__op_0__(a, b)` にするので、演算子の結び付きの順は query-grammar.ts が読んだとおりになる
 */

import type { ExpressionRewrite } from './query-grammar';
import type { SourceSpan } from './types';

/** SQL の start から end までを text に置き換える。start と end が同じなら差し込む */
export interface SqlEdit extends SourceSpan {
  text: string;
}

const operatorName = (index: number): string => `__op_${index}__`;
const columnsName = (index: number): string => `__columns_${index}__`;
const OPERATOR_NAME_RE = /^__op_(\d+)__$/i;
const COLUMNS_NAME_RE = /^__columns_(\d+)__$/;

export function shiftRewrite(rewrite: ExpressionRewrite, offset: number): ExpressionRewrite {
  const shift = ({ start, end }: SourceSpan): SourceSpan => ({ start: start + offset, end: end + offset });
  const shifted = { ...rewrite, ...shift(rewrite) };
  if (shifted.kind === 'operator') return { ...shifted, at: shift(shifted.at) };
  if (shifted.kind === 'jsonTable' || shifted.kind === 'call') return { ...shifted, argument: shift(shifted.argument) };
  if (shifted.kind === 'columns') return { ...shifted, list: shift(shifted.list) };
  return shifted;
}

/**
 * 書き換えを、同じ位置に差し込む順に並べる。閉じる括弧は内側（先に見つけたもの）から、開く括弧は外側からになる
 */
export function rewriteEdits(rewrites: readonly ExpressionRewrite[]): SqlEdit[] {
  const opens: SqlEdit[] = [];
  const closes: SqlEdit[] = [];
  const others: SqlEdit[] = [];
  const insert = (list: SqlEdit[], at: number, text: string) => list.push({ start: at, end: at, text });
  rewrites.forEach((rewrite, index) => {
    const { start, end } = rewrite;
    switch (rewrite.kind) {
      case 'text':
        others.push({ start, end, text: rewrite.text });
        break;
      case 'columns':
        others.push({ start, end, text: columnsName(index) }, { ...rewrite.list, text: ' ' });
        break;
      case 'jsonTable':
        // 差し込む括弧を分けて、派生テーブルの中身の範囲を JSON_TABLE(…) ちょうどにする
        insert(opens, start, '(');
        others.push(
          { start, end: rewrite.argument.start, text: `SELECT ${operatorName(index)}(` },
          { start: rewrite.argument.end, end, text: ')' },
        );
        insert(closes, end, ') ');
        break;
      case 'call':
        others.push(
          { start, end: rewrite.argument.start, text: `${operatorName(index)}(` },
          { start: rewrite.argument.end, end, text: ')' },
        );
        break;
      case 'group':
        insert(opens, start, '(');
        insert(closes, end, ')');
        break;
      case 'opaque':
        insert(opens, start, `${operatorName(index)}(`);
        insert(closes, end, ')');
        break;
      case 'operator': {
        const prefix = rewrite.at.start === start;
        if (prefix) others.push({ ...rewrite.at, text: `${operatorName(index)}(` });
        else {
          insert(opens, start, `${operatorName(index)}(`);
          others.push({ ...rewrite.at, text: ',' });
        }
        insert(closes, end, ')');
        break;
      }
    }
  });
  return [...closes, ...opens.reverse(), ...others];
}

function isObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object';
}

/** 構文木の中の仮の名前を、元の演算子と列の別名に戻す。戻せないものがあれば、それを返す */
export function restoreRewrites(ast: unknown, rewrites: readonly ExpressionRewrite[]): ExpressionRewrite | null {
  const seen = new WeakSet<object>();
  let unsupported: ExpressionRewrite | null = null;

  const restoreOperator = (node: Record<string, any>): void => {
    const parts = node.type === 'function' ? node.name?.name : null;
    const match = Array.isArray(parts) && parts.length === 1 ? OPERATOR_NAME_RE.exec(String(parts[0]?.value)) : null;
    const rewrite = match ? rewrites[Number(match[1])] : undefined;
    const args = node.args?.value;
    if (rewrite?.kind === 'opaque') {
      const content = args.length === 1 ? args[0] : { type: 'expr_list', value: args };
      for (const key of Object.keys(node)) delete node[key];
      Object.assign(node, content);
      restoreOperator(node);
      return;
    }
    if (rewrite?.kind === 'jsonTable') {
      Object.assign(node, { type: 'json_table', expr: args[0], tail: rewrite.tail, name: undefined, args: undefined });
      return;
    }
    if (rewrite?.kind === 'call') {
      Object.assign(node, { type: 'call_with_keywords', name: rewrite.name, head: rewrite.head ?? '', args, tail: rewrite.tail });
      return;
    }
    if (rewrite?.kind !== 'operator') return;
    // MEMBER OF の右側は、いつも括弧で囲んで書く
    if (rewrite.operator === 'MEMBER OF') {
      if (args[1].type === 'binary_expr') args[1].parentheses = true;
      else args[1] = { type: 'expr_list', value: [args[1]], parentheses: true };
    }
    const { loc, parentheses } = node;
    for (const key of Object.keys(node)) delete node[key];
    const operator =
      args.length === 1
        ? { type: 'unary_expr', operator: rewrite.operator, expr: args[0] }
        : { type: 'binary_expr', operator: rewrite.operator, left: args[0], right: args[1] };
    Object.assign(node, operator, { loc, ...(parentheses ? { parentheses } : {}) });
  };

  const restoreColumns = (node: Record<string, any>): void => {
    const match = typeof node.as === 'string' ? COLUMNS_NAME_RE.exec(node.as) : null;
    const rewrite = match ? rewrites[Number(match[1])] : undefined;
    if (rewrite?.kind !== 'columns') return;
    node.as = rewrite.alias;
    const columns = node.expr?.ast?.columns;
    const isStar = (column: any): boolean => column?.expr?.type === 'column_ref' && column.expr.column === '*';
    // SELECT * の列の数は分からないので、どの列の別名かを決められない
    if (!Array.isArray(columns) || columns.length !== rewrite.names.length || columns.some(isStar)) unsupported ??= rewrite;
    else columns.forEach((column, i) => Object.assign(column, { as: rewrite.names[i] }));
  };

  const visit = (value: unknown): void => {
    if (!isObject(value) || seen.has(value)) return;
    seen.add(value);
    if (!Array.isArray(value)) {
      restoreOperator(value);
      restoreColumns(value);
    }
    Object.values(value).forEach(visit);
  };
  visit(ast);
  return unsupported;
}
