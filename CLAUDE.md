# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Personal project `Hurpods/jd_cookie_sync`: **Stash-only** scripts that intercept JD (京东) app traffic and push the
captured cookie into a Qinglong (青龙) panel as a `JD_COOKIE` env var. Surge / Quantumult X / Loon support was removed in
2.0 — do not reintroduce other clients' adapters, modules, snippets, or `$prefs` / `surge://` instructions.

## Deployment

Consumers install by raw GitHub URL from `main`:

```
https://raw.githubusercontent.com/Hurpods/jd_cookie_sync/main/<file>
```

A push to `main` reaches the installed override on its next refresh (`script-providers[].interval`). There is no staging
branch or release tag.

## Files and how they load

| File | Role |
|---|---|
| `jd_cookie_sync.js` | Main script. Bound by `http.script[]` as a `request` script on every matching JD API call. Reads `$request.headers` only (`require-body: false`). |
| `jd_cookie_sync.stoverride` | The only client config: `arguments` form, `http.mitm`, `http.script`, `script-providers`. |
| `assets/jd-logo.jpg` | Override icon. |

Scripts are standalone: **no imports, no modules, no bundler**. `jd_cookie_sync.js` is the only script and ends with a
small readable `createStashEnv()` adapter (persistent store / notification / `$done`). The vendored multi-client minified
`Env()` blob is gone — do not paste one back.

## Gotchas that cost time

**`$httpClient` timeout is in SECONDS and defaults to 5.** A JS-side `Promise.race` alone cannot extend it: the request
option `timeout: QINGLONG_TIMEOUT_SECONDS` (30) must be passed to `$httpClient`. The JS timer
(`QINGLONG_TIMEOUT_SECONDS + REQUEST_TIMEOUT_GRACE_SECONDS` = 35s) is only a fallback against a lost callback.

**Timeout budgets must nest.** Script execution timeout is `http.script[].timeout: 120` in the override. A full sync is up
to 5 serial round-trips (token → query → add → enable → delete) plus the `SYNC_SETTLE_MS` (1.5s) startup-merge wait, and a
capture arriving mid-sync can trigger one more round. The pathological worst case exceeds 120s and Stash kills the
script — acceptable, because the sync order leaves Qinglong consistent and the cache is written only on success, so the
next capture retries. `SYNC_LOCK_TTL` (180s) must stay **greater** than the script timeout, otherwise a second run can
steal the lock from a still-running one.

**Stash overrides are YAML, not Surge INI.** `jd_cookie_sync.stoverride` uses `http.mitm`, `http.script`, and
`script-providers`. The script `name` (`jd_cookie_sync`) must match the `script-providers` key; that key is the script
cache identity in Stash. Do not paste `[Script]` / `[MITM]` sections into this file.

**The trigger regex now lives in exactly one file**: `match: '^https?://api\.m\.jd\.com/client\.action'` in the override.
Do not put a `functionId=` allowlist back into it. JD moved `functionId` out of the URL query string and into the POST
request body before 2026-09; the URL is now bare `/client.action?`. With a functionId allowlist the rule matched **zero**
requests and Stash reports no error — it just looks like "nothing is being captured". The script filters on
`User-Agent` + `Cookie` instead.

**Stash config arrives via `$argument`, not the store.** The override declares an `arguments` form and injects a JSON
string through `http.script[].argument`. `readArgumentConfig()` parses it; `getConfig()` prefers argument values over
`$persistentStore` and mirrors them back into the store, so a missing or unparsable `$argument` falls back to the last
known values. Keep the JSON key names (`qlUrl`, `clientId`, `clientSecret`, `stripAppOpen`) in sync with the script. Never
log the raw `$argument` — it contains the client secret. `$persistentStore.read` returns `undefined` for missing keys;
`createStashEnv().getval()` normalises that to `''`.

**The response body comes from the callback's third argument.** `$httpClient` calls back with `(error, response, data)`;
`response` carries only `status` / `headers`. `httpRequest()` resolves `{ status, headers, body: data }` — do not go back
to reading `response.body` or passing Surge's `_respType: 'all'`.

**Stash natively supports `$httpClient.get/post/put/delete/head/options/patch`.** `httpRequest()` dispatches on
`opts.method.toLowerCase()` and calls the matching function directly, so DELETE lands on `$httpClient.delete` and PUT on
`$httpClient.put`. An unknown verb rejects instead of silently falling back to POST.

**JD rotates `pt_key` during app startup.** The app can fire several `startup` calls within ~1s, each carrying a different
`pt_key`; the earlier one may already be superseded. Every valid capture is written to `jd_cookie_latest_{ptPin}`, and the
lock holder waits `SYNC_SETTLE_MS` (1.5s), then syncs the **latest stored value**. If another capture lands during the
sync, it runs one more round. Do not revert to syncing the request's own cookie: that reintroduces stale-token writes.

**All accounts share the name `JD_COOKIE`.** There is no `JD_COOKIE_2`/`_3`. Identity is the `pt_pin` parsed out of the env
`value` (`extractPtPinFromEnv`).

