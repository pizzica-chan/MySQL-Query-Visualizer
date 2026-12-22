import { applyDdlStatements } from './ddl-schema';
import type { SourceSpan } from './types';
import type {
  DdlAlterAction,
  DdlAlterTable,
  DdlCheck,
  DdlColumn,
  DdlColumnPosition,
  DdlCreateTable,
  DdlDataType,
  DdlForeignKey,
  DdlIndex,
  DdlName,
  DdlReference,
  DdlReferenceAction,
  DdlStatement,
} from './ddl-types';

/*
 * DDL の作用説明。動作の説明は MySQL 8.4 リファレンスの次の節で確かめ、MySQL 8.4.13 で実行して確かめた。
 * - 15.1.20 CREATE TABLE、15.1.20.5 FOREIGN KEY Constraints、15.1.20.6 CHECK Constraints、15.1.9 ALTER TABLE、
 *   15.1.37 TRUNCATE TABLE、15.1.32 DROP TABLE、15.1.24 DROP DATABASE、15.3.3 Statements That Cause an Implicit Commit
 */

/**
 * 説明の 1 行の重さ。
 * - info: 定義を作る・変える
 * - caution: 今ある行によっては失敗する、値が変わることがある
 * - danger: 行や列の値、表そのものを消す
 */
export type DdlEffectTone = 'info' | 'caution' | 'danger';

export interface DdlEffectLine {
  text: string;
  tone: DdlEffectTone;
  sourceSpan?: SourceSpan;
}

export interface DdlStatementEffect {
  /** 文の種類と対象（「CREATE TABLE users」など） */
  title: string;
  /** 文の作用の要約 */
  summary: string;
  /** 文の中で、いちばん重い説明の重さ */
  tone: DdlEffectTone;
  lines: DdlEffectLine[];
  sourceSpan: SourceSpan;
}

/**
 * DDL の文は実行の前と後で暗黙にコミットする。始めていたトランザクションも文の前に COMMIT したのと同じく確定する
 * （15.3.3 Statements That Cause an Implicit Commit）
 */
export const DDL_IMPLICIT_COMMIT_NOTE =
  'DDL の文は実行の前と後で自動でコミットします。始めていたトランザクションもその時点で確定するので、あとで ROLLBACK しても元に戻せません。';

export function tableLabel(name: DdlName): string {
  return name.schema ? `${name.schema}.${name.name}` : name.name;
}

function joinNames(names: readonly string[]): string {
  return names.join(', ');
}

function maxTone(lines: readonly DdlEffectLine[]): DdlEffectTone {
  if (lines.some((l) => l.tone === 'danger')) return 'danger';
  if (lines.some((l) => l.tone === 'caution')) return 'caution';
  return 'info';
}

export function describeDdlStatements(statements: readonly DdlStatement[]): DdlStatementEffect[] {
  // CHANGE・MODIFY で書き直す前の列の定義は、前の文を当てて求める（ddl-schema.ts）
  const { previousColumns, problems } = applyDdlStatements(statements);
  return statements.map((statement) => {
    const effect = describeStatement(statement, previousColumns);
    const found = problems.get(statement);
    if (!found) return effect;
    // MySQL がエラーにすると分かる文は、そのことを最初に出す
    const lines: DdlEffectLine[] = [
      ...found.map(({ message }) => ({ text: message, tone: 'caution' as const, sourceSpan: statement.sourceSpan })),
      ...effect.lines,
    ];
    // MySQL がエラーにする文は何も変えないので、行や表を消す文でも、注意の説明にする
    if (found.some((problem) => problem.fails)) {
      return { ...effect, summary: `MySQL がエラーにするので、この文を実行しても何も変わりません。下は、エラーにならなかったときの作用です。`, lines, tone: 'caution' };
    }
    return { ...effect, lines, tone: maxTone([...lines, { text: effect.summary, tone: effect.tone }]) };
  });
}

function describeStatement(statement: DdlStatement, previousColumns: ReadonlyMap<DdlAlterAction, DdlColumn>): DdlStatementEffect {
  const lines: DdlEffectLine[] = [];
  let title: string;
  let summary: string;
  // 要約そのものが行や表を消すことを言う文（DROP TABLE など）。要約と同じ文を説明の行に重ねて出さずに、重さだけを決める
  let summaryTone: DdlEffectTone = 'info';
  switch (statement.kind) {
    case 'createTable': {
      const table = tableLabel(statement.table);
      title = `CREATE ${statement.temporary ? 'TEMPORARY ' : ''}TABLE ${table}`;
      summary = createTableSummary(statement);
      lines.push(...createTableLines(statement));
      break;
    }
    case 'alterTable': {
      const table = tableLabel(statement.table);
      title = `ALTER TABLE ${table}`;
      summary =
        statement.actions.length === 0
          ? `表 ${table} を変えません（変更の指定がありません）。`
          : `表 ${table} の定義を変えます。`;
      lines.push(...alterTableLines(statement, previousColumns));
      break;
    }
    case 'createIndex': {
      const table = tableLabel(statement.table);
      title = `CREATE ${statement.index.kind === 'INDEX' ? '' : `${statement.index.kind} `}INDEX ${statement.index.name ?? ''}`.trim();
      summary = `表 ${table} に${spaced(indexLabel(statement.index))}を作ります（${keyPartsLabel(statement.index)}）。`;
      lines.push(...indexLines(statement.index, true));
      for (const option of statement.options) lines.push({ text: algorithmLockText(option), tone: 'info' });
      break;
    }
    case 'dropIndex': {
      const table = tableLabel(statement.table);
      title = `DROP INDEX ${statement.index.name}`;
      summary = `表 ${table} から索引 ${statement.index.name} を削除します。`;
      lines.push(...dropIndexLines(statement.index.name, statement.index.sourceSpan));
      for (const option of statement.options) lines.push({ text: algorithmLockText(option), tone: 'info' });
      break;
    }
    case 'dropTable': {
      const tables = joinNames(statement.tables.map(tableLabel));
      title = `DROP ${statement.temporary ? 'TEMPORARY ' : ''}TABLE ${tables}`;
      summary = `表 ${tables} を削除します。表の行もすべて失われます。`;
      summaryTone = 'danger';
      if (statement.ifExists) {
        lines.push({ text: 'IF EXISTS を書いたので、無い表があってもエラーにせず、警告だけを出します。', tone: 'info' });
      }
      if (statement.temporary) {
        lines.push({ text: 'TEMPORARY を書いたので、一時表だけを削除します。同じ名前の普通の表は削除しません。', tone: 'info' });
      }
      break;
    }
    case 'renameTable': {
      title = `RENAME TABLE ${joinNames(statement.renames.map((r) => tableLabel(r.from)))}`;
      summary = '表の名前を変えます。';
      for (const { from, to } of statement.renames) {
        lines.push({ text: `表 ${tableLabel(from)} の名前を ${tableLabel(to)} に変えます。`, tone: 'info' });
      }
      if (statement.renames.length > 1) {
        lines.push({ text: '書いた順に名前を変えます。どれかに失敗すると、すべて元の名前に戻します。', tone: 'info' });
      }
      break;
    }
    case 'truncateTable': {
      const table = tableLabel(statement.table);
      title = `TRUNCATE TABLE ${table}`;
      summary = `表 ${table} の行をすべて削除します。`;
      summaryTone = 'danger';
      lines.push(
        { text: 'AUTO_INCREMENT の値は最初の値に戻ります。', tone: 'caution' },
        {
          text: 'DELETE と違って、DELETE のトリガーは動きません。ほかの表から外部キーで参照されている InnoDB の表は、foreign_key_checks が 1 のときエラーになり、空にできません。',
          tone: 'info',
        },
      );
      break;
    }
    case 'createDatabase': {
      title = `CREATE DATABASE ${statement.name.name}`;
      summary = `データベース ${statement.name.name} を作ります。`;
      if (statement.ifNotExists) {
        lines.push({ text: 'IF NOT EXISTS を書いたので、同じ名前のデータベースがあれば、何もせずに警告だけを出します。', tone: 'info' });
      }
      for (const option of statement.options) {
        lines.push({ text: `${optionLabel(option.name)}を ${option.value} にします。`, tone: 'info', sourceSpan: option.sourceSpan });
      }
      break;
    }
    case 'dropDatabase': {
      title = `DROP DATABASE ${statement.name.name}`;
      summary = `データベース ${statement.name.name} を削除します。中の表と、表の行もすべて失われます。`;
      summaryTone = 'danger';
      if (statement.ifExists) {
        lines.push({ text: 'IF EXISTS を書いたので、データベースが無くてもエラーにせず、警告だけを出します。', tone: 'info' });
      }
      break;
    }
  }
  return { title, summary, tone: maxTone([...lines, { text: summary, tone: summaryTone }]), lines, sourceSpan: statement.sourceSpan };
}

