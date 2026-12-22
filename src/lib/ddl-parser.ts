import type { SourceSpan } from './types';
import type {
  DdlAlterAction,
  DdlAlterTable,
  DdlCheck,
  DdlColumn,
  DdlColumnPosition,
  DdlCreateDatabase,
  DdlCreateIndex,
  DdlCreateTable,
  DdlDataType,
  DdlDropDatabase,
  DdlDropIndex,
  DdlDropTable,
  DdlForeignKey,
  DdlIdent,
  DdlIndex,
  DdlIndexKind,
  DdlKeyPart,
  DdlName,
  DdlNote,
  DdlReference,
  DdlReferenceAction,
  DdlRenameTable,
  DdlScript,
  DdlSkippedStatement,
  DdlStatement,
  DdlTableOption,
  DdlTruncateTable,
  DdlValue,
} from './ddl-types';
import { DdlSyntaxError, ddlLineColumn, isIdentChar, isSqlSpace, lexDdl, type DdlToken } from './ddl-lexer';
import { MYSQL_RESERVED_WORDS } from './mysql-reserved-words';
import { parseMySqlQuery } from './parser';
import { separatorLookalikeIndex, separatorLookalikeMessage } from './separator-lookalike';
import { maskNonCode } from './sql-lex';

/*
 * DDL のパーサー。構文は MySQL 8.4 リファレンスの次の節に合わせ、MySQL 8.4.13 で実行して確かめた。
 * - 15.1.20 CREATE TABLE、15.1.9 ALTER TABLE、15.1.15 CREATE INDEX、15.1.27 DROP INDEX、15.1.32 DROP TABLE、
 *   15.1.36 RENAME TABLE、15.1.37 TRUNCATE TABLE、15.1.12 CREATE DATABASE、15.1.24 DROP DATABASE
 * - 13 Data Types（型の別名を含む）
 * どの sql_mode でも MySQL が受け付けない書き方だけをエラーにする。MySQL が実行するときに確かめる誤り
 * （無い列を索引に入れた、など）はエラーにしない。
 */

/** 文の最初の語がこれなら DDL の文として読む */
const DDL_FIRST_WORDS = new Set(['CREATE', 'ALTER', 'DROP', 'RENAME', 'TRUNCATE']);

/** 対応していない DDL の文の種類を名付けるための、オブジェクトの種類の語 */
const OBJECT_WORDS = [
  'TABLE',
  'TABLES',
  'INDEX',
  'DATABASE',
  'SCHEMA',
  'VIEW',
  'TRIGGER',
  'PROCEDURE',
  'FUNCTION',
  'EVENT',
  'USER',
  'ROLE',
  'TABLESPACE',
  'SERVER',
  'LOGFILE',
  'RESOURCE',
  'INSTANCE',
];

/** 解析できる DDL の文の一覧（エラー文に使う） */
export const SUPPORTED_DDL_LABEL =
  'CREATE TABLE・ALTER TABLE・CREATE INDEX・DROP INDEX・DROP TABLE・RENAME TABLE・TRUNCATE TABLE・CREATE DATABASE・DROP DATABASE';

/** 「DDL」のサンプル。表の定義・外部キー・CHECK・ALTER TABLE の作用説明を一通り見られる */
export const DDL_SAMPLE_SQL = `CREATE TABLE users (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  email VARCHAR(255) NOT NULL,
  name VARCHAR(100) NOT NULL,
  status ENUM('active', 'deleted') NOT NULL DEFAULT 'active',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_users_email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE orders (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id BIGINT UNSIGNED NOT NULL,
  order_no VARCHAR(32) NOT NULL,
  total_amount DECIMAL(10, 2) NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_orders_user_created (user_id, created_at),
  CONSTRAINT fk_orders_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE orders
  ADD COLUMN note TEXT NULL AFTER total_amount,
  MODIFY order_no VARCHAR(64) NOT NULL,
  ADD UNIQUE KEY uk_orders_order_no (order_no);`;

/** SQL に DDL の文（CREATE・ALTER・DROP・RENAME・TRUNCATE で始まる文）があるか */
export function containsDdlStatement(sql: string): boolean {
  let tokens: DdlToken[];
  try {
    tokens = lexDdl(sql).tokens;
  } catch {
    // 閉じていない文字列などで字句に分けられないときは、最初の語だけで決める。
    // DDL なら DDL として解析し、閉じていない位置をエラーに出す
    return startsWithDdlWord(sql);
  }
  return splitStatements(sql, tokens).some((statement) => {
    const first = statement[0];
    return first !== undefined && startsAsDdl(first);
  });
}

/** 文の最初の字句が DDL の語か。全角の空白で次の語とつながった「ALTER　TABLE」も、DDL として読んで誤りを案内する */
function startsAsDdl(first: DdlToken): boolean {
  if (first.kind !== 'word') return false;
  let word = first.upper;
  for (let at = separatorLookalikeIndex(word); at >= 0; at = separatorLookalikeIndex(word)) {
    if (at > 0) return DDL_FIRST_WORDS.has(word.slice(0, at));
    word = word.slice(1);
  }
  return DDL_FIRST_WORDS.has(word);
}

/** 前の空白とコメントを除いた最初の語が、DDL の文の始まりの語か */
function startsWithDdlWord(sql: string): boolean {
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (isSqlSpace(ch) || (i === 0 && ch === '\ufeff')) {
      i += 1;
    } else if (ch === '#' || (ch === '-' && sql[i + 1] === '-' && /\s/.test(sql[i + 2] ?? ' '))) {
      const end = sql.indexOf('\n', i);
      if (end < 0) return false;
      i = end + 1;
    } else if (ch === '/' && sql[i + 1] === '*' && sql[i + 2] !== '!') {
      const end = sql.indexOf('*/', i + 2);
      if (end < 0) return false;
      i = end + 2;
    } else {
      break;
    }
  }
  let end = i;
  while (end < sql.length && isIdentChar(sql[end])) end += 1;
  return DDL_FIRST_WORDS.has(sql.slice(i, end).toUpperCase());
}

/**
 * DDL の SQL を解析する。読めない書き方があれば DdlSyntaxError を投げる。
 * DDL でない文と、対応していない DDL の文は skipped に入れる。対応している文が 1 つも無ければエラーにする。
 * USE は、あとの文でデータベース名を書かなかった表が、どのデータベースの表かを決めるのに使う
 */
export function parseDdl(sql: string): DdlScript {
  const { tokens, notes } = lexDdl(sql);
  const statements: DdlStatement[] = [];
  const skipped: DdlSkippedStatement[] = [];
  const allNotes: DdlNote[] = [...notes];
  let database: string | undefined;
  for (const statementTokens of splitStatements(sql, tokens)) {
    const used = usedDatabase(statementTokens);
    if (used !== undefined) {
      database = used;
      continue;
    }
    const result = parseWithLookalikeHint(sql, statementTokens, database);
    if ('skipped' in result) skipped.push(result.skipped);
    else {
      statements.push(result.statement);
      // 今のデータベースを削除すると、データベースを選んでいない状態になる（MySQL 8.4 で確かめた）
      if (result.statement.kind === 'dropDatabase' && result.statement.name.name === database) database = undefined;
    }
  }
  if (statements.length === 0) {
    const unsupported = skipped.find((s) => s.unsupportedDdl);
    if (unsupported) {
      throw new DdlSyntaxError(
        `${unsupported.label} には対応していません。DDL は ${SUPPORTED_DDL_LABEL} を解析できます`,
        unsupported.sourceSpan,
      );
    }
    throw new DdlSyntaxError('解析できる DDL の文がありません', { start: 0, end: 0 });
  }
  return { statements, skipped, notes: allNotes };
}

/** 「USE データベース名」の文なら、そのデータベース名 */
function usedDatabase(tokens: readonly DdlToken[]): string | undefined {
  const [first, name] = tokens;
  if (tokens.length !== 2 || first!.kind !== 'word' || first!.upper !== 'USE') return undefined;
  return name!.kind === 'word' || name!.kind === 'quoted' ? name!.value : undefined;
}

/**
 * 1 つの文を解析する。読めなかった位置までに、全角の空白や記号など、区切りに見えて区切りにならない文字があれば、
 * それを原因として案内する（SELECT の解析と同じ）
 */
function parseWithLookalikeHint(sql: string, tokens: readonly DdlToken[], database: string | undefined): StatementResult {
  const start = tokens[0]!.start;
  const lookalike = (end: number): DdlSyntaxError | null => {
    // 先頭の BOM は読み飛ばすので数えない。文字列とコメントの中は伏せる
    const index = separatorLookalikeIndex(maskNonCode(sql.slice(start, end)));
    if (index < 0) return null;
    const at = start + index;
    const { message, span } = separatorLookalikeMessage(sql[at]!, at, ddlLineColumn(sql, at));
    return new DdlSyntaxError(message, span);
  };
  try {
    const result = new StatementParser(sql, tokens, database).parseStatement();
    // 「CREATE TABLE　t」は TABLE　t が 1 つの語になり、対応していない文に見える
    const cause = 'skipped' in result && startsAsDdl(tokens[0]!) ? lookalike(tokens[Math.min(2, tokens.length - 1)]!.end) : null;
    if (cause) throw cause;
    return result;
  } catch (error) {
    if (!(error instanceof DdlSyntaxError)) throw error;
    throw lookalike(Math.max(error.span.start + 1, error.span.end)) ?? error;
  }
}

/**
 * 括弧の外の「;」で文に分ける。空の文は除く。
 * mysqldump の出力のように、mysql クライアントの DELIMITER の行で区切りの文字を変えたときは、その文字で分ける。
 * トリガーやストアドプログラムの本体の「;」で分けると、本体の中の ALTER TABLE などを、別の文として読んでしまう。
 * DELIMITER の行は mysql クライアントへの指示で、サーバーに送る文ではないので、文に入れない
 */
function splitStatements(sql: string, tokens: readonly DdlToken[]): DdlToken[][] {
  const statements: DdlToken[][] = [];
  let current: DdlToken[] = [];
  let depth = 0;
  let delimiter = ';';
  /** これより前から始まる字句は DELIMITER の行か区切りの文字なので、読み飛ばす */
  let skipUntil = 0;
  /** 次に区切りの文字が現れる位置（無ければ SQL の長さ）。字句ごとに探し直すと、長い SQL で遅くなる */
  let nextDelimiter = -1;
  for (const token of tokens) {
    if (token.start < skipUntil) continue;
    if (current.length === 0 && token.kind === 'word' && token.upper === 'DELIMITER' && atLineStart(sql, token.start)) {
      const lineEnd = sql.indexOf('\n', token.end) < 0 ? sql.length : sql.indexOf('\n', token.end);
      const next = /^[ \t]+(\S+)/.exec(sql.slice(token.end, lineEnd));
      if (next) {
        delimiter = next[1]!;
        skipUntil = lineEnd;
        nextDelimiter = -1;
        continue;
      }
    }
    if (delimiter !== ';') {
      // 文字列とバッククォートの名前の中の文字は、区切りにならない
      if (token.kind === 'string' || token.kind === 'quoted') {
        current.push(token);
        continue;
      }
      if (nextDelimiter < token.start) {
        const found = sql.indexOf(delimiter, token.start);
        nextDelimiter = found < 0 ? sql.length : found;
      }
      const at = nextDelimiter;
      if (at < Math.max(token.end, token.start + 1)) {
        // 区切りの文字が字句の途中から始まるとき（END$$ など）は、その前までを字句にする
        if (at > token.start) {
          const text = sql.slice(token.start, at);
          current.push({ ...token, text, value: text, upper: text.toUpperCase(), end: at });
        }
        if (current.length > 0) statements.push(current);
        current = [];
        skipUntil = at + delimiter.length;
        continue;
      }
      current.push(token);
      continue;
    }
    if (token.kind === 'punct') {
      if (token.text === '(') depth += 1;
      else if (token.text === ')') depth = Math.max(0, depth - 1);
      else if (token.text === ';' && depth === 0) {
        if (current.length > 0) statements.push(current);
        current = [];
        continue;
      }
    }
    current.push(token);
  }
  if (current.length > 0) statements.push(current);
  return statements;
}

