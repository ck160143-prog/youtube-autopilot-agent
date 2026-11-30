"use strict";

// Setup audit: what is configured, what is missing, and the exact steps to fix
// it. Nothing here ever returns a secret value — only presence booleans and
// instructions — so the audit is safe to show in the dashboard and in logs.

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

// Google AI Studio keys look like "AIza" + 35 chars. Anything else is allowed
// (Vertex/other providers) but gets a warning instead of a silent failure later.
const GOOGLE_KEY_RE = /^AIza[0-9A-Za-z\-_]{30,45}$/;

const INSTRUCTIONS = {
  BACKUP_STORAGE: {
    title: "Backup storage सेट करें (वरना redeploy पर हर वीडियो चला जाएगा)",
    steps: [
      "सबसे आसान: Cloudflare R2 / Backblaze B2 / MinIO पर एक bucket बनाएँ (free tier काफ़ी है)।",
      "Render dashboard → Environment में चारों सेट करें: STORAGE_S3_ENDPOINT, STORAGE_S3_BUCKET, STORAGE_S3_ACCESS_KEY, STORAGE_S3_SECRET_KEY।",
      "या Render Disk जोड़कर STORAGE_LOCAL_DIR (और DATA_DIR) उसी disk पर सेट करें।",
      "इसके बाद हर render अपने आप backup होगा, और '♻️ Backup से वापस लाएँ' बटन restore करेगा।",
      "Secret कभी chat या repo में न रखें — सिर्फ़ Render के Environment में।",
    ],
  },
  DEVANAGARI_FONT: {
    title: "Devanagari font जोड़ें (हिंदी captions के लिए)",
    steps: [
      "repo में bundled font पहले से होता है — यह चेतावनी तभी आती है जब वह फ़ाइल मिल नहीं रही।",
      "फ़ाइल मौजूद है या नहीं देखें: assets/fonts/ में Devanagari TTF/OTF होना चाहिए।",
      "अपना font इस्तेमाल करना हो तो CAPTION_FONT में उसका path दें।",
      "इसके बिना वीडियो बनेगा, पर हिंदी अक्षर खाली चौकोर (boxes) दिख सकते हैं।",
    ],
  },
  GEMINI_API_KEY: {
    title: "Gemini API key सेट करें",
    steps: [
      "https://aistudio.google.com/app/apikey खोलें और 'Create API key' दबाएँ।",
      "Key को environment variable GEMINI_API_KEY में डालें (.env फ़ाइल में, जो git में नहीं जाती)।",
      "सर्वर रीस्टार्ट करें, फिर dashboard पर 'Verify setup' दबाएँ।",
      "Key कभी भी browser, screenshot या chat में share न करें।",
    ],
    docs: "https://ai.google.dev/gemini-api/docs/api-key",
  },
  YOUTUBE_OAUTH: {
    title: "YouTube OAuth तैयार करें",
    steps: [
      "Google Cloud Console में नया project बनाएँ और 'YouTube Data API v3' enable करें।",
      "OAuth consent screen बनाएँ (External) और अपना Google account को test user जोड़ें।",
      "Credentials → 'Create credentials' → OAuth client ID → Web application।",
      "Authorized redirect URI में https://<आपका-domain>/api/youtube/callback जोड़ें।",
      "YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET, YOUTUBE_REDIRECT_URI और APP_SESSION_SECRET (32+ अक्षर) सेट करें।",
      "Upload हमेशा आपकी explicit permission के बिना नहीं होगा — पहले preflight चलता है।",
    ],
    docs: "https://developers.google.com/youtube/v3/guides/auth/server-side-web-apps",
  },
  FFMPEG: {
    title: "FFmpeg install करें",
    steps: [
      "Ubuntu/Debian: sudo apt-get install -y ffmpeg",
      "या किसी भी binary का path FFMPEG_PATH में दें, जैसे FFMPEG_PATH=/usr/bin/ffmpeg।",
      "macOS: brew install ffmpeg",
    ],
    docs: "https://ffmpeg.org/download.html",
  },
  LIPSYNC_ENGINE: {
    title: "Lip-sync engine (Rhubarb) जोड़ें — optional",
    steps: [
      "npm install rhubarb-lip-sync-wasm  (MIT license, CPU-only, ~41 MB)",
      "या native binary लें और RHUBARB_PATH=/path/to/rhubarb सेट करें (ज़्यादा तेज़)।",
      "Character के mouth sprites अपलोड करें, तभी lip-sync overlay चलेगा।",
      "Engine के बिना lip-sync BLOCKED रहता है — कोई नकली animation नहीं दिखती।",
    ],
    docs: "https://github.com/DanielSWolf/rhubarb-lip-sync",
  },
  REGISTRATION_KEY: {
    title: "नए accounts के लिए registration key",
    steps: [
      "APP_REGISTRATION_KEY को एक लंबे random string पर सेट करें।",
      "इसके बिना पहले account (मालिक) के बाद कोई नया account नहीं खुलेगा।",
      "इसे उन्हीं लोगों को दें जिन्हें access चाहिए।",
    ],
    docs: null,
  },
};

