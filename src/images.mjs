// Image uploads to Ashna's public chat-upload store. The web app asks
// app.ashna.ai for a presigned URL, PUTs the bytes to S3, then puts the
// returned public URL on a `file` part of the chat message.
import { createHash } from "node:crypto";

import {
  COOKIE_NAME,
  UPLOAD_PATH,
  UPLOAD_PREFIX,
  USER_AGENT,
  WEB_ORIGIN,
} from "./constants.mjs";

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const DATA_URL = /^data:([^;,]+)?((?:;[^,]*)*),(.*)$/s;
const EXTENSIONS = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
  "image/svg+xml": "svg",
};

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function badRequest(message) {
  return httpError(400, message);
}

function pushRef(refs, url, mime) {
  if (typeof url !== "string" || !url.trim()) return;
  const ref = { url: url.trim() };
  if (typeof mime === "string" && mime.trim()) ref.mime = mime.trim().toLowerCase();
  refs.push(ref);
}

/**
 * Image references in an OpenAI chat message (or the Anthropic/Responses
 * shapes a gateway may normalize into). Order is preserved.
 */
export function imageRefsOf(content) {
  if (!Array.isArray(content)) return [];
  const refs = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const type = part.type;

    if (type === "image_url" || type === "input_image") {
      const raw = type === "input_image" ? (part.image_url ?? part.url) : part.image_url;
      const url = typeof raw === "string" ? raw : raw?.url;
      pushRef(refs, url, part.media_type ?? part.mime_type ?? part.mediaType ?? raw?.media_type);
      continue;
    }

    if (type === "image") {
      const source = part.source;
      if (source && typeof source === "object") {
        if (source.type === "base64" && typeof source.data === "string") {
          const mime = String(source.media_type || part.media_type || "image/png").trim();
          pushRef(refs, `data:${mime};base64,${source.data}`, mime);
          continue;
        }
        if (source.type === "url" && typeof source.url === "string") {
          pushRef(refs, source.url, source.media_type ?? part.media_type);
          continue;
        }
      }
      if (typeof part.url === "string") {
        pushRef(refs, part.url, part.media_type ?? part.mediaType);
      } else if (typeof part.image === "string") {
        pushRef(refs, part.image, part.media_type ?? part.mediaType);
      } else if (part.image instanceof Uint8Array) {
        const mime = String(part.media_type || part.mediaType || "image/png").trim();
        pushRef(refs, `data:${mime};base64,${Buffer.from(part.image).toString("base64")}`, mime);
      } else if (typeof part.data === "string" && /^data:/i.test(part.data)) {
        pushRef(refs, part.data, part.media_type ?? part.mediaType);
      }
      continue;
    }

    if (type === "file" && typeof part.data === "string" && /^data:/i.test(part.data)) {
      pushRef(refs, part.data, part.mime_type ?? part.media_type ?? part.mediaType);
    }
  }
  return refs;
}

function sniffImageType(bytes, url = "", hint = "") {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && bytes.subarray(0, 6).toString("ascii") === "GIF87a") return "image/gif";
  if (bytes.length >= 6 && bytes.subarray(0, 6).toString("ascii") === "GIF89a") return "image/gif";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (hint.startsWith("image/")) return hint.split(";")[0].trim().toLowerCase();
  const fromUrl = /\.([a-z0-9]+)(?:[?#]|$)/i.exec(url)?.[1]?.toLowerCase();
  const byExt = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    avif: "image/avif",
    bmp: "image/bmp",
    tif: "image/tiff",
    tiff: "image/tiff",
    svg: "image/svg+xml",
  };
  if (fromUrl && byExt[fromUrl]) return byExt[fromUrl];
  const head = bytes.subarray(0, 256).toString("utf8").trimStart().toLowerCase();
  if (head.startsWith("<svg") || head.startsWith("<?xml")) return "image/svg+xml";
  return "";
}

