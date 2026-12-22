import { describe, expect, it } from 'vitest';
import { DDL_SAMPLE_SQL, parseDdl } from './ddl-parser';
import { applyDdlStatements, indexName, type DdlTableState } from './ddl-schema';
import {
  DDL_ALLOW_INVALID_DATES_SAMPLES,
  DDL_ERROR_SAMPLES,
  DDL_NO_ERROR_SAMPLES,
  DDL_NON_STANDARD_KEY_SAMPLES,
  DDL_STRICT_MODE_SAMPLES,
  DDL_VALID_SAMPLES,
  INNODB_STRICT_MODE_SAMPLES,
} from './fixtures/ddl-samples';

function schemaOf(sql: string) {
  const script = parseDdl(sql);
  return { script, schema: applyDdlStatements(script.statements) };
}

function onlyTable(sql: string): DdlTableState {
  const { schema } = schemaOf(sql);
  expect(schema.tables).toHaveLength(1);
  return schema.tables[0]!;
}

const columnsOf = (state: DdlTableState) => state.table.columns.map((c) => c.name);
const changeOf = (state: DdlTableState, element: object) => state.changes.get(element)?.kind;

describe('表の最後の定義', () => {
  it('画面で読み込めるサンプルでは、ALTER TABLE で足した列・変えた列・足した索引を orders に当てる', () => {
    const { schema } = schemaOf(DDL_SAMPLE_SQL);
    const orders = schema.tables.find((s) => s.table.table.name === 'orders')!;
    expect(columnsOf(orders)).toContain('note');
    // note は total_amount の後ろに足す
    expect(columnsOf(orders).indexOf('note')).toBe(columnsOf(orders).indexOf('total_amount') + 1);
    const note = orders.table.columns.find((c) => c.name === 'note')!;
    expect(changeOf(orders, note)).toBe('added');
    const orderNo = orders.table.columns.find((c) => c.name === 'order_no')!;
    expect(orderNo.type.text).toBe('VARCHAR(64)');
    expect(changeOf(orders, orderNo)).toBe('changed');
    const unique = orders.table.indexes.find((i) => i.name === 'uk_orders_order_no')!;
    expect(changeOf(orders, unique)).toBe('added');
    expect(orders.altered).toBe(true);
    // ALTER していない表には印を付けない
    const users = schema.tables.find((s) => s.table.table.name === 'users')!;
    expect(users.altered).toBe(false);
    expect(users.changes.size).toBe(0);
  });

  it('当てても、解析の結果（作用説明でも使う CREATE TABLE）は書き換えない', () => {
    const { script } = schemaOf(DDL_SAMPLE_SQL);
    const create = script.statements.find((s) => s.kind === 'createTable' && s.table.name === 'orders');
    expect(create && create.kind === 'createTable' && create.columns.map((c) => c.name)).not.toContain('note');
  });

  it('FIRST と AFTER の位置に列を足し、CHANGE で名前を変えた列を索引と外部キーでも変える', () => {
    const state = onlyTable(`CREATE TABLE t (a INT, b INT, c INT, KEY ib (b), FOREIGN KEY fk (b) REFERENCES p (id));
ALTER TABLE t ADD z INT FIRST, ADD y INT AFTER a, CHANGE b bb BIGINT;`);
    expect(columnsOf(state)).toEqual(['z', 'a', 'y', 'bb', 'c']);
    expect(state.table.indexes[0]!.parts.map((p) => p.column)).toEqual(['bb']);
    expect(state.table.foreignKeys[0]!.columns).toEqual(['bb']);
    expect(changeOf(state, state.table.indexes[0]!)).toBe('changed');
  });

  it('列を消すと、その列だけの索引も消え、消したものを残す', () => {
    const state = onlyTable(`CREATE TABLE t (id INT PRIMARY KEY, a INT, b INT, KEY ia (a), KEY iab (a, b));
ALTER TABLE t DROP COLUMN a;`);
    expect(columnsOf(state)).toEqual(['id', 'b']);
    expect(state.table.indexes.map(indexName)).toEqual(['PRIMARY', 'iab']);
    expect(state.table.indexes[1]!.parts.map((p) => p.column)).toEqual(['b']);
    expect(state.removed.map((r) => r.label)).toEqual(['列 a']);
  });

  it('名前を書かなかった索引も、MySQL が付ける名前で消せる', () => {
    const state = onlyTable(`CREATE TABLE t (id INT PRIMARY KEY, code VARCHAR(10) UNIQUE, a INT, KEY (a));
ALTER TABLE t DROP INDEX code, DROP INDEX a, DROP PRIMARY KEY;`);
    expect(state.table.indexes).toEqual([]);
    expect(state.removed.map((r) => r.label)).toEqual(['索引 code', '索引 a', '主キー']);
  });

  it('CREATE INDEX・DROP INDEX・RENAME TABLE・SET DEFAULT・表のオプションを当てる', () => {
    const state = onlyTable(`CREATE TABLE t (a INT DEFAULT 1, b INT, KEY ib (b)) ENGINE=InnoDB;
CREATE INDEX ia ON t (a);
DROP INDEX ib ON t;
RENAME TABLE t TO t2;
ALTER TABLE t2 ALTER a SET DEFAULT 5, COMMENT 'x', ENGINE=MyISAM;`);
    expect(state.table.table.name).toBe('t2');
    expect(state.createdAs?.name).toBe('t');
    expect(state.table.indexes.map(indexName)).toEqual(['ia']);
    expect(state.table.columns[0]!.default?.text).toBe('5');
    expect(state.table.options.map((o) => [o.name, o.value])).toEqual([
      ['ENGINE', 'MyISAM'],
      ['COMMENT', 'x'],
    ]);
    expect(changeOf(state, state.table.options[0]!)).toBe('changed');
    expect(changeOf(state, state.table.options[1]!)).toBe('added');
  });

  it('CREATE TABLE … LIKE は、元の表の列・索引・CHECK 制約を写し、外部キーは写さない', () => {
    const { schema } = schemaOf(`CREATE TABLE s (a INT PRIMARY KEY, b INT, CONSTRAINT ck CHECK (a > 0), KEY ib (b), FOREIGN KEY (b) REFERENCES p (id)) COMMENT 'c';
CREATE TABLE s2 LIKE s;
ALTER TABLE s2 ADD c INT;`);
    const copy = schema.tables[1]!;
    expect(columnsOf(copy)).toEqual(['a', 'b', 'c']);
    expect(copy.table.indexes.map(indexName)).toEqual(['PRIMARY', 'ib']);
    // CHECK 制約の名前は、写した先の表の名前で付け直す
    expect(copy.table.checks.map((c) => [c.name, c.expr])).toEqual([['s2_chk_1', 'a > 0']]);
    expect(copy.table.foreignKeys).toEqual([]);
    expect(copy.table.options.map((o) => o.name)).toEqual(['COMMENT']);
    expect(changeOf(copy, copy.table.columns[2]!)).toBe('added');
  });

  it('親の表と列の名前を変えると、子の表の外部キーの参照先も変える', () => {
    const { schema } = schemaOf(`CREATE TABLE pa (id INT PRIMARY KEY);
CREATE TABLE ch (pid INT, CONSTRAINT fk1 FOREIGN KEY (pid) REFERENCES pa (id));
RENAME TABLE pa TO pb;
ALTER TABLE pb RENAME COLUMN id TO id2;`);
    const child = schema.tables[1]!;
    const foreignKey = child.table.foreignKeys[0]!;
    expect(foreignKey.reference.table.name).toBe('pb');
    expect(foreignKey.reference.columns).toEqual(['id2']);
    expect(changeOf(child, foreignKey)).toBe('changed');
    expect(child.altered).toBe(true);
  });

  // 次の 3 つの索引と外部キーの名前は、同じ SQL を MySQL 8.4.13 で実行した SHOW CREATE TABLE と同じ（並び順は、書いた索引を先にしている）
  it('外部キーの列に索引が無ければ、MySQL が作る索引と、MySQL が付ける外部キーの名前を出す', () => {
    const state = onlyTable(`CREATE TABLE f1 (a INT, b INT, d INT, e INT, g INT,
  CONSTRAINT fk1 FOREIGN KEY (a) REFERENCES pz (id),
  FOREIGN KEY (b) REFERENCES pz (id),
  FOREIGN KEY ix (d) REFERENCES pz (id),
  CONSTRAINT fk4 FOREIGN KEY ix2 (e) REFERENCES pz (id),
  KEY kg (g, a),
  FOREIGN KEY (g) REFERENCES pz (id))`);
    expect(state.table.indexes.map((i) => [indexName(i), i.fromForeignKey])).toEqual([
      ['kg', undefined],
      ['fk1', 'fk1'],
      ['b', 'f1_ibfk_1'],
      ['ix', 'f1_ibfk_2'],
      ['fk4', 'fk4'],
    ]);
    expect(state.table.foreignKeys.map((f) => [f.constraintName, f.generatedName ?? false])).toEqual([
      ['fk1', false],
      ['f1_ibfk_1', true],
      ['f1_ibfk_2', true],
      ['fk4', false],
      ['f1_ibfk_3', true],
    ]);
  });

  it('あとで同じ列の索引を足すと MySQL が作った索引は消え、外部キーを消しても索引は残る', () => {
    const added = onlyTable('CREATE TABLE f4 (a INT); ALTER TABLE f4 ADD FOREIGN KEY (a) REFERENCES pz (id); ALTER TABLE f4 ADD KEY kk (a);');
    expect(added.table.indexes.map(indexName)).toEqual(['kk']);
    const dropped = onlyTable(`CREATE TABLE f5 (a INT, b INT, CONSTRAINT fk5 FOREIGN KEY (a) REFERENCES pz (id), FOREIGN KEY (b) REFERENCES pz (id));
ALTER TABLE f5 DROP FOREIGN KEY fk5, DROP FOREIGN KEY f5_ibfk_1;`);
    expect(dropped.table.foreignKeys).toEqual([]);
    expect(dropped.table.indexes.map(indexName)).toEqual(['fk5', 'b']);
  });

  it('外部キーの名前の番号は今ある最も大きい番号の次で、表の名前を変えると付いていく', () => {
    const state = onlyTable(`CREATE TABLE f5 (a INT, b INT);
ALTER TABLE f5 ADD FOREIGN KEY (a) REFERENCES pz (id), ADD CONSTRAINT FOREIGN KEY (b) REFERENCES pz (id);
RENAME TABLE f5 TO f6;
ALTER TABLE f6 DROP FOREIGN KEY f6_ibfk_1;`);
    expect(state.table.foreignKeys.map((f) => f.constraintName)).toEqual(['f6_ibfk_2']);
  });

  it('CREATE TABLE では、名前を書かなかった外部キーと CHECK 制約に、書いた名前と関係なく 1 から順に番号を付ける', () => {
    // 期待する名前は、同じ SQL を MySQL 8.4.13 で実行した SHOW CREATE TABLE と同じ
    const state = onlyTable(`CREATE TABLE n1 (a INT, CONSTRAINT n1_ibfk_3 FOREIGN KEY (a) REFERENCES pz (id), FOREIGN KEY (a) REFERENCES pz (id),
  FOREIGN KEY (a) REFERENCES pz (id), CHECK (a > 0), CONSTRAINT n1_chk_9 CHECK (a > 1), CHECK (a > 2))`);
    expect(state.table.foreignKeys.map((f) => f.constraintName)).toEqual(['n1_ibfk_3', 'n1_ibfk_1', 'n1_ibfk_2']);
    expect(state.table.checks.map((c) => c.name)).toEqual(['n1_chk_1', 'n1_chk_9', 'n1_chk_2']);
  });

  it('ALTER TABLE では、名前を書かなかった CHECK 制約に、列に書いたものも含めて書いた順に番号を付ける', () => {
    // 期待する名前は、同じ SQL を MySQL 8.4.13 で実行した SHOW CREATE TABLE と同じ
    const state = onlyTable('CREATE TABLE n2 (a INT, b INT); ALTER TABLE n2 ADD CHECK (a > 0), ADD COLUMN c INT CHECK (c > 0)');
    expect(state.table.checks.map((c) => [c.name, c.expr])).toEqual([
      ['n2_chk_1', 'a > 0'],
      ['n2_chk_2', 'c > 0'],
    ]);
  });

  it('表の照合順序を変えると文字セットも変わり、文字セットを変えると違う文字セットの照合順序は消える', () => {
    // 期待する定義は、同じ SQL を MySQL 8.4.13 で実行した SHOW CREATE TABLE と同じ
    const options = (sql: string) => onlyTable(sql).table.options.map((o) => [o.name, o.value]);
    expect(options('CREATE TABLE k1 (a INT) CHARSET=latin1; ALTER TABLE k1 COLLATE=utf8mb4_bin')).toEqual([
      ['CHARACTER SET', 'utf8mb4'],
      ['COLLATE', 'utf8mb4_bin'],
    ]);
    expect(options('CREATE TABLE k2 (a INT) CHARSET=latin1 COLLATE=latin1_bin; ALTER TABLE k2 CHARSET=utf8mb4')).toEqual([['CHARACTER SET', 'utf8mb4']]);
  });

  it('列を消すと、その列だけを使う CHECK 制約も消える（表に書いた CHECK 制約も）', () => {
    const state = onlyTable(`CREATE TABLE d1 (a INT CHECK (a > 0), b INT, c INT, CHECK (b > 0), CHECK (c > a));
ALTER TABLE d1 DROP COLUMN b;`);
    expect(state.table.checks.map((c) => c.expr)).toEqual(['a > 0', 'c > a']);
    expect(state.removed.map((r) => r.label)).toEqual(['列 b', 'CHECK 制約 d1_chk_2']);
  });

  it('名前を書かなかった索引と CHECK 制約に、MySQL が付ける名前を付ける', () => {
    // 期待する名前は、同じ SQL を MySQL 8.4.13 で実行した SHOW CREATE TABLE と同じ
    const state = onlyTable(`CREATE TABLE c1 (a INT CHECK (a > 0), b INT, CHECK (b > 0), CONSTRAINT named CHECK (b < 10), c INT CHECK (c > 0), KEY (a), KEY (a), UNIQUE (a), KEY (b, a));
ALTER TABLE c1 ADD CHECK (a < 100), ADD KEY (a);
RENAME TABLE c1 TO c2;
ALTER TABLE c2 DROP CHECK c2_chk_1;
ALTER TABLE c2 ADD CHECK (a <> 5);`);
    expect(state.table.indexes.map(indexName)).toEqual(['a', 'a_2', 'a_3', 'b', 'a_4']);
    expect(state.table.checks.map((c) => c.name).sort()).toEqual(['c2_chk_2', 'c2_chk_3', 'c2_chk_4', 'c2_chk_5', 'named']);
  });

  describe('MySQL がエラーにすると分かる文', () => {
    // どれも MySQL 8.4.13 で同じ SQL を実行し、同じエラーになることを確かめた
    const base = `CREATE TABLE pa (id INT PRIMARY KEY, x INT);
CREATE TABLE ch (p INT, y INT, KEY k (p), CONSTRAINT fkc FOREIGN KEY (p) REFERENCES pa (id));
CREATE TABLE ch3 (a INT CHECK (a > 0), w INT, b INT, CHECK (a > b));`;
    const problemsOf = (sql: string) => {
      const { script, schema } = schemaOf(`${base}\n${sql}`);
      const last = script.statements[script.statements.length - 1]!;
      return { messages: (schema.problems.get(last) ?? []).map((p) => p.message), schema };
    };

    it.each([
      ['ALTER TABLE ch DROP INDEX k', 'ERROR 1553'],
      ['DROP INDEX k ON ch', 'ERROR 1553'],
      ['ALTER TABLE pa DROP PRIMARY KEY', 'ERROR 1553'],
      ['ALTER TABLE ch DROP COLUMN p', 'ERROR 1828'],
      ['ALTER TABLE pa DROP COLUMN id', 'ERROR 1829'],
      ['ALTER TABLE ch3 DROP COLUMN b', 'ERROR 3959'],
      ['ALTER TABLE ch3 RENAME COLUMN a TO z', 'ERROR 3959'],
      ['ALTER TABLE ch3 CHANGE a z INT', 'ERROR 3959'],
      ['DROP TABLE pa', 'ERROR 3730'],
    ])('%s', (sql, error) => {
      expect(problemsOf(sql).messages.join('\n')).toContain(error);
    });

    it.each(['ALTER TABLE ch DROP INDEX k, ADD KEY k2 (p)', 'ALTER TABLE ch3 MODIFY a BIGINT', 'DROP TABLE ch, pa', 'ALTER TABLE ch DROP COLUMN y'])(
      '%s はエラーにならない',
      (sql) => {
        expect(problemsOf(sql).messages).toEqual([]);
      },
    );

    // 外部キーの列の型の組み合わせ（参照先, 外部キーの列）。MySQL 8.4.13 で同じ組み合わせを試した
    const typePair = (parent: string, child: string) => {
      const { script, schema } = schemaOf(`CREATE TABLE px (k ${parent}, PRIMARY KEY (k));
CREATE TABLE cx (r ${child}, FOREIGN KEY (r) REFERENCES px (k));`);
      return { messages: (schema.problems.get(script.statements[1]!) ?? []).map((p) => p.message), schema };
    };

    it.each([
      ['INT', 'INT UNSIGNED', '符号の有無が違う'],
      ['INT', 'BIGINT', 'BIGINT と INT'],
      ['INT', 'INT ZEROFILL', '符号の有無が違う'],
      ['VARCHAR(10) CHARACTER SET latin1', 'VARCHAR(10) CHARACTER SET utf8mb4', '文字セット utf8mb4 と latin1'],
    ])('参照先 %s と外部キーの列 %s は ERROR 3780', (parent, child, reason) => {
      const { messages, schema } = typePair(parent, child);
      expect(messages.join('\n')).toContain(`（${reason}）ので、MySQL はエラーにします（ERROR 3780）`);
      // 作れない表は、表の定義に入れない
      expect(schema.tables.map((t) => t.table.table.name)).toEqual(['px']);
    });

    it.each([
      ['INT', 'INT(11)'],
      ['INT', 'INTEGER'],
      ['VARCHAR(10)', 'VARCHAR(20)'],
      ['VARCHAR(10)', 'CHAR(10)'],
      ['DECIMAL(10,2)', 'DECIMAL(12,2)'],
      ['DATETIME', 'DATETIME(3)'],
      ['TINYINT(1)', 'BOOL'],
      ['BIGINT UNSIGNED', 'SERIAL'],
    ])('参照先 %s と外部キーの列 %s はエラーにならない', (parent, child) => {
      expect(typePair(parent, child).messages).toEqual([]);
    });

    it('参照先の列の型を変えて外部キーの列と合わなくなる ALTER TABLE は ERROR 3780', () => {
      expect(problemsOf('ALTER TABLE pa MODIFY id BIGINT').messages.join('\n')).toContain('ERROR 3780');
      expect(problemsOf('ALTER TABLE ch MODIFY p BIGINT').messages.join('\n')).toContain('ERROR 3780');
      expect(problemsOf('ALTER TABLE ch MODIFY y BIGINT').messages).toEqual([]);
    });

    // 無いものを使う文と、もうある名前で足す文。どれも MySQL 8.4.13 で同じエラーになることを確かめた
    const missingOf = (sql: string) => {
      const { script, schema } = schemaOf(`CREATE TABLE t (id INT PRIMARY KEY, a INT, b INT, KEY ia (a), CONSTRAINT ck CHECK (a > 0));\n${sql}`);
      return (schema.problems.get(script.statements[script.statements.length - 1]!) ?? []).map((p) => p.message).join('\n');
    };

    it.each([
      ['ALTER TABLE t ADD a INT', 'ERROR 1060'],
      ['ALTER TABLE t ADD KEY ia (b)', 'ERROR 1061'],
      ['CREATE INDEX ia ON t (b)', 'ERROR 1061'],
      ['ALTER TABLE t ADD CONSTRAINT ck CHECK (b > 0)', 'ERROR 3822'],
      ['ALTER TABLE t DROP COLUMN zz', 'ERROR 1091'],
      ['ALTER TABLE t DROP INDEX zz', 'ERROR 1091'],
      ['DROP INDEX zz ON t', 'ERROR 1091'],
      ['ALTER TABLE t RENAME COLUMN zz TO yy', 'ERROR 1054'],
      ['ALTER TABLE t MODIFY zz INT', 'ERROR 1054'],
      ['ALTER TABLE t CHANGE zz yy INT', 'ERROR 1054'],
      ['CREATE TABLE t (x INT)', 'ERROR 1050'],
      ['ALTER TABLE t DROP CHECK zz', 'ERROR 3821'],
      ['ALTER TABLE t DROP FOREIGN KEY zz', 'ERROR 1091'],
      ['ALTER TABLE t RENAME INDEX zz TO yy', 'ERROR 1176'],
      ['ALTER TABLE t ALTER zz SET DEFAULT 1', 'ERROR 1054'],
      ['ALTER TABLE t ADD d INT AFTER zz', 'ERROR 1054'],
      ['ALTER TABLE t ADD KEY k1 (zz)', 'ERROR 1072'],
      ['ALTER TABLE t ADD PRIMARY KEY (a)', 'ERROR 1068'],
      ['ALTER TABLE t DROP PRIMARY KEY, DROP PRIMARY KEY', 'ERROR 1091'],
      ['ALTER TABLE t DROP CONSTRAINT ia', 'ERROR 3940'],
    ])('%s', (sql, error) => {
      expect(missingOf(sql)).toContain(error);
    });

    it.each([
      'ALTER TABLE t ADD d INT, ADD KEY (d)',
      'ALTER TABLE t DROP COLUMN b, ADD b INT',
      'CREATE TABLE IF NOT EXISTS t (x INT)',
      'ALTER TABLE t DROP CONSTRAINT ck',
    ])('%s はエラーにならない', (sql) => {
      expect(missingOf(sql)).toBe('');
    });

    it('列を知らない表（CREATE TABLE … SELECT、元の表を知らない LIKE）では、無い列を使う誤りを調べない', () => {
      const { schema } = schemaOf('CREATE TABLE s AS SELECT 1 AS x; ALTER TABLE s MODIFY x BIGINT; CREATE TABLE l LIKE other; ALTER TABLE l DROP COLUMN y;');
      expect([...schema.problems.values()]).toEqual([]);
    });

    // 表の定義そのものの誤り。どれも MySQL 8.4.13 で同じエラーになることを確かめた
    const definitionOf = (sql: string) => {
      const { script, schema } = schemaOf(sql);
      return (schema.problems.get(script.statements[script.statements.length - 1]!) ?? []).map((p) => p.message).join('\n');
    };

    it.each([
      ['CREATE TABLE z (a INT AUTO_INCREMENT)', 'ERROR 1075'],
      ['CREATE TABLE z (a INT AUTO_INCREMENT, b INT AUTO_INCREMENT, PRIMARY KEY (a), KEY (b))', 'ERROR 1075'],
      ['CREATE TABLE z (a INT AUTO_INCREMENT, b INT, KEY (b, a))', 'ERROR 1075'],
      ['CREATE TABLE z (a SERIAL, b INT AUTO_INCREMENT, KEY (b))', 'ERROR 1075'],
      ['CREATE TABLE z (a INT SERIAL DEFAULT VALUE, b INT AUTO_INCREMENT, KEY (b))', 'ERROR 1075'],
      ['CREATE TABLE z (a TEXT, KEY (a))', 'ERROR 1170'],
      ['CREATE TABLE z (a BLOB, UNIQUE (a))', 'ERROR 1170'],
      ['CREATE TABLE z (a JSON, KEY (a))', 'ERROR 3152'],
      ['CREATE TABLE z (a INT NULL PRIMARY KEY)', 'ERROR 1171'],
      ['CREATE TABLE z (a INT NULL, PRIMARY KEY (a))', 'ERROR 1171'],
      ['CREATE TABLE z (a VARCHAR(10), KEY (a(20)))', 'ERROR 1089'],
      ['CREATE TABLE z (a INT, KEY (a(2)))', 'ERROR 1089'],
      ["CREATE TABLE z (a ENUM('x','y'), KEY (a(1)))", 'ERROR 1089'],
      ['CREATE TABLE z (a CHAR, KEY (a(2)))', 'ERROR 1089'],
      ['CREATE TABLE z (a DOUBLE AUTO_INCREMENT PRIMARY KEY)', 'ERROR 1063'],
      ['CREATE TABLE z (a VARCHAR(5) AUTO_INCREMENT PRIMARY KEY)', 'ERROR 1063'],
      ["CREATE TABLE z (a TEXT DEFAULT 'x')", 'ERROR 1101'],
      ['CREATE TABLE z (a INT AUTO_INCREMENT DEFAULT 1 PRIMARY KEY)', 'ERROR 1067'],
      ['CREATE TABLE z (a DATETIME ON UPDATE CURRENT_TIMESTAMP, b INT ON UPDATE CURRENT_TIMESTAMP)', 'ERROR 1294'],
      ['CREATE TABLE z (a INT, b INT); ALTER TABLE z MODIFY a INT AUTO_INCREMENT', 'ERROR 1075'],
    ])('%s', (sql, error) => {
      expect(definitionOf(sql)).toContain(error);
    });

    it.each([
      'CREATE TABLE z (a INT AUTO_INCREMENT, b INT, KEY (a, b))',
      'CREATE TABLE z (a TEXT, KEY (a(10)))',
      'CREATE TABLE z (a TEXT, FULLTEXT (a))',
      'CREATE TABLE z (a INT AUTO_INCREMENT, UNIQUE (a))',
      "CREATE TABLE z (a TEXT DEFAULT ('x'))",
      'CREATE TABLE z (a SERIAL)',
    ])('%s はエラーにならない', (sql) => {
      expect(definitionOf(sql)).toBe('');
    });

    // fixtures/ddl-samples.ts の DDL_ERROR_SAMPLES。本物の MySQL でも同じエラーになることを mysql-real.verify.test.ts が確かめる
    it.each(DDL_ERROR_SAMPLES.map(({ sql, code }) => [sql, code]))('%s は ERROR %s', (sql, code) => {
      const { script, schema } = schemaOf(sql);
      const last = script.statements[script.statements.length - 1]!;
      const problems = schema.problems.get(last) ?? [];
      expect(problems.filter((p) => p.fails).map((p) => p.message).join('\n')).toContain(`ERROR ${code}`);
    });

    it.each(DDL_NO_ERROR_SAMPLES)('%s は、どの文もエラーにならない', (sql) => {
      const { schema } = schemaOf(sql);
      expect([...schema.problems.values()].flat().filter((p) => p.fails)).toEqual([]);
    });

    it.each(DDL_NON_STANDARD_KEY_SAMPLES)('%s は、既定の設定ではエラーになると注意する', (sql) => {
      const { script, schema } = schemaOf(sql);
      const problems = schema.problems.get(script.statements[script.statements.length - 1]!) ?? [];
      expect(problems.map((p) => [p.fails, p.message.includes('ERROR 6125')])).toEqual([[false, true]]);
    });

    it.each(DDL_STRICT_MODE_SAMPLES.map(({ sql, code }) => [sql, code]))('%s は、既定の sql_mode では ERROR %s になると注意する', (sql, code) => {
      const { script, schema } = schemaOf(sql);
      const problems = schema.problems.get(script.statements[script.statements.length - 1]!) ?? [];
      expect(problems.map((p) => [p.fails, p.message.includes(`ERROR ${code}`)])).toEqual([[false, true]]);
    });

    it('文字セットを書かない列の索引は、MySQL 8.4 の既定の utf8mb4 で数えて、上限を超えるなら注意する', () => {
      // データベースの既定の文字セットで決まるので、エラーとは決めない（mysql-real.verify.test.ts が両方の文字セットで確かめる）
      const problemsOf = (sql: string) => [...schemaOf(sql).schema.problems.values()].flat();
      expect(problemsOf('CREATE TABLE z (a VARCHAR(800), UNIQUE (a))').map((p) => [p.fails, p.message.includes('utf8mb4'), p.message.includes('ERROR 1071')])).toEqual([
        [false, true, true],
      ]);
      expect(problemsOf('CREATE TABLE z (a VARCHAR(800), UNIQUE (a)) CHARSET latin1')).toEqual([]);
      expect(problemsOf('CREATE TABLE z (a VARCHAR(700), UNIQUE (a))')).toEqual([]);
    });

    it('文字セットを書かない列があるときは、MySQL 8.4 の既定の utf8mb4 で 1 行の大きさを数えて、上限を超えるなら注意する', () => {
      const problemsOf = (sql: string) => [...schemaOf(sql).schema.problems.values()].flat();
      expect(problemsOf('CREATE TABLE z (a VARCHAR(16000), b VARCHAR(400))').map((p) => [p.fails, p.message.includes('utf8mb4'), p.message.includes('ERROR 1118')])).toEqual([
        [false, true, true],
      ]);
      expect(problemsOf('CREATE TABLE z (a VARCHAR(16000), b VARCHAR(400)) CHARSET latin1')).toEqual([]);
    });

    // mysql-real.verify.test.ts が、innodb_strict_mode が ON ならそのエラー、OFF なら作れることを確かめる
    it.each(INNODB_STRICT_MODE_SAMPLES.map(({ sql, code }) => [sql, code]))('%s は、innodb_strict_mode で変わるので ERROR %s と注意する', (sql, code) => {
      const problems = [...schemaOf(sql).schema.problems.values()].flat();
      expect(problems.map((p) => [p.fails, p.message.includes(`ERROR ${code}`)])).toEqual([[false, true]]);
    });

    it.each(DDL_ALLOW_INVALID_DATES_SAMPLES)('%s は、ALLOW_INVALID_DATES で変わるので ERROR 1067 と注意する', (sql) => {
      const problems = [...schemaOf(sql).schema.problems.values()].flat();
      expect(problems.map((p) => [p.fails, p.message.includes('ERROR 1067'), p.message.includes('ALLOW_INVALID_DATES')])).toEqual([[false, true, true]]);
    });

    it('全文索引のパーサーが ngram でなければ、プラグインが要るので注意する', () => {
      for (const sql of [
        'CREATE TABLE z (a VARCHAR(10), FULLTEXT (a) WITH PARSER mecab)',
        'CREATE TABLE z (a VARCHAR(10)); CREATE FULLTEXT INDEX i ON z (a) WITH PARSER mecab',
        'CREATE TABLE z (a VARCHAR(10)); ALTER TABLE z ADD FULLTEXT (a) WITH PARSER mecab',
      ]) {
        const problems = [...schemaOf(sql).schema.problems.values()].flat();
        expect(problems.map((p) => [p.fails, p.message.includes('ERROR 1128')])).toEqual([[false, true]]);
      }
    });

    it('CREATE TABLE … SELECT の外部キーは、binlog_format が ROW のときのエラーとして注意を出す', () => {
      const sql = 'CREATE TABLE z (a INT PRIMARY KEY); CREATE TABLE y (FOREIGN KEY (a) REFERENCES z (a)) SELECT a FROM z';
      const problems = [...schemaOf(sql).schema.problems.values()].flat();
      expect(problems.map((p) => [p.fails, p.message.includes('ERROR 3978')])).toEqual([[false, true]]);
    });

    it('参照される主キーや一意索引を消して、同じ列から始まる索引だけが残るときは、設定でエラーになると注意を出す', () => {
      const base = 'CREATE TABLE z (id INT PRIMARY KEY, u INT, UNIQUE KEY zu (u)); CREATE TABLE y (a INT, b INT, FOREIGN KEY (a) REFERENCES z (id), FOREIGN KEY (b) REFERENCES z (u)); ';
      for (const sql of [
        'ALTER TABLE z DROP PRIMARY KEY, ADD KEY (id)',
        'ALTER TABLE z DROP INDEX zu, ADD UNIQUE (u, id)',
        'ALTER TABLE z ADD KEY k (u); DROP INDEX zu ON z',
      ]) {
        const problems = [...schemaOf(base + sql).schema.problems.values()].flat();
        expect(problems.map((p) => [p.fails, p.message.includes('ERROR 1553')])).toEqual([[false, true]]);
      }
      // 主キーや一意索引と同じ並びの索引が残るなら、注意は出さない
      const problems = [...schemaOf(base + 'ALTER TABLE z DROP PRIMARY KEY, ADD UNIQUE (id)').schema.problems.values()].flat();
      expect(problems).toEqual([]);
    });

    it('外部キーが参照する表と同じ名前の一時表を消したり空にしたりしても、注意を出さない', () => {
      const base = 'CREATE TABLE z (id INT PRIMARY KEY); CREATE TABLE y (a INT, FOREIGN KEY (a) REFERENCES z (id)); CREATE TEMPORARY TABLE z (x INT); ';
      for (const sql of ['DROP TABLE z', 'TRUNCATE TABLE z']) {
        expect([...schemaOf(base + sql).schema.problems.values()].flat()).toEqual([]);
      }
    });

    it('TIMESTAMP の範囲の境目の日の既定値は、time_zone で決まるので注意を出す', () => {
      // time_zone が UTC の MySQL 8.4.13 ではエラーになり、+09:00 や -09:00 では作れた
      for (const value of ['1970-01-01 00:00:00', '1969-12-31 23:59:59', '2038-01-19 03:14:08', '2038-01-20']) {
        const problems = [...schemaOf(`CREATE TABLE z (a TIMESTAMP DEFAULT '${value}')`).schema.problems.values()].flat();
        expect(problems.map((p) => [p.fails, p.message.includes('time_zone')])).toEqual([[false, true]]);
      }
      for (const value of ['1970-01-01 00:00:01', '2038-01-19 03:14:07']) {
        expect([...schemaOf(`CREATE TABLE z (a TIMESTAMP DEFAULT '${value}')`).schema.problems.values()].flat()).toEqual([]);
      }
    });

    it('USING RTREE を書いた KEY は、空間索引として表の定義に入れる', () => {
      const { schema } = schemaOf('CREATE TABLE z (a POINT NOT NULL SRID 0, KEY (a) USING RTREE)');
      expect(schema.tables[0]!.table.indexes.map((index) => index.kind)).toEqual(['SPATIAL']);
    });

    it('InnoDB 以外の表の ROW_FORMAT=FIXED と KEY_BLOCK_SIZE には注意しない', () => {
      expect([...schemaOf('CREATE TABLE z (a INT) ENGINE=MyISAM ROW_FORMAT=FIXED KEY_BLOCK_SIZE=3').schema.problems.values()].flat()).toEqual([]);
    });

    it('外部キーを足す ALTER の ALGORITHM=INPLACE と LOCK=NONE は、foreign_key_checks で変わるので注意する', () => {
      const base = 'CREATE TABLE z (a INT PRIMARY KEY); CREATE TABLE y (b INT); ';
      for (const setting of ['ALGORITHM=INPLACE', 'LOCK=NONE']) {
        const problems = [...schemaOf(`${base}ALTER TABLE y ADD FOREIGN KEY (b) REFERENCES z (a), ${setting}`).schema.problems.values()].flat();
        expect(problems.map((p) => [p.fails, p.message.includes('ERROR 1846'), p.message.includes('foreign_key_checks')])).toEqual([[false, true, true]]);
      }
      // ALGORITHM=INSTANT はどの設定でもできない
      const instant = [...schemaOf(`${base}ALTER TABLE y ADD FOREIGN KEY (b) REFERENCES z (a), ALGORITHM=INSTANT`).schema.problems.values()].flat();
      expect(instant.map((p) => [p.fails, p.message.includes('ERROR 1846')])).toEqual([[true, true]]);
    });

    it('RENAME TABLE は一時表の名前を変えないので、一時表だけがあるときは注意する', () => {
      const { schema } = schemaOf('CREATE TEMPORARY TABLE z (a INT); RENAME TABLE z TO y');
      expect([...schema.problems.values()].flat().map((p) => [p.fails, p.message.includes('ERROR 1146')])).toEqual([[false, true]]);
      expect(schema.tables.map((t) => t.table.table.name)).toEqual(['z']);
    });

    it('外部キーに MySQL が付ける名前の番号は、同じ文で消した外部キーの番号の次から付ける', () => {
      // MySQL 8.4.13 の SHOW CREATE TABLE と同じ: 同じ文で消すと c_ibfk_3、別の文で消すと c_ibfk_1 を使い直す
      const base = 'CREATE TABLE p (id INT PRIMARY KEY); CREATE TABLE c (pid INT, b INT, FOREIGN KEY (pid) REFERENCES p (id), FOREIGN KEY (b) REFERENCES p (id));';
      const names = (sql: string) =>
        schemaOf(base + sql).schema.tables.find((t) => t.table.table.name === 'c')!.table.foreignKeys.map((f) => f.constraintName);
      expect(names('ALTER TABLE c DROP FOREIGN KEY c_ibfk_2, ADD FOREIGN KEY (b) REFERENCES p (id)')).toEqual(['c_ibfk_1', 'c_ibfk_3']);
      expect(names('ALTER TABLE c DROP FOREIGN KEY c_ibfk_2; ALTER TABLE c ADD FOREIGN KEY (b) REFERENCES p (id)')).toEqual(['c_ibfk_1', 'c_ibfk_2']);
    });

    it('MySQL と同じ索引と NOT NULL になる（SERIAL の一意索引、外部キーの索引を置き換える索引、主キーを消した列）', () => {
      // どれも MySQL 8.4.13 の information_schema と同じ
      const indexesOf = (sql: string, table: string) =>
        schemaOf(sql)
          .schema.tables.find((t) => t.table.table.name === table && !t.droppedBy)!
          .table.indexes.map((index) => `${indexName(index)}(${index.parts.map((p) => p.column).join(',')})${index.fromForeignKey ? '*' : ''}`);
      expect(indexesOf('CREATE TABLE t (id SERIAL PRIMARY KEY)', 't')).toEqual(['PRIMARY(id)', 'id(id)']);
      expect(indexesOf('CREATE TABLE t (a INT); ALTER TABLE t ADD id SERIAL', 't')).toEqual(['id(id)']);
      expect(indexesOf('CREATE TABLE t (a INT); ALTER TABLE t ADD b INT SERIAL DEFAULT VALUE', 't')).toEqual(['b(b)']);
      const parent = 'CREATE TABLE p (id INT PRIMARY KEY); CREATE TABLE c (a INT, b INT, FOREIGN KEY (a) REFERENCES p (id));';
      expect(indexesOf(parent, 'c')).toEqual(['a(a)*']);
      expect(indexesOf(`${parent} ALTER TABLE c ADD KEY (a)`, 'c')).toEqual(['a(a)']);
      expect(indexesOf(`${parent} CREATE INDEX a ON c (a)`, 'c')).toEqual(['a(a)']);
      expect(indexesOf(`${parent} ALTER TABLE c ADD KEY (a, b)`, 'c')).toEqual(['a(a,b)']);
      const dropped = schemaOf('CREATE TABLE t (a INT, b INT, PRIMARY KEY (a)); ALTER TABLE t DROP PRIMARY KEY, ADD PRIMARY KEY (b)');
      expect(dropped.schema.tables[0]!.table.columns.map((c) => c.nullable)).toEqual([false, false]);
    });

    it('同じ ALTER TABLE で列の名前を入れ替えると、索引と参照する外部キーも入れ替わる', () => {
      // MySQL 8.4.13 の information_schema と SHOW CREATE TABLE と同じ
      const { schema } = schemaOf(
        'CREATE TABLE p (a INT, b VARCHAR(3), UNIQUE KEY ua (a), UNIQUE KEY ub (b)); CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES p (a));' +
          'ALTER TABLE p RENAME COLUMN a TO b, RENAME COLUMN b TO a',
      );
      const parent = schema.tables.find((t) => t.table.table.name === 'p')!;
      expect(parent.table.columns.map((c) => `${c.name} ${c.type.text}`)).toEqual(['b INT', 'a VARCHAR(3)']);
      expect(parent.table.indexes.map((i) => `${indexName(i)}(${i.parts[0]!.column})`)).toEqual(['ua(b)', 'ub(a)']);
      expect(schema.tables.find((t) => t.table.table.name === 'c')!.table.foreignKeys[0]!.reference.columns).toEqual(['b']);
      expect([...schema.problems.values()]).toEqual([]);
      const changed = schemaOf('CREATE TABLE t (a INT, b VARCHAR(3)); ALTER TABLE t CHANGE a b INT, CHANGE b a VARCHAR(3)').schema;
      expect(changed.tables[0]!.table.columns.map((c) => `${c.name} ${c.type.text}`)).toEqual(['b INT', 'a VARCHAR(3)']);
    });

    it('ほかの表の外部キーが参照する表の TRUNCATE TABLE は、foreign_key_checks が 1 ならエラーになると注意する', () => {
      // MySQL 8.4.13: ERROR 1701。foreign_key_checks を 0 にすると空にでき、自分自身への外部キーだけならエラーにならない
      const problemsOf = (sql: string) => {
        const { script, schema } = schemaOf(sql);
        return (schema.problems.get(script.statements[script.statements.length - 1]!) ?? []).map((p) => [p.fails, p.message.includes('ERROR 1701')]);
      };
      const tables = 'CREATE TABLE p (id INT PRIMARY KEY); CREATE TABLE c (a INT, FOREIGN KEY (a) REFERENCES p (id));';
      expect(problemsOf(`${tables} TRUNCATE TABLE p`)).toEqual([[false, true]]);
      expect(problemsOf(`${tables} TRUNCATE TABLE c`)).toEqual([]);
      expect(problemsOf('CREATE TABLE p (id INT PRIMARY KEY, x INT, FOREIGN KEY (x) REFERENCES p (id)); TRUNCATE TABLE p')).toEqual([]);
    });

    it('InnoDB 以外のエンジンの表の外部キーは作らず、列の索引は残す。InnoDB 以外の表を参照する外部キーは注意する', () => {
      // MySQL 8.4.13: MyISAM の表の外部キーは読むだけで、SHOW CREATE TABLE に KEY x (x) だけが残る。
      // MyISAM の表を参照すると ERROR 1824 になり、foreign_key_checks を 0 にすると作れる
      const lastProblems = (sql: string) => {
        const { script, schema } = schemaOf(sql);
        return (schema.problems.get(script.statements[script.statements.length - 1]!) ?? []).map((p) => [p.fails, p.message.match(/ERROR \d+/)?.[0]]);
      };
      const { schema } = schemaOf('CREATE TABLE p (id INT PRIMARY KEY); CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES p (id)) ENGINE = MyISAM');
      const child = schema.tables.find((state) => state.table.table.name === 'c')!;
      expect(child.table.foreignKeys).toEqual([]);
      expect(child.table.indexes.map((index) => [index.name, index.fromForeignKey])).toEqual([['x', undefined]]);
      expect(lastProblems('CREATE TABLE p (id INT PRIMARY KEY); CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES p (id)) ENGINE = MyISAM')).toEqual([[false, undefined]]);
      expect(lastProblems('CREATE TABLE p (id INT PRIMARY KEY) ENGINE = MyISAM; CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES p (id))')).toEqual([[false, 'ERROR 1824']]);
      expect(lastProblems('CREATE TABLE p (id INT) ENGINE = MEMORY; CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES p (zz))')).toEqual([[false, 'ERROR 1824']]);
    });

    it('AUTO_INCREMENT の列の SET DEFAULT は、既定値を付けずに注意する', () => {
      // MySQL 8.4.13: エラーにならず、SHOW CREATE TABLE に DEFAULT が出ない
      const { script, schema } = schemaOf('CREATE TABLE z (a INT AUTO_INCREMENT PRIMARY KEY); ALTER TABLE z ALTER COLUMN a SET DEFAULT 5');
      expect(schema.tables[0]!.table.columns[0]!.default).toBeUndefined();
      expect((schema.problems.get(script.statements[1]!) ?? []).map((p) => [p.fails, p.message.includes('AUTO_INCREMENT')])).toEqual([[false, true]]);
    });

    it('前からある外部キーの列の文字セットか照合順序だけを変えるときは、foreign_key_checks が 1 ならエラーになると注意する', () => {
      // MySQL 8.4.13: foreign_key_checks を 0 にすると ERROR 3780 にならずに変えられる。外部キーを足すときと、型を変えるときはエラー
      const lastProblems = (sql: string) => {
        const { script, schema } = schemaOf(sql);
        return (schema.problems.get(script.statements[script.statements.length - 1]!) ?? []).map((p) => [p.fails, p.message.includes('ERROR 3780')]);
      };
      const tables =
        'CREATE TABLE p (a VARCHAR(10) PRIMARY KEY) CHARSET=utf8mb4; CREATE TABLE c (x VARCHAR(10), FOREIGN KEY (x) REFERENCES p (a)) CHARSET=utf8mb4;';
      expect(lastProblems(`${tables} ALTER TABLE p CONVERT TO CHARACTER SET latin1`)).toEqual([[false, true]]);
      expect(lastProblems(`${tables} ALTER TABLE c MODIFY x VARCHAR(10) CHARSET latin1`)).toEqual([[false, true]]);
      expect(lastProblems(`${tables} ALTER TABLE c MODIFY x INT`)).toEqual([[true, true]]);
    });

    it('一時表は、同じ名前の普通の表を隠す。DROP TABLE は一時表を消し、普通の表が残る', () => {
      const { schema } = schemaOf('CREATE TABLE z (a INT); CREATE TEMPORARY TABLE z (b INT); DROP TABLE z; ALTER TABLE z ADD c INT');
      const live = schema.tables.filter((s) => !s.droppedBy);
      expect(live.map((s) => [s.table.temporary, columnsOf(s)])).toEqual([[false, ['a', 'c']]]);
    });

    it('エラーになる ALTER TABLE は表の定義に当てず、当てなかったことを書く', () => {
      const { schema } = problemsOf('ALTER TABLE ch ADD z INT, DROP INDEX k;');
      const child = schema.tables.find((s) => s.table.table.name === 'ch')!;
      expect(columnsOf(child)).toEqual(['p', 'y']);
      expect(child.table.indexes.map(indexName)).toEqual(['k']);
      expect(child.changes.size).toBe(0);
      expect(schema.notes.map((n) => n.message)).toEqual([
        'ALTER TABLE ch は MySQL がエラーにするので、表の定義に当てていません。索引 k は外部キーが使っているので、消すと MySQL はエラーにします（ERROR 1553）。',
      ]);
    });
  });

  it('文字列の列は作ったときの表の既定の文字セットを受け継ぎ、CONVERT TO ですべて変わる', () => {
    // MySQL 8.4.13 の SHOW CREATE TABLE と同じ: a と e は latin1 のまま、c は utf8mb4。CONVERT TO のあとは、b の照合順序もなくなる
    const sql = `CREATE TABLE cs (a VARCHAR(5), b VARCHAR(5) COLLATE utf8mb4_bin, n NCHAR(2), e ENUM('x'), i INT) DEFAULT CHARSET=latin1;
ALTER TABLE cs DEFAULT CHARACTER SET utf8mb4;
ALTER TABLE cs ADD c VARCHAR(5);`;
    const before = onlyTable(sql);
    expect(before.table.columns.map((c) => [c.name, c.inheritedCharset])).toEqual([
      ['a', 'latin1'],
      ['b', undefined],
      ['n', undefined],
      ['e', 'latin1'],
      ['i', undefined],
      ['c', 'utf8mb4'],
    ]);
    const after = onlyTable(`${sql}\nALTER TABLE cs CONVERT TO CHARACTER SET utf8mb4;`);
    expect(after.table.columns.map((c) => [c.name, c.inheritedCharset, c.collate])).toEqual([
      ['a', 'utf8mb4', undefined],
      ['b', 'utf8mb4', undefined],
      ['n', 'utf8mb4', undefined],
      ['e', 'utf8mb4', undefined],
      ['i', undefined, undefined],
      ['c', 'utf8mb4', undefined],
    ]);
    expect(after.table.columns[2]!.type.text).toBe('NCHAR(2)');
  });

  it('列に書いた文字セットは、CONVERT TO で型の書き方からも外す', () => {
    const state = onlyTable(`CREATE TABLE t (a VARCHAR(5) CHARACTER SET latin1 BINARY, b CHAR(2) BYTE);
ALTER TABLE t CONVERT TO CHARACTER SET utf8mb4;`);
    expect(state.table.columns.map((c) => c.type.text)).toEqual(['VARCHAR(5)', 'CHAR(2) BYTE']);
  });

  it('表の名前は大文字と小文字を区別せずに探す', () => {
    const state = onlyTable('CREATE TABLE Users (a INT); ALTER TABLE users ADD b INT;');
    expect(columnsOf(state)).toEqual(['a', 'b']);
  });

  it('DROP TABLE した表は、削除する前の定義に印を付けて残す', () => {
    const state = onlyTable('CREATE TABLE t (a INT); ALTER TABLE t ADD b INT; DROP TABLE t;');
    expect(state.droppedBy).toBeDefined();
    expect(columnsOf(state)).toEqual(['a', 'b']);
  });

  it('この SQL で作っていない表への ALTER TABLE は、当てなかったことを書く', () => {
    const { schema } = schemaOf('CREATE TABLE t (a INT); ALTER TABLE other ADD b INT; ALTER TABLE other ALGORITHM=INPLACE, FORCE;');
    expect(schema.notes.map((n) => n.message)).toEqual([
      '表 other はこの SQL で作っていないので、ALTER TABLE の変更を表の定義に入れていません。',
    ]);
  });

  // 見本は MySQL 8.4.13 で実行できる（mysql-real.verify.test.ts）ので、エラーになると言ってはいけない
  it.each(DDL_VALID_SAMPLES.map((s) => [s.name, s.sql, s.setup] as const))('%s を、MySQL がエラーにする文と言わない', (_name, sql, setup) => {
    const { schema } = schemaOf(setup ? `${setup}\n${sql}` : sql);
    expect([...schema.problems.values()].flat().filter((p) => p.fails)).toEqual([]);
  });

  it.each(DDL_VALID_SAMPLES.map((s) => [s.name, s.sql] as const))('%s を当てても例外にならない', (_name, sql) => {
    expect(() => schemaOf(sql)).not.toThrow();
  });

  it('USE で切り替えたデータベースの同じ名前の表を、別の表として扱う', () => {
    const { schema } = schemaOf('USE a; DROP TABLE IF EXISTS t; CREATE TABLE t (id INT); USE b; DROP TABLE IF EXISTS t; CREATE TABLE t (id INT, x INT); ALTER TABLE t ADD y INT');
    expect(schema.tables.map((state) => [columnsOf(state), state.droppedBy])).toEqual([[['id'], undefined], [['id', 'x', 'y'], undefined]]);
  });

  it('DROP DATABASE は、そのデータベースの表を削除したものとして扱い、一時表とほかのデータベースの表は残す', () => {
    const { schema } = schemaOf('USE d; CREATE TABLE t (a INT); CREATE TEMPORARY TABLE tmp (a INT); CREATE TABLE e.t (a INT); DROP DATABASE d');
    expect(schema.tables.map((state) => state.droppedBy !== undefined)).toEqual([true, false, false]);
  });

  it('ほかのデータベースの表の外部キーが参照する表があると、DROP DATABASE に ERROR 3730 の注意を出す', () => {
    const { script, schema } = schemaOf('CREATE TABLE d.p (id INT PRIMARY KEY); CREATE TABLE e.c (x INT, FOREIGN KEY (x) REFERENCES d.p (id)); DROP DATABASE d');
    const problems = schema.problems.get(script.statements[2]!) ?? [];
    expect(problems.map((p) => [p.fails, p.message.includes('ERROR 3730')])).toEqual([[false, true]]);
  });

  it.each([
    ['CREATE TABLE t (a VARCHAR(800)); CREATE INDEX i ON t (a)', 'ERROR 1071'],
    [`CREATE TABLE t (a INT); CREATE INDEX i ON t (a) COMMENT '${'x'.repeat(1025)}'`, 'ERROR 1688'],
  ])('CREATE INDEX でも、ALTER TABLE の ADD INDEX と同じ注意を出す（%#）', (sql, code) => {
    const warningsOf = (text: string) => {
      const { script, schema } = schemaOf(text);
      return (schema.problems.get(script.statements[1]!) ?? []).map((p) => p.message);
    };
    const warnings = warningsOf(sql);
    expect(warnings.join('\n')).toContain(code);
    expect(warnings).toEqual(warningsOf(sql.replace('CREATE INDEX i ON t', 'ALTER TABLE t ADD INDEX i')));
  });
});
