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
  DdlKeyPart,
  DdlName,
  DdlStatement,
  DdlTableOption,
} from './ddl-types';
import { partitionFunctionError, readPartitionExpr, type PartitionColumnType, type PartitionValue } from './ddl-partition-expr';
import { MYSQL_RESERVED_WORDS } from './mysql-reserved-words';
import { lexDdl, type DdlToken } from './ddl-lexer';
import {
  closingParen,
  currentPartitions,
  lexTokens,
  numberedPartitions,
  partitionText,
  readPartitionClause,
  readPartitionDefinitions,
  splitByComma,
  subpartitionCount,
  subpartitionNames,
  type PartitionClause,
  type PartitionDefinition,
  type PartitionKey,
} from './ddl-partition';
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
  /** あとの DROP TABLE か DROP DATABASE で削除したときの、その文の範囲 */
  droppedBy?: SourceSpan;
  /** CREATE TABLE のあとに、この表の定義を変えた文があるか */
  altered: boolean;
  /**
   * 表の列をすべて知っているか。LIKE の元の表をこの SQL で作っていないときと、CREATE TABLE … SELECT で
   * 問い合わせから列を作るときは知らないので、無い列や索引を使う誤りを調べない
   */
  known: boolean;
  /** ALTER TABLE … DISCARD でデータファイルを消したか */
  discarded?: boolean;
}

export interface DdlSchema {
  tables: DdlTableState[];
  /** CHANGE・MODIFY で書き直す前の列の定義（この SQL で作った表のときだけ）。作用説明で、なくなる属性を示すのに使う */
  previousColumns: Map<DdlAlterAction, DdlColumn>;
  /**
   * 前の文で作った表の定義から、MySQL がエラーにすると分かる文と、その理由（作用説明に出す）。
   * fails が true の文は MySQL が実行しないので、表の定義に当てない。false は設定によってはエラーになるもの
   */
  problems: Map<DdlStatement, { message: string; fails: boolean }[]>;
  /** 表の定義に当てなかった変更（この SQL で作っていない表への ALTER TABLE など） */
  notes: { message: string; sourceSpan: SourceSpan }[];
}

export function applyDdlStatements(statements: readonly DdlStatement[]): DdlSchema {
  const tables: DdlTableState[] = [];
  const notes: DdlSchema['notes'] = [];
  const previousColumns: DdlSchema['previousColumns'] = new Map();
  const problems: DdlSchema['problems'] = new Map();
  /**
   * この SQL で作ったデータベース（true）と削除したデータベース（false）。名前の大文字と小文字は、Unix では区別し、
   * Windows と macOS では区別しない（11.2.3 Identifier Case Sensitivity）ので、同じ書き方のときだけ同じと見なす
   */
  const databases = new Map<string, boolean>();
  /** MySQL がエラーにする文。表の定義を文の前に戻し、当てなかったことを書く */
  const failed = (statement: DdlStatement, message: string, snapshot: Snapshot) => {
    restore(tables, snapshot);
    problems.set(statement, [{ message, fails: true }]);
    notes.push({ message: `${statementLabel(statement)} は MySQL がエラーにするので、表の定義に当てていません。${message}`, sourceSpan: statement.sourceSpan });
  };
  /**
   * 名前で表を探す。削除した表は探さない。同じ名前で作り直したときは、あとの表。
   * 一時表は同じ名前の普通の表を隠すので、一時表を先に探す（temporary を書いたときは、その種類の表だけを探す）
   */
  const find = (name: DdlName, temporary?: boolean): DdlTableState | undefined => {
    const kinds = temporary === undefined ? [true, false] : [temporary];
    for (const kind of kinds) {
      const state = findTable([...tables].reverse().filter((t) => !t.droppedBy && t.table.temporary === kind), name);
      if (state) return state;
    }
    return undefined;
  };
  /**
   * この SQL で作った普通の表のうち、あとの文で削除したか名前を変えたので、もう無いと分かる名前。
   * 一時表は消しても同じ名前の普通の表が残っていることがあるので入れない
   */
  const gone: { name: DdlName; how: string }[] = [];
  const unGone = (name: DdlName) => {
    for (let i = gone.length - 1; i >= 0; i -= 1) if (exactTable(gone[i]!.name, name)) gone.splice(i, 1);
  };
  /** 無いと分かる表を使う文の誤り（ERROR 1146。DROP TABLE は 1051）。MySQL 8.4.13 で確かめた */
  const goneError = (name: DdlName, code = '1146'): string | undefined => {
    if (find(name)) return undefined;
    const entry = gone.find((g) => exactTable(g.name, name));
    return entry ? `表 ${tableName(name)} はこの SQL の前の文で${entry.how}ので無く、MySQL はエラーにします（ERROR ${code}）。` : undefined;
  };
  /** 文を当てずに、MySQL がエラーにすることを書く */
  const rejected = (statement: DdlStatement, message: string) => {
    problems.set(statement, [{ message, fails: true }]);
    notes.push({ message: `${statementLabel(statement)} は MySQL がエラーにするので、表の定義に当てていません。${message}`, sourceSpan: statement.sourceSpan });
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
        const systemError = systemSchemaError(statement.table.schema, 'table');
        if (systemError) {
          rejected(statement, systemError);
          break;
        }
        // LIKE に自分の名前を書くと、表があってもなくても ERROR 1066 になる（MySQL 8.4.13 で確かめた）
        if (statement.like && exactTable(statement.like, statement.table)) {
          rejected(statement, `LIKE に作る表と同じ名前 ${tableName(statement.table)} を書いたので、MySQL はエラーにします（ERROR 1066）。`);
          break;
        }
        const likeGone = statement.like && goneError(statement.like);
        if (likeGone) {
          rejected(statement, likeGone);
          break;
        }
        // IF NOT EXISTS で、同じ名前の表をこの SQL で作ってあるときは、MySQL は何もしない。書かなければエラーになる。
        // 表の名前の大文字と小文字は、Unix では区別し、Windows と macOS では区別しない（11.2.3 Identifier Case Sensitivity）ので、
        // 同じ書き方のときだけ同じ表と見なす
        const sameNamed = find(statement.table, statement.temporary);
        if (sameNamed && exactTable(sameNamed.table.table, statement.table)) {
          if (!statement.ifNotExists) {
            const message = `表 ${tableName(statement.table)} はこの SQL の前の文で作ってあるので、MySQL はエラーにします（ERROR 1050）。`;
            problems.set(statement, [{ message, fails: true }]);
            notes.push({ message: `${statementLabel(statement)} は MySQL がエラーにするので、表の定義に入れていません。${message}`, sourceSpan: statement.sourceSpan });
          }
          break;
        }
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
        if (!source) table.columns = table.columns.map((column) => inheritCharset(table, column));
        const state: DdlTableState = {
          table,
          changes: new Map(),
          removed: [],
          altered: false,
          known: !statement.asQuery && (!statement.like || source?.known === true),
        };
        // 名前と番号は書いた順に付けるので、前のものに名前を付けてから次のものを見る
        const indexes = table.indexes;
        table.indexes = [];
        for (const index of indexes) addIndex(state, index);
        // CREATE TABLE では名前を書かなかった CHECK 制約と外部キーに、書いた名前と関係なく 1 から順に番号を付ける。
        // 書いた名前と重なれば MySQL はエラーにする（MySQL 8.4.13 の SHOW CREATE TABLE で確かめた）
        let checkNumber = 0;
        table.checks = table.checks.map((check) =>
          check.name === undefined ? { ...check, name: `${table.table.name}_chk_${(checkNumber += 1)}`, generatedName: true } : check,
        );
        let foreignKeyNumber = 0;
        table.foreignKeys = table.foreignKeys.map((foreignKey) =>
          foreignKey.constraintName === undefined
            ? { ...foreignKey, constraintName: `${table.table.name}_ibfk_${(foreignKeyNumber += 1)}`, generatedName: true }
            : foreignKey,
        );
        ensureForeignKeyIndexes(state);
        tables.push(state);
        const optionProblems = tableOptionProblems(state.table, false);
        const partitionClause = state.table.partition && readPartitionClause(state.table.partition.text);
        const error =
          (partitionClause && partitionEngineError(state.table, partitionClause)) ??
          (state.known ? definitionError(state.table) : statement.asQuery ? queryTableDefinitionError(state.table) : undefined) ??
          optionProblems.find((p) => p.fails)?.message ??
          constraintNameError(state, tables) ??
          foreignKeyParentError(state, tables, state.table.foreignKeys) ??
          foreignKeyTypeError(state, tables, { foreignKeys: state.table.foreignKeys, columns: [] });
        if (error) {
          tables.pop();
          problems.set(statement, [{ message: error, fails: true }]);
          notes.push({ message: `${statementLabel(statement)} は MySQL がエラーにするので、表の定義に入れていません。${error}`, sourceSpan: statement.sourceSpan });
        } else {
          if (!table.temporary) unGone(table.table);
          const warnings = [
            ...dropIgnoredForeignKeys(state),
            ...engineWarnings(state.table),
            ...optionProblems.map((p) => p.message),
            ...strictModeWarnings(state.table.columns),
            ...commentWarnings(state.table, true, state.table.indexes),
            ...fulltextParserWarnings(state.table.indexes),
            ...(state.known ? keyLengthProblems(state.table).map((p) => p.message) : []),
            ...(state.known && rowSizeProblem(state.table) ? [rowSizeProblem(state.table)!.message] : []),
            ...foreignKeyUniqueKeyWarnings(state, tables, state.table.foreignKeys),
            // binlog_format が ROW（既定）のとき、CREATE TABLE … SELECT では外部キーを作れない（MySQL 8.4.13 で確かめた。
            // binlog_format を STATEMENT にすると作れた）
            ...(statement.asQuery && state.table.foreignKeys.length > 0
              ? [
                  'CREATE TABLE … SELECT では、binlog_format が ROW（既定）のとき外部キーを作れないので、MySQL はエラーにします（ERROR 3978）。表を作ってから ALTER TABLE で外部キーを足します。',
                ]
              : []),
          ];
          if (warnings.length > 0) problems.set(statement, warnings.map((message) => ({ message, fails: false })));
        }
        break;
      }
      case 'alterTable': {
        const state = find(statement.table);
        if (!state) {
          const missing = goneError(statement.table);
          if (missing) rejected(statement, missing);
          else if (statement.actions.some(changesDefinition)) notCreated(statement.table, 'ALTER TABLE の変更', statement.sourceSpan);
          break;
        }
        const nameBefore = state.table.table;
        const snapshot = takeSnapshot(tables);
        const columnsBefore = [...state.table.columns];
        const engineBefore = otherEngine(state.table);
        // 同じ文で消す外部キーの名前。MySQL は、同じ文で同じ名前の外部キーを足せず（ERROR 1826）、
        // MySQL が付ける名前の番号も、消す外部キーの番号の次から付ける（MySQL 8.4.13 で確かめた）
        const droppedForeignKeys = statement.actions.flatMap((a) => (a.kind === 'dropForeignKey' ? [a.name.name] : []));
        const sameNameAdded = statement.actions.find(
          (a) =>
            a.kind === 'addForeignKey' &&
            droppedForeignKeys.some((name) => sameName(name, a.foreignKey.constraintName)) &&
            state.table.foreignKeys.some((f) => sameName(f.constraintName, a.foreignKey.constraintName)),
        );
        const keyLengthBefore = state.known ? keyLengthProblems(state.table).map((p) => p.message) : [];
        const rowSizeBefore = state.known ? rowSizeProblem(state.table)?.message : undefined;
        const indexesBefore = [...state.table.indexes];
        const foreignKeysBefore = [...state.table.foreignKeys];
        let error: string | undefined =
          sameNameAdded?.kind === 'addForeignKey'
            ? `外部キー ${sameNameAdded.foreignKey.constraintName} を消す文で、同じ名前の外部キーを足すと、MySQL はエラーにします（ERROR 1826）。消す文と足す文を分けます。`
            : undefined;
        // 外部キーのある表のエンジンを変える誤りは、ほかの誤りより先に調べられる（MySQL 8.4.13 で確かめた）
        error ??= engineChangeError(state, statement, tables);
        if (state.known) error ??= sameStatementTargetError(state.table, statement);
        const checksBefore = state.table.checks.flatMap((check) => (check.name === undefined ? [] : [check.name]));
        const { actions, temporaryNames } = swapRenames(state, statement, tables);
        // 同じ文で消す CHECK 制約と外部キーの名前。列を消したり名前を変えたりする誤りでは数えない（MySQL 8.4.13 で確かめた）
        const droppedConstraints = statement.actions.flatMap((a) =>
          a.kind === 'dropCheck' || a.kind === 'dropForeignKey' ? [a.name.name] : [],
        );
        const original = (name: string) => temporaryNames.get(name) ?? name;
        // 足す索引・CHECK 制約・外部キーは、ほかの変更をすべて当ててから足す（addsConstraint）
        const order = [
          ...actions.flatMap((action, i) => (addsConstraint(action) ? [] : [{ action, i, second: false }])),
          ...actions.flatMap((action, i) =>
            addsConstraint(action) ? [{ action, i, second: false }] : [{ action, i, second: true }],
          ),
        ];
        for (const { action, i, second } of order) {
          if (second) {
            addInlineConstraints(state, action);
            continue;
          }
          // 同じ CHECK 制約を 2 回消してもエラーにならない（MySQL 8.4.13 で確かめた）ので、2 回目は飛ばす
          if (
            action.kind === 'dropCheck' &&
            actions.slice(0, i).some((a) => a.kind === 'dropCheck' && sameName(a.name.name, action.name.name))
          ) {
            continue;
          }
          // 同じ文で前に消した列と一緒に消えた CHECK 制約は、消す文を書いてもエラーにならない（MySQL 8.4.13 で確かめた）
          if (
            action.kind === 'dropCheck' &&
            checksBefore.some((name) => sameName(name, action.name.name)) &&
            !state.table.checks.some((check) => sameName(check.name, action.name.name))
          ) {
            continue;
          }
          if (action.kind === 'changeColumn' || action.kind === 'modifyColumn') {
            const oldName = action.kind === 'changeColumn' ? action.oldName.name : action.column.name;
            const previous = state.table.columns[columnIndex(state.table, oldName)];
            if (previous) previousColumns.set(statement.actions[i]!, withIndexFlags(state.table, { ...previous, name: original(previous.name) }));
          }
          const actionProblem = actionError(state, action, tables, droppedConstraints);
          error ??= actionProblem && [...temporaryNames].reduce((text, [temporary, name]) => text.split(temporary).join(name), actionProblem);
          applyAlterAction(state, action, tables, droppedForeignKeys, false);
        }
        makePrimaryKeyNotNull(state, statement);
        pruneForeignKeyIndexes(state.table);
        const addedForeignKeys = state.table.foreignKeys.filter((f) => !foreignKeysBefore.includes(f));
        // 列をすべて消すときは、ほかの誤りより先に ERROR 1090 になる（MySQL 8.4.13 で確かめた）
        if (state.known && state.table.columns.length === 0) error ??= structureError(state.table);
        error ??= positionError(state, statement, columnsBefore);
        error ??= generatedDependencyError(
          state,
          columnsBefore,
          indexesBefore,
          statement.actions.flatMap((a) => (a.kind === 'addColumn' ? [a.column.name] : [])),
        );
        error ??= partitionReferencedError(state, statement, tables);
        error ??= foreignKeyIndexError(state, indexesBefore, tables);
        // 外部キーのために MySQL が作る索引も、索引の名前の重なりや無い列の誤りで数える（MySQL 8.4.13 で確かめた）
        if (!error) ensureForeignKeyIndexes(state);
        if (state.known && statement.actions.some((a) => a.kind === 'convertCharset')) error ??= convertKeyLengthError(state.table);
        if (state.known) error ??= definitionError(state.table);
        // 表のオプションの誤りは、オプションを変えた文でだけ調べる
        const optionProblems = statement.actions.some((a) => a.kind === 'tableOptions') ? tableOptionProblems(state.table, true) : [];
        error ??= optionsCharsetError(
          statement.actions.flatMap((a) => (a.kind === 'tableOptions' ? a.options : [])),
          `表 ${tableName(state.table.table)} `,
        );
        error ??= optionProblems.find((p) => p.fails)?.message;
        error ??= constraintNameError(state, tables);
        error ??= foreignKeyParentError(state, tables, addedForeignKeys);
        const typeWarnings: string[] = [];
        error ??= foreignKeyTypeError(
          state,
          tables,
          {
            foreignKeys: addedForeignKeys,
            // CONVERT TO CHARACTER SET は、文字列の列をすべて変える
            columns: statement.actions.flatMap((a) =>
              a.kind === 'changeColumn' || a.kind === 'modifyColumn'
                ? [a.column.name]
                : a.kind === 'convertCharset'
                  ? state.table.columns.filter((c) => c.type.textual).map((c) => c.name)
                  : [],
            ),
          },
          typeWarnings,
        );
        // ALGORITHM と LOCK でできない変更は、ほかの誤りのあとに調べられる
        if (state.known) {
          error ??= onlineDdlError(
            state.table,
            columnsBefore,
            statement.actions,
            statement.actions.flatMap((a) => (a.kind === 'algorithm' ? [`ALGORITHM=${a.value}`] : a.kind === 'lock' ? [`LOCK=${a.value}`] : [])),
            engineBefore,
          );
        }
        if (error) {
          failed(statement, error, snapshot);
        } else {
          ensureForeignKeyIndexes(state);
          if (!state.table.temporary && !exactTable(nameBefore, state.table.table)) {
            gone.push({ name: nameBefore, how: '名前を変えた' });
            unGone(state.table.table);
          }
          const warnings = [
            ...dropIgnoredForeignKeys(state),
            ...(state.known ? onlineForeignKeyWarnings(statement.actions, engineBefore) : []),
            ...typeWarnings,
            ...statement.actions.flatMap((a) =>
              a.kind === 'setDefault' && state.table.columns[columnIndex(state.table, a.column.name)]?.autoIncrement
                ? [`列 ${a.column.name} は AUTO_INCREMENT なので、MySQL は SET DEFAULT をエラーにはしませんが、既定値を付けません。`]
                : [],
            ),
            ...(statement.actions.some((a) => a.kind === 'tableOptions' && a.options.some((o) => o.name === 'ENGINE')) ? engineWarnings(state.table) : []),
            ...optionProblems.map((p) => p.message),
            // 足した列と変えた列だけを見る。文字セットは表から受け継いだあとの列で決める
            ...strictModeWarnings(
              statement.actions.flatMap((a) =>
                a.kind === 'addColumn' || a.kind === 'changeColumn' || a.kind === 'modifyColumn' || a.kind === 'setDefault'
                  ? state.table.columns.filter((c) => sameName(c.name, a.column.name))
                  : [],
              ),
            ),
            ...commentWarnings(
              state.table,
              statement.actions.some((a) => a.kind === 'tableOptions' && a.options.some((o) => o.name === 'COMMENT')),
              state.table.indexes.filter((index) => !indexesBefore.includes(index)),
            ),
            ...fulltextParserWarnings(state.table.indexes.filter((index) => !indexesBefore.includes(index))),
            ...foreignKeyUniqueKeyWarnings(state, tables, addedForeignKeys),
            ...referencedKeyDropWarnings(state, indexesBefore, tables),
            // 前からある索引の注意は、CREATE TABLE で伝えたので繰り返さない
            ...(state.known ? keyLengthProblems(state.table).map((p) => p.message).filter((m) => !keyLengthBefore.includes(m)) : []),
            ...(state.known && rowSizeProblem(state.table) && rowSizeProblem(state.table)!.message !== rowSizeBefore ? [rowSizeProblem(state.table)!.message] : []),
          ];
          if (warnings.length > 0) problems.set(statement, warnings.map((message) => ({ message, fails: false })));
        }
        break;
      }
      case 'createIndex': {
        const state = find(statement.table);
        if (!state) {
          const missing = goneError(statement.table);
          if (missing) rejected(statement, missing);
          else notCreated(statement.table, 'CREATE INDEX の索引', statement.sourceSpan);
          break;
        }
        const indexesBefore = [...state.table.indexes];
        const keyLengthBefore = state.known ? keyLengthProblems(state.table).map((p) => p.message) : [];
        // 索引を足したあとの表で、ALTER TABLE ADD INDEX と同じ誤りを調べる（全文索引に入れられない列、索引の大きさなど）
        const error = state.known
          ? (addIndexError(state, statement.index) ??
            definitionError(withIndex(state.table, statement.index)) ??
            onlineDdlError(
              state.table,
              state.table.columns,
              [{ kind: 'addIndex', index: statement.index, sourceSpan: statement.sourceSpan }],
              statement.options,
              otherEngine(state.table),
            ))
          : undefined;
        if (error) {
          problems.set(statement, [{ message: error, fails: true }]);
          notes.push({ message: `${statementLabel(statement)} は MySQL がエラーにするので、表の定義に当てていません。${error}`, sourceSpan: statement.sourceSpan });
          break;
        }
        addIndex(state, { ...statement.index, sourceSpan: statement.sourceSpan }, statement.sourceSpan);
        ensureForeignKeyIndexes(state);
        // ALTER TABLE ADD INDEX と同じ注意を出す
        const added = state.table.indexes.filter((index) => !indexesBefore.includes(index));
        const warnings = [
          ...commentWarnings(state.table, false, added),
          ...fulltextParserWarnings(added),
          ...(state.known ? keyLengthProblems(state.table).map((p) => p.message).filter((m) => !keyLengthBefore.includes(m)) : []),
        ];
        if (warnings.length > 0) problems.set(statement, warnings.map((message) => ({ message, fails: false })));
        break;
      }
      case 'dropIndex': {
        const state = find(statement.table);
        if (!state) {
          const missing = goneError(statement.table);
          if (missing) rejected(statement, missing);
          else notCreated(statement.table, 'DROP INDEX の削除', statement.sourceSpan);
          break;
        }
        const snapshot = takeSnapshot(tables);
        const indexesBefore = [...state.table.indexes];
        if (state.known && !findIndex(state.table, statement.index.name)) {
          failed(statement, `索引 ${statement.index.name} は表 ${tableName(state.table.table)} に無いので、MySQL はエラーにします（ERROR 1091）。`, snapshot);
          break;
        }
        const onlineError = state.known
          ? onlineDdlError(
              state.table,
              state.table.columns,
              [{ kind: 'dropIndex', index: statement.index, sourceSpan: statement.sourceSpan }],
              statement.options,
              otherEngine(state.table),
            )
          : undefined;
        dropIndexNamed(state, statement.index.name, statement.sourceSpan);
        const error = foreignKeyIndexError(state, indexesBefore, tables) ?? onlineError;
        if (error) failed(statement, error, snapshot);
        else {
          ensureForeignKeyIndexes(state);
          const warnings = referencedKeyDropWarnings(state, indexesBefore, tables);
          if (warnings.length > 0) problems.set(statement, warnings.map((message) => ({ message, fails: false })));
        }
        break;
      }
      case 'renameTable': {
        const snapshot = takeSnapshot(tables);
        let error: string | undefined;
        const renamed: { from: DdlName; to: DdlName }[] = [];
        const warnings: string[] = [];
        for (const { from, to } of statement.renames) {
          // RENAME TABLE は一時表の名前を変えない（一時表は ALTER TABLE … RENAME TO で変える。MySQL 8.4.13 で確かめた）
          const state = find(from, false);
          const existing = find(to, false);
          if (badName(to.name)) {
            error = badNameMessage('表', to.name, '1103');
            break;
          }
          if (state && exactTable(state.table.table, to)) {
            error = `表 ${tableName(to)} を同じ名前に変えようとしているので、MySQL はエラーにします（ERROR 1050）。`;
            break;
          }
          if (existing && existing !== state && exactTable(existing.table.table, to)) {
            error = `表 ${tableName(to)} はもうあるので、MySQL はエラーにします（ERROR 1050）。`;
            break;
          }
          if (!state) {
            // 同じ文の前の組で名前を変えた表は、もう無い（MySQL 8.4.13 で確かめた）
            if (renamed.some((r) => exactTable(r.from, from))) {
              error = `表 ${tableName(from)} は、この RENAME TABLE の前の組で名前を変えたので無く、MySQL はエラーにします（ERROR 1146）。`;
              break;
            }
            error = goneError(from);
            if (error) break;
            if (find(from, true)) {
              warnings.push(
                `表 ${tableName(from)} は一時表で、RENAME TABLE は一時表の名前を変えないので、同じ名前の普通の表が無ければ、MySQL はエラーにします（ERROR 1146）。一時表の名前は ALTER TABLE … RENAME TO で変えます。`,
              );
            } else {
              notCreated(from, 'RENAME TABLE の名前の変更', statement.sourceSpan);
            }
            continue;
          }
          renamed.push({ from: state.table.table, to });
          state.createdAs ??= state.table.table;
          renameReferencedTable(tables, state.table.table, to, statement.sourceSpan);
          renameGeneratedNames(state, to);
          state.table.table = to;
          state.altered = true;
        }
        if (error) failed(statement, error, snapshot);
        else {
          for (const { from, to } of renamed) {
            unGone(to);
            gone.push({ name: from, how: '名前を変えた' });
          }
          if (warnings.length > 0) problems.set(statement, warnings.map((message) => ({ message, fails: false })));
        }
        break;
      }
      case 'dropTable': {
        // 同じ表を 2 回書くと、IF EXISTS を書いても ERROR 1066 になる。無いと分かる表は IF EXISTS を書かなければ ERROR 1051 で、
        // ほかの表も消さない（MySQL 8.4.13 で確かめた）
        const twice = statement.tables.find((name, i) => statement.tables.findIndex((other) => exactTable(other, name)) !== i);
        const dropError = twice
          ? `表 ${tableName(twice)} を 2 回書いたので、MySQL はエラーにします（ERROR 1066）。`
          : statement.ifExists || statement.temporary
            ? undefined
            : statement.tables.map((name) => goneError(name, '1051')).find((message) => message !== undefined);
        if (dropError) {
          rejected(statement, dropError);
          break;
        }
        const dropping = statement.tables.map((name) => find(name, statement.temporary ? true : undefined)).filter((state): state is DdlTableState => state !== undefined);
        // ほかの表の外部キーが参照している表は、foreign_key_checks が 1 なら消せない（ERROR 3730）。
        // mysqldump の出力のように foreign_key_checks を 0 にしてから消すことが多いので、表の定義には当てる
        for (const state of dropping) {
          const child = referencingForeignKeys(tables, state.table).find(({ state: other }) => !dropping.includes(other));
          if (child) {
            const list = problems.get(statement) ?? [];
            list.push({
              message: `表 ${tableName(state.table.table)} は表 ${tableName(child.state.table.table)} の外部キー ${child.foreignKey.constraintName} が参照しているので、foreign_key_checks が 1 なら MySQL はエラーにします（ERROR 3730）。`,
              fails: false,
            });
            problems.set(statement, list);
          }
        }
        for (const state of dropping) {
          state.droppedBy = statement.sourceSpan;
          if (!state.table.temporary) gone.push({ name: state.table.table, how: '削除した' });
        }
        break;
      }
      case 'truncateTable': {
        // ほかの表の外部キーが参照している表は、foreign_key_checks が 1 なら空にできない（ERROR 1701。自分自身への外部キーは除く。
        // MySQL 8.4.13 で確かめた）。DROP TABLE と同じく、foreign_key_checks を 0 にしてから実行することがあるので、注意として伝える
        const state = find(statement.table);
        const missing = state ? undefined : goneError(statement.table);
        if (missing) {
          rejected(statement, missing);
          break;
        }
        const child = state && referencingForeignKeys(tables, state.table).find(({ state: other }) => other !== state);
        if (child) {
          problems.set(statement, [
            {
              message: `表 ${tableName(state.table.table)} は表 ${tableName(child.state.table.table)} の外部キー ${child.foreignKey.constraintName} が参照しているので、foreign_key_checks が 1 なら MySQL はエラーにします（ERROR 1701）。`,
              fails: false,
            },
          ]);
        }
        break;
      }
      case 'createDatabase': {
        const name = statement.name.name;
        const error =
          (badName(name) ? badNameMessage('データベース', name, '1102') : undefined) ??
          systemSchemaError(name, statement.ifNotExists ? 'createIfNotExists' : 'create') ??
          databaseCharsetError(statement.options, name) ??
          (databases.get(name) === true && !statement.ifNotExists
            ? `データベース ${name} はこの SQL の前の文で作ったので、MySQL はエラーにします（ERROR 1007）。`
            : undefined);
        if (error) problems.set(statement, [{ message: error, fails: true }]);
        else databases.set(name, true);
        break;
      }
      case 'dropDatabase': {
        const name = statement.name.name;
        const systemError = systemSchemaError(name, 'drop');
        if (systemError) {
          problems.set(statement, [{ message: systemError, fails: true }]);
          break;
        }
        if (databases.get(name) === false && !statement.ifExists) {
          problems.set(statement, [{ message: `データベース ${name} はこの SQL の前の文で削除したので、MySQL はエラーにします（ERROR 1008）。`, fails: true }]);
          break;
        }
        // 一時表はデータベースを削除しても残る（MySQL 8.4 で確かめた）
        const dropping = tables.filter((state) => !state.droppedBy && !state.table.temporary && schemaOf(state.table.table) === name);
        for (const state of dropping) {
          // 別のデータベースの表の外部キーが参照しているときの扱いは、DROP TABLE と同じ
          const child = referencingForeignKeys(tables, state.table).find(({ state: other }) => !dropping.includes(other));
          if (!child) continue;
          problems.set(statement, [
            ...(problems.get(statement) ?? []),
            {
              message: `表 ${tableName(state.table.table)} は表 ${tableName(child.state.table.table)} の外部キー ${child.foreignKey.constraintName} が参照しているので、foreign_key_checks が 1 なら MySQL はエラーにします（ERROR 3730）。`,
              fails: false,
            },
          ]);
        }
        for (const state of dropping) {
          state.droppedBy = statement.sourceSpan;
          gone.push({ name: state.table.table, how: '削除した' });
        }
        databases.set(name, false);
        break;
      }
      default:
        break;
    }
  }
  return { tables, notes, previousColumns, problems };
}

/**
 * ALTER TABLE の RENAME COLUMN と CHANGE は、どれも文の前の列の名前を指す。列の名前を入れ替える文
 * （RENAME COLUMN a TO b, RENAME COLUMN b TO a）は、順に当てると名前が重なるので、名前を変える列を先に仮の名前にし、
 * 変更は仮の名前を指すように書き換える（MySQL 8.4.13 で、2 つの列の名前が入れ替わることを確かめた）
 */
function swapRenames(
  state: DdlTableState,
  statement: DdlAlterTable,
  tables: readonly DdlTableState[],
): { actions: DdlAlterAction[]; temporaryNames: Map<string, string> } {
  const temporaryNames = new Map<string, string>();
  const renames = statement.actions.filter(
    (a): a is Extract<DdlAlterAction, { kind: 'renameColumn' | 'changeColumn' }> =>
      a.kind === 'renameColumn' || (a.kind === 'changeColumn' && !sameName(a.oldName.name, a.column.name)),
  );
  const newName = (a: (typeof renames)[number]) => (a.kind === 'renameColumn' ? a.newName.name : a.column.name);
  const swapping = renames.some((a) => renames.some((b) => b !== a && sameName(newName(a), b.oldName.name)));
  if (!swapping) return { actions: [...statement.actions], temporaryNames };
  const temporaryFor = new Map<DdlAlterAction, string>();
  renames.forEach((action, i) => {
    if (columnIndex(state.table, action.oldName.name) < 0) return;
    // 列の名前には使えない文字（U+0001）で始めて、書いた名前と重ならないようにする
    const temporary = `\u0001${i}`;
    temporaryFor.set(action, temporary);
    temporaryNames.set(temporary, action.oldName.name);
    const rename: DdlAlterAction = {
      kind: 'renameColumn',
      oldName: action.oldName,
      newName: { name: temporary, sourceSpan: action.oldName.sourceSpan },
      sourceSpan: action.sourceSpan,
    };
    applyAlterAction(state, rename, tables);
  });
  const actions = statement.actions.map((action) => {
    const temporary = temporaryFor.get(action);
    if (!temporary || (action.kind !== 'renameColumn' && action.kind !== 'changeColumn')) return action;
    return { ...action, oldName: { ...action.oldName, name: temporary } };
  });
  return { actions, temporaryNames };
}

/**
 * ALTER TABLE で主キーに入れた列は、MySQL が NOT NULL にする（SHOW CREATE TABLE で NOT NULL になる）。
 * 同じ文で NULL と書いた列は変えない（MySQL はエラーにする。ERROR 1171）。どちらも MySQL 8.4.13 で確かめた
 */
