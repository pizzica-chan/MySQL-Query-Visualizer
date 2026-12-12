import { describe, expect, it } from 'vitest';
import { buildLocalHtml, canOfferLocalDownload, DIST_APP_SCRIPT_TAG } from './local-html';

const INDEX_HTML = `<!doctype html>
<html lang="ja">
  <head>
    <meta charset="UTF-8" />
    <title>MySQL Query Visualizer</title>
    <link rel="icon" href="./favicon.ico" sizes="16x16 32x32 48x48" />
    <link rel="icon" href="./favicon.svg" type="image/svg+xml" />
    <link rel="apple-touch-icon" href="./apple-touch-icon.png" />
    <style>.app{}</style>
  </head>
  <body>
    <div id="root"></div>
    ${DIST_APP_SCRIPT_TAG}
  </body>
</html>
`;

const ICON = 'data:image/svg+xml;base64,PHN2Zy8+';

describe('buildLocalHtml', () => {
  it('app.js を、置き換えの特別な文字（$& $` $\'）も含めてそのまま埋め込む', () => {
    const js = 'var a="x".replace(/x/,"$&$`$\'$$");console.log(a);';
    const html = buildLocalHtml(INDEX_HTML, js, ICON);

    expect(html).toContain(`<script>${js}</script>`);
    expect(html).not.toContain(DIST_APP_SCRIPT_TAG);
    expect(html.indexOf(`<script>${js}`)).toBeGreaterThan(html.indexOf('<div id="root"></div>'));
  });

  it('ほかのファイルを読まないように、ファビコンを data: URI の 1 つにする', () => {
    const html = buildLocalHtml(INDEX_HTML, 'void 0;', ICON);

    expect(html).not.toMatch(/(?:href|src)="\.\//);
    expect(html).toContain(`<link rel="icon" href="${ICON}" type="image/svg+xml" />`);
    expect(html.match(/<link rel="icon"/g)).toHaveLength(1);
  });

  it('JS に </script や <!-- があると、script がそこで切れるので書き出さない', () => {
    expect(() => buildLocalHtml(INDEX_HTML, 'var s="</script>";', ICON)).toThrow('</script');
    expect(() => buildLocalHtml(INDEX_HTML, 'var s="<!--";', ICON)).toThrow('<!--');
  });

  it('index.html に app.js の読み込みが無ければ書き出さない', () => {
    expect(() => buildLocalHtml(INDEX_HTML.replace(DIST_APP_SCRIPT_TAG, ''), 'void 0;', ICON)).toThrow();
  });
});

describe('canOfferLocalDownload', () => {
  it('公開しているサイト（http / https）のときだけリンクを出す', () => {
    expect(canOfferLocalDownload('https:', false)).toBe(true);
    expect(canOfferLocalDownload('http:', false)).toBe(true);
  });

  it('ダウンロードした HTML（file://）と開発サーバーでは出さない', () => {
    expect(canOfferLocalDownload('file:', false)).toBe(false);
    expect(canOfferLocalDownload('http:', true)).toBe(false);
  });
});
