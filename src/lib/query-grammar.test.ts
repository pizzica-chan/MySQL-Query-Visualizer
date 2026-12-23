import { describe, expect, it } from 'vitest';
import { QUERY_GRAMMAR_INVALID, QUERY_GRAMMAR_VALID, QUERY_NO_PROBLEMS, QUERY_PROBLEMS } from './fixtures/query-grammar-samples';
import { SQL_TEST_CASES } from './fixtures/sql-cases';
import { buildCombinedSqlCases, NAMINGS } from './fixtures/sql-combinations';
import { SQL_MODE_CASES } from './fixtures/sql-mode-cases';
import { SYNTAX_SAMPLES } from './fixtures/syntax-samples';
import { parseMySqlQuery } from './parser';
import { checkQueryGrammar } from './query-grammar';

/** 構文の誤りなら、その位置から後ろの SQL と説明。誤りでなければ status */
function outcome(sql: string): string {
  const result = checkQueryGrammar(sql);
  if (result.status !== 'invalid') return result.status;
  return `${result.error.ended ? '（終わり）' : sql.slice(result.error.span.start)}${result.error.message ? ` … ${result.error.message}` : ''}`;
}

describe('checkQueryGrammar', () => {
  it.each(QUERY_GRAMMAR_VALID)('MySQL で書ける: %s', (sql) => {
    expect(outcome(sql)).toBe('valid');
  });

  it.each(QUERY_GRAMMAR_INVALID)('MySQL で書けない: %s', (sql) => {
    expect(checkQueryGrammar(sql).status).toBe('invalid');
  });

  it('共有のケース集・構文の見本・部品の組み合わせのうち、MySQL で書ける SQL を誤りとしない', () => {
    const statements = [
      ...SQL_TEST_CASES.filter((c) => c.expectSuccess),
      ...SYNTAX_SAMPLES,
      ...SQL_MODE_CASES,
      ...buildCombinedSqlCases(NAMINGS),
    ];
    expect(statements.filter(({ sql }) => checkQueryGrammar(sql).status === 'invalid').map(({ sql }) => `${sql} → ${outcome(sql)}`)).toEqual([]);
  });

  it.each([
    ['SELECT a FROM t WHERE a IS 1', '1 … IS の後ろに書けるのは NULL・TRUE・FALSE・UNKNOWN（と、その前の NOT）だけです。値を比べるなら = で書いてください'],
    ['SELECT a FROM t WHERE a IN 1', '1 … IN の後ろの値やサブクエリは、括弧で囲みます。例: a IN (1, 2)'],
    ['SELECT a FROM t WHERE a = SELECT 1', 'SELECT 1 … サブクエリは括弧で囲みます。例: (SELECT …)'],
    ["SELECT a FROM 't'", "'t' … 表の名前を文字列で書いています。名前はバッククォートで囲みます（例: `表`）"],
    ['SELECT a FROM t LEFT JOIN u', '（終わり） … LEFT JOIN と RIGHT JOIN には、ON か USING の条件が要ります'],
    ['SELECT a FROM (SELECT 1)', '（終わり） … 派生テーブル（FROM の括弧の中の問い合わせ）には別名が要ります。例: (SELECT …) AS d'],
    ['SELECT COUNT(a, b) FROM t', ', b) FROM t … COUNT に 2 つ以上の列を書けるのは、COUNT(DISTINCT a, b) の形だけです'],
    ["SELECT GROUP_CONCAT(a ORDER BY a ',') FROM t", "',') FROM t … 区切りの文字列は SEPARATOR の後ろに書きます。例: GROUP_CONCAT(a SEPARATOR ',')"],
    ['SELECT IF(a, b) FROM t', ') FROM t … 引数が足りません（引数は 3 個）'],
    ['SELECT DATE(a, b) FROM t', ', b) FROM t … 引数が多すぎます（引数は 1 個）'],
    ['SELECT ROW_NUMBER() FROM t', 'FROM t … ROW_NUMBER はウィンドウ関数なので、後ろに OVER (…) が要ります'],
    ['SELECT a, * FROM t', '* FROM t … 「*」は SELECT の最初にだけ書けます。ほかの列の後ろに書くときは「表.*」と書いてください'],
    ['UPDATE t SET a = 1 LIMIT 1, 2', ', 2 … UPDATE と DELETE の LIMIT には行の数だけを書きます。読み飛ばす行の数は書けません'],
    ['SELECT a FROM t GROUP BY a DESC', 'DESC … MySQL 8.0 からは GROUP BY に ASC と DESC を書けません。並べ替えは ORDER BY に書いてください'],
    ['SELECT a FROM t ORDER BY a a', 'a'],
  ])('%s は、位置と原因を示す', (sql, expected) => {
    expect(outcome(sql)).toBe(expected);
  });

  it('SELECT・UPDATE・DELETE などで始まらない SQL、複数の文、閉じていない文字列は調べない', () => {
    for (const sql of ['INSERT INTO t VALUES (1)', 'SELECT 1; SELECT 2', "SELECT 'a", '', 'SELECT /* a']) {
      expect(outcome(sql)).toBe('unknown');
    }
  });

  it('引用符の前に \\ のある SQL は、NO_BACKSLASH_ESCAPES で字句の区切りが変わるので、誤りとしない', () => {
    expect(outcome("SELECT 'a\\' OR 'b' FROM t")).toBe('unknown');
  });

  it('括弧を何千も重ねた SQL でも止まらない', () => {
    expect(['valid', 'unknown']).toContain(outcome(`SELECT ${'('.repeat(20000)}1${')'.repeat(20000)}`));
  });
});

