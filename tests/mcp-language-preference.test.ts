import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DocsLang } from '../src/anydocs/types.ts';
import { loadConfig } from '../src/config.ts';
import { openDatabase } from '../src/db/index.ts';
import { MockEmbedder } from '../src/embedding/mock.ts';
import { Indexer } from '../src/index/indexer.ts';
import { MockLLM } from '../src/llm/mock.ts';
import { handleMcpRequest } from '../src/mcp/server.ts';
import { searchWithTrace, type AskDeps } from '../src/query/answer.ts';
import { fallbackRoute } from '../src/query/intent-router.ts';

const QUERY = 'How do I change my daily wallet transfer limit?';
const PAGES: Record<DocsLang, { title: string; slug: string; text: string }> = {
  en: { title: 'Wallet', slug: 'guide/wallet', text: `${QUERY} Open settings and change the daily limit.` },
  zh: { title: '钱包', slug: 'wallet', text: '钱包每日转账限额可在设置页面调整。' },
  'zh-Hans': { title: '钱包', slug: '指南/钱包', text: '钱包每日转账限额可在设置页面调整。' },
  'zh-Hant': { title: '錢包', slug: '指南/錢包', text: '錢包每日轉帳限額可在設定頁面調整。' },
};

type ToolResult = { isError?: boolean; content: Array<{ type: string; text?: string }> };
type SearchPayload = { count: number; hits: Array<{ page_id: string; lang: DocsLang; url: string; score: number }> };

async function setup(languages: DocsLang[] = ['en', 'zh-Hans', 'zh-Hant'], includeOutsideScope = false) {
  const root = await fs.mkdtemp(join(tmpdir(), 'ask-mcp-language-'));
  const db = openDatabase({ dbPath: ':memory:' });
  await fs.mkdir(join(root, 'navigation'));
  await fs.writeFile(join(root, 'anydocs.config.json'), JSON.stringify({ projectId: 'mcp-language', languages, defaultLanguage: languages[0] }));
  for (const lang of languages) {
    await fs.mkdir(join(root, 'pages', lang), { recursive: true });
    const sample = PAGES[lang];
    const writePage = async (id: string, slug: string, text: string) => {
      await fs.writeFile(join(root, 'pages', lang, `${id}.json`), JSON.stringify({
        id, lang, slug, title: sample.title, status: 'published',
        content: { version: 1, blocks: [{ type: 'paragraph', children: [{ type: 'text', text }] }] },
      }));
    };
    await writePage('wallet', sample.slug, sample.text);
    const items = [{ type: 'section', title: 'Guide', children: [{ type: 'page', pageId: 'wallet' }] }];
    if (includeOutsideScope) {
      await writePage('outside', 'outside', QUERY);
      items.push({ type: 'section', title: 'Other', children: [{ type: 'page', pageId: 'outside' }] });
    }
    await fs.writeFile(join(root, 'navigation', `${lang}.json`), JSON.stringify({ version: 1, items }));
  }
  const embedder = new MockEmbedder();
  const llm = new MockLLM();
  await new Indexer({ db, embedder, projectRoot: root }).fullReindex();
  const { config } = await loadConfig(root);
  const deps: AskDeps = {
    db, embedder, llm, reranker: null,
    rerankerConfig: config.reranker,
    retrievalConfig: { topK: 20, rrfK: 60, maxChunksHardCap: 20 },
    promptConfig: config.prompt,
    intentRouter: { route: async ({ question }) => ({ ...fallbackRoute(question), reason: 'mcp_search_no_router' }) },
  };
  const call = async (args: Record<string, unknown>): Promise<ToolResult> => {
    const response = await handleMcpRequest(new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search', arguments: args } }),
    }), {
      config: { enabled: true, tools: ['search'], rateLimitPerMinute: 60, allowedOrigins: [] },
      serverHost: '127.0.0.1', token: null, rateLimiter: { take: () => true },
      toolDeps: {
        db, embedder, reranker: null, rerankerConfig: config.reranker,
        retrievalConfig: deps.retrievalConfig!, promptConfig: config.prompt,
        intentRouter: deps.intentRouter!, resolveLlm: () => llm,
      },
    });
    assert.equal(response.status, 200);
    const rpc = await response.json() as { result?: ToolResult; error?: unknown };
    assert.equal(rpc.error, undefined);
    assert.ok(rpc.result);
    return rpc.result;
  };
  return {
    deps, embedder, llm, call,
    cleanup: async () => { db.close(); await fs.rm(root, { recursive: true, force: true }); },
  };
}

function hitsFrom(result: ToolResult): SearchPayload {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return JSON.parse(result.content.map((part) => part.text ?? '').join('')) as SearchPayload;
}

