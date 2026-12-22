import type { SourceSpan } from './types';

/**
 * DDL（CREATE TABLE・ALTER TABLE など）の解析結果。
 * SELECT / UPDATE / DELETE の解析（parser.ts）とは別に、ddl-parser.ts が SQL を字句から読んで作る
 */
export interface DdlScript {
  statements: DdlStatement[];
  /** 解析しなかった文（DDL でない文と、このツールが対応していない DDL）。書いた順 */
  skipped: DdlSkippedStatement[];
  /** 解析の結果に入れなかった記述（MySQL 8.4 では実行されない /*!90000 … *\/ など） */
  notes: DdlNote[];
}

export interface DdlNote {
  message: string;
  sourceSpan: SourceSpan;
}

export interface DdlSkippedStatement {
  /** 文の種類（「INSERT」「CREATE VIEW」など） */
  label: string;
  /** DDL のうち、このツールが対応していない文か（false なら DDL でない文） */
  unsupportedDdl: boolean;
  sourceSpan: SourceSpan;
}

export interface DdlName {
  /** データベース名（db.tbl の db） */
  schema?: string;
  /** データベース名を書かなかったときのデータベース。前の USE か、外部キーの子の表から分かるときだけ */
  defaultSchema?: string;
  name: string;
  sourceSpan: SourceSpan;
}

export interface DdlIdent {
  name: string;
  sourceSpan: SourceSpan;
}

export interface DdlDataType {
  /** 型の名前（大文字。書いた別名のまま。例: INT、INTEGER、DOUBLE PRECISION） */
  name: string;
  /** 括弧の中の数（長さ・桁数・精度） */
  params: string[];
  /** ENUM / SET の値 */
  values?: string[];
  unsigned: boolean;
  zerofill: boolean;
  /** 型に書いた文字セット（CHARACTER SET / CHARSET。ASCII と UNICODE はそれぞれ latin1 と ucs2） */
  charset?: string;
  /** 型に書いた BINARY（照合順序をその文字セットの _bin にする） */
  binary?: boolean;
  /** 文字セットを持つ型（CHAR・VARCHAR・TEXT・ENUM・SET など）か */
  textual?: boolean;
  /** 書いたとおりの型（字句の間の空白は 1 つにまとめ、コメントは除く） */
  text: string;
  sourceSpan: SourceSpan;
}

/** 値の書き方。literal は書いた値そのもの、expr は (式)、function は CURRENT_TIMESTAMP などの関数 */
export interface DdlValue {
  kind: 'literal' | 'null' | 'expr' | 'function';
  text: string;
  sourceSpan: SourceSpan;
}

export interface DdlColumn {
  name: string;
  nameSpan: SourceSpan;
  /** 列の定義全体 */
  sourceSpan: SourceSpan;
  type: DdlDataType;
  /** NULL / NOT NULL を書いたとき。書かなければ undefined（主キーと TIMESTAMP 以外は NULL を許す） */
  nullable?: boolean;
  default?: DdlValue;
  onUpdate?: DdlValue;
  autoIncrement: boolean;
  /** SERIAL DEFAULT VALUE（NOT NULL AUTO_INCREMENT UNIQUE と同じ） */
  serialDefaultValue: boolean;
  /** 列に書いた PRIMARY KEY / KEY */
  primaryKey: boolean;
  /**
   * 表の定義に写すとき、列に PRIMARY KEY を書いてあったか（写した列は primaryKey を false にして索引の側で扱うので、別に残す）。
   * 主キーの列に DEFAULT NULL を書いた誤りの番号が、列に書いたか表に書いたかで変わるのに使う
   */
  primaryKeyWritten?: boolean;
  /** 列に書いた UNIQUE [KEY] */
  unique: boolean;
  comment?: string;
  collate?: string;
  /** INVISIBLE を書いたとき false、VISIBLE を書いたとき true */
  visible?: boolean;
  generated?: { expr: string; stored: boolean; sourceSpan: SourceSpan };
  srid?: string;
  /** COLUMN_FORMAT・STORAGE・ENGINE_ATTRIBUTE など、表示だけする指定 */
  otherOptions: string[];
  /**
   * 文字セットを書かなかった文字列の列が、表の既定から受け継いだ文字セット（表の定義タブだけで使う）。
   * 列を作ったときの表の既定で決まり、あとで表の既定を変えても変わらない
   */
  inheritedCharset?: string;
  /** 列に書いた REFERENCES。MySQL 8.4 は読むだけで、外部キーを作らない */
  inlineReference?: DdlReference;
  checks: DdlCheck[];
}

export type DdlIndexKind = 'PRIMARY' | 'UNIQUE' | 'INDEX' | 'FULLTEXT' | 'SPATIAL';

