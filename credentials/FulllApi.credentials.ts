import type {
	IAuthenticateGeneric,
	ICredentialDataDecryptedObject,
	ICredentialTestRequest,
	ICredentialType,
	IDataObject,
	IHttpRequestHelper,
	INodeProperties,
	Icon,
} from 'n8n-workflow';

export interface FulllTokens {
	accessToken: string;
	refreshToken: string;
}

export const REFRESH_CACHE_TTL_MS = 5 * 60 * 1000;

const REFRESH_REJECTED =
	'Fulll rejected the refresh token. Generate a new token pair in the Fulll application and update the credential.';

// Keyed by the refresh token being spent: Fulll rotates it on every refresh, so concurrent
// executions must share one call, and late ones holding the old token get the new pair.
// shortcut: per-process only, queue-mode workers can still race (they get REFRESH_REJECTED).
const refreshCache = new Map<string, { promise: Promise<FulllTokens>; expiresAt: number }>();

export async function dedupedRefresh(
	refreshToken: string,
	refresh: () => Promise<FulllTokens>,
): Promise<FulllTokens> {
	const now = Date.now();
	for (const [key, entry] of refreshCache) {
		if (entry.expiresAt <= now) refreshCache.delete(key);
	}
	let entry = refreshCache.get(refreshToken);
	if (!entry) {
		const created = { promise: refresh(), expiresAt: Infinity };
		refreshCache.set(refreshToken, created);
		created.promise.then(
			() => {
				created.expiresAt = Date.now() + REFRESH_CACHE_TTL_MS;
			},
			() => {
				refreshCache.delete(refreshToken);
			},
		);
		entry = created;
	}
	return latestOf(refreshToken, await entry.promise);
}

// A late caller holding an old token must get the newest pair, never an already-spent one.
async function latestOf(spent: string, tokens: FulllTokens): Promise<FulllTokens> {
	const seen = new Set([spent]);
	for (
		let next = refreshCache.get(tokens.refreshToken);
		next && !seen.has(tokens.refreshToken);
		next = refreshCache.get(tokens.refreshToken)
	) {
		seen.add(tokens.refreshToken);
		tokens = await next.promise;
	}
	return tokens;
}

export class FulllApi implements ICredentialType {
	name = 'fulllApi';
	displayName = 'Fulll API';
	icon: Icon = {
		light: 'file:../nodes/Fulll/fulll.svg',
		dark: 'file:../nodes/Fulll/fulll.dark.svg',
	};
	documentationUrl = 'https://github.com/AFGES/n8n-nodes-fulll?tab=readme-ov-file#credentials';

	properties: INodeProperties[] = [
		{
			displayName: 'Environment',
			name: 'environment',
			type: 'options',
			options: [
				{
					name: 'Production Fulll',
					value: 'https://api.fulll.io',
				},
				{
					name: 'Production Inexweb',
					value: 'https://api.inexweb.fr',
				},
			],
			default: 'https://api.fulll.io',
			required: true,
		},
		{
			displayName: 'Client ID',
			name: 'clientId',
			type: 'string',
			default: '',
			required: true,
			description: 'Found in the Fulll platform store application',
		},
		{
			displayName: 'Client Secret',
			name: 'clientSecret',
			type: 'string',
			typeOptions: {
				password: true,
			},
			default: '',
			required: true,
			description: 'Found in the Fulll platform store application',
		},
		{
			displayName: 'Company ID',
			name: 'companyId',
			type: 'string',
			default: '',
			required: true,
			description: 'Company identifier sent in the X-Company header on every request',
		},
		{
			displayName: 'Access Token',
			name: 'accessToken',
			// n8n only runs preAuthentication for a hidden expirable field; empty means "refresh now"
			type: 'hidden',
			typeOptions: {
				password: true,
				expirable: true,
			},
			default: '',
		},
		{
			displayName: 'Refresh Token',
			name: 'refreshToken',
			type: 'string',
			typeOptions: {
				password: true,
			},
			default: '',
			required: true,
			description:
				'Refresh token generated in the Fulll application. Replaced automatically on each refresh.',
		},
	];

	async preAuthentication(
		this: IHttpRequestHelper,
		credentials: ICredentialDataDecryptedObject,
	): Promise<IDataObject> {
		const tokens = await dedupedRefresh(credentials.refreshToken as string, async () => {
			let res: { access_token?: string; refresh_token?: string };
			try {
				res = await this.helpers.httpRequest({
					method: 'POST',
					url: `${credentials.environment as string}/cred/oauth2/token`,
					headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
					body: new URLSearchParams({
						grant_type: 'refresh_token',
						client_id: credentials.clientId as string,
						client_secret: credentials.clientSecret as string,
						refresh_token: credentials.refreshToken as string,
					}).toString(),
				});
			} catch (error) {
				// Only an auth rejection means the pair is dead; keep the cause for anything else.
				const status = Number(error?.response?.status ?? error?.httpCode);
				if (status === 400 || status === 401) throw new Error(REFRESH_REJECTED);
				throw new Error(`Fulll token refresh failed: ${error?.message ?? String(error)}`);
			}
			if (!res.access_token || !res.refresh_token) throw new Error(REFRESH_REJECTED);
			return { accessToken: res.access_token, refreshToken: res.refresh_token };
		});
		return { ...tokens };
	}

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				Authorization: '=Bearer {{$credentials.accessToken}}',
				'X-Company': '={{$credentials.companyId}}',
			},
		},
	};

	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{$credentials.environment}}',
			url: '/cred/v1/access/companies.json',
			method: 'GET',
			headers: { Accept: 'application/json' },
		},
	};
}
