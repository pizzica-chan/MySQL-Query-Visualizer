import {
  createTrailingTriviaTrimmer,
  isDashLineCommentStart,
  isWordChar,
  maskLiteralsAndComments,
  maskNonCode,
  readBacktickIdentifierEnd,
  readBalancedParenEnd,
  readBlockCommentEnd,
  readHashLineCommentEnd,
  readLineCommentEnd,
  readQuotedStringEnd,
  type CodeRegion,
} from './sql-lex';
import { rewriteEdits, type SqlEdit } from './expression-rewrites';
import type { ExpressionRewrite, JoinGroup } from './query-grammar';
import type { ConditionNode, ParsedQuery, SourceSpan, SqlFragment } from './types';

export type { CodeRegion };
export { findCodeRegions, maskNonCode } from './sql-lex';

/**
 * 行ロックの指定（`FOR SHARE SKIP LOCKED` など）。selectStart はこの指定を持つ SELECT の語の位置。
 * どちらも前処理に渡した SQL の座標
 */
export interface LockingClauseInfo {
  text: string;
  sourceSpan: SourceSpan;
  selectStart: number;
}

/** UPDATE の SET の index 番目（0 から）の項目の左辺に書いたデータベース名（引用符を外したもの） */
export interface SetColumnSchema {
  index: number;
  schema: string;
}

/** 表の後ろの `PARTITION (p0, p1)`。sourceSpan は前処理に渡した SQL の座標 */
export interface TableModifierInfo {
  kind: 'partition';
  text: string;
  sourceSpan: SourceSpan;
}

export interface PreprocessResult {
  sql: string;
  /** 取り除いた行ロックの指定（書いた順）。parser.ts が、指定を書いた SELECT に持たせる */
  lockingClauses: LockingClauseInfo[];
  /** 結果の行き先（`INTO @x`・`INTO OUTFILE '…'`）。書いたとおりの文字列と、元の SQL の位置 */
  intoClause?: SqlFragment;
  /** 取り除いた、表の後ろの PARTITION (…)。読む行を変えるので、parser.ts が直前の表に持たせて作用説明に出す */
  tableModifiers: TableModifierInfo[];
  /** 取り除いた UPDATE IGNORE / DELETE IGNORE の IGNORE（前処理に渡した SQL の座標） */
  dmlIgnoreSpan?: SourceSpan;
  /** 取り除いた、SET の項目の左辺のデータベース名（`SET s.o.v = 1` の s）。parser.ts が SET の項目に戻す */
  setColumnSchemas: SetColumnSchema[];
  /** ALL を空白にした INTERSECT ALL・EXCEPT ALL の、演算子の始まり。parser.ts が ALL を戻す */
  setAllStarts: number[];
  naturalJoinStarts: number[];
  straightJoinHintSelectStarts: number[];
  /** straightJoinHintSelectStarts と同じ順。元 SQL 上の SELECT … STRAIGHT_JOIN 範囲 */
  straightJoinHintOriginalSpans: SourceSpan[];
  /** preprocessed[i] の文字が元 SQL のどの位置か */
  processedToOriginal: number[];
  /** 前処理で置き換えた関数名（大文字の仮の名前 → 元の名前）。表示では元の名前に戻す */
  renamedFunctions: Map<string, string>;
  /**
   * 前処理で引数の無い関数の呼び出しに置き換えた値（大文字の仮の関数名 → 表示する書き方）。
   * パーサーが読めない `_utf8mb4'abc'` と `0b1010` を置き換える。表示では元の書き方に戻す
   */
  literalPlaceholders: Map<string, string>;
}

interface ProcessState {
  sql: string;
  processedToOriginal: number[];
}

interface RecordedStarts {
  lists: number[][];
}

function initState(sql: string): ProcessState {
  return {
    sql,
    processedToOriginal: Array.from({ length: sql.length }, (_, index) => index),
  };
}

function originalSpanForProcessedRange(state: ProcessState, start: number, end: number): SourceSpan {
  const origStart = state.processedToOriginal[start] ?? start;
  const last = Math.max(start, end - 1);
  const origLast = state.processedToOriginal[last] ?? last;
  return { start: origStart, end: origLast + 1 };
}

/** 左側の splice で processed 長が変わったとき、既に記録した開始位置を補正する */
function adjustRecordedStarts(lists: number[][], spliceStart: number, delta: number): void {
  if (delta === 0) return;
  for (const list of lists) {
    for (let i = 0; i < list.length; i++) {
      if (list[i]! > spliceStart) list[i]! += delta;
    }
  }
}

/** 挿入文字を元範囲へ配る。先頭は origStart、末尾は origLast に載せ、置換全体の span が潰れるのを防ぐ */
function originalOffsetsForInsertion(
  state: ProcessState,
  start: number,
  end: number,
  insertedLength: number,
): number[] {
  if (insertedLength === 0) return [];

  const origStart =
    state.processedToOriginal[start] ??
    state.processedToOriginal[Math.max(0, end - 1)] ??
    start;
  const origLast =
    end > start ? (state.processedToOriginal[end - 1] ?? origStart) : origStart;

  return Array.from({ length: insertedLength }, (_, i) => {
    if (i === insertedLength - 1) return origLast;
    const mapped = origStart + i;
    return mapped < origLast ? mapped : origLast;
  });
}

/**
 * 引用符なしの識別子のうち、ASCII 以外の文字か `$` を含むもの（テーブル、ユーザー2、a$b など）。
 * MySQL は U+0080〜U+FFFF を識別子に認めるが（MySQL 8.4 リファレンス 11.2）、node-sql-parser は
 * 漢字と一部のラテン文字しか認めず、カタカナやひらがなのテーブル名で構文エラーになる。
 * 文字・数字・結合文字だけの並びに限る。全角の空白や記号を含む並びは書き換えず、パーサーのエラーで位置を示す
 */
const NON_ASCII_IDENTIFIER_RE = /[\w$\p{L}\p{N}\p{M}]+/gu;

/**
 * ASCII 以外の文字を含む識別子をバッククォートで囲む。囲んでも識別子の名前は変わらない。
 * 文字列・コメント・すでに囲んである識別子の中と、ユーザー変数（@名前）は書き換えない
 */
function quoteNonAsciiIdentifiers(state: ProcessState, recorded: RecordedStarts): void {
  const masked = maskNonCode(state.sql);
  const runs: Array<{ start: number; end: number }> = [];
  for (const match of masked.matchAll(NON_ASCII_IDENTIFIER_RE)) {
    const text = match[0];
    const start = match.index;
    if (!/[^\x00-\x7f]|\$/.test(text)) continue;
    // U+10000 以降（サロゲートペア）は MySQL の識別子に使えないので、パーサーのエラーに任せる
    if (/[\ud800-\udfff]/.test(text)) continue;
    if (masked[start - 1] === '@') continue;
    runs.push({ start, end: start + text.length });
  }
  for (const { start, end } of runs.reverse()) {
    const map = state.processedToOriginal;
    // 開きのバッククォートは識別子の先頭の文字に、閉じは末尾の文字に対応させる。範囲が元の識別子とちょうど重なる
    state.processedToOriginal = [
      ...map.slice(0, start),
      map[start]!,
      ...map.slice(start, end),
      map[end - 1]!,
      ...map.slice(end),
    ];
    state.sql = state.sql.slice(0, start) + '`' + state.sql.slice(start, end) + '`' + state.sql.slice(end);
    adjustRecordedStarts(recorded.lists, end, 1);
    adjustRecordedStarts(recorded.lists, start, 1);
  }
}

function spliceProcessed(
  state: ProcessState,
  start: number,
  end: number,
  inserted: string,
  recorded?: RecordedStarts,
): void {
  const delta = inserted.length - (end - start);
  const insertedMap = originalOffsetsForInsertion(state, start, end, inserted.length);
  state.sql = state.sql.slice(0, start) + inserted + state.sql.slice(end);
  state.processedToOriginal = [
    ...state.processedToOriginal.slice(0, start),
    ...insertedMap,
    ...state.processedToOriginal.slice(end),
  ];
  if (recorded) adjustRecordedStarts(recorded.lists, start, delta);
}

interface RegexReplacement {
  pattern: RegExp;
  replace: (match: RegExpExecArray) => string;
  recordStartAt?: (processedStart: number) => void;
}

function applyRegexReplacementsInCode(
  state: ProcessState,
  replacements: RegexReplacement[],
  recorded?: RecordedStarts,
): void {
  for (const { pattern, replace, recordStartAt } of replacements) {
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
    const re = new RegExp(pattern.source, flags);
    const matches: Array<{ start: number; end: number; match: RegExpExecArray }> = [];
    const masked = maskNonCode(state.sql);
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(masked)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      let end = m.index + m[0].length;
      if (masked[end - 1] === '(') {
        const closed = readBalancedParenEnd(masked, end - 1);
        if (closed == null) continue;
        end = closed;
      }
      matches.push({
        start: m.index,
        end,
        match: m,
      });
    }

    matches.sort((a, b) => b.start - a.start);
    for (const { start, end, match } of matches) {
      const inserted = replace(match);
      if (recordStartAt) recordStartAt(start);
      spliceProcessed(state, start, end, inserted, recorded);
    }
  }
}

