import { describe, expect, it } from 'vitest';
import {
  SAMPLE_SQL,
  UPDATE_SAMPLE_SQL,
  parseMySqlQuery,
} from './parser';
import type { ParsedQuery } from './types';
import {
  analyzeEffectiveInnerJoins,
  effectiveInnerAnalysisByJoinId,
  formatEffectiveInnerCausePhrase,
  formatEffectiveInnerJoinScopeLine,
  normalizeEffectiveInnerJoins,
} from './join-effective-inner';

function parseSql(sql: string): ParsedQuery {
  const result = parseMySqlQuery(sql);
  expect(result.success).toBe(true);
  if (!result.success) throw new Error(result.error.message);
  return result.query;
}

function leftJoinByCondition(query: ParsedQuery, fragment: string) {
  return query.joins.find((j) => j.type === 'LEFT JOIN' && j.condition.includes(fragment));
}

function analysisForJoin(query: ParsedQuery, joinId: string) {
  return analyzeEffectiveInnerJoins(query).find((a) => a.joinId === joinId);
}

describe('join-effective-inner', () => {
  describe('analyzeEffectiveInnerJoins', () => {
    describe('後続 INNER JOIN', () => {
      it('サンプル SQL で order_items LEFT JOIN を inner_join / where で検出する', () => {
        const query = parseSql(SAMPLE_SQL);
        const oiJoin = leftJoinByCondition(query, 'oi.order_id');
        expect(oiJoin).toBeDefined();

        const analysis = analysisForJoin(query, oiJoin!.id);
        expect(analysis).toBeDefined();
        expect(analysis!.reasons.some((r) => r.kind === 'inner_join' && r.label.includes('products'))).toBe(
          true,
        );
        expect(analysis!.reasons.some((r) => r.kind === 'where' && r.label.includes('oi.quantity'))).toBe(true);
        // GROUP BY に o.id が無く、明細のある注文と無い注文が同じグループに入るので、HAVING の SUM は根拠にならない
        expect(analysis!.reasons.some((r) => r.kind === 'having')).toBe(false);
      });

      it('文字列リテラル内の `b.` はテーブル参照として数えない', () => {
        const query = parseSql(`
          SELECT a.id FROM table_a a
          LEFT JOIN table_b b ON b.a_id = a.id
          WHERE a.note = 'b.id'
        `);
        expect(analyzeEffectiveInnerJoins(query)).toHaveLength(0);
      });

      it('自己結合で片方が無別名なら、共有する識別子を根拠にしない', () => {
        // `users.` は無別名側の参照。u2 への絞り込みと区別できないので根拠にできない
        const query = parseSql(`
          SELECT users.id FROM users
          LEFT JOIN users u2 ON u2.manager_id = users.id
          WHERE users.status = 1
        `);
        expect(analyzeEffectiveInnerJoins(query)).toHaveLength(0);
      });

      it('自己結合でも別名で区別できれば検出する', () => {
        const query = parseSql(`
          SELECT u1.id FROM users u1
          LEFT JOIN users u2 ON u2.manager_id = u1.id
          WHERE u2.status = 1
        `);
        const analyses = analyzeEffectiveInnerJoins(query);
        expect(analyses).toHaveLength(1);
        expect(analyses[0]!.reasons.some((r) => r.kind === 'where')).toBe(true);
      });

      it('自己結合の無別名インスタンス自身への絞り込みは根拠にできる', () => {
        // RIGHT JOIN で nullable になるのは無別名側。`users.` は別名を持たない
        // そのインスタンスを一意に指すので、共有名として捨ててはいけない
        const query = parseSql(`
          SELECT users.id FROM users
          RIGHT JOIN users u2 ON u2.manager_id = users.id
          WHERE users.status = 1
        `);
        const analyses = analyzeEffectiveInnerJoins(query);
        expect(analyses).toHaveLength(1);
        expect(analyses[0]!.reasons.some((r) => r.kind === 'where')).toBe(true);
      });

      it('nullable を参照しない後続 INNER JOIN だけでは検出しない', () => {
        const query = parseSql(`
          SELECT * FROM table_a a
          LEFT JOIN table_b b ON b.a_id = a.id
          INNER JOIN table_c c ON c.a_id = a.id
        `);
        expect(analyzeEffectiveInnerJoins(query)).toHaveLength(0);
      });

      it('nullable を参照する後続 INNER JOIN を検出する', () => {
        const query = parseSql(`
          SELECT * FROM table_a a
          LEFT JOIN table_b b ON b.a_id = a.id
          INNER JOIN table_c c ON c.b_id = b.id
        `);
        const bJoin = leftJoinByCondition(query, 'b.a_id');
        const analysis = analysisForJoin(query, bJoin!.id);
        expect(analysis?.reasons.some((r) => r.kind === 'inner_join')).toBe(true);
      });

      it('暗黙の JOIN 種別も inner_join 理由として扱う', () => {
        const query = parseSql(`
          SELECT * FROM table_a a
          LEFT JOIN table_b b ON b.a_id = a.id
          JOIN table_c c ON c.b_id = b.id
        `);
        const bJoin = leftJoinByCondition(query, 'b.a_id');
        const analysis = analysisForJoin(query, bJoin!.id);
        expect(analysis?.reasons.some((r) => r.kind === 'inner_join')).toBe(true);
      });

      it('nullable を参照する後続 STRAIGHT JOIN も実質 INNER として検出する', () => {
        const query = parseSql(`
          SELECT * FROM table_a a
          LEFT JOIN table_b b ON b.a_id = a.id
          STRAIGHT_JOIN table_c c ON c.b_id = b.id
        `);
        const bJoin = leftJoinByCondition(query, 'b.a_id');
        const analysis = analysisForJoin(query, bJoin!.id);
        expect(analysis?.reasons.some((r) => r.kind === 'inner_join' && r.label.includes('STRAIGHT JOIN'))).toBe(
          true,
        );
        expect(formatEffectiveInnerCausePhrase(analysis!.reasons)).toBe('後続の STRAIGHT JOIN により');
      });

      it('nullable を参照する後続 CROSS JOIN ON も実質 INNER として検出する', () => {
        const query = parseSql(`
          SELECT * FROM table_a a
          LEFT JOIN table_b b ON b.a_id = a.id
          CROSS JOIN table_c c ON c.b_id = b.id
        `);
        const bJoin = leftJoinByCondition(query, 'b.a_id');
        const analysis = analysisForJoin(query, bJoin!.id);
        expect(analysis?.reasons.some((r) => r.kind === 'inner_join' && r.label.includes('CROSS JOIN'))).toBe(
          true,
        );
        expect(formatEffectiveInnerCausePhrase(analysis!.reasons)).toBe('後続の CROSS JOIN により');
      });

      it('ON のない後続 CROSS JOIN は実質 INNER にしない', () => {
        const query = parseSql(`
          SELECT * FROM table_a a
          LEFT JOIN table_b b ON b.a_id = a.id
          CROSS JOIN table_c c
        `);
        const bJoin = leftJoinByCondition(query, 'b.a_id');
        const analysis = analysisForJoin(query, bJoin!.id);
        expect(analysis?.reasons.some((r) => r.kind === 'inner_join')).toBeFalsy();
      });

      it('nullable を参照する後続 CROSS JOIN USING も実質 INNER として検出する', () => {
        const query = parseSql(`
          SELECT * FROM table_a a
          LEFT JOIN table_b b ON b.a_id = a.id
          CROSS JOIN table_c c USING (id)
        `);
        const bJoin = leftJoinByCondition(query, 'b.a_id');
        const analysis = analysisForJoin(query, bJoin!.id);
        expect(analysis?.reasons.some((r) => r.kind === 'inner_join' && r.label.includes('CROSS JOIN'))).toBe(
          true,
        );
      });

      it('RIGHT JOIN で nullable 側を参照する後続 INNER JOIN を検出する', () => {
        const query = parseSql(`
          SELECT a.id, b.name, d.val
          FROM table_a a
          RIGHT JOIN table_b b ON b.a_id = a.id
          INNER JOIN table_d d ON d.a_id = a.id
        `);
        const rightJoin = query.joins.find((j) => j.type === 'RIGHT JOIN');
        const analysis = analysisForJoin(query, rightJoin!.id);
        expect(analysis?.reasons.some((r) => r.kind === 'inner_join' && r.label.includes('table_d'))).toBe(
          true,
        );
        expect(analysis?.nullableTableIds).toEqual([
          query.tables.find((t) => t.alias === 'a' || t.table === 'table_a')!.id,
        ]);
      });

      it('LEFT JOIN 後の RIGHT JOIN で左側の非 sourceId への WHERE も検出する', () => {
        const query = parseSql(`
          SELECT *
          FROM a_table
          LEFT JOIN b_table ON a_table.id = b_table.id
          RIGHT JOIN c_table ON a_table.id = c_table.id
          WHERE a_table.id IS NOT NULL
        `);
        const rightJoin = query.joins.find((j) => j.type === 'RIGHT JOIN')!;
        const analysis = analysisForJoin(query, rightJoin.id);
        const aId = query.tables.find((t) => t.table === 'a_table')!.id;
        expect(analysis?.reasons.some((r) => r.kind === 'where' && r.label.includes('a_table.id'))).toBe(
          true,
        );
        expect(analysis?.nullableTableIds).toEqual([aId]);
      });
    });

    describe('WHERE / HAVING', () => {
      it('LEFT JOIN のみでは検出しない', () => {
        const query = parseSql(`
          SELECT * FROM table_a a
          LEFT JOIN table_b b ON b.a_id = a.id
        `);
        expect(analyzeEffectiveInnerJoins(query)).toHaveLength(0);
      });

      it('WHERE の nullable 列参照のみで where 理由を付ける', () => {
        const query = parseSql(`
          SELECT * FROM table_a a
          LEFT JOIN table_b b ON b.a_id = a.id
          WHERE b.col = 1
        `);
        const analysis = analysisForJoin(query, leftJoinByCondition(query, 'b.a_id')!.id);
        expect(analysis?.reasons).toEqual([
          expect.objectContaining({ kind: 'where', label: expect.stringContaining('b.col') }),
        ]);
      });

      it('HAVING の nullable 列参照のみで having 理由を付ける', () => {
        const query = parseSql(`
          SELECT a.id FROM table_a a
          LEFT JOIN table_b b ON b.a_id = a.id
          GROUP BY a.id
          HAVING SUM(b.q) > 1
        `);
        const analysis = analysisForJoin(query, leftJoinByCondition(query, 'b.a_id')!.id);
        expect(analysis?.reasons.some((r) => r.kind === 'having' && r.label.includes('b.q'))).toBe(true);
        expect(analysis?.reasons.some((r) => r.kind === 'inner_join')).toBe(false);
      });

      it('WHERE と HAVING の両方がある場合は両方の理由を持つ', () => {
        const query = parseSql(`
          SELECT a.id FROM table_a a
          LEFT JOIN table_b b ON b.a_id = a.id
          WHERE b.col = 1
          GROUP BY a.id
          HAVING SUM(b.q) > 1
        `);
        const analysis = analysisForJoin(query, leftJoinByCondition(query, 'b.a_id')!.id);
        expect(analysis?.reasons.some((r) => r.kind === 'where')).toBe(true);
        expect(analysis?.reasons.some((r) => r.kind === 'having')).toBe(true);
        expect(analysis?.reasons.some((r) => r.kind === 'inner_join')).toBe(false);
      });

      it.each([
        ['COUNT は未結合のグループで 0 を返す', 'GROUP BY a.id HAVING COUNT(b.id) = 0'],
        ['COUNT(b.id) >= 0 は常に真になる','GROUP BY a.id HAVING COUNT(b.id) >= 0'],
        ['BIT_OR は未結合のグループで 0 を返す', 'GROUP BY a.id HAVING BIT_OR(b.flags) = 0'],
        ['GROUP BY が無いと全体が 1 つのグループになる', 'HAVING SUM(b.q) > 1'],
        ['WITH ROLLUP の小計の行は未結合の行も含む', 'GROUP BY a.id WITH ROLLUP HAVING SUM(b.q) > 1'],
        ['ON の列で分けないと、未結合の行と結合できた行が同じグループに入る', 'GROUP BY a.country HAVING SUM(b.q) > 1'],
        ['番号で分けた列も、ON の列でなければ同じ', 'GROUP BY 2 HAVING SUM(b.q) > 1'],
      ])('HAVING の集約を根拠にしない: %s', (_name, tail) => {
        const query = parseSql(`SELECT a.id, a.country FROM table_a a LEFT JOIN table_b b ON b.a_id = a.id ${tail}`);
        expect(analyzeEffectiveInnerJoins(query)).toEqual([]);
      });

      it.each([
        ['ON の列で分ける', 'b.a_id = a.id', 'GROUP BY a.id'],
        ['ON の列のほかの列でも分ける', 'b.a_id = a.id', 'GROUP BY a.country, `a`.`ID`'],
        ['番号で ON の列を指す', 'b.a_id = a.id', 'GROUP BY 1'],
        ['ON に相手の表の条件もある', 'b.a_id = a.id AND b.kind = 1 AND LOWER(b.name) = a.id', 'GROUP BY a.id'],
      ])('HAVING の集約を根拠にする: %s', (_name, on, groupBy) => {
        const query = parseSql(`SELECT a.id, a.country FROM table_a a LEFT JOIN table_b b ON ${on} ${groupBy} HAVING SUM(b.q) > 1`);
        expect(analyzeEffectiveInnerJoins(query)).toHaveLength(1);
      });

      it.each([
        ['ON の列の 1 つが GROUP BY に無い', 'b.a_id = a.id AND b.kind = a.kind'],
        ['ON の列に表の名前が無い', 'a_id = a.id'],
        ['ON にサブクエリがある', 'b.a_id = a.id AND b.k IN (SELECT t.k FROM t WHERE t.x = a.x)'],
        ['ON にストアドファンクションがある', 'b.a_id = a.id AND my_func(a.id) = 1'],
      ])('未結合の行だけのグループになると言えなければ、HAVING を根拠にしない: %s', (_name, on) => {
        const query = parseSql(`SELECT a.id FROM table_a a LEFT JOIN table_b b ON ${on} GROUP BY a.id HAVING SUM(b.q) > 1`);
        expect(analyzeEffectiveInnerJoins(query)).toEqual([]);
      });

      it.each([
        ['<> ALL は空のサブクエリで真になる', 'b.x <> ALL (SELECT y FROM t)'],
        ['> ALL も空のサブクエリで真になる', 'b.x > ALL (SELECT y FROM t)'],
        ['NOT (= ANY) は空のサブクエリで真になる', 'NOT (b.x = ANY (SELECT y FROM t))'],
        ['NOT (IS NOT NULL) は IS NULL', 'NOT (b.x IS NOT NULL)'],
        ['IS NOT TRUE は NULL で真になる', '(b.x = 1) IS NOT TRUE'],
      ])('NULL でも真になりうる条件を根拠にしない: %s', (_name, where) => {
        const query = parseSql(`SELECT a.id FROM table_a a LEFT JOIN table_b b ON b.a_id = a.id WHERE ${where}`);
        expect(analyzeEffectiveInnerJoins(query)).toEqual([]);
      });

      it.each([
        ['= ANY', 'b.x = ANY (SELECT y FROM t)', 'WHERE: b.x = ANY (SELECT 1列 FROM t)'],
        ['NOT (<> ALL)', 'NOT (b.x <> ALL (SELECT y FROM t))', 'WHERE: NOT (b.x <> ALL (SELECT 1列 FROM t))'],
        ['NOT (IS NULL)', 'NOT (b.x IS NULL)', 'WHERE: NOT (b.x IS NULL)'],
        ['IS TRUE', 'b.flag IS TRUE', 'WHERE: b.flag IS TRUE'],
        ['NOT 列', 'NOT b.flag', 'WHERE: NOT (b.flag)'],
      ])('NULL では真にならない条件を根拠にする: %s', (_name, where, label) => {
        const query = parseSql(`SELECT a.id FROM table_a a LEFT JOIN table_b b ON b.a_id = a.id WHERE ${where}`);
        expect(analyzeEffectiveInnerJoins(query)[0]?.reasons).toEqual([{ kind: 'where', label }]);
      });

      it('BETWEEN / IN / LIKE も where 理由として検出する', () => {
        const between = parseSql(`
          SELECT * FROM table_a a LEFT JOIN table_b b ON b.a_id = a.id
          WHERE b.qty BETWEEN 1 AND 10
        `);
        const inQuery = parseSql(`
          SELECT * FROM table_a a LEFT JOIN table_b b ON b.a_id = a.id
          WHERE b.status IN (1, 2)
        `);
        const like = parseSql(`
          SELECT * FROM table_a a LEFT JOIN table_b b ON b.a_id = a.id
          WHERE b.name LIKE '%x%'
        `);

        for (const query of [between, inQuery, like]) {
          const analysis = analysisForJoin(query, leftJoinByCondition(query, 'b.a_id')!.id);
          expect(analysis?.reasons.some((r) => r.kind === 'where')).toBe(true);
        }
      });

      it('nullable 列の IS NULL は null 許容として検出しない', () => {
        const query = parseSql(`
          SELECT * FROM table_a a
          LEFT JOIN table_b b ON b.a_id = a.id
          WHERE b.id IS NULL
        `);
        expect(analyzeEffectiveInnerJoins(query)).toHaveLength(0);
      });

      it('IFNULL / COALESCE で包んだ nullable 参照だけでは検出しない', () => {
        const ifnull = parseSql(`
          SELECT * FROM table_a a
          LEFT JOIN table_b b ON b.a_id = a.id
          WHERE IFNULL(b.total, 0) = 0
        `);
        const coalesce = parseSql(`
          SELECT * FROM table_a a
          LEFT JOIN table_b b ON b.a_id = a.id
          WHERE COALESCE(b.total, 0) = 0
        `);
        expect(analyzeEffectiveInnerJoins(ifnull)).toHaveLength(0);
        expect(analyzeEffectiveInnerJoins(coalesce)).toHaveLength(0);
      });

      it('IFNULL と同時に裸の nullable 参照があれば where 理由を付ける', () => {
        const query = parseSql(`
          SELECT * FROM table_a a
          LEFT JOIN table_b b ON b.a_id = a.id
          WHERE IFNULL(b.total, 0) = 0 AND b.id = 1
        `);
        const analysis = analysisForJoin(query, leftJoinByCondition(query, 'b.a_id')!.id);
        expect(analysis?.reasons.some((r) => r.kind === 'where' && r.label.includes('b.id'))).toBe(true);
        expect(analysis?.reasons.some((r) => r.label.includes('IFNULL'))).toBe(false);
      });

      it('IFNULL の外側に裸の nullable 参照があれば検出する', () => {
        const query = parseSql(`
          SELECT * FROM table_a a
          LEFT JOIN table_b b ON b.a_id = a.id
          WHERE IFNULL(b.total, 0) = b.other
        `);
        const analysis = analysisForJoin(query, leftJoinByCondition(query, 'b.a_id')!.id);
        expect(analysis?.reasons.some((r) => r.kind === 'where')).toBe(true);
      });

      it('UPDATE サンプルで WHERE の nullable 参照を検出する', () => {
        const query = parseSql(UPDATE_SAMPLE_SQL);
        const analyses = analyzeEffectiveInnerJoins(query);
        expect(analyses.length).toBeGreaterThan(0);
        expect(analyses.some((a) => a.reasons.some((r) => r.kind === 'where' && r.label.includes('oi.quantity')))).toBe(
          true,
        );
      });
    });

    describe('OR 配下の保守的スキップ', () => {
      it('OR 直下の nullable 参照は検出しない', () => {
        const query = parseSql(`
          SELECT * FROM table_a a
          LEFT JOIN table_b b ON b.a_id = a.id
          WHERE b.col = 1 OR b.id IS NULL
        `);
        expect(analyzeEffectiveInnerJoins(query)).toHaveLength(0);
      });

      it('AND 直下の nullable 参照は OR グループ外なら検出する', () => {
        const query = parseSql(`
          SELECT * FROM table_a a
          LEFT JOIN table_b b ON b.a_id = a.id
          WHERE (b.col = 1 OR a.id = 1) AND b.id = 2
        `);
        const analysis = analysisForJoin(query, leftJoinByCondition(query, 'b.a_id')!.id);
        expect(analysis?.reasons.some((r) => r.kind === 'where' && r.label.includes('b.id'))).toBe(true);
      });

      it('OR グループ内のみの nullable 参照は AND と混在していても検出しない', () => {
        const query = parseSql(`
          SELECT * FROM table_a a
          LEFT JOIN table_b b ON b.a_id = a.id
          WHERE a.status = 1 AND (b.col = 1 OR b.id IS NULL)
        `);
        expect(analyzeEffectiveInnerJoins(query)).toHaveLength(0);
      });
    });

    describe('複数 LEFT JOIN の独立性', () => {
      it('サンプル SQL では categories LEFT JOIN は検出しない', () => {
        const query = parseSql(SAMPLE_SQL);
        const cJoin = query.joins.find((j) => j.type === 'LEFT JOIN' && j.condition.includes('p.category_id'));
        expect(cJoin).toBeDefined();
        expect(analyzeEffectiveInnerJoins(query).some((a) => a.joinId === cJoin!.id)).toBe(false);
      });

      it('同一クエリ内で検出対象と非対象の LEFT JOIN が混在する', () => {
        const query = parseSql(`
          SELECT u.id, o.order_no, p.name, c.name
          FROM users u
          INNER JOIN orders o ON o.user_id = u.id
          LEFT JOIN order_items oi ON oi.order_id = o.id
          INNER JOIN products p ON p.id = oi.product_id
          LEFT JOIN categories c ON c.id = p.category_id
        `);
        const analyses = analyzeEffectiveInnerJoins(query);
        expect(analyses).toHaveLength(1);
        expect(analyses[0]!.joinId).toBe(leftJoinByCondition(query, 'oi.order_id')!.id);
      });
    });

    describe('effectiveInnerAnalysisByJoinId', () => {
      it('検出結果を joinId キーの Map で返す', () => {
        const query = parseSql(SAMPLE_SQL);
        const map = effectiveInnerAnalysisByJoinId(query);
        const oiJoin = leftJoinByCondition(query, 'oi.order_id')!;

        expect(map.size).toBe(1);
        expect(map.get(oiJoin.id)?.reasons.length).toBeGreaterThan(0);
        expect(map.has(leftJoinByCondition(query, 'p.category_id')!.id)).toBe(false);
      });
    });

    describe('normalizeEffectiveInnerJoins', () => {
      it('実質 INNER JOIN の LEFT JOIN を INNER JOIN に正規化する', () => {
        const query = parseSql(`
          SELECT * FROM table_a a
          LEFT JOIN table_b b ON b.a_id = a.id
          WHERE b.col = 1
        `);
        const normalized = normalizeEffectiveInnerJoins(query);
        expect(normalized.joins.find((j) => j.condition.includes('b.a_id'))?.type).toBe('INNER JOIN');
      });

      it('実質 INNER JOIN でない LEFT JOIN はそのまま残す', () => {
        const query = parseSql(`
          SELECT * FROM table_a a
          LEFT JOIN table_b b ON b.a_id = a.id
        `);
        const normalized = normalizeEffectiveInnerJoins(query);
        expect(normalized.joins[0]?.type).toBe('LEFT JOIN');
      });

      it('CTE 内の実質 INNER JOIN も再帰的に正規化する', () => {
        const query = parseSql(`
          WITH paid AS (
            SELECT u.id, o.total
            FROM users u
            LEFT JOIN orders o ON u.id = o.user_id
            WHERE o.status = 'paid'
          )
          SELECT id FROM paid
        `);
        const normalized = normalizeEffectiveInnerJoins(query);
        expect(normalized.ctes?.[0]?.query.joins[0]?.type).toBe('INNER JOIN');
      });

      it('派生テーブル内の実質 INNER JOIN も再帰的に正規化する', () => {
        const query = parseSql(`
          SELECT p.id
          FROM (
            SELECT u.id
            FROM users u
            LEFT JOIN orders o ON u.id = o.user_id
            WHERE o.status = 'paid'
          ) p
        `);
        const derived = normalizeEffectiveInnerJoins(query).tables.find((t) => t.isDerived);
        expect(derived?.derivedQuery?.joins[0]?.type).toBe('INNER JOIN');
      });

      it('ignoreHavingReasons では HAVING 単独理由の LEFT JOIN を正規化しない', () => {
        const query = parseSql(`
          SELECT a.id, COUNT(b.id) AS cnt
          FROM table_a a
          LEFT JOIN table_b b ON b.a_id = a.id
          GROUP BY a.id
          HAVING SUM(b.q) > 1
        `);
        const withHaving = normalizeEffectiveInnerJoins(query);
        expect(withHaving.joins[0]?.type).toBe('INNER JOIN');

        const withoutHaving = normalizeEffectiveInnerJoins(query, { ignoreHavingReasons: true });
        expect(withoutHaving.joins[0]?.type).toBe('LEFT JOIN');
      });

      it('ignoreHavingReasons でも WHERE 理由があれば正規化する', () => {
        const query = parseSql(`
          SELECT a.id, COUNT(b.id) AS cnt
          FROM table_a a
          LEFT JOIN table_b b ON b.a_id = a.id
          WHERE b.col = 1
          GROUP BY a.id
          HAVING COUNT(b.id) >= 0
        `);
        const normalized = normalizeEffectiveInnerJoins(query, { ignoreHavingReasons: true });
        expect(normalized.joins[0]?.type).toBe('INNER JOIN');
      });
    });
  });

  describe('formatEffectiveInnerCausePhrase', () => {
    it('inner_join がある場合は INNER JOIN のみを原因として返す', () => {
      expect(formatEffectiveInnerCausePhrase([{ kind: 'inner_join', label: 'INNER JOIN p' }])).toBe(
        '後続の INNER JOIN により',
      );
      expect(
        formatEffectiveInnerCausePhrase([
          { kind: 'inner_join', label: 'STRAIGHT JOIN c', joinType: 'STRAIGHT JOIN' },
        ]),
      ).toBe('後続の STRAIGHT JOIN により');
      expect(
        formatEffectiveInnerCausePhrase([
          { kind: 'inner_join', label: 'CROSS JOIN c', joinType: 'CROSS JOIN' },
        ]),
      ).toBe('後続の CROSS JOIN により');
      expect(
        formatEffectiveInnerCausePhrase([
          { kind: 'inner_join', label: 'INNER JOIN p' },
          { kind: 'where', label: 'WHERE: oi.q = 1' },
          { kind: 'having', label: 'HAVING: SUM(oi.q) > 1' },
        ]),
      ).toBe('後続の INNER JOIN により');
    });

    it('WHERE / HAVING のみの場合は該当句のみを列挙する', () => {
      expect(formatEffectiveInnerCausePhrase([{ kind: 'where', label: 'WHERE: b.col = 1' }])).toBe(
        'WHERE により',
      );
      expect(formatEffectiveInnerCausePhrase([{ kind: 'having', label: 'HAVING: SUM(b.q) > 1' }])).toBe(
        'HAVING により',
      );
      expect(
        formatEffectiveInnerCausePhrase([
          { kind: 'where', label: 'WHERE: b.col = 1' },
          { kind: 'having', label: 'HAVING: SUM(b.q) > 1' },
        ]),
      ).toBe('WHERE / HAVING により');
    });
  });

  describe('formatEffectiveInnerJoinScopeLine', () => {
    const nullableTable = {
      id: 'tbl-oi',
      table: 'order_items',
      alias: 'oi',
      displayName: 'oi',
    };

    it('LEFT JOIN では結論ファーストで説明し INNER JOIN 原因を優先する', () => {
      const line = formatEffectiveInnerJoinScopeLine(
        {
          id: 'join-1',
          type: 'LEFT JOIN',
          sourceId: 'tbl-o',
          targetId: 'tbl-oi',
          condition: 'oi.order_id = o.id',
        },
        'o',
        nullableTable,
        [
          { kind: 'inner_join', label: 'INNER JOIN products（p）' },
          { kind: 'where', label: 'WHERE: oi.quantity BETWEEN 1 AND 10' },
        ],
      );

      expect(line.startsWith('o と order_items（oi） は実質 INNER JOIN')).toBe(true);
      expect(line).toContain('後続の INNER JOIN により');
      expect(line).toContain('SQL 上は LEFT JOIN');
      expect(line).not.toMatch(/^o の行をすべて残し/);
    });

    it('WHERE のみの場合は WHERE によりと記載する', () => {
      const line = formatEffectiveInnerJoinScopeLine(
        {
          id: 'join-1',
          type: 'LEFT JOIN',
          sourceId: 'tbl-a',
          targetId: 'tbl-b',
          condition: 'b.a_id = a.id',
        },
        'a',
        { id: 'tbl-b', table: 'table_b', alias: 'b', displayName: 'b' },
        [{ kind: 'where', label: 'WHERE: b.col = 1' }],
      );

      expect(line).toContain('WHERE により');
      expect(line).not.toContain('INNER JOIN により');
    });

    it('RIGHT JOIN でも preserved / nullable の向きに合わせて説明する', () => {
      const line = formatEffectiveInnerJoinScopeLine(
        {
          id: 'join-r',
          type: 'RIGHT JOIN',
          sourceId: 'tbl-a',
          targetId: 'tbl-b',
          condition: 'b.a_id = a.id',
        },
        'b',
        { id: 'tbl-a', table: 'table_a', alias: 'a', displayName: 'a' },
        [{ kind: 'inner_join', label: 'INNER JOIN table_d（d）' }],
      );

      expect(line.startsWith('b と table_a（a） は実質 INNER JOIN')).toBe(true);
      expect(line).toContain('SQL 上は RIGHT JOIN');
      expect(line).toContain('後続の INNER JOIN により');
    });
  });

  /**
   * 未結合行（b の列がすべて NULL の行）でも真になりうる条件。
   * これを根拠に実質 INNER と表示すると、行が残る LEFT JOIN を「必ず絞り込む」と説明してしまう。
   */
  describe('未結合行でも成り立つ条件は実質 INNER の根拠にしない', () => {
    const base = 'SELECT a.id FROM table_a a LEFT JOIN table_b b ON b.a_id = a.id';

    it.each([
      ['NOT の内側の AND（OR と同じ）', `${base} WHERE NOT (b.col = 1 AND a.flag = 2)`],
      ['ISNULL()', `${base} WHERE ISNULL(b.col)`],
      ['CASE で NULL を別の値にする', `${base} WHERE CASE WHEN b.col IS NULL THEN 1 ELSE 0 END = 1`],
      ['IF で NULL を別の値にする', `${base} WHERE IF(b.col IS NULL, 1, 0) = 1`],
      ['IN のリスト側にだけ参照がある', `${base} WHERE a.col IN (b.col, 1)`],
      ['IS NOT TRUE', `${base} WHERE (b.col = 1) IS NOT TRUE`],
      ['NOT の内側の IS NOT NULL', `${base} WHERE NOT (b.id IS NOT NULL)`],
      ['NOT IN サブクエリ（空なら真）', `${base} WHERE b.col NOT IN (SELECT x.col FROM x)`],
      ['後続 INNER JOIN の ON が OR', `${base} INNER JOIN table_c c ON c.b_id = b.id OR c.a_id = a.id`],
      ['後続 INNER JOIN の ON が COALESCE', `${base} INNER JOIN table_c c ON c.id = COALESCE(b.c_id, a.c_id)`],
      ['後続 INNER JOIN の ON が IS NULL', `${base} INNER JOIN table_c c ON c.a_id = a.id AND b.id IS NULL`],
    ])('%s', (_name, sql) => {
      expect(analyzeEffectiveInnerJoins(parseSql(sql))).toEqual([]);
    });

    it.each([
      ['NOT の内側の比較（NULL のまま）', `${base} WHERE NOT (b.col = 1)`],
      ['NOT の内側の OR（AND と同じ）', `${base} WHERE NOT (b.col = 1 OR a.flag = 2)`],
      ['IS NOT NULL', `${base} WHERE b.id IS NOT NULL`],
      ['IN サブクエリ', `${base} WHERE b.col IN (SELECT x.col FROM x)`],
      ['INTERVAL を含む日付計算', `${base} WHERE b.created_at < DATE_SUB(NOW(), INTERVAL 30 DAY)`],
      ['後続 INNER JOIN の ON の AND の一方', `${base} INNER JOIN table_c c ON c.b_id = b.id AND c.kind = 1`],
    ])('未結合行では成り立たない条件は従来どおり根拠にする: %s', (_name, sql) => {
      expect(analyzeEffectiveInnerJoins(parseSql(sql))).toHaveLength(1);
    });
  });
});

