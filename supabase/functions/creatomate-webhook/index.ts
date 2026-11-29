// creatomate-webhook: Creatomate calls this when a render succeeded or failed.
//
// No user JWT here (verify_jwt = false in config.toml), so the call is authenticated by a shared secret
// in the webhook URL (`?token=`, set by `shorts` from CREATOMATE_WEBHOOK_SECRET). The request body is not
// trusted either: we read the render back from Creatomate with our API key and only then act on it.
//
// On success the mp4 + a jpg thumbnail are copied into the private `shortforms` bucket as
// {user_id}/{shortform_id}.mp4 / .jpg and the row becomes `ready` (visible in the feed).
//
// Creatomate can call a moment before its API reports the final state, so the render is read again a few times.
// `shorts` (GET) repairs a row that still got stuck, so a missed webhook is never permanent.
//
// Secrets: CREATOMATE_API_KEY, CREATOMATE_WEBHOOK_SECRET

import { AppError, jsonResponse, withErrorHandling } from "../_shared/errors.ts";
import {
  fetchFinalRender,
  finishShortform,
  RenderLookupError,
  StoreError,
} from "../_shared/shortformRender.ts";
import { createAdminClient } from "../_shared/supabase.ts";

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

Deno.serve(withErrorHandling(async (req) => {
  if (req.method !== "POST") throw new AppError(405, "method_not_allowed", "Use POST");

  const secret = requireEnv("CREATOMATE_WEBHOOK_SECRET");
  const apiKey = requireEnv("CREATOMATE_API_KEY");
  const token = new URL(req.url).searchParams.get("token") ?? "";
  if (!safeEqual(token, secret)) throw new AppError(401, "unauthorized", "Invalid webhook token");

  const body = await req.json().catch(() => null) as { id?: unknown } | null;
  const renderId = typeof body?.id === "string" ? body.id : "";
  if (!renderId) throw new AppError(400, "invalid_request", "Missing render id");

  const admin = createAdminClient();
  const { data: row, error } = await admin
    .from("shortforms")
    .select("id, user_id, status")
    .eq("creatomate_render_id", renderId)
    .maybeSingle();
  if (error) throw error;
  // Not ours (or already cleaned up): answer 200 so Creatomate does not retry forever.
  if (!row) return jsonResponse({ ok: true, ignored: true });
  if (row.status === "ready") return jsonResponse({ ok: true, already_ready: true });

  try {
    // Read the render back instead of trusting the body.
    const render = await fetchFinalRender(apiKey, renderId);
    const result = await finishShortform(admin, row, render);
    if (result === "pending") {
      console.warn("creatomate-webhook: render still not final", renderId, render.status);
      // 503 asks Creatomate to call again; `shorts` GET also repairs the row on the next app poll.
      throw new AppError(503, "render_not_final", "The render is not finished yet");
    }
    return jsonResponse({ ok: true, status: result });
  } catch (err) {
    if (err instanceof RenderLookupError) {
      console.error("creatomate-webhook:", err.message);
      throw new AppError(502, "render_lookup_failed", "Could not read the render from Creatomate");
    }
    // 500 so Creatomate retries; the retry sees status "failed" and tries the copy again.
    if (err instanceof StoreError) throw new AppError(500, "store_failed", "Could not store the rendered video");
    throw err;
  }
}));
