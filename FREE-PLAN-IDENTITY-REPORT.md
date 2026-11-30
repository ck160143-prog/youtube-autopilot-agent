# Free-plan durable owner identity — patch report (B1 + B2)

Branch `arena/9e73f06f-youtube-autopilot-agent` · commit **`7e19c7d`** · CI run
**46336734918** (success) · **not merged, not deployed, no env var changed.**

The problem this answers: a Render free instance has no persistent disk, so
`users.json` disappears on every deploy. The identity gate then refuses to open
(`503 PERSISTENT_STORAGE_REQUIRED`) — correct, but it makes the free plan
unusable. This adds a second, disk-free way to be durable **without** reopening
the takeover path.

---

## 1. What changed, file by file

| File | Change | Why |
|---|---|---|
| `lib/storage.js` | `identitySnapshot`, `putIdentity`, `readIdentity`, `verifyStorage`, `remoteStorageFromEnv` | the identity copy, its hash sidecar, the real round trip, and a remote-only driver so a local fallback can never be mistaken for durability |
| `lib/identity-store.js` *(new)* | `planIdentityRestore` (pure), `createIdentityStore`, `reconcileIdentity` | the decision table for "what does a boot do", testable without a network |
| `lib/auth.js` | `identityMode`, `identityState`, `recordIdentityVerification`, `identityVerification`; `storageState` gains `diskDurable`, `identity`, `identityDurable`; `AuthStore` gains `identityStore`, `replaceUsers()`, background publish in `saveUsers()` | the gate now has a second, verified way to be durable; local file stays the source of truth |
| `server.js` | identity store wired before the gate; `identityReady` reconciliation at boot; `/api/auth/status` reports `storage.identity` | no window where a wiped instance could be claimed; operators get a boolean verdict |
| `build.js` | `lib/identity-store.js` added to the archive manifest | without it the downloaded/started build crashes |
| `render.yaml`, `README.md`, `.env.example` | document `OWNER_IDENTITY_STORE` and the free buckets | the setting must be discoverable, not folklore |
| `test/durable-identity.test.js` *(new, 19 tests)*, `test/helpers/fake-s3.js` *(new)* | the security suite and an in-memory S3 |

## 2. The rule, in the order it matters

1. **A copy that is missing, unreadable, hash-mismatched or malformed is never
   loaded.** Every failure returns `{ok:false, reason}`; none of them leads to
   "let the next account be owner".
2. **A live local owner always wins.** A remote copy never overwrites an existing
   owner: restoring over a working identity could resurrect a deleted account or
   downgrade a password.
3. **Restore only into an empty identity.** If local accounts exist but none is an
   owner (members only), a remote owner is **not** grafted on — that would
   recreate an account the operator removed.
4. **"Configured" is not "durable".** `OWNER_IDENTITY_STORE=s3` opens the gate only
   after a real `put → has → get → delete` round trip succeeded. A typo'd bucket
   or a revoked key degrades to the same 503 as today.
5. **Sessions never leave the box.** Only `users.json` (scrypt hashes) travels.
   Nothing is logged; the log line carries `store=verified source=remote
   action=restore-remote` and nothing else.

## 3. Tests

```
npm test                 390 tests, 389 pass, 0 fail, 1 skipped
                         (skip = pre-existing opt-in 30-min render)
node build.js            Build OK — 64 files, 346.0 KB
npm audit --omit=dev     0 vulnerabilities
```

New suite `test/durable-identity.test.js` — 19 tests, covering the round trip,
corruption, shape/hash, accounts without a password hash, sessions excluded, the
probe, the pure decision table, three full redeploy scenarios, and the log.

### Revert-verification (each fix removed → which test fails)

| # | Fix removed | Failing test(s) |
|---|---|---|
| R1 | `identityDurable = mode === "s3"` (configured counts as durable) | 18 |
| R2 | hash comparison skipped on read | 2 |
| R3 | records without `passwordHash` accepted | 5 |
| R4 | remote copy overwrites a live local owner | 10, 17 |
| R5 | probe does no write (HEAD only) | 7, 15, 16, 17, 19 |
| R6 | identity file contents logged | 19 |
| R7 | members-only instance accepts a remote owner | 13 |
| R8 | identity `kind`/shape check removed | 4 |

