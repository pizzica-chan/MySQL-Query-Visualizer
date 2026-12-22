import { memo, useId, useMemo, useState } from 'react';
import {
  DDL_IMPLICIT_COMMIT_NOTE,
  describeDdlStatements,
  indexLabel,
  isAutoNumbered,
  isNotNull,
  keyPartsLabel,
  storedTypeLabel,
  tableLabel,
  type DdlStatementEffect,
} from '../lib/ddl-effect';
import { applyDdlStatements, sameTable, tableCharset, type DdlChange, type DdlSchema, type DdlTableState } from '../lib/ddl-schema';
import type { DdlColumn, DdlForeignKey, DdlName, DdlScript } from '../lib/ddl-types';
import { sourceSelectableProps, type OnSourceSpanSelect } from '../lib/source-link';
import { handleTabListKeyDown } from '../lib/tab-keys';
import type { SourceSpan } from '../lib/types';
import { IconNarrative, IconStructure } from './Icons';

type DdlTabId = 'tables' | 'effect';

const TAB_LABELS: Record<DdlTabId, string> = {
  tables: '表の定義',
  effect: '作用説明',
};

const TAB_ICONS: Record<DdlTabId, typeof IconStructure> = {
  tables: IconStructure,
  effect: IconNarrative,
};

const TONE_LABELS: Record<DdlStatementEffect['tone'], string> = {
  info: '定義の変更',
  caution: '注意が必要',
  danger: '行や表を削除',
};

interface SourceLinkProps {
  activeSourceSpan: SourceSpan | null;
  onSourceSpanSelect: OnSourceSpanSelect;
}

interface DdlResultProps extends SourceLinkProps {
  script: DdlScript;
}

/**
 * DDL（CREATE TABLE・ALTER TABLE など）の解析結果。表の定義と作用説明のタブを出す。
 * 単一解析の結果（AnalysisResult）と同じく memo で包み、SQL の入力中は描き直さない
 */
export const DdlResult = memo(function DdlResult({ script, activeSourceSpan, onSourceSpanSelect }: DdlResultProps) {
  // CREATE TABLE のあとの ALTER TABLE などを当てた、表の最後の定義
  const schema = useMemo(() => applyDdlStatements(script.statements), [script.statements]);
  const effects = useMemo(() => describeDdlStatements(script.statements), [script.statements]);
  const tabIds: DdlTabId[] = schema.tables.length > 0 ? ['tables', 'effect'] : ['effect'];
  const [selectedTab, setSelectedTab] = useState<DdlTabId>('tables');
  // CREATE TABLE の無い SQL に変わったときは、作用説明を出す
  const activeTab = tabIds.includes(selectedTab) ? selectedTab : tabIds[0]!;
  const idPrefix = useId();
  const panelId = `${idPrefix}-panel`;
  const link = { activeSourceSpan, onSourceSpanSelect };

  return (
    <>
      <div className="tab-bar ddl-result-tabs">
        <div
          className="tab-list"
          role="tablist"
          aria-label="DDL の解析結果の表示"
          onKeyDown={(event) => handleTabListKeyDown(event, tabIds, activeTab, setSelectedTab)}
        >
          {tabIds.map((id) => {
            const TabIcon = TAB_ICONS[id];
            const selected = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                id={`${idPrefix}-tab-${id}`}
                data-tab-id={id}
                aria-selected={selected}
                aria-controls={panelId}
                tabIndex={selected ? 0 : -1}
                className={`tab${selected ? ' tab--active' : ''}`}
                onClick={() => setSelectedTab(id)}
              >
                <TabIcon size={15} />
                {TAB_LABELS[id]}
                {id === 'tables' && <span className="tab-count">{schema.tables.length}</span>}
              </button>
            );
          })}
        </div>
      </div>

      <div className="tab-content ddl-result" role="tabpanel" id={panelId} aria-labelledby={`${idPrefix}-tab-${activeTab}`}>
        {activeTab === 'tables' ? (
          <div className="ddl-tables">
            <DdlSchemaNotes schema={schema} {...link} />
            {schema.tables.map((state, index) => (
              <DdlTableCard
                key={`${tableLabel(state.table.table)}-${index}`}
                state={state}
                referencedBy={state.droppedBy ? [] : referencesTo(state.table.table, schema.tables)}
                {...link}
              />
            ))}
          </div>
        ) : (
          <DdlEffectList effects={effects} {...link} />
        )}
        <DdlScriptNotes script={script} {...link} />
      </div>
    </>
  );
});

