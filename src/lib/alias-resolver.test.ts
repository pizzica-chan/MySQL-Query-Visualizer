import { describe, expect, it } from 'vitest';
import {
  applyAliasResolution,
  buildAliasMap,
  formatTableLabel,
  resolveAliasesInText,
} from './alias-resolver';
import { assertParseInvariants } from './fixtures/parse-invariants';
import { parseMySqlQuery, SAMPLE_SQL, UNION_SAMPLE_SQL } from './parser';
import { collectAllNestedQueries } from './query-utils';

describe('alias-resolver', () => {
  const tables = [
    {
      id: 't1',
      table: 'users',
      alias: 'u',
      displayName: 'u',
    },
    {
      id: 't2',
      table: 'orders',
      alias: 'o',
      displayName: 'o',
    },
  ];

  it('buildAliasMap がエイリアス→実名を構築する', () => {
    const map = buildAliasMap(tables);
    expect(map.get('u')).toBe('users');
    expect(map.get('o')).toBe('orders');
  });

  it('resolveAliasesInText が qualified 名を置換する', () => {
    const map = buildAliasMap(tables);
    expect(resolveAliasesInText('u.id = o.user_id', map)).toBe('users.id = orders.user_id');
    expect(resolveAliasesInText('u.email LIKE %@example.com', map)).toBe(
      'users.email LIKE %@example.com',
    );
  });

  it('部分一致しない（user_id の u は置換しない）', () => {
    const map = buildAliasMap(tables);
    expect(resolveAliasesInText('o.user_id', map)).toBe('orders.user_id');
  });

  it('文字列リテラル・コメント内のエイリアスは置換しない', () => {
    const map = buildAliasMap(tables);
    expect(resolveAliasesInText("u.note = 'u.name'", map)).toBe("users.note = 'u.name'");
    expect(resolveAliasesInText('u.id /* o.id */ = 1', map)).toBe('users.id /* o.id */ = 1');
  });

  it('keepSelfJoinAliases で自己結合の別名を実テーブル名へ潰さない', () => {
    const selfJoined = [
      { id: 't1', table: 'users', alias: 'u1', displayName: 'u1' },
      { id: 't2', table: 'users', alias: 'u2', displayName: 'u2' },
      { id: 't3', table: 'orders', alias: 'o', displayName: 'o' },
    ];
    const kept = buildAliasMap(selfJoined, { keepSelfJoinAliases: true });
    expect(kept.has('u1')).toBe(false);
    expect(kept.has('u2')).toBe(false);
    expect(kept.get('o')).toBe('orders');

    // 既定（表示用）は従来どおりすべて解決する
    const resolved = buildAliasMap(selfJoined);
    expect(resolved.get('u1')).toBe('users');
    expect(resolved.get('u2')).toBe('users');
  });

  it('別名を残したテーブルは displayName も別名のままにする', () => {
    const result = parseMySqlQuery(
      'SELECT u1.id FROM users u1 LEFT JOIN users u2 ON u2.manager_id = u1.id',
    );
    expect(result.success).toBe(true);
    if (!result.success) return;

    const resolved = applyAliasResolution(result.query, true, { keepSelfJoinAliases: true });
    // 条件式が u1 / u2 のままなので、表示名だけ users にすると読み手が対応を追えない
    expect(resolved.tables.map((t) => t.displayName).sort()).toEqual(['u1', 'u2']);
    expect(resolved.joins[0]?.condition).toContain('u2.manager_id');
    // 実テーブル名はラベル側で併記される
    expect(formatTableLabel(resolved.tables[0]!, true)).toEqual({ primary: 'users', aliasNote: 'u1' });
  });

  it('自己結合でないテーブルの displayName は従来どおり実テーブル名にする', () => {
    const result = parseMySqlQuery(
      'SELECT u.id FROM users u LEFT JOIN orders o ON o.user_id = u.id',
    );
    expect(result.success).toBe(true);
    if (!result.success) return;

    const resolved = applyAliasResolution(result.query, true, { keepSelfJoinAliases: true });
    expect(resolved.tables.map((t) => t.displayName).sort()).toEqual(['orders', 'users']);
    expect(resolved.joins[0]?.condition).toContain('orders.user_id');
  });

  it('スキーマ付きテーブルのエイリアスを解決する', () => {
    const map = buildAliasMap([
      { id: 't1', schema: 'mydb', table: 'users', alias: 'u', displayName: 'u' },
    ]);
    expect(resolveAliasesInText('u.id', map)).toBe('mydb.users.id');
  });

  it('派生テーブルのエイリアスは buildAliasMap に含めない', () => {
    const map = buildAliasMap([
      { id: 't1', table: 'subq', alias: 't', displayName: 't (派生)', isDerived: true },
      { id: 't2', table: 'orders', alias: 'o', displayName: 'o' },
    ]);
    expect(map.has('t')).toBe(false);
    expect(map.get('o')).toBe('orders');
  });

  it('applyAliasResolution が解析結果全体を変換する', () => {
    const result = parseMySqlQuery(SAMPLE_SQL);
    expect(result.success).toBe(true);
    if (!result.success) return;

    const resolved = applyAliasResolution(result.query, true);

    expect(resolved.tables[0]?.displayName).toBe('users');
    expect(resolved.joins[0]?.condition).toContain('users.');
    expect(resolved.joins[0]?.condition).toContain('orders.');
    expect(
      resolved.columns.every((c) => !/^u\./.test(c.expression) && !/^o\./.test(c.expression)),
    ).toBe(true);
    expect(() => assertParseInvariants(resolved, 'resolved SAMPLE')).not.toThrow();
  });

  it('enabled=false のとき元のクエリを返す', () => {
    const result = parseMySqlQuery('SELECT u.id FROM users u');
    expect(result.success).toBe(true);
    if (!result.success) return;

    const resolved = applyAliasResolution(result.query, false);
    expect(resolved.tables[0]?.displayName).toBe('u');
    expect(resolved).toBe(result.query);
  });

  it('WHERE 内サブクエリにも再帰的に適用する', () => {
    const result = parseMySqlQuery(
      'SELECT id FROM users u WHERE u.id IN (SELECT o.user_id FROM orders o WHERE o.total > 0)',
    );
    expect(result.success).toBe(true);
    if (!result.success) return;

    const resolved = applyAliasResolution(result.query, true);
    const nested = resolved.where?.nestedQuery;
    expect(nested?.tables[0]?.displayName).toBe('orders');
    expect(nested?.where?.label).toContain('orders.');
  });

  it('派生テーブル内クエリにも再帰的に適用する', () => {
    const result = parseMySqlQuery(
      'SELECT t.id FROM (SELECT u.id FROM users u WHERE u.status = 1) t',
    );
    expect(result.success).toBe(true);
    if (!result.success) return;

    const resolved = applyAliasResolution(result.query, true);
    const derived = resolved.tables.find((t) => t.isDerived);
    expect(derived?.derivedQuery?.where?.label).toContain('users.');
    expect(derived?.displayName).toContain('派生');
  });

  it('UNION 各ブランチにも再帰的に適用する', () => {
    const result = parseMySqlQuery(UNION_SAMPLE_SQL);
    expect(result.success).toBe(true);
    if (!result.success) return;

    const resolved = applyAliasResolution(result.query, true);
    const branch2 = resolved.unionBranches?.[2]?.query;
    expect(branch2?.tables[0]?.displayName).toBe('guest_users');
    const branch2Labels = branch2?.where
      ? [branch2.where.label, ...(branch2.where.children ?? []).map((c) => c.label)]
      : [];
    expect(branch2Labels.some((l) => l.includes('guest_users.'))).toBe(true);

    const nested = collectAllNestedQueries(resolved);
    const ordersSub = nested.find(
      (q) =>
        q.tables.some((t) => t.table === 'orders') &&
        q.where?.label.includes('user_id'),
    );
    expect(ordersSub?.where?.label).toContain('orders.');
  });

  it('UPDATE の SET 句テーブルエイリアスを解決する', () => {
    const result = parseMySqlQuery(
      "UPDATE users u INNER JOIN orders o ON o.user_id = u.id SET u.status = 'x', o.closed = 1",
    );
    expect(result.success).toBe(true);
    if (!result.success) return;

    const resolved = applyAliasResolution(result.query, true);
    expect(resolved.setClauses?.every((s) => !s.table || !['u', 'o'].includes(s.table))).toBe(true);
    expect(resolved.setClauses?.some((s) => s.table === 'users')).toBe(true);
    expect(resolved.setClauses?.some((s) => s.table === 'orders')).toBe(true);
  });

  it('DELETE の deleteTargets エイリアスを解決する', () => {
    const result = parseMySqlQuery(
      'DELETE u, o FROM users u INNER JOIN orders o ON o.user_id = u.id WHERE u.status = 0',
    );
    expect(result.success).toBe(true);
    if (!result.success) return;

    const resolved = applyAliasResolution(result.query, true);
    expect(resolved.deleteTargets?.map((d) => d.name).sort().join(',')).toBe('orders,users');
  });
});

