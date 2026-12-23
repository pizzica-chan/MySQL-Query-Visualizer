/**
 * SQL の部品を組み合わせて、MySQL で書ける SQL を作る。
 * 手で選んだケースでは、「この位置にこの形を書く」組み合わせの一部しか試せず、
 * 試していない組み合わせで不具合が残る（UNION のサブクエリの 2 本目のブランチの表が画面から消えていた、
 * 括弧を 2 組重ねた派生テーブルが構文エラーになっていた）。
 * 作った SQL は、どれも MySQL 8.4 で書ける。各ケースは、SQL に書いた表の名前（expectedTables）を持つ
 */

export interface CombinedSqlCase {
  /** 失敗したときに、どの組み合わせかを見分ける名前 */
  name: string;
  sql: string;
  /** SQL に書いた実テーブルの名前（CTE の名前と別名は含めない） */
  expectedTables: string[];
}

/** 位置に入れる問い合わせの形。tables は、その形に書いた表の名前 */
interface InnerForm {
  name: string;
  sql: string;
  tables: string[];
  /** 集合演算か。括弧を重ねる形と、後ろに ORDER BY・LIMIT を続ける形を作る */
  setOperation: boolean;
  /** 最後に ORDER BY や LIMIT を書いた形か */
  hasTail: boolean;
  /** 1 列だけを返すか（IN・比較の右辺・SELECT 列に置けるか） */
  singleColumn: boolean;
}

export const INNER_FORMS: readonly InnerForm[] = [
  { name: '単純な SELECT', sql: 'SELECT t1.a FROM t1 WHERE t1.k > 0', tables: ['t1'], setOperation: false, hasTail: false, singleColumn: true },
  {
    name: 'JOIN を含む SELECT',
    sql: 'SELECT t1.a FROM t1 JOIN t2 ON t2.id = t1.id',
    tables: ['t1', 't2'],
    setOperation: false,
    hasTail: false,
    singleColumn: true,
  },
  {
    name: 'LEFT JOIN と GROUP BY を含む SELECT',
    sql: 'SELECT t1.a FROM t1 LEFT JOIN t2 ON t2.id = t1.id GROUP BY t1.a HAVING COUNT(t2.id) > 1',
    tables: ['t1', 't2'],
    setOperation: false,
    hasTail: false,
    singleColumn: true,
  },
  {
    name: '右側を括弧でまとめた JOIN を含む SELECT',
    sql: 'SELECT t1.a FROM t1 LEFT JOIN (t2 JOIN t3 ON t3.id = t2.id) ON t2.id = t1.id',
    tables: ['t1', 't2', 't3'],
    setOperation: false,
    hasTail: false,
    singleColumn: true,
  },
  { name: 'UNION', sql: 'SELECT a FROM t1 UNION SELECT b FROM t2', tables: ['t1', 't2'], setOperation: true, hasTail: false, singleColumn: true },
  {
    name: 'UNION ALL の 3 本',
    sql: 'SELECT a FROM t1 UNION ALL SELECT b FROM t2 UNION ALL SELECT c FROM t3',
    tables: ['t1', 't2', 't3'],
    setOperation: true,
    hasTail: false,
    singleColumn: true,
  },
  { name: 'INTERSECT', sql: 'SELECT a FROM t1 INTERSECT SELECT b FROM t2', tables: ['t1', 't2'], setOperation: true, hasTail: false, singleColumn: true },
  { name: 'EXCEPT', sql: 'SELECT a FROM t1 EXCEPT SELECT b FROM t2', tables: ['t1', 't2'], setOperation: true, hasTail: false, singleColumn: true },
  {
    name: 'ブランチごとに括弧で囲んだ UNION',
    sql: '(SELECT a FROM t1) UNION (SELECT b FROM t2)',
    tables: ['t1', 't2'],
    setOperation: true,
    hasTail: false,
    singleColumn: true,
  },
  {
    name: '2 本目のブランチに JOIN と WHERE がある UNION',
    sql: 'SELECT a FROM t1 UNION SELECT t2.b FROM t2 JOIN t3 ON t3.id = t2.id WHERE t3.k = 1',
    tables: ['t1', 't2', 't3'],
    setOperation: true,
    hasTail: false,
    singleColumn: true,
  },
  {
    name: '2 本目のブランチに IN のサブクエリがある UNION',
    sql: 'SELECT a FROM t1 UNION SELECT b FROM t2 WHERE t2.id IN (SELECT t3.id FROM t3)',
    tables: ['t1', 't2', 't3'],
    setOperation: true,
    hasTail: false,
    singleColumn: true,
  },
  {
    name: '最後に ORDER BY と LIMIT を書いた UNION',
    sql: 'SELECT a FROM t1 UNION SELECT b FROM t2 ORDER BY 1 LIMIT 5',
    tables: ['t1', 't2'],
    setOperation: true,
    hasTail: true,
    singleColumn: true,
  },
];

