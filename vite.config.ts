import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { buildLocalHtml, DIST_APP_SCRIPT_TAG, LOCAL_HTML_FILE_NAME } from './src/lib/local-html';

/** 配布物は file:// 直開きと Cloudflare の両方で動く相対パス */
const base = './';

function assetRelativePath(href: string): string {
  const assetsIndex = href.indexOf('assets/');
  if (assetsIndex >= 0) return href.slice(assetsIndex);
  return href.replace(/^\.\//, '');
}

/**
 * 配布向け HTML 調整 — CSS インライン化、classic script を #root の後ろへ。
 * あわせて、app.js も埋め込んだ 1 ファイルのローカル版（ダウンロード用）を書き出す
 */
function fixDistHtml(): Plugin {
  return {
    name: 'fix-dist-html',
    closeBundle() {
      const distDir = resolve(process.cwd(), 'dist');
      const htmlPath = resolve(distDir, 'index.html');
      let html = readFileSync(htmlPath, 'utf8');

      const cssLinkRe = /<link[^>]*href="([^"]*assets\/[^"]+\.css)"[^>]*>\s*/i;
      const cssMatch = html.match(cssLinkRe);
      if (!cssMatch) {
        throw new Error('[fix-dist-html] dist/index.html に CSS 参照が見つかりません');
      }

      const cssPath = resolve(distDir, assetRelativePath(cssMatch[1]!));
      const css = readFileSync(cssPath, 'utf8');
      // 置き換えの文字列では $& や $` が特別な意味を持つ。CSS をそのまま入れるため、文字列ではなく関数を渡す
      html = html.replace(cssLinkRe, () => `<style>${css}</style>\n    `);

      const scriptRe = /<script[^>]*\ssrc="([^"]*assets\/[^"]+\.js)"[^>]*>\s*<\/script>/i;
      const scriptMatch = html.match(scriptRe);
      if (!scriptMatch) {
        throw new Error('[fix-dist-html] dist/index.html に JS 参照が見つかりません');
      }

      html = html.replace(scriptMatch[0], '');
      html = html.replace(/<div id="root"><\/div>/, `<div id="root"></div>\n    ${DIST_APP_SCRIPT_TAG}`);

      writeFileSync(htmlPath, html);

      const appJs = readFileSync(resolve(distDir, 'assets/app.js'), 'utf8');
      const faviconSvg = readFileSync(resolve(distDir, 'favicon.svg'));
      const faviconDataUri = `data:image/svg+xml;base64,${faviconSvg.toString('base64')}`;
      writeFileSync(resolve(distDir, LOCAL_HTML_FILE_NAME), buildLocalHtml(html, appJs, faviconDataUri));
    },
  };
}

export default defineConfig({
  base,
  plugins: [react(), fixDistHtml()],
  build: {
    cssCodeSplit: false,
    // BigInt を使うので ES2020 にする。es2015 では BigInt の ** が Math.pow に書き換わり、実行時にエラーになる
    target: 'es2020',
    rollupOptions: {
      output: {
        format: 'iife',
        inlineDynamicImports: true,
        entryFileNames: 'assets/app.js',
        assetFileNames: 'assets/app[extname]',
      },
    },
  },
  test: {
    globals: false,
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
  },
});