function makePrimaryKeyNotNull(state: DdlTableState, statement: DdlAlterTable): void {
  if (!statement.actions.some((a) => a.kind === 'addIndex' && a.index.kind === 'PRIMARY')) return;
  const primary = state.table.indexes.find((index) => index.kind === 'PRIMARY');
  if (!primary) return;
  const explicitNull = statement.actions.flatMap((a) =>
    (a.kind === 'addColumn' || a.kind === 'changeColumn' || a.kind === 'modifyColumn') && a.column.nullable === true ? [a.column.name] : [],
  );
  for (const part of primary.parts) {
    const at = part.column === undefined ? -1 : columnIndex(state.table, part.column);
    const column = state.table.columns[at];
    if (!column || column.nullable === false || explicitNull.some((name) => sameName(name, column.name))) continue;
    const notNull = { ...column, nullable: false };
    state.table.columns[at] = notNull;
    mark(state, notNull, state.changes.get(column)?.kind ?? 'changed', statement.sourceSpan);
  }
}

/**
 * AFTER に書いた列が同じ文で消すか名前を変える列か、動かす列そのもの。MySQL は AFTER の列を文のあとの表で探すので、
 * エラーにする（MySQL 8.4.13 で確かめた。前の変更で足した列や名前を変えたあとの列は使える）
 */
function positionError(state: DdlTableState, statement: DdlAlterTable, columnsBefore: readonly DdlColumn[]): string | undefined {
  for (const action of statement.actions) {
    if (action.kind !== 'addColumn' && action.kind !== 'changeColumn' && action.kind !== 'modifyColumn') continue;
    const after = action.position && 'after' in action.position ? action.position.after.name : undefined;
    if (after === undefined) continue;
    const moved = action.kind === 'changeColumn' ? action.oldName.name : action.kind === 'modifyColumn' ? action.column.name : undefined;
    if (moved !== undefined && sameName(moved, after)) {
      return `列 ${after} は自分自身の後ろ（AFTER ${after}）には動かせないので、MySQL はエラーにします（ERROR 1054）。`;
    }
    const existedBefore = columnsBefore.some((column) => sameName(column.name, after));
    if (existedBefore && columnIndex(state.table, after) < 0) {
      return `AFTER に書いた列 ${after} は、同じ文で消すか名前を変えるので、MySQL はエラーにします（ERROR 1054）。`;
    }
  }
  return undefined;
}

/**
 * ALTER TABLE のあとも残る生成列・式の既定値・関数の索引の式が、消した列や名前を変えた列を使っている。MySQL は式を書き換えないのでエラーにする。
 * 同じ文で生成列も消すか、式を書き直せばエラーにならない（MySQL 8.4.13 で確かめた）
 */
function generatedDependencyError(
  state: DdlTableState,
  columnsBefore: readonly DdlColumn[],
  indexesBefore: readonly DdlIndex[] = state.table.indexes,
  addedColumns: readonly string[] = [],
): string | undefined {
  const gone = columnsBefore.filter((column) => columnIndex(state.table, column.name) < 0).map((column) => column.name);
  if (gone.length === 0) return undefined;
  const cannot = '消したり名前を変えたりすると MySQL はエラーにします';
  // 同じ文で足した列と索引の式は、変えたあとの列の名前で列を探すので、無い列の誤り（ERROR 1054）になる（MySQL 8.4.13 で確かめた）
  const unknown = (used: string, what: string) =>
    `${what}が、表 ${tableName(state.table.table)} に無い列 ${used} を使っているので、MySQL はエラーにします（ERROR 1054）。`;
  for (const column of state.table.columns) {
    const added = addedColumns.some((name) => sameName(name, column.name));
    const generated = column.generated && columnsInExpr(column.generated.expr, gone)[0];
    if (generated) {
      return added
        ? unknown(generated, `生成列 ${column.name} の式`)
        : `列 ${generated} は生成列 ${column.name} の式が使っているので、${cannot}（ERROR 3108）。`;
    }
    const byDefault = column.default?.kind === 'expr' && columnsInExpr(column.default.text, gone)[0];
    if (byDefault) {
      return added
        ? unknown(byDefault, `列 ${column.name} の既定値の式`)
        : `列 ${byDefault} は列 ${column.name} の既定値の式が使っているので、${cannot}（ERROR 3766）。`;
    }
  }
  for (const index of state.table.indexes) {
    const added = indexesBefore.every((other) => !sameName(indexName(other), indexName(index)));
    for (const part of index.parts) {
      const used = part.expr !== undefined && columnsInExpr(part.expr, gone)[0];
      if (!used) continue;
      return added
        ? unknown(used, `索引 ${indexName(index)} の式`)
        : `列 ${used} は索引 ${indexName(index)} の式が使っているので、${cannot}（ERROR 3837）。`;
    }
  }
  const partition = state.table.partition && readPartition(state.table.partition.text, gone);
  const byPartition = partition && partition.columns[0];
  if (byPartition) return `列 ${byPartition} はパーティションの分け方に使っているので、${cannot}（ERROR 3855）。`;
  return undefined;
}

/**
 * ほかの表の外部キーが参照している表を、ALTER TABLE … PARTITION BY でパーティションに分ける誤り。
 * foreign_key_checks を 0 にしてもエラーになる（ERROR 1506。MySQL 8.4.13 で確かめた）
 */
function partitionReferencedError(state: DdlTableState, statement: DdlAlterTable, tables: readonly DdlTableState[]): string | undefined {
  if (!statement.actions.some((action) => action.kind === 'partition' && action.operation === 'PARTITION BY')) return undefined;
  const child = referencingForeignKeys(tables, state.table).find(({ state: other }) => other !== state);
  if (!child) return undefined;
  return `表 ${tableName(state.table.table)} は表 ${tableName(child.state.table.table)} の外部キー ${child.foreignKey.constraintName} が参照しているので、パーティションに分けられず、MySQL はエラーにします（ERROR 1506）。`;
}

/**
 * 1 つの ALTER TABLE の中で、列・索引・CHECK 制約を指す変更の誤り。MySQL は文の前の表の定義で名前を探し、消す変更を先に当てる。
 * - 列: DROP COLUMN は前からある列だけを消せる（2 回目や足した列は ERROR 1091）。MODIFY・CHANGE・RENAME COLUMN・ALTER COLUMN は、
 *   前からある列のうち、消さない列を 1 つの変更で 1 回だけ指せる（ほかは 1054）
 * - 索引: DROP INDEX は前からある索引だけ（1091）。RENAME INDEX・ALTER INDEX は前からある索引のうち消さない索引だけ（1176）
 * - CHECK 制約: DROP CHECK は前からある CHECK 制約だけ（3821、DROP CONSTRAINT は 3940。同じ制約を 2 回消すのはよい）。
 *   ALTER CHECK は消さない CHECK 制約だけ
 * どれも MySQL 8.4.13 で確かめた
 */
function sameStatementTargetError(table: DdlCreateTable, statement: DdlAlterTable): string | undefined {
  const where = `表 ${tableName(table.table)} の`;
  const has = (list: readonly string[], name: string) => list.some((n) => sameName(n, name));
  const columns = table.columns.map((c) => c.name);
  const indexes = table.indexes.map(indexName);
  const checks = table.checks.flatMap((c) => (c.name === undefined ? [] : [c.name]));
  const droppedColumns: string[] = [];
  const droppedIndexes: string[] = [];
  const droppedChecks: string[] = [];
  for (const action of statement.actions) {
    if (action.kind === 'dropColumn') {
      const name = action.column.name;
      if (!has(columns, name) || has(droppedColumns, name)) {
        return `列 ${name} は、この文の前の${where}列に無いか、この文で 2 回消しているので、MySQL はエラーにします（ERROR 1091）。`;
      }
      droppedColumns.push(name);
    } else if (action.kind === 'dropIndex' || action.kind === 'dropPrimaryKey') {
      const name = action.kind === 'dropIndex' ? action.index.name : 'PRIMARY';
      if (!has(indexes, name) || has(droppedIndexes, name)) {
        return `索引 ${name} は、この文の前の${where}索引に無いか、この文で 2 回消しているので、MySQL はエラーにします（ERROR 1091）。`;
      }
      droppedIndexes.push(name);
    } else if (action.kind === 'dropCheck' && has(table.checks.flatMap((c) => (c.name === undefined ? [] : [c.name])), action.name.name)) {
      droppedChecks.push(action.name.name);
    }
  }
  const usedColumns: string[] = [];
  for (const action of statement.actions) {
    const target =
      action.kind === 'modifyColumn'
        ? action.column.name
        : action.kind === 'changeColumn' || action.kind === 'renameColumn'
          ? action.oldName.name
          : action.kind === 'setDefault' || action.kind === 'dropDefault' || action.kind === 'setColumnVisibility'
            ? action.column.name
            : undefined;
    if (target !== undefined) {
      if (!has(columns, target) || has(droppedColumns, target) || has(usedColumns, target)) {
        return `列 ${target} は、この文の前の${where}列に無いか、この文でほかにも消したり変えたりしているので、MySQL はエラーにします（ERROR 1054）。1 つの列は 1 つの文で 1 回だけ変えられます。`;
      }
      usedColumns.push(target);
      // 名前を入れ替える変更は前もって当てるので、CHECK 制約が使う列の名前の変更（ERROR 3959）をここで調べる
      const renamed = action.kind === 'renameColumn' || (action.kind === 'changeColumn' && !sameName(action.oldName.name, action.column.name));
      // 同じ文で消す CHECK 制約は数えない（MySQL 8.4.13 で確かめた）
      const check = renamed
        ? table.checks.find((c) => has(checkColumns(c, columns), target) && !(c.name !== undefined && has(droppedChecks, c.name)))
        : undefined;
      if (check) return `列 ${target} は CHECK 制約 ${check.name} が使っているので、名前を変えると MySQL はエラーにします（ERROR 3959）。`;
    }
    const index = action.kind === 'renameIndex' ? action.oldName.name : action.kind === 'setIndexVisibility' ? action.index.name : undefined;
    if (index !== undefined && (!has(indexes, index) || has(droppedIndexes, index))) {
      return `索引 ${index} は、この文の前の${where}索引に無いか、この文で消しているので、MySQL はエラーにします（ERROR 1176）。`;
    }
    if (action.kind === 'dropCheck' && !has(checks, action.name.name) && !action.constraint) {
      return `CHECK 制約 ${action.name.name} は、この文の前の${where}CHECK 制約に無いので、MySQL はエラーにします（ERROR 3821）。`;
    }
    if (action.kind === 'alterCheck' && has(droppedChecks, action.name.name)) {
      return `CHECK 制約 ${action.name.name} は、この文で消しているので、MySQL はエラーにします（ERROR 3821）。`;
    }
  }
  return undefined;
}

/** 注記で文を指す名前（CREATE TABLE t など） */
function statementLabel(statement: DdlStatement): string {
  switch (statement.kind) {
    case 'createTable':
      return `CREATE TABLE ${tableName(statement.table)}`;
    case 'alterTable':
      return `ALTER TABLE ${tableName(statement.table)}`;
    case 'createIndex':
      return `CREATE INDEX ${statement.index.name ?? ''}`.trim();
    case 'dropIndex':
      return `DROP INDEX ${statement.index.name}`;
    case 'renameTable':
      return 'RENAME TABLE';
    default:
      return 'この文';
  }
}

type Snapshot = { state: DdlTableState; saved: Omit<DdlTableState, 'changes' | 'removed'> & { changes: Map<object, DdlChange>; removed: DdlRemoved[] } }[];

/** 表の定義を、文を当てる前に戻せるように写す */
function takeSnapshot(tables: readonly DdlTableState[]): Snapshot {
  return tables.map((state) => ({
    state,
    saved: {
      ...state,
      table: {
        ...state.table,
        columns: [...state.table.columns],
        indexes: [...state.table.indexes],
        foreignKeys: [...state.table.foreignKeys],
        checks: [...state.table.checks],
        options: [...state.table.options],
      },
      changes: new Map(state.changes),
      removed: [...state.removed],
    },
  }));
}

function restore(tables: DdlTableState[], snapshot: Snapshot): void {
  for (const { state, saved } of snapshot) {
    for (const key of Object.keys(state) as (keyof DdlTableState)[]) delete state[key];
    Object.assign(state, saved);
  }
  tables.length = snapshot.length;
}

/**
 * 外部キーの子か親になっている InnoDB の表のエンジンを、InnoDB 以外に変える誤り（15.1.20.5 FOREIGN KEY Constraints）。
 * 同じ文で外部キーを消しても、foreign_key_checks を 0 にしても、MySQL 8.4.13 はエラーにした
 */
function engineChangeError(state: DdlTableState, statement: DdlAlterTable, tables: readonly DdlTableState[]): string | undefined {
  const engine = statement.actions
    .flatMap((a) => (a.kind === 'tableOptions' ? a.options.filter((o) => o.name === 'ENGINE') : []))
    .at(-1)?.value;
  if (engine === undefined || otherEngine(state.table)) return undefined;
  const upper = engine.toUpperCase();
  if (!STORAGE_ENGINES.has(upper) || DISABLED_ENGINES.has(upper) || upper === 'INNODB' || upper === 'INNOBASE') return undefined;
  const child = state.table.foreignKeys.length > 0;
  const parent = referencingForeignKeys(tables, state.table).length > 0;
  if (!child && !parent) return undefined;
  const role = child && parent ? '外部キーの子と親' : child ? '外部キーの子' : '外部キーの親';
  return `表 ${tableName(state.table.table)} は${role}になっているので、ストレージエンジンを ${engine} に変えられず、MySQL はエラーにします（ERROR 3776）。同じ文で外部キーを消しても、foreign_key_checks を 0 にしてもエラーになるので、外部キーは先に別の文で消します。`;
}

/** ALGORITHM・LOCK の指定でできない変更。値はそのときのエラーの番号 */
interface OnlineLimit {
  what: string;
  instant?: string;
  inplace?: string;
  lockNone?: string;
  lockShared?: string;
}

/**
 * ALGORITHM と LOCK で指定したやり方では MySQL ができない変更（17.12.1 Online DDL Operations）。
 * InnoDB と MyISAM の表だけを調べ、表の作り（全文索引の有無など）で変わらないものだけを返す。どれも MySQL 8.4.13 で確かめた
 */
function onlineDdlError(
  table: DdlCreateTable,
  columnsBefore: readonly DdlColumn[],
  actions: readonly DdlAlterAction[],
  options: readonly string[],
  /** 文を当てる前の表のエンジン（InnoDB なら undefined） */
  engineBefore: string | undefined,
): string | undefined {
  const option = (key: string) => options.find((o) => o.startsWith(`${key}=`))?.slice(key.length + 1);
  const algorithm = option('ALGORITHM');
  const lock = option('LOCK');
  if (algorithm !== 'INSTANT' && algorithm !== 'INPLACE' && lock !== 'NONE' && lock !== 'SHARED') return undefined;
  const engine = engineBefore?.toUpperCase();
  if (engine !== undefined && engine !== 'MYISAM') return undefined;
  const myisam = engine === 'MYISAM';
  // ストレージエンジンを変えるときは、表を作り直す（InnoDB から InnoDB への作り直しは INPLACE でできる）
  if ((otherEngine(table)?.toUpperCase() ?? 'INNODB') !== (engine ?? 'INNODB')) {
    const limit: OnlineLimit = { what: 'ストレージエンジンの変更', instant: '1845', inplace: '1845', lockNone: '1846' };
    if (algorithm === 'INSTANT' || algorithm === 'INPLACE') return `${limit.what}は ALGORITHM=${algorithm} ではできないので、MySQL はエラーにします（ERROR 1845）。`;
    if (lock === 'NONE') return `${limit.what}は LOCK=NONE ではできないので、MySQL はエラーにします（ERROR 1846）。`;
  }
  // MyISAM の表は、ほとんどの変更を表を作り直して行う
  const copy = (what: string): OnlineLimit => ({ what, instant: '1845', inplace: '1845', lockNone: '1845' });
  const columnChange = (oldName: string, written: DdlColumn, position: unknown): OnlineLimit | undefined => {
    const previous = columnsBefore.find((c) => sameName(c.name, oldName));
    if (!previous) return undefined;
    // 表の既定から受け継いだ文字セットは、変えたあとの表の列にある
    const column = table.columns.find((c) => sameName(c.name, written.name)) ?? written;
    const what = `列 ${oldName} の変更`;
    const canonical = (type: DdlDataType) => INTEGER_TYPES[type.name] ?? type.name;
    // ENUM と SET は、値を後ろに足すだけなら作り直さないので調べない
    if (['ENUM', 'SET'].includes(previous.type.name) || ['ENUM', 'SET'].includes(column.type.name)) return undefined;
    if (canonical(previous.type) !== canonical(column.type) || previous.type.unsigned !== column.type.unsigned) {
      // エラーの番号は、CHECK 制約が使う列なら 1845 になることがある（MySQL 8.4.13 で確かめた）。ここでは制約の無い列の番号を書く
      return myisam ? copy(what) : { what, instant: '1846', inplace: '1846', lockNone: '1846' };
    }
    // VARCHAR の長さを入れる場所が 1 バイトから 2 バイトに変わる（255 バイトを超える）ときは、表を作り直す。
    // 文字セットが分からないときは、どの文字セットでも超えるとき（63 文字以下から 256 文字以上）だけにする
    if (!myisam && ['VARCHAR', 'VARCHARACTER', 'NVARCHAR'].includes(column.type.name) && previous.type.name === column.type.name) {
      const bytes = (c: DdlColumn, unknown: number) => Number(c.type.params[0] ?? 0) * (CHARSET_BYTES[columnCharset(c) ?? ''] ?? unknown);
      if (bytes(previous, 4) <= 255 && bytes(column, 1) > 255) return { what, instant: '1846', inplace: '1846', lockNone: '1846' };
    }
    const lengthChanged = !INTEGER_TYPES[column.type.name] && previous.type.params.join(',') !== column.type.params.join(',');
    const nullChanged = (previous.nullable === false) !== (column.nullable === false);
    if (lengthChanged || nullChanged || position !== undefined) return myisam ? copy(what) : { what, instant: '1845' };
    return undefined;
  };
  const limits = actions.flatMap((action): OnlineLimit[] => {
    if (action.kind === 'renameTable') return [{ what: '表の名前の変更', lockNone: '1845', lockShared: '1845' }];
    if (myisam) {
      switch (action.kind) {
        case 'addCheck':
          return [{ ...copy(ONLINE_ACTION_NAMES[action.kind] ?? ''), lockNone: '1846' }];
        case 'addColumn':
        case 'dropColumn':
        case 'addIndex':
        case 'dropIndex':
        case 'dropPrimaryKey':
        case 'dropCheck':
        case 'alterCheck':
        case 'addForeignKey':
        case 'convertCharset':
        case 'force':
        case 'setColumnVisibility':
          return [copy(ONLINE_ACTION_NAMES[action.kind] ?? '')];
        case 'tableOptions':
          return action.options.some((o) => !['COMMENT', 'KEY_BLOCK_SIZE', 'STATS_PERSISTENT', 'STATS_AUTO_RECALC', 'STATS_SAMPLE_PAGES'].includes(o.name))
            ? [copy('表のオプションの変更')]
            : [];
        case 'modifyColumn':
        case 'changeColumn': {
          const limit = columnChange(action.kind === 'changeColumn' ? action.oldName.name : action.column.name, action.column, action.position);
          return limit ? [limit] : [];
        }
        default:
          return [];
      }
    }
    switch (action.kind) {
      case 'addColumn':
        if (action.column.generated?.stored) return [{ what: 'STORED の生成列の追加', instant: '1845', inplace: '1845', lockNone: '1845' }];
        if (action.column.autoIncrement || action.column.type.name === 'SERIAL') {
          return [{ what: 'AUTO_INCREMENT の列の追加', instant: '1846', lockNone: '1846' }];
        }
        return [];
      case 'modifyColumn':
      case 'changeColumn': {
        const limit = columnChange(action.kind === 'changeColumn' ? action.oldName.name : action.column.name, action.column, action.position);
        return limit ? [limit] : [];
      }
      case 'addIndex':
        return action.index.kind === 'FULLTEXT'
          ? [{ what: '全文索引の追加', instant: '1846', lockNone: '1846' }]
          : [{ what: '索引の追加', instant: '1845' }];
      case 'dropIndex':
      case 'renameIndex':
      case 'setIndexVisibility':
        return [{ what: ONLINE_ACTION_NAMES[action.kind] ?? '', instant: '1845' }];
      case 'dropPrimaryKey':
        // 同じ文で主キーを足すときは、作り直さずにできる
        return actions.some((a) => a.kind === 'addIndex' && a.index.kind === 'PRIMARY')
          ? [{ what: '主キーの置き換え', instant: '1845' }]
          : [{ what: '主キーの削除', instant: '1846', inplace: '1846', lockNone: '1846' }];
      case 'addCheck':
        return [{ what: 'CHECK 制約の追加', instant: '1845', inplace: '1845', lockNone: '1846' }];
      case 'addForeignKey':
        // INPLACE は foreign_key_checks を 0 にするとできるので調べない
        return [{ what: '外部キーの追加', instant: '1846' }];
      case 'convertCharset':
        return [{ what: 'CONVERT TO CHARACTER SET', instant: '1846', inplace: '1846', lockNone: '1846' }];
      case 'tableOptions':
        return [{ what: '表のオプションの変更', instant: '1845' }];
      case 'force':
        return [{ what: 'FORCE', instant: '1845' }];
      default:
        return [];
    }
  });
  for (const limit of limits) {
    const fail = (setting: string, code: string | undefined) =>
      code && `${limit.what}は ${setting} ではできないので、MySQL はエラーにします（ERROR ${code}）。`;
    const message =
      (algorithm === 'INSTANT' && fail('ALGORITHM=INSTANT', limit.instant)) ||
      (algorithm === 'INPLACE' && fail('ALGORITHM=INPLACE', limit.inplace)) ||
      (lock === 'NONE' && fail('LOCK=NONE', limit.lockNone)) ||
      (lock === 'SHARED' && fail('LOCK=SHARED', limit.lockShared));
    if (message) return message;
  }
  return undefined;
}

/**
 * InnoDB の表に外部キーを足す ALTER TABLE は、foreign_key_checks が 1 なら ALGORITHM=INPLACE と LOCK=NONE でできない
 * （ERROR 1846）。0 ならできる（MySQL 8.4.13 で確かめた）ので、注意だけを出す
 */
function onlineForeignKeyWarnings(actions: readonly DdlAlterAction[], engineBefore: string | undefined): string[] {
  if (engineBefore !== undefined || !actions.some((a) => a.kind === 'addForeignKey')) return [];
  const setting = actions.flatMap((a) =>
    (a.kind === 'algorithm' && a.value === 'INPLACE') || (a.kind === 'lock' && a.value === 'NONE') ? [`${a.kind === 'algorithm' ? 'ALGORITHM' : 'LOCK'}=${a.value}`] : [],
  )[0];
  return setting
    ? [`外部キーの追加は、foreign_key_checks が 1（既定）なら ${setting} ではできないので、MySQL がエラーにします（ERROR 1846）。foreign_key_checks を 0 にするとできます。`]
    : [];
}

/** ALGORITHM・LOCK の誤りの文に書く、変更の呼び名 */
const ONLINE_ACTION_NAMES: Record<string, string> = {
  addColumn: '列の追加',
  dropColumn: '列の削除',
  addIndex: '索引の追加',
  dropIndex: '索引の削除',
  renameIndex: '索引の名前の変更',
  setIndexVisibility: '索引を見せるかどうかの変更',
  dropPrimaryKey: '主キーの削除',
  addCheck: 'CHECK 制約の追加',
  dropCheck: 'CHECK 制約の削除',
  alterCheck: 'CHECK 制約の変更',
  addForeignKey: '外部キーの追加',
  convertCharset: 'CONVERT TO CHARACTER SET',
  force: 'FORCE',
  setColumnVisibility: '列を見せるかどうかの変更',
};

/** 表 targetTable を参照する外部キー（削除した表のものを除く） */
function referencingForeignKeys(
  tables: readonly DdlTableState[],
  targetTable: DdlCreateTable,
): { state: DdlTableState; foreignKey: DdlForeignKey }[] {
  const result: { state: DdlTableState; foreignKey: DdlForeignKey }[] = [];
  // 外部キーは一時表を参照できない。同じ名前の一時表があっても、外部キーが参照するのはふつうの表（MySQL 8.4.13 で確かめた）
  if (targetTable.temporary) return result;
  const target = targetTable.table;
  for (const state of tables) {
    if (state.droppedBy) continue;
    for (const foreignKey of state.table.foreignKeys) {
      if (sameTable(foreignKey.reference.table, target)) result.push({ state, foreignKey });
    }
  }
  return result;
}

/** CHECK 制約が使う列 */
function checkColumns(check: DdlCheck, columnNames: readonly string[]): string[] {
  return check.column !== undefined ? [check.column] : columnsInExpr(check.expr, columnNames);
}

/**
 * ALTER TABLE の変更のうち、今の表の定義から MySQL がエラーにすると分かるもの。
 * どれも MySQL 8.4.13 で確かめた（foreign_key_checks を 0 にしてもエラーになる）
 */
function actionError(
  state: DdlTableState,
  action: DdlAlterAction,
  tables: readonly DdlTableState[],
  droppedConstraints: readonly string[] = [],
): string | undefined {
  const { table } = state;
  const dropped = (name: string | undefined) => droppedConstraints.some((n) => sameName(n, name));
  if (state.known) {
    const missing = missingError(state, action);
    if (missing) return missing;
    const imports = action.kind === 'tablespace' ? !action.discard : action.kind === 'partition' && action.operation === 'IMPORT PARTITION';
    const partitionProblem = action.kind === 'partition' ? partitionOperationError(state, action, tables) : undefined;
    if (partitionProblem) return partitionProblem;
    // この SQL で作った表にはデータファイルがある。先に消さないと取り込めない（MySQL 8.4 で確かめた）
    if (imports && !state.discarded && !table.temporary && otherEngine(table) === undefined) {
      return `表 ${tableName(table.table)} のデータファイル（.ibd）がまだあるので、MySQL はエラーにします（ERROR 1813）。先に DISCARD で消してから取り込みます。`;
    }
    if (action.kind === 'partition') return undefined;
  }
  const columnNames = table.columns.map((c) => c.name);
  const usedByCheck = (name: string, onlyWithOthers: boolean) =>
    table.checks.find((check) => {
      if (dropped(check.name)) return false;
      const used = checkColumns(check, columnNames);
      if (!used.some((c) => sameName(c, name))) return false;
      return !onlyWithOthers || used.some((c) => !sameName(c, name));
    });
  if (action.kind === 'renameTable') {
    const other = tables.find(
      (s) => s !== state && !s.droppedBy && s.table.temporary === table.temporary && exactTable(s.table.table, action.newName),
    );
    if (other) return `表 ${tableName(action.newName)} はもうあるので、MySQL はエラーにします（ERROR 1050）。`;
  }
  if (action.kind === 'dropColumn') {
    const name = action.column.name;
    if (columnIndex(table, name) < 0) return undefined;
    // 最後の列を消すときは、外部キーより先に、列をすべて消す誤り（ERROR 1090）になる（MySQL 8.4.13 で確かめた）
    if (table.columns.length === 1) return undefined;
    const own = table.foreignKeys.find((f) => f.columns.some((c) => sameName(c, name)) && !dropped(f.constraintName));
    if (own) return `列 ${name} は外部キー ${own.constraintName} が使っているので、MySQL はエラーにします（ERROR 1828）。`;
    const child = referencingForeignKeys(tables, table).find(({ foreignKey }) =>
      foreignKey.reference.columns.some((c) => sameName(c, name)),
    );
    if (child) {
      return `列 ${name} は表 ${tableName(child.state.table.table)} の外部キー ${child.foreignKey.constraintName} が参照しているので、MySQL はエラーにします（ERROR 1829）。`;
    }
    // その列だけを使う CHECK 制約は一緒に消えるが、ほかの列も使う CHECK 制約があるとエラーになる
    const check = usedByCheck(name, true);
    if (check) return `列 ${name} は CHECK 制約 ${check.name} が使っているので、MySQL はエラーにします（ERROR 3959）。`;
  }
  const renamed =
    action.kind === 'renameColumn'
      ? action.oldName.name
      : action.kind === 'changeColumn' && !sameName(action.oldName.name, action.column.name)
        ? action.oldName.name
        : undefined;
  if (renamed !== undefined && columnIndex(table, renamed) >= 0) {
    // CHECK 制約が使う列は、名前を変えられない（列に書いた CHECK 制約も）
    const check = usedByCheck(renamed, false);
    if (check) return `列 ${renamed} は CHECK 制約 ${check.name} が使っているので、名前を変えると MySQL はエラーにします（ERROR 3959）。`;
  }
  return undefined;
}

function findIndex(table: DdlCreateTable, name: string): DdlIndex | undefined {
  return table.indexes.find((index) => sameName(indexName(index), name));
}

/** 索引を足すときに、MySQL がエラーにすると分かること（同じ名前の索引、2 つ目の主キー、無い列） */
function addIndexError(state: DdlTableState, index: DdlIndex): string | undefined {
  const { table } = state;
  const name = index.name ?? index.constraintName;
  if (index.kind === 'PRIMARY' && table.indexes.some((other) => other.kind === 'PRIMARY')) {
    return `表 ${tableName(table.table)} にはもう主キーがあるので、MySQL はエラーにします（ERROR 1068）。`;
  }
  if (name !== undefined && index.kind !== 'PRIMARY' && sameName(name, 'PRIMARY')) {
    return `索引に ${name} という名前は付けられないので、MySQL はエラーにします（ERROR 1280）。PRIMARY は主キーの名前です。`;
  }
  const sameNamed = name === undefined ? undefined : findIndex(table, name);
  if (sameNamed && !replacesForeignKeyIndex(index, sameNamed)) return `索引 ${name} はもうあるので、MySQL はエラーにします（ERROR 1061）。`;
  const part = index.parts.find((p) => p.column !== undefined && columnIndex(table, p.column) < 0);
  if (part) return `列 ${part.column} は表 ${tableName(table.table)} に無いので、索引を作れず、MySQL はエラーにします（ERROR 1072）。`;
  return undefined;
}

/**
 * 無い列・索引・制約を使う変更と、もうある名前で足す変更（表の列をすべて知っているときだけ調べる）。
 * どれも MySQL 8.4.13 で確かめたエラー
 */
function missingError(state: DdlTableState, action: DdlAlterAction): string | undefined {
  const { table } = state;
  const where = `表 ${tableName(table.table)} に`;
  const noColumn = (name: string, code = '1054') =>
    columnIndex(table, name) < 0 ? `列 ${name} は${where}無いので、MySQL はエラーにします（ERROR ${code}）。` : undefined;
  const afterError = (position: DdlColumnPosition | undefined) =>
    position && 'after' in position ? noColumn(position.after.name) : undefined;
  switch (action.kind) {
    case 'addColumn':
      if (columnIndex(table, action.column.name) >= 0) return `列 ${action.column.name} はもうあるので、MySQL はエラーにします（ERROR 1060）。`;
      return afterError(action.position);
    case 'addIndex':
      return addIndexError(state, action.index);
    case 'addCheck': {
      if (action.check.name !== undefined && table.checks.some((check) => sameName(check.name, action.check.name))) {
        return `CHECK 制約 ${action.check.name} はもうあるので、MySQL はエラーにします（ERROR 3822）。`;
      }
      // ALTER TABLE で足す CHECK 制約の無い列は、CREATE TABLE と違う番号のエラーになる（MySQL 8.4.13 で確かめた）
      const unknown = unknownColumnInExpr(action.check.expr, table.columns.map((c) => c.name));
      return unknown ? `CHECK 制約が、表 ${tableName(table.table)} に無い列 ${unknown} を使っているので、MySQL はエラーにします（ERROR 1054）。` : undefined;
    }
    case 'dropColumn':
      return noColumn(action.column.name, '1091');
    case 'dropIndex':
      return findIndex(table, action.index.name) ? undefined : `索引 ${action.index.name} は${where}無いので、MySQL はエラーにします（ERROR 1091）。`;
    case 'dropPrimaryKey':
      return findIndex(table, 'PRIMARY') ? undefined : `${where}主キーが無いので、MySQL はエラーにします（ERROR 1091）。`;
    case 'dropForeignKey':
      return table.foreignKeys.some((f) => sameName(f.constraintName, action.name.name))
        ? undefined
        : `外部キー ${action.name.name} は${where}無いので、MySQL はエラーにします（ERROR 1091）。`;
    case 'dropCheck': {
      if (table.checks.some((check) => sameName(check.name, action.name.name))) return undefined;
      if (!action.constraint) return `CHECK 制約 ${action.name.name} は${where}無いので、MySQL はエラーにします（ERROR 3821）。`;
      // DROP CONSTRAINT は、外部キーと一意索引の名前も書ける
      const isConstraint =
        table.foreignKeys.some((f) => sameName(f.constraintName, action.name.name)) ||
        findIndex(table, action.name.name)?.kind === 'UNIQUE';
      return isConstraint ? undefined : `制約 ${action.name.name} は${where}無いので、MySQL はエラーにします（ERROR 3940）。`;
    }
    case 'renameColumn':
    case 'setDefault':
    case 'dropDefault':
    case 'setColumnVisibility':
      return noColumn(action.kind === 'renameColumn' ? action.oldName.name : action.column.name);
    case 'changeColumn':
      return noColumn(action.oldName.name) ?? afterError(action.position) ?? storedStatusError(table, action.oldName.name, action.column);
    case 'modifyColumn':
      return noColumn(action.column.name) ?? afterError(action.position) ?? storedStatusError(table, action.column.name, action.column);
    case 'renameIndex':
      return findIndex(table, action.oldName.name) ? undefined : `索引 ${action.oldName.name} は${where}無いので、MySQL はエラーにします（ERROR 1176）。`;
    case 'alterCheck': {
      // ALTER CHECK は CHECK 制約だけ、ALTER CONSTRAINT は CHECK 制約のほか、主キー・一意索引・外部キーの名前も探すが、
      // それらの ENFORCED は変えられない（MySQL 8.4.13 で確かめた）
      if (table.checks.some((check) => sameName(check.name, action.name.name))) return undefined;
      if (!action.constraint) return `CHECK 制約 ${action.name.name} は${where}無いので、MySQL はエラーにします（ERROR 3821）。`;
      const other =
        table.foreignKeys.some((f) => sameName(f.constraintName, action.name.name)) ||
        ['PRIMARY', 'UNIQUE'].includes(findIndex(table, action.name.name)?.kind ?? '');
      return other
        ? `制約 ${action.name.name} は主キー・一意索引・外部キーなので、ENFORCED を変えられず、MySQL はエラーにします（ERROR 3941）。`
        : `制約 ${action.name.name} は${where}無いので、MySQL はエラーにします（ERROR 3940）。`;
    }
    case 'setIndexVisibility':
      return findIndex(table, action.index.name) ? undefined : `索引 ${action.index.name} は${where}無いので、MySQL はエラーにします（ERROR 1176）。`;
    case 'orderBy': {
      const unknown = action.columns.find(({ name }) => columnIndex(table, name) < 0);
      return unknown === undefined ? undefined : noColumn(unknown.name);
    }
    default:
      return undefined;
  }
}

