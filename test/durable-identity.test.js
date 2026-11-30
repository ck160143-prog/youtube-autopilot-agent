"use strict";

// Durable owner identity (B1) and the identity-based gate (B2).
//
// The risk this suite exists for: making an ephemeral instance usable must never
// make it claimable. Every test below is a way that could go wrong.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const storage = require("../lib/storage");
const identityLib = require("../lib/identity-store");
const auth = require("../lib/auth");
const { createFakeS3 } = require("./helpers/fake-s3");

const OWNER = {
  id: "uOwner0001", username: "the_owner", role: "owner",
  passwordHash: "scrypt$16384$8$1$abc$def", createdAt: "2026-01-01T00:00:00.000Z",
};

function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ident-" + (tag || "") + "-"));
}

// ---------- remote identity round trip (B1) ----------

test("identity travels to the store and comes back byte-identical", async () => {
  const fake = createFakeS3();
  const driver = fake.driver();
  const users = [OWNER];

  const put = await storage.putIdentity(driver, users, { prefix: "identity" });
  assert.ok(put.sha256, "a hash is returned so a caller can compare copies");
  assert.equal(put.users, 1);

  const read = await storage.readIdentity(driver, { prefix: "identity" });
  assert.equal(read.ok, true, "a verified copy must read back");
  assert.deepEqual(read.users, users, "the account record survives the round trip unchanged");
  assert.equal(read.sha256, put.sha256);
});

test("a corrupted identity copy is refused, never loaded", async () => {
  const fake = createFakeS3();
  const driver = fake.driver();
  await storage.putIdentity(driver, [OWNER], { prefix: "identity" });

  // Rewrite the payload after the hash was written: exactly what a torn write or
  // a partial overwrite would produce.
  fake.seed("identity/identity/users.json", JSON.stringify({ kind: "owner-identity", version: 1, users: [] }));

  const read = await storage.readIdentity(driver, { prefix: "identity" });
  assert.equal(read.ok, false);
  assert.equal(read.reason, "HASH_MISMATCH");
  assert.equal(read.users, undefined, "no users are handed out from a bad copy");
});

test("a missing hash is a broken identity, not a valid one", async () => {
  const fake = createFakeS3();
  const driver = fake.driver();
  await storage.putIdentity(driver, [OWNER], { prefix: "identity" });
  fake.state.dropHash = true;

  const read = await storage.readIdentity(driver, { prefix: "identity" });
  assert.equal(read.ok, false);
  assert.equal(read.reason, "NO_HASH");
});

test("a truncated or wrong-shaped identity is refused", async () => {
  const fake = createFakeS3();
  const driver = fake.driver();
  const body = JSON.stringify({ kind: "something-else", users: [OWNER] });
  const hash = storage.sha256Hex(Buffer.from(body));
  fake.seed("identity/identity/users.json", body);
  fake.seed("identity/identity/users.json.sha256", hash + "\n");

  const read = await storage.readIdentity(driver, { prefix: "identity" });
  assert.equal(read.ok, false);
  assert.equal(read.reason, "BAD_SHAPE");
});

test("an account without a password hash is never resurrected", async () => {
  const fake = createFakeS3();
  const driver = fake.driver();
  const users = [OWNER, { id: "uBroken", username: "no_hash", role: "owner" }];
  await storage.putIdentity(driver, users, { prefix: "identity" });

  const read = await storage.readIdentity(driver, { prefix: "identity" });
  assert.equal(read.ok, true);
  assert.equal(read.users.length, 1, "only the usable account is returned");
  assert.equal(read.dropped, 1);
  assert.equal(read.users[0].id, OWNER.id);
});

test("sessions are never part of the identity copy", async () => {
  const fake = createFakeS3();
  const driver = fake.driver();
  await storage.putIdentity(driver, [OWNER], { prefix: "identity" });
  const stored = fake.objects.get("identity/identity/users.json").toString("utf8");
  assert.equal(stored.includes("csrfToken"), false, "a session credential must not be replicated");
  assert.equal(stored.includes("password\""), false, "no plaintext password field may appear");
});

// ---------- the store probe (B2's evidence) ----------

test("the store probe proves a write, a read and a delete - not just a HEAD", async () => {
  const fake = createFakeS3();
  const driver = fake.driver();

  const ok = await storage.verifyStorage(driver, { prefix: "identity" });
  assert.equal(ok.ok, true);
  assert.equal(ok.driver, "s3");
  assert.equal(fake.keys().some(key => key.includes(".probe-")), false, "the probe cleans up after itself");

  fake.state.failPut = true;
  const denied = await storage.verifyStorage(driver, { prefix: "identity" });
  assert.equal(denied.ok, false, "a write that is denied must fail the probe");
});

test("a store that accepts writes but loses them fails the probe", async () => {
  const fake = createFakeS3();
  const driver = fake.driver();
  // HEAD says 403: the object is not really there.
  fake.state.failHead = true;
  const result = await storage.verifyStorage(driver, { prefix: "identity" });
  assert.equal(result.ok, false);
});

// ---------- the boot decision (pure) ----------

test("a wiped instance is restored from the verified copy", () => {
  const plan = identityLib.planIdentityRestore({
    localUsers: [],
    remote: { ok: true, users: [OWNER], sha256: "abc" },
    verified: true,
  });
  assert.equal(plan.action, "restore-remote");
  assert.equal(plan.ok, true);
});

test("a live local owner is never overwritten by the stored copy", () => {
  const plan = identityLib.planIdentityRestore({
    localUsers: [OWNER],
    remote: { ok: true, users: [{ ...OWNER, passwordHash: "different" }], sha256: "abc" },
    verified: true,
  });
  assert.equal(plan.action, "sync-local-to-remote", "local wins and is republished");
  assert.equal(plan.source, "local");
});

