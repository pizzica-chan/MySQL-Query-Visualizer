import { describe, expect, it } from 'vitest';
import { applyAliasResolution } from './alias-resolver';
import { collectTableIdsFromJoinCondition, formatJoinConditionLabel } from './join-condition';
import { parseMySqlQuery } from './parser';

describe('join-condition', () => {
  describe('formatJoinConditionLabel', () => {
    it('相関 IN サブクエリの WHERE を表示に含める', () => {
      const result = parseMySqlQuery(`
        SELECT u.id
        FROM users u
        JOIN orders o ON o.user_id IN (SELECT user_id FROM banned b WHERE b.ref_id = u.id)
      `);
      expect(result.success).toBe(true);
      if (!result.success) return;

      const root = result.query.joins[0]?.conditionRoot;
      expect(root).toBeDefined();
      expect(formatJoinConditionLabel(root!)).toContain('o.user_id IN (SELECT');
      expect(formatJoinConditionLabel(root!)).toContain('FROM b WHERE b.ref_id = u.id');
    });

    it('EXISTS / NOT EXISTS サブクエリの WHERE を表示に含める', () => {
      const exists = parseMySqlQuery(`
        SELECT u.id FROM users u
        JOIN orders o ON EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id AND p.user_id = u.id)
      `);
      const notExists = parseMySqlQuery(`
        SELECT u.id FROM users u
        JOIN orders o ON NOT EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id)
      `);
      expect(exists.success && notExists.success).toBe(true);
      if (!exists.success || !notExists.success) return;

      expect(formatJoinConditionLabel(exists.query.joins[0]!.conditionRoot!)).toContain(
        'EXISTS (SELECT 1 FROM p WHERE p.order_id = o.id AND p.user_id = u.id)',
      );
      expect(formatJoinConditionLabel(notExists.query.joins[0]!.conditionRoot!)).toContain(
        'NOT EXISTS (SELECT 1 FROM p WHERE p.order_id = o.id)',
      );
    });

    it('AND で結合した ON 条件を連結する', () => {
      const result = parseMySqlQuery(`
        SELECT u.id FROM users u
        JOIN orders o ON o.user_id = u.id AND o.status = 'active'
      `);
      expect(result.success).toBe(true);
      if (!result.success) return;

      const label = formatJoinConditionLabel(result.query.joins[0]!.conditionRoot!);
      expect(label).toBe("o.user_id = u.id AND o.status = 'active'");
    });
  });

  describe('collectTableIdsFromJoinCondition', () => {
    it('引用符で囲んだ名前の中の「表の名前.」（`x p.y` の p.）を、その表の参照と読まない', () => {
      const result = parseMySqlQuery('SELECT * FROM `x p.y` JOIN p ON 1 = 1 JOIN q ON q.a = `x p.y`.a');
      if (!result.success) throw new Error(result.error.message);
      const { tables, joins } = result.query;
      const ids = new Set<string>();
      collectTableIdsFromJoinCondition(joins[1]!, tables, ids);
      expect([...ids].map((id) => tables.find((t) => t.id === id)!.table).sort()).toEqual(['q', 'x p.y']);
    });

    it('サブクエリ内の相関参照テーブルを収集する', () => {
      const result = parseMySqlQuery(`
        SELECT u.id
        FROM users u
        JOIN line_items li ON li.user_id = u.id
        JOIN orders o ON o.id IN (SELECT order_id FROM order_items x WHERE x.user_id = u.id)
      `);
      expect(result.success).toBe(true);
      if (!result.success) return;

      const { tables, joins } = result.query;
      const u = tables.find((t) => t.alias === 'u')!;
      const li = tables.find((t) => t.alias === 'li')!;
      const o = tables.find((t) => t.alias === 'o')!;
      const oJoin = joins.find((j) => j.targetId === o.id)!;

      const ids = new Set<string>();
      collectTableIdsFromJoinCondition(oJoin, tables, ids);
      expect([...ids].sort()).toEqual([o.id, u.id].sort());
      expect(ids.has(li.id)).toBe(false);
    });

    it('エイリアス解決後も layoutConditionRoot から相関参照を拾う', () => {
      const result = parseMySqlQuery(`
        SELECT u.id
        FROM users u
        JOIN orders o ON o.user_id IN (SELECT user_id FROM banned b WHERE b.ref_id = u.id)
      `);
      expect(result.success).toBe(true);
      if (!result.success) return;

      const resolved = applyAliasResolution(result.query, true);
      const u = resolved.tables.find((t) => t.alias === 'u')!;
      const o = resolved.tables.find((t) => t.alias === 'o')!;
      const join = resolved.joins[0]!;

      expect(join.layoutConditionRoot).toBeDefined();
      expect(join.condition).toContain('users');
      expect(join.layoutConditionRoot?.label ?? '').not.toContain('users.');

      const ids = new Set<string>();
      collectTableIdsFromJoinCondition(join, resolved.tables, ids);
      expect([...ids].sort()).toEqual([o.id, u.id].sort());
    });
  });
});

describe('結合条件が参照する表（引用符の要る別名・日本語の名前・文字列の中）', () => {
  const referencedTables = (sql: string) => {
    const result = parseMySqlQuery(sql);
    if (!result.success) throw new Error(result.error.message);
    const { tables, joins } = result.query;
    const last = joins[joins.length - 1]!;
    const ids = new Set<string>();
    collectTableIdsFromJoinCondition(last, tables, ids);
    return tables.filter((t) => ids.has(t.id)).map((t) => t.alias ?? t.table);
  };

  it('引用符で囲んで表示する別名と、日本語の名前の表を見つける', () => {
    expect(
      referencedTables('SELECT 1 FROM 売上 JOIN emp `E E` ON `E E`.id = 売上.emp_id JOIN c ON c.a = `E E`.id AND c.b = 売上.id'),
    ).toEqual(['売上', 'E E', 'c']);
  });

  it('データベース名付きの関数（x.f(1)）の名前は、同じ名前の別名の表の参照として数えない', () => {
    expect(referencedTables('SELECT 1 FROM a JOIN x ON x.k = a.k JOIN c ON c.a = x.f(1)')).toEqual(['c']);
  });

  it('ON の中のサブクエリの表の名前は、引用符の要るものを引用符で囲み、名前の中の「別名.」を参照と読まない', () => {
    const sql = 'SELECT 1 FROM a JOIN c ON c.k = a.k JOIN b ON b.id = a.id AND b.k IN (SELECT 1 FROM `x c.y`)';
    expect(referencedTables(sql)).toEqual(['a', 'b']);
    const result = parseMySqlQuery(sql);
    if (!result.success) throw new Error(result.error.message);
    expect(result.query.joins[1]!.condition).toBe('b.id = a.id AND b.k IN (SELECT 1 FROM `x c.y`)');
  });

  it('文字列の中の名前（x.id）は参照として数えない', () => {
    expect(referencedTables("SELECT 1 FROM a JOIN x ON x.k = a.k JOIN c ON c.a = a.id AND c.note = 'x.id'")).toEqual(['a', 'c']);
  });
});
