"use strict";

// Storage abstraction.
//
// Why this exists: the app writes projects to a directory. On a host with an
// ephemeral filesystem (Render's free plan) every deploy deletes that directory,
// so users lose their videos. Rather than hard-wire one provider, everything
// goes through a tiny driver interface, and a second driver can be dropped in
// without touching the pipeline.
//
// Drivers:
//   local  - the directory it already uses (default, zero configuration)
//   s3     - any S3-compatible endpoint (Cloudflare R2, Backblaze B2, MinIO,
//            AWS S3). Configured with env vars; disabled unless all are set.
//
// The s3 driver is deliberately dependency-free: SigV4 is a few hashes of
// strings, and adding the AWS SDK (tens of MB) to a 512 MB instance for one PUT
// and one GET is a bad trade. It is tested against a fake fetch, so the signing
// and object layout are verified without any network call or account.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,300}$/;

function assertSafeKey(key) {
  const value = String(key || "");
  if (!SAFE_KEY.test(value) || value.includes("..")) {
    throw Object.assign(new Error("अमान्य storage key।"), { statusCode: 400 });
  }
  return value;
}

function localDriver(root) {
  const base = path.resolve(root);
  const resolve = key => {
    const full = path.resolve(base, assertSafeKey(key));
    // A key can never escape the root, even after normalisation.
    if (full !== base && !full.startsWith(base + path.sep)) {
      throw Object.assign(new Error("storage key root के बाहर है।"), { statusCode: 400 });
    }
    return full;
  };
  return {
    name: "local",
    async put(key, body) {
      const full = resolve(key);
      await fs.promises.mkdir(path.dirname(full), { recursive: true });
      await fs.promises.writeFile(full, body);
      return { key, bytes: Buffer.byteLength(body) };
    },
    async get(key) {
      return fs.promises.readFile(resolve(key));
    },
    async has(key) {
      return fs.existsSync(resolve(key));
    },
    async remove(key) {
      await fs.promises.rm(resolve(key), { force: true });
    },
    locate(key) {
      return resolve(key);
    },
  };
}

// ---- S3-compatible driver (SigV4, path-style, no SDK) ----------------------

function hmac(key, data) {
  return crypto.createHmac("sha256", key).update(data).digest();
}

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

// Returns an Authorization header for one request. Exported so the test can
// assert the exact canonical request instead of trusting it.
function signV4({ method, url, headers, payloadHash, accessKey, secretKey, region, datetime }) {
  const parsed = new URL(url);
  const stamp = datetime || new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = stamp.slice(0, 8);
  // Look the value up once per header; the previous version searched the key
  // list for every header and lost the value when the caller passed an empty or
  // mixed-case object.
  const byLower = {};
  for (const [name, value] of Object.entries(headers || {})) byLower[name.toLowerCase()] = String(value).trim();
  const signedHeaders = Object.keys(byLower).sort();
  const canonicalHeaders = signedHeaders.map(name => name + ":" + byLower[name] + "\n").join("");
  const canonicalRequest = [
    method,
    parsed.pathname,
    parsed.searchParams.toString(),
    canonicalHeaders,
    signedHeaders.join(";"),
    payloadHash,
  ].join("\n");
  const scope = day + "/" + region + "/s3/aws4_request";
  const stringToSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac("AWS4" + secretKey, day), region), "s3"), "aws4_request");
  const signature = crypto.createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  return "AWS4-HMAC-SHA256 Credential=" + accessKey + "/" + scope +
    ", SignedHeaders=" + signedHeaders.join(";") + ", Signature=" + signature;
}