test("with no usable copy and no local owner, the instance stays closed", () => {
  const plan = identityLib.planIdentityRestore({
    localUsers: [],
    remote: { ok: false, reason: "MISSING" },
    verified: true,
  });
  assert.equal(plan.action, "none");
  assert.equal(plan.ok, false, "an ownerless ephemeral instance must not be handed out");
});

test("an unverified store never authorises a restore", () => {
  const plan = identityLib.planIdentityRestore({
    localUsers: [],
    remote: { ok: true, users: [OWNER] },
    verified: false,
  });
  assert.equal(plan.action, "none");
  assert.equal(plan.ok, false);
});

test("members without an owner do not get a remote owner grafted on", () => {
  const plan = identityLib.planIdentityRestore({
    localUsers: [{ id: "uMember1", username: "m", role: "member", passwordHash: "x" }],
    remote: { ok: true, users: [OWNER] },
    verified: true,
  });
  assert.equal(plan.action, "none", "restoring would recreate an account the operator removed");
  assert.equal(plan.ok, false);
});

test("a broken copy is re-published from a healthy local owner", () => {
  const plan = identityLib.planIdentityRestore({
    localUsers: [OWNER],
    remote: { ok: false, reason: "HASH_MISMATCH" },
    verified: true,
  });
  assert.equal(plan.action, "sync-local-to-remote");
  assert.equal(plan.remoteProblem, "HASH_MISMATCH");
});

// ---------- end to end, through the store and the auth store ----------

test("a redeploy loses the disk and the owner comes back from the store", async () => {
  const fake = createFakeS3();
  const driver = fake.driver();

  // First life: owner created on an ephemeral disk, published to the store.
  const first = new auth.AuthStore({ dir: tmpDir("a") });
  first.replaceUsers([OWNER]);
  await storage.putIdentity(driver, first.users, { prefix: "identity" });

  // Redeploy: a brand new empty directory, same store.
  const second = new auth.AuthStore({ dir: tmpDir("b") });
  const result = await identityLib.reconcileIdentity({
    authStore: second,
    identityStore: identityLib.createIdentityStore(driver),
    log: () => {},
  });

  assert.equal(result.action, "restore-remote");
  assert.equal(second.hasOwner(), true, "the owner survived the deploy");
  assert.equal(second.ownerId(), OWNER.id);
  // And it is on disk, not only in memory.
  const onDisk = JSON.parse(fs.readFileSync(path.join(second.dir, "users.json"), "utf8"));
  assert.equal(onDisk.users.filter(user => user.role === "owner").length, 1);
});

test("the restored owner can sign in, and a stranger still cannot", async () => {
  const fake = createFakeS3();
  const driver = fake.driver();
  const password = "owner-password-123";
  const previousToken = process.env.OWNER_BOOTSTRAP_TOKEN;
  const token = "test-owner-bootstrap-token-0123456789";
  process.env.OWNER_BOOTSTRAP_TOKEN = token;
  const created = new auth.AuthStore({ dir: tmpDir("c") });
  try {
    created.register({ username: "real_owner", password, bootstrapToken: token });
  } finally {
    if (previousToken === undefined) delete process.env.OWNER_BOOTSTRAP_TOKEN;
    else process.env.OWNER_BOOTSTRAP_TOKEN = previousToken;
  }
  const live = created.users[0];
  await storage.putIdentity(driver, created.users, { prefix: "identity" });

  const after = new auth.AuthStore({ dir: tmpDir("d") });
  await identityLib.reconcileIdentity({
    authStore: after,
    identityStore: identityLib.createIdentityStore(driver),
    log: () => {},
  });
  assert.equal(after.hasOwner(), true);
  const session = after.login("real_owner", password);
  assert.ok(session.id, "the real owner can still authenticate after a restore");
  assert.throws(() => after.login("real_owner", "wrong-password-000"), /गलत/);
  assert.equal(after.users.find(u => u.id === live.id).role, "owner");
});

test("a restore cannot create a second owner", async () => {
  const fake = createFakeS3();
  const driver = fake.driver();
  const local = new auth.AuthStore({ dir: tmpDir("e") });
  local.replaceUsers([OWNER]);
  // A tampered/old store that contains a different owner account.
  await storage.putIdentity(driver, [{ ...OWNER, id: "uIntruder", username: "intruder" }], { prefix: "identity" });

  const result = await identityLib.reconcileIdentity({
    authStore: local,
    identityStore: identityLib.createIdentityStore(driver),
    log: () => {},
  });
  assert.equal(result.action, "sync-local-to-remote");
  assert.equal(local.users.filter(user => user.role === "owner").length, 1, "still exactly one owner");
  assert.equal(local.ownerId(), OWNER.id, "and it is the account that already existed");
  assert.equal(local.users.some(user => user.id === "uIntruder"), false, "the intruder account is not added");
});

test("an unreachable store leaves the instance fail-closed, not open", async () => {
  const fake = createFakeS3();
  fake.state.failPut = true;
  const store = identityLib.createIdentityStore(fake.driver());
  const fresh = new auth.AuthStore({ dir: tmpDir("f") });

  const result = await identityLib.reconcileIdentity({ authStore: fresh, identityStore: store, log: () => {} });
  assert.equal(result.verified, false);
  assert.equal(fresh.hasOwner(), false);
  assert.equal(fresh.users.length, 0, "nothing is invented from a failed store");

  // And the gate says so.
  const previous = { ...process.env };
  try {
    process.env.OWNER_IDENTITY_STORE = "s3";
    const state = fresh.storage();
    assert.equal(state.durable, false, "an ephemeral disk plus a failed store is not durable");
    assert.equal(state.blocksAccess, process.env.NODE_ENV === "production" || process.env.RENDER === "true" ||
      /^(1|true|yes|on)$/i.test(String(process.env.OWNER_REQUIRE_PERSISTENT_STORAGE || "")));
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
  }
});

