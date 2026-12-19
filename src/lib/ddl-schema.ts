import type {
  DdlAlterAction,
  DdlCheck,
  DdlColumn,
  DdlColumnPosition,
  DdlCreateTable,
  DdlForeignKey,
  DdlIndex,
  DdlName,
  DdlStatement,
  DdlTableOption,
} from './ddl-types';
import type { SourceSpan } from './types';

/**
 * DDL の文を書いた順に当てて、表の定義が最後にどうなるかを求める（表の定義タブ）。
 * CREATE TABLE で作った表に、あとの ALTER TABLE・CREATE INDEX・DROP INDEX・RENAME TABLE・DROP TABLE を当てる。
 * MySQL が実行して確かめる誤り（無い列を消すなど）は確かめない。当てられない変更は、notes に書いて飛ばす
 */

/** ALTER TABLE などで足したか、変えたか */
export interface DdlChange {
  kind: 'added' | 'changed';
  /** 足したか変えた文の範囲 */
  sourceSpan: SourceSpan;
}

/** あとの文で消した列・索引・外部キー・CHECK */
export interface DdlRemoved {
  label: string;
  sourceSpan: SourceSpan;
}

export interface DdlTableState {
  /** 当てたあとの定義。名前を変えたときは新しい名前 */
  table: DdlCreateTable;
  /** 作ったときの名前。RENAME で名前を変えたときだけ */
  createdAs?: DdlName;
  /** あとの文で足したか変えた要素（列・索引・外部キー・CHECK・表のオプション） */
  changes: Map<object, DdlChange>;
  removed: DdlRemoved[];
  /** あとの DROP TABLE で削除したときの、その文の範囲 */
  droppedBy?: SourceSpan;
  /** CREATE TABLE のあとに、この表の定義を変えた文があるか */
  altered: boolean;
}

export interface DdlSchema {
  tables: DdlTableState[];
  /** 表の定義に当てなかった変更（この SQL で作っていない表への ALTER TABLE など） */
  notes: { message: string; sourceSpan: SourceSpan }[];
}

export function applyDdlStatements(statements: readonly DdlStatement[]): DdlSchema {
  const tables: DdlTableState[] = [];
  const notes: DdlSchema['notes'] = [];
  /** 名前で表を探す。削除した表は探さない。同じ名前で作り直したときは、あとの表 */
  const find = (name: DdlName): DdlTableState | undefined => {
    for (let i = tables.length - 1; i >= 0; i -= 1) {
      const state = tables[i]!;
      if (!state.droppedBy && sameTable(state.table.table, name)) return state;
    }
    return undefined;
  };
  const notCreated = (name: DdlName, what: string, sourceSpan: SourceSpan) => {
    notes.push({
      message: `表 ${tableName(name)} はこの SQL で作っていないので、${what}を表の定義に入れていません。`,
      sourceSpan,
    });
  };

  for (const statement of statements) {
    switch (statement.kind) {
      case 'createTable': {
        // IF NOT EXISTS で、同じ名前の表をこの SQL で作ってあるときは、MySQL は何もしない
        if (statement.ifNotExists && find(statement.table)) break;
        const table = copyTable(statement);
        // CREATE TABLE … LIKE は、元の表の列・索引・CHECK 制約・表のオプション・パーティションを写す。外部キーは写さない。
        // CHECK 制約の名前は MySQL が付け直す（MySQL 8.4.13 の SHOW CREATE TABLE で確かめた）
        const source = statement.like ? find(statement.like) : undefined;
        if (source) {
          table.columns = source.table.columns.map(copyColumn);
          table.indexes = [...source.table.indexes];
          table.checks = source.table.checks.map((check) => {
            const copy = { ...check };
            delete copy.name;
            return copy;
          });
          table.options = [...source.table.options];
          if (source.table.partition) table.partition = source.table.partition;
        }
        const state: DdlTableState = { table, changes: new Map(), removed: [], altered: false };
        // 番号は書いた順に 1 から付けるので、前の外部キーに名前を付けてから次の外部キーを見る
        const foreignKeys = table.foreignKeys;
        table.foreignKeys = [];
        for (const foreignKey of foreignKeys) table.foreignKeys.push(nameForeignKey(state, foreignKey));
        ensureForeignKeyIndexes(state);
        tables.push(state);
        break;
      }
      case 'alterTable': {
        const state = find(statement.table);
        if (!state) {
          if (statement.actions.some(changesDefinition)) notCreated(statement.table, 'ALTER TABLE の変更', statement.sourceSpan);
          break;
        }
        for (const action of statement.actions) applyAlterAction(state, action, tables);
        ensureForeignKeyIndexes(state);
        break;
      }
      case 'createIndex': {
        const state = find(statement.table);
        if (!state) {
          notCreated(statement.table, 'CREATE INDEX の索引', statement.sourceSpan);
          break;
        }
        const index = { ...statement.index, sourceSpan: statement.sourceSpan };
        state.table.indexes.push(index);
        mark(state, index, 'added', statement.sourceSpan);
        ensureForeignKeyIndexes(state);
        break;
      }
      case 'dropIndex': {
        const state = find(statement.table);
        if (!state) {
          notCreated(statement.table, 'DROP INDEX の削除', statement.sourceSpan);
          break;
        }
        dropIndexNamed(state, statement.index.name, statement.sourceSpan);
        ensureForeignKeyIndexes(state);
        break;
      }
      case 'renameTable':
        for (const { from, to } of statement.renames) {
          const state = find(from);
          if (!state) {
            notCreated(from, 'RENAME TABLE の名前の変更', statement.sourceSpan);
            continue;
          }
          state.createdAs ??= state.table.table;
          renameReferencedTable(tables, state.table.table, to, statement.sourceSpan);
          renameGeneratedForeignKeys(state, to);
          state.table.table = to;
          state.altered = true;
        }
        break;
      case 'dropTable':
        for (const name of statement.tables) {
          const state = find(name);
          if (state) state.droppedBy = statement.sourceSpan;
        }
        break;
      default:
        break;
    }
  }
  return { tables, notes };
}

