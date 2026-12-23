import { describe, expect, it } from 'vitest';
import {
  DELETE_SAMPLE_SQL,
  SAMPLE_SQL,
  UNION_SAMPLE_SQL,
  UPDATE_SAMPLE_SQL,
  parseMySqlQuery,
} from './parser';
import type { QueryEffectFilterPart, QueryEffectSection } from './query-effect';
import {
  buildConditionEffectTree,
  buildQueryEffect,
  buildUnionQueryEffect,
  classifyTablePresenceRequirement,
  collectJoinFilterNodes,
  collectLeafTexts,
} from './query-effect';
import { applyAliasResolution } from './alias-resolver';
import { collectSubqueriesExcludingUnionBranches, hasUnion } from './query-utils';
import type { ParsedQuery } from './types';

function lineTexts(section?: QueryEffectSection): string[] {
  return section?.lines?.map((l) => l.text) ?? [];
}

function scopeLines(sql: string): string[] {
  return lineTexts(scopeSection(sql));
}
function scopeSectionForQuery(query: ParsedQuery): QueryEffectSection | undefined {
  const effect = buildQueryEffect(query);
  return effect.sections.find((s) => s.kind === 'scope');
}

function scopeSection(sql: string): QueryEffectSection | undefined {
  const result = parseMySqlQuery(sql);
  expect(result.success).toBe(true);
  if (!result.success) return undefined;
  return scopeSectionForQuery(result.query);
}

function optionalPresenceEntries(sql: string) {
  return scopeSection(sql)?.presenceGroups?.find((g) => g.kind === 'optional')?.entries ?? [];
}

function presenceJoinOnNode(join: { condition: import('./query-effect').ConditionEffectNode }) {
  return join.condition;
}

function optionalJoinConditionTexts(sql: string): string[] {
  return optionalPresenceEntries(sql).flatMap((entry) => {
    const on = entry.join ? presenceJoinOnNode(entry.join) : undefined;
    return on ? collectLeafTexts(on) : [];
  });
}

function filterSectionForQuery(query: ParsedQuery): QueryEffectSection | undefined {
  const effect = buildQueryEffect(query);
  return effect.sections.find((s) => s.kind === 'filter' && s.title === '行の絞り込み');
}

function filterSection(sql: string): QueryEffectSection | undefined {
  const result = parseMySqlQuery(sql);
  expect(result.success).toBe(true);
  if (!result.success) return undefined;
  return filterSectionForQuery(result.query);
}

function joinFilterPartRoot(sql: string) {
  return filterSection(sql)?.filterParts?.find((p) => p.label === '結合条件')?.root;
}

function joinFilterNodes(sql: string) {
  const root = joinFilterPartRoot(sql);
  return root ? collectJoinFilterNodes(root) : [];
}

function filterPartTexts(part: QueryEffectFilterPart): string[] {
  return collectLeafTexts(part.root);
}

function filterLeafTexts(sql: string): string[] {
  const section = filterSection(sql);
  if (section?.filterParts) {
    return section.filterParts.flatMap(filterPartTexts);
  }
  return section?.conditionRoot ? collectLeafTexts(section.conditionRoot) : [];
}

function allLeafTexts(effect: ReturnType<typeof buildQueryEffect>): string[] {
  return effect.sections.flatMap((s) => {
    const fromPresence = (s.presenceGroups ?? []).flatMap((g) =>
      g.entries.flatMap((e) => {
        const on = e.join ? presenceJoinOnNode(e.join) : undefined;
        return on ? collectLeafTexts(on) : [];
      }),
    );
    if (s.filterParts) {
      return [...s.filterParts.flatMap(filterPartTexts), ...fromPresence];
    }
    if (s.conditionRoot) {
      return [...collectLeafTexts(s.conditionRoot), ...fromPresence];
    }
    return [...lineTexts(s), ...fromPresence];
  });
}