/** 行の始まりか（前に空白しか無い） */
function atLineStart(sql: string, offset: number): boolean {
  const lineStart = sql.lastIndexOf('\n', offset - 1) + 1;
  return sql.slice(lineStart, offset).trim() === '';
}

interface TypeSpec {
  /**
   * 括弧の中に書けるもの。
   * - none: 書けない
   * - length: 数を 1 つ（書かなくてもよい）
   * - requiredLength: 数を 1 つ（必ず書く）
   * - decimal: 数を 1 つか 2 つ（書かなくてもよい）
   * - pair: 数を 2 つ（書かなくてもよい。1 つだけは書けない）
   * - float: FLOAT の (p) か (M,D)
   * - values: ENUM / SET の値の一覧（必ず書く）
   */
  params: 'none' | 'length' | 'requiredLength' | 'decimal' | 'pair' | 'float' | 'values';
  /** UNSIGNED・SIGNED・ZEROFILL を書ける */
  numeric?: boolean;
  /** CHARACTER SET・BINARY などを書ける */
  text?: boolean;
}

/** データ型（MySQL 8.4 リファレンス 13 Data Types と 13.10 Using Data Types from Other Database Engines） */
const SINGLE_WORD_TYPES: Record<string, TypeSpec> = {
  TINYINT: { params: 'length', numeric: true },
  SMALLINT: { params: 'length', numeric: true },
  MEDIUMINT: { params: 'length', numeric: true },
  MIDDLEINT: { params: 'length', numeric: true },
  INT: { params: 'length', numeric: true },
  INTEGER: { params: 'length', numeric: true },
  BIGINT: { params: 'length', numeric: true },
  INT1: { params: 'length', numeric: true },
  INT2: { params: 'length', numeric: true },
  INT3: { params: 'length', numeric: true },
  INT4: { params: 'length', numeric: true },
  INT8: { params: 'length', numeric: true },
  DECIMAL: { params: 'decimal', numeric: true },
  DEC: { params: 'decimal', numeric: true },
  NUMERIC: { params: 'decimal', numeric: true },
  FIXED: { params: 'decimal', numeric: true },
  FLOAT: { params: 'float', numeric: true },
  FLOAT4: { params: 'float', numeric: true },
  FLOAT8: { params: 'pair', numeric: true },
  DOUBLE: { params: 'pair', numeric: true },
  REAL: { params: 'pair', numeric: true },
  BIT: { params: 'length' },
  BOOL: { params: 'none' },
  BOOLEAN: { params: 'none' },
  SERIAL: { params: 'none' },
  DATE: { params: 'none' },
  TIME: { params: 'length' },
  DATETIME: { params: 'length' },
  TIMESTAMP: { params: 'length' },
  YEAR: { params: 'length' },
  CHAR: { params: 'length', text: true },
  CHARACTER: { params: 'length', text: true },
  NCHAR: { params: 'length', text: true },
  VARCHAR: { params: 'requiredLength', text: true },
  VARCHARACTER: { params: 'requiredLength', text: true },
  NVARCHAR: { params: 'requiredLength', text: true },
  BINARY: { params: 'length' },
  VARBINARY: { params: 'requiredLength' },
  TINYTEXT: { params: 'none', text: true },
  TEXT: { params: 'length', text: true },
  MEDIUMTEXT: { params: 'none', text: true },
  LONGTEXT: { params: 'none', text: true },
  TINYBLOB: { params: 'none' },
  BLOB: { params: 'length' },
  MEDIUMBLOB: { params: 'none' },
  LONGBLOB: { params: 'none' },
  LONG: { params: 'none', text: true },
  ENUM: { params: 'values', text: true },
  SET: { params: 'values', text: true },
  JSON: { params: 'none' },
  GEOMETRY: { params: 'none' },
  POINT: { params: 'none' },
  LINESTRING: { params: 'none' },
  POLYGON: { params: 'none' },
  MULTIPOINT: { params: 'none' },
  MULTILINESTRING: { params: 'none' },
  MULTIPOLYGON: { params: 'none' },
  GEOMETRYCOLLECTION: { params: 'none' },
  GEOMCOLLECTION: { params: 'none' },
};

/** 2 語以上で書く型。長いものから順に試す */
const MULTI_WORD_TYPES: { words: string[]; spec: TypeSpec }[] = [
  { words: ['NATIONAL', 'CHARACTER', 'VARYING'], spec: { params: 'requiredLength', text: true } },
  { words: ['NATIONAL', 'CHAR', 'VARYING'], spec: { params: 'requiredLength', text: true } },
  { words: ['NATIONAL', 'VARCHAR'], spec: { params: 'requiredLength', text: true } },
  { words: ['NATIONAL', 'CHARACTER'], spec: { params: 'length', text: true } },
  { words: ['NATIONAL', 'CHAR'], spec: { params: 'length', text: true } },
  { words: ['NCHAR', 'VARCHAR'], spec: { params: 'requiredLength', text: true } },
  { words: ['NCHAR', 'VARYING'], spec: { params: 'requiredLength', text: true } },
  { words: ['CHARACTER', 'VARYING'], spec: { params: 'requiredLength', text: true } },
  { words: ['CHAR', 'VARYING'], spec: { params: 'requiredLength', text: true } },
  { words: ['DOUBLE', 'PRECISION'], spec: { params: 'pair', numeric: true } },
  { words: ['LONG', 'VARCHAR'], spec: { params: 'none', text: true } },
  { words: ['LONG', 'VARBINARY'], spec: { params: 'none' } },
];

/** 列の定義の中で、型のあとに書ける属性の始まりの語 */
const COLUMN_ATTRIBUTE_WORDS = new Set([
  'NOT',
  'NULL',
  'DEFAULT',
  'ON',
  'AUTO_INCREMENT',
  'SERIAL',
  'UNIQUE',
  'PRIMARY',
  'KEY',
  'COMMENT',
  'COLLATE',
  'VISIBLE',
  'INVISIBLE',
  'COLUMN_FORMAT',
  'STORAGE',
  'ENGINE_ATTRIBUTE',
  'SECONDARY_ENGINE_ATTRIBUTE',
  'GENERATED',
  'AS',
  'VIRTUAL',
  'STORED',
  'SRID',
  'REFERENCES',
  'CONSTRAINT',
  'CHECK',
  'SECONDARY',
]);

/** 既定値と ON UPDATE に書ける、現在の日時を返す関数 */
const NOW_FUNCTIONS = new Set(['CURRENT_TIMESTAMP', 'NOW', 'LOCALTIME', 'LOCALTIMESTAMP']);

/** 表のオプション（MySQL 8.4 リファレンス 15.1.20 CREATE TABLE の table_option）。値は 1 つの字句か括弧 */
const TABLE_OPTION_WORDS = new Set([
  'AUTOEXTEND_SIZE',
  'AUTO_INCREMENT',
  'AVG_ROW_LENGTH',
  'CHECKSUM',
  'COMMENT',
  'COMPRESSION',
  'CONNECTION',
  'DELAY_KEY_WRITE',
  'ENCRYPTION',
  'ENGINE',
  'ENGINE_ATTRIBUTE',
  'INSERT_METHOD',
  'KEY_BLOCK_SIZE',
  'MAX_ROWS',
  'MIN_ROWS',
  'PACK_KEYS',
  'PASSWORD',
  'ROW_FORMAT',
  'SECONDARY_ENGINE',
  'SECONDARY_ENGINE_ATTRIBUTE',
  'STATS_AUTO_RECALC',
  'STATS_PERSISTENT',
  'STATS_SAMPLE_PAGES',
  'UNION',
]);

/** ALTER TABLE でパーティションを操作する指定の始まり。どれも ALTER TABLE の最後に書く */
const PARTITION_OPERATIONS: { words: string[]; label: string }[] = [
  { words: ['PARTITION', 'BY'], label: 'PARTITION BY' },
  { words: ['REMOVE', 'PARTITIONING'], label: 'REMOVE PARTITIONING' },
  { words: ['ADD', 'PARTITION'], label: 'ADD PARTITION' },
  { words: ['DROP', 'PARTITION'], label: 'DROP PARTITION' },
  { words: ['DISCARD', 'PARTITION'], label: 'DISCARD PARTITION' },
  { words: ['IMPORT', 'PARTITION'], label: 'IMPORT PARTITION' },
  { words: ['TRUNCATE', 'PARTITION'], label: 'TRUNCATE PARTITION' },
  { words: ['COALESCE', 'PARTITION'], label: 'COALESCE PARTITION' },
  { words: ['REORGANIZE', 'PARTITION'], label: 'REORGANIZE PARTITION' },
  { words: ['EXCHANGE', 'PARTITION'], label: 'EXCHANGE PARTITION' },
  { words: ['ANALYZE', 'PARTITION'], label: 'ANALYZE PARTITION' },
  { words: ['CHECK', 'PARTITION'], label: 'CHECK PARTITION' },
  { words: ['OPTIMIZE', 'PARTITION'], label: 'OPTIMIZE PARTITION' },
  { words: ['REBUILD', 'PARTITION'], label: 'REBUILD PARTITION' },
  { words: ['REPAIR', 'PARTITION'], label: 'REPAIR PARTITION' },
];

/** CREATE TABLE … SELECT の問い合わせの始まり */
const QUERY_START_WORDS = new Set(['SELECT', 'WITH', 'TABLE', 'VALUES']);

type StatementResult = { statement: DdlStatement } | { skipped: DdlSkippedStatement };

/** ALGORITHM と LOCK に書ける値（15.1.9 ALTER TABLE）。ほかの値は ERROR 1800 と 1801 になる（MySQL 8.4 で確かめた） */
const ONLINE_OPTION_VALUES: Record<'ALGORITHM' | 'LOCK', string[]> = {
  ALGORITHM: ['DEFAULT', 'INSTANT', 'INPLACE', 'COPY'],
  LOCK: ['DEFAULT', 'NONE', 'SHARED', 'EXCLUSIVE'],
};

class StatementParser {
  private pos = 0;
  /** 外部キーの参照先にデータベース名を書かなかったときのデータベース（子の表のデータベース。MySQL 8.4 で確かめた） */
  private referenceDatabase: string | undefined;