/** 表の定義を変える変更か（ALGORITHM・ORDER BY などは、定義を変えない） */
function changesDefinition(action: DdlAlterAction): boolean {
  return !['keys', 'tablespace', 'force', 'secondaryLoad', 'orderBy', 'validation', 'algorithm', 'lock'].includes(action.kind);
}

function applyAlterAction(state: DdlTableState, action: DdlAlterAction, tables: readonly DdlTableState[]): void {
  const { table } = state;
  const span = action.sourceSpan;
  if (changesDefinition(action)) state.altered = true;
  switch (action.kind) {
    case 'addColumn': {
      const column = copyColumn(action.column);
      insertColumn(table.columns, column, action.position);
      mark(state, column, 'added', span);
      for (const index of indexesFromColumn(action.column)) {
        table.indexes.push(index);
        mark(state, index, 'added', span);
      }
      for (const check of column.checks) {
        table.checks.push(check);
        mark(state, check, 'added', span);
      }
      return;
    }
    case 'addIndex': {
      const index = { ...action.index };
      table.indexes.push(index);
      mark(state, index, 'added', span);
      return;
    }
    case 'addForeignKey': {
      const foreignKey = nameForeignKey(state, { ...action.foreignKey });
      table.foreignKeys.push(foreignKey);
      mark(state, foreignKey, 'added', span);
      return;
    }
    case 'addCheck': {
      const check = { ...action.check };
      table.checks.push(check);
      mark(state, check, 'added', span);
      return;
    }
    case 'dropColumn': {
      const at = columnIndex(table, action.column.name);
      if (at < 0) return;
      const [column] = table.columns.splice(at, 1);
      state.removed.push({ label: `列 ${column!.name}`, sourceSpan: span });
      // 列を消すと、索引からもその列が消え、列が 1 つも残らない索引は消える（MySQL 8.4 リファレンス 15.1.9 ALTER TABLE）
      table.indexes = table.indexes.flatMap((index) => {
        const parts = index.parts.filter((part) => !sameName(part.column, column!.name));
        if (parts.length === index.parts.length) return [index];
        if (parts.length === 0) return [];
        const changed = { ...index, parts };
        mark(state, changed, 'changed', span);
        return [changed];
      });
      table.checks = table.checks.filter((check) => !sameName(check.column, column!.name));
      return;
    }
    case 'dropIndex':
      dropIndexNamed(state, action.index.name, span);
      return;
    case 'dropPrimaryKey':
      dropIndexNamed(state, 'PRIMARY', span);
      return;
    case 'dropForeignKey': {
      const at = table.foreignKeys.findIndex((f) => sameName(f.constraintName, action.name.name));
      if (at >= 0) {
        table.foreignKeys.splice(at, 1);
        state.removed.push({ label: `外部キー ${action.name.name}`, sourceSpan: span });
      }
      return;
    }
    case 'dropCheck': {
      if (removeCheck(state, action.name.name, span)) return;
      // DROP CONSTRAINT は、名前の合う一意索引と外部キーも消す（15.1.9 ALTER TABLE）
      if (!action.constraint) return;
      const foreignKey = table.foreignKeys.findIndex((f) => sameName(f.constraintName, action.name.name));
      if (foreignKey >= 0) {
        table.foreignKeys.splice(foreignKey, 1);
        state.removed.push({ label: `外部キー ${action.name.name}`, sourceSpan: span });
        return;
      }
      dropIndexNamed(state, action.name.name, span);
      return;
    }
    case 'alterCheck': {
      const at = table.checks.findIndex((c) => sameName(c.name, action.name.name));
      if (at < 0) return;
      const check = { ...table.checks[at]!, enforced: action.enforced };
      table.checks[at] = check;
      mark(state, check, 'changed', span);
      return;
    }
    case 'setDefault':
      updateColumn(state, action.column.name, span, (column) => ({ ...column, default: action.value }));
      return;
    case 'dropDefault':
      updateColumn(state, action.column.name, span, (column) => {
        const next = { ...column };
        delete next.default;
        return next;
      });
      return;
    case 'setColumnVisibility':
      updateColumn(state, action.column.name, span, (column) => ({ ...column, visible: action.visible }));
      return;
    case 'setIndexVisibility': {
      const at = table.indexes.findIndex((index) => sameName(indexName(index), action.index.name));
      if (at < 0) return;
      const index = { ...table.indexes[at]!, visible: action.visible };
      table.indexes[at] = index;
      mark(state, index, 'changed', span);
      return;
    }
    case 'changeColumn':
    case 'modifyColumn': {
      const oldName = action.kind === 'changeColumn' ? action.oldName.name : action.column.name;
      const at = columnIndex(table, oldName);
      if (at < 0) return;
      const column = copyColumn(action.column);
      table.columns.splice(at, 1);
      if (action.position) insertColumn(table.columns, column, action.position);
      else table.columns.splice(at, 0, column);
      mark(state, column, 'changed', span);
      if (!sameName(oldName, column.name)) {
        renameColumnReferences(state, oldName, column.name, span);
        renameReferencedColumn(tables, table.table, oldName, column.name, span);
      }
      // CHANGE・MODIFY に書いた PRIMARY KEY・UNIQUE・CHECK は、索引と制約を足す
      for (const index of indexesFromColumn(action.column)) {
        table.indexes.push(index);
        mark(state, index, 'added', span);
      }
      for (const check of column.checks) {
        table.checks.push(check);
        mark(state, check, 'added', span);
      }
      return;
    }
    case 'renameColumn': {
      const at = columnIndex(table, action.oldName.name);
      if (at < 0) return;
      const column = { ...table.columns[at]!, name: action.newName.name };
      table.columns[at] = column;
      mark(state, column, 'changed', span);
      renameColumnReferences(state, action.oldName.name, action.newName.name, span);
      renameReferencedColumn(tables, table.table, action.oldName.name, action.newName.name, span);
      return;
    }
    case 'renameIndex': {
      const at = table.indexes.findIndex((index) => sameName(indexName(index), action.oldName.name));
      if (at < 0) return;
      const index = { ...table.indexes[at]!, name: action.newName.name };
      delete index.fromColumn;
      table.indexes[at] = index;
      mark(state, index, 'changed', span);
      return;
    }
    case 'renameTable':
      state.createdAs ??= table.table;
      renameReferencedTable(tables, table.table, action.newName, span);
      renameGeneratedForeignKeys(state, action.newName);
      table.table = action.newName;
      return;
    case 'convertCharset': {
      setOption(state, { name: 'CHARACTER SET', value: action.charset, sourceSpan: span }, span);
      if (action.collate) setOption(state, { name: 'COLLATE', value: action.collate, sourceSpan: span }, span);
      return;
    }
    case 'tableOptions':
      for (const option of action.options) setOption(state, option, span);
      return;
    case 'partition':
      if (action.operation === 'PARTITION BY') {
        table.partition = { text: action.text, sourceSpan: span };
        mark(state, table.partition, 'changed', span);
      } else if (action.operation === 'REMOVE PARTITIONING') {
        delete table.partition;
        state.removed.push({ label: 'パーティション', sourceSpan: span });
      }
      return;
    default:
      return;
  }
}

