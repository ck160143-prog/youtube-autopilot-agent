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
