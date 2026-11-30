"use strict";

// An in-memory S3-compatible endpoint for tests. No network, no credentials, no
// account — the same approach the existing storage tests use, extended so the
// whole backup/restore path can be exercised against it.

function createFakeS3(options = {}) {
  const objects = new Map();
  const calls = [];
  const state = { failPut: false, failGet: false, failHead: false, dropHash: false, corrupt: false };

  function keyFromUrl(url) {
    const parsed = new URL(url);
    // /<bucket>/<prefix>/<key>  ->  <prefix>/<key>
    const parts = parsed.pathname.replace(/^\/+/, "").split("/");
    parts.shift(); // bucket
    const key = parts.join("/");
    return key;
  }

  const fetch = async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase();
    const key = keyFromUrl(url);
    calls.push({ method, key });
    const respond = (status, body) => ({
      ok: status >= 200 && status < 300,
      status,
      async arrayBuffer() { return Buffer.from(body || ""); },
      async text() { return String(body || ""); },
    });

    if (method === "PUT") {
      if (state.failPut) return respond(403, "denied");
      if (state.corrupt) objects.set(key, Buffer.from("corrupted-on-purpose"));
      else objects.set(key, Buffer.from(init.body || ""));
      return respond(200, "");
    }
    if (method === "HEAD") {
      if (state.failHead) return respond(403, "");
      return respond(objects.has(key) ? 200 : 404, "");
    }
    if (method === "GET") {
      if (state.failGet) return respond(500, "boom");
      if (state.dropHash && key.endsWith(".sha256")) return respond(404, "");
      if (!objects.has(key)) return respond(404, "");
      return respond(200, objects.get(key));
    }
    if (method === "DELETE") {
      objects.delete(key);
      return respond(204, "");
    }
    return respond(405, "");
  };

  return {
    fetch,
    state,
    calls,
    objects,
    keys: () => Array.from(objects.keys()),
    seed: (key, value) => objects.set(key, Buffer.from(value)),
    // What a driver looks like to the identity layer.
    driver: (prefix = "identity") => require("../../lib/storage").s3Driver({
      endpoint: "https://fake.r2.local",
      bucket: "baba-test",
      accessKey: "AKIA-TEST",
      secretKey: "secret-test",
      region: "auto",
      prefix,
      fetch,
    }),
  };
}

module.exports = { createFakeS3 };