// --- CREATE TABLE ---

function createTableSummary(statement: DdlCreateTable): string {
  const table = tableLabel(statement.table);
  if (statement.like) return `表 ${tableLabel(statement.like)} と同じ列と索引で、空の表 ${table} を作ります。`;
  if (statement.asQuery) {
    // 括弧の中だけに書いた列が先に並び、SELECT にもある列と SELECT だけの列がそのあとに並ぶ（15.1.20.4 CREATE TABLE ... SELECT Statement）
    return statement.columns.length > 0
      ? `表 ${table} を作り、SELECT の結果の行を入れます。表の列は、括弧の中だけに書いた列が先に並び、そのあとに SELECT の結果の列が並びます。`
      : `表 ${table} を作り、SELECT の結果の行を入れます。列は SELECT の結果から決まります。`;
  }
  const parts = [`列 ${statement.columns.length} 個`];
  const indexCount = statement.indexes.length;
  if (indexCount > 0) parts.push(`索引 ${indexCount} 個`);
  if (statement.foreignKeys.length > 0) parts.push(`外部キー ${statement.foreignKeys.length} 個`);
  if (statement.checks.length > 0) parts.push(`CHECK 制約 ${statement.checks.length} 個`);
  return `${statement.temporary ? '一時表' : '表'} ${table} を作ります（${parts.join('、')}）。`;
}

function createTableLines(statement: DdlCreateTable): DdlEffectLine[] {
  const lines: DdlEffectLine[] = [];
  if (statement.ifNotExists) {
    lines.push({ text: 'IF NOT EXISTS を書いたので、同じ名前の表があれば、何もせずに警告だけを出します。', tone: 'info' });
  }
  if (statement.temporary) {
    lines.push({
      text: '一時表は作った接続の中だけで使えます。接続を閉じると削除されます。',
      tone: 'info',
    });
  }
  if (statement.like) {
    lines.push({
      text: '元の表の外部キーは写しません。行も写しません。',
      tone: 'info',
      sourceSpan: statement.like.sourceSpan,
    });
  }
  if (statement.asQuery) {
    if (statement.asQuery.duplicate === 'IGNORE') {
      lines.push({ text: 'IGNORE を書いたので、一意の値が重なる行は入れずに飛ばします。', tone: 'caution', sourceSpan: statement.asQuery.sourceSpan });
    } else if (statement.asQuery.duplicate === 'REPLACE') {
      lines.push({ text: 'REPLACE を書いたので、一意の値が重なる行は、後の行で置き換えます。', tone: 'caution', sourceSpan: statement.asQuery.sourceSpan });
    }
  }
  const primary = statement.indexes.find((i) => i.kind === 'PRIMARY');
  if (primary) {
    lines.push({
      text: `主キーは${spaced(keyPartsSubject(primary, statement.columns))}です。主キーの列には NULL を入れられません。`,
      tone: 'info',
      sourceSpan: primary.sourceSpan,
    });
  }
  // 列に書いた CHECK は表の CHECK 制約にも入っているので、下の表の CHECK 制約の説明で 1 回だけ出す
  for (const column of statement.columns) lines.push(...columnLines(column, false));
  for (const index of statement.indexes) {
    if (index.kind !== 'PRIMARY') lines.push(...indexLines(index, false, statement.columns));
  }
  for (const foreignKey of statement.foreignKeys) lines.push(...foreignKeyLines(foreignKey));
  for (const check of statement.checks) lines.push(checkLine(check));
  if (statement.partition) {
    lines.push({
      text: `行を、${partitionMethodText(statement.partition.text)}パーティションに分けて置きます（${statement.partition.text}）。`,
      tone: 'info',
      sourceSpan: statement.partition.sourceSpan,
    });
  }
  return lines;
}

/**
 * 列の定義のうち、作用説明に出すもの（定義の表で分かる型や既定値は出さない）。
 * withChecks が false なら、列に書いた CHECK 制約の説明を出さない
 */
