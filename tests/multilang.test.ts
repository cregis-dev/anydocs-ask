import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DOCS_LANGS, isDocsLang, type DocsLang } from '../src/anydocs/types.ts';
import { loadProject } from '../src/anydocs/loader.ts';
import { classifyPath } from '../src/index/paths.ts';
import { langFromScopeId } from '../src/query/lang.ts';
import { postprocess } from '../src/query/postprocess.ts';
import { ask } from '../src/query/answer.ts';
import type { AskRequest } from '../src/query/types.ts';
import { openDatabase } from '../src/db/index.ts';
import { MockEmbedder } from '../src/embedding/mock.ts';
import { MockLLM } from '../src/llm/mock.ts';
import { Indexer } from '../src/index/indexer.ts';
import { ProjectWatcher } from '../src/index/watcher.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { Runtime } from '../src/server/runtime.ts';
import { createApp } from '../src/server/app.ts';
import { loadConfig } from '../src/config.ts';
import { AgenticRagRunner } from '../src/agent/runner.ts';
import { EvidenceService } from '../src/agent/evidence.ts';
import { MockLanguageModelV3 } from 'ai/test';

const samples: Record<DocsLang, { title: string; body: string; slug: string }> = {
  en: { title: 'Wallet guide', body: 'wallet_limit controls the daily wallet transfer limit.', slug: 'guide/wallet' },
  zh: { title: '旧版钱包指南', body: 'wallet_limit 控制钱包每日转账限额。', slug: 'wallet' },
  'zh-Hans': { title: '简体钱包指南', body: 'wallet_limit 控制钱包每日转账限额。', slug: '指南/钱包' },
  'zh-Hant': { title: '繁體錢包指南', body: 'wallet_limit 控制錢包每日轉帳限額。', slug: '指南/錢包' },
};

async function setup(languages: readonly DocsLang[] = DOCS_LANGS) {
  const root = await fs.mkdtemp(join(tmpdir(), 'ask-multilang-'));
  await fs.mkdir(join(root, 'navigation'));
  await fs.writeFile(join(root, 'anydocs.config.json'), JSON.stringify({ projectId: 'multi', languages, defaultLanguage: languages.at(-1) }));
  for (const lang of languages) {
    await fs.mkdir(join(root, 'pages', lang), { recursive: true });
    await fs.writeFile(join(root, 'navigation', `${lang}.json`), JSON.stringify({
      version: 1, items: [{ type: 'section', title: samples[lang].title, children: [{ type: 'page', pageId: 'wallet' }] }],
    }));
    for (const status of ['published', 'draft', 'in_review']) {
      const id = status === 'published' ? 'wallet' : status;
      await fs.writeFile(join(root, 'pages', lang, `${id}.json`), JSON.stringify({
        id, lang, slug: status === 'published' ? samples[lang].slug : status,
        title: samples[lang].title, status,
        content: { version: 1, blocks: [{ type: 'paragraph', children: [{ type: 'text', text: samples[lang].body }] }] },
      }));
    }
  }
  const db = openDatabase({ dbPath: ':memory:' });
  const embedder = new MockEmbedder();
  const llm = new MockLLM();
  const indexer = new Indexer({ db, embedder, projectRoot: root });
  const stats = await indexer.fullReindex();
  return { root, db, embedder, llm, indexer, stats, cleanup: async () => { db.close(); await fs.rm(root, { recursive: true, force: true }); } };
}