/**
 * CONSTRAINT の名前を書かなかった外部キーに、MySQL が付ける名前（表_ibfk_番号）を付ける。
 * 番号はその表の今ある表_ibfk_番号のうち最も大きい番号の次（MySQL 8.4.13 の SHOW CREATE TABLE で確かめた）
 */
function nameForeignKey(state: DdlTableState, foreignKey: DdlForeignKey): DdlForeignKey {
  if (foreignKey.constraintName !== undefined) return foreignKey;
  const prefix = `${state.table.table.name}_ibfk_`.toLowerCase();
  let max = 0;
  for (const other of state.table.foreignKeys) {
    const name = other.constraintName?.toLowerCase();
    if (!name?.startsWith(prefix)) continue;
    const number = Number(name.slice(prefix.length));
    if (Number.isInteger(number) && number > max) max = number;
  }
  return { ...foreignKey, constraintName: `${state.table.table.name}_ibfk_${max + 1}`, generatedName: true };
}

/** 表の名前を変えると、MySQL が付けた外部キーの名前（古い表_ibfk_番号）も新しい表の名前にする（15.1.36 RENAME TABLE） */
function renameGeneratedForeignKeys(state: DdlTableState, to: DdlName): void {
  const prefix = `${state.table.table.name}_ibfk_`;
  state.table.foreignKeys = state.table.foreignKeys.map((foreignKey) => {
    const name = foreignKey.constraintName;
    if (!name || !name.toLowerCase().startsWith(prefix.toLowerCase())) return foreignKey;
    const renamed = { ...foreignKey, constraintName: `${to.name}_ibfk_${name.slice(prefix.length)}` };
    carryMark(state, foreignKey, renamed, state.changes.get(foreignKey)?.sourceSpan ?? foreignKey.sourceSpan);
    return renamed;
  });
}

