/**
 * Server-side query language detection (ARCH §6 step 1.5 / PRD §4.8).
 *
 * Two inputs decide the lang:
 *   1. scope_id — encodes the lang in its prefix (`nav:zh.json:...`); when
 *      present it overrides text detection (the user explicitly chose a
 *      lang-specific subtree).
 *   2. raw question text — CJK signal (unified ideographs + CJK punctuation)
 *      ratio against non-whitespace characters. ≥ 0.15 → 'zh', else 'en'.
 *
 * The threshold was tightened from 0.30 to 0.15 (and CJK punctuation added)
 * because real-world zh queries mix in English technical terms heavily:
 *   "如何配置 anydocs.config.json 里的 site.theme.id？" — 6 zh chars in 37
 *   "sessions、checkpoints、memory 有什么区别？" — 5 zh chars in 33
 * Both are clearly Chinese to a human but fell under the 30% bar. CJK
 * punctuation (、。？！「」《》…) adds extra signal so mostly-ASCII queries
 * with Chinese phrasing still tip over.
 *
 * Text-only detection intentionally retains legacy zh/en behavior. New
 * readers send context.lang to distinguish zh-Hans from zh-Hant reliably.
 */

import { DOCS_LANGS, isDocsLang, type DocsLang } from '../anydocs/types.ts';

const CJK_UNIFIED = /[一-鿿]/;
// Common CJK punctuation in zh-CN authored text. We count these as zh signal
// because a query that uses 、 or ？ instead of , and ? is almost always
// authored by a Chinese speaker, even if the rest is ASCII technical terms.
const CJK_PUNCT = /[　-〿＀-￯]/;
const NON_WS = /\S/;
const NAV_LANG_PREFIX = /^nav:([a-z]+(?:-[a-z]+)?)\.json:/i;

const ZH_RATIO_THRESHOLD = 0.15;
// Absolute CJK count threshold. Even when the ratio is under 15%, 3+ CJK
// chars by themselves are enough signal that the query is Chinese — without
// this, long queries with heavy English technical tokens like
// `anydocs.config.json 如何配置 site.theme.id` (4 CJK / ~37 chars ≈ 11%)
// got mis-detected as 'en'. Codex round-9 case.
const ZH_MIN_CJK_CHARS = 3;

/**
 * Pure text-only detector. Used directly when neither scope_id nor a known
 * current_page_id is available.
 */
export function detectLangFromText(text: string): DocsLang {
  let cjk = 0;
  let total = 0;
  for (const ch of text) {
    if (!NON_WS.test(ch)) continue;
    total++;
    if (CJK_UNIFIED.test(ch) || CJK_PUNCT.test(ch)) cjk++;
  }
  if (total === 0) return 'en'; // empty / whitespace-only → benign default
  if (cjk >= ZH_MIN_CJK_CHARS) return 'zh';
  return cjk / total >= ZH_RATIO_THRESHOLD ? 'zh' : 'en';
}

/**
 * Extract lang from a stable nav id. Returns null if the id is not the
 * `nav:<lang>.json:<dfs>` form (e.g. it's a raw page_id like
 * `p_frontend_auth`, which doesn't carry lang on its own).
 */
export function langFromScopeId(scopeId: string): DocsLang | null {
  const match = NAV_LANG_PREFIX.exec(scopeId);
  if (!match) return null;
  const lang = match[1]!.toLowerCase();
  return DOCS_LANGS.find((supported) => supported.toLowerCase() === lang) ?? null;
}

/** Reject unsupported script codes and contradictory language/subtree hints. */
export function validateLanguageContext(context?: { lang?: unknown; scope_id?: string | null }): string | null {
  const lang = context?.lang;
  if (lang === undefined || lang === null) return null;
  if (!isDocsLang(lang)) return 'context.lang must be en, zh, zh-Hans, or zh-Hant';
  const scopeLang = typeof context?.scope_id === 'string' ? langFromScopeId(context.scope_id) : null;
  if (scopeLang && scopeLang !== lang) return 'context.lang conflicts with the language of scope_id';
  return null;
}