/** 必ずエラーになる所の SQL と説明。無ければ「なし」 */
function problem(sql: string): string {
  const result = checkQueryGrammar(sql);
  if (result.status !== 'valid') return result.status;
  return result.problem ? `${sql.slice(result.problem.span.start, result.problem.span.end)} … ${result.problem.message}` : 'なし';
}

describe('構文には合うが、必ずエラーになる SQL', () => {
  it.each(QUERY_PROBLEMS)('ERROR $code: $sql', ({ sql, code }) => {
    expect(problem(sql)).toContain(`ERROR ${code}`);
  });

  it.each(QUERY_NO_PROBLEMS)('エラーとしない: %s', (sql) => {
    expect(problem(sql)).toBe('なし');
  });

  it('共有のケース集・構文の見本・部品の組み合わせのうち、MySQL で書ける SQL を誤りとしない', () => {
    const statements = [...SQL_TEST_CASES.filter((c) => c.expectSuccess), ...SYNTAX_SAMPLES, ...SQL_MODE_CASES, ...buildCombinedSqlCases(NAMINGS)];
    expect(statements.filter(({ sql }) => problem(sql).includes('ERROR')).map(({ sql }) => `${sql} → ${problem(sql)}`)).toEqual([]);
  });

  it.each([
    ['SELECT a FROM t WHERE a = (SELECT a, b FROM u)', 'a = (SELECT a, b FROM u) … 比べる値の列の数が違います（左は 1 列、右は 2 列）。MySQL はエラーにします（ERROR 1241）'],
    ['SELECT a, b FROM t UNION SELECT a FROM u', 'SELECT a FROM u … UNION の前後で列の数が違います（前は 2 列、後ろは 1 列）。MySQL はエラーにします（ERROR 1222）'],
    ['SELECT 1 FROM t a JOIN u a ON a.id = a.id', 'u a … 「a」という名前の表を、同じ FROM の中で 2 回使っています。MySQL はエラーにするので（ERROR 1066）、違う別名を付けてください'],
    ['DELETE t FROM t x JOIN u ON u.id = x.id', 't … 削除する表「t」が FROM の表にありません。「t」には別名「x」を付けているので、別名で書いてください。MySQL はエラーにします（ERROR 1109）'],
    ['UPDATE t x SET t.a = 1', 't … UPDATE の表に「t」がありません。「t」には別名「x」を付けているので、別名で書いてください。MySQL はエラーにします（ERROR 1054）'],
  ])('%s は、位置と原因を示す', (sql, expected) => {
    expect(problem(sql)).toBe(expected);
  });

  it('SQL パーサーが読める SQL でも読めない SQL でも、その誤りを伝える', () => {
    for (const sql of ['SELECT a FROM t WHERE a IN (SELECT a FROM u LIMIT 1)', 'SELECT 1 FROM (SELECT a, b FROM t) d (x)']) {
      const result = parseMySqlQuery(sql);
      expect(!result.success && result.error.message).toMatch(/ERROR \d+/);
    }
  });

  it('使わない WITH の中の誤りは、MySQL が調べないので、誤りとしない', () => {
    expect(problem('WITH c AS (SELECT a, a FROM t), d AS (SELECT * FROM c) SELECT 1')).toBe('なし');
    expect(problem('WITH c AS (SELECT a, a FROM t), d AS (SELECT * FROM c) SELECT 1 FROM d')).toContain('ERROR 1060');
  });
});

