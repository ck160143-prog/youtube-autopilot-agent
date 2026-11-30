# Final independent review — `7e19c7d` (B1 + B2 free-plan durable identity)

Reviewed: branch `arena/9e73f06f-youtube-autopilot-agent`, tip `967d36e`
(patch `7e19c7d` + report `967d36e`), against `main` = `0041a43`.
Nothing was merged, deployed, restarted, or changed in production.

## Verdict

**Safe to merge as a code change. It is not yet safe to rely on in production
without two fixes first (F1, F2 below).** Both are small and I recommend fixing
them before this is used to open a free-plan instance.

With `OWNER_IDENTITY_STORE` unset the code path is identical to `main` (measured
below), so merging changes nothing for the live service.

---

## 1. What the diff actually contains

```
git diff origin/main..origin/arena/...     11 files, +1000 −8
  lib/identity-store.js  (new, 159)
  lib/storage.js         (+150)
  lib/auth.js            (+100)
  server.js              (+48)
  build.js               (+1)
  test/*                 (new, 382)
  docs/config            (render.yaml, README, .env.example, report)
```

No unrelated changes. No dependency added. No lockfile churn. No new network
endpoint except the existing `/api/auth/status` gaining new fields.

## 2. Security review, per file

**`lib/identity-store.js`** — `planIdentityRestore` is pure and is the only place
that decides "restore or not". Order is correct: local owner wins → restore only
into an empty identity → no graft onto members-only → no restore from an
unverified store. `reconcileIdentity` probes, then decides, then acts.

**`lib/storage.js`** — `remoteStorageFromEnv` is separate from `storageFromEnv`
so the local-directory fallback can never be read as durability. Keys are
namespaced (`identity/users.json` vs `<projectId>/final.mp4`); a project id is
server-generated (`p<base36>-<hex>`) and the create route ignores any client `id`,
so a project cannot collide with the identity namespace. Hash sidecar is written
**after** the payload, so a torn write is detected, not trusted.

**`lib/auth.js`** — the gate now has two ways to be durable; `identityDurable`
requires `mode === "s3" && verified === "verified"`, so "configured" alone never
opens it. `saveUsers()` mirrors in the background and never fails a local write
that already succeeded. `replaceUsers()` is only reachable after verification.

**`server.js`** — reconciliation runs before the gate answers and its rejection
handler returns `verified:false` (fails closed). The new status fields are
booleans/mode only.

**`build.js`** — `lib/identity-store.js` added; the existing build test proved
the omission would have crashed a production start. Good catch by the suite.

## 3. Owner-overwrite question (your point 4) — **confirmed safe**

Measured: with a local owner present and a *different* owner in the store, the
plan is `sync-local-to-remote`; the local account is kept, the store is
overwritten from local, the intruder account is never added, and exactly one
owner remains. Tests 10 and 17 pin this, and both fail when the rule is removed.

## 4. Fail-closed on failure (your point 5) — **confirmed, with one gap**

Measured on a real server, per failure mode:

| Failure | verified | durable | blocked | register with real token | /api/projects |
|---|---|---|---|---|---|
| PUT denied (bad credentials) | false | false | 503 PERSISTENT_STORAGE_REQUIRED | 503 | 503 |
| GET broken (500s) | false | false | 503 PERSISTENT_STORAGE_REQUIRED | 503 | 503 |
| Endpoint refuses connections | false | false | 503 | — | — |
| Endpoint hangs | false after timeout | false | 503 during **and** after | — | 503 |
| Corrupt copy, **local owner exists** | true | true | 503 OWNER_NOT_CONFIGURED | — | 503 |
| **Corrupt copy, local identity empty** | **true** | **true** | 503 OWNER_NOT_CONFIGURED | **201 owner** | 503 |
| No store configured (= today) | unknown | false | 503 | 503 | 503 |

The last-but-one row is **F2**: a *corrupt* copy is treated exactly like a
*mising* one. See findings.

Also verified: a hanging store does not hang boot — the gate answers 503 while
the probe is still running (no fail-open window), and the probe's own writes are
bounded by `STORAGE_TIMEOUT_MS`.

## 5. GitHub records vs. the earlier report (your point 6) — **match**

| Claim | GitHub record | Match |
|---|---|---|
| patch commit `7e19c7d` | `7e19c7d`, author Arena Agent, 2026-11-30T01:45:10Z | ✓ |
| CI run 46336734918 green | run 46336734918, BABA AI CI, success, sha `7e19c7d` | ✓ |
| branch tip | `967d36e` (report commit), CI run 46336955811 success | ✓ |
| `main` untouched | `0041a43` | ✓ |
| branch protected? | `protected=false` | noted, not a problem |

## 6. Rollback (your point 7) — **verified, not executed on production**

