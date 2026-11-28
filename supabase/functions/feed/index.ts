// feed: one page of the TeachTok feed with signed video URLs.
//
// GET /feed?tab=recommended|popular|school|following&limit=10&offset=0
//
// Requires a signed-in user (verify_jwt = true). The page is read through the caller's own
// client (RLS + block filtering in get_teachtok_feed); only the signing of private Storage
// paths uses the service role.

import { AppError, jsonResponse, withErrorHandling } from "../_shared/errors.ts";
import { createAdminClient, createUserClient } from "../_shared/supabase.ts";

const TABS = ["recommended", "popular", "school", "following"] as const;
const BUCKET = "shortforms";
const SIGNED_URL_TTL_SEC = 60 * 60;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 30;

interface FeedRow {
  id: string;
  title: string;
  video_path: string | null;
  thumbnail_path: string | null;
  duration_sec: number | null;
  ai_generated: boolean;
  subject_name: string;
  unit_name: string | null;
  ai_student: string | null;
  author_id: string;
  author_nickname: string;
  author_avatar: string;
  like_count: number;
  comment_count: number;
  liked: boolean;
  saved: boolean;
  following: boolean;
  published_at: string;
}

function intParam(value: string | null, fallback: number, min: number, max: number): number {
  if (value === null) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new AppError(400, "invalid_request", "Invalid query parameter");
  }
  return n;
}

Deno.serve(withErrorHandling(async (req) => {
  if (req.method !== "GET") {
    throw new AppError(405, "method_not_allowed", "Use GET");
  }

  const url = new URL(req.url);
  const tab = url.searchParams.get("tab") ?? "recommended";
  if (!(TABS as readonly string[]).includes(tab)) {
    throw new AppError(400, "invalid_request", "Unknown tab");
  }
  const limit = intParam(url.searchParams.get("limit"), DEFAULT_LIMIT, 1, MAX_LIMIT);
  const offset = intParam(url.searchParams.get("offset"), 0, 0, 10_000);

  const supabase = createUserClient(req);
  const { data: userData, error: userError } = await supabase.auth.getUser();
  if (userError || !userData.user) {
    throw new AppError(401, "unauthorized", "Sign in required");
  }

  const { data, error } = await supabase.rpc("get_teachtok_feed", {
    p_tab: tab,
    p_limit: limit,
    p_offset: offset,
  });
  if (error) {
    console.error(`feed: rpc failed (${error.code})`);
    throw new AppError(500, "internal_error", "Failed to load feed");
  }
  const rows = (data ?? []) as FeedRow[];

  const admin = createAdminClient();
  const paths = rows.flatMap((r) => [r.video_path, r.thumbnail_path]).filter((p): p is string => !!p);
  const signed = new Map<string, string>();
  if (paths.length > 0) {
    const { data: urls, error: signError } = await admin.storage
      .from(BUCKET)
      .createSignedUrls(paths, SIGNED_URL_TTL_SEC);
    if (signError) {
      console.error("feed: signing failed");
      throw new AppError(500, "internal_error", "Failed to load feed");
    }
    for (const entry of urls ?? []) {
      if (entry.path && entry.signedUrl) signed.set(entry.path, entry.signedUrl);
    }
  }

  const items = rows.map((r) => ({
    id: r.id,
    title: r.title,
    video_url: r.video_path ? signed.get(r.video_path) ?? null : null,
    thumbnail_url: r.thumbnail_path ? signed.get(r.thumbnail_path) ?? null : null,
    duration_sec: r.duration_sec ?? 0,
    ai_generated: r.ai_generated,
    subject_name: r.subject_name,
    unit_name: r.unit_name,
    ai_student: r.ai_student,
    author: { id: r.author_id, nickname: r.author_nickname, avatar: r.author_avatar },
    like_count: r.like_count,
    comment_count: r.comment_count,
    viewer: { liked: r.liked, saved: r.saved, following: r.following },
    published_at: r.published_at,
  }));

  return jsonResponse({
    items,
    next_offset: items.length === limit ? offset + limit : null,
  });
}));
