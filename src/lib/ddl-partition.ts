import { lexDdl, type DdlToken } from './ddl-lexer';

/**
 * PARTITION BY … の文字列を読み、ALTER TABLE でパーティションを足したり消したりしたあとの文字列を作る。
 * 誤りは調べない（ddl-schema.ts で調べる）
 */

/** パーティションの定義 1 つ */
export interface PartitionDefinition {
  name: string;
  /** 書いたとおりの定義（PARTITION p0 VALUES LESS THAN (10)） */
  text: string;
  /** VALUES の種類。書かなかったら undefined */
  clause: 'LESS' | 'IN' | undefined;
  /** VALUES LESS THAN の後ろを括弧で囲んだか（MAXVALUE だけのときは false） */
  paren: boolean;
  /** 値（括弧の中のカンマで区切ったもの。LIST COLUMNS の (1, 2) のような組は、括弧ごと 1 つの値） */
  values: DdlToken[][];
  /** 定義に書いた ENGINE・MAX_ROWS など。名前は大文字 */
  options: Map<string, string>;
  /** 書いたサブパーティション。書かなければ空 */
  subpartitions: { name: string; options: Map<string, string> }[];
}

/** 分け方（PARTITION BY と SUBPARTITION BY）の列と式 */
export interface PartitionKey {
  method: 'HASH' | 'KEY' | 'RANGE' | 'LIST';
  /** RANGE COLUMNS・LIST COLUMNS か */
  columnsForm: boolean;
  /** KEY と COLUMNS に書いた名前（表に無い名前も含む） */
  listedNames: string[];
  /** HASH・RANGE・LIST の式（KEY と COLUMNS は undefined） */
  expr: string | undefined;
  /** 式が列の名前だけのとき、その名前 */
  bareColumn: string | undefined;
}

export interface PartitionClause extends PartitionKey {
  /** パーティションの定義と PARTITIONS n を除いた、分け方の文字列 */
  header: string;
  /** KEY () のように、列を書かなかったか */
  noColumns: boolean;
  /** PARTITIONS n の n */
  count: bigint | undefined;
  /** SUBPARTITION BY の分け方 */
  sub: PartitionKey | undefined;
  /** SUBPARTITIONS n の n */
  subcount: bigint | undefined;
  /** 書いたパーティションの定義。書かなければ空 */
  partitions: PartitionDefinition[];
}

/** 式を字句に分ける。読めなければ空 */
export function lexTokens(expr: string): DdlToken[] {
  try {
    return lexDdl(expr).tokens;
  } catch {
    return [];
  }
}

const isWord = (token: DdlToken | undefined, ...words: string[]) => token?.kind === 'word' && words.includes(token.upper);
const isPunct = (token: DdlToken | undefined, text: string) => token?.kind === 'punct' && token.text === text;

/** tokens の open の開き括弧に対応する閉じ括弧の位置。無ければ -1 */
export function closingParen(tokens: readonly DdlToken[], open: number): number {
  let depth = 0;
  for (let j = open; j < tokens.length; j += 1) {
    if (isPunct(tokens[j], '(')) depth += 1;
    else if (isPunct(tokens[j], ')') && (depth -= 1) === 0) return j;
  }
  return -1;
}

/** 字句の並びを、外側のカンマで分ける */
export function splitByComma(tokens: readonly DdlToken[]): DdlToken[][] {
  const items: DdlToken[][] = [];
  let current: DdlToken[] = [];
  let depth = 0;
  for (const token of tokens) {
    if (isPunct(token, '(')) depth += 1;
    if (isPunct(token, ')')) depth -= 1;
    if (depth === 0 && isPunct(token, ',')) {
      items.push(current);
      current = [];
    } else current.push(token);
  }
  if (current.length > 0) items.push(current);
  return items;
}