  constructor(
    private readonly sql: string,
    private readonly tokens: readonly DdlToken[],
    /** 前の USE で選んだデータベース */
    private readonly database: string | undefined,
  ) {}

  // --- 文 ---

  parseStatement(): StatementResult {
    const first = this.tokens[0]!;
    const span = this.spanFrom(0, this.tokens.length - 1);
    const word = (offset: number) => (this.tokens[offset]?.kind === 'word' ? this.tokens[offset]!.upper : '');
    if (first.kind !== 'word' || !DDL_FIRST_WORDS.has(first.upper)) {
      return { skipped: { label: this.statementLabel(), unsupportedDdl: false, sourceSpan: span } };
    }
    const second = word(1);
    let statement: DdlStatement | null = null;
    switch (first.upper) {
      case 'CREATE':
        if (second === 'TABLE' || (second === 'TEMPORARY' && word(2) === 'TABLE')) statement = this.createTable();
        else if (
          second === 'INDEX' ||
          (['UNIQUE', 'FULLTEXT', 'SPATIAL'].includes(second) && word(2) === 'INDEX')
        )
          statement = this.createIndex();
        else if (second === 'DATABASE' || second === 'SCHEMA') statement = this.createDatabase();
        break;
      case 'ALTER':
        if (second === 'TABLE') statement = this.alterTable();
        break;
      case 'DROP':
        if (['TABLE', 'TABLES'].includes(second) || (second === 'TEMPORARY' && ['TABLE', 'TABLES'].includes(word(2))))
          statement = this.dropTable();
        else if (second === 'INDEX') statement = this.dropIndex();
        else if (second === 'DATABASE' || second === 'SCHEMA') statement = this.dropDatabase();
        break;
      case 'RENAME':
        if (second === 'TABLE' || second === 'TABLES') statement = this.renameTable();
        break;
      case 'TRUNCATE':
        statement = this.truncateTable();
        break;
    }
    if (!statement) {
      const label = this.statementLabel();
      // ALTER IGNORE TABLE のように、対応している文に MySQL 8.4 で書けない語を足したものは、構文の誤りにする
      const parse = this.parserForLabel(label);
      if (parse) statement = parse();
      else return { skipped: { label, unsupportedDdl: true, sourceSpan: span } };
    }
    return { statement };
  }

  /** 対応している文の種類なら、その文のパーサー */
  private parserForLabel(label: string): (() => DdlStatement) | null {
    switch (label) {
      case 'CREATE TABLE':
        return () => this.createTable();
      case 'CREATE INDEX':
        return () => this.createIndex();
      case 'ALTER TABLE':
        return () => this.alterTable();
      case 'DROP TABLE':
      case 'DROP TABLES':
        return () => this.dropTable();
      case 'DROP INDEX':
        return () => this.dropIndex();
      default:
        return null;
    }
  }

  /** 解析しない文の種類（「CREATE VIEW」「INSERT」など） */
  private statementLabel(): string {
    const first = this.tokens[0]!;
    const firstWord = first.kind === 'word' ? first.upper : first.text;
    if (first.kind !== 'word' || !DDL_FIRST_WORDS.has(first.upper)) return firstWord;
    const object = this.tokens.slice(1).find((t) => t.kind === 'word' && OBJECT_WORDS.includes(t.upper));
    return object ? `${firstWord} ${object.upper}` : firstWord;
  }

  private createTable(): DdlCreateTable {
    const start = this.pos;
    this.expectWord('CREATE');
    const temporary = !!this.acceptWord('TEMPORARY');
    this.expectWord('TABLE');
    const ifNotExists = this.acceptWords('IF', 'NOT', 'EXISTS');
    const table = this.qualifiedName();
    this.referenceDatabase = table.schema ?? table.defaultSchema;
    const result: DdlCreateTable = {
      kind: 'createTable',
      sourceSpan: this.spanFrom(start, this.tokens.length - 1),
      table,
      temporary,
      ifNotExists,
      columns: [],
      indexes: [],
      foreignKeys: [],
      checks: [],
      options: [],
    };
    // LIKE 元の表 / (LIKE 元の表)
    if (this.acceptWord('LIKE')) {
      result.like = this.qualifiedName();
      this.expectEnd();
      return result;
    }
    if (this.isPunct('(') && this.isWordAt(1, 'LIKE')) {
      this.next();
      this.next();
      result.like = this.qualifiedName();
      this.expectPunct(')');
      this.expectEnd();
      return result;
    }
    if (this.isPunct('(') && !this.isQueryStart(1)) {
      this.next();
      do {
        this.tableElement(result);
      } while (this.acceptPunct(','));
      this.expectPunct(')');
    }
    result.options = this.tableOptions();
    if (this.isWord('PARTITION')) result.partition = this.partitionClause();
    if (!this.atEnd()) {
      const queryStart = this.pos;
      const duplicateToken = this.acceptWord('IGNORE', 'REPLACE');
      this.acceptWord('AS');
      if (!this.isQueryStart(0)) this.fail();
      const startToken = this.tokens[queryStart]!;
      const last = this.tokens[this.tokens.length - 1]!;
      const queryFrom = this.tokens[duplicateToken ? queryStart + 1 : queryStart]!;
      const textStart = this.peekAsQueryStart(queryFrom);
      this.checkQuery(textStart, last.end);
      result.asQuery = {
        text: this.textBetween(textStart, last.end),
        sourceSpan: { start: startToken.start, end: last.end },
        ...(duplicateToken ? { duplicate: duplicateToken.upper as 'IGNORE' | 'REPLACE' } : {}),
      };
      this.pos = this.tokens.length;
    }
    return result;
  }

  /** AS の後ろから問い合わせの文字列を取るための開始位置（AS は含めない） */
  private peekAsQueryStart(token: DdlToken): number {
    if (token.kind === 'word' && token.upper === 'AS') {
      const index = this.tokens.indexOf(token);
      return this.tokens[index + 1]?.start ?? token.end;
    }
    return token.start;
  }

  /** 問い合わせ（SELECT・WITH・TABLE・VALUES・括弧で囲んだ問い合わせ）の始まりか */
  private isQueryStart(offset: number): boolean {
    let i = this.pos + offset;
    while (this.tokens[i]?.kind === 'punct' && this.tokens[i]!.text === '(') i += 1;
    const token = this.tokens[i];
    return token?.kind === 'word' && QUERY_START_WORDS.has(token.upper);
  }

  /** CREATE TABLE の括弧の中の 1 つ（列・索引・外部キー・CHECK） */
  private tableElement(table: DdlCreateTable): void {
    const element = this.tableElementAt();
    if (element.kind === 'column') {
      const { column, indexes } = element;
      table.columns.push(column);
      table.indexes.push(...indexes);
      table.checks.push(...column.checks);
    } else if (element.kind === 'index') table.indexes.push(element.index);
    else if (element.kind === 'foreignKey') table.foreignKeys.push(element.foreignKey);
    else table.checks.push(element.check);
  }

  private tableElementAt():
    | { kind: 'column'; column: DdlColumn; indexes: DdlIndex[] }
    | { kind: 'index'; index: DdlIndex }
    | { kind: 'foreignKey'; foreignKey: DdlForeignKey }
    | { kind: 'check'; check: DdlCheck } {
    const start = this.pos;
    const token = this.peek();
    if (token?.kind === 'word' && MYSQL_RESERVED_WORDS.has(token.upper)) {
      let constraintName: string | undefined;
      if (this.acceptWord('CONSTRAINT')) {
        if (!this.isWord('PRIMARY') && !this.isWord('UNIQUE') && !this.isWord('FOREIGN') && !this.isWord('CHECK')) {
          constraintName = this.identifier().name;
        }
      }
      if (this.isWord('FOREIGN')) return { kind: 'foreignKey', foreignKey: this.foreignKey(start, constraintName) };
      if (this.isWord('CHECK')) return { kind: 'check', check: this.checkConstraint(start, constraintName) };
      if (constraintName !== undefined || this.tokens[start]!.upper === 'CONSTRAINT') {
        if (!this.isWord('PRIMARY') && !this.isWord('UNIQUE')) this.fail();
      }
      if (this.isWord('PRIMARY', 'UNIQUE', 'INDEX', 'KEY', 'FULLTEXT', 'SPATIAL')) {
        return { kind: 'index', index: this.indexDefinition(start, constraintName) };
      }
    }
    const { column, indexes } = this.columnDefinition();
    return { kind: 'column', column, indexes };
  }

  // --- 列 ---

  /** 列の定義。列に書いた PRIMARY KEY・UNIQUE を索引にしたものも返す */
  private columnDefinition(): { column: DdlColumn; indexes: DdlIndex[] } {
    const start = this.pos;
    const name = this.identifier();
    const type = this.dataType();
    const column: DdlColumn = {
      name: name.name,
      nameSpan: name.sourceSpan,
      sourceSpan: name.sourceSpan,
      type,
      autoIncrement: false,
      serialDefaultValue: false,
      primaryKey: false,
      unique: false,
      otherOptions: [],
      checks: [],
    };
    this.columnAttributes(column);
    column.sourceSpan = this.spanFrom(start, this.pos - 1);
    const indexes: DdlIndex[] = [];
    const part: DdlKeyPart = { column: column.name, sourceSpan: column.nameSpan };
    if (column.primaryKey) {
      indexes.push({ kind: 'PRIMARY', parts: [part], otherOptions: [], fromColumn: column.name, sourceSpan: column.sourceSpan });
    }
    // SERIAL と SERIAL DEFAULT VALUE は UNIQUE を兼ねる（13.1.1 Numeric Data Type Syntax）
    if (column.unique || column.serialDefaultValue || column.type.name === 'SERIAL') {
      indexes.push({ kind: 'UNIQUE', parts: [part], otherOptions: [], fromColumn: column.name, sourceSpan: column.sourceSpan });
    }
    return { column, indexes };
  }