/**
 * 外部キーの列がどの索引の先頭の列にもなっていなければ、MySQL（InnoDB）が索引を作る。
 * 索引の名前は CONSTRAINT の名前、FOREIGN KEY の後ろの索引の名前、最初の列の名前の順に決まる。
 * あとで同じ列を先頭に持つ索引を足すと、MySQL が作った索引は消える。外部キーを消しても、MySQL が作った索引は残る。
 * どれも MySQL 8.4.13 の SHOW CREATE TABLE で確かめた（15.1.20.5 FOREIGN KEY Constraints）
 */
function ensureForeignKeyIndexes(state: DdlTableState): void {
  const { table } = state;
  const covers = (index: DdlIndex, columns: readonly string[]) =>
    columns.length <= index.parts.length && columns.every((column, i) => sameName(index.parts[i]!.column, column));
  // 書いた索引が同じ列を先頭に持つようになった、MySQL が作った索引は消える
  table.indexes = table.indexes.filter(
    (index) => !index.fromForeignKey || !table.indexes.some((other) => !other.fromForeignKey && covers(other, index.parts.map((p) => p.column ?? ''))),
  );
  for (const foreignKey of table.foreignKeys) {
    if (table.indexes.some((index) => covers(index, foreignKey.columns))) continue;
    const name = foreignKey.generatedName ? undefined : foreignKey.constraintName;
    const index: DdlIndex = {
      kind: 'INDEX',
      name: name ?? foreignKey.indexName ?? foreignKey.columns[0]!,
      parts: foreignKey.columns.map((column) => ({ column, sourceSpan: foreignKey.sourceSpan })),
      otherOptions: [],
      fromForeignKey: foreignKey.constraintName ?? '',
      sourceSpan: foreignKey.sourceSpan,
    };
    table.indexes.push(index);
    // あとの文で足した外部キーのための索引には、その外部キーと同じ印を付ける
    const change = state.changes.get(foreignKey);
    if (change) state.changes.set(index, { kind: 'added', sourceSpan: change.sourceSpan });
  }
}

