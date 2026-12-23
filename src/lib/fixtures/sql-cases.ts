import type { ConditionNode, ParsedQuery } from '../types';

export type SqlTestCategory =
  | 'basic'
  | 'complex'
  | 'dirty'
  | 'edge'
  | 'update'
  | 'delete'
  | 'union'
  | 'subquery'
  | 'regression'
  | 'error';

export interface SqlTestCase {
  name: string;
  category: SqlTestCategory;
  sql: string;
  expectSuccess: boolean;
  /** 成功時の追加検証 */
  assert?: (query: ParsedQuery) => void;
  /** 失敗時にエラーメッセージに含まれる文字列 */
  errorContains?: string;
}

export function assertSuccess(result: { success: boolean }): asserts result is { success: true; query: ParsedQuery } {
  if (!result.success) {
    throw new Error(`Expected success but got: ${JSON.stringify(result)}`);
  }
}

export function collectConditionTypes(root: ConditionNode | undefined): ConditionNode['type'][] {
  if (!root) return [];
  const types = [root.type];
  for (const child of root.children ?? []) {
    types.push(...collectConditionTypes(child));
  }
  return types;
}

export function tableNames(query: ParsedQuery): string[] {
  return query.tables.map((t) => t.table);
}

export function joinTypes(query: ParsedQuery): string[] {
  return query.joins.map((j) => j.type);
}

export function hasOrNode(node: ConditionNode | undefined): boolean {
  if (!node) return false;
  if (node.type === 'or') return true;
  return (node.children ?? []).some(hasOrNode);
}

export function findCondition(
  root: ConditionNode | undefined,
  predicate: (n: ConditionNode) => boolean,
): ConditionNode | undefined {
  if (!root) return undefined;
  if (predicate(root)) return root;
  for (const child of root.children ?? []) {
    const found = findCondition(child, predicate);
    if (found) return found;
  }
  return undefined;
}

export function countConditionsOfType(
  root: ConditionNode | undefined,
  type: ConditionNode['type'],
): number {
  if (!root) return 0;
  let count = root.type === type ? 1 : 0;
  for (const child of root.children ?? []) {
    count += countConditionsOfType(child, type);
  }
  return count;
}

function exLabelIncludesNot(node: ConditionNode): boolean {
  return node.label.toUpperCase().includes('NOT EXISTS');
}

