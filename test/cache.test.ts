// Copyright (c) 2024 Cloudflare, Inc.
// SPDX-License-Identifier: Apache-2.0

import { PRIVATE_TOKEN_ISSUER_DIRECTORY } from '@cloudflare/privacypass-ts';
import {
	APICache,
	getDirectoryCache,
	InMemoryCache,
	InMemoryCryptoKeyCache,
	shouldRevalidate,
	STALE_WHILE_REVALIDATE_IN_MS,
} from '../src/cache';
import { clearDateMocks, getContext, mockDateNow, MockCache } from './mocks';

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../src/index';

const sampleURL = 'http://localhost';
const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

describe('cache revalidation', () => {
	const rotateURL = `${sampleURL}/admin/rotate`;

	const initializeKeys = async (numberOfKeys = 1): Promise<void> => {
		const rotateRequest = new IncomingRequest(rotateURL, { method: 'POST' });
		const ctx = new createExecutionContext();

		for (let i = 0; i < numberOfKeys; i += 1) {
			await worker.fetch(rotateRequest, env, ctx);
		}
	};

	beforeEach(async () => {
		await initializeKeys();
	});

	afterEach(async () => {
		vi.clearAllMocks();
	});

	it('should not revalidate before expiration', () => {
		const expiration = new Date(Date.now());
		expect(shouldRevalidate(expiration)).toBe(false);
	});

	it('should revalidate when after expiration and staleness', () => {
		const expiration = new Date(Date.now() - STALE_WHILE_REVALIDATE_IN_MS);
		expect(shouldRevalidate(expiration)).toBe(true);
	});

	it('should not always revalidate when after expiration but still within staleness interval', () => {
		const expiration = new Date(Date.now() - STALE_WHILE_REVALIDATE_IN_MS / 2);
		let hasSeenFalse = false;
		let hasSeenTrue = false;
		for (let i = 0; i < 1_000_000; i += 1) {
			if (shouldRevalidate(expiration)) {
				hasSeenTrue = true;
			} else {
				hasSeenFalse = true;
			}
		}
		expect(hasSeenFalse).toBe(true);
		expect(hasSeenTrue).toBe(true);
	});

	it('should be split by hostnames', async () => {
		const mockCaches: Map<string, MockCache> = new Map();
		const spy = vi.spyOn(caches, 'open').mockImplementation(async (name: string) => {
			if (!mockCaches.has(name)) {
				mockCaches.set(name, new MockCache());
			}
			return mockCaches.get(name) as unknown as Cache;
		});

		const domainARequest = new IncomingRequest(`${sampleURL}${PRIVATE_TOKEN_ISSUER_DIRECTORY}`);
		const ctx = new createExecutionContext();

		const domainBRequest = new IncomingRequest(
			`http://cache2.test${PRIVATE_TOKEN_ISSUER_DIRECTORY}`
		);
		const ctx2 = new createExecutionContext();

		const mockCache = (await getDirectoryCache()) as unknown as MockCache;

		// request for the first domain populates the cache and uses one entry
		const response = await worker.fetch(domainARequest, env, ctx);
		expect(response.ok).toBe(true);
		expect(Object.entries(mockCache.cache)).toHaveLength(1);

		// request for the second domain populates the cache and uses a new entry
		const resposne2 = await worker.fetch(domainBRequest, env, ctx2);
		expect(resposne2.ok).toBe(true);
		expect(Object.entries(mockCache.cache)).toHaveLength(2);
	});
});

describe('cache hard expiry', () => {
	afterEach(() => {
		clearDateMocks();
		vi.restoreAllMocks();
	});

	it('refreshes InMemoryCache synchronously once past stale-while-revalidate window', async () => {
		const now = Math.floor(Date.now() / 1000) * 1000;
		const softExpiry = now + 60_000;
		const hardExpiry = softExpiry + STALE_WHILE_REVALIDATE_IN_MS;
		vi.spyOn(Math, 'random').mockReturnValue(0.99);
		const ectx = createExecutionContext();
		const ctx = getContext({ request: new Request(sampleURL), env, ectx });
		const cache = new InMemoryCache(ctx);
		const loader = vi
			.fn<() => Promise<{ value: string; expiration: Date }>>()
			.mockResolvedValueOnce({ value: 'stale', expiration: new Date(softExpiry) })
			.mockResolvedValueOnce({ value: 'fresh', expiration: new Date(hardExpiry + 60_000) });
		try {
			mockDateNow(now);
			expect(await cache.read('mem-hard-expiry', loader)).toBe('stale');
			mockDateNow(hardExpiry - 1000);
			expect(await cache.read('mem-hard-expiry', loader)).toBe('stale');
			mockDateNow(hardExpiry);
			expect(await cache.read('mem-hard-expiry', loader)).toBe('fresh');
		} finally {
			await waitOnExecutionContext(ectx);
		}
	});

	it('refreshes InMemoryCryptoKeyCache synchronously once past stale-while-revalidate window', async () => {
		const now = Math.floor(Date.now() / 1000) * 1000;
		const softExpiry = now + 60_000;
		const hardExpiry = softExpiry + STALE_WHILE_REVALIDATE_IN_MS;
		vi.spyOn(Math, 'random').mockReturnValue(0.99);
		const ectx = createExecutionContext();
		const ctx = getContext({ request: new Request(sampleURL), env, ectx });
		const cache = new InMemoryCryptoKeyCache(ctx);
		const firstKey = { id: 'first' } as unknown as CryptoKey;
		const secondKey = { id: 'second' } as unknown as CryptoKey;
		const loader = vi
			.fn<() => Promise<{ value: CryptoKey; expiration: Date }>>()
			.mockResolvedValueOnce({ value: firstKey, expiration: new Date(softExpiry) })
			.mockResolvedValueOnce({ value: secondKey, expiration: new Date(hardExpiry + 60_000) });
		try {
			mockDateNow(now);
			expect(await cache.read('crypto-hard-expiry', loader)).toBe(firstKey);
			mockDateNow(hardExpiry - 1000);
			expect(await cache.read('crypto-hard-expiry', loader)).toBe(firstKey);
			mockDateNow(hardExpiry);
			expect(await cache.read('crypto-hard-expiry', loader)).toBe(secondKey);
		} finally {
			await waitOnExecutionContext(ectx);
		}
	});

	it('refreshes APICache synchronously once past stale-while-revalidate window', async () => {
		const now = Math.floor(Date.now() / 1000) * 1000;
		const softExpiry = now + 60_000;
		const hardExpiry = softExpiry + STALE_WHILE_REVALIDATE_IN_MS;
		const mockCache = new MockCache();
		vi.spyOn(caches, 'open').mockResolvedValue(mockCache);
		vi.spyOn(Math, 'random').mockReturnValue(0.99);
		const ectx = createExecutionContext();
		const ctx = getContext({ request: new Request(sampleURL), env, ectx });
		const cache = new APICache(ctx, 'r2/issuance_keys');
		const loader = vi
			.fn<() => Promise<{ value: string; expiration: Date }>>()
			.mockResolvedValueOnce({ value: 'stale', expiration: new Date(softExpiry) })
			.mockResolvedValueOnce({ value: 'fresh', expiration: new Date(hardExpiry + 60_000) });
		try {
			mockDateNow(now);
			expect(await cache.read('api-hard-expiry', loader)).toBe('stale');
			mockDateNow(hardExpiry);
			expect(await cache.read('api-hard-expiry', loader)).toBe('fresh');
		} finally {
			await waitOnExecutionContext(ectx);
		}
	});
});