  private columnAttributes(column: DdlColumn): void {
    for (;;) {
      const token = this.peek();
      if (!token || (token.kind === 'punct' && (token.text === ',' || token.text === ')'))) return;
      if (token.kind !== 'word' || !COLUMN_ATTRIBUTE_WORDS.has(token.upper)) {
        // ALTER TABLE の FIRST / AFTER と、その後ろのパーティションの指定は呼び出し元で読む
        if (token.kind === 'word' && ['FIRST', 'AFTER', 'PARTITION'].includes(token.upper)) return;
        this.fail();
      }
      const attrStart = this.pos;
      if (this.acceptWords('NOT', 'NULL')) column.nullable = false;
      else if (this.acceptWords('NOT', 'SECONDARY')) column.otherOptions.push('NOT SECONDARY');
      else if (this.acceptWord('NULL')) column.nullable = true;
      else if (this.acceptWord('DEFAULT')) column.default = this.defaultValue();
      else if (this.acceptWords('ON', 'UPDATE')) column.onUpdate = this.nowFunction();
      else if (this.acceptWord('AUTO_INCREMENT')) column.autoIncrement = true;
      else if (this.acceptWords('SERIAL', 'DEFAULT', 'VALUE')) column.serialDefaultValue = true;
      else if (this.acceptWord('UNIQUE')) {
        this.acceptWord('KEY');
        column.unique = true;
      } else if (this.acceptWord('PRIMARY')) {
        this.expectWord('KEY');
        column.primaryKey = true;
      } else if (this.acceptWord('KEY')) column.primaryKey = true;
      else if (this.acceptWord('COMMENT')) column.comment = this.stringValue();
      else if (this.acceptWord('COLLATE')) {
        if (column.collate !== undefined) this.fail(this.tokens[attrStart], 'COLLATE は 1 つの列に 1 回だけ書けます');
        column.collate = this.charsetName();
      } else if (this.acceptWord('VISIBLE')) column.visible = true;
      else if (this.acceptWord('INVISIBLE')) column.visible = false;
      else if (this.acceptWord('COLUMN_FORMAT')) {
        column.otherOptions.push(`COLUMN_FORMAT ${this.expectWord('FIXED', 'DYNAMIC', 'DEFAULT').upper}`);
      } else if (this.acceptWord('STORAGE')) {
        column.otherOptions.push(`STORAGE ${this.expectWord('DISK', 'MEMORY').upper}`);
      } else if (this.isWord('ENGINE_ATTRIBUTE', 'SECONDARY_ENGINE_ATTRIBUTE')) {
        const key = this.next()!.upper;
        this.acceptPunct('=');
        column.otherOptions.push(`${key} ${this.stringToken().text}`);
      } else if (this.isWord('GENERATED') || this.isWord('AS')) {
        if (this.acceptWord('GENERATED')) this.expectWord('ALWAYS');
        this.expectWord('AS');
        const expr = this.parenthesized();
        const kind = this.acceptWord('VIRTUAL', 'STORED');
        column.generated = {
          expr: expr.text,
          stored: kind?.upper === 'STORED',
          sourceSpan: this.spanFrom(attrStart, this.pos - 1),
        };
      } else if (this.acceptWord('SRID')) {
        column.srid = this.expectKind('number').text;
      } else if (this.isWord('REFERENCES')) {
        column.inlineReference = this.reference();
      } else if (this.isWord('CONSTRAINT', 'CHECK')) {
        let name: string | undefined;
        if (this.acceptWord('CONSTRAINT') && !this.isWord('CHECK')) name = this.identifier().name;
        const check = this.checkConstraint(attrStart, name);
        check.column = column.name;
        column.checks.push(check);
      } else {
        this.fail();
      }
    }
  }

  private dataType(): DdlDataType {
    const start = this.pos;
    const token = this.peek();
    if (!token) this.fail();
    if (token!.kind !== 'word') this.fail(token, 'データ型を書く位置です');
    let spec: TypeSpec | undefined;
    let name = '';
    for (const multi of MULTI_WORD_TYPES) {
      if (multi.words.every((w, i) => this.isWordAt(i, w))) {
        spec = multi.spec;
        name = multi.words.join(' ');
        this.pos += multi.words.length;
        break;
      }
    }
    if (!spec) {
      spec = SINGLE_WORD_TYPES[token!.upper];
      if (!spec) this.fail(token, 'データ型を書く位置です');
      name = token!.upper;
      this.next();
    }
    const type: DdlDataType = { name, params: [], unsigned: false, zerofill: false, text: '', sourceSpan: { start: token!.start, end: token!.end } };
    if (spec!.text) type.textual = true;
    const typeToken = this.tokens[start]!;
    if (spec!.params === 'values') {
      if (!this.isPunct('(')) this.fail(this.peek(), `${name} には値の一覧が必要です（例: ${name}('a', 'b')）`);
      this.next();
      type.values = [];
      do {
        type.values.push(this.stringValue());
      } while (this.acceptPunct(','));
      this.expectPunct(')');
    } else if (this.isPunct('(')) {
      if (spec!.params === 'none') this.fail(this.peek(), `${name} には括弧で長さや桁数を書けません`);
      this.next();
      type.params.push(this.expectKind('number').text);
      if (this.acceptPunct(',')) {
        if (spec!.params === 'length' || spec!.params === 'requiredLength') this.fail(this.tokens[this.pos - 1]);
        type.params.push(this.expectKind('number').text);
      } else if (spec!.params === 'pair') {
        this.fail(this.peek(), `${name} の括弧には、桁数と小数点以下の桁数の 2 つを書きます（例: ${name}(10,2)）`);
      }
      this.expectPunct(')');
    } else if (spec!.params === 'requiredLength') {
      this.fail(this.peek() ?? undefined, `${name} には長さが必要です（例: ${name}(255)）`, typeToken);
    }
    if (spec!.numeric) {
      for (;;) {
        if (this.acceptWord('UNSIGNED')) type.unsigned = true;
        // SIGNED は読むだけ。UNSIGNED と一緒に書くと UNSIGNED のままになる（MySQL 8.4 で確かめた）
        else if (this.acceptWord('SIGNED')) continue;
        else if (this.acceptWord('ZEROFILL')) {
          // ZEROFILL を書くと UNSIGNED にもなる（13.1.6 Numeric Data Type Attributes）
          type.zerofill = true;
          type.unsigned = true;
        } else break;
      }
    }
    // YEAR の UNSIGNED・SIGNED・ZEROFILL は、MySQL 8.4 が読むだけで使わない（13.2.4 The YEAR Type。MySQL 8.4.13 で確かめた）
    if (name === 'YEAR') while (this.acceptWord('UNSIGNED') || this.acceptWord('SIGNED') || this.acceptWord('ZEROFILL'));
    if (spec!.text) {
      // [BINARY] [CHARACTER SET x | CHARSET x | ASCII | UNICODE | BYTE] [BINARY]（MySQL 8.4.13 で確かめた順）。
      // NCHAR・NVARCHAR・NATIONAL の型は文字セットが utf8mb3 と決まっているので、文字セットを書けない（MySQL 8.4.13 で確かめた）
      let binary = !!this.acceptWord('BINARY');
      if (/^(NATIONAL|NCHAR|NVARCHAR)/.test(name)) {
        if (['CHARACTER', 'CHAR', 'CHARSET', 'ASCII', 'UNICODE', 'BYTE'].some((word) => this.isWord(word))) {
          this.fail(this.peek(), `${name} の文字セットは utf8mb3 と決まっているので、文字セットを書けません`);
        }
        if (!binary && this.acceptWord('BINARY')) binary = true;
      } else if (this.acceptCharset()) type.charset = this.charsetName();
      else if (this.acceptWord('ASCII')) type.charset = 'latin1';
      else if (this.acceptWord('UNICODE')) type.charset = 'ucs2';
      else if (this.acceptWord('BYTE')) type.charset = 'binary';
      if (!binary && this.acceptWord('BINARY')) binary = true;
      if (binary) type.binary = true;
    }
    type.sourceSpan = this.spanFrom(start, this.pos - 1);
    type.text = this.compactText(start, this.pos);
    return type;
  }

  private defaultValue(): DdlValue {
    const start = this.pos;
    const token = this.peek();
    if (!token) this.fail();
    if (this.isPunct('(')) {
      const expr = this.parenthesized();
      return { kind: 'expr', text: `(${expr.text})`, sourceSpan: expr.sourceSpan };
    }
    if (token!.kind === 'word' && NOW_FUNCTIONS.has(token!.upper)) return this.nowFunction();
    if (this.acceptWord('NULL')) return { kind: 'null', text: 'NULL', sourceSpan: this.spanFrom(start, start) };
    // 日付と時刻のリテラル（DATE '2020-01-01' など）
    if (this.isWord('DATE', 'TIME', 'TIMESTAMP') && this.peek(1)?.kind === 'string') {
      this.pos += 2;
      return this.literalFrom(start);
    }
    if (this.isWord('TRUE', 'FALSE')) {
      this.next();
      return this.literalFrom(start);
    }
    // 文字セットの指定（_utf8mb4'x'、_utf8mb4 X'41'）
    if (token!.kind === 'word' && token!.text.startsWith('_') && ['string', 'hex', 'bit'].includes(this.peek(1)?.kind ?? '')) this.next();
    if (this.isPunct('-') || this.isPunct('+')) this.next();
    const value = this.peek();
    if (!value || !['string', 'number', 'hex', 'bit'].includes(value.kind)) this.fail(value);
    this.next();
    // 続けて書いた文字列はつながる（'a' 'b' は 'ab'）
    while (value!.kind === 'string' && this.peek()?.kind === 'string') this.next();
    return this.literalFrom(start);
  }

  private literalFrom(start: number): DdlValue {
    const span = this.spanFrom(start, this.pos - 1);
    return { kind: 'literal', text: this.textBetween(span.start, span.end), sourceSpan: span };
  }

  /** CURRENT_TIMESTAMP・NOW()・LOCALTIME・LOCALTIMESTAMP（括弧の中に秒の小数部の桁数を書ける） */
  private nowFunction(): DdlValue {
    const start = this.pos;
    const token = this.peek();
    if (!token || token.kind !== 'word' || !NOW_FUNCTIONS.has(token.upper)) this.fail(token);
    this.next();
    if (this.acceptPunct('(')) {
      if (this.peek()?.kind === 'number') this.next();
      this.expectPunct(')');
    } else if (token!.upper === 'NOW') {
      this.fail(this.peek());
    }
    const span = this.spanFrom(start, this.pos - 1);
    return { kind: 'function', text: this.textBetween(span.start, span.end), sourceSpan: span };
  }

  // --- 索引・外部キー・CHECK ---

  private indexDefinition(start: number, constraintName: string | undefined): DdlIndex {
    let kind: DdlIndexKind;
    if (this.acceptWord('PRIMARY')) {
      this.expectWord('KEY');
      kind = 'PRIMARY';
    } else if (this.acceptWord('UNIQUE')) {
      this.acceptWord('INDEX', 'KEY');
      kind = 'UNIQUE';
    } else if (this.acceptWord('FULLTEXT', 'SPATIAL')) {
      kind = this.tokens[this.pos - 1]!.upper as DdlIndexKind;
      this.acceptWord('INDEX', 'KEY');
    } else {
      this.expectWord('INDEX', 'KEY');
      kind = 'INDEX';
    }
    const index: DdlIndex = { kind, parts: [], otherOptions: [], sourceSpan: this.spanFrom(start, start) };
    if (constraintName !== undefined) index.constraintName = constraintName;
    if (!this.isPunct('(') && !this.isWord('USING')) {
      index.name = this.identifier().name;
    }
    this.indexType(index);
    index.parts = this.keyParts();
    this.indexOptions(index);
    index.sourceSpan = this.spanFrom(start, this.pos - 1);
    return index;
  }

  /**
   * USING BTREE / HASH / RTREE と、古い書き方の TYPE BTREE / HASH / RTREE。
   * FULLTEXT と SPATIAL の索引には書けない（MySQL 8.4 の文法で、全文索引と空間索引のオプションに索引の型が無い）。
   * USING RTREE を書いた KEY は、MySQL が SPATIAL KEY として作る（MySQL 8.4.13 の SHOW CREATE TABLE で確かめた）
   */
  private indexType(index: DdlIndex): void {
    if (index.kind === 'FULLTEXT' || index.kind === 'SPATIAL') return;
    if (this.acceptWord('USING') || (this.isWord('TYPE') && this.isWordAt(1, 'BTREE', 'HASH', 'RTREE') && this.next())) {
      index.using = this.expectWord('BTREE', 'HASH', 'RTREE').upper;
      if (index.using === 'RTREE' && index.kind === 'INDEX') index.kind = 'SPATIAL';
    }
  }