function s3Driver(config) {
  const endpoint = String(config.endpoint || "").replace(/\/+$/, "");
  const bucket = String(config.bucket || "");
  const region = String(config.region || "auto");
  const prefix = String(config.prefix || "baba").replace(/^\/+|\/+$/g, "");
  const fetchImpl = config.fetch || fetch;
  const objectUrl = key => endpoint + "/" + bucket + "/" + (prefix ? prefix + "/" : "") + assertSafeKey(key);

  const request = async (method, key, body) => {
    const url = objectUrl(key);
    const payload = body == null ? Buffer.alloc(0) : Buffer.from(body);
    const headers = {
      Host: new URL(url).host,
      "x-amz-content-sha256": sha256Hex(payload),
      "x-amz-date": new Date().toISOString().replace(/[:-]|\.\d{3}/g, ""),
    };
    if (body != null) headers["Content-Length"] = String(payload.length);
    headers.Authorization = signV4({
      method, url, headers, payloadHash: headers["x-amz-content-sha256"],
      accessKey: config.accessKey, secretKey: config.secretKey, region,
      datetime: headers["x-amz-date"],
    });
    const response = await fetchImpl(url, {
      method, headers,
      body: method === "PUT" ? payload : undefined,
      signal: AbortSignal.timeout(storageTimeoutMs(config.timeoutMs)),
    });
    return response;
  };

  return {
    name: "s3",
    async put(key, body) {
      const response = await request("PUT", key, body);
      if (!response.ok) {
        throw Object.assign(new Error("Storage PUT विफल (HTTP " + response.status + ")"), { statusCode: 502 });
      }
      return { key, bytes: Buffer.byteLength(body) };
    },
    async get(key) {
      const response = await request("GET", key);
      if (response.status === 404) {
        throw Object.assign(new Error("Storage में object नहीं मिला।"), { statusCode: 404 });
      }
      if (!response.ok) {
        throw Object.assign(new Error("Storage GET विफल (HTTP " + response.status + ")"), { statusCode: 502 });
      }
      return Buffer.from(await response.arrayBuffer());
    },
    async has(key) {
      try {
        const response = await request("HEAD", key);
        return response.ok;
      } catch (_) {
        return false;
      }
    },
    async remove(key) {
      await request("DELETE", key);
    },
    locate() {
      // Remote objects have no local path; callers must use get().
      return null;
    },
  };
}

// Builds the driver from environment. Unconfigured s3 falls back to local
// instead of pretending to have a backup.
// The remote (durable) driver only, or null. Deliberately separate from
// storageFromEnv: that one falls back to a local directory, and a local fallback
// must never be mistaken for durability by the identity gate.
// Per-request timeout for the object store, bounded.
//
// Unbounded env values were a real footgun: "abc" silently became 30s, and a
// huge number ("600000") disabled the timeout in practice. The boot check has
// its own whole-check budget (IDENTITY_CHECK_TIMEOUT_MS), but a single request
// must not be able to outlive it either, so both ends are capped.
const STORAGE_TIMEOUT_DEFAULT_MS = 30000;
const STORAGE_TIMEOUT_MAX_MS = 60000;
function storageTimeoutMs(value) {
  const configured = Number(value);
  if (!Number.isFinite(configured) || configured <= 0) return STORAGE_TIMEOUT_DEFAULT_MS;
  return Math.min(Math.max(Math.floor(configured), 1000), STORAGE_TIMEOUT_MAX_MS);
}

function remoteStorageFromEnv(env = process.env, options = {}) {
  const s3Ready = Boolean(env.STORAGE_S3_ENDPOINT && env.STORAGE_S3_BUCKET &&
    env.STORAGE_S3_ACCESS_KEY && env.STORAGE_S3_SECRET_KEY);
  if (!s3Ready) return null;
  return s3Driver({
    endpoint: env.STORAGE_S3_ENDPOINT,
    bucket: env.STORAGE_S3_BUCKET,
    accessKey: env.STORAGE_S3_ACCESS_KEY,
    secretKey: env.STORAGE_S3_SECRET_KEY,
    region: env.STORAGE_S3_REGION,
    prefix: env.STORAGE_S3_PREFIX,
    timeoutMs: storageTimeoutMs(env.STORAGE_TIMEOUT_MS),
    fetch: options.fetch,
  });
}