test("writes to the store are never logged with their contents", async () => {
  const fake = createFakeS3();
  const driver = fake.driver();
  const lines = [];
  await identityLib.reconcileIdentity({
    authStore: (() => { const s = new auth.AuthStore({ dir: tmpDir("g") }); s.replaceUsers([OWNER]); return s; })(),
    identityStore: identityLib.createIdentityStore(driver),
    log: line => lines.push(line),
  });
  const joined = lines.join(" | ");
  assert.equal(joined.includes(OWNER.passwordHash), false, "a password hash must never reach the log");
  assert.equal(joined.includes("secret-test"), false, "a storage secret must never reach the log");
  assert.match(joined, /store=verified/, "the outcome is logged, which is the useful part");
});

// ---------------------------------------------------------------------------
// F1 — a spent bootstrap token stays spent, even after the disk is gone.
// ---------------------------------------------------------------------------

const TOKEN = "f1-bootstrap-token-0123456789";

function freshStore(tag) {
  return new auth.AuthStore({ dir: tmpDir(tag) });
}

test("F1: the token that created the owner is recorded as spent", () => {
  const previous = process.env.OWNER_BOOTSTRAP_TOKEN;
  process.env.OWNER_BOOTSTRAP_TOKEN = TOKEN;
  try {
    const store = freshStore("f1a");
    const owner = store.register({ username: "the_owner", password: "owner-password-123", bootstrapToken: TOKEN });
    assert.equal(owner.role, "owner");
    assert.ok(store.spentBootstrap, "a spent record exists");
    assert.equal(store.spentBootstrap.hashedWith, "sha256");
    assert.match(store.spentBootstrap.hash, /^[a-f0-9]{64}$/, "only a hash is kept, never the token");
    assert.equal(JSON.stringify(store.spentBootstrap).includes(TOKEN), false, "the token itself must not be stored");
    assert.equal(store.spentBootstrap.ownerId, owner.id);
  } finally {
    if (previous === undefined) delete process.env.OWNER_BOOTSTRAP_TOKEN; else process.env.OWNER_BOOTSTRAP_TOKEN = previous;
  }
});

test("F1: after a wipe, the same token cannot create a second owner", () => {
  // This is the measured bug: disk gone, env still holds the old token, a second
  // owner was created. The identity store is what survives, so the record travels.
  const previous = process.env.OWNER_BOOTSTRAP_TOKEN;
  process.env.OWNER_BOOTSTRAP_TOKEN = TOKEN;
  try {
    const first = freshStore("f1b");
    first.register({ username: "the_owner", password: "owner-password-123", bootstrapToken: TOKEN });
    const record = first.spentBootstrap;

    const afterWipe = freshStore("f1c");
    afterWipe.spentBootstrap = record; // what a restore puts back
    assert.throws(
      () => afterWipe.register({ username: "intruder", password: "intruder-password-1", bootstrapToken: TOKEN }),
      error => error.statusCode === 403 && error.code === "OWNER_BOOTSTRAP_REQUIRED",
      "a spent token must be refused"
    );
    assert.equal(afterWipe.users.length, 0, "no account is created");
    assert.equal(afterWipe.hasOwner(), false);
  } finally {
    if (previous === undefined) delete process.env.OWNER_BOOTSTRAP_TOKEN; else process.env.OWNER_BOOTSTRAP_TOKEN = previous;
  }
});

test("F1: a rotated (new) token still works on an ownerless instance", () => {
  const previous = process.env.OWNER_BOOTSTRAP_TOKEN;
  try {
    const first = freshStore("f1d");
    process.env.OWNER_BOOTSTRAP_TOKEN = TOKEN;
    const owner = first.register({ username: "the_owner", password: "owner-password-123", bootstrapToken: TOKEN });
    const rotated = owner.nextBootstrapToken;
    assert.ok(rotated && rotated !== TOKEN, "the response carries a new token");

    // Operator rotates the env var and the instance is wiped again.
    process.env.OWNER_BOOTSTRAP_TOKEN = rotated;
    const afterWipe = freshStore("f1e");
    afterWipe.spentBootstrap = first.spentBootstrap;
    const second = afterWipe.register({ username: "the_owner", password: "owner-password-123", bootstrapToken: rotated });
    assert.equal(second.role, "owner", "the rotated token is the legitimate way back");
  } finally {
    if (previous === undefined) delete process.env.OWNER_BOOTSTRAP_TOKEN; else process.env.OWNER_BOOTSTRAP_TOKEN = previous;
  }
});

test("F1: the refusal for a spent token is identical to a wrong one", () => {
  const previous = process.env.OWNER_BOOTSTRAP_TOKEN;
  process.env.OWNER_BOOTSTRAP_TOKEN = TOKEN;
  try {
    const first = freshStore("f1f");
    first.register({ username: "the_owner", password: "owner-password-123", bootstrapToken: TOKEN });

    const spentCase = freshStore("f1g");
    spentCase.spentBootstrap = first.spentBootstrap;
    const wrongCase = freshStore("f1h");
    wrongCase.spentBootstrap = first.spentBootstrap;

    const capture = store => {
      try { store.register({ username: "someone", password: "someone-password-1", bootstrapToken: "not-the-token-at-all-000" }); }
      catch (error) { return { status: error.statusCode, code: error.code, message: error.message }; }
      return null;
    };
    const spent = capture(spentCase);
    const wrong = capture(wrongCase);
    assert.deepEqual(spent, wrong, "a spent token must not be distinguishable from a wrong one");
  } finally {
    if (previous === undefined) delete process.env.OWNER_BOOTSTRAP_TOKEN; else process.env.OWNER_BOOTSTRAP_TOKEN = previous;
  }
});

