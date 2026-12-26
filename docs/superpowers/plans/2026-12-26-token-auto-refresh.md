# Fulll Token Auto-Refresh Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Fulll API credential refreshes its access/refresh token pair on 401, saves both, dedupes concurrent refreshes in-process, and the manual Token → Refresh Token operation is removed.

**Architecture:** `FulllApi` gains `preAuthentication`; n8n calls it when the expirable `accessToken` is empty or a request returns 401, and saves the returned fields. A module-level cache keyed by the old refresh token shares one in-flight refresh and keeps its result for 5 minutes. The Token resource is deleted from the node.

**Tech Stack:** TypeScript, n8n-workflow (`ICredentialType.preAuthentication`, `IHttpRequestHelper`), `@n8n/node-cli` (build/lint), vite-plus (`vp test` = vitest, `vp check`).

**Spec:** `docs/superpowers/specs/2026-12-26-token-auto-refresh-design.md`

## Global Constraints

- Refresh call: `POST {environment}/cred/oauth2/token`, `Content-Type: application/x-www-form-urlencoded`, fields `grant_type=refresh_token`, `client_id`, `client_secret`, `refresh_token`. Response fields used: `access_token`, `refresh_token`.
- Assume the old refresh token is invalidated as soon as a refresh succeeds.
- Error message on a failed refresh (exact copy): `Fulll rejected the refresh token. Generate a new token pair in the Fulll application and update the credential.`
- No version bump, no CHANGELOG edit (auto-changelog at release; next release 0.2.0).
- Test imports come from `vite-plus/test` (lint rule `vite-plus/prefer-vite-plus-imports`). Tests live in `test/`, outside `tsconfig.json` `include`, so they never reach `dist`.
- `npm run lint` (n8n-node lint) and `npm run check` must pass with no new warnings.

## Review Focus

1. A request returns 401 through declarative routing: n8n must call `preAuthentication`, save both tokens, and retry once. No unit test can reach n8n's core; verify manually in Task 2 Step 6.
2. Two executions refresh at the same moment with the same refresh token: exactly one HTTP call. Covered by `dedupes concurrent refreshes` (Task 1).
3. An execution that loaded the old pair after another one already refreshed: it gets the cached new pair, with no HTTP call. Covered by `returns cached pair to late callers` (Task 1).
4. A refresh fails (network or 4xx), then the user retries: the failure must not stay cached. Covered by `does not cache failures` (Task 1).
5. Fulll returns 200 without `refresh_token`: fail with the exact error, never save an empty refresh token. Covered by `rejects response without refresh_token` (Task 1).

---

### Task 1: Refresh with dedupe in the credential

**Files:**
- Modify: `credentials/FulllApi.credentials.ts`
- Modify: `package.json` (add script `"test": "vp test"`)
- Test: `test/FulllApi.credentials.test.ts`

**Interfaces:**
- Produces (exported from `credentials/FulllApi.credentials.ts`):
  - `interface FulllTokens { accessToken: string; refreshToken: string }`
  - `const REFRESH_CACHE_TTL_MS = 5 * 60 * 1000`
  - `function dedupedRefresh(refreshToken: string, refresh: () => Promise<FulllTokens>): Promise<FulllTokens>`: module-level `Map<string, { promise: Promise<FulllTokens>; expiresAt: number }>`. Hit while unexpired: return the stored promise. Miss: store `refresh()` and set `expiresAt = Date.now() + REFRESH_CACHE_TTL_MS` once it resolves (in-flight entries never expire). On rejection, delete the entry and rethrow. Prune expired entries on each call.
  - `FulllApi.preAuthentication(this: IHttpRequestHelper, credentials: ICredentialDataDecryptedObject): Promise<IDataObject>`: returns `{ accessToken, refreshToken }`.

- [ ] **Step 1: Write the failing tests** in `test/FulllApi.credentials.test.ts`. Use a distinct refresh token string per test, so the module cache never leaks between tests.

