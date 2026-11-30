"use strict";

// Multi-user authentication: users + server-side sessions, scrypt password
// hashing, per-session CSRF tokens. Stored in two JSON files so a restart
// keeps logins alive; sessions are revocable because the id is the only thing
// in the cookie.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const SESSION_COOKIE = "baba_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const USERNAME_RE = /^[a-z0-9_]{3,32}$/i;

function readCookie(req, name) {
  const prefix = name + "=";
  const entry = String(req.headers.cookie || "").split(";").map(v => v.trim())
    .find(v => v.startsWith(prefix));
  return entry ? decodeURIComponent(entry.slice(prefix.length)) : null;
}

// Sessions are keyed by a hash of the cookie value, never by the value itself.
function sessionKey(id) {
  return crypto.createHash("sha256").update(String(id)).digest("hex");
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}

// Precomputed scrypt hash used only to equalise login timing.
const DUMMY_HASH = hashPassword("baba-ai-timing-equaliser");

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(password), salt, 64, { N: 16384, r: 8, p: 1 });
  return "scrypt$16384$8$1$" + salt.toString("base64url") + "$" + key.toString("base64url");
}

function verifyPassword(password, stored) {
  try {
    const parts = String(stored || "").split("$");
    if (parts[0] !== "scrypt") return false;
    const salt = Buffer.from(parts[4], "base64url");
    const expected = Buffer.from(parts[5], "base64url");
    const actual = crypto.scryptSync(String(password), salt, expected.length, {
      N: Number(parts[1]), r: Number(parts[2]), p: Number(parts[3]),
    });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch (_) {
    return false;
  }
}

function cookieHeader(sessionId, options = {}) {
  const maxAge = options.maxAge == null ? Math.floor(SESSION_TTL_MS / 1000) : options.maxAge;
  const parts = [
    SESSION_COOKIE + "=" + sessionId,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=" + maxAge,
  ];
  if (process.env.NODE_ENV === "production") parts.push("Secure");
  return parts.join("; ");
}

function clearCookieHeader() {
  return SESSION_COOKIE + "=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0" +
    (process.env.NODE_ENV === "production" ? "; Secure" : "");
}

// Where the owner's identity lives decides whether owner-only access means
// anything. On an ephemeral filesystem (Render's free tier) users.json is wiped
// on every deploy; the instance then has no owner, and "the first account is the
// owner" would hand the whole instance to whoever loads the page next. So the
// app must know whether its data survives a restart, and refuse to operate when
// it does not.
function isEphemeralPath(target) {
  const resolved = path.resolve(String(target || ""));
  const tmpRoots = ["/tmp", "/var/tmp", "/dev/shm"];
  if (tmpRoots.some(root => resolved === root || resolved.startsWith(root + path.sep))) return true;
  // Undeclared DATA_DIR means "inside the app directory", which is exactly what
  // a container replaces on deploy.
  if (!process.env.DATA_DIR) return true;
  return false;
}

// Reported on /api/auth/status and enforced on every private route. It is a
// statement about the filesystem, not a guess: the path is checked for a real
// directory, and anything under a temp root or the app directory is ephemeral.
// How owner identity is kept durable, and what earlier decisions on that fact
// have concluded. `at` outside this module keeps the policy in one place:
//   verified  - a real write/read/delete round trip against the remote store
//               succeeded, so a lost local file can be rebuilt on boot
//   failed    - the round trip failed
//   unknown   - not measured entirely (still measuring, or not configured)
function identityMode(env = process.env) {
  const raw = String(env.OWNER_IDENTITY_STORE || "").trim().toLowerCase();
  if (!raw || raw === "off" || raw === "local" || raw === "none") return "local";
  if (raw === "s3") return "s3";
  return "invalid";
}

function identityState(env = process.env) {
  const mode = identityMode(env);
  if (mode === "local") return { mode, verified: "n/a" };
  if (mode === "invalid") return { mode, verified: "failed" };
  return { mode, verified, lastCheck: identityCheckedAt };
}
let verified = "unknown";
let identityCheckedAt = null;

// Called once the real round trip has been performed. Kept as a function (not a
// flag inside storageState) because storageState is also called for pure facts
// like "is the path writable" without touching the network.
function recordIdentityVerification(result) {
  verified = result && result.ok ? "verified" : "failed";
  identityCheckedAt = new Date().toISOString();
  identityDetail = result && result.ok ? null : String((result && (result.detail || result.reason)) || "unknown");
  return { verified, at: identityCheckedAt, detail: identityDetail };
}
function identityVerification() {
  return { verified, at: identityCheckedAt, detail: identityDetail };
}
let identityDetail = null;

// F2 - a durable copy exists but cannot be read (bad hash, truncated, wrong
// shape, unparseable). That is evidence an owner existed and its identity is now
// damaged, so the instance must not bootstrap a fresh owner over it. The reason
// is a short code, never the file.
let identityDamage = null;
function recordIdentityDamage(reason) {
  identityDamage = { reason: String(reason || "UNKNOWN").slice(0, 60), at: new Date().toISOString() };
  return identityDamage;
}
function clearIdentityDamage() {
  identityDamage = null;
}
function identityDamageState() {
  return identityDamage;
}

// F-1c: how many rotated (revoked) bootstrap tokens are remembered. Twenty
// rotations is far more than a real deployment needs, and the list is only
// hashes (~90 bytes each), so the file stays small no matter what.
const MAX_REVOKED_TOKENS = 20;

function storageState(dataDir) {
  const dir = path.resolve(String(dataDir || ""));
  const ephemeralPath = isEphemeralPath(dir);
  let writable = false;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    writable = true;
  } catch (_) {
    writable = false;
  }
  const diskDurable = writable && !ephemeralPath;
  // The disk alone is no longer the only way to be durable. Owner identity can
  // live in an object store, and when that store has passed a real write/read
  // round trip the instance is allowed to open on an ephemeral disk — because a
  // restart can then rebuild users.json from that store.
  //
  // Deliberately strict: "configured" is not "durable". Only a verified round
  // trip counts, so a typo'd bucket or a revoked key degrades to fail-closed
  // instead of quietly handing a wiped instance to the next visitor.
  const identity = identityState();
  const identityDurable = identity.mode === "s3" && identity.verified === "verified";
  const durable = diskDurable || identityDurable;
  // The requirement is enforced where it matters: a production deployment, or a
  // Render instance (whose RENDER env var is set by the platform). Local runs and
  // the test suite are not blocked, because there is nothing to lose there.
  const required = process.env.NODE_ENV === "production" || process.env.RENDER === "true" ||
    /^(1|true|yes|on)$/i.test(String(process.env.OWNER_REQUIRE_PERSISTENT_STORAGE || ""));
  const reason = durable ? null : (
    ephemeralPath
      ? (identity.mode === "s3"
        ? "DATA_DIR अस्थिर है और durable identity store अभी verify नहीं हुआ: " +
          (identity.verified === "failed"
            ? "store का write/read test विफल रहा, इसलिए owner account deploy पर मिट सकता है।"
            : "store का write/read test अभी पूरा नहीं हुआ।")
        : "DATA_DIR स्थिर नहीं है (ephemeral): deploy/restart पर owner account मिट जाएगा। DATA_DIR को attached Render Disk पर सेट करें या OWNER_IDENTITY_STORE=s3 सेट करें।")
      : "DATA_DIR लिखने योग्य नहीं है।");
  return {
    dir,
    writable,
    ephemeralPath,
    diskDurable,
    identity: { mode: identity.mode, verified: identity.verified },
    durable,
    required,
    // Fail closed only when persistence matters and is missing.
    blocksAccess: required && !durable,
    reason,
  };
}

