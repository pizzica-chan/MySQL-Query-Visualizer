/**
 * 既定の sql_mode の MySQL ではエラーになるが、sql_mode を変えると書ける SQL。
 * このツールはエラーにしない（読めない書き方は、誤りとは言わずに未対応と書く）。
 * npm run check:mysql が、MySQL 8.4 で、既定の sql_mode ではエラーになり、add のモードを足すか remove のモードを外すと実行できることを確かめる
 */
export interface SqlModeCase {
  sql: string;
  /** 既定の sql_mode に足すと書けるようになるモード */
  add?: 'IGNORE_SPACE' | 'HIGH_NOT_PRECEDENCE' | 'NO_BACKSLASH_ESCAPES' | 'ANSI_QUOTES';
  /** 既定の sql_mode から外すと書けるようになるモード */
  remove?: 'ONLY_FULL_GROUP_BY';
  /** このツールが読めない書き方。未対応と書く */
  unsupported?: true;
}

export const SQL_MODE_TABLES = [
  'CREATE TABLE g1 (id INT PRIMARY KEY, a INT, b INT)',
  'CREATE TABLE g2 (id INT PRIMARY KEY, a INT, b INT)',
  'CREATE TABLE t (id INT PRIMARY KEY, a INT, b INT, d DATE, x INT)',
];

/** DISTINCT の SELECT で、SELECT の列に無い列で並べ替える（ONLY_FULL_GROUP_BY があるとエラー 3065） */
const DISTINCT_ORDER_BY = [
  'SELECT DISTINCT a FROM g1 ORDER BY b',
  'SELECT DISTINCTROW a FROM g1 ORDER BY b',
  'SELECT DISTINCT id FROM g1 WHERE b = 1 ORDER BY b',
  'SELECT DISTINCT a + 1 FROM g1 ORDER BY a',
  'SELECT DISTINCT a FROM g1 ORDER BY b IS NULL',
  'SELECT DISTINCT a FROM g1 ORDER BY a, ABS(b)',
  'SELECT DISTINCT a + b FROM g1 ORDER BY b + a',
  'SELECT DISTINCT a FROM g1 GROUP BY a, b ORDER BY b',
  'SELECT DISTINCT g1.a FROM g1 JOIN g2 ON g1.id = g2.id ORDER BY g2.a',
  'SELECT DISTINCT g1.*, g2.a FROM g1 JOIN g2 ON g1.id = g2.id ORDER BY g2.b',
  'SELECT DISTINCT g1.id FROM g1 JOIN g2 USING (id) ORDER BY g2.id',
  'SELECT * FROM (SELECT DISTINCT a FROM g1 ORDER BY b) d',
  'WITH c AS (SELECT DISTINCT a FROM g1 ORDER BY b) SELECT * FROM c',
  '(SELECT DISTINCT a FROM g1 ORDER BY b LIMIT 1) UNION (SELECT a FROM g2)',
  'SELECT DISTINCT a FROM g1 ORDER BY EXISTS (SELECT 1 FROM g2 WHERE g2.a = g1.b)',
  'SELECT a FROM g2 WHERE a = (SELECT DISTINCT a FROM g1 ORDER BY g1.b LIMIT 1)',
  'UPDATE g2 SET a = (SELECT DISTINCT a FROM g1 ORDER BY g1.b LIMIT 1)',
  'DELETE g2 FROM g2 JOIN (SELECT DISTINCT a FROM g1 ORDER BY b) d ON g2.a = d.a',
];

/** GROUP BY に無い列を使う（ONLY_FULL_GROUP_BY があるとエラー 1055 か 1140） */
const NOT_GROUPED = [
  'SELECT a, b FROM g1 GROUP BY a',
  'SELECT a FROM g1 GROUP BY a ORDER BY b',
  'SELECT a, COUNT(*) FROM g1',
];

/** 名前と ( の間に空白を書いた組み込み関数（IGNORE_SPACE が無いとエラー） */
const SPACED_FUNCTIONS = [
  'SELECT COUNT (*) FROM t a',
  'SELECT MAX (a.x) FROM t a',
  'SELECT SUM\n(a.x) FROM t a',
  'SELECT a.id FROM t a WHERE a.d < NOW ()',
  'SELECT a.id FROM t a WHERE a.d > DATE_SUB (NOW(), INTERVAL 1 DAY)',
  'SELECT a.x FROM t a GROUP BY a.x HAVING COUNT (*) > 1',
];

/** 比較や計算の右側の NOT（HIGH_NOT_PRECEDENCE が無いとエラー） */
const NOT_ON_RIGHT = [
  'SELECT t.a FROM t WHERE t.a = NOT (t.b)',
  'SELECT t.a FROM t WHERE t.a + NOT (t.b) = 1',
  'SELECT t.a FROM t WHERE t.a BETWEEN NOT (t.b) AND 3',
  "SELECT t.a FROM t WHERE t.a LIKE NOT ('x')",
  'SELECT t.a FROM t WHERE - NOT (t.a) = 1',
];

export const SQL_MODE_CASES: SqlModeCase[] = [
  ...DISTINCT_ORDER_BY.map((sql) => ({ sql, remove: 'ONLY_FULL_GROUP_BY' as const })),
  ...NOT_GROUPED.map((sql) => ({ sql, remove: 'ONLY_FULL_GROUP_BY' as const })),
  ...SPACED_FUNCTIONS.map((sql) => ({ sql, add: 'IGNORE_SPACE' as const })),
  ...NOT_ON_RIGHT.map((sql) => ({ sql, add: 'HIGH_NOT_PRECEDENCE' as const })),
  { sql: 'SELECT t.a FROM t WHERE t.a = NOT t.b', add: 'HIGH_NOT_PRECEDENCE', unsupported: true },
  { sql: "SELECT t.a FROM t WHERE t.a = 'x\\'", add: 'NO_BACKSLASH_ESCAPES', unsupported: true },
  { sql: 'SELECT a FROM "t"', add: 'ANSI_QUOTES' },
  { sql: 'SELECT "t"."a" FROM t', add: 'ANSI_QUOTES', unsupported: true },
];