describe('query-effect', () => {
  it('SELECT サンプルで表示対象の要約を生成する', () => {
    const result = parseMySqlQuery(SAMPLE_SQL);
    expect(result.success).toBe(true);
    if (!result.success) return;

    const narrative = buildQueryEffect(result.query, 'japanese');
    expect(narrative.action).toBe('select');
    expect(narrative.summary).toContain('表示');
    expect(narrative.summary).toContain('100');
    expect(narrative.summary).toContain('users（u）');
    expect(narrative.summary).toContain(
      `users（u） など ${result.query.tables.length} テーブルの組み合わせ`,
    );
    expect(narrative.summary).not.toContain(' AS ');

    const effect = buildQueryEffect(result.query);
    expect(effect.action).toBe('select');

    const scope = effect.sections.find((s) => s.kind === 'scope');
    expect(scope?.title).toBe('結合するテーブル');
    expect(lineTexts(scope).some((l) => l.includes('INNER JOIN'))).toBe(false);

    const filter = effect.sections.find((s) => s.kind === 'filter' && s.title === '行の絞り込み');
    expect(filter?.filterParts?.length).toBeGreaterThan(0);
    expect(joinFilterNodes(SAMPLE_SQL).some((n) => n.label === 'INNER JOIN')).toBe(true);
    expect(filterLeafTexts(SAMPLE_SQL).some((t) => t.includes("u.status = 'active'"))).toBe(true);

    const target = effect.sections.find((s) => s.kind === 'target');
    expect(target?.title).toBe('表示対象');
    expect(lineTexts(target).some((l) => l.includes('users（u）.id'))).toBe(true);
    expect(effect.sections.findIndex((s) => s.kind === 'target')).toBeLessThan(
      effect.sections.findIndex((s) => s.kind === 'scope'),
    );

    expect(effect.sections.some((s) => s.kind === 'aggregate')).toBe(true);
  });

  it('STRAIGHT JOIN のフィルタ見出しは INNER JOIN に潰さない', () => {
    const sql = `
      SELECT u.id
      FROM users u
      STRAIGHT_JOIN orders o ON o.user_id = u.id
    `;
    expect(joinFilterNodes(sql).some((n) => n.label === 'STRAIGHT JOIN')).toBe(true);
    expect(joinFilterNodes(sql).some((n) => n.label === 'INNER JOIN')).toBe(false);

    const result = parseMySqlQuery(sql);
    expect(result.success).toBe(true);
    if (!result.success) return;
    const jpScope = buildQueryEffect(result.query, 'japanese').sections.find((s) => s.kind === 'scope');
    expect(lineTexts(jpScope).some((l) => l.includes('STRAIGHT JOIN'))).toBe(true);
    expect(lineTexts(jpScope).some((l) => l.includes('SELECT STRAIGHT_JOIN'))).toBe(false);
  });

  it('SELECT STRAIGHT_JOIN ヒントは JOIN 種別にせず作用説明に出す', () => {
    const sql = `
      SELECT STRAIGHT_JOIN u.id
      FROM users u
      JOIN orders o ON o.user_id = u.id
    `;
    expect(joinFilterNodes(sql).some((n) => n.label === 'INNER JOIN' || n.label === 'JOIN')).toBe(
      true,
    );
    expect(joinFilterNodes(sql).some((n) => n.label === 'STRAIGHT JOIN')).toBe(false);

    const result = parseMySqlQuery(sql);
    expect(result.success).toBe(true);
    if (!result.success) return;
    const jpScope = buildQueryEffect(result.query, 'japanese').sections.find((s) => s.kind === 'scope');
    expect(lineTexts(jpScope).some((l) => l.includes('SELECT STRAIGHT_JOIN'))).toBe(true);
    expect(lineTexts(jpScope).some((l) => /を INNER JOIN|を JOIN/.test(l))).toBe(true);

    const hintLine = jpScope?.lines?.find((l) => l.text.includes('SELECT STRAIGHT_JOIN'));
    expect(hintLine?.sourceSpan).toBeDefined();
    expect(result.query.rawSql.slice(hintLine!.sourceSpan!.start, hintLine!.sourceSpan!.end)).toMatch(
      /SELECT\s+STRAIGHT_JOIN/i,
    );
  });

  it('CROSS JOIN に ON があるときは直積ではなく結合条件として説明する', () => {
    const sql = `
      SELECT u.id
      FROM users u
      CROSS JOIN orders o ON o.user_id = u.id
    `;
    expect(joinFilterNodes(sql).some((n) => n.label === 'CROSS JOIN')).toBe(true);

    const result = parseMySqlQuery(sql);
    expect(result.success).toBe(true);
    if (!result.success) return;
    const jpScope = buildQueryEffect(result.query, 'japanese').sections.find((s) => s.kind === 'scope');
    expect(lineTexts(jpScope).some((l) => l.includes('CROSS JOIN') && l.includes('o.user_id = u.id'))).toBe(
      true,
    );
    expect(lineTexts(jpScope).some((l) => l.includes('直積'))).toBe(false);

    const sqlScope = buildQueryEffect(result.query, 'sql').sections.find((s) => s.kind === 'scope');
    expect(lineTexts(sqlScope).some((l) => l.includes('すべての組み合わせ'))).toBe(false);
  });

  it('ON のない CROSS JOIN は直積として説明する', () => {
    const sql = `
      SELECT u.id
      FROM users u
      CROSS JOIN orders o
    `;
    expect(joinFilterNodes(sql).some((n) => n.label === 'CROSS JOIN')).toBe(false);

    const result = parseMySqlQuery(sql);
    expect(result.success).toBe(true);
    if (!result.success) return;
    const jpScope = buildQueryEffect(result.query, 'japanese').sections.find((s) => s.kind === 'scope');
    expect(lineTexts(jpScope).some((l) => l.includes('直積'))).toBe(true);
  });

  it.each([
    ['カンマ結合', 'SELECT * FROM t1, t2 WHERE t1.id = t2.id'],
    ['ON の無い INNER JOIN', 'SELECT * FROM t1 INNER JOIN t2'],
    ['ON の無い JOIN', 'SELECT * FROM t1 JOIN t2'],
  ])('%s は、条件を満たす組み合わせではなく直積として説明する', (_label, sql) => {
    const result = parseMySqlQuery(sql);
    if (!result.success) throw new Error(result.error.message);
    const jpLines = lineTexts(buildQueryEffect(result.query, 'japanese').sections.find((s) => s.kind === 'scope'));
    expect(jpLines.some((l) => l.includes('t1 と t2 の直積'))).toBe(true);
    expect(jpLines.some((l) => l.includes('満たす組み合わせのみ残る'))).toBe(false);

    // SQL構造では「結合条件」の節に入れず、すべての組み合わせを作ることを書く
    expect(joinFilterNodes(sql)).toHaveLength(0);
    const sqlLines = lineTexts(buildQueryEffect(result.query, 'sql').sections.find((s) => s.kind === 'scope'));
    expect(sqlLines.some((l) => l.includes('すべての組み合わせ（結合条件が無いので CROSS JOIN と同じ）'))).toBe(true);
  });

  it('ON の無い STRAIGHT_JOIN は、記述順で結合する直積として説明する', () => {
    const result = parseMySqlQuery('SELECT * FROM t1 STRAIGHT_JOIN t2');
    if (!result.success) throw new Error(result.error.message);
    const jpLines = lineTexts(buildQueryEffect(result.query, 'japanese').sections.find((s) => s.kind === 'scope'));
    expect(jpLines).toContain('t1 と t2 の直積（すべての組み合わせ）（FROM 句の記述順で結合）');
  });

  it('SELECT の表示対象はエイリアス解決の有無に関わらず実テーブル名とエイリアスを併記する', () => {
    const result = parseMySqlQuery(SAMPLE_SQL);
    expect(result.success).toBe(true);
    if (!result.success) return;

    const unresolved = buildQueryEffect(result.query).sections.find((s) => s.kind === 'target');
    const resolved = buildQueryEffect(applyAliasResolution(result.query, true)).sections.find(
      (s) => s.kind === 'target',
    );

    expect(lineTexts(unresolved).some((l) => l.includes('users（u）.id'))).toBe(true);
    expect(lineTexts(resolved).some((l) => l.includes('users（u）.id'))).toBe(true);
    expect(lineTexts(resolved).some((l) => l.match(/(?<![（）\w])users\.id/))).toBe(false);
  });

  describe('実質 INNER JOIN の行条件説明', () => {
    it('SELECT サンプルで order_items LEFT JOIN を簡潔な結合条件として説明する', () => {
      const joins = joinFilterNodes(SAMPLE_SQL);

      const oiJoin = joins.find((n) => n.label?.includes('実質 INNER JOIN'));
      expect(oiJoin).toBeDefined();
      expect(oiJoin!.label).toMatch(/後続の結合で必須/);
      expect(collectLeafTexts(oiJoin!.children![0]!)).toEqual(['oi.order_id = o.id']);

      const categoriesEntry = optionalPresenceEntries(SAMPLE_SQL).find((e) =>
        e.tableLabel.includes('categories（c）'),
      );
      expect(categoriesEntry).toBeDefined();
      expect(categoriesEntry!.join?.type).toBe('LEFT JOIN');
      expect(
        collectLeafTexts(presenceJoinOnNode(categoriesEntry!.join!)!).some((l) =>
          l.includes('p.category_id'),
        ),
      ).toBe(true);
      expect(filterLeafTexts(SAMPLE_SQL).find((l) => l.includes('p.category_id = c.id'))).toBeUndefined();

      const lmEntry = optionalPresenceEntries(SAMPLE_SQL).find((e) => e.tableLabel.includes('line_metrics（lm）'));
      expect(lmEntry).toBeDefined();
      expect(lmEntry!.join?.type).toBe('LEFT JOIN');
      expect(collectLeafTexts(presenceJoinOnNode(lmEntry!.join!)!).some((l) => l.includes('lm.user_id'))).toBe(
        true,
      );
      expect(filterLeafTexts(SAMPLE_SQL).find((l) => l.includes('lm.user_id'))).toBeUndefined();

      const hotJoin = joins.find((n) =>
        collectLeafTexts(n.children![0]!).some((l) => l.includes('hot.user_id')),
      );
      expect(hotJoin?.label).toBe('INNER JOIN');
    });

    it('UPDATE サンプルでは WHERE によりと説明する', () => {
      const oiJoin = joinFilterNodes(UPDATE_SAMPLE_SQL).find((n) =>
        collectLeafTexts(n.children![0]!).some((l) => l.includes('oi.order_id = o.id')),
      );
      expect(oiJoin).toBeDefined();
      expect(oiJoin!.label).toMatch(/^LEFT JOIN（実質 INNER JOIN — WHERE で必須）$/);
      expect(oiJoin!.label).not.toContain('後続');
    });

    it('WHERE のみの LEFT JOIN では WHERE によりと説明する', () => {
      const sql = `
        SELECT * FROM table_a a
        LEFT JOIN table_b b ON b.a_id = a.id
        WHERE b.col = 1
      `;
      const join = joinFilterNodes(sql).find((n) =>
        collectLeafTexts(n.children![0]!).some((l) => l.includes('b.a_id = a.id')),
      );
      expect(join?.label).toMatch(/^LEFT JOIN（実質 INNER JOIN — WHERE で必須）$/);
      expect(join?.label).not.toContain('後続');
    });

    it('HAVING のみの LEFT JOIN では HAVING によりと説明する', () => {
      const sql = `
        SELECT a.id FROM table_a a
        LEFT JOIN table_b b ON b.a_id = a.id
        GROUP BY a.id
        HAVING SUM(b.q) > 1
      `;
      const join = joinFilterNodes(sql).find((n) =>
        collectLeafTexts(n.children![0]!).some((l) => l.includes('b.a_id = a.id')),
      );
      expect(join?.label).toMatch(/^LEFT JOIN（実質 INNER JOIN — HAVING で必須）$/);
    });

    it('WHERE と HAVING のみでは WHERE / HAVING によりと説明する', () => {
      const sql = `
        SELECT a.id FROM table_a a
        LEFT JOIN table_b b ON b.a_id = a.id
        WHERE b.col = 1
        GROUP BY a.id
        HAVING SUM(b.q) > 1
      `;
      const join = joinFilterNodes(sql).find((n) =>
        collectLeafTexts(n.children![0]!).some((l) => l.includes('b.a_id = a.id')),
      );
      expect(join?.label).toBe('LEFT JOIN（実質 INNER JOIN — WHERE / HAVING で必須）');
    });

    it('実質 INNER JOIN でない LEFT JOIN は結合テーブル欄に ON 条件付きで説明する', () => {
      const sql = `
        SELECT * FROM table_a a
        LEFT JOIN table_b b ON b.a_id = a.id
      `;
      const entry = optionalPresenceEntries(sql).find((e) => e.tableLabel.includes('table_b'));
      expect(entry?.join?.type).toBe('LEFT JOIN');
      expect(collectLeafTexts(presenceJoinOnNode(entry!.join!)!).some((l) => l.includes('b.a_id = a.id'))).toBe(
        true,
      );
      expect(filterLeafTexts(sql).find((l) => l.includes('b.a_id'))).toBeUndefined();
    });

    it('OR 配下のみ nullable 参照がある場合も外部結合として任意欄に残す', () => {
      const sql = `
        SELECT * FROM table_a a
        LEFT JOIN table_b b ON b.a_id = a.id
        WHERE b.col = 1 OR b.id IS NULL
      `;
      const entry = optionalPresenceEntries(sql).find((e) => e.tableLabel.includes('table_b'));
      expect(entry?.join?.type).toBe('LEFT JOIN');
      expect(collectLeafTexts(presenceJoinOnNode(entry!.join!)!).some((l) => l.includes('b.a_id = a.id'))).toBe(
        true,
      );
    });
  });

  describe('テーブル必須・任意の分類', () => {
    it('SELECT サンプルでレコード必須・任意テーブルを羅列する', () => {
      const result = parseMySqlQuery(SAMPLE_SQL);
      expect(result.success).toBe(true);
      if (!result.success) return;

      const { required, optional, effectiveInnerTableIds } =
        classifyTablePresenceRequirement(result.query);
      const requiredAliases = required.map((t) => t.alias ?? t.table);
      const optionalAliases = optional.map((t) => t.alias ?? t.table);

      expect(requiredAliases).toContain('u');
      expect(requiredAliases).toContain('o');
      expect(requiredAliases).toContain('oi');
      expect(requiredAliases).toContain('p');
      expect(requiredAliases).toContain('hot');
      expect(optionalAliases).toContain('lm');
      expect(optionalAliases).toContain('c');
      expect(effectiveInnerTableIds.has(result.query.tables.find((t) => t.alias === 'oi')!.id)).toBe(
        true,
      );

      const scope = scopeLines(SAMPLE_SQL);
      expect(scope.some((l) => l.includes('INNER JOIN'))).toBe(false);
      expect(filterLeafTexts(SAMPLE_SQL).some((l) => l === 'INNER JOIN')).toBe(true);
      expect(scope.some((l) => l.startsWith('必須'))).toBe(false);

      const scopeSectionData = scopeSection(SAMPLE_SQL);
      const requiredGroup = scopeSectionData?.presenceGroups?.find((g) => g.kind === 'required');
      const optionalGroup = scopeSectionData?.presenceGroups?.find((g) => g.kind === 'optional');
      expect(requiredGroup).toBeDefined();
      expect(optionalGroup).toBeDefined();
      expect(
        requiredGroup!.entries.some((e) => e.tableLabel.includes('order_items（oi）（実質 INNER JOIN）')),
      ).toBe(true);
      expect(optionalGroup!.entries.some((e) => e.tableLabel.includes('line_metrics（lm）'))).toBe(true);
      expect(optionalGroup!.entries.some((e) => e.tableLabel.includes('categories（c）'))).toBe(true);
      expect(optionalGroup!.entries.every((e) => e.join?.type === 'LEFT JOIN')).toBe(true);
    });

    it('レコード必須・任意はエイリアス解決の有無に関わらず実テーブル名とエイリアスを併記する', () => {
      const result = parseMySqlQuery(SAMPLE_SQL);
      expect(result.success).toBe(true);
      if (!result.success) return;

      const unresolved = scopeSectionForQuery(result.query)?.presenceGroups?.find(
        (g) => g.kind === 'required',
      );
      const resolved = scopeSectionForQuery(applyAliasResolution(result.query, true))?.presenceGroups?.find(
        (g) => g.kind === 'required',
      );

      expect(unresolved?.entries.map((e) => e.tableLabel)).toContain('users（u）');
      expect(resolved?.entries.map((e) => e.tableLabel)).toContain('users（u）');
      expect(unresolved?.entries.map((e) => e.tableLabel)).not.toContain('u');
      expect(resolved?.entries.map((e) => e.tableLabel)).not.toContain('users');
    });

    it('派生テーブル表記が二重にならない', () => {
      const requiredGroup = scopeSection(SAMPLE_SQL)?.presenceGroups?.find(
        (g) => g.kind === 'required',
      );
      expect(requiredGroup).toBeDefined();
      const hotLine = requiredGroup!.entries.find((e) => e.tableLabel.includes('hot'));
      expect(hotLine).toBeDefined();
      expect(hotLine!.tableLabel).toContain('hot（派生テーブル）');
      expect(hotLine!.tableLabel.match(/派生テーブル/g)?.length).toBe(1);
    });

    it('結合するテーブル欄は必須・任意と外部結合の ON を示す', () => {
      const scope = scopeSection(SAMPLE_SQL);
      expect(scope?.title).toBe('結合するテーブル');
      expect(scope?.presenceGroups?.length).toBe(2);
      expect(scope?.presenceGroups?.find((g) => g.kind === 'required')?.label).toBe('必須');
      expect(scope?.presenceGroups?.find((g) => g.kind === 'optional')?.label).toBe('任意（外部結合）');
      expect(optionalPresenceEntries(SAMPLE_SQL).every((e) => e.join?.type === 'LEFT JOIN')).toBe(true);
      expect(optionalJoinConditionTexts(SAMPLE_SQL).some((l) => l.includes('p.category_id'))).toBe(true);
      expect(lineTexts(scope).some((l) => l.includes('INNER JOIN'))).toBe(false);
    });

    it('実質 INNER JOIN でない LEFT JOIN は任意テーブルに含める', () => {
      const result = parseMySqlQuery(`
        SELECT * FROM table_a a
        LEFT JOIN table_b b ON b.a_id = a.id
      `);
      expect(result.success).toBe(true);
      if (!result.success) return;

      const { required, optional } = classifyTablePresenceRequirement(result.query);
      expect(required.map((t) => t.alias)).toEqual(['a']);
      expect(optional.map((t) => t.alias)).toEqual(['b']);
    });

    it('WHERE により実質 INNER になったテーブルは必須に含める', () => {
      const result = parseMySqlQuery(`
        SELECT * FROM table_a a
        LEFT JOIN table_b b ON b.a_id = a.id
        WHERE b.col = 1
      `);
      expect(result.success).toBe(true);
      if (!result.success) return;

      const { required, optional } = classifyTablePresenceRequirement(result.query);
      expect(required.map((t) => t.alias).sort()).toEqual(['a', 'b']);
      expect(optional).toHaveLength(0);
    });

    it('LEFT JOIN の後に RIGHT JOIN すると左側チェーンは任意になる', () => {
      const result = parseMySqlQuery(`
        SELECT *
        FROM a_table
        LEFT JOIN b_table ON a_table.id = b_table.id
        RIGHT JOIN c_table ON b_table.id = c_table.id
      `);
      expect(result.success).toBe(true);
      if (!result.success) return;

      const { required, optional } = classifyTablePresenceRequirement(result.query);
      expect(required.map((t) => t.table).sort()).toEqual(['c_table']);
      expect(optional.map((t) => t.table).sort()).toEqual(['a_table', 'b_table']);
    });

    it('RIGHT JOIN 後の WHERE 実質 INNER でも左側の必須テーブルは維持する', () => {
      const result = parseMySqlQuery(`
        SELECT *
        FROM a_table
        LEFT JOIN b_table ON a_table.id = b_table.id
        RIGHT JOIN c_table ON b_table.id = c_table.id
        WHERE b_table.id IS NOT NULL
      `);
      expect(result.success).toBe(true);
      if (!result.success) return;

      const { required, optional } = classifyTablePresenceRequirement(result.query);
      expect(required.map((t) => t.table).sort()).toEqual(['a_table', 'b_table', 'c_table']);
      expect(optional).toHaveLength(0);
    });

    it('WHERE が RIGHT JOIN の sourceId 以外の左側を参照しても必須を維持する', () => {
      const result = parseMySqlQuery(`
        SELECT *
        FROM a_table
        LEFT JOIN b_table ON a_table.id = b_table.id
        RIGHT JOIN c_table ON a_table.id = c_table.id
        WHERE a_table.id IS NOT NULL
      `);
      expect(result.success).toBe(true);
      if (!result.success) return;

      const { required, optional, effectiveInnerTableIds } = classifyTablePresenceRequirement(
        result.query,
      );
      expect(required.map((t) => t.table).sort()).toEqual(['a_table', 'c_table']);
      expect(optional.map((t) => t.table)).toEqual(['b_table']);
      expect(
        effectiveInnerTableIds.has(result.query.tables.find((t) => t.table === 'a_table')!.id),
      ).toBe(true);
    });

    it('WHERE が左側の非 sourceId を参照し ON が中間表経由でも必須チェーンを復元する', () => {
      const result = parseMySqlQuery(`
        SELECT *
        FROM a_table
        LEFT JOIN b_table ON a_table.id = b_table.id
        RIGHT JOIN c_table ON b_table.id = c_table.id
        WHERE a_table.id IS NOT NULL
      `);
      expect(result.success).toBe(true);
      if (!result.success) return;

      const { required, optional } = classifyTablePresenceRequirement(result.query);
      expect(required.map((t) => t.table).sort()).toEqual(['a_table', 'b_table', 'c_table']);
      expect(optional).toHaveLength(0);
    });

    it('RIGHT JOIN の ON が中間表経由で LEFT JOIN チェーンを遡って必須にする', () => {
      const result = parseMySqlQuery(`
        SELECT *
        FROM a_table
        LEFT JOIN b_table ON a_table.id = b_table.id
        LEFT JOIN c_table ON b_table.id = c_table.id
        RIGHT JOIN d_table ON c_table.id = d_table.id
        WHERE a_table.id IS NOT NULL
      `);
      expect(result.success).toBe(true);
      if (!result.success) return;

      const { required, optional } = classifyTablePresenceRequirement(result.query);
      expect(required.map((t) => t.table).sort()).toEqual(['a_table', 'b_table', 'c_table', 'd_table']);
      expect(optional).toHaveLength(0);
    });

    it('INNER JOIN 後の RIGHT JOIN（WHERE なし）では右側のみ必須になる', () => {
      const result = parseMySqlQuery(`
        SELECT *
        FROM a_table
        INNER JOIN b_table ON a_table.id = b_table.id
        RIGHT JOIN c_table ON b_table.id = c_table.id
      `);
      expect(result.success).toBe(true);
      if (!result.success) return;

      const { required, optional } = classifyTablePresenceRequirement(result.query);
      expect(required.map((t) => t.table)).toEqual(['c_table']);
      expect(optional.map((t) => t.table).sort()).toEqual(['a_table', 'b_table']);
    });

    it('LEFT→INNER 後の RIGHT JOIN（WHERE なし）でも左側はすべて任意になる', () => {
      const result = parseMySqlQuery(`
        SELECT *
        FROM a_table
        LEFT JOIN b_table ON a_table.id = b_table.id
        INNER JOIN c_table ON b_table.id = c_table.id
        RIGHT JOIN d_table ON c_table.id = d_table.id
      `);
      expect(result.success).toBe(true);
      if (!result.success) return;

      const { required, optional, effectiveInnerTableIds } = classifyTablePresenceRequirement(
        result.query,
      );
      expect(required.map((t) => t.table)).toEqual(['d_table']);
      expect(optional.map((t) => t.table).sort()).toEqual(['a_table', 'b_table', 'c_table']);
      expect(
        effectiveInnerTableIds.has(result.query.tables.find((t) => t.table === 'b_table')!.id),
      ).toBe(true);
    });

    // 内部結合の相手や、ON の手前の表を、必須に戻していた。乱数で作った SQL と表で、NULL になる行があることを確かめた
    it.each([
      ['カンマで続けた表', 'SELECT * FROM a LEFT JOIN b ON b.a_id = a.id, c', ['a', 'c'], ['b']],
      ['ON が任意の表を読まない INNER JOIN', 'SELECT * FROM a LEFT JOIN b ON b.a_id = a.id JOIN c ON c.k = 1', ['a', 'c'], ['b']],
      ['NULL でも成り立つ ON', 'SELECT * FROM a LEFT JOIN b ON b.a_id = a.id JOIN c ON c.k = COALESCE(b.k, 0)', ['a', 'c'], ['b']],
      ['INNER JOIN のあとの RIGHT JOIN', 'SELECT * FROM a LEFT JOIN b ON b.a_id = a.id RIGHT JOIN c ON c.k = 1', ['c'], ['a', 'b']],
      ['NULL の行を除く ON', 'SELECT * FROM a LEFT JOIN b ON b.a_id = a.id JOIN c ON c.b_id = b.id', ['a', 'b', 'c'], []],
    ])('前の外部結合で任意になった表を、あとの内部結合で必須に戻さない: %s', (_name, sql, requiredNames, optionalNames) => {
      const result = parseMySqlQuery(sql);
      if (!result.success) throw new Error(result.error.message);
      const { required, optional } = classifyTablePresenceRequirement(result.query);
      expect(required.map((t) => t.table)).toEqual(requiredNames);
      expect(optional.map((t) => t.table)).toEqual(optionalNames);
    });

    it('RIGHT JOIN のみでは右テーブルが必須・左テーブルが任意になる', () => {
      const result = parseMySqlQuery(`
        SELECT * FROM a_table RIGHT JOIN b_table ON a_table.id = b_table.id
      `);
      expect(result.success).toBe(true);
      if (!result.success) return;

      const { required, optional } = classifyTablePresenceRequirement(result.query);
      expect(required.map((t) => t.table)).toEqual(['b_table']);
      expect(optional.map((t) => t.table)).toEqual(['a_table']);
    });
  });

  it('UPDATE サンプルで更新対象と SET を含む', () => {
    const result = parseMySqlQuery(UPDATE_SAMPLE_SQL);
    expect(result.success).toBe(true);
    if (!result.success) return;

    const effect = buildQueryEffect(result.query);
    expect(effect.action).toBe('update');
    expect(effect.summary).toContain('更新');
    expect(effect.summary).toContain('users（u） など 3 テーブル');
    expect(effect.summary).not.toContain(' AS ');
    const target = effect.sections.find((s) => s.kind === 'target');
    expect(target?.title).toBe('更新対象');
    expect(lineTexts(target).some((l) => l.includes('users（u）.status'))).toBe(true);
    expect(lineTexts(target).some((l) => l.includes('order_items（oi）.shipped'))).toBe(true);
    expect(effect.sections.some((s) => s.kind === 'change' && lineTexts(s).some((l) => l.includes('inactive')))).toBe(
      true,
    );
    expect(
      effect.sections.some(
        (s) =>
          s.filterParts?.some((p) => p.root?.type === 'and') ||
          s.conditionRoot?.type === 'and',
      ),
    ).toBe(true);
  });

  it('DELETE サンプルで削除対象テーブルを示す', () => {
    const result = parseMySqlQuery(DELETE_SAMPLE_SQL);
    expect(result.success).toBe(true);
    if (!result.success) return;

    const effect = buildQueryEffect(result.query);
    expect(effect.summary).toContain('削除');
    expect(effect.summary).toContain('users（u） と order_items（oi）');
    expect(effect.summary).not.toContain(' AS ');
    const target = effect.sections.find((s) => s.kind === 'target');
    expect(target?.title).toBe('削除対象');
    expect(lineTexts(target)).toContain('users（u）');
    expect(lineTexts(target)).toContain('order_items（oi）');
    expect(effect.sections.some((s) => s.kind === 'change')).toBe(false);
  });

  it('UNION サンプルでブランチごとの効果を生成する', () => {
    const result = parseMySqlQuery(UNION_SAMPLE_SQL);
    expect(result.success).toBe(true);
    if (!result.success) return;

    const unionEffect = buildUnionQueryEffect(result.query);
    expect(unionEffect?.branches).toHaveLength(3);
    expect(unionEffect?.unionNotes.some((n) => n.includes('UNION'))).toBe(true);
    expect(unionEffect?.branches[2]?.effect.summary).toContain('guest_users');
    expect(allLeafTexts(unionEffect!.branches[2]!.effect).some((t) => /NOT EXISTS/i.test(t))).toBe(
      true,
    );
    expect(allLeafTexts(unionEffect!.branches[2]!.effect).some((t) => /^関連行が存在する/.test(t))).toBe(
      false,
    );
  });

  it('EXISTS と NOT EXISTS でラベルを区別する', () => {
    const existsResult = parseMySqlQuery(
      "SELECT id FROM users u WHERE EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id)",
    );
    expect(existsResult.success).toBe(true);
    if (!existsResult.success) return;

    const notExistsResult = parseMySqlQuery(
      "SELECT id FROM users u WHERE NOT EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id)",
    );
    expect(notExistsResult.success).toBe(true);
    if (!notExistsResult.success) return;

    const existsTexts = collectLeafTexts(buildConditionEffectTree(existsResult.query.where!));
    const notExistsTexts = collectLeafTexts(buildConditionEffectTree(notExistsResult.query.where!));

    expect(existsTexts.some((t) => /^EXISTS /i.test(t))).toBe(true);
    expect(notExistsTexts.some((t) => /^NOT EXISTS /i.test(t))).toBe(true);
  });

  describe('SELECT 修飾子・集約', () => {
    it('DISTINCT で重複行除外と対象列を説明する', () => {
      const result = parseMySqlQuery('SELECT DISTINCT u.dept, u.name FROM users u');
      expect(result.success).toBe(true);
      if (!result.success) return;

      const effect = buildQueryEffect(result.query);
      expect(effect.summary).toContain('重複行除外');
      const post = effect.sections.find((s) => s.title === '後処理');
      expect(lineTexts(post)).toEqual(['DISTINCT']);
    });

    it('LIMIT OFFSET を後処理と要約に反映する', () => {
      const result = parseMySqlQuery('SELECT id FROM t ORDER BY id LIMIT 50 OFFSET 10');
      expect(result.success).toBe(true);
      if (!result.success) return;

      expect(result.query.offset).toBe('10');
      const effect = buildQueryEffect(result.query);
      expect(effect.summary).toContain('10 行スキップ後最大 50 行');
      const post = effect.sections.find((s) => s.title === '後処理');
      expect(lineTexts(post)).toEqual(['ORDER BY id', 'LIMIT 50 OFFSET 10']);
    });

    it('LIMIT offset, count 形式を MySQL 順で要約する', () => {
      const result = parseMySqlQuery('SELECT id FROM t LIMIT 100, 120');
      expect(result.success).toBe(true);
      if (!result.success) return;

      const effect = buildQueryEffect(result.query);
      expect(effect.summary).toContain('100 行スキップ後最大 120 行');
      const post = effect.sections.find((s) => s.title === '後処理');
      expect(lineTexts(post)).toEqual(['LIMIT 100, 120']);
    });

    it('GROUP BY なしの集約関数は全体集約として説明する', () => {
      const result = parseMySqlQuery('SELECT COUNT(*) AS cnt FROM users');
      expect(result.success).toBe(true);
      if (!result.success) return;

      const effect = buildQueryEffect(result.query);
      expect(effect.summary).toContain('全体集約');
      const agg = effect.sections.find((s) => s.kind === 'aggregate');
      expect(lineTexts(agg)).toEqual(['COUNT(*) AS cnt']);
    });

    it.each(['VAR_POP(o.x)', 'BIT_XOR(o.x)', 'JSON_ARRAYAGG(o.x)', 'STDDEV_SAMP(o.x)', 'STD(o.x)', 'VARIANCE(o.x)'])(
      'GROUP BY なしの %s も全体集約として説明する',
      (column) => {
        const result = parseMySqlQuery(`SELECT ${column} FROM orders o`);
        if (!result.success) throw new Error(result.error.message);

        expect(buildQueryEffect(result.query).summary).toContain('全体集約');
        const agg = buildQueryEffect(result.query, 'japanese').sections.find((s) => s.kind === 'aggregate');
        expect(lineTexts(agg)).toEqual(['集約関数のみ — 全体を1グループとして計算（結果は最大1行）']);
      },
    );

    // OVER の付く集約はウィンドウ関数で、行をまとめずに各行へ値を付ける。文字列の中の SUM( は関数ではない
    it.each([
      'SUM(o.x) OVER () AS s',
      'COUNT(*) OVER (PARTITION BY o.k) AS c',
      'SUM(o.x) OVER w AS s',
      "'SUM(x)' AS s",
    ])('%s だけを選ぶ SELECT は全体集約と説明しない', (column) => {
      const window = column.includes('OVER w') ? ' WINDOW w AS (PARTITION BY o.k)' : '';
      const result = parseMySqlQuery(`SELECT ${column} FROM orders o${window}`);
      if (!result.success) throw new Error(result.error.message);

      for (const mode of ['sql', 'japanese'] as const) {
        const effect = buildQueryEffect(result.query, mode);
        expect(effect.summary).not.toContain('集約');
        expect(effect.sections.find((s) => s.kind === 'aggregate')).toBeUndefined();
      }
    });

    it('COUNT(DISTINCT ...) を集約セクションで説明する', () => {
      const result = parseMySqlQuery('SELECT dept, COUNT(DISTINCT user_id) AS uu FROM users GROUP BY dept');
      expect(result.success).toBe(true);
      if (!result.success) return;

      const effect = buildQueryEffect(result.query);
      const agg = effect.sections.find((s) => s.kind === 'aggregate');
      expect(lineTexts(agg)).toEqual([
        'GROUP BY',
        'dept',
        'COUNT(DISTINCT user_id) AS uu',
      ]);
    });
  });

  it('buildConditionEffectTree が AND 配下を入れ子にする', () => {
    const result = parseMySqlQuery('SELECT * FROM t WHERE a = 1 AND b = 2');
    expect(result.success).toBe(true);
    if (!result.success || !result.query.where) return;

    const tree = buildConditionEffectTree(result.query.where);
    expect(tree.type).toBe('and');
    expect(tree.children).toHaveLength(2);
    expect(collectLeafTexts(tree)).toHaveLength(2);
  });

  it('buildConditionEffectTree が OR グループを保持する', () => {
    const result = parseMySqlQuery("SELECT * FROM t WHERE x = 1 OR y = 2 OR z = 3");
    expect(result.success).toBe(true);
    if (!result.success || !result.query.where) return;

    const tree = buildConditionEffectTree(result.query.where);
    expect(tree.type).toBe('or');
    expect(collectLeafTexts(tree)).toHaveLength(3);
  });

  it('buildConditionEffectTree が AND 内の OR を入れ子にする', () => {
    const result = parseMySqlQuery('SELECT * FROM t WHERE a = 1 AND (b = 2 OR c = 3)');
    expect(result.success).toBe(true);
    if (!result.success || !result.query.where) return;

    const tree = buildConditionEffectTree(result.query.where);
    expect(tree.type).toBe('and');
    expect(tree.children?.some((c) => c.type === 'or')).toBe(true);
  });

  describe('直近修正の回帰', () => {
    function sectionIndex(effect: ReturnType<typeof buildQueryEffect>, kind: string): number {
      return effect.sections.findIndex((s) => s.kind === kind);
    }

    it('行の絞り込みは結合条件と WHERE を分けて持つ', () => {
      const section = filterSection(SAMPLE_SQL);
      expect(section?.title).toBe('行の絞り込み');
      expect(section?.filterParts?.map((p) => p.label)).toEqual(['結合条件', 'WHERE']);
    });

    it('結合条件は JOIN 種別と ON 句を行分けし ON 内の AND/OR をツリー表示する', () => {
      const joins = joinFilterNodes(SAMPLE_SQL);
      expect(joins.length).toBeGreaterThanOrEqual(4);

      const ordersJoin = joins.find((n) =>
        collectLeafTexts(n.children![0]!).some((l) => l.includes('o.user_id = u.id')),
      );
      expect(ordersJoin?.type).toBe('join');
      expect(ordersJoin?.label).toBe('INNER JOIN');
      expect(ordersJoin?.children?.[0]?.type).toBe('leaf');
      expect(collectLeafTexts(ordersJoin!.children![0]!)).toEqual(['o.user_id = u.id']);

      const productsJoin = joins.find((n) =>
        collectLeafTexts(n.children![0]!).some((l) => l.includes('p.id = oi.product_id')),
      );
      expect(productsJoin?.label).toBe('INNER JOIN');
      const productsOn = productsJoin!.children![0]!;
      expect(productsOn.type).toBe('and');
      expect(productsOn.children?.some((c) => c.type === 'or')).toBe(true);
      expect(collectLeafTexts(productsOn).some((l) => l.includes("p.status = 'active'"))).toBe(true);
      expect(collectLeafTexts(productsOn).some((l) => l.includes('p.clearance = 1'))).toBe(true);

      const wherePart = filterSection(SAMPLE_SQL)?.filterParts?.find((p) => p.label === 'WHERE');
      expect(wherePart?.root.type).toBe('and');
      expect(wherePart?.root.children?.some((c) => c.type === 'or')).toBe(true);
    });

    it('SELECT のセクション順は 表示対象 → 結合するテーブル → 行の絞り込み', () => {
      const result = parseMySqlQuery(SAMPLE_SQL);
      expect(result.success).toBe(true);
      if (!result.success) return;

      const effect = buildQueryEffect(result.query);
      const kinds = effect.sections.map((s) => `${s.kind}:${s.title ?? ''}`);

      expect(kinds[0]).toBe('target:表示対象');
      expect(kinds[1]).toBe('scope:結合するテーブル');
      expect(sectionIndex(effect, 'target')).toBeLessThan(sectionIndex(effect, 'scope'));
      expect(sectionIndex(effect, 'scope')).toBeLessThan(sectionIndex(effect, 'filter'));
    });

    it('UPDATE / DELETE も操作対象セクションが先頭に来る', () => {
      const update = parseMySqlQuery(UPDATE_SAMPLE_SQL);
      const del = parseMySqlQuery(DELETE_SAMPLE_SQL);
      expect(update.success && del.success).toBe(true);
      if (!update.success || !del.success) return;

      const updateEffect = buildQueryEffect(update.query);
      const deleteEffect = buildQueryEffect(del.query);

      expect(updateEffect.sections[0]?.kind).toBe('target');
      expect(updateEffect.sections[0]?.title).toBe('更新対象');
      expect(updateEffect.sections.find((s) => s.kind === 'scope')?.title).toBe('結合するテーブル');

      expect(deleteEffect.sections[0]?.kind).toBe('target');
      expect(deleteEffect.sections[0]?.title).toBe('削除対象');
      expect(deleteEffect.sections.some((s) => s.title === '対象の範囲')).toBe(false);
    });

    it('要約行のテーブル表記は SELECT / UPDATE / DELETE で users（u）形式に統一される', () => {
      const selectResult = parseMySqlQuery(SAMPLE_SQL);
      const updateResult = parseMySqlQuery(UPDATE_SAMPLE_SQL);
      const deleteResult = parseMySqlQuery(DELETE_SAMPLE_SQL);
      expect(selectResult.success && updateResult.success && deleteResult.success).toBe(true);
      if (!selectResult.success || !updateResult.success || !deleteResult.success) return;

      const select = buildQueryEffect(selectResult.query);
      const update = buildQueryEffect(updateResult.query);
      const del = buildQueryEffect(deleteResult.query);

      expect(select.summary).toContain('users（u）');
      expect(update.summary).toContain('users（u）');
      expect(del.summary).toContain('users（u）');
      expect(select.summary).not.toContain(' AS ');
      expect(update.summary).not.toContain(' AS ');
      expect(del.summary).not.toContain(' AS ');
    });

    it('エイリアス解決 ON でも要約・表示対象・レコード必須欄は併記形式を維持する', () => {
      const raw = parseMySqlQuery(SAMPLE_SQL);
      expect(raw.success).toBe(true);
      if (!raw.success) return;

      const resolvedQuery = applyAliasResolution(raw.query, true);
      const unresolvedEffect = buildQueryEffect(raw.query);
      const resolvedEffect = buildQueryEffect(resolvedQuery);

      expect(unresolvedEffect.summary).toContain('users（u）');
      expect(resolvedEffect.summary).toContain('users（u）');

      const unresolvedTarget = lineTexts(unresolvedEffect.sections.find((s) => s.kind === 'target'));
      const resolvedTarget = lineTexts(resolvedEffect.sections.find((s) => s.kind === 'target'));
      expect(unresolvedTarget.some((l) => l.includes('users（u）.id'))).toBe(true);
      expect(resolvedTarget.some((l) => l.includes('users（u）.id'))).toBe(true);

      const required = (effect: ReturnType<typeof buildQueryEffect>) =>
        effect.sections
          .find((s) => s.kind === 'scope')
          ?.presenceGroups?.find((g) => g.kind === 'required')
          ?.entries.map((e) => e.tableLabel) ?? [];

      expect(required(unresolvedEffect)).toContain('users（u）');
      expect(required(resolvedEffect)).toContain('users（u）');
    });

    it('JOIN がない SELECT は scope タイトルを対象テーブルにする', () => {
      const result = parseMySqlQuery("SELECT id, name FROM users WHERE status = 'active'");
      expect(result.success).toBe(true);
      if (!result.success) return;

      const scope = buildQueryEffect(result.query).sections.find((s) => s.kind === 'scope');
      expect(scope?.title).toBe('対象テーブル');
      expect(scope?.lines?.some((l) => l.text.includes('users'))).toBe(true);
      expect(scope?.presenceGroups).toBeUndefined();
    });

    it('結合するテーブルの必須欄に実質 INNER JOIN 表記と派生テーブル単一表記を維持する', () => {
      const scope = scopeSection(SAMPLE_SQL);
      const required = scope?.presenceGroups?.find((g) => g.kind === 'required');

      expect(
        required?.entries.some((e) => e.tableLabel.includes('order_items（oi）（実質 INNER JOIN）')),
      ).toBe(true);

      const hot = required?.entries.find((e) => e.tableLabel.includes('hot'));
      expect(hot?.tableLabel).toContain('hot（派生テーブル）');
      expect(hot?.tableLabel.match(/派生テーブル/g)?.length).toBe(1);
    });

    it('WHERE の NOT EXISTS ラベルが EXISTS と混同しない', () => {
      const result = parseMySqlQuery(`
        SELECT id FROM guest_users g
        WHERE g.trial_ends_at < NOW()
          AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.user_id = g.id)
      `);
      expect(result.success).toBe(true);
      if (!result.success) return;

      const texts = collectLeafTexts(buildConditionEffectTree(result.query.where!));
      expect(texts.some((t) => /^NOT EXISTS /i.test(t))).toBe(true);
      expect(texts.some((t) => /^EXISTS /i.test(t) && !/^NOT EXISTS /i.test(t))).toBe(false);
    });
  });

  describe('japanese モード（作用説明タブ）', () => {
    it('検索範囲に JOIN を日本語文章で説明し、結合条件セクションは出さない', () => {
      const result = parseMySqlQuery(SAMPLE_SQL);
      expect(result.success).toBe(true);
      if (!result.success) return;

      const effect = buildQueryEffect(result.query, 'japanese');
      const scope = effect.sections.find((s) => s.kind === 'scope');
      expect(scope?.title).toBe('検索範囲');
      expect(lineTexts(scope).some((l) => l.includes('を起点に行の組み合わせを構成'))).toBe(true);
      expect(lineTexts(scope).some((l) => /を INNER JOIN — 結合条件「/.test(l))).toBe(true);
      expect(lineTexts(scope).some((l) => /を LEFT JOIN — 結合条件「/.test(l))).toBe(true);

      const required = scope?.presenceGroups?.find((g) => g.kind === 'required');
      const optional = scope?.presenceGroups?.find((g) => g.kind === 'optional');
      expect(required?.label).toBe('レコード必須');
      expect(optional?.label).toBe('レコード任意（外部結合）');
      expect(optional?.entries.every((e) => !e.join)).toBe(true);

      const filter = effect.sections.find((s) => s.kind === 'filter');
      expect(filter?.title).toBe('行の絞り込み（WHERE）');
      expect(filter?.filterParts).toBeUndefined();
      expect(filter?.conditionRoot).toBeDefined();
    });

    it('条件・集約・後処理を自然言語で説明する', () => {
      const result = parseMySqlQuery(
        "SELECT dept, COUNT(*) FROM users WHERE name LIKE '%a%' GROUP BY dept ORDER BY dept LIMIT 10",
      );
      expect(result.success).toBe(true);
      if (!result.success) return;

      const effect = buildQueryEffect(result.query, 'japanese');
      const filter = effect.sections.find((s) => s.kind === 'filter');
      expect(collectLeafTexts(filter!.conditionRoot!).some((t) => t.startsWith('パターン一致 —'))).toBe(
        true,
      );

      const agg = effect.sections.find((s) => s.kind === 'aggregate');
      expect(lineTexts(agg).some((l) => l.includes('ごとに集約'))).toBe(true);

      const post = effect.sections.find((s) => s.title === '後処理');
      expect(lineTexts(post).some((l) => l.includes('並び順'))).toBe(true);
      expect(lineTexts(post).some((l) => l.includes('件数上限'))).toBe(true);
    });

    it('EXISTS / IN を日本語フレーズ付きで説明する', () => {
      const result = parseMySqlQuery(
        'SELECT id FROM users u WHERE EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id) AND u.id IN (SELECT user_id FROM admins)',
      );
      expect(result.success).toBe(true);
      if (!result.success) return;

      const tree = buildConditionEffectTree(result.query.where!, 'japanese');
      const texts = collectLeafTexts(tree);
      expect(texts.some((t) => t.startsWith('別の SELECT が返した値のどれかと一致 —'))).toBe(true);
      expect(texts.some((t) => t.startsWith('関連行が存在するものだけ —'))).toBe(true);
    });

    it('IN (リテラル) と NOT IN を平易な日本語で説明する', () => {
      const inLiteral = parseMySqlQuery("SELECT id FROM users WHERE status IN ('active', 'pending')");
      const notInLiteral = parseMySqlQuery('SELECT id FROM users WHERE id NOT IN (1, 2, 3)');
      expect(inLiteral.success && notInLiteral.success).toBe(true);
      if (!inLiteral.success || !notInLiteral.success) return;

      const inTexts = collectLeafTexts(
        buildConditionEffectTree(inLiteral.query.where!, 'japanese'),
      );
      const notInTexts = collectLeafTexts(
        buildConditionEffectTree(notInLiteral.query.where!, 'japanese'),
      );
      expect(inTexts.some((t) => t.startsWith('次の値のどれかと一致 —'))).toBe(true);
      expect(notInTexts.some((t) => t.startsWith('次の値のどれとも一致しない —'))).toBe(true);
    });

    // 否定を見ずに「範囲内」と書くと、逆の意味の説明になる。NOT LIKE も LIKE と言い方をそろえる
    it.each([
      ['u.a BETWEEN 1 AND 5', '範囲内 — u.a BETWEEN 1 AND 5'],
      ['u.a NOT BETWEEN 1 AND 5', '範囲外 — u.a NOT BETWEEN 1 AND 5'],
      ["u.n LIKE 'a%'", "パターン一致 — u.n LIKE 'a%'"],
      ["u.n NOT LIKE 'a%'", "パターンに一致しない — u.n NOT LIKE 'a%'"],
    ])('%s の説明を否定に合わせる', (condition, expected) => {
      const result = parseMySqlQuery(`SELECT u.id FROM users u WHERE ${condition}`);
      if (!result.success) throw new Error(result.error.message);
      expect(collectLeafTexts(buildConditionEffectTree(result.query.where!, 'japanese'))).toEqual([expected]);
    });
  });
});

