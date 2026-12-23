import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  DDL_ALLOW_INVALID_DATES_SAMPLES,
  DDL_ERROR_SAMPLES,
  DDL_INVALID_SAMPLES,
  DDL_NO_ERROR_SAMPLES,
  DDL_NON_STANDARD_KEY_SAMPLES,
  DDL_STRICT_MODE_SAMPLES,
  DDL_VALID_SAMPLES,
  INNODB_STRICT_MODE_SAMPLES,
} from './fixtures/ddl-samples';
import { buildCombinedSqlCases, NAMINGS } from './fixtures/sql-combinations';
import {
  QUERY_GRAMMAR_INVALID,
  QUERY_GRAMMAR_VALID,
  QUERY_NO_PROBLEMS,
  QUERY_PROBLEM_COLUMNS,
  QUERY_PROBLEM_TABLES,
  QUERY_PROBLEMS,
} from './fixtures/query-grammar-samples';
import { SQL_TEST_CASES } from './fixtures/sql-cases';
import { SQL_MODE_CASES, SQL_MODE_TABLES } from './fixtures/sql-mode-cases';
import { SYNTAX_SAMPLES } from './fixtures/syntax-samples';
import { parseDdl } from './ddl-parser';
import { storedTypeLabel } from './ddl-effect';
import { parseMySqlQuery } from './parser';

/**
 * テストで「MySQL で書ける」とした SQL を、本物の MySQL 8.4 に通して確かめる。
 * これまで、MySQL では書けない SQL（FULL JOIN など）を、ケース集に成功する SQL として載せていたことがある。
 * 開発のときだけ使う（npm run check:mysql）。Docker の MySQL 8.4 を起動し、その中の mysql クライアントで実行する。
 * 配布物は外部と通信しない。この確認は配布物に入らない
 */
// どのテストも同じ名前のデータベースを作り直すので、-t で分けて同時に実行するときは、MYSQL_CHECK_CONTAINER で別のコンテナを使う
const CONTAINER = process.env.MYSQL_CHECK_CONTAINER ?? 'query-visualizer-mysql84';
// npm run check:mysql で実行したときだけ動かす（npm test では飛ばす）
const enabled = process.env.npm_lifecycle_event === 'check:mysql' || process.env.MYSQL_CHECK === '1';