const TABLE_INDEX_HINT_RE =
  /\b(?:USE|FORCE|IGNORE)\s+(?:INDEX|KEY)(?:\s+FOR\s+(?:JOIN|ORDER\s+BY|GROUP\s+BY))?\s*\(/i;

const TABLE_PARTITION_HINT_RE = /\bPARTITION\s*\(/i;

const NATURAL_JOIN_RE =
  /\bNATURAL\s+((?:INNER|LEFT|RIGHT|FULL|CROSS)\s+)?(?:OUTER\s+)?JOIN\b/i;

/**
 * 前処理で取り除く修飾子と、作用説明での扱い。shown は記録して作用説明に出すもの、そうでないものは、
 * 結果の行も SQL の作用も変えない理由を reason に書く（MySQL 8.4 Reference Manual の SELECT・UPDATE・DELETE・Index Hints）。
 * 修飾子を取り除く処理を足すときは、ここに足す。黙って取り除くと、その作用が作用説明から消える
 * （UPDATE IGNORE の IGNORE を取り除き、エラーの行を飛ばすことを説明していなかった）。preprocess-removed.test.ts が確かめる
 */
export const REMOVED_MODIFIER_HANDLING: Record<string, { shown: boolean; reason: string }> = {
  ALL: { shown: false, reason: '既定の動き（重複した行も残す）と同じ' },
  DISTINCT: { shown: true, reason: 'SELECT DISTINCT に置き換えて残す' },
  DISTINCTROW: { shown: true, reason: 'DISTINCT と同じ意味なので、SELECT DISTINCT に置き換えて残す' },
  HIGH_PRIORITY: { shown: false, reason: '表のロックを待つ順番だけを変える' },
  STRAIGHT_JOIN: { shown: true, reason: '位置を記録し、結合の順を指定したと作用説明に書く' },
  SQL_SMALL_RESULT: { shown: false, reason: '一時表の使い方を選ぶオプティマイザへの指定' },
  SQL_BIG_RESULT: { shown: false, reason: '一時表の使い方を選ぶオプティマイザへの指定' },
  SQL_BUFFER_RESULT: { shown: false, reason: '結果を一時表に入れてから返す指定で、返す行は変えない' },
  SQL_NO_CACHE: { shown: false, reason: '非推奨で、何もしない' },
  SQL_CALC_FOUND_ROWS: { shown: false, reason: 'FOUND_ROWS() で読む件数を数えるだけで、返す行は変えない' },
  LOW_PRIORITY: { shown: false, reason: 'ほかのセッションが読み終わるまで実行を遅らせるだけ' },
  QUICK: { shown: false, reason: 'MyISAM で削除のときに索引の葉をまとめないだけ' },
  IGNORE: { shown: true, reason: '位置を記録し、エラーになった行を飛ばすと作用説明に書く' },
  'USE/FORCE/IGNORE INDEX': { shown: false, reason: '行を探すのに使う索引を指定するだけ' },
  PARTITION: { shown: true, reason: '書き方と位置を記録し、指定したパーティションの行だけを読むと作用説明に書く' },
  'SET の列のデータベース名': { shown: true, reason: '記録し、SET の項目に db.tbl.col と書いたとおりに戻す' },
  行ロックの指定: { shown: true, reason: '書き方と位置を記録し、どの行をロックするかを作用説明に書く' },
  'INTO（結果の行き先）': { shown: true, reason: '書き方と位置を記録し、行を返さずに変数やファイルに入れると作用説明に書く' },
  '集約関数の引数の前の ALL': { shown: false, reason: 'COUNT(ALL a) の ALL。既定の動き（重複した値も数える）と同じ' },
  '集合演算を重ねて囲む括弧': { shown: false, reason: '((SELECT … UNION SELECT …)) のように集合演算を重ねて囲んだ括弧で、1 組を残して外しても結果の行は変わらない' },
};

/** SELECT 直後にだけ現れる修飾子。列名・エイリアスとしては消さない */
export const SELECT_MODIFIERS = new Set([
  'ALL',
  'DISTINCT',
  'DISTINCTROW',
  'HIGH_PRIORITY',
  'STRAIGHT_JOIN',
  'SQL_SMALL_RESULT',
  'SQL_BIG_RESULT',
  'SQL_BUFFER_RESULT',
  'SQL_NO_CACHE',
  'SQL_CALC_FOUND_ROWS',
]);

/** UPDATE 直後のオプション修飾子 */
export const UPDATE_OPTION_MODIFIERS = new Set(['LOW_PRIORITY', 'IGNORE']);

/** DELETE 直後のオプション修飾子 */
export const DELETE_OPTION_MODIFIERS = new Set(['LOW_PRIORITY', 'QUICK', 'IGNORE']);

function skipMaskedWhitespace(masked: string, pos: number): number {
  let i = pos;
  while (i < masked.length && /\s/.test(masked[i]!)) i += 1;
  return i;
}

function readWord(masked: string, pos: number): { word: string; end: number } | null {
  if (pos >= masked.length || !/[A-Za-z_]/.test(masked[pos]!)) return null;
  let i = pos + 1;
  while (i < masked.length && /[A-Za-z0-9_]/.test(masked[i]!)) i += 1;
  return { word: masked.slice(pos, i), end: i };
}

function findWholeWordStarts(masked: string, keyword: string): number[] {
  const re = new RegExp(`\\b${keyword}\\b`, 'gi');
  const starts: number[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(masked)) !== null) starts.push(match.index);
  return starts;
}

interface ModifierStrip {
  start: number;
  end: number;
  inserted: string;
  /** UPDATE / DELETE の IGNORE の範囲 */
  ignore?: { start: number; end: number };
  recordStraightJoin?: boolean;
  /** STRAIGHT_JOIN トークン末尾（後続の SQL_SMALL_RESULT 等は含めない） */
  straightJoinEnd?: number;
}

function collectSelectModifierStrips(masked: string): ModifierStrip[] {
  const strips: ModifierStrip[] = [];
  for (const start of findWholeWordStarts(masked, 'SELECT')) {
    let optionEnd = start + 'SELECT'.length;
    let i = skipMaskedWhitespace(masked, optionEnd);
    let hasDistinct = false;
    let hasStraightJoin = false;
    let straightJoinEnd: number | undefined;
    while (true) {
      const token = readWord(masked, i);
      if (!token || !SELECT_MODIFIERS.has(token.word.toUpperCase())) break;
      const option = token.word.toUpperCase();
      if (option === 'DISTINCT' || option === 'DISTINCTROW') hasDistinct = true;
      if (option === 'STRAIGHT_JOIN') {
        hasStraightJoin = true;
        straightJoinEnd = token.end;
      }
      optionEnd = token.end;
      i = skipMaskedWhitespace(masked, token.end);
    }
    if (optionEnd === start + 'SELECT'.length) continue;

    strips.push({
      start,
      end: optionEnd,
      inserted: hasDistinct ? 'SELECT DISTINCT' : 'SELECT',
      recordStraightJoin: hasStraightJoin,
      straightJoinEnd,
    });
  }
  return strips;
}

function collectDmlOptionStrips(
  masked: string,
  keyword: 'UPDATE' | 'DELETE',
  modifiers: Set<string>,
): ModifierStrip[] {
  const strips: ModifierStrip[] = [];
  for (const start of findWholeWordStarts(masked, keyword)) {
    let optionEnd = start + keyword.length;
    let i = skipMaskedWhitespace(masked, optionEnd);
    let found = false;
    let ignore: { start: number; end: number } | undefined;
    while (true) {
      const token = readWord(masked, i);
      if (!token || !modifiers.has(token.word.toUpperCase())) break;
      found = true;
      if (token.word.toUpperCase() === 'IGNORE') ignore = { start: i, end: token.end };
      optionEnd = token.end;
      i = skipMaskedWhitespace(masked, token.end);
    }
    if (!found) continue;
    strips.push({ start, end: optionEnd, inserted: keyword, ...(ignore ? { ignore } : {}) });
  }
  return strips;
}

/** SELECT/UPDATE/DELETE 直後の修飾子だけを剥がす（WHERE や SET の同名識別子は残す） */
function stripStatementOptionModifiers(
  state: ProcessState,
  straightJoinHintSelectStarts: number[],
  straightJoinHintOriginalSpans: SourceSpan[],
  recorded?: RecordedStarts,
): SourceSpan | undefined {
  const masked = maskNonCode(state.sql);
  const strips = [
    ...collectSelectModifierStrips(masked),
    ...collectDmlOptionStrips(masked, 'UPDATE', UPDATE_OPTION_MODIFIERS),
    ...collectDmlOptionStrips(masked, 'DELETE', DELETE_OPTION_MODIFIERS),
  ].sort((a, b) => b.start - a.start);

  let dmlIgnoreSpan: SourceSpan | undefined;
  for (const strip of strips) {
    if (strip.recordStraightJoin) {
      const spanEnd = strip.straightJoinEnd ?? strip.end;
      straightJoinHintSelectStarts.push(strip.start);
      straightJoinHintOriginalSpans.push(originalSpanForProcessedRange(state, strip.start, spanEnd));
    }
    // 文は 1 つだけなので、UPDATE / DELETE の IGNORE も 1 つ。後ろから処理するので、最後に見たものが先頭の文のもの
    if (strip.ignore) dmlIgnoreSpan = originalSpanForProcessedRange(state, strip.ignore.start, strip.ignore.end);
    spliceProcessed(state, strip.start, strip.end, strip.inserted, recorded);
  }
  return dmlIgnoreSpan;
}

/** 複数テーブルの DELETE の対象に書くテーブル名（スキーマ付き・バッククォート付き・末尾の .* を含む） */
// \x60 はバッククォート。テンプレート文字列の中に書けないので、正規表現のエスケープで書く
const DELETE_TARGET_ID = String.raw`(?:\x60(?:[^\x60]|\x60\x60)+\x60|[\w$\u0080-\uFFFF]+)`;
const DELETE_TARGET = `${DELETE_TARGET_ID}(?:\\.${DELETE_TARGET_ID})?(?:\\.\\*)?`;
const DELETE_TARGET_LIST = `${DELETE_TARGET}(?:\\s*,\\s*${DELETE_TARGET})*`;
const DELETE_TARGET_RE = new RegExp(DELETE_TARGET, 'g');
/** DELETE FROM t1, t2 USING ... の形 */
const DELETE_USING_RE = new RegExp(`DELETE(\\s+)FROM\\s+(${DELETE_TARGET_LIST})\\s+USING\\b`, 'iy');
/** DELETE t1, t2 FROM ... の形 */
const DELETE_TARGETS_FROM_RE = new RegExp(`DELETE\\s+(${DELETE_TARGET_LIST})\\s+FROM\\b`, 'iy');

/**
 * 複数テーブルの DELETE を、node-sql-parser が読める形に書き換える。どちらも MySQL では同じ意味になる
 * （MySQL 8.4 リファレンス 15.2.2 DELETE Statement）。
 * - DELETE FROM t1, t2 USING t1 JOIN t2 ... → DELETE t1, t2 FROM t1 JOIN t2 ...
 * - 対象のテーブル名の後ろの .*（DELETE t1.* FROM ...）を外す
 * 対象の並びの間にコメントがあるなど、形が合わないときは書き換えず、パーサーのエラーに任せる
 */
function rewriteMultiTableDelete(state: ProcessState, recorded: RecordedStarts): void {
  const masked = maskNonCode(state.sql);
  const edits: Array<{ start: number; end: number; inserted: string }> = [];
  for (const start of findWholeWordStarts(masked, 'DELETE')) {
    DELETE_USING_RE.lastIndex = start;
    const using = DELETE_USING_RE.exec(state.sql);
    DELETE_TARGETS_FROM_RE.lastIndex = start;
    const plain = using ? null : DELETE_TARGETS_FROM_RE.exec(state.sql);
    const match = using ?? plain;
    if (!match) continue;
    const targets = match[using ? 2 : 1]!;
    const targetsStart = start + match[0].indexOf(targets, using ? 'DELETE'.length + match[1]!.length + 'FROM'.length : 'DELETE'.length);
    for (const target of targets.matchAll(DELETE_TARGET_RE)) {
      if (!target[0].endsWith('.*')) continue;
      const end = targetsStart + target.index + target[0].length;
      edits.push({ start: end - 2, end, inserted: '' });
    }
    if (using) {
      const fromStart = start + 'DELETE'.length + match[1]!.length;
      edits.push({ start: fromStart, end: fromStart + 'FROM'.length, inserted: '' });
      const usingEnd = start + match[0].length;
      edits.push({ start: usingEnd - 'USING'.length, end: usingEnd, inserted: 'FROM' });
    }
  }
  for (const { start, end, inserted } of edits.sort((a, b) => b.start - a.start)) {
    spliceProcessed(state, start, end, inserted, recorded);
  }
}

const AGGREGATE_NAMES =
  'COUNT|SUM|AVG|MIN|MAX|BIT_AND|BIT_OR|BIT_XOR|STD|STDDEV|STDDEV_POP|STDDEV_SAMP|VARIANCE|VAR_POP|VAR_SAMP|JSON_ARRAYAGG|GROUP_CONCAT|ST_COLLECT';
/** 集約関数の引数の前の DISTINCTROW か ALL と、集合演算の DISTINCTROW */
const DISTINCTROW_OR_ALL_RE = new RegExp(
  String.raw`(?<![\w$.\u0080-\uFFFF])(?:(?:${AGGREGATE_NAMES})\s*\(\s*(?:DISTINCTROW|ALL)|(?:UNION|INTERSECT|EXCEPT)\s+DISTINCTROW)(?![\w$\u0080-\uFFFF])`,
  'gi',
);

/**
 * `COUNT(DISTINCTROW a)`・`UNION DISTINCTROW` の DISTINCTROW と、`COUNT(ALL a)` の ALL。MySQL 8.4 では書ける
 * （実際の MySQL 8.4 で確かめた）が、node-sql-parser は読めない。DISTINCTROW は同じ意味の DISTINCT に置き換え、
 * 既定の動きと同じ ALL は空白にする。どちらも長さを変えない
 */
function normalizeDistinctAndAll(state: ProcessState): void {
  for (const { 0: matched, index } of [...maskNonCode(state.sql).matchAll(DISTINCTROW_OR_ALL_RE)]) {
    const word = /\w+$/.exec(matched)![0];
    const start = index + matched.length - word.length;
    const text = (word.toUpperCase() === 'ALL' ? '' : 'DISTINCT').padEnd(word.length);
    state.sql = state.sql.slice(0, start) + text + state.sql.slice(start + word.length);
  }
}

const INTERSECT_OR_EXCEPT_MODIFIER_RE = /(?<![\w$.`\u0080-\uFFFF])(INTERSECT|EXCEPT)(\s+)(ALL|DISTINCT)(?![\w$\u0080-\uFFFF])/gi;

/**
 * `INTERSECT ALL`・`EXCEPT ALL` の ALL と、`INTERSECT DISTINCT`・`EXCEPT DISTINCT` の DISTINCT を空白にする。
 * SQL パーサーは UNION の後ろのほかでは読めない。DISTINCT は書かないときと同じ（MySQL 8.4 リファレンス 15.2.18）なので捨て、
 * ALL は演算子の始まりの位置を返して、parser.ts が構文木に戻す
 */
function blankSetOperatorModifiers(state: ProcessState): number[] {
  const allStarts: number[] = [];
  for (const match of maskNonCode(state.sql).matchAll(INTERSECT_OR_EXCEPT_MODIFIER_RE)) {
    const [matched, , , word] = match;
    if (word!.toUpperCase() === 'ALL') allStarts.push(match.index);
    const end = match.index + matched.length;
    state.sql = state.sql.slice(0, end - word!.length) + ' '.repeat(word!.length) + state.sql.slice(end);
  }
  return allStarts;
}

/**
 * `SUM(DISTINCT a)` の DISTINCT。MySQL は SUM・AVG・MIN・MAX の引数の前に DISTINCT を書ける
 * （MySQL 8.4 リファレンス 14.19.1）が、node-sql-parser は COUNT と GROUP_CONCAT でしか読めず、構文エラーになる。
 * `DISTINCT(a)` の形なら読めるので、DISTINCT の後ろの引数を括弧で囲む（表示は parser.ts で元の形に戻す）
 */
const AGGREGATE_DISTINCT_RE = /(?<![\w$.`\u0080-\uFFFF])(?:SUM|AVG|MIN|MAX|ST_COLLECT)\s*\(\s*DISTINCT\b/giu;

function parenthesizeAggregateDistinct(state: ProcessState, recorded: RecordedStarts): void {
  const masked = maskNonCode(state.sql);
  const inserts: Array<{ at: number; text: string }> = [];
  for (const match of masked.matchAll(AGGREGATE_DISTINCT_RE)) {
    const openParen = masked.indexOf('(', match.index);
    const closeParenEnd = readBalancedParenEnd(masked, openParen);
    if (closeParenEnd == null) continue;
    const argStart = skipMaskedWhitespace(masked, match.index + match[0].length);
    let argEnd = closeParenEnd - 1;
    while (argEnd > argStart && /\s/.test(masked[argEnd - 1]!)) argEnd -= 1;
    if (argEnd <= argStart) continue;
    inserts.push({ at: argStart, text: '(' }, { at: argEnd, text: ')' });
  }
  // 後ろから挿入して、前にある挿入位置をずらさない
  inserts.sort((a, b) => b.at - a.at);
  for (const { at, text } of inserts) spliceProcessed(state, at, at, text, recorded);
}

/**
 * 集約関数の STD と VARIANCE。MySQL では STDDEV_POP と VAR_POP の別名として書ける（MySQL 8.4 リファレンス 14.19.1）が、
 * node-sql-parser は集約関数の名前として予約しているのに読む規則を持たず、構文エラーになる。
 * SQL に現れない仮の名前に置き換えて普通の関数として読ませ、表示では parser.ts が元の名前に戻す
 */
const RESERVED_AGGREGATE_NAME_RE = /(?<![\w$.`\u0080-\uFFFF])(?:STD|VARIANCE)(?=\s*\()/giu;

function renameReservedAggregates(state: ProcessState, recorded: RecordedStarts): Map<string, string> {
  const renamed = new Map<string, string>();
  const masked = maskNonCode(state.sql);
  const matches = [...masked.matchAll(RESERVED_AGGREGATE_NAME_RE)];
  if (matches.length === 0) return renamed;
  const upperSql = state.sql.toUpperCase();
  const placeholderFor = (name: string): string => {
    const upper = name.toUpperCase();
    for (const [placeholder, original] of renamed) if (original === upper) return placeholder;
    let placeholder = `QV_${upper}_`;
    while (upperSql.includes(placeholder)) placeholder += '_';
    renamed.set(placeholder, upper);
    return placeholder;
  };
  const replacements = matches.map((match) => ({ start: match.index, end: match.index + match[0].length, text: placeholderFor(match[0]) }));
  for (const { start, end, text } of replacements.reverse()) spliceProcessed(state, start, end, text, recorded);
  return renamed;
}

/**
 * 文字セットの指定子に書ける名前。MySQL 8.4 の information_schema.CHARACTER_SETS の全件と、utf8mb3 の別名の utf8。
 * MySQL はここに無い名前の `_foo'a'` を列の `_foo` として読む（どちらも MySQL 8.4 で確かめた）
 */
const CHARSET_INTRODUCER_RE =
  /(?<![\w$.`@\u0080-\uFFFF])_(?:armscii8|ascii|big5|binary|cp1250|cp1251|cp1256|cp1257|cp850|cp852|cp866|cp932|dec8|eucjpms|euckr|gb18030|gb2312|gbk|geostd8|greek|hebrew|hp8|keybcs2|koi8r|koi8u|latin1|latin2|latin5|latin7|macce|macroman|sjis|swe7|tis620|ucs2|ujis|utf16|utf16le|utf32|utf8mb3|utf8mb4|utf8)(?![\w$\u0080-\uFFFF])/giu;

/** `0b1010` のビットの値。`0B1010` は MySQL でも列の名前になる（MySQL 8.4 リファレンス 11.1.5 Bit-Value Literals） */
const ZERO_B_BIT_LITERAL_RE = /(?<![\w$.`@\u0080-\uFFFF])0b[01]+(?![\w$\u0080-\uFFFF])/gu;

/** 小数点か指数のある数と、16 桁以上の整数（`t.1e3` の列名や `a1e3` の一部は除く） */
const NUMBER_RE = /(?<![\w$.`\u0080-\uFFFF])(?:\d{16,}(?![.\w])|\d+\.\d*|\.\d+|\d+(?=[eE][+-]?\d))(?:[eE][+-]?\d+)?(?![\w$.\u0080-\uFFFF])/gu;

/** 位置 pos から空白とコメントを読み飛ばした位置 */
function skipSpaceAndComments(sql: string, pos: number): number {
  let i = pos;
  while (i < sql.length) {
    if (/\s/.test(sql[i]!)) i += 1;
    else if (sql.startsWith('/*', i) && sql[i + 2] !== '!') i = readBlockCommentEnd(sql, i);
    else if (isDashLineCommentStart(sql, i)) i = readLineCommentEnd(sql, i);
    else if (sql[i] === '#') i = readHashLineCommentEnd(sql, i);
    else break;
  }
  return i;
}

/**
 * 位置 pos から始まる、文字セットの指定子の後ろに書ける値（'abc'、"abc"、X'41'、b'101'、0x41、0b101）の終わり。
 * 値でなければ null（MySQL 8.4 リファレンス 12.3.8 Character Set Introducers）
 */
function readIntroducedLiteralEnd(sql: string, pos: number): { end: number; quoted: boolean } | null {
  const ch = sql[pos];
  if (ch === "'" || ch === '"') return { end: readQuotedStringEnd(sql, pos, ch), quoted: true };
  if ((ch === 'x' || ch === 'X' || ch === 'b' || ch === 'B') && sql[pos + 1] === "'") {
    return { end: readQuotedStringEnd(sql, pos + 1, "'"), quoted: false };
  }
  const number = /^(?:0x[0-9A-Fa-f]+|0b[01]+)(?![\w$\u0080-\uFFFF])/u.exec(sql.slice(pos, pos + 200));
  return number ? { end: pos + number[0].length, quoted: false } : null;
}

/**
 * node-sql-parser が読めない値を、引数の無い関数の呼び出し（仮の名前）に置き換える。
 * - 文字セットの指定子（`_utf8mb4'abc'`）。パーサーは `_binary` と `_latin1` の一部の形しか読めず、
 *   ほかは `_utf8mb4` を列、'abc' を別名として読み、`AS` を続けると構文の誤りにする
 * - `0b1010` のビットの値。パーサーは列の名前として読む
 * - 小数点の無い指数の数（`1e3`）と「.」で終わる数。パーサーは列の名前として読むか、「.」を落とす
 * - 桁の多い小数。パーサーは JavaScript の数にするので、`0.12345678901234567890` の後ろの桁が変わる
 * 結果の行も SQL の作用も変えない（値はそのまま残り、表示では元の書き方に戻す）。
 * 戻り値は大文字の仮の名前 → 表示する書き方
 */
function replaceUnreadableLiterals(state: ProcessState, recorded: RecordedStarts): Map<string, string> {
  const placeholders = new Map<string, string>();
  const masked = maskNonCode(state.sql);
  const replacements: Array<{ start: number; end: number; display: string }> = [];
  for (const match of masked.matchAll(CHARSET_INTRODUCER_RE)) {
    const introducerEnd = match.index + match[0].length;
    const literalStart = skipSpaceAndComments(state.sql, introducerEnd);
    const literal = readIntroducedLiteralEnd(state.sql, literalStart);
    if (!literal) continue;
    const literalText = state.sql.slice(literalStart, literal.end);
    replacements.push({
      start: match.index,
      end: literal.end,
      display: `${match[0]}${literal.quoted ? '' : ' '}${literalText}`,
    });
  }
  for (const match of masked.matchAll(ZERO_B_BIT_LITERAL_RE)) {
    if (replacements.some((r) => match.index >= r.start && match.index < r.end)) continue;
    replacements.push({ start: match.index, end: match.index + match[0].length, display: match[0] });
  }
  for (const match of masked.matchAll(NUMBER_RE)) {
    const digits = match[0].replace(/[eE].*$/, '').replace(/^[0.]+|\./g, '');
    // JavaScript の数は、10 進の 15 桁までなら変わらない
    const isInteger = /^\d+$/.test(match[0]);
    // 桁の多い整数は、前に「-」があるときだけ JavaScript の数にする
    if (isInteger && !/-\s*$/.test(masked.slice(Math.max(0, match.index - 20), match.index))) continue;
    const isRead = !isInteger && /\.\d/.test(match[0]) && digits.length <= 15;
    if (!isRead) replacements.push({ start: match.index, end: match.index + match[0].length, display: match[0] });
  }
  if (replacements.length === 0) return placeholders;
  replacements.sort((a, b) => a.start - b.start);
  const upperSql = state.sql.toUpperCase();
  const withNames = replacements.map((replacement, index) => {
    let name = `QV_LITERAL_${index}_`;
    while (upperSql.includes(name)) name += '_';
    placeholders.set(name, replacement.display);
    return { ...replacement, text: `${name}()` };
  });
  for (const { start, end, text } of withNames.reverse()) spliceProcessed(state, start, end, text, recorded);
  return placeholders;
}

const SET_CLAUSE_END_WORDS = new Set(['WHERE', 'ORDER', 'LIMIT']);

/**
 * UPDATE の `SET a = DEFAULT`。MySQL は列を既定値に戻す書き方として DEFAULT を書ける
 * （MySQL 8.4 リファレンス 15.2.17 UPDATE Statement）が、node-sql-parser は `DEFAULT(a)` の関数の形しか読めない。
 * SET の値がちょうど DEFAULT の 1 語のときだけ、バッククォートで囲んで列の名前として読ませる（表示は DEFAULT のまま）
 */
function quoteUpdateSetDefault(state: ProcessState, recorded: RecordedStarts): void {
  const masked = maskNonCode(state.sql);
  const firstUpdate = findWholeWordStarts(masked, 'UPDATE')[0];
  if (firstUpdate === undefined) return;
  const starts: number[] = [];
  for (const setStart of findWholeWordStarts(masked, 'SET')) {
    if (setStart < firstUpdate) continue;
    let depth = 0;
    let i = setStart + 'SET'.length;
    /** いま読んでいる `列 = 値` の始まり（SET の直後か、深さ 0 の `,` の直後） */
    let itemStart = i;
    while (i < masked.length) {
      const ch = masked[i]!;
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      else if (ch === ',' && depth === 0) itemStart = i + 1;
      if (depth < 0) break;
      const atWordStart = /[A-Za-z_]/.test(ch) && !/[\w$.`]/.test(masked[i - 1] ?? ' ');
      const token = atWordStart ? readWord(masked, i) : null;
      if (!token) {
        i += 1;
        continue;
      }
      const word = token.word.toUpperCase();
      if (depth === 0 && SET_CLAUSE_END_WORDS.has(word)) break;
      if (depth === 0 && word === 'DEFAULT') {
        const after = masked[skipMaskedWhitespace(masked, token.end)];
        const nextWord = readWord(masked, skipMaskedWhitespace(masked, token.end))?.word.toUpperCase();
        const endsValue = after === undefined || after === ',' || after === ';' || (nextWord !== undefined && SET_CLAUSE_END_WORDS.has(nextWord));
        // 値の位置（`列 =` の直後）の DEFAULT だけを見る。`b != DEFAULT` や `b = DEFAULT` の比較の右に書いた
        // DEFAULT は、MySQL でも構文エラーになる
        const isAssignedValue = /^[^=<>!:]*=$/.test(masked.slice(itemStart, i).trim());
        if (isAssignedValue && endsValue) starts.push(i);
      }
      i = token.end;
    }
  }
  for (const start of starts.sort((a, b) => b - a)) {
    spliceProcessed(state, start, start + 'DEFAULT'.length, '`DEFAULT`', recorded);
  }
}

/**
 * masked の中で、end より前に書いた問い合わせのうち最後の SELECT（集合演算なら最後のブランチ）の位置。
 * `(SELECT …) UNION (SELECT …)` のようにブランチを括弧で囲んでいれば、最後の括弧の中を見る
 */
function lastSelectBlockStart(masked: string, start: number, end: number): number | null {
  let segmentStart = start;
  let select: number | null = null;
  /** 括弧で囲んだブランチの中身の範囲 */
  let group: { start: number; end: number } | null = null;
  for (let i = segmentStart; i < end; ) {
    if (masked[i] === '(') {
      const close = readBalancedParenEnd(masked, i);
      if (close == null || close > end) return null;
      // `WITH r AS (SELECT …)` の括弧は、ブランチを囲む括弧ではない
      const isQuery = /^\(\s*(?:\(|SELECT\b|WITH\b)/i.test(masked.slice(i, close));
      if (isQuery && !/\bAS\s*$/i.test(masked.slice(segmentStart, i))) group ??= { start: i + 1, end: close - 1 };
      i = close;
      continue;
    }
    const word = isWordChar(masked[i]) && !isWordChar(masked[i - 1]) ? readWord(masked, i) : null;
    if (!word) {
      i += 1;
      continue;
    }
    if (masked[i - 1] !== '.') {
      if (/^(?:UNION|INTERSECT|EXCEPT)$/i.test(word.word)) {
        segmentStart = word.end;
        select = null;
        group = null;
      } else if (/^SELECT$/i.test(word.word)) select ??= i;
    }
    i = Math.max(word.end, i + 1);
  }
  if (select !== null) return select;
  return group ? lastSelectBlockStart(masked, group.start, group.end) : null;
}

const INTO_GAP = String.raw`(?:\s|/\*[\s\S]*?\*/|(?:--(?=\s)|#)[^\n]*(?:\n|$))`;
const INTO_STRING = String.raw`(?:'(?:[^'\\]|\\[\s\S]|'')*'|"(?:[^"\\]|\\[\s\S]|"")*"|0x[\da-f]+|[xb]'[\da-f]*')`;
const INTO_VARIABLE = String.raw`(?:@(?:[\p{L}\p{N}_$.]+|${INTO_STRING}|` + '`(?:[^`]|``)+`)|`(?:[^`]|``)+`' + String.raw`|[\p{L}\p{N}_$]+)`;
const INTO_CLAUSE_RE = new RegExp(
  [
    String.raw`INTO${INTO_GAP}*(?:`,
    String.raw`(?:OUTFILE|DUMPFILE)${INTO_GAP}*${INTO_STRING}`,
    // 書き出しの指定（CHARACTER SET・FIELDS・LINES）。並びが正しいかは query-grammar.ts が見る
    String.raw`(?:${INTO_GAP}+(?:CHARACTER${INTO_GAP}+SET|CHARSET)${INTO_GAP}+(?:${INTO_STRING}|[\p{L}\p{N}_]+))?`,
    String.raw`(?:${INTO_GAP}+(?:FIELDS|COLUMNS|LINES)(?:${INTO_GAP}+(?:TERMINATED|(?:OPTIONALLY${INTO_GAP}+)?ENCLOSED|ESCAPED|STARTING)${INTO_GAP}+BY${INTO_GAP}*${INTO_STRING})+)*`,
    String.raw`|${INTO_VARIABLE}(?:${INTO_GAP}*,${INTO_GAP}*${INTO_VARIABLE})*)`,
  ].join(''),
  'iuy',
);

/**
 * 結果の行き先（`INTO @x`・`INTO OUTFILE '…'`・`INTO DUMPFILE '…'`）を空白に置き換え、書き方と位置を記録する。
 * FROM の前・行ロックの指定の前・文の最後の 3 か所に書ける（MySQL 8.4 Reference Manual「SELECT ... INTO Statement」）が、
 * SQL パーサーは FIELDS などの書き出しの指定を読めず、読める形でも置き場所によって AST が違う。
 * サブクエリの中には書けないので、いちばん外側（文の全体を囲む括弧の中を含む）だけを見る
 */
function stripIntoClause(state: ProcessState): SqlFragment | undefined {
  const masked = maskNonCode(state.sql);
  if (!/^[\s(]*(?:SELECT|WITH)\b/i.test(masked)) return undefined;
  const wrapped = /^[\s(]*/.exec(masked)![0].split('(').length - 1;
  let depth = 0;
  for (const { 0: token, index } of masked.matchAll(/[()]|(?<![\p{L}\p{N}_$.@])INTO(?![\p{L}\p{N}_$])/giu)) {
    if (token === '(') depth += 1;
    else if (token === ')') depth -= 1;
    else if (depth <= wrapped) {
      INTO_CLAUSE_RE.lastIndex = index;
      const match = INTO_CLAUSE_RE.exec(state.sql);
      if (!match) return undefined;
      const end = index + match[0].length;
      const sourceSpan = originalSpanForProcessedRange(state, index, end);
      state.sql = state.sql.slice(0, index) + ' '.repeat(end - index) + state.sql.slice(end);
      return { text: match[0].replace(/\s*\n\s*/g, ' ').replace(/^INTO\s*/i, 'INTO '), sourceSpan };
    }
  }
  return undefined;
}

/** 識別子 1 つ（バッククォートで囲んだ名前か、引用符なしの名前） */
const IDENTIFIER_SOURCE = '(?:`(?:[^`]|``)+`|[\\p{L}\\p{N}_$]+)';
/** 行ロックの指定の `OF` の後ろの表の名前（`db.tbl`・`tbl.*` も書ける） */
const LOCKED_TABLE_SOURCE = String.raw`${IDENTIFIER_SOURCE}(?:\s*\.\s*(?:${IDENTIFIER_SOURCE}|\*))*`;
const LOCKING_CLAUSE_RE = new RegExp(
  String.raw`(?<![\p{L}\p{N}_$.])(?:FOR\s+(?:UPDATE|SHARE)(?:\s+OF\s*${LOCKED_TABLE_SOURCE}(?:\s*,\s*${LOCKED_TABLE_SOURCE})*)?(?:\s+(?:NOWAIT|SKIP\s+LOCKED))?|LOCK\s+IN\s+SHARE\s+MODE)(?![\p{L}\p{N}_$])`,
  'giu',
);

/**
 * 行ロックの指定（`FOR UPDATE`・`FOR SHARE`・`LOCK IN SHARE MODE`）を空白に置き換え、書き方と、どの SELECT の指定かを記録する。
 * MySQL は `FOR {UPDATE | SHARE} [OF tbl_name [, tbl_name] ...] [NOWAIT | SKIP LOCKED]` を、問い合わせの最後に続けて書ける
 * （MySQL 8.4 Reference Manual「SELECT Statement」「Locking Reads」）が、SQL パーサーは `FOR SHARE` と `OF` を読めない。
 * 括弧の無い集合演算の後ろに書いた指定は、最後のブランチの表だけをロックする
 * （MySQL 8.4 の performance_schema.data_locks で確かめた）
 */
function stripLockingClauses(state: ProcessState): LockingClauseInfo[] {
  const masked = maskLiteralsAndComments(state.sql);
  const maskedNames = maskNonCode(state.sql);
  const matches = [...masked.matchAll(LOCKING_CLAUSE_RE)].filter((match) => maskedNames[match.index] !== ' ');
  /** 問い合わせの最後に書いた指定だけを、後ろから順に決める（後ろに別の指定が続いてもよい） */
  const accepted: { start: number; end: number }[] = [];
  for (const match of matches.reverse()) {
    const start = match.index;
    const end = start + match[0].length;
    const next = skipMaskedWhitespace(masked, end);
    if (next >= masked.length || masked[next] === ')' || masked[next] === ';' || accepted[0]?.start === next) {
      accepted.unshift({ start, end });
    }
  }
  const clauses: LockingClauseInfo[] = [];
  for (const { start, end } of accepted) {
    let depth = 0;
    let open = start - 1;
    for (; open >= 0; open -= 1) {
      if (maskedNames[open] === ')') depth += 1;
      else if (maskedNames[open] === '(') {
        if (depth === 0) break;
        depth -= 1;
      }
    }
    const selectStart = lastSelectBlockStart(maskedNames, open + 1, start);
    if (selectStart === null) continue;
    clauses.push({
      text: masked
        .slice(start, end)
        .replace(/\s+/g, ' ')
        .replace(/^(?:LOCK.*|FOR \w+(?: OF\b)?)|(?:NOWAIT|SKIP LOCKED)$/gi, (words) => words.toUpperCase()),
      sourceSpan: originalSpanForProcessedRange(state, start, end),
      selectStart: originalSpanForProcessedRange(state, selectStart, selectStart + 1).start,
    });
    state.sql = state.sql.slice(0, start) + ' '.repeat(end - start) + state.sql.slice(end);
  }
  return clauses;
}

/**
 * 表の後ろの `PARTITION (p0, p1)` の書き方と位置を記録する。取り除くのは TABLE_PARTITION_HINT_RE の置き換え。
 * 指定したパーティションの行だけを読むので、読む行が変わる（MySQL 8.4 Reference Manual「Partition Selection」）
 */
function collectTablePartitions(state: ProcessState): TableModifierInfo[] {
  const masked = maskNonCode(state.sql);
  const modifiers: TableModifierInfo[] = [];
  for (const match of masked.matchAll(/\bPARTITION\s*\(/gi)) {
    const end = readBalancedParenEnd(masked, match.index + match[0].length - 1);
    if (end == null) continue;
    modifiers.push({
      kind: 'partition',
      text: state.sql.slice(match.index, end).replace(/\s+/g, ' '),
      sourceSpan: originalSpanForProcessedRange(state, match.index, end),
    });
  }
  return modifiers;
}

const SET_OPERATOR_RE = /\b(?:UNION|INTERSECT|EXCEPT)\b/i;
/** この語の後ろの括弧は、関数の呼び出しの括弧ではない */
const NON_CALL_WORD_BEFORE_PAREN_RE = /^(?:AS|FROM|JOIN|STRAIGHT_JOIN|LATERAL|UNION|INTERSECT|EXCEPT|ALL|DISTINCT|IN|EXISTS|ANY|SOME|SELECT|WHERE|ON|AND|OR|NOT|SET|HAVING|WHEN|THEN|ELSE)$/i;

/** 括弧の中を空白にして、最上位だけを残す（長さは変えない） */
function topLevelOnly(text: string): string {
  let depth = 0;
  let flat = '';
  for (const ch of text) {
    if (ch === '(') depth += 1;
    flat += depth > 0 ? ' '.repeat(ch.length) : ch;
    if (ch === ')') depth = Math.max(0, depth - 1);
  }
  return flat;
}

/** 括弧の中身の最上位（括弧の中の括弧を除く）に、集合演算の語があるか */
function hasTopLevelSetOperator(inner: string): boolean {
  return SET_OPERATOR_RE.test(topLevelOnly(inner));
}

/** 括弧の中身の最上位（括弧の中の括弧を除く）に、ORDER BY か LIMIT があるか */
function hasTopLevelOrderOrLimit(inner: string): boolean {
  return /\b(?:ORDER\s+BY|LIMIT)\b/i.test(topLevelOnly(inner));
}

/** text の positions の文字を空白にする（長さは変えない） */
function blankChars(text: string, positions: number[]): string {
  // 位置は UTF-16 の単位。[...text] で分けるとサロゲートペアの文字で位置がずれるので、slice でつなぐ
  return positions.reduce((result, position) => `${result.slice(0, position)} ${result.slice(position + 1)}`, text);
}

/** masked[openPos] の開き括弧が、関数の呼び出しの括弧（`COALESCE(`）ではないか */
function isNonCallParen(masked: string, openPos: number): boolean {
  let i = openPos - 1;
  while (i >= 0 && /\s/.test(masked[i]!)) i -= 1;
  if (i < 0 || !isWordChar(masked[i]!)) return true;
  let start = i;
  while (start > 0 && isWordChar(masked[start - 1]!)) start -= 1;
  return NON_CALL_WORD_BEFORE_PAREN_RE.test(masked.slice(start, i + 1));
}

/**
 * 括弧の無い集合演算を括弧 2 組以上で囲んだ形（`FROM ((SELECT … UNION SELECT …)) d`）の、重ねた括弧を空白にする。
 * SQL パーサーはこの形を読めず、2 つ目の SELECT で構文エラーにする。集合演算の全体を囲む括弧を重ねても
 * 結果の行は変わらない（MySQL 8.4 リファレンス 15.2.11: 括弧を重ねた問い合わせの式を書ける）。
 * 外すのは、括弧 1 組だけを囲む括弧の組の内側（`(( … ))` の内側）。外側が関数の呼び出しの括弧（`COALESCE((…))`）なら、
 * 内側の括弧が引数を囲んでいて、外すと意味が変わるので外さない。
 *
 * 後ろに ORDER BY や LIMIT が続く `((SELECT … UNION SELECT …) ORDER BY 1 LIMIT 2)` は、内側の括弧を外す。
 * 括弧の無い集合演算の最後の ORDER BY と LIMIT は結果全体に掛かる（MySQL 8.4 リファレンス 15.2.18）ので、
 * 内側の集合演算が自分の ORDER BY と LIMIT を持たなければ、外しても同じ意味になる。
 * 空白にするだけなので、文字の位置は変わらない
 */
function unwrapRedundantSetOperationParens(state: ProcessState): void {
  for (let changed = true; changed; ) {
    changed = false;
    const masked = maskNonCode(state.sql);
    for (let open = 0; open < masked.length; open += 1) {
      if (masked[open] !== '(' || !isNonCallParen(masked, open)) continue;
      const outerEnd = readBalancedParenEnd(masked, open);
      if (outerEnd == null) continue;
      let innerOpen = open + 1;
      while (innerOpen < outerEnd && /\s/.test(masked[innerOpen]!)) innerOpen += 1;
      if (masked[innerOpen] !== '(') continue;
      const innerEnd = readBalancedParenEnd(masked, innerOpen);
      if (innerEnd == null) continue;
      const rest = masked.slice(innerEnd, outerEnd - 1);
      const restIsEmpty = rest.trim() === '';
      if (!restIsEmpty && !/^\s*(?:ORDER\s+BY|LIMIT)\b/i.test(rest)) continue;
      // 内側の括弧をさらに重ねていれば、いちばん内側の中身で決める
      let body = masked.slice(innerOpen + 1, innerEnd - 1).trim();
      while (body.startsWith('(') && readBalancedParenEnd(body, 0) === body.length) body = body.slice(1, -1).trim();
      if (!/^SELECT\b/i.test(body) || !hasTopLevelSetOperator(body)) continue;
      // 内側の集合演算が自分の ORDER BY や LIMIT を持てば、外すと後ろの ORDER BY や LIMIT と重なるので外さない
      if (!restIsEmpty && hasTopLevelOrderOrLimit(body)) continue;
      // どちらの場合も内側の括弧を外す。外側の括弧を残すと、派生テーブルの SQL の範囲を外側の括弧から取れる
      state.sql = blankChars(state.sql, [innerOpen, innerEnd - 1]);
      changed = true;
      break;
    }
  }
}

/** 集合演算の 1 つのブランチ。括弧で囲んでいれば open と close（閉じ括弧の直後）を持つ */
interface SetBranch {
  start: number;
  /** 括弧で囲んでいないブランチの終わり（次の演算子か、問い合わせの終わり） */
  end: number;
  parens?: { open: number; close: number };
}

interface SetOperation {
  hasWith: boolean;
  branches: SetBranch[];
  /** branches[i] と branches[i + 1] の間の演算子。DISTINCT は省いた形にそろえる */
  operators: string[];
}

const SET_OPERATOR_AT_RE = /(UNION|INTERSECT|EXCEPT)(?:\s+(ALL|DISTINCT|DISTINCTROW))?(?![\w$])/iy;
const QUERY_START_RE = /\s*(?:\(|(?:SELECT|WITH|VALUES|TABLE)\b)/iy;

/** masked の start から end までに書いた問い合わせを、集合演算のブランチに分ける。問い合わせでなければ null */
function splitSetOperation(masked: string, start: number, end: number): SetOperation | null {
  let pos = skipMaskedWhitespace(masked, start);
  const hasWith = /^WITH$/i.test(readWord(masked, pos)?.word ?? '');
  const branches: SetBranch[] = [];
  const operators: string[] = [];
  let branch: SetBranch | null = null;
  /** ブランチの始まる所か。問い合わせの最初、演算子の後ろ、WITH の問い合わせの閉じ括弧の後ろ */
  let atBranchStart = true;
  while (pos < end) {
    const ch = masked[pos]!;
    if (ch === '(') {
      const close = readBalancedParenEnd(masked, pos);
      if (close == null || close > end) return null;
      QUERY_START_RE.lastIndex = pos + 1;
      if (!branch && atBranchStart && QUERY_START_RE.test(masked)) {
        branch = { start: pos, end: close, parens: { open: pos, close } };
        branches.push(branch);
      }
      atBranchStart = true;
      pos = close;
      continue;
    }
    if (!isWordChar(ch) || isWordChar(masked[pos - 1]) || masked[pos - 1] === '.') {
      if (!/\s/.test(ch)) atBranchStart = false;
      pos += 1;
      continue;
    }
    SET_OPERATOR_AT_RE.lastIndex = pos;
    const operator = SET_OPERATOR_AT_RE.exec(masked);
    if (operator) {
      if (!branch) return null;
      if (!branch.parens) branch.end = pos;
      operators.push(operator[1]!.toUpperCase() + (operator[2]?.toUpperCase() === 'ALL' ? ' ALL' : ''));
      pos += operator[0].length;
      branch = null;
      atBranchStart = true;
      continue;
    }
    const word = readWord(masked, pos);
    if (!branch && atBranchStart && word?.word.toUpperCase() === 'SELECT') {
      branch = { start: pos, end };
      branches.push(branch);
    }
    atBranchStart = false;
    pos = word ? word.end : pos + 1;
  }
  return branch && branches.length === operators.length + 1 ? { hasWith, branches, operators } : null;
}

/** 括弧で囲んだブランチ index の括弧を外しても、集合演算の結果が変わらないか */
function canUnwrapBranch(masked: string, { branches, operators }: SetOperation, index: number): boolean {
  let { open, close } = branches[index]!.parens!;
  let inner = splitSetOperation(masked, open + 1, close - 1);
  const body = masked.slice(open + 1, close - 1);
  if (/^\s*WITH\b/i.test(body)) return false;
  // 括弧を重ねていれば、いちばん内側の集合演算で決める
  while (inner?.operators.length === 0 && inner.branches[0]!.parens) {
    ({ open, close } = inner.branches[0]!.parens);
    inner = splitSetOperation(masked, open + 1, close - 1);
  }
  // 括弧の中の ORDER BY と LIMIT はそのブランチだけに掛かる。外すと結果全体に掛かってしまう
  if (!inner || hasTopLevelOrderOrLimit(body) || /\bINTO\b/i.test(body)) return false;
  if (inner.operators.length === 0) return true;
  // INTERSECT は UNION と EXCEPT より先に結び付き、同じ強さの演算子は左から結び付く（MySQL 8.4 リファレンス 15.2.18）
  const allIntersect = inner.operators.every((operator) => operator.startsWith('INTERSECT'));
  if (operators[index]?.startsWith('INTERSECT') && !allIntersect) return false;
  if (index === 0) return true;
  const before = operators[index - 1]!;
  if (allIntersect && !before.startsWith('INTERSECT')) return true;
  // 右側のまとまりは同じ演算子でつながっているときだけ、括弧を外しても同じになる（EXCEPT は同じ演算子でも変わる）
  return !before.startsWith('EXCEPT') && inner.operators.every((operator) => operator === before);
}

/**
 * 集合演算のブランチを囲む括弧のうち、SQL パーサーが読めない形を、結果の変わらない読める形にする。
 * SQL パーサーは `SELECT … UNION (SELECT …)` の右側を黙って読み飛ばし、`WITH c AS (…) (SELECT …)`、
 * 式の中の `IN ((SELECT …) UNION …)`、`(SELECT … UNION SELECT …) UNION …` を構文エラーにする。
 * 外しても結果の変わらない括弧は空白にする。ORDER BY や LIMIT のあるブランチの括弧は外せないので、
 * 前にある括弧の無いブランチを括弧で囲む
 */
function normalizeSetOperationParens(state: ProcessState, recorded: RecordedStarts): void {
  let masked = maskNonCode(state.sql);
  if (!SET_OPERATOR_RE.test(masked) && !/^\s*WITH\b/i.test(masked)) return;
  const statementEnd = masked.search(/;\s*$/);
  const regions = [{ start: 0, end: statementEnd < 0 ? masked.length : statementEnd, nested: false }];
  for (let open = masked.indexOf('('); open >= 0; open = masked.indexOf('(', open + 1)) {
    QUERY_START_RE.lastIndex = open + 1;
    if (!QUERY_START_RE.test(masked) || !isNonCallParen(masked, open)) continue;
    const close = readBalancedParenEnd(masked, open);
    if (close != null) regions.push({ start: open + 1, end: close - 1, nested: true });
  }
  const wraps: { at: number; text: string }[] = [];
  // 内側の括弧を外すと、外側のまとまりの演算子の並びが変わるので、内側から決める
  for (const { start, end, nested } of regions.reverse()) {
    for (;;) {
      const operation = splitSetOperation(masked, start, end);
      if (!operation) break;
      const { branches, hasWith } = operation;
      const wrapped = branches.flatMap((branch) => (branch.parens ? [branch.parens] : []));
      if (wrapped.length === 0) break;
      const holdsOperation = wrapped.some(({ open, close }) => SET_OPERATOR_RE.test(masked.slice(open, close)));
      if (branches.length === 1 && !hasWith && !holdsOperation) break;
      // 最後の括弧付きのブランチより前にある、括弧の無いブランチ
      const lastOpen = wrapped[wrapped.length - 1]!.open;
      const bare = branches.filter((branch) => !branch.parens && branch.start < lastOpen);
      if (!nested && !hasWith && bare.length === 0 && !holdsOperation) break;
      const removable = branches.flatMap((branch, index) => (branch.parens && canUnwrapBranch(masked, operation, index) ? [branch.parens] : []));
      if (removable.length === wrapped.length || (holdsOperation && removable.length > 0)) {
        const positions = removable.flatMap(({ open, close }) => [open, close - 1]);
        state.sql = blankChars(state.sql, positions);
        masked = blankChars(masked, positions);
        continue;
      }
      if (hasWith) break;
      for (const branch of bare) {
        wraps.push({ at: branch.start, text: '(' }, { at: masked.slice(0, branch.end).trimEnd().length, text: ')' });
      }
      break;
    }
  }
  wraps.sort((a, b) => b.at - a.at);
  for (const { at, text } of wraps) spliceProcessed(state, at, at, text, recorded);
}

/** SET の項目の左辺の `db.tbl.col =`。1 つ目の識別子（db）と、その後ろの「.」までを取り出す */
const SET_SCHEMA_QUALIFIED_COLUMN_RE = new RegExp(
  String.raw`\s*(${IDENTIFIER_SOURCE})\s*\.\s*(?=${IDENTIFIER_SOURCE}\s*\.\s*${IDENTIFIER_SOURCE}\s*=)`,
  'uy',
);
/** SET の項目の並びを終える、深さ 0 の句の語 */
const SET_LIST_END_RE = /^(?:WHERE|ORDER\s+BY|LIMIT)\b/i;

function unquoteIdentifier(text: string): string {
  return text.startsWith('`') ? text.slice(1, -1).replace(/``/g, '`') : text;
}

/**
 * UPDATE の SET の項目の左辺に書いたデータベース名（`SET s.o.v = 1` の `s.`）を空白にし、項目の順番とデータベース名を返す。
 * MySQL では列を db.tbl.col と書ける（MySQL 8.4 リファレンス 11.2.2）が、SQL パーサーは SET の左辺の
 * db.tbl.col を読めず、構文エラーにする。parser.ts が SET の項目にデータベース名を戻す。
 * 空白にするだけなので、文字の位置は変わらない
 */
function stripSetColumnSchemas(state: ProcessState): SetColumnSchema[] {
  const masked = maskLiteralsAndComments(state.sql);
  // UPDATE の前には WITH を書ける（WITH … UPDATE …）。深さ 0 の UPDATE の後ろの、深さ 0 の最初の SET を探す
  // （SET の右辺のサブクエリの中の語と、引用符で囲んだ名前（`set`）の中の語は数えない）
  let depth = 0;
  let seenUpdate = false;
  let setEnd = -1;
  for (let i = 0; i < masked.length; i += 1) {
    const ch = masked[i]!;
    if (ch === '`') {
      const close = masked.indexOf('`', i + 1);
      if (close < 0) break;
      i = close;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (depth === 0 && !isWordChar(masked[i - 1]) && isWordChar(ch)) {
      const word = /^[\p{L}\p{N}_$#]+/u.exec(masked.slice(i))?.[0] ?? ch;
      if (/^UPDATE$/i.test(word)) seenUpdate = true;
      else if (seenUpdate && /^SET$/i.test(word)) {
        setEnd = i + 3;
        break;
      }
      i += word.length - 1;
    }
  }
  if (setEnd < 0) return [];

  const schemas: SetColumnSchema[] = [];
  let pos = setEnd;
  for (let index = 0; pos < masked.length; index += 1) {
    SET_SCHEMA_QUALIFIED_COLUMN_RE.lastIndex = pos;
    const qualified = SET_SCHEMA_QUALIFIED_COLUMN_RE.exec(masked);
    if (qualified) {
      const schemaStart = qualified.index + qualified[0].length - qualified[0].trimStart().length;
      const end = qualified.index + qualified[0].length;
      schemas.push({ index, schema: unquoteIdentifier(qualified[1]!) });
      state.sql = state.sql.slice(0, schemaStart) + ' '.repeat(end - schemaStart) + state.sql.slice(end);
    }
    // 次の項目へ（深さ 0 のカンマ）。深さ 0 の WHERE・ORDER BY・LIMIT で SET の並びが終わる
    // （バッククォートで囲んだ名前の中の括弧・カンマ・語は数えない）
    let next = -1;
    for (let i = pos, d = 0; i < masked.length; i += 1) {
      const ch = masked[i]!;
      if (ch === '`') {
        const close = masked.indexOf('`', i + 1);
        if (close < 0) break;
        i = close;
      } else if (ch === '(') d += 1;
      else if (ch === ')') d -= 1;
      else if (d === 0 && ch === ',') {
        next = i + 1;
        break;
      } else if (d === 0 && !isWordChar(masked[i - 1]) && SET_LIST_END_RE.test(masked.slice(i, i + 30))) break;
    }
    if (next < 0) break;
    pos = next;
  }
  return schemas;
}

/** 結合のまとまりを読み替えた派生テーブルの別名。画面には出さない（parser.ts が結合のまとまりとして読む） */
export const JOIN_GROUP_ALIAS_RE = /^__join_group_\d+__$/;

/**
 * 結合の右側に書いた結合のまとまり（`a LEFT JOIN (b JOIN c ON …) ON …`）を、派生テーブル `(SELECT * FROM b JOIN c ON …)` に
 * 読み替える。SQL パーサーは、括弧の中がさらに括弧で始まる形や、カンマや NATURAL JOIN と組み合わせた形を読めない。
 * まとまりの結合を先に求めるので、結合の相手としては派生テーブルと同じ。無くても意味の変わらない括弧は空白にする
 */
function joinGroupEdits(groups: readonly JoinGroup[]): SqlEdit[] {
  return groups.flatMap(({ open, close, redundant, commas }, index) =>
    redundant
      ? [
          { ...open, text: ' '.repeat(open.end - open.start) },
          { ...close, text: ' '.repeat(close.end - close.start) },
          // 後ろに結合が続くと、カンマは JOIN より弱く結び付く（MySQL 8.4 Reference Manual「JOIN Clause」）
          ...commas.map((at) => ({ start: at, end: at + 1, text: ' JOIN ' })),
        ]
      : [
          { ...open, text: '(SELECT * FROM ' },
          { ...close, text: `) AS __join_group_${index}__ ` },
        ],
  );
}

/**
 * 重ならない書き換えをまとめて入れる。同じ位置では、差し込む文字列を、置き換える所の前に並び順のまま置く。
 * 1 つずつ入れると、書き換えのたびに SQL 全体を作り直すので、<=> が何千もある SQL で数秒かかる
 */
function applyEdits(state: ProcessState, edits: readonly SqlEdit[]): void {
  if (edits.length === 0) return;
  const ordered = edits.map((edit, index) => ({ ...edit, index }));
  ordered.sort((a, b) => a.start - b.start || a.end - b.end || a.index - b.index);
  const sql: string[] = [];
  const offsets: number[] = [];
  const copy = (start: number, end: number) => {
    sql.push(state.sql.slice(start, end));
    for (let i = start; i < end; i += 1) offsets.push(state.processedToOriginal[i]!);
  };
  let pos = 0;
  for (const { start, end, text } of ordered) {
    copy(pos, start);
    sql.push(text);
    for (const offset of originalOffsetsForInsertion(state, start, end, text.length)) offsets.push(offset);
    pos = end;
  }
  copy(pos, state.sql.length);
  state.sql = sql.join('');
  state.processedToOriginal = offsets;
}

export function preprocessSqlForParser(
  sql: string,
  joinGroups: readonly JoinGroup[] = [],
  rewrites: readonly ExpressionRewrite[] = [],
): PreprocessResult {
  const state = initState(sql);
  // まとまりの終わりの ON の条件も書き換えることがあるので、式の書き換えを先に並べる
  applyEdits(state, [...rewriteEdits(rewrites), ...joinGroupEdits(joinGroups)]);
  // 位置を記録するより前、ほかの書き換えより前に取り除く（前処理に渡した SQL の座標のまま記録できる）
  const intoClause = stripIntoClause(state);
  const lockingClauses = stripLockingClauses(state);
  const tableModifiers = collectTablePartitions(state);
  normalizeDistinctAndAll(state);
  unwrapRedundantSetOperationParens(state);
  const naturalJoinStarts: number[] = [];
  const straightJoinHintSelectStarts: number[] = [];
  const straightJoinHintOriginalSpans: SourceSpan[] = [];
  const recorded: RecordedStarts = { lists: [naturalJoinStarts, straightJoinHintSelectStarts] };
  normalizeSetOperationParens(state, recorded);
  const setColumnSchemas = stripSetColumnSchemas(state);

  applyRegexReplacementsInCode(state, [
    { pattern: TABLE_INDEX_HINT_RE, replace: () => '' },
    { pattern: TABLE_PARTITION_HINT_RE, replace: () => '' },
  ], recorded);

  const dmlIgnoreSpan = stripStatementOptionModifiers(state, straightJoinHintSelectStarts, straightJoinHintOriginalSpans, recorded);
  rewriteMultiTableDelete(state, recorded);
  quoteUpdateSetDefault(state, recorded);

  applyRegexReplacementsInCode(state, [
    {
      pattern: NATURAL_JOIN_RE,
      replace: (match) => {
        const type = match[1]?.trim().toUpperCase() || 'INNER';
        return `${type} JOIN`;
      },
      recordStartAt: (processedStart) => naturalJoinStarts.push(processedStart),
    },
  ], recorded);

  parenthesizeAggregateDistinct(state, recorded);
  const renamedFunctions = renameReservedAggregates(state, recorded);
  const literalPlaceholders = replaceUnreadableLiterals(state, recorded);
  quoteNonAsciiIdentifiers(state, recorded);
  // 長さを変えず、このあとは書き換えないので、位置を調整しなくてよい
  const setAllStarts = blankSetOperatorModifiers(state);

  return {
    sql: state.sql,
    lockingClauses,
    intoClause,
    tableModifiers,
    dmlIgnoreSpan,
    setColumnSchemas,
    setAllStarts,
    naturalJoinStarts,
    straightJoinHintSelectStarts,
    straightJoinHintOriginalSpans,
    processedToOriginal: state.processedToOriginal,
    renamedFunctions,
    literalPlaceholders,
  };
}

export function remapSourceSpan(
  map: number[],
  span: SourceSpan | undefined,
): SourceSpan | undefined {
  if (!span || span.end <= span.start) return span;
  const start = map[span.start];
  if (start === undefined) return span;
  const endAnchor = Math.min(Math.max(span.end - 1, span.start), map.length - 1);
  const endOrig = map[endAnchor];
  if (endOrig === undefined) return span;
  return { start, end: endOrig + 1 };
}

function remapSqlFragment(map: number[], fragment: SqlFragment): SqlFragment {
  const sourceSpan = remapSourceSpan(map, fragment.sourceSpan);
  return sourceSpan ? { ...fragment, sourceSpan } : fragment;
}

function remapConditionNode(
  map: number[],
  node: ConditionNode | undefined,
  originalSql: string | undefined,
  remapped: Map<ParsedQuery, ParsedQuery>,
): ConditionNode | undefined {
  if (!node) return undefined;
  const sourceSpan = remapSourceSpan(map, node.sourceSpan);
  const children = node.children
    ?.map((child) => remapConditionNode(map, child, originalSql, remapped))
    .filter((child): child is ConditionNode => Boolean(child));
  const nestedQuery = node.nestedQuery
    ? remapParsedQuerySpans(map, node.nestedQuery, originalSql, remapped)
    : undefined;
  return {
    ...node,
    ...(sourceSpan ? { sourceSpan } : {}),
    ...(children?.length ? { children } : {}),
    ...(nestedQuery ? { nestedQuery } : {}),
  };
}

function skipSqlTrivia(sql: string, pos: number): number {
  let i = pos;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch !== undefined && /\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (isDashLineCommentStart(sql, i)) {
      i = readLineCommentEnd(sql, i);
      continue;
    }
    if (ch === '#') {
      i = readHashLineCommentEnd(sql, i);
      continue;
    }
    if (ch === '/' && next === '*') {
      i = readBlockCommentEnd(sql, i);
      continue;
    }
    break;
  }
  return i;
}

function aliasEquals(a: string, b: string): boolean {
  return a.localeCompare(b, undefined, { sensitivity: 'accent' }) === 0;
}

function isAsKeywordAt(sql: string, pos: number): number | null {
  if (sql.slice(pos, pos + 2).toUpperCase() !== 'AS') return null;
  if (isWordChar(sql[pos + 2])) return null;
  return pos + 2;
}

function matchAliasTokenAt(sql: string, pos: number, alias: string): number | null {
  const ch = sql[pos];
  if (ch === '`') {
    const end = readBacktickIdentifierEnd(sql, pos);
    if (end <= pos + 1 || sql[end - 1] !== '`') return null;
    const inner = sql.slice(pos + 1, end - 1).replace(/``/g, '`');
    return aliasEquals(inner, alias) ? end : null;
  }
  if (ch === "'" || ch === '"') {
    const end = readQuotedStringEnd(sql, pos, ch);
    if (end <= pos + 1 || sql[end - 1] !== ch) return null;
    const doubled = ch === "'" ? /''/g : /""/g;
    const inner = sql.slice(pos + 1, end - 1).replace(doubled, ch);
    return aliasEquals(inner, alias) ? end : null;
  }
  const end = pos + alias.length;
  if (end > sql.length) return null;
  if (!aliasEquals(sql.slice(pos, end), alias)) return null;
  if (isWordChar(sql[end])) return null;
  return end;
}

function extendColumnSpanWithAlias(
  sql: string,
  alias: string | undefined,
  span: SourceSpan | undefined,
): SourceSpan | undefined {
  if (!span || !alias) return span;
  let pos = skipSqlTrivia(sql, span.end);
  const afterAs = isAsKeywordAt(sql, pos);
  if (afterAs != null) pos = skipSqlTrivia(sql, afterAs);
  const aliasEnd = matchAliasTokenAt(sql, pos, alias);
  if (aliasEnd == null) return span;
  return { start: span.start, end: aliasEnd };
}

/**
 * 解析結果の範囲を、前処理前の SQL の座標に戻す。同じ問い合わせを指す所は、戻したあとも同じものを指すようにする。
 * 別々に写すと、CTE が前の CTE を順に読む SQL で、写す数が CTE の数の 2 乗になる
 */
export function remapParsedQuerySpans(
  map: number[],
  query: ParsedQuery,
  originalSql?: string,
  remapped = new Map<ParsedQuery, ParsedQuery>(),
): ParsedQuery {
  const known = remapped.get(query);
  if (known) return known;
  const result: ParsedQuery = {
    ...query,
    sourceSpan: remapSourceSpan(map, query.sourceSpan),
    // straightJoinHintSpan は前処理時点で元 SQL 座標
    straightJoinHintSpan: query.straightJoinHintSpan,
    tables: query.tables.map((table) => ({
      ...table,
      sourceSpan: remapSourceSpan(map, table.sourceSpan),
      derivedQuery: table.derivedQuery
        ? remapParsedQuerySpans(map, table.derivedQuery, originalSql, remapped)
        : undefined,
    })),
    joins: query.joins.map((join) => ({
      ...join,
      sourceSpan: remapSourceSpan(map, join.sourceSpan),
      conditionRoot: remapConditionNode(map, join.conditionRoot, originalSql, remapped),
      layoutConditionRoot: remapConditionNode(map, join.layoutConditionRoot, originalSql, remapped),
    })),
    columns: query.columns.map((col) => {
      let sourceSpan = remapSourceSpan(map, col.sourceSpan);
      if (originalSql) {
        sourceSpan = extendColumnSpanWithAlias(originalSql, col.alias, sourceSpan);
      }
      return { ...col, sourceSpan };
    }),
    where: remapConditionNode(map, query.where, originalSql, remapped),
    having: remapConditionNode(map, query.having, originalSql, remapped),
    groupBy: query.groupBy.map((g) => remapSqlFragment(map, g)),
    orderBy: query.orderBy.map((o) => remapSqlFragment(map, o)),
    limitSpan: remapSourceSpan(map, query.limitSpan),
    offsetSpan: remapSourceSpan(map, query.offsetSpan),
    ctes: query.ctes?.map((cte) => ({
      ...cte,
      sourceSpan: remapSourceSpan(map, cte.sourceSpan),
      query: remapParsedQuerySpans(map, cte.query, originalSql, remapped),
    })),
    unionBranches: query.unionBranches?.map((branch) => ({
      ...branch,
      sourceSpan: remapSourceSpan(map, branch.sourceSpan),
      query: remapParsedQuerySpans(map, branch.query, originalSql, remapped),
    })),
    embeddedSubqueries: query.embeddedSubqueries?.map((sub) =>
      remapParsedQuerySpans(map, sub, originalSql, remapped),
    ),
    unionTail: query.unionTail
      ? {
          ...query.unionTail,
          orderBy: query.unionTail.orderBy.map((o) => remapSqlFragment(map, o)),
          limitSpan: remapSourceSpan(map, query.unionTail.limitSpan),
          offsetSpan: remapSourceSpan(map, query.unionTail.offsetSpan),
        }
      : undefined,
  };
  remapped.set(query, result);
  return result;
}

/**
 * 解析結果の中のすべての範囲（sourceSpan / limitSpan など）から、終端の後ろに付いた空白とコメントを除く。
 * sql は範囲の座標の基準になっている SQL（remapParsedQuerySpans のあとなら入力の SQL）。
 * 解析結果はこの解析で作ったばかりのオブジェクトなので、範囲のオブジェクトをその場で差し替える
 */
export function trimParsedQuerySpanEnds(query: ParsedQuery, sql: string): ParsedQuery {
  const trimEnd = createTrailingTriviaTrimmer(sql);
  const seen = new Set<object>();
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    const record = value as Record<string, unknown>;
    for (const [key, child] of Object.entries(record)) {
      if (key.endsWith('Span') && isSpan(child)) {
        const end = trimEnd(child.start, child.end);
        if (end !== child.end) record[key] = { start: child.start, end };
      } else {
        visit(child);
      }
    }
  };
  visit(query);
  return query;
}

function isSpan(value: unknown): value is SourceSpan {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as SourceSpan).start === 'number' &&
    typeof (value as SourceSpan).end === 'number'
  );
}
