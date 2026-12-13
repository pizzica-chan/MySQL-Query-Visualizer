import { describe, expect, it } from 'vitest';
import { concatExpr, exprForText, joinExpr, mapPlainText, plainExpr, refExpr, replaceRefs, trimExpr, x } from './expr-text';
import { findQualifierReferences } from './sql-lex';

describe('expr-text', () => {
  const ref = (name: string) => refExpr(name, name);

  it('つなぐと、後ろの式の参照の位置をずらす', () => {
    const expr = x`${ref('u')}.id = ${ref('o')}.uid`;
    expect(expr.text).toBe('u.id = o.uid');
    expect(expr.refs).toEqual([
      { name: 'u', start: 0, end: 1 },
      { name: 'o', start: 7, end: 8 },
    ]);
    expect(joinExpr([ref('a'), 'x', ref('b')], ', ').refs.map((r) => r.start)).toEqual([0, 6]);
    expect(concatExpr(null, undefined, false, 'a').text).toBe('a');
  });

  it('参照の外だけを書き換え、参照の名前はそのまま残す', () => {
    const expr = mapPlainText(x`rows ${ref('t')}.c`, (s) => s.toUpperCase());
    expect(expr.text).toBe('ROWS t.C');
    expect(expr.refs).toEqual([{ name: 't', start: 5, end: 6 }]);
  });

  it('前後の空白を除くと、参照の位置もずらす', () => {
    const expr = trimExpr(x`  ${ref('t')}.c  `);
    expect(expr).toEqual({ text: 't.c', refs: [{ name: 't', start: 0, end: 1 }] });
  });

  it('参照を書き換え、書き換えた参照も位置を持つ', () => {
    const expr = replaceRefs(x`${ref('u')}.id = ${ref('o')}.uid`, (r) => (r.name === 'u' ? refExpr('users', 'users') : undefined));
    expect(expr.text).toBe('users.id = o.uid');
    expect(expr.refs).toEqual([
      { name: 'users', start: 0, end: 5 },
      { name: 'o', start: 11, end: 12 },
    ]);
  });

  it('文字列が同じなら記録した式を使い、違えば読み直す。読み直しでも db.t.c の t を db 付きの参照にする', () => {
    const recorded = plainExpr('@@session.x');
    expect(exprForText('@@session.x', recorded, findQualifierReferences).refs).toEqual([]);
    expect(exprForText('db.t.c = u.c', plainExpr('other'), findQualifierReferences).refs).toEqual([
      { name: 't', start: 3, end: 4, schema: 'db' },
      { name: 'u', start: 9, end: 10 },
    ]);
  });
});
