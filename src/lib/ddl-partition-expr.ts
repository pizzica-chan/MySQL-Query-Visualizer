import type { DdlToken } from './ddl-lexer';

/**
 * パーティションの分け方の式（HASH・RANGE・LIST の括弧の中）と、VALUES に書いた値を調べる。
 * 書ける関数は 26.6.3 Partitioning Limitations Relating to Functions の一覧。
 * 列の型ごとの結果は、MySQL 8.4 で関数と列の型の組み合わせを実行して確かめた
 */

/** 列の値の種類。other は、この式の中での扱いを確かめていない型 */
export type PartitionColumnType = 'int' | 'decimal' | 'real' | 'string' | 'date' | 'datetime' | 'time' | 'timestamp' | 'other';

/** 式の誤り。同じ式に 2 つあるときは、MySQL が先に見つけるほうを伝える */
export interface PartitionExprProblem {
  code: '1064' | '1564' | '1054' | '1486' | '1491';
  reason: string;
}

/** 式の値。type が undefined なら、種類が分からない */
export interface PartitionValue {
  type: 'int' | 'decimal' | 'real' | 'string' | 'null' | 'date' | 'datetime' | 'time' | undefined;
  /** 列を使うか */
  usesColumn: boolean;
  /** 値の分かる整数 */
  integer?: bigint;
  /** 値の分かる文字列 */
  text?: string;
}

/** 分け方の式に書ける、日付を受け取る関数。DATE か DATETIME の列を渡せる */
const DATE_FUNCTIONS = new Set([
  'DAY', 'DAYOFMONTH', 'DAYOFWEEK', 'DAYOFYEAR', 'MONTH', 'QUARTER', 'TO_DAYS', 'TO_SECONDS', 'WEEKDAY', 'YEAR', 'YEARWEEK', 'DATEDIFF',
]);
/** 分け方の式に書ける、時刻を受け取る関数。DATETIME か TIME の列を渡せる */
const TIME_FUNCTIONS = new Set(['HOUR', 'MICROSECOND', 'MINUTE', 'SECOND', 'TIME_TO_SEC']);
/** 分け方の式に書ける、数を受け取る関数 */
const NUMBER_FUNCTIONS = new Set(['ABS', 'CEILING', 'CEIL', 'FLOOR', 'MOD']);
/** EXTRACT の単位のうち、日付だけから取り出せるもの */
const DATE_UNITS = new Set(['YEAR', 'QUARTER', 'MONTH', 'DAY', 'YEAR_MONTH']);

/** 呼ぶたびに値が変わりうるか、接続の状態で決まる関数。MySQL は構文の誤りにする */
const UNSTABLE_FUNCTIONS = new Set([
  'RAND', 'NOW', 'CURDATE', 'CURRENT_DATE', 'CURTIME', 'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'LOCALTIME', 'LOCALTIMESTAMP', 'UTC_DATE',
  'UTC_TIME', 'UTC_TIMESTAMP', 'SYSDATE', 'CONNECTION_ID', 'USER', 'CURRENT_USER', 'SESSION_USER', 'SYSTEM_USER', 'UUID', 'UUID_SHORT',
  'LAST_INSERT_ID', 'FOUND_ROWS', 'ROW_COUNT', 'GET_LOCK', 'RELEASE_LOCK', 'IS_FREE_LOCK', 'IS_USED_LOCK', 'SLEEP', 'DATABASE', 'SCHEMA',
  'BENCHMARK', 'LOAD_FILE',
]);
/** 括弧を付けずに書ける、UNSTABLE_FUNCTIONS の関数 */
const UNSTABLE_WITHOUT_PARENS = new Set([
  'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'LOCALTIME', 'LOCALTIMESTAMP', 'CURRENT_USER', 'UTC_DATE', 'UTC_TIME', 'UTC_TIMESTAMP',
]);

/** 式のいちばん外側に書くと構文の誤りになる演算子 */
const OUTER_ONLY_WORDS = new Set(['AND', 'OR', 'XOR', 'NOT', 'IS', 'LIKE', 'BETWEEN', 'IN', 'REGEXP', 'RLIKE']);
const COMPARISONS = new Set(['=', '<', '>', '<=', '>=', '<>', '!=', '<=>', '||', '&&']);

const CODE_ORDER: PartitionExprProblem['code'][] = ['1064', '1564', '1054', '1486', '1491'];

/** 読み方の分からない式。誤りとは言わない */
class UnreadableExpr extends Error {}