describe('後続の外部結合が実質 INNER JOIN になると、その結合条件で前の外部結合も実質 INNER JOIN になる', () => {
  const sql =
    'SELECT a.id FROM table_a a LEFT JOIN table_b b ON b.a_id = a.id LEFT JOIN table_c c ON c.b_id = b.id WHERE c.z > 0';

  it('c が WHERE で必須になり、c と結び付く b も必須になる', () => {
    const analyses = analyzeEffectiveInnerJoins(parseSql(sql));
    expect(analyses).toHaveLength(2);
    const [first, second] = analyses;
    expect(first!.reasons.map((r) => r.kind)).toEqual(['inner_join']);
    expect(formatEffectiveInnerCausePhrase(first!.reasons)).toBe('後続の実質 INNER JOIN により');
    expect(second!.reasons.map((r) => r.kind)).toEqual(['where']);
  });

  it('後続の外部結合が実質 INNER JOIN でなければ、前の外部結合はそのまま', () => {
    const analyses = analyzeEffectiveInnerJoins(parseSql(sql.replace(' WHERE c.z > 0', ' WHERE a.z > 0')));
    expect(analyses).toEqual([]);
  });

  it('後続の結合条件が前の表を NULL のままでも通すなら、前の外部結合はそのまま', () => {
    const analyses = analyzeEffectiveInnerJoins(
      parseSql(sql.replace('ON c.b_id = b.id', 'ON c.a_id = a.id')),
    );
    expect(analyses).toHaveLength(1);
  });
});