describe('作用説明の要約文', () => {
  const summaryOf = (sql: string): string => {
    const result = parseMySqlQuery(sql);
    if (!result.success) throw new Error(result.error.message);
    return buildQueryEffect(result.query).summary;
  };

  // テーブル名に「行」を直接つないで「users行」「users、WHERE 条件を満たす行」と書いていた
  it.each([
    ['SELECT a FROM users', 'users の行が結果として表示される'],
    ['SELECT a FROM users WHERE b = 1', 'users のうち、WHERE 条件を満たす行が結果として表示される'],
    ['SELECT a FROM users u', 'users（u） の行が結果として表示される'],
    ['SELECT a FROM t1, t2, t3', 't1 など 3 テーブルの組み合わせの行が結果として表示される'],
    ['UPDATE users SET a = 1 WHERE b = 2 LIMIT 3', 'users のうち、WHERE 条件を満たす行が更新される — 最大 3 行'],
    ['DELETE FROM users', 'users の行が削除される'],
    ['SELECT 1', '式の値が 1 行の結果として表示される'],
    ['WITH c AS (SELECT a FROM t) SELECT a FROM c', 'c（CTE） の行が結果として表示される'],
  ])('%s', (sql, expected) => {
    expect(summaryOf(sql)).toBe(expected);
  });
});