describe('SQL パーサーの結果と MySQL の構文の突き合わせ', () => {
  it.each([
    ['SELECT a FROM t WHERE a IS 1', '1 行 28 列: IS の後ろに書けるのは'],
    ['SELECT a FROM t WHERE EXISTS (a)', '1 行 30 列: EXISTS の括弧の中にはサブクエリを書きます'],
    ['SELECT MAX(*) FROM t', '1 行 12 列: 式の中に「*」は書けません'],
    ['SELECT a FROM t USE INDEX (x) u', '1 行 31 列の「u」で構文を解釈できません'],
  ])('SQL パーサーが受け付けても、MySQL で書けない %s はエラーにする', (sql, message) => {
    const result = parseMySqlQuery(sql);
    expect(!result.success && result.error.message).toContain(message);
  });

  it.each([
    "SELECT a FROM t WHERE b IN ('x' 'y')",
    'SELECT a = 1 XOR a IS TRUE FROM t',
    // LIMIT には、ストアドプログラムの引数とローカル変数の名前も書ける
    'SELECT a FROM t LIMIT d, 5',
    "SELECT 1 MEMBER(c -> '$.ids') FROM t",
    'SELECT * FROM t WHERE a = ((SELECT 1 LIMIT 1) UNION (SELECT 2) LIMIT 1)',
    'SELECT a FROM t WHERE a IN ((SELECT a FROM o UNION ALL (SELECT a FROM t2 UNION SELECT a FROM t3)))',
  ])('SQL パーサーが読めなくても、MySQL で書ける %s は、対応していないと書く', (sql) => {
    const result = parseMySqlQuery(sql);
    expect(!result.success && result.error.message).toContain('対応していません');
  });

  it('文字列だけの列や IN の値を、抜けていると取り違えない', () => {
    const literal = parseMySqlQuery("SELECT '!' FROM t WHERE a = 1 AND");
    expect(!literal.success && literal.error.message).toBe('1 行 31 列の「AND」の後ろに条件がありません');
    const left = parseMySqlQuery("SELECT a FROM t WHERE 'x' IN (SELECT a FROM o) AND a = = 1");
    expect(!left.success && left.error.message).toBe('1 行 56 列の「=」で構文を解釈できません');
  });

  it('外側の問い合わせの列を集約する関数は、サブクエリの WHERE に書ける', () => {
    expect(parseMySqlQuery('SELECT a FROM t GROUP BY a HAVING EXISTS (SELECT 1 FROM o WHERE o.a = SUM(t.b))').success).toBe(true);
    expect(parseMySqlQuery('SELECT a FROM t WHERE EXISTS (SELECT 1 FROM o WHERE o.a = SUM(o.b))').success).toBe(false);
  });
});