class AuthStore {
  constructor(options = {}) {
    this.dir = options.dir || path.join(process.cwd(), "data");
    this.usersFile = path.join(this.dir, "users.json");
    this.sessionsFile = path.join(this.dir, "sessions.json");
    this.users = [];
    this.sessions = {};
    this.dataDir = this.dir;
    // Optional durable-identity adapter (see createIdentityStore in
    // lib/identity-store.js). Without it the store behaves exactly as before.
    this.identityStore = options.identityStore || null;
    this.lastSync = null;
    // F1: hashes of spent bootstrap tokens (one is enough; more are tolerated so
    // a rotation history does not break a restore).
    this.spentBootstrap = null;
    this.spentBootstrapHistory = [];
    this.installation = null;
  }

  // F1 - the spent-token record.
  //
  // The bootstrap token used to be "gone" only because an owner existed. On a
  // host that deletes the disk, users.json goes away and the old token becomes
  // valid again: measured, a second owner was created with the *previous*
  // token after a wipe. The record below lives in the identity store, which is
  // the one thing that survives such a wipe, and it names the hash of the token
  // that was spent. A token whose hash matches it is refused even when there is
  // no local owner.
  //
  // Only a hash is kept: the token itself is never written anywhere but the
  // environment, so a leaked record cannot be replayed.
  // F-1c: the current spent token AND every previously revoked one. A rotated
  // token used to be forgotten here (the history was read but never written, so
  // only the last token was ever refused) — an old token from a leaker worked
  // again. The list is bounded so a hostile file cannot grow it without limit.
  spentTokenMatches(candidate) {
    // Only a string is a token. Anything else (an object from a parsed body, a
    // number, a buffer) is refused rather than coerced: String() on a hostile
    // object can throw, and a throw here would surface as a 500 instead of a
    // clean refusal. A non-string is never a legitimate bootstrap token.
    if (typeof candidate !== "string" || candidate.length === 0) return false;
    const current = this.spentBootstrap;
    if (current && current.hashedWith !== "sha256") return true; // unknown scheme: refuse
    const digest = crypto.createHash("sha256").update(candidate).digest("hex");
    if (current && safeEqual(digest, String(current.hash || ""))) return true;
    // F-1c: a revoked (rotated away) token is refused forever, even if the
    // current record is missing.
    return this.spentBootstrapHistory.some(item =>
      item && item.hashedWith === "sha256" && safeEqual(digest, String(item.hash || "")));
  }