describe('対象テーブル欄の別名', () => {
  it.each([
    ['SELECT x.a FROM users AS x', 'users（x） の行'],
    ['UPDATE users x SET x.a = 1', 'users（x） の行'],
    ['DELETE x FROM users AS x WHERE x.a = 1', 'users（x） の行'],
    ['SELECT a FROM db.users', 'db.users の行'],
    // 別名が CTE の名前と同じでも、データベース名を付けた表と同じく、読むのは実テーブル
    ['WITH c AS (SELECT 1 AS id) SELECT c.id FROM orders c', 'orders（c） の行'],
    ['WITH c AS (SELECT 1 AS id) SELECT id FROM db.c', 'db.c の行'],
  ])('要約と同じ表記にする: %s', (sql, expected) => {
    expect(scopeLines(sql).filter((line) => !line.includes('WITH で定義'))).toEqual([expected]);
  });

  it('日本語の説明の起点も同じ表記にする', () => {
    const result = parseMySqlQuery('SELECT x.a FROM users x JOIN orders o ON o.uid = x.id');
    if (!result.success) throw new Error(result.error.message);
    const scope = buildQueryEffect(result.query, 'japanese').sections.find((s) => s.kind === 'scope');
    expect(lineTexts(scope)[0]).toBe('users（x） を起点に行の組み合わせを構成');
  });
});