function columnLines(column: DdlColumn, withChecks = true): DdlEffectLine[] {
  const lines: DdlEffectLine[] = [];
  if (isAutoNumbered(column)) {
    lines.push({
      text: `列 ${column.name} には、値を入れずに行を足すと、自動で連番が入ります（AUTO_INCREMENT）。`,
      tone: 'info',
      sourceSpan: column.sourceSpan,
    });
  }
  if (column.generated) {
    lines.push({
      text: column.generated.stored
        ? `列 ${column.name} は生成列です。式 ${column.generated.expr} の値を、行を書き込むときに求めて保存します。値を直接入れることはできません。`
        : `列 ${column.name} は生成列です。式 ${column.generated.expr} の値を、行を読むときに求めます。値を直接入れることはできません。`,
      tone: 'info',
      sourceSpan: column.generated.sourceSpan,
    });
  }
  if (column.visible === false) {
    lines.push({
      text: `列 ${column.name} は見えない列です。SELECT * の結果に入りません。列の名前を書けば読めます。`,
      tone: 'info',
      sourceSpan: column.sourceSpan,
    });
  }
  if (column.onUpdate) {
    lines.push({
      text: `列 ${column.name} は、行を更新してほかの列の値が変わると、そのときの日時（${column.onUpdate.text}）に自動で変わります。`,
      tone: 'info',
      sourceSpan: column.onUpdate.sourceSpan,
    });
  }
  if (column.inlineReference) {
    // MySQL 8.4 は列に書いた REFERENCES を読み飛ばす（15.1.20.5。MySQL 8.4.13 の SHOW CREATE TABLE でも外部キーが無いことを確かめた）
    lines.push({
      text: `列 ${column.name} に書いた REFERENCES は、MySQL 8.4 では外部キーになりません（読み飛ばされます）。外部キーにするには、FOREIGN KEY (${column.name}) REFERENCES … と書きます。`,
      tone: 'caution',
      sourceSpan: column.inlineReference.sourceSpan,
    });
  }
  if (withChecks) for (const check of column.checks) lines.push(checkLine(check));
  return lines;
}

/** 値を入れずに行を足すと連番が入る列か（SERIAL と SERIAL DEFAULT VALUE も AUTO_INCREMENT になる。13.1.1 Numeric Data Type Syntax） */
export function isAutoNumbered(column: DdlColumn): boolean {
  return column.autoIncrement || column.serialDefaultValue || column.type.name === 'SERIAL';
}

/** NULL を入れられない列か。主キーの列と連番の列は、NOT NULL を書かなくても NOT NULL になる（MySQL 8.4 で確かめた） */
export function isNotNull(column: DdlColumn): boolean {
  return column.nullable === false || column.primaryKey || isAutoNumbered(column);
}

/** 型の別名と、MySQL が作る型（13.1 Numeric Data Type Syntax ほか。information_schema.COLUMNS で確かめた） */
const TYPE_ALIASES: Record<string, string> = {
  INT1: 'TINYINT', INT2: 'SMALLINT', INT3: 'MEDIUMINT', MIDDLEINT: 'MEDIUMINT', INTEGER: 'INT', INT4: 'INT', INT8: 'BIGINT',
  DEC: 'DECIMAL', NUMERIC: 'DECIMAL', FIXED: 'DECIMAL', FLOAT8: 'DOUBLE', 'DOUBLE PRECISION': 'DOUBLE',
  CHARACTER: 'CHAR', NCHAR: 'CHAR', 'NATIONAL CHAR': 'CHAR', 'NATIONAL CHARACTER': 'CHAR',
  VARCHARACTER: 'VARCHAR', NVARCHAR: 'VARCHAR', 'CHARACTER VARYING': 'VARCHAR', 'CHAR VARYING': 'VARCHAR', 'NCHAR VARYING': 'VARCHAR',
  'NCHAR VARCHAR': 'VARCHAR', 'NATIONAL VARCHAR': 'VARCHAR', 'NATIONAL CHAR VARYING': 'VARCHAR', 'NATIONAL CHARACTER VARYING': 'VARCHAR',
  LONG: 'MEDIUMTEXT', 'LONG VARCHAR': 'MEDIUMTEXT', 'LONG VARBINARY': 'MEDIUMBLOB',
};

/** 文字セット binary の文字列の型は、バイト列の型になる */
const BINARY_CHARSET_TYPES: Record<string, string> = {
  CHAR: 'BINARY', VARCHAR: 'VARBINARY', TINYTEXT: 'TINYBLOB', TEXT: 'BLOB', MEDIUMTEXT: 'MEDIUMBLOB', LONGTEXT: 'LONGBLOB',
};

/** 1 文字の最大のバイト数（文字セットを書いた TEXT(n) の型を決めるのに使う） */
const LOB_CHARSET_BYTES: Record<string, number> = { utf8mb4: 4, utf8mb3: 3, utf8: 3, latin1: 1, ascii: 1, binary: 1, ucs2: 2, utf16: 4, utf32: 4 };

/**
 * 長さを書いた TEXT(n)・BLOB(n) は、n バイト（TEXT は n 文字分のバイト）が入る最も小さい型になる（13.3.4 The BLOB and TEXT Types。
 * MySQL 8.4.13 で確かめた）。文字セットが分からない TEXT(n) は決められないので undefined
 */
function sizedLobType(base: 'TEXT' | 'BLOB' | string, length: number, charset: string | undefined): string | undefined {
  if (!Number.isFinite(length)) return undefined;
  const lower = charset?.toLowerCase();
  const blob = base === 'BLOB' || lower === 'binary';
  const perChar = blob ? 1 : lower === undefined ? undefined : LOB_CHARSET_BYTES[lower];
  if (perChar === undefined) return undefined;
  const bytes = length * perChar;
  const size = bytes <= 255 ? 'TINY' : bytes <= 65535 ? '' : bytes <= 16777215 ? 'MEDIUM' : 'LONG';
  return `${size}${blob ? 'BLOB' : 'TEXT'}`;
}

/**
 * 書いた型と違う型で MySQL が列を作るとき、その型（BOOL なら TINYINT(1)、VARCHAR(10) CHARACTER SET binary なら VARBINARY(10) など）。
 * 同じなら undefined。REAL（sql_mode で DOUBLE か FLOAT になる）と、文字セットを書かなかった TEXT(n) は扱わない
 */
export function storedTypeLabel(type: DdlDataType): string | undefined {
  const { name, params } = type;
  if (name === 'BOOL' || name === 'BOOLEAN') return 'TINYINT(1)';
  if (name === 'SERIAL') return 'BIGINT UNSIGNED';
  // YEAR(4) の幅と、YEAR の UNSIGNED・ZEROFILL は残らない（MySQL 8.4.13 の information_schema で確かめた）
  if (name === 'YEAR') return type.text.toUpperCase() === 'YEAR' ? undefined : 'YEAR';
  if (name === 'FLOAT4') return params.length === 0 ? 'FLOAT' : undefined;
  let base = TYPE_ALIASES[name] ?? name;
  if ((base === 'TEXT' || base === 'BLOB') && params.length > 0) return sizedLobType(base, Number(params[0]), type.charset);
  if (type.charset?.toLowerCase() === 'binary') base = BINARY_CHARSET_TYPES[base] ?? base;
  let args = params;
  if (base === 'DECIMAL') args = [params[0] ?? '10', params[1] ?? '0'];
  else if ((base === 'CHAR' || base === 'BINARY') && params.length === 0) args = ['1'];
  // 整数の表示幅（INT(11) の 11）は MySQL 8.4 では ZEROFILL のときしか残らない。別名を書いたときだけ伝えるので、幅は付けない
  else if (['TINYINT', 'SMALLINT', 'MEDIUMINT', 'INT', 'BIGINT'].includes(base) && base !== name && !type.zerofill) args = [];
  else if (base === 'MEDIUMTEXT' || base === 'MEDIUMBLOB') args = [];
  const stored = args.length > 0 ? `${base}(${args.join(',')})` : base;
  const written = params.length > 0 ? `${name}(${params.join(',')})` : name;
  return stored === written ? undefined : stored;
}