test('multilang: loader, indexing and watcher retain all four language codes and publish only public pages', async () => {
  const ctx = await setup();
  try {
    const project = await loadProject(ctx.root);
    assert.equal(project.defaultLanguage, 'zh-Hant');
    assert.deepEqual([...project.pagesByLangAndId.keys()].sort(), [...DOCS_LANGS].sort());
    assert.equal(ctx.stats.warnings.length, 0);
    const pages = ctx.db.prepare('SELECT page_id, lang, url FROM pages ORDER BY lang').all() as Array<{ page_id: string; lang: DocsLang; url: string }>;
    assert.equal(pages.length, 4);
    for (const row of pages) {
      assert.equal(row.page_id, 'wallet');
      assert.equal(row.url, `/${row.lang}/${samples[row.lang].slug}`);
      assert.deepEqual(classifyPath(join(ctx.root, 'pages', row.lang, 'wallet.json'), ctx.root), { kind: 'page', lang: row.lang });
      assert.deepEqual(classifyPath(join(ctx.root, 'navigation', `${row.lang}.json`), ctx.root), { kind: 'navigation', lang: row.lang });
    }
    const changedPath = join(ctx.root, 'pages', 'zh-Hant', 'wallet.json');
    const changedPage = JSON.parse(await fs.readFile(changedPath, 'utf8'));
    changedPage.content.blocks[0].children[0].text += ' Changed traditional content wallet_hash.';
    await fs.writeFile(changedPath, JSON.stringify(changedPage));
    const changed = await ctx.indexer.applyChanges([{ action: 'change', absPath: changedPath }]);
    assert.equal(changed.chunks.writtenPages, 1);
    assert.ok(ctx.db.prepare("SELECT 1 FROM chunks WHERE lang = 'zh-Hant' AND text LIKE '%wallet_hash%'").get());
    assert.equal(isDocsLang('zh-hans'), false);
    assert.equal(langFromScopeId('nav:zh-Hans.json:0'), 'zh-Hans');
    assert.equal(langFromScopeId('nav:zh-Hant.json:0'), 'zh-Hant');
    assert.equal(langFromScopeId('nav:fr.json:0'), null);
  } finally { await ctx.cleanup(); }
});

for (const lang of ['en', 'zh-Hans', 'zh-Hant'] as const) {
  test(`multilang: ${lang} request selects matching translated page and citation despite identical page IDs`, async () => {
    const ctx = await setup();
    try {
      const result = await ask(ctx, { question: 'What is wallet_limit?', context: { current_page_id: 'wallet', lang } });
      assert.equal(result.type, 'answer');
      if (result.type !== 'answer') return;
      assert.equal(result.answer_lang, lang);
      assert.equal(result.translation_notice, null);
      assert.ok(result.citations.length > 0);
      for (const citation of result.citations) {
        assert.equal(citation.lang, lang);
        assert.equal(citation.page_id, 'wallet');
        assert.ok(citation.url?.startsWith(`/${lang}/${samples[lang].slug}`));
      }
      if (lang === 'zh-Hant') assert.match(ctx.llm.calls.at(-1)!.systemPrompt, /答案必須使用繁體中文/);
      if (lang === 'zh-Hans') assert.match(ctx.llm.calls.at(-1)!.systemPrompt, /答案必须使用简体中文/);
    } finally { await ctx.cleanup(); }
  });
}

test('multilang: language-bearing subtree works without context.lang and contradictory hints are rejected', async () => {
  const ctx = await setup();
  try {
    const result = await ask(ctx, { question: 'What is wallet_limit?', context: { scope_id: 'nav:zh-Hant.json:0' } });
    assert.equal(result.type, 'answer');
    if (result.type === 'answer') {
      assert.equal(result.answer_lang, 'zh-Hant');
      assert.ok(result.citations.every((c) => c.lang === 'zh-Hant'));
    }
    for (const context of [
      { lang: 'zh-hant' },
      { lang: 'fr' },
      { lang: 'zh-Hans', scope_id: 'nav:zh-Hant.json:0' },
    ]) {
      const invalid = await ask(ctx, { question: 'wallet_limit', context } as AskRequest);
      assert.equal(invalid.type, 'error');
      if (invalid.type === 'error') assert.equal(invalid.code, 'invalid_language');
    }
  } finally { await ctx.cleanup(); }
});

test('multilang: omitted language retains legacy Chinese detection and missing translation keeps true source language', async () => {
  const legacy = await setup(['zh', 'en']);
  try {
    const result = await ask(legacy, { question: 'wallet_limit 的钱包限额是什么？' });
    assert.equal(result.type, 'answer');
    if (result.type === 'answer') assert.equal(result.answer_lang, 'zh');
  } finally { await legacy.cleanup(); }
  const ctx = await setup(['en']);
  try {
    const result = await ask(ctx, { question: 'wallet_limit', context: { lang: 'zh-Hant' } });
    assert.equal(result.type, 'answer');
    if (result.type !== 'answer') return;
    assert.equal(result.answer_lang, 'zh-Hant');
    assert.equal(result.translation_notice, '原文為其他語言，已為您翻譯重點。');
    assert.ok(result.citations.length > 0);
    assert.ok(result.citations.every((c) => c.lang === 'en' && c.source_lang === 'en'));
  } finally { await ctx.cleanup(); }
});

