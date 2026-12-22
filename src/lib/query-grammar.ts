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
 * - valid: MySQL の構文に合う
 * - invalid: どの sql_mode でも構文に合わない
 * - unknown: 調べられない（字句に分けられない、SELECT・UPDATE・DELETE などで始まらない、文が複数ある）
 */
export type QueryGrammarResult = { status: 'valid' } | { status: 'unknown' } | { status: 'invalid'; error: QueryGrammarError };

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

  const failure = check(tokens, { pipesAsConcat: false, highNot: false });
  if (!failure) return { status: 'valid' };
  if (failure === 'too-deep') return { status: 'unknown' };
  if (tokens.some((token) => token.kind === 'string' && /\\['"]/.test(token.text))) return { status: 'unknown' };
  const hasPipes = tokens.some((token) => token.text === '||');
  const hasNot = tokens.some((token) => token.upper === 'NOT');
  const otherModes: Modes[] = [
    ...(hasPipes ? [{ pipesAsConcat: true, highNot: false }] : []),
    ...(hasNot ? [{ pipesAsConcat: false, highNot: true }] : []),
    ...(hasPipes && hasNot ? [{ pipesAsConcat: true, highNot: true }] : []),
  ];
  if (otherModes.some((modes) => check(tokens, modes) === null)) return { status: 'valid' };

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

/** 構文に合えば null。括弧を何千も重ねた SQL は、調べる途中でスタックが足りなくなるので too-deep */
function check(tokens: readonly DdlToken[], modes: Modes): Failure | 'too-deep' | null {
  const checker = new Checker(tokens, modes);
  try {
    checker.statement();
    return null;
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

const COMPARISONS = new Set(['=', '<=>', '<', '>', '<=', '>=', '<>', '!=']);
/** bit_expr の 2 項の演算子 */
const BIT_OPERATORS = new Set(['|', '&', '<<', '>>', '+', '-', '*', '/', '%', '^']);
const SELECT_OPTIONS = new Set([
  'ALL', 'DISTINCT', 'DISTINCTROW', 'HIGH_PRIORITY', 'STRAIGHT_JOIN', 'SQL_SMALL_RESULT', 'SQL_BIG_RESULT',
  'SQL_BUFFER_RESULT', 'SQL_NO_CACHE', 'SQL_CALC_FOUND_ROWS',
]);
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
  ['BIT_AND', false], ['BIT_OR', false], ['BIT_XOR', false], ['JSON_ARRAYAGG', false],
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
  /** 括弧付きの問い合わせの式を、その位置から読んだ結果（終わりの位置。読めなければ -1） */
  private readonly parenthesizedQueries = new Map<number, number>();

  constructor(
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
    if (!token || !(token.kind === 'word' || token.kind === 'quoted' || token.kind === 'number' || token.doubleQuoted)) this.fail();
    this.pos += 1;
  }

  private stringLiteral(message?: string): void {
    if (this.peek()?.kind !== 'string') this.fail(message);
    this.pos += 1;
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
    this.commaSeparated(() => {
      this.ident();
      this.optionalColumnList();
      this.expectWord('AS');
      this.subquery('WITH の AS の後ろの問い合わせは括弧で囲みます。例: WITH c AS (SELECT …)');
    });
  }

  private optionalColumnList(): void {
    if (!this.acceptPunct('(')) return;
    this.commaSeparated(() => this.ident());
    this.expectPunct(')');
  }

  /** query_expression と、その後ろの FOR UPDATE など。top は文の最上位か（INTO を書ける） */
  private queryExpressionAfterWith(top: boolean): void {
    this.queryExpressionBody(top);
    if (this.acceptWord('ORDER')) {
      this.expectWord('BY');
      this.orderList();
    }
    if (this.acceptWord('LIMIT')) this.limitOperands();
    if (top) this.optionalInto();
    while (this.lockingClause());
    if (top) this.optionalInto();
  }

  private queryExpression(): void {
    if (this.isWord('WITH')) this.withClause();
    this.queryExpressionAfterWith(this.wrapped);
    if (this.isWord('INTO')) this.fail('INTO はサブクエリの中には書けません');
  }

  private queryExpressionBody(top: boolean): void {
    this.queryPrimary(top);
    while (this.acceptOneOf(SET_OPERATORS)) {
      if (this.seenInto) this.fail('INTO は集合演算の最後の SELECT にだけ書けます');
      if (!this.acceptWord('ALL')) this.acceptWord('DISTINCT');
      this.queryPrimary(top);
    }
  }

  private queryPrimary(top: boolean): void {
    if (this.isPunct('(')) {
      this.parenthesizedQuery();
      return;
    }
    if (this.acceptWord('VALUES')) {
      this.commaSeparated(() => {
        this.expectWord('ROW');
        this.expectPunct('(');
        if (!this.isPunct(')')) this.commaSeparated(() => this.expressionOrDefault());
        this.expectPunct(')');
      });
      return;
    }
    if (this.acceptWord('TABLE')) {
      this.tableName();
      return;
    }
    this.expectWord('SELECT');
    let all = false;
    let distinct = false;
    while (this.peek() && SELECT_OPTIONS.has(this.peek()!.upper)) {
      all ||= this.isWord('ALL');
      distinct ||= this.isWord('DISTINCT') || this.isWord('DISTINCTROW');
      if (all && distinct) this.fail('SELECT には ALL と DISTINCT を両方は書けません');
      this.pos += 1;
    }
    let index = 0;
    this.commaSeparated(() => this.selectItem(index++ === 0));
    if (top) this.optionalInto();
    if (this.acceptWord('FROM') && !this.acceptWord('DUAL')) this.tableReferences();
    if (this.acceptWord('WHERE')) this.expression();
    if (this.acceptWord('GROUP')) this.groupBy();
    if (this.acceptWord('HAVING')) this.expression();
    if (this.acceptWord('QUALIFY')) this.expression();
    if (this.acceptWord('WINDOW')) {
      this.commaSeparated(() => {
        this.ident();
        this.expectWord('AS');
        this.windowSpec();
      });
    }
  }

  private groupBy(): void {
    this.expectWord('BY');
    if ((this.isWord('ROLLUP') || this.isWord('CUBE')) && this.isPunct('(', 1)) {
      this.pos += 2;
      this.commaSeparated(() => this.expression());
      this.expectPunct(')');
      return;
    }
    this.commaSeparated(() => this.expression());
    if (this.isWord('ASC') || this.isWord('DESC')) {
      // 8.0.13 で無くなった書き方（15.2.13 SELECT Statement）
      this.fail('MySQL 8.0 からは GROUP BY に ASC と DESC を書けません。並べ替えは ORDER BY に書いてください');
    }
    if (this.acceptWord('WITH')) this.expectWord('ROLLUP');
  }

  private optionalInto(): void {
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
    this.commaSeparated(() => {
      if (this.peek()?.kind === 'variable') this.pos += 1;
      else this.ident();
    });
  }

  private lockingClause(): boolean {
    if (this.acceptWord('LOCK')) {
      this.expectWord('IN');
      this.expectWord('SHARE');
      this.expectWord('MODE');
      return true;
    }
    if (!this.acceptWord('FOR')) return false;
    if (!this.acceptWord('UPDATE')) this.expectWord('SHARE');
    if (this.acceptWord('OF')) this.commaSeparated(() => this.tableNameWithWildcard());
    if (!this.acceptWord('NOWAIT') && this.acceptWord('SKIP')) this.expectWord('LOCKED');
    return true;
  }

  private selectItem(first: boolean): void {
    if (this.isPunct('*')) {
      if (!first) this.fail('「*」は SELECT の最初にだけ書けます。ほかの列の後ろに書くときは「表.*」と書いてください');
      this.pos += 1;
      return;
    }
    if (this.isIdent() && this.isPunct('.', 1)) {
      const size = this.isPunct('*', 2) ? 3 : this.isPunct('.', 3) && this.isPunct('*', 4) ? 5 : 0;
      if (size > 0) {
        this.pos += size;
        return;
      }
    }
    this.expression();
    this.optionalSelectAlias();
  }

  private optionalSelectAlias(): void {
    if (this.acceptWord('AS')) {
      if (this.peek()?.kind === 'string') this.pos += 1;
      else this.ident();
      return;
    }
    if (this.peek()?.kind === 'string' || this.isIdent()) this.pos += 1;
  }

  private orderList(): void {
    this.commaSeparated(() => {
      this.expression();
      if (!this.acceptWord('ASC')) this.acceptWord('DESC');
    });
  }

  private limitOperand(): void {
    // 15.2.13 SELECT Statement: 0 以上の整数、?、ストアドプログラムの引数とローカル変数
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
    /** 条件を待っている結合。true は条件が要る外部結合 */
    const pending: boolean[] = [];
    let joins = 0;
    this.tableOperand();
    for (;;) {
      if (this.isWord('ON') || this.isWord('USING')) {
        if (pending.length === 0) this.fail();
        pending.pop();
        if (this.acceptWord('ON')) {
          this.expression();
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
        pending.push(true);
      } else if (this.acceptWord('JOIN') || this.acceptWord('STRAIGHT_JOIN')) {
        pending.push(false);
      } else if (this.acceptWord('INNER') || this.acceptWord('CROSS')) {
        this.expectWord('JOIN');
        pending.push(false);
      } else {
        break;
      }
      joins += 1;
      this.tableOperand();
    }
    if (pending.includes(true)) this.fail('LEFT JOIN と RIGHT JOIN には、ON か USING の条件が要ります');
    return joins;
  }

  /** 結合の片側の表。ODBC の外部結合の書き方（{ OJ a LEFT JOIN b ON … }）も書ける */
  private tableOperand(): void {
    if (!this.acceptPunct('{')) {
      this.tableFactor();
      return;
    }
    this.ident();
    this.tableReference();
    this.expectPunct('}');
  }

  private tableFactor(): void {
    if (this.isWord('LATERAL') || this.isPunct('(')) {
      const lateral = this.acceptWord('LATERAL');
      const start = this.pos;
      if (this.tryParenthesizedQuery()) {
        this.derivedTableAlias('派生テーブル（FROM の括弧の中の問い合わせ）には別名が要ります。例: (SELECT …) AS d');
        this.optionalColumnList();
        return;
      }
      if (lateral) this.fail();
      this.pos = start;
      this.parenthesizedTables();
      return;
    }
    if (this.isWord('JSON_TABLE') && this.isPunct('(', 1)) {
      this.pos += 1;
      this.jsonTable();
      this.derivedTableAlias('JSON_TABLE には別名が要ります。例: JSON_TABLE(…) AS j');
      return;
    }
    this.singleTable();
  }

  /** 14.17.6 JSON Table Functions: JSON_TABLE(式, 'パス' COLUMNS (…)) */
  private jsonTable(): void {
    this.expectPunct('(');
    this.expression();
    this.expectPunct(',');
    this.stringLiteral('JSON_TABLE の 2 つ目の引数はパスの文字列です。例: JSON_TABLE(c, \'$[*]\' COLUMNS (…))');
    this.jsonColumns();
    this.expectPunct(')');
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
        if (this.acceptWord('DEFAULT')) this.simpleExpression();
        else this.pos += 1;
        this.expectWord('ON');
        if (!this.acceptWord('EMPTY')) this.expectWord('ERROR');
      }
    });
    this.expectPunct(')');
  }

  private derivedTableAlias(message: string): void {
    if (this.acceptWord('AS')) this.ident();
    else this.ident(message);
  }

  private singleTable(): void {
    this.tableName();
    if (this.acceptWord('PARTITION')) this.partitionNames();
    this.optionalTableAlias();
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
  private parenthesizedTables(): void {
    this.expectPunct('(');
    const derived = this.isPunct('(') || this.isWord('LATERAL') || this.isWord('JSON_TABLE') || this.isPunct('{');
    const nestedTables = derived && this.isPunct('(') && !this.startsParenthesizedQuery();
    let joins = 0;
    const count = this.commaSeparated(() => {
      joins += this.tableReference();
    });
    if (count === 1 && joins === 0 && derived && !nestedTables) this.fail();
    this.expectPunct(')');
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

  /** query_expression_parens を読む。同じ位置を何度も試すので、結果を覚える */
  private tryParenthesizedQuery(): boolean {
    if (!this.startsParenthesizedQuery()) return false;
    const start = this.pos;
    const known = this.parenthesizedQueries.get(start);
    if (known !== undefined) {
      if (known < 0) return false;
      this.pos = known;
      return true;
    }
    try {
      this.pos += 1;
      if (!(this.isPunct('(') && this.tryParenthesizedQuery() && this.isPunct(')'))) {
        this.pos = start + 1;
        this.queryExpression();
      }
      this.expectPunct(')');
      this.parenthesizedQueries.set(start, this.pos);
      return true;
    } catch (error) {
      if (!(error instanceof Mismatch)) throw error;
      this.parenthesizedQueries.set(start, -1);
      this.pos = start;
      return false;
    }
  }

  private parenthesizedQuery(message?: string): void {
    if (!this.tryParenthesizedQuery()) this.fail(message);
  }

  private subquery(message?: string): void {
    this.parenthesizedQuery(message);
  }

  // ---- 式（11.5 Expressions） ----

  private expressionOrDefault(): void {
    if (this.isWord('DEFAULT') && !this.isPunct('(', 1)) this.pos += 1;
    else this.expression();
  }

  expression(): void {
    for (;;) {
      this.notExpression();
      if (this.acceptWord('AND') || this.acceptWord('OR') || this.acceptWord('XOR') || this.acceptPunct('&&')) continue;
      if (!this.modes.pipesAsConcat && this.acceptPunct('||')) continue;
      return;
    }
  }

  private notExpression(): void {
    if (!this.modes.highNot) while (this.acceptWord('NOT'));
    this.booleanPrimary();
  }

  private booleanPrimary(): void {
    this.predicate();
    for (;;) {
      if (this.acceptWord('IS')) {
        this.acceptWord('NOT');
        if (this.acceptWord('NULL')) continue;
        // IS TRUE などは式の全体に付くので、後ろに比較を続けられない
        if (this.acceptWord('TRUE') || this.acceptWord('FALSE') || this.acceptWord('UNKNOWN')) return;
        this.fail('IS の後ろに書けるのは NULL・TRUE・FALSE・UNKNOWN（と、その前の NOT）だけです。値を比べるなら = で書いてください');
      }
      const operator = this.peek();
      if (operator?.kind !== 'punct' || !COMPARISONS.has(operator.text)) return;
      this.pos += 1;
      if (this.isWord('ALL') || ((this.isWord('ANY') || this.isWord('SOME')) && this.isPunct('(', 1))) {
        this.pos += 1;
        this.subquery();
        continue;
      }
      this.predicate();
    }
  }

  private predicate(): void {
    this.bitExpression();
    const not = this.isWord('NOT') && ['IN', 'BETWEEN', 'LIKE', 'REGEXP', 'RLIKE'].includes(this.peek(1)?.upper ?? '');
    if (not) this.pos += 1;
    if (this.acceptWord('IN')) {
      if (!this.isPunct('(')) this.fail('IN の後ろの値やサブクエリは、括弧で囲みます。例: a IN (1, 2)');
      if (this.tryParenthesizedQuery()) return;
      this.pos += 1;
      this.commaSeparated(() => this.expression());
      this.expectPunct(')');
    } else if (this.acceptWord('BETWEEN')) {
      this.bitExpression();
      this.expectWord('AND', 'BETWEEN の範囲は「BETWEEN 下限 AND 上限」と書きます');
      this.predicate();
    } else if (this.acceptWord('LIKE')) {
      this.simpleExpression();
      if (this.acceptWord('ESCAPE')) this.simpleExpression();
    } else if (this.acceptWord('REGEXP') || this.acceptWord('RLIKE')) {
      this.bitExpression();
    } else if (this.isWord('MEMBER') && (this.isWord('OF', 1) || this.isPunct('(', 1))) {
      this.pos += 1;
      this.acceptWord('OF');
      this.expectPunct('(');
      this.simpleExpression();
      this.expectPunct(')');
    } else if (this.acceptWord('SOUNDS', 'LIKE')) {
      this.bitExpression();
    }
  }

  private bitExpression(): void {
    this.simpleExpression();
    for (;;) {
      const token = this.peek();
      const operator = token?.kind === 'punct' && BIT_OPERATORS.has(token.text) ? token.text : null;
      if (!operator && !this.isWord('DIV') && !this.isWord('MOD')) return;
      this.pos += 1;
      if ((operator === '+' || operator === '-') && this.isWord('INTERVAL') && this.tryIntervalOperand()) continue;
      this.simpleExpression();
    }
  }

  /** `+ INTERVAL 式 単位`。INTERVAL(a, b) の関数なら読まずに戻る */
  private tryIntervalOperand(): boolean {
    const start = this.pos;
    this.pos += 1;
    try {
      this.expression();
      this.intervalUnit();
      return true;
    } catch (error) {
      if (!(error instanceof Mismatch)) throw error;
      this.pos = start;
      if (!this.isPunct('(', 1)) throw error;
      return false;
    }
  }

  private intervalUnit(units: ReadonlySet<string> = INTERVAL_UNITS): void {
    if (!this.acceptOneOf(units)) this.fail('INTERVAL の単位（DAY・HOUR・MONTH など）がありません');
  }

  private simpleExpression(): void {
    this.primary();
    for (;;) {
      if (this.acceptWord('COLLATE')) {
        if (this.peek()?.kind === 'string') this.pos += 1;
        else this.ident();
      } else if (this.modes.pipesAsConcat && this.acceptPunct('||')) {
        this.primary();
      } else {
        return;
      }
    }
  }

  private primary(): void {
    const token = this.peek();
    if (!token) this.fail();
    switch (token.kind) {
      case 'number':
      case 'hex':
      case 'bit':
        this.pos += 1;
        return;
      case 'string':
        // ANSI_QUOTES では "表"."列" と書ける
        if (token.doubleQuoted && this.isPunct('.', 1)) {
          this.columnReference();
          return;
        }
        // 隣り合う文字列は 1 つの文字列になる（11.1.1 String Literals）
        while (this.peek()?.kind === 'string') this.pos += 1;
        return;
      case 'variable':
        this.pos += 1;
        if (token.text.startsWith('@@')) return;
        if (this.acceptPunct(':=')) this.expression();
        return;
      case 'quoted':
        if (this.isPunct('(', 1)) {
          this.pos += 1;
          this.genericArguments();
        } else {
          this.columnReference();
        }
        return;
      case 'punct':
        this.punctuationPrimary(token.text);
        return;
      case 'word':
        this.wordPrimary(token.upper);
    }
  }

  private punctuationPrimary(text: string): void {
    if (this.parameter()) return;
    if (text === '+' || text === '-' || text === '~' || text === '!') {
      this.pos += 1;
      this.simpleExpression();
      return;
    }
    if (text === '(') {
      if (this.tryParenthesizedQuery()) return;
      this.pos += 1;
      this.commaSeparated(() => this.expression());
      this.expectPunct(')');
      return;
    }
    if (text === '{') {
      // ODBC の書き方（{d '2020-01-01'}、{fn …}）
      this.pos += 1;
      this.ident();
      this.expression();
      this.expectPunct('}');
      return;
    }
    if (text === '*') this.fail('式の中に「*」は書けません。「*」を書けるのは、SELECT の列、COUNT(*)、表名.* だけです');
    this.fail();
  }

  private columnReference(): void {
    this.ident();
    if (this.acceptPunct('.')) {
      this.identAfterDot();
      if (this.isPunct('(')) {
        // データベース名を付けたストアドファンクション（db.f(…)）。引数に別名は書けない
        this.expressionArguments(0, Infinity);
        return;
      }
      if (this.acceptPunct('.')) this.identAfterDot();
    }
    // 14.17.3: column->path。左は列、右はパスの文字列だけを書ける
    if (this.acceptPunct('->') || this.acceptPunct('->>')) this.stringLiteral();
  }

  /** 組み込みでない関数と、引数の数を構文では調べない関数の引数。1 つずつに別名を書ける（ロード可能関数の引数） */
  private genericArguments(): void {
    this.expectPunct('(');
    if (!this.isPunct(')')) {
      this.commaSeparated(() => {
        this.expression();
        this.optionalSelectAlias();
      });
    }
    this.expectPunct(')');
  }

  private expressionArguments(min: number, max: number): void {
    this.expectPunct('(');
    let count = 0;
    while (count < max && !(count === 0 && min === 0 && this.isPunct(')'))) {
      this.expression();
      count += 1;
      if (count === max || !this.acceptPunct(',')) break;
    }
    if (count < min) this.fail(this.isPunct(')') ? `引数が足りません（${argumentCountText(min, max)}）` : undefined);
    this.expectPunct(')', this.isPunct(',') ? `引数が多すぎます（${argumentCountText(min, max)}）` : undefined);
  }

  private wordPrimary(word: string): void {
    const call = this.isPunct('(', 1);
    const next = this.peek(1);
    if (word.startsWith('_') && next && (next.kind === 'string' || next.kind === 'hex' || next.kind === 'bit')) {
      // 文字セットの指定子（_utf8mb4'…'）
      this.pos += 2;
      while (this.peek()?.kind === 'string') this.pos += 1;
      return;
    }
    if ((word === 'DATE' || word === 'TIME' || word === 'TIMESTAMP') && next?.kind === 'string') {
      this.pos += 2;
      return;
    }
    switch (word) {
      case 'NULL':
      case 'TRUE':
      case 'FALSE':
        this.pos += 1;
        return;
      case 'NOT':
        if (!this.modes.highNot) this.fail();
        this.pos += 1;
        this.simpleExpression();
        return;
      case 'BINARY':
        this.pos += 1;
        this.simpleExpression();
        return;
      case 'EXISTS':
        this.pos += 1;
        this.subquery('EXISTS の括弧の中にはサブクエリを書きます。例: EXISTS (SELECT 1 FROM …)');
        return;
      case 'CASE':
        this.caseExpression();
        return;
      case 'INTERVAL':
        this.intervalPrimary();
        return;
      case 'SELECT':
        this.fail('サブクエリは括弧で囲みます。例: (SELECT …)');
    }
    if (OPTIONAL_PAREN_FUNCTIONS.has(word)) {
      this.pos += 1;
      if (this.acceptPunct('(')) this.expectPunct(')');
      return;
    }
    const parenthesesOptional = PRECISION_FUNCTIONS.get(word);
    if (parenthesesOptional !== undefined && (call || parenthesesOptional)) {
      this.pos += 1;
      if (this.acceptPunct('(')) {
        this.integer();
        this.expectPunct(')');
      }
      return;
    }
    if (call) {
      this.pos += 1;
      this.functionCall(word);
      return;
    }
    if (word === 'MATCH') {
      this.pos += 1;
      this.matchArguments();
      return;
    }
    this.columnReference();
  }

  private caseExpression(): void {
    this.expectWord('CASE');
    if (!this.isWord('WHEN')) this.expression();
    do {
      this.expectWord('WHEN');
      this.expression();
      this.expectWord('THEN');
      this.expression();
    } while (this.isWord('WHEN'));
    if (this.acceptWord('ELSE')) this.expression();
    this.expectWord('END');
  }

  /** `INTERVAL 式 単位 + 式` か、関数の `INTERVAL(a, b, …)` */
  private intervalPrimary(): void {
    const start = this.pos;
    if (this.isPunct('(', 1)) {
      try {
        this.pos += 1;
        this.expressionArguments(2, Infinity);
        return;
      } catch (error) {
        if (!(error instanceof Mismatch)) throw error;
        this.pos = start;
      }
    }
    this.pos += 1;
    this.expression();
    this.intervalUnit();
    this.expectPunct('+', 'INTERVAL は、日付に足すか引く形（NOW() + INTERVAL 1 DAY）か、DATE_ADD などの引数に書きます');
    this.simpleExpression();
  }

  private intervalArgument(): void {
    this.expectWord('INTERVAL');
    this.expression();
    this.intervalUnit();
  }

  private matchArguments(): void {
    const parenthesized = this.acceptPunct('(');
    this.commaSeparated(() => {
      this.ident();
      for (let i = 0; i < 2 && this.acceptPunct('.'); i += 1) this.identAfterDot();
    });
    if (parenthesized) this.expectPunct(')');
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
    const distinctAllowed = SINGLE_ARGUMENT_AGGREGATES.get(name);
    if (distinctAllowed !== undefined) {
      this.expectPunct('(');
      if (this.isWord('DISTINCT')) {
        if (!distinctAllowed) this.fail(`${name} の中には DISTINCT を書けません`);
        this.pos += 1;
      }
      this.acceptWord('ALL');
      this.expression();
      this.expectPunct(')');
      this.optionalOver();
      return;
    }
    if (PLAIN_WINDOW_FUNCTIONS.has(name)) {
      this.expectPunct('(');
      this.expectPunct(')', `${name} の括弧の中には何も書けません`);
      this.over(name);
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
        this.expectPunct('(');
        this.acceptWord('ALL');
        this.expression();
        this.expectPunct(',');
        this.acceptWord('ALL');
        this.expression();
        this.expectPunct(')');
        this.optionalOver();
        return;
      case 'NTILE':
        this.expectPunct('(');
        this.stableInteger();
        this.expectPunct(')');
        this.over(name);
        return;
      case 'LAG':
      case 'LEAD':
        this.expectPunct('(');
        this.expression();
        if (this.acceptPunct(',')) {
          this.stableInteger();
          if (this.acceptPunct(',')) this.expression();
        }
        this.expectPunct(')');
        this.nullTreatment();
        this.over(name);
        return;
      case 'FIRST_VALUE':
      case 'LAST_VALUE':
        this.expectPunct('(');
        this.expression();
        this.expectPunct(')');
        this.nullTreatment();
        this.over(name);
        return;
      case 'NTH_VALUE':
        this.expectPunct('(');
        this.expression();
        this.expectPunct(',');
        this.simpleExpression();
        this.expectPunct(')');
        if (this.acceptWord('FROM') && !this.acceptWord('FIRST')) this.expectWord('LAST');
        this.nullTreatment();
        this.over(name);
        return;
      case 'CAST':
        this.cast();
        return;
      case 'CONVERT':
        this.expectPunct('(');
        this.expression();
        if (this.acceptWord('USING')) {
          this.charsetName();
        } else {
          this.expectPunct(',');
          this.castType();
        }
        this.expectPunct(')');
        return;
      case 'CHAR':
        this.expectPunct('(');
        this.commaSeparated(() => this.expression());
        if (this.acceptWord('USING')) this.charsetName();
        this.expectPunct(')');
        return;
      case 'ROW':
        this.expressionArguments(2, Infinity);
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
        this.expression();
        if (this.acceptWord('FROM')) {
          this.expression();
          if (this.acceptWord('FOR')) this.expression();
        } else {
          this.expectPunct(',', `${name} には、文字列と位置が要ります`);
          this.expression();
          if (this.acceptPunct(',')) this.expression();
        }
        this.expectPunct(')');
        return;
      case 'POSITION':
        this.expectPunct('(');
        this.bitExpression();
        this.expectWord('IN');
        this.expression();
        this.expectPunct(')');
        return;
      case 'EXTRACT':
        this.expectPunct('(');
        this.intervalUnit();
        this.expectWord('FROM');
        this.expression();
        this.expectPunct(')');
        return;
      case 'GET_FORMAT':
        this.expectPunct('(');
        if (!this.acceptOneOf(new Set(['DATE', 'TIME', 'DATETIME', 'TIMESTAMP']))) this.fail();
        this.expectPunct(',');
        this.expression();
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
        this.expression();
        this.expectPunct(',');
        this.expression();
        this.expectPunct(')');
        return;
      case 'WEIGHT_STRING':
        this.weightString();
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

  private count(): void {
    this.expectPunct('(');
    if (this.acceptWord('DISTINCT')) {
      this.commaSeparated(() => this.expression());
    } else {
      this.acceptWord('ALL');
      if (!this.acceptPunct('*')) {
        this.expression();
        if (this.isPunct(',')) this.fail('COUNT に 2 つ以上の列を書けるのは、COUNT(DISTINCT a, b) の形だけです');
      }
    }
    this.expectPunct(')');
    this.optionalOver();
  }

  private groupConcat(): void {
    this.expectPunct('(');
    this.acceptWord('DISTINCT');
    this.commaSeparated(() => this.expression());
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
    this.expectPunct(')');
    this.optionalOver();
  }

  private dateArithmetic(name: string): void {
    this.expectPunct('(');
    this.expression();
    this.expectPunct(',');
    // INTERVAL(a, b) の関数と見分けるために、単位まで読めるかを試す
    if (this.isWord('INTERVAL')) {
      const start = this.pos;
      try {
        this.intervalArgument();
      } catch (error) {
        if (!(error instanceof Mismatch) || !(name === 'ADDDATE' || name === 'SUBDATE')) throw error;
        this.pos = start;
        this.expression();
      }
    } else if (name === 'ADDDATE' || name === 'SUBDATE') {
      this.expression();
    } else {
      this.fail(`${name} の 2 つ目の引数は INTERVAL で書きます。例: ${name}(d, INTERVAL 1 DAY)`);
    }
    this.expectPunct(')');
  }

  private trim(): void {
    this.expectPunct('(');
    if (this.acceptWord('LEADING') || this.acceptWord('TRAILING') || this.acceptWord('BOTH')) {
      if (!this.isWord('FROM')) this.expression();
      this.expectWord('FROM');
      this.expression();
    } else {
      this.expression();
      if (this.acceptWord('FROM')) this.expression();
    }
    this.expectPunct(')');
  }

  private weightString(): void {
    this.expectPunct('(');
    this.expression();
    if (this.acceptWord('AS')) {
      if (!this.acceptWord('CHAR') && !this.acceptWord('CHARACTER')) this.expectWord('BINARY');
      this.expectPunct('(');
      if (!this.integer()) this.fail();
      this.expectPunct(')');
    } else {
      while (this.acceptPunct(',')) if (!this.integer()) this.fail();
    }
    this.expectPunct(')');
  }

  private charsetName(): void {
    if (this.peek()?.kind === 'string') this.pos += 1;
    else if (!this.acceptWord('BINARY')) this.ident();
  }

  private cast(): void {
    this.expectPunct('(');
    this.expression();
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
  }

  /** 14.10 Cast Functions and Operators に並ぶ型だけを書ける */
  private castType(): void {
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
        if (!this.acceptWord('INTEGER')) this.acceptWord('INT');
        break;
      case 'DATE':
      case 'YEAR':
      case 'JSON':
      case 'REAL':
        break;
      case 'DOUBLE':
        this.acceptWord('PRECISION');
        break;
      case 'TIME':
      case 'DATETIME':
      case 'FLOAT':
        length(1);
        break;
      case 'DECIMAL':
      case 'DEC':
        length(2);
        break;
      default:
        if (!GEOMETRY_CAST_TYPES.has(type)) {
          this.fail('CAST と CONVERT に書ける型は SIGNED・UNSIGNED・CHAR・BINARY・DATE・DATETIME・TIME・YEAR・DECIMAL・FLOAT・DOUBLE・REAL・JSON などです', this.pos - 1);
        }
    }
    this.acceptWord('ARRAY');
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
    if (this.acceptWord('RESPECT') || this.acceptWord('IGNORE')) this.expectWord('NULLS');
  }

  private over(name: string): void {
    if (!this.isWord('OVER')) this.fail(`${name} はウィンドウ関数なので、後ろに OVER (…) が要ります`);
    this.optionalOver();
  }

  private optionalOver(): void {
    if (!this.acceptWord('OVER')) return;
    if (this.isPunct('(')) this.windowSpec();
    else this.ident();
  }

  private windowSpec(): void {
    this.expectPunct('(');
    if (this.isIdent()) this.pos += 1;
    if (this.acceptWord('PARTITION')) {
      this.expectWord('BY');
      this.commaSeparated(() => this.expression());
    }
    if (this.acceptWord('ORDER')) {
      this.expectWord('BY');
      this.orderList();
    }
    if (this.acceptWord('ROWS') || this.acceptWord('RANGE') || this.acceptWord('GROUPS')) {
      if (this.acceptWord('BETWEEN')) {
        this.frameBound(true);
        this.expectWord('AND');
        this.frameBound(true);
      } else {
        this.frameBound(false);
      }
      if (this.acceptWord('EXCLUDE')) {
        if (this.acceptWord('CURRENT')) this.expectWord('ROW');
        else if (this.acceptWord('NO')) this.expectWord('OTHERS');
        else if (!this.acceptWord('GROUP')) this.expectWord('TIES');
      }
    }
    this.expectPunct(')');
  }

  /** ウィンドウ枠の端。BETWEEN の無い形では FOLLOWING を書けない（14.20.3 Window Function Frame Specification） */
  private frameBound(between: boolean): void {
    if (this.acceptWord('CURRENT')) {
      this.expectWord('ROW');
      return;
    }
    if (this.acceptWord('INTERVAL')) {
      this.expression();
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
    this.tableReferences();
    this.expectWord('SET');
    this.commaSeparated(() => {
      this.ident('SET の「=」の左には、更新する列の名前を書きます');
      for (let i = 0; i < 2 && this.acceptPunct('.'); i += 1) this.identAfterDot();
      if (!this.acceptPunct('=')) this.expectPunct(':=');
      this.expressionOrDefault();
    });
    this.dmlTail();
  }

  private delete(): void {
    this.expectWord('DELETE');
    while (this.acceptWord('LOW_PRIORITY') || this.acceptWord('QUICK') || this.acceptWord('IGNORE'));
    if (this.acceptWord('FROM')) {
      const start = this.pos;
      this.commaSeparated(() => this.tableNameWithWildcard());
      if (this.acceptWord('USING')) {
        this.tableReferences();
        if (this.acceptWord('WHERE')) this.expression();
        return;
      }
      this.pos = start;
      this.tableName();
      this.optionalTableAlias();
      if (this.acceptWord('PARTITION')) this.partitionNames();
      this.dmlTail();
      return;
    }
    this.commaSeparated(() => this.tableNameWithWildcard());
    this.expectWord('FROM');
    this.tableReferences();
    if (this.acceptWord('WHERE')) this.expression();
  }

  private dmlTail(): void {
    if (this.acceptWord('WHERE')) this.expression();
    if (this.acceptWord('ORDER')) {
      this.expectWord('BY');
      this.orderList();
    }
    if (this.acceptWord('LIMIT')) {
      this.limitOperand();
      if (this.isPunct(',') || this.isWord('OFFSET')) this.fail('UPDATE と DELETE の LIMIT には行の数だけを書きます。読み飛ばす行の数は書けません');
    }
  }
}

function argumentCountText(min: number, max: number): string {
  if (min === max) return min === 0 ? '引数は書けません' : `引数は ${min} 個`;
  return max === Infinity ? `引数は ${min} 個以上` : `引数は ${min} 個から ${max} 個`;
}