export function indexLabel(index: DdlIndex): string {
  const name = index.name ? ` ${index.name}` : '';
  switch (index.kind) {
    case 'PRIMARY':
      return '主キー';
    case 'UNIQUE':
      return `一意索引${name}`;
    case 'FULLTEXT':
      return `全文索引${name}`;
    case 'SPATIAL':
      return `空間索引${name}`;
    default:
      return `索引${name}`;
  }
}

/** 名前で終わる語句のあとに助詞を続けるときに、間に空白を入れる（「索引 idx_a を」） */
function spaced(label: string): string {
  return /[^\u3000-\u9fff\uff00-\uffef]$/.test(label) ? `${label} ` : label;
}

export function keyPartsLabel(index: DdlIndex): string {
  return joinNames(
    index.parts.map((part) => {
      let text = part.column ?? `(${part.expr})`;
      if (part.length) text += `(${part.length})`;
      if (part.order === 'DESC') text += ' DESC';
      return text;
    }),
  );
}

/**
 * 索引の列を文で言う（「列 email の先頭 20 文字と列 name」）。並び順の DESC は値の重なりに関わらないので書かない。
 * 長さの単位は文字列の型なら文字、バイナリの型ならバイト（15.1.15 CREATE INDEX の Column Prefix Key Parts）。
 * columns が無いか列が見つからないときは、両方を書く
 */
function keyPartsPhrase(index: DdlIndex, columns?: readonly DdlColumn[]): string {
  return index.parts
    .map((part) => {
      if (!part.column) return `式 (${part.expr})`;
      if (!part.length) return `列 ${part.column}`;
      const column = columns?.find((c) => c.name.toLowerCase() === part.column?.toLowerCase());
      const unit = !column
        ? '文字（バイナリの型ではバイト）'
        : column.type.textual && column.type.charset !== 'binary'
          ? '文字'
          : 'バイト';
      return `列 ${part.column} の先頭 ${part.length} ${unit}`;
    })
    .map((text, i, all) => (i < all.length - 1 ? `${spaced(text)}と` : text))
    .join('');
}

/** 「列 a」「列 a と列 b の組み合わせ」 */
function keyPartsSubject(index: DdlIndex, columns?: readonly DdlColumn[]): string {
  const phrase = keyPartsPhrase(index, columns);
  return index.parts.length > 1 ? `${spaced(phrase)}の組み合わせ` : phrase;
}

/** 索引の説明。onExistingRows が true なら、今ある行で失敗することにも触れる。columns は長さの単位を決めるための表の列 */
function indexLines(index: DdlIndex, onExistingRows: boolean, columns?: readonly DdlColumn[]): DdlEffectLine[] {
  const lines: DdlEffectLine[] = [];
  const subject = keyPartsSubject(index, columns);
  if (index.kind === 'UNIQUE') {
    // NULL を含む行は、一意索引の値が重なっても入れられる（15.1.15 CREATE INDEX の Unique Indexes）
    lines.push({
      text: `${spaced(subject)}が同じ行は、2 行以上入れられません。NULL を含む行は何行でも入れられます。`,
      tone: onExistingRows ? 'caution' : 'info',
      sourceSpan: index.sourceSpan,
    });
    if (onExistingRows) {
      lines.push({ text: '今ある行に値の同じ行があると、エラーになり、索引を作れません。', tone: 'caution', sourceSpan: index.sourceSpan });
    }
  } else if (index.kind === 'PRIMARY' && onExistingRows) {
    lines.push({
      text: `${spaced(subject)}が主キーになります。今ある行に値の同じ行や NULL があると、エラーになります。`,
      tone: 'caution',
      sourceSpan: index.sourceSpan,
    });
  } else if (index.kind === 'FULLTEXT') {
    lines.push({ text: `${spaced(keyPartsPhrase(index, columns))}を MATCH … AGAINST で検索できるようになります。`, tone: 'info', sourceSpan: index.sourceSpan });
  }
  if (index.visible === false) {
    lines.push({
      text: `${spaced(indexLabel(index))}は見えない索引です。行を変えると索引も更新しますが、検索には使いません。${
        index.kind === 'UNIQUE' ? '値が同じ行を入れられないことは変わりません。' : ''
      }`,
      tone: 'info',
      sourceSpan: index.sourceSpan,
    });
  }
  return lines;
}

function dropIndexLines(name: string, sourceSpan: SourceSpan): DdlEffectLine[] {
  return [
    {
      text: `索引 ${name} を削除します。行は消えませんが、この索引を使っていた検索は遅くなることがあります。一意索引なら、値の重なる行を入れられるようになります。`,
      tone: 'caution',
      sourceSpan,
    },
  ];
}

/**
 * 参照先の行を削除・更新したときの動作の説明。parent は参照先の表、parentColumns は参照先の列、columns はこの表の列。
 * InnoDB は SET DEFAULT の動作をしない。MySQL 8.4.13 では表を作れ、参照先の行の削除と更新は RESTRICT と同じくエラーになった
 */
function referenceActionText(
  event: 'delete' | 'update',
  action: DdlReferenceAction,
  parent: string,
  parentColumns: string,
  columns: string,
): string {
  const rows = `${parent} の行`;
  const values = `${parent} の${parentColumns}の値`;
  const restrict =
    event === 'delete'
      ? `${rows}は、その行を参照する行がこの表にあると、削除できません。`
      : `${values}は、その値を参照する行がこの表にあると、変えられません。`;
  switch (action) {
    case 'CASCADE':
      return event === 'delete'
        ? `${rows}を削除すると、その行を参照するこの表の行も削除します。`
        : `${values}を変えると、その値を参照するこの表の列 ${columns} も同じ値に変えます。`;
    case 'SET NULL':
      return event === 'delete'
        ? `${rows}を削除すると、その行を参照するこの表の行の列 ${columns} を NULL にします。`
        : `${values}を変えると、その値を参照するこの表の列 ${columns} を NULL にします。`;
    case 'SET DEFAULT':
      return `InnoDB は SET DEFAULT の動作をしないので、RESTRICT と同じになります。${restrict}`;
    default:
      return restrict;
  }
}

