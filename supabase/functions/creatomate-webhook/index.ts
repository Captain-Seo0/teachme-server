// creatomate-webhook: Creatomate calls this when a render succeeded or failed.
//
// No user JWT here (verify_jwt = false in config.toml), so the call is authenticated by a shared secret
// in the webhook URL (`?token=`, set by `shorts` from CREATOMATE_WEBHOOK_SECRET). The request body is not
// trusted either: we read the render back from Creatomate with our API key and only then act on it.
//
// On success the mp4 + a jpg thumbnail are copied into the private `shortforms` bucket as
// {user_id}/{shortform_id}.mp4 / .jpg and the row becomes `ready` (visible in the feed).
//
// Secrets: CREATOMATE_API_KEY, CREATOMATE_WEBHOOK_SECRET

import { AppError, jsonResponse, withErrorHandling } from "../_shared/errors.ts";
import { createAdminClient } from "../_shared/supabase.ts";

const BUCKET = "shortforms";
const RENDER_URL = "https://api.creatomate.com/v1/renders";

function requireEnv(name: string): string {
  const value = Deno.env.get(name);
  if (!value) {
    console.error(`creatomate-webhook: ${name} is not set`);
    throw new AppError(500, "server_misconfigured", "Webhook is not configured");
  }
  return value;
}

/** Constant-time string comparison (the token must not leak through timing). */
function safeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

interface CreatomateRender {
  id: string;
  status: string; // planned | waiting | transcribing | rendering | succeeded | failed
  url?: string;
  snapshot_url?: string;
  error_message?: string;
}

async function download(url: string): Promise<Uint8Array> {
  const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`download failed (${res.status}): ${url.split("?")[0]}`);
  return new Uint8Array(await res.arrayBuffer());
}

Deno.serve(withErrorHandling(async (req) => {
  if (req.method !== "POST") throw new AppError(405, "method_not_allowed", "Use POST");

  const secret = requireEnv("CREATOMATE_WEBHOOK_SECRET");
  const apiKey = requireEnv("CREATOMATE_API_KEY");
  const token = new URL(req.url).searchParams.get("token") ?? "";
  if (!safeEqual(token, secret)) throw new AppError(401, "unauthorized", "Invalid webhook token");

  const body = await req.json().catch(() => null) as { id?: unknown } | null;
  const renderId = typeof body?.id === "string" ? body.id : "";
  if (!renderId) throw new AppError(400, "invalid_request", "Missing render id");

  // Read the render back instead of trusting the body.
  const res = await fetch(`${RENDER_URL}/${encodeURIComponent(renderId)}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new AppError(502, "render_lookup_failed", "Could not read the render from Creatomate");
  const render = await res.json() as CreatomateRender;

  const admin = createAdminClient();
  const { data: row, error } = await admin
    .from("shortforms")
    .select("id, user_id, status, creatomate_render_id")
    .eq("creatomate_render_id", renderId)
    .maybeSingle();
  if (error) throw error;
  // Not ours (or already cleaned up): answer 200 so Creatomate does not retry forever.
  if (!row) return jsonResponse({ ok: true, ignored: true });
  if (row.status === "ready") return jsonResponse({ ok: true, already_ready: true });

  if (render.status === "failed") {
    console.error("creatomate-webhook: render failed", renderId, render.error_message);
    await admin.from("shortforms").update({ status: "failed", error_code: "render_failed" }).eq("id", row.id);
    return jsonResponse({ ok: true, status: "failed" });
  }
  if (render.status !== "succeeded" || !render.url) {
    return jsonResponse({ ok: true, ignored: true, status: render.status });
  }

  const videoPath = `${row.user_id}/${row.id}.mp4`;
  const thumbnailPath = `${row.user_id}/${row.id}.jpg`;
  try {
    const video = await download(render.url);
    const up = await admin.storage.from(BUCKET).upload(videoPath, video, { contentType: "video/mp4", upsert: true });
    if (up.error) throw up.error;

    let thumbnail: string | null = null;
    if (render.snapshot_url) {
      try {
        const image = await download(render.snapshot_url);
        const t = await admin.storage.from(BUCKET).upload(thumbnailPath, image, {
          contentType: "image/jpeg",
          upsert: true,
        });
        if (t.error) throw t.error;
        thumbnail = thumbnailPath;
      } catch (err) {
        // A missing thumbnail must not block publishing the video.
        console.warn("creatomate-webhook: thumbnail skipped", err);
      }
    }

    const { error: updateError } = await admin
      .from("shortforms")
      .update({
        status: "ready",
        video_path: videoPath,
        thumbnail_path: thumbnail,
        published_at: new Date().toISOString(),
        error_code: null,
      })
      .eq("id", row.id);
    if (updateError) throw updateError;
    return jsonResponse({ ok: true, status: "ready" });
  } catch (err) {
    console.error("creatomate-webhook: storing the video failed", err);
    await admin.from("shortforms").update({ status: "failed", error_code: "store_failed" }).eq("id", row.id);
    // 500 so Creatomate retries; the retry sees status "failed" and tries the copy again.
    throw new AppError(500, "store_failed", "Could not store the rendered video");
  }
}));