/** 名前で索引を消す。消したら removed に書く */
function dropIndexNamed(state: DdlTableState, name: string, span: SourceSpan): void {
  const at = state.table.indexes.findIndex((index) => sameName(indexName(index), name));
  if (at < 0) return;
  const [index] = state.table.indexes.splice(at, 1);
  state.removed.push({ label: index!.kind === 'PRIMARY' ? '主キー' : `索引 ${indexName(index!)}`, sourceSpan: span });
  state.altered = true;
}

function removeCheck(state: DdlTableState, name: string, span: SourceSpan): boolean {
  const at = state.table.checks.findIndex((check) => sameName(check.name, name));
  if (at < 0) return false;
  state.table.checks.splice(at, 1);
  state.removed.push({ label: `CHECK 制約 ${name}`, sourceSpan: span });
  return true;
}

/**
 * 索引の名前。名前を書かなかった索引は、MySQL が付ける名前にする。
 * 主キーは PRIMARY、ほかは最初の列の名前（MySQL 8.4 リファレンス 15.1.20 CREATE TABLE。同じ名前があるときに付く _2 などは扱わない）
 */
export function indexName(index: DdlIndex): string {
  if (index.kind === 'PRIMARY') return 'PRIMARY';
  return index.name ?? index.constraintName ?? index.parts[0]?.column ?? '';
}

function updateColumn(state: DdlTableState, name: string, span: SourceSpan, update: (column: DdlColumn) => DdlColumn): void {
  const at = columnIndex(state.table, name);
  if (at < 0) return;
  const column = update(state.table.columns[at]!);
  state.table.columns[at] = column;
  mark(state, column, 'changed', span);
}

/** 列の名前を変えたとき、索引・外部キー・CHECK の列の名前も変える */
function renameColumnReferences(state: DdlTableState, oldName: string, newName: string, span: SourceSpan): void {
  const { table } = state;
  table.indexes = table.indexes.map((index) => {
    if (!index.parts.some((part) => sameName(part.column, oldName))) return index;
    const changed: DdlIndex = {
      ...index,
      parts: index.parts.map((part) => (sameName(part.column, oldName) ? { ...part, column: newName } : part)),
    };
    if (sameName(changed.fromColumn, oldName)) changed.fromColumn = newName;
    carryMark(state, index, changed, span);
    return changed;
  });
  table.foreignKeys = table.foreignKeys.map((foreignKey) => {
    if (!foreignKey.columns.some((column) => sameName(column, oldName))) return foreignKey;
    const changed: DdlForeignKey = {
      ...foreignKey,
      columns: foreignKey.columns.map((column) => (sameName(column, oldName) ? newName : column)),
    };
    carryMark(state, foreignKey, changed, span);
    return changed;
  });
  table.checks = table.checks.map((check) => {
    if (!sameName(check.column, oldName)) return check;
    const changed: DdlCheck = { ...check, column: newName };
    carryMark(state, check, changed, span);
    return changed;
  });
}

/**
 * 表の名前を変えたとき、その表を参照する外部キー（ほかの表のものと、自分を参照するもの）の参照先も変える。
 * 列の名前を変えたときも同じ。MySQL 8.4.13 で、親の表の名前と列の名前を変えると、
 * 子の表の SHOW CREATE TABLE の REFERENCES が新しい名前になることを確かめた
 */
function renameReferencedTable(tables: readonly DdlTableState[], oldName: DdlName, newName: DdlName, span: SourceSpan): void {
  updateReferences(tables, oldName, span, (reference) => ({ ...reference, table: newName }));
}

function renameReferencedColumn(
  tables: readonly DdlTableState[],
  table: DdlName,
  oldName: string,
  newName: string,
  span: SourceSpan,
): void {
  updateReferences(tables, table, span, (reference) =>
    reference.columns.some((column) => sameName(column, oldName))
      ? { ...reference, columns: reference.columns.map((column) => (sameName(column, oldName) ? newName : column)) }
      : reference,
  );
}