export function referenceLabel(reference: DdlReference): string {
  const columns = reference.columns.length > 0 ? ` の ${joinNames(reference.columns)}` : '';
  return `表 ${tableLabel(reference.table)}${columns}`;
}

/** 書いた ON DELETE・ON UPDATE。書いていなければ、既定の NO ACTION になることを書く */
function referenceActionNote(event: 'delete' | 'update', action: DdlReferenceAction | undefined): string {
  const clause = event === 'delete' ? 'ON DELETE' : 'ON UPDATE';
  return action ? `（${clause} ${action}）` : `（${clause} を書いていないので、既定の NO ACTION。InnoDB では RESTRICT と同じ）`;
}

function foreignKeyLines(foreignKey: DdlForeignKey, onExistingRows = false): DdlEffectLine[] {
  const { reference } = foreignKey;
  const parent = `表 ${tableLabel(reference.table)}`;
  const parentColumns = reference.columns.length > 0 ? `列 ${joinNames(reference.columns)} ` : '参照先の列';
  const columns = joinNames(foreignKey.columns);
  const actionText = (event: 'delete' | 'update', action: DdlReferenceAction | undefined) =>
    `${referenceActionText(event, action ?? 'NO ACTION', parent, parentColumns, columns)}${referenceActionNote(event, action)}`;
  const name = foreignKey.constraintName ?? foreignKey.indexName;
  const lines: DdlEffectLine[] = [
    {
      text: `外部キー${name ? ` ${name}` : ''}: 列 ${joinNames(foreignKey.columns)} には、${referenceLabel(reference)} にある値か NULL だけを入れられます。`,
      tone: onExistingRows ? 'caution' : 'info',
      sourceSpan: foreignKey.sourceSpan,
    },
    {
      text: `削除: ${actionText('delete', reference.onDelete)}`,
      tone: reference.onDelete === 'CASCADE' || reference.onDelete === 'SET NULL' ? 'caution' : 'info',
      sourceSpan: reference.sourceSpan,
    },
    {
      text: `更新: ${actionText('update', reference.onUpdate)}`,
      tone: reference.onUpdate === 'CASCADE' || reference.onUpdate === 'SET NULL' ? 'caution' : 'info',
      sourceSpan: reference.sourceSpan,
    },
  ];
  if (onExistingRows) {
    lines.push({
      text: `今ある行に、${referenceLabel(reference)} に無い値があると、エラーになり、外部キーを作れません（foreign_key_checks が 0 のときは確かめません）。`,
      tone: 'caution',
      sourceSpan: foreignKey.sourceSpan,
    });
  }
  return lines;
}

function checkLine(check: DdlCheck, onExistingRows = false): DdlEffectLine {
  const name = check.name ? ` ${check.name}` : '';
  if (!check.enforced) {
    return {
      text: `CHECK 制約${name} (${check.expr}) を作りますが、NOT ENFORCED なので確かめません。`,
      tone: 'info',
      sourceSpan: check.sourceSpan,
    };
  }
  // 条件が FALSE になる行だけが違反になる。NULL（UNKNOWN）の行は入れられる（15.1.20.6、MySQL 8.4.13 で確かめた）
  return {
    text: `CHECK 制約${name}: 条件 ${check.expr} が偽になる行は入れられません。条件が NULL になる行は入れられます。${
      onExistingRows ? '今ある行に条件を満たさない行があると、エラーになります。' : ''
    }`,
    tone: onExistingRows ? 'caution' : 'info',
    sourceSpan: check.sourceSpan,
  };
}

// --- ALTER TABLE ---

function positionText(position: DdlColumnPosition | undefined): string {
  if (!position) return '';
  return 'first' in position ? '先頭に' : `列 ${position.after.name} の後ろに`;
}

/** MODIFY と CHANGE は列の定義を置き換える。書かなかった属性は引き継がない（15.1.9 ALTER TABLE の CHANGE, MODIFY, and RENAME COLUMN） */
const REDEFINE_NOTE =
  '書いた定義で列を置き換えます。もとの定義にあって書かなかった NOT NULL・DEFAULT・COMMENT・AUTO_INCREMENT などはなくなります（索引は残ります）。';

/** 型を変えるときの注意 */
const TYPE_CHANGE_NOTE =
  '今ある値が新しい型に合わないと、厳格モード（sql_mode の STRICT_TRANS_TABLES など）ではエラーになり、そうでなければ値が切り詰められて変わります。';

function alterTableLines(statement: DdlAlterTable, previousColumns: ReadonlyMap<DdlAlterAction, DdlColumn>): DdlEffectLine[] {
  return statement.actions.flatMap((action) => {
    const previous = previousColumns.get(action);
    if (previous && (action.kind === 'changeColumn' || action.kind === 'modifyColumn')) return redefineLines(action, previous);
    return alterActionLines(action);
  });
}

/**
 * CHANGE・MODIFY で、書き直す前の列の定義が分かるとき（この SQL で作った表）の説明。
 * 型が変わるかと、もとの定義にあって書かなかったのでなくなる属性を、具体的に示す
 */
function redefineLines(
  action: Extract<DdlAlterAction, { kind: 'changeColumn' | 'modifyColumn' }>,
  previous: DdlColumn,
): DdlEffectLine[] {
  const { column } = action;
  const span = action.sourceSpan;
  const renamed = action.kind === 'changeColumn' && action.oldName.name !== column.name;
  const where = positionText(action.position);
  const typeChanged = typeKey(previous.type) !== typeKey(column.type);
  const changes = [
    renamed ? `名前を ${column.name} に` : '',
    typeChanged ? `型を ${previous.type.text} から ${column.type.text} に` : '',
  ].filter((text) => text !== '');
  const head = changes.length > 0 ? `列 ${previous.name} の${changes.join('、')}変えます` : `列 ${previous.name} の定義を書き直します（型は ${column.type.text} のままです）`;
  const lines: DdlEffectLine[] = [
    { text: `${head}${where ? `。列の場所を${where}移します` : ''}。`, tone: 'caution', sourceSpan: span },
  ];
  const lost = lostAttributes(previous, column);
  if (lost.length > 0) {
    lines.push({
      text: `もとの定義にあった ${lost.join('・')} は、書いていないのでなくなります（索引は残ります）。`,
      tone: 'caution',
      sourceSpan: span,
    });
  }
  if (typeChanged) lines.push({ text: TYPE_CHANGE_NOTE, tone: 'caution', sourceSpan: column.type.sourceSpan });
  return lines;
}

/**
 * 型が同じかを比べるための文字列。大文字と小文字、別名（INTEGER と INT）、整数の表示幅（INT(11) の 11）の違いは、
 * MySQL が作る型を変えないので除く。文字セットは、書いたものどうしを比べる
 */