describe('引用符の要る名前と日本語の別名の置き換え', () => {
  const resolvedColumns = (sql: string) => {
    const parsed = parseMySqlQuery(sql);
    if (!parsed.success) throw new Error(parsed.error.message);
    return applyAliasResolution(parsed.query, true).columns.map((c) => c.expression);
  };

  it('引用符で囲んで表示する別名も、実テーブル名に置き換える', () => {
    expect(resolvedColumns('SELECT `E E`.id FROM emp `E E`')).toEqual(['emp.id']);
  });

  it('日本語の別名も置き換え、置き換え先の名前に空白があれば引用符で囲む', () => {
    expect(resolvedColumns('SELECT 売.id FROM sales 売')).toEqual(['sales.id']);
    expect(resolvedColumns('SELECT t.id FROM `My Tab` t')).toEqual(['`My Tab`.id']);
  });

  it('引用符で囲んだ名前の中の「別名.」（`x d.y` の d.）と、データベース名付きの参照の表の名前は置き換えない', () => {
    expect(resolvedColumns('SELECT `x d.y`.a, d.b FROM `x d.y` JOIN p d ON d.a = `x d.y`.a')).toEqual(['`x d.y`.a', 'p.b']);
    expect(resolveAliasesInText('s.d.x = d.y', new Map([['d', 'orders']]))).toBe('s.d.x = orders.y');
  });

  it('名前の途中の別名（売上b. の b）は置き換えない', () => {
    expect(resolveAliasesInText('売上b.x = b.y', new Map([['b', 'orders']]))).toBe('売上b.x = orders.y');
  });

  it('システム変数（@@session.x）と、データベース名付きの関数（s.f(1)）の名前は、別名と同じでも置き換えない', () => {
    expect(resolvedColumns('SELECT @@session.sql_mode, session.id FROM users session')).toEqual(['@@session.sql_mode', 'users.id']);
    expect(resolvedColumns('SELECT s.f(s.id) FROM users s')).toEqual(['s.F(users.id)']);
  });

  it('置き換えたあとの式も表の参照の位置を持ち、データベース名付きの表は表の名前の部分を参照にする', () => {
    const result = parseMySqlQuery('SELECT m.id FROM mydb.users m');
    if (!result.success) throw new Error(result.error.message);
    const column = applyAliasResolution(result.query, true).columns[0]!;
    expect(column.expression).toBe('mydb.users.id');
    expect(column.exprs?.expression?.refs).toEqual([{ name: 'users', start: 5, end: 10, schema: 'mydb' }]);
  });
});

describe('applyAliasResolution — 外側の問い合わせの別名', () => {
  it('相関サブクエリの中の外側の別名も実テーブル名にし、内側の同じ別名は内側の表を指す', () => {
    const parsed = parseMySqlQuery(
      'SELECT d.name FROM dept d WHERE d.id IN (SELECT e.dept_id FROM emp e WHERE e.mgr = d.mgr) AND EXISTS (SELECT 1 FROM loc d WHERE d.id = 1)',
    );
    if (!parsed.success) throw new Error(parsed.error.message);
    const resolved = applyAliasResolution(parsed.query, true, { keepSelfJoinAliases: true });
    const [inSub, existsSub] = (resolved.where?.children ?? []).map((c) => c.nestedQuery);
    expect(inSub?.where?.label).toBe('emp.mgr = dept.mgr');
    expect(existsSub?.where?.label).toBe('loc.id = 1');
  });
});
