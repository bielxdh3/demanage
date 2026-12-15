/* eslint-disable simple-import-sort/imports -- Validate the disposable database before importing Prisma. */
import '@/test-support/require-disposable-database';

import cookieParser from 'cookie-parser';
import express from 'express';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { errorHandler, notFoundHandler } from '@/http/errors';
import { AUTH_COOKIE_NAME, signAuthToken } from '@/lib/auth';
import { prisma } from '@/lib/prisma';

import assetsRoutes from './assets';

const AS_OF = new Date('2095-10-10T12:00:00.000Z');
const CACHE_TO = new Date('2095-10-10T12:01:00.000Z');
const CACHE_PROVIDERS = ['awesomeapi', 'coinbase'];
const CACHE_KEYS = ['BTC_BRL_QUOTE', 'USD_BRL_QUOTE'];

async function createSyntheticUser(name: string) {
  return prisma.user.create({
    data: {
      name,
      email: `${name}-${randomUUID()}@example.invalid`,
      passwordHash: 'synthetic-test-only',
    },
  });
}

async function clearSyntheticQuoteCache() {
  // Quote lookups can fall back to any cached timestamp during a provider outage.
  await prisma.marketDataCache.deleteMany({
    where: {
      provider: { in: CACHE_PROVIDERS },
      key: { in: CACHE_KEYS },
    },
  });
}