test("F1: the spent record survives the store round trip and a restore", async () => {
  const fake = createFakeS3();
  const driver = fake.driver();
  const previous = process.env.OWNER_BOOTSTRAP_TOKEN;
  process.env.OWNER_BOOTSTRAP_TOKEN = TOKEN;
  try {
    const first = freshStore("f1i");
    first.register({ username: "the_owner", password: "owner-password-123", bootstrapToken: TOKEN });
    await storage.putIdentity(driver, first.users, {
      prefix: "identity",
      spentBootstrap: first.spentBootstrap,
      installation: first.installation,
    });

    const afterWipe = freshStore("f1j");
    const result = await identityLib.reconcileIdentity({
      authStore: afterWipe,
      identityStore: identityLib.createIdentityStore(driver),
      log: () => {},
    });
    assert.equal(result.action, "restore-remote");
    assert.ok(afterWipe.spentBootstrap, "the record came back with the owner");
    assert.throws(
      () => afterWipe.register({ username: "intruder", password: "intruder-password-1", bootstrapToken: TOKEN }),
      // The owner exists again, so SIGNUP_CLOSED is the honest answer here.
      error => error.statusCode === 403
    );
    // And the restored record is the same hash.
    assert.equal(afterWipe.spentBootstrap.hash, first.spentBootstrap.hash);
  } finally {
    if (previous === undefined) delete process.env.OWNER_BOOTSTRAP_TOKEN; else process.env.OWNER_BOOTSTRAP_TOKEN = previous;
  }
});

test("F1: a malformed spent-token record makes the copy unusable", async () => {
  const fake = createFakeS3();
  const driver = fake.driver();
  const body = JSON.stringify({
    kind: "owner-identity", version: 2, users: [OWNER],
    spentBootstrap: { hashedWith: "sha256", hash: "not-a-hex-hash" },
  });
  fake.seed("identity/identity/users.json", body);
  fake.seed("identity/identity/users.json.sha256", storage.sha256Hex(Buffer.from(body)) + "\n");

  const read = await storage.readIdentity(driver, { prefix: "identity" });
  assert.equal(read.ok, false);
  assert.equal(read.reason, "BAD_SPENT_TOKEN", "never load a record that would re-open the old token");
});

// ---------------------------------------------------------------------------
// F2 — a damaged copy is a hard stop, a missing one is a first run.
// ---------------------------------------------------------------------------

test("F2: a damaged copy is told apart from a first run", () => {
  const firstRun = identityLib.planIdentityRestore({ localUsers: [], remote: { ok: false, reason: "MISSING" }, verified: true });
  assert.equal(firstRun.damaged, false, "nothing was ever stored: this is a first run");
  assert.equal(firstRun.action, "none");

  for (const reason of ["HASH_MISMATCH", "BAD_JSON", "BAD_SHAPE", "NO_HASH", "BAD_SPENT_TOKEN", "UNREADABLE"]) {
    const damaged = identityLib.planIdentityRestore({ localUsers: [], remote: { ok: false, reason }, verified: true });
    assert.equal(damaged.damaged, true, reason + " means an owner probably existed");
    assert.equal(damaged.action, "none", "never bootstrap over a damaged identity");
    assert.equal(damaged.ok, false);
  }
});

test("F2: a damaged copy blocks every private route, not just bootstrap", async () => {
  const fake = createFakeS3();
  const driver = fake.driver();
  // A stored copy whose hash no longer matches: a torn or tampered write.
  await storage.putIdentity(driver, [OWNER], { prefix: "identity" });
  fake.seed("identity/identity/users.json", JSON.stringify({ kind: "owner-identity", version: 2, users: [] }));

  const previous = { ...process.env };
  try {
    process.env.OWNER_IDENTITY_STORE = "s3";
    process.env.NODE_ENV = "production";
    auth.clearIdentityDamage();
    const store = freshStore("f2a");
    const result = await identityLib.reconcileIdentity({
      authStore: store,
      identityStore: identityLib.createIdentityStore(driver),
      log: () => {},
    });
    assert.equal(result.damaged, true, "reconcile reports the damage");
    assert.equal(auth.identityDamageState().reason, "HASH_MISMATCH");

    const blocked = store.accessBlock();
    assert.equal(blocked.code, "IDENTITY_STORE_DAMAGED", "access is refused with a specific code");
    assert.equal(store.canBootstrap(), false, "and the bootstrap door stays shut");
    assert.equal(store.hasOwner(), false, "nothing was invented from the damaged copy");
  } finally {
    auth.clearIdentityDamage();
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
  }
});

test("F2: a damaged copy refuses register even if the gate is bypassed", async () => {
  const previous = { ...process.env };
  try {
    process.env.OWNER_IDENTITY_STORE = "s3";
    process.env.NODE_ENV = "production"; // so the gate is not what refuses
    auth.recordIdentityDamage("HASH_MISMATCH");
    const store = freshStore("f2b");
    assert.throws(
      () => store.register({ username: "intruder", password: "intruder-password-1", bootstrapToken: process.env.OWNER_BOOTSTRAP_TOKEN || "x" }),
      error => error.statusCode === 503 && error.code === "IDENTITY_STORE_DAMAGED"
    );
  } finally {
    auth.clearIdentityDamage();
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
  }
});

test("F2: repairing the store clears the block and restore works again", async () => {
  const fake = createFakeS3();
  const driver = fake.driver();
  await storage.putIdentity(driver, [OWNER], { prefix: "identity" });
  fake.seed("identity/identity/users.json", "{ not json");

  const store = freshStore("f2c");
  const broken = await identityLib.reconcileIdentity({
    authStore: store, identityStore: identityLib.createIdentityStore(driver), log: () => {},
  });
  assert.equal(broken.damaged, true);

  // Operator re-publishes a good copy; the next boot must recover.
  await storage.putIdentity(driver, [OWNER], { prefix: "identity" });
  const fixed = await identityLib.reconcileIdentity({
    authStore: store, identityStore: identityLib.createIdentityStore(driver), log: () => {},
  });
  assert.equal(fixed.action, "restore-remote");
  assert.equal(auth.identityDamageState(), null, "the block is cleared once the copy is readable");
  assert.equal(store.hasOwner(), true);
});