R7 initially "passed" with the revert in place because the string patch did not
apply. It was re-applied with an `assert` on the anchor and then failed test 13
as it should. Recorded because a revert that silently does nothing is worse than
no revert.

## 4. End-to-end, on an ephemeral directory with a real HTTP object store

```
1. boot (fresh, empty): durable/identity   true / verified
2. bootstrap owner                         201 role=owner
3. private route as owner                  200
4. store has identity objects              2 object(s)
-- "redeploy": the data directory is replaced with a new empty one --
5. after redeploy: owner present           true
6. after redeploy: durable/blocked         true / false
7. owner sign-in after redeploy            200
8. private route after redeploy            200
9. anonymous private route                 401
10. forged session cookie                  401
11. same token reused for 2nd owner        403 SIGNUP_CLOSED
12. wrong token                            403 SIGNUP_CLOSED
```

And with no store configured (today's live configuration), measured unchanged:

```
durable:false  identity.verified:"unknown"  blocked:true
code:PERSISTENT_STORAGE_REQUIRED            /api/projects 503
```

## 5. Security risks — stated plainly

| Risk | Status |
|---|---|
| Bucket leak exposes password hashes | **Real.** scrypt hashes only, never plaintext, never sessions. Mitigation: bucket credentials must be R2/B2 API tokens scoped to one bucket; a leaked bucket is an offline-cracking problem, not an account-takeover one. |
| Bucket credentials live in env | Same exposure class as the existing `STORAGE_S3_SECRET_KEY`. Never logged, never echoed by any endpoint. |
| An attacker who can **write** the bucket can inject an owner | Only when local identity is empty. The injected account needs a valid password hash the attacker knows, and the instance must have lost its local file. That is the same power as "you own the bucket", which already implies control of the backups. |
| Stale copy resurrects a deleted account | Prevented by rule 2: local always wins; remote restore only into an empty identity. |
| Torn write halves the identity | The hash sidecar is written second; a mismatch is refused. |
| Probe passes but the bucket is eventually lost | Out of scope: a bucket that accepts a write and loses it later cannot be detected by any boot probe. |
| Free-plan instance still loses projects/renders on deploy | **True** — this patch keeps the *owner*, not the videos. Project backup to the same bucket already exists (`backupFinishedProject`). |
| Rate limiter, job lock remain in-memory | Unchanged, pre-existing single-instance limits. |

## 6. Rollback

Nothing is applied anywhere yet, so rollback is a branch operation:

```bash
git revert 7e19c7d        # or: git checkout c57fad6 -- <files>
```

At runtime, with the code deployed but the setting absent, behaviour is
**byte-identical to before** (`OWNER_IDENTITY_STORE` unset → `mode:"local"` →
the same 503 as today). So even after a future merge, removing the env var is a
complete runtime rollback with no data migration.

## 7. To use it on the free plan (not done, needs your go-ahead)

1. Create a free bucket: **Cloudflare R2** (10 GB, no egress fee) is the first
   choice; Backblaze B2 (10 GB) and Supabase Storage (1 GB, S3-compatible) are
   equivalents.
2. In Render → Environment, set:
   `OWNER_IDENTITY_STORE=s3`, `STORAGE_S3_ENDPOINT`,
   `STORAGE_S3_BUCKET`, `STORAGE_S3_ACCESS_KEY`, `STORAGE_S3_SECRET_KEY`,
   and `STORAGE_S3_REGION=auto` for R2.
3. Save + **Manual Deploy**. Then `GET /api/auth/status` should report
   `storage.identity.verified:"verified"`, `storage.durable:true`,
   `access.blocked:false`.
4. Only then bootstrap the owner with the one-time token.

Note: the existing project backup uses the **same** `STORAGE_S3_*` variables, so
this one bucket covers both the owner identity and the rendered videos.

## 8. Not done, not claimed

- No merge, no deploy, no restart, no env change, no migration, no bootstrap.
- The live service is untouched and still fails closed.
- Not verified against a real R2/B2 account: the driver is tested against an
  in-memory S3 and a local HTTP object store. Signing is unchanged and already
  covered by the existing SigV4 tests, but a real account is unproven.

---

## Follow-up — F1, F2, F3 closed (commit `9f42d30`, CI `46340314621` success)

The review of `7e19c7d` left three real openings. All three are now fixed on the
same branch, with tests that fail when the fix is removed.

| # | Was | Now |
|---|---|---|
| **F1** HIGH | After a disk wipe, the bootstrap token that had already created the owner created a **second** owner — "spent" was only implied by "an owner exists", and the owner was gone | The token's sha256 is recorded as spent and travels in the identity snapshot; a spent token is refused with the *same* 403 as a wrong one (no oracle). Measured after wipe: **403, no account** |
| **F2** MED | A copy that existed but could not be read (bad hash, bad JSON, wrong shape) was treated like a first run → **201 owner** | Damaged is now distinct from MISSING. Access is refused as `503 IDENTITY_STORE_DAMAGED`, bootstrap stays closed, `register()` refuses again if the gate is bypassed. A malformed spent-token record is rejected at parse time |
| **F3** MED | Timeouts were per-request, so five sequential requests held boot 4.2s at a 2s setting, and the default could run to minutes | One budget for the whole check: default 10s, capped 60s (`IDENTITY_CHECK_TIMEOUT_MS`). Measured at a 1.5s budget: **1695ms, gate closed**. A local directory can no longer pose as a durable store |

Measured end-to-end on a real server (real HTTP object store, not a mock):

| Scenario | Result |
|---|---|
| F1 — owner created, disk wiped, same token reused | `403`, zero accounts created |
| F2 — identity copy damaged (probe still healthy) | `damaged: HASH_MISMATCH`, `503 IDENTITY_STORE_DAMAGED`, bootstrap `false`, `/api/projects` `503`, register `503` |
| F3 — bucket accepts the connection, never answers | check ends **1695ms** at a 1500ms budget, `verified: failed`, access blocked `503` |

**Revert-verification** (each fix removed in turn, named test must fail):

| Revert | Failing tests |
|---|---|
| spent-token check removed | 21 |
| token not recorded after creation | 20, 21, 24 |
| damaged treated as first run | 26, 27, 29 |
| `accessBlock` ignores damage | 27 |
| budget race removed | 30, 31, 32, 33 |
| local driver accepted | 32 |
| budget cap removed | 31 |
| `register()` damage guard removed | 28 |

Totals after the fixes: **404 tests, 403 pass, 0 fail, 1 skipped**; build OK
(64 files, 350.3 KB); `npm audit --omit=dev` **0**.

Still unproven, unchanged by this work: a real R2/B2 round trip, a live owner
bootstrap, and the actual disk facts of the Render instance. **Not merged, not
deployed, no env var changed, no bootstrap run.**

---

## Review round 2 — F-1a, F-1b, F-1c and the leftover items closed (`033e068`)

The second review found that F1 only worked by accident in the live path. All of
it is now fixed on the same branch, in three commits, each with tests that fail
when the fix is removed.

| # | Was (measured) | Now (measured) |
|---|---|---|
| **F-1a** HIGH | `saveUsers()` mirrored users **without** the metadata, so the durable copy always held `spent: NULL` and a leaked token worked again after a wipe | the mirror carries `spentBootstrap`, the revoked list and `installation`; the store now holds the record and keeps it across a redeploy |
| **F-1b** MED | a copy with accounts but no owner was adopted, leaving an ownerless instance with bootstrap open → old token created an owner (201) | `NO_OWNER_IN_COPY` → `503 IDENTITY_STORE_DAMAGED`, bootstrap closed. An existing but **empty** copy is treated the same way; a genuine first run (no copy, `MISSING`) still opens bootstrap |
| **F-1c** MED | rotation forgot the previous token (the list was read and restored but never written), so only the newest token was refused | the outgoing record moves into a capped (20), de-duplicated revoked list that is checked on every attempt, survives reload, restore and re-save, and cannot be erased by a restore |
| **Redaction** | `redactSecrets` had no `STORAGE_S3_*` names | access key, secret key, bootstrap token, `AKIA/ASIA` ids, `X-Amz-Signature`/`Credential` and 40-char secrets are stripped before a log line or a response |
| **Timeouts** | `STORAGE_TIMEOUT_MS` was unbounded (`"abc"` silently became 30s, huge values disabled it) | one resolver: default 30000, min 1000, **max 60000**; the boot budget stays separate (10000, max 60000) |
| **Docs** | no ceiling, no checklist | README has the ceiling and a ten-row object-store checklist; `.env.example` explains both timeouts |

### Edge cases found by reviewing the fix itself (third pass)

| Case | Was | Now |
|---|---|---|
| Non-string token (a parsed object) | `String()` outside a guard → **500** instead of a refusal | only a string is a token; anything else is refused, no throw |
| Restore into a fresh directory | the copy's revoked list could be lost on the next save | records are merged (union, de-duplicated, capped) and the merged list is written |
| Restore replacing the local record | the token this instance had spent left no trace → **valid again after reload** | the superseded record is folded into the revoked list |

### Measured end to end (real server, real HTTP object store)

| Scenario | Result |
|---|---|
| bootstrap → redeploy | `201`, store holds the record, redeploy restores the owner and the record |
| replay an old / rotated token | `403` (owner row present) or `503 IDENTITY_STORE_DAMAGED` |
| owner overwrite | `409`, password hash unchanged, one owner |
| ownerless copy / damaged checksum / bad JSON / missing checksum / wrong credentials | `503`, bootstrap closed, private routes `503` |
| members-only local + remote owner | `local-members-only`, the remote owner is not adopted |

### Verification

| Item | Result |
|---|---|
| Tests | **425 total, 424 pass, 0 fail, 1 skipped** (21 new cases since `78ec05c`) |
| Build | OK, 64 files, 353.8 KB |
| `npm audit --omit=dev` | 0 |
| CI | `46346897950` (`3a0eacf`), `46347695460` (`dc62dd1`), `46348327649` (`033e068`) — all green |
| Revert-verify | 10 reverts, each failing exactly its own test(s) |
| Rollback | `git revert --no-commit 033e068 dc62dd1 3a0eacf` → **byte-identical** to `78ec05c`; each commit also reverts cleanly individually |

### Known limits (unchanged)

- A real Cloudflare R2 / B2 round trip has still not been performed. Everything
  above is an in-memory S3 and a local HTTP object store.
- `IDENTITY_CHECK_TIMEOUT_MS` / `STORAGE_TIMEOUT_MS` is an availability trade-off,
  not a security one: on a very slow bucket the check fails closed.
- `maximum 20` revoked tokens: rotating more than twenty times drops the oldest
  revocations. Far beyond a real deployment, but it is a bound, not infinity.
- The `browser: characters reload after sign-out` test is flaky under load
  (failed once in CI, passed on re-run and 3/3 locally); unrelated to this work.

**Not merged, not deployed, no environment variable changed, no bootstrap run.**

---

## Merge record (PR #33 → `main`)

| Item | Value |
|---|---|
| PR | #33 — `arena/9e73f06f-youtube-autopilot-agent` → `main` |
| Merged at | 2026-11-30T04:36:25Z |
| Method | merge commit (no squash, no rebase) |
| Merge commit | `ce0f1e27bb63e2071ba1fc2b875b0891c9a02246` (`ce0f1e2`) |
| Parents | `0041a43` (previous main) + `10bd284` (reviewed branch) |
| Reviewed commits now on main | `3a0eacf`, `dc62dd1`, `033e068`, `10bd284` — all verified ancestors |
| CI on the merge commit | run `46354323947` — **success** (job `test-build`) |
| Deployments before merge | 30 |
| Deployments 4 minutes after merge | **30** — no new record, no record for `ce0f1e2` |

`render.yaml` gained only the `OWNER_IDENTITY_STORE` key (with `sync: false`, so the
value stays in the dashboard). `autoDeploy: false` is still present. No live
Render setting, environment variable, bucket or production data was touched.

### What could not be verified

- The Render **Auto-Deploy** setting itself. `api.render.com` is unreachable from
  this sandbox and no Render API token exists here, so the switch was taken on
  the user's word. The independent signal is the deployment record count: it did
  not move (30 → 30), and PR #32's precedent produced two records within 34
  seconds of a merge. This is strong evidence, not a direct read of the setting.
- The live service's running commit. `/api/health` was not called: production is
  out of scope for this step, and the free instance would cold-start.
- A real R2/B2 round trip — unchanged from before; everything was measured
  against an in-memory S3 and a local HTTP object store.