/** ほかの表（削除した表を除く）の外部キーのうち、表 name を参照するもの */
function referencesTo(
  name: DdlName,
  tables: readonly DdlTableState[],
): { table: DdlName; foreignKey: DdlForeignKey }[] {
  const result: { table: DdlName; foreignKey: DdlForeignKey }[] = [];
  for (const { table: statement, droppedBy } of tables) {
    if (droppedBy) continue;
    for (const foreignKey of statement.foreignKeys) {
      if (sameTable(foreignKey.reference.table, name)) result.push({ table: statement.table, foreignKey });
    }
  }
  return result;
}

/** あとの文で足したか変えたことを示す印 */
function ChangeBadge({ change }: { change: DdlChange | undefined }) {
  if (!change) return null;
  return change.kind === 'added' ? (
    <span className="ddl-badge ddl-badge--added" title="CREATE TABLE のあとの文で足しました">追加</span>
  ) : (
    <span className="ddl-badge ddl-badge--changed" title="CREATE TABLE のあとの文で変えました">変更</span>
  );
}

/** 表の定義に当てなかった変更と、当てたことの説明 */
function DdlSchemaNotes({ schema, activeSourceSpan, onSourceSpanSelect }: SourceLinkProps & { schema: DdlSchema }) {
  const altered = schema.tables.some((state) => state.altered || state.droppedBy);
  if (!altered && schema.notes.length === 0) return null;
  return (
    <div className="ddl-schema-notes">
      {altered && (
        <p className="ddl-table-note">
          CREATE TABLE のあとの ALTER TABLE・CREATE INDEX などを当てた、最後の定義です。あとの文で足したものと変えたものに印を付けています。
        </p>
      )}
      {schema.notes.length > 0 && (
        <ul className="query-effect-lines">
          {schema.notes.map((note, i) => (
            <li
              key={i}
              {...sourceSelectableProps(note.sourceSpan, activeSourceSpan, onSourceSpanSelect, 'query-effect-line query-effect-line--link')}
            >
              {note.message}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** 列の名前の集合。列の名前は大文字と小文字を区別しない（MySQL 8.4 リファレンス 11.2.3）ので、小文字にそろえる */
function columnSet(names: readonly string[]): { has: (name: string) => boolean } {
  const set = new Set(names.map((name) => name.toLowerCase()));
  return { has: (name) => set.has(name.toLowerCase()) };
}

function DdlTableCard({
  state,
  referencedBy,
  activeSourceSpan,
  onSourceSpanSelect,
}: SourceLinkProps & {
  state: DdlTableState;
  referencedBy: { table: DdlName; foreignKey: DdlForeignKey }[];
}) {
  const statement = state.table;
  const changeOf = (element: object) => state.changes.get(element);
  const select = (span: SourceSpan | undefined, className: string) =>
    sourceSelectableProps(span, activeSourceSpan, onSourceSpanSelect, className);
  const primaryColumns = columnSet(statement.indexes.filter((i) => i.kind === 'PRIMARY').flatMap((i) => i.parts.map((p) => p.column ?? '')));
  const uniqueColumns = columnSet(
    statement.indexes.filter((i) => i.kind === 'UNIQUE' && i.parts.length === 1).map((i) => i.parts[0]!.column ?? ''),
  );
  const foreignKeyColumns = columnSet(statement.foreignKeys.flatMap((f) => f.columns));

  return (
    <section className="ddl-table">
      <header className="ddl-table-header">
        <h3 {...select(statement.table.sourceSpan, 'ddl-table-name')}>{tableLabel(statement.table)}</h3>
        {!statement.table.schema && statement.table.defaultSchema && (
          <span className="ddl-badge" title="前の USE で選んだデータベース">データベース {statement.table.defaultSchema}</span>
        )}
        {statement.temporary && <span className="ddl-badge">一時表</span>}
        {statement.ifNotExists && <span className="ddl-badge">IF NOT EXISTS</span>}
        {state.droppedBy && <span className="ddl-badge ddl-badge--dropped">あとで削除</span>}
      </header>

      {state.createdAs && (
        <p className="ddl-table-note">CREATE TABLE では {tableLabel(state.createdAs)} という名前で作り、あとの文で名前を変えています。</p>
      )}
      {state.droppedBy && (
        <p {...select(state.droppedBy, 'ddl-table-note')}>この表は、あとの文で削除します。下は削除する前の定義です。</p>
      )}

      {statement.like && (
        <p className="ddl-table-note">表 {tableLabel(statement.like)} と同じ列と索引で作ります（外部キーは写しません）。</p>
      )}

      {statement.columns.length > 0 && (
        <div className="ddl-table-scroll">
          <table className="ddl-columns">
            <thead>
              <tr>
                <th scope="col">列</th>
                <th scope="col">型</th>
                <th scope="col">NULL</th>
                <th scope="col">既定値</th>
                <th scope="col">そのほか</th>
              </tr>
            </thead>
            <tbody>
              {statement.columns.map((column, index) => (
                <tr key={`${column.name}-${index}`} {...select(column.sourceSpan, 'ddl-column-row')}>
                  <td className="ddl-column-name">
                    <span>{column.name}</span>
                    <ChangeBadge change={changeOf(column)} />
                    {(column.primaryKey || primaryColumns.has(column.name)) && (
                      <span className="ddl-key ddl-key--primary" title="主キー">PK</span>
                    )}
                    {(column.unique || uniqueColumns.has(column.name)) && (
                      <span className="ddl-key ddl-key--unique" title="一意索引">UQ</span>
                    )}
                    {foreignKeyColumns.has(column.name) && (
                      <span className="ddl-key ddl-key--foreign" title="外部キー">FK</span>
                    )}
                  </td>
                  <td className="ddl-column-type">
                    {column.type.text}
                    <StoredType type={column.type} />
                  </td>
                  <td className="ddl-column-null">{nullLabel(column, primaryColumns)}</td>
                  <td className="ddl-column-default">{defaultLabel(column)}</td>
                  <td className="ddl-column-other">{otherLabels(column, tableCharset(statement)).join('、')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {statement.indexes.length > 0 && (
        <div className="ddl-table-section">
          <h4 className="ddl-table-section-title">索引</h4>
          <ul className="ddl-items">
            {statement.indexes.map((index, i) => (
              <li key={i} {...select(index.sourceSpan, 'ddl-item')}>
                <span className="ddl-item-label">{indexLabel(index)}</span>
                <span className="ddl-item-body">{keyPartsLabel(index)}</span>
                <ChangeBadge change={changeOf(index)} />
                {index.using && <span className="ddl-badge">USING {index.using}</span>}
                {index.visible === false && <span className="ddl-badge">INVISIBLE</span>}
                {index.fromColumn && <span className="ddl-item-note">列 {index.fromColumn} の定義に書いたもの</span>}
                {index.generatedName && index.fromForeignKey === undefined && (
                  <span className="ddl-item-note">名前を書かなかったので、MySQL が付けた名前</span>
                )}
                {index.fromForeignKey !== undefined && (
                  <span className="ddl-item-note">外部キー {index.fromForeignKey} の列に索引が無いので、MySQL が作る索引</span>
                )}
                {index.comment && <span className="ddl-item-note">{index.comment}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {statement.foreignKeys.length > 0 && (
        <div className="ddl-table-section">
          <h4 className="ddl-table-section-title">外部キー</h4>
          <ul className="ddl-items">
            {statement.foreignKeys.map((foreignKey, i) => (
              <li key={i} {...select(foreignKey.sourceSpan, 'ddl-item')}>
                {foreignKey.constraintName && (
                  <span
                    className="ddl-item-label"
                    title={foreignKey.generatedName ? '名前を書かなかったので、MySQL が付ける名前です' : undefined}
                  >
                    {foreignKey.constraintName}
                  </span>
                )}
                <span className="ddl-item-body">
                  {foreignKey.columns.join(', ')} → {tableLabel(foreignKey.reference.table)}
                  {foreignKey.reference.columns.length > 0 && ` (${foreignKey.reference.columns.join(', ')})`}
                </span>
                {foreignKey.reference.onDelete && (
                  <span className="ddl-badge">ON DELETE {foreignKey.reference.onDelete}</span>
                )}
                {foreignKey.reference.onUpdate && (
                  <span className="ddl-badge">ON UPDATE {foreignKey.reference.onUpdate}</span>
                )}
                {foreignKey.generatedName && <span className="ddl-item-note">名前を書かなかったので、MySQL が付けた名前</span>}
                <ChangeBadge change={changeOf(foreignKey)} />
              </li>
            ))}
          </ul>
        </div>
      )}

      {referencedBy.length > 0 && (
        <div className="ddl-table-section">
          <h4 className="ddl-table-section-title">この表を参照する外部キー</h4>
          <ul className="ddl-items">
            {referencedBy.map(({ table, foreignKey }, i) => (
              <li key={i} {...select(foreignKey.sourceSpan, 'ddl-item')}>
                <span className="ddl-item-body">
                  {tableLabel(table)} ({foreignKey.columns.join(', ')})
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {statement.checks.length > 0 && (
        <div className="ddl-table-section">
          <h4 className="ddl-table-section-title">CHECK 制約</h4>
          <ul className="ddl-items">
            {statement.checks.map((check, i) => (
              <li key={i} {...select(check.sourceSpan, 'ddl-item')}>
                {check.name && <span className="ddl-item-label">{check.name}</span>}
                <span className="ddl-item-body ddl-mono">{check.expr}</span>
                {!check.enforced && <span className="ddl-badge">NOT ENFORCED</span>}
                {check.generatedName && <span className="ddl-item-note">名前を書かなかったので、MySQL が付けた名前</span>}
                <ChangeBadge change={changeOf(check)} />
              </li>
            ))}
          </ul>
        </div>
      )}

      {statement.options.length > 0 && (
        <div className="ddl-table-section">
          <h4 className="ddl-table-section-title">表のオプション</h4>
          <ul className="ddl-items ddl-items--inline">
            {statement.options.map((option, i) => (
              <li key={i} {...select(option.sourceSpan, 'ddl-item')}>
                <span className="ddl-item-label">{option.name}</span>
                <span className="ddl-item-body">{option.value}</span>
                <ChangeBadge change={changeOf(option)} />
              </li>
            ))}
          </ul>
        </div>
      )}

      {statement.partition && (
        <div className="ddl-table-section">
          <h4 className="ddl-table-section-title">
            パーティション <ChangeBadge change={changeOf(statement.partition)} />
          </h4>
          <pre {...select(statement.partition.sourceSpan, 'ddl-raw')}>{statement.partition.text}</pre>
        </div>
      )}

      {state.removed.length > 0 && (
        <div className="ddl-table-section">
          <h4 className="ddl-table-section-title">あとの文で削除したもの</h4>
          <ul className="ddl-items">
            {state.removed.map((removed, i) => (
              <li key={i} {...select(removed.sourceSpan, 'ddl-item ddl-item--removed')}>
                <span className="ddl-item-body">{removed.label}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {statement.asQuery && (
        <div className="ddl-table-section">
          <h4 className="ddl-table-section-title">行を入れる SELECT</h4>
          <pre {...select(statement.asQuery.sourceSpan, 'ddl-raw')}>{statement.asQuery.text}</pre>
        </div>
      )}
    </section>
  );
}

function nullLabel(column: DdlColumn, primaryColumns: { has: (name: string) => boolean }): string {
  // 主キーの列は NULL を書かなくても NOT NULL になる（MySQL 8.4 リファレンス 15.1.20 CREATE TABLE）
  return isNotNull(column) || primaryColumns.has(column.name) ? 'NOT NULL' : 'NULL';
}

function defaultLabel(column: DdlColumn): string {
  if (column.generated) {
    const when = column.generated.stored ? 'STORED、書き込むときに求めて保存' : 'VIRTUAL、読むときに求める';
    return `生成列（${when}）: ${column.generated.expr}`;
  }
  const parts: string[] = [];
  if (isAutoNumbered(column)) parts.push('AUTO_INCREMENT');
  if (column.default) parts.push(column.default.text);
  if (column.onUpdate) parts.push(`ON UPDATE ${column.onUpdate.text}`);
  return parts.join('、');
}

function otherLabels(column: DdlColumn, currentCharset: string | undefined): string[] {
  const labels: string[] = [];
  if (column.visible === false) labels.push('INVISIBLE');
  // 表の既定の文字セットを受け継いだ列は、そのあと表の既定を変えて、今の既定と違うときだけ出す（同じなら書くまでもない）
  if (column.inheritedCharset && column.inheritedCharset.toLowerCase() !== currentCharset?.toLowerCase()) {
    labels.push(`文字セット ${column.inheritedCharset}（作ったときの表の既定）`);
  }
  if (column.collate) labels.push(`COLLATE ${column.collate}`);
  if (column.srid) labels.push(`SRID ${column.srid}`);
  for (const check of column.checks) labels.push(`CHECK (${check.expr})${check.enforced ? '' : ' NOT ENFORCED'}`);
  if (column.inlineReference) {
    // 列の定義に書いた REFERENCES は、MySQL が読み飛ばす（15.1.20.5 FOREIGN KEY Constraints）
    labels.push(`REFERENCES ${tableLabel(column.inlineReference.table)}（外部キーにはなりません）`);
  }
  labels.push(...column.otherOptions);
  if (column.comment !== undefined) labels.push(`コメント: ${column.comment}`);
  return labels;
}

function DdlEffectList({
  effects,
  activeSourceSpan,
  onSourceSpanSelect,
}: SourceLinkProps & { effects: readonly DdlStatementEffect[] }) {
  return (
    <div className="query-effect-banner">
      <div className="query-effect-banner-header">
        <h2 className="query-effect-banner-title">DDL の作用</h2>
        <p className="query-effect-banner-desc">{DDL_IMPLICIT_COMMIT_NOTE}</p>
      </div>
      {effects.map((effect, index) => (
        <section key={index} className={`query-effect ddl-effect ddl-effect--${effect.tone}`}>
          <div className="ddl-effect-header">
            <h3
              {...sourceSelectableProps(effect.sourceSpan, activeSourceSpan, onSourceSpanSelect, 'ddl-effect-title')}
            >
              {effect.title}
            </h3>
            <span className={`ddl-tone ddl-tone--${effect.tone}`}>{TONE_LABELS[effect.tone]}</span>
          </div>
          <p className="query-effect-summary">{effect.summary}</p>
          {effect.lines.length > 0 && (
            <ul className="query-effect-lines">
              {effect.lines.map((line, i) => (
                <li
                  key={i}
                  {...sourceSelectableProps(
                    line.sourceSpan,
                    activeSourceSpan,
                    onSourceSpanSelect,
                    `query-effect-line ddl-effect-line ddl-effect-line--${line.tone}${line.sourceSpan ? ' query-effect-line--link' : ''}`,
                  )}
                >
                  {line.text}
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
    </div>
  );
}

/** 解析しなかった文と、読み飛ばしたコメントの知らせ */
function DdlScriptNotes({ script, activeSourceSpan, onSourceSpanSelect }: SourceLinkProps & { script: DdlScript }) {
  if (script.skipped.length === 0 && script.notes.length === 0) return null;
  return (
    <section className="ddl-notes">
      <h4 className="ddl-table-section-title">解析していない部分</h4>
      <ul className="query-effect-lines">
        {script.skipped.map((skipped, i) => (
          <li
            key={`skipped-${i}`}
            {...sourceSelectableProps(skipped.sourceSpan, activeSourceSpan, onSourceSpanSelect, 'query-effect-line query-effect-line--link')}
          >
            {skipped.unsupportedDdl
              ? `${skipped.label} には対応していないので、解析していません。`
              : `${skipped.label} の文は DDL ではないので、解析していません。`}
          </li>
        ))}
        {script.notes.map((note, i) => (
          <li
            key={`note-${i}`}
            {...sourceSelectableProps(note.sourceSpan, activeSourceSpan, onSourceSpanSelect, 'query-effect-line query-effect-line--link')}
          >
            {note.message}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** 書いた型と違う型で MySQL が列を作るとき、その型を添える（BOOL は TINYINT(1) など） */
function StoredType({ type }: { type: DdlColumn['type'] }) {
  const stored = storedTypeLabel(type);
  if (stored === undefined) return null;
  return <span className="ddl-column-stored-type">MySQL では {stored}</span>;
}