function storageFromEnv(env = process.env, options = {}) {
  const localRoot = options.localRoot || env.STORAGE_LOCAL_DIR || path.join(env.DATA_DIR || process.cwd(), "backup");
  const s3Ready = Boolean(env.STORAGE_S3_ENDPOINT && env.STORAGE_S3_BUCKET &&
    env.STORAGE_S3_ACCESS_KEY && env.STORAGE_S3_SECRET_KEY);
  if (s3Ready) {
    return s3Driver({
      endpoint: env.STORAGE_S3_ENDPOINT,
      bucket: env.STORAGE_S3_BUCKET,
      accessKey: env.STORAGE_S3_ACCESS_KEY,
      secretKey: env.STORAGE_S3_SECRET_KEY,
      region: env.STORAGE_S3_REGION,
      prefix: env.STORAGE_S3_PREFIX,
      timeoutMs: storageTimeoutMs(env.STORAGE_TIMEOUT_MS),
      fetch: options.fetch,
    });
  }
  return localDriver(localRoot);
}

// What gets backed up, per project. The MP4 is the only thing that cannot be
// regenerated for free, so it goes first; the JSON lets a lost project be
// recognised even if the video is gone.
function backupPlan(project, projectDir, options = {}) {
  // The store keeps the project JSON as a sibling of the project directory
  // (projects/<id>.json), so a restore has to put it back there, not inside the
  // directory where nothing would read it.
  const recordFile = options.recordFile || path.join(path.dirname(path.resolve(projectDir)), project.id + ".json");
  const items = [];
  if (fs.existsSync(recordFile)) {
    items.push({ key: project.id + "/record.json", type: "file", file: recordFile });
  } else {
    items.push({ key: project.id + "/project.json", type: "json" });
  }
  // Look the video up by name before trusting the stored path: after a resumed
  // render, or a record copied from another host, render.videoPath can point at
  // a file that no longer exists while the real clip sits in the project
  // directory. Missing the MP4 silently is the worst failure mode here.
  const videoPath = [path.join(projectDir, "final.mp4"), path.join(projectDir, "render", "final.mp4")]
    .find(file => fs.existsSync(file) && fs.statSync(file).size > 0)
    || (project.render && project.render.videoPath);
  if (videoPath && fs.existsSync(videoPath) && fs.statSync(videoPath).size > 0) {
    items.push({ key: project.id + "/final.mp4", type: "file", file: videoPath });
  }
  const thumbnail = path.join(projectDir, "thumbnail.png");
  if (fs.existsSync(thumbnail)) items.push({ key: project.id + "/thumbnail.png", type: "file", file: thumbnail });
  const captions = path.join(projectDir, "captions.srt");
  if (fs.existsSync(captions)) items.push({ key: project.id + "/captions.srt", type: "file", file: captions });
  return items;
}

// The manifest is what makes a restore possible without a `list` API: one
// object per project that names every key, its size and its hash. A restore can
// therefore verify what it wrote instead of trusting the transport.
function manifestKey(projectId) {
  return assertSafeKey(String(projectId) + "/manifest.json");
}

async function backupProject(storage, project, projectDir, options = {}) {
  const written = [];
  for (const item of backupPlan(project, projectDir, options)) {
    const body = item.type === "json" ? Buffer.from(JSON.stringify(project, null, 2), "utf8") : await fs.promises.readFile(item.file);
    const result = await storage.put(item.key, body);
    written.push({ key: item.key, bytes: result.bytes, sha256: sha256Hex(body), type: item.type });
  }
  const manifest = {
    projectId: project.id,
    // The owner travels with the backup: a restore cannot consult the project
    // record, because that record may be exactly what was lost.
    ownerId: project.ownerId || null,
    title: (project.story && project.story.title) || project.topic || null,
    savedAt: new Date().toISOString(),
    driver: storage.name,
    files: written,
    bytes: written.reduce((sum, f) => sum + f.bytes, 0),
  };
  const payload = Buffer.from(JSON.stringify(manifest, null, 2), "utf8");
  await storage.put(manifestKey(project.id), payload);
  return {
    driver: storage.name,
    files: written,
    bytes: manifest.bytes,
    manifest: { key: manifestKey(project.id), sha256: sha256Hex(payload) },
  };
}