  private keyParts(): DdlKeyPart[] {
    this.expectPunct('(');
    const parts: DdlKeyPart[] = [];
    do {
      const start = this.pos;
      const part: DdlKeyPart = { sourceSpan: this.spanFrom(start, start) };
      if (this.isPunct('(')) {
        part.expr = this.parenthesized().text;
      } else {
        part.column = this.identifier().name;
        if (this.acceptPunct('(')) {
          part.length = this.expectKind('number').text;
          this.expectPunct(')');
        }
      }
      const order = this.acceptWord('ASC', 'DESC');
      if (order) part.order = order.upper as 'ASC' | 'DESC';
      part.sourceSpan = this.spanFrom(start, this.pos - 1);
      parts.push(part);
    } while (this.acceptPunct(','));
    this.expectPunct(')');
    return parts;
  }

  /**
   * 索引のオプション（KEY_BLOCK_SIZE・USING・WITH PARSER・COMMENT・VISIBLE など）。
   * USING は FULLTEXT と SPATIAL の索引に、WITH PARSER は FULLTEXT の索引のほかに書けない
   */
  private indexOptions(index: DdlIndex): void {
    const fullTextOrSpatial = index.kind === 'FULLTEXT' || index.kind === 'SPATIAL';
    for (;;) {
      if (this.acceptWord('KEY_BLOCK_SIZE')) {
        this.acceptPunct('=');
        index.otherOptions.push(`KEY_BLOCK_SIZE=${this.expectKind('number').text}`);
      } else if (!fullTextOrSpatial && (this.isWord('USING') || (this.isWord('TYPE') && this.isWordAt(1, 'BTREE', 'HASH', 'RTREE')))) {
        this.indexType(index);
      } else if (index.kind === 'FULLTEXT' && this.acceptWords('WITH', 'PARSER')) {
        index.otherOptions.push(`WITH PARSER ${this.identifier().name}`);
      } else if (this.acceptWord('COMMENT')) {
        index.comment = this.stringValue();
      } else if (this.acceptWord('VISIBLE')) index.visible = true;
      else if (this.acceptWord('INVISIBLE')) index.visible = false;
      else if (this.isWord('ENGINE_ATTRIBUTE', 'SECONDARY_ENGINE_ATTRIBUTE')) {
        const key = this.next()!.upper;
        this.acceptPunct('=');
        index.otherOptions.push(`${key} ${this.stringToken().text}`);
      } else return;
    }
  }

  private foreignKey(start: number, constraintName: string | undefined): DdlForeignKey {
    this.expectWord('FOREIGN');
    this.expectWord('KEY');
    const indexName = this.isPunct('(') ? undefined : this.identifier().name;
    const columns = this.columnList();
    const reference = this.reference();
    return {
      ...(constraintName !== undefined ? { constraintName } : {}),
      ...(indexName !== undefined ? { indexName } : {}),
      columns,
      reference,
      sourceSpan: this.spanFrom(start, this.pos - 1),
    };
  }

  /** (列, 列, …) */
  private columnList(): string[] {
    this.expectPunct('(');
    const columns: string[] = [];
    do {
      columns.push(this.identifier().name);
    } while (this.acceptPunct(','));
    this.expectPunct(')');
    return columns;
  }

  private reference(): DdlReference {
    const start = this.pos;
    this.expectWord('REFERENCES');
    const table = this.qualifiedName(this.referenceDatabase);
    const reference: DdlReference = { table, columns: [], sourceSpan: this.spanFrom(start, start) };
    if (this.isPunct('(')) reference.columns = this.columnList();
    if (this.acceptWord('MATCH')) reference.match = this.expectWord('FULL', 'PARTIAL', 'SIMPLE').upper;
    for (;;) {
      if (this.acceptWords('ON', 'DELETE')) {
        if (reference.onDelete) this.fail(this.tokens[this.pos - 2]);
        reference.onDelete = this.referenceAction();
      } else if (this.acceptWords('ON', 'UPDATE')) {
        if (reference.onUpdate) this.fail(this.tokens[this.pos - 2]);
        reference.onUpdate = this.referenceAction();
      } else break;
    }
    reference.sourceSpan = this.spanFrom(start, this.pos - 1);
    return reference;
  }

  private referenceAction(): DdlReferenceAction {
    if (this.acceptWord('RESTRICT')) return 'RESTRICT';
    if (this.acceptWord('CASCADE')) return 'CASCADE';
    if (this.acceptWords('SET', 'NULL')) return 'SET NULL';
    if (this.acceptWords('SET', 'DEFAULT')) return 'SET DEFAULT';
    if (this.acceptWords('NO', 'ACTION')) return 'NO ACTION';
    this.fail();
  }

  private checkConstraint(start: number, name: string | undefined): DdlCheck {
    this.expectWord('CHECK');
    const expr = this.parenthesized();
    let enforced = true;
    if (this.acceptWords('NOT', 'ENFORCED')) enforced = false;
    else this.acceptWord('ENFORCED');
    const check: DdlCheck = { expr: expr.text, enforced, sourceSpan: this.spanFrom(start, this.pos - 1) };
    if (name !== undefined) check.name = name;
    return check;
  }

  // --- 表のオプション・パーティション ---

  /** 表のオプションを読む。オプションの間の「,」は書いても書かなくてもよい */
  private tableOptions(): DdlTableOption[] {
    const options: DdlTableOption[] = [];
    for (;;) {
      const option = this.tableOption();
      if (!option) return options;
      options.push(option);
      if (this.isPunct(',') && this.isTableOptionStart(1)) this.next();
    }
  }

  private isTableOptionStart(offset: number): boolean {
    const saved = this.pos;
    this.pos += offset;
    try {
      return this.tableOptionKey() !== null;
    } finally {
      this.pos = saved;
    }
  }

  /** 表のオプションの名前を読み、名前を返す。オプションでなければ読まずに null */
  private tableOptionKey(): string | null {
    const saved = this.pos;
    const hasDefault = !!this.acceptWord('DEFAULT');
    if (this.acceptCharset()) return 'CHARACTER SET';
    if (this.acceptWord('COLLATE')) return 'COLLATE';
    if (this.acceptWord('ENCRYPTION')) return 'ENCRYPTION';
    if (hasDefault) {
      this.pos = saved;
      return null;
    }
    if (this.acceptWords('DATA', 'DIRECTORY')) return 'DATA DIRECTORY';
    if (this.acceptWords('INDEX', 'DIRECTORY')) return 'INDEX DIRECTORY';
    if (this.acceptWords('START', 'TRANSACTION')) return 'START TRANSACTION';
    const token = this.peek();
    if (token?.kind === 'word' && (TABLE_OPTION_WORDS.has(token.upper) || token.upper === 'TABLESPACE')) {
      this.next();
      return token.upper;
    }
    return null;
  }

  private tableOption(): DdlTableOption | null {
    const start = this.pos;
    const name = this.tableOptionKey();
    if (name === null) return null;
    let value = '';
    if (name === 'START TRANSACTION') {
      value = '';
    } else if (name === 'TABLESPACE') {
      this.acceptPunct('=');
      value = this.identifier().name;
      if (this.acceptWord('STORAGE')) value += ` STORAGE ${this.expectWord('DISK', 'MEMORY').upper}`;
    } else {
      this.acceptPunct('=');
      if (name === 'CHARACTER SET' || name === 'COLLATE') value = this.charsetName();
      else if (name === 'UNION') value = `(${this.parenthesized().text})`;
      else value = this.tableOptionValue(name);
    }
    return { name, value, sourceSpan: this.spanFrom(start, this.pos - 1) };
  }

  /**
   * 表のオプションの値。書ける値の形はオプションごとに決まっている（MySQL 8.4 の文法の create_table_option）。
   * MySQL 8.4.13 で、ここで受け付けない形（AUTO_INCREMENT=-1、ROW_FORMAT=FOO、MAX_ROWS='1'、
   * COMPRESSION=zlib、STATS_AUTO_RECALC=2 など）が構文の誤りになることを確かめた
   */
  private tableOptionValue(name: string): string {
    const token = this.peek();
    if (!token) this.fail();
    const take = (ok: boolean): string => {
      if (!ok) this.fail(token);
      this.next();
      return token!.kind === 'string' ? token!.value : token!.text;
    };
    switch (name) {
      // 文字列だけを書ける
      case 'COMMENT':
      case 'COMPRESSION':
      case 'CONNECTION':
      case 'ENCRYPTION':
      case 'ENGINE_ATTRIBUTE':
      case 'PASSWORD':
      case 'SECONDARY_ENGINE_ATTRIBUTE':
      case 'DATA DIRECTORY':
      case 'INDEX DIRECTORY':
        return take(token!.kind === 'string');
      // 名前か文字列
      case 'ENGINE':
      case 'SECONDARY_ENGINE':
        return take(token!.kind === 'word' || token!.kind === 'quoted' || token!.kind === 'string');
      case 'ROW_FORMAT':
        return take(token!.kind === 'word' && ['DEFAULT', 'DYNAMIC', 'FIXED', 'COMPRESSED', 'REDUNDANT', 'COMPACT'].includes(token!.upper)).toUpperCase();
      case 'INSERT_METHOD':
        return take(token!.kind === 'word' && ['NO', 'FIRST', 'LAST'].includes(token!.upper)).toUpperCase();
      // 0 か 1 か DEFAULT
      case 'PACK_KEYS':
      case 'STATS_PERSISTENT':
      case 'STATS_AUTO_RECALC':
        return take(
          (token!.kind === 'word' && token!.upper === 'DEFAULT') || (token!.kind === 'number' && [0, 1].includes(Number(token!.text))),
        );
      case 'STATS_SAMPLE_PAGES':
        return take((token!.kind === 'word' && token!.upper === 'DEFAULT') || token!.kind === 'number');
      // 大きさ。4M のように単位を付けて書ける
      case 'AUTOEXTEND_SIZE':
        return take(token!.kind === 'number' || token!.kind === 'word');
      // 負でない数（AUTO_INCREMENT・AVG_ROW_LENGTH・CHECKSUM・DELAY_KEY_WRITE・KEY_BLOCK_SIZE・MAX_ROWS・MIN_ROWS）
      default:
        return take(token!.kind === 'number');
    }
  }

