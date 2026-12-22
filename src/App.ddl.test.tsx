// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import { STORAGE_KEY } from './lib/app-persistence';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

function renderWith(state: { mode: 'analyze' | 'compare'; sql?: string; sqlA?: string; sqlB?: string }) {
  window.localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({ sql: '', sqlA: '', sqlB: '', resolveAliases: false, ...state }),
  );
  act(() => root.render(<App />));
}

describe('App — DDL の解析', () => {
  it('CREATE TABLE を入れると、表の定義に列と型を出す', () => {
    renderWith({
      mode: 'analyze',
      sql: 'CREATE TABLE users (id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, email VARCHAR(255) NOT NULL UNIQUE)',
    });
    expect(host.querySelector('.error-state')).toBeNull();
    const names = [...host.querySelectorAll('.ddl-column-name')].map((cell) => cell.textContent);
    expect(names).toEqual(['idPK', 'emailUQ']);
    const types = [...host.querySelectorAll('.ddl-column-type')].map((cell) => cell.textContent);
    expect(types).toEqual(['BIGINT UNSIGNED', 'VARCHAR(255)']);
  });

  it('型の別名を書いた列には、MySQL が作る型を添える', () => {
    renderWith({ mode: 'analyze', sql: 'CREATE TABLE t (a BOOL, b VARCHAR(10) CHARACTER SET binary, c INT(11), d INTEGER)' });
    const notes = [...host.querySelectorAll('.ddl-column-type')].map((cell) => cell.querySelector('.ddl-column-stored-type')?.textContent ?? '');
    expect(notes).toEqual(['MySQL では TINYINT(1)', 'MySQL では VARBINARY(10)', '', 'MySQL では INT']);
  });

  it('表の定義には、あとの ALTER TABLE を当てた列を出し、足した列と変えた列に印を付ける', () => {
    renderWith({
      mode: 'analyze',
      sql: 'CREATE TABLE t (a INT, b INT);\nALTER TABLE t ADD c INT AFTER a, MODIFY b BIGINT NOT NULL;',
    });
    const names = [...host.querySelectorAll('.ddl-column-name')].map((cell) => cell.textContent);
    expect(names).toEqual(['a', 'c追加', 'b変更']);
    const types = [...host.querySelectorAll('.ddl-column-type')].map((cell) => cell.textContent);
    expect(types).toEqual(['INT', 'INT', 'BIGINT']);
    expect(host.querySelector('.ddl-schema-notes')?.textContent).toContain('最後の定義です');
  });

  it('表の既定の文字セットを変えたあと、前からある列の文字セットが今の既定と違うことを出す', () => {
    renderWith({
      mode: 'analyze',
      sql: 'CREATE TABLE t (a VARCHAR(5)) DEFAULT CHARSET=latin1;\nALTER TABLE t DEFAULT CHARACTER SET utf8mb4, ADD b VARCHAR(5);',
    });
    const others = [...host.querySelectorAll('.ddl-column-other')].map((cell) => cell.textContent);
    expect(others).toEqual(['文字セット latin1（作ったときの表の既定）', '']);
  });

  it('表の定義では、生成列の求め方と、MySQL が付けた名前を言葉で書く', () => {
    renderWith({
      mode: 'analyze',
      sql: 'CREATE TABLE p (id INT PRIMARY KEY);\nCREATE TABLE t (a INT, b INT AS (a * 2), c INT AS (a + 1) STORED, FOREIGN KEY (a) REFERENCES p (id));',
    });
    const defaults = [...host.querySelectorAll('.ddl-column-default')].map((cell) => cell.textContent);
    expect(defaults).toContain('生成列（VIRTUAL、読むときに求める）: a * 2');
    expect(defaults).toContain('生成列（STORED、書き込むときに求めて保存）: a + 1');
    expect(host.textContent).toContain('名前を書かなかったので、MySQL が付けた名前');
  });

  it('作用説明のタブに切り替えると、文ごとの作用を出す', () => {
    renderWith({ mode: 'analyze', sql: 'CREATE TABLE t (a INT);\nDROP TABLE t;' });
    const effectTab = host.querySelector<HTMLButtonElement>('[data-tab-id="effect"]');
    act(() => effectTab!.click());
    const titles = [...host.querySelectorAll('.ddl-effect-title')].map((title) => title.textContent);
    expect(titles).toEqual(['CREATE TABLE t', 'DROP TABLE t']);
    expect(host.querySelector('.ddl-effect--danger')).not.toBeNull();
  });

  it('CREATE TABLE の無い DDL は、作用説明のタブだけを出す', () => {
    renderWith({ mode: 'analyze', sql: 'ALTER TABLE t ADD COLUMN b INT' });
    const tabs = [...host.querySelectorAll('.ddl-result-tabs [role="tab"]')].map((tab) => tab.getAttribute('data-tab-id'));
    expect(tabs).toEqual(['effect']);
    expect(host.querySelector('.ddl-effect-title')?.textContent).toBe('ALTER TABLE t');
  });

  it('DDL の構文の誤りは、位置を付けて解析エラーに出す', () => {
    renderWith({ mode: 'analyze', sql: 'CREATE TABLE t (name VARCHAR NOT NULL)' });
    expect(host.querySelector('.error-message')?.textContent).toContain('VARCHAR には長さが必要です');
  });

  it('SQL 前後比較では DDL を比べず、解析で見られることを伝える', () => {
    renderWith({ mode: 'compare', sqlA: 'CREATE TABLE t (a INT)', sqlB: 'SELECT 1' });
    expect(host.textContent).toContain('SQL 前後比較では DDL（CREATE TABLE など）を比べられません');
  });

  it('列の名前の大文字と小文字が違っても、主キー・一意索引・外部キーの印と NOT NULL を出す', () => {
    renderWith({
      mode: 'analyze',
      sql: 'CREATE TABLE t (ID INT, Mail INT, Pid INT, n SERIAL, PRIMARY KEY (id), UNIQUE (mail), FOREIGN KEY (pid) REFERENCES p (id))',
    });
    const rows = [...host.querySelectorAll('.ddl-column-row')].map((row) => [
      [...row.querySelectorAll('.ddl-key')].map((key) => key.textContent),
      row.querySelector('.ddl-column-null')?.textContent,
    ]);
    expect(rows).toEqual([[['PK'], 'NOT NULL'], [['UQ'], 'NULL'], [['FK'], 'NULL'], [['UQ'], 'NOT NULL']]);
  });
});