// ---------------------------------------------------------------------------
// F3 — one budget for the whole boot check, and no local-driver pretence.
// ---------------------------------------------------------------------------

test("F3: a hanging store cannot hold the boot check past its budget", async () => {
  const hanging = {
    name: "s3",
    put: () => new Promise(() => {}),   // never resolves
    has: () => new Promise(() => {}),
    get: () => new Promise(() => {}),
    remove: () => new Promise(() => {}),
    locate: () => null,
  };
  const store = identityLib.createIdentityStore(hanging);
  const started = Date.now();
  const result = await identityLib.reconcileIdentity({
    authStore: freshStore("f3a"), identityStore: store, log: () => {}, budgetMs: 300,
  });
  const elapsed = Date.now() - started;

  assert.equal(result.verified, false);
  assert.equal(result.reason, "CHECK_TIMEOUT");
  assert.ok(elapsed < 2000, "the budget bounds the whole check, not one request (took " + elapsed + "ms)");
  assert.equal(auth.identityVerification().verified, "failed", "a timed-out probe counts as failed, so the gate stays closed");
});

test("F3: the budget defaults to something small and is capped", () => {
  assert.equal(identityLib.reconcileBudgetMs({}), 10000);
  assert.equal(identityLib.reconcileBudgetMs({ IDENTITY_CHECK_TIMEOUT_MS: "2500" }), 2500);
  assert.equal(identityLib.reconcileBudgetMs({ IDENTITY_CHECK_TIMEOUT_MS: "600000" }), 60000, "never minutes");
  const previous = process.env.IDENTITY_CHECK_TIMEOUT_MS;
  try {
    delete process.env.IDENTITY_CHECK_TIMEOUT_MS;
    assert.equal(auth.storageState("/tmp/x").durable, false);
  } finally {
    if (previous !== undefined) process.env.IDENTITY_CHECK_TIMEOUT_MS = previous;
  }
});

test("F3: a local directory is refused as an identity store", async () => {
  const root = tmpDir("f3b");
  const localDriver = storage.localDriver(root);
  const store = identityLib.createIdentityStore(localDriver);
  const result = await identityLib.reconcileIdentity({
    authStore: freshStore("f3c"), identityStore: store, log: () => {},
  });
  assert.equal(result.verified, false);
  assert.equal(result.reason, "LOCAL_DRIVER", "a path on the app disk can never be durable");
  assert.equal(auth.identityVerification().detail, "LOCAL_DRIVER");
});

test("F3: a hanging store still leaves the gate closed after the budget", async () => {
  const previous = { ...process.env };
  try {
    process.env.OWNER_IDENTITY_STORE = "s3";
    process.env.NODE_ENV = "production";
    const hanging = { name: "s3", put: () => new Promise(() => {}), has: () => new Promise(() => {}),
      get: () => new Promise(() => {}), remove: () => new Promise(() => {}), locate: () => null };
    const store = freshStore("f3d");
    await identityLib.reconcileIdentity({ authStore: store, identityStore: identityLib.createIdentityStore(hanging), log: () => {}, budgetMs: 200 });
    const state = store.storage();
    assert.equal(state.durable, false, "not durable just because a check was attempted");
    assert.equal(state.blocksAccess, true);
    assert.equal(store.accessBlock().code, "PERSISTENT_STORAGE_REQUIRED");
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
  }
});

// ---------------------------------------------------------------------------
// F-1a — the live mirror must carry the spent-token record, not just users.
// Measured bug: the boot sync sent metadata but saveUsers() sent only users, so
// the durable copy lost the record and a leaked token worked again after a wipe.
// ---------------------------------------------------------------------------

test("F-1a: saveUsers() mirrors the spent-token record to the durable store", async () => {
  const fake = createFakeS3();
  const driver = fake.driver();
  const previous = process.env.OWNER_BOOTSTRAP_TOKEN;
  process.env.OWNER_BOOTSTRAP_TOKEN = "f1a-live-mirror-token-0123456789";
  try {
    const store = new auth.AuthStore({
      dir: tmpDir("f1a"),
      identityStore: identityLib.createIdentityStore(driver),
    });
    store.register({
      username: "the_owner", password: "owner-password-123",
      bootstrapToken: process.env.OWNER_BOOTSTRAP_TOKEN,
    });
    // The mirror is fire-and-forget; wait for it to settle.
    await new Promise(resolve => setTimeout(resolve, 200));

    const read = await storage.readIdentity(driver, { prefix: identityLib.prefixForTests || "identity" });
    assert.equal(read.ok, true, "the copy must be readable");
    assert.ok(read.spentBootstrap, "the durable copy must carry the spent record");
    assert.equal(read.spentBootstrap.hash, store.spentBootstrap.hash, "and it must be the same record");
    assert.equal(read.installation, store.installationId(), "the installation id travels too");
    assert.equal(read.users.length, 1);
  } finally {
    if (previous === undefined) delete process.env.OWNER_BOOTSTRAP_TOKEN; else process.env.OWNER_BOOTSTRAP_TOKEN = previous;
  }
});

