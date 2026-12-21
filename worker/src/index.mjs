const OWNER = "stinkaamichael-ai";
const REPO = "Yobih-APKs";
const SITE_ORIGIN = "https://stinkaamichael-ai.github.io";
const MAX_ASSET_SIZE = 2 * 1024 * 1024 * 1024 - 1;
const PART_SIZE = 16 * 1024 * 1024;
const GITHUB_API = `https://api.github.com/repos/${OWNER}/${REPO}`;

function corsHeaders(request) {
  return {
    "Access-Control-Allow-Origin": request.headers.get("Origin") || "",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function json(request, data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders(request), "Content-Type": "application/json; charset=utf-8" }
  });
}

function bearer(request) {
  return (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
}

async function githubFetch(url, token, options = {}) {
  return fetch(url, {
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(options.headers || {})
    }
  });
}

async function githubError(response, action) {
  let detail = "";
  try {
    const body = await response.json();
    detail = body.message || "";
  } catch (_) {
    detail = "";
  }
  const error = new Error(`${action}: GitHub HTTP ${response.status}${detail ? ` ${detail}` : ""}`);
  error.status = response.status;
  return error;
}

async function readSession(bucket, id) {
  if (!/^[a-f0-9-]{36}$/i.test(id || "")) return null;
  const object = await bucket.get(`sessions/${id}.json`);
  if (!object) return null;
  return object.json();
}

async function validateToken(token) {
  if (!token) {
    const error = new Error("Enter a GitHub token.");
    error.status = 401;
    throw error;
  }
  const response = await githubFetch(GITHUB_API, token);
  if (!response.ok) throw await githubError(response, "Checking GitHub token");
  const repository = await response.json();
  if (repository.permissions && repository.permissions.push === false) {
    const error = new Error("This token can read the repository but cannot create releases. Grant repository Contents write access.");
    error.status = 403;
    throw error;
  }
}

async function createOrGetRelease(session, token) {
  const tagPath = `${GITHUB_API}/releases/tags/${encodeURIComponent(session.tag)}`;
  let response = await githubFetch(tagPath, token);
  if (response.ok) return response.json();
  if (response.status !== 404) throw await githubError(response, "Finding APK release");

  response = await githubFetch(`${GITHUB_API}/releases`, token, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      tag_name: session.tag,
      name: `${session.name} ${session.version}`,
      body: "APK uploaded from Yobih APKs.",
      draft: false,
      prerelease: false
    })
  });
  if (!response.ok) throw await githubError(response, "Creating APK release");
  return response.json();
}

async function uploadToRelease(object, session, token, release) {
  const assetsResponse = await githubFetch(`${GITHUB_API}/releases/${release.id}/assets?per_page=100`, token);
  if (!assetsResponse.ok) throw await githubError(assetsResponse, "Checking APK release assets");
  const existingAsset = (await assetsResponse.json()).find((asset) => asset.name === session.fileName);
  if (existingAsset && existingAsset.browser_download_url) return existingAsset.browser_download_url;

  const uploadUrl = new URL(release.upload_url.replace(/\{\?name,label\}$/, ""));
  uploadUrl.searchParams.set("name", session.fileName);
  const fixedLengthBody = new FixedLengthStream(object.size);
  const responsePromise = githubFetch(uploadUrl, token, {
    method: "POST",
    headers: { "Content-Type": "application/vnd.android.package-archive" },
    body: fixedLengthBody.readable
  });
  const [response] = await Promise.all([
    responsePromise,
    object.body.pipeTo(fixedLengthBody.writable)
  ]);
  if (!response.ok) throw await githubError(response, "Uploading APK release asset");
  const asset = await response.json();
  if (!asset.browser_download_url) throw new Error("GitHub did not return the APK download URL.");
  return asset.browser_download_url;
}

