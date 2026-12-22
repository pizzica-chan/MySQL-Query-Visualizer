import { describe, expect, it } from 'vitest';
import { DdlSyntaxError } from './ddl-lexer';
import { containsDdlStatement, parseDdl } from './ddl-parser';
import type { DdlAlterTable, DdlCreateTable, DdlStatement } from './ddl-types';
import { DDL_INVALID_SAMPLES, DDL_VALID_SAMPLES } from './fixtures/ddl-samples';

function only<K extends DdlStatement['kind']>(sql: string, kind: K): Extract<DdlStatement, { kind: K }> {
  const { statements } = parseDdl(sql);
  expect(statements).toHaveLength(1);
  expect(statements[0]!.kind).toBe(kind);
  return statements[0] as Extract<DdlStatement, { kind: K }>;
}

function errorOf(sql: string): DdlSyntaxError {
  try {
    parseDdl(sql);
  } catch (e) {
    if (e instanceof DdlSyntaxError) return e;
    throw e;
  }
  throw new Error(`エラーになりませんでした: ${sql}`);
}

describe('DDL の見本', () => {
  it.each(DDL_VALID_SAMPLES.map((s) => [s.name, s.sql] as const))('%s を解析できる', (_name, sql) => {
    expect(parseDdl(sql).statements.length).toBeGreaterThan(0);
  });

  it.each(DDL_INVALID_SAMPLES.map((s) => [s.name, s.sql, s.errorIncludes] as const))(
    '%s はエラーにする',
    (_name, sql, errorIncludes) => {
      const error = errorOf(sql);
      expect(error.message).toContain(errorIncludes);
      // エラーの位置は SQL の中を指す
      expect(error.span.start).toBeGreaterThanOrEqual(0);
      expect(error.span.end).toBeLessThanOrEqual(sql.length);
    },
  );

  it('見本の名前が重ならない', () => {
    const names = [...DDL_VALID_SAMPLES, ...DDL_INVALID_SAMPLES].map((s) => s.name);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe('CREATE TABLE', () => {
  const sql = `CREATE TABLE IF NOT EXISTS shop.orders (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id BIGINT UNSIGNED NOT NULL REFERENCES users (id),
  status ENUM('new','paid') NOT NULL DEFAULT 'new' COMMENT '状態',
  total DECIMAL(10,2) CHECK (total >= 0),
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_user (user_id, created_at DESC),
  CONSTRAINT fk_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

  it('表の名前とデータベース名、列、索引、外部キー、CHECK、表のオプションを読む', () => {
    const table = only(sql, 'createTable') as DdlCreateTable;
    expect(table.table).toMatchObject({ schema: 'shop', name: 'orders' });
    expect(table.ifNotExists).toBe(true);
    expect(table.columns.map((c) => c.name)).toEqual(['id', 'user_id', 'status', 'total', 'created_at']);
    expect(table.columns[0]).toMatchObject({ nullable: false, autoIncrement: true });
    expect(table.columns[0]!.type).toMatchObject({ name: 'BIGINT', unsigned: true });
    expect(table.columns[2]!.type.values).toEqual(['new', 'paid']);
    expect(table.columns[2]!.default?.text).toBe("'new'");
    expect(table.columns[2]!.comment).toBe('状態');
    expect(table.columns[3]!.type.params).toEqual(['10', '2']);
    expect(table.columns[4]!.onUpdate?.text).toBe('CURRENT_TIMESTAMP');
    expect(table.indexes.map((i) => [i.kind, i.name ?? null])).toEqual([
      ['PRIMARY', null],
      ['INDEX', 'idx_user'],
    ]);
    expect(table.indexes[1]!.parts.map((p) => [p.column, p.order ?? null])).toEqual([
      ['user_id', null],
      ['created_at', 'DESC'],
    ]);
    expect(table.foreignKeys).toHaveLength(1);
    expect(table.foreignKeys[0]).toMatchObject({ constraintName: 'fk_user', columns: ['user_id'] });
    expect(table.foreignKeys[0]!.reference).toMatchObject({ columns: ['id'], onDelete: 'CASCADE' });
    expect(table.checks.map((c) => [c.expr, c.column])).toEqual([['total >= 0', 'total']]);
    expect(table.options.map((o) => [o.name, o.value])).toEqual([
      ['ENGINE', 'InnoDB'],
      ['CHARACTER SET', 'utf8mb4'],
    ]);
  });

  it('列に書いた REFERENCES は外部キーにしない（MySQL が読み飛ばす）', () => {
    const table = only(sql, 'createTable') as DdlCreateTable;
    expect(table.columns[1]!.inlineReference?.table.name).toBe('users');
    // 外部キーは CONSTRAINT で書いた 1 つだけ
    expect(table.foreignKeys.map((f) => f.constraintName)).toEqual(['fk_user']);
  });

  it('列に書いた PRIMARY KEY と UNIQUE は、どの列のものかを付けて索引にする', () => {
    const table = only('CREATE TABLE t (a INT PRIMARY KEY, b INT UNIQUE KEY)', 'createTable') as DdlCreateTable;
    expect(table.indexes.map((i) => [i.kind, i.fromColumn])).toEqual([
      ['PRIMARY', 'a'],
      ['UNIQUE', 'b'],
    ]);
  });

  it('列と型の位置を、元の SQL の位置で持つ', () => {
    const text = 'CREATE TABLE t (\n  `user name` VARCHAR(20) NOT NULL\n)';
    const table = only(text, 'createTable') as DdlCreateTable;
    const column = table.columns[0]!;
    expect(column.name).toBe('user name');
    expect(text.slice(column.nameSpan.start, column.nameSpan.end)).toBe('`user name`');
    expect(text.slice(column.type.sourceSpan.start, column.type.sourceSpan.end)).toBe('VARCHAR(20)');
  });
});

describe('ALTER TABLE', () => {
  it('変更を書いた順に読む', () => {
    const alter = only(
      'ALTER TABLE users ADD COLUMN age INT AFTER name, DROP COLUMN nickname, MODIFY email VARCHAR(320) NOT NULL, RENAME INDEX a TO b, ALGORITHM=INPLACE, LOCK=NONE',
      'alterTable',
    ) as DdlAlterTable;
    expect(alter.actions.map((a) => a.kind)).toEqual([
      'addColumn',
      'dropColumn',
      'modifyColumn',
      'renameIndex',
      'algorithm',
      'lock',
    ]);
  });

  it('SECONDARY_LOAD と SECONDARY_UNLOAD は、ALGORITHM と LOCK と一緒に書ける', () => {
    const load = only('ALTER TABLE t ALGORITHM=INPLACE, SECONDARY_LOAD', 'alterTable') as DdlAlterTable;
    expect(load.actions.map((a) => a.kind)).toEqual(['algorithm', 'secondaryLoad']);
    const unload = only('ALTER TABLE t SECONDARY_UNLOAD PARTITION (p0, p1)', 'alterTable') as DdlAlterTable;
    expect(unload.actions).toMatchObject([{ kind: 'secondaryLoad', load: false }]);
  });

  it('ALTER IGNORE TABLE は、ALTER TABLE の構文の誤りとして IGNORE の位置を示す', () => {
    const error = errorOf('ALTER IGNORE TABLE t ADD COLUMN a INT');
    expect(error.message).toContain('「IGNORE」');
    expect(error.message).not.toContain('対応していません');
  });
});

describe('DELIMITER', () => {
  it('区切りの文字を変えたあいだは、その文字で文に分け、本体の中の ALTER TABLE を別の文にしない', () => {
    const sql = `CREATE TABLE t (a INT);
DELIMITER $$
CREATE PROCEDURE p() BEGIN SELECT 1; ALTER TABLE t ADD x INT; END$$
CREATE TABLE u (b INT)$$
DELIMITER ;
ALTER TABLE t ADD b INT;`;
    const script = parseDdl(sql);
    expect(script.statements.map((s) => sql.slice(s.sourceSpan.start, s.sourceSpan.end))).toEqual([
      'CREATE TABLE t (a INT)',
      'CREATE TABLE u (b INT)',
      'ALTER TABLE t ADD b INT',
    ]);
    // DELIMITER の行は mysql クライアントへの指示なので、解析しなかった文にも入れない
    expect(script.skipped.map((s) => sql.slice(s.sourceSpan.start, s.sourceSpan.end))).toEqual([
      'CREATE PROCEDURE p() BEGIN SELECT 1; ALTER TABLE t ADD x INT; END',
    ]);
  });
});

describe('対応していない文', () => {
  it('DDL でない文と対応していない DDL は、解析しない文として残す', () => {
    const script = parseDdl('SET NAMES utf8mb4;\nCREATE VIEW v AS SELECT 1;\nCREATE TABLE t (a INT);');
    expect(script.statements.map((s) => s.kind)).toEqual(['createTable']);
    expect(script.skipped.map((s) => [s.label, s.unsupportedDdl])).toEqual([
      ['SET', false],
      ['CREATE VIEW', true],
    ]);
  });

  it('対応している文が 1 つも無ければ、対応している文の一覧を付けてエラーにする', () => {
    const error = errorOf('CREATE VIEW v AS SELECT 1');
    expect(error.message).toContain('CREATE VIEW には対応していません');
    expect(error.message).toContain('CREATE TABLE・ALTER TABLE');
  });
});

describe('containsDdlStatement', () => {
  it.each([
    ['CREATE TABLE t (a INT)', true],
    ['  -- コメント\nalter table t add b int', true],
    ['SELECT 1; DROP TABLE t', true],
    ["SELECT 'CREATE TABLE t'", false],
    ['UPDATE t SET a = 1', false],
    ['/* CREATE */ SELECT 1', false],
    // 閉じていない文字列があっても、最初の語が DDL なら DDL として解析し、閉じていない位置をエラーにする
    ["CREATE TABLE t (a INT DEFAULT 'x)", true],
    ["SELECT 'x", false],
  ])('%s → %s', (sql, expected) => {
    expect(containsDdlStatement(sql)).toBe(expected);
  });

  it('文字列とバッククォートの名前の中の空白は書いたとおりに残し、字句の間の空白とコメントは 1 つの空白にする', () => {
    const table = only(
      "CREATE TABLE t (a VARCHAR(9) CHECK (a <>\n  'x   y' -- 注釈\n  AND a <> ''), b ENUM('p  q',  'p q'))  PARTITION BY  LIST COLUMNS (a) (PARTITION p0 VALUES IN ('m  n'))",
      'createTable',
    );
    expect(table.checks[0]!.expr).toBe("a <> 'x   y' AND a <> ''");
    expect(table.columns[1]!.type.text).toBe("ENUM('p  q', 'p q')");
    expect(table.partition!.text).toBe("PARTITION BY LIST COLUMNS (a) (PARTITION p0 VALUES IN ('m  n'))");
  });

  it.each(['TABLE s', 'VALUES ROW(1)', 'SELECT 1 AS a'])('PARTITION BY の後ろの %s は、行を入れる問い合わせとして読む', (query) => {
    const table = only(`CREATE TABLE t (a INT) PARTITION BY HASH (a) PARTITIONS 2 ${query}`, 'createTable');
    expect(table.partition!.text).toBe('PARTITION BY HASH (a) PARTITIONS 2');
    expect(table.asQuery!.text).toBe(query);
  });

  it('文字列の中の区切りの文字では、文を分けない', () => {
    const { statements } = parseDdl("DELIMITER //\nCREATE TABLE t (a INT COMMENT 'http://x')//\nDROP TABLE t//\nDELIMITER ;");
    expect(statements.map((s) => s.kind)).toEqual(['createTable', 'dropTable']);
  });

  it('全角の空白は、DDL の語とつながっていても DDL として読み、位置を案内する', () => {
    expect(containsDdlStatement('ALTER\u3000TABLE t ADD b INT')).toBe(true);
    expect(containsDdlStatement('\u3000CREATE TABLE t (a INT)')).toBe(true);
    const error = errorOf("CREATE TABLE a (x INT COMMENT '全角\u3000');\nCREATE TABLE\u3000b (x INT);");
    expect(error.message).toContain('2 行 13 列に全角の空白');
  });

  it('文字列の中の全角の空白は、別の誤りの原因にしない', () => {
    expect(errorOf("CREATE TABLE t (a INT COMMENT '全角\u3000', b VARCHAR)").message).toContain('VARCHAR には長さが必要です');
  });

  it('USE で選んだデータベースを、データベース名を書かなかった表に持たせる', () => {
    const { statements, skipped } = parseDdl('USE a; DROP TABLE t; USE `b`; DROP TABLE t, c.t; DROP DATABASE b; DROP TABLE t');
    expect(skipped).toEqual([]);
    const names = statements.flatMap((s) => (s.kind === 'dropTable' ? s.tables : [])).map((n) => [n.schema, n.defaultSchema]);
    expect(names).toEqual([[undefined, 'a'], [undefined, 'b'], ['c', undefined], [undefined, undefined]]);
  });
});