/**
 * CHANGE・MODIFY で、VIRTUAL の生成列とほかの列（STORED の生成列と普通の列）を入れ替える誤り（ERROR 3106）。
 * STORED の生成列と普通の列の入れ替えはできる（MySQL 8.4.13 で確かめた）
 */
function storedStatusError(table: DdlCreateTable, oldName: string, column: DdlColumn): string | undefined {
  const previous = table.columns[columnIndex(table, oldName)];
  if (!previous) return undefined;
  const virtual = (c: DdlColumn) => c.generated !== undefined && !c.generated.stored;
  if (virtual(previous) === virtual(column)) return undefined;
  return `列 ${oldName} を VIRTUAL の生成列から、または VIRTUAL の生成列に変えることはできないので、MySQL はエラーにします（ERROR 3106）。列を消して足し直します。`;
}

/**
 * 列に PRIMARY KEY と DEFAULT NULL を書いた誤り（ERROR 1067）。主キーが 2 つある誤り（ERROR 1068）などより先に調べられる
 * （MySQL 8.4.13 で確かめた）
 */
function primaryDefaultNullError(table: DdlCreateTable): string | undefined {
  const inPrimary = (name: string) =>
    table.indexes.some((index) => index.kind === 'PRIMARY' && index.parts.some((part) => part.column !== undefined && sameName(part.column, name)));
  const column = table.columns.find(
    (c) => c.default?.kind === 'null' && !c.autoIncrement && (c.primaryKey || (c.primaryKeyWritten && inPrimary(c.name))),
  );
  return column && `主キーの列 ${column.name} には DEFAULT NULL を書けないので、MySQL はエラーにします（ERROR 1067）。`;
}

/**
 * 外部キーの列の数と、参照先の列の数が違う（ERROR 1239）。参照先の表やストレージエンジンにかかわらずエラーになる
 * （MySQL 8.4.13 で確かめた）
 */
function foreignKeyColumnCountError(table: DdlCreateTable): string | undefined {
  const foreignKey = table.foreignKeys.find((f) => f.reference.columns.length > 0 && f.columns.length !== f.reference.columns.length);
  if (!foreignKey) return undefined;
  return `外部キー${foreignKey.generatedName ? '' : ` ${foreignKey.constraintName}`}の列が ${foreignKey.columns.length} つで、参照先の列が ${foreignKey.reference.columns.length} つなので、MySQL はエラーにします（ERROR 1239）。列の数をそろえます。`;
}

/**
 * 参照される主キーや一意索引を消して、同じ列から始まる索引だけが残るとき。MySQL 8.4 の既定
 * （restrict_fk_on_non_standard_key が ON）ではエラーになり（ERROR 1553）、OFF にすると消せる（MySQL 8.4.13 で確かめた）。
 * 設定で変わるので、エラーとは決めず、注意として伝える
 */
function referencedKeyDropWarnings(state: DdlTableState, indexesBefore: readonly DdlIndex[], tables: readonly DdlTableState[]): string[] {
  const dropped = indexesBefore.filter((index) => !state.table.indexes.includes(index));
  const standard = (index: DdlIndex, columns: readonly string[]) =>
    (index.kind === 'PRIMARY' || index.kind === 'UNIQUE') && indexStartsWith(index, columns, true);
  const warnings: string[] = [];
  for (const { state: child, foreignKey } of referencingForeignKeys(tables, state.table)) {
    const columns = foreignKey.reference.columns;
    const index = dropped.find((d) => standard(d, columns));
    if (!index || state.table.indexes.some((i) => standard(i, columns))) continue;
    warnings.push(
      `${index.kind === 'PRIMARY' ? '主キー' : `索引 ${indexName(index)} `}は表 ${tableName(child.table.table)} の外部キー ${foreignKey.constraintName} が参照しているので、消すと MySQL 8.4 の既定の設定ではエラーになります（ERROR 1553）。残る索引は主キーや一意索引と同じ並びではありません。restrict_fk_on_non_standard_key を OFF にすると消せます。`,
    );
  }
  return warnings;
}

/**
 * 索引を消したあと、外部キーの列（この表の外部キーの列と、ほかの表の外部キーが参照する列）を先頭に持つ索引が
 * 無くなったら、MySQL はエラーにする（ERROR 1553。foreign_key_checks を 0 にしてもエラーになる。MySQL 8.4.13 で確かめた）
 */
function foreignKeyIndexError(state: DdlTableState, indexesBefore: readonly DdlIndex[], tables: readonly DdlTableState[]): string | undefined {
  const dropped = indexesBefore.filter((index) => !state.table.indexes.includes(index));
  if (dropped.length === 0) return undefined;
  const covers = (index: DdlIndex, columns: readonly string[]) =>
    columns.length <= index.parts.length && columns.every((column, i) => sameName(index.parts[i]!.column, column));
  const needs = [
    ...state.table.foreignKeys.map((foreignKey) => foreignKey.columns),
    ...referencingForeignKeys(tables, state.table).map(({ foreignKey }) => foreignKey.reference.columns),
  ];
  for (const columns of needs) {
    if (columns.length === 0 || state.table.indexes.some((index) => covers(index, columns))) continue;
    const index = dropped.find((d) => covers(d, columns));
    if (index) return `${index.kind === 'PRIMARY' ? '主キー' : `索引 ${indexName(index)} `}は外部キーが使っているので、消すと MySQL はエラーにします（ERROR 1553）。`;
  }
  return undefined;
}

/** 長さを付けずに索引に入れられない型（BLOB と TEXT） */
const BLOB_TEXT_TYPES = new Set(['TINYTEXT', 'TEXT', 'MEDIUMTEXT', 'LONGTEXT', 'LONG', 'LONG VARCHAR', 'TINYBLOB', 'BLOB', 'MEDIUMBLOB', 'LONGBLOB', 'LONG VARBINARY']);

/** 値を DEFAULT に書けない型（括弧で囲んだ式なら書ける） */
const NO_LITERAL_DEFAULT_TYPES = new Set([
  ...BLOB_TEXT_TYPES,
  'JSON',
  'GEOMETRY', 'POINT', 'LINESTRING', 'POLYGON', 'MULTIPOINT', 'MULTILINESTRING', 'MULTIPOLYGON', 'GEOMETRYCOLLECTION', 'GEOMCOLLECTION',
]);

/** 長さの決まった文字列の型（索引の長さが列の長さを超えてはいけない） */
const SIZED_STRING_TYPES = new Set(['CHAR', 'CHARACTER', 'NCHAR', 'VARCHAR', 'VARCHARACTER', 'NVARCHAR', 'BINARY', 'VARBINARY']);

/**
 * CREATE TABLE … SELECT で、書いた列だけで分かる誤り。SELECT の列は分からないので、索引の列が表にあるかなどは調べない
 * （MySQL 8.4.13 で確かめた）
 */
function queryTableDefinitionError(table: DdlCreateTable): string | undefined {
  const duplicate = table.columns.find((column, i) => table.columns.findIndex((c) => sameName(c.name, column.name)) !== i);
  if (duplicate) return `列 ${duplicate.name} が 2 つあるので、MySQL はエラーにします（ERROR 1060）。`;
  return nameLengthError(table) ?? typeError(table) ?? defaultError(table) ?? autoIncrementError(table);
}

/**
 * 表の定義そのものの誤りのうち、MySQL がエラーにすると分かるもの。CREATE TABLE と、ALTER TABLE を当てたあとに調べる。
 * どれも MySQL 8.4.13 で確かめたエラー
 */
function definitionError(table: DdlCreateTable): string | undefined {
  return (
    nameLengthError(table) ??
    primaryDefaultNullError(table) ??
    structureError(table) ??
    foreignKeyColumnCountError(table) ??
    primaryKeyIndexError(table) ??
    typeError(table) ??
    defaultError(table) ??
    engineError(table) ??
    engineAttributeError(table) ??
    // パーティションに分けた表の全文索引は、列の型より先に調べられる（MySQL 8.4.13 で確かめた）
    (table.partition && !table.temporary && table.indexes.some((index) => index.kind === 'FULLTEXT')
      ? 'パーティションに分ける表には全文索引を作れないので、MySQL はエラーにします（ERROR 1214）。'
      : undefined) ??
    indexKindError(table) ??
    fulltextCollationError(table) ??
    expressionError(table) ??
    functionalIndexError(table) ??
    partitionError(table) ??
    foreignKeyColumnError(table) ??
    charsetError(table) ??
    autoIncrementError(table) ??
    keyLengthProblems(table).find((p) => p.fails)?.message ??
    (rowSizeProblem(table)?.fails ? rowSizeProblem(table)!.message : undefined)
  );
}

/** DECIMAL の 9 桁に満たない桁を入れるバイトの数（13.1.3 Fixed-Point Types） */
const DECIMAL_LEFTOVER_BYTES = [0, 1, 1, 2, 2, 3, 3, 4, 4, 4];
/** 秒の小数部の桁数ごとのバイトの数（13.7 Data Type Storage Requirements） */
const FRACTION_BYTES = [0, 1, 1, 2, 2, 3, 3];

/**
 * 1 行の大きさの上限（65535 バイト）で数える、列の大きさ（13.7 Data Type Storage Requirements、10.4.7 Limits on Table Column Count
 * and Row Size）。TEXT・BLOB などは表の外に置くので 9〜12 バイトだけ数える。どれも MySQL 8.4.13 で確かめた。
 * 文字セットが分からない列は、1 文字を unknownBytes バイトで数える。分からない型なら undefined
 */
function rowColumnBytes(column: DdlColumn, unknownBytes: number): number | undefined {
  const { type } = column;
  const [first, second] = type.params.map(Number);
  const integer = INTEGER_TYPES[type.name];
  if (integer) return { TINYINT: 1, SMALLINT: 2, MEDIUMINT: 3, INT: 4, BIGINT: 8 }[integer];
  if (DECIMAL_TYPES.has(type.name)) {
    const precision = first ?? 10;
    const scale = second ?? 0;
    const digits = (n: number) => Math.floor(n / 9) * 4 + DECIMAL_LEFTOVER_BYTES[n % 9]!;
    return digits(precision - scale) + digits(scale);
  }
  if (FLOAT_TYPES.has(type.name)) {
    if (type.name === 'FLOAT') return type.params.length === 1 && first! > 24 ? 8 : 4;
    return type.name === 'FLOAT4' ? 4 : 8;
  }
  const fraction = FRACTION_BYTES[first ?? 0] ?? 0;
  switch (type.name) {
    case 'DATE':
      return 3;
    case 'TIME':
      return 3 + fraction;
    case 'DATETIME':
      return 5 + fraction;
    case 'TIMESTAMP':
      return 4 + fraction;
    case 'YEAR':
      return 1;
    case 'BIT':
      return Math.ceil((first ?? 1) / 8);
    case 'ENUM':
      return (type.values?.length ?? 0) > 255 ? 2 : 1;
    case 'SET': {
      const count = type.values?.length ?? 0;
      return count <= 8 ? 1 : count <= 16 ? 2 : count <= 24 ? 3 : count <= 32 ? 4 : 8;
    }
    case 'TINYTEXT':
    case 'TINYBLOB':
      return 9;
    case 'TEXT':
    case 'BLOB':
      // TEXT(n) と BLOB(n) は、n で TINYTEXT から LONGTEXT までのどれかになるので、いちばん小さい 9 バイトで数える
      return type.params.length > 0 ? 9 : 10;
    case 'MEDIUMTEXT':
    case 'MEDIUMBLOB':
    case 'LONG':
    case 'LONG VARCHAR':
    case 'LONG VARBINARY':
      return 11;
    case 'LONGTEXT':
    case 'LONGBLOB':
    case 'JSON':
      return 12;
    default:
      break;
  }
  if (SPATIAL_TYPES.has(type.name)) return 12;
  const charBytes = type.name === 'BINARY' || type.name === 'VARBINARY' ? 1 : (CHARSET_BYTES[columnCharset(column) ?? ''] ?? unknownBytes);
  if (['CHAR', 'CHARACTER', 'NCHAR', 'BINARY'].includes(type.name)) return (first ?? 1) * charBytes;
  if (['VARCHAR', 'VARCHARACTER', 'NVARCHAR', 'VARBINARY'].includes(type.name) && first !== undefined) {
    const bytes = first * charBytes;
    return bytes + (bytes > 255 ? 2 : 1);
  }
  return undefined;
}

/**
 * 1 行の大きさが上限の 65535 バイトを超える誤り（ERROR 1118）。列の大きさと、NULL を許す列の数を 8 で割って切り上げた
 * バイトの数を足す（MySQL 8.4.13 で確かめた）。文字セットが分からない列があるときは、どの文字セットでも超えるときだけエラーにし、
 * MySQL 8.4 の既定の utf8mb4 で超えるときは注意にする
 */
function rowSizeProblem(table: DdlCreateTable): { message: string; fails: boolean } | undefined {
  const engine = otherEngine(table)?.toUpperCase();
  if (engine !== undefined && !['MYISAM', 'MEMORY', 'HEAP'].includes(engine)) return undefined;
  const primary = table.indexes.find((index) => index.kind === 'PRIMARY');
  const nullable = table.columns.filter(
    (column) =>
      column.nullable !== false &&
      !column.autoIncrement &&
      !column.serialDefaultValue &&
      column.type.name !== 'SERIAL' &&
      !primary?.parts.some((part) => part.column !== undefined && sameName(part.column, column.name)),
  ).length;
  const total = (unknownBytes: number) => {
    let sum = Math.ceil(nullable / 8);
    for (const column of table.columns) {
      const bytes = rowColumnBytes(column, unknownBytes);
      if (bytes === undefined) return undefined;
      sum += bytes;
    }
    return sum;
  };
  const lower = total(1);
  const upper = total(4);
  if (lower === undefined || upper === undefined) return undefined;
  // 長さが型の上限を超える VARCHAR は、厳格モードでなければ TEXT などに変わるので、ここでは調べない
  if (table.columns.some((column) => ['VARCHAR', 'VARCHARACTER', 'NVARCHAR', 'VARBINARY'].includes(column.type.name) && (rowColumnBytes(column, 1) ?? 0) > 65537)) {
    return undefined;
  }
  const limit = 65535;
  const hint = 'TEXT と BLOB の列は表の外に置き、この合計には 9〜12 バイトしか数えないので、長い列を TEXT にすると作れます。';
  if (lower > limit) {
    return { message: `列の大きさの合計が ${lower} バイト以上になり、1 行の上限の ${limit} バイトを超えるので、MySQL はエラーにします（ERROR 1118）。${hint}`, fails: true };
  }
  if (upper > limit) {
    return {
      message: `文字セットを書いていない列があるので、列の大きさの合計はデータベースの既定の文字セットで決まります。MySQL 8.4 の既定の utf8mb4 なら ${upper} バイト以上になり、1 行の上限の ${limit} バイトを超えるので、MySQL はエラーにします（ERROR 1118）。${hint}`,
      fails: false,
    };
  }
  return undefined;
}

/**
 * 外部キーの列と参照の動作の誤り（15.1.20.5 FOREIGN KEY Constraints、15.1.20.8 CREATE TABLE and Generated Columns）。
 * どれも MySQL 8.4.13 で確かめた。InnoDB 以外の表の外部キーは MySQL が作らないので調べない
 */
function foreignKeyColumnError(table: DdlCreateTable): string | undefined {
  if (otherEngine(table)) return undefined;
  for (const foreignKey of table.foreignKeys) {
    const columns = foreignKey.columns.flatMap((name) => {
      const column = table.columns[columnIndex(table, name)];
      return column ? [column] : [];
    });
    const name = foreignKey.constraintName;
    const virtual = columns.find((column) => column.generated && !column.generated.stored);
    if (virtual) return `外部キー ${name} の列 ${virtual.name} は VIRTUAL の生成列なので、MySQL はエラーにします（ERROR 3733）。`;
    const setNull = foreignKey.reference.onDelete === 'SET NULL' ? 'ON DELETE SET NULL' : foreignKey.reference.onUpdate === 'SET NULL' ? 'ON UPDATE SET NULL' : undefined;
    const generated = columns.find((column) => column.generated);
    const generatedClause = setNull ?? (foreignKey.reference.onUpdate === 'CASCADE' ? 'ON UPDATE CASCADE' : undefined);
    if (generated && generatedClause) {
      return `外部キー ${name} の列 ${generated.name} は生成列なので、${generatedClause} を書けず、MySQL はエラーにします（ERROR 3104）。`;
    }
    // 主キーの列は、NULL を書かなくても NOT NULL になる
    const primary = table.indexes.find((index) => index.kind === 'PRIMARY');
    const notNull =
      setNull &&
      columns.find((column) => column.nullable === false || primary?.parts.some((part) => sameName(part.column, column.name)));
    if (notNull) return `外部キー ${name} は ${setNull} なのに、列 ${notNull.name} が NOT NULL なので、MySQL はエラーにします（ERROR 1830）。`;
    const changes = [foreignKey.reference.onDelete, foreignKey.reference.onUpdate].some((action) => action === 'CASCADE' || action === 'SET NULL');
    if (changes) {
      const stored = table.columns.find(
        (column) => column.generated?.stored && columnsInExpr(column.generated.expr, foreignKey.columns).length > 0,
      );
      if (stored) {
        return `外部キー ${name} の列を STORED の生成列 ${stored.name} が使っているので、外部キーに CASCADE と SET NULL は書けず、MySQL はエラーにします（ERROR 1215）。`;
      }
    }
  }
  return undefined;
}

/** CURRENT_TIMESTAMP(3) などの秒の小数の桁。括弧を書かなければ 0。日時の関数でなければ undefined */
function functionDigits(text: string): number | undefined {
  const m = /^\s*(?:CURRENT_TIMESTAMP|NOW|LOCALTIME|LOCALTIMESTAMP)\s*(?:\(\s*(\d*)\s*\))?\s*$/i.exec(text);
  if (!m) return undefined;
  return m[1] ? Number(m[1]) : 0;
}

/** 名前の長さの上限（11.2.1 Identifier Length Limits。文字の数で数える） */
const MAX_IDENTIFIER_LENGTH = 64;

/**
 * 64 文字を超える名前（ERROR 1059）。表・列・索引の名前と、外部キーと CHECK 制約の名前を調べる。
 * 名前を書かなかった外部キーと CHECK 制約も、MySQL が付ける名前（表の名前_ibfk_1 など）で数える（MySQL 8.4.13 で確かめた）
 */
function nameLengthError(table: DdlCreateTable): string | undefined {
  const names = [
    table.table.name,
    ...table.columns.map((column) => column.name),
    ...table.indexes.flatMap((index) => (index.name === undefined ? [] : [index.name])),
    ...table.foreignKeys.flatMap((foreignKey) => (foreignKey.constraintName === undefined ? [] : [foreignKey.constraintName])),
    ...table.checks.flatMap((check) => (check.name === undefined ? [] : [check.name])),
  ];
  const long = names.find((name) => [...name].length > MAX_IDENTIFIER_LENGTH);
  if (long !== undefined) return `名前 ${long} が ${MAX_IDENTIFIER_LENGTH} 文字を超えるので、MySQL はエラーにします（ERROR 1059）。`;
  if (badName(table.table.name)) return badNameMessage('表', table.table.name, '1103');
  const column = table.columns.find((c) => badName(c.name));
  if (column) return badNameMessage('列', column.name, '1166');
  const index = table.indexes.find((i) => i.name !== undefined && badName(i.name));
  if (index) return badNameMessage('索引', index.name!, '1280');
  return undefined;
}

/**
 * 空の名前と、最後が空白の名前は、表・列・索引・データベースの名前にできない（11.2 Schema Object Names。
 * MySQL 8.4.13 で確かめた。CHECK 制約の名前にはできる）
 */
function badName(name: string): boolean {
  return name === '' || name.endsWith(' ');
}

function badNameMessage(what: string, name: string, code: string): string {
  return `${what}の名前「${name}」は空か、最後が空白なので、MySQL はエラーにします（ERROR ${code}）。`;
}

/**
 * ENGINE_ATTRIBUTE と SECONDARY_ENGINE_ATTRIBUTE の誤り。値が JSON でなければエラー（ERROR 3980）。MySQL がはじめから持つ
 * ストレージエンジンは ENGINE_ATTRIBUTE を使えないので、表・列・索引のどれに書いてもエラーになる（ERROR 3981。MySQL 8.4.13 で確かめた）
 */
function engineAttributeError(table: DdlCreateTable): string | undefined {
  const attributes = [
    ...table.options.filter((o) => o.name === 'ENGINE_ATTRIBUTE' || o.name === 'SECONDARY_ENGINE_ATTRIBUTE').map((o) => [o.name, o.value]),
    ...[...table.columns, ...table.indexes].flatMap((element) =>
      element.otherOptions.flatMap((option) => {
        const m = /^((?:SECONDARY_)?ENGINE_ATTRIBUTE) (.*)$/s.exec(option);
        return m ? [[m[1]!, m[2]!]] : [];
      }),
    ),
  ];
  for (const [name, value] of attributes) {
    const text = quotedText(value!) ?? value!;
    if (text !== '') {
      try {
        JSON.parse(text);
      } catch {
        return `${name} の値 ${value} は JSON ではないので、MySQL はエラーにします（ERROR 3980）。`;
      }
    }
  }
  if (attributes.some(([name]) => name === 'ENGINE_ATTRIBUTE')) {
    return `ストレージエンジン ${otherEngine(table) ?? 'InnoDB'} は ENGINE_ATTRIBUTE を使えないので、MySQL はエラーにします（ERROR 3981）。`;
  }
  return undefined;
}

/**
 * 主キーにした索引の誤り。主キーは見えなくできない（ERROR 3522）。主キーが無い表では、列がすべて NOT NULL の最初の一意索引が
 * 主キーの代わりになり、これも見えなくできない。VIRTUAL の生成列は主キーに入れられない（ERROR 3106）。どれも MySQL 8.4.13 で確かめた
 */
function primaryKeyIndexError(table: DdlCreateTable): string | undefined {
  const primary = table.indexes.find((index) => index.kind === 'PRIMARY');
  const implicit =
    primary ??
    table.indexes.find(
      (index) =>
        index.kind === 'UNIQUE' &&
        index.parts.every((part) => part.column === undefined || table.columns[columnIndex(table, part.column)]?.nullable === false),
    );
  if (implicit && implicit.visible === false) {
    const which = implicit === primary ? '主キー' : `主キーの代わりになる一意索引 ${indexName(implicit)} `;
    return `${which}は見えなくできないので、MySQL はエラーにします（ERROR 3522）。`;
  }
  const virtual = primary?.parts.find((part) => {
    const column = part.column === undefined ? undefined : table.columns[columnIndex(table, part.column)];
    return column?.generated !== undefined && !column.generated.stored;
  });
  if (virtual) return `VIRTUAL の生成列 ${virtual.column} は主キーに入れられないので、MySQL はエラーにします（ERROR 3106）。`;
  return undefined;
}

/** 1 文字のバイト数の最大（10.9 Unicode Support）。分からない文字セットは undefined */
const CHARSET_BYTES: Record<string, number> = { utf8mb4: 4, utf8mb3: 3, utf8: 3, ucs2: 2, utf16: 4, utf16le: 4, utf32: 4, latin1: 1, ascii: 1, binary: 1 };
/** 文字列でない型の、索引の中の大きさ（バイト） */
const FIXED_KEY_BYTES: Record<string, number> = { TINYINT: 1, SMALLINT: 2, MEDIUMINT: 3, INT: 4, BIGINT: 8, DATE: 3, TIME: 3, DATETIME: 5, TIMESTAMP: 4, YEAR: 1 };

/**
 * 索引に入れる列の大きさ（バイト）の、少なく見積もった値。文字セットが分からない文字列は 1 文字 1 バイトで数えるので、
 * これが上限を超えれば、MySQL も必ずエラーにする
 */
function keyPartBytes(table: DdlCreateTable, part: DdlIndex['parts'][number], unknownCharsetBytes = 1): number {
  const column = part.column === undefined ? undefined : table.columns[columnIndex(table, part.column)];
  if (!column) return 0;
  const { type } = column;
  const integer = INTEGER_TYPES[type.name];
  if (integer) return FIXED_KEY_BYTES[integer] ?? 0;
  if (FIXED_KEY_BYTES[type.name] !== undefined) return FIXED_KEY_BYTES[type.name]!;
  const length = Number(part.length ?? (SIZED_STRING_TYPES.has(type.name) ? (type.params[0] ?? 1) : 0));
  if (!Number.isFinite(length)) return 0;
  if (!column.type.textual) return length;
  const charset = columnCharset(column);
  return length * (charset === undefined ? unknownCharsetBytes : (CHARSET_BYTES[charset] ?? 1));
}

/**
 * 索引の大きさの上限を超える索引（15.1.15 CREATE INDEX の Column Prefix Key Parts、17.22 InnoDB Limits）。
 * InnoDB の上限は 3072 バイト、ROW_FORMAT が COMPACT か REDUNDANT なら 767 バイト。一意索引・主キーと、列が 2 つ以上の索引は
 * どの sql_mode でもエラーになる。列が 1 つの一意でない索引は、厳格モードでなければ長さを切り詰めて作るので、注意として伝える。
 * どれも MySQL 8.4.13 で確かめた（ERROR 1071）
 */
function keyLengthProblems(table: DdlCreateTable): { message: string; fails: boolean; index: DdlIndex; bytes: number; limit: number }[] {
  const option = (name: string) => table.options.find((o) => o.name === name)?.value.toUpperCase();
  const engine = otherEngine(table)?.toUpperCase();
  const rowFormat = option('ROW_FORMAT');
  // MyISAM は 1000 バイト、MEMORY は 3072 バイト（MySQL 8.4.13 で確かめた）。ほかのエンジンは調べない
  const limit =
    engine === 'MYISAM' ? 1000 : engine === 'MEMORY' || engine === 'HEAP' ? 3072 : engine !== undefined ? undefined : rowFormat === 'COMPACT' || rowFormat === 'REDUNDANT' ? 767 : 3072;
  if (limit === undefined) return [];
  const problems: { message: string; fails: boolean; index: DdlIndex; bytes: number; limit: number }[] = [];
  for (const index of table.indexes) {
    if (index.kind === 'FULLTEXT' || index.kind === 'SPATIAL') continue;
    const label = index.kind === 'PRIMARY' ? '主キー' : `索引 ${indexName(index)} `;
    const strict = index.kind !== 'INDEX' || index.parts.length > 1;
    const result = strict ? 'MySQL はエラーにします（ERROR 1071）。' : '既定の sql_mode では MySQL がエラーにします（ERROR 1071）。厳格モードでなければ、索引に入れる長さを切り詰めて作ります。';
    const bytes = index.parts.reduce((sum, part) => sum + keyPartBytes(table, part), 0);
    if (bytes > limit) {
      problems.push({ message: `${label}の大きさが ${bytes} バイト以上になり、上限の ${limit} バイトを超えるので、${result}`, fails: strict, index, bytes, limit });
      continue;
    }
    // 文字セットを書いていない列は、データベースの既定の文字セットで決まるので、MySQL 8.4 の既定の utf8mb4（4 バイト）で数えて注意する
    const assumed = index.parts.reduce((sum, part) => sum + keyPartBytes(table, part, 4), 0);
    if (assumed > limit) {
      problems.push({
        message: `文字セットを書いていない列があるので、${label}の大きさはデータベースの既定の文字セットで決まります。MySQL 8.4 の既定の utf8mb4 なら ${assumed} バイト以上になり、上限の ${limit} バイトを超えるので、${result}`,
        fails: false,
        index,
        bytes: assumed,
        limit,
      });
    }
  }
  return problems;
}

/**
 * CONVERT TO CHARACTER SET で文字列の列が長くなり、主キーと一意索引が上限を超える誤り。
 * MySQL 8.4.13 は ERROR 1071 ではなく ERROR 3886 にした（列が 2 つ以上の一意でない索引は ERROR 1071 のまま）
 */
function convertKeyLengthError(table: DdlCreateTable): string | undefined {
  const problem = keyLengthProblems(table).find((p) => p.fails && (p.index.kind === 'PRIMARY' || p.index.kind === 'UNIQUE'));
  if (!problem) return undefined;
  const label = problem.index.kind === 'PRIMARY' ? '主キー' : `索引 ${indexName(problem.index)} `;
  return `CONVERT TO CHARACTER SET で列の文字セットが変わると、${label}の大きさが ${problem.bytes} バイト以上になり、上限の ${problem.limit} バイトを超えるので、MySQL はエラーにします（ERROR 3886）。`;
}

/** 列と索引の並びの誤り（同じ名前の列・索引、2 つ目の主キー、無い列を使う索引など） */
function structureError(table: DdlCreateTable): string | undefined {
  if (table.columns.length === 0) {
    return '表の列をすべて削除することになるので、MySQL はエラーにします（ERROR 1090）。表ごと消すときは DROP TABLE を使います。';
  }
  const duplicate = table.columns.find((column, i) => table.columns.findIndex((c) => sameName(c.name, column.name)) !== i);
  if (duplicate) return `列 ${duplicate.name} が 2 つあるので、MySQL はエラーにします（ERROR 1060）。`;
  // 見えない列（INVISIBLE）だけの表は作れない（15.1.20.10 Invisible Columns。MySQL 8.4.13 で確かめた）
  if (table.columns.every((column) => column.visible === false)) {
    return '表には見える列が 1 つは要るので、列をすべて INVISIBLE にすると、MySQL はエラーにします（ERROR 4028）。';
  }
  if (table.indexes.filter((index) => index.kind === 'PRIMARY').length > 1) {
    return '主キーが 2 つあるので、MySQL はエラーにします（ERROR 1068）。';
  }
  const names = table.indexes.filter((index) => index.kind !== 'PRIMARY').map(indexName);
  // PRIMARY は主キーの名前なので、ほかの索引には付けられない（大文字と小文字は区別しない）
  const primaryName = names.find((name) => sameName(name, 'PRIMARY'));
  if (primaryName) return `索引に ${primaryName} という名前は付けられないので、MySQL はエラーにします（ERROR 1280）。PRIMARY は主キーの名前です。`;
  const sameIndex = names.find((name, i) => names.findIndex((n) => sameName(n, name)) !== i);
  if (sameIndex) return `索引 ${sameIndex} が 2 つあるので、MySQL はエラーにします（ERROR 1061）。`;
  // 1 つの表の中で、外部キーどうし、CHECK 制約どうしの名前は重ねられない（大文字と小文字は区別しない。MySQL 8.4.13 で確かめた）
  const foreignKeyNames = table.foreignKeys.flatMap((foreignKey) => (foreignKey.constraintName === undefined ? [] : [foreignKey.constraintName]));
  const sameForeignKey = foreignKeyNames.find((name, i) => foreignKeyNames.findIndex((n) => sameName(n, name)) !== i);
  if (sameForeignKey) return `外部キーの名前 ${sameForeignKey} が 2 つあるので、MySQL はエラーにします（ERROR 1826）。`;
  const checkNames = table.checks.flatMap((check) => (check.name === undefined ? [] : [check.name]));
  const sameCheck = checkNames.find((name, i) => checkNames.findIndex((n) => sameName(n, name)) !== i);
  if (sameCheck) return `CHECK 制約の名前 ${sameCheck} が 2 つあるので、MySQL はエラーにします（ERROR 3822）。`;
  for (const index of table.indexes) {
    const label = index.kind === 'PRIMARY' ? '主キー' : `索引 ${indexName(index)} `;
    const columns = index.parts.flatMap((part) => (part.column === undefined ? [] : [part.column]));
    const missing = columns.find((column) => columnIndex(table, column) < 0);
    if (missing) return `列 ${missing} は表 ${tableName(table.table)} に無いので、索引を作れず、MySQL はエラーにします（ERROR 1072）。`;
    if (index.kind === 'SPATIAL' && index.parts.length > 1) return '空間索引に入れられる列は 1 つだけなので、MySQL はエラーにします（ERROR 1070）。';
    const twice = columns.find((column, i) => columns.findIndex((c) => sameName(c, column)) !== i);
    if (twice) return `${label}に列 ${twice} を 2 回書いたので、MySQL はエラーにします（ERROR 1060）。`;
    if (index.parts.length > 16) return `索引に入れられる列は 16 個までなので、${label}は作れず、MySQL はエラーにします（ERROR 1070）。`;
  }
  return undefined;
}

