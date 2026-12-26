import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
	dedupedRefresh,
	FulllApi,
	REFRESH_CACHE_TTL_MS,
} from '../credentials/FulllApi.credentials';

const pair = { accessToken: 'a2', refreshToken: 'r2' };
const ERR =
	'Fulll rejected the refresh token. Generate a new token pair in the Fulll application and update the credential.';
const creds = {
	environment: 'https://api.fulll.io',
	clientId: 'cid',
	clientSecret: 'cs',
	companyId: '1',
	accessToken: 'a1',
	refreshToken: 'r1-pre',
};

afterEach(() => {
	vi.useRealTimers();
});

describe('dedupedRefresh', () => {
	it('dedupes concurrent refreshes', async () => {
		const refresh = vi.fn().mockResolvedValue(pair);
		const [x, y] = await Promise.all([
			dedupedRefresh('r-conc', refresh),
			dedupedRefresh('r-conc', refresh),
		]);
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(x).toEqual(pair);
		expect(y).toEqual(pair);
	});

	it('returns cached pair to late callers', async () => {
		vi.useFakeTimers();
		const refresh = vi.fn().mockResolvedValue(pair);
		await dedupedRefresh('r-late', refresh);
		vi.advanceTimersByTime(REFRESH_CACHE_TTL_MS - 1000);
		expect(await dedupedRefresh('r-late', refresh)).toEqual(pair);
		expect(refresh).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(2000);
		await dedupedRefresh('r-late', refresh);
		expect(refresh).toHaveBeenCalledTimes(2);
	});

	it('follows the rotation chain for late callers', async () => {
		const r3 = { accessToken: 'a3', refreshToken: 'r-chain-3' };
		await dedupedRefresh('r-chain-1', async () => ({
			accessToken: 'a2',
			refreshToken: 'r-chain-2',
		}));
		await dedupedRefresh('r-chain-2', async () => r3);
		const refresh = vi.fn();
		expect(await dedupedRefresh('r-chain-1', refresh)).toEqual(r3);
		expect(refresh).not.toHaveBeenCalled();
	});

	it('does not cache failures', async () => {
		const refresh = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(pair);
		await expect(dedupedRefresh('r-fail', refresh)).rejects.toThrow('boom');
		expect(await dedupedRefresh('r-fail', refresh)).toEqual(pair);
	});
});

describe('preAuthentication', () => {
	const call = (httpRequest: ReturnType<typeof vi.fn>, c = creds) =>
		new FulllApi().preAuthentication!.call({ helpers: { httpRequest } } as never, c);

	it('posts form-encoded refresh and returns both tokens', async () => {
		const httpRequest = vi.fn().mockResolvedValue({ access_token: 'a2', refresh_token: 'r2' });
		expect(await call(httpRequest, { ...creds, refreshToken: 'r-ok' })).toEqual(pair);
		const opts = httpRequest.mock.calls[0][0];
		expect(opts.method).toBe('POST');
		expect(opts.url).toBe('https://api.fulll.io/cred/oauth2/token');
		expect(opts.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
		expect(Object.fromEntries(new URLSearchParams(opts.body))).toEqual({
			grant_type: 'refresh_token',
			client_id: 'cid',
			client_secret: 'cs',
			refresh_token: 'r-ok',
		});
	});

	it('rejects response without refresh_token', async () => {
		const httpRequest = vi.fn().mockResolvedValue({ access_token: 'a2' });
		await expect(call(httpRequest, { ...creds, refreshToken: 'r-noref' })).rejects.toThrow(ERR);
	});

	it('wraps HTTP errors with the clear message', async () => {
		const httpRequest = vi
			.fn()
			.mockRejectedValue(Object.assign(new Error('invalid_grant'), { response: { status: 400 } }));
		await expect(call(httpRequest, { ...creds, refreshToken: 'r-http' })).rejects.toThrow(ERR);
	});

	it('keeps the cause for non-rejection errors', async () => {
		const httpRequest = vi
			.fn()
			.mockRejectedValue(Object.assign(new Error('Bad Gateway'), { response: { status: 502 } }));
		const p = call(httpRequest, { ...creds, refreshToken: 'r-502' });
		await expect(p).rejects.toThrow('Fulll token refresh failed: Bad Gateway');
	});
});

it('exposes the expirable access token as a hidden field, as n8n requires', () => {
	const expirable = new FulllApi().properties.filter((p) => p.typeOptions?.expirable);
	expect(expirable.map((p) => [p.name, p.type])).toEqual([['accessToken', 'hidden']]);
});