test('multilang: long Traditional Chinese output truncates safely', () => {
  const output = postprocess({ answerLang: 'zh-Hant', rawAnswer: '文'.repeat(4100), chunkById: new Map() });
  assert.ok(output.answer_md.endsWith('…（答案過長已截斷）'));
  assert.ok(output.answer_md.length <= 4000);
});

test('multilang: HTTP JSON/stream accept language and reject invalid hints; MCP fetch_page returns requested script', async () => {
  const ctx = await setup(['en', 'zh-Hans', 'zh-Hant']);
  const { config } = await loadConfig(ctx.root);
  config.agent.enabled = false;
  config.runs.enabled = false;
  config.mcp.enabled = true;
  config.mcp.tools = ['fetch_page', 'search', 'ask'];
  const runtime = new Runtime({ projectRoot: ctx.root, stateRoot: join(ctx.root, 'state'), db: ctx.db, embedder: ctx.embedder, llm: ctx.llm, config, skipWatcher: true });
  try {
    await runtime.start();
    const app = createApp({ runtime });
    for (const path of ['/v1/ask', '/v1/ask/stream']) {
      const response = await app.request(path + '?dry_run=1', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question: 'wallet_limit', context: { lang: 'zh-Hant' } }) });
      assert.equal(response.status, 200);
      assert.match(await response.text(), /zh-Hant/);
      const invalid = await app.request(path + '?dry_run=1', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question: 'wallet_limit', context: { lang: 'fr' } }) });
      assert.equal(invalid.status, path.endsWith('/stream') ? 200 : 400); // SSE keeps its established result-error protocol.
      assert.match(await invalid.text(), /invalid_language/);
    }
    const response = await app.request('/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fetch_page', arguments: { page_id: 'wallet', lang: 'zh-Hant' } } }) });
    assert.equal(response.status, 200);
    const payload = await response.json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
    assert.notEqual(payload.result.isError, true);
    const text = payload.result.content.map((c) => c.text).join('');
    assert.match(text, /Language: zh-Hant/);
    assert.match(text, /繁體錢包指南/);
    assert.match(text, /\/zh-Hant\/指南\/錢包/);
    const asked = await app.request('/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ask', arguments: { question: 'What is wallet_limit?', lang: 'zh-Hant' } } }) });
    const askedPayload = await asked.json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
    assert.notEqual(askedPayload.result.isError, true);
    assert.match(askedPayload.result.content.map((c) => c.text).join(''), /\/zh-Hant\/指南\/錢包/);
    assert.match(ctx.llm.calls.at(-1)!.systemPrompt, /答案必須使用繁體中文/);
  } finally { await runtime.stop(); await ctx.cleanup(); }
});


test('multilang: Simplified Chinese OpenAPI descriptors produce indexed API pages', async () => {
  const ctx = await setup(['en', 'zh-Hans', 'zh-Hant']);
  try {
    await fs.mkdir(join(ctx.root, 'api-sources', 'specs'), { recursive: true });
    await fs.writeFile(join(ctx.root, 'api-sources', 'specs', 'wallet.json'), JSON.stringify({
      openapi: '3.1.0', info: { title: 'Wallet API' }, paths: { '/wallet': { get: { operationId: 'getWallet', summary: '查询钱包', responses: { '200': { description: 'Success' } } } } },
    }));
    await fs.writeFile(join(ctx.root, 'api-sources', 'wallet.json'), JSON.stringify({
      id: 'wallet', type: 'openapi', lang: 'zh-Hans', status: 'published',
      source: { kind: 'file', path: 'api-sources/specs/wallet.json' },
      display: { title: 'Wallet API' }, runtime: { routeBase: '/zh-Hans/reference/wallet' },
    }));
    const project = await loadProject(ctx.root);
    assert.ok(!project.warnings.some((w) => /invalid lang/.test(w)));
    const api = [...project.pagesByLangAndId.get('zh-Hans')!.values()].find((p) => p.slug.startsWith('reference/wallet'));
    assert.ok(api, JSON.stringify(project.warnings));
    assert.equal(api.lang, 'zh-Hans');
    await ctx.indexer.fullReindex();
    assert.ok(ctx.db.prepare("SELECT 1 FROM pages WHERE page_id = ? AND lang = 'zh-Hans'").get(api.id));
  } finally { await ctx.cleanup(); }
});

