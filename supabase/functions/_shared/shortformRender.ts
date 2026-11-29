// Shared by `creatomate-webhook` and `shorts` (status check): read a Creatomate render and, when it is
// finished, copy the video into the private `shortforms` bucket and mark the row ready / failed.

import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

const RENDER_URL = "https://api.creatomate.com/v1/renders";
export const SHORTFORMS_BUCKET = "shortforms";

export interface CreatomateRender {
  id: string;
  status: string; // planned | waiting | transcribing | rendering | succeeded | failed
  url?: string;
  snapshot_url?: string;
  error_message?: string;
}

export interface ShortformRow {
  id: string;
  user_id: string;
  status: string;
}

/** ready = stored, failed = render or copy failed, pending = Creatomate is not done yet. */
export type FinishResult = "ready" | "failed" | "pending" | "already_ready";

export class RenderLookupError extends Error {}
export class StoreError extends Error {}

export function isFinal(render: CreatomateRender): boolean {
  return render.status === "failed" || (render.status === "succeeded" && !!render.url);
}

export async function fetchRender(apiKey: string, renderId: string): Promise<CreatomateRender> {
  let res: Response;
  try {
    res = await fetch(`${RENDER_URL}/${encodeURIComponent(renderId)}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(20000),
    });
  } catch (err) {
    throw new RenderLookupError(`Creatomate unreachable: ${err}`);
  }
  if (!res.ok) throw new RenderLookupError(`Creatomate answered ${res.status}`);
  return await res.json() as CreatomateRender;
}

/**
 * Creatomate can call the webhook a moment before `GET /renders/{id}` reports the final state.
 * Reads again a few times (about 12 s in all) before giving up as "still pending".
 */
export async function fetchFinalRender(
  apiKey: string,
  renderId: string,
  tries = 5,
  waitMs = 3000,
): Promise<CreatomateRender> {
  let render = await fetchRender(apiKey, renderId);
  for (let i = 1; i < tries && !isFinal(render); i++) {
    await new Promise((r) => setTimeout(r, waitMs));
    render = await fetchRender(apiKey, renderId);
  }
  return render;
}

async function download(url: string): Promise<Uint8Array> {
  const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`download failed (${res.status}): ${url.split("?")[0]}`);
  return new Uint8Array(await res.arrayBuffer());
}

/** Applies a render's state to its shortform row. Throws StoreError when the copy into Storage fails. */
export async function finishShortform(
  admin: SupabaseClient,
  row: ShortformRow,
  render: CreatomateRender,
): Promise<FinishResult> {
  if (row.status === "ready") return "already_ready";

  if (render.status === "failed") {
    console.error("shortform: render failed", render.id, render.error_message);
    await admin.from("shortforms").update({ status: "failed", error_code: "render_failed" }).eq("id", row.id);
    return "failed";
  }
  if (render.status !== "succeeded" || !render.url) return "pending";

  const videoPath = `${row.user_id}/${row.id}.mp4`;
  const thumbnailPath = `${row.user_id}/${row.id}.jpg`;
  try {
    const video = await download(render.url);
    const up = await admin.storage.from(SHORTFORMS_BUCKET).upload(videoPath, video, {
      contentType: "video/mp4",
      upsert: true,
    });
    if (up.error) throw up.error;

    let thumbnail: string | null = null;
    if (render.snapshot_url) {
      try {
        const image = await download(render.snapshot_url);
        const t = await admin.storage.from(SHORTFORMS_BUCKET).upload(thumbnailPath, image, {
          contentType: "image/jpeg",
          upsert: true,
        });
        if (t.error) throw t.error;
        thumbnail = thumbnailPath;
      } catch (err) {
        // A missing thumbnail must not block publishing the video.
        console.warn("shortform: thumbnail skipped", err);
      }
    }

    const { error } = await admin
      .from("shortforms")
      .update({
        status: "ready",
        video_path: videoPath,
        thumbnail_path: thumbnail,
        published_at: new Date().toISOString(),
        error_code: null,
      })
      .eq("id", row.id);
    if (error) throw error;
    return "ready";
  } catch (err) {
    console.error("shortform: storing the video failed", err);
    await admin.from("shortforms").update({ status: "failed", error_code: "store_failed" }).eq("id", row.id);
    throw new StoreError(String(err));
  }
}
