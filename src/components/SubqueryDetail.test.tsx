// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { SubqueryDetail } from './SubqueryDetail';
import { parseMySqlQuery } from '../lib/parser';
import { collectSubqueryRefsExcludingUnionBranches } from '../lib/query-utils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('SubqueryDetail', () => {
  let container: HTMLDivElement;
  let root: Root;

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
  });

  function mountSubqueries(sql: string) {
    const result = parseMySqlQuery(sql);
    if (!result.success) throw new Error(result.error.message);
    const refs = collectSubqueryRefsExcludingUnionBranches(result.query);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <>
          {refs.map(({ query, title }) => (
            <SubqueryDetail key={title} query={query} title={title} resolveAliases={false} />
          ))}
        </>,
      );
    });
    return refs;
  }

  it('FROM 句のサブクエリが UNION なら、2 本目以降のブランチの表と条件も出す', () => {
    const refs = mountSubqueries(`select *
from (
select a_id from a_table
where time > now()
union
select b_id from b_table
where b_time > now()
) as tmp`);

    expect(refs.map((r) => r.title)).toEqual(['tmp']);
    expect(container.querySelectorAll('.subquery-detail-branch')).toHaveLength(2);
    expect(container.querySelector('.subquery-detail-union-connector')?.textContent).toBe('UNION');
    expect(container.textContent).toContain('a_table');
    expect(container.textContent).toContain('b_table');
    expect(container.textContent).toContain('b_time');
  });

  it('IN のサブクエリが UNION ALL でも、ブランチごとに出す', () => {
    mountSubqueries(
      'SELECT id FROM users WHERE id IN (SELECT user_id FROM orders UNION ALL SELECT user_id FROM returns WHERE kind = 1)',
    );

    expect(container.querySelectorAll('.subquery-detail-branch')).toHaveLength(2);
    expect(container.querySelector('.subquery-detail-union-connector')?.textContent).toBe('UNION ALL');
    expect(container.textContent).toContain('orders');
    expect(container.textContent).toContain('returns');
    expect(container.textContent).toContain('kind');
  });

  it('UNION でないサブクエリは、これまでどおりブランチに分けない', () => {
    mountSubqueries('SELECT * FROM (SELECT id FROM a_table WHERE x = 1) AS t');

    expect(container.querySelector('.subquery-detail-branch')).toBeNull();
    expect(container.querySelector('.subquery-detail-meta')?.textContent).toBe('1 テーブル · 0 JOIN · WHEREあり');
  });
});