  // Stable identity of this installation's owner. Used to detect "the store
  // belongs to a different deployment" and "local and remote disagree".
  installationId() {
    return this.installation || null;
  }

  // F-1c: rotating the token moves the current record into the revoked history,
  // so every token that was ever spent stays refused. Kept newest-first and
  // capped (a token from a leaker must not be able to bloat users.json).
  markTokenSpent(token, user) {
    const record = {
      hashedWith: "sha256",
      hash: crypto.createHash("sha256").update(String(token)).digest("hex"),
      at: new Date().toISOString(),
      ownerId: user ? user.id : null,
    };
    if (this.spentBootstrap && this.spentBootstrap.hash &&
        !safeEqual(String(this.spentBootstrap.hash), record.hash)) {
      this.spentBootstrapHistory = [this.spentBootstrap, ...this.spentBootstrapHistory]
        .filter(item => item && item.hashedWith === "sha256" && typeof item.hash === "string")
        .slice(0, MAX_REVOKED_TOKENS);
    }
    this.spentBootstrap = record;
    return this.spentBootstrap;
  }

  // An explicit, one-time secret is the only way to create the owner. Without
  // it there is no owner and no way to become one — never "the first visitor".
  bootstrapToken() {
    return String(process.env.OWNER_BOOTSTRAP_TOKEN || "");
  }

