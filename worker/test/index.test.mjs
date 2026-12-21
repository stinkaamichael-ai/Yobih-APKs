import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/index.mjs";

class FixedLengthStream {
  constructor() {
    const stream = new TransformStream();
    this.readable = stream.readable;
    this.writable = stream.writable;
  }
}

test("uploads an APK in parts and publishes the GitHub download URL", async () => {
  globalThis.FixedLengthStream = FixedLengthStream;
  const origin = "https://stinkaamichael-ai.github.io";
  const objects = new Map();
  const multiparts = new Map();
  let uploadedAsset;

  const bucket = {
    async createMultipartUpload(key) {
      const uploadId = "multipart-1";
      const multipart = { key, parts: new Map() };
      multiparts.set(uploadId, multipart);
      return {
        uploadId,
        async abort() { multiparts.delete(uploadId); }
      };
    },
    resumeMultipartUpload(key, uploadId) {
      const multipart = multiparts.get(uploadId);
      assert.equal(multipart.key, key);
      return {
        async uploadPart(partNumber, body) {
          multipart.parts.set(partNumber, new Uint8Array(await new Response(body).arrayBuffer()));
          return { partNumber, etag: `etag-${partNumber}` };
        },
        async complete(parts) {
          objects.set(key, Uint8Array.from(parts.flatMap((part) => [...multipart.parts.get(part.partNumber)])));
        }
      };
    },
    async put(key, value) { objects.set(key, String(value)); },
    async get(key) {
      if (key.startsWith("sessions/")) return { json: async () => JSON.parse(objects.get(key)) };
      const value = objects.get(key);
      return value ? { size: value.length, body: new Blob([value]).stream() } : null;
    },
    async head(key) { return objects.has(key) ? { size: objects.get(key).length } : null; },
    async delete(key) { objects.delete(key); }
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url === "https://api.github.com/repos/stinkaamichael-ai/Yobih-APKs") {
      return Response.json({ permissions: { push: true } });
    }
    if (url.includes("/releases/tags/")) return Response.json({ message: "Not Found" }, { status: 404 });
    if (url === "https://api.github.com/repos/stinkaamichael-ai/Yobih-APKs/releases") {
      return Response.json({
        id: 42,
        upload_url: "https://uploads.github.com/repos/stinkaamichael-ai/Yobih-APKs/releases/42/assets{?name,label}"
      }, { status: 201 });
    }
    if (url.includes("/releases/42/assets?per_page=100")) return Response.json([]);
    if (url.startsWith("https://uploads.github.com/")) {
      uploadedAsset = new Uint8Array(await new Response(init.body).arrayBuffer());
      return Response.json({
        browser_download_url: "https://github.com/stinkaamichael-ai/Yobih-APKs/releases/download/tag/demo.apk"
      }, { status: 201 });
    }
    throw new Error(`Unexpected GitHub request: ${url}`);
  };

  try {
    const env = { APK_UPLOADS: bucket };
    const initResponse = await worker.fetch(new Request("https://worker.test/init", {
      method: "POST",
      headers: { Origin: origin, Authorization: "Bearer token", "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Demo", version: "1.0", fileName: "demo.apk", size: 3 })
    }), env);
    assert.equal(initResponse.status, 200);
    const session = await initResponse.json();

    const partResponse = await worker.fetch(new Request(
      `https://worker.test/part?session=${session.sessionId}&part=1`,
      {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/octet-stream" },
        body: new Blob([Uint8Array.from([1, 2, 3])])
      }
    ), env);
    assert.equal(partResponse.status, 200);
    const part = await partResponse.json();

    const completeResponse = await worker.fetch(new Request("https://worker.test/complete", {
      method: "POST",
      headers: { Origin: origin, Authorization: "Bearer token", "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: session.sessionId, parts: [part] })
    }), env);
    assert.equal(completeResponse.status, 200);
    assert.equal((await completeResponse.json()).downloadUrl,
      "https://github.com/stinkaamichael-ai/Yobih-APKs/releases/download/tag/demo.apk");
    assert.deepEqual([...uploadedAsset], [1, 2, 3]);
    assert.equal(objects.size, 0);

    const forbiddenResponse = await worker.fetch(new Request("https://worker.test/init", {
      method: "POST",
      headers: { Origin: "https://untrusted.example" }
    }), env);
    assert.equal(forbiddenResponse.status, 403);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