  /**
   * PARTITION BY … を、書いたとおりの文字列で取る。続く問い合わせの前で止まる。
   * 構文は 15.1.20 CREATE TABLE の partition_options。式の中は確かめない
   */
  private partitionClause(): { text: string; sourceSpan: SourceSpan } {
    const start = this.pos;
    this.expectWord('PARTITION');
    this.expectWord('BY');
    if (this.acceptWord('LINEAR')) {
      this.expectWord('HASH', 'KEY');
    } else {
      this.expectWord('HASH', 'KEY', 'RANGE', 'LIST');
    }
    const method = this.tokens[this.pos - 1]!.upper;
    if (method === 'KEY' && this.acceptWord('ALGORITHM')) {
      this.expectPunct('=');
      this.expectKind('number');
    }
    if ((method === 'RANGE' || method === 'LIST') && this.acceptWord('COLUMNS')) this.parenthesized();
    else if (method === 'KEY' && this.isPunct('(') && this.peek(1)?.kind === 'punct' && this.peek(1)!.text === ')') this.pos += 2;
    else this.parenthesized();
    if (this.acceptWord('PARTITIONS')) this.partitionNumber();
    if (this.acceptWord('SUBPARTITION')) {
      this.expectWord('BY');
      this.acceptWord('LINEAR');
      // SUBPARTITION BY KEY は、PARTITION BY KEY と違って KEY () と書けない
      const subMethod = this.expectWord('HASH', 'KEY').upper;
      if (subMethod === 'KEY' && this.acceptWord('ALGORITHM')) {
        this.expectPunct('=');
        this.expectKind('number');
      }
      this.parenthesized();
      if (this.acceptWord('SUBPARTITIONS')) this.partitionNumber();
    }
    if (this.isPunct('(')) this.partitionDefinitions();
    return { text: this.compactText(start, this.pos), sourceSpan: this.spanFrom(start, this.pos - 1) };
  }

  /** パーティションの数や行の数。0x1 とも書ける（MySQL 8.4 で確かめた） */
  private partitionNumber(): DdlToken {
    const token = this.peek();
    if (token?.kind !== 'hex' && !(token?.kind === 'number' && /^\d+$/.test(token.text))) this.fail(token);
    this.pos += 1;
    return token!;
  }

  /** (PARTITION p0 VALUES …, …) */
  private partitionDefinitions(): void {
    this.expectPunct('(');
    do {
      this.expectWord('PARTITION');
      this.identifier();
      if (this.acceptWord('VALUES')) {
        if (this.expectWord('LESS', 'IN').upper === 'IN') this.partitionValues();
        else {
          this.expectWord('THAN');
          if (!this.acceptWord('MAXVALUE')) this.partitionValues();
        }
      }
      this.partitionOptions();
      if (this.acceptPunct('(')) {
        do {
          this.expectWord('SUBPARTITION');
          this.identifier();
          this.partitionOptions();
        } while (this.acceptPunct(','));
        this.expectPunct(')');
      }
    } while (this.acceptPunct(','));
    this.expectPunct(')');
  }

  /** VALUES の後ろの値の並び。値を 1 つも書かない括弧、余分なカンマ、DEFAULT は書けない */
  private partitionValues(): void {
    const from = this.pos + 1;
    this.parenthesized();
    const close = this.pos - 1;
    let depth = 0;
    let empty = true;
    for (let i = from; i <= close; i += 1) {
      const token = this.tokens[i]!;
      const punct = token.kind === 'punct' ? token.text : undefined;
      if (depth === 0 && (i === close || punct === ',')) {
        if (empty) this.fail(token);
        empty = true;
        continue;
      }
      if (depth === 0 && token.kind === 'word' && token.upper === 'DEFAULT') this.fail(token);
      if (punct === '(') depth += 1;
      if (punct === ')') depth -= 1;
      empty = false;
    }
  }

  /** パーティションとサブパーティションの定義に書く ENGINE・COMMENT など。同じものを 2 回書いてもよい */
  private partitionOptions(): void {
    for (;;) {
      if (this.isWord('STORAGE') && this.isWordAt(1, 'ENGINE')) this.pos += 1;
      if (this.acceptWord('ENGINE', 'TABLESPACE')) {
        const engine = this.tokens[this.pos - 1]!.upper === 'ENGINE';
        this.acceptPunct('=');
        if (engine && this.peek()?.kind === 'string') this.pos += 1;
        else this.identifier();
      } else if (this.acceptWord('MAX_ROWS', 'MIN_ROWS', 'NODEGROUP')) {
        this.acceptPunct('=');
        this.partitionNumber();
      } else if (this.acceptWord('COMMENT') || this.acceptWords('DATA', 'DIRECTORY') || this.acceptWords('INDEX', 'DIRECTORY')) {
        this.acceptPunct('=');
        this.stringValue();
      } else return;
    }
  }

  // --- ALTER TABLE ---

  private alterTable(): DdlAlterTable {
    const start = this.pos;
    this.expectWord('ALTER');
    this.expectWord('TABLE');
    const table = this.qualifiedName();
    this.referenceDatabase = table.schema ?? table.defaultSchema;
    const actions: DdlAlterAction[] = [];
    if (!this.atEnd()) {
      for (;;) {
        // SECONDARY_LOAD・SECONDARY_UNLOAD は、ALGORITHM と LOCK のほかの指定と一緒には書けない。
        // 後ろに PARTITION (…) を書ける。MySQL 8.4.13 で、ADD などと並べると構文の誤りになることを確かめた
        if (this.isWord('SECONDARY_LOAD', 'SECONDARY_UNLOAD')) {
          if (actions.some((action) => action.kind !== 'algorithm' && action.kind !== 'lock')) this.fail();
          const actionStart = this.pos;
          const load = this.next()!.upper === 'SECONDARY_LOAD';
          if (this.isWord('PARTITION')) this.pos = this.tokens.length;
          actions.push({ kind: 'secondaryLoad', load, sourceSpan: this.spanFrom(actionStart, this.pos - 1) });
          break;
        }
        const operation = this.peekPartitionOperation();
        if (operation) {
          // PARTITION BY・REMOVE PARTITIONING は、前の指定との間に「,」を書かない（下の trailing）。
          // ほかのパーティションの操作は、ALGORITHM と LOCK のほかの指定と一緒には書けない
          const repartition = operation.label === 'PARTITION BY' || operation.label === 'REMOVE PARTITIONING';
          if (repartition ? actions.length > 0 : actions.some((a) => a.kind !== 'algorithm' && a.kind !== 'lock')) this.fail();
          actions.push(this.partitionOperation()!);
          break;
        }
        actions.push(...this.alterAction());
        if (this.acceptPunct(',')) continue;
        if (this.atEnd()) break;
        const trailing = this.peekPartitionOperation();
        if (!trailing || (trailing.label !== 'PARTITION BY' && trailing.label !== 'REMOVE PARTITIONING')) this.fail();
        actions.push(this.partitionOperation()!);
        break;
      }
    }
    this.expectEnd();
    return { kind: 'alterTable', sourceSpan: this.spanFrom(start, this.tokens.length - 1), table, actions };
  }

  private peekPartitionOperation(): (typeof PARTITION_OPERATIONS)[number] | undefined {
    return PARTITION_OPERATIONS.find((op) => op.words.every((w, i) => this.isWordAt(i, w)));
  }

  /** パーティションを操作する指定なら、文の終わりまで読む */
  private partitionOperation(): Extract<DdlAlterAction, { kind: 'partition' }> | null {
    const operation = this.peekPartitionOperation();
    if (!operation) return null;
    const start = this.pos;
    if (operation.label === 'PARTITION BY') this.partitionClause();
    else this.pos += operation.words.length;
    const details = operation.label === 'PARTITION BY' ? {} : this.partitionOperationDetails(operation.label);
    this.expectEnd();
    return {
      kind: 'partition',
      operation: operation.label,
      text: this.compactText(start, this.pos),
      sourceSpan: this.spanFrom(start, this.pos - 1),
      ...details,
    };
  }

  /** パーティションの操作の語の後ろを読む（15.1.9.1 ALTER TABLE Partition Operations。書ける語は MySQL 8.4 で確かめた） */
  private partitionOperationDetails(label: string): Pick<Extract<DdlAlterAction, { kind: 'partition' }>, 'names' | 'count' | 'noBinlog' | 'withTable'> {
    const noBinlog =
      ['ADD', 'COALESCE', 'REORGANIZE', 'ANALYZE', 'OPTIMIZE', 'REPAIR', 'REBUILD'].includes(label.split(' ')[0]!) &&
      this.acceptWord('NO_WRITE_TO_BINLOG', 'LOCAL') !== null;
    const binlog = noBinlog ? { noBinlog } : {};
    const names = () => {
      const list: string[] = [];
      do list.push(this.identifier().name);
      while (this.acceptPunct(','));
      return list;
    };
    const namesOrAll = () => (this.acceptWord('ALL') ? {} : { names: names() });
    switch (label) {
      case 'REMOVE PARTITIONING':
        return {};
      case 'ADD PARTITION':
        if (this.atEnd()) return binlog;
        if (this.acceptWord('PARTITIONS')) return { ...binlog, count: BigInt(this.partitionNumber().text) };
        this.partitionDefinitions();
        return binlog;
      case 'COALESCE PARTITION':
        return { ...binlog, count: BigInt(this.partitionNumber().text) };
      case 'DROP PARTITION':
        return { names: names() };
      case 'REORGANIZE PARTITION': {
        if (this.atEnd()) return binlog;
        const list = names();
        this.expectWord('INTO');
        this.partitionDefinitions();
        return { ...binlog, names: list };
      }
      case 'EXCHANGE PARTITION': {
        const name = this.identifier().name;
        this.expectWord('WITH');
        this.expectWord('TABLE');
        const withTable = this.qualifiedName();
        if (this.acceptWord('WITH', 'WITHOUT')) this.expectWord('VALIDATION');
        return { names: [name], withTable };
      }
      case 'DISCARD PARTITION':
      case 'IMPORT PARTITION': {
        const list = namesOrAll();
        this.expectWord('TABLESPACE');
        return list;
      }
      case 'CHECK PARTITION': {
        const list = namesOrAll();
        while (this.acceptWord('QUICK', 'FAST', 'MEDIUM', 'EXTENDED', 'CHANGED') || this.acceptWords('FOR', 'UPGRADE'));
        return list;
      }
      case 'REPAIR PARTITION': {
        const list = namesOrAll();
        while (this.acceptWord('QUICK', 'EXTENDED', 'USE_FRM'));
        return list;
      }
      default:
        return namesOrAll();
    }
  }