for (const hasTranslation of [true, false]) {
test(`multilang: Agent mode preserves Traditional Chinese intent with translation=${hasTranslation}`, async () => {
  const ctx = await setup(hasTranslation ? ['en', 'zh-Hans', 'zh-Hant'] : ['en']);
  try {
    const evidence = new EvidenceService({ db: ctx.db, searchDeps: ctx }).readDoc({ pageId: 'wallet', lang: 'zh-Hant' });
    const generated = (content: unknown[], finish: 'tool-calls' | 'stop') => ({
      content, finishReason: { unified: finish, raw: finish },
      usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } }, warnings: [],
    } as never);
    const responses = [
      generated([{ type: 'tool-call', toolCallId: 'find', toolName: 'searchDocs', input: JSON.stringify({ query: 'wallet_limit', requiredFacts: [{ description: 'wallet limit', searchTerms: ['wallet_limit'] }] }) }], 'tool-calls'),
      generated([{ type: 'tool-call', toolCallId: 'read', toolName: 'readDoc', input: JSON.stringify({ pageId: 'wallet', lang: 'zh-Hant', mode: 'page' }) }], 'tool-calls'),
      generated([{ type: 'text', text: `wallet_limit 控制錢包每日轉帳限額。[${evidence.evidenceId}]` }], 'stop'),
    ];
    const calls: string[] = [];
    const model = new MockLanguageModelV3({ doGenerate: (options) => {
      calls.push(JSON.stringify(options.prompt));
      assert.ok(responses.length > 0, 'unexpected extra model call');
      return responses.shift()!;
    } });
    const runner = new AgenticRagRunner({ model, modelId: 'mock', askDeps: ctx, config: { enabled: true, maxSteps: 5, maxDiscoveryCalls: 2, maxReadCalls: 2, maxSupplementalSearchCalls: 1, readTokenLimit: 3300 } });
    const response = await runner.ask({ question: 'What is wallet_limit?', context: { current_page_id: 'wallet', lang: 'zh-Hant' } });
    assert.equal(response.result.type, 'answer', JSON.stringify(response.result));
    if (response.result.type !== 'answer') return;
    assert.equal(response.result.answer_lang, 'zh-Hant');
    assert.equal(response.result.citations[0]?.lang, hasTranslation ? 'zh-Hant' : 'en');
    assert.equal(response.result.translation_notice, hasTranslation ? null : '原文為其他語言，已為您翻譯重點。');
    assert.ok(response.result.citations[0]?.url?.startsWith(hasTranslation ? '/zh-Hant/指南/錢包' : '/en/guide/wallet'));
    assert.match(calls[0]!, /Traditional Chinese/);
  } finally { await ctx.cleanup(); }
});


}

test('multilang: disabled language directories stay private and configuration updates rebuild enabled chunks', async () => {
  const ctx = await setup(['en', 'zh-Hans', 'zh-Hant']);
  try {
    const configPath = join(ctx.root, 'anydocs.config.json');
    await fs.writeFile(configPath, JSON.stringify({ projectId: 'multi', defaultLanguage: 'en', languages: ['en', 'zh-Hans'] }));
    await ctx.indexer.fullReindex();
    assert.equal(ctx.db.prepare("SELECT count(*) AS n FROM pages WHERE lang = 'zh-Hant'").get().n, 0);
    assert.equal(ctx.db.prepare("SELECT count(*) AS n FROM chunks WHERE lang = 'zh-Hant'").get().n, 0);
    await fs.writeFile(configPath, JSON.stringify({ projectId: 'multi', defaultLanguage: 'en', languages: ['en', 'zh-Hans', 'zh-Hant'] }));
    await ctx.indexer.applyChanges([{ action: 'change', absPath: configPath }]);
    assert.equal(ctx.db.prepare("SELECT count(*) AS n FROM pages WHERE lang = 'zh-Hant'").get().n, 1);
    assert.ok(ctx.db.prepare("SELECT 1 FROM chunks WHERE lang = 'zh-Hant'").get());
  } finally { await ctx.cleanup(); }
});

