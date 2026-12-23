import { isDashLineCommentStart } from './sql-lex';
import type { SourceSpan } from './types';
import type { DdlNote } from './ddl-types';

/**
 * DDL の解析に使う字句。位置（start・end）は入力 SQL 上のオフセット。
 * - word: 引用符で囲まない名前とキーワード
 * - quoted: バッククォートで囲んだ名前
 * - string: 文字列（'…' と、既定の sql_mode では文字列になる "…"）
 * - number / hex / bit: 数値、X'…' や 0x…、B'…' や 0b…
 * - variable: @x、@@x（DDL の解析では使わない。SET などの文を読み飛ばすのに使う）
 * - punct: 記号
 */
export interface DdlToken {
  kind: 'word' | 'quoted' | 'string' | 'number' | 'hex' | 'bit' | 'variable' | 'punct';
  /** SQL に書いたとおりの字句 */
  text: string;
  /** 名前・文字列の中身（引用符を外し、エスケープを戻したもの）。記号と数値は text と同じ */
  value: string;
  /** word のときの大文字 */
  upper: string;
  /** string のとき、"…" で書いたか */
  doubleQuoted?: boolean;
  /** string のとき、N'…' の N */
  national?: boolean;
  start: number;
  end: number;
}

export class DdlSyntaxError extends Error {
  span: SourceSpan;
  constructor(message: string, span: SourceSpan) {
    super(message);
    this.span = span;
  }
}

/** オフセットを 1 始まりの行・列に変える */
export function ddlLineColumn(sql: string, offset: number): string {
  const before = sql.slice(0, offset);
  const lastNewline = before.lastIndexOf('\n');
  return `${before.split('\n').length} 行 ${offset - lastNewline} 列`;
}

/**
 * SQL の区切りになる空白。全角の空白や NBSP は、MySQL が名前の文字として読むので含めない。
 * SQL の先頭の BOM は、mysql クライアントと同じく読み飛ばす（lexDdl）
 */
export function isSqlSpace(ch: string | undefined): boolean {
  return ch !== undefined && ' \t\n\v\f\r'.includes(ch);
}

/** 引用符で囲まない名前に使える文字（MySQL 8.4 リファレンス 11.2 Schema Object Names） */
export function isIdentChar(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  const code = ch.charCodeAt(0);
  return /[0-9A-Za-z$_]/.test(ch) || (code >= 0x80 && code <= 0xffff);
}

/**
 * /*!NNNNN … *\/ の中身を実行する MySQL のバージョンの上限。これより新しいバージョンを書いたものは、
 * MySQL 8.4 ではコメントとして読み飛ばされる（MySQL 8.4 リファレンス 11.7 Comments）
 */
const EXECUTED_COMMENT_MAX_VERSION = 80499;

const STRING_ESCAPES: Record<string, string> = {
  '0': '\0',
  b: '\b',
  n: '\n',
  r: '\r',
  t: '\t',
  Z: '\x1a',
};

/**
 * 文字列を読み、終わりの位置と中身を返す。既定の sql_mode どおり、バックスラッシュをエスケープとして扱う。
 * 閉じていなければ null
 */
function readString(sql: string, pos: number, quote: string): { end: number; value: string } | null {
  let value = '';
  let i = pos + 1;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (ch === '\\' && i + 1 < sql.length) {
      const next = sql[i + 1]!;
      // \% と \_ はバックスラッシュを残す（LIKE のための書き方。11.1.1 String Literals）
      value += next === '%' || next === '_' ? `\\${next}` : (STRING_ESCAPES[next] ?? next);
      i += 2;
      continue;
    }
    if (ch === quote) {
      if (sql[i + 1] === quote) {
        value += quote;
        i += 2;
        continue;
      }
      return { end: i + 1, value };
    }
    value += ch;
    i += 1;
  }
  return null;
}

const MULTI_CHAR_PUNCTS = ['<=>', '->>', '<=', '>=', '<>', '!=', ':=', '||', '&&', '<<', '>>', '->'];

export interface DdlLexResult {
  tokens: DdlToken[];
  notes: DdlNote[];
}

/**
 * SQL を字句に分ける。コメントは読み飛ばし、/*! … *\/ と /*!NNNNN … *\/（NNNNN が 80499 以下）の中身は SQL として読む。
 * SHOW CREATE TABLE や mysqldump は、INVISIBLE や PARTITION BY をこの形のコメントに入れて出力する
 */