describe('WITH と WINDOW 句', () => {
  it.each([
    'WITH c AS (SELECT id FROM o) UPDATE t SET a = 1 WHERE id IN (SELECT id FROM c)',
    'WITH c AS (SELECT id FROM o) DELETE FROM t WHERE id IN (SELECT id FROM c)',
    'WITH c AS (SELECT id FROM o) UPDATE t JOIN c ON c.id = t.id SET t.a = 1',
  ])('UPDATE と DELETE の WITH も説明する: %s', (sql) => {
    expect(scopeLines(sql)).toContain('c（CTE）— WITH で定義された一時結果セット');
  });

  it('OVER w の計算の範囲を決める WINDOW 句を、表示対象に出す', () => {
    const result = parseMySqlQuery('SELECT a, SUM(b) OVER w AS s FROM t WINDOW w AS (PARTITION BY c ORDER BY id ROWS 1 PRECEDING), v AS ()');
    if (!result.success) throw new Error(result.error.message);
    const target = buildQueryEffect(result.query).sections.find((s) => s.kind === 'target');
    expect(lineTexts(target)).toEqual([
      'a',
      'SUM(b) OVER w AS s',
      'WINDOW w AS (PARTITION BY c ORDER BY id ROWS 1 PRECEDING)',
      'WINDOW v AS ()',
    ]);
  });
});