/** 問い合わせを囲む括弧の書き方。sql は「( 問い合わせ )」の中身 */
interface Wrapping {
  name: string;
  wrap: (inner: InnerForm) => string | null;
}

export const WRAPPINGS: readonly Wrapping[] = [
  { name: '括弧 1 組', wrap: (inner) => `(${inner.sql})` },
  { name: '括弧 2 組', wrap: (inner) => `((${inner.sql}))` },
  { name: '括弧 3 組と空白', wrap: (inner) => `( ( ( ${inner.sql} ) ) )` },
  {
    name: '括弧 2 組と後ろの ORDER BY・LIMIT',
    // 内側にも ORDER BY・LIMIT がある形は、このツールが未対応と案内する（別のケースで確かめる）
    wrap: (inner) => (inner.hasTail ? null : `((${inner.sql}) ORDER BY 1 LIMIT 3)`),
  },
];

/** 問い合わせを置く位置。q は括弧を含めた問い合わせ。tables は位置の側に書いた表 */
interface Position {
  name: string;
  build: (q: string) => string;
  tables: string[];
  /** 1 列だけを返す問い合わせしか置けない */
  needsSingleColumn?: boolean;
  /** LIMIT を書けない（MySQL は IN・ALL・ANY・SOME のサブクエリの LIMIT を受け付けない） */
  forbidsLimit?: boolean;
}