In a throwaway worktree: `git revert 7e19c7d` leaves `lib/auth.js`,
`lib/storage.js`, `server.js`, `build.js` byte-identical to the pre-patch commit
(`c57fad6`) and removes the new module and tests. Runtime rollback is even
cheaper: removing `OWNER_IDENTITY_STORE` returns `mode:"local"` and today's
behaviour, with no data migration (the local `users.json` is always the source of
truth and is never deleted by this patch).

## 7. Findings

### F1 — HIGH: rotating the token is still a manual step (pre-existing, amplified)

The patch makes one environment survivable across deletes. That makes the
**unrotated token** matter more. Measured, without any bucket involved:

```
life 1: owner created with token A -> response returns nextBootstrapToken (correct)
life 2: disk empty, env still holds token A -> a SECOND owner is created (role=owner)
```

This is the existing design: B correctly refuses only while a *local* owner
exists, and rotation is the operator's job. On a disk-based deployment that is
survivable; on a disk-free deployment a missed rotation means "whoever reads the
token becomes owner" — which is exactly the class of bug this project already
fixed once.

*Fix (small):* store the token's hash in the identity snapshot and refuse a token
that was already spent, even when no local owner exists.

### F2 — MEDIUM: a corrupt copy is not distinguished from a missing one

`planIdentityRestore` receives `{ok:false, reason}` and treats `MISSING` and
`HASH_MISMATCH` identically. When the local identity is empty and the token is
still set, a **corrupt** copy yields `201` for a new owner rather than a refusal.
The instance was ownerless anyway, so this does not add a takeover path — but it
contradicts the stated intent "an unusable copy is never silently replaced".

*Fix (small):* refuse bootstrap when the store is verified and the copy exists but
is unreadable/corrupt; keep the exit only for `MISSING` (a genuine first run).

### F3 — MEDIUM: boot can stall for minutes when the store hangs

Each S3 request is bounded by `STORAGE_TIMEOUT_MS` (default 30 s), but
`verifyStorage` and `readIdentity` make up to five sequential requests. Measured
with a 2 s timeout: **4.2 s**, i.e. five 2 s timeouts. With the default 30 s that
is up to ~2.5 min of a container that answers 503. Fail-closed is correct; the
stall is not. Related: `timeoutMs` is only applied on the `s3` path — a config
carrying only `STORAGE_LOCAL_DIR` builds a local driver whose `verify()` has no
timeout, so `OWNER_IDENTITY_STORE=s3` + local-only config is a fail-closed trap.

*Fix (small):* one overall budget for reconcile (e.g. 10 s) and refuse to treat a
local driver as an identity store.

### F4 — LOW: server-level tests do not exist for this feature

`test/durable-identity.test.js` is thorough at the module and store level, and
the HTTP behaviour was measured by me manually (tables above). There is no
automated test for: `/api/auth/status` not leaking a key, `OWNER_IDENTITY_STORE`
having an invalid value, and the gate during an in-flight probe. The four
implementation bugs I found this session — including the build-manifest omission —
argue for automated coverage of exactly that seam.

### F5 — LOW: `redactSecrets` does not redact the S3 keys (pre-existing)

Measured: `redactSecrets("... AKIAEXAMPLE ...")` returns the string unchanged.
Nothing in this patch prints them (measured: status `detail` is `"fetch failed"`,
no key, no access-key, no endpoint, no bucket), so the impact is limited to error
paths that already existed for project backup.

## 8. R2 specifics (your point 3)

- Credentials: only `STORAGE_S3_*` env vars, never in a response, never in a log
  (measured). Signing is SigV4, unchanged, already covered by the existing tests.
- Minimum permissions for the identity path: `PutObject`, `GetObject`,
  `DeleteObject` (the probe deletes its own object) and `HeadObject` on the
  prefix. Nothing needs bucket-wide admin.
- Bucket layout: `<STORAGE_S3_PREFIX>/identity/users.json` (+ `.sha256`).
- Hash check: SHA-256 sidecar, written after the payload; mismatch, missing hash,
  bad JSON and wrong `kind` are all refused (tests 2, 3, 4).
- Bootstrap flow is unchanged: token → 201 → rotated token returned; the patch
  only adds the identity being durable.

## 9. What I could not verify

- A real Cloudflare R2 / B2 account: the driver was exercised against an
  in-memory S3 and a local HTTP object store, not a real bucket.
- Behaviour of a bucket that accepts a write and loses it later: undetectable at
  boot by design.
- Render's own env handling: dashboard-side; not reachable from here.

## 10. Recommendation

1. **Merge** — acceptable as-is: non-breaking, well tested at module level, and
   inert unless `OWNER_IDENTITY_STORE` is set. Merge does not deploy (the live
   service stays on `0041a43`), and even after a future deploy the behaviour is
   unchanged until the variable is set.
2. **Before relying on it in production**, fix **F1** and **F2** (both small,
   both testable with the existing fake store), and add a time budget plus the
   local-driver refusal for **F3**.
3. Do not set `OWNER_IDENTITY_STORE` on the live service until F1 and F2 are in.

I have not made these changes. Tell me if you want them in this branch before
merge, or as a follow-up commit after.