export function lexDdl(sql: string): DdlLexResult {
  const tokens: DdlToken[] = [];
  const notes: DdlNote[] = [];
  /** 実行されるコメント（/*! … *\/）の中を読んでいるときの、コメントの始まり */
  let executableStart: number | null = null;
  let i = 0;

  const push = (kind: DdlToken['kind'], start: number, end: number, value?: string, extra?: Partial<DdlToken>) => {
    const text = sql.slice(start, end);
    tokens.push({ kind, text, value: value ?? text, upper: kind === 'word' ? text.toUpperCase() : '', start, end, ...extra });
  };

  while (i < sql.length) {
    const ch = sql[i]!;
    if (isSqlSpace(ch) || (i === 0 && ch === '\ufeff')) {
      i += 1;
      continue;
    }
    if (executableStart !== null && ch === '*' && sql[i + 1] === '/') {
      executableStart = null;
      i += 2;
      continue;
    }
    if (ch === '#' || isDashLineCommentStart(sql, i)) {
      const newline = sql.indexOf('\n', i);
      i = newline < 0 ? sql.length : newline + 1;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const close = sql.indexOf('*/', i + 2);
      if (sql[i + 2] === '!' && executableStart === null) {
        if (close < 0) throw new DdlSyntaxError(`${ddlLineColumn(sql, i)}の「/*!」のコメントが閉じていません`, { start: i, end: i + 3 });
        const version = /^\d{5,6}/.exec(sql.slice(i + 3, i + 9))?.[0];
        if (version && Number(version) > EXECUTED_COMMENT_MAX_VERSION) {
          notes.push({
            message: `「/*!${version}」で始まるコメントは、MySQL ${formatVersion(version)} 以降でだけ実行されます。MySQL 8.4 では実行されないので、中身を読んでいません`,
            sourceSpan: { start: i, end: close + 2 },
          });
          i = close + 2;
          continue;
        }
        executableStart = i;
        i += 3 + (version?.length ?? 0);
        continue;
      }
      if (close < 0) throw new DdlSyntaxError(`${ddlLineColumn(sql, i)}の「/*」のコメントが閉じていません`, { start: i, end: i + 2 });
      i = close + 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const read = readString(sql, i, ch);
      if (!read) throw new DdlSyntaxError(`${ddlLineColumn(sql, i)}の「${ch}」で始まる文字列が閉じていません`, { start: i, end: i + 1 });
      push('string', i, read.end, read.value, ch === '"' ? { doubleQuoted: true } : undefined);
      i = read.end;
      continue;
    }
    if (ch === '`') {
      let value = '';
      let j = i + 1;
      let closed = false;
      while (j < sql.length) {
        if (sql[j] === '`') {
          if (sql[j + 1] === '`') {
            value += '`';
            j += 2;
            continue;
          }
          closed = true;
          j += 1;
          break;
        }
        value += sql[j];
        j += 1;
      }
      if (!closed) throw new DdlSyntaxError(`${ddlLineColumn(sql, i)}の「\`」で始まる名前が閉じていません`, { start: i, end: i + 1 });
      push('quoted', i, j, value);
      i = j;
      continue;
    }
    // X'…'・B'…'・N'…'
    if (/[xXbBnN]/.test(ch) && sql[i + 1] === "'") {
      const read = readString(sql, i + 1, "'");
      if (!read) throw new DdlSyntaxError(`${ddlLineColumn(sql, i)}の「${ch}'」で始まる値が閉じていません`, { start: i, end: i + 2 });
      const upper = ch.toUpperCase();
      if (upper === 'N') push('string', i, read.end, read.value, { national: true });
      else push(upper === 'X' ? 'hex' : 'bit', i, read.end);
      i = read.end;
      continue;
    }
    if (ch === '@') {
      let j = i + 1;
      if (sql[j] === '@') j += 1;
      if (sql[j] === '`' || sql[j] === "'" || sql[j] === '"') {
        const read = sql[j] === '`' ? { end: sql.indexOf('`', j + 1) + 1 } : readString(sql, j, sql[j]!);
        j = read && read.end > 0 ? read.end : sql.length;
      } else {
        while (j < sql.length && (isIdentChar(sql[j]) || sql[j] === '.')) j += 1;
      }
      push('variable', i, j);
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(sql[i + 1] ?? '') && !isQualifierDot(tokens, i))) {
      const rest = sql.slice(i);
      const prefixed = /^0x[0-9a-fA-F]+|^0b[01]+/.exec(rest);
      if (prefixed && !isIdentChar(sql[i + prefixed[0].length])) {
        push(prefixed[0][1] === 'x' ? 'hex' : 'bit', i, i + prefixed[0].length);
        i += prefixed[0].length;
        continue;
      }
      // 名前の区切りの「.」の後ろ（db.1t.c）では、次の「.」は小数点ではない
      const number = (ch !== '.' && isAfterQualifierDot(tokens, i) ? /^\d+/ : /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/).exec(rest)![0];
      // 小数点があれば、後ろに文字が続いても数はそこで終わる（1.5abc は 1.5 と abc）
      if (!isIdentChar(sql[i + number.length]) || number.includes('.')) {
        push('number', i, i + number.length);
        i += number.length;
        continue;
      }
      // 1abc のように数字で始まる名前（数字だけの名前は書けない）
    }
    if (isIdentChar(ch)) {
      let j = i;
      while (j < sql.length && isIdentChar(sql[j])) j += 1;
      push('word', i, j);
      i = j;
      continue;
    }
    const multi = MULTI_CHAR_PUNCTS.find((p) => sql.startsWith(p, i));
    const length = multi?.length ?? 1;
    push('punct', i, i + length);
    i += length;
  }
  if (executableStart !== null) {
    throw new DdlSyntaxError(`${ddlLineColumn(sql, executableStart)}の「/*!」のコメントが閉じていません`, {
      start: executableStart,
      end: executableStart + 3,
    });
  }
  return { tokens, notes };
}

/** 直前の字句が名前のとき、「.」は名前の区切り（db.tbl）で、数値の小数点ではない */
function isQualifierDot(tokens: readonly DdlToken[], pos: number): boolean {
  const prev = tokens[tokens.length - 1];
  return !!prev && prev.end === pos && (prev.kind === 'word' || prev.kind === 'quoted');
}

/** 直前の字句が、名前のすぐ後ろの「.」か */
function isAfterQualifierDot(tokens: readonly DdlToken[], pos: number): boolean {
  const dot = tokens[tokens.length - 1];
  return !!dot && dot.text === '.' && dot.end === pos && isQualifierDot(tokens.slice(-2, -1), dot.start);
}

/** 80500 → 8.5.0、100000 → 10.0.0 */
function formatVersion(version: string): string {
  const n = Number(version);
  return `${Math.floor(n / 10000)}.${Math.floor(n / 100) % 100}.${n % 100}`;
}