async function handleInit(request, env) {
  const token = bearer(request);
  await validateToken(token);
  const input = await request.json();
  const size = Number(input.size);
  const name = String(input.name || "").trim();
  const version = String(input.version || "1.0.0").trim();
  const fileName = String(input.fileName || "");
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "app";

  if (!name || name.length > 100) throw Object.assign(new Error("Enter an app name up to 100 characters."), { status: 400 });
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_ASSET_SIZE) {
    throw Object.assign(new Error("APK size must be under GitHub's 2 GiB per-release-asset limit."), { status: 400 });
  }
  if (!/^[A-Za-z0-9._-]+\.apk$/i.test(fileName)) throw Object.assign(new Error("Invalid APK filename."), { status: 400 });
  if (!version || version.length > 40) throw Object.assign(new Error("Enter a version up to 40 characters."), { status: 400 });

  const id = crypto.randomUUID();
  const key = `uploads/${id}.apk`;
  const releaseTag = `apk-${slug}-${version.replace(/[^A-Za-z0-9.-]+/g, "-")}-${id}`;
  const multipart = await env.APK_UPLOADS.createMultipartUpload(key, {
    httpMetadata: { contentType: "application/vnd.android.package-archive" }
  });
  const session = {
    id,
    key,
    uploadId: multipart.uploadId,
    name,
    version,
    fileName,
    releaseTag,
    size,
    partCount: Math.ceil(size / PART_SIZE),
    completed: false
  };

  try {
    await env.APK_UPLOADS.put(`sessions/${id}.json`, JSON.stringify(session));
  } catch (error) {
    await multipart.abort();
    throw error;
  }

  return json(request, { sessionId: id, partSize: PART_SIZE, partCount: session.partCount });
}

async function handlePart(request, env, url) {
  const id = url.searchParams.get("session");
  const partNumber = Number(url.searchParams.get("part"));
  const session = await readSession(env.APK_UPLOADS, id);
  if (!session) return json(request, { error: "Upload session not found or expired." }, 404);
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > session.partCount) {
    return json(request, { error: "Invalid upload part number." }, 400);
  }
  const expectedSize = Math.min(PART_SIZE, session.size - (partNumber - 1) * PART_SIZE);
  const contentLength = Number(request.headers.get("Content-Length"));
  if (Number.isFinite(contentLength) && contentLength > 0 && contentLength !== expectedSize) {
    return json(request, { error: "Upload part size does not match the expected size." }, 400);
  }
  if (!request.body) return json(request, { error: "Upload part body is empty." }, 400);

  const upload = env.APK_UPLOADS.resumeMultipartUpload(session.key, session.uploadId);
  const fixedLengthBody = new FixedLengthStream(expectedSize);
  const uploadPromise = upload.uploadPart(partNumber, fixedLengthBody.readable);
  const pipePromise = request.body.pipeTo(fixedLengthBody.writable);
  const [uploadedPart] = await Promise.all([uploadPromise, pipePromise]);
  return json(request, { partNumber: uploadedPart.partNumber, etag: uploadedPart.etag });
}

async function handleComplete(request, env) {
  const input = await request.json();
  const session = await readSession(env.APK_UPLOADS, String(input.sessionId || ""));
  if (!session) return json(request, { error: "Upload session not found or expired." }, 404);

  const token = bearer(request);
  await validateToken(token);
  const existingObject = await env.APK_UPLOADS.head(session.key);
  if (!existingObject) {
    if (!Array.isArray(input.parts) || input.parts.length !== session.partCount) {
      throw new Error("Upload is incomplete. Send every part before finalizing.");
    }
    const parts = input.parts.map((part, index) => {
      if (part.partNumber !== index + 1 || typeof part.etag !== "string" || !part.etag) {
        throw new Error("Upload part list is invalid.");
      }
      return { partNumber: part.partNumber, etag: part.etag };
    });
    const multipart = env.APK_UPLOADS.resumeMultipartUpload(session.key, session.uploadId);
    await multipart.complete(parts);
    session.completed = true;
    await env.APK_UPLOADS.put(`sessions/${session.id}.json`, JSON.stringify(session));
  }

  const object = await env.APK_UPLOADS.get(session.key);
  if (!object) throw new Error("Staged APK was not found after upload completion.");
  const release = await createOrGetRelease(session, token);
  const downloadUrl = await uploadToRelease(object, session, token, release);
  await env.APK_UPLOADS.delete(session.key);
  await env.APK_UPLOADS.delete(`sessions/${session.id}.json`);
  return json(request, { downloadUrl });
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    if (origin !== SITE_ORIGIN) return new Response("Forbidden origin.", { status: 403 });
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }
    if (request.method !== "POST") return json(request, { error: "Method not allowed." }, 405);

    try {
      const url = new URL(request.url);
      if (url.pathname === "/init") return await handleInit(request, env);
      if (url.pathname === "/part") return await handlePart(request, env, url);
      if (url.pathname === "/complete") return await handleComplete(request, env);
      return json(request, { error: "Not found." }, 404);
    } catch (error) {
      return json(request, { error: error.message || "Upload failed." }, error.status || 500);
    }
  }
};