function updateReferences(
  tables: readonly DdlTableState[],
  target: DdlName,
  span: SourceSpan,
  update: (reference: DdlForeignKey['reference']) => DdlForeignKey['reference'],
): void {
  for (const state of tables) {
    if (state.droppedBy) continue;
    state.table.foreignKeys = state.table.foreignKeys.map((foreignKey) => {
      if (!sameTable(foreignKey.reference.table, target)) return foreignKey;
      const reference = update(foreignKey.reference);
      if (reference === foreignKey.reference) return foreignKey;
      const changed = { ...foreignKey, reference };
      carryMark(state, foreignKey, changed, span);
      state.altered = true;
      return changed;
    });
  }
}

/** 写した要素に、元の要素の印を移す。印が無ければ「変えた」にする */
function carryMark(state: DdlTableState, from: object, to: object, span: SourceSpan): void {
  const previous = state.changes.get(from);
  state.changes.delete(from);
  state.changes.set(to, previous ?? { kind: 'changed', sourceSpan: span });
}

function setOption(state: DdlTableState, option: DdlTableOption, span: SourceSpan): void {
  const options = state.table.options;
  const copy = { ...option };
  const at = options.findIndex((o) => o.name === option.name);
  if (at >= 0) options[at] = copy;
  else options.push(copy);
  mark(state, copy, at >= 0 ? 'changed' : 'added', span);
}

function mark(state: DdlTableState, element: object, kind: DdlChange['kind'], sourceSpan: SourceSpan): void {
  // 同じ文の中で足してから変えたものは、足したものとして出す
  const previous = state.changes.get(element);
  state.changes.set(element, { kind: previous?.kind === 'added' ? 'added' : kind, sourceSpan });
}

function insertColumn(columns: DdlColumn[], column: DdlColumn, position: DdlColumnPosition | undefined): void {
  if (!position) {
    columns.push(column);
  } else if ('first' in position) {
    columns.unshift(column);
  } else {
    const at = columns.findIndex((c) => sameName(c.name, position.after.name));
    if (at < 0) columns.push(column);
    else columns.splice(at + 1, 0, column);
  }
}

/** 列の定義に書いた PRIMARY KEY・UNIQUE を、索引にする（ddl-parser.ts の CREATE TABLE と同じ形） */
function indexesFromColumn(column: DdlColumn): DdlIndex[] {
  const part = { column: column.name, sourceSpan: column.nameSpan };
  const indexes: DdlIndex[] = [];
  if (column.primaryKey) {
    indexes.push({ kind: 'PRIMARY', parts: [part], otherOptions: [], fromColumn: column.name, sourceSpan: column.sourceSpan });
  }
  if (column.unique) {
    indexes.push({ kind: 'UNIQUE', parts: [part], otherOptions: [], fromColumn: column.name, sourceSpan: column.sourceSpan });
  }
  return indexes;
}

function columnIndex(table: DdlCreateTable, name: string): number {
  return table.columns.findIndex((column) => sameName(column.name, name));
}

/** 列と索引の名前は、大文字と小文字を区別しない（MySQL 8.4 リファレンス 11.2.3） */
function sameName(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();
}

/**
 * 表の名前が同じか。表の名前の大文字と小文字を区別するかは OS で変わるので、区別しない側で比べる。
 * データベース名を書いていない側は、同じデータベースの表とみなす
 */
function sameTable(a: DdlName, b: DdlName): boolean {
  const sameSchema = !a.schema || !b.schema || sameName(a.schema, b.schema);
  return sameSchema && sameName(a.name, b.name);
}

function tableName(name: DdlName): string {
  return name.schema ? `${name.schema}.${name.name}` : name.name;
}

/** CREATE TABLE の定義を写す。当てる変更が、解析の結果（作用説明でも使う）を書き換えないようにする */
function copyTable(statement: DdlCreateTable): DdlCreateTable {
  return {
    ...statement,
    // 列の PRIMARY KEY・UNIQUE は索引（fromColumn）にもなっているので、索引の側だけで扱う
    columns: statement.columns.map(copyColumn),
    indexes: [...statement.indexes],
    foreignKeys: [...statement.foreignKeys],
    checks: [...statement.checks],
    options: [...statement.options],
  };
}

function copyColumn(column: DdlColumn): DdlColumn {
  return { ...column, primaryKey: false, unique: false };
}