describe('GROUP BY の無い HAVING', () => {
  const sectionsOf = (sql: string) => {
    const result = parseMySqlQuery(sql);
    if (!result.success) throw new Error(result.error.message);
    return buildQueryEffect(result.query, 'japanese');
  };

  it('集約が無くても、HAVING の条件を出す', () => {
    const effect = sectionsOf('SELECT a FROM t HAVING a > 1');
    expect(effect.sections.map((s) => s.title)).toContain('HAVING 条件（集約が無いので、1 行ずつ絞り込む）');
    expect(effect.summary).not.toContain('全体集約');
  });

  it('HAVING だけに集約関数があるときも、全体を 1 グループとして説明する', () => {
    const effect = sectionsOf('SELECT 1 FROM t HAVING COUNT(*) > 1');
    expect(effect.summary).toContain('全体集約');
    expect(lineTexts(effect.sections.find((s) => s.title === '集約'))[0]).toContain('全体を1グループとして計算');
  });
});

describe('UNION 全体の ORDER BY / LIMIT', () => {
  it('括弧の無い最後のブランチに書いた LIMIT を、そのブランチだけの絞り込みとして説明しない', () => {
    const result = parseMySqlQuery('SELECT a FROM t UNION SELECT b FROM u UNION ALL SELECT c FROM v ORDER BY 1 LIMIT 3');
    if (!result.success) throw new Error(result.error.message);
    const unionEffect = buildUnionQueryEffect(result.query);
    expect(unionEffect?.branches[2]?.effect.summary).toBe('v の行が結果として表示される');
    expect(result.query.unionTail?.limit).toBe('3');
  });
});

describe('集合演算の説明', () => {
  const notesOf = (sql: string): string[] => {
    const result = parseMySqlQuery(sql);
    if (!result.success) throw new Error(result.error.message);
    return buildUnionQueryEffect(result.query)?.unionNotes ?? [];
  };

  // EXCEPT と INTERSECT を「縦に連結」と説明すると、行を除く・絞る演算が行を足す演算に見える
  it.each([
    ['SELECT a.x FROM a EXCEPT SELECT b.x FROM b', 'EXCEPT — 前の結果から、この SELECT の結果にもある行を除く（残った行の重複は1行にまとめる）'],
    ['SELECT a.x FROM a INTERSECT SELECT b.x FROM b', 'INTERSECT — 前の結果とこの SELECT の結果の両方にある行だけを残す（重複は1行にまとめる）'],
    ['SELECT a.x FROM a EXCEPT DISTINCT SELECT b.x FROM b', 'EXCEPT — 前の結果から、この SELECT の結果にもある行を除く（残った行の重複は1行にまとめる）'],
    ['(SELECT a.x FROM a) except /* c */  all (SELECT b.x FROM b)', 'EXCEPT ALL — 前の結果から、この SELECT の結果にもある行を 1 行につき 1 行ずつ除く（同じ行が前に 3 行、この SELECT に 1 行あれば、2 行残る）'],
    ["SELECT 'EXCEPT ALL' FROM a INTERSECT ALL SELECT b.x FROM b", 'INTERSECT ALL — 前の結果とこの SELECT の結果の両方にある行だけを残す（同じ行は、前とこの SELECT のうち少ないほうの行数だけ残る）'],
  ])('%s', (sql, expected) => {
    expect(notesOf(sql)).toEqual([expected]);
  });

  it('INTERSECT とほかの集合演算を混ぜたときは、INTERSECT を先に計算すると書く', () => {
    const notes = notesOf('SELECT a.x FROM a UNION SELECT b.x FROM b INTERSECT SELECT c.x FROM c');
    expect(notes[0]).toMatch(/^UNION — /);
    expect(notes[1]).toMatch(/^INTERSECT — /);
    expect(notes[2]).toBe('INTERSECT は、括弧が無ければ UNION と EXCEPT より先に計算される');
  });

  it('UNION と UNION ALL を混ぜたときは、それぞれを説明し、順序の注記は付けない', () => {
    const notes = notesOf('SELECT a.x FROM a UNION SELECT b.x FROM b UNION ALL SELECT c.x FROM c');
    expect(notes).toHaveLength(2);
    expect(notes.every((n) => !n.includes('先に計算'))).toBe(true);
  });
});

describe('schema 付きの表の名前', () => {
  it('列・要約・結合の説明でも、対象テーブルの欄と同じく schema を書く', () => {
    const plain = parseMySqlQuery('SELECT sch.tab.k FROM sch.tab WHERE sch.tab.k = 1');
    if (!plain.success) throw new Error(plain.error.message);
    expect(plain.query.columns[0]?.expression).toBe('sch.tab.k');
    expect(buildQueryEffect(plain.query, 'japanese').summary).toBe('sch.tab のうち、WHERE 条件を満たす行が結果として表示される');

    const joined = parseMySqlQuery('SELECT t.k FROM sch.tab t LEFT JOIN sch.u x ON x.k = t.k WHERE x.v > 0');
    if (!joined.success) throw new Error(joined.error.message);
    const effect = buildQueryEffect(joined.query, 'japanese');
    expect(effect.summary.startsWith('sch.tab（t） と sch.u（x）')).toBe(true);
    expect(effect.sections.flatMap((s) => s.lines ?? []).some((l) => l.text.includes('SQL 上は LEFT JOIN（sch.u（x） が無い行も'))).toBe(true);
  });
});