class PartitionExprReader {
  private pos = 0;
  private depth = 0;
  readonly problems: PartitionExprProblem[] = [];

  constructor(
    private readonly tokens: readonly DdlToken[],
    /** 列の値の種類。表に無い列なら undefined */
    private readonly columnType: (name: string) => PartitionColumnType | undefined,
    /** 分け方の式か。VALUES の値なら false */
    private readonly isFunction: boolean,
  ) {}

  readAll(): PartitionValue {
    const value = this.additive();
    if (this.punct() === ',') this.problem('1064', '式を 2 つ以上書いた');
    if (this.pos < this.tokens.length) throw new UnreadableExpr();
    return value;
  }

  private problem(code: PartitionExprProblem['code'], reason: string): void {
    this.problems.push({ code, reason });
  }

  private punct(offset = 0): string | undefined {
    const token = this.tokens[this.pos + offset];
    return token?.kind === 'punct' ? token.text : undefined;
  }

  private word(offset = 0): string | undefined {
    const token = this.tokens[this.pos + offset];
    return token?.kind === 'word' ? token.upper : undefined;
  }

  /** 比較、論理演算、+ と -。分け方の式では、比較と論理演算は構文の誤りになる（括弧の中に書くと 1564） */
  private additive(): PartitionValue {
    if (this.word() === 'NOT') {
      this.notAllowedOperator('NOT');
      this.pos += 1;
      this.additive();
      return { type: 'int', usesColumn: true };
    }
    let left = this.multiplicative();
    for (;;) {
      const punct = this.punct();
      const word = this.word();
      if (punct === '+' || punct === '-') {
        this.pos += 1;
        left = this.arithmetic(punct, left, this.multiplicative());
      } else if (punct === '|' || punct === '&' || punct === '<<' || punct === '>>') {
        this.problem('1564', `演算子 ${punct} を書いた`);
        this.pos += 1;
        this.multiplicative();
        left = { type: 'int', usesColumn: true };
      } else if ((punct !== undefined && COMPARISONS.has(punct)) || (word !== undefined && OUTER_ONLY_WORDS.has(word))) {
        this.notAllowedOperator(punct ?? word!);
        throw new UnreadableExpr();
      } else if (word === 'COLLATE') {
        this.problem('1564', 'COLLATE を書いた');
        throw new UnreadableExpr();
      } else return left;
    }
  }

  private notAllowedOperator(operator: string): void {
    this.problem(this.depth === 0 ? '1064' : '1564', `演算子 ${operator} を書いた`);
  }

  private multiplicative(): PartitionValue {
    let left = this.unary();
    for (;;) {
      const operator = this.punct() ?? this.word();
      if (operator === undefined || !['*', '/', '%', '^', 'DIV', 'MOD'].includes(operator)) return left;
      this.pos += 1;
      const right = this.unary();
      if (operator === '/' || operator === '^') {
        this.problem('1564', `演算子 ${operator} を書いた`);
        left = { type: 'int', usesColumn: true };
      } else if (operator === 'DIV') {
        if (left.type === 'string' || right.type === 'string') this.problem('1564', '文字列に演算子 DIV を使った');
        left = this.arithmetic(operator, { ...left, type: 'int' }, { ...right, type: 'int' });
      } else left = this.arithmetic(operator, left, right);
    }
  }

  private arithmetic(operator: string, left: PartitionValue, right: PartitionValue): PartitionValue {
    const usesColumn = left.usesColumn || right.usesColumn;
    // 日付と時刻は、+ や * の中では整数になる
    const typeOf = (value: PartitionValue) => (value.type === 'date' || value.type === 'datetime' || value.type === 'time' ? 'int' : value.type);
    const [x, y] = [typeOf(left), typeOf(right)];
    if (x === undefined || y === undefined) return { type: undefined, usesColumn };
    if (x !== 'int' || y !== 'int') return { type: 'real', usesColumn };
    const result: PartitionValue = { type: 'int', usesColumn };
    if (left.integer === undefined || right.integer === undefined) return result;
    const [a, b] = [left.integer, right.integer];
    if (operator === '+') return { ...result, integer: a + b };
    if (operator === '-') return { ...result, integer: a - b };
    if (operator === '*') return { ...result, integer: a * b };
    if (b === 0n) return result;
    return { ...result, integer: operator === 'DIV' ? a / b : a % b };
  }