/** DECIMAL・NUMERIC と同じ型の名前 */
const DECIMAL_TYPES = new Set(['DECIMAL', 'DEC', 'NUMERIC', 'FIXED']);
/** FLOAT・DOUBLE と同じ型の名前 */
const FLOAT_TYPES = new Set(['FLOAT', 'DOUBLE', 'DOUBLE PRECISION', 'REAL', 'FLOAT4', 'FLOAT8']);
/** 秒の小数部の桁数を書ける型 */
const FRACTIONAL_TIME_TYPES = new Set(['DATETIME', 'TIME', 'TIMESTAMP']);
/** 位置の情報を入れる型（空間索引に入れられる） */
const SPATIAL_TYPES = new Set(['GEOMETRY', 'POINT', 'LINESTRING', 'POLYGON', 'MULTIPOINT', 'MULTILINESTRING', 'MULTIPOLYGON', 'GEOMETRYCOLLECTION', 'GEOMCOLLECTION']);

/**
 * 型に書いた長さと桁数の誤り（13.1 Numeric Data Types、13.2 Date and Time Data Types、13.3 String Data Types）。
 * どれも sql_mode を空にしても MySQL 8.4.13 がエラーにした。厳格モードでなければ、MySQL は長すぎる VARCHAR を
 * TEXT などに変えて作るので、VARCHAR の長さの上限はここでは調べない
 */
function typeError(table: DdlCreateTable): string | undefined {
  for (const column of table.columns) {
    const { type } = column;
    const [first, second] = type.params.map(Number);
    const where = `列 ${column.name} で MySQL はエラーにします`;
    if (['CHAR', 'CHARACTER', 'NCHAR', 'BINARY'].includes(type.name) && first !== undefined && first > 255) {
      return `${type.name} の長さは 255 までなので、${where}（ERROR 1074）。`;
    }
    if (INTEGER_TYPES[type.name] && first !== undefined && first > 255) return `整数の型の表示幅は 255 までなので、${where}（ERROR 1439）。`;
    // YEAR に書ける表示幅は 4 だけ（13.2.4 The YEAR Type。MySQL 8.4.13 で確かめた）
    if (type.name === 'YEAR' && first !== undefined && first !== 4) return `YEAR に書ける幅は 4 だけなので、${where}（ERROR 1818）。`;
    if (BLOB_TEXT_TYPES.has(type.name) && first !== undefined && first > 4294967295) {
      return `${type.name} の長さは 4294967295 までなので、${where}（ERROR 1439）。`;
    }
    const comma = type.name === 'SET' ? type.values?.find((value) => value.includes(',')) : undefined;
    if (comma !== undefined) return `SET の値 '${comma}' にカンマがあるので、${where}（ERROR 1367）。SET の値はカンマで区切って入れるためです。`;
    // SET の値は 64 個まで、ENUM と SET の値の長さは 255 文字まで（13.3.6 The SET Type。MySQL 8.4.13 で確かめた）
    if (type.name === 'SET' && (type.values?.length ?? 0) > 64) return `SET に書ける値は 64 個までなので、${where}（ERROR 1097）。`;
    const long = type.name === 'ENUM' || type.name === 'SET' ? type.values?.find((value) => [...value].length > 255) : undefined;
    if (long !== undefined) return `${type.name} の値の長さは 255 文字までなので、${where}（ERROR 3505）。`;
    if (column.srid !== undefined && !SPATIAL_TYPES.has(type.name)) return `SRID は位置の情報の型（GEOMETRY・POINT など）の列にしか書けないので、${where}（ERROR 1221）。`;
    if (DECIMAL_TYPES.has(type.name) || (FLOAT_TYPES.has(type.name) && second !== undefined)) {
      if (DECIMAL_TYPES.has(type.name) && first !== undefined && first > 65) {
        return `${type.name} の全体の桁数は 65 までなので、${where}（ERROR 1426）。`;
      }
      if (FLOAT_TYPES.has(type.name) && first !== undefined && first > 255) {
        return `${type.name} の全体の桁数は 255 までなので、${where}（ERROR 1439）。`;
      }
      // MySQL は、小数点以下の桁数が全体の桁数を超えるかより先に、小数点以下の桁数の上限を調べる（MySQL 8.4.13 で確かめた）
      if (second !== undefined && second > 30) return `小数点以下の桁数は 30 までなので、${where}（ERROR 1425）。`;
      if (first !== undefined && second !== undefined && second > first) {
        return `小数点以下の桁数 ${second} が全体の桁数 ${first} より大きいので、${where}（ERROR 1427）。`;
      }
    }
    if (type.name === 'FLOAT' && second === undefined && first !== undefined && first > 53) {
      return `FLOAT(p) の精度は 53 までなので、${where}（ERROR 1063）。`;
    }
    if (FRACTIONAL_TIME_TYPES.has(type.name) && first !== undefined && first > 6) {
      return `秒の小数部の桁数は 6 までなので、${where}（ERROR 1426）。`;
    }
    if (type.name === 'BIT' && first !== undefined && (first < 1 || first > 64)) {
      return `BIT の長さは 1 から 64 までなので、${where}（ERROR ${first < 1 ? '3013' : '1439'}）。`;
    }
  }
  return undefined;
}

/** 整数の型の値の範囲（13.1.2 Integer Types） */
const INTEGER_BITS: Record<string, number> = { TINYINT: 8, SMALLINT: 16, MEDIUMINT: 24, INT: 32, BIGINT: 64 };

/** 10 進数の値（digits × 10^exponent）。数として読めなければ undefined */
function parseDecimalText(text: string): { digits: bigint; exponent: number } | undefined {
  const m = /^\s*([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?\s*$/.exec(text);
  if (!m || (m[2] === '' && (m[3] ?? '') === '')) return undefined;
  const fraction = m[3] ?? '';
  const digits = BigInt(`${m[1] === '-' ? '-' : ''}${m[2] || '0'}${fraction}`);
  return { digits, exponent: Number(m[4] ?? 0) - fraction.length };
}

/** value を小数点以下 scale 桁に丸めて 10^scale 倍した整数（0.5 は 0 から遠い側に丸める） */
function scaledDecimal(value: { digits: bigint; exponent: number }, scale: number): bigint {
  const shift = value.exponent + scale;
  if (shift >= 0) return value.digits * 10n ** BigInt(Math.min(shift, 400));
  const divisor = 10n ** BigInt(Math.min(-shift, 400));
  const negative = value.digits < 0n;
  const abs = negative ? -value.digits : value.digits;
  const rounded = (abs + divisor / 2n) / divisor;
  return negative ? -rounded : rounded;
}

/** 文字列・数・ビットと 16 進の値の、整数としての値。書き方が分からなければ undefined */
function bitLiteralValue(text: string): bigint | undefined {
  const bit = /^[bB]'([01]*)'$/.exec(text) ?? /^0b([01]+)$/.exec(text);
  if (bit) return bit[1] === '' ? 0n : BigInt(`0b${bit[1]}`);
  const hex = /^[xX]'([0-9a-fA-F]*)'$/.exec(text) ?? /^0x([0-9a-fA-F]+)$/.exec(text);
  if (hex) return hex[1] === '' ? 0n : BigInt(`0x${hex[1]}`);
  if (/^\d+$/.test(text)) return BigInt(text);
  const quoted = quotedText(text);
  if (quoted === undefined) return undefined;
  return [...new TextEncoder().encode(quoted)].reduce((sum, byte) => sum * 256n + BigInt(byte), 0n);
}

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/**
 * 列の型に合わない既定値（13 Data Types）。sql_mode を空にしてもエラーになるものは fails を true、
 * 既定の sql_mode ではエラーになるが sql_mode を変えると作れるものは false にする。どれも MySQL 8.4.13 で確かめた
 */
function defaultValueProblem(column: DdlColumn): { message: string; fails: boolean } | undefined {
  const value = column.default;
  if (value?.kind !== 'literal') return undefined;
  const { type } = column;
  const written = value.text;
  const quoted = quotedText(written);
  const invalid = `列 ${column.name} の既定値 ${written}`;
  const fail = (reason: string) => ({ message: `${invalid} ${reason}ので、MySQL はエラーにします（ERROR 1067）。`, fails: true });
  const number = quoted ?? (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(written) ? written : undefined);
  // 引用符で囲まない数が DOUBLE に入らないほど大きいと、列の型によらず、数を読むところでエラーになる
  if (quoted === undefined && number !== undefined && !Number.isFinite(Number(number))) {
    return { message: `${invalid} は大きすぎて数として読めないので、MySQL はエラーにします（ERROR 1367）。`, fails: true };
  }
  const integer = INTEGER_TYPES[type.name];
  if (integer) {
    if (quoted !== undefined && !parseDecimalText(quoted)) return fail('は数として読めない');
    const parsed = number === undefined ? undefined : parseDecimalText(number);
    // 符号の無い型に負の数は入らない（丸めると 0 になる数も。MySQL 8.4.13 で確かめた）
    if (parsed && type.unsigned && parsed.digits < 0n) return fail(`は ${integer} UNSIGNED の範囲を超える`);
    // 整数だけの値は defaultError が調べる
    if (!parsed || parsed.exponent === 0) return undefined;
    const n = scaledDecimal(parsed, 0);
    const bits = BigInt(INTEGER_BITS[integer] ?? 64);
    const min = type.unsigned ? 0n : -(2n ** (bits - 1n));
    const max = type.unsigned ? 2n ** bits - 1n : 2n ** (bits - 1n) - 1n;
    return n < min || n > max ? fail(`は ${integer}${type.unsigned ? ' UNSIGNED' : ''} の範囲を超える`) : undefined;
  }
  const decimal = DECIMAL_TYPES.has(type.name);
  const sizedFloat = FLOAT_TYPES.has(type.name) && type.params.length === 2;
  if (decimal || sizedFloat) {
    const parsed = number === undefined ? undefined : parseDecimalText(number);
    if (!parsed) {
      if (quoted === undefined) return undefined;
      if (sizedFloat) return fail('は数として読めない');
      return {
        message: `${invalid} は数として読めないので、既定の sql_mode では MySQL がエラーにします（ERROR 1067）。厳格モードでなければ、0 にして作ります。`,
        fails: false,
      };
    }
    const precision = Number(type.params[0] ?? 10);
    const scale = Number(type.params[1] ?? 0);
    const n = scaledDecimal(parsed, scale);
    if ((type.unsigned && parsed.digits < 0n) || n >= 10n ** BigInt(precision) || n <= -(10n ** BigInt(precision))) {
      return fail(`は ${type.text} の範囲を超える`);
    }
    return undefined;
  }
  if (FLOAT_TYPES.has(type.name)) {
    if (number === undefined) return undefined;
    const parsed = parseDecimalText(number);
    if (!parsed) return fail('は数として読めない');
    const n = Number(number.trim());
    // FLOAT は精度を書かないか 24 以下のとき単精度（REAL は sql_mode で変わるので調べない）
    const single = type.name === 'FLOAT' || type.name === 'FLOAT4' ? Number(type.params[0] ?? 0) <= 24 : false;
    if (!Number.isFinite(n) || (quoted === undefined && type.unsigned && parsed.digits < 0n)) return fail(`は ${type.text} の範囲を超える`);
    if (single && Math.abs(n) > 3.402823466e38) {
      // 引用符で囲んだ値は、厳格モードでなければ範囲の端の値にして作る（MySQL 8.4.13 で確かめた）
      if (quoted === undefined) return fail(`は ${type.text} の範囲を超える`);
      return {
        message: `${invalid} は ${type.text} の範囲を超えるので、既定の sql_mode では MySQL がエラーにします（ERROR 1067）。厳格モードでなければ、範囲の端の値にして作ります。`,
        fails: false,
      };
    }
    return undefined;
  }
  if (['DATE', 'DATETIME', 'TIMESTAMP'].includes(type.name) && quoted !== undefined) {
    if (!/\d/.test(quoted)) return fail('は日付として読めない');
    const m = /^\s*(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2}):(\d{1,2})(?:\.\d+)?)?\s*$/.exec(quoted);
    if (!m) return undefined;
    const [year, month, day, hour, minute, second] = m.slice(1).map((part) => Number(part ?? 0)) as [number, number, number, number, number, number];
    // 月と日が 0 の日付と、12 月・31 日を超える日付は、ほかで調べる
    if (month === 0 || day === 0 || month > 12 || day > 31) return undefined;
    if (type.name !== 'DATE' && (hour > 23 || minute > 59 || second > 59)) return fail('は時刻として正しくない');
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    const days = month === 2 && leap ? 29 : DAYS_IN_MONTH[month - 1]!;
    if (day > days) {
      if (type.name === 'TIMESTAMP') return fail('は日付として正しくない');
      return {
        message: `${invalid} は、その月に無い日なので、既定の sql_mode では MySQL がエラーにします（ERROR 1067）。sql_mode に ALLOW_INVALID_DATES を入れると作れます。`,
        fails: false,
      };
    }
    // TIMESTAMP の範囲は UTC の 1970-01-01 00:00:01 から 2038-01-19 03:14:07 まで。既定値はセッションの時間帯で読むので、
    // どの時間帯でも外れる日付だけを調べる
    if (type.name === 'TIMESTAMP') {
      const date = year * 10000 + month * 100 + day;
      if (date < 19691231 || date > 20380120) return fail('は TIMESTAMP の範囲（1970 年から 2038 年 1 月 19 日まで）を超える');
      // 境目の日は、セッションの時間帯で決まる。UTC で範囲を外れるなら注意を出す（time_zone が UTC の MySQL 8.4.13 で確かめた）
      const time = ((date * 100 + hour) * 100 + minute) * 100 + second;
      if (time < 19700101000001 || time > 20380119031407) {
        return {
          message: `${invalid} は、time_zone が UTC なら TIMESTAMP の範囲（UTC の 1970-01-01 00:00:01 から 2038-01-19 03:14:07 まで）を外れるので、MySQL はエラーにします（ERROR 1067）。範囲に入るかは、セッションの time_zone で決まります。`,
          fails: false,
        };
      }
    }
    return undefined;
  }
  if (type.name === 'TIME' && quoted !== undefined) {
    if (!/\d/.test(quoted)) return fail('は時刻として読めない');
    const m = /^\s*-?(?:(\d+)\s+)?(\d+):(\d{1,2})(?::(\d{1,2}))?(?:\.\d+)?\s*$/.exec(quoted);
    if (!m) return undefined;
    const [days, hours, minutes, seconds] = m.slice(1).map((part) => Number(part ?? 0)) as [number, number, number, number];
    if (minutes > 59 || seconds > 59) return fail('は時刻として正しくない');
    // TIME の範囲は -838:59:59 から 838:59:59 まで
    if (days * 24 + hours > 838) return fail('は TIME の範囲（-838:59:59 から 838:59:59 まで）を超える');
    return undefined;
  }
  if (type.name === 'YEAR') {
    const text = (quoted ?? written).trim();
    if (!/^\d+$/.test(text)) return quoted !== undefined || /^[+-]/.test(text) ? fail('は YEAR の値として読めない') : undefined;
    const n = Number(text);
    return n === 0 || (n >= 1 && n <= 99) || (n >= 1901 && n <= 2155) ? undefined : fail('は YEAR の範囲（1901 から 2155 まで）に無い');
  }
  if (type.name === 'BIT') {
    const n = bitLiteralValue(written);
    const bits = Number(type.params[0] ?? 1);
    return n !== undefined && n >= 2n ** BigInt(bits) ? fail(`は ${type.text} に入らない`) : undefined;
  }
  if ((type.name === 'BINARY' || type.name === 'VARBINARY') && quoted !== undefined) {
    // 長さはバイトの数。後ろの空白も数える（MySQL 8.4.13 で確かめた）
    const length = Number(type.params[0] ?? 1);
    return new TextEncoder().encode(quoted).length > length ? fail(`は ${type.text} の長さ（バイトの数）より長い`) : undefined;
  }
  return undefined;
}

/** 引用符で囲んだ文字列の中身。囲んでいなければ undefined */
function quotedText(text: string): string | undefined {
  const tokens = lexTokens(text);
  // 続けて書いた文字列（'a' 'b'）はつながって 'ab' になる
  if (tokens.length === 0 || tokens.some((token) => token.kind !== 'string' || token.national)) return undefined;
  return tokens.map((token) => token.value).join('');
}

/**
 * 既定値の誤り。どれも sql_mode を空にしても MySQL 8.4.13 がエラーにした（ERROR 1067）。
 * NOT NULL の列の DEFAULT NULL、整数の型の範囲を超える値、CHAR・VARCHAR の長さを超える文字列、ENUM・SET の一覧に無い値
 */
function defaultError(table: DdlCreateTable): string | undefined {
  for (const column of table.columns) {
    const value = column.default;
    if (!value) continue;
    const invalid = `列 ${column.name} の既定値`;
    if (value.kind === 'null') {
      if (column.nullable === false && !column.autoIncrement) {
        return `NOT NULL の列 ${column.name} に DEFAULT NULL を書いたので、MySQL はエラーにします（ERROR 1067）。`;
      }
      // 主キーの列は NOT NULL になるので、DEFAULT NULL を書けない。列に書いた PRIMARY KEY なら ERROR 1067、
      // 表に書いた PRIMARY KEY (列) なら ERROR 1171 になる（MySQL 8.4.13 で確かめた）
      // ALTER TABLE の MODIFY・CHANGE で書き直した列は、前からある主キーに入っていても、表に書いた主キーと同じに扱う
      const primary = table.indexes.find((index) => index.kind === 'PRIMARY');
      const inPrimary = primary?.parts.some((part) => part.column !== undefined && sameName(part.column, column.name)) === true;
      if ((column.primaryKey || (column.primaryKeyWritten && inPrimary)) && !column.autoIncrement) {
        return `主キーの列 ${column.name} には DEFAULT NULL を書けないので、MySQL はエラーにします（ERROR 1067）。`;
      }
      // AUTO_INCREMENT の列は、列に書いた PRIMARY KEY でも ERROR 1171 になる
      if (primary?.parts.some((part) => part.column !== undefined && sameName(part.column, column.name))) {
        return `主キーの列は NOT NULL にするので、DEFAULT NULL を書いた列 ${column.name} は主キーに入れられず、MySQL はエラーにします（ERROR 1171）。`;
      }
      continue;
    }
    // CURRENT_TIMESTAMP などを括弧で囲まずに既定値に書けるのは、TIMESTAMP と DATETIME の列だけ（13.6 Data Type Default Values。
    // MySQL 8.4.13 で確かめた）
    if (value.kind === 'function' && !['TIMESTAMP', 'DATETIME'].includes(column.type.name)) {
      return `${column.type.name} の列 ${column.name} には、${value.text} を括弧で囲まずに DEFAULT に書けないので、MySQL はエラーにします（ERROR 1067）。括弧で囲むと式の既定値になります。`;
    }
    if (value.kind !== 'literal') continue;
    const valueProblem = defaultValueProblem(column);
    if (valueProblem?.fails) return valueProblem.message;
    const integer = INTEGER_TYPES[column.type.name];
    const bits = integer === undefined ? undefined : INTEGER_BITS[integer];
    const raw = quotedText(value.text) ?? value.text;
    if (bits !== undefined && /^[+-]?\d+$/.test(raw.trim())) {
      const n = BigInt(raw.trim());
      const min = column.type.unsigned ? 0n : -(2n ** BigInt(bits - 1));
      const max = column.type.unsigned ? 2n ** BigInt(bits) - 1n : 2n ** BigInt(bits - 1) - 1n;
      if (n < min || n > max) {
        return `${invalid} ${value.text} は ${integer}${column.type.unsigned ? ' UNSIGNED' : ''} の範囲を超えるので、MySQL はエラーにします（ERROR 1067）。`;
      }
    }
    const enumValues = column.type.name === 'ENUM' || column.type.name === 'SET' ? column.type.values : undefined;
    if (enumValues && quotedText(value.text) === undefined) {
      // 引用符で囲まない値は文字列として値の一覧と比べる（DEFAULT 1 は '1' と比べ、1 番目の値とは見なさない）。
      // TRUE と FALSE は 1 と 0、0x61 は 'a'。符号を付けた数はエラーになる（MySQL 8.4.13 で確かめた）
      const raw = value.text.trim().replace(/^\+\s*/, '');
      const hex = /^0x([0-9a-f]+)$/i.exec(raw) ?? /^x'([0-9a-f]*)'$/i.exec(raw);
      const asText = /^\d+(\.\d+)?$/.test(raw)
        ? raw
        : /^true$/i.test(raw)
          ? '1'
          : /^false$/i.test(raw)
            ? '0'
            : hex && hex[1]!.length % 2 === 0
              ? hex[1]!.replace(/../g, (byte) => String.fromCharCode(parseInt(byte, 16)))
              : undefined;
      const known = (v: string) => enumValues.some((x) => x.replace(/ +$/, '').toLowerCase() === v.replace(/ +$/, '').toLowerCase());
      const signed = raw.startsWith('-');
      const unknown = signed
        ? raw
        : asText === undefined
          ? undefined
          : (column.type.name === 'SET' ? (asText === '' ? [] : asText.split(',')) : [asText]).find((item) => !known(item));
      if (unknown !== undefined) {
        return `${invalid} ${value.text} は ${column.type.name} の値の一覧に無いので、MySQL はエラーにします（ERROR 1067）。引用符で囲まない数も、値の番号ではなく文字列として比べます。`;
      }
      continue;
    }
    const text = quotedText(value.text);
    if (text === undefined) continue;
    // 月が 12、日が 31 を超える日付は、ALLOW_INVALID_DATES を入れてもエラーになる（MySQL 8.4.13 で確かめた）
    const date = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T]|$)/.exec(text);
    if (date && ['DATE', 'DATETIME', 'TIMESTAMP'].includes(column.type.name) && (Number(date[2]) > 12 || Number(date[3]) > 31)) {
      return `${invalid} ${value.text} は日付として正しくないので、MySQL はエラーにします（ERROR 1067）。`;
    }
    const length = Number(column.type.params[0] ?? 1);
    if (['CHAR', 'CHARACTER', 'NCHAR', 'VARCHAR', 'VARCHARACTER', 'NVARCHAR'].includes(column.type.name)) {
      // 後ろの空白は切り詰めてよい（MySQL 8.4.13 で確かめた）
      if ([...text.replace(/ +$/, '')].length > length) {
        return `${invalid}が ${column.type.text} の長さより長いので、MySQL はエラーにします（ERROR 1067）。`;
      }
    }
    const values = column.type.values;
    if (values && (column.type.name === 'ENUM' || column.type.name === 'SET')) {
      // 大文字と小文字と後ろの空白は区別しないで比べる（区別する照合順序では、ほかにもエラーになる値がある）
      const known = (v: string) => values.some((x) => x.replace(/ +$/, '').toLowerCase() === v.replace(/ +$/, '').toLowerCase());
      const items = column.type.name === 'SET' ? (text === '' ? [] : text.split(',')) : [text];
      const unknown = items.find((item) => !known(item));
      if (unknown !== undefined) {
        return `${invalid} '${unknown}' は ${column.type.name} の値の一覧に無いので、MySQL はエラーにします（ERROR 1067）。`;
      }
    }
  }
  return undefined;
}

/**
 * 全文索引の WITH PARSER に、MySQL がはじめから持つ ngram 以外のパーサーを書いた注意。MeCab などのパーサーは
 * プラグインを入れていなければエラーになる（ERROR 1128。MySQL 8.4.13 で確かめた）
 */
function fulltextParserWarnings(indexes: readonly DdlIndex[]): string[] {
  return indexes.flatMap((index) => {
    const parser = index.otherOptions.find((option) => /^WITH PARSER /i.test(option))?.replace(/^WITH PARSER /i, '');
    if (parser === undefined || parser.toLowerCase() === 'ngram') return [];
    return [`全文索引 ${indexName(index)} のパーサー ${parser} は、MySQL がはじめから持つ ngram ではないので、そのパーサーのプラグインを入れていなければ、MySQL はエラーにします（ERROR 1128）。`];
  });
}

/** コメントの長さの上限（15.1.20 CREATE TABLE Statement。文字の数で数える） */
const MAX_COLUMN_COMMENT = 1024;
const MAX_INDEX_COMMENT = 1024;
const MAX_TABLE_COMMENT = 2048;

/**
 * 表のコメントと索引のコメントが長すぎる注意。厳格モードではエラー（ERROR 1628・1688）、そうでなければ切り詰める
 * （MySQL 8.4.13 で確かめた）。indexes は調べる索引（ALTER TABLE では足した索引だけ）
 */
function commentWarnings(table: DdlCreateTable, checkTable: boolean, indexes: readonly DdlIndex[]): string[] {
  const inDefaultMode = '既定の sql_mode では MySQL がエラーにします';
  const warnings: string[] = [];
  const comment = table.options.find((o) => o.name === 'COMMENT')?.value;
  if (checkTable && comment !== undefined && [...comment].length > MAX_TABLE_COMMENT) {
    warnings.push(`表 ${tableName(table.table)} のコメントが ${MAX_TABLE_COMMENT} 文字を超えるので、${inDefaultMode}（ERROR 1628）。厳格モードでなければ、切り詰めて作ります。`);
  }
  for (const index of indexes) {
    if (index.comment !== undefined && [...index.comment].length > MAX_INDEX_COMMENT) {
      warnings.push(`索引 ${indexName(index)} のコメントが ${MAX_INDEX_COMMENT} 文字を超えるので、${inDefaultMode}（ERROR 1688）。厳格モードでなければ、切り詰めて作ります。`);
    }
  }
  return warnings;
}

/**
 * 既定の sql_mode（厳格モード・NO_ZERO_DATE・NO_ZERO_IN_DATE を含む）ではエラーになるが、sql_mode を変えると作れる列の定義。
 * エラーとは決めず、注意として伝える。どれも MySQL 8.4.13 で確かめた
 */
function strictModeWarnings(columns: readonly DdlColumn[]): string[] {
  const warnings: string[] = [];
  const inDefaultMode = '既定の sql_mode では MySQL がエラーにします';
  for (const column of columns) {
    const { type } = column;
    // VARCHAR の長さの上限は、1 文字のバイト数で決まる（13.3.2 The CHAR and VARCHAR Types）。
    // 厳格モードでなければ、MySQL は TEXT などの型に変えて作る
    const length = Number(type.params[0]);
    const charset = columnCharset(column);
    const max =
      ['VARBINARY'].includes(type.name) || charset === 'binary' || charset === 'latin1' || charset === 'ascii'
        ? 65535
        : charset === 'utf8mb4'
          ? 16383
          : undefined;
    if (['VARCHAR', 'VARCHARACTER', 'NVARCHAR', 'VARBINARY'].includes(type.name) && Number.isFinite(length)) {
      const limit = max ?? 65535;
      if (length > limit) {
        warnings.push(
          `列 ${column.name} の長さ ${length} は ${type.name} の上限 ${limit} を超えるので、${inDefaultMode}（ERROR 1074）。厳格モードでなければ、TEXT などの型に変えて作ります。`,
        );
      }
    }
    if (column.comment !== undefined && [...column.comment].length > MAX_COLUMN_COMMENT) {
      warnings.push(`列 ${column.name} のコメントが ${MAX_COLUMN_COMMENT} 文字を超えるので、${inDefaultMode}（ERROR 1629）。厳格モードでなければ、切り詰めて作ります。`);
    }
    if ((type.name === 'ENUM' || type.name === 'SET') && type.values) {
      // 後ろの空白は除いて比べる。照合順序が _ci なら大文字と小文字も区別しない。文字セットが分からないときは、
      // データベースの既定の照合順序で決まる。binary 以外の文字セットの既定の照合順序は _ci なので、区別しないで比べる
      // （MySQL 8.4.13 で確かめた）
      const charset = columnCharset(column);
      const collation = column.collate?.toLowerCase() ?? (charset ? DEFAULT_COLLATIONS[charset] : undefined);
      const caseInsensitive = collation === undefined ? charset === undefined : collation.endsWith('_ci');
      // アクセントも区別しない照合順序（utf8mb4_0900_ai_ci・utf8mb4_general_ci・latin1_swedish_ci など）では、
      // e と é、ss と ß、全角と半角の文字も同じ値と見なす
      const accentInsensitive =
        caseInsensitive && (collation === undefined || /_ai_|^utf8mb[34]_(?:general|unicode|unicode_520)_ci$|^latin1_swedish_ci$/.test(collation));
      const same = (a: string, b: string) => {
        const [x, y] = [a.replace(/ +$/, ''), b.replace(/ +$/, '')];
        if (accentInsensitive) return x.localeCompare(y, 'en', { sensitivity: 'base' }) === 0;
        return caseInsensitive ? x.toLowerCase() === y.toLowerCase() : x === y;
      };
      const values = type.values;
      const twice = values.find((value, i) => values.findIndex((other) => same(other, value)) !== i);
      if (twice !== undefined) {
        warnings.push(`列 ${column.name} の ${type.name} に値 '${twice}' が 2 つあるので、${inDefaultMode}（ERROR 1291）。`);
      }
    }
    const valueProblem = defaultValueProblem(column);
    if (valueProblem && !valueProblem.fails) warnings.push(valueProblem.message);
    const value = column.default;
    if (value?.kind === 'literal' && ['DATE', 'DATETIME', 'TIMESTAMP'].includes(type.name)) {
      const text = quotedText(value.text) ?? value.text;
      const zero = /^0+$/.test(text) || /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T]|$)/.exec(text)?.slice(1).some((part) => Number(part) === 0);
      if (zero) {
        warnings.push(
          `列 ${column.name} の既定値 ${value.text} は、年・月・日に 0 を含むので、${inDefaultMode}（ERROR 1067。sql_mode の NO_ZERO_DATE と NO_ZERO_IN_DATE）。`,
        );
      }
    }
  }
  return warnings;
}

/**
 * 全文索引と空間索引に入れられない列（15.1.15 CREATE INDEX の Full-Text Indexes と Spatial Indexes）。
 * どれも MySQL 8.4.13 で確かめた
 */
function indexKindError(table: DdlCreateTable): string | undefined {
  for (const index of table.indexes) {
    // USING RTREE は空間索引の作り方なので、主キーと一意索引には使えない（MySQL 8.4.13 で確かめた）
    if ((index.kind === 'PRIMARY' || index.kind === 'UNIQUE') && index.using === 'RTREE') {
      return `${index.kind === 'PRIMARY' ? '主キー' : '一意索引'}は空間索引（USING RTREE）にできないので、MySQL はエラーにします（ERROR 3728）。`;
    }
    if (index.kind !== 'FULLTEXT' && index.kind !== 'SPATIAL') continue;
    // 全文索引と空間索引には、ASC・DESC も（ERROR 1221）、2 つ目の列も（空間索引は ERROR 1070）書けない（MySQL 8.4.13 で確かめた）
    const kindName = index.kind === 'FULLTEXT' ? '全文索引' : '空間索引';
    if (index.parts.some((part) => part.order !== undefined)) {
      return `${kindName}には ASC・DESC を書けないので、MySQL はエラーにします（ERROR 1221）。`;
    }
    if (index.kind === 'SPATIAL' && index.parts.length > 1) {
      return '空間索引に入れられる列は 1 つだけなので、MySQL はエラーにします（ERROR 1070）。';
    }
    // 全文索引には VIRTUAL の生成列を入れられない。列の型より先に調べられる（どのストレージエンジンでも。MySQL 8.4.13 で確かめた）
    const virtual = index.parts
      .map((part) => (part.column === undefined ? undefined : table.columns[columnIndex(table, part.column)]))
      .find((column) => column?.generated && !column.generated.stored);
    if (index.kind === 'FULLTEXT' && virtual) {
      return `全文索引には VIRTUAL の生成列 ${virtual.name} を入れられないので、MySQL はエラーにします（ERROR 3106）。`;
    }
    for (const part of index.parts) {
      const column = part.column === undefined ? undefined : table.columns[columnIndex(table, part.column)];
      if (!column) continue;
      if (index.kind === 'FULLTEXT') {
        const text = column.type.textual && column.type.name !== 'ENUM' && column.type.name !== 'SET' && column.type.charset !== 'binary';
        if (!text) {
          return `全文索引に入れられるのは CHAR・VARCHAR・TEXT の列だけなので、列 ${column.name} で MySQL はエラーにします（ERROR 1283）。`;
        }
      } else if (!SPATIAL_TYPES.has(column.type.name)) {
        return `空間索引に入れられるのは GEOMETRY などの位置の型の列だけなので、列 ${column.name} で MySQL はエラーにします（ERROR 1687）。`;
      } else if (column.nullable !== false) {
        return `空間索引の列は NOT NULL でなければならないので、列 ${column.name} で MySQL はエラーにします（ERROR 1252）。`;
      } else if (part.length !== undefined) {
        return `空間索引には列の長さを書けないので、列 ${column.name} で MySQL はエラーにします（ERROR 1089）。`;
      }
    }
  }
  return undefined;
}