for (const lang of ['zh-Hant', 'zh-Hans'] as const) {
  test(`MCP search prefers ${lang} before top_k truncation for an English question`, async () => {
    const ctx = await setup();
    try {
      const raw = await searchWithTrace(ctx.deps, { question: QUERY }, 20);
      assert.equal(raw.trace.fused[0]?.lang, 'en');
      assert.ok(raw.trace.fused.some((hit) => hit.page_id === 'wallet' && hit.lang === lang));
      const payload = hitsFrom(await ctx.call({ query: QUERY, lang, top_k: 1 }));
      assert.equal(payload.count, 1);
      assert.equal(payload.hits[0]?.page_id, 'wallet');
      assert.equal(payload.hits[0]?.lang, lang);
      assert.equal(payload.hits[0]?.url, `/${lang}/${PAGES[lang].slug}`);
      const all = hitsFrom(await ctx.call({ query: QUERY, lang, top_k: 20 }));
      assert.equal(all.hits[0]?.lang, lang);
      assert.equal(all.hits.length, 3, 'other languages remain available after the preferred language');
      assert.equal(ctx.llm.calls.length, 0, 'search must remain LLM-free');
    } finally { await ctx.cleanup(); }
  });
}

test('MCP language preference preserves relevance order within each language group', async () => {
  const ctx = await setup(['en', 'zh-Hans', 'zh-Hant'], true);
  try {
    const raw = await searchWithTrace(ctx.deps, { question: QUERY }, 20);
    const preferred = raw.trace.fused.filter((hit) => hit.lang === 'zh-Hant');
    const fallback = raw.trace.fused.filter((hit) => hit.lang !== 'zh-Hant');
    assert.equal(preferred.length, 2);
    const payload = hitsFrom(await ctx.call({ query: QUERY, lang: 'zh-Hant', top_k: 3 }));
    assert.deepEqual(
      payload.hits.map((hit) => `${hit.page_id}:${hit.lang}`),
      [...preferred, ...fallback].slice(0, 3).map((hit) => `${hit.page_id}:${hit.lang}`),
    );
  } finally { await ctx.cleanup(); }
});

test('MCP search without the requested translation falls back with the real source language and URL', async () => {
  const ctx = await setup(['en']);
  try {
    const payload = hitsFrom(await ctx.call({ query: QUERY, lang: 'zh-Hant', top_k: 1 }));
    assert.equal(payload.count, 1);
    assert.equal(payload.hits[0]?.lang, 'en');
    assert.equal(payload.hits[0]?.url, '/en/guide/wallet');
  } finally { await ctx.cleanup(); }
});

test('MCP search without lang preserves the original global ranking for English and legacy Chinese queries', async () => {
  const ctx = await setup(['en', 'zh', 'zh-Hans', 'zh-Hant']);
  try {
    for (const query of [QUERY, PAGES.zh.text]) {
      const raw = await searchWithTrace(ctx.deps, { question: query }, 20);
      const expected = raw.trace.fused.map((hit) => `${hit.page_id}:${hit.lang}`);
      const payload = hitsFrom(await ctx.call({ query, top_k: 20 }));
      assert.deepEqual(payload.hits.map((hit) => `${hit.page_id}:${hit.lang}`), expected);
      const top = hitsFrom(await ctx.call({ query, top_k: 1 }));
      assert.deepEqual(top.hits, payload.hits.slice(0, 1));
    }
  } finally { await ctx.cleanup(); }
});

test('MCP language preference keeps the published subtree restriction', async () => {
  const ctx = await setup(['en', 'zh-Hans', 'zh-Hant'], true);
  try {
    const payload = hitsFrom(await ctx.call({ query: QUERY, lang: 'zh-Hant', scope_id: 'nav:zh-Hant.json:0', top_k: 20 }));
    assert.equal(payload.count, 1);
    assert.equal(payload.hits[0]?.page_id, 'wallet');
    assert.equal(payload.hits[0]?.lang, 'zh-Hant');
    assert.equal(payload.hits[0]?.url, '/zh-Hant/指南/錢包');
  } finally { await ctx.cleanup(); }
});

test('MCP search rejects conflicting language/scope and unknown scopes before retrieval', async () => {
  const ctx = await setup();
  try {
    const calls = ctx.embedder.calls;
    for (const [scope_id, code] of [['nav:zh-Hans.json:0', 'invalid_language'], ['nav:zh-Hant.json:999', 'invalid_scope']] as const) {
      const result = await ctx.call({ query: QUERY, lang: 'zh-Hant', scope_id, top_k: 1 });
      assert.equal(result.isError, true);
      assert.match(result.content.map((part) => part.text ?? '').join(''), new RegExp(code));
    }
    assert.equal(ctx.embedder.calls, calls);
  } finally { await ctx.cleanup(); }
});