  private unary(): PartitionValue {
    const operator = this.punct();
    if (operator === '~' || operator === '!') {
      this.problem('1564', `演算子 ${operator} を書いた`);
      this.pos += 1;
      this.unary();
      return { type: 'int', usesColumn: true };
    }
    if (operator === '+') {
      this.pos += 1;
      return this.unary();
    }
    if (operator === '-') {
      this.pos += 1;
      const value = this.unary();
      if (value.type === undefined || value.type === 'null') return { type: value.type, usesColumn: value.usesColumn };
      return {
        type: value.type === 'int' ? 'int' : 'real',
        usesColumn: value.usesColumn,
        ...(value.integer === undefined ? {} : { integer: -value.integer }),
      };
    }
    return this.primary();
  }

  private primary(): PartitionValue {
    const token = this.tokens[this.pos];
    if (!token) throw new UnreadableExpr();
    if (this.punct() === '(') {
      this.pos += 1;
      if (this.word() === 'SELECT') {
        this.problem(this.isFunction ? '1064' : '1564', 'サブクエリを書いた');
        throw new UnreadableExpr();
      }
      this.depth += 1;
      const value = this.additive();
      this.depth -= 1;
      if (this.punct() !== ')') throw new UnreadableExpr();
      this.pos += 1;
      return value;
    }
    if (token.kind === 'punct') throw new UnreadableExpr();
    this.pos += 1;
    const constant = (type: PartitionValue['type']): PartitionValue => ({ type, usesColumn: false });
    if (token.kind === 'variable') {
      this.problem('1064', `変数 ${token.text} を書いた`);
      return constant(undefined);
    }
    if (token.kind === 'number') {
      if (/^\d+$/.test(token.text)) return { ...constant('int'), integer: BigInt(token.text) };
      return constant(/e/i.test(token.text) ? 'real' : 'decimal');
    }
    if (token.kind === 'hex' || token.kind === 'bit') return constant(undefined);
    if (token.kind === 'string') {
      // 続けて書いた文字列は 1 つの値になる
      let text = token.value;
      while (this.tokens[this.pos]?.kind === 'string') {
        text += this.tokens[this.pos]!.value;
        this.pos += 1;
      }
      return { ...constant('string'), text };
    }
    if (token.kind === 'word' && this.punct() === '(') return this.functionCall(token);
    if (token.kind === 'word') {
      if (token.upper === 'NULL') return constant('null');
      if (token.upper === 'TRUE' || token.upper === 'FALSE') {
        this.problem('1564', `${token.upper} を書いた`);
        return constant('int');
      }
      if (UNSTABLE_WITHOUT_PARENS.has(token.upper)) {
        this.problem('1064', `呼ぶたびに値が変わりうる関数 ${token.text} を書いた`);
        return constant(undefined);
      }
      if (token.upper === 'CASE' || token.upper === 'BINARY') {
        this.problem('1564', token.upper === 'CASE' ? 'CASE 式を書いた' : 'BINARY を書いた');
        throw new UnreadableExpr();
      }
      // DATE '2020-01-01' などの、種類を付けた文字列と、_utf8mb4'a' の文字セット
      if (this.tokens[this.pos]?.kind === 'string') throw new UnreadableExpr();
    }
    return this.column(token);
  }

  /** 列。a・t.a・db.t.a の最後の名前を列と見る。修飾した名前は、別の表を指すかもしれないので、無くても誤りと言わない */
  private column(first: DdlToken): PartitionValue {
    let token = first;
    let qualified = false;
    while (this.punct() === '.') {
      const next = this.tokens[this.pos + 1];
      if (!next || (next.kind !== 'word' && next.kind !== 'quoted')) throw new UnreadableExpr();
      token = next;
      qualified = true;
      this.pos += 2;
      if (this.punct() === '(') throw new UnreadableExpr();
    }
    const type = this.columnType(token.value);
    if (type === undefined && !qualified) this.problem('1054', `列 ${token.value} を書いた`);
    if (type === 'timestamp') this.problem('1486', `TIMESTAMP の列 ${token.value} は、タイムゾーンで値が変わるので、UNIX_TIMESTAMP の中にしか書けない`);
    return { type: type === 'other' || type === 'timestamp' ? undefined : type, usesColumn: true };
  }

  /** 引数に列だけを書いたとき、その列 */
  private bareColumnArgument(): { name: string; type: PartitionColumnType } | undefined {
    const token = this.tokens[this.pos];
    const next = this.punct(1);
    if (!token || (token.kind !== 'word' && token.kind !== 'quoted') || (next !== ',' && next !== ')')) return undefined;
    const type = this.columnType(token.value);
    return type && { name: token.value, type };
  }

