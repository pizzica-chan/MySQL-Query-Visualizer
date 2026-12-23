import { DdlSyntaxError, isIdentChar, lexDdl, type DdlToken } from './ddl-lexer';
import { MYSQL_RESERVED_WORDS } from './mysql-reserved-words';
import type { SourceSpan } from './types';

/**
 * SELECT・UPDATE・DELETE（と TABLE・VALUES）の文が、MySQL 8.4 の構文に合うかを調べる。
 *
 * 解析に使う SQL パーサー（node-sql-parser）は、MySQL で書ける SQL の一部を読めず、書けない SQL の一部を受け付ける。
 * パーサーの結果だけでは「SQL の誤り」と「このツールが読めない書き方」を見分けられないので、構文だけを別に調べる。
 * 結果は構文に合うかどうかと、合わない位置だけで、解析の結果（ParsedQuery）は作らない。
 *
 * どの sql_mode でも書けない SQL だけを誤りとする。sql_mode で読み方の変わる書き方は、次のように扱う。
 * - ANSI_QUOTES: "…" は、文字列を書ける位置でも、名前を書ける位置でも受け付ける
 * - PIPES_AS_CONCAT（|| は連結）と HIGH_NOT_PRECEDENCE（NOT は ! と同じ強さ）: 既定の読み方で合わなければ、このモードの読み方も試す
 * - IGNORE_SPACE: 関数の名前と「(」の間の空白は調べない
 * - NO_BACKSLASH_ESCAPES: 引用符の前に \ のある SQL は、字句の区切りが変わるので調べない
 *
 * 構文は MySQL 8.4 リファレンスの 15.2（SELECT・UPDATE・DELETE など）と 11.5 Expressions、14 章の各関数に合わせ、
 * 本物の MySQL 8.4 に同じ SQL を通して確かめた
 */
export interface QueryGrammarError {
  span: SourceSpan;
  /** 原因が分かるときの説明。分からなければ無い */
  message?: string;
  /** SQL が途中で終わっているか */
  ended: boolean;
}

interface Modes {
  /** || を連結として読む（PIPES_AS_CONCAT） */
  pipesAsConcat: boolean;
  /** NOT を ! と同じ強さで読む（HIGH_NOT_PRECEDENCE） */
  highNot: boolean;
}

/**
 * FROM の中で括弧などによりまとめた結合。`a LEFT JOIN (b JOIN c ON …) ON …` の括弧のほか、ODBC の `{ OJ … }` と、
 * 括弧を書かずに ON を続けた形（`a LEFT JOIN b JOIN c ON … ON …` の b と c）も入る
 */
export interface JoinGroup {
  /** 括弧や `{ OJ`。括弧の無い形は中身の始まりの長さ 0 の範囲 */
  open: SourceSpan;
  close: SourceSpan;
  /** 結合の左端か、表が 1 つだけで、括弧が無くても同じ意味になる */
  redundant: boolean;
  /** このまとまりのすぐ内側で、表を区切るカンマの位置 */
  commas: number[];
}

/**
 * MySQL では書けるが SQL パーサーが読めない書き方を、読める形にする書き換え。
 * 中の式の書き換えほど先に並ぶ（開始位置が同じなら、後ろのものほど外側）
 */
export type ExpressionRewrite =
  /** 括弧で囲む。`a = 1 IS TRUE` の `a = 1` など、結び付きの順を変えずに書ける所だけ */
  | { kind: 'group'; start: number; end: number }
  /** SQL パーサーが、サブクエリの最初の列に書いた括弧（(SELECT (a) FROM …)）を読めないので、仮の関数の引数にする */
  | { kind: 'opaque'; start: number; end: number }
  /** 演算子を仮の関数の呼び出しにする。at は演算子の位置で、start と同じなら前に置く演算子（BINARY） */
  | { kind: 'operator'; start: number; end: number; at: SourceSpan; operator: string }
  /** 同じ意味の別の書き方に置き換える */
  | { kind: 'text'; start: number; end: number; text: string }
  /** JSON_TABLE を、それを 1 列だけ持つ派生テーブルにする。tail は、1 つ目の引数の後ろに書いたもの */
  | { kind: 'jsonTable'; start: number; end: number; argument: SourceSpan; tail: string }
  /**
   * 引数の後ろに語の付く呼び出し（`CAST(a AS NCHAR(3))`・`CHAR(65 USING ascii)`・`JSON_VALUE(c, '$.a' RETURNING SIGNED)`）を、
   * 仮の関数の呼び出しにする。tail は引数の後ろに書いたもの（キーワードは大文字にする）。
   * 引数の前に語の付く EXTRACT(MICROSECOND FROM a) では、head に入れる
   */
  | { kind: 'call'; start: number; end: number; name: string; argument: SourceSpan; head?: string; tail: string }
  /** 派生テーブルの列の別名（`(SELECT …) AS d (x, y)`）。start・end は表の別名 */
  | { kind: 'columns'; start: number; end: number; alias: string; list: SourceSpan; names: string[] };

/**
 * - valid: MySQL の構文に合う。problem は構文には合うが、表の定義によらず MySQL が必ずエラーにする所（あれば、いちばん前のもの）
 * - invalid: どの sql_mode でも構文に合わない
 * - unknown: 調べられない（字句に分けられない、SELECT・UPDATE・DELETE などで始まらない、文が複数ある）
 */
export type QueryGrammarResult = { status: 'valid'; problem?: QueryGrammarError; joinGroups: JoinGroup[]; rewrites: ExpressionRewrite[] } | { status: 'unknown' } | { status: 'invalid'; error: QueryGrammarError };