/* ---- Durable owner identity -------------------------------------------------
 *
 * Why: an owner's account lives in users.json. On a host whose filesystem is
 * replaced on every deploy, that file is the one thing that must not be lost —
 * otherwise the instance comes back ownerless, and "first visitor becomes the
 * owner" is exactly the takeover this project already fixed once.
 *
 * So the identity file is mirrored into the same remote store the videos use,
 * with a hash and a length that the reader verifies before trusting a byte.
 * Nothing here ever logs the file: it contains password hashes.
 */

const IDENTITY_KIND = "owner-identity";

// The identity object that goes into remote storage. `users` holds scrypt
// hashes, never plaintext, and sessions are deliberately excluded: a session is
// a bearer credential, and copying live ones into a bucket would widen the blast
// radius of a bucket leak for no benefit.
function identitySnapshot(users, meta = {}) {
  return {
    kind: IDENTITY_KIND,
    version: 2,
    ownerCount: (users || []).filter(user => user && user.role === "owner").length,
    userCount: (users || []).length,
    // F1: which bootstrap token was spent. Travels with the identity because it
    // must survive exactly as long as the owner does; a wipe that loses the
    // owner also loses this, and that is precisely the case it protects.
    spentBootstrap: meta.spentBootstrap || null,
    spentBootstrapHistory: Array.isArray(meta.spentBootstrapHistory) ? meta.spentBootstrapHistory : [],
    // Which installation this identity belongs to. Lets a restore detect a
    // store that belongs to a different deployment instead of adopting it.
    installation: meta.installation || null,
    // Sorted by id so the same users always produce the same bytes; that is what
    // makes "is the remote copy current?" a hash comparison instead of a guess.
    users: (users || []).slice().sort((a, b) => String(a.id).localeCompare(String(b.id))),
    savedAt: new Date().toISOString(),
    ...(meta && meta.reason ? { reason: meta.reason } : {}),
  };
}

function identityKey(prefix = "identity") {
  return assertSafeKey(prefix + "/users.json");
}

function identityHashKey(prefix = "identity") {
  return assertSafeKey(prefix + "/users.json.sha256");
}

async function putIdentity(storage, users, options = {}) {
  const prefix = options.prefix || "identity";
  const meta = {
    spentBootstrap: options.spentBootstrap || null,
    spentBootstrapHistory: options.spentBootstrapHistory || [],
    installation: options.installation || null,
    reason: options.reason,
  };
  const body = Buffer.from(JSON.stringify(identitySnapshot(users, meta), null, 2), "utf8");
  const hash = sha256Hex(body);
  await storage.put(identityKey(prefix), body);
  // The hash object is written second: a crash between the two leaves a hash
  // that does not describe the payload, which verification rejects. A truncated
  // or half-written identity is therefore refused, not trusted.
  await storage.put(identityHashKey(prefix), Buffer.from(hash + "\n", "utf8"));
  return { driver: storage.name, bytes: body.length, sha256: hash, users: users.length };
}

