import { Fragment } from 'react';
import { JoinDiagram } from './JoinDiagram';
import { QueryEffectConditions } from './QueryEffectViews';
import type { ParsedQuery, SourceSpan } from '../lib/types';
import type { OnSourceSpanSelect } from '../lib/source-link';
import { sourceSelectableProps } from '../lib/source-link';
import { buildQueryEffect } from '../lib/query-effect';
import { hasUnion } from '../lib/query-utils';

interface SubqueryDetailProps {
  query: ParsedQuery;
  title: string;
  resolveAliases: boolean;
  compact?: boolean;
  activeSourceSpan?: SourceSpan | null;
  onSourceSpanSelect?: OnSourceSpanSelect;
  /** ブランチ全体など query.sourceSpan より優先する範囲 */
  containerSourceSpan?: SourceSpan;
}

function queryMeta(query: ParsedQuery): string {
  return `${query.tables.length} テーブル · ${query.joins.length} JOIN${query.where ? ' · WHEREあり' : ''}`;
}

interface SubqueryBodyProps {
  query: ParsedQuery;
  resolveAliases: boolean;
  compact: boolean;
  activeSourceSpan: SourceSpan | null;
  onSourceSpanSelect?: OnSourceSpanSelect;
}

/** 1 つの SELECT の JOIN 図と条件 */
function SubqueryBody({ query, resolveAliases, compact, activeSourceSpan, onSourceSpanSelect }: SubqueryBodyProps) {
  const effect = buildQueryEffect(query);
  const hasConditions = effect.sections.some(
    (s) =>
      s.kind === 'scope' ||
      (s.kind === 'filter' && s.title === '行の絞り込み') ||
      (s.kind === 'filter' && s.title?.includes('HAVING')),
  );
  const sourceLink = { activeSourceSpan, onSourceSpanSelect, resolveAliases };

  return (
    <>
      {query.tables.length > 0 && (
        <div className="subquery-detail-section">
          <h5 className="subquery-detail-section-title">JOIN 図</h5>
          <JoinDiagram
            tables={query.tables}
            joins={query.joins}
            resolveAliases={resolveAliases}
            compact
            query={query}
            activeSourceSpan={activeSourceSpan}
            onSourceSpanSelect={onSourceSpanSelect}
            isActive
          />
        </div>
      )}

      {hasConditions && (
        <div className="subquery-detail-section subquery-detail-section--conditions">
          {!compact && (
            <p className="subquery-detail-section-desc">JOIN / WHERE / HAVING 条件</p>
          )}
          <QueryEffectConditions query={query} sourceLink={sourceLink} />
        </div>
      )}
    </>
  );
}

export function SubqueryDetail({
  query,
  title,
  resolveAliases,
  compact = false,
  activeSourceSpan = null,
  onSourceSpanSelect,
  containerSourceSpan,
}: SubqueryDetailProps) {
  const boxSpan = containerSourceSpan ?? query.sourceSpan;
  const boxProps = onSourceSpanSelect
    ? sourceSelectableProps(
        boxSpan,
        activeSourceSpan,
        onSourceSpanSelect,
        `subquery-detail${compact ? ' subquery-detail--compact' : ''} subquery-detail--link`,
      )
    : { className: `subquery-detail${compact ? ' subquery-detail--compact' : ''}` };
  const bodyProps = { resolveAliases, compact, activeSourceSpan, onSourceSpanSelect };

  // UNION のサブクエリでは、query の tables や where は先頭のブランチのものだけなので、ブランチごとに描く
  const branches = hasUnion(query) ? query.unionBranches! : null;

  return (
    <div {...boxProps}>
      <div className="subquery-detail-header">
        <h4>{title}</h4>
        <span className="subquery-detail-meta">
          {branches ? `${branches.length} ブランチ` : queryMeta(query)}
        </span>
      </div>

      {branches
        ? branches.map((branch, index) => (
            <Fragment key={branch.id}>
              {index > 0 && branch.operator && (
                <div className="union-connector subquery-detail-union-connector">{branch.operator}</div>
              )}
              <div className="subquery-detail-branch">
                <div className="subquery-detail-branch-header">
                  <h5 className="union-branch-section-title">ブランチ {index + 1}</h5>
                  <span className="subquery-detail-meta">{queryMeta(branch.query)}</span>
                </div>
                <SubqueryBody query={branch.query} {...bodyProps} />
              </div>
            </Fragment>
          ))
        : <SubqueryBody query={query} {...bodyProps} />}
    </div>
  );
}