  bootstrapTokenUsable() {
    const token = this.bootstrapToken();
    // A short token is a guessable token; a guessable token is the takeover bug
    // in a different disguise, so it is treated as "not configured".
    return token.length >= 16;
  }

  storage() {
    return storageState(this.dataDir);
  }

  // True only when the owner can still legitimately be created: no owner yet,
  // a real token configured, and identity that will actually persist.
  canBootstrap() {
    // A damaged store means an owner probably existed; opening the bootstrap here
    // would let a token holder replace it.
    if (identityDamageState()) return false;
    return !this.hasOwner() && this.bootstrapTokenUsable() && !this.storage().blocksAccess;
  }

  // Fail-closed gate for every private route. Two conditions stop the instance
  // instead of serving it: no owner exists (nobody may be admitted until one
  // does), or the filesystem cannot keep an owner.
  accessBlock() {
    const storage = this.storage();
    if (storage.blocksAccess) {
      return { code: "PERSISTENT_STORAGE_REQUIRED", message: storage.reason };
    }
    // F2: a damaged durable copy is a hard stop. Reported before "no owner",
    // because the two need different operator action: repair the store, not
    // create an account.
    const damage = identityDamageState();
    if (damage) {
      return {
        code: "IDENTITY_STORE_DAMAGED",
        message: "सुरक्षित identity copy उपलब्ध है पर पढ़ी नहीं जा सकी (" + damage.reason +
          "). Access बंद है ताकि पुराना owner बदला न जाए। Store को ठीक करें या जान-बूझकर हटाएँ।",
      };
    }
    if (!this.hasOwner()) {
      return {
        code: "OWNER_NOT_CONFIGURED",
        message: this.bootstrapTokenUsable()
          ? "Owner अभी बना नहीं है। पहला owner सिर्फ OWNER_BOOTSTRAP_TOKEN से बनता है।"
          : "Owner अभी बना नहीं है और OWNER_BOOTSTRAP_TOKEN सेट नहीं है, इसलिए access बंद है।",
      };
    }
    return null;
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.usersFile, "utf8"));
      this.users = Array.isArray(parsed.users) ? parsed.users : [];
      // F1 and the install identity travel with users.json, because both must
      // survive exactly as long as the owner does.
      this.spentBootstrap = parsed.spentBootstrap && typeof parsed.spentBootstrap === "object"
        ? parsed.spentBootstrap : null;
      this.spentBootstrapHistory = Array.isArray(parsed.spentBootstrapHistory)
        ? parsed.spentBootstrapHistory.filter(item => item && item.hashedWith === "sha256" && item.hash)
        : [];
      this.installation = typeof parsed.installation === "string" && parsed.installation
        ? parsed.installation : null;
    } catch (_) { this.users = []; }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.sessionsFile, "utf8"));
      this.sessions = parsed.sessions && typeof parsed.sessions === "object" ? parsed.sessions : {};
    } catch (_) { this.sessions = {}; }
    const now = Date.now();
    let pruned = false;
    for (const [key, session] of Object.entries(this.sessions)) {
      // Older builds keyed sessions by the raw id. Those keys are not hashes, so
      // they can never match a lookup again; dropping them is the honest choice
      // (the user signs in once more) and removes a replayable credential from
      // the file the moment the new build starts.
      if (!session || Number(session.expiresAt) < now || !/^[a-f0-9]{64}$/.test(key)) {
        delete this.sessions[key];
        pruned = true;
      }
    }
    // Rewrite the file, so a legacy id is physically gone and not merely ignored
    // in memory. A credential that is still on disk is still a credential.
    if (pruned) this.saveSessions();
    return this;
  }

  // Both files hold credentials (password hashes, live session ids), so they are
  // created owner-only instead of the default 0644.
  writePrivate(file, data) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
    fs.chmodSync(file, 0o600);
  }

  // Review round 3: a record that is being replaced must never be forgotten.
  // Restoring a copy sets spentBootstrap to the store's record; the token this
  // instance had spent before (a rotation that never reached the store) would
  // otherwise disappear from the file and become valid again — measured.
  // Every superseded record is folded into the revoked list instead.
  absorbSpentRecord(previous) {
    const item = previous || this.spentBootstrap;
    if (!item || item.hashedWith !== "sha256" || typeof item.hash !== "string") return;
    const known = this.spentBootstrapHistory.some(entry => entry && entry.hash === item.hash) ||
      (this.spentBootstrap && this.spentBootstrap.hash === item.hash);
    if (known) return;
    this.spentBootstrapHistory = [item, ...this.spentBootstrapHistory]
      .filter(entry => entry && entry.hashedWith === "sha256" && typeof entry.hash === "string")
      .slice(0, MAX_REVOKED_TOKENS);
  }

  // Reads only the metadata this class persists, tolerating a missing or broken
  // file. Used by saveUsers() to merge revocation history instead of clobbering.
  readUsersFile() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.usersFile, "utf8"));
      return {
        spentBootstrap: parsed && parsed.spentBootstrap && typeof parsed.spentBootstrap === "object"
          ? parsed.spentBootstrap : null,
        spentBootstrapHistory: parsed && Array.isArray(parsed.spentBootstrapHistory)
          ? parsed.spentBootstrapHistory.filter(item =>
            item && item.hashedWith === "sha256" && typeof item.hash === "string")
          : [],
      };
    } catch (_) {
      return { spentBootstrap: null, spentBootstrapHistory: [] };
    }
  }

  saveUsers() {
    if (!this.installation) this.installation = crypto.randomBytes(12).toString("hex");
    // Whatever this file already holds. A restore loads the copy into a fresh
    // directory, so the in-memory history can be newer (or older) than the file.
    const persisted = this.readUsersFile();
    // A record on disk that is not the one we are about to write becomes revoked
    // history, so replacing it (a restore) cannot re-open that token.
    if (persisted.spentBootstrap && this.spentBootstrap &&
        persisted.spentBootstrap.hash !== this.spentBootstrap.hash) {
      this.absorbSpentRecord(persisted.spentBootstrap);
    }
    // Union of both, de-duplicated by hash: a revoked token must never be
    // forgotten because the other copy did not know about it yet. Capped.
    const mergedHistory = [];
    const seen = new Set();
    for (const item of [...this.spentBootstrapHistory, ...(persisted.spentBootstrapHistory || [])]) {
      if (!item || item.hashedWith !== "sha256" || typeof item.hash !== "string") continue;
      if (seen.has(item.hash)) continue;
      seen.add(item.hash);
      mergedHistory.push(item);
      if (mergedHistory.length >= MAX_REVOKED_TOKENS) break;
    }
    this.spentBootstrapHistory = mergedHistory;
    this.writePrivate(this.usersFile, JSON.stringify({
      version: 1,
      users: this.users,
      installation: this.installation,
      // F-1c follow-up: written from disk OR from memory, whichever has the
      // revoked history. A load into a fresh directory (the restore path) must
      // not drop records that were never persisted yet.
      ...(this.spentBootstrap ? { spentBootstrap: this.spentBootstrap } : {}),
      ...(mergedHistory.length ? { spentBootstrapHistory: mergedHistory } : {}),
    }, null, 2));
    // Mirror the identity to the durable store when one is configured. The local
    // file stays the source of truth for this process: a failed remote write must
    // not fail an owner creation that already succeeded on disk. It is recorded
    // instead, so the next boot can tell "remote copy is stale" from "current".
    if (this.identityStore) {
      this.lastSync = this.lastSync || {};
      this.lastSync.pending = true;
      // F-1a: the mirror must carry the same metadata the boot-time sync does.
      // Without it the durable copy lost the spent-token record, so a leaked
      // token became valid again after a wipe — measured end to end.
      this.identityStore.writeUsers(this.users, {
        spentBootstrap: this.spentBootstrap,
        spentBootstrapHistory: this.spentBootstrapHistory,
        installation: this.installation,
      })
        .then(result => { this.lastSync = { pending: false, at: new Date().toISOString(), sha256: result.sha256 }; })
        .catch(error => {
          this.lastSync = {
            pending: false,
            at: new Date().toISOString(),
            error: String(error.message || error).slice(0, 120),
          };
        });
    }
  }

  // Replace the in-memory users with a verified remote copy. Only called from the
  // adapter below, after the copy has been hash-checked and every record vetted,
  // so it never invents an account.
  replaceUsers(users) {
    this.users = users.slice();
    this.saveUsers();
    return this;
  }

  saveSessions() {
    this.writePrivate(this.sessionsFile, JSON.stringify({ version: 2, sessions: this.sessions }, null, 2));
  }

  userCount() {
    return this.users.length;
  }

  // Is there an owner yet? Until there is, the instance cannot be private.
  hasOwner() {
    return this.users.some(user => user.role === "owner");
  }

  ownerId() {
    const owner = this.users.find(user => user.role === "owner");
    return owner ? owner.id : null;
  }

  // Never reveals how many accounts exist or who they are: only whether a door
  // exists, and which one.
  signupState() {
    const openSignup = /^(1|true|yes|on)$/i.test(String(process.env.ALLOW_PUBLIC_SIGNUP || ""));
    return {
      bootstrap: this.canBootstrap(),
      openSignup,
      // "registration open" is only true for a door that a newcomer could use;
      // the owner door needs a secret nobody is given here.
      registrationOpen: this.canBootstrap() || openSignup,
    };
  }

  findByUsername(username) {
    const needle = String(username || "").toLowerCase();
    return this.users.find(user => user.username.toLowerCase() === needle) || null;
  }

  getUser(id) {
    const user = this.users.find(item => item.id === id);
    return user ? { id: user.id, username: user.username, role: user.role, createdAt: user.createdAt } : null;
  }

  // Open for the very first user (the owner). Afterwards a registration key is
  // required, so a public URL cannot become an open signup endpoint.
  register({ username, password, registrationKey, bootstrapToken }) {
    const name = String(username || "").trim();
    // Owner-only private access, with an explicit owner bootstrap.
    //
    // The owner exists only if someone presents OWNER_BOOTSTRAP_TOKEN. Being the
    // first visitor, being the first row in an empty users.json after a redeploy,
    // or knowing the registration key must never be enough: on an ephemeral disk
    // "first account wins" means "the next stranger owns everything".
    //
    //   owner bootstrap  -> requires the one-time token, refused afterwards,
    //                       and refused when identity would not survive a restart.
    //   later accounts   -> only when an operator opened signup, and always
    //                       members, never owners.
    const hasOwnerYet = this.hasOwner();
    const token = this.bootstrapToken();
    // F1: a token that was already spent is refused even when no local owner
    // exists. Without this, deleting the disk made the previous token valid
    // again — measured, it created a second owner.
    //
    // The refusal is the same 403 as "no token"/"wrong token" on purpose: a
    // distinct answer would tell an attacker that this deployment had a token
    // and that it is the one they hold.
    if (identityDamageState()) {
      throw Object.assign(new Error(
        "सुरक्षित identity copy पढ़ी नहीं जा सकी, इसलिए owner bootstrap बंद है।"
      ), { statusCode: 503, code: "IDENTITY_STORE_DAMAGED" });
    }
    const spent = this.spentTokenMatches(bootstrapToken);
    const bootstrap = !hasOwnerYet && Boolean(token) && !spent && safeEqual(bootstrapToken, token);
    if (!hasOwnerYet && !bootstrap) {
      // Either no token is configured, or the wrong one was given. The message
      // does not say which, so it cannot be used to probe the instance.
      throw Object.assign(new Error(
        "Owner bootstrap के लिए सही OWNER_BOOTSTRAP_TOKEN जरूरी है। इसके बिना कोई account नहीं बन सकता।"
      ), { statusCode: 403, code: "OWNER_BOOTSTRAP_REQUIRED" });
    }
    if (hasOwnerYet === false && token && !this.bootstrapTokenUsable()) {
      throw Object.assign(new Error(
        "OWNER_BOOTSTRAP_TOKEN कम से कम 16 अक्षर का होना चाहिए।"
      ), { statusCode: 503, code: "WEAK_BOOTSTRAP_TOKEN" });
    }
    if (bootstrap) {
      if (!this.bootstrapTokenUsable()) {
        throw Object.assign(new Error(
          "OWNER_BOOTSTRAP_TOKEN कम से कम 16 अक्षर का होना चाहिए।"
        ), { statusCode: 503, code: "WEAK_BOOTSTRAP_TOKEN" });
      }
      const storage = this.storage();
      if (storage.blocksAccess) {
        throw Object.assign(new Error(storage.reason), {
          statusCode: 503, code: "PERSISTENT_STORAGE_REQUIRED",
        });
      }
    }
    const openSignup = /^(1|true|yes|on)$/i.test(String(process.env.ALLOW_PUBLIC_SIGNUP || ""));
    const required = String(process.env.APP_REGISTRATION_KEY || "");
    // A door has been opened at this point (bootstrap token or operator-opened
    // signup), so the ordinary validation may now run and answer honestly. It
    // deliberately runs after the door check: otherwise a wrong token would get a
    // different answer from a right one and the token could be guessed.
    if (!USERNAME_RE.test(name)) {
      throw Object.assign(new Error("Username 3-32 अक्षर (a-z, 0-9, _) का हो।"), { statusCode: 400 });
    }
    if (String(password || "").length < 8) {
      throw Object.assign(new Error("Password कम से कम 8 अक्षर का हो।"), { statusCode: 400 });
    }
    if (this.findByUsername(name)) {
      throw Object.assign(new Error("यह username पहले से है।"), { statusCode: 409 });
    }
    if (!bootstrap && !openSignup) {
      throw Object.assign(new Error(
        "Public signup बंद है (Owner-only access)। नया account सिर्फ मालिक खोल सकता है।"
      ), { statusCode: 403, code: "SIGNUP_CLOSED" });
    }
    if (!bootstrap && openSignup && required && !safeEqual(registrationKey, required)) {
      throw Object.assign(new Error("Registration key जरूरी है।"), { statusCode: 403 });
    }
    // A new bootstrap token is issued for the request that just used one: the
    // caller stores it in the environment, so the same value cannot be replayed
    // against a wiped instance by whoever happens to read this response.
    const nextBootstrapToken = bootstrap ? crypto.randomBytes(32).toString("base64url") : null;
    const user = {
      id: "u" + crypto.randomBytes(8).toString("hex"),
      // The owner is created only by the bootstrap token; everyone else is a
      // member, even when signup was opened.
      role: bootstrap ? "owner" : "member",
      username: name,
      passwordHash: hashPassword(password),
      createdAt: new Date().toISOString(),
      ...(bootstrap ? { bootstrappedAt: new Date().toISOString() } : {}),
    };
    this.users.push(user);
    // F1: record which token was spent, before the owner is visible anywhere.
    if (bootstrap) this.markTokenSpent(bootstrapToken, user);
    this.saveUsers();
    const created = this.getUser(user.id);
    // nextBootstrapToken is returned only to the caller that just proved it holds
    // the current token, so it can rotate the environment variable.
    return nextBootstrapToken ? { ...created, nextBootstrapToken } : created;
  }

  login(username, password) {
    const user = this.findByUsername(username);
    // Verify against a dummy hash when the username is unknown so response time
    // does not reveal whether an account exists.
    const hash = user ? user.passwordHash : DUMMY_HASH;
    const ok = verifyPassword(password, hash);
    if (!user || !ok) {
      throw Object.assign(new Error("Username या password गलत है।"), { statusCode: 401 });
    }
    return this.createSession(user.id);
  }

  // The session id is a bearer credential: whoever holds it is the user. Only a
  // SHA-256 of it is stored, so the file on disk cannot be replayed as a cookie —
  // measured before this change: copying the stored id into a Cookie header
  // returned 200 as the owner.
  createSession(userId) {
    const id = crypto.randomBytes(32).toString("base64url");
    const session = {
      userId,
      csrfToken: crypto.randomBytes(24).toString("base64url"),
      createdAt: Date.now(),
      expiresAt: Date.now() + SESSION_TTL_MS,
    };
    this.sessions[sessionKey(id)] = session;
    this.saveSessions();
    // The raw id goes to the cookie; it is never written to disk.
    return { ...session, id };
  }

  getSession(id) {
    if (!id) return null;
    const key = sessionKey(id);
    const session = this.sessions[key];
    if (!session) return null;
    if (Number(session.expiresAt) < Date.now()) {
      delete this.sessions[key];
      this.saveSessions();
      return null;
    }
    return session;
  }

  destroySession(id) {
    const key = sessionKey(id);
    if (!this.sessions[key]) return false;
    delete this.sessions[key];
    this.saveSessions();
    return true;
  }
}