function typeKey(type: DdlDataType): string {
  const written = type.params.length > 0 ? `${type.name}(${type.params.join(',')})` : type.name;
  const stored = storedTypeLabel(type) ?? written;
  const charset = type.charset?.toLowerCase();
  return JSON.stringify([
    type.zerofill ? stored : stored.replace(/^(TINYINT|SMALLINT|MEDIUMINT|INT|BIGINT)\(\d+\)$/, '$1'),
    type.unsigned && !stored.endsWith('UNSIGNED') ? 'UNSIGNED' : '',
    type.zerofill,
    type.values ?? [],
    charset === 'binary' ? '' : charset === 'utf8' ? 'utf8mb3' : (charset ?? ''),
    type.binary ?? false,
  ]);
}

/** もとの列の定義にあって、書き直した定義に書かなかったので、なくなる属性 */
function lostAttributes(previous: DdlColumn, column: DdlColumn): string[] {
  const lost: string[] = [];
  if (previous.generated && !column.generated) lost.push(`生成列の式 (${previous.generated.expr})`);
  // 主キーの列は書かなくても NOT NULL のまま（主キーは索引なので残る）
  if (previous.nullable === false && column.nullable !== false && !previous.primaryKey) lost.push('NOT NULL');
  if (previous.default && !column.default) lost.push(`DEFAULT ${previous.default.text}`);
  if (previous.onUpdate && !column.onUpdate) lost.push(`ON UPDATE ${previous.onUpdate.text}`);
  if (isAutoNumbered(previous) && !isAutoNumbered(column)) lost.push('AUTO_INCREMENT');
  if (previous.comment !== undefined && column.comment === undefined) lost.push(`COMMENT '${previous.comment}'`);
  if (previous.type.charset && !column.type.charset) lost.push(`CHARACTER SET ${previous.type.charset}`);
  if (previous.collate && !column.collate) lost.push(`COLLATE ${previous.collate}`);
  if (previous.visible === false && column.visible !== false) lost.push('INVISIBLE');
  if (previous.srid && !column.srid) lost.push(`SRID ${previous.srid}`);
  return lost;
}