/** 文字セットの既定の照合順序（information_schema.CHARACTER_SETS の DEFAULT_COLLATE_NAME。MySQL 8.4） */
const DEFAULT_COLLATIONS: Record<string, string> = {
  utf8mb4: 'utf8mb4_0900_ai_ci', utf8mb3: 'utf8mb3_general_ci', latin1: 'latin1_swedish_ci', ascii: 'ascii_general_ci',
  ucs2: 'ucs2_general_ci', utf16: 'utf16_general_ci', utf16le: 'utf16le_general_ci', utf32: 'utf32_general_ci',
  cp932: 'cp932_japanese_ci', sjis: 'sjis_japanese_ci', ujis: 'ujis_japanese_ci', eucjpms: 'eucjpms_japanese_ci', binary: 'binary',
};

/**
 * 文字列の列の照合順序。COLLATE を書いた列はそれ、文字セットだけを書いた列はその文字セットの既定、表から受け継いだ列は
 * 表の照合順序（書かなければ表の文字セットの既定）。分からなければ undefined
 */
function columnCollation(table: DdlCreateTable, column: DdlColumn): string | undefined {
  if (!column.type.textual) return undefined;
  if (column.collate) return column.collate.toLowerCase();
  const charset = columnCharset(column);
  if (charset === undefined) return undefined;
  if (!column.type.charset && column.inheritedCharset !== undefined) {
    const tableCollate = table.options.find((o) => o.name === 'COLLATE')?.value;
    if (tableCollate && collationCharset(tableCollate) === charset) return tableCollate.toLowerCase();
  }
  return DEFAULT_COLLATIONS[charset];
}

/**
 * 全文索引の列は、文字セットと照合順序がそろっていなければならない（ERROR 1283。14.9 Full-Text Search Functions、
 * MySQL 8.4.13 で確かめた）。分かる列どうしだけを比べる
 */
function fulltextCollationError(table: DdlCreateTable): string | undefined {
  for (const index of table.indexes) {
    if (index.kind !== 'FULLTEXT') continue;
    const columns = index.parts.flatMap((part) => {
      const column = part.column === undefined ? undefined : table.columns[columnIndex(table, part.column)];
      return column ? [column] : [];
    });
    const known = (pick: (column: DdlColumn) => string | undefined) =>
      columns.flatMap((column) => {
        const value = pick(column);
        return value === undefined ? [] : [{ column, value }];
      });
    for (const [what, values] of [
      ['文字セット', known(columnCharset)],
      ['照合順序', known((column) => columnCollation(table, column))],
    ] as const) {
      const other = values.find((v) => v.value !== values[0]!.value);
      if (other) {
        return `全文索引 ${indexName(index)} の列 ${values[0]!.column.name} と ${other.column.name} の${what}が違う（${values[0]!.value} と ${other.value}）ので、MySQL はエラーにします（ERROR 1283）。`;
      }
    }
  }
  return undefined;
}

/**
 * 生成列と CHECK 制約の式の誤り（15.1.20.8 CREATE TABLE and Generated Columns、15.1.20.6 CHECK Constraints）。
 * どれも MySQL 8.4.13 で確かめた
 */
function expressionError(table: DdlCreateTable): string | undefined {
  const names = table.columns.map((column) => column.name);
  const autoColumns = table.columns.filter((column) => column.autoIncrement || column.type.name === 'SERIAL' || column.serialDefaultValue);
  for (const [i, column] of table.columns.entries()) {
    if (!column.generated) continue;
    if (column.default) return `生成列 ${column.name} には DEFAULT を書けないので、MySQL はエラーにします（ERROR 1221）。`;
    if (column.autoIncrement) return `生成列 ${column.name} には AUTO_INCREMENT を書けないので、MySQL はエラーにします（ERROR 1221）。`;
    if (column.onUpdate) return `生成列 ${column.name} には ON UPDATE を書けないので、MySQL はエラーにします（ERROR 1221）。`;
    const disallowed = disallowedInExpr(column.generated.expr, 'generated');
    if (disallowed) return `生成列 ${column.name} の式に${disallowed}`;
    const defaultOf = defaultOfExprDefault(column.generated.expr, table);
    if (defaultOf) return `生成列 ${column.name} の式に、既定値を式で書いた列 ${defaultOf} の DEFAULT() を書いたので、MySQL はエラーにします（ERROR 3773）。`;
    const unknown = unknownColumnInExpr(column.generated.expr, names);
    if (unknown) return `生成列 ${column.name} の式が、表に無い列 ${unknown} を使っているので、MySQL はエラーにします（ERROR 1054）。`;
    for (const used of columnsInExpr(column.generated.expr, names)) {
      const at = columnIndex(table, used);
      const target = table.columns[at]!;
      if (target.generated && at >= i) {
        return `生成列 ${column.name} の式が、${at === i ? '自分自身' : `あとに書いた生成列 ${target.name}`}を使っているので、MySQL はエラーにします（ERROR 3107）。`;
      }
      if (autoColumns.includes(target)) {
        return `生成列 ${column.name} の式が AUTO_INCREMENT の列 ${target.name} を使っているので、MySQL はエラーにします（ERROR 3109）。`;
      }
    }
  }
  // 式で書いた既定値（13.6 Data Type Default Values。MySQL 8.4.13 で確かめた）
  for (const [i, column] of table.columns.entries()) {
    if (column.default?.kind !== 'expr') continue;
    const expr = column.default.text;
    const where = `列 ${column.name} の既定値の式`;
    const disallowed = disallowedInExpr(expr, 'default');
    if (disallowed) return `${where}に${disallowed}`;
    const defaultOf = defaultOfExprDefault(expr, table);
    if (defaultOf) return `${where}に、既定値を式で書いた列 ${defaultOf} の DEFAULT() を書いたので、MySQL はエラーにします（ERROR 3773）。`;
    const unknown = unknownColumnInExpr(expr, names);
    if (unknown) return `${where}が、表に無い列 ${unknown} を使っているので、MySQL はエラーにします（ERROR 1054）。`;
    for (const used of columnsInExpr(expr, names)) {
      const at = columnIndex(table, used);
      const target = table.columns[at]!;
      if (autoColumns.includes(target)) return `${where}が AUTO_INCREMENT の列 ${target.name} を使っているので、MySQL はエラーにします（ERROR 3768）。`;
      // あとに書いた生成列と式の既定値を持つ列、自分自身は使えない（あとに書いたほかの列は使える）
      if (at === i || (at > i && (target.default?.kind === 'expr' || target.generated))) {
        const which = at === i ? '自分自身' : `あとに書いた${target.generated ? '生成列' : '列'} ${target.name}`;
        return `${where}が、${which}を使っているので、MySQL はエラーにします（ERROR 3767）。`;
      }
    }
  }
  for (const check of table.checks) {
    if (check.column !== undefined) {
      const other = columnsInExpr(check.expr, names).find((name) => !sameName(name, check.column));
      if (other) {
        return `列 ${check.column} に書いた CHECK 制約が、ほかの列 ${other} を使っているので、MySQL はエラーにします（ERROR 3813）。ほかの列も使う CHECK 制約は、表の CHECK 制約として書きます。`;
      }
    }
    const disallowed = disallowedInExpr(check.expr, 'check');
    if (disallowed) return `CHECK 制約${check.name ? ` ${check.name}` : ''}の式に${disallowed}`;
    const defaultOf = defaultOfExprDefault(check.expr, table);
    if (defaultOf) {
      return `CHECK 制約${check.name ? ` ${check.name}` : ''}の式に、既定値を式で書いた列 ${defaultOf} の DEFAULT() を書いたので、MySQL はエラーにします（ERROR 3773）。`;
    }
    const unknown = unknownColumnInExpr(check.expr, names);
    if (unknown) {
      return `CHECK 制約${check.name ? ` ${check.name}` : ''}が、表に無い列 ${unknown} を使っているので、MySQL はエラーにします（ERROR 3820）。`;
    }
    if (nonBooleanExpr(check.expr, names)) {
      return `CHECK 制約${check.name ? ` ${check.name}` : ''}の式が真偽の値ではない（列・値・計算だけ）ので、MySQL はエラーにします（ERROR 3812）。`;
    }
    const auto = checkColumns(check, names).find((name) => autoColumns.some((column) => sameName(column.name, name)));
    if (auto) {
      return `CHECK 制約${check.name ? ` ${check.name}` : ''}が AUTO_INCREMENT の列 ${auto} を使っているので、MySQL はエラーにします（ERROR 3818）。`;
    }
  }
  return undefined;
}

function autoIncrementError(table: DdlCreateTable): string | undefined {
  // SERIAL と SERIAL DEFAULT VALUE は、AUTO_INCREMENT と UNIQUE の索引を兼ねる
  const serial = (column: DdlColumn) => column.type.name === 'SERIAL' || column.serialDefaultValue;
  const autoColumns = table.columns.filter((column) => column.autoIncrement || serial(column));
  for (const column of autoColumns) {
    if (!INTEGER_TYPES[column.type.name]) {
      return `列 ${column.name} は整数の型ではないので AUTO_INCREMENT にできず、MySQL はエラーにします（ERROR 1063）。`;
    }
    if (column.default && column.default.kind !== 'null' && column.autoIncrement) {
      return `AUTO_INCREMENT の列 ${column.name} には DEFAULT を書けないので、MySQL はエラーにします（ERROR 1067）。`;
    }
  }
  if (autoColumns.length > 1) {
    return `AUTO_INCREMENT の列は 1 つの表に 1 つだけなので、MySQL はエラーにします（ERROR 1075）。`;
  }
  const auto = autoColumns[0];
  // MyISAM・BLACKHOLE・MERGE の表では、索引の 2 つ目以降の列でもよい（MySQL 8.4.13 で確かめた）
  const anyPosition = ['MYISAM', 'BLACKHOLE', 'MERGE', 'MRG_MYISAM', 'MRG_MERGE'].includes(otherEngine(table)?.toUpperCase() ?? '');
  if (auto && !serial(auto)) {
    const indexed = table.indexes.some((index) =>
      anyPosition ? index.parts.some((part) => sameName(part.column, auto.name)) : sameName(index.parts[0]?.column, auto.name),
    );
    if (!indexed) {
      return anyPosition
        ? `AUTO_INCREMENT の列 ${auto.name} が、どの索引にも入っていないので、MySQL はエラーにします（ERROR 1075）。`
        : `AUTO_INCREMENT の列 ${auto.name} が、どの索引の最初の列にもなっていないので、MySQL はエラーにします（ERROR 1075）。`;
    }
  }
  for (const column of table.columns) {
    if (column.default?.kind === 'literal' && NO_LITERAL_DEFAULT_TYPES.has(column.type.name)) {
      return `${column.type.name} の列 ${column.name} には、括弧で囲まない値を DEFAULT に書けないので、MySQL はエラーにします（ERROR 1101）。`;
    }
    if (column.onUpdate && !['TIMESTAMP', 'DATETIME'].includes(column.type.name)) {
      return `ON UPDATE は TIMESTAMP と DATETIME の列にしか書けないので、列 ${column.name} で MySQL はエラーにします（ERROR 1294）。`;
    }
    // CURRENT_TIMESTAMP などの秒の小数の桁は、列の桁と同じでなければならない（13.2.5 Automatic Initialization and Updating
    // for TIMESTAMP and DATETIME。MySQL 8.4.13 で確かめた）
    if (['TIMESTAMP', 'DATETIME'].includes(column.type.name)) {
      const digits = Number(column.type.params[0] ?? 0);
      const defaultDigits = column.default?.kind === 'function' ? functionDigits(column.default.text) : undefined;
      if (defaultDigits !== undefined && defaultDigits !== digits) {
        return `列 ${column.name} の DEFAULT ${column.default!.text} の秒の小数の桁が、列の桁 ${digits} と違うので、MySQL はエラーにします（ERROR 1067）。`;
      }
      const updateDigits = column.onUpdate?.kind === 'function' ? functionDigits(column.onUpdate.text) : undefined;
      if (updateDigits !== undefined && updateDigits !== digits) {
        return `列 ${column.name} の ON UPDATE ${column.onUpdate!.text} の秒の小数の桁が、列の桁 ${digits} と違うので、MySQL はエラーにします（ERROR 1294）。`;
      }
    }
  }
  for (const index of table.indexes) {
    for (const part of index.parts) {
      const column = part.column === undefined ? undefined : table.columns[columnIndex(table, part.column)];
      if (!column) continue;
      if (index.kind === 'PRIMARY' && column.nullable === true) {
        return `主キーの列 ${column.name} に NULL を書いたので、MySQL はエラーにします（ERROR 1171）。`;
      }
      if (index.kind === 'FULLTEXT' || index.kind === 'SPATIAL') continue;
      if (column.type.name === 'JSON') {
        return `JSON の列 ${column.name} は、そのままでは索引に入れられないので、MySQL はエラーにします（ERROR 3152）。`;
      }
      if (part.length === undefined && BLOB_TEXT_TYPES.has(column.type.name)) {
        return `${column.type.name} の列 ${column.name} は、長さを付けずに索引に入れられないので、MySQL はエラーにします（ERROR 1170）。`;
      }
      if (part.length !== undefined && Number(part.length) === 0) {
        return `列 ${column.name} の索引に書いた長さが 0 なので、MySQL はエラーにします（ERROR 1391）。`;
      }
      if (part.length !== undefined) {
        const textual = column.type.textual || SIZED_STRING_TYPES.has(column.type.name) || BLOB_TEXT_TYPES.has(column.type.name);
        const size = SIZED_STRING_TYPES.has(column.type.name) ? Number(column.type.params[0] ?? 1) : undefined;
        const listType = column.type.name === 'ENUM' || column.type.name === 'SET';
        if (!textual || listType || (size !== undefined && Number(part.length) > size)) {
          return `列 ${column.name} の索引に書いた長さ ${part.length} は使えないので、MySQL はエラーにします（ERROR 1089）。`;
        }
      }
    }
  }
  return undefined;
}

/** 整数の型の別名を、MySQL が使う名前にそろえる（13.1.1 Numeric Data Type Syntax） */
const INTEGER_TYPES: Record<string, string> = {
  TINYINT: 'TINYINT', INT1: 'TINYINT', BOOL: 'TINYINT', BOOLEAN: 'TINYINT',
  SMALLINT: 'SMALLINT', INT2: 'SMALLINT',
  MEDIUMINT: 'MEDIUMINT', INT3: 'MEDIUMINT', MIDDLEINT: 'MEDIUMINT',
  INT: 'INT', INTEGER: 'INT', INT4: 'INT',
  BIGINT: 'BIGINT', INT8: 'BIGINT', SERIAL: 'BIGINT',
};

function isUnsigned(column: DdlColumn): boolean {
  return column.type.unsigned || column.type.zerofill || column.type.name === 'SERIAL';
}

/** 文字列の列の文字セット。分からなければ undefined */
function columnCharset(column: DdlColumn): string | undefined {
  if (!column.type.textual) return undefined;
  if (column.type.charset) return charsetName(column.type.charset);
  if (column.collate) return charsetName(column.collate.split('_')[0]!);
  if (/^(?:NATIONAL|NCHAR|NVARCHAR)/.test(column.type.name)) return 'utf8mb3';
  return column.inheritedCharset === undefined ? undefined : charsetName(column.inheritedCharset);
}

/** 文字セットの名前を小文字にそろえる。utf8 は utf8mb3 の別名（MySQL 8.4 の information_schema でも utf8mb3） */
function charsetName(name: string): string {
  const lower = name.toLowerCase();
  return lower === 'utf8' ? 'utf8mb3' : lower;
}

/**
 * 外部キーの列と参照先の列の型が合わない理由。分かる食い違いだけを返す（分からないときは undefined）。
 * 整数は型と符号の有無が同じでなければならず、文字列は文字セットが同じでなければならない。
 * 長さ・DECIMAL の桁数・秒の小数部の桁数は違ってもよい。どれも MySQL 8.4.13 で確かめた（15.1.20.5 FOREIGN KEY Constraints）
 */
function typeMismatch(child: DdlColumn, parent: DdlColumn): { reason: string; charset: boolean } | undefined {
  const childInteger = INTEGER_TYPES[child.type.name];
  const parentInteger = INTEGER_TYPES[parent.type.name];
  if (childInteger || parentInteger) {
    if (childInteger && parentInteger && childInteger !== parentInteger) return { reason: `${childInteger} と ${parentInteger}`, charset: false };
    const unsigned = (column: DdlColumn) => column.type.unsigned || column.type.name === 'SERIAL';
    if (childInteger && parentInteger && unsigned(child) !== unsigned(parent)) return { reason: '符号の有無が違う', charset: false };
    // 整数と、整数でない型（文字列など）は合わない（MySQL 8.4.13 で確かめた）
    if (!childInteger || !parentInteger) return { reason: `${child.type.name} と ${parent.type.name}`, charset: false };
    return undefined;
  }
  const childCharset = columnCharset(child);
  const parentCharset = columnCharset(parent);
  if (childCharset && parentCharset && childCharset !== parentCharset) return { reason: `文字セット ${childCharset} と ${parentCharset}`, charset: true };
  // 照合順序も同じでなければならない。両方の列に書いてあるときだけ比べる（大文字と小文字は区別しない。MySQL 8.4.13 で確かめた）
  const collation = (column: DdlColumn) => column.collate?.toLowerCase().replace(/^utf8_/, 'utf8mb3_');
  const childCollation = collation(child);
  const parentCollation = collation(parent);
  if (childCollation && parentCollation && childCollation !== parentCollation) {
    return { reason: `照合順序 ${child.collate} と ${parent.collate}`, charset: true };
  }
  return undefined;
}

/**
 * 外部キーと CHECK 制約の名前はデータベースの中でほかの表と重なってはいけない（MySQL が付けた名前も含む。
 * 大文字と小文字は区別しない）。一時表の制約の名前は重なってよい。どれも MySQL 8.4.13 で確かめた
 */
function constraintNameError(state: DdlTableState, tables: readonly DdlTableState[]): string | undefined {
  if (state.table.temporary) return undefined;
  const schema = schemaOf(state.table.table);
  const others = tables.filter(
    (other) => other !== state && !other.droppedBy && !other.table.temporary && schemaOf(other.table.table) === schema,
  );
  for (const foreignKey of state.table.foreignKeys) {
    const owner = others.find((other) => other.table.foreignKeys.some((f) => sameName(f.constraintName, foreignKey.constraintName)));
    if (owner) {
      return `外部キーの名前 ${foreignKey.constraintName} は表 ${tableName(owner.table.table)} で使っているので、MySQL はエラーにします（ERROR 1826）。外部キーの名前は、データベースの中で重ならないようにします。`;
    }
  }
  for (const check of state.table.checks) {
    const owner = others.find((other) => other.table.checks.some((c) => sameName(c.name, check.name)));
    if (owner) {
      return `CHECK 制約の名前 ${check.name} は表 ${tableName(owner.table.table)} で使っているので、MySQL はエラーにします（ERROR 3822）。CHECK 制約の名前は、データベースの中で重ならないようにします。`;
    }
  }
  return undefined;
}

/** 外部キーが参照する表。この SQL で作っていなければ undefined */
function parentOf(state: DdlTableState, tables: readonly DdlTableState[], foreignKey: DdlForeignKey): DdlTableState | undefined {
  if (sameTable(state.table.table, foreignKey.reference.table)) return state;
  return findTable(tables.filter((t) => !t.droppedBy && !t.table.temporary), foreignKey.reference.table);
}

/** index の最初の列が columns とちょうど同じ並びか（長さを付けた列は数えない）。exact なら列の数も同じ */
function indexStartsWith(index: DdlIndex, columns: readonly string[], exact: boolean): boolean {
  if (index.kind === 'FULLTEXT' || index.kind === 'SPATIAL') return false;
  if (exact ? index.parts.length !== columns.length : index.parts.length < columns.length) return false;
  return columns.every((column, i) => index.parts[i]!.length === undefined && sameName(index.parts[i]!.column, column));
}

/**
 * 参照先の表に無い列を参照する外部キーと、参照先の列から始まる索引が参照先の表に無い外部キー。
 * どちらも foreign_key_checks を 0 にしても、restrict_fk_on_non_standard_key を OFF にしてもエラーになる（MySQL 8.4.13 で確かめた）
 */
function foreignKeyParentError(
  state: DdlTableState,
  tables: readonly DdlTableState[],
  foreignKeys: readonly DdlForeignKey[],
): string | undefined {
  if (otherEngine(state.table)) return undefined;
  for (const foreignKey of foreignKeys) {
    const parent = parentOf(state, tables, foreignKey);
    if (!parent?.known || otherEngine(parent.table)) continue;
    if (parent !== state && parent.table.partition) {
      return `外部キー ${foreignKey.constraintName} が参照する表 ${tableName(parent.table.table)} はパーティションに分けてあるので、MySQL はエラーにします（ERROR 1506）。`;
    }
    const missing = foreignKey.reference.columns.find((column) => columnIndex(parent.table, column) < 0);
    if (missing) {
      return `外部キー ${foreignKey.constraintName} が参照する列 ${missing} は、表 ${tableName(parent.table.table)} に無いので、MySQL はエラーにします（ERROR 3734）。`;
    }
    const columns = foreignKey.reference.columns;
    if (columns.length > 0 && !parent.table.indexes.some((index) => indexStartsWith(index, columns, false))) {
      return `外部キー ${foreignKey.constraintName} が参照する表 ${tableName(parent.table.table)} に、列 ${columns.join(', ')} から始まる索引が無いので、MySQL はエラーにします（既定の設定では ERROR 6125、restrict_fk_on_non_standard_key が OFF なら ERROR 1822）。`;
    }
  }
  return undefined;
}

/**
 * 参照先の列が主キーか一意索引の列とちょうど同じ並びでない外部キー。MySQL 8.4 の既定
 * （restrict_fk_on_non_standard_key が ON）ではエラーになる（ERROR 6125。MySQL 8.4.13 で確かめた）。
 * その設定を OFF にすると作れるので、エラーとは決めず、注意として伝える
 */
function foreignKeyUniqueKeyWarnings(
  state: DdlTableState,
  tables: readonly DdlTableState[],
  foreignKeys: readonly DdlForeignKey[],
): string[] {
  const warnings: string[] = [];
  if (otherEngine(state.table)) return warnings;
  for (const foreignKey of foreignKeys) {
    const parent = parentOf(state, tables, foreignKey);
    const columns = foreignKey.reference.columns;
    const parentEngine = parent && otherEngine(parent.table);
    if (parentEngine) {
      warnings.push(
        `外部キー ${foreignKey.constraintName} が参照する表 ${tableName(parent.table.table)} はストレージエンジンが ${parentEngine} なので、foreign_key_checks が 1 なら MySQL はエラーにします（ERROR 1824）。`,
      );
      continue;
    }
    if (!parent?.known || columns.length === 0) continue;
    const unique = parent.table.indexes.some(
      (index) => (index.kind === 'PRIMARY' || index.kind === 'UNIQUE') && indexStartsWith(index, columns, true),
    );
    if (!unique) {
      warnings.push(
        `外部キー ${foreignKey.constraintName} が参照する表 ${tableName(parent.table.table)} の列 ${columns.join(', ')} は、主キーや一意索引の列と同じ並びではないので、MySQL 8.4 の既定の設定ではエラーになります（ERROR 6125）。restrict_fk_on_non_standard_key を OFF にすると作れます。`,
      );
    }
  }
  return warnings;
}

/**
 * 外部キーの列と参照先の列の型が合わないとき、MySQL はエラーにする（ERROR 3780）。
 * 調べるのは、この文で足した外部キーと、この文で書き直した列を使う外部キーだけ。
 * 前からある外部キーの列の文字セットか照合順序だけを変えるときは、foreign_key_checks を 0 にすると変えられるので、
 * エラーとは決めず、warnings に注意を足す（ほかの食い違いは foreign_key_checks を 0 にしてもエラー。MySQL 8.4.13 で確かめた）
 */
function foreignKeyTypeError(
  state: DdlTableState,
  tables: readonly DdlTableState[],
  touched: { foreignKeys: readonly DdlForeignKey[]; columns: readonly string[] },
  warnings: string[] = [],
): string | undefined {
  const pairs: { owner: DdlTableState; foreignKey: DdlForeignKey }[] = [
    ...state.table.foreignKeys
      .filter((f) => touched.foreignKeys.includes(f) || f.columns.some((c) => touched.columns.some((t) => sameName(c, t))))
      .map((foreignKey) => ({ owner: state, foreignKey })),
    ...referencingForeignKeys(tables, state.table)
      .filter(({ foreignKey }) => foreignKey.reference.columns.some((c) => touched.columns.some((t) => sameName(c, t))))
      .map(({ state: owner, foreignKey }) => ({ owner, foreignKey })),
  ];
  for (const { owner, foreignKey } of pairs) {
    const parent = findTable(tables.filter((t) => !t.droppedBy), foreignKey.reference.table);
    if (!parent || otherEngine(owner.table) || otherEngine(parent.table)) continue;
    for (let i = 0; i < foreignKey.columns.length; i += 1) {
      const child = owner.table.columns[columnIndex(owner.table, foreignKey.columns[i]!)];
      const parentName = foreignKey.reference.columns[i];
      const referenced = parentName === undefined ? undefined : parent.table.columns[columnIndex(parent.table, parentName)];
      if (!child || !referenced) continue;
      const mismatch = typeMismatch(child, referenced);
      if (!mismatch) continue;
      const what = `外部キー ${foreignKey.constraintName} の列 ${child.name} と、参照先の表 ${tableName(parent.table.table)} の列 ${referenced.name} の型が合わない（${mismatch.reason}）`;
      if (mismatch.charset && !touched.foreignKeys.includes(foreignKey)) {
        warnings.push(`${what}ので、foreign_key_checks が 1 なら MySQL はエラーにします（ERROR 3780）。`);
        continue;
      }
      return `${what}ので、MySQL はエラーにします（ERROR 3780）。`;
    }
  }
  return undefined;
}

/** ADD COLUMN・CHANGE・MODIFY の列に書いた PRIMARY KEY・UNIQUE・CHECK の、索引と制約を足す */
function addInlineConstraints(state: DdlTableState, action: DdlAlterAction): void {
  if (action.kind !== 'addColumn' && action.kind !== 'changeColumn' && action.kind !== 'modifyColumn') return;
  for (const index of indexesFromColumn(action.column)) addIndex(state, index, action.sourceSpan);
  for (const check of action.column.checks) addCheck(state, check, action.sourceSpan);
}

/**
 * 1 つの ALTER TABLE の中で、あとから当てる変更か。MySQL は消す変更と、列・索引・制約を変える変更を、
 * 書いた順によらず前の表の定義に当ててから、足す索引・CHECK 制約・外部キーを、変えたあとの列の名前で作る。
 * 名前を書かなかった CHECK 制約には列に書いたものも含めて、書いた順に番号を付ける（どれも MySQL 8.4.13 で確かめた）
 */
function addsConstraint(action: DdlAlterAction): boolean {
  return action.kind === 'addIndex' || action.kind === 'addCheck' || action.kind === 'addForeignKey';
}

/** 表の定義を変える変更か（ALGORITHM・ORDER BY などは、定義を変えない） */
function changesDefinition(action: DdlAlterAction): boolean {
  return !['keys', 'tablespace', 'force', 'secondaryLoad', 'orderBy', 'validation', 'algorithm', 'lock'].includes(action.kind);
}

function applyAlterAction(
  state: DdlTableState,
  action: DdlAlterAction,
  tables: readonly DdlTableState[],
  droppedForeignKeys: readonly string[] = [],
  inline = true,
): void {
  const { table } = state;
  const span = action.sourceSpan;
  if (changesDefinition(action)) state.altered = true;
  switch (action.kind) {
    case 'addColumn': {
      const column = inheritCharset(table, copyColumn(action.column));
      insertColumn(table.columns, column, action.position);
      mark(state, column, 'added', span);
      if (inline) addInlineConstraints(state, action);
      return;
    }
    case 'addIndex':
      addIndex(state, action.index, span);
      return;
    case 'addForeignKey': {
      const foreignKey = nameForeignKey(state, { ...action.foreignKey }, droppedForeignKeys);
      table.foreignKeys.push(foreignKey);
      mark(state, foreignKey, 'added', span);
      return;
    }
    case 'addCheck':
      addCheck(state, action.check, span);
      return;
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
      // その列だけを使う CHECK 制約は、列と一緒に消える（ほかの列も使う CHECK 制約があると、MySQL はエラーにする）。
      // 表に書いた CHECK 制約も同じ。MySQL 8.4.13 で確かめた
      const names = [...table.columns.map((c) => c.name), column!.name];
      table.checks = table.checks.filter((check) => {
        const used = check.column !== undefined ? [check.column] : columnsInExpr(check.expr, names);
        const onlyThis = used.length > 0 && used.every((name) => sameName(name, column!.name));
        if (onlyThis) state.removed.push({ label: `CHECK 制約 ${check.name ?? check.expr}`, sourceSpan: span });
        return !onlyThis;
      });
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
      // 一意索引だけが制約になる。ふつうの索引の名前を書くと、MySQL はエラーにする（ERROR 3940。MySQL 8.4.13 で確かめた）
      if (findIndex(table, action.name.name)?.kind === 'UNIQUE') dropIndexNamed(state, action.name.name, span);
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
      // AUTO_INCREMENT の列の SET DEFAULT は、MySQL がエラーにせず、既定値も付けない（MySQL 8.4.13 の SHOW CREATE TABLE で確かめた）
      if (table.columns[columnIndex(table, action.column.name)]?.autoIncrement) return;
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
      const column = inheritCharset(table, copyColumn(action.column));
      table.columns.splice(at, 1);
      if (action.position) insertColumn(table.columns, column, action.position);
      else table.columns.splice(at, 0, column);
      mark(state, column, 'changed', span);
      if (!sameName(oldName, column.name)) {
        renameColumnReferences(state, oldName, column.name, span);
        renameReferencedColumn(tables, table.table, oldName, column.name, span);
      }
      dropOversizedPrefixes(state, column);
      if (inline) addInlineConstraints(state, action);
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
      renameGeneratedNames(state, action.newName);
      table.table = action.newName;
      return;
    case 'convertCharset': {
      setOption(state, { name: 'CHARACTER SET', value: action.charset, sourceSpan: span }, span);
      if (action.collate) setOption(state, { name: 'COLLATE', value: action.collate, sourceSpan: span }, span);
      // CONVERT TO は、文字セットを書いた列も含めて、文字列の列をすべてこの文字セットに変える。
      // 列に書いた照合順序もなくなる（MySQL 8.4.13 の SHOW CREATE TABLE で確かめた）
      if (action.charset.toUpperCase() === 'DEFAULT') return;
      table.columns = table.columns.map((column) => {
        if (!column.type.textual || column.type.charset?.toLowerCase() === 'binary') return column;
        const type = { ...column.type, text: column.type.text.replace(CHARSET_IN_TYPE, '') };
        delete type.charset;
        delete type.binary;
        const converted: DdlColumn = { ...column, type, inheritedCharset: action.charset };
        delete converted.collate;
        mark(state, converted, state.changes.get(column)?.kind === 'added' ? 'added' : 'changed', span);
        return converted;
      });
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
      } else if (action.operation === 'DISCARD PARTITION') state.discarded = true;
      else applyPartitionOperation(state, action);
      return;
    case 'tablespace':
      if (action.discard) state.discarded = true;
      return;
    default:
      return;
  }
}

/**
 * CONSTRAINT の名前を書かなかった外部キーに、MySQL が付ける名前（表_ibfk_番号）を付ける。
 * 番号はその表の今ある表_ibfk_番号のうち最も大きい番号の次（MySQL 8.4.13 の SHOW CREATE TABLE で確かめた）
 */
