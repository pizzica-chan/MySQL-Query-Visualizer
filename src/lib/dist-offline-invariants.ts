import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LOCAL_HTML_FILE_NAME } from './local-html';

export const GITHUB_PAGES_BASE = '/MySQL-Query-Visualizer/';

/**
 * dist/ が file:// 直開き（HTTP サーバー不要）向けか検証する。
 * @returns エラーメッセージの配列（空なら OK）
 */
export function validateDistOfflineInvariants(distDir: string): string[] {
  const errors: string[] = [];
  const htmlPath = join(distDir, 'index.html');

  if (!existsSync(htmlPath)) {
    return ['dist/index.html が存在しません'];
  }

  const html = readFileSync(htmlPath, 'utf8');

  if (/<script[^>]+type="module"/i.test(html)) {
    errors.push('ES module の script があります（file:// では外部 module が読めません）');
  }
  if (/<link[^>]+href=["'][^"']*assets\/[^"']+\.css["']/i.test(html)) {
    errors.push('外部 CSS の link があります（index.html へのインライン化が必要です）');
  }
  if (!/<style>[\s\S]+<\/style>/i.test(html)) {
    errors.push('CSS が index.html にインライン化されていません');
  }
  if (html.includes(GITHUB_PAGES_BASE)) {
    errors.push(
      `GitHub Pages 向け base パス (${GITHUB_PAGES_BASE}) が含まれています。` +
        'リポジトリ同梱の dist/ は通常の npm run build（GITHUB_PAGES 未設定）で生成してください',
    );
  }
  if (!/<script defer src="\.\/assets\/app\.js"><\/script>/.test(html)) {
    errors.push('script は <script defer src="./assets/app.js"></script> である必要があります');
  }

  const rootIdx = html.indexOf('id="root"');
  const scriptIdx = html.indexOf('<script defer src="./assets/app.js">');
  if (rootIdx === -1 || scriptIdx === -1 || scriptIdx <= rootIdx) {
    errors.push('#root 要素の後ろに app.js の script を配置してください');
  }

  const jsPath = join(distDir, 'assets/app.js');
  if (!existsSync(jsPath)) {
    errors.push('dist/assets/app.js が存在しません');
  } else {
    const js = readFileSync(jsPath, 'utf8');
    if (js.includes(GITHUB_PAGES_BASE)) {
      errors.push(`app.js に GitHub Pages 向け base パス (${GITHUB_PAGES_BASE}) が含まれています`);
    }
    errors.push(...validateLocalHtml(distDir, js));
  }

  return errors;
}

/** ローカル版（ダウンロード用の 1 ファイルの HTML）が、ほかのファイルを読まずに動く形か */
function validateLocalHtml(distDir: string, appJs: string): string[] {
  const localPath = join(distDir, LOCAL_HTML_FILE_NAME);
  if (!existsSync(localPath)) {
    return [`dist/${LOCAL_HTML_FILE_NAME}（ローカル版）が存在しません`];
  }
  const html = readFileSync(localPath, 'utf8');
  const errors: string[] = [];
  const label = `dist/${LOCAL_HTML_FILE_NAME}`;

  // 埋め込んだ JS の中の文字列を読み込みの指定と見誤らないよう、JS を除いた HTML で探す
  const fileRefs = html.split(`<script>${appJs}</script>`).join('').match(/<(?:script|link|img)\b[^>]*\s(?:src|href)="(?!data:)[^"]*"/gi);
  if (fileRefs) {
    errors.push(`${label} がほかのファイルを読み込んでいます: ${fileRefs.join(' / ')}`);
  }
  if (!/<style>[\s\S]+<\/style>/i.test(html)) {
    errors.push(`${label} に CSS が埋め込まれていません`);
  }
  const scriptIndex = html.indexOf(`<script>${appJs}</script>`);
  if (scriptIndex < 0) {
    errors.push(`${label} に、dist/assets/app.js と同じ JS がそのまま埋め込まれていません`);
  } else if (scriptIndex < html.indexOf('id="root"')) {
    errors.push(`${label} の JS は #root 要素の後ろに置いてください`);
  }
  return errors;
}

export function assertDistOfflineInvariants(distDir: string): void {
  const errors = validateDistOfflineInvariants(distDir);
  if (errors.length > 0) {
    throw new Error(
      `dist/ は file:// オフライン配布向けではありません:\n${errors.map((e) => `  - ${e}`).join('\n')}`,
    );
  }
}
