"use strict";

// Durable owner identity.
//
// The problem this solves: on a host whose filesystem is replaced on every
// deploy, users.json disappears. Without it the instance boots ownerless, and an
// ownerless instance is exactly the state that must never quietly exist — the
// first visitor would otherwise become the owner, which is the takeover this
// project already had to fix once.
//
// The rule, in order of importance:
//
//   1. A remote identity copy that is missing, unreadable, hash-mismatched or
//      malformed is NEVER silently replaced by "let the next account be owner".
//      It is reported, and the instance stays closed (503).
//   2. When local users exist, they win. A remote copy never overwrites a live
//      owner: restoring over a working identity could resurrect a deleted
//      account or downgrade a password.
//   3. When local users are gone and a verified remote copy exists, the copy is
//      restored — that is how the owner survives a redeploy.
//   4. Nothing here ever writes a plaintext password or a session. Sessions are
//      bearer credentials and are deliberately not replicated.

const { putIdentity, readIdentity, verifyStorage } = require("./storage");
const { recordIdentityVerification } = require("./auth");

// PURE. Decides what a boot should do, given what is on disk and in the store.
// Kept pure so the dangerous cases can be tested without a server, a network or
// a bucket. `source` names the outcome; `action` names the side effect.
function planIdentityRestore({ localUsers, remote, verified }) {
  const local = Array.isArray(localUsers) ? localUsers : [];
  const localOwners = local.filter(user => user && user.role === "owner").length;

  if (!verified) {
    // No usable store. The local file is all there is; say so plainly instead of
    // pretending the identity is safe.
    return {
      source: localOwners ? "local-only" : "none",
      action: "none",
      ok: Boolean(localOwners),
      reason: localOwners
        ? "Local identity only: an object store was not verified, so this owner will not survive a deploy."
        : "No local owner and no verified object store.",
    };
  }

  if (remote && remote.ok) {
    if (localOwners) {
      // Both exist. The live local owner wins; the store is re-synced from it.
      return {
        source: "local",
        action: "sync-local-to-remote",
        ok: true,
        reason: "Local owner present; remote copy is stale or equal and will be refreshed from local.",
        users: remote.users.length,
      };
    }
    if (local.length === 0) {
      return {
        source: "remote",
        action: "restore-remote",
        ok: true,
        reason: "Local identity is empty; restoring the verified remote copy.",
        users: remote.users.length,
        sha256: remote.sha256,
      };
    }
    // Local users exist but none is an owner (e.g. members only). Restoring the
    // remote owner would create an account the operator may have removed, so it
    // is reported rather than done.
    return {
      source: "local-members-only",
      action: "none",
      ok: false,
      reason: "Local identity has accounts but no owner; refusing to restore a remote owner over them.",
      users: local.length,
    };
  }

  const reason = remote ? remote.reason : "MISSING";
  if (localOwners) {
    return {
      source: "local",
      action: "sync-local-to-remote",
      ok: true,
      reason: "Remote copy unusable (" + reason + "); local owner kept and will be re-published.",
      remoteProblem: reason,
    };
  }
  return {
    source: "none",
    action: "none",
    ok: false,
    reason: "No usable identity: remote copy unusable (" + reason + ") and no local owner.",
    remoteProblem: reason,
  };
}

// Builds the adapter used by AuthStore and by boot. `driver` is any storage
// driver (s3Driver, or localDriver in tests); `enabled` is the decision made
// from OWNER_IDENTITY_STORE.
function createIdentityStore(driver, options = {}) {
  if (!driver) return null;
  const prefix = options.prefix || "identity";
  return {
    driver: driver.name,
    async writeUsers(users) {
      return putIdentity(driver, users, { prefix });
    },
    async readUsers() {
      return readIdentity(driver, { prefix });
    },
    async verify() {
      const result = await verifyStorage(driver, { prefix });
      recordIdentityVerification(result);
      return result;
    },
  };
}

// Runs once at boot, before the private gate can answer anything. Order matters:
// probe the store, then decide, then (only if safe) restore and re-publish.
async function reconcileIdentity({ authStore, identityStore, log = () => {} }) {
  if (!identityStore) {
    // No durable store configured. Nothing to reconcile; accessBlock() already
    // reports whether the disk alone is durable enough.
    return { verified: false, action: "none", source: "none", ok: false, reason: "No identity store configured." };
  }
  const probe = await identityStore.verify();
  let remote = null;
  if (probe.ok) {
    remote = await identityStore.readUsers();
  }
  const plan = planIdentityRestore({
    localUsers: authStore.users,
    remote: probe.ok ? remote : { ok: false, reason: "PROBE_FAILED" },
    verified: probe.ok,
  });

  // Log only booleans and reasons. Never the file, never a hash of a password.
  log("Identity check: store=" + (probe.ok ? "verified" : "FAILED") +
    " source=" + plan.source + " action=" + plan.action);

  if (plan.action === "restore-remote") {
    authStore.replaceUsers(remote.users);
    log("Identity restored from durable store (" + remote.users.length + " account(s))");
  }
  if (plan.action === "sync-local-to-remote") {
    try {
      await identityStore.writeUsers(authStore.users);
      log("Identity published to durable store (" + authStore.users.length + " account(s))");
    } catch (error) {
      log("Identity publish failed: " + String(error.message || error).slice(0, 120));
    }
  }
  return Object.assign({ verified: probe.ok, probe }, plan);
}

module.exports = { planIdentityRestore, createIdentityStore, reconcileIdentity };