test('multilang: required review must have nonblank approvedAt before any page is indexed', async () => {
  const ctx = await setup(['en', 'zh-Hans', 'zh-Hant']);
  try {
    const pagePath = join(ctx.root, 'pages', 'zh-Hant', 'wallet.json');
    const page = JSON.parse(await fs.readFile(pagePath, 'utf8'));
    for (const approvedAt of [undefined, '', '   ']) {
      page.review = { required: true, approvedAt };
      await fs.writeFile(pagePath, JSON.stringify(page));
      await ctx.indexer.applyChanges([{ action: 'change', absPath: pagePath }]);
      assert.equal(ctx.db.prepare("SELECT count(*) AS n FROM pages WHERE lang = 'zh-Hant'").get().n, 0);
      assert.equal(ctx.db.prepare("SELECT count(*) AS n FROM chunks WHERE lang = 'zh-Hant'").get().n, 0);
    }
    page.review = { required: true, approvedAt: '2026-12-07T00:00:00Z' };
    await fs.writeFile(pagePath, JSON.stringify(page));
    await ctx.indexer.applyChanges([{ action: 'change', absPath: pagePath }]);
    assert.ok(ctx.db.prepare("SELECT 1 FROM chunks WHERE lang = 'zh-Hant'").get());
  } finally { await ctx.cleanup(); }
});

test('multilang: natural-language Agent discovery retains a preferred translation with a shared page ID', async () => {
  const ctx = await setup(['en', 'zh-Hans', 'zh-Hant']);
  try {
    const service = new EvidenceService({ db: ctx.db, searchDeps: ctx });
    const result = await service.searchDocs({ query: 'What is the daily wallet transfer limit?', lang: 'zh-Hant', limit: 1 });
    assert.equal(result.candidates[0]?.lang, 'zh-Hant');
    assert.equal(result.candidates[0]?.page_id, 'wallet');
  } finally { await ctx.cleanup(); }
});


test('multilang: live watcher removes disabled language data and restores chunks when enabled again', async () => {
  const ctx = await setup(['en', 'zh-Hans', 'zh-Hant']);
  const errors: unknown[] = [];
  let applied = 0;
  const watcher = new ProjectWatcher({ projectRoot: ctx.root, indexer: ctx.indexer, debounceMs: 10, awaitWriteFinishMs: 50, onApplied: () => { applied += 1; }, onError: (error) => errors.push(error) });
  watcher.start();
  await watcher.ready();
  const hasHant = () => Boolean(ctx.db.prepare("SELECT 1 FROM chunks WHERE lang = 'zh-Hant'").get());
  async function waitFor(check: () => boolean) {
    const deadline = Date.now() + 4000;
    while (!check() && Date.now() < deadline) await delay(25);
    assert.ok(check(), 'watcher did not apply language configuration change');
    assert.deepEqual(errors, []);
  }
  try {
    await fs.writeFile(join(ctx.root, 'anydocs.config.json'), JSON.stringify({ languages: ['en', 'zh-Hans'], defaultLanguage: 'en' }));
    await waitFor(() => applied >= 1 && !hasHant());
    await fs.writeFile(join(ctx.root, 'anydocs.config.json'), JSON.stringify({ languages: ['en', 'zh-Hans', 'zh-Hant'], defaultLanguage: 'en' }));
    await waitFor(() => applied >= 2 && hasHant());
  } finally { await watcher.stop(); await ctx.cleanup(); }
});


test('multilang: removing an observed config cannot republish disabled languages on subsequent page events', async () => {
  const ctx = await setup(['en', 'zh-Hans', 'zh-Hant']);
  try {
    const configPath = join(ctx.root, 'anydocs.config.json');
    await fs.writeFile(configPath, JSON.stringify({ languages: ['en', 'zh-Hans'] }));
    await ctx.indexer.applyChanges([{ action: 'change', absPath: configPath }]);
    await fs.rm(configPath);
    await ctx.indexer.applyChanges([{ action: 'unlink', absPath: configPath }]);
    assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM pages').get().n, 0);
    await ctx.indexer.applyChanges([{ action: 'change', absPath: join(ctx.root, 'pages', 'zh-Hant', 'wallet.json') }]);
    assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM chunks').get().n, 0);
    await fs.writeFile(configPath, JSON.stringify({ languages: ['en', 'zh-Hans'] }));
    await ctx.indexer.applyChanges([{ action: 'add', absPath: configPath }]);
    assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM pages').get().n, 2);
    assert.equal(ctx.db.prepare("SELECT count(*) AS n FROM chunks WHERE lang = 'zh-Hant'").get().n, 0);
  } finally { await ctx.cleanup(); }
});