export const SQL_TEST_CASES: SqlTestCase[] = [
  // --- basic ---
  {
    name: '単一テーブル・単純WHERE',
    category: 'basic',
    sql: "SELECT id, name FROM users WHERE status = 'active'",
    expectSuccess: true,
    assert: (q) => {
      if (tableNames(q).join() !== 'users') throw new Error('table mismatch');
      if (q.joins.length !== 0) throw new Error('no joins expected');
      if (q.where?.type !== 'comparison') throw new Error('where type');
    },
  },
  {
    name: 'SELECT * のみ',
    category: 'basic',
    sql: 'SELECT * FROM products',
    expectSuccess: true,
    assert: (q) => {
      if (q.columns[0]?.expression !== '*') throw new Error('expected *');
    },
  },

  // --- complex ---
  {
    name: 'サンプルクエリ（多段JOIN + 複合WHERE + HAVING）',
    category: 'complex',
    sql: `SELECT
  u.id, u.name, u.email,
  o.order_no, o.total_amount,
  p.product_name, c.category_name
FROM users u
INNER JOIN orders o ON o.user_id = u.id
LEFT JOIN order_items oi ON oi.order_id = o.id
INNER JOIN products p ON p.id = oi.product_id
LEFT JOIN categories c ON c.id = p.category_id
WHERE u.status = 'active'
  AND o.created_at >= '2024-01-01'
  AND (o.total_amount > 1000 OR u.email LIKE '%@example.com')
  AND p.category_id IN (1, 2, 3)
  AND oi.quantity BETWEEN 1 AND 10
GROUP BY u.id, u.name, u.email, o.order_no, o.total_amount, p.product_name, c.category_name
HAVING SUM(oi.quantity) > 5
ORDER BY o.created_at DESC, o.total_amount DESC
LIMIT 100`,
    expectSuccess: true,
    assert: (q) => {
      if (q.tables.length !== 5) throw new Error(`expected 5 tables, got ${q.tables.length}`);
      if (q.joins.length !== 4) throw new Error(`expected 4 joins, got ${q.joins.length}`);
      const wTypes = collectConditionTypes(q.where);
      if (!wTypes.includes('and')) throw new Error('missing and');
      if (!wTypes.includes('or')) throw new Error('missing or');
      if (!wTypes.includes('like')) throw new Error('missing like');
      if (!wTypes.includes('in')) throw new Error('missing in');
      if (!wTypes.includes('between')) throw new Error('missing between');
      if (!q.having) throw new Error('missing having');
      if (q.groupBy.length !== 7) throw new Error(`groupBy count ${q.groupBy.length}`);
      if (q.orderBy.length !== 2) throw new Error('orderBy count');
      if (q.limit !== '100') throw new Error(`limit ${q.limit}`);
    },
  },
  {
    name: 'RIGHT JOIN + LEFT JOIN + CROSS JOIN 混在',
    category: 'complex',
    sql: `SELECT a.id, b.name, c.val
FROM schema_a.table_a a
RIGHT JOIN table_b b ON b.a_id = a.id
LEFT JOIN table_c c ON c.b_id = b.id
CROSS JOIN table_d d
WHERE a.deleted_at IS NULL AND b.score > 0`,
    expectSuccess: true,
    assert: (q) => {
      const types = joinTypes(q);
      if (!types.includes('RIGHT JOIN')) throw new Error('missing RIGHT JOIN');
      if (!types.includes('LEFT JOIN')) throw new Error('missing LEFT JOIN');
      if (!types.includes('CROSS JOIN')) throw new Error('missing CROSS JOIN');
      if (q.tables[0]?.schema !== 'schema_a') throw new Error('schema');
      const wTypes = collectConditionTypes(q.where);
      if (!wTypes.includes('is_null')) throw new Error('missing IS NULL');
    },
  },
  ...(
    [
      ['WHERE の集約関数', 'SELECT u.id FROM users u WHERE COUNT(*) > 1', '集約関数は WHERE に書けません'],
      ['WHERE のウィンドウ関数', 'SELECT u.id FROM users u WHERE ROW_NUMBER() OVER (ORDER BY u.id) = 1', 'ウィンドウ関数（OVER (…)）は WHERE に書けません'],
      ['NATURAL JOIN と USING', 'SELECT * FROM users u NATURAL JOIN orders o USING (user_id)', 'NATURAL JOIN には、ON も USING も書けません'],
      ['別名の無い派生テーブル', 'SELECT * FROM (SELECT id FROM users) WHERE id = 1', '派生テーブル）には別名が要ります'],
      ['ON から後ろの表を参照する', 'SELECT u.id FROM users u JOIN orders o ON o.id = i.order_id JOIN items i ON i.user_id = u.id', '「i.order_id」は、この JOIN より後ろの表を参照しています'],
      ['ON からカンマの後ろの表を参照する', 'SELECT u.id FROM users u LEFT JOIN orders o ON o.user_id = u.id AND o.item_id = i.id, items i', '「i.id」は、この JOIN より後ろの表を参照しています'],
      ['Oracle の FETCH FIRST', 'SELECT id FROM users ORDER BY id FETCH FIRST 5 ROWS ONLY', '「FETCH」は MySQL にありません'],
      ['Oracle の OFFSET … ROWS', 'SELECT id FROM users ORDER BY id OFFSET 5 ROWS', '「OFFSET … ROWS」は MySQL にありません'],
      ['Oracle の MINUS', 'SELECT id FROM users MINUS SELECT user_id FROM orders', '「MINUS」は MySQL にありません'],
      ['Oracle の (+)', 'SELECT u.id FROM users u, orders o WHERE u.id = o.user_id(+)', '「(+)」は Oracle の外部結合の書き方'],
      ['Oracle の CONNECT BY', 'SELECT e.id FROM emp e START WITH e.mgr IS NULL CONNECT BY PRIOR e.id = e.mgr', 'MySQL にありません。WITH RECURSIVE'],
    ] as const
  ).map(([what, sql, errorContains]) => ({
    name: `MySQL では書けない形（${what}）はエラーにする`,
    category: 'error' as const,
    sql,
    expectSuccess: false,
    errorContains,
  })),
  {
    name: 'WHERE のサブクエリの中の集約関数と、HAVING の集約関数は読む',
    category: 'subquery',
    sql: 'SELECT u.id FROM users u WHERE u.score > (SELECT MAX(x.score) FROM users x) GROUP BY u.id HAVING COUNT(*) > 1',
    expectSuccess: true,
  },
  {
    // MySQL 8.4 Reference Manual「JOIN Clause」の joined_table の構文に FULL [OUTER] JOIN は無い
    name: 'MySQL には無い FULL JOIN はエラーにする',
    category: 'error',
    sql: 'SELECT a.id FROM table_a a FULL OUTER JOIN table_b b ON b.a_id = a.id',
    expectSuccess: false,
    errorContains: 'FULL JOIN は、MySQL では書けません',
  },
  ...(
    [
      ['LIMIT の値が負', 'SELECT a.id FROM t a LIMIT -1', '符号の無い整数'],
      ['LIMIT の値が小数', 'SELECT a.id FROM t a LIMIT 1.5', '符号の無い整数'],
      ['LIMIT の OFFSET が負', 'SELECT a.id FROM t a LIMIT 1 OFFSET -2', '符号の無い整数'],
      ['LIMIT のカンマの後ろが負', 'SELECT a.id FROM t a LIMIT 1, -1', '符号の無い整数'],
      ['UPDATE の LIMIT が負', 'UPDATE t SET a = 1 LIMIT -1', '符号の無い整数'],
      ['DELETE の LIMIT が小数', 'DELETE FROM t LIMIT 1.5', '符号の無い整数'],
      ['LIMIT を 2 回', 'SELECT a.id FROM t a LIMIT 1 LIMIT 2', '1 回しか書けません'],
      ['PostgreSQL のキャスト（::）', 'SELECT a.id FROM t a WHERE a.x::int = 1', 'PostgreSQL のキャスト'],
      ['IN の左に式が無い', 'SELECT a.id FROM t a WHERE IN (1, 2)', 'IN の左に'],
      ['予約語（FROM）を関数名にした呼び出し', 'SELECT a.id FROM t a WHERE a.x = 1 AND FROM (a.y = 2)', '関数の名前にできません'],
      ['予約語（BETWEEN）を関数名にした呼び出し', 'SELECT a.id FROM t a GROUP BY a.id HAVING BETWEEN (a.id) > 1', '関数の名前にできません'],
      ['ON の比較の相手が *', 'SELECT a.id FROM t a JOIN b ON a.id = *', '式の中に「*」は書けません'],
      ['HAVING の比較の相手が (*)', 'SELECT a.id FROM t a GROUP BY a.id HAVING (*) > 1', '式の中に「*」は書けません'],
      ['AND の後ろの IN の左に式が無い', 'SELECT a.id FROM t a WHERE a.x = 1 AND NOT IN (1, 2)', 'IN の左に'],
      ['削除するテーブルの間にカンマが無い', 'DELETE u o FROM users u JOIN orders o ON o.user_id = u.id', 'カンマで区切って'],
      ['削除するテーブルを FROM の前に書く DELETE の LIMIT', 'DELETE t FROM t WHERE t.id = 1 LIMIT 5', 'ORDER BY と LIMIT を書けません'],
      ['削除するテーブルを FROM の前に書く DELETE の ORDER BY', 'DELETE x FROM t x WHERE x.id = 1 ORDER BY x.id', 'ORDER BY と LIMIT を書けません'],
      ['DELETE … USING の LIMIT', 'DELETE FROM t USING t WHERE t.id = 1 LIMIT 5', 'ORDER BY と LIMIT を書けません'],
    ] as const
  ).map(([what, sql, errorContains]) => ({
    name: `MySQL では構文エラーになる形（${what}）はエラーにする`,
    category: 'error' as const,
    sql,
    expectSuccess: false,
    errorContains,
  })),
  {
    name: '深くネストした WHERE（AND/OR/NOT）',
    category: 'complex',
    sql: `SELECT id FROM t WHERE
      a = 1
      AND (b = 2 OR c = 3)
      AND NOT (d = 4 OR (e = 5 AND f = 6))
      AND g IN (10, 20, 30)
      AND h NOT IN (1, 2)
      AND i BETWEEN 1 AND 99
      AND j NOT BETWEEN 0 AND 5`,
    expectSuccess: true,
    assert: (q) => {
      const types = collectConditionTypes(q.where);
      if (!types.includes('not')) throw new Error('missing not');
      if (types.filter((t) => t === 'in').length < 2) throw new Error('expected 2 in nodes');
      if (types.filter((t) => t === 'between').length < 2) throw new Error('expected 2 between nodes');
    },
  },
  {
    name: '集約関数・CASE・DISTINCT',
    category: 'complex',
    sql: `SELECT DISTINCT
  u.dept,
  COUNT(*) AS cnt,
  SUM(o.amount) AS total,
  CASE WHEN u.vip = 1 THEN 'VIP' ELSE 'NORMAL' END AS tier
FROM users u
LEFT JOIN orders o ON o.user_id = u.id
WHERE o.status IS NOT NULL
GROUP BY u.dept, tier
HAVING COUNT(*) >= 10
ORDER BY total DESC
LIMIT 50 OFFSET 10`,
    expectSuccess: true,
    assert: (q) => {
      if (!q.distinct) throw new Error('distinct expected');
      if (q.limit !== '50') throw new Error(`limit ${q.limit}`);
      if (q.offset !== '10') throw new Error(`offset ${q.offset}`);
      if (!q.having) throw new Error('having expected');
      if (q.columns.some((c) => c.alias === 'cnt')) {
        /* ok */
      } else {
        throw new Error('alias cnt');
      }
    },
  },
  {
    name: 'バッククォート識別子',
    category: 'complex',
    sql: 'SELECT `u`.`id`, `o`.`total` AS `sum_total` FROM `my_db`.`users` AS `u` JOIN `orders` `o` ON `o`.`user_id` = `u`.`id`',
    expectSuccess: true,
    assert: (q) => {
      if (q.tables.length !== 2) throw new Error('2 tables');
      if (q.joins.length !== 1) throw new Error('1 join');
    },
  },
  {
    name: '複数JOIN条件（AND結合）',
    category: 'complex',
    sql: 'SELECT * FROM a JOIN b ON a.id = b.a_id AND a.org = b.org AND a.ver = b.ver WHERE a.flag = 1',
    expectSuccess: true,
    assert: (q) => {
      if (!q.joins[0]?.condition.includes('AND')) throw new Error('compound ON expected');
    },
  },

  // --- dirty ---
  {
    name: '汚いSQL: 過剰空白・改行・タブ混在',
    category: 'dirty',
    sql: `
      SELECT    u.id   ,   u.name


      FROM     users    u


      INNER   JOIN   orders   o   ON   o.user_id   =   u.id


      WHERE    u.status   =   'active'     AND    o.total   >   100
    `,
    expectSuccess: true,
    assert: (q) => {
      if (q.tables.length !== 2) throw new Error('tables');
      if (q.where?.type !== 'and') throw new Error('and root');
    },
  },
  {
    name: '汚いSQL: キーワード大小混在',
    category: 'dirty',
    sql: "SeLeCt u.Id FrOm UsErS u LeFt JoIn OrDeRs o On o.user_id = u.id WhErE u.NaMe LiKe '%test%'",
    expectSuccess: true,
    assert: (q) => {
      if (joinTypes(q)[0] !== 'LEFT JOIN') throw new Error('LEFT JOIN');
      if (collectConditionTypes(q.where).includes('like')) {
        /* ok */
      } else {
        throw new Error('like');
      }
    },
  },
  {
    name: '汚いSQL: セミコロンなし・末尾ゴミ空白',
    category: 'dirty',
    sql: '  SELECT 1 FROM dual WHERE 1=1   ',
    expectSuccess: true,
    assert: (q) => {
      if (q.limit !== undefined) throw new Error('no limit');
    },
  },
  {
    name: '汚いSQL: カンマ区切りFROM（旧式）',
    category: 'dirty',
    sql: "SELECT a.id, b.name FROM table_a a, table_b b WHERE a.id = b.a_id AND b.status = 'x'",
    expectSuccess: true,
    assert: (q) => {
      if (q.tables.length !== 2) throw new Error('2 tables from comma join');
    },
  },
  {
    name: '汚いSQL: 括弧だらけのWHERE',
    category: 'dirty',
    sql: 'SELECT id FROM t WHERE (((((status = 1))))) AND ((((type = 2))))',
    expectSuccess: true,
    assert: (q) => {
      if (q.where?.type !== 'and') throw new Error('and');
    },
  },
  {
    name: '汚いSQL: 文字列中にクォートエスケープ',
    category: 'dirty',
    sql: "SELECT id FROM users WHERE name = 'O''Brien' AND note LIKE '%it\\'s%'",
    expectSuccess: true,
    assert: (q) => {
      if (!q.where) throw new Error('where');
    },
  },
  {
    name: '汚いSQL: 1行に詰め込み',
    category: 'dirty',
    sql: "SELECT u.id,o.total FROM users u INNER JOIN orders o ON o.uid=u.id WHERE u.s=1 AND o.t>0 GROUP BY u.id ORDER BY o.total LIMIT 10",
    expectSuccess: true,
    assert: (q) => {
      if (q.limit !== '10') throw new Error('limit');
      if (q.groupBy.length !== 1) throw new Error('groupBy');
    },
  },
  {
    name: '汚いSQL: JOINキーワード省略（JOINのみ）',
    category: 'dirty',
    sql: 'SELECT * FROM a JOIN b ON a.id = b.a_id',
    expectSuccess: true,
    assert: (q) => {
      const t = joinTypes(q)[0];
      if (t !== 'JOIN' && t !== 'INNER JOIN') throw new Error(`JOIN type: ${t}`);
    },
  },
  {
    name: '汚いSQL: SQLコメント混在',
    category: 'dirty',
    sql: `-- header comment
SELECT id, name /* inline */ FROM users
-- trailing table comment
WHERE status = 1`,
    expectSuccess: true,
    assert: (q) => {
      if (tableNames(q)[0] !== 'users') throw new Error('users');
      if (q.columns.length !== 2) throw new Error('2 columns');
    },
  },
  {
    name: '汚いSQL: 3テーブルカンマJOIN',
    category: 'dirty',
    sql: "SELECT a.x FROM t_a a, t_b b, t_c c WHERE a.id=b.aid AND b.id=c.bid AND c.flag='y'",
    expectSuccess: true,
    assert: (q) => {
      if (q.tables.length !== 3) throw new Error('3 tables');
    },
  },
  {
    name: '汚いSQL: 比較演算子だらけ',
    category: 'dirty',
    sql: 'SELECT id FROM t WHERE a <> 0 AND b != 1 AND c >= 2 AND d <= 3 AND e > 4 AND f < 5',
    expectSuccess: true,
    assert: (q) => {
      const types = collectConditionTypes(q.where);
      if (types.filter((t) => t === 'comparison').length < 6) {
        throw new Error('comparisons');
      }
    },
  },

  // --- edge (continued) ---
  {
    name: 'WHEREなし・JOINなし',
    category: 'edge',
    sql: 'SELECT id, name FROM items',
    expectSuccess: true,
    assert: (q) => {
      if (q.where !== undefined) throw new Error('no where');
      if (q.joins.length !== 0) throw new Error('no joins');
    },
  },
  {
    name: 'LIMIT 0',
    category: 'edge',
    sql: 'SELECT id FROM t LIMIT 0',
    expectSuccess: true,
    assert: (q) => {
      if (q.limit !== '0') throw new Error(`limit ${q.limit}`);
    },
  },
  {
    name: 'ORDER BY 複数列・ASC/DESC混在',
    category: 'edge',
    sql: 'SELECT a, b, c FROM t ORDER BY a ASC, b DESC, c',
    expectSuccess: true,
    assert: (q) => {
      if (q.orderBy.length !== 3) throw new Error('orderBy');
      if (!q.orderBy[1]?.text.includes('DESC')) throw new Error('DESC');
    },
  },
  {
    name: 'サブクエリを含むWHERE（EXISTS）',
    category: 'edge',
    sql: 'SELECT id FROM users u WHERE EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id)',
    expectSuccess: true,
    assert: (q) => {
      const types = collectConditionTypes(q.where);
      if (!types.includes('exists')) throw new Error('exists');
    },
  },
  {
    name: '末尾セミコロン付きの単文',
    category: 'edge',
    sql: 'SELECT id FROM users WHERE status = 1;',
    expectSuccess: true,
    assert: (q) => {
      if (tableNames(q)[0] !== 'users') throw new Error('users expected');
    },
  },
  {
    name: '削除するテーブルを書かない JOIN 付きの DELETE はエラーにする',
    category: 'error',
    sql: 'DELETE FROM users u LEFT JOIN orders o ON o.user_id = u.id WHERE o.id IS NULL',
    expectSuccess: false,
    errorContains: '削除するテーブルを指定してください',
  },
  {
    name: '削除するテーブルを書かないカンマ区切りの DELETE はエラーにする',
    category: 'error',
    sql: 'DELETE FROM users, orders WHERE orders.user_id = users.id',
    expectSuccess: false,
    errorContains: '削除するテーブルを指定してください',
  },
  {
    name: '複文は 2 文目以降を捨てずにエラーにする',
    category: 'error',
    sql: 'SELECT id FROM users WHERE status = 1; SELECT id FROM orders',
    expectSuccess: false,
    errorContains: '複数の文',
  },
  {
    name: '先頭セミコロン付きの単文（astify の空要素を文数に数えない）',
    category: 'edge',
    sql: ';SELECT id FROM users WHERE status = 1',
    expectSuccess: true,
    assert: (q) => {
      if (tableNames(q)[0] !== 'users') throw new Error('users expected');
    },
  },
  {
    name: 'ORのみのWHEREルート',
    category: 'edge',
    sql: 'SELECT id FROM t WHERE a = 1 OR b = 2 OR c = 3',
    expectSuccess: true,
    assert: (q) => {
      if (!hasOrNode(q.where)) throw new Error('or expected');
    },
  },
  {
    name: '数値・NULLリテラル混在',
    category: 'edge',
    sql: 'SELECT id FROM t WHERE score IS NULL OR score IS NOT NULL OR cnt = 0',
    expectSuccess: true,
    assert: (q) => {
      const types = collectConditionTypes(q.where);
      if (!types.includes('is_null')) throw new Error('is_null');
      if (!types.includes('or')) throw new Error('or');
    },
  },
  {
    name: '列エイリアス付きSELECT',
    category: 'edge',
    sql: 'SELECT id AS user_id, CONCAT(last_name, first_name) AS full_name FROM users',
    expectSuccess: true,
    assert: (q) => {
      if (!q.columns.some((c) => c.alias === 'user_id')) throw new Error('user_id alias');
      if (!q.columns.some((c) => c.alias === 'full_name')) throw new Error('full_name alias');
    },
  },

  // --- update ---
  {
    name: 'UPDATE: 単一テーブル',
    category: 'update',
    sql: "UPDATE users SET status = 'inactive', updated_at = NOW() WHERE id = 1",
    expectSuccess: true,
    assert: (q) => {
      if (q.statementType !== 'UPDATE') throw new Error('UPDATE');
      if (q.setClauses?.length !== 2) throw new Error('2 set clauses');
      if (q.joins.length !== 0) throw new Error('no joins');
    },
  },
  {
    name: 'UPDATE: JOIN + 複合WHERE',
    category: 'update',
    sql: `UPDATE users u
INNER JOIN orders o ON o.user_id = u.id
SET u.status = 'inactive', o.closed = 1
WHERE u.last_login_at < '2023-01-01'
  AND o.status IN ('pending', 'hold')
  AND o.total > 0`,
    expectSuccess: true,
    assert: (q) => {
      if (q.statementType !== 'UPDATE') throw new Error('UPDATE');
      if (q.tables.length !== 2) throw new Error('2 tables');
      if (q.joins.length !== 1) throw new Error('1 join');
      if (!q.setClauses?.some((s) => s.table === 'u')) throw new Error('u set');
      if (!q.setClauses?.some((s) => s.table === 'o')) throw new Error('o set');
      if (collectConditionTypes(q.where).includes('in')) {
        /* ok */
      } else {
        throw new Error('in');
      }
    },
  },
  {
    name: 'UPDATE: 1 テーブルの ORDER BY と LIMIT',
    category: 'update',
    sql: "UPDATE users u SET u.status = 'inactive' WHERE u.last_login_at < '2023-01-01' ORDER BY u.id DESC LIMIT 100",
    expectSuccess: true,
    assert: (q) => {
      if (q.limit !== '100') throw new Error(`limit ${q.limit}`);
      if (q.orderBy[0]?.text !== 'u.id DESC') throw new Error(`order ${q.orderBy[0]?.text}`);
    },
  },
  // MySQL は /*! … */ の中身を SQL として実行する（MySQL 8.4 リファレンス 11.7）。読み飛ばすと中の条件が無い文として説明してしまう
  {
    name: '実行されるコメントの中の WHERE はエラーにする',
    category: 'error',
    sql: 'SELECT u.id FROM users u /*! WHERE u.a = 1 */',
    expectSuccess: false,
  },
  {
    name: 'バージョンを付けた実行されるコメントはエラーにする',
    category: 'error',
    sql: 'SELECT u.id FROM users u WHERE u.a = 1 /*!80000 AND u.b = 2 */',
    expectSuccess: false,
  },
  {
    name: '文字列やほかのコメントの中の /*! は実行されるコメントとして扱わない',
    category: 'regression',
    sql: "SELECT u.id FROM users u WHERE u.note = '/*! x */' /* /*! */ -- /*! y\n  AND u.a = 1 /*+ NO_INDEX(u) */",
    expectSuccess: true,
    assert: (q) => {
      if (q.where?.type !== 'and') throw new Error(`where ${q.where?.type}`);
    },
  },
  // 複数のテーブルを使う UPDATE と DELETE には ORDER BY と LIMIT を書けない（MySQL 8.4 リファレンス 15.2.17、15.2.2）
  {
    name: '複数のテーブルを使う UPDATE の ORDER BY と LIMIT はエラーにする',
    category: 'error',
    sql: "UPDATE users u JOIN orders o ON o.user_id = u.id SET u.status = 'x' ORDER BY u.id LIMIT 100",
    expectSuccess: false,
  },
  {
    name: '複数のテーブルを使う UPDATE の LIMIT はエラーにする（カンマ区切り）',
    category: 'error',
    sql: "UPDATE users u, orders o SET u.status = 'x' WHERE o.user_id = u.id LIMIT 1",
    expectSuccess: false,
  },
  {
    name: '複数のテーブルを使う DELETE の ORDER BY と LIMIT はエラーにする',
    category: 'error',
    sql: 'DELETE u FROM users u JOIN orders o ON o.user_id = u.id ORDER BY o.created_at LIMIT 10',
    expectSuccess: false,
  },
  {
    name: 'UPDATE: スキーマ付きテーブル',
    category: 'update',
    sql: "UPDATE mydb.users SET name = 'x' WHERE status = 1",
    expectSuccess: true,
    assert: (q) => {
      if (q.tables[0]?.schema !== 'mydb') throw new Error('schema');
    },
  },

  // --- delete ---
  {
    name: 'DELETE: 単一テーブル',
    category: 'delete',
    sql: 'DELETE FROM users WHERE id = 1',
    expectSuccess: true,
    assert: (q) => {
      if (q.statementType !== 'DELETE') throw new Error('DELETE');
      if (q.joins.length !== 0) throw new Error('no joins');
      if (q.deleteTargets?.length !== 1) throw new Error('1 target');
    },
  },
  {
    name: 'DELETE: JOIN + 複合WHERE',
    category: 'delete',
    sql: `DELETE u FROM users u
INNER JOIN orders o ON o.user_id = u.id
WHERE u.status = 'deleted' AND o.total = 0`,
    expectSuccess: true,
    assert: (q) => {
      if (q.tables.length !== 2) throw new Error('2 tables');
      if (q.joins.length !== 1) throw new Error('1 join');
      if (q.deleteTargets?.[0]?.name !== 'u') throw new Error('target u');
    },
  },
  {
    name: 'DELETE: 複数テーブル削除',
    category: 'delete',
    sql: `DELETE u, o FROM users u
INNER JOIN orders o ON o.user_id = u.id
WHERE u.status = 0`,
    expectSuccess: true,
    assert: (q) => {
      if (q.deleteTargets?.length !== 2) throw new Error('2 targets');
    },
  },
  {
    name: 'DELETE: LIMIT + IN',
    category: 'delete',
    sql: 'DELETE FROM mydb.users WHERE status IN (1, 2) LIMIT 10',
    expectSuccess: true,
    assert: (q) => {
      if (q.limit !== '10') throw new Error('limit');
      if (collectConditionTypes(q.where).includes('in')) {
        /* ok */
      } else {
        throw new Error('in');
      }
    },
  },

  // --- union ---
  {
    name: 'UNION ALL: 2ブランチ',
    category: 'union',
    sql: `SELECT id FROM users WHERE status = 'active'
UNION ALL
SELECT id FROM archived_users WHERE archived_at IS NOT NULL`,
    expectSuccess: true,
    assert: (q) => {
      if (!q.unionBranches || q.unionBranches.length !== 2) {
        throw new Error(`expected 2 union branches, got ${q.unionBranches?.length}`);
      }
      if (q.unionBranches[1]?.operator !== 'UNION ALL') throw new Error('UNION ALL operator');
      if (tableNames(q.unionBranches[0]?.query ?? q).join() !== 'users') throw new Error('branch0 table');
      if (q.unionBranches[1]?.query.tables[0]?.table !== 'archived_users') throw new Error('branch1 table');
    },
  },
  {
    name: 'UNION: 重複排除',
    category: 'union',
    sql: `SELECT email FROM users
UNION
SELECT email FROM guest_users`,
    expectSuccess: true,
    assert: (q) => {
      if (q.unionBranches?.length !== 2) throw new Error('2 branches');
      if (q.unionBranches[1]?.operator !== 'UNION') throw new Error('UNION operator');
    },
  },
  {
    name: 'UNION: 3ブランチ（ALL + UNION 混在）',
    category: 'union',
    sql: `SELECT id FROM a WHERE x = 1
UNION ALL
SELECT id FROM b WHERE y = 2
UNION
SELECT id FROM c WHERE z = 3`,
    expectSuccess: true,
    assert: (q) => {
      if (q.unionBranches?.length !== 3) throw new Error('3 branches');
      if (q.unionBranches[1]?.operator !== 'UNION ALL') throw new Error('branch1 UNION ALL');
      if (q.unionBranches[2]?.operator !== 'UNION') throw new Error('branch2 UNION');
      const tables = q.unionBranches.map((b) => b.query.tables[0]?.table);
      if (tables.join(',') !== 'a,b,c') throw new Error(`tables ${tables.join(',')}`);
    },
  },
  {
    name: 'UNION: 片方にJOINあり',
    category: 'union',
    sql: `SELECT u.id FROM users u
UNION ALL
SELECT o.id FROM orders o INNER JOIN users u2 ON u2.id = o.user_id`,
    expectSuccess: true,
    assert: (q) => {
      if (q.unionBranches?.length !== 2) throw new Error('2 branches');
      if (q.unionBranches[1]?.query.joins.length !== 1) throw new Error('branch1 join');
      if (q.unionBranches[1]?.query.tables.length !== 2) throw new Error('branch1 2 tables');
    },
  },
  {
    name: 'UNION: 各ブランチに異なるWHERE',
    category: 'union',
    sql: `SELECT id FROM t WHERE a = 1 AND b = 2
UNION ALL
SELECT id FROM t WHERE c = 3 OR d = 4`,
    expectSuccess: true,
    assert: (q) => {
      const w0 = q.unionBranches?.[0]?.query.where;
      const w1 = q.unionBranches?.[1]?.query.where;
      if (w0?.type !== 'and') throw new Error('branch0 and');
      if (!hasOrNode(w1)) throw new Error('branch1 or');
    },
  },

  // --- subquery ---
  {
    name: 'サブクエリ: IN (SELECT ...)',
    category: 'subquery',
    sql: 'SELECT id FROM users u WHERE u.id IN (SELECT user_id FROM orders WHERE total > 100)',
    expectSuccess: true,
    assert: (q) => {
      const inNode = findCondition(q.where, (n) => n.type === 'in' && Boolean(n.nestedQuery));
      if (!inNode?.nestedQuery) throw new Error('IN nestedQuery');
      if (inNode.nestedQuery.tables[0]?.table !== 'orders') throw new Error('orders in sub');
      if (inNode.left !== 'u.id') throw new Error(`left ${inNode.left}`);
    },
  },
  {
    name: 'サブクエリ: NOT IN (SELECT ...)',
    category: 'subquery',
    sql: 'SELECT id FROM users WHERE id NOT IN (SELECT user_id FROM banned_users)',
    expectSuccess: true,
    assert: (q) => {
      const inNode = findCondition(q.where, (n) => n.type === 'in' && n.operator === 'NOT IN');
      if (!inNode?.nestedQuery) throw new Error('NOT IN nestedQuery');
      if (inNode.nestedQuery.tables[0]?.table !== 'banned_users') throw new Error('banned_users');
    },
  },
  {
    name: 'サブクエリ: EXISTS',
    category: 'subquery',
    sql: 'SELECT id FROM users u WHERE EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id)',
    expectSuccess: true,
    assert: (q) => {
      const ex = findCondition(q.where, (n) => n.type === 'exists');
      if (!ex?.nestedQuery) throw new Error('EXISTS nestedQuery');
      if (ex.label.includes('NOT')) throw new Error('should not be NOT EXISTS');
      if (ex.nestedQuery.tables[0]?.table !== 'orders') throw new Error('orders');
    },
  },
  {
    name: 'サブクエリ: NOT EXISTS',
    category: 'subquery',
    sql: 'SELECT id FROM users u WHERE NOT EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id)',
    expectSuccess: true,
    assert: (q) => {
      const ex = findCondition(q.where, (n) => n.type === 'exists' && exLabelIncludesNot(n));
      if (!ex?.nestedQuery) throw new Error('NOT EXISTS nestedQuery');
      if (ex.nestedQuery.tables[0]?.table !== 'orders') throw new Error('orders');
    },
  },
  {
    name: 'サブクエリ: スカラー比較 = (SELECT ...)',
    category: 'subquery',
    sql: 'SELECT id FROM users WHERE score = (SELECT MAX(score) FROM users)',
    expectSuccess: true,
    assert: (q) => {
      const sq = findCondition(q.where, (n) => n.type === 'subquery');
      if (!sq?.nestedQuery) throw new Error('scalar subquery');
      if (sq.operator !== '=') throw new Error('operator =');
      if (sq.left !== 'score') throw new Error(`left ${sq.left}`);
    },
  },
  {
    name: 'サブクエリ: 派生テーブル (SELECT ...) AS t',
    category: 'subquery',
    sql: 'SELECT t.id FROM (SELECT id, name FROM users WHERE status = 1) t',
    expectSuccess: true,
    assert: (q) => {
      const derived = q.tables.find((t) => t.isDerived);
      if (!derived) throw new Error('derived table');
      if (derived.alias !== 't') throw new Error(`alias ${derived.alias}`);
      if (!derived.derivedQuery) throw new Error('derivedQuery');
      if (derived.derivedQuery.tables[0]?.table !== 'users') throw new Error('inner users');
      if (derived.derivedQuery.where?.type === undefined) throw new Error('inner where');
    },
  },
  {
    name: 'サブクエリ: 派生テーブル + JOIN',
    category: 'subquery',
    sql: 'SELECT o.id FROM (SELECT id, uid FROM users) t JOIN orders o ON o.user_id = t.uid',
    expectSuccess: true,
    assert: (q) => {
      const derived = q.tables.find((t) => t.isDerived);
      if (!derived?.derivedQuery) throw new Error('derived');
      if (q.joins.length !== 1) throw new Error('1 join');
      if (q.tables.length !== 2) throw new Error('2 tables');
    },
  },
  {
    name: 'サブクエリ: WHERE内に複数（IN + EXISTS）',
    category: 'subquery',
    sql: `SELECT id FROM users u
WHERE u.id IN (SELECT user_id FROM orders)
  AND EXISTS (SELECT 1 FROM profiles p WHERE p.user_id = u.id)`,
    expectSuccess: true,
    assert: (q) => {
      const inNode = findCondition(q.where, (n) => n.type === 'in' && Boolean(n.nestedQuery));
      const exNode = findCondition(q.where, (n) => n.type === 'exists');
      if (!inNode?.nestedQuery || !exNode?.nestedQuery) throw new Error('both nested');
    },
  },
  {
    name: 'サブクエリ: HAVING 内',
    category: 'subquery',
    sql: 'SELECT dept, COUNT(*) AS cnt FROM employees GROUP BY dept HAVING cnt > (SELECT AVG(cnt) FROM (SELECT COUNT(*) AS cnt FROM employees GROUP BY dept) x)',
    expectSuccess: true,
    assert: (q) => {
      if (!q.having) throw new Error('having');
      const sq = findCondition(q.having, (n) => Boolean(n.nestedQuery));
      if (!sq?.nestedQuery) throw new Error('having subquery');
    },
  },
  {
    name: 'サブクエリ: UPDATE WHERE に IN',
    category: 'subquery',
    sql: "UPDATE users SET status = 'x' WHERE id IN (SELECT user_id FROM orders WHERE total > 0)",
    expectSuccess: true,
    assert: (q) => {
      if (q.statementType !== 'UPDATE') throw new Error('UPDATE');
      const inNode = findCondition(q.where, (n) => n.type === 'in' && Boolean(n.nestedQuery));
      if (!inNode?.nestedQuery) throw new Error('IN subquery in UPDATE');
    },
  },
  {
    name: 'サブクエリ: DELETE WHERE に EXISTS',
    category: 'subquery',
    sql: 'DELETE FROM users WHERE EXISTS (SELECT 1 FROM orders o WHERE o.user_id = users.id AND o.total = 0)',
    expectSuccess: true,
    assert: (q) => {
      if (q.statementType !== 'DELETE') throw new Error('DELETE');
      const ex = findCondition(q.where, (n) => n.type === 'exists');
      if (!ex?.nestedQuery) throw new Error('EXISTS in DELETE');
    },
  },
  {
    name: 'サブクエリ: 派生テーブル内に WHERE + JOIN',
    category: 'subquery',
    sql: `SELECT x.id FROM (
  SELECT u.id FROM users u INNER JOIN orders o ON o.user_id = u.id WHERE o.total > 100
) x`,
    expectSuccess: true,
    assert: (q) => {
      const inner = q.tables.find((t) => t.isDerived)?.derivedQuery;
      if (!inner) throw new Error('inner query');
      if (inner.joins.length !== 1) throw new Error('inner join');
      if (inner.tables.length !== 2) throw new Error('inner 2 tables');
      if (!inner.where) throw new Error('inner where');
    },
  },

  // --- regression（既知バグの再発防止） ---
  {
    name: '回帰: HAVING SUM(単一引数) — map エラー防止',
    category: 'regression',
    sql: 'SELECT dept FROM sales GROUP BY dept HAVING SUM(amount) > 1000',
    expectSuccess: true,
    assert: (q) => {
      if (!q.having?.label.includes('SUM(amount)')) throw new Error(`having label: ${q.having?.label}`);
    },
  },
  {
    name: '回帰: SELECT COUNT(*), AVG(price)',
    category: 'regression',
    sql: 'SELECT COUNT(*), AVG(price) FROM products GROUP BY category_id',
    expectSuccess: true,
    assert: (q) => {
      if (!q.columns.some((c) => c.expression.includes('COUNT'))) throw new Error('COUNT');
      if (!q.columns.some((c) => c.expression.includes('AVG'))) throw new Error('AVG');
    },
  },
  {
    name: '回帰: NOT ( ... ) 関数形式',
    category: 'regression',
    sql: 'SELECT id FROM t WHERE NOT (status = 0 OR type = 9)',
    expectSuccess: true,
    assert: (q) => {
      const notNode = findCondition(q.where, (n) => n.type === 'not');
      if (!notNode) throw new Error('not node');
      if (!notNode.children?.some((c) => c.type === 'or')) throw new Error('NOT wraps OR');
    },
  },
  {
    name: '回帰: NOT EXISTS（unary_expr 形式）',
    category: 'regression',
    sql: 'SELECT id FROM guest_users g WHERE NOT EXISTS (SELECT 1 FROM orders o WHERE o.user_id = g.id)',
    expectSuccess: true,
    assert: (q) => {
      const ex = findCondition(q.where, (n) => n.type === 'exists' && exLabelIncludesNot(n));
      if (!ex?.nestedQuery) throw new Error('NOT EXISTS');
    },
  },
  {
    name: '回帰: HAVING COUNT(*) >= N',
    category: 'regression',
    sql: 'SELECT dept FROM emp GROUP BY dept HAVING COUNT(*) >= 10',
    expectSuccess: true,
    assert: (q) => {
      if (!q.having?.label.includes('COUNT(*)')) throw new Error('COUNT in having');
    },
  },
  {
    name: '回帰: 複合 WHERE + SUM HAVING（サンプル相当）',
    category: 'regression',
    sql: `SELECT u.id FROM users u
LEFT JOIN order_items oi ON oi.user_id = u.id
WHERE u.status = 'active'
GROUP BY u.id
HAVING SUM(oi.qty) > 5`,
    expectSuccess: true,
    assert: (q) => {
      if (q.joins.length !== 1) throw new Error('1 join');
      if (!q.having?.label.includes('SUM')) throw new Error('SUM having');
    },
  },
  {
    name: '回帰: SELECT 列のスカラーサブクエリを AST ダンプで表示しない',
    category: 'regression',
    sql: 'SELECT u.id, (SELECT COUNT(*) FROM orders o WHERE o.user_id = u.id) AS order_cnt FROM users u',
    expectSuccess: true,
    assert: (q) => {
      const col = q.columns[1];
      if (!col) throw new Error('2 columns expected');
      if (col.expression.includes('tableList') || col.expression.includes('"ast"')) {
        throw new Error(`AST dump leaked into column: ${col.expression.slice(0, 60)}`);
      }
      if (!col.expression.startsWith('(SELECT')) {
        throw new Error(`unexpected column expression: ${col.expression}`);
      }
    },
  },
  {
    name: '回帰: UPDATE SET のサブクエリを AST ダンプで表示しない',
    category: 'regression',
    sql: 'UPDATE users u SET u.order_cnt = (SELECT COUNT(*) FROM orders o WHERE o.user_id = u.id) WHERE u.id > 0',
    expectSuccess: true,
    assert: (q) => {
      const set = q.setClauses?.[0];
      if (!set) throw new Error('1 set clause expected');
      if (set.value.includes('tableList') || set.value.includes('"ast"')) {
        throw new Error(`AST dump leaked into SET: ${set.value.slice(0, 60)}`);
      }
      if (!set.value.startsWith('(SELECT')) {
        throw new Error(`unexpected SET value: ${set.value}`);
      }
    },
  },
  {
    name: '回帰: GROUP_CONCAT の ORDER BY / SEPARATOR を落とさない',
    category: 'regression',
    sql: "SELECT GROUP_CONCAT(a ORDER BY b DESC SEPARATOR ',') AS g FROM t",
    expectSuccess: true,
    assert: (q) => {
      const expr = q.columns[0]?.expression ?? '';
      if (expr !== "GROUP_CONCAT(a ORDER BY b DESC SEPARATOR ',')") {
        throw new Error(`group_concat: ${expr}`);
      }
    },
  },
  {
    name: '回帰: EXTRACT を AST ダンプで表示しない',
    category: 'regression',
    sql: 'SELECT EXTRACT(YEAR FROM hired_at) AS y FROM t',
    expectSuccess: true,
    assert: (q) => {
      const expr = q.columns[0]?.expression ?? '';
      if (expr !== 'EXTRACT(YEAR FROM hired_at)') throw new Error(`extract: ${expr}`);
    },
  },
  {
    name: '回帰: TRIM(BOTH … FROM …) をカンマ区切りにしない',
    category: 'regression',
    sql: "SELECT TRIM(BOTH ' ' FROM name) AS t FROM t",
    expectSuccess: true,
    assert: (q) => {
      const expr = q.columns[0]?.expression ?? '';
      if (expr.includes("' ',")) throw new Error(`trim args: ${expr}`);
    },
  },
  {
    name: '回帰: 式の括弧を落とさない（表示の意味が変わる）',
    category: 'regression',
    sql: 'SELECT (a + b) * 2 AS c FROM t WHERE (x = 1 OR y = 2) AND z = 3',
    expectSuccess: true,
    assert: (q) => {
      const expr = q.columns[0]?.expression ?? '';
      if (expr !== '(a + b) * 2') throw new Error(`parentheses lost: ${expr}`);
    },
  },
  {
    name: '回帰: CAST の変換先データ型を落とさない',
    category: 'regression',
    sql: 'SELECT CAST(a AS DECIMAL(10,2)) AS c FROM t',
    expectSuccess: true,
    assert: (q) => {
      const expr = q.columns[0]?.expression ?? '';
      if (!/CAST\(a AS \w+\(10,2\)\)/.test(expr)) throw new Error(`cast target lost: ${expr}`);
    },
  },
  {
    name: '回帰: INTERVAL を AST ダンプで表示しない',
    category: 'regression',
    sql: 'SELECT DATE_SUB(NOW(), INTERVAL 30 DAY) AS d FROM t',
    expectSuccess: true,
    assert: (q) => {
      const expr = q.columns[0]?.expression ?? '';
      if (expr.includes('"type"')) throw new Error(`AST dump leaked: ${expr.slice(0, 60)}`);
      if (!expr.includes('INTERVAL 30 DAY')) throw new Error(`interval lost: ${expr}`);
    },
  },
  {
    name: '回帰: 分析関数の OVER 句を落とさない',
    category: 'regression',
    sql: 'SELECT ROW_NUMBER() OVER (PARTITION BY a ORDER BY b DESC) AS rn FROM t',
    expectSuccess: true,
    assert: (q) => {
      const expr = q.columns[0]?.expression ?? '';
      if (expr !== 'ROW_NUMBER() OVER (PARTITION BY a ORDER BY b DESC)') {
        throw new Error(`over clause lost: ${expr}`);
      }
    },
  },
  {
    name: '回帰: LIKE の ESCAPE 句を落とさない',
    category: 'regression',
    sql: "SELECT id FROM t WHERE a LIKE 'x%' ESCAPE '!'",
    expectSuccess: true,
    assert: (q) => {
      const label = q.where?.label ?? '';
      if (!label.includes("ESCAPE '!'")) throw new Error(`escape lost: ${label}`);
    },
  },
  {
    name: '回帰: CASE の条件・ELSE を落とさずに表示する',
    category: 'regression',
    sql: "SELECT CASE WHEN a > 1 THEN 'x' WHEN a = 0 THEN 'y' ELSE 'z' END AS f FROM t",
    expectSuccess: true,
    assert: (q) => {
      const expr = q.columns[0]?.expression ?? '';
      const expected = "CASE WHEN a > 1 THEN 'x' WHEN a = 0 THEN 'y' ELSE 'z' END";
      if (expr !== expected) throw new Error(`CASE expression: ${expr}`);
    },
  },
  {
    name: '回帰: 単純 CASE（CASE 式 WHEN 値）の対象式を落とさない',
    category: 'regression',
    sql: "SELECT CASE a WHEN 1 THEN 'x' ELSE 'y' END AS f FROM t",
    expectSuccess: true,
    assert: (q) => {
      const expr = q.columns[0]?.expression ?? '';
      if (expr !== "CASE a WHEN 1 THEN 'x' ELSE 'y' END") {
        throw new Error(`simple CASE expression: ${expr}`);
      }
    },
  },
  {
    name: '回帰: NOT IN リテラル（サブクエリではない）',
    category: 'regression',
    sql: 'SELECT id FROM t WHERE status NOT IN (1, 2, 3)',
    expectSuccess: true,
    assert: (q) => {
      const inNode = q.where?.type === 'in' ? q.where : findCondition(q.where, (n) => n.type === 'in');
      if (!inNode) throw new Error('in');
      if (inNode.nestedQuery) throw new Error('should not be subquery');
      if (inNode.operator !== 'NOT IN') throw new Error('NOT IN');
    },
  },
  {
    name: '回帰: IS NOT NULL',
    category: 'regression',
    sql: 'SELECT id FROM t WHERE email IS NOT NULL',
    expectSuccess: true,
    assert: (q) => {
      const notNullNode = findCondition(q.where, (n) =>
        n.label.toUpperCase().includes('NOT NULL'),
      );
      if (!notNullNode) throw new Error('NOT NULL condition');
      if (notNullNode.left !== 'email' && !notNullNode.label.includes('email')) {
        throw new Error(`email column expected in ${notNullNode.label}`);
      }
    },
  },

  // --- error ---
  {
    name: '空文字',
    category: 'error',
    sql: '',
    expectSuccess: false,
    errorContains: 'SQLを入力してください',
  },
  {
    name: '空白のみ',
    category: 'error',
    sql: '   \n\t  ',
    expectSuccess: false,
    errorContains: 'SQLを入力してください',
  },
  {
    name: 'INSERT文',
    category: 'error',
    sql: "INSERT INTO users (name) VALUES ('test')",
    expectSuccess: false,
    errorContains: '対応',
  },
  {
    name: '構文エラー: SELECT FROM',
    category: 'error',
    sql: 'SELECT FROM WHERE',
    expectSuccess: false,
  },
  {
    name: '構文エラー: 括弧未閉じ',
    category: 'error',
    sql: 'SELECT id FROM t WHERE (a = 1',
    expectSuccess: false,
  },
  {
    name: 'ゴミ文字列',
    category: 'error',
    sql: 'これはSQLではない',
    expectSuccess: false,
  },
  {
    name: 'UPDATE で結合の右側を括弧でまとめた JOIN は、更新する表を取り違えないよう未対応と伝える',
    category: 'error',
    sql: 'UPDATE a LEFT JOIN (b JOIN c ON b.id = c.bid) ON a.id = b.aid SET b.x = 1',
    expectSuccess: false,
    errorContains: 'UPDATE で、結合の右側を括弧でまとめる書き方',
  },
  {
    name: 'WITH の付いた UNION で、LIMIT のあるブランチを括弧で囲むとブランチが消えるので、未対応と伝える',
    category: 'error',
    sql: 'WITH c AS (SELECT 1 AS a) SELECT a FROM c UNION (SELECT a FROM u ORDER BY a LIMIT 2)',
    expectSuccess: false,
    errorContains: 'UNION の一部のブランチを解析できませんでした',
  },
  {
    name: 'UNION の右側だけを括弧で囲んでも、ORDER BY と LIMIT をそのブランチのものとして読む',
    category: 'regression',
    sql: 'SELECT a FROM t UNION (SELECT a FROM u ORDER BY a LIMIT 2) ORDER BY a DESC LIMIT 3',
    expectSuccess: true,
    assert: (q) => {
      if (q.unionBranches?.map((b) => `${b.query.tables[0]?.table} ${b.query.limit}`).join() !== 't undefined,u 2') throw new Error('branches');
      if (q.unionTail?.limit !== '3') throw new Error('tail');
    },
  },
  {
    name: '派生テーブルの中の UNION で右側だけを括弧で囲む',
    category: 'regression',
    sql: 'SELECT d.a FROM (SELECT a FROM t UNION (SELECT a FROM u)) d',
    expectSuccess: true,
    assert: (q) => {
      if (q.tables[0]?.derivedQuery?.unionBranches?.[1]?.query.tables[0]?.table !== 'u') throw new Error('branches');
    },
  },
  {
    name: 'WINDOW 句の後ろの ORDER BY と LIMIT',
    category: 'regression',
    sql: 'SELECT t.a, ROW_NUMBER() OVER w FROM t WINDOW w AS (ORDER BY t.b) ORDER BY t.a DESC LIMIT 5, 10',
    expectSuccess: true,
    assert: (q) => {
      if (q.orderBy.map((o) => o.text).join() !== 't.a DESC') throw new Error(`orderBy: ${q.orderBy.map((o) => o.text).join()}`);
      if (q.limit !== '10' || q.offset !== '5') throw new Error(`limit: ${q.limit} ${q.offset}`);
    },
  },
  {
    name: '括弧で囲んだ SELECT の後ろの ORDER BY は、中の ORDER BY を置き換える',
    category: 'regression',
    sql: '(SELECT t.a, t.b FROM t ORDER BY t.a DESC) ORDER BY b LIMIT 1',
    expectSuccess: true,
    assert: (q) => {
      if (!/^b\b/.test(q.orderBy.map((o) => o.text).join())) throw new Error(`orderBy: ${q.orderBy.map((o) => o.text).join()}`);
      if (q.limit !== '1') throw new Error(`limit: ${q.limit}`);
    },
  },
  {
    name: '括弧で囲んだ SELECT の後ろの LIMIT は、中の ORDER BY の順に取り出す',
    category: 'regression',
    sql: '(SELECT t.a FROM t ORDER BY t.a DESC) LIMIT 1',
    expectSuccess: true,
    assert: (q) => {
      if (q.orderBy.length !== 1 || q.limit !== '1') throw new Error(`${q.orderBy.length} ${q.limit}`);
    },
  },
  {
    name: 'サブクエリの SELECT … WINDOW の後ろの LIMIT',
    category: 'regression',
    sql: 'SELECT d.a FROM (SELECT t.a, SUM(t.b) OVER w AS s FROM t WINDOW w AS (PARTITION BY t.c) ORDER BY s LIMIT 3) d WHERE d.a > 1',
    expectSuccess: true,
    assert: (q) => {
      const inner = q.tables[0]?.derivedQuery;
      if (inner?.limit !== '3' || inner.orderBy.length !== 1 || q.limit !== undefined) throw new Error(`limit: ${inner?.limit}`);
    },
  },
  {
    name: '結果を変数に入れる SELECT … INTO',
    category: 'regression',
    sql: 'SELECT t.a, t.b FROM t WHERE t.id = 1 LIMIT 1 INTO @x, @`y z`',
    expectSuccess: true,
    assert: (q) => {
      if (q.intoClause?.text !== 'INTO @x, @`y z`') throw new Error(`into: ${q.intoClause?.text}`);
    },
  },
  {
    name: '値と並べたサブクエリの IN は、並べた値も持つ',
    category: 'regression',
    sql: 'SELECT t.id FROM t WHERE t.a IN ((SELECT u.a FROM u WHERE u.id = 1), 98765)',
    expectSuccess: true,
    assert: (q) => {
      if (!q.where?.label.includes('98765')) throw new Error(`where: ${q.where?.label}`);
      if (q.embeddedSubqueries?.[0]?.tables[0]?.table !== 'u') throw new Error('embedded');
    },
  },
  {
    name: 'データベースの違う同じ名前の表から、削除する表を選ぶ',
    category: 'regression',
    sql: 'DELETE b.t FROM a.t JOIN b.t ON a.t.id = b.t.id',
    expectSuccess: true,
    assert: (q) => {
      const target = q.tables.find((t) => t.id === q.deleteTargetTableIds?.[0]);
      if (target?.schema !== 'b') throw new Error(`target: ${target?.schema}`);
    },
  },
  {
    name: 'CTE の列名リストを持つ',
    category: 'regression',
    sql: 'WITH c (p, q) AS (SELECT t.x, t.y FROM t) SELECT c.p FROM c',
    expectSuccess: true,
    assert: (q) => {
      if (q.ctes?.[0]?.columns?.join() !== 'p,q') throw new Error(`columns: ${q.ctes?.[0]?.columns?.join()}`);
    },
  },
  {
    name: 'UNION 全体の ORDER BY / LIMIT を unionTail に持つ（括弧の有無の両方）',
    category: 'regression',
    sql: '(SELECT a FROM t) UNION (SELECT a FROM u ORDER BY a LIMIT 9) ORDER BY a DESC LIMIT 2',
    expectSuccess: true,
    assert: (q) => {
      if (q.unionBranches?.length !== 2) throw new Error('branches');
      const tail = q.unionTail;
      if (tail?.orderBy.map((o) => o.text).join() !== 'a DESC' || tail.limit !== '2') {
        throw new Error(`tail: ${JSON.stringify(tail)}`);
      }
      // 括弧の中の ORDER BY / LIMIT はそのブランチのもの
      if (q.unionBranches[1]?.query.limit !== '9') throw new Error('branch limit');
    },
  },
  {
    name: '括弧の無い UNION の末尾の ORDER BY / LIMIT は UNION 全体に掛かる',
    category: 'regression',
    sql: 'SELECT a FROM t UNION SELECT a FROM u ORDER BY a LIMIT 5',
    expectSuccess: true,
    assert: (q) => {
      if (q.unionTail?.orderBy.map((o) => o.text).join() !== 'a' || q.unionTail.limit !== '5') {
        throw new Error(`tail: ${JSON.stringify(q.unionTail)}`);
      }
    },
  },
  {
    name: 'FROM 句全体を括弧で囲んだ JOIN は、括弧の無い JOIN と同じに読む',
    category: 'regression',
    sql: 'SELECT a.id FROM (a JOIN b ON b.aid = a.id)',
    expectSuccess: true,
    assert: (q) => {
      if (tableNames(q).join() !== 'a,b' || q.joins.length !== 1) throw new Error(`${tableNames(q).join()} ${q.joins.length}`);
    },
  },
  {
    name: '結合の右側を括弧でまとめた JOIN は、まとまりを 1 つの表として持つ',
    category: 'regression',
    sql: 'SELECT a.id, x.k FROM a LEFT JOIN (b x JOIN c ON x.id = c.bid) ON a.id = x.aid',
    expectSuccess: true,
    assert: (q) => {
      const group = q.tables[1];
      if (q.tables.length !== 2 || group?.displayName !== '(x JOIN c)') throw new Error(`tables: ${tableNames(q).join()}`);
      if (group.joinGroupNames?.join() !== 'x,c') throw new Error(`names: ${group.joinGroupNames?.join()}`);
      if (group.derivedQuery?.tables.map((t) => t.table).join() !== 'b,c') throw new Error('members');
      if (joinTypes(q).join() !== 'LEFT JOIN' || joinTypes(group.derivedQuery).join() !== 'INNER JOIN') throw new Error('types');
    },
  },
  {
    name: '括弧を書かずに ON を続けた JOIN も、同じまとまりとして読む',
    category: 'regression',
    sql: 'SELECT a.id FROM a LEFT JOIN b JOIN c ON b.id = c.bid ON a.id = b.aid',
    expectSuccess: true,
    assert: (q) => {
      if (q.tables[1]?.displayName !== '(b JOIN c)' || q.joins[0]?.condition !== 'a.id = b.aid') throw new Error(`${q.tables[1]?.displayName} ${q.joins[0]?.condition}`);
    },
  },
  {
    name: 'まとまりの中の左端の括弧とカンマ',
    category: 'regression',
    sql: 'SELECT a.id FROM ((a, b) JOIN c ON c.id = a.id) LEFT JOIN d ON d.id = b.id',
    expectSuccess: true,
    assert: (q) => {
      if (tableNames(q).join() !== 'a,b,c,d' || joinTypes(q).join() !== 'INNER JOIN,INNER JOIN,LEFT JOIN') throw new Error(`${tableNames(q).join()} ${joinTypes(q).join()}`);
    },
  },

  // --- 式の表示に出していなかった構文 ---
  {
    name: 'COLLATE を列・WHERE・ORDER BY の式に残す',
    category: 'regression',
    sql: 'SELECT t.n COLLATE utf8mb4_bin AS c FROM t WHERE t.a = t.b COLLATE utf8mb4_bin ORDER BY t.n COLLATE utf8mb4_bin',
    expectSuccess: true,
    assert: (q) => {
      if (q.columns[0]?.expression !== 't.n COLLATE utf8mb4_bin') throw new Error(`column: ${q.columns[0]?.expression}`);
      if (q.where?.label !== 't.a = t.b COLLATE utf8mb4_bin') throw new Error(`where: ${q.where?.label}`);
      if (q.orderBy[0]?.text !== 't.n COLLATE utf8mb4_bin') throw new Error(`order: ${q.orderBy[0]?.text}`);
    },
  },
  {
    name: 'CONVERT の USING を残す',
    category: 'regression',
    sql: 'SELECT CONVERT(t.x USING utf8mb4) FROM t',
    expectSuccess: true,
    assert: (q) => {
      if (q.columns[0]?.expression !== 'CONVERT(t.x USING UTF8MB4)') throw new Error(`column: ${q.columns[0]?.expression}`);
    },
  },
  {
    name: 'ウィンドウ枠と名前付きウィンドウの参照を OVER 句に残す',
    category: 'regression',
    sql: 'SELECT SUM(t.x) OVER (ORDER BY t.id ROWS BETWEEN 1 PRECEDING AND CURRENT ROW), SUM(t.y) OVER (ORDER BY t.id ROWS UNBOUNDED PRECEDING), SUM(t.z) OVER w FROM t WINDOW w AS (ORDER BY t.id)',
    expectSuccess: true,
    assert: (q) => {
      const exprs = q.columns.map((c) => c.expression);
      const expected = [
        'SUM(t.x) OVER (ORDER BY t.id ROWS BETWEEN 1 PRECEDING AND CURRENT ROW)',
        'SUM(t.y) OVER (ORDER BY t.id ROWS UNBOUNDED PRECEDING)',
        'SUM(t.z) OVER w',
      ];
      if (exprs.join(' | ') !== expected.join(' | ')) throw new Error(`columns: ${exprs.join(' | ')}`);
    },
  },
  {
    name: '式の中の BETWEEN は AND でつなぐ',
    category: 'regression',
    sql: 'SELECT t.x BETWEEN 1 AND 2, t.x NOT BETWEEN 3 AND 4 FROM t',
    expectSuccess: true,
    assert: (q) => {
      const exprs = q.columns.map((c) => c.expression).join(' | ');
      if (exprs !== 't.x BETWEEN 1 AND 2 | t.x NOT BETWEEN 3 AND 4') throw new Error(`columns: ${exprs}`);
    },
  },
  {
    name: 'GROUP BY の WITH ROLLUP を持つ',
    category: 'regression',
    sql: 'SELECT t.a, COUNT(*) FROM t GROUP BY t.a WITH ROLLUP',
    expectSuccess: true,
    assert: (q) => {
      if (q.groupByModifier !== 'WITH ROLLUP') throw new Error(`modifier: ${q.groupByModifier}`);
    },
  },
  {
    name: '派生テーブルの UNION は全ブランチを持つ',
    category: 'regression',
    sql: 'SELECT d.x FROM (SELECT t.x FROM t UNION ALL SELECT u.x FROM u) d',
    expectSuccess: true,
    assert: (q) => {
      const branches = q.tables[0]?.derivedQuery?.unionBranches;
      if (branches?.length !== 2) throw new Error(`branches: ${branches?.length}`);
      if (branches[1]?.operator !== 'UNION ALL') throw new Error(`operator: ${branches[1]?.operator}`);
      if (tableNames(branches[1]!.query).join() !== 'u') throw new Error('second branch table');
    },
  },
  {
    name: 'CTE 本体と IN サブクエリの UNION も全ブランチを持つ',
    category: 'regression',
    sql: 'WITH c AS (SELECT t.x FROM t UNION SELECT u.x FROM u) SELECT c.x FROM c WHERE c.x IN (SELECT v.x FROM v UNION ALL SELECT w.x FROM w)',
    expectSuccess: true,
    assert: (q) => {
      if (q.ctes?.[0]?.query.unionBranches?.length !== 2) throw new Error('cte branches');
      if (q.where?.nestedQuery?.unionBranches?.length !== 2) throw new Error('IN subquery branches');
    },
  },
  {
    name: '式の中のサブクエリを embeddedSubqueries に持つ（表示は要約のまま）',
    category: 'regression',
    sql: 'SELECT (SELECT MAX(o.x) FROM o WHERE o.uid = u.id) AS m FROM users u WHERE COALESCE((SELECT 1 FROM z LIMIT 1), 0) = 1',
    expectSuccess: true,
    assert: (q) => {
      if (q.columns[0]?.expression !== '(SELECT 1列 FROM o)') throw new Error(`column: ${q.columns[0]?.expression}`);
      const embedded = (q.embeddedSubqueries ?? []).map((sub) => tableNames(sub).join());
      if (embedded.sort().join() !== 'o,z') throw new Error(`embedded: ${embedded.join()}`);
    },
  },
  {
    name: '空行と字下げで始まる SQL でも、位置は入力した文字列上のオフセットで返す',
    category: 'regression',
    sql: '\n\n   SELECT STRAIGHT_JOIN t.id AS i FROM t WHERE t.a = 1 ORDER BY t.b DESC LIMIT 5',
    expectSuccess: true,
    assert: (q) => {
      // テーブルや条件の範囲は直後の空白を含むことがあるので、前後の空白は比べない
      const at = (span: { start: number; end: number } | undefined): string =>
        span ? q.rawSql.slice(span.start, span.end).trim() : '(なし)';
      const actual = [
        at(q.columns[0]?.sourceSpan),
        at(q.tables[0]?.sourceSpan),
        at(q.where?.sourceSpan),
        at(q.orderBy[0]?.sourceSpan),
        at(q.limitSpan),
        at(q.straightJoinHintSpan),
      ].join(' | ');
      const expected = 't.id AS i | t | t.a = 1 | t.b DESC | LIMIT 5 | SELECT STRAIGHT_JOIN';
      if (actual !== expected) throw new Error(`spans: ${actual}`);
    },
  },
  {
    name: 'ORDER BY の範囲は式と DESC の間の空白の数によらない',
    category: 'regression',
    sql: 'SELECT t.id FROM t ORDER BY t.x   DESC, t.y\n  ASC',
    expectSuccess: true,
    assert: (q) => {
      const sql = 'SELECT t.id FROM t ORDER BY t.x   DESC, t.y\n  ASC';
      const texts = q.orderBy.map((o) => (o.sourceSpan ? sql.slice(o.sourceSpan.start, o.sourceSpan.end) : ''));
      if (texts.join(' | ') !== 't.x   DESC | t.y\n  ASC') throw new Error(`spans: ${JSON.stringify(texts)}`);
    },
  },
  {
    name: 'カンマ結合と ON の無い JOIN（条件の無い結合）',
    category: 'basic',
    sql: 'SELECT a.id, b.id, c.id FROM a, b JOIN c WHERE a.id = b.a_id',
    expectSuccess: true,
    assert: (q) => {
      if (q.tables.length !== 3) throw new Error(`tables ${q.tables.length}`);
      if (q.joins.length !== 2) throw new Error(`joins ${q.joins.length}`);
    },
  },
  {
    name: 'FROM DUAL はテーブルとして扱わない',
    category: 'edge',
    sql: 'SELECT 1 + 1 AS two FROM DUAL',
    expectSuccess: true,
    assert: (q) => {
      if (q.tables.length !== 0) throw new Error(`tables ${q.tables.map((t) => t.table).join(', ')}`);
    },
  },
  {
    name: '日本語（カタカナ・ひらがな・漢字）の識別子を引用符なしで書く',
    category: 'edge',
    sql: `SELECT ユーザー.名前, 注文.金額 AS きんがく
FROM ユーザー
JOIN 注文 ON 注文.ユーザーid = ユーザー.id
WHERE ユーザー.状態 = '有効' AND @変数 IS NULL -- コメントの中の テーブル
ORDER BY きんがく`,
    expectSuccess: true,
    assert: (q) => {
      const names = q.tables.map((t) => t.table).join(', ');
      if (names !== 'ユーザー, 注文') throw new Error(`tables ${names}`);
      const span = q.tables[1]?.sourceSpan;
      const text = span ? q.rawSql.slice(span.start, span.end).trim() : '';
      if (text !== '注文') throw new Error(`table span ${JSON.stringify(text)}`);
      if (q.columns[1]?.alias !== 'きんがく') throw new Error(`alias ${q.columns[1]?.alias}`);
    },
  },
  {
    name: '複数テーブルの DELETE（USING の形と、対象の .*）',
    category: 'delete',
    sql: `DELETE FROM t1, t2.* USING t1
JOIN t2 ON t1.id = t2.t1_id
LEFT JOIN t3 ON t3.id = t2.t3_id
WHERE t3.id IS NULL`,
    expectSuccess: true,
    assert: (q) => {
      if (q.statementType !== 'DELETE') throw new Error(q.statementType);
      if (q.tables.length !== 3) throw new Error(`tables ${q.tables.length}`);
      const targets = (q.deleteTargets ?? []).map((t) => t.name).join(', ');
      if (targets !== 't1, t2') throw new Error(`targets ${targets}`);
    },
  },
  {
    name: 'AND と OR を括弧なしで混ぜる（AND が先に結び付く）',
    category: 'regression',
    sql: `SELECT t.id FROM t
JOIN u ON u.t_id = t.id OR u.k = 1 AND u.j = 2
WHERE t.a = 1 OR t.b = 2 AND (t.c = 3 OR t.d = 4)`,
    expectSuccess: true,
    assert: (q) => {
      const shape = (n: ConditionNode | undefined): string =>
        !n ? '-' : n.type === 'and' || n.type === 'or'
          ? `${n.type}(${(n.children ?? []).map(shape).join(',')})`
          : 'x';
      const where = shape(q.where);
      if (where !== 'or(x,and(x,or(x,x)))') throw new Error(`where ${where}`);
      const on = shape(q.joins[0]?.conditionRoot);
      if (on !== 'or(x,and(x,x))') throw new Error(`on ${on}`);
    },
  },
  {
    name: '要素の後ろのコメント',
    category: 'regression',
    sql: "SELECT u.id -- 利用者\nFROM users u # 本体\nJOIN orders o ON o.user_id = u.id /* 注文 */\nWHERE u.status = 'a b ' -- 有効\n  AND o.total > 0",
    expectSuccess: true,
    assert: (q) => {
      const slices = [q.tables[0]?.sourceSpan, q.tables[1]?.sourceSpan, q.where?.children?.[0]?.sourceSpan].map(
        (span) => (span ? q.rawSql.slice(span.start, span.end) : ''),
      );
      if (slices.join('|') !== "users u|orders o|u.status = 'a b '") throw new Error(`spans ${slices.join('|')}`);
    },
  },
  {
    name: '&& は AND として条件を分ける・TRUE は大文字で表示する',
    category: 'regression',
    sql: 'SELECT u.id FROM users u WHERE u.a = 1 && u.b = 2 OR u.c IS TRUE',
    expectSuccess: true,
    assert: (q) => {
      const shape = (n: typeof q.where): string =>
        !n ? '-' : n.children?.length ? `${n.type}(${n.children.map(shape).join(',')})` : n.label;
      const got = shape(q.where);
      if (got !== 'or(and(u.a = 1,u.b = 2),u.c IS TRUE)') throw new Error(`where ${got}`);
    },
  },
  {
    name: '括弧で囲んだ比較を結ぶ || は OR として条件を分ける',
    category: 'regression',
    sql: 'SELECT u.id FROM users u WHERE (u.a = 1) || (u.b = 2 && u.c = 3)',
    expectSuccess: true,
    assert: (q) => {
      const shape = (n: typeof q.where): string =>
        !n ? '-' : n.children?.length ? `${n.type}(${n.children.map(shape).join(',')})` : n.label;
      const got = shape(q.where);
      if (got !== 'or(u.a = 1,and(u.b = 2,u.c = 3))') throw new Error(`where ${got}`);
    },
  },
  {
    name: 'ALL・ANY・EXISTS のサブクエリの括弧を重ねない',
    category: 'regression',
    sql: 'SELECT EXISTS (SELECT 1 FROM u) AS e FROM t WHERE t.a > ALL (SELECT u.a FROM u) AND t.b = ANY (SELECT u.b FROM u)',
    expectSuccess: true,
    assert: (q) => {
      const texts = [q.columns[0]?.expression, ...(q.where?.children?.map((c) => c.label) ?? [])].join(' | ');
      if (texts !== 'EXISTS (SELECT 1列 FROM u) | t.a > ALL (SELECT 1列 FROM u) | t.b = ANY (SELECT 1列 FROM u)') {
        throw new Error(`texts ${texts}`);
      }
    },
  },
  {
    name: 'SUM・AVG・MIN・MAX の DISTINCT',
    category: 'regression',
    sql: 'SELECT o.user_id, SUM(DISTINCT o.total) AS s, avg( distinct o.total + 1 ), MAX(DISTINCT (o.x)), COUNT(DISTINCT o.id) FROM orders o GROUP BY o.user_id HAVING MIN(DISTINCT o.total) > 0',
    expectSuccess: true,
    assert: (q) => {
      const columns = q.columns.map((c) => c.expression).join(' | ');
      if (columns !== 'o.user_id | SUM(DISTINCT o.total) | AVG(DISTINCT o.total + 1) | MAX(DISTINCT o.x) | COUNT(DISTINCT o.id)') {
        throw new Error(`columns ${columns}`);
      }
      const span = q.columns[1]?.sourceSpan;
      if (!span || q.rawSql.slice(span.start, span.end) !== 'SUM(DISTINCT o.total) AS s') throw new Error('span');
      if (q.having?.label !== 'MIN(DISTINCT o.total) > 0') throw new Error(`having ${q.having?.label}`);
    },
  },
  {
    name: 'スキーマ付きの関数（ストアドファンクション）',
    category: 'regression',
    sql: 'SELECT db1.f(a.x) AS v, `my db`.g(a.y), h(a.z) FROM a WHERE Db1.f(a.x) = 1',
    expectSuccess: true,
    assert: (q) => {
      const columns = q.columns.map((c) => c.expression).join(' | ');
      // データベース名は Unix では大文字小文字を区別するので、書いたとおりに残す
      if (columns !== 'db1.F(a.x) | my db.G(a.y) | H(a.z)') throw new Error(`columns ${columns}`);
      if (q.where?.label !== 'Db1.F(a.x) = 1') throw new Error(`where ${q.where?.label}`);
    },
  },
  {
    name: '式の表示: エスケープした文字列・CONVERT の型・代入・TIMESTAMPDIFF',
    category: 'regression',
    sql: String.raw`SELECT 'a\'b', 'a''b', "a""b", "a\"b", N'x\'y', CONVERT(u.a, CHAR(3)), @x := u.a, TIMESTAMPDIFF(DAY, u.a, u.b), TRIM(LEADING 'x' from u.n) FROM users u`,
    expectSuccess: true,
    assert: (q) => {
      const columns = q.columns.map((c) => c.expression).join(' | ');
      // 文字列はパーサーが持つ中身（エスケープを含む）をそのまま囲む。エスケープし直すと別の値の文字列に見える
      const expected = String.raw`'a\'b' | 'a''b' | "a""b" | "a\"b" | N'x\'y' | CONVERT(u.a, CHAR(3)) | @x := u.a | TIMESTAMPDIFF(DAY, u.a, u.b) | TRIM(LEADING 'x' FROM u.n)`;
      if (columns !== expected) throw new Error(`columns ${columns}`);
    },
  },
  {
    // 特別な構文を持つ関数（COUNT・MAX など 32 個）以外は、名前と ( の間に空白があっても書ける（本物の MySQL 8.0 で確かめた）
    name: '名前と ( の間に空白があっても書ける関数',
    category: 'regression',
    sql: 'SELECT AVG (o.x), IFNULL (o.y, 0), CONCAT (o.a, o.b), COALESCE (o.z, 0), IF (o.x > 1, 1, 2), MOD (o.x, 2) FROM orders o',
    expectSuccess: true,
  },
  {
    name: '集約関数の STD と VARIANCE',
    category: 'regression',
    sql: 'SELECT o.k, std(o.x) AS s, VARIANCE(o.y), STD(o.x) OVER (PARTITION BY o.k), QV_STD_(o.z), o.std, 日STD(o.w) FROM orders o GROUP BY o.k HAVING STD(o.x) > 1',
    expectSuccess: true,
    assert: (q) => {
      const columns = q.columns.map((c) => c.expression).join(' | ');
      // 仮の名前と同じ名前の関数（QV_STD_）が SQL にあっても、STD に戻さない。日STD は STD ではなく、日STD という名前の関数
      if (columns !== 'o.k | STD(o.x) | VARIANCE(o.y) | STD(o.x) OVER (PARTITION BY o.k) | QV_STD_(o.z) | o.std | 日STD(o.w)') {
        throw new Error(`columns ${columns}`);
      }
      const span = q.columns[1]?.sourceSpan;
      if (!span || q.rawSql.slice(span.start, span.end) !== 'std(o.x) AS s') throw new Error('span');
      if (q.having?.label !== 'STD(o.x) > 1') throw new Error(`having ${q.having?.label}`);
    },
  },
  {
    name: '接頭辞の付くリテラル・変数・全文検索・行の値',
    category: 'regression',
    sql: "SELECT b'101', X'41', 0x1F, N'abc', _binary'x', DATE '2024-01-01', TIMESTAMP '2024-01-01 00:00:00', @v, @@session.sql_mode, MATCH (t.a) AGAINST ('x' IN BOOLEAN MODE) FROM t WHERE (t.a, t.b) IN ((1, 2), (3, 4)) AND EXISTS (SELECT 1)",
    expectSuccess: true,
    assert: (q) => {
      const columns = q.columns.map((c) => c.expression).join(' | ');
      const expected =
        "b'101' | X'41' | 0x1F | N'abc' | _binary'x' | DATE '2024-01-01' | TIMESTAMP '2024-01-01 00:00:00' | @v | @@session.sql_mode | MATCH (t.a) AGAINST ('x' IN BOOLEAN MODE)";
      if (columns !== expected) throw new Error(`columns ${columns}`);
      const labels = q.where?.children?.map((c) => c.label).join(' | ');
      if (labels !== '(t.a, t.b) IN ((1, 2), (3, 4)) | EXISTS (SELECT 1列)') throw new Error(`where ${labels}`);
    },
  },
  {
    name: 'UPDATE の SET の値に書く DEFAULT',
    category: 'regression',
    sql: "UPDATE LOW_PRIORITY users u SET u.a = DEFAULT, u.b = 'DEFAULT', u.c=DEFAULT, `d` = DEFAULT WHERE u.id = 1",
    expectSuccess: true,
    assert: (q) => {
      const labels = q.setClauses?.map((c) => c.label).join(' | ');
      if (labels !== "u.a = DEFAULT | u.b = 'DEFAULT' | u.c = DEFAULT | d = DEFAULT") throw new Error(`set ${labels}`);
      if (q.where?.label !== 'u.id = 1') throw new Error(`where ${q.where?.label}`);
    },
  },
  {
    name: 'CASE 式・文字列・数値・NULL の列も、SQL 上の範囲を持つ（クリックとカーソルで SQL と連動する）',
    category: 'regression',
    sql: "SELECT SQL_NO_CACHE DISTINCT CASE WHEN u.x > 1 THEN 'a' END k, 'lit' AS l, # comment, with comma\n  NULL, \"dq,str\" s, u.id FROM users u",
    expectSuccess: true,
    assert: (q) => {
      const sql = "SELECT SQL_NO_CACHE DISTINCT CASE WHEN u.x > 1 THEN 'a' END k, 'lit' AS l, # comment, with comma\n  NULL, \"dq,str\" s, u.id FROM users u";
      const texts = q.columns.map((c) => (c.sourceSpan ? sql.slice(c.sourceSpan.start, c.sourceSpan.end) : null));
      const expected = ["CASE WHEN u.x > 1 THEN 'a' END k", "'lit' AS l", 'NULL', '"dq,str" s', 'u.id'];
      if (JSON.stringify(texts) !== JSON.stringify(expected)) throw new Error(JSON.stringify(texts));
    },
  },
  {
    name: '括弧が重なる派生テーブルも、いちばん外の括弧から別名までを範囲にする',
    category: 'subquery',
    sql: 'SELECT d.x, v.y FROM ((SELECT a.x FROM a) UNION ALL (SELECT b.x FROM b)) AS d JOIN ((SELECT c.y FROM c)) v ON v.y = d.x',
    expectSuccess: true,
    assert: (q) => {
      const sql = 'SELECT d.x, v.y FROM ((SELECT a.x FROM a) UNION ALL (SELECT b.x FROM b)) AS d JOIN ((SELECT c.y FROM c)) v ON v.y = d.x';
      const texts = q.tables.map((t) => (t.sourceSpan ? sql.slice(t.sourceSpan.start, t.sourceSpan.end) : null));
      const expected = ['((SELECT a.x FROM a) UNION ALL (SELECT b.x FROM b)) AS d', '((SELECT c.y FROM c)) v'];
      if (JSON.stringify(texts) !== JSON.stringify(expected)) throw new Error(JSON.stringify(texts));
    },
  },
  {
    name: '派生テーブルも SQL 上の範囲（括弧から別名まで）を持つ（JOIN 図のノードと SQL が連動する）',
    category: 'subquery',
    sql: 'SELECT v.id, w.id FROM a JOIN (SELECT 1 AS id) /* c */ AS `v` ON v.id = a.id JOIN (SELECT 2 AS id) w ON w.id = v.id',
    expectSuccess: true,
    assert: (q) => {
      const sql = 'SELECT v.id, w.id FROM a JOIN (SELECT 1 AS id) /* c */ AS `v` ON v.id = a.id JOIN (SELECT 2 AS id) w ON w.id = v.id';
      const texts = q.tables.map((t) => (t.sourceSpan ? sql.slice(t.sourceSpan.start, t.sourceSpan.end) : null));
      const expected = ['a', '(SELECT 1 AS id) /* c */ AS `v`', '(SELECT 2 AS id) w'];
      if (JSON.stringify(texts) !== JSON.stringify(expected)) throw new Error(JSON.stringify(texts));
    },
  },
  {
    name: 'ON の無い LEFT JOIN は、MySQL では書けないのでエラーにする（ON の無い JOIN は書ける）',
    category: 'error',
    sql: 'SELECT a.x FROM a LEFT JOIN b',
    expectSuccess: false,
    errorContains: '「b」との LEFT JOIN に ON（結合条件）がありません',
  },
  {
    name: '括弧の中で集合演算をまとめる書き方は、未対応と伝える',
    category: 'error',
    sql: '(SELECT x FROM t1 UNION SELECT x FROM t2) INTERSECT SELECT x FROM t3',
    expectSuccess: false,
    errorContains: '括弧の中で集合演算をまとめる書き方',
  },
  {
    name: '列を書き忘れた SELECT は、原因が分かるエラーにする',
    category: 'error',
    sql: 'SELECT FROM users',
    expectSuccess: false,
    errorContains: 'SELECT の後ろに、表示する列がありません',
  },
  {
    name: '最後の列の後ろに残った「,」は、原因が分かるエラーにする',
    category: 'error',
    sql: 'SELECT u.id,\n  FROM users u',
    expectSuccess: false,
    errorContains: '「,」の後ろに列がありません',
  },
  {
    name: '引用符なしで書けない名前は、バッククォートで囲んで表示する（AS User Name を別名 User に見せない）',
    category: 'regression',
    sql: 'SELECT u.name AS `User Name`, u.`x y`, u.`1e`, 売上.金額 AS 合計 FROM users u, 売上 ORDER BY `User Name`',
    expectSuccess: true,
    assert: (q) => {
      const texts = q.columns.map((c) => [c.expression, c.alias ?? null]);
      const expected = [
        ['u.name', 'User Name'],
        ['u.`x y`', null],
        ['u.`1e`', null],
        ['売上.金額', '合計'],
      ];
      if (JSON.stringify(texts) !== JSON.stringify(expected)) throw new Error(JSON.stringify(texts));
      if (q.orderBy[0]?.text !== '`User Name`') throw new Error(q.orderBy[0]?.text);
    },
  },
  {
    name: 'FROM の無い SELECT の列も、SQL 上の範囲を持つ',
    category: 'regression',
    sql: "SELECT 1, 'a' AS x, NOW()",
    expectSuccess: true,
    assert: (q) => {
      const sql = "SELECT 1, 'a' AS x, NOW()";
      const texts = q.columns.map((c) => (c.sourceSpan ? sql.slice(c.sourceSpan.start, c.sourceSpan.end) : null));
      if (JSON.stringify(texts) !== JSON.stringify(['1', "'a' AS x", 'NOW()'])) throw new Error(JSON.stringify(texts));
    },
  },
  {
    name: 'SET の値の外に書いた DEFAULT は列の名前として読ませない',
    category: 'error',
    sql: 'SELECT a FROM users WHERE a = DEFAULT',
    expectSuccess: false,
  },
  {
    name: 'SET の値の中の比較の右に書いた DEFAULT は列の名前として読ませない（!=）',
    category: 'error',
    sql: 'UPDATE users u SET u.a = u.b != DEFAULT',
    expectSuccess: false,
  },
  {
    name: 'SET の値の中の比較の右に書いた DEFAULT は列の名前として読ませない（=）',
    category: 'error',
    sql: 'UPDATE users u SET u.a = u.b = DEFAULT',
    expectSuccess: false,
  },
];
