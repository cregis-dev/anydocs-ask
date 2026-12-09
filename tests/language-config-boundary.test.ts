import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db/index.ts';
import { MockEmbedder } from '../src/embedding/mock.ts';
import { Indexer } from '../src/index/indexer.ts';

const languages = ['en', 'zh-Hans', 'zh-Hant'] as const;

async function setup(initialConfig: Record<string, unknown> | null) {
  const root = await fs.mkdtemp(join(tmpdir(), 'ask-language-config-'));
  const configPath = join(root, 'anydocs.config.json');
  await fs.mkdir(join(root, 'navigation'));
  for (const lang of languages) {
    await fs.mkdir(join(root, 'pages', lang), { recursive: true });
    await fs.writeFile(join(root, 'pages', lang, 'wallet.json'), JSON.stringify({
      id: 'wallet', lang, slug: 'wallet', title: `${lang} wallet`, status: 'published',
      content: { version: 1, blocks: [{ type: 'paragraph', children: [{ type: 'text', text: `${lang} wallet transfer documentation.` }] }] },
    }));
    await fs.writeFile(join(root, 'navigation', `${lang}.json`), JSON.stringify({
      version: 1, items: [{ type: 'section', id: 'wallet', title: 'Wallet', children: [{ type: 'page', pageId: 'wallet' }] }],
    }));
  }
  await fs.mkdir(join(root, 'api-sources', 'specs'), { recursive: true });
  await fs.writeFile(join(root, 'api-sources', 'specs', 'wallet.json'), JSON.stringify({
    openapi: '3.1.0', info: { title: 'Wallet API' },
    paths: { '/wallet': { get: { operationId: 'getWallet', summary: 'Fetch wallet', responses: { '200': { description: 'Success' } } } } },
  }));
  await fs.writeFile(join(root, 'api-sources', 'wallet.json'), JSON.stringify({
    id: 'wallet', type: 'openapi', lang: 'zh-Hant', status: 'published',
    source: { kind: 'file', path: 'api-sources/specs/wallet.json' },
  }));
  if (initialConfig !== null) await fs.writeFile(configPath, JSON.stringify(initialConfig));
  const db = openDatabase({ dbPath: ':memory:' });
  const indexer = new Indexer({ db, embedder: new MockEmbedder(), projectRoot: root });
  await indexer.fullReindex();
  const pageKeys = () => (db.prepare('SELECT page_id, lang FROM pages ORDER BY lang, page_id').all() as Array<{ page_id: string; lang: string }>)
    .map((row) => `${row.lang}/${row.page_id}`);
  const chunkKeys = () => (db.prepare('SELECT DISTINCT page_id, lang FROM chunks ORDER BY lang, page_id').all() as Array<{ page_id: string; lang: string }>)
    .map((row) => `${row.lang}/${row.page_id}`);
  const assertIndexed = (keys: string[]) => {
    assert.deepEqual(pageKeys(), keys);
    assert.deepEqual(chunkKeys(), keys);
  };
  const writeConfig = async (config: Record<string, unknown>) => {
    await fs.writeFile(configPath, JSON.stringify(config));
    return indexer.applyChanges([{ action: 'change', absPath: configPath }]);
  };
  return { root, configPath, indexer, assertIndexed, writeConfig, cleanup: async () => { db.close(); await fs.rm(root, { recursive: true, force: true }); } };
}

const allPages = ['en/wallet', 'zh-Hans/wallet', 'zh-Hant/api-wallet-get-wallet', 'zh-Hant/wallet'];

test('language config: losing languages cannot republish ordinary or OpenAPI pages until explicit configuration returns', async () => {
  const ctx = await setup({ languages: ['en'], defaultLanguage: 'en' });
  try {
    ctx.assertIndexed(['en/wallet']);
    const missing = await ctx.writeConfig({ defaultLanguage: 'en' });
    ctx.assertIndexed([]);
    assert.ok(missing.warnings.some((warning) => /languages.*missing/i.test(warning)));
    for (const lang of languages) {
      await ctx.indexer.applyChanges([{ action: 'change', absPath: join(ctx.root, 'pages', lang, 'wallet.json') }]);
      ctx.assertIndexed([]);
    }
    await ctx.indexer.applyChanges([{ action: 'change', absPath: join(ctx.root, 'api-sources', 'wallet.json') }]);
    ctx.assertIndexed([]);
    await ctx.indexer.fullReindex();
    ctx.assertIndexed([]);
    await ctx.writeConfig({ languages: ['en', 'zh-Hans'], defaultLanguage: 'en' });
    ctx.assertIndexed(['en/wallet', 'zh-Hans/wallet']);
    await ctx.writeConfig({ languages: [...languages], defaultLanguage: 'en' });
    ctx.assertIndexed(allPages);
  } finally { await ctx.cleanup(); }
});

for (const initialConfig of [null, { defaultLanguage: 'en' }]) {
  test(`language config: legacy ${initialConfig === null ? 'without a config file' : 'without a languages field'} becomes strict after observing explicit languages`, async () => {
    const ctx = await setup(initialConfig);
    try {
      ctx.assertIndexed(allPages);
      await ctx.writeConfig({ defaultLanguage: 'en' });
      ctx.assertIndexed(allPages);
      await ctx.writeConfig({ languages: ['en'], defaultLanguage: 'en' });
      ctx.assertIndexed(['en/wallet']);
      await ctx.writeConfig({ defaultLanguage: 'en' });
      ctx.assertIndexed([]);
      await ctx.indexer.applyChanges([{ action: 'change', absPath: join(ctx.root, 'pages', 'zh-Hant', 'wallet.json') }]);
      ctx.assertIndexed([]);
      await ctx.writeConfig({ languages: ['en', 'zh-Hans'], defaultLanguage: 'en' });
      ctx.assertIndexed(['en/wallet', 'zh-Hans/wallet']);
    } finally { await ctx.cleanup(); }
  });
}

for (const value of [null, []]) {
  test(`language config: ${value === null ? 'an invalid explicit value' : 'an explicitly empty list'} does not permit a later legacy fallback`, async () => {
    const ctx = await setup(null);
    try {
      ctx.assertIndexed(allPages);
      await ctx.writeConfig({ languages: value });
      ctx.assertIndexed([]);
      await ctx.writeConfig({ defaultLanguage: 'en' });
      ctx.assertIndexed([]);
      await ctx.writeConfig({ languages: ['en'], defaultLanguage: 'en' });
      ctx.assertIndexed(['en/wallet']);
    } finally { await ctx.cleanup(); }
  });
}
