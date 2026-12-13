import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { buildCombinedSqlCases, NAMINGS } from './fixtures/sql-combinations';
import { SQL_TEST_CASES } from './fixtures/sql-cases';

/**
 * テストで「MySQL で書ける」とした SQL を、本物の MySQL 8.4 に通して確かめる。
 * これまで、MySQL では書けない SQL（FULL JOIN など）を、ケース集に成功する SQL として載せていたことがある。
 * 開発のときだけ使う（npm run check:mysql）。Docker の MySQL 8.4 を起動し、その中の mysql クライアントで実行する。
 * 配布物は外部と通信しない。この確認は配布物に入らない
 */
const CONTAINER = 'query-visualizer-mysql84';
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
    // 前後の「;」はクライアントの文の区切りなので外し、文の終わりに 1 つだけ付ける
    lines.push(...`${statement.sql.trim().replace(/^(?:;\s*)+/, '').replace(/;\s*$/, '')};`.split('\n'));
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

describe.skipIf(!enabled)('本物の MySQL 8.4 で確かめる', () => {
  it('SQL の部品の組み合わせは、どれもエラーなく実行できる', () => {
    ensureMySql();
    const tables = ['t1', 't2', 't3', 'o', 'p'];
    const setup = [...tables, ...tables.map((t) => `売上_${t}`)].flatMap((name) => [
      `DROP TABLE IF EXISTS \`${name}\`;`,
      `CREATE TABLE \`${name}\` (a INT, b INT, c INT, k INT, v INT, id INT);`,
    ]);
    const statements = buildCombinedSqlCases(NAMINGS).map(({ name, sql }) => ({ name, sql }));
    const failures = runStatements(setup, statements);
    expect(failures.map((f) => `${f.name}\n    ${f.sql}\n    → ${f.error}`)).toEqual([]);
  }, 600_000);

  it('ケース集で成功するとした SQL は、MySQL で構文の誤りにならない', () => {
    ensureMySql();
    const statements = SQL_TEST_CASES.filter((c) => c.expectSuccess).map(({ name, sql }) => ({ name, sql }));
    const failures = runStatements([], statements).filter((f) => SYNTAX_ERROR_CODES.has(f.error.split(':')[0]!));
    expect(failures.map((f) => `${f.name}\n    ${f.sql}\n    → ${f.error}`)).toEqual([]);
  }, 600_000);
});