export const POSITIONS: readonly Position[] = [
  { name: 'FROM の派生テーブル', build: (q) => `SELECT * FROM ${q} AS d`, tables: [] },
  { name: 'FROM の派生テーブル（AS なし）と WHERE', build: (q) => `SELECT * FROM ${q} d WHERE d.a > 0`, tables: [] },
  { name: 'JOIN の派生テーブル', build: (q) => `SELECT * FROM o JOIN ${q} d ON d.a = o.a`, tables: ['o'] },
  { name: '括弧でまとめた JOIN の中の派生テーブル', build: (q) => `SELECT * FROM o LEFT JOIN (p JOIN ${q} d ON d.a = p.a) ON p.a = o.a`, tables: ['o', 'p'] },
  { name: 'LEFT JOIN の派生テーブル', build: (q) => `SELECT * FROM o LEFT JOIN ${q} d ON d.a = o.a`, tables: ['o'] },
  { name: 'RIGHT JOIN の派生テーブル', build: (q) => `SELECT * FROM o RIGHT JOIN ${q} d ON d.a = o.a`, tables: ['o'] },
  { name: 'STRAIGHT_JOIN の派生テーブル', build: (q) => `SELECT * FROM o STRAIGHT_JOIN ${q} d ON d.a = o.a`, tables: ['o'] },
  { name: 'CROSS JOIN の派生テーブル', build: (q) => `SELECT * FROM o CROSS JOIN ${q} d`, tables: ['o'] },
  { name: 'NATURAL JOIN の派生テーブル', build: (q) => `SELECT * FROM o NATURAL JOIN ${q} d`, tables: ['o'] },
  { name: 'NATURAL LEFT JOIN の派生テーブル', build: (q) => `SELECT * FROM o NATURAL LEFT JOIN ${q} d`, tables: ['o'] },
  { name: '派生テーブルの後ろの NATURAL JOIN', build: (q) => `SELECT * FROM ${q} d NATURAL JOIN p`, tables: ['p'] },
  { name: 'カンマ結合の派生テーブル', build: (q) => `SELECT * FROM o, ${q} d WHERE d.a = o.a`, tables: ['o'] },
  { name: '派生テーブルの中の派生テーブル', build: (q) => `SELECT * FROM (SELECT * FROM ${q} d1) d2`, tables: [] },
  { name: 'WHERE の IN', build: (q) => `SELECT * FROM o WHERE o.a IN ${q}`, tables: ['o'], needsSingleColumn: true, forbidsLimit: true },
  { name: 'WHERE の NOT IN', build: (q) => `SELECT * FROM o WHERE o.a NOT IN ${q}`, tables: ['o'], needsSingleColumn: true, forbidsLimit: true },
  { name: 'WHERE の = ANY', build: (q) => `SELECT * FROM o WHERE o.a = ANY ${q}`, tables: ['o'], needsSingleColumn: true, forbidsLimit: true },
  { name: 'WHERE の EXISTS', build: (q) => `SELECT * FROM o WHERE EXISTS ${q}`, tables: ['o'] },
  { name: 'WHERE の NOT EXISTS', build: (q) => `SELECT * FROM o WHERE NOT EXISTS ${q}`, tables: ['o'] },
  { name: 'WHERE の比較の右辺', build: (q) => `SELECT * FROM o WHERE o.a = ${q}`, tables: ['o'], needsSingleColumn: true },
  { name: 'WHERE の比較の左辺', build: (q) => `SELECT * FROM o WHERE ${q} = o.a`, tables: ['o'], needsSingleColumn: true },
  { name: 'WHERE の OR の中の IN', build: (q) => `SELECT * FROM o WHERE o.k = 1 OR o.a IN ${q}`, tables: ['o'], needsSingleColumn: true, forbidsLimit: true },
  { name: 'ON の中の IN', build: (q) => `SELECT * FROM o JOIN p ON p.a = o.a AND p.b IN ${q}`, tables: ['o', 'p'], needsSingleColumn: true, forbidsLimit: true },
  { name: 'HAVING の IN', build: (q) => `SELECT o.a FROM o GROUP BY o.a HAVING o.a IN ${q}`, tables: ['o'], needsSingleColumn: true, forbidsLimit: true },
  { name: 'SELECT 列', build: (q) => `SELECT o.a, ${q} AS v FROM o`, tables: ['o'], needsSingleColumn: true },
  { name: 'SELECT 列の関数の引数', build: (q) => `SELECT COALESCE(${q}, 0) AS v FROM o`, tables: ['o'], needsSingleColumn: true },
  { name: 'WITH', build: (q) => `WITH c AS ${q} SELECT * FROM c`, tables: [] },
  { name: 'UNION の 2 本目のブランチの FROM', build: (q) => `SELECT a FROM o UNION SELECT d.a FROM ${q} d`, tables: ['o'] },
  { name: 'UNION の 2 本目のブランチの WHERE の IN', build: (q) => `SELECT a FROM o UNION SELECT b FROM p WHERE p.b IN ${q}`, tables: ['o', 'p'], needsSingleColumn: true, forbidsLimit: true },
  { name: 'EXISTS の中の IN', build: (q) => `SELECT * FROM o WHERE EXISTS (SELECT 1 FROM p WHERE p.a = o.a AND p.b IN ${q})`, tables: ['o', 'p'], needsSingleColumn: true, forbidsLimit: true },
  { name: 'UPDATE の WHERE の IN', build: (q) => `UPDATE o SET o.v = 1 WHERE o.a IN ${q}`, tables: ['o'], needsSingleColumn: true, forbidsLimit: true },
  { name: 'UPDATE の SET の右辺', build: (q) => `UPDATE o SET o.v = ${q}`, tables: ['o'], needsSingleColumn: true },
  { name: 'UPDATE の JOIN の派生テーブル', build: (q) => `UPDATE o JOIN ${q} d ON d.a = o.a SET o.v = 1`, tables: ['o'] },
  { name: 'DELETE の WHERE の IN', build: (q) => `DELETE FROM o WHERE o.a IN ${q}`, tables: ['o'], needsSingleColumn: true, forbidsLimit: true },
  { name: 'DELETE の WHERE の EXISTS', build: (q) => `DELETE FROM o WHERE EXISTS ${q}`, tables: ['o'] },
  { name: '複数の表の DELETE の JOIN の派生テーブル', build: (q) => `DELETE o FROM o JOIN ${q} d ON d.a = o.a`, tables: ['o'] },
];

