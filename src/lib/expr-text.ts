/**
 * 式の表示の文字列と、その中の表の参照（`名前.列` の名前）の位置。
 *
 * 表の参照は、SQL パーサーが列の参照として返したものだけを、表示の文字列を組み立てるときに記録する。
 * 表示の文字列を読み直して `名前.` を探すと、`@@session.sql_mode` の session や、データベース名付きの関数
 * `s.f(1)` の s まで表の参照と読む。別名の置き換え、結合条件が参照する表、実質 INNER JOIN の判定は、
 * 文字列を読み直さずに、この位置を使う。
 *
 * 方言に依らない（名前を引用符で囲むかどうかは、呼び出す側が決めて text に入れる）
 */

/** 表の参照。start と end は text の中の名前の範囲（引用符を含む）。name は引用符を外した名前 */
export interface ExprRef {
  name: string;
  start: number;
  end: number;
  /** データベース名付きの参照（`db.t.c`）の db（引用符を外したもの） */
  schema?: string;
}

export interface ExprText {
  text: string;
  refs: ExprRef[];
}

export type ExprPiece = string | ExprText | null | undefined | false;

export const EMPTY_EXPR: ExprText = { text: '', refs: [] };

export function plainExpr(text: string): ExprText {
  return { text, refs: [] };
}

/** 表の参照の名前だけの式。text は画面に出す書き方（引用符を含む） */
export function refExpr(text: string, name: string, schema?: string): ExprText {
  return { text, refs: [{ name, start: 0, end: text.length, ...(schema !== undefined ? { schema } : {}) }] };
}

function toExpr(piece: ExprPiece): ExprText {
  if (piece === null || piece === undefined || piece === false) return EMPTY_EXPR;
  return typeof piece === 'string' ? plainExpr(piece) : piece;
}

/** つなぐ。後ろの式の参照の位置は、前の文字列の長さだけずらす */
export function concatExpr(...pieces: ExprPiece[]): ExprText {
  let text = '';
  const refs: ExprRef[] = [];
  for (const piece of pieces) {
    const expr = toExpr(piece);
    for (const ref of expr.refs) refs.push({ ...ref, start: ref.start + text.length, end: ref.end + text.length });
    text += expr.text;
  }
  return { text, refs };
}

/** テンプレートリテラルの形でつなぐ（x`${left} = ${right}`） */
export function x(strings: TemplateStringsArray, ...values: ExprPiece[]): ExprText {
  const pieces: ExprPiece[] = [];
  strings.forEach((part, index) => {
    pieces.push(part);
    if (index < values.length) pieces.push(values[index]);
  });
  return concatExpr(...pieces);
}

export function joinExpr(items: ExprPiece[], separator: string): ExprText {
  const pieces: ExprPiece[] = [];
  items.forEach((item, index) => {
    if (index > 0) pieces.push(separator);
    pieces.push(item);
  });
  return concatExpr(...pieces);
}

/**
 * 参照の外の文字列だけを fn で書き換える（キーワードを大文字にするなど）。参照の名前は変えない。
 * index は、参照で区切った何番目の文字列か（先頭は 0）
 */
export function mapPlainText(expr: ExprText, fn: (text: string, index: number) => string): ExprText {
  const pieces: ExprPiece[] = [];
  let pos = 0;
  for (const ref of expr.refs) {
    pieces.push(fn(expr.text.slice(pos, ref.start), pieces.length / 2));
    pieces.push({ text: expr.text.slice(ref.start, ref.end), refs: [{ ...ref, start: 0, end: ref.end - ref.start }] });
    pos = ref.end;
  }
  pieces.push(fn(expr.text.slice(pos), pieces.length / 2));
  return concatExpr(...pieces);
}

/** 前後の空白を除く */
export function trimExpr(expr: ExprText): ExprText {
  const start = expr.text.length - expr.text.trimStart().length;
  const text = expr.text.trim();
  if (start === 0 && text.length === expr.text.length) return expr;
  return {
    text,
    refs: expr.refs
      .filter((ref) => ref.start >= start && ref.end <= start + text.length)
      .map((ref) => ({ ...ref, start: ref.start - start, end: ref.end - start })),
  };
}

/**
 * 参照を書き換える。fn が undefined を返した参照は、そのまま残す。fn が返す式は、自分の参照を持つ
 * （`u` を `mydb.users` にするなら、users を schema が mydb の参照にした式を返す）
 */
export function replaceRefs(expr: ExprText, fn: (ref: ExprRef) => ExprText | undefined): ExprText {
  const pieces: ExprPiece[] = [];
  let pos = 0;
  for (const ref of expr.refs) {
    pieces.push(expr.text.slice(pos, ref.start));
    const replacement = fn(ref);
    pieces.push(
      replacement ?? { text: expr.text.slice(ref.start, ref.end), refs: [{ ...ref, start: 0, end: ref.end - ref.start }] },
    );
    pos = ref.end;
  }
  pieces.push(expr.text.slice(pos));
  return concatExpr(...pieces);
}

/**
 * text に対応する式。expr が text と同じ文字列なら expr を、違えば（式を持たない値や、あとで文字列だけを
 * 書き換えた値）、lex で text を読み直して参照を探したものを返す
 */
export function exprForText(
  text: string,
  expr: ExprText | undefined,
  lex: (text: string) => Array<{ name: string; start: number; end: number }>,
): ExprText {
  if (expr && expr.text === text) return expr;
  // 読み直した参照では、データベース名付きの `db.t.c` の db と t がどちらも参照になる。
  // 記録した参照と同じく、t だけを db 付きの参照にする
  const lexed = lex(text);
  const refs: ExprRef[] = [];
  for (const [index, ref] of lexed.entries()) {
    const next = lexed[index + 1];
    if (next && /^\s*\.\s*$/.test(text.slice(ref.end, next.start))) continue;
    const previous = lexed[index - 1];
    const schemaQualified = previous && /^\s*\.\s*$/.test(text.slice(previous.end, ref.start));
    refs.push(schemaQualified ? { ...ref, schema: previous.name } : { ...ref });
  }
  return { text, refs };
}