export function checkQueryGrammar(sql: string): QueryGrammarResult {
  let tokens: DdlToken[];
  try {
    tokens = lexDdl(sql).tokens.map((token) => (isQualifierName(sql, token) ? { ...token, kind: 'quoted', upper: '' } : token));
  } catch (error) {
    if (error instanceof DdlSyntaxError) return { status: 'unknown' };
    throw error;
  }
  const first = tokens[0];
  if (!first || !(first.text === '(' || STATEMENT_START.has(first.text.toUpperCase()))) return { status: 'unknown' };
  while (tokens.length > 1 && tokens[tokens.length - 1]!.text === ';') tokens.pop();
  if (tokens.some((token) => token.kind === 'punct' && token.text === ';')) return { status: 'unknown' };

  const valid = ({ problem, joinGroups, rewrites }: Accepted): QueryGrammarResult => {
    if (!problem) return { status: 'valid', joinGroups, rewrites };
    const span = { start: tokens[problem.start]!.start, end: tokens[Math.max(problem.start, problem.end - 1)]!.end };
    return { status: 'valid', problem: { span, message: problem.message, ended: false }, joinGroups, rewrites };
  };
  const failure = check(sql, tokens, { pipesAsConcat: false, highNot: false });
  if (failure === 'too-deep') return { status: 'unknown' };
  if ('valid' in failure) return valid(failure);
  if (tokens.some((token) => token.kind === 'string' && /\\['"]/.test(token.text))) return { status: 'unknown' };
  const hasPipes = tokens.some((token) => token.text === '||');
  const hasNot = tokens.some((token) => token.upper === 'NOT');
  const otherModes: Modes[] = [
    ...(hasPipes ? [{ pipesAsConcat: true, highNot: false }] : []),
    ...(hasNot ? [{ pipesAsConcat: false, highNot: true }] : []),
    ...(hasPipes && hasNot ? [{ pipesAsConcat: true, highNot: true }] : []),
  ];
  for (const modes of otherModes) {
    const result = check(sql, tokens, modes);
    if (result !== 'too-deep' && 'valid' in result) return valid(result);
  }

  const token = tokens[failure.pos];
  const last = tokens[tokens.length - 1]!;
  return {
    status: 'invalid',
    error: {
      span: token ? { start: token.start, end: token.end } : { start: last.end - 1, end: last.end },
      ...(failure.message ? { message: failure.message } : {}),
      ended: !token,
    },
  };
}

/** 「.」と名前がすぐ後ろに続く語か。MySQL は予約語でもこの形なら名前として読む（SELECT.a は表 SELECT の列 a） */
function isQualifierName(sql: string, token: DdlToken): boolean {
  return token.kind === 'word' && sql[token.end] === '.' && isIdentChar(sql[token.end + 1]);
}

class Mismatch extends Error {}

interface Failure {
  pos: number;
  message?: string;
}

/** 構文には合うが、MySQL が必ずエラーにする所。start と end は字句の番号 */
interface Problem {
  start: number;
  end: number;
  message: string;
  /** WITH の問い合わせの中の誤りなら、その WITH の名前。MySQL は、使わない WITH の中の誤りを調べない */
  owner: Cte | null;
}

/** 式や問い合わせの列の数。n は分かるときの数で、* があれば null。min は少なくともこの数 */
interface Columns {
  n: number | null;
  min: number;
  /** 行の値（(a, b)）の、項目ごとの列の数 */
  parts?: readonly Columns[];
}

const ONE_COLUMN: Columns = { n: 1, min: 1 };

interface ColumnName {
  name: string;
  start: number;
  end: number;
}

interface QueryShape extends Columns {
  /** 最初の SELECT の列のうち、名前の分かるもの */
  names: readonly ColumnName[];
  /** LIMIT を書いているか */
  limited: boolean;
  /**
   * 後ろに書く ORDER BY がどの SELECT の表も見られない形か。
   * set は集合演算、wrapped はそれを括弧で囲んだもの、ordered は自分の ORDER BY か LIMIT を持つ SELECT を括弧で囲んだもの
   */
  closed?: 'set' | 'wrapped' | 'ordered';
}

interface TableUse {
  /** 別名か、別名が無ければ表の名前 */
  name: string;
  table: string;
  schema: string | undefined;
  aliased: boolean;
  /** cte と derived は、データベースに属さない */
  kind: 'base' | 'cte' | 'derived';
  start: number;
  end: number;
  /** 行ロックの指定（FOR UPDATE など）で、すでにロックすると決めたか */
  locked?: boolean;
}

interface Cte {
  name: string;
  used: boolean;
  /** 中で使っている、ほかの WITH の名前 */
  uses: Set<Cte>;
}

type Clause = 'select' | 'from' | 'on' | 'where' | 'group' | 'having' | 'order' | 'set' | 'dml-order' | 'window';

/** 1 つの SELECT（か UPDATE・DELETE）の中で見つけたもの */
/** ウィンドウの指定の括弧の中（引き継ぐウィンドウの名前の後ろ）の字句の範囲 */
interface WindowSpec {
  inherits: string | null;
  start: number;
  end: number;
}

interface Block {
  clause: Clause;
  /** 式の中のサブクエリか。その集約関数は、引数によっては外側の問い合わせで集約する */
  correlated: boolean;
  tables: TableUse[];
  /** SELECT の列。* は null */
  items: (null | { aggregated: boolean })[];
  windows: Map<string, WindowSpec>;
  /** inherited は OVER (w ORDER BY …) のように、括弧の中で名前付きウィンドウを引き継ぐ書き方 */
  windowUses: { name: string; start: number; end: number; inherited: boolean }[];
  /** いま引数を読んでいる集約関数ごとの、その中の集約関数の位置 */
  aggregates: { start: number; end: number }[][];
  /** 集約関数とウィンドウ関数の数 */
  groupFunctions: number;
  /** 結果全体の ORDER BY。表の名前を付けた列は書けない（QueryShape の closed） */
  closed?: QueryShape['closed'];
}

function newBlock(correlated: boolean): Block {
  return { clause: 'select', correlated, tables: [], items: [], windows: new Map(), windowUses: [], aggregates: [], groupFunctions: 0 };
}

/** 表の名前の大文字小文字は、区別しない環境（Windows と macOS）に合わせて比べる */
function sameName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** 列の数が必ず違うか。* のある側は、分かっている数より多いときだけ違うと分かる */
function differs(a: Columns, b: Columns): boolean {
  if (a.n !== null && b.n !== null) return a.n !== b.n;
  return (a.n !== null && b.min > a.n) || (b.n !== null && a.min > b.n);
}

function columnCount(columns: Columns): string {
  return columns.n === null ? ` ${columns.min} 列以上` : ` ${columns.n} 列`;
}

interface Accepted {
  valid: true;
  problem?: Problem;
  joinGroups: JoinGroup[];
  rewrites: ExpressionRewrite[];
}

type CheckResult = Failure | 'too-deep' | Accepted;

/** 括弧を何千も重ねた SQL は、調べる途中でスタックが足りなくなるので too-deep */
function check(sql: string, tokens: readonly DdlToken[], modes: Modes): CheckResult {
  const checker = new Checker(sql, tokens, modes);
  try {
    checker.statement();
    const problem = checker.firstProblem();
    return { valid: true, joinGroups: checker.joinGroups, rewrites: checker.rewrites, ...(problem ? { problem } : {}) };
  } catch (error) {
    if (error instanceof Mismatch) return checker.failure;
    if (error instanceof RangeError) return 'too-deep';
    throw error;
  }
}

/** INTERVAL の単位（11.5 の「Temporal Intervals」） */
const SIMPLE_UNITS = ['MICROSECOND', 'SECOND', 'MINUTE', 'HOUR', 'DAY', 'WEEK', 'MONTH', 'QUARTER', 'YEAR'];
const TIMESTAMP_UNITS = new Set([...SIMPLE_UNITS, ...SIMPLE_UNITS.map((unit) => `SQL_TSI_${unit}`).filter((unit) => unit !== 'SQL_TSI_MICROSECOND')]);
const INTERVAL_UNITS = new Set([
  ...TIMESTAMP_UNITS,
  ...['SECOND_MICROSECOND', 'MINUTE_MICROSECOND', 'MINUTE_SECOND', 'HOUR_MICROSECOND', 'HOUR_SECOND', 'HOUR_MINUTE'],
  ...['DAY_MICROSECOND', 'DAY_SECOND', 'DAY_MINUTE', 'DAY_HOUR', 'YEAR_MONTH'],
]);

/** LIMIT と OFFSET に書ける最大の数（15.2.13 SELECT Statement） */
const MAX_LIMIT = 18446744073709551615n;

/** 集約関数を書けない所。WHERE は parser.ts が別の文で伝える */
const NO_AGGREGATE_CLAUSES: Partial<Record<Clause, string>> = {
  on: '結合条件（ON）',
  group: ' GROUP BY ',
  set: ' UPDATE の SET ',
  'dml-order': ' UPDATE と DELETE の ORDER BY ',
};
/** ウィンドウ関数を書けない所（14.20.2 Window Function Concepts and Syntax: SELECT の列と ORDER BY にだけ書ける） */
const NO_WINDOW_FUNCTION_CLAUSES: Partial<Record<Clause, string>> = { ...NO_AGGREGATE_CLAUSES, having: ' HAVING ' };

const COMPARISONS = new Set(['=', '<=>', '<', '>', '<=', '>=', '<>', '!=']);
/** bit_expr の 2 項の演算子 */
const BIT_OPERATORS = new Set(['|', '&', '<<', '>>', '+', '-', '*', '/', '%', '^']);
const SELECT_OPTIONS = new Set([
  'ALL', 'DISTINCT', 'DISTINCTROW', 'HIGH_PRIORITY', 'STRAIGHT_JOIN', 'SQL_SMALL_RESULT', 'SQL_BIG_RESULT',
  'SQL_BUFFER_RESULT', 'SQL_NO_CACHE', 'SQL_CALC_FOUND_ROWS',
]);
/** SQL パーサーが読める CAST・CONVERT の型（引数の後ろの、tailText の形） */
const READABLE_CAST_TYPE_RE =
  /^(?: AS|,) (?:(?:SIGNED|UNSIGNED)(?: INT| INTEGER)?|(?:CHAR|CHARACTER|BINARY|TIME|DATETIME|FLOAT)(?:\(\d+\))?|DATE|YEAR|JSON|DOUBLE(?: PRECISION)?|(?:DECIMAL|DEC)(?:\(\d+(?:,\d+)?\))?)$/;

const SET_OPERATORS = new Set(['UNION', 'INTERSECT', 'EXCEPT']);

/** 式だけを引数に取り、引数の数が構文で決まっている関数（[最小, 最大]） */
const FIXED_ARITY_FUNCTIONS: ReadonlyMap<string, readonly [number, number]> = new Map([
  ['DATE', [1, 1]], ['DAY', [1, 1]], ['HOUR', [1, 1]], ['MINUTE', [1, 1]], ['MONTH', [1, 1]], ['SECOND', [1, 1]],
  ['TIME', [1, 1]], ['YEAR', [1, 1]], ['MICROSECOND', [1, 1]], ['QUARTER', [1, 1]], ['TIMESTAMP', [1, 2]], ['WEEK', [1, 2]],
  ['INSERT', [4, 4]], ['LEFT', [2, 2]], ['RIGHT', [2, 2]], ['REPEAT', [2, 2]], ['REPLACE', [3, 3]], ['TRUNCATE', [2, 2]],
  ['ASCII', [1, 1]], ['CHARSET', [1, 1]], ['COLLATION', [1, 1]], ['REVERSE', [1, 1]], ['FORMAT', [2, 3]],
  ['COALESCE', [1, Infinity]], ['IF', [3, 3]], ['MOD', [2, 2]],
  ['DATABASE', [0, 0]], ['SCHEMA', [0, 0]], ['ROW_COUNT', [0, 0]], ['USER', [0, 0]],
  ['POINT', [2, 2]], ['LINESTRING', [1, Infinity]], ['POLYGON', [1, Infinity]], ['MULTIPOINT', [1, Infinity]],
  ['MULTILINESTRING', [1, Infinity]], ['MULTIPOLYGON', [1, Infinity]], ['GEOMETRYCOLLECTION', [0, Infinity]],
  ['GROUPING', [1, Infinity]],
]);

/** 引数が 1 つの集約関数。値は DISTINCT を書けるか（14.19.1 Aggregate Function Descriptions） */
const SINGLE_ARGUMENT_AGGREGATES: ReadonlyMap<string, boolean> = new Map([
  ['SUM', true], ['AVG', true], ['MIN', true], ['MAX', true],
  ['ST_COLLECT', true], ['BIT_AND', false], ['BIT_OR', false], ['BIT_XOR', false], ['JSON_ARRAYAGG', false],
  ['STD', false], ['STDDEV', false], ['STDDEV_POP', false], ['STDDEV_SAMP', false],
  ['VARIANCE', false], ['VAR_POP', false], ['VAR_SAMP', false],
]);

/** 引数の無いウィンドウ関数 */
const PLAIN_WINDOW_FUNCTIONS = new Set(['ROW_NUMBER', 'RANK', 'DENSE_RANK', 'CUME_DIST', 'PERCENT_RANK']);

/** 括弧の中に小数点以下の桁数だけを書ける、日付と時刻の関数。値は、括弧を省けるか */
const PRECISION_FUNCTIONS: ReadonlyMap<string, boolean> = new Map([
  ['NOW', false], ['CURTIME', false], ['SYSDATE', false],
  ['CURRENT_TIMESTAMP', true], ['CURRENT_TIME', true], ['LOCALTIME', true], ['LOCALTIMESTAMP', true],
  ['UTC_TIME', true], ['UTC_TIMESTAMP', true],
]);
/** 括弧を省ける、引数の無い関数 */
const OPTIONAL_PAREN_FUNCTIONS = new Set(['CURRENT_DATE', 'CURRENT_USER', 'UTC_DATE']);

const GEOMETRY_CAST_TYPES = new Set(['POINT', 'LINESTRING', 'POLYGON', 'MULTIPOINT', 'MULTILINESTRING', 'MULTIPOLYGON', 'GEOMETRYCOLLECTION']);

/** ODBC の日付・時刻のリテラルの、波括弧の後ろの語 */
const ODBC_LITERALS = new Map([['d', 'DATE '], ['t', 'TIME '], ['ts', 'TIMESTAMP ']]);

/** 調べる文の始まりの語。ほかの文（INSERT など）は、このツールの対象ではない */
const STATEMENT_START = new Set(['SELECT', 'WITH', 'VALUES', 'TABLE', 'UPDATE', 'DELETE']);
const SUBQUERY_START = new Set(['SELECT', 'WITH', 'VALUES', 'TABLE']);

class Checker {
  private pos = 0;
  /** いちばん先まで読めた失敗。構文の候補を試して戻ったときも、いちばん先の位置を原因とする */
  failure: Failure = { pos: 0 };
  /** 文の全体を括弧で囲んでいるか。囲んでいれば、括弧の中にも INTO を書ける */
  private wrapped = false;
  private seenInto = false;
  /** 括弧付きの問い合わせの式を、その位置から読んだ結果。読めなければ null */
  private readonly parenthesizedQueries = new Map<number, { end: number; shape: QueryShape; problems: Problem[]; joinGroups: JoinGroup[]; rewrites: ExpressionRewrite[] } | null>();

  private problems: Problem[] = [];
  joinGroups: JoinGroup[] = [];
  rewrites: ExpressionRewrite[] = [];
  /** 直前に読んだ expression()・predicate()・bitExpression() が、演算子を持っていたか（括弧の中は数えない） */
  private hasLogical = false;
  private hasPredicate = false;
  private hasArithmetic = false;
  /** SELECT の最初の列の始まり。ここにある括弧を、仮の関数の引数にする */
  private firstItem = -1;
  /** 直前に読んだ VALUES の書き換え */
  private valuesRewrites: ExpressionRewrite[] = [];
  /** 最後に読み終えた SELECT。後ろに続く行ロックの指定は、この SELECT のもの */
  private lastBlock: Block | null = null;
  private block = newBlock(false);
  /** いま読んでいる所で使える WITH の名前 */
  private ctes: Cte[] = [];
  private readonly allCtes: Cte[] = [];
  private owner: Cte | null = null;
  private correlated = false;
  private insideSubquery = false;
  /** 派生テーブルか WITH の中か。中身を先に作るので、UPDATE と DELETE の対象の表も読める */
  private materialized = false;
  /** UPDATE・DELETE の式の中のサブクエリが読む表 */
  private readonly subqueryTables: TableUse[] = [];

  constructor(
    private readonly sql: string,
    private readonly tokens: readonly DdlToken[],
    private readonly modes: Modes,
  ) {}

  // ---- 字句 ----

  private peek(offset = 0): DdlToken | undefined {
    return this.tokens[this.pos + offset];
  }

  private isWord(word: string, offset = 0): boolean {
    return this.peek(offset)?.upper === word;
  }

  private isPunct(text: string, offset = 0): boolean {
    const token = this.peek(offset);
    return token?.kind === 'punct' && token.text === text;
  }

  private fail(message?: string, pos = this.pos): never {
    if (pos > this.failure.pos || (pos === this.failure.pos && !this.failure.message)) {
      this.failure = message ? { pos, message } : { pos };
    }
    throw new Mismatch();
  }

  private acceptWord(...words: string[]): boolean {
    if (!words.every((word, index) => this.isWord(word, index))) return false;
    this.pos += words.length;
    return true;
  }

  private expectWord(word: string, message?: string): void {
    if (!this.acceptWord(word)) this.fail(message);
  }

  private acceptOneOf(words: ReadonlySet<string>): boolean {
    const upper = this.peek()?.upper;
    if (!upper || !words.has(upper)) return false;
    this.pos += 1;
    return true;
  }

  private acceptPunct(text: string): boolean {
    if (!this.isPunct(text)) return false;
    this.pos += 1;
    return true;
  }

  private expectPunct(text: string, message?: string): void {
    if (!this.acceptPunct(text)) this.fail(message);
  }

  private commaSeparated(item: () => void): number {
    let count = 0;
    do {
      item();
      count += 1;
    } while (this.acceptPunct(','));
    return count;
  }

  private isIdent(offset = 0): boolean {
    const token = this.peek(offset);
    if (!token) return false;
    if (token.kind === 'word') return !MYSQL_RESERVED_WORDS.has(token.upper);
    return token.kind === 'quoted' || (token.kind === 'string' && token.doubleQuoted === true);
  }

  private ident(message?: string): void {
    if (!this.isIdent()) this.fail(message);
    this.pos += 1;
  }

  /** 「.」の後ろの名前。予約語も、数字だけの名前も書ける（11.2 Schema Object Names、11.3 Keywords and Reserved Words） */
  private identAfterDot(): void {
    const token = this.peek();
    if (!token || !(token.kind === 'word' || token.kind === 'quoted' || (token.kind === 'number' && /^\d/.test(token.text)) || token.doubleQuoted)) this.fail();
    this.pos += 1;
  }

  private stringLiteral(message?: string): void {
    if (this.peek()?.kind !== 'string') this.fail(message);
    this.pos += 1;
  }

  /** 符号を付けてもよい値（構文の signed_literal）。NULL・列・式は書けない */
  private signedLiteral(): void {
    if (this.acceptPunct('-') || this.acceptPunct('+')) {
      if (this.peek()?.kind !== 'number') this.fail();
    }
    const token = this.peek();
    const isTyped = token?.kind === 'word' && this.peek(1)?.kind === 'string';
    if (!token || (token.kind === 'word' && token.upper !== 'TRUE' && token.upper !== 'FALSE' && !isTyped)) this.fail();
    if (!['word', 'string', 'number', 'hex', 'bit'].includes(token!.kind)) this.fail();
    this.primary();
  }

  private integer(): boolean {
    const token = this.peek();
    if (token?.kind !== 'number' || !/^\d+$/.test(token.text)) return false;
    this.pos += 1;
    return true;
  }

  /** プリペアドステートメントの ? と、アプリケーションの名前付きの引数（:name） */
  private parameter(): boolean {
    if (this.acceptPunct('?')) return true;
    if (this.isPunct(':') && this.peek(1)?.kind === 'word' && this.peek(1)!.start === this.peek()!.end) {
      this.pos += 2;
      return true;
    }
    return false;
  }

  // ---- 必ずエラーになる所 ----

  /** 使わない WITH の中のものを除いた、いちばん前の誤り */
  firstProblem(): Problem | undefined {
    const reach = (cte: Cte): void => {
      for (const used of cte.uses) {
        if (used.used) continue;
        used.used = true;
        reach(used);
      }
    };
    this.allCtes.filter((cte) => cte.used).forEach(reach);
    return this.problems.filter((problem) => !problem.owner || problem.owner.used).sort((a, b) => a.start - b.start)[0];
  }

  private problem(start: number, message: string, end = this.pos): void {
    this.problems.push({ start, end, message, owner: this.owner });
  }

  /** 構文の候補を試す。合わなければ、読む前の状態に戻して null を返す */
  private attempt<T>(read: () => T): { value: T } | null {
    const { pos, block, correlated, insideSubquery, materialized, owner, ctes } = this;
    const lengths = [this.problems.length, this.joinGroups.length, this.rewrites.length, block.tables.length, block.items.length, block.windowUses.length, block.aggregates.length] as const;
    const { clause, groupFunctions } = block;
    try {
      return { value: read() };
    } catch (error) {
      if (!(error instanceof Mismatch)) throw error;
      Object.assign(this, { pos, block, correlated, insideSubquery, materialized, owner, ctes });
      Object.assign(block, { clause, groupFunctions });
      [this.problems.length, this.joinGroups.length, this.rewrites.length, block.tables.length, block.items.length, block.windowUses.length, block.aggregates.length] = lengths;
      return null;
    }
  }

  private inClause<T>(clause: Clause, read: () => T): T {
    const { block } = this;
    const before = block.clause;
    block.clause = clause;
    const value = read();
    block.clause = before;
    return value;
  }

  // ---- SQL パーサーが読める形への書き換え ----

  /** start から直前までの字句を括弧で囲む。1 語か、もう括弧で囲んであれば何もしない */
  private group(start: number, end = this.pos): void {
    if (end - start <= 1 || this.isWrapped(start, end)) return;
    this.rewrites.push({ kind: 'group', start: this.tokens[start]!.start, end: this.tokens[end - 1]!.end });
  }

  private isWrapped(start: number, end: number): boolean {
    let depth = 0;
    for (let i = start; i < end; i += 1) {
      const token = this.tokens[i]!;
      if (token.kind === 'punct' && token.text === '(') depth += 1;
      else if (token.kind === 'punct' && token.text === ')') depth -= 1;
      if (depth === 0) return i === end - 1;
    }
    return false;
  }

  /** start から直前までの、演算子（operatorStart から operatorEnd の手前まで）で結んだ式を、仮の関数の呼び出しにする */
  private rewriteOperator(start: number, operatorStart: number, operatorEnd: number, operator: string): void {
    this.rewrites.push({
      kind: 'operator',
      start: this.tokens[start]!.start,
      end: this.tokens[this.pos - 1]!.end,
      at: { start: this.tokens[operatorStart]!.start, end: this.tokens[operatorEnd - 1]!.end },
      operator,
    });
  }

  /**
   * start の関数の呼び出しの、argumentEnd から閉じ括弧までに書いた語を取り除いて、表示に戻す。
   * rewriteCount は引数を読み終えたときの書き換えの数（取り除く所の中の書き換えは要らなくなる）
   */
  private rewriteCall(name: string, start: number, argumentEnd: number, rewriteCount: number): void {
    this.rewrites.length = rewriteCount;
    this.rewrites.push({
      kind: 'call',
      start: this.tokens[start]!.start,
      end: this.tokens[this.pos - 1]!.end,
      name,
      argument: { start: this.tokens[start + 2]!.start, end: this.tokens[argumentEnd - 1]!.end },
      tail: this.tailText(argumentEnd, this.pos - 1),
    });
  }

  private tailText(start: number, end: number): string {
    let written = '';
    let depth = 0;
    for (const { kind, text, upper } of this.tokens.slice(start, end)) {
      const attached = /[(-]$/.test(written) || (depth > 0 && written.endsWith(',')) || text === '(' || text === ')' || text === ',';
      written += (attached ? '' : ' ') + (kind === 'word' ? upper : text);
      if (text === '(') depth += 1;
      if (text === ')') depth -= 1;
    }
    return written
      .replace(/ CHARSET\b| CHAR SET\b/g, ' CHARACTER SET')
      .replace(/(?<= CHARACTER SET )(['"])(\w+)\1/g, (_, _quote, name: string) => name.toUpperCase());
  }

  private rewriteText(start: number, end: number, text: string): void {
    this.rewrites.push({ kind: 'text', start: this.tokens[start]!.start, end: this.tokens[end - 1]!.end, text });
  }

  /** 論理演算を括弧で囲む。SQL パーサーは、ORDER BY・GROUP BY・IN の中・SET の値で、括弧の無い論理演算を読めない */
  private groupedScalar(): void {
    const start = this.pos;
    this.scalar();
    if (this.hasLogical) this.group(start);
  }

  /** 値を 1 つだけ書ける位置の式 */
  private scalar(): void {
    const start = this.pos;
    this.requireScalar(this.expression(), start);
  }

  private requireScalar(columns: Columns, start: number, end = this.pos): void {
    if (columns.n === 1 || (columns.n === null && columns.min <= 1)) return;
    this.problem(start, `値を 1 つだけ書ける所に、${columnCount(columns)}の値を書いています。MySQL はエラーにします（ERROR 1241）`, end);
  }

  /** 比べる 2 つの値の列の数。start は左の値の始まり */
  private requireSameColumns(left: Columns, right: Columns, start: number): void {
    if (differs(left, right)) {
      this.problem(start, `比べる値の列の数が違います（左は${columnCount(left)}、右は${columnCount(right)}）。MySQL はエラーにします（ERROR 1241）`);
      return;
    }
    if (left.parts && right.parts) left.parts.forEach((part, i) => this.requireSameColumns(part, right.parts![i]!, start));
  }

  /** 並べ替えとグループ分けに書いた、列の番号。番号でなければ undefined */
  private ordinal(start: number, end = this.pos): number | undefined {
    let from = start;
    let to = end;
    while (to - from > 2 && this.tokens[from]!.text === '(' && this.tokens[to - 1]!.text === ')') {
      from += 1;
      to -= 1;
    }
    const token = this.tokens[from]!;
    return to - from === 1 && token.kind === 'number' && /^\d+$/.test(token.text) ? Number(token.text) : undefined;
  }

  private checkOrdinal(start: number, clause: string, columns: Columns): number | undefined {
    const ordinal = this.ordinal(start);
    if (ordinal === undefined) return undefined;
    if (ordinal >= 1 && (columns.n === null || ordinal <= columns.n)) return ordinal;
    this.problem(start, `${clause} の ${ordinal} は SELECT の列の番号として読みますが、${ordinal} 番目の列はありません。MySQL はエラーにします（ERROR 1054）`);
    return undefined;
  }

  /** 同じ FROM の中で、同じ名前の表を 2 回使っていないか */
  private checkTableNames(tables: readonly TableUse[]): void {
    const seen = new Map<string, TableUse[]>();
    for (const table of tables) {
      const same = seen.get(table.name) ?? [];
      // 書いてあるデータベースが違えば、同じ名前でも別の表。片方だけに書いてあれば、同じかどうかは決まらない。
      // データベースの表と、派生テーブルや WITH の名前は、同じ名前でも MySQL 8.4 はエラーにしない
      if (same.some((other) => (table.kind === 'base') === (other.kind === 'base') && table.schema === other.schema)) {
        this.problem(
          table.start,
          `「${table.name}」という名前の表を、同じ FROM の中で 2 回使っています。MySQL はエラーにするので（ERROR 1066）、違う別名を付けてください`,
          table.end,
        );
        return;
      }
      seen.set(table.name, [...same, table]);
    }
  }

  private checkWindows(block: Block): void {
    for (const use of block.windowUses) {
      const definition = this.windowText(block, use.name);
      if (definition !== null) {
        // 14.20.4: 引き継ぐウィンドウの PARTITION BY と ORDER BY を、その場に書いたのと同じ
        if (use.inherited) this.rewriteText(use.start, use.end, definition);
        continue;
      }
      this.problem(use.start, `ウィンドウ「${use.name}」がこの SELECT の WINDOW 句にありません。MySQL はエラーにします（ERROR 3579）`, use.end);
    }
  }

  /** 名前付きウィンドウの括弧の中身。引き継ぐウィンドウがあれば、その中身も入れる。無ければ null */
  private windowText(block: Block, name: string, depth = 0): string | null {
    const spec = block.windows.get(name.toLowerCase());
    if (!spec) return null;
    const own = spec.end > spec.start ? this.sql.slice(this.tokens[spec.start]!.start, this.tokens[spec.end - 1]!.end) : '';
    // 互いに引き継ぐ誤った書き方では終わらないので、ウィンドウの数で打ち切る
    if (spec.inherits === null || depth > block.windows.size) return own;
    return `${this.windowText(block, spec.inherits, depth + 1) ?? ''} ${own}`;
  }

  /** 派生テーブルと WITH の列の名前と数。columns は名前の後ろの括弧に書いた列の名前 */
  private checkDerivedColumns(shape: QueryShape, columns: readonly ColumnName[] | null, start: number, end = this.pos): void {
    if (columns && (shape.n === null ? shape.min > columns.length : shape.n !== columns.length)) {
      this.problem(start, `列の名前を ${columns.length} 個書いていますが、問い合わせの列は${columnCount(shape)}です。MySQL はエラーにします（ERROR 1353）`, end);
      return;
    }
    const seen = new Set<string>();
    for (const column of columns ?? shape.names) {
      const key = column.name.toLowerCase();
      if (seen.has(key)) {
        this.problem(
          column.start,
          `派生テーブルや WITH の問い合わせに、「${column.name}」という名前の列が 2 つあります。MySQL はエラーにするので（ERROR 1060）、違う別名を付けてください`,
          column.end,
        );
        return;
      }
      seen.add(key);
    }
  }

  /** 集約関数を書けない所にあるか、集約関数の中にあれば、誤りとする */
  private checkAggregate(name: string, start: number, nested: readonly { start: number; end: number }[]): void {
    const { block } = this;
    block.groupFunctions += 1;
    block.aggregates[block.aggregates.length - 1]?.push({ start, end: this.pos });
    // 式の中のサブクエリでは、引数が外側の列なら外側で集約するので、書ける所が変わる
    if (block.correlated) return;
    if (nested.length > 0) {
      this.problem(nested[0]!.start, '集約関数の中に、集約関数は書けません。MySQL はエラーにします（ERROR 1111）', nested[0]!.end);
      return;
    }
    const place = NO_AGGREGATE_CLAUSES[block.clause];
    if (place) this.problem(start, `集約関数の ${name} は${place}に書けません。MySQL はエラーにします（ERROR 1111）`);
  }

  private checkWindowFunction(name: string, start: number): void {
    const { block } = this;
    block.groupFunctions += 1;
    const place = block.aggregates.length > 0 ? '集約関数の中' : NO_WINDOW_FUNCTION_CLAUSES[block.clause];
    if (place) this.problem(start, `ウィンドウ関数の ${name} は${place}に書けません。サブクエリの中で計算し、外側で使ってください。MySQL はエラーにします（ERROR 3593）`);
  }

  // ---- 文 ----

  statement(): void {
    const withClause = this.isWord('WITH');
    if (withClause) this.withClause();
    if (this.isWord('UPDATE')) this.update();
    else if (this.isWord('DELETE')) this.delete();
    else if (withClause) this.queryExpressionAfterWith(true);
    else this.selectStatement();
    if (this.peek()) this.fail();
  }

  private selectStatement(): void {
    this.wrapped = this.isPunct('(');
    this.queryExpressionAfterWith(true);
  }

  private withClause(): void {
    this.expectWord('WITH');
    this.acceptWord('RECURSIVE');
    const recursive = this.isWord('RECURSIVE', -1);
    const siblings: Cte[] = [];
    this.commaSeparated(() => {
      const start = this.pos;
      this.ident();
      const cte: Cte = { name: this.peek(-1)!.value, used: false, uses: new Set() };
      if (siblings.some((other) => other.name === cte.name)) {
        this.problem(start, `WITH に「${cte.name}」という名前を 2 回書いています。MySQL はエラーにします（ERROR 1066）`);
      }
      siblings.push(cte);
      this.allCtes.push(cte);
      const columnsStart = this.pos;
      const columns = this.optionalColumnList();
      const columnsEnd = this.pos;
      this.expectWord('AS');
      if (recursive) this.ctes = [...this.ctes, cte];
      const { owner } = this;
      this.owner = cte;
      const shape = this.materializedQuery('WITH の AS の後ろの問い合わせは括弧で囲みます。例: WITH c AS (SELECT …)');
      if (shape) this.checkDerivedColumns(shape, columns, columnsStart, columnsEnd);
      this.owner = owner;
      if (!recursive) this.ctes = [...this.ctes, cte];
    });
  }

  private optionalColumnList(): ColumnName[] | null {
    if (!this.acceptPunct('(')) return null;
    const columns: ColumnName[] = [];
    this.commaSeparated(() => {
      this.ident();
      columns.push({ name: this.peek(-1)!.value, start: this.pos - 1, end: this.pos });
    });
    this.expectPunct(')');
    return columns;
  }

  /** 派生テーブルと WITH の問い合わせ。括弧の並びが問い合わせでなければ null（message があれば誤り） */
  private materializedQuery(message?: string): QueryShape | null {
    const { block, correlated, materialized } = this;
    Object.assign(this, { correlated: false, materialized: true });
    const shape = this.tryParenthesizedQuery();
    Object.assign(this, { block, correlated, materialized });
    if (!shape && message) this.fail(message);
    return shape;
  }

  /** 式の中のサブクエリ。括弧の並びが問い合わせでなければ null */
  private trySubquery(): QueryShape | null {
    const { block, correlated, insideSubquery } = this;
    Object.assign(this, { correlated: true, insideSubquery: true });
    const shape = this.tryParenthesizedQuery();
    Object.assign(this, { block, correlated, insideSubquery });
    return shape;
  }

  /** query_expression と、その後ろの FOR UPDATE など。top は文の最上位か（INTO を書ける） */
  private queryExpressionAfterWith(top: boolean): QueryShape {
    const outer = this.block;
    const blocks: Block[] = [];
    let shape = this.queryExpressionBody(top, blocks);
    // 行ロックの指定は最後のブランチのもの。ORDER BY の中のサブクエリを読むと lastBlock が変わるので、先に取っておく
    const { lastBlock } = this;
    // 集合演算と括弧の後ろの ORDER BY は、どの SELECT のものでもない
    this.block = blocks.length === 1 ? blocks[0]! : newBlock(this.correlated);
    this.block.clause = 'order';
    // 「Table 't' from one of the SELECTs cannot be used in global ORDER clause」。括弧で囲んだ集合演算の後ろでは 1054 になる
    // （MySQL 8.4 で確かめた）
    this.block.closed = shape.closed;
    if (this.acceptWord('ORDER')) {
      this.expectWord('BY');
      this.orderList((start) => this.checkOrdinal(start, 'ORDER BY', shape));
      shape = { ...shape, closed: shape.closed ?? 'ordered' };
    }
    if (this.acceptWord('LIMIT')) {
      this.limitOperands();
      shape = { ...shape, limited: true, closed: shape.closed ?? 'ordered' };
    }
    if (top) this.optionalInto(shape);
    while (this.lockingClause(lastBlock));
    this.lastBlock = lastBlock;
    if (top) this.optionalInto(shape);
    blocks.forEach((block) => this.checkWindows(block));
    this.block = outer;
    return shape;
  }

  private queryExpression(): QueryShape {
    const { ctes } = this;
    if (this.isWord('WITH')) this.withClause();
    const shape = this.queryExpressionAfterWith(this.wrapped);
    if (this.isWord('INTO')) this.fail('INTO はサブクエリの中には書けません');
    this.ctes = ctes;
    return shape;
  }

  private queryExpressionBody(top: boolean, blocks: Block[]): QueryShape {
    const start = this.pos;
    let shape = this.queryPrimary(top, blocks);
    const values: { start: number; end: number; rewrites: ExpressionRewrite[] }[] = [];
    const collectValues = (from: number) => {
      if (this.isValues(from)) values.push({ start: from, end: this.pos, rewrites: this.valuesRewrites });
    };
    collectValues(start);
    let combined = false;
    while (this.acceptOneOf(SET_OPERATORS)) {
      if (this.seenInto) this.fail('INTO は集合演算の最後の SELECT にだけ書けます');
      const operator = this.peek(-1)!.upper;
      if (!this.acceptWord('ALL')) this.acceptDistinct();
      const start = this.pos;
      const next = this.queryPrimary(top, blocks);
      collectValues(start);
      if (differs(shape, next)) {
        this.problem(
          start,
          `${operator} の前後で列の数が違います（前は${columnCount(shape)}、後ろは${columnCount(next)}）。MySQL はエラーにします（ERROR 1222）`,
        );
      }
      shape = {
        n: shape.n ?? next.n,
        min: Math.max(shape.min, next.min),
        names: shape.names,
        limited: shape.limited || next.limited,
        closed: 'set',
      };
      combined = true;
    }
    for (const { start: from, end, rewrites } of values) {
      if (rewrites.length === 0) continue;
      this.rewrites.push(...rewrites);
      // 行どうしをつなぐ UNION ALL を先に求める。括弧は、外しても結果が変わらないときに前処理が外す
      if (combined) this.group(from, end);
    }
    if (!combined && shape.closed === 'set') shape = { ...shape, closed: 'wrapped' };
    if (combined) {
      blocks.forEach((block) => this.checkWindows(block));
      blocks.length = 0;
    }
    return shape;
  }

  private isValues(start: number): boolean {
    return this.tokens[start]!.upper === 'VALUES';
  }

  /**
   * VALUES ROW(1, 2), ROW(3, 4) を SELECT 1 AS column_0, 2 AS column_1 UNION ALL SELECT 3, 4 にする。
   * 列の名前は column_0 から順に付く（15.2.19 VALUES Statement）
   */
  private valuesRewrite(rows: { start: number; end: number; items: number[] }[]): ExpressionRewrite[] {
    const text = (start: number, end: number, written: string): ExpressionRewrite => ({
      kind: 'text',
      start: this.tokens[start]!.start,
      end: this.tokens[end - 1]!.end,
      text: written,
    });
    return rows.flatMap(({ start, end, items }, i) => [
      // 最初の行は VALUES ROW(、2 行目からは , ROW( を置き換える
      text(start - 1, start + 2, i === 0 ? 'SELECT ' : ' UNION ALL SELECT '),
      ...(i === 0
        ? items.map((itemEnd, column): ExpressionRewrite => {
            const at = this.tokens[itemEnd - 1]!.end;
            return { kind: 'text', start: at, end: at, text: ` AS column_${column}` };
          })
        : []),
      text(end - 1, end, ' '),
    ]);
  }

  private queryPrimary(top: boolean, blocks: Block[]): QueryShape {
    if (this.isPunct('(')) return this.tryParenthesizedQuery() ?? this.fail();
    this.lastBlock = null;
    if (this.acceptWord('VALUES')) {
      let n: number | undefined;
      const rows: { start: number; end: number; items: number[] }[] = [];
      let writable = true;
      this.commaSeparated(() => {
        const start = this.pos;
        this.expectWord('ROW');
        this.expectPunct('(');
        const items: number[] = [];
        const item = () => {
          writable &&= !this.isWord('DEFAULT');
          this.expressionOrDefault();
          items.push(this.pos);
        };
        const count = this.isPunct(')') ? 0 : this.commaSeparated(item);
        writable &&= count > 0;
        this.expectPunct(')');
        rows.push({ start, end: this.pos, items });
        if (n !== undefined && n !== count) {
          this.problem(start, `VALUES の行ごとに値の数が違います（最初の行は ${n} 個、この行は ${count} 個）。MySQL はエラーにします（ERROR 1136）`);
        }
        n ??= count;
      });
      this.valuesRewrites = writable ? this.valuesRewrite(rows) : [];
      return { n: n!, min: n!, names: [], limited: false };
    }
    if (this.acceptWord('TABLE')) {
      // 15.2.16 TABLE Statement: TABLE t は SELECT * FROM t と同じ行を返す
      this.rewriteText(this.pos - 1, this.pos, 'SELECT * FROM');
      this.tableUse(newBlock(false));
      return { n: null, min: 1, names: [], limited: false };
    }
    const block = newBlock(this.correlated);
    this.block = block;
    blocks.push(block);
    const shape = this.selectSpecification(top, block);
    this.lastBlock = block;
    return shape;
  }

  private selectSpecification(top: boolean, block: Block): QueryShape {
    this.expectWord('SELECT');
    let all = false;
    let distinct = false;
    while (this.peek() && SELECT_OPTIONS.has(this.peek()!.upper)) {
      all ||= this.isWord('ALL');
      distinct ||= this.isWord('DISTINCT') || this.isWord('DISTINCTROW');
      if (all && distinct) this.fail('SELECT には ALL と DISTINCT を両方は書けません');
      this.pos += 1;
    }
    const names: ColumnName[] = [];
    this.commaSeparated(() => this.selectItem(block, names));
    const columns: Columns = { n: block.items.includes(null) ? null : block.items.length, min: block.items.length };
    if (top) this.optionalInto(columns);
    if (this.acceptWord('FROM') && !this.acceptWord('DUAL')) {
      block.clause = 'from';
      this.tableReferences();
      this.checkTableNames(block.tables);
    }
    block.clause = 'where';
    if (this.acceptWord('WHERE')) this.scalar();
    block.clause = 'group';
    if (this.acceptWord('GROUP')) this.groupBy(columns);
    block.clause = 'having';
    if (this.acceptWord('HAVING')) this.scalar();
    if (this.acceptWord('QUALIFY')) this.inClause('order', () => this.scalar());
    block.clause = 'window';
    if (this.acceptWord('WINDOW')) {
      this.commaSeparated(() => {
        const start = this.pos;
        this.ident();
        const name = this.peek(-1)!.value;
        if (block.windows.has(name.toLowerCase())) this.problem(start, `WINDOW 句に「${name}」を 2 回書いています。MySQL はエラーにします（ERROR 3591）`);
        this.expectWord('AS');
        block.windows.set(name.toLowerCase(), this.windowSpec());
      });
    }
    return { ...columns, names, limited: false };
  }

  private groupBy(columns: Columns): void {
    const item = () => {
      const start = this.pos;
      this.groupedScalar();
      const ordinal = this.checkOrdinal(start, 'GROUP BY', columns);
      const items = ordinal === undefined ? [] : this.block.items.slice(0, ordinal);
      if (ordinal !== undefined && !items.includes(null) && items[ordinal - 1]?.aggregated) {
        this.problem(start, `GROUP BY の ${ordinal} が指す列は集約関数かウィンドウ関数を使っているので、グループ分けに使えません。MySQL はエラーにします（ERROR 1056）`);
      }
    };
    this.expectWord('BY');
    if ((this.isWord('ROLLUP') || this.isWord('CUBE')) && this.isPunct('(', 1)) {
      this.pos += 2;
      this.commaSeparated(item);
      this.expectPunct(')');
      return;
    }
    this.commaSeparated(item);
    if (this.isWord('ASC') || this.isWord('DESC')) {
      // 8.0.13 で無くなった書き方（15.2.13 SELECT Statement）
      this.fail('MySQL 8.0 からは GROUP BY に ASC と DESC を書けません。並べ替えは ORDER BY に書いてください');
    }
    if (this.acceptWord('WITH')) this.expectWord('ROLLUP');
  }

  /** shape は INTO に渡す列の数。変数の数と違えば、結果が 0 行でもエラーになる（MySQL 8.4 で確かめた） */
  private optionalInto(shape: Columns): void {
    const start = this.pos;
    if (!this.acceptWord('INTO')) return;
    this.seenInto = true;
    if (this.acceptWord('OUTFILE') || this.acceptWord('DUMPFILE')) {
      this.stringLiteral();
      // CHARACTER SET・FIELDS・LINES の指定。書き方の種類が多いので、語と文字列の並びとして読み飛ばす
      const optionWords = new Set([
        ...['CHARACTER', 'CHARSET', 'SET', 'FIELDS', 'COLUMNS', 'LINES', 'TERMINATED', 'ENCLOSED', 'OPTIONALLY', 'ESCAPED', 'STARTING', 'BY'],
        ...['BINARY'],
      ]);
      while (this.peek() && (this.peek()!.kind === 'string' || optionWords.has(this.peek()!.upper) || this.peek()!.kind === 'hex' || (this.isIdent() && this.isWord('SET', -1)))) {
        this.pos += 1;
      }
      return;
    }
    const n = this.commaSeparated(() => {
      if (this.peek()?.kind === 'variable') this.pos += 1;
      else this.ident();
    });
    if (differs(shape, { n, min: n })) {
      this.problem(start, `SELECT の列の数と、INTO の変数の数が違います（列は${columnCount(shape)}、変数は ${n} つ）。MySQL はエラーにします（ERROR 1222）`);
    }
  }

  /** DISTINCT か、同じ意味の DISTINCTROW */
  private acceptDistinct(): boolean {
    return this.acceptWord('DISTINCT') || this.acceptWord('DISTINCTROW');
  }

  /** 行ロックの指定 1 つ。block は、この指定がロックする表を読む SELECT（VALUES と TABLE なら null） */
  private lockingClause(block: Block | null): boolean {
    const start = this.pos;
    if (this.acceptWord('LOCK')) {
      this.expectWord('IN');
      this.expectWord('SHARE');
      this.expectWord('MODE');
      this.lockAllTables(block, start);
      return true;
    }
    if (!this.acceptWord('FOR')) return false;
    if (!this.acceptWord('UPDATE')) this.expectWord('SHARE');
    if (this.acceptWord('OF')) this.commaSeparated(() => this.lockNamedTable(block));
    else this.lockAllTables(block, start);
    if (!this.acceptWord('NOWAIT') && this.acceptWord('SKIP')) this.expectWord('LOCKED');
    return true;
  }

  /** OF の無い行ロックの指定は SELECT のすべての表をロックする。サブクエリの中の表はロックしない */
  private lockAllTables(block: Block | null, start: number): void {
    const tables = block?.tables.filter((table) => table.kind === 'base') ?? [];
    const repeated = tables.find((table) => table.locked);
    if (repeated) this.lockedTwice(start, repeated.name);
    tables.forEach((table) => (table.locked = true));
  }

  private lockNamedTable(block: Block | null): void {
    const start = this.pos;
    this.tableNameWithWildcard();
    if (!block) return;
    const last = this.isPunct('*', -1) ? this.pos - 3 : this.pos - 1;
    const name = this.tokens[last]!.value;
    const schema = last > start ? this.tokens[start]!.value : undefined;
    const table = block.tables.find((candidate) => sameName(candidate.name, name));
    if (!table || (schema !== undefined && table.schema !== undefined && !sameName(schema, table.schema))) {
      const aliased = block.tables.find((candidate) => candidate.aliased && sameName(candidate.table, name));
      const hint = aliased ? `（別名を付けた表は、別名「${aliased.name}」で書きます）` : '';
      this.problem(start, `行ロックの OF に書いた「${name}」が、この SELECT の表にありません${hint}。MySQL はエラーにします（ERROR 3568）`);
    } else if (table.kind === 'derived') {
      this.problem(start, `「${name}」は FROM のサブクエリなので、行ロックの OF には書けません。ロックの指定はサブクエリの中に書いてください。MySQL はエラーにします（ERROR 3569）`);
    } else {
      if (table.locked) this.lockedTwice(start, name);
      table.locked = true;
    }
  }

  private lockedTwice(start: number, name: string): void {
    this.problem(start, `表「${name}」に、行ロックの指定を 2 回書いています。MySQL はエラーにします（ERROR 3569）`);
  }

  private selectItem(block: Block, names: ColumnName[]): void {
    const start = this.pos;
    if (this.isPunct('*')) {
      if (block.items.length > 0) this.fail('「*」は SELECT の最初にだけ書けます。ほかの列の後ろに書くときは「表.*」と書いてください');
      this.pos += 1;
      block.items.push(null);
      return;
    }
    if (this.isIdent() && this.isPunct('.', 1)) {
      const size = this.isPunct('*', 2) ? 3 : this.isPunct('.', 3) && this.isPunct('*', 4) ? 5 : 0;
      if (size > 0) {
        this.pos += size;
        block.items.push(null);
        return;
      }
    }
    const groupFunctions = block.groupFunctions;
    if (block.items.length === 0) this.firstItem = this.pos;
    this.scalar();
    const end = this.pos;
    this.optionalSelectAlias();
    block.items.push({ aggregated: block.groupFunctions > groupFunctions });
    names.push({ name: this.pos > end ? this.peek(-1)!.value : this.itemName(start, end), start, end: this.pos });
  }

  /** 別名の無い列の名前。列の参照なら列の名前、文字列ならその中身、ほかの式なら SQL に書いたとおりの文字列になる */
  private itemName(start: number, end: number): string {
    const item = this.tokens.slice(start, end);
    const last = item[item.length - 1]!;
    const isReference = item.length % 2 === 1 && item.every((token, i) => (i % 2 === 1 ? token.text === '.' : token.kind !== 'punct'));
    if (item.length === 1 ? last.kind === 'quoted' || (last.kind === 'string' && !last.national) : isReference) return last.value;
    return this.sql.slice(item[0]!.start, last.end);
  }

  private optionalSelectAlias(): void {
    if (this.acceptWord('AS')) {
      if (this.peek()?.kind === 'string') this.pos += 1;
      else this.ident();
      return;
    }
    if (this.peek()?.kind === 'string' || this.isIdent()) this.pos += 1;
  }

  private orderList(checkItem?: (start: number) => void): void {
    this.commaSeparated(() => {
      const start = this.pos;
      this.groupedScalar();
      checkItem?.(start);
      if (!this.acceptWord('ASC')) this.acceptWord('DESC');
    });
  }

  private limitOperand(): void {
    // 15.2.13 SELECT Statement: 0 以上の整数、?、ストアドプログラムの引数とローカル変数
    const token = this.peek();
    if (token?.kind === 'number' && /^\d+$/.test(token.text) && BigInt(token.text) > MAX_LIMIT) {
      this.fail(`LIMIT と OFFSET に書ける数は ${MAX_LIMIT} までです`);
    }
    if (this.integer() || this.parameter()) return;
    this.ident('LIMIT と OFFSET には符号の無い整数（0 以上）を書きます。MySQL では -1・1.5・式・文字列を書けません');
  }

  private limitOperands(): void {
    this.limitOperand();
    if (this.acceptPunct(',') || this.acceptWord('OFFSET')) this.limitOperand();
  }

  // ---- 表 ----

  private tableName(): void {
    if (this.peek()?.kind === 'string' && !this.peek()!.doubleQuoted) {
      this.fail('表の名前を文字列で書いています。名前はバッククォートで囲みます（例: `表`）');
    }
    this.ident();
    if (this.acceptPunct('.')) this.identAfterDot();
  }

  private tableNameWithWildcard(): void {
    this.ident();
    if (!this.acceptPunct('.')) return;
    if (this.acceptPunct('*')) return;
    this.identAfterDot();
    if (this.acceptPunct('.')) this.expectPunct('*');
  }

  private tableReferences(): void {
    this.commaSeparated(() => this.tableReference());
  }

  /**
   * 結合。ON と USING はまだ条件の無い、いちばん近い結合に付く（a LEFT JOIN b JOIN c ON … ON …）。
   * 外部結合には条件が要り、INNER JOIN・CROSS JOIN・STRAIGHT_JOIN では省ける（15.2.13.2 JOIN Clause）
   */
  private tableReference(): number {
    /** 条件を待っている結合。outer は条件が要る外部結合、start は右側の表の始まり、joins はその結合までの数 */
    const pending: { outer: boolean; start: number; joins: number }[] = [];
    let joins = 0;
    this.tableOperand(true);
    for (;;) {
      if (this.isWord('ON') || this.isWord('USING')) {
        const join = pending.pop() ?? this.fail();
        // 右側の表の後ろに別の結合があって、その条件のほうを先に書いている。右側は、その結合の結果になる
        if (joins > join.joins) this.implicitJoinGroup(join.start);
        if (this.acceptWord('ON')) {
          this.inClause('on', () => this.scalar());
        } else {
          this.pos += 1;
          this.expectPunct('(');
          this.commaSeparated(() => this.ident('USING の括弧の中には、両方の表にある列の名前だけを書きます'));
          this.expectPunct(')');
        }
        continue;
      }
      if (this.acceptWord('NATURAL')) {
        if (this.acceptWord('LEFT') || this.acceptWord('RIGHT')) this.acceptWord('OUTER');
        else this.acceptWord('INNER');
        this.expectWord('JOIN');
      } else if (this.acceptWord('LEFT') || this.acceptWord('RIGHT')) {
        this.acceptWord('OUTER');
        this.expectWord('JOIN');
        pending.push({ outer: true, start: this.pos, joins: joins + 1 });
      } else if (this.acceptWord('JOIN') || this.acceptWord('STRAIGHT_JOIN')) {
        pending.push({ outer: false, start: this.pos, joins: joins + 1 });
      } else if (this.acceptWord('INNER') || this.acceptWord('CROSS')) {
        this.expectWord('JOIN');
        pending.push({ outer: false, start: this.pos, joins: joins + 1 });
      } else {
        break;
      }
      joins += 1;
      this.tableOperand(false);
    }
    if (pending.some(({ outer }) => outer)) this.fail('LEFT JOIN と RIGHT JOIN には、ON か USING の条件が要ります');
    return joins;
  }

  /** 結合の片側の表。ODBC の外部結合の書き方（{ OJ a LEFT JOIN b ON … }）も書ける */
  private tableOperand(leftmost: boolean): void {
    const start = this.pos;
    if (!this.acceptPunct('{')) {
      this.tableFactor(leftmost);
      return;
    }
    this.ident();
    const contentStart = this.pos;
    const joins = this.tableReference();
    this.expectPunct('}');
    this.joinGroups.push({
      open: { start: this.tokens[start]!.start, end: this.tokens[contentStart - 1]!.end },
      close: this.spanOf(this.pos - 1),
      redundant: leftmost || joins === 0,
      commas: [],
    });
  }

  private spanOf(token: number): SourceSpan {
    return { start: this.tokens[token]!.start, end: this.tokens[token]!.end };
  }

  /** start から直前の字句まで（ON の条件を含む）を、括弧で囲んだのと同じまとまりにする */
  private implicitJoinGroup(start: number): void {
    const open = this.tokens[start]!.start;
    const close = this.tokens[this.pos - 1]!.end;
    this.joinGroups.push({ open: { start: open, end: open }, close: { start: close, end: close }, redundant: false, commas: [] });
  }

  private tableFactor(leftmost: boolean): void {
    if (this.isWord('LATERAL') || this.isPunct('(')) {
      const lateral = this.acceptWord('LATERAL');
      const start = this.pos;
      const shape = this.materializedQuery();
      if (shape) {
        this.derivedTableAlias('派生テーブル（FROM の括弧の中の問い合わせ）には別名が要ります。例: (SELECT …) AS d', start);
        const columnsStart = this.pos;
        const columns = this.optionalColumnList();
        if (columns) this.rewriteColumnList(columnsStart, columns.map(({ name }) => name));
        this.checkDerivedColumns(shape, columns, columnsStart);
        return;
      }
      if (lateral) this.fail();
      this.parenthesizedTables(leftmost);
      return;
    }
    if (this.isWord('JSON_TABLE') && this.isPunct('(', 1)) {
      const start = this.pos;
      this.pos += 1;
      this.jsonTable();
      this.derivedTableAlias('JSON_TABLE には別名が要ります。例: JSON_TABLE(…) AS j', start);
      return;
    }
    this.singleTable();
  }

  /** 派生テーブルの別名の後ろの、列の別名の並び */
  private rewriteColumnList(start: number, names: string[]): void {
    const alias = this.tokens[start - 1]!;
    const list = { start: this.tokens[start]!.start, end: this.tokens[this.pos - 1]!.end };
    this.rewrites.push({ kind: 'columns', start: alias.start, end: alias.end, alias: alias.value, list, names });
  }

  /** 14.17.6 JSON Table Functions: JSON_TABLE(式, 'パス' COLUMNS (…)) */
  private jsonTable(): void {
    const start = this.pos - 1;
    this.expectPunct('(');
    this.scalar();
    const argument = { start: this.tokens[start + 2]!.start, end: this.tokens[this.pos - 1]!.end };
    this.expectPunct(',');
    this.stringLiteral('JSON_TABLE の 2 つ目の引数はパスの文字列です。例: JSON_TABLE(c, \'$[*]\' COLUMNS (…))');
    this.jsonColumns();
    this.expectPunct(')');
    const close = this.tokens[this.pos - 1]!;
    this.rewrites.push({ kind: 'jsonTable', start: this.tokens[start]!.start, end: close.end, argument, tail: this.sql.slice(argument.end, close.start) });
  }

  private jsonColumns(): void {
    this.expectWord('COLUMNS');
    this.expectPunct('(');
    this.commaSeparated(() => {
      if (this.isWord('NESTED') && (this.isWord('PATH', 1) || this.peek(1)?.kind === 'string')) {
        this.pos += 1;
        this.acceptWord('PATH');
        this.stringLiteral();
        this.jsonColumns();
        return;
      }
      this.ident();
      if (this.acceptWord('FOR')) {
        this.expectWord('ORDINALITY');
        return;
      }
      if (this.peek()?.kind !== 'word' || this.isWord('PATH') || this.isWord('EXISTS')) this.fail();
      // 型は CREATE TABLE の列と同じ書き方。名前と括弧の並びとして読み飛ばす
      while (this.peek() && !this.isWord('PATH') && !this.isWord('EXISTS')) {
        if (this.isPunct('(')) this.skipParentheses();
        else if (this.peek()!.kind === 'punct') this.fail();
        else this.pos += 1;
      }
      this.acceptWord('EXISTS');
      this.expectWord('PATH');
      this.stringLiteral();
      while (this.isWord('ERROR') || this.isWord('NULL') || this.isWord('DEFAULT')) {
        if (this.acceptWord('DEFAULT')) this.signedLiteral();
        else this.pos += 1;
        this.expectWord('ON');
        if (!this.acceptWord('EMPTY')) this.expectWord('ERROR');
      }
    });
    this.expectPunct(')');
  }

  private derivedTableAlias(message: string, start: number): void {
    if (this.acceptWord('AS')) this.ident();
    else this.ident(message);
    const { value } = this.peek(-1)!;
    this.block.tables.push({ name: value, table: value, schema: undefined, aliased: true, kind: 'derived', start, end: this.pos });
  }

  /** 表の名前と PARTITION と別名を読み、block の表に加える */
  private tableUse(block: Block, partitionAfterAlias = false): void {
    const start = this.pos;
    this.tableName();
    const table = this.peek(-1)!.value;
    const schema = this.pos - start > 1 ? this.tokens[start]!.value : undefined;
    if (!partitionAfterAlias && this.acceptWord('PARTITION')) this.partitionNames();
    const aliasStart = this.pos;
    if (block === this.block) this.optionalTableAlias();
    const aliased = this.pos > aliasStart;
    if (partitionAfterAlias && this.acceptWord('PARTITION')) this.partitionNames();
    const cte = schema === undefined ? [...this.ctes].reverse().find((candidate) => candidate.name === table) : undefined;
    if (cte && this.owner) this.owner.uses.add(cte);
    else if (cte) cte.used = true;
    const use: TableUse = {
      name: aliased ? this.tokens[aliasStart + (this.tokens[aliasStart]!.upper === 'AS' ? 1 : 0)]!.value : table,
      table,
      schema,
      aliased,
      kind: cte ? 'cte' : 'base',
      start,
      end: this.pos,
    };
    block.tables.push(use);
    if (use.kind === 'base' && this.insideSubquery && !this.materialized) this.subqueryTables.push(use);
  }

  private singleTable(): void {
    this.tableUse(this.block);
    while (this.isWord('USE') || this.isWord('FORCE') || this.isWord('IGNORE')) this.indexHint();
    if (this.acceptWord('TABLESAMPLE')) {
      this.pos += 1;
      this.skipParentheses();
    }
  }

  private optionalTableAlias(): void {
    if (this.acceptWord('AS')) {
      this.ident();
      return;
    }
    if (this.isIdent()) this.pos += 1;
    else if (this.peek()?.kind === 'string') {
      this.fail('表の別名を文字列で書いています。別名はそのまま書くか、バッククォートで囲みます');
    }
  }

  private partitionNames(): void {
    this.expectPunct('(');
    this.commaSeparated(() => this.ident());
    this.expectPunct(')');
  }

  /** 10.9.4 Index Hints。括弧の中を空にできるのは USE INDEX だけ */
  private indexHint(): void {
    const use = this.isWord('USE');
    this.pos += 1;
    if (!this.acceptWord('INDEX')) this.expectWord('KEY');
    if (this.acceptWord('FOR') && !this.acceptWord('JOIN')) {
      if (!this.acceptWord('ORDER')) this.expectWord('GROUP');
      this.expectWord('BY');
    }
    this.expectPunct('(');
    if (!(use && this.isPunct(')'))) {
      this.commaSeparated(() => {
        if (!this.acceptWord('PRIMARY')) this.ident();
      });
    }
    this.expectPunct(')');
  }

  /** 括弧で囲んだ表（t）、結合（a JOIN b …）、表の並び（a, b）。派生テーブルは、そのままでは括弧で囲めない */
  private parenthesizedTables(leftmost: boolean): void {
    const open = this.pos;
    const commas: number[] = [];
    this.expectPunct('(');
    const derived = this.isPunct('(') || this.isWord('LATERAL') || this.isWord('JSON_TABLE') || this.isPunct('{');
    const nestedTables = derived && this.isPunct('(') && !this.startsParenthesizedQuery();
    let joins = 0;
    const count = this.commaSeparated(() => {
      if (this.pos > open + 1) commas.push(this.tokens[this.pos - 1]!.start);
      joins += this.tableReference();
    });
    if (count === 1 && joins === 0 && derived && !nestedTables) this.fail();
    this.expectPunct(')');
    this.joinGroups.push({
      open: this.spanOf(open),
      close: this.spanOf(this.pos - 1),
      redundant: leftmost || (count === 1 && joins === 0),
      commas,
    });
  }

  private skipParentheses(): void {
    this.expectPunct('(');
    for (let depth = 1; depth > 0; this.pos += 1) {
      if (!this.peek()) this.fail();
      if (this.isPunct('(')) depth += 1;
      else if (this.isPunct(')')) depth -= 1;
    }
  }

  // ---- 問い合わせの括弧 ----

  /** ここから始まる括弧の並びの、最初の「(」でない語が、問い合わせの始まりか */
  private startsParenthesizedQuery(): boolean {
    let offset = 0;
    while (this.isPunct('(', offset)) offset += 1;
    return offset > 0 && SUBQUERY_START.has(this.peek(offset)?.upper ?? '') && !(this.isWord('VALUES', offset) && this.isPunct('(', offset + 1));
  }

  /** query_expression_parens を読む。読めなければ null。同じ位置を何度も試すので、結果を覚える */
  private tryParenthesizedQuery(): QueryShape | null {
    if (!this.startsParenthesizedQuery()) return null;
    const start = this.pos;
    const known = this.parenthesizedQueries.get(start);
    if (known !== undefined) {
      if (!known) return null;
      this.pos = known.end;
      this.problems.push(...known.problems);
      this.joinGroups.push(...known.joinGroups);
      this.rewrites.push(...known.rewrites);
      return known.shape;
    }
    const problemCount = this.problems.length;
    const groupCount = this.joinGroups.length;
    const rewriteCount = this.rewrites.length;
    const result = this.attempt(() => {
      this.pos += 1;
      const inner = this.attempt(() => {
        const shape = this.isPunct('(') ? this.tryParenthesizedQuery() : null;
        return shape && this.isPunct(')') ? shape : this.fail();
      });
      const shape = inner ? inner.value : this.queryExpression();
      this.expectPunct(')');
      return shape;
    });
    this.parenthesizedQueries.set(
      start,
      result && {
        end: this.pos,
        shape: result.value,
        problems: this.problems.slice(problemCount),
        joinGroups: this.joinGroups.slice(groupCount),
        rewrites: this.rewrites.slice(rewriteCount),
      },
    );
    return result && result.value;
  }

  /** IN・ANY・ALL の右のサブクエリ。LIMIT は MySQL 8.4 がまだ対応していない（15.2.15.12 Restrictions on Subqueries） */
  private checkQuantifiedSubquery(shape: QueryShape, start: number, keyword: string): void {
    if (!shape.limited) return;
    this.problem(
      start,
      `${keyword} のサブクエリには LIMIT を書けません。MySQL 8.4 はエラーにします（ERROR 1235）。LIMIT の付いた SELECT を派生テーブルにすると書けます（例: ${keyword} (SELECT a FROM (SELECT … LIMIT 1) AS d)）`,
    );
  }

  // ---- 式（11.5 Expressions） ----

  private expressionOrDefault(): void {
    if (this.isWord('DEFAULT') && !this.isPunct('(', 1)) this.pos += 1;
    else this.groupedScalar();
  }

  private expression(): Columns {
    let result: Columns | null = null;
    const operands: Array<{ start: number; end: number }> = [];
    let binding = false;
    for (;;) {
      const start = this.pos;
      const operand = this.notExpression();
      const continues =
        this.acceptWord('AND') || this.acceptWord('OR') || this.acceptWord('XOR') || this.acceptPunct('&&') || (!this.modes.pipesAsConcat && this.acceptPunct('||'));
      if (!continues && !result) {
        this.hasLogical = false;
        return operand;
      }
      if (continues) this.pos -= 1;
      this.requireScalar(operand, start);
      operands.push({ start, end: this.pos });
      if (!continues) {
        // SQL パーサーは XOR と || を比較より強く結び付ける。前後の式を囲めば、MySQL と同じ順になる
        if (binding) operands.forEach((operandRange) => this.group(operandRange.start, operandRange.end));
        this.hasLogical = true;
        return ONE_COLUMN;
      }
      binding ||= this.isWord('XOR') || this.isPunct('||');
      this.pos += 1;
      result = ONE_COLUMN;
    }
  }

  private notExpression(): Columns {
    if (this.modes.highNot || !this.isWord('NOT')) return this.booleanPrimary();
    while (this.acceptWord('NOT'));
    const start = this.pos;
    this.requireScalar(this.booleanPrimary(), start);
    return ONE_COLUMN;
  }

  private booleanPrimary(): Columns {
    const start = this.pos;
    let left = this.predicate();
    // SQL パーサーは、述語や比較の結果を、括弧で囲まずに続けて比べる書き方（a = 1 IS TRUE）を読めない
    let compound = this.hasPredicate;
    const groupLeft = () => {
      if (compound) this.group(start);
      compound = true;
    };
    for (;;) {
      if (this.isWord('IS')) {
        this.requireScalar(left, start);
        groupLeft();
        this.pos += 1;
        this.acceptWord('NOT');
        left = ONE_COLUMN;
        if (this.acceptWord('NULL')) continue;
        // IS TRUE などは式の全体に付くので、後ろに比較を続けられない
        if (this.acceptWord('TRUE') || this.acceptWord('FALSE')) return ONE_COLUMN;
        if (this.acceptWord('UNKNOWN')) {
          // 14.4.2: UNKNOWN は NULL の真偽値
          this.rewriteText(this.pos - 1, this.pos, 'NULL');
          return ONE_COLUMN;
        }
        this.fail('IS の後ろに書けるのは NULL・TRUE・FALSE・UNKNOWN（と、その前の NOT）だけです。値を比べるなら = で書いてください');
      }
      const operator = this.peek();
      if (operator?.kind !== 'punct' || !COMPARISONS.has(operator.text)) return left;
      groupLeft();
      const operatorStart = this.pos;
      this.pos += 1;
      if (this.isWord('ALL') || ((this.isWord('ANY') || this.isWord('SOME')) && this.isPunct('(', 1))) {
        const quantifier = this.peek()!.upper;
        this.pos += 1;
        const subqueryStart = this.pos;
        const right = this.trySubquery() ?? this.fail();
        // 行の値を比べられるのは、IN と同じ意味の = ANY と <> ALL だけ
        if ((quantifier !== 'ALL' && operator.text === '=') || (quantifier === 'ALL' && (operator.text === '<>' || operator.text === '!='))) {
          this.requireSameColumns(left, right, start);
        } else {
          this.requireScalar(left, start);
          this.requireScalar(right, subqueryStart);
        }
        this.checkQuantifiedSubquery(right, subqueryStart, quantifier);
      } else {
        const rightStart = this.pos;
        const right = this.predicate();
        if (this.hasPredicate) this.group(rightStart);
        this.requireSameColumns(left, right, start);
        if (operator.text === '<=>') this.rewriteOperator(start, operatorStart, operatorStart + 1, '<=>');
      }
      left = ONE_COLUMN;
    }
  }

  private predicate(): Columns {
    const start = this.pos;
    const left = this.bitExpression();
    const end = this.pos;
    const not = this.isWord('NOT') && ['IN', 'BETWEEN', 'LIKE', 'REGEXP', 'RLIKE'].includes(this.peek(1)?.upper ?? '');
    if (not) this.pos += 1;
    if (this.acceptWord('IN')) {
      if (!this.isPunct('(')) this.fail('IN の後ろの値やサブクエリは、括弧で囲みます。例: a IN (1, 2)');
      const listStart = this.pos;
      const subquery = this.trySubquery();
      if (subquery) {
        this.requireSameColumns(left, subquery, start);
        this.checkQuantifiedSubquery(subquery, listStart, 'IN');
        this.hasPredicate = true;
        return ONE_COLUMN;
      }
      this.pos += 1;
      this.commaSeparated(() => {
        const itemStart = this.pos;
        this.requireSameColumns(left, this.expression(), start);
        if (this.hasLogical) this.group(itemStart);
      });
      this.expectPunct(')');
      this.hasPredicate = true;
      return ONE_COLUMN;
    }
    if (this.acceptWord('BETWEEN')) {
      this.scalarOf(() => this.bitExpression());
      this.expectWord('AND', 'BETWEEN の範囲は「BETWEEN 下限 AND 上限」と書きます');
      const upper = this.pos;
      this.scalarOf(() => this.predicate());
      if (this.hasPredicate) this.group(upper);
    } else if (this.acceptWord('LIKE')) {
      this.scalarOf(() => this.simpleExpression());
      if (this.acceptWord('ESCAPE')) this.scalarOf(() => this.simpleExpression());
    } else if (this.acceptWord('REGEXP') || this.acceptWord('RLIKE')) {
      const pattern = this.pos;
      this.scalarOf(() => this.bitExpression());
      if (this.hasArithmetic) this.group(pattern);
    } else if (this.isWord('MEMBER') && (this.isWord('OF', 1) || this.isPunct('(', 1))) {
      this.pos += 1;
      this.acceptWord('OF');
      this.expectPunct('(');
      this.scalarOf(() => this.simpleExpression());
      this.expectPunct(')');
      this.rewriteOperator(start, end, this.isWord('OF', end + 1 - this.pos) ? end + 2 : end + 1, 'MEMBER OF');
    } else if (this.acceptWord('SOUNDS', 'LIKE')) {
      this.scalarOf(() => this.bitExpression());
      this.rewriteOperator(start, end, end + 2, 'SOUNDS LIKE');
    } else {
      this.hasPredicate = false;
      return left;
    }
    this.hasPredicate = true;
    this.requireScalar(left, start, end);
    return ONE_COLUMN;
  }

  private scalarOf(read: () => Columns): void {
    const start = this.pos;
    this.requireScalar(read(), start);
  }

  private bitExpression(): Columns {
    const start = this.pos;
    const first = this.simpleExpression();
    const end = this.pos;
    let combined = false;
    for (;;) {
      const token = this.peek();
      const operator = token?.kind === 'punct' && BIT_OPERATORS.has(token.text) ? token.text : null;
      if (!operator && !this.isWord('DIV') && !this.isWord('MOD')) break;
      this.pos += 1;
      if (!combined) this.requireScalar(first, start, end);
      combined = true;
      if ((operator === '+' || operator === '-') && this.isWord('INTERVAL') && this.tryIntervalOperand()) continue;
      this.scalarOf(() => this.simpleExpression());
    }
    this.hasArithmetic = combined;
    return combined ? ONE_COLUMN : first;
  }

  /** `+ INTERVAL 式 単位`。INTERVAL(a, b) の関数なら読まずに戻る */
  private tryIntervalOperand(): boolean {
    if (this.attempt(() => this.intervalArgument())) return true;
    return this.isPunct('(', 1) ? false : this.fail();
  }

  private intervalUnit(units: ReadonlySet<string> = INTERVAL_UNITS): void {
    if (!this.acceptOneOf(units)) this.fail('INTERVAL の単位（DAY・HOUR・MONTH など）がありません');
  }

  private simpleExpression(): Columns {
    const start = this.pos;
    let columns = this.primary();
    for (;;) {
      if (!this.isWord('COLLATE') && !(this.modes.pipesAsConcat && this.isPunct('||'))) return columns;
      this.requireScalar(columns, start);
      columns = ONE_COLUMN;
      if (this.acceptWord('COLLATE')) {
        if (this.peek()?.kind === 'string') this.pos += 1;
        else this.ident();
      } else {
        this.pos += 1;
        this.scalarOf(() => this.primary());
      }
    }
  }

  /** 演算子の無い値。行の値（(a, b)・ROW(a, b)）とサブクエリのほかは、どれも 1 列 */
  private primary(): Columns {
    const token = this.peek();
    if (!token) return this.fail();
    switch (token.kind) {
      case 'number':
        // 11.1.2: 整数部は省ける（.5）
        if (token.text.startsWith('.')) this.rewriteText(this.pos, this.pos + 1, `0${token.text}`);
        this.pos += 1;
        return ONE_COLUMN;
      case 'hex':
      case 'bit':
        this.pos += 1;
        return ONE_COLUMN;
      case 'string': {
        const start = this.pos;
        // ANSI_QUOTES では "表"."列" と書ける
        if (token.doubleQuoted && this.isPunct('.', 1)) {
          this.columnReference();
          return ONE_COLUMN;
        }
        // 隣り合う文字列は 1 つの文字列になる（11.1.1 String Literals）
        while (this.peek()?.kind === 'string') this.pos += 1;
        if (this.pos - start > 1) this.joinStrings(start);
        return ONE_COLUMN;
      }
      case 'variable': {
        const start = this.pos;
        this.pos += 1;
        if (!token.text.startsWith('@@') && this.acceptPunct(':=')) {
          this.scalar();
          this.rewriteOperator(start, start + 1, start + 2, ':=');
        }
        return ONE_COLUMN;
      }
      case 'quoted':
        if (this.isPunct('(', 1)) {
          this.pos += 1;
          this.genericArguments();
        } else {
          this.columnReference();
        }
        return ONE_COLUMN;
      case 'punct':
        return this.punctuationPrimary(token.text);
      case 'word':
        return this.wordPrimary(token.upper);
    }
  }

  /** start から直前までの、隣り合う文字列（'a' "b"）を 1 つの文字列にする */
  private joinStrings(start: number): void {
    const strings = this.tokens.slice(start, this.pos);
    const quote = strings[0]!.text.slice(-1);
    const text = strings.map(({ text: written }, i) => {
      if (i === 0) return written.slice(0, -1);
      const own = written[0]!;
      const content = written.slice(1, -1);
      // 引用符の種類が違うときは、中身の引用符の重ね方も最初の文字列に合わせる
      return own === quote ? content : content.replaceAll(own + own, own).replace(/\\[^]|['"]/g, (part) => (part === quote ? quote + quote : part));
    });
    this.rewriteText(start, this.pos, text.join('') + quote);
  }

  private punctuationPrimary(text: string): Columns {
    if (this.parameter()) return ONE_COLUMN;
    if (text === '+' || text === '-' || text === '~' || text === '!') {
      this.pos += 1;
      const operand = this.pos;
      this.scalarOf(() => this.simpleExpression());
      // SQL パーサーは続けて書いた符号（--1。後ろに空白が無ければコメントではない）を読めない
      if (text === '-' && this.peek(operand - this.pos)?.text === '-') this.group(operand);
      return ONE_COLUMN;
    }
    if (text === '(') {
      const start = this.pos;
      const isFirstItem = start === this.firstItem;
      const subquery = this.trySubquery();
      if (!subquery) this.pos += 1;
      const columns = subquery ?? this.rowValue();
      if (isFirstItem) this.rewrites.push({ kind: 'opaque', start: this.tokens[start]!.start, end: this.tokens[this.pos - 1]!.end });
      return columns;
    }
    if (text === '{') {
      // ODBC の書き方（{d '2020-01-01'}、{fn …}）
      const open = this.pos;
      this.pos += 1;
      this.ident();
      const literal = ODBC_LITERALS.get(this.peek(-1)!.value.toLowerCase());
      // 11.1.3: {d '…'} は DATE '…' と同じ。ほかの語は意味を持たない（11.5 の {identifier expr}）
      this.rewriteText(open, this.pos, (literal && this.peek()?.kind === 'string' && literal) || ' ');
      this.scalar();
      this.expectPunct('}');
      this.rewriteText(this.pos - 1, this.pos, ' ');
      return ONE_COLUMN;
    }
    if (text === '*') this.fail('式の中に「*」は書けません。「*」を書けるのは、SELECT の列、COUNT(*)、表名.* だけです');
    return this.fail();
  }

  /** 開き括弧の後ろの、値の並びと閉じ括弧。1 つなら、括弧を外した値と同じ */
  private rowValue(): Columns {
    const parts: Columns[] = [];
    this.commaSeparated(() => parts.push(this.expression()));
    this.expectPunct(')');
    return parts.length === 1 ? parts[0]! : { n: parts.length, min: parts.length, parts };
  }

  private columnReference(): void {
    const start = this.pos;
    this.ident();
    if (this.acceptPunct('.')) {
      this.identAfterDot();
      if (this.isPunct('(')) {
        // データベース名を付けたストアドファンクション（db.f(…)）。引数に別名は書けない
        this.expressionArguments(0, Infinity);
        return;
      }
      if (this.acceptPunct('.')) this.identAfterDot();
      const { closed } = this.block;
      if (closed) {
        const last = this.peek(-1)!;
        const written = this.sql.slice(this.peek(start - this.pos)!.start, last.end);
        const place = closed === 'ordered' ? '括弧で囲んだ SELECT が ORDER BY か LIMIT を持つとき、その' : '集合演算の';
        this.problem(
          start,
          `${place}後ろの ORDER BY には表の名前を付けた列（${written}）を書けません。最初の SELECT の列の名前だけで書いてください（例: ORDER BY ${last.text}）。MySQL はエラーにします（ERROR ${closed === 'wrapped' ? 1054 : 1250}）`,
        );
      }
    }
    // 14.17.3: column->path。左は列、右はパスの文字列だけを書ける
    if (this.acceptPunct('->') || this.acceptPunct('->>')) this.stringLiteral();
  }

  /** 組み込みでない関数と、引数の数を構文では調べない関数の引数。1 つずつに別名を書ける（ロード可能関数の引数） */
  private genericArguments(): void {
    this.expectPunct('(');
    if (!this.isPunct(')')) {
      this.commaSeparated(() => {
        this.scalar();
        this.optionalSelectAlias();
      });
    }
    this.expectPunct(')');
  }

  private expressionArguments(min: number, max: number): void {
    this.expectPunct('(');
    let count = 0;
    while (count < max && !(count === 0 && min === 0 && this.isPunct(')'))) {
      this.scalar();
      count += 1;
      if (count === max || !this.acceptPunct(',')) break;
    }
    if (count < min) this.fail(this.isPunct(')') ? `引数が足りません（${argumentCountText(min, max)}）` : undefined);
    this.expectPunct(')', this.isPunct(',') ? `引数が多すぎます（${argumentCountText(min, max)}）` : undefined);
  }

  private wordPrimary(word: string): Columns {
    const call = this.isPunct('(', 1);
    const next = this.peek(1);
    if (word.startsWith('_') && next && (next.kind === 'string' || next.kind === 'hex' || next.kind === 'bit')) {
      // 文字セットの指定子（_utf8mb4'…'）
      this.pos += 2;
      while (this.peek()?.kind === 'string') this.pos += 1;
      return ONE_COLUMN;
    }
    if ((word === 'DATE' || word === 'TIME' || word === 'TIMESTAMP') && next?.kind === 'string') {
      this.pos += 2;
      return ONE_COLUMN;
    }
    switch (word) {
      case 'NULL':
      case 'TRUE':
      case 'FALSE':
        this.pos += 1;
        return ONE_COLUMN;
      case 'NOT':
        if (!this.modes.highNot) this.fail();
        this.pos += 1;
        this.scalarOf(() => this.simpleExpression());
        return ONE_COLUMN;
      case 'BINARY': {
        const start = this.pos;
        this.pos += 1;
        this.scalarOf(() => this.simpleExpression());
        this.rewriteOperator(start, start, start + 1, 'BINARY');
        return ONE_COLUMN;
      }
      case 'EXISTS':
        this.pos += 1;
        if (!this.trySubquery()) this.fail('EXISTS の括弧の中にはサブクエリを書きます。例: EXISTS (SELECT 1 FROM …)');
        return ONE_COLUMN;
      case 'CASE':
        this.caseExpression();
        return ONE_COLUMN;
      case 'INTERVAL':
        this.intervalPrimary();
        return ONE_COLUMN;
      case 'SELECT':
        this.fail('サブクエリは括弧で囲みます。例: (SELECT …)');
    }
    if (OPTIONAL_PAREN_FUNCTIONS.has(word)) {
      this.pos += 1;
      if (this.acceptPunct('(')) this.expectPunct(')');
      else this.rewriteText(this.pos - 1, this.pos, `${word}()`);
      return ONE_COLUMN;
    }
    const parenthesesOptional = PRECISION_FUNCTIONS.get(word);
    if (parenthesesOptional !== undefined && (call || parenthesesOptional)) {
      this.pos += 1;
      if (this.acceptPunct('(')) {
        this.integer();
        this.expectPunct(')');
      } else {
        this.rewriteText(this.pos - 1, this.pos, `${word}()`);
      }
      return ONE_COLUMN;
    }
    if (word === 'ROW' && call) {
      this.pos += 2;
      const row = this.rowValue();
      return row.parts ? row : this.fail('ROW には、値を 2 つ以上書きます', this.pos - 1);
    }
    if (call) {
      this.pos += 1;
      this.functionCall(word);
      return ONE_COLUMN;
    }
    if (word === 'MATCH') {
      this.pos += 1;
      this.matchArguments();
      return ONE_COLUMN;
    }
    this.columnReference();
    return ONE_COLUMN;
  }

  private caseExpression(): void {
    this.expectWord('CASE');
    // SQL パーサーが括弧の無い論理演算を読めるのは、CASE WHEN の後ろの条件だけ
    const searched = this.isWord('WHEN');
    if (!searched) {
      const operand = this.pos;
      this.scalar();
      // SQL パーサーは、CASE の直後の括弧（CASE (a + 1) WHEN …）も読めないので、括弧で囲まずに仮の関数の引数にする
      this.rewrites.push({ kind: 'opaque', start: this.tokens[operand]!.start, end: this.tokens[this.pos - 1]!.end });
    }
    do {
      this.expectWord('WHEN');
      if (searched) this.scalar();
      else this.groupedScalar();
      this.expectWord('THEN');
      this.groupedScalar();
    } while (this.isWord('WHEN'));
    if (this.acceptWord('ELSE')) this.groupedScalar();
    this.expectWord('END');
  }

  /** `INTERVAL 式 単位 + 式` か、関数の `INTERVAL(a, b, …)` */
  private intervalPrimary(): void {
    if (this.isPunct('(', 1)) {
      const called = this.attempt(() => {
        this.pos += 1;
        this.expressionArguments(2, Infinity);
      });
      if (called) return;
    }
    this.intervalArgument();
    this.expectPunct('+', 'INTERVAL は、日付に足すか引く形（NOW() + INTERVAL 1 DAY）か、DATE_ADD などの引数に書きます');
    this.simpleExpression();
  }

  private intervalArgument(): void {
    this.expectWord('INTERVAL');
    this.expression();
    this.intervalUnit();
  }

  private matchArguments(): void {
    const start = this.pos;
    const parenthesized = this.acceptPunct('(');
    this.commaSeparated(() => {
      this.ident();
      for (let i = 0; i < 2 && this.acceptPunct('.'); i += 1) this.identAfterDot();
    });
    if (parenthesized) this.expectPunct(')');
    else this.rewrites.push({ kind: 'group', start: this.tokens[start]!.start, end: this.tokens[this.pos - 1]!.end });
    this.expectWord('AGAINST');
    this.expectPunct('(');
    this.bitExpression();
    if (this.acceptWord('IN', 'BOOLEAN')) {
      this.expectWord('MODE');
    } else {
      if (this.acceptWord('IN')) {
        this.expectWord('NATURAL');
        this.expectWord('LANGUAGE');
        this.expectWord('MODE');
      }
      if (this.acceptWord('WITH')) {
        this.expectWord('QUERY');
        this.expectWord('EXPANSION');
      }
    }
    this.expectPunct(')');
  }

  private functionCall(name: string): void {
    const start = this.pos - 1;
    const distinctAllowed = SINGLE_ARGUMENT_AGGREGATES.get(name);
    if (distinctAllowed !== undefined) {
      const distinct = this.isWord('DISTINCT', 1) || this.isWord('DISTINCTROW', 1);
      this.aggregate(name, distinct && !['MIN', 'MAX', 'ST_COLLECT'].includes(name) ? `${name}(DISTINCT …)` : null, () => {
        if (distinct) {
          if (!distinctAllowed) this.fail(`${name} の中には DISTINCT を書けません`);
          this.pos += 1;
        }
        this.acceptWord('ALL');
        this.scalar();
      });
      return;
    }
    if (PLAIN_WINDOW_FUNCTIONS.has(name)) {
      this.expectPunct('(');
      this.expectPunct(')', `${name} の括弧の中には何も書けません`);
      this.over(name, start);
      return;
    }
    const arity = FIXED_ARITY_FUNCTIONS.get(name);
    if (arity) {
      this.expressionArguments(arity[0], arity[1]);
      return;
    }
    switch (name) {
      case 'COUNT':
        this.count();
        return;
      case 'GROUP_CONCAT':
        this.groupConcat();
        return;
      case 'JSON_OBJECTAGG':
        this.aggregate(name, null, () => {
          this.acceptWord('ALL');
          this.scalar();
          this.expectPunct(',');
          this.acceptWord('ALL');
          this.scalar();
        });
        return;
      case 'NTILE':
        this.expectPunct('(');
        this.stableInteger();
        this.expectPunct(')');
        this.over(name, start);
        return;
      case 'LAG':
      case 'LEAD':
        this.expectPunct('(');
        this.scalar();
        if (this.acceptPunct(',')) {
          this.stableInteger();
          if (this.acceptPunct(',')) this.scalar();
        }
        this.expectPunct(')');
        this.nullTreatment();
        this.over(name, start);
        return;
      case 'FIRST_VALUE':
      case 'LAST_VALUE':
        this.expectPunct('(');
        this.scalar();
        this.expectPunct(')');
        this.nullTreatment();
        this.over(name, start);
        return;
      case 'NTH_VALUE':
        this.expectPunct('(');
        this.scalar();
        this.expectPunct(',');
        this.simpleExpression();
        this.expectPunct(')');
        if (this.acceptWord('FROM')) {
          if (this.acceptWord('FIRST')) {
            // FROM FIRST は書かないときと同じ（14.20.1）
            this.rewriteText(this.pos - 2, this.pos, ' ');
          } else {
            this.expectWord('LAST');
            this.unsupported('FROM LAST', this.pos - 2);
          }
        }
        this.nullTreatment();
        this.over(name, start);
        return;
      case 'CAST':
        this.cast(start);
        return;
      case 'CONVERT': {
        this.expectPunct('(');
        this.groupedScalar();
        const argumentEnd = this.pos;
        const rewriteCount = this.rewrites.length;
        const using = this.acceptWord('USING');
        if (using) {
          this.charsetName();
        } else {
          this.expectPunct(',');
          this.castType();
        }
        this.expectPunct(')');
        // SQL パーサーは、CONVERT の 1 つ目の引数に括弧の無い計算や比較を書くと読めないことがある
        if (!using) this.rewriteCall(name, start, argumentEnd, rewriteCount);
        return;
      }
      case 'CHAR': {
        this.expectPunct('(');
        this.commaSeparated(() => this.groupedScalar());
        const argumentEnd = this.pos;
        const rewriteCount = this.rewrites.length;
        const using = this.acceptWord('USING');
        if (using) this.charsetName();
        this.expectPunct(')');
        if (using) this.rewriteCall(name, start, argumentEnd, rewriteCount);
        return;
      }
      case 'JSON_VALUE':
        this.jsonValue(start);
        return;
      case 'DEFAULT':
      case 'VALUES':
        this.expectPunct('(');
        this.ident();
        for (let i = 0; i < 2 && this.acceptPunct('.'); i += 1) this.identAfterDot();
        this.expectPunct(')');
        return;
      case 'MATCH':
        this.matchArguments();
        return;
      case 'TRIM':
        this.trim();
        return;
      case 'SUBSTRING':
      case 'SUBSTR':
      case 'MID':
        this.expectPunct('(');
        this.scalar();
        if (this.acceptWord('FROM')) {
          // 14.8: SUBSTRING(文字列 FROM 位置 FOR 長さ) は SUBSTRING(文字列, 位置, 長さ) と同じ
          this.rewriteText(this.pos - 1, this.pos, ',');
          this.scalar();
          if (this.acceptWord('FOR')) {
            this.rewriteText(this.pos - 1, this.pos, ',');
            this.scalar();
          }
        } else {
          this.expectPunct(',', `${name} には、文字列と位置が要ります`);
          this.scalar();
          if (this.acceptPunct(',')) this.scalar();
        }
        this.expectPunct(')');
        return;
      case 'POSITION':
        this.expectPunct('(');
        this.bitExpression();
        this.expectWord('IN');
        this.scalar();
        this.expectPunct(')');
        return;
      case 'EXTRACT': {
        this.expectPunct('(');
        const isMicrosecond = this.isWord('MICROSECOND');
        this.intervalUnit();
        this.expectWord('FROM');
        const argument = this.pos;
        this.groupedScalar();
        this.expectPunct(')');
        // SQL パーサーは MICROSECOND だけを読めない
        if (isMicrosecond) {
          this.rewrites.push({
            kind: 'call',
            start: this.tokens[start]!.start,
            end: this.tokens[this.pos - 1]!.end,
            name,
            argument: { start: this.tokens[argument]!.start, end: this.tokens[this.pos - 2]!.end },
            head: 'MICROSECOND FROM ',
            tail: '',
          });
        }
        return;
      }
      case 'GET_FORMAT':
        this.expectPunct('(');
        if (!this.acceptOneOf(new Set(['DATE', 'TIME', 'DATETIME', 'TIMESTAMP']))) this.fail();
        this.expectPunct(',');
        this.scalar();
        this.expectPunct(')');
        return;
      case 'ADDDATE':
      case 'SUBDATE':
      case 'DATE_ADD':
      case 'DATE_SUB':
        this.dateArithmetic(name);
        return;
      case 'TIMESTAMPADD':
      case 'TIMESTAMPDIFF':
        this.expectPunct('(');
        this.intervalUnit(TIMESTAMP_UNITS);
        this.expectPunct(',');
        this.scalar();
        this.expectPunct(',');
        this.scalar();
        this.expectPunct(')');
        return;
      case 'WEIGHT_STRING':
        this.weightString(start);
        return;
      case 'CURDATE':
        this.expectPunct('(');
        this.expectPunct(')');
        return;
    }
    if (name === 'PASSWORD') this.fail('PASSWORD() は MySQL 8.0 で無くなりました', this.pos - 1);
    if (MYSQL_RESERVED_WORDS.has(name) || name === 'ANY' || name === 'SOME') {
      this.fail(`「${this.peek(-1)!.text}」は予約語で、関数の名前にできません。式の途中に不要な語が残っていないか確かめてください`, this.pos - 1);
    }
    this.genericArguments();
  }

  /**
   * 集約関数。read は括弧の中を読む。OVER を付ければウィンドウ関数になる。
   * unsupportedOver は OVER を付けられない書き方なら、その書き方（MySQL 8.4 がまだ対応していない）
   */
  private aggregate(name: string, unsupportedOver: string | null, read: () => void): void {
    const start = this.pos - 1;
    const { aggregates } = this.block;
    const nested: { start: number; end: number }[] = [];
    this.expectPunct('(');
    aggregates.push(nested);
    read();
    aggregates.pop();
    this.expectPunct(')');
    if (!this.isWord('OVER')) {
      this.checkAggregate(name, start, nested);
      return;
    }
    this.optionalOver();
    if (unsupportedOver) this.problem(start, `${unsupportedOver} には OVER を付けられません。MySQL 8.4 はエラーにします（ERROR 1235）`);
    this.checkWindowFunction(name, start);
  }

  private count(): void {
    const distinct = this.isWord('DISTINCT', 1) || this.isWord('DISTINCTROW', 1);
    this.aggregate('COUNT', distinct ? 'COUNT(DISTINCT …)' : null, () => {
      if (this.acceptDistinct()) {
        this.commaSeparated(() => this.scalar());
        return;
      }
      this.acceptWord('ALL');
      if (this.acceptPunct('*')) return;
      this.scalar();
      if (this.isPunct(',')) this.fail('COUNT に 2 つ以上の列を書けるのは、COUNT(DISTINCT a, b) の形だけです');
    });
  }

  private groupConcat(): void {
    this.aggregate('GROUP_CONCAT', 'GROUP_CONCAT', () => {
      this.acceptDistinct();
      this.commaSeparated(() => this.scalar());
      if (this.acceptWord('ORDER')) {
        this.expectWord('BY');
        this.orderList();
      }
      if (this.acceptWord('SEPARATOR')) {
        const kind = this.peek()?.kind;
        if (kind !== 'string' && kind !== 'hex' && kind !== 'bit') this.fail('SEPARATOR の後ろには文字列だけを書けます');
        this.pos += 1;
      } else if (this.peek()?.kind === 'string') {
        this.fail("区切りの文字列は SEPARATOR の後ろに書きます。例: GROUP_CONCAT(a SEPARATOR ',')");
      }
    });
  }

  private dateArithmetic(name: string): void {
    this.expectPunct('(');
    this.scalar();
    this.expectPunct(',');
    // INTERVAL(a, b) の関数と見分けるために、単位まで読めるかを試す
    if (this.isWord('INTERVAL')) {
      if (!this.attempt(() => this.intervalArgument())) {
        if (name !== 'ADDDATE' && name !== 'SUBDATE') this.fail();
        this.scalar();
      }
    } else if (name === 'ADDDATE' || name === 'SUBDATE') {
      this.scalar();
    } else {
      this.fail(`${name} の 2 つ目の引数は INTERVAL で書きます。例: ${name}(d, INTERVAL 1 DAY)`);
    }
    this.expectPunct(')');
  }

  private trim(): void {
    this.expectPunct('(');
    if (this.acceptWord('LEADING') || this.acceptWord('TRAILING') || this.acceptWord('BOTH')) {
      if (!this.isWord('FROM')) this.scalar();
      this.expectWord('FROM');
      this.scalar();
    } else {
      this.scalar();
      if (this.acceptWord('FROM')) this.scalar();
    }
    this.expectPunct(')');
  }

  private weightString(start: number): void {
    this.expectPunct('(');
    this.groupedScalar();
    const argumentEnd = this.pos;
    const rewriteCount = this.rewrites.length;
    if (this.acceptWord('AS')) {
      if (!this.acceptWord('CHAR') && !this.acceptWord('CHARACTER')) this.expectWord('BINARY');
      this.expectPunct('(');
      if (!this.integer()) this.fail();
      this.expectPunct(')');
      this.expectPunct(')');
      this.rewriteCall('WEIGHT_STRING', start, argumentEnd, rewriteCount);
      return;
    }
    while (this.acceptPunct(',')) if (!this.integer()) this.fail();
    this.expectPunct(')');
  }

  /**
   * 14.17.3: JSON_VALUE(json_doc, path [RETURNING type] [on_empty] [on_error])。
   * パスに書けるのは文字列だけで、ON EMPTY は ON ERROR より前に書く（MySQL 8.4 で確かめた）
   */
  private jsonValue(start: number): void {
    this.expectPunct('(');
    this.groupedScalar();
    this.expectPunct(',', 'JSON_VALUE には、JSON とパスが要ります');
    this.stringLiteral("JSON_VALUE の 2 つ目の引数はパスの文字列です。例: JSON_VALUE(c, '$.a')");
    const argumentEnd = this.pos;
    const rewriteCount = this.rewrites.length;
    if (this.acceptWord('RETURNING')) this.castType(false);
    for (const when of ['EMPTY', 'ERROR']) {
      const responses = ['ERROR', 'NULL', 'DEFAULT'];
      this.attempt(() => {
        const response = this.peek()?.upper ?? '';
        if (!this.acceptOneOf(new Set(responses))) this.fail();
        if (response === 'DEFAULT') this.signedLiteral();
        this.expectWord('ON');
        this.expectWord(when);
      });
    }
    this.expectPunct(')');
    if (this.pos - 1 > argumentEnd) this.rewriteCall('JSON_VALUE', start, argumentEnd, rewriteCount);
  }

  private charsetName(): void {
    const token = this.peek();
    if (token?.kind === 'string') {
      // SQL パーサーは引用符で囲んだ文字セット名（USING 'utf8mb4'）を読めない
      this.rewriteText(this.pos, this.pos + 1, token.text.slice(1, -1));
      this.pos += 1;
    } else if (!this.acceptWord('BINARY')) this.ident();
  }

  private cast(start: number): void {
    this.expectPunct('(');
    this.groupedScalar();
    const argumentEnd = this.pos;
    const rewriteCount = this.rewrites.length;
    if (this.acceptWord('AT')) {
      if (!this.acceptWord('LOCAL')) {
        this.expectWord('TIME');
        this.expectWord('ZONE');
        this.acceptWord('INTERVAL');
        this.stringLiteral();
      }
    }
    this.expectWord('AS', '型は「AS 型」と書きます。例: CAST(a AS SIGNED)');
    this.castType();
    this.expectPunct(')');
    if (!READABLE_CAST_TYPE_RE.test(this.tailText(argumentEnd, this.pos - 1))) this.rewriteCall('CAST', start, argumentEnd, rewriteCount);
  }

  /** 14.10 Cast Functions and Operators に並ぶ型だけを書ける */
  private castType(arrayAllowed = true): void {
    const type = this.peek()?.upper ?? '';
    const length = (parts: number) => {
      if (!this.acceptPunct('(')) return;
      if (!this.integer()) this.fail();
      if (parts > 1 && this.acceptPunct(',') && !this.integer()) this.fail();
      this.expectPunct(')');
    };
    this.pos += 1;
    switch (type) {
      case 'BINARY':
        length(1);
        break;
      case 'CHAR':
      case 'CHARACTER':
        if (type === 'CHARACTER') this.rewriteText(this.pos - 1, this.pos, 'CHAR');
        length(1);
        this.castCharset();
        break;
      case 'NCHAR':
        length(1);
        break;
      case 'NATIONAL':
        if (!this.acceptWord('CHAR')) this.expectWord('CHARACTER');
        length(1);
        break;
      case 'SIGNED':
      case 'UNSIGNED':
        if (this.acceptWord('INTEGER') || this.acceptWord('INT')) this.rewriteText(this.pos - 1, this.pos, ' ');
        break;
      case 'DATE':
      case 'YEAR':
      case 'JSON':
      case 'REAL':
        break;
      case 'DOUBLE':
        if (this.acceptWord('PRECISION')) this.rewriteText(this.pos - 1, this.pos, ' ');
        break;
      case 'TIME':
      case 'DATETIME':
      case 'FLOAT':
        length(1);
        break;
      case 'DECIMAL':
      case 'DEC':
        if (type === 'DEC') this.rewriteText(this.pos - 1, this.pos, 'DECIMAL');
        length(2);
        break;
      default:
        if (!GEOMETRY_CAST_TYPES.has(type)) {
          this.fail('CAST と CONVERT に書ける型は SIGNED・UNSIGNED・CHAR・BINARY・DATE・DATETIME・TIME・YEAR・DECIMAL・FLOAT・DOUBLE・REAL・JSON などです', this.pos - 1);
        }
    }
    if (arrayAllowed) this.acceptWord('ARRAY');
  }

  private castCharset(): void {
    this.acceptWord('BINARY');
    if (this.acceptWord('CHARSET')) this.charsetName();
    else if (this.acceptWord('CHARACTER') || this.acceptWord('CHAR')) {
      this.expectWord('SET');
      this.charsetName();
    } else if (!this.acceptWord('ASCII') && !this.acceptWord('UNICODE')) this.acceptWord('BYTE');
    this.acceptWord('BINARY');
  }

  // ---- ウィンドウ（14.20 Window Functions） ----

  private stableInteger(): void {
    if (this.integer() || this.parameter()) return;
    if (this.peek()?.kind === 'variable' && !this.peek()!.text.startsWith('@@')) {
      this.pos += 1;
      return;
    }
    this.ident();
  }

  private nullTreatment(): void {
    const start = this.pos;
    const ignore = this.isWord('IGNORE');
    if (!this.acceptWord('RESPECT') && !this.acceptWord('IGNORE')) return;
    this.expectWord('NULLS');
    if (ignore) this.unsupported('IGNORE NULLS', start);
    // RESPECT NULLS は書かないときと同じ（14.20.1）
    else this.rewriteText(start, this.pos, ' ');
  }

  /** 構文にはあるが、MySQL 8.4 がまだ実行できない書き方（14.20.6 Window Function Restrictions など） */
  private unsupported(label: string, start: number): void {
    this.problem(start, `${label} は MySQL 8.4 ではまだ使えません。MySQL 8.4 はエラーにします（ERROR 1235）`);
  }

  private over(name: string, start: number): void {
    if (!this.isWord('OVER')) this.fail(`${name} はウィンドウ関数なので、後ろに OVER (…) が要ります`);
    this.optionalOver();
    this.checkWindowFunction(name, start);
  }

  private optionalOver(): void {
    if (!this.acceptWord('OVER')) return;
    if (this.isPunct('(')) this.windowSpec();
    else this.windowName();
  }

  private windowName(inherited = false): void {
    this.ident();
    this.block.windowUses.push({ name: this.peek(-1)!.value, start: this.pos - 1, end: this.pos, inherited });
  }

  private windowSpec(): WindowSpec {
    // PARTITION BY 1 の 1 は、SELECT の列の番号とも定数とも読めるので、MySQL は受け付けない
    const rejectOrdinal = (start: number) => {
      if (this.ordinal(start) === undefined) return;
      this.problem(start, 'OVER と WINDOW の ORDER BY と PARTITION BY には、列の番号を書けません。MySQL はエラーにします（ERROR 3592）');
    };
    this.expectPunct('(');
    const inherits = this.isIdent() ? this.peek()!.value : null;
    if (inherits !== null) this.windowName(true);
    const bodyStart = this.pos;
    if (this.acceptWord('PARTITION')) {
      this.expectWord('BY');
      this.commaSeparated(() => {
        const start = this.pos;
        this.scalar();
        rejectOrdinal(start);
      });
    }
    if (this.acceptWord('ORDER')) {
      this.expectWord('BY');
      this.orderList(rejectOrdinal);
    }
    const frameStart = this.pos;
    const groups = this.isWord('GROUPS');
    if (this.acceptWord('ROWS') || this.acceptWord('RANGE') || this.acceptWord('GROUPS')) {
      if (groups) this.unsupported('ウィンドウ枠の GROUPS', frameStart);
      if (this.acceptWord('BETWEEN')) {
        this.frameBound(true);
        this.expectWord('AND');
        this.frameBound(true);
      } else {
        this.frameBound(false);
      }
      const excludeStart = this.pos;
      if (this.acceptWord('EXCLUDE')) {
        if (this.acceptWord('CURRENT')) this.expectWord('ROW');
        else if (this.acceptWord('NO')) this.expectWord('OTHERS');
        else if (!this.acceptWord('GROUP')) this.expectWord('TIES');
        this.unsupported('ウィンドウ枠の EXCLUDE', excludeStart);
      }
    }
    this.expectPunct(')');
    return { inherits, start: bodyStart, end: this.pos - 1 };
  }

  /** ウィンドウ枠の端。BETWEEN の無い形では FOLLOWING を書けない（14.20.3 Window Function Frame Specification） */
  private frameBound(between: boolean): void {
    if (this.acceptWord('CURRENT')) {
      this.expectWord('ROW');
      return;
    }
    if (this.acceptWord('INTERVAL')) {
      this.scalar();
      this.intervalUnit();
    } else if (!this.acceptWord('UNBOUNDED') && !this.parameter()) {
      if (this.peek()?.kind !== 'number') this.fail('ウィンドウ枠の行の数には、0 以上の数を書きます');
      this.pos += 1;
    }
    if (this.acceptWord('PRECEDING')) return;
    if (this.isWord('FOLLOWING') && !between) this.fail('FOLLOWING は BETWEEN … AND … の形でだけ書けます。例: ROWS BETWEEN CURRENT ROW AND 1 FOLLOWING');
    this.expectWord('FOLLOWING');
  }

  // ---- UPDATE と DELETE ----

  private update(): void {
    this.expectWord('UPDATE');
    if (this.isWord('IGNORE') && this.isWord('LOW_PRIORITY', 1)) {
      this.pos += 1;
      this.fail('LOW_PRIORITY は IGNORE の前に書きます（UPDATE LOW_PRIORITY IGNORE …）');
    }
    this.acceptWord('LOW_PRIORITY');
    this.acceptWord('IGNORE');
    const { block } = this;
    block.clause = 'from';
    this.tableReferences();
    this.checkTableNames(block.tables);
    const { tables } = block;
    const targets = new Set<TableUse>(tables.length === 1 ? tables : []);
    if (tables.length === 1) this.checkUpdatable(tables[0]!, tables[0]!.start, tables[0]!.end);
    block.clause = 'set';
    this.expectWord('SET');
    this.commaSeparated(() => {
      const start = this.pos;
      this.ident('SET の「=」の左には、更新する列の名前を書きます');
      for (let i = 0; i < 2 && this.acceptPunct('.'); i += 1) this.identAfterDot();
      if (this.pos - start > 1) {
        const target = this.setTarget(tables, start);
        if (target) targets.add(target);
      }
      if (!this.acceptPunct('=')) {
        this.expectPunct(':=');
        this.rewriteText(this.pos - 1, this.pos, '=');
      }
      this.expressionOrDefault();
    });
    this.dmlTail();
    this.checkTargetNotRead([...targets]);
  }

  /** SET の「表.列」の表。FROM に無ければ誤り */
  private setTarget(tables: readonly TableUse[], start: number): TableUse | undefined {
    const name = this.peek(-3)!.value;
    const same = tables.filter((table) => table.name.toLowerCase() === name.toLowerCase());
    if (same.length === 0) {
      const hidden = tables.find((table) => table.aliased && table.table.toLowerCase() === name.toLowerCase());
      const hint = hidden ? `。「${hidden.table}」には別名「${hidden.name}」を付けているので、別名で書いてください` : '';
      this.problem(start, `UPDATE の表に「${name}」がありません${hint}。MySQL はエラーにします（ERROR 1054）`, this.pos - 2);
      return undefined;
    }
    if (same.length > 1 || same[0]!.name !== name) return undefined;
    this.checkUpdatable(same[0]!, start, this.pos);
    return same[0]!;
  }

  private checkUpdatable(table: TableUse, start: number, end: number): void {
    if (table.kind === 'base') return;
    const what = table.kind === 'cte' ? 'WITH の名前' : '派生テーブル';
    this.problem(start, `「${table.name}」は${what}なので、更新も削除もできません。MySQL はエラーにします（ERROR 1288）`, end);
  }

  /**
   * 更新・削除する表を、同じ文のサブクエリで読んでいないか（15.2.15.12 Restrictions on Subqueries）。
   * 派生テーブルと WITH は中身を先に作るので、その中では読める
   */
  private checkTargetNotRead(targets: readonly TableUse[]): void {
    for (const target of targets) {
      const read = this.subqueryTables.find((use) => target.kind === 'base' && use.table === target.table && use.schema === target.schema);
      if (!read) continue;
      this.problem(
        read.start,
        `更新・削除する表「${target.table}」を、同じ文のサブクエリで読んでいます。MySQL はエラーにします（ERROR 1093）。派生テーブルにすると書けます（例: (SELECT … FROM (SELECT * FROM ${target.table}) AS d)）`,
        read.end,
      );
      return;
    }
  }

  private delete(): void {
    this.expectWord('DELETE');
    while (this.acceptWord('LOW_PRIORITY') || this.acceptWord('QUICK') || this.acceptWord('IGNORE'));
    const { block } = this;
    block.clause = 'from';
    const names: DeleteName[] = [];
    const name = () => {
      const start = this.pos;
      this.tableNameWithWildcard();
      const end = this.pos;
      const last = this.isPunct('*', -1) ? end - 3 : end - 1;
      names.push({ name: this.tokens[last]!.value, schema: last > start ? this.tokens[start]!.value : undefined, start, end });
    };
    if (this.acceptWord('FROM')) {
      const using = this.attempt(() => {
        this.commaSeparated(name);
        this.expectWord('USING');
      });
      if (!using) {
        this.tableUse(block, true);
        const target = block.tables[0]!;
        this.checkUpdatable(target, target.start, target.end);
        this.dmlTail();
        this.checkTargetNotRead([target]);
        return;
      }
    } else {
      this.commaSeparated(name);
      this.expectWord('FROM');
    }
    this.tableReferences();
    this.checkTableNames(block.tables);
    const targets = this.deleteTargets(names, block.tables);
    block.clause = 'where';
    if (this.acceptWord('WHERE')) this.scalar();
    this.checkTargetNotRead(targets);
  }

  /** 削除する表として書いた名前の、FROM の表。無い名前と 2 回書いた名前は誤り */
  private deleteTargets(names: readonly DeleteName[], tables: readonly TableUse[]): TableUse[] {
    const targets: TableUse[] = [];
    for (const { name, schema, start, end } of names) {
      const candidates = tables.filter((table) => table.name.toLowerCase() === name.toLowerCase());
      if (candidates.length === 0) {
        const hidden = tables.find((table) => table.aliased && table.table.toLowerCase() === name.toLowerCase());
        const hint = hidden ? `。「${hidden.table}」には別名「${hidden.name}」を付けているので、別名で書いてください` : '';
        this.problem(start, `削除する表「${name}」が FROM の表にありません${hint}。MySQL はエラーにします（ERROR 1109）`, end);
        continue;
      }
      // データベース名を書いた名前がどの表を指すかは、使うデータベースによって変わることがある
      const target = candidates.length === 1 && candidates[0]!.name === name && (schema === undefined || schema === candidates[0]!.schema) ? candidates[0]! : null;
      if (!target) continue;
      if (targets.includes(target)) {
        this.problem(start, `削除する表「${name}」を 2 回書いています。MySQL はエラーにします（ERROR 1066）`, end);
        continue;
      }
      this.checkUpdatable(target, start, end);
      targets.push(target);
    }
    return targets;
  }

  private dmlTail(): void {
    this.block.clause = 'where';
    if (this.acceptWord('WHERE')) this.scalar();
    this.block.clause = 'dml-order';
    if (this.acceptWord('ORDER')) {
      this.expectWord('BY');
      this.orderList((start) => {
        const ordinal = this.ordinal(start);
        if (ordinal === undefined) return;
        this.problem(start, `UPDATE と DELETE の ORDER BY には、列の番号（${ordinal}）を書けません。MySQL はエラーにします（ERROR 1054）`);
      });
    }
    if (this.acceptWord('LIMIT')) {
      this.limitOperand();
      if (this.isPunct(',') || this.isWord('OFFSET')) this.fail('UPDATE と DELETE の LIMIT には行の数だけを書きます。読み飛ばす行の数は書けません');
    }
  }
}

interface DeleteName {
  name: string;
  schema: string | undefined;
  start: number;
  end: number;
}

function argumentCountText(min: number, max: number): string {
  if (min === max) return min === 0 ? '引数は書けません' : `引数は ${min} 個`;
  return max === Infinity ? `引数は ${min} 個以上` : `引数は ${min} 個から ${max} 個`;
}