function alterActionLines(action: DdlAlterAction): DdlEffectLine[] {
  const span = action.sourceSpan;
  switch (action.kind) {
    case 'addColumn': {
      const { column } = action;
      const where = positionText(action.position) || '最後に';
      const lines: DdlEffectLine[] = [
        { text: `列 ${column.name}（${column.type.text}）を${where}足します。`, tone: 'info', sourceSpan: span },
      ];
      if (column.default) {
        lines.push({ text: `今ある行の列 ${column.name} には、既定値 ${column.default.text} が入ります。`, tone: 'info', sourceSpan: span });
      } else if (isNotNull(column) && !isAutoNumbered(column) && !column.generated) {
        // NOT NULL で既定値の無い列を足すと、今ある行には型の暗黙の既定値が入る（MySQL 8.4.13 で INT は 0、VARCHAR は空文字列。
        // DATETIME は既定の sql_mode では '0000-00-00 00:00:00' が入れられずエラー）
        lines.push({
          text: `列 ${column.name} は NOT NULL で既定値がないので、今ある行には型の暗黙の既定値（数値は 0、文字列は空文字列）が入ります。日付と時刻の型では、sql_mode によってエラーになります。`,
          tone: 'caution',
          sourceSpan: span,
        });
      } else if (!column.generated && !isAutoNumbered(column)) {
        lines.push({ text: `今ある行の列 ${column.name} は NULL になります。`, tone: 'info', sourceSpan: span });
      }
      lines.push(...columnLines(column));
      if (column.primaryKey || column.unique || column.serialDefaultValue || column.type.name === 'SERIAL') {
        // 連番の列は、今ある行にも違う値が入るので、値は重ならない
        const auto = isAutoNumbered(column);
        lines.push({
          text: `列 ${column.name} に${column.primaryKey ? '主キー' : '一意索引'}を作ります。${auto ? '今ある行にも連番が入ります。' : '今ある行で値が重なると、エラーになります。'}`,
          tone: auto ? 'info' : 'caution',
          sourceSpan: span,
        });
      }
      return lines;
    }
    case 'addIndex': {
      const { index } = action;
      return [
        { text: `${spaced(indexLabel(index))}を作ります（${keyPartsLabel(index)}）。`, tone: 'info', sourceSpan: span },
        ...indexLines(index, true),
      ];
    }
    case 'addForeignKey':
      return foreignKeyLines(action.foreignKey, true);
    case 'addCheck':
      return [checkLine(action.check, true)];
    case 'dropColumn':
      return [
        {
          text: `列 ${action.column.name} を削除します。列の値はすべて失われます。この列を使う索引からも列を外し、索引の列が無くなれば索引も削除します。`,
          tone: 'danger',
          sourceSpan: span,
        },
      ];
    case 'dropIndex':
      return dropIndexLines(action.index.name, span);
    case 'dropPrimaryKey':
      return [{ text: '主キーを削除します。行は消えません。', tone: 'caution', sourceSpan: span }];
    case 'dropForeignKey':
      return [
        {
          text: `外部キー ${action.name.name} を削除します。外部キーのために作られた索引は残ります。`,
          tone: 'info',
          sourceSpan: span,
        },
      ];
    case 'dropCheck':
      return [
        {
          text: action.constraint
            ? `制約 ${action.name.name}（CHECK 制約か外部キーか一意索引）を削除します。`
            : `CHECK 制約 ${action.name.name} を削除します。`,
          tone: 'info',
          sourceSpan: span,
        },
      ];
    case 'alterCheck':
      return [
        {
          text: action.enforced
            ? `CHECK 制約 ${action.name.name} を確かめるようにします。今ある行に条件を満たさない行があると、エラーになります。`
            : `CHECK 制約 ${action.name.name} を確かめないようにします。`,
          tone: action.enforced ? 'caution' : 'info',
          sourceSpan: span,
        },
      ];
    case 'setDefault':
      return [
        {
          text: `列 ${action.column.name} の既定値を ${action.value.text} にします。今ある行の値は変わりません。`,
          tone: 'info',
          sourceSpan: span,
        },
      ];
    case 'dropDefault':
      return [
        {
          text: `列 ${action.column.name} の既定値をなくします。今ある行の値は変わりません。`,
          tone: 'info',
          sourceSpan: span,
        },
      ];
    case 'setColumnVisibility':
      return [
        {
          text: action.visible
            ? `列 ${action.column.name} を見える列にします。SELECT * の結果に入るようになります。`
            : `列 ${action.column.name} を見えない列にします。SELECT * の結果に入らなくなります。`,
          tone: 'info',
          sourceSpan: span,
        },
      ];
    case 'setIndexVisibility':
      return [
        {
          text: action.visible
            ? `索引 ${action.index.name} を見える索引にします。検索に使われるようになります。`
            : `索引 ${action.index.name} を見えない索引にします。行を変えると索引も更新しますが、検索には使わなくなります。索引を削除する前に、無くても検索が遅くならないかを確かめるときに便利です。`,
          tone: 'info',
          sourceSpan: span,
        },
      ];
    case 'changeColumn': {
      const { column, oldName } = action;
      const renamed = oldName.name !== column.name;
      const where = positionText(action.position);
      return [
        {
          text: `列 ${oldName.name} を${renamed ? `、名前 ${column.name}、` : ''}型 ${column.type.text} の列に変えます${where ? `。列の場所を${where}移します` : ''}。`,
          tone: 'caution',
          sourceSpan: span,
        },
        { text: REDEFINE_NOTE, tone: 'caution', sourceSpan: span },
        { text: TYPE_CHANGE_NOTE, tone: 'caution', sourceSpan: column.type.sourceSpan },
      ];
    }
    case 'modifyColumn': {
      const { column } = action;
      const where = positionText(action.position);
      return [
        {
          text: `列 ${column.name} を型 ${column.type.text} の列に変えます${where ? `。列の場所を${where}移します` : ''}。`,
          tone: 'caution',
          sourceSpan: span,
        },
        { text: REDEFINE_NOTE, tone: 'caution', sourceSpan: span },
        { text: TYPE_CHANGE_NOTE, tone: 'caution', sourceSpan: column.type.sourceSpan },
      ];
    }
    case 'renameColumn':
      return [
        {
          text: `列 ${action.oldName.name} の名前を ${action.newName.name} に変えます。値と定義は変わりません。この列を使うビューとストアドプログラムは書き換わりません。`,
          tone: 'caution',
          sourceSpan: span,
        },
      ];
    case 'renameIndex':
      return [{ text: `索引 ${action.oldName.name} の名前を ${action.newName.name} に変えます。`, tone: 'info', sourceSpan: span }];
    case 'renameTable':
      return [{ text: `表の名前を ${tableLabel(action.newName)} に変えます。`, tone: 'info', sourceSpan: span }];
    case 'convertCharset':
      return [
        {
          text: `文字列の列（CHAR・VARCHAR・TEXT など）をすべて、文字セット ${action.charset}${
            action.collate ? `・照合順序 ${action.collate}` : ''
          } に変え、今ある値も変換します。表の既定の文字セットも変わります。`,
          tone: 'caution',
          sourceSpan: span,
        },
        {
          text: '新しい文字セットで表せない文字は、変換できずにエラーになるか、別の文字に置き換わります。TEXT の列は、長さが足りなくなると MEDIUMTEXT などの大きな型に変わります。',
          tone: 'caution',
          sourceSpan: span,
        },
      ];
    case 'tableOptions':
      return action.options.map((option) => ({
        text:
          option.name === 'START TRANSACTION'
            ? 'START TRANSACTION を指定します。'
            : `${optionLabel(option.name)}を ${option.value} にします。${tableOptionNote(option.name)}`,
        tone: option.name === 'ENGINE' ? 'caution' : 'info',
        sourceSpan: option.sourceSpan,
      }));
    case 'keys':
      return [
        {
          text: action.enable
            ? '一意でない索引の更新を再び始め、索引を作り直します（MyISAM の表だけ。InnoDB では警告が出て、何もしません）。'
            : '一意でない索引の更新を止めます（MyISAM の表だけ。InnoDB では警告が出て、何もしません）。',
          tone: 'info',
          sourceSpan: span,
        },
      ];
    case 'tablespace':
      return [
        action.discard
          ? {
              text: '表のデータファイル（.ibd）を削除します。行はすべて読めなくなります。IMPORT TABLESPACE で別のファイルを入れるための操作です。',
              tone: 'danger',
              sourceSpan: span,
            }
          : { text: 'データファイル（.ibd）を表に取り込みます。', tone: 'info', sourceSpan: span },
      ];
    case 'force':
      return [{ text: '表を作り直します。定義は変わりません。', tone: 'info', sourceSpan: span }];
    // MySQL 8.4 リファレンス 15.1.9 ALTER TABLE の SECONDARY_LOAD・SECONDARY_UNLOAD と、HeatWave の「Loading Data」。
    // 二次エンジンの側のデータを読み込むか取り除く操作で、InnoDB の表の行は変えない
    case 'secondaryLoad':
      return [
        {
          text: action.load
            ? 'SECONDARY_ENGINE に指定した二次エンジン（HeatWave など）に、表のデータを読み込みます。表の行は変わりません。'
            : '二次エンジンから表のデータを取り除きます。表の行は変わりません。',
          tone: 'info',
          sourceSpan: span,
        },
      ];
    case 'orderBy':
      return [
        {
          text: `行を ${joinNames(action.columns.map(({ name, order }) => (order ? `${name} ${order}` : name)))} の順に並べて表を作り直します。このあと行を足したり消したりすると、この順は保たれません。主キーのある InnoDB の表では、行は主キーの順に並ぶので、この指定は効きません。`,
          tone: 'info',
          sourceSpan: span,
        },
      ];
    case 'validation':
      return [
        {
          text: action.withValidation
            ? 'パーティションを入れ替えるときに、行がパーティションの範囲に合うかを確かめます。'
            : 'パーティションを入れ替えるときに、行がパーティションの範囲に合うかを確かめません。',
          tone: 'info',
          sourceSpan: span,
        },
      ];
    case 'algorithm':
    case 'lock':
      return [{ text: algorithmLockText(`${action.kind.toUpperCase()}=${action.value}`), tone: 'info', sourceSpan: span }];
    case 'partition':
      return [partitionLine(action.operation, action.text, span)];
  }
}

/** 表とデータベースのオプションの呼び名（MySQL 8.4 リファレンス 15.1.20 CREATE TABLE の table_option） */
const OPTION_LABELS: Record<string, string> = {
  ENGINE: 'ストレージエンジン',
  COMMENT: '表のコメント',
  'CHARACTER SET': '既定の文字セット',
  COLLATE: '既定の照合順序',
  AUTO_INCREMENT: '次に足す行の連番',
  ROW_FORMAT: '行の形式',
  KEY_BLOCK_SIZE: '索引のブロックの大きさ',
  COMPRESSION: '圧縮のやり方',
  ENCRYPTION: '暗号化',
  TABLESPACE: '置く表領域',
  AUTOEXTEND_SIZE: '表領域を広げるときの大きさ',
  MAX_ROWS: '見込みの最大の行数',
  MIN_ROWS: '見込みの最小の行数',
  AVG_ROW_LENGTH: '見込みの行の平均の長さ',
  STATS_PERSISTENT: '統計をディスクに保存するか',
  STATS_AUTO_RECALC: '統計を自動で取り直すか',
  STATS_SAMPLE_PAGES: '統計を取るときに調べるページの数',
  SECONDARY_ENGINE: '二次エンジン',
};