export interface DdlKeyPart {
  column?: string;
  /** 関数のキー部分 ((式)) の式 */
  expr?: string;
  /** 列の先頭の何文字（何バイト）までを索引に入れるか */
  length?: string;
  order?: 'ASC' | 'DESC';
  sourceSpan: SourceSpan;
}

export interface DdlIndex {
  kind: DdlIndexKind;
  /** 索引の名前 */
  name?: string;
  /** CONSTRAINT の後ろの名前 */
  constraintName?: string;
  parts: DdlKeyPart[];
  /** USING BTREE / HASH */
  using?: string;
  comment?: string;
  /** INVISIBLE を書いたとき false */
  visible?: boolean;
  /** KEY_BLOCK_SIZE・WITH PARSER など、表示だけする指定 */
  otherOptions: string[];
  /** 列の定義に書いた PRIMARY KEY / UNIQUE から作った索引 */
  fromColumn?: string;
  /** 外部キーの列に索引が無いので MySQL が作った索引のとき、その外部キーの名前（表の定義タブだけで使う） */
  fromForeignKey?: string;
  /** 名前を書かなかったので、MySQL が付けた名前（列の名前、a_2 など）を name に入れたか（表の定義タブだけで使う） */
  generatedName?: boolean;
  sourceSpan: SourceSpan;
}

export type DdlReferenceAction = 'RESTRICT' | 'CASCADE' | 'SET NULL' | 'NO ACTION' | 'SET DEFAULT';

export interface DdlReference {
  table: DdlName;
  columns: string[];
  match?: string;
  onDelete?: DdlReferenceAction;
  onUpdate?: DdlReferenceAction;
  sourceSpan: SourceSpan;
}

export interface DdlForeignKey {
  constraintName?: string;
  /** CONSTRAINT の名前を書かなかったので、MySQL が付けた名前（表_ibfk_1 など）を constraintName に入れたか（表の定義タブだけで使う） */
  generatedName?: boolean;
  /** FOREIGN KEY の後ろに書いた索引の名前 */
  indexName?: string;
  columns: string[];
  reference: DdlReference;
  sourceSpan: SourceSpan;
}

export interface DdlCheck {
  name?: string;
  /** 名前を書かなかったので、MySQL が付けた名前（表_chk_1 など）を name に入れたか（表の定義タブだけで使う） */
  generatedName?: boolean;
  expr: string;
  enforced: boolean;
  /** 列の定義に書いた CHECK のときの列 */
  column?: string;
  sourceSpan: SourceSpan;
}

export interface DdlTableOption {
  /** オプションの名前（大文字。CHARSET は CHARACTER SET にそろえる） */
  name: string;
  value: string;
  sourceSpan: SourceSpan;
}

export interface DdlRawClause {
  text: string;
  sourceSpan: SourceSpan;
}

export interface DdlCreateTable {
  kind: 'createTable';
  sourceSpan: SourceSpan;
  table: DdlName;
  temporary: boolean;
  ifNotExists: boolean;
  columns: DdlColumn[];
  indexes: DdlIndex[];
  foreignKeys: DdlForeignKey[];
  checks: DdlCheck[];
  options: DdlTableOption[];
  /** PARTITION BY … （書いたとおりに表示する） */
  partition?: DdlRawClause;
  /** CREATE TABLE … LIKE 元の表 */
  like?: DdlName;
  /** CREATE TABLE … [AS] SELECT … */
  asQuery?: DdlRawClause & { duplicate?: 'IGNORE' | 'REPLACE' };
}

export type DdlColumnPosition = { first: true } | { after: DdlIdent };

