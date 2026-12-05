import type { Classification } from "./classify";
import type { LeadStatus, SourceState } from "./settings";
export type TgSource = {
  id: number; username: string; title: string; state: SourceState; review: "needs_review" | "orders" | "ads";
  found_query: string | null; found_url: string | null; engine: string | null; snippet: string;
  score: number; chat_id: string | null; mode: string; reason: string | null; checked_at: number;
  participants_count: number | null; history_ready: number; history_synced_at: number;
  selection_state: "pending" | "observing" | "approved" | "rejected" | "blocked" | "manual";
  selection_reason: string | null; selection_manual: number; selection_account_id: number | null;
  observed_seconds: number; observation_tick_at: number; evaluated_at: number;
  quality_metrics: string | null; sample_cursor: number; sample_ready: number;
  sample_stream_id: string | null; backfill_cursor: number | null;
};
export type TgLead = {
  id: number; chat_id: string; message_id: number; source_username: string; text: string;
  published_at: string; edited_at: string | null; author_username: string | null;
  author_user_id: string | null; author_name: string | null; review: "lead" | "spam" | null;
  kind: Classification["kind"]; classification: Classification; status: LeadStatus; note: string;
  stale: boolean;
};
export type MonitorStatus = {
  sourceStatsVersion?: number;
  windowHours?: number;
  lastSeq?: number;
  streamId?: string | null;
  accountId: number | null; enabled: boolean; online: boolean; retryAt: number;
  sources: { username: string; enabled: boolean; chatId: number | null; title: string; mode: string; reason: string | null; checkedAt: number; participantsCount?: number | null; historyReady?: boolean; historySyncedAt?: number }[];
};
export type MonitorMessage = { seq: number; chatId: string; messageId: number; sourceUsername: string; text: string; publishedAt: string; editedAt: string | null; authorUsername: string | null; authorId?: string | null; authorName?: string | null };
export type MonitorFeed = { accountId: number | null; streamId?: string | null; items: MonitorMessage[]; nextCursor: number };