function hasLimit(sql: string): boolean {
  return /\bLIMIT\b/i.test(sql);
}

/** 部品の SQL に書いた表の名前（t1・t2・t3・o・p）。列の名前（a・b・c・k・v・id）と別名（d・d1・d2・c）とは重ならない */
const TABLE_NAME_TOKEN_RE = /(?<![\w.`])(t[1-3]|o|p)(?![\w`])/g;

/**
 * 表の名前の書き方。SQL の中の表の名前（列の修飾に使う名前も）をすべて書き換える。
 * expected は、解析結果の表の名前（TableRef.table）として出るはずの名前
 */
interface Naming {
  name: string;
  rename: (table: string) => string;
  expected: (table: string) => string;
}

export const NAMINGS: readonly Naming[] = [
  { name: 'そのままの名前', rename: (table) => table, expected: (table) => table },
  // MySQL では db.tbl.col と書ける（MySQL 8.4 リファレンス 11.2.2 Identifier Qualifiers）
  { name: 'データベース名付き', rename: (table) => `s.${table}`, expected: (table) => table },
  { name: 'バッククォートで囲んだ名前', rename: (table) => `\`${table}\``, expected: (table) => table },
  { name: '日本語の名前', rename: (table) => `売上_${table}`, expected: (table) => `売上_${table}` },
  // バッククォートの中の文字を SQL の一部と読み違えないか（括弧・カンマ・句の語・ほかの表の名前と「.」）。
  // SET の項目の区切りを探すループが、バッククォートの中の WHERE や括弧で止まっていた
  {
    name: '括弧・カンマ・句の語を含むバッククォートの名前',
    rename: (table) => `\`${table} (o.a), where\``,
    expected: (table) => `${table} (o.a), where`,
  },
];

function applyNaming(sql: string, naming: Naming): string {
  return sql.replace(TABLE_NAME_TOKEN_RE, (table) => naming.rename(table));
}

/**
 * 位置 × 問い合わせの形 × 括弧の書き方 × 名前の書き方 の組み合わせ（MySQL で書けないものは除く）。
 * namings を省くと、そのままの名前だけで作る
 */
export function buildCombinedSqlCases(namings: readonly Naming[] = NAMINGS.slice(0, 1)): CombinedSqlCase[] {
  const cases: CombinedSqlCase[] = [];
  for (const naming of namings) {
    for (const position of POSITIONS) {
      for (const inner of INNER_FORMS) {
        if (position.needsSingleColumn && !inner.singleColumn) continue;
        for (const wrapping of WRAPPINGS) {
          // 集合演算でない形は、括弧を重ねる書き方を試さない（括弧 1 組だけ）
          if (!inner.setOperation && wrapping !== WRAPPINGS[0]) continue;
          const q = wrapping.wrap(inner);
          if (q == null) continue;
          if (position.forbidsLimit && hasLimit(q)) continue;
          cases.push({
            name: `${position.name} / ${inner.name} / ${wrapping.name} / ${naming.name}`,
            sql: applyNaming(position.build(q), naming),
            expectedTables: [...new Set([...position.tables, ...inner.tables])].map((table) => naming.expected(table)),
          });
        }
      }
    }
  }
  return cases;
}