function nameForeignKey(state: DdlTableState, foreignKey: DdlForeignKey, alsoTaken: readonly string[] = []): DdlForeignKey {
  if (foreignKey.constraintName !== undefined) return foreignKey;
  const names = [...state.table.foreignKeys.map((f) => f.constraintName), ...alsoTaken];
  const number = nextNumber(names, `${state.table.table.name}_ibfk_`);
  return { ...foreignKey, constraintName: `${state.table.table.name}_ibfk_${number}`, generatedName: true };
}

/**
 * 表に索引を足す。名前を書かなかった索引には、MySQL が付ける名前を付ける。
 * 名前は最初の列の名前で、同じ名前の索引があれば _2、_3 … を付ける（MySQL 8.4.13 の SHOW CREATE TABLE で確かめた）。
 * span を渡したときは、あとの文で足したものとして印を付ける
 */
function addIndex(state: DdlTableState, index: DdlIndex, span?: SourceSpan): void {
  let named = index;
  if (index.kind !== 'PRIMARY' && index.name === undefined) {
    const base = index.constraintName ?? index.parts[0]?.column ?? 'functional_index';
    const taken = (name: string) =>
      state.table.indexes.some((other) => sameName(indexName(other), name) && !replacesForeignKeyIndex(index, other));
    let name = base;
    for (let n = 2; taken(name); n += 1) name = `${base}_${n}`;
    named = { ...index, name, ...(index.constraintName === undefined ? { generatedName: true } : {}) };
  }
  state.table.indexes.push(named);
  if (span) mark(state, named, 'added', span);
}

/**
 * 表に CHECK 制約を足す。名前を書かなかった CHECK 制約には、MySQL が付ける名前（表_chk_番号）を付ける。
 * 番号は今ある表_chk_番号のうち最も大きい番号の次（MySQL 8.4.13 の SHOW CREATE TABLE で確かめた）
 */
function addCheck(state: DdlTableState, check: DdlCheck, span?: SourceSpan): void {
  let named = check;
  if (check.name === undefined) {
    const number = nextNumber(state.table.checks.map((c) => c.name), `${state.table.table.name}_chk_`);
    named = { ...check, name: `${state.table.table.name}_chk_${number}`, generatedName: true };
  }
  state.table.checks.push(named);
  if (span) mark(state, named, 'added', span);
}

/** 名前のうち「prefix 番号」の形のものの、最も大きい番号の次 */
function nextNumber(names: readonly (string | undefined)[], prefix: string): number {
  let max = 0;
  for (const name of names) {
    if (!name?.toLowerCase().startsWith(prefix.toLowerCase())) continue;
    const number = Number(name.slice(prefix.length));
    if (Number.isInteger(number) && number > max) max = number;
  }
  return max + 1;
}

/**
 * 表の名前を変えると、MySQL が付けた外部キーと CHECK 制約の名前（古い表_ibfk_番号、古い表_chk_番号）も、
 * 新しい表の名前にする（15.1.36 RENAME TABLE。CHECK 制約は MySQL 8.4.13 で確かめた）
 */