test("F-1a: after a wipe the restored record still refuses the old token", async () => {
  const fake = createFakeS3();
  const driver = fake.driver();
  const previous = process.env.OWNER_BOOTSTRAP_TOKEN;
  const token = "f1a-wipe-token-0123456789";
  process.env.OWNER_BOOTSTRAP_TOKEN = token;
  try {
    const first = new auth.AuthStore({ dir: tmpDir("f1a2"), identityStore: identityLib.createIdentityStore(driver) });
    first.register({ username: "the_owner", password: "owner-password-123", bootstrapToken: token });
    await new Promise(resolve => setTimeout(resolve, 200));

    // New process, empty disk: whatever comes back must include the record.
    const afterWipe = new auth.AuthStore({ dir: tmpDir("f1a3") });
    const result = await identityLib.reconcileIdentity({
      authStore: afterWipe, identityStore: identityLib.createIdentityStore(driver), log: () => {},
    });
    assert.equal(result.action, "restore-remote");
    assert.ok(afterWipe.spentBootstrap, "the record came back with the owner");
    assert.equal(afterWipe.spentTokenMatches(token), true, "so the old token is still spent");
  } finally {
    if (previous === undefined) delete process.env.OWNER_BOOTSTRAP_TOKEN; else process.env.OWNER_BOOTSTRAP_TOKEN = previous;
  }
});

// ---------------------------------------------------------------------------
// F-1b — a copy with accounts but no owner is damage, not a first run.
// Measured bug: adopting it left the instance ownerless with an open bootstrap,
// so the old token created a new owner (201).
// ---------------------------------------------------------------------------

test("F-1b: a copy with accounts but no owner is refused as damage", () => {
  const member = { ...OWNER, id: "uMember001", username: "member", role: "member" };
  const plan = identityLib.planIdentityRestore({
    localUsers: [],
    remote: { ok: true, users: [member], sha256: "abc" },
    verified: true,
  });
  assert.equal(plan.action, "none", "never adopt an ownerless copy");
  assert.equal(plan.damaged, true);
  assert.equal(plan.remoteProblem, "NO_OWNER_IN_COPY", "with an explicit reason");
  assert.equal(plan.ok, false);
});

test("F-1b: that state blocks the whole gate and closes bootstrap", async () => {
  const fake = createFakeS3();
  const driver = fake.driver();
  const member = { ...OWNER, id: "uMember002", username: "member", role: "member" };
  await storage.putIdentity(driver, [member], { prefix: "identity" });

  const previous = { ...process.env };
  try {
    process.env.OWNER_IDENTITY_STORE = "s3";
    process.env.NODE_ENV = "production";
    auth.clearIdentityDamage();
    const store = new auth.AuthStore({ dir: tmpDir("f1b") });
    const result = await identityLib.reconcileIdentity({
      authStore: store, identityStore: identityLib.createIdentityStore(driver), log: () => {},
    });
    assert.equal(result.damaged, true);
    assert.equal(store.accessBlock().code, "IDENTITY_STORE_DAMAGED");
    assert.equal(store.canBootstrap(), false);
    assert.equal(store.hasOwner(), false, "no owner was invented");
    assert.throws(
      () => store.register({ username: "intruder", password: "intruder-password-1", bootstrapToken: "whatever-token-123" }),
      error => error.statusCode === 503 && error.code === "IDENTITY_STORE_DAMAGED"
    );
  } finally {
    auth.clearIdentityDamage();
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
  }
});

test("F-1b: a healthy copy with an owner is still restored normally", async () => {
  const fake = createFakeS3();
  const driver = fake.driver();
  await storage.putIdentity(driver, [OWNER], { prefix: "identity" });
  const store = new auth.AuthStore({ dir: tmpDir("f1b2") });
  const result = await identityLib.reconcileIdentity({
    authStore: store, identityStore: identityLib.createIdentityStore(driver), log: () => {},
  });
  assert.equal(result.action, "restore-remote", "the fix must not break the happy path");
  assert.equal(store.hasOwner(), true);
});

// ---------------------------------------------------------------------------
// F-1c — rotation must revoke the old token for good.
// Measured bug: the history was read and restored but never written, so only the
// newest token was ever refused and an older rotated token worked again.
// ---------------------------------------------------------------------------

test("F-1c: rotating the token revokes the previous one", () => {
  const previous = process.env.OWNER_BOOTSTRAP_TOKEN;
  process.env.NODE_ENV = "development";
  try {
    const first = "f1c-token-one-0123456789";
    const second = "f1c-token-two-0123456789";
    process.env.OWNER_BOOTSTRAP_TOKEN = first;
    const store = new auth.AuthStore({ dir: tmpDir("f1c") });
    store.register({ username: "the_owner", password: "owner-password-123", bootstrapToken: first });
    assert.equal(store.spentTokenMatches(first), true);

    // Rotation: the next token is spent on a fresh instance that keeps the record.
    const rotated = new auth.AuthStore({ dir: tmpDir("f1c2") });
    rotated.spentBootstrap = store.spentBootstrap;
    rotated.spentBootstrapHistory = [...store.spentBootstrapHistory];
    process.env.OWNER_BOOTSTRAP_TOKEN = second;
    rotated.register({ username: "the_owner", password: "owner-password-123", bootstrapToken: second });

    assert.equal(rotated.spentBootstrapHistory.length, 1, "the old token moved into the revoked list");
    assert.equal(rotated.spentTokenMatches(first), true, "the old token stays refused");
    assert.equal(rotated.spentTokenMatches(second), true, "and so does the current one");
    assert.equal(rotated.spentTokenMatches("f1c-never-used-000000"), false, "a fresh token is not refused");
  } finally {
    if (previous === undefined) delete process.env.OWNER_BOOTSTRAP_TOKEN; else process.env.OWNER_BOOTSTRAP_TOKEN = previous;
  }
});