describe('集合演算の結果全体に掛かる後処理', () => {
  it('結果全体の ORDER BY と件数の上限を、各ブランチとは別に出す', () => {
    const parsed = parseMySqlQuery('SELECT DISTINCT x FROM t1 UNION ALL SELECT y FROM t2 ORDER BY 1 DESC LIMIT 3');
    if (!parsed.success) throw new Error(parsed.error.message);
    const effect = buildUnionQueryEffect(parsed.query, 'japanese');
    // 集合演算の結果の列の位置は、最初のブランチの SELECT の列で数える
    expect(effect?.wholeResult?.lines?.map((l) => l.text)).toEqual(['並び順 — 1 DESC（SELECT の 1 列目: x）', '件数上限 — 最大 3 行']);
    expect(effect?.branches.every((b) => !b.effect.summary.includes('最大'))).toBe(true);
  });

  it('結果全体の後処理が無ければ出さない', () => {
    const parsed = parseMySqlQuery('SELECT x FROM t1 UNION SELECT y FROM t2');
    if (!parsed.success) throw new Error(parsed.error.message);
    expect(buildUnionQueryEffect(parsed.query, 'japanese')?.wholeResult).toBeNull();
  });
});

describe('NOT IN の相手の NULL', () => {
  const leafText = (where: string): string => {
    const parsed = parseMySqlQuery(`SELECT t.id FROM t WHERE ${where}`);
    if (!parsed.success) throw new Error(parsed.error.message);
    const filter = buildQueryEffect(parsed.query, 'japanese').sections.find((s) => s.kind === 'filter');
    return filter?.conditionRoot?.text ?? filter?.conditionRoot?.label ?? '';
  };

  it('サブクエリの NOT IN には、NULL があるとどの行も残らないことを書き添える', () => {
    expect(leafText('t.id NOT IN (SELECT u.t_id FROM u)')).toContain('NULL が 1 つでもあると、どの行も残らない');
    expect(leafText('t.id IN (SELECT u.t_id FROM u)')).not.toContain('NULL');
  });

  it('値の一覧に NULL を書いた NOT IN は、どの行も残らないと書く', () => {
    expect(leafText('t.id NOT IN (1, NULL)')).toContain('一覧に NULL があるので、どの行も残らない');
    expect(leafText("t.id NOT IN (1, 'NULL')")).not.toContain('どの行も残らない');
    expect(leafText('t.id IN (1, NULL)')).not.toContain('どの行も残らない');
  });
});

describe('NULL との比較', () => {
  const leafText = (where: string): string => {
    const parsed = parseMySqlQuery(`SELECT t.id FROM t WHERE ${where}`);
    if (!parsed.success) throw new Error(parsed.error.message);
    const filter = buildQueryEffect(parsed.query, 'japanese').sections.find((s) => s.kind === 'filter');
    return filter?.conditionRoot?.text ?? filter?.conditionRoot?.label ?? '';
  };

  it('= NULL や <> NULL は真にならないことと、IS NULL で調べることを書き添える', () => {
    expect(leafText('t.a = NULL')).toContain('NULL と比べた結果は真にならない');
    expect(leafText('NULL <> t.a')).toContain('IS NULL / IS NOT NULL で調べる');
    expect(leafText('t.a IS NULL')).not.toContain('真にならない');
    expect(leafText("t.a = 'NULL'")).not.toContain('真にならない');
  });
});

describe('NOT IN の一覧の中の関数の NULL', () => {
  const leafText = (where: string): string => {
    const parsed = parseMySqlQuery(`SELECT t.id FROM t WHERE ${where}`);
    if (!parsed.success) throw new Error(parsed.error.message);
    const filter = buildQueryEffect(parsed.query, 'japanese').sections.find((s) => s.kind === 'filter');
    return filter?.conditionRoot?.text ?? filter?.conditionRoot?.label ?? '';
  };

  it('関数の引数の NULL は一覧の値ではないので、どの行も残らないとは書かない', () => {
    expect(leafText('t.id NOT IN (IFNULL(t.a, NULL), 2)')).not.toContain('どの行も残らない');
    expect(leafText('t.id NOT IN (2, IFNULL(t.a, NULL))')).not.toContain('どの行も残らない');
    expect(leafText('t.id NOT IN (1, NULL, IFNULL(t.a, 1))')).toContain('一覧に NULL があるので');
  });
});

describe('小計の行を作る GROUP BY・BINARY・LATERAL', () => {
  const effectLines = (sql: string, mode: 'sql' | 'japanese' = 'japanese') => {
    const parsed = parseMySqlQuery(sql);
    if (!parsed.success) throw new Error(parsed.error.message);
    return buildQueryEffect(parsed.query, mode).sections.flatMap((s) => s.lines ?? []).map((l) => l.text);
  };

  it('WITH ROLLUP は、小計と総計の行が加わると書く', () => {
    expect(effectLines('SELECT u.d, COUNT(*) FROM users u GROUP BY u.d WITH ROLLUP')).toContain('WITH ROLLUP — 小計と総計の行も加わる');
    expect(effectLines('SELECT u.d, COUNT(*) FROM users u GROUP BY u.d WITH ROLLUP', 'sql')).toContain('WITH ROLLUP');
  });

  it('BINARY 演算子は、大文字にして空白を挟んで表示する（文字セットの指定 _binary はそのまま）', () => {
    const parsed = parseMySqlQuery("SELECT u.id FROM users u WHERE u.code LIKE BINARY 'A%' AND u.n = _binary'x'");
    if (!parsed.success) throw new Error(parsed.error.message);
    expect(parsed.query.where?.children?.map((c) => c.label)).toEqual(["u.code LIKE BINARY 'A%'", "u.n = _binary'x'"]);
  });

  it('_binary 以外の文字セットの指定子も値として読み、書いたとおりに表示する（列と別名に読まない）', () => {
    const parsed = parseMySqlQuery(
      "SELECT _utf8mb4 'abc' AS x, _latin1'a', _utf8mb4 X'41', _ascii 0x41 FROM users u WHERE u.n = _UTF8 /* c */ 'b'",
    );
    if (!parsed.success) throw new Error(parsed.error.message);
    expect(parsed.query.columns.map((c) => [c.expression, c.alias])).toEqual([
      ["_utf8mb4'abc'", 'x'],
      ["_latin1'a'", undefined],
      ["_utf8mb4 X'41'", undefined],
      ['_ascii 0x41', undefined],
    ]);
    expect(parsed.query.where?.label).toBe("u.n = _UTF8'b'");
  });

  it('文字セットに無い名前の _foo と、バッククォートで囲んだ名前は、これまでどおり列として読む', () => {
    const parsed = parseMySqlQuery("SELECT _foo 'a', `_utf8mb4` 'b' FROM users u");
    if (!parsed.success) throw new Error(parsed.error.message);
    expect(parsed.query.columns.map((c) => [c.expression, c.alias])).toEqual([
      ['_foo', 'a'],
      ['_utf8mb4', 'b'],
    ]);
  });

  // 1e3 を列の名前と読み、桁の多い小数を JavaScript の数に直して、違う値を表示していた
  it.each([
    ['1e3', '1e3'],
    ['a*1E+3', 'a * 1E+3'],
    ['1.', '1.'],
    ['0.12345678901234567890', '0.12345678901234567890'],
    ['a - 12345678901234567.89', 'a - 12345678901234567.89'],
    ['-9007199254740993', '- 9007199254740993'],
    ['18446744073709551615', '18446744073709551615'],
    ['1.50', '1.50'],
    ['1.5e-3', '1.5e-3'],
    ['u.1e3', 'u.`1e3`'],
    ["'1e3'", "'1e3'"],
  ])('数 %s を、書いた値のまま表示する', (expression, expected) => {
    const parsed = parseMySqlQuery(`SELECT ${expression} AS v FROM users u LIMIT 18446744073709551615`);
    if (!parsed.success) throw new Error(parsed.error.message);
    expect(parsed.query.columns.map((c) => c.expression)).toEqual([expected]);
  });

  it('0b1010 はビットの値として表示する（0B1010 は MySQL でも列の名前）', () => {
    const parsed = parseMySqlQuery('SELECT 0b1010 AS v, 0B11 FROM users u WHERE u.flags = 0b1');
    if (!parsed.success) throw new Error(parsed.error.message);
    expect(parsed.query.columns.map((c) => c.expression)).toEqual(['0b1010', '`0B11`']);
    expect(parsed.query.where?.label).toBe('u.flags = 0b1');
  });

  it('文字列の後ろの COLLATE を表示から落とさない', () => {
    const parsed = parseMySqlQuery(
      "SELECT 'a' COLLATE utf8mb4_bin AS x, _utf8mb4'b' COLLATE utf8mb4_bin FROM users u WHERE u.n = \"c\" COLLATE utf8mb4_bin",
    );
    if (!parsed.success) throw new Error(parsed.error.message);
    expect(parsed.query.columns.map((c) => c.expression)).toEqual(["'a' COLLATE utf8mb4_bin", "_utf8mb4'b' COLLATE utf8mb4_bin"]);
    expect(parsed.query.where?.label).toBe('u.n = "c" COLLATE utf8mb4_bin');
  });

  it('LATERAL の派生テーブルは、直積ではなく前の表の行ごとに作り直すと書く', () => {
    const sql = 'SELECT u.id FROM users u, LATERAL (SELECT o.id FROM orders o WHERE o.user_id = u.id LIMIT 1) x';
    expect(effectLines(sql).some((t) => t.startsWith('u の行ごとに x（派生テーブル） を作り直して組み合わせる'))).toBe(true);
    expect(effectLines(sql, 'sql').some((t) => t.startsWith('LATERAL — u の行ごとに'))).toBe(true);
    expect(effectLines('SELECT u.id FROM users u, (SELECT 1 y) x').some((t) => t.includes('直積'))).toBe(true);
  });
});

describe('列の位置', () => {
  it('ORDER BY と GROUP BY の列の位置は、SELECT の何列目かを書き添える', () => {
    const parsed = parseMySqlQuery('SELECT u.dept_id, COUNT(*) c FROM users u GROUP BY 1 ORDER BY 2 DESC, 1 + 0');
    if (!parsed.success) throw new Error(parsed.error.message);
    const texts = buildQueryEffect(parsed.query, 'japanese').sections.flatMap((s) => s.lines ?? []).map((l) => l.text);
    expect(texts).toContain('並び順 — 2 DESC（SELECT の 2 列目: c）, 1 + 0');
    expect(texts).toContain('1（SELECT の 1 列目: u.dept_id） ごとに集約 — 1グループ = 結果の1行');
  });
});

