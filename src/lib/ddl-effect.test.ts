import { describe, expect, it } from 'vitest';
import { DDL_IMPLICIT_COMMIT_NOTE, describeDdlStatements, storedTypeLabel } from './ddl-effect';
import { parseDdl } from './ddl-parser';
import { DDL_VALID_SAMPLES } from './fixtures/ddl-samples';

/** SQL を解析して、作用説明を返す */
function effectsOf(sql: string) {
  return describeDdlStatements(parseDdl(sql).statements);
}

function linesOf(sql: string): string[] {
  return effectsOf(sql).flatMap((effect) => [effect.summary, ...effect.lines.map((line) => line.text)]);
}

describe('DDL の作用説明', () => {
  it.each(DDL_VALID_SAMPLES.map((s) => [s.name, s.sql] as const))('%s の文すべてに、題と要約を付ける', (_name, sql) => {
    for (const effect of effectsOf(sql)) {
      expect(effect.title).not.toBe('');
      expect(effect.summary).not.toBe('');
      // 範囲は SQL の中を指す
      expect(effect.sourceSpan.end).toBeLessThanOrEqual(sql.length);
      for (const line of effect.lines) {
        if (line.sourceSpan) expect(line.sourceSpan.end).toBeLessThanOrEqual(sql.length);
      }
    }
  });

  it('行や表を消す文は、いちばん重い説明にする', () => {
    const tones = effectsOf('DROP TABLE a; TRUNCATE TABLE b; DROP DATABASE c; ALTER TABLE d DROP COLUMN x').map(
      (effect) => effect.tone,
    );
    expect(tones).toEqual(['danger', 'danger', 'danger', 'danger']);
  });

  it('SECONDARY_LOAD と SECONDARY_UNLOAD は、表の行を変えないことを伝える', () => {
    expect(linesOf('ALTER TABLE t SECONDARY_LOAD').join('\n')).toContain('二次エンジン（HeatWave など）に、表のデータを読み込みます');
    expect(linesOf('ALTER TABLE t SECONDARY_UNLOAD').join('\n')).toContain('二次エンジンから表のデータを取り除きます');
  });

  it('要約と同じ文を、説明の行に重ねて出さない', () => {
    for (const effect of effectsOf('DROP TABLE a; TRUNCATE TABLE b; DROP DATABASE c')) {
      expect(effect.lines.map((line) => line.text)).not.toContain(effect.summary);
    }
  });

  it('索引を足すだけの文は、注意の説明にしない', () => {
    expect(effectsOf('CREATE INDEX i ON t (a)')[0]!.tone).toBe('info');
  });

  it('外部キーの ON DELETE と ON UPDATE の動作を説明する', () => {
    const text = linesOf(
      'CREATE TABLE c (p INT, FOREIGN KEY (p) REFERENCES parent (id) ON DELETE CASCADE ON UPDATE SET NULL)',
    ).join('\n');
    expect(text).toContain('削除: 表 parent の行を削除すると、その行を参照するこの表の行も削除します。（ON DELETE CASCADE）');
    expect(text).toContain('更新: 表 parent の列 id の値を変えると、その値を参照するこの表の列 p を NULL にします。（ON UPDATE SET NULL）');
  });

  it('ON DELETE と ON UPDATE を書いていない外部キーは、参照先の表の名前で、既定の動作を説明する', () => {
    const text = linesOf('CREATE TABLE c (p INT, FOREIGN KEY (p) REFERENCES parent (id))').join('\n');
    expect(text).toContain(
      '削除: 表 parent の行は、その行を参照する行がこの表にあると、削除できません。（ON DELETE を書いていないので、既定の NO ACTION。InnoDB では RESTRICT と同じ）',
    );
    expect(text).toContain('更新: 表 parent の列 id の値は、その値を参照する行がこの表にあると、変えられません。');
    expect(text).not.toContain('親の行');
  });

  it('一意索引は、列の名前と先頭の長さを文で説明し、DESC は書かない', () => {
    const text = linesOf(
      'CREATE TABLE t (email VARCHAR(100), name VARCHAR(10), b BLOB, UNIQUE KEY (email(20), name DESC), UNIQUE KEY (b(10)))',
    ).join('\n');
    expect(text).toContain('列 email の先頭 20 文字と列 name の組み合わせが同じ行は、2 行以上入れられません。NULL を含む行は何行でも入れられます。');
    expect(text).toContain('列 b の先頭 10 バイトが同じ行は、2 行以上入れられません。');
    expect(text).not.toContain('DESC');
    // 列の型が分からないときは、文字とバイトの両方を書く
    expect(linesOf('ALTER TABLE t ADD UNIQUE KEY u (c(5))').join('\n')).toContain('列 c の先頭 5 文字（バイナリの型ではバイト）が同じ行は');
    expect(linesOf('ALTER TABLE t ADD PRIMARY KEY (a, b)').join('\n')).toContain('列 a と列 b の組み合わせが主キーになります。');
  });

  it('パーティションの説明は、書いた SQL を前に置かず、名前と分け方を文で書く', () => {
    expect(linesOf('CREATE TABLE t (a INT) PARTITION BY RANGE (a) (PARTITION p0 VALUES LESS THAN (10))').join('\n')).toContain(
      '行を、値の範囲ごとにパーティションに分けて置きます（PARTITION BY RANGE (a) (PARTITION p0 VALUES LESS THAN (10))）。',
    );
    expect(linesOf('ALTER TABLE t PARTITION BY LINEAR KEY (a) PARTITIONS 2')[1]).toBe(
      '行を、列の値から MySQL が計算してパーティションに分け直します（PARTITION BY LINEAR KEY (a) PARTITIONS 2）。',
    );
    expect(linesOf('ALTER TABLE t DROP PARTITION p0, p1').slice(1)).toEqual(['パーティション p0, p1 を削除します。中の行もすべて失われます。']);
    expect(linesOf('ALTER TABLE t TRUNCATE PARTITION ALL').slice(1)).toEqual(['すべてのパーティションの行をすべて削除します。']);
    expect(linesOf('ALTER TABLE t DISCARD PARTITION p2 TABLESPACE')[1]).toBe(
      'パーティション p2 のデータファイル（.ibd）を削除します。中の行は読めなくなります。',
    );
    expect(linesOf('ALTER TABLE t EXCHANGE PARTITION p0 WITH TABLE t2')[1]).toBe('パーティション p0 の行と、表 t2 の行を入れ替えます。');
    expect(linesOf('ALTER TABLE t REORGANIZE PARTITION')[1]).toBe(
      'パーティションを、ストレージエンジンの既定の数（InnoDB では 1 個）に作り直します。行は消えません。',
    );
    expect(linesOf('ALTER TABLE t REBUILD PARTITION LOCAL p0')[1]).toBe('パーティション p0 を作り直します。');
    expect(linesOf('ALTER TABLE t COALESCE PARTITION 2')[1]).toBe(
      'パーティションを 2 個減らします。減らしたパーティションの行は、残りのパーティションに移ります。',
    );
    expect(linesOf('ALTER TABLE t ADD PARTITION (PARTITION p3 VALUES LESS THAN (30))')[1]).toBe(
      'パーティションを足します（ADD PARTITION (PARTITION p3 VALUES LESS THAN (30))）。',
    );
  });

  it('表のオプションは、呼び名を添えて説明する', () => {
    const lines = linesOf("ALTER TABLE t ENGINE=InnoDB, ROW_FORMAT=DYNAMIC, AUTO_INCREMENT=5");
    expect(lines).toContain('ストレージエンジン（ENGINE）を InnoDB にします。表を作り直して行を写すので、大きな表では時間がかかります。');
    expect(lines).toContain('行の形式（ROW_FORMAT）を DYNAMIC にします。');
    expect(lines).toContain('次に足す行の連番（AUTO_INCREMENT）を 5 にします。今ある最大値以下の値なら、最大値 + 1 から始まります。');
    expect(linesOf('CREATE DATABASE d CHARACTER SET utf8mb4')).toContain('既定の文字セット（CHARACTER SET）を utf8mb4 にします。');
  });

  it('ON UPDATE・見えない索引・型の変更・CREATE TABLE … SELECT の列の並びを、言葉で説明する', () => {
    expect(linesOf('CREATE TABLE t (a INT, b TIMESTAMP ON UPDATE CURRENT_TIMESTAMP)')).toContain(
      '列 b は、行を更新してほかの列の値が変わると、そのときの日時（CURRENT_TIMESTAMP）に自動で変わります。',
    );
    expect(linesOf('CREATE TABLE t (a INT, UNIQUE KEY u (a) INVISIBLE)')).toContain(
      '一意索引 u は見えない索引です。行を変えると索引も更新しますが、検索には使いません。値が同じ行を入れられないことは変わりません。',
    );
    expect(linesOf('ALTER TABLE t ALTER INDEX i INVISIBLE')[1]).toContain('検索には使わなくなります。');
    expect(linesOf('CREATE TABLE t (a INT, b INT); ALTER TABLE t MODIFY a VARCHAR(10)').join('\n')).toContain(
      '厳格モード（sql_mode の STRICT_TRANS_TABLES など）ではエラーになり、そうでなければ値が切り詰められて変わります。',
    );
    expect(linesOf('CREATE TABLE t2 (x INT) SELECT 1 AS a')[0]).toContain('括弧の中だけに書いた列が先に並び、そのあとに SELECT の結果の列が並びます。');
    expect(DDL_IMPLICIT_COMMIT_NOTE).toContain('始めていたトランザクションもその時点で確定する');
  });

  it('列に書いた REFERENCES が外部キーにならないことを伝える', () => {
    expect(linesOf('CREATE TABLE c (p INT REFERENCES parent (id))').join('\n')).toContain('外部キーになりません');
  });

  it('今ある行で失敗する変更は、注意の説明にする', () => {
    const [effect] = effectsOf('ALTER TABLE t ADD UNIQUE KEY u (email)');
    expect(effect!.tone).toBe('caution');
    expect(effect!.lines.map((l) => l.text)).toContain('今ある行に値の同じ行があると、エラーになり、索引を作れません。');
  });

  it('同じ SQL で作った表の MODIFY は、型の変わり方となくなる属性を具体的に伝える', () => {
    // MySQL 8.4.13 でも、主キーの id は NOT NULL のまま、a は NOT NULL・DEFAULT・COMMENT がなくなった
    const lines = linesOf(`CREATE TABLE m1 (id INT PRIMARY KEY, a INT NOT NULL DEFAULT 1 COMMENT 'x');
ALTER TABLE m1 MODIFY id BIGINT, MODIFY a BIGINT;`);
    expect(lines).toContain('列 id の型を INT から BIGINT に変えます。');
    expect(lines).toContain("もとの定義にあった NOT NULL・DEFAULT 1・COMMENT 'x' は、書いていないのでなくなります（索引は残ります）。");
    expect(lines.filter((line) => line.startsWith('もとの定義にあった'))).toHaveLength(1);
  });

  it('同じ SQL で作った表の CHANGE で名前だけを変えるときは、型の注意を出さない', () => {
    const lines = linesOf('CREATE TABLE t (a INT NOT NULL); ALTER TABLE t CHANGE a b INT NOT NULL;');
    expect(lines).toContain('列 a の名前を b に変えます。');
    expect(lines.join('\n')).not.toContain('新しい型に合わないと');
  });

  it('前の文の定義から MySQL がエラーにすると分かる文は、そのことを最初に伝える', () => {
    const effects = effectsOf(`CREATE TABLE pa (id INT PRIMARY KEY);
CREATE TABLE ch (p INT, KEY k (p), CONSTRAINT fkc FOREIGN KEY (p) REFERENCES pa (id));
ALTER TABLE ch DROP INDEX k;`);
    const last = effects[effects.length - 1]!;
    expect(last.lines[0]).toMatchObject({ text: '索引 k は外部キーが使っているので、消すと MySQL はエラーにします（ERROR 1553）。', tone: 'caution' });
    expect(last.tone).toBe('caution');
  });

  it('MySQL がエラーにする文は、行や表を消す文でも、何も変わらないことを要約にして注意の説明にする', () => {
    const effects = effectsOf('CREATE TABLE t (a INT, b INT);\nALTER TABLE t DROP COLUMN b, DROP COLUMN zz;');
    const last = effects[effects.length - 1]!;
    expect(last.summary).toBe('MySQL がエラーにするので、この文を実行しても何も変わりません。下は、エラーにならなかったときの作用です。');
    expect(last.tone).toBe('caution');
  });

  it('MODIFY で書き直さなかった属性が消えることを伝える', () => {
    expect(linesOf('ALTER TABLE t MODIFY name VARCHAR(100)').join('\n')).toContain(
      'もとの定義にあって書かなかった NOT NULL・DEFAULT・COMMENT・AUTO_INCREMENT などはなくなります',
    );
  });
});