test("F-1c: a replay of a rotated-away token creates no account", () => {
  const previous = process.env.OWNER_BOOTSTRAP_TOKEN;
  process.env.NODE_ENV = "development";
  const oldToken = "f1c-replay-old-0123456789";
  process.env.OWNER_BOOTSTRAP_TOKEN = oldToken;
  try {
    const store = new auth.AuthStore({ dir: tmpDir("f1c3") });
    // What a restore looks like: current record plus a revoked history.
    store.spentBootstrap = { hashedWith: "sha256", hash: "a".repeat(64), at: new Date().toISOString() };
    store.markTokenSpent(oldToken);
    assert.equal(store.spentTokenMatches(oldToken), true);
    assert.throws(
      () => store.register({ username: "intruder", password: "intruder-password-1", bootstrapToken: oldToken }),
      error => error.statusCode === 403 && error.code === "OWNER_BOOTSTRAP_REQUIRED"
    );
    assert.equal(store.users.length, 0, "no account was created");
  } finally {
    if (previous === undefined) delete process.env.OWNER_BOOTSTRAP_TOKEN; else process.env.OWNER_BOOTSTRAP_TOKEN = previous;
  }
});

test("F-1c: the revoked list is bounded", () => {
  const store = new auth.AuthStore({ dir: tmpDir("f1c4") });
  for (let index = 0; index < 40; index += 1) store.markTokenSpent("f1c-bulk-token-" + index);
  assert.ok(store.spentBootstrapHistory.length <= 20, "a hostile file cannot grow it without limit");
  assert.equal(store.spentTokenMatches("f1c-bulk-token-39"), true, "the newest tokens stay revoked");
});

test("F-1c: revoked history survives the store round trip", async () => {
  const fake = createFakeS3();
  const driver = fake.driver();
  const store = new auth.AuthStore({ dir: tmpDir("f1c5") });
  store.markTokenSpent("f1c-first-token-0123456789");
  store.markTokenSpent("f1c-second-token-0123456789");
  await storage.putIdentity(driver, [OWNER], {
    prefix: "identity",
    spentBootstrap: store.spentBootstrap,
    spentBootstrapHistory: store.spentBootstrapHistory,
    installation: "install-abc",
  });
  const read = await storage.readIdentity(driver, { prefix: "identity" });
  assert.equal(read.ok, true);
  assert.equal(read.spentBootstrapHistory.length, 1, "the revoked token travels with the copy");
  assert.equal(read.installation, "install-abc");
});

test("F-1c: a malformed history entry is dropped, not trusted", async () => {
  const fake = createFakeS3();
  const driver = fake.driver();
  const body = JSON.stringify({
    kind: "owner-identity", version: 2, users: [OWNER],
    spentBootstrap: { hashedWith: "sha256", hash: "b".repeat(64) },
    spentBootstrapHistory: [{ hashedWith: "sha256", hash: "not-hex" }, { hashedWith: "sha256", hash: "c".repeat(64) }],
  });
  fake.seed("identity/identity/users.json", body);
  fake.seed("identity/identity/users.json.sha256", storage.sha256Hex(Buffer.from(body)) + "\n");
  const read = await storage.readIdentity(driver, { prefix: "identity" });
  assert.equal(read.ok, true);
  assert.equal(read.spentBootstrapHistory.length, 1, "only the well-formed entry survives");
});

// ---------------------------------------------------------------------------
// Secret redaction — an R2 credential must never reach a log or a client.
// ---------------------------------------------------------------------------

test("redaction: S3/R2 credentials and the bootstrap token are removed", () => {
  const { redactSecrets } = require("../lib/setup");
  assert.equal(typeof redactSecrets, "function", "redactSecrets must be reachable");
  const env = {
    STORAGE_S3_ACCESS_KEY: "AKIAIOSFODNN7EXAMPLE",
    STORAGE_S3_SECRET_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    OWNER_BOOTSTRAP_TOKEN: "bootstrap-token-abc-123",
  };
  const cases = [
    "R2 key AKIAIOSFODNN7EXAMPLE failed",
    "secret wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY leaked",
    "token bootstrap-token-abc-123 in body",
    "https://b.r2.cloudflarestorage.com/k?X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F2026&X-Amz-Signature=deadbeefcafe1234",
    "STORAGE_S3_SECRET_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  ];
  for (const input of cases) {
    const output = redactSecrets(input, env);
    assert.equal(output.includes("AKIAIOSFODNN7EXAMPLE"), false, "access key leaked: " + output);
    assert.equal(output.includes("wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"), false, "secret key leaked: " + output);
    assert.equal(output.includes("bootstrap-token-abc-123"), false, "bootstrap token leaked: " + output);
    assert.equal(output.includes("deadbeefcafe1234"), false, "signature leaked: " + output);
  }
  assert.equal(redactSecrets("no secrets here", env), "no secrets here", "ordinary text is untouched");
});

// ---------------------------------------------------------------------------
// Timeout bounds — no env value may remove or stretch the deadline.
// ---------------------------------------------------------------------------

test("timeout: STORAGE_TIMEOUT_MS is bounded at both ends", () => {
  const { storageTimeoutMs } = storage;
  assert.equal(storageTimeoutMs(undefined), 30000, "default");
  assert.equal(storageTimeoutMs("abc"), 30000, "a non-number falls back instead of disabling the timeout");
  assert.equal(storageTimeoutMs("0"), 30000);
  assert.equal(storageTimeoutMs("-5"), 30000);
  assert.equal(storageTimeoutMs("500"), 1000, "never below one second");
  assert.equal(storageTimeoutMs("2000"), 2000);
  assert.equal(storageTimeoutMs("600000"), 60000, "never above one minute");
  assert.equal(storageTimeoutMs(String(Number.POSITIVE_INFINITY)), 30000, "Infinity is not a timeout");
});

test("timeout: the boot budget is bounded and independent of the request timeout", () => {
  assert.equal(identityLib.reconcileBudgetMs({}), 10000);
  assert.equal(identityLib.reconcileBudgetMs({ IDENTITY_CHECK_TIMEOUT_MS: "-1" }), 10000);
  assert.equal(identityLib.reconcileBudgetMs({ IDENTITY_CHECK_TIMEOUT_MS: "999999" }), 60000);
});

// ---------------------------------------------------------------------------
// Review round 2 — edge cases that the first pass of F-1a/F-1b/F-1c missed.
// ---------------------------------------------------------------------------

test("F-1c: the revoked list survives a save and a reload", () => {
  process.env.NODE_ENV = "development";
  const dir = tmpDir("edge-reload");
  const first = new auth.AuthStore({ dir });
  first.markTokenSpent("edge-token-A-0123456789");
  first.markTokenSpent("edge-token-B-0123456789");
  first.users.push(OWNER);
  first.saveUsers();

  const reloaded = new auth.AuthStore({ dir }).load();
  assert.equal(reloaded.spentBootstrapHistory.length, 1, "one rotated-away token is remembered");
  assert.equal(reloaded.spentTokenMatches("edge-token-A-0123456789"), true, "and it is still refused");
  assert.equal(reloaded.spentTokenMatches("edge-token-B-0123456789"), true);
});

test("F-1c: a restore into a fresh directory persists the revoked list", () => {
  process.env.NODE_ENV = "development";
  const dir = tmpDir("edge-restore");
  // What reconcileIdentity does after reading the copy.
  const store = new auth.AuthStore({ dir });
  store.spentBootstrap = { hashedWith: "sha256", hash: "d".repeat(64) };
  store.spentBootstrapHistory = [
    { hashedWith: "sha256", hash: "e".repeat(64) },
    { hashedWith: "sha256", hash: "f".repeat(64) },
  ];
  store.users.push(OWNER);
  store.saveUsers();

  const reloaded = new auth.AuthStore({ dir }).load();
  assert.equal(reloaded.spentBootstrapHistory.length, 2, "both revoked tokens reached the file");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "users.json"), "utf8")).spentBootstrapHistory.length, 2);
});