// Reads the identity copy back and verifies it. Returns { ok:false, reason } for
// every failure mode instead of throwing, because the caller has to decide
// between "no copy yet" (first run) and "copy is broken" (fail closed) — and
// those two must never be confused.
async function readIdentity(storage, options = {}) {
  const prefix = options.prefix || "identity";
  const key = identityKey(prefix);
  if (!(await storage.has(key))) return { ok: false, reason: "MISSING" };
  let body;
  try {
    body = await storage.get(key);
  } catch (error) {
    return { ok: false, reason: "UNREADABLE", detail: String(error.message || error).slice(0, 160) };
  }
  let storedHash = null;
  try {
    storedHash = (await storage.get(identityHashKey(prefix))).toString("utf8").trim();
  } catch (_) {
    // A missing hash is a broken identity, not a valid one.
    return { ok: false, reason: "NO_HASH" };
  }
  const actual = sha256Hex(body);
  if (!storedHash || storedHash !== actual) {
    return { ok: false, reason: "HASH_MISMATCH" };
  }
  let parsed;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch (_) {
    return { ok: false, reason: "BAD_JSON" };
  }
  if (!parsed || parsed.kind !== IDENTITY_KIND || !Array.isArray(parsed.users)) {
    return { ok: false, reason: "BAD_SHAPE" };
  }
  // A user record without a hash is unusable and must never be loaded as an
  // account: that would create an owner nobody can authenticate as, or worse, an
  // account that passes a blank-password check on some other code path.
  const usable = [];
  for (const user of parsed.users) {
    if (!user || typeof user.id !== "string" || typeof user.username !== "string") continue;
    if (!["owner", "member"].includes(user.role)) continue;
    if (typeof user.passwordHash !== "string" || !user.passwordHash) continue;
    usable.push(user);
  }
  if (!usable.length) return { ok: false, reason: "NO_USABLE_USERS" };
  // A record that claims to name a spent token but is malformed is treated as a
  // broken copy: a corrupt "spent" list would silently re-open the old token.
  let spentBootstrap = null;
  if (parsed.spentBootstrap != null) {
    const spent = parsed.spentBootstrap;
    if (typeof spent !== "object" || spent.hashedWith !== "sha256" ||
        typeof spent.hash !== "string" || !/^[a-f0-9]{64}$/.test(spent.hash)) {
      return { ok: false, reason: "BAD_SPENT_TOKEN" };
    }
    spentBootstrap = spent;
  }
  const history = Array.isArray(parsed.spentBootstrapHistory)
    ? parsed.spentBootstrapHistory.filter(item => item && item.hashedWith === "sha256" &&
        typeof item.hash === "string" && /^[a-f0-9]{64}$/.test(item.hash))
    : [];
  return {
    ok: true,
    users: usable,
    sha256: actual,
    savedAt: parsed.savedAt || null,
    dropped: parsed.users.length - usable.length,
    spentBootstrap,
    spentBootstrapHistory: history,
    installation: typeof parsed.installation === "string" ? parsed.installation : null,
  };
}

// A real, end-to-end write/read/delete round trip against the remote store.
// `has()` alone is not evidence: a bucket can accept the HEAD and still fail the
// PUT (wrong token scope), and a write that never lands is the failure mode that
// silently loses the owner on the next deploy.
async function verifyStorage(storage, options = {}) {
  const prefix = options.prefix || "identity";
  const nonce = crypto.randomBytes(12).toString("hex");
  const key = assertSafeKey(prefix + "/.probe-" + nonce);
  const body = Buffer.from("baba-probe:" + nonce, "utf8");
  try {
    await storage.put(key, body);
    if (!(await storage.has(key))) return { ok: false, reason: "PROBE_NOT_VISIBLE" };
    const back = await storage.get(key);
    if (back.toString("utf8") !== body.toString("utf8")) return { ok: false, reason: "PROBE_CORRUPT" };
    return { ok: true, driver: storage.name, bytes: body.length };
  } catch (error) {
    return { ok: false, reason: "PROBE_FAILED", detail: String(error.message || error).slice(0, 160) };
  } finally {
    try { await storage.remove(key); } catch (_) { /* the probe must not leak objects */ }
  }
}

// Files a restore may place back. Everything else in a manifest is ignored, so
// a tampered backup cannot scatter files across the disk.
// `record.json` is the sibling JSON the project store actually reads; the older
// `project.json` slot is still accepted so existing backups stay restorable.
const RESTORE_SLOTS = {
  "final.mp4": "file",
  "thumbnail.png": "file",
  "captions.srt": "file",
  "project.json": "record",
  "record.json": "record",
};

async function readManifest(storage, projectId) {
  const key = manifestKey(projectId);
  if (!(await storage.has(key))) {
    throw Object.assign(new Error("इस प्रोजेक्ट का backup manifest नहीं मिला।"), { statusCode: 404 });
  }
  const raw = await storage.get(key);
  let manifest;
  try {
    manifest = JSON.parse(raw.toString("utf8"));
  } catch (_) {
    throw Object.assign(new Error("Backup manifest पढ़ा नहीं जा सका (खराब JSON)।"), { statusCode: 422 });
  }
  if (!manifest || !Array.isArray(manifest.files)) {
    throw Object.assign(new Error("Backup manifest में files की सूची नहीं है।"), { statusCode: 422 });
  }
  return manifest;
}