  private functionCall(token: DdlToken): PartitionValue {
    const name = token.upper;
    this.pos += 1;
    if (UNSTABLE_FUNCTIONS.has(name) || (name === 'UNIX_TIMESTAMP' && this.punct() === ')')) {
      this.problem('1064', `呼ぶたびに値が変わりうる関数 ${token.text} を書いた`);
      throw new UnreadableExpr();
    }
    const allowed = DATE_FUNCTIONS.has(name) || TIME_FUNCTIONS.has(name) || NUMBER_FUNCTIONS.has(name) || name === 'UNIX_TIMESTAMP';
    if (name === 'EXTRACT') return this.extract();
    if (name === 'DEFAULT' || name === 'VALUES') {
      this.problem('1486', `${name}(…) を書いた`);
      throw new UnreadableExpr();
    }
    if (!allowed) {
      // 一覧に無い名前は、組み込みの関数なら ERROR 1564、作った関数なら ERROR 1064 になる
      this.problem(BUILT_IN_FUNCTIONS.has(name) ? '1564' : '1064', `関数 ${token.text} を書いた`);
      throw new UnreadableExpr();
    }
    this.depth += 1;
    const args: PartitionValue[] = [];
    do {
      const column = name === 'YEARWEEK' && args.length > 0 ? undefined : this.bareColumnArgument();
      if (column && !NUMBER_FUNCTIONS.has(name)) {
        this.pos += 1;
        this.checkDateArgument(token.text, name, column);
        args.push({ type: undefined, usesColumn: true });
      } else args.push(this.additive());
    } while (this.punct() === ',' && (this.pos += 1));
    this.depth -= 1;
    if (this.punct() !== ')') throw new UnreadableExpr();
    this.pos += 1;
    const usesColumn = args.some((arg) => arg.usesColumn);
    if (name === 'DATEDIFF' && usesColumn && args.some((arg) => arg.type === 'string')) {
      this.problem('1486', '関数 DATEDIFF に、列と文字列を渡した');
    }
    if (!NUMBER_FUNCTIONS.has(name)) return { type: 'int', usesColumn, ...dateConstant(name, args) };
    if (name === 'MOD') return args.length === 2 ? this.arithmetic('%', args[0]!, args[1]!) : { type: undefined, usesColumn };
    const type = args[0]!.type;
    if (type === 'decimal') return { type: name === 'ABS' ? 'decimal' : 'int', usesColumn };
    if (type === undefined || type === 'null') return { type: undefined, usesColumn };
    return { type: type === 'int' ? 'int' : 'real', usesColumn };
  }

  private checkDateArgument(text: string, name: string, column: { name: string; type: PartitionColumnType }): void {
    const needed =
      name === 'UNIX_TIMESTAMP' ? ['timestamp'] : DATE_FUNCTIONS.has(name) ? ['date', 'datetime'] : ['time', 'datetime'];
    if (needed.includes(column.type) || column.type === 'other') return;
    this.problem('1486', `関数 ${text} に、${needed.map((type) => type.toUpperCase()).join(' か ')} でない列 ${column.name} を渡した`);
  }

  /** EXTRACT(単位 FROM 列) */
  private extract(): PartitionValue {
    const unit = this.word();
    if (unit === undefined || this.word(1) !== 'FROM') throw new UnreadableExpr();
    this.pos += 2;
    const column = this.bareColumnArgument();
    if (!column || this.punct(1) !== ')') throw new UnreadableExpr();
    this.pos += 2;
    const needed = DATE_UNITS.has(unit) ? ['date', 'datetime'] : unit.startsWith('DAY_') ? ['datetime'] : ['time', 'datetime'];
    if (unit === 'WEEK') this.problem('1486', '週の始まりがサーバーの設定で変わる EXTRACT(WEEK FROM …) を書いた');
    else if (!needed.includes(column.type) && column.type !== 'other') {
      this.problem('1486', `EXTRACT(${unit} FROM …) に、${needed.map((type) => type.toUpperCase()).join(' か ')} でない列 ${column.name} を渡した`);
    }
    return { type: 'int', usesColumn: true };
  }
}