describe('型の別名と MySQL が作る型', () => {
  // 本物の MySQL での型は mysql-real.verify.test.ts で確かめている
  const storedOf = (type: string) => {
    const statement = parseDdl(`CREATE TABLE t (a ${type})`).statements[0]!;
    if (statement.kind !== 'createTable') throw new Error('CREATE TABLE ではありません');
    return storedTypeLabel(statement.columns[0]!.type);
  };
  it.each([
    ['BOOL', 'TINYINT(1)'],
    ['YEAR(4)', 'YEAR'],
    ['YEAR UNSIGNED', 'YEAR'],
    ['SERIAL', 'BIGINT UNSIGNED'],
    ['INTEGER', 'INT'],
    ['DEC(5)', 'DECIMAL(5,0)'],
    ['NUMERIC', 'DECIMAL(10,0)'],
    ['DOUBLE PRECISION', 'DOUBLE'],
    ['CHARACTER', 'CHAR(1)'],
    ['NATIONAL VARCHAR(5)', 'VARCHAR(5)'],
    ['LONG VARCHAR', 'MEDIUMTEXT'],
    ['VARCHAR(10) CHARACTER SET binary', 'VARBINARY(10)'],
    ['TEXT CHARSET binary', 'BLOB'],
    ['BLOB(70000)', 'MEDIUMBLOB'],
    ['BLOB(300)', 'BLOB'],
    ['TEXT(64) CHARSET utf8mb4', 'TEXT'],
    ['TEXT(63) CHARSET utf8mb4', 'TINYTEXT'],
  ])('%s は %s で作る', (type, stored) => {
    expect(storedOf(type)).toBe(stored);
  });
  it.each(['INT', 'INT(11)', 'VARCHAR(5)', 'DECIMAL(5,2)', 'REAL', 'TEXT(100)', 'CHAR(3)'])('%s には添えない', (type) => {
    expect(storedOf(type)).toBeUndefined();
  });


  it.each(['id SERIAL', 'id BIGINT SERIAL DEFAULT VALUE', 'id INT PRIMARY KEY', 'id INT AUTO_INCREMENT PRIMARY KEY'])(
    'ADD %s を、NULL になると説明しない',
    (column) => {
      const text = linesOf(`ALTER TABLE t ADD ${column}`).join('\n');
      expect(text).not.toContain('NULL になります');
      expect(text).toMatch(/主キー|一意索引/);
      expect(text.includes('自動で連番が入ります')).toBe(column !== 'id INT PRIMARY KEY');
    },
  );

  it.each([
    ['int', 'INT NOT NULL', false],
    ['INTEGER', 'INT', false],
    ['INT(11)', 'INT', false],
    ['DECIMAL', 'DECIMAL(10,0)', false],
    ['INT', 'INT UNSIGNED', true],
    ['INT', 'BIGINT', true],
    ['VARCHAR(10)', 'VARCHAR(20)', true],
    ["ENUM('a')", "ENUM('A')", true],
  ])('%s から %s への MODIFY で、型が変わるか: %s', (from, to, changed) => {
    const text = linesOf(`CREATE TABLE t (a ${from}); ALTER TABLE t MODIFY a ${to}`).join('\n');
    expect(text.includes('今ある値が新しい型に合わないと')).toBe(changed);
  });

  it('MODIFY で生成列でなくすと、式がなくなることを伝える', () => {
    const text = linesOf('CREATE TABLE t (a INT, b INT AS (a + 1) STORED); ALTER TABLE t MODIFY b INT').join('\n');
    expect(text).toContain('生成列の式 (a + 1)');
  });
});