// Restores one project into <dataDir>/projects/<id>. Every byte is verified
// against the manifest hash, and only known filenames are written.
async function restoreProject(storage, projectId, options = {}) {
  const id = assertSafeKey(String(projectId));
  const dataDir = options.dataDir;
  if (!dataDir) throw Object.assign(new Error("restore के लिए dataDir चाहिए।"), { statusCode: 500 });
  const manifest = await readManifest(storage, id);
  const target = path.resolve(dataDir, "projects", id);
  const restored = [];
  const skipped = [];

  for (const entry of manifest.files) {
    // Real projects keep the MP4 at <id>/render/final.mp4, so the slot is the
    // file name, not the whole tail of the key — matching the full tail
    // silently skipped every video.
    const tail = String(entry.key || "").slice(id.length + 1);
    const slot = tail.split("/").filter(Boolean).pop();
    const kind = RESTORE_SLOTS[slot];
    if (!kind) {
      skipped.push({ key: entry.key, reason: "unknown slot" });
      continue;
    }
    const destination = kind === "record"
      ? path.join(path.resolve(dataDir, "projects"), id + ".json")
      : path.join(target, slot);
    const body = await storage.get(entry.key);
    if (entry.sha256 && sha256Hex(body) !== entry.sha256) {
      throw Object.assign(
        new Error("Backup फ़ाइल का hash मेल नहीं खाता: " + entry.key),
        { statusCode: 422 }
      );
    }
    // Defence in depth: the slot name is from a fixed table, but a resolved
    // path is still checked before a single byte is written.
    const allowedRoot = kind === "record" ? path.resolve(dataDir, "projects") : target;
    if (!destination.startsWith(allowedRoot + path.sep)) {
      throw Object.assign(new Error("restore path target के बाहर है।"), { statusCode: 400 });
    }
    await fs.promises.mkdir(path.dirname(destination), { recursive: true });
    await fs.promises.writeFile(destination, body);
    restored.push({ key: entry.key, file: destination, bytes: body.length });
  }

  // The project record is rewritten in place so a restored video points at its
  // new path. It always lives beside the project directory, which is the only
  // place the store reads from.
  let project = null;
  const projectFile = path.join(path.resolve(dataDir, "projects"), id + ".json");
  if (fs.existsSync(projectFile)) {
    try {
      project = JSON.parse(fs.readFileSync(projectFile, "utf8"));
    } catch (_) {
      project = null; // a corrupt manifest copy must not abort the file restore
    }
  }
  if (project) {
    // The restored video is found by the key that was backed up, not by the
    // path stored in the record: after a move that path no longer exists.
    // The record is also corrected so it points at the video that was really
    // backed up, which is what the download route checks.
    const rendered = manifest.files.find(entry => /\/final\.mp4$/.test(String(entry.key || "")));
    const moved = rendered ? path.join(target, "final.mp4") : null;
    if (moved && fs.existsSync(moved)) {
      project.render = Object.assign({}, project.render, {
        videoPath: moved,
        size: fs.statSync(moved).size,
      });
    } else if (project.render) {
      project.render = Object.assign({}, project.render, { videoPath: null, size: 0 });
    }
    // Without this the store would still hold the pre-restore paths.
    fs.writeFileSync(projectFile, JSON.stringify(project, null, 2));
  }
  return {
    projectId: id,
    driver: storage.name,
    savedAt: manifest.savedAt || null,
    restored,
    skipped,
    project,
    dir: target,
  };
}

module.exports = {
  localDriver,
  s3Driver,
  storageTimeoutMs,
  STORAGE_TIMEOUT_DEFAULT_MS,
  STORAGE_TIMEOUT_MAX_MS,
  storageFromEnv,
  remoteStorageFromEnv,
  signV4,
  sha256Hex,
  assertSafeKey,
  backupPlan,
  backupProject,
  restoreProject,
  readManifest,
  manifestKey,
  RESTORE_SLOTS,
  // Durable owner identity
  identitySnapshot,
  identityKey,
  identityHashKey,
  putIdentity,
  readIdentity,
  verifyStorage,
  IDENTITY_KIND,
};