describe('行ロックの指定', () => {
  const effectTexts = (sql: string) => {
    const parsed = parseMySqlQuery(sql);
    if (!parsed.success) throw new Error(parsed.error.message);
    return buildQueryEffect(parsed.query, 'japanese').sections.flatMap((s) => s.lines ?? []).map((l) => l.text);
  };

  it('FOR UPDATE と LOCK IN SHARE MODE は行をロックすると書き、SKIP LOCKED も説明する', () => {
    expect(effectTexts('SELECT u.id FROM users u WHERE u.a = 1 FOR UPDATE SKIP LOCKED')).toEqual(
      expect.arrayContaining([
        '行ロック（FOR UPDATE SKIP LOCKED） — 選んだ行は、トランザクションが終わるまでほかのセッションがロックも更新もできない',
        'SKIP LOCKED — ほかのトランザクションがロックしている行は、結果に入れずに飛ばす',
      ]),
    );
    expect(effectTexts('SELECT u.id FROM users u lock in share mode')).toContain(
      '共有ロック（LOCK IN SHARE MODE） — 読んだ行は、トランザクションが終わるまでほかのセッションが変更できない',
    );
  });

  it('FOR SHARE と OF 表の名前も読み、OF は表の行だけをロックすると書く', () => {
    expect(effectTexts('SELECT u.id FROM users u FOR SHARE SKIP LOCKED')).toEqual(
      expect.arrayContaining([
        '共有ロック（FOR SHARE SKIP LOCKED） — 読んだ行は、トランザクションが終わるまでほかのセッションが変更できない',
        'SKIP LOCKED — ほかのトランザクションがロックしている行は、結果に入れずに飛ばす',
      ]),
    );
    expect(effectTexts('SELECT * FROM users u JOIN orders o ON o.user_id = u.id FOR UPDATE OF u, o NOWAIT')).toEqual(
      expect.arrayContaining([
        'OF u, o — 指定した表の行だけをロックする',
        'NOWAIT — ロックできない行があれば、待たずにエラーにする',
      ]),
    );
  });

  it('行ロックの行は、SQL の中の指定を指す（後ろのコメントと ; は含めない）', () => {
    const sql = '  SELECT u.id FROM users u WHERE u.a = 1\nFOR   UPDATE /* x */ ;';
    const parsed = parseMySqlQuery(sql);
    if (!parsed.success) throw new Error(parsed.error.message);
    const line = buildQueryEffect(parsed.query, 'japanese')
      .sections.flatMap((s) => s.lines ?? [])
      .find((l) => l.text.startsWith('行ロック'));
    expect(line?.text).toContain('行ロック（FOR UPDATE）');
    expect(sql.slice(line!.sourceSpan!.start, line!.sourceSpan!.end)).toBe('FOR   UPDATE');
  });

  it.each([
    ['SELECT * FROM emp PARTITION (p0, p1) e WHERE e.x = 1', 'emp（e） の PARTITION (p0, p1) — 表のうち、指定したパーティションの行だけを読む'],
    ['DELETE FROM emp PARTITION (p0) WHERE x = 1', 'emp の PARTITION (p0) — 表のうち、指定したパーティションの行だけを対象にする'],
  ])('表の後ろの PARTITION を作用説明に書き、行は SQL の中の指定を指す: %s', (sql, expected) => {
    const parsed = parseMySqlQuery(sql);
    if (!parsed.success) throw new Error(parsed.error.message);
    const line = buildQueryEffect(parsed.query, 'japanese')
      .sections.flatMap((s) => s.lines ?? [])
      .find((l) => l.text === expected);
    expect(line).toBeDefined();
    expect(sql.slice(line!.sourceSpan!.start, line!.sourceSpan!.end)).toMatch(/^PARTITION \(p0(, p1)?\)$/);
  });

  /** 解析結果の中の行ロックの指定を、書いた SELECT の最初の表の名前ごとに集める */
  const lockOwners = (sql: string): string[] => {
    const parsed = parseMySqlQuery(sql);
    if (!parsed.success) throw new Error(parsed.error.message);
    const branches = hasUnion(parsed.query) ? parsed.query.unionBranches!.map((b) => b.query) : [parsed.query];
    return [...branches, ...collectSubqueriesExcludingUnionBranches(parsed.query)].flatMap((query) =>
      (query.lockingClauses ?? []).map((clause) => {
        expect(sql.slice(clause.sourceSpan!.start, clause.sourceSpan!.end)).toBe(clause.text);
        return `${query.tables[0]!.table}: ${clause.text}`;
      }),
    );
  };

  it.each([
    ['SELECT id FROM a UNION SELECT id FROM b FOR UPDATE', ['b: FOR UPDATE']],
    ['SELECT id FROM a UNION SELECT id FROM b ORDER BY id LIMIT 3 LOCK IN SHARE MODE', ['b: LOCK IN SHARE MODE']],
    ['(SELECT id FROM a) UNION (SELECT id FROM b) FOR SHARE', ['b: FOR SHARE']],
    ['(SELECT id FROM a FOR SHARE) UNION (SELECT id FROM b) FOR UPDATE', ['a: FOR SHARE', 'b: FOR UPDATE']],
    ['(SELECT id FROM a WHERE id IN (SELECT id FROM b)) FOR SHARE', ['a: FOR SHARE']],
    ['SELECT * FROM (SELECT * FROM a FOR UPDATE OF a NOWAIT) d', ['a: FOR UPDATE OF a NOWAIT']],
    ['SELECT * FROM a WHERE id IN (SELECT id FROM b UNION SELECT id FROM c) FOR SHARE', ['a: FOR SHARE']],
    ['SELECT * FROM a WHERE EXISTS (SELECT 1 FROM b WHERE b.id = a.id FOR SHARE) FOR UPDATE', ['a: FOR UPDATE', 'b: FOR SHARE']],
    ['SELECT * FROM a JOIN b ON b.id = a.id FOR UPDATE OF a FOR SHARE OF b', ['a: FOR UPDATE OF a', 'a: FOR SHARE OF b']],
    ['WITH RECURSIVE t AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM t WHERE n < 5) SELECT * FROM a JOIN t ON t.n = a.id FOR UPDATE OF a SKIP LOCKED', ['a: FOR UPDATE OF a SKIP LOCKED']],
    ['UPDATE a SET x = (SELECT MAX(id) FROM b FOR SHARE)', ['b: FOR SHARE']],
  ])('行ロックの指定はロックする表を読む SELECT に持たせる: %s', (sql, expected) => {
    expect(lockOwners(sql)).toEqual(expected);
  });

  it('外側の指定がサブクエリの中の表をロックしないことと、サブクエリの中の指定を書く', () => {
    const note = 'サブクエリの中で読む表の行は、この指定ではロックしない';
    expect(effectTexts('SELECT * FROM a WHERE id IN (SELECT id FROM b) FOR UPDATE')).toContain(note);
    expect(effectTexts('SELECT * FROM a FOR UPDATE')).not.toContain(note);
    const nested = effectTexts('SELECT * FROM a WHERE id IN (SELECT id FROM b FOR SHARE SKIP LOCKED) FOR UPDATE');
    expect(nested).not.toContain(note);
    expect(nested).toContain(
      'サブクエリの中の共有ロック（FOR SHARE SKIP LOCKED） — 読んだ行は、トランザクションが終わるまでほかのセッションが変更できない',
    );
    // WITH の問い合わせは 2 回参照しても 1 行にまとめる
    const cte = effectTexts('WITH r AS (SELECT * FROM a FOR SHARE) SELECT * FROM r x JOIN r y ON y.id = x.id');
    expect(cte.filter((text) => text.startsWith('サブクエリの中の共有ロック'))).toHaveLength(1);
  });
});

describe('FROM の無い SELECT', () => {
  it('表を読まずに式の値を 1 行だけ返すと書き、「対象テーブルが指定されていません」と書かない', () => {
    const parsed = parseMySqlQuery('SELECT 1 + 1');
    if (!parsed.success) throw new Error(parsed.error.message);
    const effect = buildQueryEffect(parsed.query, 'japanese');
    expect(effect.summary).toBe('式の値が 1 行の結果として表示される');
    const texts = effect.sections.flatMap((s) => s.lines ?? []).map((l) => l.text);
    expect(texts).toContain('FROM が無いので、表を読まずに式の値を 1 行だけ返す');
    expect(texts).not.toContain('対象テーブルが指定されていません');
  });
});

describe('SQL構造に出す結合条件', () => {
  /** SQL構造の中の、条件の木の葉の文 */
  function shownConditions(sql: string): string[] {
    const parsed = parseMySqlQuery(sql);
    if (!parsed.success) throw new Error(`${sql}\n${parsed.error.message}`);
    return buildQueryEffect(parsed.query, 'sql').sections.flatMap((section) => [
      ...(section.presenceGroups ?? []).flatMap((group) => group.entries.flatMap((entry) => (entry.join ? collectLeafTexts(entry.join.condition) : []))),
      ...(section.filterParts ?? []).flatMap((part) => collectLeafTexts(part.root)),
    ]);
  }

  it('結合の種類と、条件が参照する表をどう組み合わせても、すべての結合条件をちょうど 1 回出す', () => {
    const types = ['JOIN', 'LEFT JOIN', 'RIGHT JOIN'];
    const tables = ['a', 'b', 'c', 'd'];
    for (let code = 0; code < 3 ** 3 * 2 ** 3; code += 1) {
      const conditions: string[] = [];
      let from = 'a';
      for (let i = 1; i < tables.length; i += 1) {
        const type = types[Math.floor(code / 3 ** (i - 1)) % 3]!;
        const source = Math.floor(code / 27 / 2 ** (i - 1)) % 2 ? tables[0]! : tables[i - 1]!;
        const condition = `${tables[i]}.k${i} = ${source}.j${i}`;
        conditions.push(condition);
        from += ` ${type} ${tables[i]} ON ${condition}`;
      }
      const sql = `SELECT a.id FROM ${from}`;
      // 結合の種類の見出し（INNER JOIN など）も葉として入るので、条件だけを比べる
      expect(shownConditions(sql).filter((text) => text.includes(' = ')).sort(), sql).toEqual(conditions.sort());
    }
  });
});