/** 分け方の式に書けない組み込みの関数のうち、よく書くもの。MySQL は ERROR 1564 にする */
const BUILT_IN_FUNCTIONS = new Set([
  'ASCII', 'ORD', 'CHAR', 'CHAR_LENGTH', 'CHARACTER_LENGTH', 'LENGTH', 'OCTET_LENGTH', 'BIT_LENGTH', 'CONCAT', 'CONCAT_WS', 'LEFT', 'RIGHT',
  'SUBSTRING', 'SUBSTR', 'MID', 'SUBSTRING_INDEX', 'LOWER', 'LCASE', 'UPPER', 'UCASE', 'TRIM', 'LTRIM', 'RTRIM', 'REPLACE', 'REVERSE', 'LPAD',
  'RPAD', 'INSTR', 'LOCATE', 'POSITION', 'FIELD', 'FIND_IN_SET', 'ELT', 'HEX', 'UNHEX', 'CONV', 'CRC32', 'MD5', 'SHA', 'SHA1', 'SHA2',
  'IF', 'IFNULL', 'NULLIF', 'COALESCE', 'INTERVAL', 'LEAST', 'GREATEST', 'ISNULL', 'CAST', 'CONVERT', 'SIGN', 'ROUND', 'TRUNCATE', 'POW',
  'POWER', 'SQRT', 'EXP', 'LN', 'LOG', 'LOG2', 'LOG10', 'PI', 'SIN', 'COS', 'TAN', 'BIT_COUNT', 'INET_ATON', 'INET_NTOA', 'WEEK',
  'WEEKOFYEAR', 'DATE', 'TIME', 'TIMESTAMP', 'DATE_ADD', 'DATE_SUB', 'ADDDATE', 'SUBDATE', 'DATE_FORMAT', 'STR_TO_DATE', 'TIMEDIFF',
  'TIMESTAMPDIFF', 'TIMESTAMPADD', 'PERIOD_DIFF', 'PERIOD_ADD', 'DAYNAME', 'MONTHNAME', 'LAST_DAY', 'MAKEDATE', 'MAKETIME', 'SEC_TO_TIME',
  'FROM_DAYS', 'FROM_UNIXTIME', 'JSON_LENGTH', 'JSON_EXTRACT', 'JSON_VALUE', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'VERSION', 'MATCH',
  'ROW_NUMBER', 'RANK', 'DENSE_RANK',
]);

/** 日付の文字列を渡した TO_DAYS と YEAR の値。0000-01-01 の TO_DAYS は 1（14.7 Date and Time Functions） */
function dateConstant(name: string, args: readonly PartitionValue[]): { integer?: bigint } {
  if (args.length !== 1 || args[0]!.text === undefined || (name !== 'TO_DAYS' && name !== 'YEAR')) return {};
  const match = /^(\d{4})-(\d{2})-(\d{2})(?: \d{2}:\d{2}:\d{2})?$/.exec(args[0]!.text);
  if (!match) return {};
  if (name === 'YEAR') return { integer: BigInt(match[1]!) };
  const days = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / 86400000;
  return Number(match[1]) >= 1000 ? { integer: BigInt(days + 719528) } : {};
}

/** 式を読む。problem は、MySQL が先に見つける誤り。読み方の分からない式なら value は undefined */
export function readPartitionExpr(
  tokens: readonly DdlToken[],
  columnType: (name: string) => PartitionColumnType | undefined,
  isFunction = false,
): { value?: PartitionValue; problem?: PartitionExprProblem } {
  const reader = new PartitionExprReader(tokens, columnType, isFunction);
  let value: PartitionValue | undefined;
  try {
    value = reader.readAll();
  } catch (error) {
    if (!(error instanceof UnreadableExpr)) throw error;
  }
  const problem = CODE_ORDER.map((code) => reader.problems.find((p) => p.code === code)).find((p) => p !== undefined);
  return { ...(value ? { value } : {}), ...(problem ? { problem } : {}) };
}

/** 分け方の式の誤り。エラーの文の後半を返す */
export function partitionFunctionError(
  tokens: readonly DdlToken[],
  columnType: (name: string) => PartitionColumnType | undefined,
): string | undefined {
  const { value, problem } = readPartitionExpr(tokens, columnType, true);
  if (problem) return `${problem.reason}ので、MySQL は${problem.code === '1064' ? '構文の誤り' : 'エラー'}にします（ERROR ${problem.code}）。`;
  if (!value) return undefined;
  if (!value.usesColumn) return '列を使っていないので、MySQL はエラーにします（ERROR 1486）。';
  if (value.type !== undefined && value.type !== 'int') return '値が整数にならないので、MySQL はエラーにします（ERROR 1491）。';
  return undefined;
}
