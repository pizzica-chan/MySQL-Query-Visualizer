import { describe, expect, it } from 'vitest';
import { DDL_SAMPLE_SQL, parseDdl } from './ddl-parser';
import { applyDdlStatements, indexName, type DdlTableState } from './ddl-schema';
import { DDL_VALID_SAMPLES } from './fixtures/ddl-samples';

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
    expect(copy.table.checks.map((c) => [c.name, c.expr])).toEqual([[undefined, 'a > 0']]);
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

  it.each(DDL_VALID_SAMPLES.map((s) => [s.name, s.sql] as const))('%s を当てても例外にならない', (_name, sql) => {
    expect(() => schemaOf(sql)).not.toThrow();
  });
});