async function imageBytes(ref, fetchImpl) {
  if (/^data:/i.test(ref.url)) {
    const match = DATA_URL.exec(ref.url);
    if (!match) throw badRequest("The image data URL is malformed.");
    const declared = (match[1] || "").trim().toLowerCase();
    const params = match[2] || "";
    const payload = match[3] || "";
    let bytes;
    if (/;base64(?:;|$)/i.test(params)) {
      bytes = Buffer.from(payload, "base64");
    } else {
      try {
        bytes = Buffer.from(decodeURIComponent(payload), "binary");
      } catch {
        throw badRequest("The image data URL is malformed.");
      }
    }
    const mediaType = sniffImageType(bytes, "", declared || ref.mime || "");
    if (!bytes.length) throw badRequest("The image is empty.");
    if (!mediaType) throw badRequest("The image has an unsupported media type.");
    return { bytes, mediaType };
  }

  let parsed;
  try {
    parsed = new URL(ref.url);
  } catch {
    throw badRequest("The image URL is invalid.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw badRequest("The image URL must use http, https, or a data URL.");
  }

  let response;
  try {
    response = await fetchImpl(parsed.toString(), {
      headers: { accept: "image/*", "user-agent": USER_AGENT },
    });
  } catch (error) {
    throw badRequest(`Could not fetch the image: ${error?.message ?? String(error)}`);
  }
  if (!response.ok) throw badRequest(`Could not fetch the image: HTTP ${response.status}`);
  const declaredLength = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_IMAGE_BYTES) {
    throw badRequest("Images must be 8 MB or smaller.");
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length) throw badRequest("The image is empty.");
  if (bytes.length > MAX_IMAGE_BYTES) throw badRequest("Images must be 8 MB or smaller.");
  const headerType = String(response.headers?.get?.("content-type") ?? "").split(";")[0].trim().toLowerCase();
  const explicitType = headerType && !["application/octet-stream", "binary/octet-stream"].includes(headerType);
  if (explicitType && !headerType.startsWith("image/")) {
    throw badRequest(`The URL did not return an image (${headerType}).`);
  }
  const mediaType = sniffImageType(bytes, parsed.toString(), explicitType ? headerType : ref.mime || "");
  if (!mediaType?.startsWith("image/")) {
    throw badRequest(`The URL did not return an image${headerType ? ` (${headerType})` : ""}.`);
  }
  return { bytes, mediaType };
}

/**
 * Fetch or decode one image, register it with Ashna, upload it to S3, and
 * return the Ashna chat message `file` part ready to PUT on /api/chat.
 */
export async function uploadImage(ref, { key, accountId, chatId, fetchImpl = fetch } = {}) {
  const { bytes, mediaType } = await imageBytes(ref, fetchImpl);
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw badRequest("Images must be 8 MB or smaller.");
  }
  if (!mediaType?.startsWith("image/")) {
    throw badRequest(`Unsupported image media type: ${mediaType || "unknown"}`);
  }

  const extension = EXTENSIONS[mediaType] ?? "img";
  const filename = `image.${extension}`;
  const fileKey = createHash("sha256").update(bytes).digest("hex");
  const owner = String(accountId || "user").replace(/[^a-zA-Z0-9_-]/g, "") || "user";
  const conversation = String(chatId || "chat").replace(/[^a-zA-Z0-9_-]/g, "") || "chat";
  const pathname = `chat/user/${owner}/${conversation}/${filename}`;

  let intentResponse;
  try {
    intentResponse = await fetchImpl(`${WEB_ORIGIN}${UPLOAD_PATH}`, {
      method: "POST",
      headers: {
        accept: "application/json",
        cookie: `${COOKIE_NAME}=${key}`,
        "content-type": "application/json",
        "user-agent": USER_AGENT,
        origin: WEB_ORIGIN,
        referer: `${WEB_ORIGIN}/`,
      },
      body: JSON.stringify({
        pathname,
        contentType: mediaType,
        byteLength: bytes.length,
        prefix: UPLOAD_PREFIX,
        fileKey,
        fileRetentionCategory: "chatUpload",
      }),
    });
  } catch (error) {
    throw httpError(502, `Could not reach Ashna's upload endpoint: ${error?.message ?? String(error)}`);
  }
  if (!intentResponse.ok) {
    let message = `Ashna's upload endpoint answered ${intentResponse.status}`;
    try {
      const data = await intentResponse.json();
      if (data?.error) message = typeof data.error === "string" ? data.error : data.error.message || message;
    } catch {
      /* non-JSON error body */
    }
    throw httpError(intentResponse.status === 401 ? 401 : 400, message);
  }

  let upload;
  try {
    upload = await intentResponse.json();
  } catch {
    throw httpError(502, "Ashna's upload endpoint returned invalid JSON.");
  }
  if (!upload?.uploadUrl || !upload?.url) {
    throw httpError(502, "Ashna's upload endpoint returned no upload URL.");
  }
  if (upload.fileKey && upload.fileKey !== fileKey) {
    throw httpError(502, "Ashna returned a different upload identity.");
  }

  let putResponse;
  try {
    putResponse = await fetchImpl(upload.uploadUrl, {
      method: "PUT",
      headers: upload.uploadHeaders ?? { "content-type": mediaType },
      body: bytes,
    });
  } catch (error) {
    throw httpError(502, `Could not upload the image: ${error?.message ?? String(error)}`);
  }
  if (!putResponse.ok) {
    throw httpError(502, `Image upload failed with HTTP ${putResponse.status}.`);
  }

  return {
    type: "file",
    url: upload.url,
    name: filename,
    filename,
    mediaType,
    providerMetadata: {
      metadata: {
        size: bytes.length,
        isUploaded: true,
        error: false,
        progress: 100,
        embeddingProcessed: false,
        embeddingStatus: "completed",
        fileKey,
      },
    },
  };
}