// One spelling for "non-blocking problem". Two existed ("warn" from older
// checks, "warning" from the backup check) and the summary only understood one,
// so a missing Devanagari font or a malformed API key never reached the operator.
const WARNING_STATUS = "warning";

function isWarning(status) {
  // Accept the legacy spelling too: an older dashboard build must still be able
  // to read a newer server's response, and vice versa.
  return status === WARNING_STATUS || status === "warn";
}

function keyLooksValid(key) {
  return GOOGLE_KEY_RE.test(cleanSecret(key));
}

// Dashboard "Environment" fields are pasted by hand, and a pasted value often
// carries a matching pair of quotes or a newline. Quotes are never part of a
// real Google key, so stripping a pair turns a broken deployment into a working
// one instead of reporting a key that is actually fine.
function cleanSecret(value) {
  let out = String(value == null ? "" : value).trim();
  while (out.length > 1 && /^["']/.test(out) && /["']$/.test(out)) {
    out = out.slice(1, -1).trim();
  }
  return out;
}

function readSecret(name, env = process.env) {
  return cleanSecret(env[name]);
}

// The shape of a key, never the key: enough to explain a rejection without
// putting a credential into a response body or a log line.
function keyShape(value) {
  const raw = String(value == null ? "" : value);
  const key = cleanSecret(raw);
  return {
    present: key.length > 0,
    length: key.length,
    hadQuotes: raw.trim() !== key,
    looksLikeAIStudio: GOOGLE_KEY_RE.test(key),
  };
}

// Defence in depth: if a provider error ever echoes a credential, strip it
// before the message reaches a client or a log line.
// Names whose values are secrets. The storage list is here because an object
// store credential leak is exactly what a debugging session prints: the S3/R2
// access key, the secret key, and the bootstrap token.
const SECRET_ENV_NAMES = [
  "GEMINI_API_KEY", "YOUTUBE_CLIENT_SECRET", "APP_SESSION_SECRET", "APP_ACCESS_KEY",
  "APP_REGISTRATION_KEY", "OWNER_BOOTSTRAP_TOKEN",
  "STORAGE_S3_ACCESS_KEY", "STORAGE_S3_SECRET_KEY", "STORAGE_S3_SESSION_TOKEN",
  // A presigned URL carries its signature in the query string, so the endpoint
  // can be a credential in disguise when it is a full object URL.
  "STORAGE_S3_ENDPOINT_URL",
];

function redactSecrets(text, env = process.env) {
  let out = String(text == null ? "" : text);
  for (const name of SECRET_ENV_NAMES) {
    const value = env[name];
    if (value && value.length > 3) out = out.split(value).join("***");
  }
  return out
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, "***")
    // S3/R2 shapes that can appear without their variable name next to them.
    .replace(/\b(ASIA|AKIA)[0-9A-Z]{16}\b/g, "***")                       // AWS-style access key id
    .replace(/(X-Amz-(?:Signature|Credential|Security-Token))=[^&\s"']+/gi, "$1=***")
    .replace(/\b[A-Za-z0-9+/]{40}\b/g, "***")                              // 40-char AWS secret key
    .replace(/(key|secret|token|password)\s*[=:]\s*[^\s,;]+/gi, "$1=***");
}

function checkFileExists(file) {
  try { return Boolean(file && fs.existsSync(file) && fs.statSync(file).isFile()); }
  catch (_) { return false; }
}

function commandExists(command) {
  if (!command) return false;
  try {
    execFileSync("which", [command], { stdio: ["ignore", "pipe", "ignore"] });
    return true;
  } catch (_) { return false; }
}

// `runtime` is injected so tests never depend on the host's real environment.
function auditSetup(runtime = {}) {
  const env = runtime.env || process.env;
  const checks = [];

  const geminiKey = readSecret("GEMINI_API_KEY", env);
  checks.push({
    id: "GEMINI_API_KEY",
    label: "Gemini API key",
    status: geminiKey ? (keyLooksValid(geminiKey) ? "ok" : WARNING_STATUS) : "blocked",
    detail: geminiKey
      ? (keyLooksValid(geminiKey) ? "configured (value hidden)" : "configured, format unusual — verify it once")
      : "not set",
    // Shape only: length, whether quotes were present, whether it looks like an
    // AI Studio key. The value itself never leaves the process.
    shape: keyShape(env.GEMINI_API_KEY),
    required: true,
  });

  const ffmpeg = runtime.ffmpeg || { available: false, version: null };
  checks.push({
    id: "FFMPEG",
    label: "FFmpeg binary",
    status: ffmpeg.available ? "ok" : "blocked",
    detail: ffmpeg.available ? "available " + (ffmpeg.version || "") : "not found",
    required: true,
  });

  const fontFile = runtime.fontFile || null;
  checks.push({
    id: "DEVANAGARI_FONT",
    label: "Devanagari font",
    status: checkFileExists(fontFile) ? "ok" : WARNING_STATUS,
    detail: checkFileExists(fontFile) ? "bundled font present" : "bundled font missing (captions may render as boxes)",
    required: false,
  });

  const youtubeReady = Boolean(runtime.youtubeReady);
  checks.push({
    id: "YOUTUBE_OAUTH",
    label: "YouTube OAuth",
    status: youtubeReady ? "ok" : "blocked",
    detail: youtubeReady ? "configured (secrets hidden)" : "not configured — upload disabled",
    required: false,
  });

  const engine = runtime.lipSync || { available: false, source: "none" };
  checks.push({
    id: "LIPSYNC_ENGINE",
    label: "Lip-sync engine (Rhubarb)",
    status: engine.available ? "ok" : "blocked",
    detail: engine.available ? "available via " + engine.source : "not installed (optional)",
    required: false,
  });

  const registration = readSecret("APP_REGISTRATION_KEY", env);
  checks.push({
    id: "REGISTRATION_KEY",
    label: "Registration key",
    status: registration ? "ok" : WARNING_STATUS,
    detail: registration ? "configured" : "not set — only the first account can be created",
    required: false,
  });

  const dataDir = runtime.dataDir || null;
  let writable = false;
  if (dataDir) {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const probe = path.join(dataDir, ".write-probe-" + process.pid);
      fs.writeFileSync(probe, "ok");
      fs.rmSync(probe, { force: true });
      writable = true;
    } catch (_) { writable = false; }
  }
  checks.push({
    id: "DATA_DIR",
    label: "Data directory",
    status: writable ? "ok" : "blocked",
    detail: writable ? "writable" : "not writable",
    required: true,
  });

  // Backup storage is the difference between "a redeploy loses every video" and
  // "the videos come back". It is not required to render, so it is reported as a
  // warning rather than blocking the whole deployment.
  const envVars = runtime.env || process.env;
  const s3Ready = Boolean(envVars.STORAGE_S3_ENDPOINT && envVars.STORAGE_S3_BUCKET &&
    envVars.STORAGE_S3_ACCESS_KEY && envVars.STORAGE_S3_SECRET_KEY);
  const localBackup = Boolean(envVars.STORAGE_LOCAL_DIR);
  checks.push({
    id: "BACKUP_STORAGE",
    label: "Backup storage",
    status: s3Ready || localBackup ? "ok" : WARNING_STATUS,
    detail: s3Ready
      ? "S3-compatible bucket configured"
      : (localBackup ? "local backup directory configured" : "not configured — a redeploy loses every project and MP4"),
    required: false,
  });

  const missing = checks.filter(item => item.required && item.status !== "ok").map(item => item.id);
  const warnings = checks.filter(item => isWarning(item.status)).map(item => item.id);
  return {
    ok: missing.length === 0,
    checks,
    missing,
    warnings,
    setupGuide: missing.length
      ? missing.map(id => Object.assign({ id }, INSTRUCTIONS[id] || { title: id, steps: [] }))
      : [],
    warningGuide: warnings
      .map(id => Object.assign({ id }, INSTRUCTIONS[id] || { title: id, steps: [] })),
    note: "कोई secret value कभी भी dashboard या API response में नहीं दिखती।",
  };
}

function setupGuideFor(id) {
  return INSTRUCTIONS[id] || null;
}

module.exports = {
  auditSetup, redactSecrets, keyLooksValid, setupGuideFor, INSTRUCTIONS, commandExists,
  isWarning, WARNING_STATUS,
  cleanSecret, readSecret, keyShape,
};