```ts
import { describe, it, expect, vi, afterEach } from 'vite-plus/test';
import { dedupedRefresh, FulllApi, REFRESH_CACHE_TTL_MS } from '../credentials/FulllApi.credentials';

const pair = { accessToken: 'a2', refreshToken: 'r2' };
const ERR = 'Fulll rejected the refresh token. Generate a new token pair in the Fulll application and update the credential.';
const creds = { environment: 'https://api.fulll.io', clientId: 'cid', clientSecret: 'cs', companyId: '1', accessToken: 'a1', refreshToken: 'r1-pre' };

afterEach(() => vi.useRealTimers());

it('dedupes concurrent refreshes', async () => {
  const refresh = vi.fn().mockResolvedValue(pair);
  const [x, y] = await Promise.all([dedupedRefresh('r-conc', refresh), dedupedRefresh('r-conc', refresh)]);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(x).toEqual(pair); expect(y).toEqual(pair);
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

it('does not cache failures', async () => {
  const refresh = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(pair);
  await expect(dedupedRefresh('r-fail', refresh)).rejects.toThrow('boom');
  expect(await dedupedRefresh('r-fail', refresh)).toEqual(pair);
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
      grant_type: 'refresh_token', client_id: 'cid', client_secret: 'cs', refresh_token: 'r-ok',
    });
  });

  it('rejects response without refresh_token', async () => {
    const httpRequest = vi.fn().mockResolvedValue({ access_token: 'a2' });
    await expect(call(httpRequest, { ...creds, refreshToken: 'r-noref' })).rejects.toThrow(ERR);
  });

  it('wraps HTTP errors with the clear message', async () => {
    const httpRequest = vi.fn().mockRejectedValue(new Error('400 invalid_grant'));
    await expect(call(httpRequest, { ...creds, refreshToken: 'r-http' })).rejects.toThrow(ERR);
  });
});
```

- [ ] **Step 2: Run the tests and check they fail**

Run: `npm test`
Expected: FAIL, because `dedupedRefresh`, `REFRESH_CACHE_TTL_MS` and `preAuthentication` don't exist yet.

- [ ] **Step 3: Implement in `credentials/FulllApi.credentials.ts`**
  - Add `expirable: true` to the `typeOptions` of `accessToken` and keep `required: true`.
  - Add `dedupedRefresh`, `FulllTokens` and `REFRESH_CACHE_TTL_MS` as specified in Interfaces.
  - Add `async preAuthentication(credentials)`. It calls `dedupedRefresh(credentials.refreshToken as string, () => …)`. The inner call uses `this.helpers.httpRequest` with `body` set to the `URLSearchParams(...).toString()` of the four fields. Inside the refresh function, throw `new Error(ERR)` if the response has no `refresh_token`, or if `httpRequest` throws. The function returns `{ accessToken: res.access_token, refreshToken: res.refresh_token }`.
  - Add `"test": "vp test"` to the `scripts` in `package.json`.

- [ ] **Step 4: Run the tests and check they pass**

Run: `npm test`
Expected: all 6 tests PASS.

- [ ] **Step 5: Lint and typecheck**

Run: `npm run lint && npm run check && npm run build`
Expected: exit 0, no new warnings.

- [ ] **Step 6: Commit**

```bash
git add credentials/FulllApi.credentials.ts test/FulllApi.credentials.test.ts package.json
git commit -m "feat(credentials): refresh Fulll tokens on 401 with in-process dedupe"
```

### Task 2: Remove the Token resource and update the docs

**Files:**
- Delete: `nodes/Fulll/resources/token/` (whole folder)
- Modify: `nodes/Fulll/Fulll.node.ts`. Remove the `tokenDescription` import (line 17), the `Token` option (lines 110-113) and `...tokenDescription` (line 136).
- Modify: `credentials/FulllApi.credentials.ts`. New descriptions: `accessToken`: `Token generated in the Fulll application. Refreshed automatically when it expires.` `refreshToken`: `Refresh token generated in the Fulll application. Replaced automatically on each refresh.`
- Modify: `README.md`. FR: remove line 52 and the **Jeton** row (line 73), and add `Les jetons sont rafraîchis automatiquement à leur expiration.` EN: remove line 152 and the **Token** row (line 173), and add `Tokens are refreshed automatically when they expire.`

**Interfaces:**
- Consumes: `preAuthentication` from Task 1 (makes the manual operation obsolete).

- [ ] **Step 1: Apply the deletions and edits listed above.**

- [ ] **Step 2: Check that no reference is left**

Run: `grep -rn "tokenDescription\|resources/token\|Token → Refresh" --include=*.ts --include=*.md . | grep -v node_modules | grep -v docs/superpowers`
Expected: no output.

- [ ] **Step 3: Lint, typecheck, test, build**

Run: `npm run lint && npm run check && npm test && npm run build`
Expected: exit 0. `dist/nodes/Fulll/resources/token` does not exist after the build. Delete stale `dist` first if the build doesn't clean it.

- [ ] **Step 4: Commit**

```bash
git add -A nodes credentials README.md
git commit -m "feat!: remove Token resource, tokens now refresh automatically"
```

- [ ] **Step 5: Manual check in n8n (Review Focus 1)**

Run: `npm run dev`. Create a Fulll API credential with a valid refresh token and an access token that is invalid or expired (for example `x`). Run a Fulll node (for example User → Get). Expected: the request succeeds. Reopening the credential shows a new access token and a new refresh token. If the token pair is invalid, the node shows the exact error from Global Constraints. Report the result. Nothing to commit.