function docker(args: string[], input?: string) {
  return spawnSync('docker', args, { input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function ensureMySql(): void {
  const running = docker(['inspect', '-f', '{{.State.Running}}', CONTAINER]);
  if (running.stdout.trim() === 'false') {
    // 前に作ったコンテナが止まっているだけなら、起動し直す（作り直すより速い）
    docker(['start', CONTAINER]);
  } else if (running.stdout.trim() !== 'true') {
    const started = docker(['run', '-d', '--name', CONTAINER, '-e', 'MYSQL_ROOT_PASSWORD=pw', '-e', 'MYSQL_DATABASE=s', 'mysql:8.4']);
    if (started.status !== 0) throw new Error(`MySQL のコンテナを起動できません: ${started.stderr}`);
  }
  // 起動の直後は、初期化が終わるまで接続できない
  for (let attempt = 0; attempt < 90; attempt += 1) {
    if (docker(['exec', CONTAINER, 'mysql', '-uroot', '-ppw', '-e', 'SELECT 1', 's']).status === 0) return;
    spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 2000)']);
  }
  throw new Error('MySQL に接続できません');
}

interface Statement {
  name: string;
  sql: string;
}

/**
 * 文を 1 つずつ実行し、エラーになった文と、そのエラーを返す。
 * 文は 1 行ずつ空行で区切って渡し、mysql クライアントのエラーの行番号から、どの文かを決める
 */
function runStatements(setup: string[], statements: Statement[]): { name: string; sql: string; error: string }[] {
  const lines: string[] = [...setup];
  const ranges: { start: number; end: number; statement: Statement }[] = [];
  for (const statement of statements) {
    const start = lines.length + 1;
    // 前後の「;」はクライアントの文の区切りなので外し、文の終わりに 1 つだけ付ける。
    // 「;」は行を分けて書く（最後の行が -- のコメントだと、同じ行の「;」はコメントの一部になり、次の文とつながる）
    lines.push(...statement.sql.trim().replace(/^(?:;\s*)+/, '').replace(/;\s*$/, '').split('\n'), ';');
    ranges.push({ start, end: lines.length, statement });
  }
  // 最後まで実行したことの印。mysql クライアントを起動できなかったときや途中で止まったときに、エラーが無いことを成功と取り違えない
  lines.push("SELECT '@@END';");
  const result = docker(
    ['exec', '-i', CONTAINER, 'mysql', '-uroot', '-ppw', '--default-character-set=utf8mb4', '--force', '-N', 's'],
    lines.join('\n'),
  );
  if (!result.stdout?.includes('@@END')) throw new Error(`mysql クライアントが最後の文まで実行していません: ${result.error ?? result.stderr}`);
  const failures: { name: string; sql: string; error: string }[] = [];
  for (const match of result.stderr.matchAll(/^ERROR (\d+) \(\w+\) at line (\d+): (.*)$/gm)) {
    const line = Number(match[2]);
    const range = ranges.find((r) => r.start <= line && line <= r.end);
    failures.push({ name: range?.statement.name ?? `${line} 行目`, sql: range?.statement.sql ?? '', error: `${match[1]}: ${match[3]}` });
  }
  return failures;
}

/** 構文の誤りを表す MySQL のエラー番号（表や列が無いだけのエラーは除く） */
const SYNTAX_ERROR_CODES = new Set([
  '1064', // ER_PARSE_ERROR
  '1221', // ER_WRONG_USAGE（UNION と ORDER BY の組み合わせなど）
  '1235', // ER_NOT_SUPPORTED_YET
  '1248', // ER_DERIVED_MUST_HAVE_ALIAS
]);

/**
 * このツールのエラー文のうち、SQL の書き方の誤りとして直し方を案内するもの（構文を解釈できない、括弧が閉じていない、
 * 項目が抜けている、MySQL に無い書き方、全角の文字）。未対応と書いたものは除く
 */
const SYNTAX_CLAIM_RE = /構文を解釈できません|閉じていません|がありません|MySQL にありません|全角/;
const UNSUPPORTED_RE = /未対応|対応していません|のみ対応/;

describe.skipIf(!enabled)('本物の MySQL 8.4 で確かめる', () => {
  it('SQL の部品の組み合わせは、どれもエラーなく実行できる', () => {
    ensureMySql();
    // 名前の書き方ごとの、SQL に書いた表の名前（データベース名付きの s.t1 は、接続先のデータベース s の t1）
    const tables = ['t1', 't2', 't3', 'o', 'p'];
    const setup = [...new Set(NAMINGS.flatMap((naming) => tables.map((table) => naming.rename(table))))].flatMap((name) => [
      `DROP TABLE IF EXISTS ${name};`,
      `CREATE TABLE ${name} (a INT, b INT, c INT, k INT, v INT, id INT);`,
    ]);
    const statements = buildCombinedSqlCases(NAMINGS).map(({ name, sql }) => ({ name, sql }));
    const failures = runStatements(setup, statements);
    expect(failures.map((f) => `${f.name}\n    ${f.sql}\n    → ${f.error}`)).toEqual([]);
  }, 600_000);

  it('ケース集で成功するとした SQL と、構文の見本は、MySQL で構文の誤りにならない', () => {
    ensureMySql();
    const statements = [
      ...SQL_TEST_CASES.filter((c) => c.expectSuccess).map(({ name, sql }) => ({ name, sql })),
      ...SYNTAX_SAMPLES.map(({ name, sql }) => ({ name: `見本: ${name}`, sql })),
    ];
    const failures = runStatements([], statements).filter((f) => SYNTAX_ERROR_CODES.has(f.error.split(':')[0]!));
    expect(failures.map((f) => `${f.name}\n    ${f.sql}\n    → ${f.error}`)).toEqual([]);
  }, 600_000);

  // 逆向きの確認。このツールが「構文を解釈できません」のように SQL の誤りとして案内した SQL を、MySQL が構文の誤りにしないなら、
  // 正しい SQL を直すように案内している（読めないなら「未対応」と書く。LOG ERRORS や EXCEPT ALL で起きていた）。
  // MySQL のエラーが表や列が無いことだけなら、構文は受け付けている
  it('このツールが構文の誤りとして案内した SQL は、MySQL でも構文の誤りになる', () => {
    ensureMySql();
    const corpus = [...SQL_TEST_CASES, ...SYNTAX_SAMPLES.map(({ name, sql }) => ({ name: `見本: ${name}`, sql }))];
    const claimed = corpus.flatMap(({ name, sql }, index) => {
      const result = parseMySqlQuery(sql);
      if (result.success || !SYNTAX_CLAIM_RE.test(result.error.message) || UNSUPPORTED_RE.test(result.error.message)) return [];
      // 閉じていない文字列やコメントは、MySQL でも誤り。mysql クライアントに渡すと、後ろの文まで文字列の中身として読む
      if (/で始まる.*が閉じていません/.test(result.error.message)) return [];
      return [{ name: `${index}: ${name}`, sql, message: result.error.message }];
    });
    const errors = new Map(runStatements([], claimed).map((f) => [f.name, f.error]));
    const accepted = claimed.filter((statement) => {
      const error = errors.get(statement.name);
      return error === undefined || !SYNTAX_ERROR_CODES.has(error.split(':')[0]!);
    });
    expect(
      accepted.map((s) => `${s.name}\n    ${s.sql}\n    → このツール: ${s.message}\n    → MySQL: ${errors.get(s.name) ?? 'エラーなし'}`),
    ).toEqual([]);
  }, 600_000);

  // 構文を調べる処理（query-grammar.ts）の見本。書けるとした SQL を MySQL が構文の誤りにせず、書けないとした SQL を誤りにすることを確かめる
  it('構文を調べる処理の見本は、MySQL の判定と同じになる', () => {
    ensureMySql();
    const codes = new Set([...SYNTAX_ERROR_CODES, '3667', '3954']);
    // 1235 は構文には合うが、MySQL 8.4 がまだ実行できない書き方
    codes.delete('1235');
    const statements = [
      ...QUERY_GRAMMAR_VALID.map((sql, index) => ({ name: `書ける ${index}`, sql })),
      ...QUERY_GRAMMAR_INVALID.map((sql, index) => ({ name: `書けない ${index}`, sql })),
    ];
    const errors = new Map(runStatements([], statements).map((f) => [f.name, f.error]));
    const mismatched = statements.filter(({ name }) => codes.has(errors.get(name)?.split(':')[0] ?? '') !== name.startsWith('書けない'));
    expect(mismatched.map((s) => `${s.name}\n    ${s.sql}\n    → MySQL: ${errors.get(s.name) ?? 'エラーなし'}`)).toEqual([]);
  }, 600_000);

  it('必ずエラーになるとした SQL は同じ番号のエラーになり、似ていて実行できる SQL はエラーにならない', () => {
    ensureMySql();
    // sql_mode を空にしても同じエラーになる（ONLY_FULL_GROUP_BY などによらない）ことを、両方で確かめる
    for (const mode of ['DEFAULT', "''"]) {
      const setup = [
        'DROP DATABASE IF EXISTS q_check; DROP DATABASE IF EXISTS other; CREATE DATABASE q_check; CREATE DATABASE other; USE q_check;',
        ...QUERY_PROBLEM_TABLES.map((table) => `CREATE TABLE ${table} (${QUERY_PROBLEM_COLUMNS});`),
        `SET SESSION sql_mode = ${mode};`,
      ];
      const use = (sql: string) => sql.replace(/\bs\./g, 'q_check.');
      const statements = [
        ...QUERY_PROBLEMS.map(({ sql, code }, index) => ({ name: `${code}: ${index}`, sql: use(sql) })),
        ...QUERY_NO_PROBLEMS.map((sql, index) => ({ name: `エラーなし: ${index}`, sql: use(sql) })),
        { name: 'エラーなし: 後片付け', sql: 'SET SESSION sql_mode = DEFAULT; DROP DATABASE q_check; DROP DATABASE other' },
      ];
      const errors = new Map(runStatements(setup, statements).map((f) => [f.name, f.error]));
      const mismatched = statements.filter(({ name }) => (errors.get(name)?.split(':')[0] ?? 'エラーなし') !== name.split(':')[0]);
      expect(mismatched.map((s) => `${s.name}\n    ${s.sql}\n    → MySQL: ${errors.get(s.name) ?? 'エラーなし'}`)).toEqual([]);
    }
  }, 600_000);

  // このツールは sql_mode を変えると書ける SQL をエラーにしない（fixtures/sql-mode-cases.ts）。
  // 一覧の SQL が、既定の sql_mode ではエラーになり、そのモードでは実行できることを確かめる
  it('sql_mode を変えると書ける SQL は、既定ではエラーになり、そのモードでは実行できる', () => {
    ensureMySql();
    const setup = ['DROP TABLE IF EXISTS g1, g2, t;', ...SQL_MODE_TABLES.map((sql) => `${sql};`)];
    const statements: Statement[] = [];
    SQL_MODE_CASES.forEach(({ sql, add, remove }, index) => {
      // 「\」で終わる文字列は、既定では閉じず、後ろの文まで文字列として読むので、既定では実行しない
      if (add !== 'NO_BACKSLASH_ESCAPES') {
        statements.push({ name: `${index}: 既定に戻す`, sql: 'SET SESSION sql_mode = DEFAULT' }, { name: `${index}: 既定`, sql });
      }
      const mode = add ? `CONCAT(@@GLOBAL.sql_mode, ',${add}')` : `REPLACE(@@GLOBAL.sql_mode, '${remove}', '')`;
      statements.push({ name: `${index}: モードを変える`, sql: `SET SESSION sql_mode = ${mode}` }, { name: `${index}: ${add ?? `${remove} を外す`}`, sql });
    });
    statements.push({ name: '既定に戻す', sql: 'SET SESSION sql_mode = DEFAULT' });
    const errors = new Map(runStatements(setup, statements).map((f) => [f.name, f.error]));
    const mismatched = statements.filter(({ name }) => {
      if (/: (?:既定に戻す|モードを変える)$|^既定に戻す$/.test(name)) return errors.has(name);
      return name.endsWith(': 既定') ? !errors.has(name) : errors.has(name);
    });
    expect(mismatched.map((s) => `${s.name}\n    ${s.sql}\n    → MySQL: ${errors.get(s.name) ?? 'エラーなし'}`)).toEqual([]);
  }, 600_000);
  // DDL の見本（fixtures/ddl-samples.ts）。見本ごとに空のデータベースで実行する
  it('DDL の見本のうち、実行できるとしたものは実行でき、誤りとしたものは構文の誤りになる', () => {
    ensureMySql();
    const reset = 'DROP DATABASE IF EXISTS ddl_check; CREATE DATABASE ddl_check; USE ddl_check; SET foreign_key_checks = 0';
    const statements: Statement[] = [];
    DDL_VALID_SAMPLES.forEach(({ name, sql, setup }, index) => {
      statements.push({ name: `${index}: 準備`, sql: setup ? `${reset}; ${setup}` : reset }, { name: `${index}: ${name}`, sql });
    });
    DDL_INVALID_SAMPLES.forEach(({ name, sql, setup }, index) => {
      statements.push({ name: `誤り ${index}: 準備`, sql: setup ? `${reset}; ${setup}` : reset }, { name: `誤り ${index}: ${name}`, sql });
    });
    statements.push({ name: '後片付け', sql: 'DROP DATABASE IF EXISTS ddl_check; DROP DATABASE IF EXISTS ddl_other' });
    const errors = new Map(runStatements([], statements).map((f) => [f.name, f.error]));
    const mismatched = statements.filter(({ name }) => {
      if (name.endsWith(': 準備') || name === '後片付け') return errors.has(name);
      const error = errors.get(name);
      const invalid = /^誤り (\d+):/.exec(name);
      return invalid ? error?.split(':')[0] !== (DDL_INVALID_SAMPLES[Number(invalid[1])]!.code ?? '1064') : error !== undefined;
    });
    expect(mismatched.map((s) => `${s.name}\n    ${s.sql}\n    → MySQL: ${errors.get(s.name) ?? 'エラーなし'}`)).toEqual([]);
  }, 600_000);

  // ddl-schema.ts が MySQL のエラーを予測する DDL。sql_mode で変わらないものだけを予測するので、既定と空の両方で確かめる
  it.each(['', "SET sql_mode = ''; "])('エラーを予測した DDL は、そのエラーになり、予測しなかった DDL は実行できる（%s）', (mode) => {
    ensureMySql();
    // 一時表は DROP DATABASE では消えず、接続の終わりまで残るので、先に消す。SET SESSION の設定も残るので、既定に戻す
    const reset = `DROP TEMPORARY TABLE IF EXISTS ddl_check.z, ddl_check.y; DROP DATABASE IF EXISTS ddl_check; CREATE DATABASE ddl_check; USE ddl_check; SET SESSION restrict_fk_on_non_standard_key = DEFAULT; ${mode}SELECT 1`;
    const statements: Statement[] = [];
    DDL_ERROR_SAMPLES.forEach(({ sql, code }, index) => {
      const parts = sql.split(/;\s*/);
      statements.push({ name: `${index}: 準備`, sql: [reset, ...parts.slice(0, -1)].join('; ') });
      statements.push({ name: `${index}: ERROR ${code}`, sql: parts[parts.length - 1]! });
    });
    DDL_NO_ERROR_SAMPLES.forEach((sql, index) => {
      statements.push({ name: `エラーなし ${index}`, sql: `${reset}; ${sql}` });
    });
    DDL_NON_STANDARD_KEY_SAMPLES.forEach((sql, index) => {
      const parts = sql.split(/;\s*/);
      statements.push({ name: `既定の設定 ${index}: 準備`, sql: [reset, ...parts.slice(0, -1)].join('; ') });
      statements.push({ name: `既定の設定 ${index}: ERROR 6125`, sql: parts[parts.length - 1]! });
      // restrict_fk_on_non_standard_key を OFF にすると作れる（このツールがエラーと決めない理由）
      statements.push({
        name: `設定を変えたとき ${index}`,
        sql: [reset, 'SET SESSION restrict_fk_on_non_standard_key = OFF', ...parts].join('; '),
      });
    });
    statements.push({ name: '後片付け', sql: 'DROP DATABASE IF EXISTS ddl_check' });
    const errors = new Map(runStatements([], statements).map((f) => [f.name, f.error]));
    const mismatched = statements.filter(({ name }) => {
      const error = errors.get(name);
      const expected = /: ERROR (\d+)$/.exec(name)?.[1];
      return expected ? error?.split(':')[0] !== expected : error !== undefined;
    });
    expect(mismatched.map((s) => `${s.name}\n    ${s.sql}\n    → MySQL: ${errors.get(s.name) ?? 'エラーなし'}`)).toEqual([]);
  }, 600_000);

  it('既定の sql_mode ではエラーになると注意した DDL は、sql_mode を空にすると実行できる', () => {
    ensureMySql();
    const reset = 'DROP DATABASE IF EXISTS ddl_check; CREATE DATABASE ddl_check; USE ddl_check';
    const statements: Statement[] = [];
    DDL_STRICT_MODE_SAMPLES.forEach(({ sql, code }, index) => {
      const parts = sql.split(/;\s*/);
      statements.push({ name: `${index}: 準備`, sql: [reset, 'SET sql_mode = DEFAULT', ...parts.slice(0, -1)].join('; ') });
      statements.push({ name: `${index}: ERROR ${code}`, sql: parts[parts.length - 1]! });
      statements.push({ name: `sql_mode を空にしたとき ${index}`, sql: [reset, "SET sql_mode = ''", ...parts].join('; ') });
    });
    statements.push({ name: '後片付け', sql: 'SET sql_mode = DEFAULT; DROP DATABASE IF EXISTS ddl_check' });
    const errors = new Map(runStatements([], statements).map((f) => [f.name, f.error]));
    const mismatched = statements.filter(({ name }) => {
      const error = errors.get(name);
      const expected = /: ERROR (\d+)$/.exec(name)?.[1];
      return expected ? error?.split(':')[0] !== expected : error !== undefined;
    });
    expect(mismatched.map((s) => `${s.name}\n    ${s.sql}\n    → MySQL: ${errors.get(s.name) ?? 'エラーなし'}`)).toEqual([]);
  }, 600_000);

  it('型の別名は、表の定義タブに添える型で MySQL が列を作る', () => {
    ensureMySql();
    const columns = [
      'BOOL', 'BOOLEAN', 'SERIAL', 'INT1', 'INT2', 'INT3', 'MIDDLEINT', 'INTEGER', 'INT4', 'INT8', 'INTEGER(5)', 'INT(11)', 'INT(5) ZEROFILL',
      'DEC', 'DEC(5)', 'NUMERIC(7,2)', 'FIXED', 'DECIMAL(6)', 'FLOAT4', 'FLOAT8', 'DOUBLE PRECISION', 'DOUBLE PRECISION(8,3)',
      'CHARACTER', 'CHARACTER(4)', 'NCHAR(3)', 'NATIONAL CHAR(2)', 'NATIONAL CHARACTER', 'VARCHARACTER(5)', 'NVARCHAR(5)', 'CHARACTER VARYING(6)',
      'CHAR VARYING(6)', 'NCHAR VARYING(3)', 'NCHAR VARCHAR(3)', 'NATIONAL VARCHAR(5)', 'NATIONAL CHAR VARYING(5)', 'NATIONAL CHARACTER VARYING(5)',
      'LONG', 'LONG VARCHAR', 'LONG VARBINARY', 'VARCHAR(10) CHARACTER SET binary', 'CHAR(3) CHARSET binary', 'CHAR CHARSET binary',
      'TINYTEXT CHARSET binary', 'TEXT CHARSET binary', 'MEDIUMTEXT CHARSET binary', 'LONGTEXT CHARSET binary', 'BINARY', 'VARCHAR(5)', 'TEXT',
      'BLOB(100)', 'BLOB(256)', 'BLOB(65536)', 'BLOB(16777216)', 'TEXT(63) CHARSET utf8mb4', 'TEXT(64) CHARSET utf8mb4', 'TEXT(255) CHARSET latin1',
      'TEXT(256) CHARSET latin1', 'TEXT(86) CHARSET utf8mb3', 'TEXT(10) CHARSET binary',
    ];
    const sql = `CREATE TABLE z (${columns.map((type, i) => `c${i} ${type}`).join(', ')})`;
    const parsed = parseDdl(sql).statements[0]!;
    if (parsed.kind !== 'createTable') throw new Error('CREATE TABLE ではありません');
    const query = `SELECT column_type FROM information_schema.columns WHERE table_schema = 'ddl_check' AND table_name = 'z' ORDER BY ordinal_position`;
    const result = docker(
      ['exec', '-i', CONTAINER, 'mysql', '-uroot', '-ppw', '-N'],
      `DROP DATABASE IF EXISTS ddl_check; CREATE DATABASE ddl_check; USE ddl_check; ${sql}; ${query}; DROP DATABASE ddl_check;`,
    );
    const actual = result.stdout.trim().split('\n');
    // information_schema の型は小文字で、ENUM などの値も入る。ここでは名前と括弧の数だけを比べる
    const expected = parsed.columns.map((column) => {
      const { type } = column;
      return (storedTypeLabel(type) ?? (type.params.length > 0 ? `${type.name}(${type.params.join(',')})` : type.name)).toLowerCase();
    });
    // 整数の表示幅（INT(11) の 11）は MySQL 8.4 では残らないが、書いたとおりに見せて、添える型は出さない。ZEROFILL は UNSIGNED も付く
    const normalize = (text: string) => text.replace(/ (?:unsigned )?zerofill$/, '').replace(/^((?:tiny|small|medium|big)?int)\(\d+\)$/, '$1');
    expect(actual.map(normalize)).toEqual(expected.map(normalize));
  }, 600_000);

  it('文字セットを書かない列の索引と 1 行の大きさは、データベースの既定の文字セットで決まる', () => {
    ensureMySql();
    // このツールは注意だけを出す（エラーとは決めない）。既定の utf8mb4 のデータベースではエラーになり、latin1 なら作れる
    const run = (charset: string, sql: string) =>
      docker(
        ['exec', '-i', CONTAINER, 'mysql', '-uroot', '-ppw'],
        `DROP DATABASE IF EXISTS ddl_check; CREATE DATABASE ddl_check${charset}; USE ddl_check; ${sql}; DROP DATABASE ddl_check;`,
      ).stderr;
    expect(run('', 'CREATE TABLE z (a VARCHAR(800), UNIQUE (a))')).toContain('ERROR 1071');
    expect(run(' CHARACTER SET latin1', 'CREATE TABLE z (a VARCHAR(800), UNIQUE (a))')).not.toContain('ERROR');
    // 1 行の大きさも同じ（ERROR 1118）
    expect(run('', 'CREATE TABLE z (a VARCHAR(16000), b VARCHAR(400))')).toContain('ERROR 1118');
    expect(run(' CHARACTER SET latin1', 'CREATE TABLE z (a VARCHAR(16000), b VARCHAR(400))')).not.toContain('ERROR');
  }, 600_000);

  it('innodb_strict_mode で変わる表のオプションは、ON ならそのエラーになり、OFF なら実行できる', () => {
    ensureMySql();
    // sql_mode では変わらないので、このツールは注意だけを出す。一時表は接続の終わりまで残るので、接続ごとに実行する
    const run = (setting: string, sql: string) =>
      docker(
        ['exec', '-i', CONTAINER, 'mysql', '-uroot', '-ppw'],
        `DROP DATABASE IF EXISTS ddl_check; CREATE DATABASE ddl_check; USE ddl_check; ${setting}${sql}; DROP DATABASE ddl_check;`,
      ).stderr.replace(/.*Using a password.*\n/, '');
    const mismatched = INNODB_STRICT_MODE_SAMPLES.flatMap(({ sql, code }) => {
      const strict = run("SET sql_mode = ''; ", sql);
      const relaxed = run('SET innodb_strict_mode = OFF; ', sql);
      return strict.includes(`ERROR ${code}`) && !relaxed.includes('ERROR') ? [] : [`${sql}\n    ON: ${strict}\n    OFF: ${relaxed}`];
    });
    expect(mismatched).toEqual([]);
  }, 600_000);

  it('その月に無い日の既定値は、どちらの sql_mode でもエラーになり、ALLOW_INVALID_DATES を入れると作れる', () => {
    ensureMySql();
    const run = (setting: string, sql: string) =>
      docker(
        ['exec', '-i', CONTAINER, 'mysql', '-uroot', '-ppw'],
        `DROP DATABASE IF EXISTS ddl_check; CREATE DATABASE ddl_check; USE ddl_check; ${setting}${sql}; DROP DATABASE ddl_check;`,
      ).stderr;
    const mismatched = DDL_ALLOW_INVALID_DATES_SAMPLES.filter(
      (sql) => !run('', sql).includes('ERROR 1067') || !run("SET sql_mode = ''; ", sql).includes('ERROR 1067') || run("SET sql_mode = 'ALLOW_INVALID_DATES'; ", sql).includes('ERROR'),
    );
    expect(mismatched).toEqual([]);
  }, 600_000);

  it('DDL の見本は、このツールでも実行できるものと誤りのものに分かれる', () => {
    for (const { sql } of DDL_VALID_SAMPLES) expect(() => parseDdl(sql)).not.toThrow();
    for (const { sql } of DDL_INVALID_SAMPLES) expect(() => parseDdl(sql)).toThrow();
  });
});