describe('OR のすべての枝が NULL をはじくとき', () => {
  const analyze = (where: string) =>
    analyzeEffectiveInnerJoins(parseSql(`SELECT a.id FROM table_a a LEFT JOIN table_b b ON b.a_id = a.id WHERE ${where}`));

  it.each([
    ['b.x = 1 OR b.z = 2', 'WHERE: b.x = 1 OR b.z = 2'],
    ['a.y = 1 AND (b.x = 1 OR b.z = 2)', 'WHERE: b.x = 1 OR b.z = 2'],
    ['(b.x = 1 AND a.y = 2) OR b.x = 3', 'WHERE: (b.x = 1 AND a.y = 2) OR b.x = 3'],
    ['NOT (b.x IS NULL AND b.z IS NULL)', 'WHERE: NOT (b.x IS NULL AND b.z IS NULL)'],
  ])('根拠にする: %s', (where, label) => {
    const analyses = analyze(where);
    expect(analyses).toHaveLength(1);
    expect(analyses[0]!.reasons.map((r) => r.label)).toEqual([label]);
  });

  it.each([
    ['片方の枝が b を見ない', 'b.x = 1 OR a.y = 2'],
    ['片方の枝が IS NULL', 'b.x IS NULL OR b.x = 1'],
    ['NOT (A AND B) の片方が b を見ない', 'NOT (b.x = 1 AND a.y = 2)'],
  ])('根拠にしない: %s', (_name, where) => {
    expect(analyze(where)).toEqual([]);
  });
});