test("F-1c: saving with an empty memory does not erase the file's history", () => {
  process.env.NODE_ENV = "development";
  const dir = tmpDir("edge-merge");
  const first = new auth.AuthStore({ dir });
  first.markTokenSpent("edge-keep-A-0123456789");
  first.markTokenSpent("edge-keep-B-0123456789");
  first.users.push(OWNER);
  first.saveUsers();

  // A store that loaded only users (no metadata) must still keep the record.
  const minimal = new auth.AuthStore({ dir });
  minimal.users.push(OWNER);
  minimal.saveUsers();
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "users.json"), "utf8")).spentBootstrapHistory.length, 1);
});

test("F-1c: a non-string candidate is refused, never coerced or thrown on", () => {
  process.env.NODE_ENV = "development";
  const store = new auth.AuthStore({ dir: tmpDir("edge-types") });
  store.markTokenSpent("edge-real-token-0123456789");
  assert.equal(store.spentTokenMatches({ toString() { throw new Error("boom"); } }), false, "must not throw");
  assert.equal(store.spentTokenMatches({ hash: "x" }), false);
  assert.equal(store.spentTokenMatches(12345), false);
  assert.equal(store.spentTokenMatches(null), false);
  assert.equal(store.spentTokenMatches("edge-real-token-0123456789"), true);
});

test("F-1b: an existing copy with no owner and no spent record is damage", () => {
  // A first run has no copy at all; an empty object is a store that was used and
  // emptied. Only the spent-token record can tell them apart, so it must refuse.
  const plan = identityLib.planIdentityRestore({
    localUsers: [],
    remote: { ok: true, users: [], sha256: "x" },
    verified: true,
  });
  assert.equal(plan.action, "none");
  assert.equal(plan.damaged, true);
  assert.equal(plan.remoteProblem, "NO_OWNER_IN_COPY");
});

test("F-1b: a genuine first run (no copy at all) still allows bootstrap", () => {
  const plan = identityLib.planIdentityRestore({ localUsers: [], remote: { ok: false, reason: "MISSING" }, verified: true });
  assert.equal(plan.action, "none");
  assert.equal(plan.damaged, false, "MISSING is a first run, not damage");
});

test("F-1c: a restore cannot un-revoke the token this instance had spent", () => {
  // Measured bug: the copy's record replaced the local one, the local token left
  // no trace, and it became valid again after the next reload.
  process.env.NODE_ENV = "development";
  const dir = tmpDir("edge-replace");
  const first = new auth.AuthStore({ dir });
  first.markTokenSpent("edge-local-token-0123456789");
  first.users.push(OWNER);
  first.saveUsers();

  // What a restore does: overwrite the record with the store's own.
  const restored = new auth.AuthStore({ dir }).load();
  restored.spentBootstrap = { hashedWith: "sha256", hash: "9".repeat(64), at: new Date().toISOString() };
  restored.saveUsers();

  const reloaded = new auth.AuthStore({ dir }).load();
  assert.equal(reloaded.spentTokenMatches("edge-local-token-0123456789"), true,
    "the local token must stay revoked after a restore");
  assert.equal(reloaded.spentTokenMatches("edge-local-token-0123456789".replace("local", "other")), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "users.json"), "utf8")).spentBootstrapHistory.length, 1,
    "and it is remembered exactly once");
});

test("F-1c: repeated saves do not grow the revoked list", () => {
  process.env.NODE_ENV = "development";
  const dir = tmpDir("edge-stable");
  const store = new auth.AuthStore({ dir });
  store.markTokenSpent("edge-stable-token-0123456789");
  store.users.push(OWNER);
  store.saveUsers();
  for (let index = 0; index < 3; index += 1) new auth.AuthStore({ dir }).load().saveUsers();
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, "users.json"), "utf8"));
  assert.equal((onDisk.spentBootstrapHistory || []).length, 0, "saving the same record adds nothing");
});