export type DdlAlterAction =
  | { kind: 'addColumn'; column: DdlColumn; position?: DdlColumnPosition; sourceSpan: SourceSpan }
  | { kind: 'addIndex'; index: DdlIndex; sourceSpan: SourceSpan }
  | { kind: 'addForeignKey'; foreignKey: DdlForeignKey; sourceSpan: SourceSpan }
  | { kind: 'addCheck'; check: DdlCheck; sourceSpan: SourceSpan }
  | { kind: 'dropColumn'; column: DdlIdent; sourceSpan: SourceSpan }
  | { kind: 'dropIndex'; index: DdlIdent; sourceSpan: SourceSpan }
  | { kind: 'dropPrimaryKey'; sourceSpan: SourceSpan }
  | { kind: 'dropForeignKey'; name: DdlIdent; sourceSpan: SourceSpan }
  | { kind: 'dropCheck'; name: DdlIdent; constraint: boolean; sourceSpan: SourceSpan }
  | { kind: 'alterCheck'; name: DdlIdent; constraint: boolean; enforced: boolean; sourceSpan: SourceSpan }
  | { kind: 'setDefault'; column: DdlIdent; value: DdlValue; sourceSpan: SourceSpan }
  | { kind: 'dropDefault'; column: DdlIdent; sourceSpan: SourceSpan }
  | { kind: 'setColumnVisibility'; column: DdlIdent; visible: boolean; sourceSpan: SourceSpan }
  | { kind: 'setIndexVisibility'; index: DdlIdent; visible: boolean; sourceSpan: SourceSpan }
  | {
      kind: 'changeColumn';
      oldName: DdlIdent;
      column: DdlColumn;
      position?: DdlColumnPosition;
      sourceSpan: SourceSpan;
    }
  | { kind: 'modifyColumn'; column: DdlColumn; position?: DdlColumnPosition; sourceSpan: SourceSpan }
  | { kind: 'renameColumn'; oldName: DdlIdent; newName: DdlIdent; sourceSpan: SourceSpan }
  | { kind: 'renameIndex'; oldName: DdlIdent; newName: DdlIdent; sourceSpan: SourceSpan }
  | { kind: 'renameTable'; newName: DdlName; sourceSpan: SourceSpan }
  | { kind: 'convertCharset'; charset: string; collate?: string; sourceSpan: SourceSpan }
  | { kind: 'tableOptions'; options: DdlTableOption[]; sourceSpan: SourceSpan }
  | { kind: 'keys'; enable: boolean; sourceSpan: SourceSpan }
  | { kind: 'tablespace'; discard: boolean; sourceSpan: SourceSpan }
  | { kind: 'force'; sourceSpan: SourceSpan }
  /** SECONDARY_LOAD（load: true）と SECONDARY_UNLOAD */
  | { kind: 'secondaryLoad'; load: boolean; sourceSpan: SourceSpan }
  | { kind: 'orderBy'; columns: { name: string; order?: 'ASC' | 'DESC' }[]; sourceSpan: SourceSpan }
  | { kind: 'validation'; withValidation: boolean; sourceSpan: SourceSpan }
  | { kind: 'algorithm'; value: string; sourceSpan: SourceSpan }
  | { kind: 'lock'; value: string; sourceSpan: SourceSpan }
  | {
      kind: 'partition';
      /** 操作の語（DROP PARTITION など） */
      operation: string;
      /** 書いたとおりの指定 */
      text: string;
      /** 操作するパーティションの名前。ALL と書いたときと、名前を書かない操作では無い */
      names?: string[];
      /** ADD PARTITION PARTITIONS n と COALESCE PARTITION n の n */
      count?: bigint;
      /** NO_WRITE_TO_BINLOG か LOCAL を書いたか */
      noBinlog?: boolean;
      /** EXCHANGE PARTITION … WITH TABLE の表 */
      withTable?: DdlName;
      sourceSpan: SourceSpan;
    };

export interface DdlAlterTable {
  kind: 'alterTable';
  sourceSpan: SourceSpan;
  table: DdlName;
  actions: DdlAlterAction[];
}

export interface DdlCreateIndex {
  kind: 'createIndex';
  sourceSpan: SourceSpan;
  table: DdlName;
  index: DdlIndex;
  /** ALGORITHM・LOCK の指定 */
  options: string[];
}

export interface DdlDropIndex {
  kind: 'dropIndex';
  sourceSpan: SourceSpan;
  table: DdlName;
  index: DdlIdent;
  options: string[];
}

export interface DdlDropTable {
  kind: 'dropTable';
  sourceSpan: SourceSpan;
  tables: DdlName[];
  temporary: boolean;
  ifExists: boolean;
}

export interface DdlRenameTable {
  kind: 'renameTable';
  sourceSpan: SourceSpan;
  renames: { from: DdlName; to: DdlName }[];
}

export interface DdlTruncateTable {
  kind: 'truncateTable';
  sourceSpan: SourceSpan;
  table: DdlName;
}

export interface DdlCreateDatabase {
  kind: 'createDatabase';
  sourceSpan: SourceSpan;
  name: DdlIdent;
  ifNotExists: boolean;
  options: DdlTableOption[];
}

export interface DdlDropDatabase {
  kind: 'dropDatabase';
  sourceSpan: SourceSpan;
  name: DdlIdent;
  ifExists: boolean;
}

export type DdlStatement =
  | DdlCreateTable
  | DdlAlterTable
  | DdlCreateIndex
  | DdlDropIndex
  | DdlDropTable
  | DdlRenameTable
  | DdlTruncateTable
  | DdlCreateDatabase
  | DdlDropDatabase;