describe('表の参照の見つけ方（日本語の名前・引用符の要る別名・HAVING を除く正規化）', () => {
  it('別名の無い日本語の名前の表も、WHERE の参照を見つける', () => {
    const analyses = analyzeEffectiveInnerJoins(
      parseSql('SELECT 売上.id FROM 売上 LEFT JOIN 明細 ON 明細.売上id = 売上.id WHERE 明細.数量 > 0'),
    );
    expect(analyses).toHaveLength(1);
  });

  it('引用符の要る別名の表も、WHERE の参照を見つける', () => {
    const analyses = analyzeEffectiveInnerJoins(
      parseSql('SELECT a.id FROM table_a a LEFT JOIN table_b `B B` ON `B B`.a_id = a.id WHERE `B B`.x = 1'),
    );
    expect(analyses).toHaveLength(1);
  });

  it('引用符で囲んだ名前の中の「別名.」（`x d.y` の d.）を、その別名の表の参照と読まない', () => {
    expect(analyzeEffectiveInnerJoins(parseSql('SELECT * FROM `x d.y` LEFT JOIN p d ON d.a = `x d.y`.a WHERE `x d.y`.k = 1'))).toEqual([]);
  });

  it('引用符で囲んだ名前の中の語（`x or y`）を、NULL をはじかない演算子と読まない', () => {
    expect(analyzeEffectiveInnerJoins(parseSql('SELECT * FROM o LEFT JOIN p ON p.a = o.a WHERE p.`x or y` = 1'))).toHaveLength(1);
  });

  it('データベース名付きの関数（s.f(1)）とシステム変数（@@s.x）の名前を、同じ名前の別名の表の参照と読まない', () => {
    expect(analyzeEffectiveInnerJoins(parseSql('SELECT * FROM o LEFT JOIN p s ON s.a = o.a WHERE s.f(1) = 1'))).toEqual([]);
    expect(analyzeEffectiveInnerJoins(parseSql('SELECT * FROM o LEFT JOIN p s ON s.a = o.a WHERE @@s.x = 1'))).toEqual([]);
  });

  it('引用符で囲んだ名前の関数の引数の中だけで参照するときは、実質 INNER JOIN にしない', () => {
    expect(analyzeEffectiveInnerJoins(parseSql('SELECT * FROM o LEFT JOIN p ON p.a = o.a WHERE `my func`(p.k) = 1'))).toEqual([]);
  });

  it('HAVING を除く正規化では、HAVING で実質 INNER JOIN になった結合を経由して前の結合を正規化しない', () => {
    const query = parseSql(
      'SELECT a.id FROM table_a a LEFT JOIN table_b b ON b.a_id = a.id LEFT JOIN table_c c ON c.b_id = b.id GROUP BY a.id, b.id HAVING SUM(c.v) > 0',
    );
    expect(normalizeEffectiveInnerJoins(query).joins.map((j) => j.type)).toEqual(['INNER JOIN', 'INNER JOIN']);
    expect(normalizeEffectiveInnerJoins(query, { ignoreHavingReasons: true }).joins.map((j) => j.type)).toEqual([
      'LEFT JOIN',
      'LEFT JOIN',
    ]);
  });
});
