import { describe, expect, it } from 'vitest';
import { describeDdlStatements } from './ddl-effect';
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
    expect(text).toContain('親の行を削除すると、この表の対応する行も削除します。');
    expect(text).toContain('親の行の参照先の値を変えると、この表の対応する行の列を NULL にします。');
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