  private alterAction(): DdlAlterAction[] {
    const start = this.pos;
    const span = () => this.spanFrom(start, this.pos - 1);
    if (this.acceptWord('ADD')) {
      if (this.acceptWord('COLUMN')) {
        if (this.isPunct('(')) return this.addElementList(start);
        return [this.addColumn(start)];
      }
      if (this.isPunct('(')) return this.addElementList(start);
      const element = this.tableElementAt();
      return [this.elementToAction(element, start)];
    }
    if (this.acceptWord('DROP')) {
      if (this.acceptWords('PRIMARY', 'KEY')) return [{ kind: 'dropPrimaryKey', sourceSpan: span() }];
      if (this.acceptWord('INDEX', 'KEY')) {
        const index = this.identifier();
        return [{ kind: 'dropIndex', index, sourceSpan: span() }];
      }
      if (this.acceptWords('FOREIGN', 'KEY')) {
        const name = this.identifier();
        return [{ kind: 'dropForeignKey', name, sourceSpan: span() }];
      }
      if (this.isWord('CHECK', 'CONSTRAINT')) {
        const constraint = this.next()!.upper === 'CONSTRAINT';
        const name = this.identifier();
        return [{ kind: 'dropCheck', name, constraint, sourceSpan: span() }];
      }
      this.acceptWord('COLUMN');
      const column = this.identifier();
      // DROP COLUMN の後ろの RESTRICT・CASCADE は書けるが、何もしない（15.1.9 ALTER TABLE）
      this.acceptWord('RESTRICT', 'CASCADE');
      return [{ kind: 'dropColumn', column, sourceSpan: span() }];
    }
    if (this.acceptWord('ALTER')) {
      if (this.acceptWord('INDEX')) {
        const index = this.identifier();
        const visible = this.expectWord('VISIBLE', 'INVISIBLE').upper === 'VISIBLE';
        return [{ kind: 'setIndexVisibility', index, visible, sourceSpan: span() }];
      }
      if (this.isWord('CHECK', 'CONSTRAINT')) {
        const constraint = this.next()!.upper === 'CONSTRAINT';
        const name = this.identifier();
        const enforced = !this.acceptWord('NOT');
        this.expectWord('ENFORCED');
        return [{ kind: 'alterCheck', name, constraint, enforced, sourceSpan: span() }];
      }
      this.acceptWord('COLUMN');
      const column = this.identifier();
      if (this.acceptWords('SET', 'DEFAULT')) {
        // ALTER … SET DEFAULT には、CURRENT_TIMESTAMP などの関数を括弧で囲まずに書けない（MySQL 8.4.13 で構文の誤りになる）
        if (this.peek()?.kind === 'word' && NOW_FUNCTIONS.has(this.peek()!.upper)) this.fail();
        const value = this.defaultValue();
        return [{ kind: 'setDefault', column, value, sourceSpan: span() }];
      }
      if (this.acceptWords('DROP', 'DEFAULT')) return [{ kind: 'dropDefault', column, sourceSpan: span() }];
      this.expectWord('SET');
      const visible = this.expectWord('VISIBLE', 'INVISIBLE').upper === 'VISIBLE';
      return [{ kind: 'setColumnVisibility', column, visible, sourceSpan: span() }];
    }
    if (this.acceptWord('CHANGE')) {
      this.acceptWord('COLUMN');
      const oldName = this.identifier();
      const { column } = this.columnDefinition();
      const position = this.columnPosition();
      return [{ kind: 'changeColumn', oldName, column, ...(position ? { position } : {}), sourceSpan: span() }];
    }
    if (this.acceptWord('MODIFY')) {
      this.acceptWord('COLUMN');
      const { column } = this.columnDefinition();
      const position = this.columnPosition();
      return [{ kind: 'modifyColumn', column, ...(position ? { position } : {}), sourceSpan: span() }];
    }
    if (this.acceptWord('RENAME')) {
      if (this.acceptWord('COLUMN')) {
        const oldName = this.identifier();
        this.expectWord('TO');
        const newName = this.identifier();
        return [{ kind: 'renameColumn', oldName, newName, sourceSpan: span() }];
      }
      if (this.acceptWord('INDEX', 'KEY')) {
        const oldName = this.identifier();
        this.expectWord('TO');
        const newName = this.identifier();
        return [{ kind: 'renameIndex', oldName, newName, sourceSpan: span() }];
      }
      if (!this.acceptWord('TO', 'AS')) this.acceptPunct('=');
      const newName = this.qualifiedName();
      return [{ kind: 'renameTable', newName, sourceSpan: span() }];
    }
    if (this.acceptWords('CONVERT', 'TO')) {
      if (!this.acceptCharset()) this.fail();
      const charset = this.acceptWord('DEFAULT') ? 'DEFAULT' : this.charsetName();
      const collate = this.acceptWord('COLLATE') ? this.charsetName() : undefined;
      return [{ kind: 'convertCharset', charset, ...(collate ? { collate } : {}), sourceSpan: span() }];
    }
    if (this.isWord('ENABLE', 'DISABLE') && this.isWordAt(1, 'KEYS')) {
      const enable = this.next()!.upper === 'ENABLE';
      this.next();
      return [{ kind: 'keys', enable, sourceSpan: span() }];
    }
    if (this.isWord('DISCARD', 'IMPORT') && this.isWordAt(1, 'TABLESPACE')) {
      const discard = this.next()!.upper === 'DISCARD';
      this.next();
      return [{ kind: 'tablespace', discard, sourceSpan: span() }];
    }
    if (this.acceptWord('FORCE')) return [{ kind: 'force', sourceSpan: span() }];
    if (this.acceptWords('ORDER', 'BY')) {
      const columns: { name: string; order?: 'ASC' | 'DESC' }[] = [];
      do {
        const { name } = this.identifier();
        const order = this.acceptWord('ASC', 'DESC');
        columns.push({ name, ...(order ? { order: order.upper as 'ASC' | 'DESC' } : {}) });
      } while (this.acceptPunct(','));
      return [{ kind: 'orderBy', columns, sourceSpan: span() }];
    }
    if (this.isWord('WITH', 'WITHOUT') && this.isWordAt(1, 'VALIDATION')) {
      const withValidation = this.next()!.upper === 'WITH';
      this.next();
      return [{ kind: 'validation', withValidation, sourceSpan: span() }];
    }
    if (this.isWord('ALGORITHM', 'LOCK')) {
      const key = this.next()!.upper as 'ALGORITHM' | 'LOCK';
      const value = this.onlineOptionValue(key);
      return [{ kind: key === 'ALGORITHM' ? 'algorithm' : 'lock', value, sourceSpan: span() }];
    }
    const options = this.tableOptions();
    if (options.length > 0) return [{ kind: 'tableOptions', options, sourceSpan: span() }];
    this.fail();
  }

  /** ADD [COLUMN] (列の定義, 索引, …) */
  private addElementList(start: number): DdlAlterAction[] {
    this.expectPunct('(');
    const actions: DdlAlterAction[] = [];
    do {
      const elementStart = this.pos;
      // 括弧で囲んだ一覧の列には FIRST・AFTER を書けない（MySQL 8.4.13 で構文の誤りになることを確かめた）
      actions.push(this.elementToAction(this.tableElementAt(), elementStart, false));
    } while (this.acceptPunct(','));
    this.expectPunct(')');
    if (actions.length === 1) actions[0]!.sourceSpan = this.spanFrom(start, this.pos - 1);
    return actions;
  }

  private addColumn(start: number): DdlAlterAction {
    const { column } = this.columnDefinition();
    const position = this.columnPosition();
    return { kind: 'addColumn', column, ...(position ? { position } : {}), sourceSpan: this.spanFrom(start, this.pos - 1) };
  }

  private elementToAction(element: ReturnType<StatementParser['tableElementAt']>, start: number, withPosition = true): DdlAlterAction {
    if (element.kind === 'column') {
      const position = withPosition ? this.columnPosition() : undefined;
      return { kind: 'addColumn', column: element.column, ...(position ? { position } : {}), sourceSpan: this.spanFrom(start, this.pos - 1) };
    }
    const sourceSpan = this.spanFrom(start, this.pos - 1);
    if (element.kind === 'index') return { kind: 'addIndex', index: element.index, sourceSpan };
    if (element.kind === 'foreignKey') return { kind: 'addForeignKey', foreignKey: element.foreignKey, sourceSpan };
    return { kind: 'addCheck', check: element.check, sourceSpan };
  }

  private columnPosition(): DdlColumnPosition | undefined {
    if (this.acceptWord('FIRST')) return { first: true };
    if (this.acceptWord('AFTER')) return { after: this.identifier() };
    return undefined;
  }

  // --- その他の文 ---

  private createIndex(): DdlCreateIndex {
    const start = this.pos;
    this.expectWord('CREATE');
    const kindToken = this.acceptWord('UNIQUE', 'FULLTEXT', 'SPATIAL');
    const indexStart = this.pos;
    this.expectWord('INDEX');
    const name = this.identifier();
    const index: DdlIndex = {
      kind: (kindToken?.upper as DdlIndexKind | undefined) ?? 'INDEX',
      name: name.name,
      parts: [],
      otherOptions: [],
      sourceSpan: this.spanFrom(indexStart, indexStart),
    };
    this.indexType(index);
    this.expectWord('ON');
    const table = this.qualifiedName();
    index.parts = this.keyParts();
    this.indexOptions(index);
    const options = this.algorithmLockOptions();
    index.sourceSpan = this.spanFrom(kindToken ? start + 1 : indexStart, this.pos - 1);
    this.expectEnd();
    return { kind: 'createIndex', sourceSpan: this.spanFrom(start, this.tokens.length - 1), table, index, options };
  }

  /** ALGORITHM [=] … と LOCK [=] …（CREATE INDEX・DROP INDEX）。どちらも 1 回だけ書ける */
  private algorithmLockOptions(): string[] {
    const options: string[] = [];
    const seen = new Set<string>();
    while (this.isWord('ALGORITHM', 'LOCK')) {
      if (seen.has(this.peek()!.upper)) this.fail();
      const key = this.next()!.upper as 'ALGORITHM' | 'LOCK';
      seen.add(key);
      options.push(`${key}=${this.onlineOptionValue(key)}`);
    }
    return options;
  }

  /** ALGORITHM と LOCK の後ろの [=] 値 */
  private onlineOptionValue(key: 'ALGORITHM' | 'LOCK'): string {
    this.acceptPunct('=');
    const token = this.peek();
    if (token?.kind !== 'word') this.fail(token);
    const values = ONLINE_OPTION_VALUES[key];
    if (!values.includes(token!.upper)) this.fail(token, `${key} に書けるのは ${values.join('・')} です`);
    this.next();
    return token!.upper;
  }

  private dropIndex(): DdlDropIndex {
    const start = this.pos;
    this.expectWord('DROP');
    this.expectWord('INDEX');
    const index = this.identifier();
    this.expectWord('ON');
    const table = this.qualifiedName();
    const options = this.algorithmLockOptions();
    this.expectEnd();
    return { kind: 'dropIndex', sourceSpan: this.spanFrom(start, this.tokens.length - 1), table, index, options };
  }

  private dropTable(): DdlDropTable {
    const start = this.pos;
    this.expectWord('DROP');
    const temporary = !!this.acceptWord('TEMPORARY');
    this.expectWord('TABLE', 'TABLES');
    const ifExists = this.acceptWords('IF', 'EXISTS');
    const tables: DdlName[] = [];
    do {
      tables.push(this.qualifiedName());
    } while (this.acceptPunct(','));
    // RESTRICT・CASCADE は書けるが、何もしない（15.1.32 DROP TABLE）
    this.acceptWord('RESTRICT', 'CASCADE');
    this.expectEnd();
    return { kind: 'dropTable', sourceSpan: this.spanFrom(start, this.tokens.length - 1), tables, temporary, ifExists };
  }

  private renameTable(): DdlRenameTable {
    const start = this.pos;
    this.expectWord('RENAME');
    this.expectWord('TABLE', 'TABLES');
    const renames: DdlRenameTable['renames'] = [];
    do {
      const from = this.qualifiedName();
      this.expectWord('TO');
      const to = this.qualifiedName();
      renames.push({ from, to });
    } while (this.acceptPunct(','));
    this.expectEnd();
    return { kind: 'renameTable', sourceSpan: this.spanFrom(start, this.tokens.length - 1), renames };
  }

