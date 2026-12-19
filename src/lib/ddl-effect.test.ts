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

  it('MODIFY で書き直さなかった属性が消えることを伝える', () => {
    expect(linesOf('ALTER TABLE t MODIFY name VARCHAR(100)').join('\n')).toContain(
      'もとの定義にあって書かなかった NOT NULL・DEFAULT・COMMENT・AUTO_INCREMENT などはなくなります',
    );
  });
});
