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
const { recordIdentityVerification, recordIdentityDamage, clearIdentityDamage } = require("./auth");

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
    // F-1b: an existing copy with no owner row. This is suspicious in two ways:
    //   - accounts present: ownership was lost while the instance kept running,
    //     so adopting it would leave an ownerless instance with an open bootstrap
    //     and whoever holds the old token becomes owner;
    //   - accounts absent but no record of a spent token either: a store that was
    //     never used and one that was emptied look identical here, and only the
    //     spent-token record can tell them apart.
    // A genuine first run never reaches this branch: a first run has no copy at
    // all (MISSING) and is handled above.
    const remoteOwners = (remote.users || []).filter(user => user && user.role === "owner").length;
    const everSpent = Boolean(remote.spentBootstrap) ||
      (Array.isArray(remote.spentBootstrapHistory) && remote.spentBootstrapHistory.length > 0);
    if (!remoteOwners) {
      return {
        source: "remote-ownerless",
        action: "none",
        ok: false,
        damaged: true,
        remoteProblem: "NO_OWNER_IN_COPY",
        reason: (remote.users.length
          ? "Durable identity copy में accounts हैं पर owner नहीं (NO_OWNER_IN_COPY)"
          : "Durable identity copy मौजूद है, owner नहीं और " +
            (everSpent ? "पुराना token पहले इस्तेमाल हो चुका है" : "ownership का कोई निशान नहीं") +
            " (NO_OWNER_IN_COPY)") +
          ": owner bootstrap बंद है ताकि पुराना token नया owner न बना सके।",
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
  // F2: "there is no copy yet" and "the copy is damaged" are different facts and
  // must lead to different outcomes. A first run (MISSING) may legitimately
  // create the owner with the token. A damaged copy means an owner probably
  // existed and its identity is now unreadable — bootstrapping over that would
  // replace a real owner with whoever holds a token, so it is refused instead.
  const damaged = reason !== "MISSING";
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
    damaged,
    reason: damaged
      ? "Durable identity copy मौजूद है पर पढ़ी नहीं जा सकी (" + reason + "): owner bootstrap बंद है ताकि पुराना owner बदला न जाए।"
      : "No usable identity: remote copy missing and no local owner (first run).",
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
    driverObject: driver,
    async writeUsers(users, meta = {}) {
      return putIdentity(driver, users, Object.assign({ prefix }, meta || {}));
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
// F3 - one budget for the whole boot check.
//
// Each S3 request is bounded by STORAGE_TIMEOUT_MS, but the check makes several
// requests in a row (a probe is put/has/get/delete, a read is has/get/get), so a
// hanging endpoint multiplied the timeout: measured, a 2s setting took 4.2s and
// the default of 30s could hold boot for minutes. A single deadline bounds the
// whole thing, after which the store counts as failed and the gate stays closed.
function reconcileBudgetMs(env = process.env) {
  const configured = Number(env.IDENTITY_CHECK_TIMEOUT_MS);
  if (Number.isFinite(configured) && configured > 0) return Math.min(configured, 60000);
  return 10000;
}

function withBudget(promise, ms) {
  let timer;
  // Deliberately NOT unref'd: with an empty event loop the timer would never
  // fire and the race would hang forever instead of giving up — measured as
  // "Promise resolution is still pending but the event loop has already
  // resolved". The timer is always cleared in finally(), so it cannot outlive
  // the check.
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve({ ok: false, reason: "CHECK_TIMEOUT", detail: "budget of " + ms + "ms exceeded" }), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// A local directory is not a remote store: it disappears with the disk, so it can
// never make identity durable. Refused explicitly instead of silently "verifying"
// a path that is about to be deleted.
function identityStoreIsLocal(driver) {
  return !driver || driver.name !== "s3";
}

async function reconcileIdentity({ authStore, identityStore, log = () => {}, budgetMs }) {
  if (!identityStore) {
    // No durable store configured. Nothing to reconcile; accessBlock() already
    // reports whether the disk alone is durable enough.
    return { verified: false, action: "none", source: "none", ok: false, reason: "No identity store configured." };
  }
  if (identityStoreIsLocal(identityStore.driverObject)) {
    recordIdentityVerification({ ok: false, reason: "LOCAL_DRIVER" });
    log("Identity check: store=refused (a local directory cannot hold durable identity)");
    return { verified: false, action: "none", source: "none", ok: false, reason: "LOCAL_DRIVER" };
  }
  const budget = Number(budgetMs) || reconcileBudgetMs();
  const outcome = await withBudget(
    (async () => {
      const probe = await identityStore.verify();
      let remote = null;
      if (probe.ok) remote = await identityStore.readUsers();
      return { ok: true, probe, remote };
    })(),
    budget
  );
  if (!outcome.ok) {
    // Budget exhausted: record it as a failed check so the gate stays closed, and
    // do not guess what the store contains.
    recordIdentityVerification(outcome);
    log("Identity check: store=FAILED reason=" + outcome.reason);
    return { verified: false, action: "none", source: "none", ok: false, reason: outcome.reason, probe: outcome };
  }
  const probe = outcome.probe;
  const remote = outcome.remote;
  const plan = planIdentityRestore({
    localUsers: authStore.users,
    remote: probe.ok ? remote : { ok: false, reason: "PROBE_FAILED" },
    verified: probe.ok,
  });

  // Log only booleans and reasons. Never the file, never a hash of a password.
  log("Identity check: store=" + (probe.ok ? "verified" : "FAILED") +
    " source=" + plan.source + " action=" + plan.action + (plan.damaged ? " damaged=yes" : ""));

  // F2: a damaged copy is a hard stop. It is reported to the gate, which keeps
  // every private route and the bootstrap closed until an operator repairs the
  // store or clears it deliberately. Never "the store is broken, so start over".
  if (plan.damaged) {
    recordIdentityDamage(plan.remoteProblem || "UNKNOWN");
    return Object.assign({ verified: probe.ok, probe }, plan);
  }
  clearIdentityDamage();

  if (plan.action === "restore-remote") {
    authStore.replaceUsers(remote.users);
    // F1: the spent-token record comes back with the owner. Without it the
    // restored instance would accept the token that created that very owner.
    authStore.spentBootstrap = remote.spentBootstrap || null;
    authStore.spentBootstrapHistory = remote.spentBootstrapHistory || [];
    authStore.installation = remote.installation || authStore.installation;
    authStore.saveUsers();
    log("Identity restored from durable store (" + remote.users.length + " account(s))");
  }
  if (plan.action === "sync-local-to-remote") {
    try {
      await identityStore.writeUsers(authStore.users, {
        spentBootstrap: authStore.spentBootstrap,
        spentBootstrapHistory: authStore.spentBootstrapHistory,
        installation: authStore.installation,
      });
      log("Identity published to durable store (" + authStore.users.length + " account(s))");
    } catch (error) {
      log("Identity publish failed: " + String(error.message || error).slice(0, 120));
    }
  }
  return Object.assign({ verified: probe.ok, probe }, plan);
}

module.exports = {
  planIdentityRestore,
  createIdentityStore,
  reconcileIdentity,
  reconcileBudgetMs,
  withBudget,
  identityStoreIsLocal,
};
