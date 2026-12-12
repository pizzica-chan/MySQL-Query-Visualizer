/**
 * ローカル版（1 ファイルの HTML）を作る処理。ビルドの最後に vite.config.ts から呼ぶ。
 * 公開しているサイトでは、ヘッダーのリンクからこのファイルをダウンロードできる。
 * ダウンロードしたファイルは、ほかのファイルが無くても、ブラウザで開くだけで動く
 */

/** dist/ に置く、ダウンロード用の HTML のファイル名 */
export const LOCAL_HTML_FILE_NAME = 'mysql-query-visualizer.html';

/** dist/index.html が app.js を読み込む script（vite.config.ts の fixDistHtml が書く） */
export const DIST_APP_SCRIPT_TAG = '<script defer src="./assets/app.js"></script>';

const ICON_LINK_PATTERN = /<link rel="(?:icon|apple-touch-icon)"[^>]*>\s*/g;

/**
 * dist/index.html の app.js の読み込みを、app.js の中身に置き換える。
 * ファビコンも、別のファイルを読まないように data: URI の SVG 1 つにする
 */
export function buildLocalHtml(indexHtml: string, appJs: string, faviconDataUri: string): string {
  const scriptIndex = indexHtml.indexOf(DIST_APP_SCRIPT_TAG);
  if (scriptIndex < 0 || indexHtml.indexOf(DIST_APP_SCRIPT_TAG, scriptIndex + 1) >= 0) {
    throw new Error(`[local-html] index.html に ${DIST_APP_SCRIPT_TAG} が 1 つだけあることを前提にしています`);
  }
  // HTML は <script> の中でも </script と <!-- を特別に扱う。JS に含まれていると、script の終わりの位置が変わる
  const breaking = /<\/script|<!--/i.exec(appJs);
  if (breaking) {
    throw new Error(`[local-html] app.js に「${breaking[0]}」が含まれていて、HTML に埋め込めません`);
  }

  // 置き換えの文字列では $& や $` が特別な意味を持ち、app.js にはこれらが含まれる。
  // String.replace に渡すと JS が壊れる（以前の 1 ファイル版の SyntaxError の原因）ので、切り出してつなぐ
  const withScript =
    indexHtml.slice(0, scriptIndex) +
    `<script>${appJs}</script>` +
    indexHtml.slice(scriptIndex + DIST_APP_SCRIPT_TAG.length);

  // app.js は </head> より後ろにあるので、head の中だけを書き換えれば JS には触れない
  const headEnd = withScript.indexOf('</head>');
  if (headEnd < 0 || headEnd > scriptIndex || !withScript.slice(0, headEnd).includes('</title>')) {
    throw new Error('[local-html] index.html の <head> に <title> があり、app.js の読み込みより前で閉じていることを前提にしています');
  }
  const iconLink = `</title>\n    <link rel="icon" href="${faviconDataUri}" type="image/svg+xml" />`;
  const head = withScript
    .slice(0, headEnd)
    .replace(ICON_LINK_PATTERN, () => '')
    .replace('</title>', () => iconLink);
  return head + withScript.slice(headEnd);
}

/**
 * ローカル版のダウンロードのリンクを出すか。公開しているサイト（http / https）のときだけ出す。
 * ダウンロードした HTML（file://）の隣にはローカル版のファイルが無く、開発サーバーにも無い
 */
export function canOfferLocalDownload(protocol: string, isDevServer: boolean): boolean {
  return !isDevServer && (protocol === 'http:' || protocol === 'https:');
}