  private truncateTable(): DdlTruncateTable {
    const start = this.pos;
    this.expectWord('TRUNCATE');
    this.acceptWord('TABLE');
    const table = this.qualifiedName();
    this.expectEnd();
    return { kind: 'truncateTable', sourceSpan: this.spanFrom(start, this.tokens.length - 1), table };
  }

  private createDatabase(): DdlCreateDatabase {
    const start = this.pos;
    this.expectWord('CREATE');
    this.expectWord('DATABASE', 'SCHEMA');
    const ifNotExists = this.acceptWords('IF', 'NOT', 'EXISTS');
    const name = this.identifier();
    const options: DdlTableOption[] = [];
    for (;;) {
      const optionStart = this.pos;
      this.acceptWord('DEFAULT');
      let key: string;
      if (this.acceptCharset()) key = 'CHARACTER SET';
      else if (this.acceptWord('COLLATE')) key = 'COLLATE';
      else if (this.acceptWord('ENCRYPTION')) key = 'ENCRYPTION';
      else {
        if (this.pos !== optionStart) this.fail();
        break;
      }
      this.acceptPunct('=');
      const value = key === 'ENCRYPTION' ? this.stringValue() : this.charsetName();
      options.push({ name: key, value, sourceSpan: this.spanFrom(optionStart, this.pos - 1) });
    }
    this.expectEnd();
    return { kind: 'createDatabase', sourceSpan: this.spanFrom(start, this.tokens.length - 1), name, ifNotExists, options };
  }

  private dropDatabase(): DdlDropDatabase {
    const start = this.pos;
    this.expectWord('DROP');
    this.expectWord('DATABASE', 'SCHEMA');
    const ifExists = this.acceptWords('IF', 'EXISTS');
    const name = this.identifier();
    this.expectEnd();
    return { kind: 'dropDatabase', sourceSpan: this.spanFrom(start, this.tokens.length - 1), name, ifExists };
  }

  // --- 名前と値 ---

  /** 名前。予約語はバッククォートで囲まなければ使えない */
  private identifier(): DdlIdent {
    const token = this.peek();
    if (!token) this.fail();
    if (token!.kind === 'quoted') {
      this.next();
      return { name: token!.value, sourceSpan: { start: token!.start, end: token!.end } };
    }
    if (token!.kind === 'string' && token!.doubleQuoted) {
      throw new DdlSyntaxError(
        `${ddlLineColumn(this.sql, token!.start)}の「${token!.text}」: 二重引用符で囲んだ名前（sql_mode の ANSI_QUOTES）には対応していません。バッククォート（\`）で囲んでください`,
        { start: token!.start, end: token!.end },
      );
    }
    if (token!.kind === 'word') {
      if (MYSQL_RESERVED_WORDS.has(token!.upper)) {
        throw new DdlSyntaxError(
          `${ddlLineColumn(this.sql, token!.start)}の「${token!.text}」は予約語なので、そのままでは名前に使えません。名前にするならバッククォート（\`）で囲んでください`,
          { start: token!.start, end: token!.end },
        );
      }
      this.next();
      return { name: token!.text, sourceSpan: { start: token!.start, end: token!.end } };
    }
    this.fail(token);
  }

  /** db.tbl か tbl。「.」の後ろの名前は予約語でもよい */
  private qualifiedName(database = this.database): DdlName {
    const first = this.identifier();
    // 「db . tbl」のように空白を挟んでもよい
    if (this.isPunct('.')) {
      this.next();
      const token = this.peek();
      if (!token || (token.kind !== 'word' && token.kind !== 'quoted')) this.fail(token);
      this.next();
      return {
        schema: first.name,
        name: token!.kind === 'quoted' ? token!.value : token!.text,
        sourceSpan: { start: first.sourceSpan.start, end: token!.end },
      };
    }
    return { ...(database !== undefined ? { defaultSchema: database } : {}), name: first.name, sourceSpan: first.sourceSpan };
  }

  /** 文字セットを書く語（CHARACTER SET・CHAR SET・CHARSET）があれば読む */
  private acceptCharset(): boolean {
    return this.acceptWords('CHARACTER', 'SET') || this.acceptWords('CHAR', 'SET') || this.acceptWord('CHARSET') !== null;
  }

  /** 文字セット・照合順序の名前（名前でも文字列でも書ける。binary は予約語ではない） */
  private charsetName(): string {
    const token = this.peek();
    if (!token) this.fail();
    if (token!.kind === 'string' && !token!.doubleQuoted) {
      this.next();
      return token!.value;
    }
    if (token!.kind === 'word' && token!.upper === 'BINARY') {
      this.next();
      return 'binary';
    }
    return this.identifier().name;
  }

  private stringToken(): DdlToken {
    const token = this.peek();
    if (!token || token.kind !== 'string') this.fail(token);
    this.next();
    return token!;
  }

  /**
   * 文字列の値（COMMENT・ENUM と SET の値・ENCRYPTION）。
   * 式の中と違い、ここでは続けて書いた文字列（'a' 'b'）を MySQL は受け付けない。
   * MySQL 8.4.13 で、列と索引の COMMENT・ENUM・SET・ENCRYPTION に 'a' 'b' と書くと構文の誤りになることを確かめた
   */
  private stringValue(): string {
    return this.stringToken().value;
  }

  /** (…) の中身を、書いたとおりの文字列で取る */
  private parenthesized(): { text: string; sourceSpan: SourceSpan } {
    const open = this.expectPunct('(');
    const from = this.pos;
    let depth = 1;
    while (depth > 0) {
      const token = this.next();
      if (!token) this.fail();
      if (token!.kind === 'punct' && token!.text === '(') depth += 1;
      if (token!.kind === 'punct' && token!.text === ')') depth -= 1;
    }
    const close = this.tokens[this.pos - 1]!;
    if (close.start === open.end) this.fail(close);
    return {
      text: this.compactText(from, this.pos - 1),
      sourceSpan: { start: open.start, end: close.end },
    };
  }

  // --- 字句の操作 ---

  private peek(offset = 0): DdlToken | undefined {
    return this.tokens[this.pos + offset];
  }

  private next(): DdlToken | undefined {
    const token = this.tokens[this.pos];
    if (token) this.pos += 1;
    return token;
  }

  private atEnd(): boolean {
    return this.pos >= this.tokens.length;
  }

  /** 今の位置の字句が words のどれかの語か */
  private isWord(...words: string[]): boolean {
    return this.isWordAt(0, ...words);
  }

  /** 今の位置から offset 個先の字句が words のどれかの語か */
  private isWordAt(offset: number, ...words: string[]): boolean {
    const token = this.peek(offset);
    return token?.kind === 'word' && words.includes(token.upper);
  }

  private isPunct(text: string, offset = 0): boolean {
    const token = this.peek(offset);
    return token?.kind === 'punct' && token.text === text;
  }

  private acceptWord(...words: string[]): DdlToken | null {
    const token = this.peek();
    if (token?.kind === 'word' && words.includes(token.upper)) {
      this.pos += 1;
      return token;
    }
    return null;
  }

  /** 語が続けて並んでいれば、すべて読んで true */
  private acceptWords(...words: string[]): boolean {
    if (!words.every((w, i) => this.isWordAt(i, w))) return false;
    this.pos += words.length;
    return true;
  }

  private expectWord(...words: string[]): DdlToken {
    const token = this.acceptWord(...words);
    if (!token) this.fail();
    return token!;
  }

  private acceptPunct(text: string): boolean {
    if (!this.isPunct(text)) return false;
    this.pos += 1;
    return true;
  }

  private expectPunct(text: string): DdlToken {
    const token = this.peek();
    if (!this.acceptPunct(text)) this.fail(token);
    return token!;
  }

  private expectKind(kind: DdlToken['kind']): DdlToken {
    const token = this.peek();
    if (token?.kind !== kind) this.fail(token);
    this.pos += 1;
    return token!;
  }

  private expectEnd(): void {
    if (!this.atEnd()) this.fail();
  }

  /**
   * 構文エラーを投げる。token を省くと、今の位置の字句を指す。文の終わりなら「途中で終わっています」と書く。
   * hint は「構文を解釈できません」の代わりに書く説明
   */
  private fail(token: DdlToken | undefined = this.peek(), hint?: string, at?: DdlToken): never {
    const target = at ?? token;
    if (!target) {
      const last = this.tokens[this.tokens.length - 1]!;
      const where = ddlLineColumn(this.sql, last.end);
      throw new DdlSyntaxError(
        hint ? `${where}で ${hint}` : `${where}で構文を解釈できません（SQL が途中で終わっています）`,
        { start: last.end, end: last.end },
      );
    }
    const where = `${ddlLineColumn(this.sql, target.start)}の「${target.text}」`;
    throw new DdlSyntaxError(hint ? `${where}: ${hint}` : `${where}で構文を解釈できません`, {
      start: target.start,
      end: target.end,
    });
  }

  /** from 番目の字句から to 番目の字句までの範囲 */
  private spanFrom(from: number, to: number): SourceSpan {
    const first = this.tokens[from] ?? this.tokens[this.tokens.length - 1]!;
    const last = this.tokens[Math.max(from, to)] ?? this.tokens[this.tokens.length - 1]!;
    return { start: first.start, end: last.end };
  }

  private textBetween(start: number, end: number): string {
    return this.sql.slice(start, end);
  }

  /**
   * from 番目から to 番目の手前までの字句を、表示用の 1 行の文字列にする。字句の間の空白とコメントは 1 つの空白にまとめ、
   * 文字列とバッククォートの名前の中は書いたとおりに残す
   */
  private compactText(from: number, to: number): string {
    return this.tokens
      .slice(from, to)
      .map((token, i, all) => (i > 0 && all[i - 1]!.end < token.start ? ' ' : '') + token.text)
      .join('');
  }

  /**
   * CREATE TABLE … SELECT の問い合わせを、SELECT の解析で読めるかを確かめる。
   * 確かめないと、「CREATE TABLE t (select INT)」のように予約語を列の名前にした誤りを、
   * 括弧で囲んだ問い合わせとして受け付けてしまう。
   * SELECT の解析が未対応とした書き方（TABLE 文・VALUES 文など）は、MySQL では書けるので、エラーにしない
   */
  private checkQuery(start: number, end: number): void {
    const result = parseMySqlQuery(this.textBetween(start, end));
    if (result.success || result.error.message.includes('には対応していません')) return;
    const offset = start + (result.error.position ?? 0);
    // SELECT の解析の位置は問い合わせの中の位置なので、DDL 全体の位置に直す
    const message = result.error.message.replace(/^\d+ 行 \d+ 列/, ddlLineColumn(this.sql, offset));
    const span = result.error.span
      ? { start: start + result.error.span.start, end: start + result.error.span.end }
      : { start, end };
    throw new DdlSyntaxError(`CREATE TABLE … SELECT の問い合わせ: ${message}`, span);
  }
}