/** tokens の from から分け方を読み、次に読む位置と一緒に返す。from は [LINEAR] HASH などの位置 */
function readKey(text: string, tokens: readonly DdlToken[], from: number): { key: PartitionKey; next: number } | undefined {
  let i = from;
  if (isWord(tokens[i], 'LINEAR')) i += 1;
  if (!isWord(tokens[i], 'HASH', 'KEY', 'RANGE', 'LIST')) return undefined;
  const method = tokens[i]!.upper as PartitionKey['method'];
  i += 1;
  if (method === 'KEY' && isWord(tokens[i], 'ALGORITHM')) i += 3;
  const columnsForm = (method === 'RANGE' || method === 'LIST') && isWord(tokens[i], 'COLUMNS');
  if (columnsForm) i += 1;
  if (!isPunct(tokens[i], '(')) return undefined;
  const end = closingParen(tokens, i);
  if (end < 0) return undefined;
  const inner = tokens.slice(i + 1, end);
  const named = method === 'KEY' || columnsForm;
  const isName = (token: DdlToken) => token.kind === 'word' || token.kind === 'quoted';
  return {
    key: {
      method,
      columnsForm,
      listedNames: named ? inner.filter(isName).map((t) => t.value) : [],
      expr: named ? undefined : text.slice(inner[0]?.start ?? 0, inner[inner.length - 1]?.end ?? 0),
      bareColumn: !named && inner.length === 1 && isName(inner[0]!) ? inner[0]!.value : undefined,
    },
    next: end + 1,
  };
}

/** PARTITION BY の文字列を読む。読めない形なら undefined */
export function readPartitionClause(text: string): PartitionClause | undefined {
  const tokens = lexTokens(text);
  if (!isWord(tokens[0], 'PARTITION') || !isWord(tokens[1], 'BY')) return undefined;
  const main = readKey(text, tokens, 2);
  if (!main) return undefined;
  let i = main.next;
  /** 語 word の後ろの数。10 進の整数でなければ undefined */
  const countAfter = (word: string) => {
    if (!isWord(tokens[i], word)) return undefined;
    const token = tokens[i + 1];
    i += 2;
    return token?.kind === 'number' && /^\d+$/.test(token.text) ? BigInt(token.text) : undefined;
  };
  const beforeCount = tokens[i - 1]!.end;
  const count = countAfter('PARTITIONS');
  const afterCount = tokens[i - 1]?.end ?? beforeCount;
  let sub: PartitionKey | undefined;
  let subcount: bigint | undefined;
  if (isWord(tokens[i], 'SUBPARTITION')) {
    const read = readKey(text, tokens, i + 2);
    if (!read) return undefined;
    sub = read.key;
    i = read.next;
    subcount = countAfter('SUBPARTITIONS');
  }
  const headerEnd = tokens[i - 1]?.end ?? afterCount;
  const listed = main.key.method === 'KEY' || main.key.columnsForm;
  return {
    ...main.key,
    header: text.slice(0, beforeCount) + text.slice(afterCount, headerEnd),
    noColumns: listed && main.key.listedNames.length === 0,
    count,
    sub,
    subcount,
    partitions: isPunct(tokens[i], '(') ? readPartitionDefinitions(text.slice(tokens[i]!.start)) : [],
  };
}

/** 定義の後ろの ENGINE = InnoDB などを読む */
function readOptions(tokens: readonly DdlToken[]): Map<string, string> {
  const options = new Map<string, string>();
  for (let i = 0; i < tokens.length; i += 1) {
    if (isWord(tokens[i], 'STORAGE')) continue;
    const name = isWord(tokens[i], 'DATA', 'INDEX') ? `${tokens[i]!.upper} ${tokens[(i += 1)]?.upper ?? ''}` : tokens[i]!.upper;
    if (isPunct(tokens[i + 1], '=')) i += 1;
    i += 1;
    if (tokens[i]) options.set(name, tokens[i]!.value);
  }
  return options;
}