/** 「ストレージエンジン（ENGINE）」。呼び名が無いオプションは名前だけ */
function optionLabel(name: string): string {
  const label = OPTION_LABELS[name];
  return label ? `${label}（${name}）` : `${name} `;
}

function tableOptionNote(name: string): string {
  if (name === 'ENGINE') return '表を作り直して行を写すので、大きな表では時間がかかります。';
  if (name === 'AUTO_INCREMENT') return '今ある最大値以下の値なら、最大値 + 1 から始まります。';
  if (name === 'CHARACTER SET' || name === 'COLLATE') return '今ある列の文字セットは変わりません。このあと足す列の既定になります。';
  return '';
}

function algorithmLockText(option: string): string {
  const [key, value] = option.split('=');
  if (key === 'ALGORITHM') {
    const texts: Record<string, string> = {
      INSTANT: '表を作り直さず、定義だけを変えます。できない変更ならエラーになります。',
      INPLACE: '表の写しを作らずに変えます（変更によっては、その場で作り直します）。できない変更ならエラーになります。',
      COPY: '表の写しを作り、行を写して入れ替えます。',
      DEFAULT: 'MySQL が選んだやり方で変えます。',
    };
    return `ALGORITHM=${value}: ${texts[value ?? ''] ?? ''}`;
  }
  const texts: Record<string, string> = {
    NONE: '変えている間も、ほかの接続が表を読み書きできます。できない変更ならエラーになります。',
    SHARED: '変えている間、ほかの接続は表を読めますが、書けません。表の名前の変更のように、読ませたままではできない変更なら、エラーになります。',
    EXCLUSIVE: '変えている間、ほかの接続は表を読むことも書くこともできません。',
    DEFAULT: 'できるだけほかの接続を止めないやり方で変えます。',
  };
  return `LOCK=${value}: ${texts[value ?? ''] ?? ''}`;
}

/**
 * PARTITION BY の分け方（MySQL 8.4 リファレンス 26.2 Partitioning Types）。
 * RANGE は値の範囲、LIST は値の一覧、HASH は式の値、KEY は列の値から MySQL のハッシュ関数で、行を置くパーティションを決める
 */
function partitionMethodText(text: string): string {
  const method = /^PARTITION\s+BY\s+(?:LINEAR\s+)?(RANGE|LIST|HASH|KEY)\b/i.exec(text)?.[1]?.toUpperCase();
  switch (method) {
    case 'RANGE':
      return '値の範囲ごとに';
    case 'LIST':
      return '値の一覧ごとに';
    case 'HASH':
      return '式の値から計算して';
    case 'KEY':
      return '列の値から MySQL が計算して';
    default:
      return '';
  }
}

/** 「DROP PARTITION p0, p1」の後ろのパーティションの名前。ALL ならすべてのパーティション */
function partitionNames(operation: string, text: string): string {
  const names = text
    .slice(operation.length)
    .replace(/\s+TABLESPACE\s*$/i, '')
    .trim();
  return /^ALL$/i.test(names) ? 'すべてのパーティション' : spaced(`パーティション ${names}`);
}

function partitionLine(operation: string, text: string, sourceSpan: SourceSpan): DdlEffectLine {
  switch (operation) {
    case 'DROP PARTITION':
      return { text: `${partitionNames(operation, text)}を削除します。中の行もすべて失われます。`, tone: 'danger', sourceSpan };
    case 'TRUNCATE PARTITION':
      return { text: `${partitionNames(operation, text)}の行をすべて削除します。`, tone: 'danger', sourceSpan };
    case 'DISCARD PARTITION':
      return {
        text: `${partitionNames(operation, text)}のデータファイル（.ibd）を削除します。中の行は読めなくなります。`,
        tone: 'danger',
        sourceSpan,
      };
    case 'IMPORT PARTITION':
      return { text: `${partitionNames(operation, text)}に、データファイル（.ibd）を取り込みます。`, tone: 'info', sourceSpan };
    case 'REMOVE PARTITIONING':
      return { text: 'パーティションをやめ、行を 1 つの表にまとめます。行は消えません。', tone: 'info', sourceSpan };
    case 'COALESCE PARTITION': {
      const count = text.slice(operation.length).trim();
      return {
        text: `パーティションを ${count} 個減らします。減らしたパーティションの行は、残りのパーティションに移ります。`,
        tone: 'info',
        sourceSpan,
      };
    }
    case 'EXCHANGE PARTITION': {
      const match = /^EXCHANGE\s+PARTITION\s+(\S+)\s+WITH\s+TABLE\s+(\S+)/i.exec(text);
      return {
        text: match
          ? `パーティション ${match[1]} の行と、表 ${match[2]} の行を入れ替えます。`
          : `パーティションの行と、別の表の行を入れ替えます（${text}）。`,
        tone: 'caution',
        sourceSpan,
      };
    }
    case 'ADD PARTITION':
      return { text: `パーティションを足します（${text}）。`, tone: 'info', sourceSpan };
    case 'REORGANIZE PARTITION': {
      const match = /^REORGANIZE\s+PARTITION\s+(.+?)\s+INTO\b/i.exec(text);
      return {
        text: match
          ? `パーティション ${match[1]} を、INTO の後ろに書いたパーティションに分け直します。行は新しいパーティションに移ります（${text}）。`
          : `パーティションを作り直します（${text}）。`,
        tone: 'info',
        sourceSpan,
      };
    }
    case 'ANALYZE PARTITION':
      return { text: `${partitionNames(operation, text)}の統計を取り直します。行は変わりません。`, tone: 'info', sourceSpan };
    case 'CHECK PARTITION':
      return { text: `${partitionNames(operation, text)}に壊れたところが無いかを調べます。行は変わりません。`, tone: 'info', sourceSpan };
    case 'OPTIMIZE PARTITION':
      return { text: `${partitionNames(operation, text)}を作り直して、使っていない領域を詰めます。`, tone: 'info', sourceSpan };
    case 'REBUILD PARTITION':
      return { text: `${partitionNames(operation, text)}を作り直します。`, tone: 'info', sourceSpan };
    case 'REPAIR PARTITION':
      return { text: `${partitionNames(operation, text)}の壊れたところを直します。`, tone: 'info', sourceSpan };
    case 'PARTITION BY':
      return { text: `行を、${partitionMethodText(text)}パーティションに分け直します（${text}）。`, tone: 'info', sourceSpan };
    default:
      return { text: `パーティションを操作します（${text}）。`, tone: 'info', sourceSpan };
  }
}