test('GET /assets and GET /assets/:asset summarize BTC/USD with synthetic data and owner scope', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: AS_OF });
  const providerUrls: string[] = [];
  let providerFails = false;
  const localFetch = globalThis.fetch;
  const app = express();
  app.use(cookieParser());
  app.use('/assets', assetsRoutes);
  app.use(notFoundHandler);
  app.use(errorHandler);

  t.mock.method(
    globalThis,
    'fetch',
    async (
      input: Parameters<typeof globalThis.fetch>[0],
      init?: Parameters<typeof globalThis.fetch>[1],
    ) => {
      const url = String(input);
      if (url.startsWith('http://127.0.0.1:')) return localFetch(input, init);
      providerUrls.push(url);
      if (providerFails) throw new TypeError('synthetic provider outage');
      if (url.includes('coinbase.com')) {
        return new Response(JSON.stringify({ data: { amount: '51234.56789123' } }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('awesomeapi.com.br')) {
        return new Response(JSON.stringify({ USDBRL: { bid: '5.43210987' } }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected synthetic provider URL: ${url}`);
    },
  );

  const users: string[] = [];
  let server: ReturnType<typeof app.listen> | undefined;
  try {
    await clearSyntheticQuoteCache();
    const owner = await createSyntheticUser('asset-summary-owner');
    users.push(owner.id);
    const otherOwner = await createSyntheticUser('asset-summary-other-owner');
    users.push(otherOwner.id);
    await prisma.assetTransaction.create({
      data: {
        userId: owner.id,
        asset: 'BTC',
        type: 'BUY',
        quantity: '0.125',
        cashAmountBrl: '6250.00',
        feeAmountBrl: '12.34',
        costBasisKnown: true,
        date: AS_OF,
      },
    });

    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const cookie = (ownerId: string) =>
      `${AUTH_COOKIE_NAME}=${signAuthToken(ownerId, 0)}`;
    const request = (path: string, ownerId = owner.id) =>
      fetch(`${origin}${path}`, { headers: { Cookie: cookie(ownerId) } });

    const listResponse = await request('/assets');
    assert.equal(listResponse.status, 200);
    const list = (await listResponse.json()) as {
      BTC: Record<string, unknown>;
      USD: Record<string, unknown>;
    };
    assert.deepEqual(Object.keys(list), ['BTC', 'USD']);
    assert.equal(list.BTC.quantity, '0.125');
    assert.equal(list.BTC.knownQuantity, '0.125');
    assert.equal(list.BTC.investedBrl, '6250');
    assert.equal(list.BTC.feesBrl, '12.34');
    assert.equal(list.BTC.quoteBrl, '51234.56789123');
    assert.equal(list.BTC.marketValueBrl, '6404.32098640375');
    assert.equal(list.USD.quantity, '0');
    assert.equal(list.USD.averageCostBrl, null);
    assert.equal(list.USD.totalPnlPercent, null);
    const btcQuote = list.BTC.quote as Record<string, unknown>;
    assert.equal(btcQuote.valueBrl, '51234.56789123');
    assert.equal(btcQuote.stale, false);
    assert.equal(btcQuote.provider, 'coinbase');
    assert.match(String(btcQuote.asOf), /^\d{4}-\d{2}-\d{2}T/);

    const btcResponse = await request('/assets/BTC');
    assert.equal(btcResponse.status, 200);
    const btc = (await btcResponse.json()) as Record<string, unknown>;
    assert.equal(btc.asset, 'BTC');
    assert.equal(btc.marketValueBrl, '6404.32098640375');

    const usdResponse = await request('/assets/usd');
    assert.equal(usdResponse.status, 200);
    const usd = (await usdResponse.json()) as Record<string, unknown>;
    assert.equal(usd.asset, 'USD');
    assert.equal(usd.quoteBrl, '5.43210987');
    assert.equal(usd.averageCostBrl, null);
    assert.equal(usd.totalPnlPercent, null);

    const otherOwnerResponse = await request('/assets', otherOwner.id);
    assert.equal(otherOwnerResponse.status, 200);
    const otherOwnerSummary = (await otherOwnerResponse.json()) as {
      BTC: Record<string, unknown>;
      USD: Record<string, unknown>;
    };
    assert.equal(otherOwnerSummary.BTC.quantity, '0');
    assert.equal(otherOwnerSummary.USD.quantity, '0');
    const otherOwnerBtcResponse = await request('/assets/BTC', otherOwner.id);
    assert.equal(otherOwnerBtcResponse.status, 200);
    assert.equal(
      ((await otherOwnerBtcResponse.json()) as { quantity: string }).quantity,
      '0',
    );

    const cacheRows = await prisma.marketDataCache.findMany({
      where: {
        provider: { in: CACHE_PROVIDERS },
        key: { in: CACHE_KEYS },
        at: { gte: AS_OF, lt: CACHE_TO },
      },
      select: { provider: true, key: true, value: true },
    });
    assert.deepEqual(
      cacheRows
        .map(({ provider, key, value }) => ({ provider, key, value: value.toFixed() }))
        .sort((left, right) => left.provider.localeCompare(right.provider)),
      [
        { provider: 'awesomeapi', key: 'USD_BRL_QUOTE', value: '5.43210987' },
        { provider: 'coinbase', key: 'BTC_BRL_QUOTE', value: '51234.56789123' },
      ],
    );

    await clearSyntheticQuoteCache();
    providerFails = true;
    const failedList = await request('/assets');
    assert.equal(failedList.status, 503);
    assert.deepEqual(await failedList.json(), {
      error: 'Não foi possível obter as cotações e não há cache suficiente',
    });

    const failedQuote = await request('/assets/BTC');
    assert.equal(failedQuote.status, 503);
    assert.deepEqual(await failedQuote.json(), {
      error: 'Cotação indisponível e sem cache',
    });
    assert.ok(providerUrls.every((url) => url.startsWith('https://')));
  } finally {
    const activeServer = server;
    if (activeServer) {
      await new Promise<void>((resolve, reject) => {
        activeServer.close((error) => (error ? reject(error) : resolve()));
      });
    }
    if (users.length > 0) {
      await prisma.assetTransaction.deleteMany({
        where: { userId: { in: users } },
      });
      await prisma.user.deleteMany({ where: { id: { in: users } } });
    }
    await clearSyntheticQuoteCache();
  }
});