/** text の最初の括弧の中の、パーティションの定義（PARTITION p0 VALUES …, …）を読む */
export function readPartitionDefinitions(text: string): PartitionDefinition[] {
  const tokens = lexTokens(text);
  const open = tokens.findIndex((t) => isPunct(t, '('));
  const end = open < 0 ? -1 : closingParen(tokens, open);
  if (end < 0) return [];
  return splitByComma(tokens.slice(open + 1, end)).map((items) => {
    let i = 2;
    let clause: PartitionDefinition['clause'];
    let paren = false;
    let values: DdlToken[][] = [];
    if (isWord(items[i], 'VALUES')) {
      clause = isWord(items[i + 1], 'LESS') ? 'LESS' : 'IN';
      i += clause === 'LESS' ? 3 : 2;
      if (isPunct(items[i], '(')) {
        paren = true;
        const valuesEnd = closingParen(items, i);
        values = splitByComma(items.slice(i + 1, valuesEnd));
        i = valuesEnd + 1;
      } else {
        values = [[items[i]!]];
        i += 1;
      }
    }
    const subOpen = items.findIndex((t, at) => at >= i && isPunct(t, '('));
    return {
      name: items[1]?.value ?? '',
      text: text.slice(items[0]!.start, items[items.length - 1]!.end),
      clause,
      paren,
      values,
      options: readOptions(items.slice(i, subOpen < 0 ? items.length : subOpen)),
      subpartitions:
        subOpen < 0
          ? []
          : splitByComma(items.slice(subOpen + 1, closingParen(items, subOpen))).map((sub) => ({
              name: sub[1]?.value ?? '',
              options: readOptions(sub.slice(2)),
            })),
    };
  });
}

function unnamedDefinition(index: number): PartitionDefinition {
  const name = `p${index}`;
  return { name, text: `PARTITION ${name}`, clause: undefined, paren: false, values: [], options: new Map(), subpartitions: [] };
}

/** 今のパーティション。定義を書かなかった HASH・KEY では、MySQL が p0、p1、… と名前を付ける */
export function currentPartitions(clause: PartitionClause): PartitionDefinition[] {
  if (clause.partitions.length > 0) return clause.partitions;
  return Array.from({ length: Number(clause.count ?? 1n) }, (_, i) => unnamedDefinition(i));
}

/** ADD PARTITION PARTITIONS n で足すパーティション。名前の番号は今のパーティションの数から始まる（MySQL 8.4 で確かめた） */
export function numberedPartitions(current: readonly PartitionDefinition[], count: number): PartitionDefinition[] {
  return Array.from({ length: count }, (_, i) => unnamedDefinition(current.length + i));
}

/** サブパーティションの名前。書かなければ、MySQL が p0sp0、p0sp1、… と名前を付ける */
export function subpartitionNames(clause: PartitionClause): string[] {
  if (!clause.sub) return [];
  return currentPartitions(clause).flatMap((partition) =>
    partition.subpartitions.length > 0 ? partition.subpartitions.map((sub) => sub.name) : defaultSubpartitionNames(clause, partition),
  );
}

function defaultSubpartitionNames(clause: PartitionClause, partition: PartitionDefinition): string[] {
  return Array.from({ length: Number(subpartitionCount(clause)) }, (_, i) => `${partition.name}sp${i}`);
}

/** パーティション 1 つあたりのサブパーティションの数。SUBPARTITION BY を書かなければ 1 */
export function subpartitionCount(clause: PartitionClause): bigint {
  if (!clause.sub) return 1n;
  return clause.subcount ?? BigInt(clause.partitions.find((p) => p.subpartitions.length > 0)?.subpartitions.length ?? 1);
}

/** パーティションを partitions に替えた PARTITION BY の文字列 */
export function partitionText(clause: PartitionClause, partitions: readonly PartitionDefinition[]): string {
  const numbered = partitions.every((partition, i) => partition.text === `PARTITION p${i}`);
  if (numbered && (clause.method === 'HASH' || clause.method === 'KEY')) return `${clause.header} PARTITIONS ${partitions.length}`;
  // 名前を書いたサブパーティションがあれば、書かなかったものにも MySQL が付ける名前を書く（SHOW CREATE TABLE と同じ）
  const named = clause.sub !== undefined && partitions.some((p) => p.subpartitions.length > 0);
  const text = (partition: PartitionDefinition) =>
    named && partition.subpartitions.length === 0
      ? `${partition.text} (${defaultSubpartitionNames(clause, partition).map((name) => `SUBPARTITION ${name}`).join(', ')})`
      : partition.text;
  // まとめ直して名前がすべて消えたときは、サブパーティションの数が分からなくなるので書き足す
  const count = clause.sub && clause.subcount === undefined && !named ? subpartitionCount(clause) : 1n;
  return `${clause.header}${count > 1n ? ` SUBPARTITIONS ${count}` : ''} (${partitions.map(text).join(', ')})`;
}
