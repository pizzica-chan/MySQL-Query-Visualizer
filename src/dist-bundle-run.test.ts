import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { describe, expect, it } from 'vitest';
import { STORAGE_KEY } from './lib/app-persistence';
import { DDL_SAMPLE_SQL } from './lib/ddl-parser';
import { DELETE_SAMPLE_SQL, SAMPLE_SQL, UNION_SAMPLE_SQL, UPDATE_SAMPLE_SQL } from './lib/parser';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST_HTML = resolve(PROJECT_ROOT, 'dist/index.html');
const DIST_JS = resolve(PROJECT_ROOT, 'dist/assets/app.js');

/**
 * ビルドした dist/assets/app.js を、保存した SQL を読み込んだ状態で動かし、
 * 画面が描けるかと、エラーが出ないかを確かめる。
 * ソースのテストでは通っても、ビルドで書き換えた JS だけが壊れることがある
 * （target を es2015 にしていたとき、BigInt の ** が Math.pow になり、DDL のサンプルで画面が消えた）。
 */
async function runBundle(sql: string): Promise<{ rootLength: number; errors: string[]; text: string }> {
  const window = new Window({
    url: 'https://example.test/',
    settings: { disableJavaScriptFileLoading: true, disableCSSFileLoading: true },
  });
  const errors: string[] = [];
  window.addEventListener('error', (event) => {
    const e = event as unknown as { error?: Error; message?: string };
    errors.push(e.error?.stack ?? e.message ?? 'error');
  });
  window.console.error = (...args: unknown[]) => {
    errors.push(args.map((a) => (a instanceof Error ? a.stack : String(a))).join(' '));
  };
  const html = readFileSync(DIST_HTML, 'utf8').replace(/<script[^>]*src="[^"]*app\.js"[^>]*><\/script>/, '');
  window.document.write(html);
  window.localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({ sql, sqlA: '', sqlB: '', resolveAliases: false, mode: 'analyze' }),
  );
  try {
    window.eval(readFileSync(DIST_JS, 'utf8'));
  } catch (e) {
    errors.push(e instanceof Error ? (e.stack ?? e.message) : String(e));
  }
  let rootLength = 0;
  let text = '';
  for (let i = 0; i < 50; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
    const root = window.document.getElementById('root');
    rootLength = root?.innerHTML.length ?? 0;
    text = root?.textContent ?? '';
    if (errors.length > 0 || (rootLength > 0 && !text.includes('解析中'))) break;
  }
  await window.happyDOM.close();
  return { rootLength, errors, text };
}

describe.skipIf(!existsSync(DIST_JS))('ビルドした app.js で保存した SQL を解析できる', () => {
  const samples: [string, string][] = [
    ['SELECT', SAMPLE_SQL],
    ['UPDATE', UPDATE_SAMPLE_SQL],
    ['DELETE', DELETE_SAMPLE_SQL],
    ['UNION', UNION_SAMPLE_SQL],
    ['DDL', DDL_SAMPLE_SQL],
  ];
  it.each(samples)('%s のサンプル', async (_name, sql) => {
    const { rootLength, errors, text } = await runBundle(sql);
    expect(errors).toEqual([]);
    expect(rootLength).toBeGreaterThan(0);
    expect(text).not.toContain('解析中');
  }, 20000);
});