function renameGeneratedNames(state: DdlTableState, to: DdlName): void {
  const checkPrefix = `${state.table.table.name}_chk_`;
  state.table.checks = state.table.checks.map((check) => {
    const name = check.name;
    if (!name || !name.toLowerCase().startsWith(checkPrefix.toLowerCase())) return check;
    const renamed = { ...check, name: `${to.name}_chk_${name.slice(checkPrefix.length)}` };
    carryMark(state, check, renamed, state.changes.get(check)?.sourceSpan ?? check.sourceSpan);
    return renamed;
  });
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
/** index の最初の列が columns か（索引の列のほうが多くてよい） */
function covers(index: DdlIndex, columns: readonly string[]): boolean {
  return columns.length <= index.parts.length && columns.every((column, i) => sameName(index.parts[i]!.column, column));
}

/**
 * 外部キーのために MySQL が作った索引 old が、新しく書いた索引 index で要らなくなるか。要らなくなった索引は MySQL が消すので、
 * 同じ名前の索引を書いてもエラーにならず、MySQL が付ける名前も、消える索引の名前を使える（MySQL 8.4.13 で確かめた）
 */
function replacesForeignKeyIndex(index: DdlIndex, old: DdlIndex): boolean {
  return !!old.fromForeignKey && !index.fromForeignKey && covers(index, old.parts.map((p) => p.column ?? ''));
}

/** 書いた索引が同じ列を先頭に持つようになった、MySQL が作った索引を消す */
function pruneForeignKeyIndexes(table: DdlCreateTable): void {
  table.indexes = table.indexes.filter((index) => !table.indexes.some((other) => replacesForeignKeyIndex(other, index)));
}

function ensureForeignKeyIndexes(state: DdlTableState): void {
  const { table } = state;
  pruneForeignKeyIndexes(table);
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

/**
 * 式の中で列の名前として書いたもののうち、表に無い名前。関数の名前・予約語・型の名前・時間の単位などは列と見なさない。
 * 読み方の分からない語は列と見なさないので、無い列を見逃すことはあっても、ある列を無いとは言わない
 */
function unknownColumnInExpr(expr: string, columnNames: readonly string[]): string | undefined {
  let tokens: DdlToken[];
  try {
    tokens = lexDdl(expr).tokens;
  } catch {
    return undefined;
  }
  for (const [i, token] of tokens.entries()) {
    if (token.kind !== 'word' && token.kind !== 'quoted') continue;
    if (columnNames.some((name) => sameName(name, token.value))) continue;
    const previous = tokens[i - 1];
    const next = tokens[i + 1];
    // 関数の呼び出し、データベース名や表の名前で修飾した名前（a.b の a と b）
    if (next?.kind === 'punct' && (next.text === '(' || next.text === '.')) continue;
    if (previous?.kind === 'punct' && previous.text === '.') continue;
    if (token.kind === 'word') {
      if (MYSQL_RESERVED_WORDS.has(token.upper) || NOT_COLUMN_WORDS.has(token.upper) || token.upper.startsWith('_')) continue;
      if (isSyntaxWord(tokens, i) || (previous?.kind === 'word' && previous.upper === 'INTERVAL')) continue;
    }
    return token.value;
  }
  return undefined;
}

/** CHECK 制約の式に書けない関数（15.1.20.6 CHECK Constraints。値が呼ぶたびに変わりうるもの。MySQL 8.4.13 で確かめた） */
const CHECK_DISALLOWED_FUNCTIONS = new Set([
  'CURDATE', 'CURRENT_DATE', 'CURTIME', 'CURRENT_TIME', 'NOW', 'CURRENT_TIMESTAMP', 'LOCALTIME', 'LOCALTIMESTAMP',
  'UNIX_TIMESTAMP', 'UTC_DATE', 'UTC_TIME', 'UTC_TIMESTAMP', 'RAND', 'UUID', 'UUID_SHORT', 'USER', 'CURRENT_USER',
  'SESSION_USER', 'SYSTEM_USER', 'CONNECTION_ID', 'DATABASE', 'SCHEMA', 'LAST_INSERT_ID', 'FOUND_ROWS', 'ROW_COUNT',
  'VERSION', 'SLEEP', 'GET_LOCK', 'RELEASE_LOCK', 'IS_FREE_LOCK', 'IS_USED_LOCK', 'BENCHMARK',
]);
/** 括弧を付けずに書ける、CHECK_DISALLOWED_FUNCTIONS の関数 */
const DISALLOWED_WITHOUT_PARENS = new Set(['CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'LOCALTIME', 'LOCALTIMESTAMP', 'CURRENT_USER', 'UTC_DATE', 'UTC_TIME', 'UTC_TIMESTAMP']);

/** 関数の索引（式を書いた索引）の誤り（15.1.15 CREATE INDEX の Functional Key Parts。どれも MySQL 8.4.13 で確かめた） */
function functionalIndexError(table: DdlCreateTable): string | undefined {
  const names = table.columns.map((column) => column.name);
  const autoColumns = table.columns.filter((column) => column.autoIncrement || column.type.name === 'SERIAL' || column.serialDefaultValue);
  for (const index of table.indexes) {
    const label = index.kind === 'PRIMARY' ? '主キー' : `索引 ${indexName(index)} `;
    // 複数値索引（CAST(… AS … ARRAY)）の式は、1 つの索引に 1 つだけ（15.1.15 CREATE INDEX の Multi-Valued Indexes。MySQL 8.4.13 で確かめた）
    if (index.parts.filter((part) => part.expr !== undefined && /\bARRAY\s*\)\s*$/i.test(part.expr)).length > 1) {
      return `${label}に複数値索引の式（CAST(… AS … ARRAY)）を 2 つ書いたので、MySQL はエラーにします（ERROR 1235）。1 つの索引に書けるのは 1 つだけです。`;
    }
    for (const part of index.parts) {
      if (part.expr === undefined) continue;
      if (index.kind === 'PRIMARY') return '主キーには式を書けないので、MySQL はエラーにします（ERROR 3756）。';
      if (index.kind === 'FULLTEXT') return '全文索引には式を書けないので、MySQL はエラーにします（ERROR 3759）。';
      // ((a)) のように括弧を重ねても、列だけの式と見なす（MySQL 8.4.13 で確かめた）
      let tokens = lexTokens(part.expr);
      const isPunct = (token: DdlToken | undefined, text: string) => token?.kind === 'punct' && token.text === text;
      while (tokens.length >= 3 && isPunct(tokens[0], '(') && isPunct(tokens[tokens.length - 1], ')')) tokens = tokens.slice(1, -1);
      if (tokens.length === 1 && names.some((name) => sameName(name, tokens[0]!.value))) {
        return `${label}の式が列 ${tokens[0]!.value} だけなので、MySQL はエラーにします（ERROR 3762）。列の索引として書きます。`;
      }
      // 列 -> 'パス' は JSON を返すので、そのままでは索引にできない（CAST で型を決めればよい）
      if (/^\s*`?[^\s`]+`?\s*->\s*'[^']*'\s*$/.test(part.expr)) {
        return `${label}の式 ${part.expr} は JSON の値を返すので、MySQL はエラーにします（ERROR 3753）。CAST で型を決めます。`;
      }
      const disallowed = disallowedInExpr(part.expr, 'index');
      if (disallowed) return `${label}の式に${disallowed}`;
      const unknown = unknownColumnInExpr(part.expr, names);
      if (unknown) return `${label}の式が、表に無い列 ${unknown} を使っているので、MySQL はエラーにします（ERROR 1054）。`;
      const auto = columnsInExpr(part.expr, names).find((name) => autoColumns.some((column) => sameName(column.name, name)));
      if (auto) return `${label}の式が AUTO_INCREMENT の列 ${auto} を使っているので、MySQL はエラーにします（ERROR 3754）。`;
    }
  }
  return undefined;
}

/** PARTITION BY の読み取り結果に、分け方に使う表の列を足したもの */
interface PartitionInfo extends PartitionClause {
  /** 分け方に使う列（SUBPARTITION BY の列も含む。KEY () は空） */
  columns: string[];
  /** 列の型。値の誤りを調べるときだけ使う */
  columnOf?: (name: string) => DdlColumn | undefined;
}

/** 分け方に使う列のうち、表にあるもの */
function partitionKeyColumns(key: PartitionKey, columnNames: readonly string[]): string[] {
  return key.expr === undefined
    ? key.listedNames.filter((name) => columnNames.some((column) => sameName(column, name)))
    : columnsInExpr(key.expr, columnNames);
}

/** 表の PARTITION BY を読む。読めない形なら undefined（調べない） */
function tablePartition(table: DdlCreateTable): PartitionInfo | undefined {
  const info = table.partition && readPartition(table.partition.text, table.columns.map((column) => column.name));
  return info && { ...info, columnOf: (name) => table.columns[columnIndex(table, name)] };
}

/** PARTITION BY の文を読む。読めない形なら undefined（調べない） */
function readPartition(text: string, columnNames: readonly string[]): PartitionInfo | undefined {
  const clause = readPartitionClause(text);
  if (!clause) return undefined;
  const columns = [clause, ...(clause.sub ? [clause.sub] : [])].flatMap((key) => partitionKeyColumns(key, columnNames));
  return { ...clause, columns: columns.filter((name, i) => columns.findIndex((other) => sameName(other, name)) === i) };
}

type PartitionAction = Extract<DdlAlterAction, { kind: 'partition' }>;

/** パーティションを足したり、消したり、まとめ直したりしたあとのパーティション。数も名前も変えない操作なら undefined */
function partitionsAfter(info: PartitionInfo, action: PartitionAction): PartitionDefinition[] | undefined {
  const current = currentPartitions(info);
  const named = (partition: PartitionDefinition) => action.names?.some((name) => sameName(name, partition.name)) ?? false;
  switch (action.operation) {
    case 'ADD PARTITION':
      return [...current, ...(action.count === undefined ? readPartitionDefinitions(action.text) : numberedPartitions(current, Number(action.count)))];
    case 'DROP PARTITION':
      return current.filter((partition) => !named(partition));
    case 'COALESCE PARTITION':
      return current.slice(0, current.length - Number(action.count ?? 0n));
    case 'REORGANIZE PARTITION': {
      // 名前を書かなければ、InnoDB の既定の数の 1 個になる（MySQL 8.4 の SHOW CREATE TABLE で確かめた）
      if (action.names === undefined) return current.slice(0, 1);
      const first = current.findIndex(named);
      return current.flatMap((partition, i) => [
        ...(i === first ? readPartitionDefinitions(action.text) : []),
        ...(named(partition) ? [] : [partition]),
      ]);
    }
    default:
      return undefined;
  }
}

/** パーティションを操作する ALTER TABLE を、表の定義の PARTITION BY に当てる */
function applyPartitionOperation(state: DdlTableState, action: PartitionAction): void {
  const { table } = state;
  const info = table.partition && readPartition(table.partition.text, []);
  const partitions = info && partitionsAfter(info, action);
  if (!partitions?.length) return;
  table.partition = { text: partitionText(info!, partitions), sourceSpan: action.sourceSpan };
  mark(state, table.partition, 'changed', action.sourceSpan);
}

/**
 * パーティションを操作する ALTER TABLE の誤り。どれも MySQL 8.4 で確かめた。
 * ANALYZE・CHECK・OPTIMIZE・REPAIR PARTITION は、誤りを文のエラーにせず結果の行に出すので、ここでは調べない
 */
function partitionOperationError(state: DdlTableState, action: PartitionAction, tables: readonly DdlTableState[]): string | undefined {
  const { operation, names } = action;
  if (operation === 'PARTITION BY') {
    const clause = readPartitionClause(action.text);
    return clause && partitionEngineError(state.table, clause);
  }
  if (['ANALYZE PARTITION', 'CHECK PARTITION', 'OPTIMIZE PARTITION', 'REPAIR PARTITION'].includes(operation)) {
    return undefined;
  }
  const { table } = state;
  if (!table.partition) return `表 ${tableName(table.table)} はパーティションに分けていないので、${operation} は使えず、MySQL はエラーにします（ERROR 1505）。`;
  const info = tablePartition(table);
  if (!info) return undefined;
  const current = currentPartitions(info);
  const has = (name: string) => current.some((partition) => sameName(partition.name, name));
  const unknown = names?.find((name) => !has(name));
  const subNames = subpartitionNames(info);
  /** サブパーティションの名前も書ける操作で、どちらにも無い名前 */
  const unknownWithSub = names?.find((name) => !has(name) && !subNames.some((sub) => sameName(sub, name)));
  const noPartition = (name: string, code: string) => `パーティション ${name} が無いので、MySQL はエラーにします（ERROR ${code}）。`;
  const ranged = info.method === 'RANGE' || info.method === 'LIST';
  switch (operation) {
    case 'DROP PARTITION': {
      if (!ranged) return 'DROP PARTITION は RANGE か LIST で分けた表にしか使えないので、MySQL はエラーにします（ERROR 1512）。';
      // MySQL は名前を調べる前に、書いた名前の数がパーティションの数に届くかを調べる（同じ名前を 2 回書いても 2 つと数える）
      if (names!.length >= current.length) {
        return 'パーティションをすべて消すことになるので、MySQL はエラーにします（ERROR 1508）。表ごと消すときは DROP TABLE を使います。';
      }
      if (unknown) return noPartition(unknown, '1507');
      const twice = repeatedName(names!);
      return twice ? `パーティション ${twice} を 2 回書いたので、MySQL はエラーにします（ERROR 1507）。` : undefined;
    }
    case 'COALESCE PARTITION': {
      if (ranged) return 'COALESCE PARTITION は HASH か KEY で分けた表にしか使えないので、MySQL はエラーにします（ERROR 1509）。';
      const n = action.count!;
      if (n === 0n) return 'COALESCE PARTITION には 1 以上の数を書かなければならないので、MySQL はエラーにします（ERROR 1515）。';
      if (n >= BigInt(current.length)) {
        return `パーティションは ${current.length} 個なので、${n} 個減らすとすべて消すことになり、MySQL はエラーにします（ERROR 1508）。`;
      }
      return undefined;
    }
    case 'ADD PARTITION': {
      const added = readPartitionDefinitions(action.text);
      if (added.length > 0) {
        if (ranged && action.noBinlog) {
          return `${info.method} で分けた表の ADD PARTITION に NO_WRITE_TO_BINLOG と LOCAL は付けられないので、MySQL はエラーにします（ERROR 1518）。`;
        }
        return (
          unevenSubpartitionsError(added) ??
          partitionValuesClauseError(info, added, '1479') ??
          maxValueOrderError(info, [...current, ...added]) ??
          subpartitionCountError(info, added, '1513') ??
          partitionListError(info, action)
        );
      }
      if (ranged) {
        return `${info.method} で分けた表には、パーティションの定義を書かない ADD PARTITION は使えず、パーティションをすべて定義しなければならないので、MySQL はエラーにします（ERROR 1492）。`;
      }
      if (action.count === undefined || action.count === 0n) return 'ADD PARTITION には足すパーティションの定義か 1 以上の数を書かなければならないので、MySQL はエラーにします（ERROR 1514）。';
      // 上限を超える数では、パーティションの一覧を作らない
      return BigInt(current.length) + action.count > MAX_PARTITIONS ? tooManyPartitions() : partitionListError(info, action);
    }
    case 'REORGANIZE PARTITION':
      return reorganizeError(info, action);
    case 'REBUILD PARTITION':
      return unknown ? noPartition(unknown, '1507') : undefined;
    case 'TRUNCATE PARTITION':
    case 'DISCARD PARTITION':
    case 'IMPORT PARTITION':
      return unknownWithSub ? noPartition(unknownWithSub, '1735') : undefined;
    case 'EXCHANGE PARTITION': {
      const other = exchangeTable(state, action, tables);
      return (
        (other && exchangeTargetError(state, other, tables)) ??
        (unknownWithSub ? noPartition(unknownWithSub, '1735') : undefined) ??
        (info.sub && !unknown
          ? `表 ${tableName(table.table)} はサブパーティションに分けているので、EXCHANGE PARTITION にはサブパーティションの名前（${subNames[0]} など）を書かなければならず、MySQL はエラーにします（ERROR 1734）。`
          : undefined) ??
        (other && exchangeDefinitionError(state, other, current.find((partition) => sameName(partition.name, names![0]!))))
      );
    }
    default:
      return undefined;
  }
}

/** 名前の並びに 2 回書いた名前 */
function repeatedName(names: readonly string[]): string | undefined {
  const seen = new Set<string>();
  return names.find((name) => seen.size === seen.add(name.toLowerCase()).size);
}

/** パーティションを足したりまとめ直したりしたあとの、パーティションの並びの誤り */
function partitionListError(info: PartitionInfo, action: PartitionAction): string | undefined {
  const partitions = partitionsAfter(info, action)!;
  if (BigInt(partitions.length) * subpartitionCount(info) > MAX_PARTITIONS) return tooManyPartitions();
  return partitionDefinitionError({ ...info, count: undefined, partitions });
}

/** REORGANIZE PARTITION の誤り。調べる順番も MySQL 8.4 で確かめた */
function reorganizeError(info: PartitionInfo, action: PartitionAction): string | undefined {
  const { names } = action;
  const current = currentPartitions(info);
  const hashed = info.method === 'HASH' || info.method === 'KEY';
  if (names === undefined) {
    // 数を書かない PARTITION BY HASH (a) も含めて、数を自分で決めた表でだけ使える
    if (hashed && (info.count !== undefined || info.partitions.length > 0)) return undefined;
    return 'まとめ直すパーティションを書かない REORGANIZE PARTITION は、HASH か KEY で分け、パーティションの数を書いた表でしか使えないので、MySQL はエラーにします（ERROR 1511）。';
  }
  const added = readPartitionDefinitions(action.text);
  const problem = unevenSubpartitionsError(added) ?? partitionValuesClauseError(info, added, '1479') ?? maxValueOrderError(info, added);
  if (problem) return problem;
  if (names.length > current.length) {
    return `パーティションは ${current.length} 個なのに、まとめ直すパーティションを ${names.length} 個書いたので、MySQL はエラーにします（ERROR 1516）。`;
  }
  const countProblem = subpartitionCountError(info, added, '1485');
  if (countProblem) return countProblem;
  if (hashed && names.length !== added.length) {
    return `HASH と KEY では REORGANIZE PARTITION でパーティションの数を変えられないので、MySQL はエラーにします（ERROR 1510）。数を変えるときは ADD PARTITION か COALESCE PARTITION を使います。`;
  }
  const positions = names.map((name) => current.findIndex((partition) => sameName(partition.name, name)));
  const missing = positions.indexOf(-1);
  if (missing >= 0) return `パーティション ${names[missing]} が無いので、MySQL はエラーにします（ERROR 1507）。`;
  const twice = repeatedName(names);
  if (twice) return `パーティション ${twice} を 2 回書いたので、MySQL はエラーにします（ERROR 1507）。`;
  const first = Math.min(...positions);
  const last = Math.max(...positions);
  if (last - first + 1 !== names.length) {
    return 'まとめ直すパーティションが隣り合っていないので、MySQL はエラーにします（ERROR 1519）。';
  }
  const upper = added[added.length - 1]!.values;
  if (info.method === 'RANGE' && !info.columnsForm && last < current.length - 1 && isMaxValue(upper[0]!)) {
    return `パーティション ${current[last + 1]!.name} の前に VALUES LESS THAN MAXVALUE は書けないので、MySQL はエラーにします（ERROR 1493）。`;
  }
  const listed = partitionListError(info, action);
  if (listed) return listed;
  if (info.method !== 'RANGE') return undefined;
  // 最後のパーティションだけは、範囲を広げてよい
  const types = info.columnsForm ? info.listedNames.map((name) => partitionColumnType(info.columnOf?.(name))) : [];
  const order = compareBounds(upper, current[last]!.values, types);
  if (order === undefined || order === 0 || (order > 0 && last === current.length - 1)) return undefined;
  return 'REORGANIZE PARTITION では、まとめ直すパーティション全体の範囲を変えられない（最後のパーティションを広げることだけができる）ので、MySQL はエラーにします（ERROR 1520）。';
}

/** EXCHANGE PARTITION … WITH TABLE の表。この SQL で作っていなければ undefined */
function exchangeTable(state: DdlTableState, action: PartitionAction, tables: readonly DdlTableState[]): DdlTableState | undefined {
  if (!action.withTable) return undefined;
  if (exactTable(state.table.table, action.withTable)) return state;
  return findTable(tables.filter((other) => !other.droppedBy), action.withTable);
}

/** パーティションの行と入れ替える表の、パーティションの名前より先に調べられる誤り */
function exchangeTargetError(state: DdlTableState, other: DdlTableState, tables: readonly DdlTableState[]): string | undefined {
  const name = tableName(other.table.table);
  if (other === state) return `表 ${name} のパーティションを、表 ${name} 自身とは入れ替えられないので、MySQL はエラーにします（ERROR 1066）。`;
  if (other.table.temporary) return `表 ${name} は一時表なので、パーティションと入れ替えられず、MySQL はエラーにします（ERROR 1733）。`;
  if (other.table.partition) return `表 ${name} もパーティションに分けているので、パーティションと入れ替えられず、MySQL はエラーにします（ERROR 1732）。`;
  if (other.table.foreignKeys.length > 0 || referencingForeignKeys(tables, other.table).length > 0) {
    return `表 ${name} は外部キーでほかの表とつながっているので、パーティションと入れ替えられず、MySQL はエラーにします（ERROR 1740）。`;
  }
  const engine = otherEngine(other.table);
  return engine ? `表 ${name} のストレージエンジンが ${engine} で、パーティションに分けた表と違うので、MySQL はエラーにします（ERROR 1497）。` : undefined;
}

/** 書いた値が既定と違う表のオプション。DEFAULT と、既定と同じ 0 は書いていないのと同じ */
function writtenOption(table: DdlCreateTable, name: string, zeroCounts = false): string | undefined {
  const value = table.options.find((option) => option.name === name)?.value.toUpperCase();
  return value === undefined || value === 'DEFAULT' || (value === '0' && !zeroCounts) ? undefined : value;
}

/**
 * 表の行の形式。KEY_BLOCK_SIZE だけを書くと COMPRESSED になる（17.10 InnoDB Row Formats）。
 * 何も書かなければサーバーの既定（innodb_default_row_format）で決まるので undefined
 */
function rowFormat(table: DdlCreateTable): string | undefined {
  return writtenOption(table, 'ROW_FORMAT') ?? (writtenOption(table, 'KEY_BLOCK_SIZE') ? 'COMPRESSED' : undefined);
}

/** パーティションの行と入れ替える表の、列・索引・オプションの食い違い */
function exchangeDefinitionError(state: DdlTableState, other: DdlTableState, partition: PartitionDefinition | undefined): string | undefined {
  if (!state.known || !other.known) return undefined;
  const { table } = state;
  const name = tableName(other.table.table);
  const optionError = (option: string) =>
    `表 ${name} の ${option} が入れ替えるパーティションと違うので、MySQL はエラーにします（ERROR 1731）。`;
  const formats = [rowFormat(table), rowFormat(other.table)];
  if (formats.every(Boolean) && formats[0] !== formats[1]) return optionError('ROW_FORMAT');
  const definitionError = (reason: string) =>
    `表 ${name} と表 ${tableName(table.table)} の定義が違う（${reason}）ので、パーティションと入れ替えられず、MySQL はエラーにします（ERROR 1736）。`;
  if (table.columns.length !== other.table.columns.length) return definitionError('列の数');
  for (const [i, column] of table.columns.entries()) {
    const otherColumn = other.table.columns[i]!;
    const virtual = (c: DdlColumn) => c.generated !== undefined && !c.generated.stored;
    if (sameName(column.name, otherColumn.name) && virtual(column) !== virtual(otherColumn) && !column.generated?.stored && !otherColumn.generated?.stored) {
      return `列 ${column.name} が片方の表だけで生成列なので、パーティションと入れ替えられず、MySQL はエラーにします（ERROR 3106）。`;
    }
    const reason = columnDifference(table, column, other.table, otherColumn);
    if (reason) return definitionError(reason);
  }
  const reason = indexDifference(table, other.table);
  if (reason) return definitionError(reason);
  for (const option of ['MAX_ROWS', 'MIN_ROWS']) {
    const ofPartition = partition?.options.get(option);
    if (partition && writtenOption(other.table, option) !== (ofPartition === '0' ? undefined : ofPartition)) return optionError(option);
  }
  if (writtenOption(table, 'AVG_ROW_LENGTH') !== writtenOption(other.table, 'AVG_ROW_LENGTH')) return optionError('AVG_ROW_LENGTH');
  for (const option of ['PACK_KEYS', 'STATS_PERSISTENT']) {
    if (writtenOption(table, option, true) !== writtenOption(other.table, option, true)) return optionError(option);
  }
  for (const option of ['CHECKSUM', 'DELAY_KEY_WRITE']) {
    if (writtenOption(table, option) !== writtenOption(other.table, option)) return optionError(option);
  }
  return undefined;
}

/** 同じ型の別名を 1 つの名前にそろえる（13.1.1 Numeric Data Type Syntax） */
const TYPE_ALIASES: Record<string, string> = {
  ...INTEGER_TYPES,
  DEC: 'DECIMAL', NUMERIC: 'DECIMAL', FIXED: 'DECIMAL',
  REAL: 'DOUBLE', 'DOUBLE PRECISION': 'DOUBLE', FLOAT8: 'DOUBLE', FLOAT4: 'FLOAT',
  CHARACTER: 'CHAR',
};

/**
 * 2 つの列の定義の、入れ替えられなくなる食い違い。整数の表示幅・ZEROFILL・既定値・COMMENT は違ってもよい。
 * TEXT(10) のように、長さで型の決まる書き方は比べない。文字セットと照合順序は、サーバーの既定で変わるので、両方で分かるときだけ比べる
 */
function columnDifference(table: DdlCreateTable, a: DdlColumn, otherTable: DdlCreateTable, b: DdlColumn): string | undefined {
  if (!sameName(a.name, b.name)) return `${a.name} と ${b.name}`;
  const typeName = (column: DdlColumn) => TYPE_ALIASES[column.type.name] ?? column.type.name;
  const comparable = (column: DdlColumn) =>
    !/^(?:NATIONAL|NCHAR|NVARCHAR|CHAR |CHARACTER |LONG )/.test(column.type.name) &&
    !(/^(?:TEXT|BLOB|FLOAT)$/.test(column.type.name) && column.type.params.length > 0) &&
    columnCharset(column) !== 'binary';
  const type = typeName(a);
  if (comparable(a) && comparable(b)) {
    if (type !== typeName(b)) return `列 ${a.name} の型`;
    if (SIZED_TYPE_DEFAULTS[type] !== undefined) {
      const size = (column: DdlColumn) => {
        const written = column.type.params.join(',') || SIZED_TYPE_DEFAULTS[type]!;
        return type === 'DECIMAL' && !written.includes(',') ? `${written},0` : written;
      };
      if (size(a) !== size(b)) return `列 ${a.name} の型`;
    }
    // 値の大文字と小文字だけが違うときは、照合順序によっては同じ値になる
    const values = (column: DdlColumn) => (column.type.values ?? []).map((value) => value.toLowerCase()).join('\n');
    if (values(a) !== values(b)) return `列 ${a.name} の型`;
  }
  if (INTEGER_TYPES[type] && isUnsigned(a) !== isUnsigned(b)) return `列 ${a.name} の UNSIGNED`;
  const nullable = (t: DdlCreateTable, column: DdlColumn) =>
    column.nullable !== false &&
    column.type.name !== 'SERIAL' &&
    !t.indexes.some((index) => index.kind === 'PRIMARY' && index.parts.some((part) => sameName(part.column, column.name)));
  if (nullable(table, a) !== nullable(otherTable, b)) return `列 ${a.name} の NOT NULL`;
  const auto = (column: DdlColumn) => column.autoIncrement || column.type.name === 'SERIAL' || column.serialDefaultValue;
  if (auto(a) !== auto(b)) return `列 ${a.name} の AUTO_INCREMENT`;
  const [charsetA, charsetB] = [columnCharset(a), columnCharset(b)];
  if (charsetA && charsetB && charsetA !== charsetB) return `列 ${a.name} の文字セット`;
  if (a.collate && b.collate && !sameName(a.collate, b.collate)) return `列 ${a.name} の照合順序`;
  if (a.generated?.stored !== b.generated?.stored) return `列 ${a.name} の生成列の指定`;
  if (a.generated && b.generated && normalizedExpr(a.generated.expr) !== normalizedExpr(b.generated.expr)) return `列 ${a.name} の生成列の式`;
  return undefined;
}

/** 長さか桁数を比べる型と、書かなかったときの長さか桁数 */
const SIZED_TYPE_DEFAULTS: Record<string, string> = {
  VARCHAR: '', CHAR: '1', VARBINARY: '', BINARY: '1', BIT: '1', DECIMAL: '10,0', DATETIME: '0', TIMESTAMP: '0', TIME: '0',
};

/** 式を比べるための文字列。空白・名前のバッククォート・大文字小文字・外側の括弧の違いを除く */
function normalizedExpr(expr: string): string {
  const tokens = lexTokens(expr);
  while (tokens.length > 2 && tokens[0]!.text === '(' && closingParen(tokens, 0) === tokens.length - 1) {
    tokens.pop();
    tokens.shift();
  }
  return tokens.map((token) => (token.kind === 'word' || token.kind === 'quoted' ? token.value.toLowerCase() : token.text)).join(' ');
}

/** 2 つの表の索引の、入れ替えられなくなる食い違い。並び順・DESC・INVISIBLE・COMMENT は違ってもよい */
function indexDifference(table: DdlCreateTable, other: DdlCreateTable): string | undefined {
  if (table.indexes.length !== other.indexes.length) return '索引の数';
  for (const index of table.indexes) {
    // 索引の名前は、大文字と小文字だけが違っても、違う定義と見なされる（MySQL 8.4 で確かめた）
    const same = other.indexes.find((i) => indexName(i) === indexName(index));
    if (!same) return `索引 ${indexName(index)}`;
    const columnSize = (part: DdlKeyPart) => {
      const column = part.column === undefined ? undefined : table.columns[columnIndex(table, part.column)];
      return column?.type.params[0];
    };
    const part = (p: DdlKeyPart) =>
      p.expr !== undefined
        ? `(${normalizedExpr(p.expr)})`
        : `${p.column!.toLowerCase()} ${p.length !== undefined && p.length !== columnSize(p) ? p.length : ''}`;
    if (index.kind !== same.kind || index.parts.map(part).join() !== same.parts.map(part).join()) return `索引 ${indexName(index)}`;
  }
  return undefined;
}

/** 値が (…) の組なら、組の中の値を返す。組でなければ undefined */
function tupleItems(value: readonly DdlToken[]): DdlToken[][] | undefined {
  const first = value[0];
  const last = value[value.length - 1];
  if (value.length < 2 || first?.kind !== 'punct' || first.text !== '(' || last?.kind !== 'punct' || last.text !== ')') return undefined;
  return splitByComma(value.slice(1, -1));
}

/** VALUES の値が MAXVALUE か */
function isMaxValue(value: readonly DdlToken[]): boolean {
  return value.length === 1 && value[0]!.kind === 'word' && value[0]!.upper === 'MAXVALUE';
}

/** 列の型をパーティションの式の中での値の種類にする。列が無ければ undefined */
function partitionColumnType(column: DdlColumn | undefined): PartitionColumnType | undefined {
  if (!column) return undefined;
  const { name, params } = column.type;
  if (INTEGER_TYPES[name] !== undefined || name === 'BIT' || name === 'YEAR') return 'int';
  if (['DECIMAL', 'DEC', 'NUMERIC', 'FIXED'].includes(name)) return 'decimal';
  if (['FLOAT', 'DOUBLE', 'DOUBLE PRECISION', 'REAL', 'FLOAT4', 'FLOAT8'].includes(name)) return 'real';
  if (SIZED_STRING_TYPES.has(name) || name === 'ENUM' || name === 'SET') return 'string';
  if (name === 'DATE') return 'date';
  // 秒の小数部のある型は、整数にならないことがある
  if (params.length > 0) return 'other';
  return name === 'DATETIME' ? 'datetime' : name === 'TIME' ? 'time' : name === 'TIMESTAMP' ? 'timestamp' : 'other';
}

/** VALUES に書いた値。読み方の分からない値なら undefined */
function partitionConstant(value: readonly DdlToken[]): PartitionValue | undefined {
  return readPartitionExpr(value, () => undefined).value;
}

/** 重なりを調べるための、値を表す文字列。整数・NULL・文字列でなければ undefined */
function constantKey(tokens: readonly DdlToken[]): string | undefined {
  const value = partitionConstant(tokens);
  if (value?.type === 'null') return 'NULL';
  if (value?.integer !== undefined) return String(value.integer);
  return value?.text === undefined ? undefined : `'${value.text}'`;
}

/** 上限の値 2 つを比べる。大小が分からなければ undefined */
function compareConstants(a: readonly DdlToken[], b: readonly DdlToken[], type: PartitionColumnType | undefined): number | undefined {
  if (isMaxValue(a) || isMaxValue(b)) return Number(isMaxValue(a)) - Number(isMaxValue(b));
  const [x, y] = [partitionConstant(a), partitionConstant(b)];
  // 符号付きの BIGINT に入らない数は、符号なしでない式では負の数として比べるので、大小を決めない（MySQL 8.4 で確かめた）
  if ([x, y].some((value) => value?.integer !== undefined && value.integer > 9223372036854775807n)) return undefined;
  if (x?.integer !== undefined && y?.integer !== undefined) return x.integer === y.integer ? 0 : x.integer < y.integer ? -1 : 1;
  if (x?.text === undefined || y?.text === undefined) return undefined;
  if (x.text === y.text) return 0;
  const order = (p: string, q: string) => (p === q ? 0 : p < q ? -1 : 1);
  if (type === 'date' || type === 'datetime') {
    const sameForm = [x.text, y.text].every((text) => /^\d{4}-\d{2}-\d{2}$/.test(text)) || [x.text, y.text].every((text) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text));
    return sameForm ? order(x.text, y.text) : undefined;
  }
  // 文字列の大小は照合順序で変わる。英数字だけで、大文字と小文字を区別してもしなくても同じときだけ比べる
  if (type !== 'string' || ![x.text, y.text].every((text) => /^[0-9A-Za-z]+$/.test(text))) return undefined;
  const binary = order(x.text, y.text);
  return binary === order(x.text.toLowerCase(), y.text.toLowerCase()) ? binary : undefined;
}

/** RANGE の上限の組を比べる。大小が分からなければ undefined */
function compareBounds(
  a: readonly DdlToken[][],
  b: readonly DdlToken[][],
  types: readonly (PartitionColumnType | undefined)[],
): number | undefined {
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    // どちらも MAXVALUE なら、後ろの値は比べずに同じとみなす（MySQL 8.4 で確かめた）
    if (isMaxValue(a[i]!) && isMaxValue(b[i]!)) return 0;
    const order = compareConstants(a[i]!, b[i]!, types[i]);
    if (order !== 0) return order;
  }
  return a.length - b.length;
}

/** VALUES に書いた値の、種類と数の誤り。どれも MySQL 8.4 で確かめた */
function partitionValueError(info: PartitionInfo): string | undefined {
  if (info.method !== 'RANGE' && info.method !== 'LIST') return undefined;
  const columnCount = info.columnsForm ? info.listedNames.length : 1;
  for (const partition of info.partitions) {
    const where = `パーティション ${partition.name} の値`;
    if (info.method === 'RANGE') {
      const { values } = partition;
      if (!info.columnsForm && values.length > 1) {
        return `RANGE で分けるときは VALUES LESS THAN に値を 1 つしか書けないので、MySQL はエラーにします（ERROR 1657）。`;
      }
      if (columnCount > 1 && values.length === 1 && isMaxValue(values[0]!)) {
        return `RANGE COLUMNS に列を ${columnCount} つ書いたので、MAXVALUE も列の数だけ書かなければならず、MySQL は構文の誤りにします（ERROR 1064）。`;
      }
      if (values.length !== columnCount) {
        return `パーティション ${partition.name} の VALUES LESS THAN の値の数が、RANGE COLUMNS に書いた列の数と違うので、MySQL はエラーにします（ERROR 1653）。`;
      }
    }
    for (const value of partition.values) {
      const tuple = info.method === 'LIST' ? tupleItems(value) : undefined;
      // 組の書き方の誤りは、値の重なりと一緒に調べる
      if (tuple && (columnCount === 1 || tuple.length !== columnCount)) continue;
      for (const [i, item] of (tuple ?? (info.method === 'RANGE' ? partition.values : [value])).entries()) {
        const problem = isMaxValue(item) ? undefined : partitionItemError(info, item, info.columnsForm ? info.listedNames[i] : undefined);
        if (problem) return `${where} ${item.map((token) => token.text).join(' ')} ${problem}`;
      }
      if (info.method === 'RANGE') break;
    }
  }
  return undefined;
}

/** VALUES に書いた値 1 つの誤り。column は値を比べる列（COLUMNS のときだけ）。エラーの文の後半を返す */
function partitionItemError(info: PartitionInfo, item: readonly DdlToken[], column: string | undefined): string | undefined {
  const { value, problem } = readPartitionExpr(item, () => undefined);
  if (problem?.code === '1054') return `に列は書けないので、MySQL はエラーにします（ERROR 1054）。`;
  if (problem) return `に、${problem.reason}ので、MySQL は${problem.code === '1064' ? '構文の誤り' : 'エラー'}にします（ERROR ${problem.code}）。`;
  const only = item.length === 1 ? item[0]! : undefined;
  const binaryLiteral = only?.kind === 'hex' || only?.kind === 'bit';
  if (value?.type === 'null') {
    return info.method === 'RANGE' ? 'は使えない（VALUES LESS THAN に NULL は書けない）ので、MySQL はエラーにします（ERROR 1566）。' : undefined;
  }
  // 符号なしの BIGINT にも入らない数は、整数でなくなる
  const huge = value?.integer !== undefined && (value.integer > 18446744073709551615n || value.integer < -9223372036854775808n);
  const integer = value?.type === 'int' && !huge;
  if (!value || (value.type === undefined && !binaryLiteral)) return undefined;
  if (column === undefined) {
    if (!integer) return `が整数でないので、MySQL はエラーにします（ERROR 1697）。`;
    const key = info.bareColumn === undefined ? undefined : info.columnOf?.(info.bareColumn);
    return key && isUnsigned(key) && value.integer !== undefined && value.integer < 0n
      ? `は負の数で、列 ${key.name} は UNSIGNED なので、MySQL はエラーにします（ERROR 1563）。`
      : undefined;
  }
  const target = info.columnOf?.(column);
  const type = partitionColumnType(target);
  if (!target || type === undefined) return undefined;
  const wrong = `は、列 ${target.name}（${target.type.text}）の値にならないので、MySQL はエラーにします（ERROR 1654）。`;
  if (type === 'int') return !integer || (isUnsigned(target) && value.integer !== undefined && value.integer < 0n) ? wrong : undefined;
  if (type === 'string') {
    if (binaryLiteral) return undefined;
    const size = Number(target.type.params[0] ?? 1);
    return value.type !== 'string' || (value.text !== undefined && /^[\x20-\x7e]*$/.test(value.text) && value.text.length > size) ? wrong : undefined;
  }
  // 日付と時刻は、数字の無い文字列だけを誤りとする（読める書き方が多い）
  return value.type !== 'string' || !/\d/.test(value.text ?? '0') ? wrong : undefined;
}

/** パーティションに分ける表のパーティションの数の上限（26.6 Restrictions and Limitations on Partitioning） */
const MAX_PARTITIONS = 8192n;

/**
 * パーティションの分け方に使う列の型の誤り。BLOB・TEXT・JSON は ERROR 1502、COLUMNS は整数・DATE・DATETIME・TIME・
 * 長さの決まった文字列の型、HASH・RANGE・LIST の式に書いた列は整数・BIT・YEAR でなければ ERROR 1659
 * （26.2.3.1 RANGE COLUMNS partitioning ほか。TIME も COLUMNS に使えることと、ほかの型がエラーになることは、MySQL 8.4.13 で確かめた）
 */
function partitionColumnTypeError(table: DdlCreateTable, key: PartitionKey): string | undefined {
  const checked = key.expr === undefined ? key.listedNames : key.bareColumn !== undefined ? [key.bareColumn] : [];
  for (const name of checked) {
    const column = table.columns[columnIndex(table, name)];
    if (!column) continue;
    const typeName = column.type.name;
    if (BLOB_TEXT_TYPES.has(typeName) || typeName === 'JSON') {
      return `列 ${column.name} は ${typeName} なので、パーティションの分け方に使えず、MySQL はエラーにします（ERROR 1502）。`;
    }
    if (key.method === 'KEY') continue;
    const allowed = key.columnsForm
      ? INTEGER_TYPES[typeName] !== undefined || SIZED_STRING_TYPES.has(typeName) || ['DATE', 'DATETIME', 'TIME'].includes(typeName)
      : INTEGER_TYPES[typeName] !== undefined || typeName === 'BIT' || typeName === 'YEAR';
    if (!allowed) {
      const way = key.columnsForm ? `${key.method} COLUMNS` : key.method;
      return `列 ${column.name} は ${typeName} なので、${way} の分け方に使えず、MySQL はエラーにします（ERROR 1659）。`;
    }
  }
  return undefined;
}

/**
 * 一時表とパーティションの誤り（26.6 Restrictions and Limitations on Partitioning、15.1.20.2 CREATE TEMPORARY TABLE）。
 * どれも MySQL 8.4.13 で確かめた
 */
function partitionError(table: DdlCreateTable): string | undefined {
  if (table.temporary) {
    if (table.foreignKeys.length > 0) return '一時表には外部キーを作れないので、MySQL はエラーにします（ERROR 1215）。';
    if (table.indexes.some((index) => index.kind === 'FULLTEXT')) return '一時表には全文索引を作れないので、MySQL はエラーにします（ERROR 1796）。';
    if (table.partition) return '一時表はパーティションに分けられないので、MySQL はエラーにします（ERROR 1562）。';
  }
  if (!table.partition) return undefined;
  if (table.foreignKeys.length > 0) return 'パーティションに分ける表には外部キーを作れないので、MySQL はエラーにします（ERROR 1506）。';
  if (table.indexes.some((index) => index.kind === 'FULLTEXT')) {
    return 'パーティションに分ける表には全文索引を作れないので、MySQL はエラーにします（ERROR 1214）。';
  }
  const spatial = table.columns.find((column) => SPATIAL_TYPES.has(column.type.name));
  if (spatial) return `パーティションに分ける表には空間データの列（${spatial.name}）を作れないので、MySQL はエラーにします（ERROR 1178）。`;
  const names = table.columns.map((column) => column.name);
  const info = tablePartition(table);
  if (!info) return undefined;
  const keys = [info, ...(info.sub ? [info.sub] : [])];
  for (const key of keys) {
    const unknown = key.listedNames.find((name) => !names.some((column) => sameName(column, name)));
    if (unknown) return `パーティションの分け方に書いた列 ${unknown} が表に無いので、MySQL はエラーにします（ERROR 1488）。`;
    // SUBPARTITION BY KEY には同じ列を 2 回書いてもエラーにならない（MySQL 8.4 で確かめた）
    const listedTwice = key === info ? repeatedName(key.listedNames) : undefined;
    if (listedTwice) return `パーティションの分け方に列 ${listedTwice} を 2 回書いたので、MySQL はエラーにします（ERROR 1652）。`;
    const unknownInExpr = key.expr === undefined ? undefined : unknownColumnInExpr(key.expr, names);
    if (unknownInExpr) return `パーティションの分け方の式の列 ${unknownInExpr} が表に無いので、MySQL はエラーにします（ERROR 1054）。`;
    const typeProblem = partitionColumnTypeError(table, key);
    if (typeProblem) return typeProblem;
    const exprProblem =
      key.expr === undefined || (key.bareColumn !== undefined && info.columnOf!(key.bareColumn))
        ? undefined
        : partitionFunctionError(lexTokens(key.expr), (name) => partitionColumnType(info.columnOf!(name)));
    if (exprProblem) return `パーティションの分け方の式 ${key.expr} に${exprProblem.startsWith('値') || exprProblem.startsWith('列を使って') ? 'は、' : '、'}${exprProblem}`;
  }
  const primary = table.indexes.find((index) => index.kind === 'PRIMARY');
  let columns = info.columns;
  if (info.method === 'KEY' && info.noColumns) {
    // KEY () は主キーの列を使う。主キーが無ければ、列がすべて NOT NULL の一意索引を使う
    const notNullUnique = table.indexes.find(
      (index) =>
        index.kind === 'UNIQUE' &&
        index.parts.every((part) => part.column !== undefined && table.columns[columnIndex(table, part.column)]?.nullable === false),
    );
    const key = primary ?? notNullUnique;
    if (!key) return 'PARTITION BY KEY () には主キーか、列がすべて NOT NULL の一意索引が要るので、MySQL はエラーにします（ERROR 1488）。';
    columns = key.parts.flatMap((part) => (part.column === undefined ? [] : [part.column]));
  }
  for (const index of table.indexes) {
    if (index.kind !== 'PRIMARY' && index.kind !== 'UNIQUE') continue;
    const missing = columns.find((column) => !index.parts.some((part) => part.length === undefined && sameName(part.column, column)));
    if (missing) {
      const label = index.kind === 'PRIMARY' ? '主キー' : `一意索引 ${indexName(index)} `;
      return `${label}に、パーティションの分け方に使う列 ${missing} が入っていないので、MySQL はエラーにします（ERROR 1503）。`;
    }
  }
  return partitionCountError(info) ?? partitionDefinitionError(info);
}

function tooManyPartitions(): string {
  return `パーティションの数（サブパーティションを含む）が ${MAX_PARTITIONS} を超えるので、MySQL はエラーにします（ERROR 1499）。`;
}

/** 一緒に書いたパーティションの、サブパーティションの数がそろっていない誤り。count は SUBPARTITIONS に書いた数 */
function unevenSubpartitionsError(partitions: readonly PartitionDefinition[], count?: bigint): string | undefined {
  const first = partitions[0]?.subpartitions.length ?? 0;
  const wrong = partitions.find(({ subpartitions: { length } }) => length !== first || (length > 0 && count !== undefined && BigInt(length) !== count));
  return (
    wrong &&
    `パーティション ${wrong.name} に書いたサブパーティションの数が、ほかのパーティションか SUBPARTITIONS の数と違うので、MySQL は構文の誤りにします（ERROR 1064）。`
  );
}

/** 書いたサブパーティションの数が、表のサブパーティションの数と違う誤り */
function subpartitionCountError(info: PartitionInfo, added: readonly PartitionDefinition[], code: string): string | undefined {
  if (!info.sub) return undefined;
  const wrong = added.find((p) => p.subpartitions.length > 0 && BigInt(p.subpartitions.length) !== subpartitionCount(info));
  return (
    wrong &&
    `パーティション ${wrong.name} のサブパーティションの数が、ほかのパーティションと違うので、MySQL はエラーにします（ERROR ${code}）。サブパーティションの数はどのパーティションでも同じにします。`
  );
}

/** パーティションの数と SUBPARTITION BY の誤り。どれも MySQL 8.4 で確かめた */
function partitionCountError(info: PartitionInfo): string | undefined {
  if (info.count === 0n || info.subcount === 0n) return 'パーティションの数に 0 は書けないので、MySQL はエラーにします（ERROR 1504）。';
  if ((info.count ?? BigInt(info.partitions.length || 1)) * subpartitionCount(info) > MAX_PARTITIONS) return tooManyPartitions();
  if (info.count !== undefined && info.partitions.length > 0 && info.count !== BigInt(info.partitions.length)) {
    return `PARTITIONS ${info.count} と書いたのに、パーティションの定義が ${info.partitions.length} 個なので、MySQL は構文の誤りにします（ERROR 1064）。`;
  }
  if (info.sub ? info.method === 'HASH' || info.method === 'KEY' : info.partitions.some((p) => p.subpartitions.length > 0)) {
    return 'サブパーティションに分けられるのは、RANGE か LIST で分け、SUBPARTITION BY を書いた表だけなので、MySQL はエラーにします（ERROR 1500）。';
  }
  const uneven = info.sub && unevenSubpartitionsError(info.partitions, info.subcount);
  if (uneven) return uneven;
  if ((info.method === 'RANGE' || info.method === 'LIST') && info.partitions.length === 0) {
    return `${info.method} で分けるときは、パーティションをすべて定義しなければならないので、MySQL はエラーにします（ERROR 1492）。`;
  }
  return undefined;
}

/**
 * パーティションの定義に書いた ENGINE の誤り。表を分けるときにだけ調べる（あとから足す定義には、書いても書かなくてもよい）。
 * どれも MySQL 8.4 で確かめた
 */
function partitionEngineError(table: DdlCreateTable, clause: PartitionClause): string | undefined {
  const tableEngine = table.options.find((option) => option.name === 'ENGINE')?.value.toUpperCase();
  const engines = clause.partitions.flatMap((partition) => {
    const own = partition.options.get('ENGINE')?.toUpperCase();
    return partition.subpartitions.length > 0
      ? partition.subpartitions.map((sub) => sub.options.get('ENGINE')?.toUpperCase() ?? own)
      : [own];
  });
  if (engines.every((engine) => engine === undefined)) return undefined;
  const all = new Set(engines.map((engine) => engine ?? tableEngine));
  if (tableEngine !== undefined) all.add(tableEngine);
  if (all.size > 1) return 'ENGINE を書いたパーティションと、書いていないか別のエンジンのパーティションがあるので、MySQL はエラーにします（ERROR 1497）。';
  const [engine] = all;
  return STORAGE_ENGINES.has(engine!) && !DISABLED_ENGINES.has(engine!) && engine !== 'INNODB' && engine !== 'INNOBASE'
    ? `ストレージエンジン ${engine} の表はパーティションに分けられないので、MySQL はエラーにします（ERROR 1178）。パーティションに分けられるのは InnoDB の表だけです。`
    : undefined;
}

/** VALUES の種類が表の分け方に合わない誤り。missingCode は VALUES を書かなかったときのエラーの番号 */
function partitionValuesClauseError(info: PartitionInfo, partitions: readonly PartitionDefinition[], missingCode: '1064' | '1479'): string | undefined {
  for (const partition of partitions) {
    if (partition.clause === 'IN' && info.method !== 'LIST') {
      return `VALUES IN は LIST で分けるときしか書けないので、MySQL はエラーにします（ERROR 1480）。`;
    }
    if (partition.clause === 'LESS' && info.method !== 'RANGE') {
      return `VALUES LESS THAN は RANGE で分けるときしか書けないので、MySQL はエラーにします（ERROR 1480）。`;
    }
    if (partition.clause === undefined && (info.method === 'RANGE' || info.method === 'LIST')) {
      const values = info.method === 'RANGE' ? 'VALUES LESS THAN' : 'VALUES IN';
      const asWhat = missingCode === '1064' ? '構文の誤り' : 'エラー';
      return `${info.method} で分けるときは、パーティション ${partition.name} にも ${values} を書かなければならないので、MySQL は${asWhat}にします（ERROR ${missingCode}）。`;
    }
  }
  return undefined;
}

/** VALUES LESS THAN MAXVALUE の後ろに、ほかのパーティションがある誤り */
function maxValueOrderError(info: PartitionInfo, partitions: readonly PartitionDefinition[]): string | undefined {
  if (info.method !== 'RANGE' || info.columnsForm) return undefined;
  return partitions.slice(0, -1).some((partition) => partition.values.length === 1 && isMaxValue(partition.values[0]!))
    ? 'VALUES LESS THAN MAXVALUE は最後のパーティションにしか書けないので、MySQL はエラーにします（ERROR 1481）。'
    : undefined;
}

/** パーティションの名前と値の誤り。どれも MySQL 8.4 で確かめた */
function partitionDefinitionError(info: PartitionInfo): string | undefined {
  const partitionNames = info.partitions.map((p) => p.name);
  const twice = repeatedName(partitionNames);
  if (twice) return `パーティション ${twice} が 2 つあるので、MySQL はエラーにします（ERROR 1517）。`;
  const subTwice = repeatedName([...partitionNames, ...subpartitionNames(info)]);
  if (subTwice) return `サブパーティションの名前 ${subTwice} が、ほかのパーティションかサブパーティションと重なるので、MySQL はエラーにします（ERROR 1517）。`;
  const clauseProblem = partitionValuesClauseError(info, info.partitions, '1064');
  if (clauseProblem) return clauseProblem;
  const valueProblem = partitionValueError(info);
  if (valueProblem) return valueProblem;
  const columnCount = info.listedNames.length;
  if (info.method === 'RANGE') {
    const bounds = info.partitions.map((p) => p.values);
    const maxValueProblem = maxValueOrderError(info, info.partitions);
    if (maxValueProblem) return maxValueProblem;
    const types = info.columnsForm ? info.listedNames.map((name) => partitionColumnType(info.columnOf?.(name))) : [];
    for (let at = 1; at < bounds.length; at += 1) {
      const order = compareBounds(bounds[at - 1]!, bounds[at]!, types);
      if (order !== undefined && order >= 0) {
        return `パーティション ${partitionNames[at]} の VALUES LESS THAN が前のパーティションより大きくないので、MySQL はエラーにします（ERROR 1493）。`;
      }
    }
  }
  if (info.method === 'LIST') {
    const seen = new Set<string>();
    for (const partition of info.partitions) {
      for (const value of partition.values) {
        const tuple = tupleItems(value);
        if (info.columnsForm && columnCount > 1) {
          if (!tuple) return `LIST COLUMNS に列を ${columnCount} つ書いたので、値は (…) の組で書かなければならず、MySQL は構文の誤りにします（ERROR 1064）。`;
          if (tuple.length !== columnCount) {
            return `パーティション ${partition.name} の値の組の数が、LIST COLUMNS に書いた列の数と違うので、MySQL はエラーにします（ERROR 1653）。`;
          }
        } else if (tuple) {
          const way = info.columnsForm ? 'LIST COLUMNS に列を 1 つしか書かないとき' : 'LIST で分けるとき';
          return `${way}は値を (…) の組で書けないので、MySQL は構文の誤りにします（ERROR 1064）。`;
        }
        if (isMaxValue(value)) {
          return 'VALUES IN には MAXVALUE を書けないので、MySQL は構文の誤りにします（ERROR 1064）。';
        }
        const keys = (tuple && info.columnsForm && columnCount > 1 ? tuple : [value]).map((item) => constantKey(item));
        if (keys.some((key) => key === undefined)) continue;
        const key = keys.join(',');
        if (seen.has(key)) {
          const shown = keys.length > 1 ? `(${keys.join(', ')})` : key;
          return `LIST の値 ${shown} を 2 回書いたので、MySQL はエラーにします（ERROR 1495）。`;
        }
        seen.add(key);
      }
    }
  }
  return undefined;
}

/** MySQL 8.4 の文字セット（information_schema.CHARACTER_SETS。utf8 は utf8mb3 の別名） */
const CHARSETS = new Set([
  'armscii8', 'ascii', 'big5', 'binary', 'cp1250', 'cp1251', 'cp1256', 'cp1257', 'cp850', 'cp852', 'cp866', 'cp932', 'dec8', 'eucjpms',
  'euckr', 'gb18030', 'gb2312', 'gbk', 'geostd8', 'greek', 'hebrew', 'hp8', 'keybcs2', 'koi8r', 'koi8u', 'latin1', 'latin2', 'latin5',
  'latin7', 'macce', 'macroman', 'sjis', 'swe7', 'tis620', 'ucs2', 'ujis', 'utf16', 'utf16le', 'utf32', 'utf8mb3', 'utf8mb4',
]);

/** 照合順序の文字セット（名前の最初の _ の前。binary はそれ自身） */
function collationCharset(collation: string): string {
  return charsetName(collation.split('_')[0]!);
}

/**
 * 文字セットと照合順序の名前の誤り。無い文字セット（ERROR 1115）、文字セットの分からない照合順序（ERROR 1273）、
 * 文字セットに合わない照合順序（ERROR 1253）。どれも MySQL 8.4.13 で確かめた。照合順序は文字セットの部分だけを見るので、
 * utf8mb4_nosuch のような名前は見逃す
 */
function charsetPairError(charset: string | undefined, collation: string | undefined, where: string): string | undefined {
  const known = (name: string) => CHARSETS.has(charsetName(name));
  if (charset !== undefined && charset.toUpperCase() !== 'DEFAULT' && !known(charset)) {
    return `${where}の文字セット ${charset} は MySQL に無いので、MySQL はエラーにします（ERROR 1115）。`;
  }
  if (collation === undefined || collation.toUpperCase() === 'DEFAULT') return undefined;
  if (!known(collationCharset(collation))) return `${where}の照合順序 ${collation} は MySQL に無いので、MySQL はエラーにします（ERROR 1273）。`;
  if (charset !== undefined && charset.toUpperCase() !== 'DEFAULT' && charsetName(charset) !== collationCharset(collation)) {
    return `${where}の照合順序 ${collation} は文字セット ${charset} のものではないので、MySQL はエラーにします（ERROR 1253）。`;
  }
  return undefined;
}

/**
 * MySQL のストレージエンジンの名前（16 Alternative Storage Engines。別名と、サーバーの設定で使えるものを含む）。
 * これに無い名前は既定の sql_mode（NO_ENGINE_SUBSTITUTION）ではエラー、そうでなければ既定のエンジンで作る（MySQL 8.4.13 で確かめた）
 */
const STORAGE_ENGINES = new Set([
  'INNODB', 'INNOBASE', 'MYISAM', 'MEMORY', 'HEAP', 'CSV', 'ARCHIVE', 'BLACKHOLE', 'MRG_MYISAM', 'MERGE', 'MRG_MERGE',
  'FEDERATED', 'NDB', 'NDBCLUSTER', 'NDBINFO', 'PERFORMANCE_SCHEMA', 'EXAMPLE', 'TEMPTABLE', 'RAPID', 'MYSQL_RAPID',
]);

/**
 * MySQL の既定の設定では表を作れないストレージエンジン。MySQL 8.4.13 の SHOW ENGINES で使えず、
 * 既定の sql_mode ではエラー（ERROR 1286）、そうでなければ既定のエンジンで作った
 */
const DISABLED_ENGINES = new Set(['FEDERATED', 'NDB', 'NDBCLUSTER', 'NDBINFO', 'EXAMPLE', 'TEMPTABLE', 'RAPID', 'MYSQL_RAPID']);

function engineWarnings(table: DdlCreateTable): string[] {
  const engine = table.options.find((o) => o.name === 'ENGINE')?.value;
  if (engine === undefined) return [];
  if (DISABLED_ENGINES.has(engine.toUpperCase())) {
    return [
      `ストレージエンジン ${engine} は、MySQL の既定の設定では使えないので、既定の sql_mode では MySQL がエラーにします（ERROR 1286）。sql_mode に NO_ENGINE_SUBSTITUTION が無ければ、既定のエンジンで作ります。`,
    ];
  }
  if (STORAGE_ENGINES.has(engine.toUpperCase())) return [];
  return [
    `ストレージエンジン ${engine} は MySQL に無いので、既定の sql_mode では MySQL がエラーにします（ERROR 1286）。sql_mode に NO_ENGINE_SUBSTITUTION が無ければ、既定のエンジンで作ります。`,
  ];
}

/**
 * 表のオプション（ENCRYPTION・COMPRESSION・KEY_BLOCK_SIZE・ROW_FORMAT・TABLESPACE）の誤り。どれも MySQL 8.4.13 で確かめた。
 * innodb_strict_mode を OFF にすると注意だけで作るものは fails を false にする。CREATE TABLE と ALTER TABLE でエラーの番号が違うものがある
 */
function tableOptionProblems(table: DdlCreateTable, alter: boolean): { message: string; fails: boolean }[] {
  const option = (name: string) => table.options.find((o) => o.name === name)?.value;
  const engine = otherEngine(table);
  const temporary = table.temporary;
  const encryption = option('ENCRYPTION');
  const compression = option('COMPRESSION');
  const keyBlockSize = option('KEY_BLOCK_SIZE');
  const compressedKeys = keyBlockSize !== undefined && Number(keyBlockSize) !== 0;
  const rowFormat = option('ROW_FORMAT')?.toUpperCase();
  const tablespace = option('TABLESPACE')?.toLowerCase();
  const problems: { message: string; fails: boolean }[] = [];
  const strictOnly = (text: string, code: string) =>
    problems.push({
      message: `${text}既定の設定（innodb_strict_mode が ON）では MySQL がエラーにします（ERROR ${code}）。innodb_strict_mode が OFF なら、注意を出して作ります。`,
      fails: false,
    });
  const optionCode = alter ? '1478' : '1031';
  if (encryption !== undefined) {
    if (temporary) {
      problems.push({ message: '一時表には ENCRYPTION を書けないので、MySQL はエラーにします（ERROR 3833）。', fails: true });
    } else if (engine) {
      // ENCRYPTION='N' なら作れる（MySQL 8.4.13 で確かめた）
      if (encryption.toUpperCase() !== 'N') {
        problems.push({ message: `ストレージエンジン ${engine} の表は暗号化できないので、ENCRYPTION='${encryption}' は MySQL がエラーにします（ERROR 1178）。`, fails: true });
      }
    } else if (!['Y', 'N'].includes(encryption.toUpperCase())) {
      problems.push({ message: `ENCRYPTION に書けるのは 'Y' か 'N' なので、'${encryption}' は MySQL がエラーにします（ERROR 3184）。`, fails: true });
    }
  }
  if (engine) return problems;
  if (tablespace === 'innodb_system' && temporary) {
    problems.push({ message: '一時表は表領域 innodb_system に置けないので、MySQL はエラーにします（ERROR 1478）。', fails: true });
  } else if (tablespace === 'innodb_temporary' && !temporary) {
    problems.push({ message: '表領域 innodb_temporary に置けるのは一時表だけなので、MySQL はエラーにします（ERROR 1478）。', fails: true });
  } else if (tablespace === 'innodb_system') {
    if (encryption?.toUpperCase() === 'Y') {
      problems.push({ message: "表領域 innodb_system は暗号化しないので、ENCRYPTION='Y' の表を置けず、MySQL はエラーにします（ERROR 3825）。", fails: true });
    } else if (rowFormat === 'COMPRESSED' || compressedKeys) {
      problems.push({ message: '表領域 innodb_system には圧縮した表（ROW_FORMAT=COMPRESSED・KEY_BLOCK_SIZE）を置けないので、MySQL はエラーにします（ERROR 1478）。', fails: true });
    } else if (compression !== undefined && compression.toUpperCase() !== 'NONE') {
      problems.push({ message: `表領域 innodb_system の表には COMPRESSION='${compression}' を書けないので、MySQL はエラーにします（ERROR 1031）。`, fails: true });
    }
  }
  if (compression !== undefined && !['ZLIB', 'LZ4', 'NONE'].includes(compression.toUpperCase())) {
    const text = `COMPRESSION に書けるのは 'zlib'・'lz4'・'none' なので、'${compression}' は`;
    // CREATE TABLE は innodb_strict_mode を OFF にしてもエラー、ALTER TABLE は OFF なら注意だけで変えた
    if (alter) strictOnly(`${text}、`, '1478');
    else problems.push({ message: `${text} MySQL がエラーにします（ERROR 1031）。`, fails: true });
  }
  if (temporary && (rowFormat === 'COMPRESSED' || compressedKeys)) {
    strictOnly('一時表は圧縮（ROW_FORMAT=COMPRESSED・KEY_BLOCK_SIZE）できないので、', '3500');
  } else if (keyBlockSize !== undefined && ![0, 1, 2, 4, 8, 16].includes(Number(keyBlockSize))) {
    strictOnly(`InnoDB の KEY_BLOCK_SIZE に書けるのは 1・2・4・8・16 なので、${keyBlockSize} は`, optionCode);
  } else if (compressedKeys && rowFormat !== undefined && rowFormat !== 'COMPRESSED' && rowFormat !== 'DEFAULT') {
    strictOnly(`KEY_BLOCK_SIZE は ROW_FORMAT=COMPRESSED の表にだけ書けるので、ROW_FORMAT=${rowFormat} では、`, optionCode);
  } else if (rowFormat === 'FIXED') {
    strictOnly('InnoDB の表には ROW_FORMAT=FIXED を使えないので、', optionCode);
  }
  return problems;
}

/**
 * InnoDB 以外のストレージエンジンでは作れない列と索引（16 Alternative Storage Engines）。
 * どれも sql_mode を空にしても MySQL 8.4.13 がエラーにした。調べる順番も MySQL 8.4.13 に合わせた
 */
function engineError(table: DdlCreateTable): string | undefined {
  const engine = otherEngine(table);
  if (engine === undefined) return undefined;
  const upper = engine.toUpperCase();
  if (upper === 'PERFORMANCE_SCHEMA') {
    return 'ストレージエンジン PERFORMANCE_SCHEMA は MySQL が自分で使うもので、表を作れないので、MySQL はエラーにします（ERROR 1683）。';
  }
  const where = `ストレージエンジン ${engine} の表`;
  const merge = upper === 'MERGE' || upper === 'MRG_MYISAM' || upper === 'MRG_MERGE';
  if (table.partition && !table.temporary) {
    return upper === 'CSV' || merge
      ? `${where}はパーティションに分けられないので、MySQL はエラーにします（ERROR 1572）。`
      : `${where}はパーティションに分けられないので、MySQL はエラーにします（ERROR 1178）。パーティションに分けられるのは InnoDB の表だけです。`;
  }
  const spatial = table.columns.find((column) => SPATIAL_TYPES.has(column.type.name));
  const spatialError = () =>
    spatial && `${where}には位置の情報の型（GEOMETRY・POINT など）の列を作れないので、列 ${spatial.name} があると、MySQL はエラーにします（ERROR 1178）。`;
  const generated = table.columns.find((column) => column.generated);
  const generatedError = () => generated && `${where}には生成列を作れないので、列 ${generated.name} があると、MySQL はエラーにします（ERROR 3106）。`;
  // 関数のキー部分（(式)）は、MySQL が隠れた VIRTUAL の生成列にして索引を作る
  const virtualIndexed = (index: DdlIndex) =>
    index.parts.some((part) => part.expr !== undefined || table.columns[columnIndex(table, part.column ?? '')]?.generated?.stored === false);
  /** 索引を前から見て、最初に作れないもの */
  const indexError = (kinds: { fulltext?: boolean; spatial?: boolean; virtual?: boolean }) => {
    for (const index of table.indexes) {
      if (kinds.fulltext && index.kind === 'FULLTEXT') return `${where}には全文索引を作れないので、MySQL はエラーにします（ERROR 1214）。`;
      if (kinds.spatial && index.kind === 'SPATIAL') return `${where}には空間索引を作れないので、MySQL はエラーにします（ERROR 1464）。`;
      if (kinds.virtual && index.kind !== 'FULLTEXT' && index.kind !== 'SPATIAL' && virtualIndexed(index)) {
        const label = index.kind === 'PRIMARY' ? '主キー' : `索引 ${indexName(index)} `;
        return `${where}では、VIRTUAL の生成列と関数のキー部分（(式)）を索引に入れられないので、${label}を作れず、MySQL はエラーにします（ERROR 1478）。`;
      }
    }
    return undefined;
  };
  const autoIncrement = (column: DdlColumn) => column.autoIncrement || column.type.name === 'SERIAL' || column.serialDefaultValue;
  const primary = table.indexes.find((index) => index.kind === 'PRIMARY');
  // 降順の索引を作れるのは InnoDB だけ（MySQL 8.4.13 で、MyISAM・MEMORY・BLACKHOLE・ARCHIVE がエラーにした）
  const descending = table.indexes.find((index) => index.parts.some((part) => part.order === 'DESC'));
  const descendingError = () => {
    if (!descending) return undefined;
    const label = descending.kind === 'PRIMARY' ? '主キー' : `索引 ${indexName(descending)} `;
    return `${where}には降順（DESC）の索引を作れないので、${label}があると、MySQL はエラーにします（ERROR 1178）。`;
  };
  const notNull = (column: DdlColumn) =>
    column.nullable === false || autoIncrement(column) || primary?.parts.some((part) => part.column !== undefined && sameName(part.column, column.name));
  switch (upper) {
    case 'MEMORY':
    case 'HEAP': {
      const lob = table.columns.find((column) => BLOB_TEXT_TYPES.has(column.type.name) || column.type.name === 'JSON');
      return (
        spatialError() ??
        (lob && `${where}には TEXT・BLOB・JSON の列を作れないので、列 ${lob.name} があると、MySQL はエラーにします（ERROR 1163）。`) ??
        indexError({ fulltext: true, virtual: true }) ??
        descendingError() ??
        generatedError()
      );
    }
    case 'CSV': {
      const auto = table.columns.find(autoIncrement);
      const nullable = table.columns.find((column) => !notNull(column));
      return (
        spatialError() ??
        (auto && `${where}には AUTO_INCREMENT の列を作れないので、列 ${auto.name} があると、MySQL はエラーにします（ERROR 1164）。`) ??
        (table.indexes.length > 0 ? `${where}には索引を作れないので、MySQL はエラーにします（ERROR 1069）。主キーと UNIQUE も索引です。` : undefined) ??
        generatedError() ??
        (nullable && `${where}には NULL を許す列を作れないので、列 ${nullable.name} に NOT NULL を書かないと、MySQL はエラーにします（ERROR 1178）。`)
      );
    }
    case 'ARCHIVE': {
      if (table.indexes.length > 1) return `${where}に作れる索引は 1 つだけなので、MySQL はエラーにします（ERROR 1069）。主キーと UNIQUE も索引です。`;
      const kindError = indexError({ fulltext: true, spatial: true, virtual: true });
      if (kindError) return kindError;
      const index = table.indexes[0];
      const nullable = index?.parts.flatMap((part) => {
        const column = part.column === undefined ? undefined : table.columns[columnIndex(table, part.column)];
        return column && !notNull(column) ? [column] : [];
      })[0];
      if (index && nullable) {
        return `${where}の索引には NULL を許す列を入れられないので、列 ${nullable.name} に NOT NULL を書かないと、MySQL はエラーにします（ERROR 1121）。`;
      }
      const generatedProblem = descendingError() ?? generatedError();
      if (generatedProblem) return generatedProblem;
      const onlyAutoIncrement =
        index?.parts.length === 1 && index.parts[0]!.column !== undefined && table.columns.some((column) => autoIncrement(column) && sameName(column.name, index.parts[0]!.column!));
      // AUTO_INCREMENT の列が索引の先頭に無いときは、ERROR 1075 が先になる
      if (index && !onlyAutoIncrement && !autoIncrementError(table)) {
        const label = index.kind === 'PRIMARY' ? '主キー' : `索引 ${indexName(index)} `;
        return `${where}に作れる索引は、AUTO_INCREMENT の列 1 つだけの索引なので、${label}を作れず、MySQL はエラーにします（ERROR 1030）。`;
      }
      return undefined;
    }
    case 'BLACKHOLE':
      return indexError({ spatial: true, virtual: true }) ?? descendingError() ?? generatedError();
    case 'MYISAM':
      return indexError({ virtual: true }) ?? descendingError();
    default:
      return merge ? generatedError() : undefined;
  }
}

/**
 * InnoDB 以外と分かるストレージエンジンの表なら、そのエンジンの名前。ENGINE を書かなかった表と、MySQL に無いエンジン
 * （既定のエンジンに置き換わることがある）は undefined
 */
function otherEngine(table: DdlCreateTable): string | undefined {
  const engine = table.options.find((o) => o.name === 'ENGINE')?.value;
  if (engine === undefined) return undefined;
  const upper = engine.toUpperCase();
  return STORAGE_ENGINES.has(upper) && !DISABLED_ENGINES.has(upper) && upper !== 'INNODB' && upper !== 'INNOBASE' ? engine : undefined;
}

/**
 * InnoDB 以外のエンジンの表は外部キーを読むだけで作らない（エラーにもしない。外部キーの列の索引は作る）。
 * その外部キーを表から除き、注意の文を返す（15.1.20.5 FOREIGN KEY Constraints。MySQL 8.4.13 の SHOW CREATE TABLE で確かめた）
 */
function dropIgnoredForeignKeys(state: DdlTableState): string[] {
  const engine = otherEngine(state.table);
  const ignored = state.table.foreignKeys;
  if (engine === undefined || ignored.length === 0) return [];
  state.table.foreignKeys = [];
  state.table.indexes = state.table.indexes.map((index) => {
    if (index.fromForeignKey === undefined) return index;
    const copy = { ...index };
    delete copy.fromForeignKey;
    return copy;
  });
  const names = ignored.map((foreignKey) => foreignKey.constraintName).join('、');
  return [`ストレージエンジン ${engine} の表には外部キーを作れないので、MySQL は外部キー ${names} を作りません（エラーにはしません）。外部キーの列の索引は作ります。`];
}

/** 表と列の文字セットと照合順序の名前の誤り */
function charsetError(table: DdlCreateTable): string | undefined {
  const tableError = optionsCharsetError(table.options, `表 ${tableName(table.table)} `);
  if (tableError) return tableError;
  for (const column of table.columns) {
    // NCHAR などの文字セットは utf8mb3 と決まっている
    const national = /^(?:NATIONAL|NCHAR|NVARCHAR)/.test(column.type.name) ? 'utf8mb3' : undefined;
    const error = charsetPairError(column.type.charset ?? national, column.collate, `列 ${column.name} `);
    if (error) return error;
  }
  return undefined;
}

/**
 * 1 つの文に書いた表の文字セットと照合順序の誤り。文字セットは書いた順に、CHARACTER SET と COLLATE の文字セットで決まる。
 * 違う文字セットの CHARACTER SET を 2 つ書くとエラー（ERROR 1302）、決まったあとに違う文字セットの COLLATE を書くとエラー
 * （ERROR 1253）になる（MySQL 8.4.13 で確かめた）
 */
function optionsCharsetError(options: readonly { name: string; value: string }[], where: string): string | undefined {
  let decided: string | undefined;
  for (const o of options) {
    if ((o.name !== 'CHARACTER SET' && o.name !== 'COLLATE') || o.value.toUpperCase() === 'DEFAULT') continue;
    const isCharset = o.name === 'CHARACTER SET';
    const unknown = charsetPairError(isCharset ? o.value : undefined, isCharset ? undefined : o.value, where);
    if (unknown) return unknown;
    const charset = isCharset ? charsetName(o.value) : collationCharset(o.value);
    if (decided !== undefined && charset !== decided) {
      return isCharset
        ? `${where}に、文字セット ${decided} と ${charset} の両方を書いたので、MySQL はエラーにします（ERROR 1302）。`
        : `${where}の照合順序 ${o.value} は文字セット ${decided} のものではないので、MySQL はエラーにします（ERROR 1253）。`;
    }
    decided ??= charset;
  }
  return undefined;
}

/** CREATE DATABASE の文字セットと照合順序の誤りと、ENCRYPTION の値の誤り（ERROR 1525。MySQL 8.4.13 で確かめた） */
function databaseCharsetError(options: readonly { name: string; value: string }[], name: string): string | undefined {
  const encryption = options.find((o) => o.name === 'ENCRYPTION' && !/^[yn]$/i.test(o.value));
  if (encryption) return `データベースの ENCRYPTION に書けるのは 'Y' と 'N' だけなので、'${encryption.value}' で MySQL はエラーにします（ERROR 1525）。`;
  return optionsCharsetError(options, `データベース ${name} `);
}

/**
 * MySQL が使うデータベースの誤り。information_schema と performance_schema（大文字と小文字は区別しない）は、作ることも消すことも
 * 表を作ることもできない（ERROR 1044）。mysql（小文字だけ）は作ることも消すこともできない（ERROR 3552。IF NOT EXISTS を書いた
 * CREATE DATABASE は通る）。どれも MySQL 8.4.13 で確かめた
 */
function systemSchemaError(schema: string | undefined, use: 'table' | 'create' | 'createIfNotExists' | 'drop'): string | undefined {
  const lower = schema?.toLowerCase();
  if (lower === 'information_schema' || lower === 'performance_schema') {
    return `データベース ${schema} は MySQL が使うもので、作ることも消すことも表を作ることもできないので、MySQL はエラーにします（ERROR 1044）。`;
  }
  if (schema === 'mysql' && (use === 'create' || use === 'drop')) {
    return `データベース mysql は MySQL が使うもので、作ることも消すこともできないので、MySQL はエラーにします（ERROR 3552）。`;
  }
  return undefined;
}

/** 索引を足したあとの表の写し（要らなくなる、外部キーのために MySQL が作った索引は除く） */
function withIndex(table: DdlCreateTable, index: DdlIndex): DdlCreateTable {
  const copy = { ...table, indexes: [...table.indexes, index] };
  pruneForeignKeyIndexes(copy);
  return copy;
}

/**
 * 式が列・値・NULL と四則の計算だけでできていて、真偽の値にならないか（CHECK (a)・CHECK (a + 1) など。ERROR 3812）。
 * 比較・論理の演算子や関数の呼び出しがあるときと、読み方の分からない語があるときは、真偽の値かもしれないので false
 * （MySQL 8.4.13 で確かめた。関数の呼び出しは、ABS(a) のようにエラーになるものもあるが、見分けないので調べない）
 */
function nonBooleanExpr(expr: string, columnNames: readonly string[]): boolean {
  const tokens = lexTokens(expr);
  if (tokens.length === 0) return false;
  return tokens.every((token, i) => {
    if (token.kind === 'number' || token.kind === 'string') return true;
    if (token.kind === 'punct') return ['+', '-', '*', '/', '%', '(', ')'].includes(token.text);
    if (token.kind === 'word' && ['NULL', 'DIV', 'MOD'].includes(token.upper)) return true;
    const next = tokens[i + 1];
    if (next?.kind === 'punct' && next.text === '(') return false;
    return (token.kind === 'word' || token.kind === 'quoted') && columnNames.some((name) => sameName(name, token.value));
  });
}

/** 式を書く場所。場所ごとに、書けない関数とエラーの番号が違う */
type ExprPlace = 'check' | 'generated' | 'index' | 'default';

/** 書けない関数・変数・サブクエリのエラーの番号 */
const EXPR_PLACE_CODES: Record<ExprPlace, { functions: string; variable: string; subquery: string }> = {
  check: { functions: '3814', variable: '3816', subquery: '3815' },
  generated: { functions: '3763', variable: '3772', subquery: '3102' },
  index: { functions: '3758', variable: '3772', subquery: '3758' },
  default: { functions: '3770', variable: '3772', subquery: '3769' },
};

/** CHECK 制約・生成列・関数の索引に書けない、値が呼ぶたびに変わりうるとは限らない関数（MySQL 8.4.13 で確かめた） */
const EXPR_OTHER_DISALLOWED = ['MATCH', 'VALUES', 'LOAD_FILE', 'ICU_VERSION', 'SOURCE_POS_WAIT', 'MASTER_POS_WAIT'];

/**
 * 場所ごとの書けない関数。CHECK 制約には書ける SYSDATE()・RANDOM_BYTES()・STATEMENT_DIGEST() も、生成列と関数の索引には
 * 書けない。DEFAULT() は関数の索引にだけ書けない。既定値の式は RAND() や NOW() を書けるが、ROW_COUNT() などは書けない
 * （13.6 Data Type Default Values。どれも MySQL 8.4.13 で確かめた）
 */
const EXPR_DISALLOWED: Record<ExprPlace, ReadonlySet<string>> = {
  check: new Set([...CHECK_DISALLOWED_FUNCTIONS, 'CURRENT_ROLE', ...EXPR_OTHER_DISALLOWED]),
  generated: new Set([...CHECK_DISALLOWED_FUNCTIONS, 'CURRENT_ROLE', 'SYSDATE', 'RANDOM_BYTES', 'STATEMENT_DIGEST', ...EXPR_OTHER_DISALLOWED]),
  index: new Set([...CHECK_DISALLOWED_FUNCTIONS, 'CURRENT_ROLE', 'SYSDATE', 'RANDOM_BYTES', 'STATEMENT_DIGEST', 'DEFAULT', ...EXPR_OTHER_DISALLOWED]),
  default: new Set([
    'ROW_COUNT', 'LAST_INSERT_ID', 'FOUND_ROWS', 'VERSION', 'SLEEP', 'GET_LOCK', 'RELEASE_LOCK', 'IS_FREE_LOCK', 'IS_USED_LOCK',
    'BENCHMARK', ...EXPR_OTHER_DISALLOWED,
  ]),
};

/** 呼ぶたびに値が変わりうる関数（エラーの文で、書けない理由として添える） */
const NONDETERMINISTIC_FUNCTIONS = new Set([...CHECK_DISALLOWED_FUNCTIONS, 'CURRENT_ROLE', 'SYSDATE', 'RANDOM_BYTES']);

/** 集計関数。どの式にも書けない（ERROR 1111。MySQL 8.4.13 で確かめた） */
const AGGREGATE_FUNCTIONS = new Set([
  'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'GROUP_CONCAT', 'BIT_AND', 'BIT_OR', 'BIT_XOR', 'STD', 'STDDEV', 'STDDEV_POP', 'STDDEV_SAMP',
  'VAR_POP', 'VAR_SAMP', 'VARIANCE', 'JSON_ARRAYAGG', 'JSON_OBJECTAGG', 'ST_COLLECT', 'GROUPING',
]);

/**
 * 式に書けないもの（書けない関数、集計関数、ウィンドウ関数、変数、サブクエリ）。エラーの文の後半を返す。
 * 集計関数とウィンドウ関数は、どの場所にも書けない（MySQL 8.4.13 で確かめた）
 */
function disallowedInExpr(expr: string, place: ExprPlace): string | undefined {
  const codes = EXPR_PLACE_CODES[place];
  let tokens: DdlToken[];
  try {
    tokens = lexDdl(expr).tokens;
  } catch {
    return undefined;
  }
  for (const [i, token] of tokens.entries()) {
    if (token.kind === 'variable') return `変数 ${token.text} を書いたので、MySQL はエラーにします（ERROR ${codes.variable}）。`;
    if (token.kind !== 'word') continue;
    if (token.upper === 'SELECT') return `サブクエリを書いたので、MySQL はエラーにします（ERROR ${codes.subquery}）。`;
    const call = tokens[i + 1]?.kind === 'punct' && tokens[i + 1]!.text === '(';
    const qualified = tokens[i - 1]?.kind === 'punct' && tokens[i - 1]!.text === '.';
    if (qualified) continue;
    if (call) {
      const close = closingParen(tokens, i + 1);
      if (close >= 0 && tokens[close + 1]?.upper === 'OVER') {
        return `ウィンドウ関数 ${token.text} を書いたので、MySQL はエラーにします（ERROR 3593）。`;
      }
      if (AGGREGATE_FUNCTIONS.has(token.upper)) return `集計関数 ${token.text} を書いたので、MySQL はエラーにします（ERROR 1111）。`;
      if (token.upper === 'NAME_CONST') return `関数 ${token.text} を書いたので、MySQL はエラーにします（ERROR ${codes.subquery}）。`;
    }
    if (EXPR_DISALLOWED[place].has(token.upper) && (call || DISALLOWED_WITHOUT_PARENS.has(token.upper))) {
      const kind = NONDETERMINISTIC_FUNCTIONS.has(token.upper) && place !== 'default' ? '呼ぶたびに値が変わりうる関数' : '書けない関数';
      return `${kind} ${token.text} を書いたので、MySQL はエラーにします（ERROR ${codes.functions}）。`;
    }
  }
  return undefined;
}

/**
 * 式の中の DEFAULT(列) のうち、既定値を式で書いた列を指すもの。DEFAULT() は既定値を式で書いた列には使えない
 * （ERROR 3773。MySQL 8.4.13 で確かめた）
 */
function defaultOfExprDefault(expr: string, table: DdlCreateTable): string | undefined {
  const tokens = lexTokens(expr);
  for (const [i, token] of tokens.entries()) {
    if (token.kind !== 'word' || token.upper !== 'DEFAULT') continue;
    if (tokens[i + 1]?.kind !== 'punct' || tokens[i + 1]!.text !== '(') continue;
    const target = tokens[i + 2];
    if (!target || (target.kind !== 'word' && target.kind !== 'quoted')) continue;
    const column = table.columns[columnIndex(table, target.value)];
    if (column?.default?.kind === 'expr') return column.name;
  }
  return undefined;
}

/** 予約語ではないが、式の中で列の名前にならない語（時間の単位、CAST の型、真偽の値など） */
const NOT_COLUMN_WORDS = new Set([
  'DATE', 'TIME', 'TIMESTAMP', 'DATETIME', 'YEAR', 'MONTH', 'WEEK', 'DAY', 'HOUR', 'MINUTE', 'SECOND', 'MICROSECOND', 'QUARTER',
  'SIGNED', 'UNSIGNED', 'JSON', 'UNKNOWN', 'TRUE', 'FALSE', 'NULL', 'ESCAPE', 'BOOLEAN', 'BOOL', 'TEXT', 'NCHAR',
  'END', 'MEMBER', 'SOUNDS', 'ARRAY',
  'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'CURRENT_USER', 'LOCALTIME', 'LOCALTIMESTAMP', 'UTC_DATE', 'UTC_TIME', 'UTC_TIMESTAMP',
]);

/** 最初の引数に、時間の単位か型の名前を書く関数 */
const UNIT_ARGUMENT_FUNCTIONS = new Set(['EXTRACT', 'TIMESTAMPADD', 'TIMESTAMPDIFF', 'GET_FORMAT']);

/** i 番目の字句を囲む、いちばん内側の括弧の前の字句（関数の名前） */
function enclosingFunction(tokens: readonly DdlToken[], i: number): DdlToken | undefined {
  let depth = 0;
  for (let j = i - 1; j >= 0; j -= 1) {
    const token = tokens[j]!;
    if (token.kind !== 'punct') continue;
    if (token.text === ')') depth += 1;
    else if (token.text === '(') {
      if (depth === 0) return tokens[j - 1];
      depth -= 1;
    }
  }
  return undefined;
}

/**
 * 式の i 番目の字句（引用符で囲まない語）が、同じ名前の列があっても列を指さない位置にあるか。
 * 関数の名前・型の名前・時間の単位・構文の語は、列の名前と同じつづりでも書ける
 * （YEAR(d)、CAST(a AS DATE)、a + INTERVAL 1 DAY、JSON_VALUE(… NULL ON ERROR) など。MySQL 8.4 で確かめた）
 */
function isSyntaxWord(tokens: readonly DdlToken[], i: number): boolean {
  const token = tokens[i]!;
  if (token.kind !== 'word') return false;
  const previous = tokens[i - 1];
  const next = tokens[i + 1];
  const isWord = (other: DdlToken | undefined, ...words: string[]) => other?.kind === 'word' && words.includes(other.upper);
  if (previous?.kind === 'punct' && previous.text === '.') return false;
  if (next?.kind === 'punct' && next.text === '(') return true;
  // DATE '2020-01-01' などの型付きの値
  if (next?.kind === 'string') return true;
  if (token.upper === 'ERROR' && (isWord(previous, 'ON') || isWord(next, 'ON'))) return true;
  if (token.upper === 'AT' && isWord(next, 'TIME', 'LOCAL')) return true;
  if (!previous) return false;
  if (isWord(previous, 'COLLATE', 'AS', 'CHARSET', 'SET', 'USING')) return true;
  if (previous.kind === 'punct') {
    if (previous.text === '(') return isWord(tokens[i - 2], ...UNIT_ARGUMENT_FUNCTIONS);
    // CONVERT(a, DATE) の 2 つ目の引数は型
    if (previous.text === ',') return isWord(enclosingFunction(tokens, i), 'CONVERT');
    return previous.text === ')';
  }
  // 値や列のすぐ後ろに、演算子を挟まずに列は書けない（INTERVAL a DAY の DAY など）
  return previous.kind !== 'word' || !MYSQL_RESERVED_WORDS.has(previous.upper);
}

/** 式の中で使っている列の名前（表の列の名前の中から探す。文字列とコメントの中は見ない） */
function columnsInExpr(expr: string, columnNames: readonly string[]): string[] {
  let tokens;
  try {
    tokens = lexDdl(expr).tokens;
  } catch {
    return [];
  }
  const used: string[] = [];
  for (const [i, token] of tokens.entries()) {
    if ((token.kind !== 'word' && token.kind !== 'quoted') || isSyntaxWord(tokens, i)) continue;
    const name = columnNames.find((c) => sameName(c, token.value));
    if (name && !used.some((u) => sameName(u, name))) used.push(name);
  }
  return used;
}

/**
 * CHANGE・MODIFY で列を短くしたか、文字列でない型にしたとき、索引の長さ（b(8) の 8）が列の長さ以上になる索引は、
 * MySQL が長さを外して列全体の索引にする（MySQL 8.4.13 の SHOW CREATE TABLE で確かめた）
 */
function dropOversizedPrefixes(state: DdlTableState, column: DdlColumn): void {
  const { table } = state;
  const { type } = column;
  const prefixable = BLOB_TEXT_TYPES.has(type.name) || SIZED_STRING_TYPES.has(type.name);
  const columnLength = SIZED_STRING_TYPES.has(type.name) ? Number(type.params[0] ?? 1) : Infinity;
  table.indexes = table.indexes.map((index) => {
    const oversized = (part: DdlIndex['parts'][number]) =>
      part.length !== undefined && sameName(part.column, column.name) && (!prefixable || Number(part.length) >= columnLength);
    if (!index.parts.some(oversized)) return index;
    const adjusted = {
      ...index,
      parts: index.parts.map((part) => {
        if (!oversized(part)) return part;
        const whole = { ...part };
        delete whole.length;
        return whole;
      }),
    };
    const change = state.changes.get(index);
    if (change) state.changes.set(adjusted, change);
    return adjusted;
  });
}

/** 名前で索引を消す。消したら removed に書く */
function dropIndexNamed(state: DdlTableState, name: string, span: SourceSpan): void {
  const at = state.table.indexes.findIndex((index) => sameName(indexName(index), name));
  if (at < 0) return;
  const [index] = state.table.indexes.splice(at, 1);
  // 主キーの列は MySQL が NOT NULL にしてあるので、主キーを消しても NOT NULL のまま（MySQL 8.4.13 で確かめた）
  if (index!.kind === 'PRIMARY') {
    for (const part of index!.parts) {
      const columnAt = part.column === undefined ? -1 : columnIndex(state.table, part.column);
      const column = state.table.columns[columnAt];
      if (!column || column.nullable !== undefined) continue;
      const notNull = { ...column, nullable: false };
      state.table.columns[columnAt] = notNull;
      const change = state.changes.get(column);
      if (change) state.changes.set(notNull, change);
    }
  }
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
  // 表の文字セットを変えると、違う文字セットの照合順序は消え、照合順序を変えると、文字セットもその照合順序のものになる
  // （MySQL 8.4.13 の SHOW CREATE TABLE で確かめた）
  if ((option.name === 'CHARACTER SET' || option.name === 'COLLATE') && option.value.toUpperCase() !== 'DEFAULT') {
    const charset = option.name === 'CHARACTER SET' ? charsetName(option.value) : collationCharset(option.value);
    const other = options.findIndex((o) => o.name === (option.name === 'CHARACTER SET' ? 'COLLATE' : 'CHARACTER SET'));
    const otherCharset =
      other < 0 || options[other]!.value.toUpperCase() === 'DEFAULT'
        ? undefined
        : options[other]!.name === 'CHARACTER SET'
          ? charsetName(options[other]!.value)
          : collationCharset(options[other]!.value);
    if (otherCharset !== undefined && otherCharset !== charset && CHARSETS.has(charset)) {
      if (option.name === 'CHARACTER SET') options.splice(other, 1);
      else {
        const replaced = { ...options[other]!, value: charset };
        options[other] = replaced;
        mark(state, replaced, 'changed', span);
      }
    }
  }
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
  // SERIAL と SERIAL DEFAULT VALUE は UNIQUE を兼ねる（CREATE TABLE の列の読み方と同じ）
  if (column.unique || column.serialDefaultValue || column.type.name === 'SERIAL') {
    indexes.push({ kind: 'UNIQUE', parts: [part], otherOptions: [], fromColumn: column.name, sourceSpan: column.sourceSpan });
  }
  return indexes;
}

/** 列の定義に、表の索引から分かる主キーかどうかを戻す（写した列は primaryKey を false にしている） */
function withIndexFlags(table: DdlCreateTable, column: DdlColumn): DdlColumn {
  const primaryKey = table.indexes.some((index) => index.kind === 'PRIMARY' && index.parts.some((part) => sameName(part.column, column.name)));
  return { ...column, primaryKey };
}

function columnIndex(table: DdlCreateTable, name: string): number {
  return table.columns.findIndex((column) => sameName(column.name, name));
}

/** 列と索引の名前は、大文字と小文字を区別しない（MySQL 8.4 リファレンス 11.2.3） */
function sameName(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();
}

/** 表のデータベース。書いていないときは、前の USE などから分かるデータベース。分からなければ undefined */
export function schemaOf(name: DdlName): string | undefined {
  return name.schema ?? name.defaultSchema;
}

/**
 * 同じ書き方の表の名前か。表の名前の大文字と小文字は、Unix では区別し、Windows と macOS では区別しない
 * （11.2.3 Identifier Case Sensitivity）。どちらでもエラーになると分かるときだけ伝えるため、書き方が同じときだけ同じと見なす。
 * 片方だけデータベースが分からないときは、別のデータベースの表かもしれないので、同じとは見なさない
 */
function exactTable(a: DdlName, b: DdlName): boolean {
  return schemaOf(a) === schemaOf(b) && a.name === b.name;
}

/** 名前が指す表。データベースまで同じ表が無ければ、データベースが分からない側を同じデータベースとみなして探す */
function findTable(tables: readonly DdlTableState[], name: DdlName): DdlTableState | undefined {
  return tables.find((t) => exactTable(t.table.table, name)) ?? tables.find((t) => sameTable(t.table.table, name));
}

/**
 * 表の名前が同じか。表の名前の大文字と小文字を区別するかは OS で変わるので、区別しない側で比べる。
 * データベースが分からない側は、同じデータベースの表とみなす
 */
export function sameTable(a: DdlName, b: DdlName): boolean {
  const sameSchema = !schemaOf(a) || !schemaOf(b) || sameName(schemaOf(a), schemaOf(b));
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
  return { ...column, primaryKey: false, unique: false, ...(column.primaryKey ? { primaryKeyWritten: true } : {}) };
}

/** 型の書き方の後ろの、文字セットの指定（[BINARY] CHARACTER SET x [BINARY] など） */
const CHARSET_IN_TYPE = /(?:\s+BINARY)?\s+(?:CHAR(?:ACTER)?\s+SET\s+\S+|CHARSET\s+\S+|ASCII|UNICODE)(?:\s+BINARY)?$|\s+BINARY$/i;

/**
 * 文字セットも照合順序も書かなかった文字列の列に、表の既定の文字セットを受け継がせる。
 * NCHAR などは型が utf8mb3 を決めるので、受け継がない
 */
function inheritCharset(table: DdlCreateTable, column: DdlColumn): DdlColumn {
  const { type } = column;
  if (!type.textual || type.charset || column.collate || /^(?:NATIONAL|NCHAR|NVARCHAR)/.test(type.name)) return column;
  const charset = tableCharset(table);
  return charset ? { ...column, inheritedCharset: charset } : column;
}

/** 表の既定の文字セット。COLLATE だけを書いたときは、照合順序の名前の最初の「_」の前 */
export function tableCharset(table: DdlCreateTable): string | undefined {
  const charset = table.options.find((option) => option.name === 'CHARACTER SET')?.value;
  if (charset && charset.toUpperCase() !== 'DEFAULT') return charset;
  const collate = table.options.find((option) => option.name === 'COLLATE')?.value;
  if (collate && collate.toUpperCase() !== 'DEFAULT') return collate.split('_')[0];
  return undefined;
}
