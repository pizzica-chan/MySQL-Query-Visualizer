import type { SourceSpan } from './types';

/** 全角の空白と、半角に対応する全角の記号（，（）＝ など）。英数字の全角（ａ、１）は名前に使えるので含めない */
const FULL_WIDTH_SEPARATOR_RE = /[\u3000\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff5e]/;
/**
 * SQL の区切りにならない、半角の空白に見える文字。Web ページや文書からのコピーで混ざる（NBSP など）。
 * MySQL は U+0080〜U+FFFF を名前の文字として読むので、NBSP などは前後の語とつながる。
 * 幅の無い文字（U+200B）と BOM（U+FEFF）は名前の文字にも空白にもならず、MySQL は構文エラーにする（本物の MySQL 8.0 で確かめた）。
 * 全角の空白（U+3000）は FULL_WIDTH_SEPARATOR_RE が先に扱う
 */
const INVISIBLE_SPACE_RE = /[\u00a0\u1680\u2000-\u200b\u2028\u2029\u202f\u205f\ufeff]/;

/** 区切りに見えて区切りにならない文字の最初の位置。無ければ -1 */
export function separatorLookalikeIndex(text: string): number {
  const fullWidth = text.search(FULL_WIDTH_SEPARATOR_RE);
  const invisible = text.search(INVISIBLE_SPACE_RE);
  if (fullWidth < 0) return invisible;
  return invisible < 0 ? fullWidth : Math.min(fullWidth, invisible);
}

/** 位置 index にある、区切りに見えて区切りにならない文字の説明。at は行と列の書き方（「1 行 5 列」） */
export function separatorLookalikeMessage(ch: string, index: number, at: string): { message: string; span: SourceSpan } {
  const span = { start: index, end: index + 1 };
  if (INVISIBLE_SPACE_RE.test(ch)) {
    const code = `U+${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
    return {
      message: `${at}に、空白のように見えても SQL の区切りにならない文字（${code}）があります。半角の空白に置き換えるか、取り除いてください`,
      span,
    };
  }
  const message =
    ch === '\u3000'
      ? `${at}に全角の空白があります。全角の空白は区切りにならず、前後の語とつながった名前として読まれます。半角の空白にしてください`
      : `${at}の「${ch}」は全角の文字です。SQL の記号は半角（「${String.fromCharCode(ch.charCodeAt(0) - 0xfee0)}」）で書いてください`;
  return { message, span };
}