function sessionMiddleware(store) {
  return (req, res, next) => {
    const id = readCookie(req, SESSION_COOKIE);
    if (id) {
      const session = store.getSession(id);
      if (session) {
        req.session = session;
        req.user = store.getUser(session.userId);
      }
    }
    next();
  };
}

function requireAuth(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: "Login जरूरी है।", code: "AUTH_REQUIRED" });
  }
  next();
}

// Owner-only access: the account must exist, be the owner, and the instance must
// still have an owner. This is the gate on every private route.
function requireOwner(req, res, next) {
  if (!req.user) return requireAuth(req, res, next);
  if (req.user.role !== "owner") {
    return res.status(403).json({
      error: "यह instance owner-only है। सिर्फ मालिक का account access कर सकता है।",
      code: "OWNER_ONLY",
    });
  }
  next();
}

// CSRF: unsafe methods need the session token, or a same-origin signal. A
// cross-site form post cannot read the token and cannot set a custom header.
function csrfMiddleware() {
  return (req, res, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
    if (!req.session) return next(); // unauthenticated: requireAuth answers 401
    // A cross-site Origin is rejected even when a token is present: no legitimate
    // request carries both, and it keeps a leaked token from being replayable
    // from another site.
    const origin = req.get("origin");
    if (origin) {
      let sameOrigin = false;
      try { sameOrigin = new URL(origin).host === req.get("host"); } catch (_) { sameOrigin = false; }
      if (!sameOrigin) return res.status(403).json({ error: "CSRF validation विफल (origin)।", code: "CSRF" });
      return next();
    }
    const supplied = req.get("x-csrf-token");
    if (supplied && safeEqual(supplied, req.session.csrfToken)) return next();
    if (req.get("sec-fetch-site") === "same-origin") return next();
    return res.status(403).json({ error: "CSRF validation विफल।", code: "CSRF" });
  };
}

module.exports = {
  AuthStore,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  readCookie,
  cookieHeader,
  clearCookieHeader,
  hashPassword,
  verifyPassword,
  sessionMiddleware,
  requireAuth,
  requireOwner,
  OWNER_ROLE: "owner",
  csrfMiddleware,
  safeEqual,
  sessionKey,
  storageState,
  isEphemeralPath,
  identityMode,
  identityState,
  recordIdentityVerification,
  identityVerification,
  recordIdentityDamage,
  clearIdentityDamage,
  identityDamageState,
};