**Qinglong `DELETE /open/envs` and `PUT /open/envs/enable` require integer arrays**, e.g. `[28, 29]`. String IDs fail with a
type error. Hence `Number(envId)` in `deleteEnv` and `envIds.map(Number)` in `enableEnvs`.

**Enable order is add → enable → delete.** `addEnv` returns the created env data from `POST /open/envs` (the backend
returns the new `Env[]` with `id`); `addAndEnableEnv` then calls `PUT /open/envs/enable`. If enabling fails, keep the old
envs and return failure — otherwise the account could be left with only a disabled variable. An existing exact-match env
that is disabled (`status === 1`) is also enabled.

**Sync order is add → enable → delete, and must stay that way.** `handleExistingEnvs` adds and enables the new `JD_COOKIE`
*before* deleting stale ones. Reversing add/delete reintroduces a window where a killed script leaves the account with zero
cookies in Qinglong. Follow-on rules: if `addEnv` or the enable call fails, keep the old envs and return early; if `addEnv`
returns `isDuplicate`, the new value landed on some *other* env row, so skip the cleanup or the account ends up with
nothing.

**Duplicate-value rejection is success.** Adding an env whose value already exists returns `code: 400` with
`errors[].type === 'unique violation'` on `path: 'value'`. Treat as synced, no user notification.

**Cache is written only after a confirmed sync** (`updateCache` runs inside the success branch). The cache stores only the
cookie value; there is no timestamp and no interval. An unchanged cookie is skipped by design; a changed cookie retries
automatically because a failed run never updates the cache.

**One sync at a time per account.** `acquireSyncLock` / `releaseSyncLock` use `jd_cookie_syncing_{ptPin}` with a
`SYNC_LOCK_TTL` expiry, released in a `finally`. The persistent store has no atomic compare-and-swap, so this only narrows
the race from a multi-second network round-trip to a single read+write — it is not a true mutex. The TTL exists because
Stash can kill the script mid-flight; without it a crashed run would wedge the account forever. The trigger regex matches
every `/client.action` call (JD app launch fires many concurrently), so this path is exercised constantly.

## Runtime constraints

- Persistent store cannot be enumerated. An unchanged cookie is skipped; a changed cookie retries automatically because the
  cache is written only after a confirmed sync.
- The entrypoint must terminate with `$done(...)`: `jd_cookie_sync.js` through `$.done({})`, including the `finally` error
  path.
- `$argument` exists only when the override configures `argument`; `readArgumentConfig()` guards with `typeof`.
- Uncaught exceptions terminate the run and are logged by Stash — keep the `try / catch / finally` in the entrypoint.

## Skip conditions in the main script (do not remove)

1. `User-Agent` must match `^(?:JD4iPhone|jdapp;)/i` — filters out browsers and third-party clients. Both prefixes are real
   JD-app UAs: `JD4iPhone/16.0.0 CFNetwork/...` (native stack, replaces the old `JD4iPhone/167783 (iPhone;...)` form) and
   `jdapp;iPhone;16.0.0;;;M/5.0;...` (in-app H5 / `pro.m.jd.com`). Dropping the `jdapp;` branch loses roughly a third of
   the cookie-bearing requests.
2. Guest cookies rejected: `pt_key` starting with `fake_`, or `pt_pin` equal to `guest`.
3. Unchanged cookie: `shouldUpdate` compares the captured cookie with `jd_cookie_cache_{ptPin}`. If equal, log
   `-> Cookie 未变化` and exit without any Qinglong request. A changed cookie or a missing cache syncs immediately.
   There is no interval and no manual force path — a manually deleted/edited Qinglong env is only rewritten after the
   cookie changes.

## Storage keys

Config: `ql_url`, `ql_client_id`, `ql_client_secret`, `jd_strip_app_open`.
Override arguments are mirrored into these same keys on every run, so a missing or unparsable `$argument` falls back to them.
Per-account cache: `jd_cookie_cache_{ptPin}` (last synced), `jd_cookie_latest_{ptPin}` (latest captured), `jd_cookie_syncing_{ptPin}` (lock).

`jd_strip_app_open` is opt-in and defaults to off. Since 2026-09 JD prefixes `pt_key` with `app_open`
(`app_openAAJqskN7...`). The default keeps the captured value verbatim — it is the exact credential JD's servers just
accepted; stripping it is only for users whose downstream sign-in scripts only accept the classic `AAJ...` form.

## Conventions

- Chinese for user-facing strings, log messages, and commit subjects (`fix:` / `feat:` / `refactor:` prefixes, Chinese body).
- Logs are **one line per request**: `-> <result>` (e.g. `-> Cookie 未变化`, `-> Cookie 同步成功`,
  `-> pt_key or pt_pin not found`). Use `logResult()`. The adapter prints nothing, so no `$.isMuteLog` / `console.log`
  muting shim is needed any more — do not reintroduce one.
- Secrets are masked in any UI output (`maskString`); never log a raw `pt_key`, `client_secret`, or full cookie.
- API helpers return `{ success, message }` objects rather than throwing; the caller turns the failure into the
  single result line.
- User-facing alerts go through `$.msg(title, subtitle, body)` → `$notification.post`.
