import { describe, expect, it } from 'vitest';
import { findQualifierReferences, readBalancedParenEnd } from './sql-lex';

describe('sql-lex', () => {
  describe('readBalancedParenEnd', () => {
    it('対応する閉じ括弧の直後を返す', () => {
      expect(readBalancedParenEnd('(a, b)', 0)).toBe(6);
      expect(readBalancedParenEnd('USE INDEX (idx_a, (idx_b))', 10)).toBe(26);
    });

    it('文字列・コメント内の括弧は数えない', () => {
      expect(readBalancedParenEnd("('a)b')", 0)).toBe(7);
      expect(readBalancedParenEnd('(`x)y`)', 0)).toBe(7);
      expect(readBalancedParenEnd('(idx /* ) */ )', 0)).toBe(14);
      expect(readBalancedParenEnd('(idx # )\n)', 0)).toBe(10);
      expect(readBalancedParenEnd('(idx -- )\n)', 0)).toBe(11);
    });

    it('閉じ括弧が無ければ null', () => {
      expect(readBalancedParenEnd('(idx', 0)).toBeNull();
      expect(readBalancedParenEnd('idx', 0)).toBeNull();
    });
  });
});

describe('findQualifierReferences', () => {
  const names = (text: string) => findQualifierReferences(text).map((reference) => reference.name);

  it('引用符なしの名前・引用符で囲んだ名前・日本語の名前・データベース名付きの参照・「.」の前の空白を返す', () => {
    expect(names('o.a = `E E`.b AND 売上.c = s.p.d AND q . e = 1')).toEqual(['o', 'E E', '売上', 's', 'p', 'q']);
  });

  it('文字列・コメント・引用符で囲んだ名前の中の「名前.」は返さない', () => {
    expect(names("o.note = 'p.x' /* q.y */ AND `x r.y`.a = 1 -- t.z")).toEqual(['o', 'x r.y']);
  });

  it('範囲は名前（引用符を含む）を指す', () => {
    const text = 'a = `E E`.b';
    expect(findQualifierReferences(text).map((reference) => text.slice(reference.start, reference.end))).toEqual(['`E E`']);
  });
});
