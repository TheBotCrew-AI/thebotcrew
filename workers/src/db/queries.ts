/**
 * Typed DB access for the agent runtime.
 *
 * Reads: tenant config + conversation history (our store, not GHL).
 * Writes: the existing app_log_* RPCs (app_log_message recreated in 0005;
 *         the rest unchanged).
 */

import { getSupabase } from './client.js';
import type { AiProvider, Channel, ConversationMessage, ConversationStatus, FollowUpKind, QuietHours, TenantContext } from '../core/types.js';
import { asLeadStage, type LeadStage } from '../core/lead-stage.js';
import { isLegacyPoolKey } from '../core/followup-playbook.js';
import type { MediaAsset } from '../core/media-assets.js';
import { DEMO_REMINDER_ROLE } from '../core/types.js';
import { clampToActiveHours, DEFAULT_QUIET_HOURS } from '../core/active-hours.js';
import type { TokenUsage } from '../core/llm-usage.js';
import type { AppointmentLogRow } from './appointment-active.js';
import { capiChannelFor, parseMetaCapi, type CapiIdentity } from '../meta/capi-config.js';
import type { GhlTokenResponse } from '../ghl/oauth.js';
import type {
  ActionableHold,
  BookingHoldRow,
  BotEventType,
  ClaimedHold,
  ClaimedHoldReminder,
  CreateBookingHoldParams,
  DueFollowUp,
  SettledHold,
  EnqueueCapiEventParams,
  LogAppointmentParams,
  LogEventParams,
  LogMessageParams,
  LogMessageResult,
  MessageRow,
  OAuthTokenRow,
  PendingCapiEvent,
  PendingDelivery,
  TenantConfigRow,
  TenantRow,
  UpsertHumanAgentParams,
  ClaimedInfoGapExtraction,
  FinalizableInfoGapRun,
  InfoGapExtractionRow,
  InfoGapRow,
  InfoGapTenantRow,
  UnansweredPendingInfo,
  UpsertInfoGapParams,
} from './types.js';

function fail(scope: string, error: { message: string } | null): void {
  if (error) {
    throw new Error(`[db:${scope}] ${error.message}`);
  }
}

/**
 * Resolve a tenant + its config from the GHL location id. Joins from
 * tenant_config up to its (one-to-one) tenants row. Returns null when the
 * location is unknown or the tenant is inactive.
 */
export async function loadTenantConfig(ghlLocationId: string): Promise<TenantContext | null> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('tenant_config')
    .select(
      'business_name, timezone, tone, services, hours, calendars, faq, enabled_roles, prompt_overrides, ai_provider, ai_model, ai_key_ref, awaiting_human_tag, pending_info_tag, follow_up_tiers, follow_up_cadence, follow_up_angles, follow_up_rounds, follow_up_playbook, quiet_hours, booking_horizon_days, booking_min_notice_days, human_pause_minutes, variant_ttl_days, enabled_channels, test_contact_ids, trigger_keywords, demo_on_keywords, demo_off_keywords, demo_prompt_overrides, keyword_variants, prompt_variants, demo_sessions_enabled, meta_capi, lead_timezone_enabled, interest_tags, segment_tags, zone_catalog, objection_catalog, funnel_tags, book_unconfirmed, booking_payment, prime_time,' +
        'tenants!inner(id, client_id, ghl_location_id, is_active)',
    )
    .eq('tenants.ghl_location_id', ghlLocationId)
    .eq('tenants.is_active', true)
    .maybeSingle();
  fail('loadTenantConfig', error);
  if (!data) return null;

  const row = data as unknown as TenantConfigRow & { tenants: TenantRow };
  const t = row.tenants;
  const validChannels: Channel[] = ['whatsapp', 'instagram', 'facebook'];
  return {
    tenantId: t.id,
    clientId: t.client_id,
    ghlLocationId: t.ghl_location_id,
    enabledRoles: row.enabled_roles ?? [],
    // null stays null (silent); otherwise keep only recognized channels.
    enabledChannels: row.enabled_channels
      ? row.enabled_channels.filter((c): c is Channel => validChannels.includes(c as Channel))
      : null,
    testContactIds: row.test_contact_ids ?? null,
    triggerKeywords: row.trigger_keywords ?? null,
    demoOnKeywords: row.demo_on_keywords ?? null,
    demoOffKeywords: row.demo_off_keywords ?? null,
    keywordVariants: parseKeywordVariants(row.keyword_variants),
    awaitingHumanTag: row.awaiting_human_tag?.trim() ? row.awaiting_human_tag.trim() : null,
    pendingInfoTag: row.pending_info_tag?.trim() ? row.pending_info_tag.trim() : null,
    demoSessionsEnabled: row.demo_sessions_enabled === true,
    metaCapi: parseMetaCapi(row.meta_capi),
    config: {
      businessName: row.business_name,
      timezone: row.timezone,
      tone: row.tone,
      services: row.services,
      hours: row.hours,
      calendars: row.calendars,
      faq: row.faq,
      promptOverrides: row.prompt_overrides,
      demoPromptOverrides: row.demo_prompt_overrides ?? null,
      promptVariants: row.prompt_variants ?? null,
      provider: (row.ai_provider as AiProvider) ?? undefined,
      model: row.ai_model ?? undefined,
      followUpCadence: Array.isArray(row.follow_up_cadence)
        ? (row.follow_up_cadence as unknown[]).filter((n): n is number => typeof n === 'number' && n > 0)
        : null,
      followUpAngles: Array.isArray(row.follow_up_angles)
        ? (row.follow_up_angles as unknown[]).filter((s): s is string => typeof s === 'string' && s.length > 0)
        : null,
      followUpRounds: parseFollowUpRounds(row.follow_up_rounds),
      followUpPlaybook: row.follow_up_playbook ?? null,
      quietHours: parseQuietHours(row.quiet_hours),
      bookingHorizonDays:
        typeof row.booking_horizon_days === 'number' && row.booking_horizon_days > 0
          ? row.booking_horizon_days
          : null,
      bookingMinNoticeDays:
        typeof row.booking_min_notice_days === 'number' && row.booking_min_notice_days > 0
          ? row.booking_min_notice_days
          : null,
      humanPauseMinutes:
        typeof row.human_pause_minutes === 'number' && row.human_pause_minutes > 0
          ? row.human_pause_minutes
          : null,
      variantTtlDays:
        typeof row.variant_ttl_days === 'number' && row.variant_ttl_days > 0
          ? row.variant_ttl_days
          : null,
      aiKeyRef: row.ai_key_ref?.trim() ? row.ai_key_ref.trim() : null,
      leadTimezoneEnabled: row.lead_timezone_enabled === true,
      interestTags: row.interest_tags === true,
      segmentTags: row.segment_tags === true,
      zoneCatalog: row.zone_catalog ?? null,
      objectionCatalog: row.objection_catalog ?? null,
      funnelTags: row.funnel_tags ?? null,
      bookUnconfirmed: row.book_unconfirmed === true,
      bookingPayment: row.booking_payment ?? null,
      primeTime: row.prime_time ?? null,
    },
  };
}

/** The GHL location id for a tenant. Used by contact-merge recovery (which searches
 *  contacts within a location) when only the tenantId is in scope. Returns undefined if
 *  the tenant is unknown. */
export async function getTenantGhlLocationId(tenantId: string): Promise<string | undefined> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('tenants')
    .select('ghl_location_id')
    .eq('id', tenantId)
    .maybeSingle();
  fail('getTenantGhlLocationId', error);
  return (data as { ghl_location_id?: string } | null)?.ghl_location_id ?? undefined;
}

/** Sanitize keyword_variants jsonb: keep only non-empty string→string entries; anything else → null. */
function parseKeywordVariants(raw: unknown): Record<string, string> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k.trim().length > 0 && typeof v === 'string' && v.trim().length > 0) out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Parse follow_up_rounds jsonb (0049): an array of cadence arrays for rounds 1+.
 * The distinction that matters: a stored `[]` must survive as `[]` (the tenant
 * opted OUT of extra rounds), while anything malformed falls back to null (the
 * platform default taper). Inner values keep only positive numbers; a round
 * that ends up empty is dropped (an empty cadence can never fire).
 */
function parseFollowUpRounds(raw: unknown): number[][] | null {
  if (!Array.isArray(raw)) return null;
  return raw
    .filter(Array.isArray)
    .map((r) => (r as unknown[]).filter((n): n is number => typeof n === 'number' && n > 0))
    .filter((r) => r.length > 0);
}

/** Validate the stored quiet_hours jsonb; anything malformed falls back to null (platform default). */
function parseQuietHours(raw: unknown): QuietHours | null {
  if (!raw || typeof raw !== 'object') return null;
  const { start, end } = raw as { start?: unknown; end?: unknown };
  const valid = (h: unknown): h is number => typeof h === 'number' && Number.isInteger(h) && h >= 0 && h <= 23;
  return valid(start) && valid(end) ? { start, end } : null;
}

/**
 * Load the most recent messages for a conversation (chronological order) from
 * OUR store, to rebuild the agent's history. Empty-content rows are skipped.
 * `sinceTs` (ISO) restricts to messages at/after that time — used for a clean
 * demo start so the persona doesn't inherit pre-demo history.
 */
export async function loadRecentMessages(
  conversationId: string,
  limit = 20,
  sinceTs?: string,
): Promise<ConversationMessage[]> {
  const supabase = getSupabase();
  let query = supabase
    .from('messages')
    .select('direction, sender_type, content, agent_role, human_agent_id, model, sent_at')
    .eq('conversation_id', conversationId);
  if (sinceTs) query = query.gte('sent_at', sinceTs);
  const { data, error } = await query.order('sent_at', { ascending: false }).limit(limit);
  fail('loadRecentMessages', error);

  const rows = (data ?? []) as MessageRow[];
  return rows
    .reverse()
    .filter((r) => (r.content ?? '').length > 0)
    .map((r) => ({
      direction: r.direction,
      senderType: r.sender_type,
      content: r.content ?? '',
      agentRole: r.agent_role ?? undefined,
      humanAgentId: r.human_agent_id ?? undefined,
      model: r.model ?? undefined,
      sentAt: r.sent_at,
    }));
}

/**
 * Upsert the conversation + insert one message.
 * Returns null conversationId/messageId when an inbound message with the same
 * ghl_message_id was already processed (duplicate webhook) — callers must abort.
 * Outbound bot messages get delivery_status='pending'; messageId is needed for
 * markDelivered() once GHL confirms receipt.
 */
export async function logMessage(params: LogMessageParams): Promise<LogMessageResult> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_log_message', params);
  fail('logMessage', error);
  const result = data as { conversation_id: string; message_id: string } | null;
  return {
    conversationId: result?.conversation_id ?? null,
    messageId: result?.message_id ?? null,
  };
}

/** Mark an outbound bot message as delivered. Fire-and-forget safe. */
export async function markDelivered(messageId: string): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase.rpc('app_mark_delivered', { p_message_id: messageId });
  fail('markDelivered', error);
}

/** The conversation's persona: active role + when the CURRENT persona took over
 *  (clean-start history for demo AND for the closer after a demo ends) + the
 *  campaign prompt variant pinned at activation (first-touch sticky). */
export interface ConversationPersona {
  activeRole: string | null;
  /** When the current persona took over (0038). null = no persona change ever. */
  roleStartedAt: string | null;
  /** Legacy demo-only stamp (0029); read as a fallback for rows written pre-0038. */
  demoStartedAt: string | null;
  promptVariant: string | null;
  /** How many reactivation rounds this lead has already consumed (0049). Picks
   *  the cadence shape at arming time; `>= totalRounds(config)` = never arm again. */
  reactivationRound: number;
  /** The lead's IANA zone (0057), or null when unknown. See core/lead-timezone.ts. */
  leadTimezone: string | null;
  /** How far the lead got (0067); null until the first turn records it. */
  stage: LeadStage | null;
  /** The configured service the lead asked about (0067 persists the 0058 pick). */
  interest: string | null;
}

/** Read the conversation's persona (null activeRole = normal front-desk; 'demo' = demo persona). */
export async function getConversationPersona(conversationId: string): Promise<ConversationPersona> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('conversations')
    .select('active_role, role_started_at, demo_started_at, prompt_variant, reactivation_round, lead_timezone, stage, interest')
    .eq('id', conversationId)
    .maybeSingle();
  fail('getConversationPersona', error);
  const row = data as {
    active_role: string | null;
    role_started_at: string | null;
    demo_started_at: string | null;
    prompt_variant: string | null;
    reactivation_round: number | null;
    lead_timezone: string | null;
    stage?: string | null;
    interest?: string | null;
  } | null;
  return {
    activeRole: row?.active_role ?? null,
    roleStartedAt: row?.role_started_at ?? null,
    demoStartedAt: row?.demo_started_at ?? null,
    promptVariant: row?.prompt_variant ?? null,
    reactivationRound: row?.reactivation_round ?? 0,
    leadTimezone: row?.lead_timezone ?? null,
    stage: asLeadStage(row?.stage),
    interest: row?.interest ?? null,
  };
}

// ── Demo sessions (0038): budgeted per-lead self-demos (the lead-magnet funnel) ──

/** A demo session's simulated (never-real) booking. */
export interface SimulatedBooking {
  startTime: string;
  serviceName: string;
  label: string;
}

export interface ActiveDemoSession {
  id: string;
  activatedAt: string;
  expiresAt: string;
  messageBudget: number;
  personaVersion: number;
  leadData: Record<string, unknown>;
  /** The generated persona, overlaid onto demoPromptOverrides at turn time. */
  promptOverrides: unknown;
  simulatedBooking: SimulatedBooking | null;
}

/** The conversation's most recent demo session whatever its status — the closer
 *  persona rebuilds its handoff context from this on every post-demo turn. */
export async function getLatestDemoSession(
  ghlConversationId: string,
): Promise<{
  leadData: Record<string, unknown>;
  endReason: string | null;
  endedAt: string | null;
  booked: boolean;
} | null> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('demo_sessions')
    .select('lead_data, end_reason, ended_at, simulated_booking')
    .eq('ghl_conversation_id', ghlConversationId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  fail('getLatestDemoSession', error);
  if (!data) return null;
  const row = data as {
    lead_data: Record<string, unknown> | null;
    end_reason: string | null;
    ended_at: string | null;
    simulated_booking: unknown;
  };
  return {
    leadData: row.lead_data ?? {},
    endReason: row.end_reason,
    endedAt: row.ended_at,
    booked: row.simulated_booking != null,
  };
}

/** The conversation's ACTIVE demo session, or null (manual keyword demos have none). */
export async function getActiveDemoSession(ghlConversationId: string): Promise<ActiveDemoSession | null> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('demo_sessions')
    .select('id, activated_at, expires_at, message_budget, persona_version, lead_data, prompt_overrides, simulated_booking')
    .eq('ghl_conversation_id', ghlConversationId)
    .eq('status', 'active')
    .maybeSingle();
  fail('getActiveDemoSession', error);
  if (!data) return null;
  const row = data as {
    id: string;
    activated_at: string;
    expires_at: string;
    message_budget: number;
    persona_version: number;
    lead_data: Record<string, unknown> | null;
    prompt_overrides: unknown;
    simulated_booking: SimulatedBooking | null;
  };
  return {
    id: row.id,
    activatedAt: row.activated_at,
    expiresAt: row.expires_at,
    messageBudget: row.message_budget,
    personaVersion: row.persona_version,
    leadData: row.lead_data ?? {},
    promptOverrides: row.prompt_overrides,
    simulatedBooking: row.simulated_booking ?? null,
  };
}

/** Create a session + flip the conversation into demo, atomically (app_create_demo_session).
 *  A running session is replaced, not errored. Returns the new session id. */
export async function createDemoSession(params: {
  ghlConversationId: string;
  leadData: Record<string, unknown>;
  promptOverrides: unknown;
  messageBudget: number;
  expiresMinutes: number;
  personaVersion?: number;
}): Promise<string> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_create_demo_session', {
    p_ghl_conversation_id: params.ghlConversationId,
    p_lead_data: params.leadData,
    p_prompt_overrides: params.promptOverrides,
    p_message_budget: params.messageBudget,
    p_expires_minutes: params.expiresMinutes,
    p_persona_version: params.personaVersion ?? 1,
  });
  fail('createDemoSession', error);
  if (typeof data !== 'string') throw new Error('[db:createDemoSession] RPC returned no session id');
  return data;
}

/** End a session + flip the conversation back to the normal persona, atomically. */
export async function endDemoSession(
  sessionId: string,
  reason: 'exhausted' | 'expired' | 'closed' | 'booked',
): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase.rpc('app_end_demo_session', {
    p_session_id: sessionId,
    p_reason: reason,
  });
  fail('endDemoSession', error);
}

/** Bot messages logged since a timestamp — the demo budget meter (counts the
 *  message PARTS the lead actually received; self-healing, no counter drift). */
export async function countBotMessagesSince(conversationId: string, sinceTs: string): Promise<number> {
  const supabase = getSupabase();
  const { count, error } = await supabase
    .from('messages')
    .select('id', { count: 'exact', head: true })
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'bot')
    .gte('sent_at', sinceTs)
    // Demo reminders are OUR bookkeeping, not the demo talking, and the budget is
    // only 7 messages — counting three reminders against it would silently cost the
    // lead almost half of what they came to see. `.or` rather than `.neq` because a
    // PostgREST neq also drops NULL agent_role rows, which are real demo replies.
    .or(`agent_role.is.null,agent_role.neq.${DEMO_REMINDER_ROLE}`);
  fail('countBotMessagesSince', error);
  return count ?? 0;
}

/**
 * Dedup recovery: is the conversation's latest message a lead message that never got a
 * turn scheduled? Called when GHL retries a webhook we already stored — normally a harmless
 * duplicate, but also what a retry looks like after our first attempt persisted the inbound
 * and died before `scheduleTurn`. The signal is the absence of a `turn_scheduled` event at or
 * after the message, NOT the message's age: the old 60-second minimum threw away exactly the
 * retry that could have saved the message (2026-08-27, The Bot Crew: GHL retried 18 s after
 * the first request died, and the retry was dropped as "too fresh"). A turn that IS scheduled
 * or already running has its event, so the retry still stays out of its way.
 */
export async function findUnansweredInbound(
  ghlConversationId: string,
): Promise<{ conversationId: string; messageId: string } | null> {
  const supabase = getSupabase();
  const { data: conv, error: convErr } = await supabase
    .from('conversations')
    .select('id')
    .eq('ghl_conversation_id', ghlConversationId)
    .maybeSingle();
  fail('findUnansweredInbound:conversation', convErr);
  const conversationId = (conv as { id?: string } | null)?.id;
  if (!conversationId) return null;

  const { data, error } = await supabase
    .from('messages')
    .select('id, sender_type, sent_at')
    .eq('conversation_id', conversationId)
    .order('sent_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  fail('findUnansweredInbound:message', error);
  const row = data as { id: string; sender_type: string; sent_at: string } | null;
  if (!row || row.sender_type !== 'lead') return null;

  const { data: scheduled, error: evErr } = await supabase
    .from('bot_events')
    .select('id')
    .eq('conversation_id', conversationId)
    .eq('event_type', 'turn_scheduled')
    .gte('created_at', row.sent_at)
    .limit(1)
    .maybeSingle();
  fail('findUnansweredInbound:turn_scheduled', evErr);
  if (scheduled) return null;
  return { conversationId, messageId: row.id };
}

/** Timestamp of the first inbound after `afterTs` (the demo budget's real start: the
 *  lead's first in-character message, so the startDemo announcement isn't charged). */
export async function firstInboundAfter(conversationId: string, afterTs: string): Promise<string | null> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('messages')
    .select('sent_at')
    .eq('conversation_id', conversationId)
    .eq('direction', 'inbound')
    .gt('sent_at', afterTs)
    .order('sent_at', { ascending: true })
    .limit(1)
    .maybeSingle();
  fail('firstInboundAfter', error);
  return (data as { sent_at?: string } | null)?.sent_at ?? null;
}

/** Store/clear the session's simulated booking (demo bookings never touch GHL). */
export async function setSimulatedBooking(sessionId: string, booking: SimulatedBooking | null): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase
    .from('demo_sessions')
    .update({ simulated_booking: booking })
    .eq('id', sessionId);
  fail('setSimulatedBooking', error);
}

/**
 * Campaign variant assignment (app_set_prompt_variant). Returns true only when THIS call
 * changed the pin — callers log variant_assigned then. Without `force`, first-touch sticky:
 * a re-match on a pinned conversation is a no-op (false). With `force` (a `repin: true`
 * variant, 0072) the pin is replaced and the reactivation round reset — unless the thread
 * already carries that same variant, which is also a no-op.
 */
export async function setPromptVariant(ghlConversationId: string, variant: string, force = false): Promise<boolean> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_set_prompt_variant', {
    p_ghl_conversation_id: ghlConversationId,
    p_variant: variant,
    p_force: force,
  });
  fail('setPromptVariant', error);
  return data === true;
}

/**
 * Clear a pin the lead's silence outgrew (app_expire_prompt_variant, 0072). Measured
 * against the latest inbound BEFORE `messageId`; returns the variant it cleared, or null
 * when nothing expired. A null TTL short-circuits without a round trip.
 */
export async function expirePromptVariant(
  conversationId: string,
  messageId: string,
  ttlDays: number | null,
): Promise<string | null> {
  if (!ttlDays) return null;
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_expire_prompt_variant', {
    p_conversation_id: conversationId,
    p_message_id: messageId,
    p_ttl_days: ttlDays,
  });
  fail('expirePromptVariant', error);
  return typeof data === 'string' && data ? data : null;
}

/**
 * The lead's timezone (0057, app_set_lead_timezone). Precedence is the RPC's:
 * a 'phone' guess only fills an empty column, the lead's own word ('lead')
 * overwrites. Returns true when the row was written.
 */
export async function setLeadTimezone(
  ghlConversationId: string,
  timezone: string,
  source: 'phone' | 'lead',
): Promise<boolean> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_set_lead_timezone', {
    p_ghl_conversation_id: ghlConversationId,
    p_timezone: timezone,
    p_source: source,
  });
  fail('setLeadTimezone', error);
  return data === true;
}

/**
 * The lead's stage (0067, app_set_conversation_stage). The RPC only writes a HIGHER
 * stage (NULL < NI < I < A < C), so a turn with fewer signals can't demote a lead.
 * Returns whether it wrote and the stage it replaced.
 */
export async function setConversationStage(
  ghlConversationId: string,
  stage: 'NI' | 'I' | 'A' | 'C',
  source: 'rules' | 'llm',
): Promise<{ written: boolean; from: string | null }> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_set_conversation_stage', {
    p_ghl_conversation_id: ghlConversationId,
    p_stage: stage,
    p_source: source,
  });
  fail('setConversationStage', error);
  const row = (data ?? {}) as { written?: boolean; from?: string | null };
  return { written: row.written === true, from: row.from ?? null };
}

/** Persist the classifier's interest pick on the conversation (0067); last non-null wins. */
export async function setConversationInterest(ghlConversationId: string, interest: string): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase.rpc('app_set_conversation_interest', {
    p_ghl_conversation_id: ghlConversationId,
    p_interest: interest,
  });
  fail('setConversationInterest', error);
}

/** Whether a bot event of this type was ever logged on the conversation (internal uuid). */
export async function hasBotEvent(conversationId: string, eventType: BotEventType): Promise<boolean> {
  const supabase = getSupabase();
  const { count, error } = await supabase
    .from('bot_events')
    .select('id', { count: 'exact', head: true })
    .eq('conversation_id', conversationId)
    .eq('event_type', eventType);
  fail('hasBotEvent', error);
  return (count ?? 0) > 0;
}

/** Whether an event of this type was logged on the conversation BEFORE `before` (ISO instant). */
export async function hasBotEventBefore(conversationId: string, eventType: BotEventType, before: string): Promise<boolean> {
  const supabase = getSupabase();
  const { count, error } = await supabase
    .from('bot_events')
    .select('id', { count: 'exact', head: true })
    .eq('conversation_id', conversationId)
    .eq('event_type', eventType)
    .lt('created_at', before);
  fail('hasBotEventBefore', error);
  return (count ?? 0) > 0;
}

/** Persist a corrected GHL contact id on a conversation (after a merge re-resolve on send). */
export async function updateConversationContact(ghlConversationId: string, ghlContactId: string): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase
    .from('conversations')
    .update({ ghl_contact_id: ghlContactId })
    .eq('ghl_conversation_id', ghlConversationId);
  fail('updateConversationContact', error);
}

/** Persist the contact's merge keys (phone/email) on a conversation so a later send can
 *  re-resolve a merged-away contact. Only writes keys that are provided and non-empty —
 *  never clobbers a stored value with null. No-op when nothing to write. */
export async function setConversationContactKeys(
  ghlConversationId: string,
  keys: { phone?: string | null; email?: string | null },
): Promise<void> {
  const patch: { contact_phone?: string; contact_email?: string } = {};
  if (keys.phone) patch.contact_phone = keys.phone;
  if (keys.email) patch.contact_email = keys.email;
  if (Object.keys(patch).length === 0) return;
  const supabase = getSupabase();
  const { error } = await supabase
    .from('conversations')
    .update(patch)
    .eq('ghl_conversation_id', ghlConversationId);
  fail('setConversationContactKeys', error);
}

/** Read a conversation's stored contact merge keys (phone/email). Both may be null. */
export async function getConversationContactKeys(
  ghlConversationId: string,
): Promise<{ phone: string | null; email: string | null }> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('conversations')
    .select('contact_phone, contact_email')
    .eq('ghl_conversation_id', ghlConversationId)
    .maybeSingle();
  fail('getConversationContactKeys', error);
  const row = data as { contact_phone: string | null; contact_email: string | null } | null;
  return { phone: row?.contact_phone ?? null, email: row?.contact_email ?? null };
}

/**
 * Persist the Meta attribution captured from the GHL contact (0048/0056): the
 * channel's matching key in `capi_match_key` and the raw snapshot. First-touch
 * sticky: only writes while the key is still NULL, so a re-capture on turn 2 (or
 * a later ad click) never rewrites which click gets credited. WhatsApp is
 * dual-written into `ctwa_clid` for the 0056 contract window. Fire-and-forget safe.
 */
export async function setConversationAttribution(
  ghlConversationId: string,
  args: { identity: CapiIdentity; attribution: unknown },
): Promise<void> {
  const supabase = getSupabase();
  const patch: Record<string, unknown> = { capi_match_key: args.identity.key, attribution: args.attribution ?? null };
  if (args.identity.channel === 'whatsapp') patch.ctwa_clid = args.identity.key;
  const { error } = await supabase
    .from('conversations')
    .update(patch)
    .eq('ghl_conversation_id', ghlConversationId)
    .is('capi_match_key', null);
  fail('setConversationAttribution', error);
}

/**
 * The conversation's stored CAPI identity (channel + matching key); null when there
 * is none (a WhatsApp lead that didn't come from a CTWA ad). Rows captured before
 * 0056 only have `ctwa_clid` — read as WhatsApp.
 */
export async function getConversationCapiIdentity(ghlConversationId: string): Promise<CapiIdentity | null> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('conversations')
    .select('channel, capi_match_key, ctwa_clid')
    .eq('ghl_conversation_id', ghlConversationId)
    .maybeSingle();
  fail('getConversationCapiIdentity', error);
  const row = data as { channel: Channel; capi_match_key: string | null; ctwa_clid: string | null } | null;
  if (!row) return null;
  if (row.capi_match_key) return { channel: capiChannelFor(row.channel), key: row.capi_match_key };
  if (row.ctwa_clid) return { channel: 'whatsapp', key: row.ctwa_clid };
  return null;
}

/** Switch a conversation's persona. Pass null to return it to the normal front-desk agent. */
export async function setActiveRole(ghlConversationId: string, activeRole: string | null): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase.rpc('app_set_active_role', {
    p_ghl_conversation_id: ghlConversationId,
    p_active_role: activeRole,
  });
  fail('setActiveRole', error);
}

/**
 * Store the GHL-assigned message ID on a bot outbound message.
 * Called right after sendMessage() returns so the outbound webhook echo
 * can be identified and ignored by isBotMessageById().
 */
export async function setGhlMessageId(messageId: string, ghlMessageId: string): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase
    .from('messages')
    .update({ ghl_message_id: ghlMessageId })
    .eq('id', messageId);
  fail('setGhlMessageId', error);
}

/**
 * Replace a message's content (0046). Used to swap the "[nota de voz]" placeholder for
 * the real transcription, so every later turn reads plain text instead of a marker.
 */
export async function setMessageContent(messageId: string, content: string): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase.rpc('app_set_message_content', {
    p_message_id: messageId,
    p_content: content,
  });
  fail('setMessageContent', error);
}

/**
 * The other inbound media rows of the last half hour — the earlier messages of a burst.
 *
 * The DO coalesces a rapid burst into ONE turn for the LAST message, and the turn used to
 * resolve only that message's media, so the first two of three photos sent ten seconds
 * apart stayed "[imagen]" for good (a voice note, "[nota de voz]"). The caller decides
 * which rows are still unresolved — that reading needs the attachment classifier, which
 * lives with the webhook parser, not here.
 */
export async function recentInboundAttachments(
  conversationId: string,
  excludeMessageId: string,
  limit = 5,
): Promise<Array<{ id: string; content: string; attachments: string[] }>> {
  const supabase = getSupabase();
  const since = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const { data, error } = await supabase
    .from('messages')
    .select('id, content, attachments')
    .eq('conversation_id', conversationId)
    .eq('direction', 'inbound')
    .not('attachments', 'is', null)
    .gte('sent_at', since)
    .order('sent_at', { ascending: false })
    .limit(limit + 1);
  fail('recentInboundAttachments', error);
  const rows = (data ?? []) as Array<{ id: string; content: string | null; attachments: string[] | null }>;
  return rows
    .filter((r) => r.id !== excludeMessageId && Array.isArray(r.attachments) && r.attachments.length > 0)
    .map((r) => ({ id: r.id, content: r.content ?? '', attachments: r.attachments as string[] }))
    .slice(0, limit)
    .reverse();
}

/** Mark an outbound bot message as permanently failed (retries exhausted). */
export async function markDeliveryFailed(messageId: string): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase.rpc('app_mark_delivery_failed', { p_message_id: messageId });
  fail('markDeliveryFailed', error);
}

/** Increment the retry counter for a message before each cron retry attempt. */
export async function incrementRetryCount(messageId: string): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase.rpc('app_increment_retry_count', { p_message_id: messageId });
  fail('incrementRetryCount', error);
}

/** Load outbound bot messages pending delivery (>30s old, <3 cron retries). */
export async function loadPendingDeliveries(limit = 20): Promise<PendingDelivery[]> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_load_pending_deliveries', { p_limit: limit });
  fail('loadPendingDeliveries', error);
  type Row = {
    message_id: string;
    content: string;
    channel: string;
    ghl_conversation_id: string;
    ghl_contact_id: string;
    contact_phone: string | null;
    tenant_id: string;
    retry_count: number;
  };
  return ((data ?? []) as Row[]).map((r) => ({
    messageId: r.message_id,
    content: r.content,
    channel: r.channel,
    ghlConversationId: r.ghl_conversation_id,
    ghlContactId: r.ghl_contact_id,
    contactPhone: r.contact_phone,
    tenantId: r.tenant_id,
    retryCount: r.retry_count,
  }));
}

/** Idempotent CAPI enqueue (0048). Returns true only when THIS call inserted the row. */
export async function enqueueCapiEvent(params: EnqueueCapiEventParams): Promise<boolean> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_enqueue_capi_event', params);
  fail('enqueueCapiEvent', error);
  return data === true;
}

/** Pending CAPI events (attempts < 3), oldest first, with each tenant's LIVE meta_capi. */
export async function loadPendingCapiEvents(limit = 20): Promise<PendingCapiEvent[]> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_load_pending_capi_events', { p_limit: limit });
  fail('loadPendingCapiEvents', error);
  type Row = {
    id: string;
    client_id: string;
    ghl_conversation_id: string;
    kind: string;
    event_name: string;
    event_id: string;
    event_time: string;
    payload: PendingCapiEvent['payload'];
    attempts: number;
    last_error: string | null;
    created_at: string;
    tenant_id: string;
    meta_capi: unknown;
  };
  return ((data ?? []) as Row[]).map((r) => ({
    id: r.id,
    clientId: r.client_id,
    ghlConversationId: r.ghl_conversation_id,
    kind: r.kind,
    eventName: r.event_name,
    eventId: r.event_id,
    eventTime: r.event_time,
    payload: r.payload,
    attempts: r.attempts,
    lastError: r.last_error,
    createdAt: r.created_at,
    tenantId: r.tenant_id,
    metaCapi: r.meta_capi,
  }));
}

/** Transition a CAPI queue row; 'pending' + an error parks it with a diagnostic (logged once). */
export async function markCapiEvent(
  id: string,
  status: 'pending' | 'sent' | 'failed',
  errorMsg: string | null = null,
): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase.rpc('app_mark_capi_event', {
    p_id: id,
    p_status: status,
    p_error: errorMsg,
  });
  fail('markCapiEvent', error);
}

/** Increment a CAPI row's attempt counter before each send attempt. */
export async function incrementCapiAttempts(id: string): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase.rpc('app_increment_capi_attempts', { p_id: id });
  fail('incrementCapiAttempts', error);
}

/** Record an appointment action (booked / rescheduled / cancelled). Returns appt uuid. */
export async function logAppointment(params: LogAppointmentParams): Promise<{ appointmentId: string }> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_log_appointment', params);
  fail('logAppointment', error);
  return { appointmentId: data as string };
}

/**
 * The contact's recent appointment EVENT LOG, newest-first — feed for
 * `soonestUpcomingAppointment` (appointment-active.ts), which collapses it into
 * "the lead's next appointment". Kept raw here so the collapse stays pure and
 * unit-testable. Joined via the row's conversation, same as loadLatestAppointment.
 */
export async function loadAppointmentLog(
  clientId: string,
  ghlContactId: string,
  limit = 50,
): Promise<AppointmentLogRow[]> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('appointments')
    .select('ghl_appointment_id, appointment_datetime, service_type, action, created_at, conversations!inner(ghl_contact_id)')
    .eq('client_id', clientId)
    .eq('conversations.ghl_contact_id', ghlContactId)
    .not('ghl_appointment_id', 'is', null)
    .order('created_at', { ascending: false })
    .limit(limit);
  fail('loadAppointmentLog', error);
  return ((data ?? []) as unknown as Array<{
    ghl_appointment_id: string;
    appointment_datetime: string | null;
    service_type: string | null;
    action: string;
    created_at: string;
  }>).map((r) => ({
    ghlAppointmentId: r.ghl_appointment_id,
    appointmentDatetime: r.appointment_datetime,
    serviceType: r.service_type,
    action: r.action,
    createdAt: r.created_at,
  }));
}

/**
 * Has this GHL appointment already been logged with this action? The dedup key
 * for the workflow appointment webhook (0049 follow-up): GHL workflows fire for
 * bot bookings too, and workflow deliveries retry — id+action makes both no-ops.
 */
export async function appointmentActionLogged(
  clientId: string,
  ghlAppointmentId: string,
  action: string,
): Promise<boolean> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('appointments')
    .select('id')
    .eq('client_id', clientId)
    .eq('ghl_appointment_id', ghlAppointmentId)
    .eq('action', action)
    .limit(1)
    .maybeSingle();
  fail('appointmentActionLogged', error);
  return data != null;
}

/**
 * The contact's most recent conversation — the same fuzzy rule
 * app_log_appointment uses to attach an appointment row, so callers acting on
 * "the conversation this booking belongs to" stay consistent with the store.
 */
export async function getLatestConversationByContact(
  clientId: string,
  ghlContactId: string,
): Promise<{ id: string; ghlConversationId: string } | null> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('conversations')
    .select('id, ghl_conversation_id')
    .eq('client_id', clientId)
    .eq('ghl_contact_id', ghlContactId)
    .order('last_message_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  fail('getLatestConversationByContact', error);
  const row = data as { id: string; ghl_conversation_id: string } | null;
  return row ? { id: row.id, ghlConversationId: row.ghl_conversation_id } : null;
}

/** The contact's most recent conversation with what a send needs: its channel and phone. */
export async function getContactSendTarget(
  clientId: string,
  ghlContactId: string,
): Promise<{ ghlConversationId: string; channel: string | null; contactPhone: string | null } | null> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('conversations')
    .select('ghl_conversation_id, channel, contact_phone')
    .eq('client_id', clientId)
    .eq('ghl_contact_id', ghlContactId)
    .order('last_message_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  fail('getContactSendTarget', error);
  const row = data as { ghl_conversation_id: string; channel: string | null; contact_phone: string | null } | null;
  return row ? { ghlConversationId: row.ghl_conversation_id, channel: row.channel, contactPhone: row.contact_phone } : null;
}

/** Record a value event (lead_qualified, out_of_hours_handled, …). Returns event uuid. */
export async function logEvent(params: LogEventParams): Promise<{ eventId: string }> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_log_event', params);
  fail('logEvent', error);
  return { eventId: data as string };
}

/**
 * Fire-and-forget token accounting — one row per model call, never throws.
 *
 * This is what answers "how much does each client cost us": the provider
 * dashboard only gives coarse daily totals per project, while these rows give
 * cost per conversation, per role and per lead. Failures are swallowed on
 * purpose — losing a usage row is a reporting gap, blocking a turn is an outage.
 */
export async function logLlmUsage(params: {
  clientId: string;
  ghlConversationId: string | null;
  callKind: string;
  provider: AiProvider;
  model: string;
  usage: TokenUsage;
  keySource: string;
}): Promise<void> {
  try {
    const supabase = getSupabase();
    const { error } = await supabase.rpc('app_log_llm_usage', {
      p_client_id: params.clientId,
      p_ghl_conversation_id: params.ghlConversationId,
      p_call_kind: params.callKind,
      p_provider: params.provider,
      p_model: params.model,
      p_input_tokens: params.usage.inputTokens,
      p_output_tokens: params.usage.outputTokens,
      p_cached_input_tokens: params.usage.cachedInputTokens,
      p_key_source: params.keySource,
    });
    fail('logLlmUsage', error);
  } catch (err) {
    console.error('[logLlmUsage] failed:', err instanceof Error ? err.message : String(err));
  }
}

/**
 * Fire-and-forget error logger — writes to bot_events, never throws.
 * Use in catch blocks so observability failures never mask the original error.
 */
export function logError(
  clientId: string,
  ghlConversationId: string,
  type: 'agent_error' | 'delivery_error' | 'db_error',
  metadata: Record<string, unknown>,
): void {
  logEvent({
    p_client_id: clientId,
    p_ghl_conversation_id: ghlConversationId,
    p_event_type: type,
    p_metadata: metadata,
  }).catch((err) => {
    console.error('[logError] failed to write error event:', err instanceof Error ? err.message : String(err));
  });
}

/** Mark a conversation as handed off to a human (pauses the AI for that thread). */
export async function setHandoff(ghlConversationId: string): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase.rpc('app_set_handoff', {
    p_ghl_conversation_id: ghlConversationId,
  });
  fail('setHandoff', error);
}

/**
 * Tag-driven kill switch: set (off=true) or clear (off=false) handed_off for
 * every conversation belonging to a GHL contact. Contact-scoped because the
 * GHL ContactTagUpdate webhook carries no conversationId. Returns the number of
 * conversations whose status actually changed.
 */
export async function setBotOffByContact(ghlContactId: string, off: boolean): Promise<number> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_set_bot_off_by_contact', {
    p_ghl_contact_id: ghlContactId,
    p_off: off,
  });
  fail('setBotOffByContact', error);
  return (data as number | null) ?? 0;
}

/**
 * Contact-scoped awaiting-human toggle, driven by the tenant's GHL tag.
 *
 * Mirrors `setBotOffByContact`: the tag is the operational source of truth, so the
 * person clearing it — the real "I've handled this" action — is what returns the
 * conversation to `active` and makes follow-ups available again. Returns how many
 * conversations changed (0 when it was already in that state, so the bot adding the
 * tag itself doesn't loop). Never overrides handed_off or opted_out: stronger signals.
 */
export async function setAwaitingHumanByContact(
  ghlContactId: string,
  awaiting: boolean,
): Promise<number> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_set_awaiting_human_by_contact', {
    p_ghl_contact_id: ghlContactId,
    p_awaiting: awaiting,
  });
  fail('setAwaitingHumanByContact', error);
  return (data as number | null) ?? 0;
}

/**
 * Undo an opt-out for a contact (0045). Clear-only: there is no `set` direction,
 * because adding the tag must never opt anyone out — the lead and the classifier
 * own that call, an operator only owns reversing a wrong one.
 *
 * Returns how many conversations changed; 0 when there was nothing opted out,
 * which is what keeps the bot's own tag write from looping (this only ever runs
 * on the tag's ABSENCE). Rows in `handed_off` are untouched — stronger signal.
 */
export async function clearOptedOutByContact(ghlContactId: string): Promise<number> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_clear_opted_out_by_contact', {
    p_ghl_contact_id: ghlContactId,
  });
  fail('clearOptedOutByContact', error);
  return (data as number | null) ?? 0;
}

/**
 * Stamp when a contact opted out of GHL's marketing campaigns (0051).
 *
 * Write-once: the RPC only fills rows where the column is still NULL, so calling
 * it on every webhook is safe and a re-opt-out keeps the original date. Returns
 * how many conversations were stamped — 0 is the ordinary answer once the date is
 * already there, and also what a contact who never messaged the bot returns
 * (no rows to stamp; see the migration's scope caveat).
 *
 * Records only. Nothing in the Worker reads the column; the campaigns this
 * consent governs are sent by GHL, not by us.
 */
export async function setMarketingOptOutByContact(ghlContactId: string): Promise<number> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_set_marketing_opt_out_by_contact', {
    p_ghl_contact_id: ghlContactId,
  });
  fail('setMarketingOptOutByContact', error);
  return (data as number | null) ?? 0;
}

/**
 * Whether a funnel step (0074) was already applied for this appointment+status — the
 * key is a bot_events row, not an `appointments` row, so showed/noshow never inflate
 * the booked counts. `scheduled` covers booked+confirmed, which GHL fires separately.
 */
export async function appointmentStatusLogged(clientId: string, ghlAppointmentId: string, status: string): Promise<boolean> {
  const supabase = getSupabase();
  const { count, error } = await supabase
    .from('bot_events')
    .select('id', { count: 'exact', head: true })
    .eq('client_id', clientId)
    .eq('event_type', 'appointment_status')
    .contains('metadata', { appointmentId: ghlAppointmentId, status });
  fail('appointmentStatusLogged', error);
  return (count ?? 0) > 0;
}

/**
 * Mirror the `no-promos` contact tag (0073) onto the contact's conversations, both
 * directions: present → true, absent → false. Returns how many rows changed; 0 on the
 * repeat webhooks GHL sends for every other tag edit.
 */
export async function setNoPromosByContact(ghlContactId: string, on: boolean): Promise<number> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_set_no_promos_by_contact', {
    p_ghl_contact_id: ghlContactId,
    p_on: on,
  });
  fail('setNoPromosByContact', error);
  return (data as number | null) ?? 0;
}

/** Whether the conversation's contact said no to promotions (0073). The follow-up runner's
 *  send-time gate; unknown row → false (a missing row is not consent). */
export async function isNoPromos(conversationId: string): Promise<boolean> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('conversations')
    .select('no_promos')
    .eq('id', conversationId)
    .maybeSingle();
  fail('isNoPromos', error);
  return (data as { no_promos: boolean | null } | null)?.no_promos === true;
}

/**
 * Observability event (run outcome, suppression, …). Never throws — swallows its
 * own errors. AWAIT it in request handlers: on Cloudflare a detached promise is
 * killed once the response is sent (no waitUntil in the route), so fire-and-forget
 * would silently drop the event.
 * Pass an empty ghlConversationId for contact-level events with no conversation.
 */
export async function logBotEvent(
  clientId: string,
  ghlConversationId: string,
  eventType: BotEventType,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  try {
    await logEvent({
      p_client_id: clientId,
      p_ghl_conversation_id: ghlConversationId,
      p_event_type: eventType,
      p_metadata: metadata,
    });
  } catch (err) {
    console.error('[logBotEvent] failed to write event:', err instanceof Error ? err.message : String(err));
  }
}

/** Upsert a tenant's GHL OAuth tokens (insert on first install, update on refresh). */
export async function upsertOAuthToken(tenantId: string, tokens: GhlTokenResponse): Promise<void> {
  const supabase = getSupabase();
  const expiresAt = new Date(Date.now() + tokens.expires_in * 1000).toISOString();
  const { error } = await supabase.from('ghl_oauth_tokens').upsert(
    {
      tenant_id: tenantId,
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      expires_at: expiresAt,
      token_type: tokens.token_type,
      scope: tokens.scope,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'tenant_id' },
  );
  fail('upsertOAuthToken', error);
}

/** Fetch the stored OAuth tokens for a tenant, or null if not yet installed. */
export async function getOAuthToken(tenantId: string): Promise<OAuthTokenRow | null> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('ghl_oauth_tokens')
    .select('access_token, refresh_token, expires_at, token_type')
    .eq('tenant_id', tenantId)
    .maybeSingle();
  fail('getOAuthToken', error);
  return (data as OAuthTokenRow | null);
}

/**
 * Returns true when messageId is still the last inbound message logged for
 * this conversation. Used by the debounce gate: if another message arrived
 * during the delay, this returns false and the caller should skip the agent run.
 */
export async function isLatestInboundMessage(
  conversationId: string,
  messageId: string,
): Promise<boolean> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('conversations')
    .select('last_inbound_message_id')
    .eq('id', conversationId)
    .maybeSingle();
  fail('isLatestInboundMessage', error);
  return (data as { last_inbound_message_id: string | null } | null)?.last_inbound_message_id === messageId;
}

/**
 * Undo what courtesy inbounds did since `since` (0071): the nudges they cancelled go back
 * to pending at their original time, and a conversation they reactivated returns to its
 * previous status. Called when the courtesy gate keeps the turn silent.
 */
export async function restoreAfterCourtesy(
  conversationId: string,
  since: string,
): Promise<{ followUps: number; status: string | null }> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_restore_after_courtesy', {
    p_conversation_id: conversationId,
    p_since: since,
  });
  fail('restoreAfterCourtesy', error);
  const r = (data ?? {}) as { followUps?: number; status?: string | null };
  return { followUps: r.followUps ?? 0, status: r.status ?? null };
}

/** Cancel all pending follow-ups for a conversation. Call on every inbound message. */
export async function cancelFollowUps(conversationId: string): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase.rpc('app_cancel_follow_ups', {
    p_conversation_id: conversationId,
  });
  fail('cancelFollowUps', error);
}

/**
 * Schedule a follow-up for a conversation. Returns the new follow-up id, or null
 * if the conversation is not active (the RPC no-ops for non-active conversations).
 *
 * The send time is `now + delayMinutes`, clamped out of the tenant's quiet window
 * (DND) so reactivation messages never fire overnight — a time that lands in the
 * window is pushed forward to when it ends (e.g. 08:00 local).
 */
export async function scheduleFollowUp(
  conversationId: string,
  tier: number,
  delayMinutes: number,
  timezone: string,
  quietHours?: QuietHours | null,
  kind: FollowUpKind = 'cadence',
  round = 0,
  stage: LeadStage | null = null,
): Promise<string | null> {
  const base = new Date(Date.now() + delayMinutes * 60_000);
  const scheduledFor = clampToActiveHours(base, timezone, quietHours ?? DEFAULT_QUIET_HOURS);
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_schedule_follow_up', {
    p_conversation_id: conversationId,
    p_tier: tier,
    p_scheduled_for: scheduledFor.toISOString(),
    p_kind: kind,
    p_round: round,
    p_stage: stage,
  });
  fail('scheduleFollowUp', error);
  return (data as string | null) ?? null;
}

/**
 * Last check before a nudge goes out: claim the row for sending, or refuse.
 *
 * Returns false when the lead came back while we were generating — either the
 * inbound already cancelled the row, or it landed so recently that only the
 * last-inbound comparison catches it. Either way the nudge must be dropped: it
 * would answer a message the lead has already moved past, which is exactly the
 * collision seen on 2026-07-31 (inbound 15:29:06 → nudge 15:29:14).
 *
 * The atomicity is the point. Reading the status and then sending would just
 * move the race a few milliseconds later; this claims and checks in one
 * statement, so only one of {cancel, send} can win.
 */
export async function commitFollowUpSend(
  followUpId: string,
  lastInboundMessageId: string | null,
): Promise<boolean> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_commit_follow_up_send', {
    p_follow_up_id: followUpId,
    p_last_inbound_id: lastInboundMessageId,
  });
  fail('commitFollowUpSend', error);
  return (data as string | null) != null;
}

/**
 * How many demo reminders this conversation has already been SENT — the demo
 * ladder's cursor, mirroring loadSentAngleIndexes for the angle pool.
 *
 * Counting sent rows (not scheduled ones) is what makes the ladder survive an
 * active lead: every inbound cancels the pending nudge and the next turn re-arms
 * rung N+1, so someone who keeps playing with the demo simply never climbs it.
 * Resetting to rung 1 instead would mean reminder #2 — the one that explains how
 * to close the demo — is never reached.
 */
export async function countSentDemoReminders(conversationId: string): Promise<number> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_count_sent_demo_reminders', {
    p_conversation_id: conversationId,
  });
  fail('countSentDemoReminders', error);
  return (data as number | null) ?? 0;
}

/** Load follow-ups that are due and ready to be sent. */
export async function loadDueFollowUps(limit = 20): Promise<DueFollowUp[]> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_load_due_follow_ups', { p_limit: limit });
  fail('loadDueFollowUps', error);
  type Row = {
    follow_up_id: string;
    conversation_id: string;
    ghl_conversation_id: string;
    ghl_contact_id: string;
    contact_phone: string | null;
    channel: string;
    tier: number;
    ghl_location_id: string;
    kind: string | null;
    last_inbound_message_id: string | null;
    round: number | null;
    stage?: string | null;
  };
  return ((data ?? []) as Row[]).map((r) => ({
    followUpId: r.follow_up_id,
    conversationId: r.conversation_id,
    ghlConversationId: r.ghl_conversation_id,
    ghlContactId: r.ghl_contact_id,
    contactPhone: r.contact_phone,
    channel: r.channel,
    tier: r.tier,
    ghlLocationId: r.ghl_location_id,
    // Defensive default: a row written before 0042 (or by an older Worker) has no
    // kind, and 'cadence' is the behaviour it was scheduled under.
    kind: r.kind === 'demo' ? 'demo' : 'cadence',
    lastInboundMessageId: r.last_inbound_message_id ?? null,
    // Same defensive default for 0049: no round = scheduled under round 0.
    round: typeof r.round === 'number' ? r.round : 0,
    stage: asLeadStage(r.stage),
  }));
}

/**
 * Cheap, non-atomic pre-flight: is this claimed row still ours to send?
 *
 * Not a substitute for `commitFollowUpSend` — it exists purely to bail out
 * BEFORE the LLM call in the common case (the lead's inbound already ran
 * `app_cancel_follow_ups`), so an abort costs a read instead of a generation.
 * The atomic gate right before the send is what actually decides.
 */
export async function getFollowUpStatus(followUpId: string): Promise<string | null> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('follow_ups')
    .select('status')
    .eq('id', followUpId)
    .maybeSingle();
  fail('getFollowUpStatus', error);
  return (data as { status: string } | null)?.status ?? null;
}

/**
 * Wipe the lead's ghost history after a real conversion (0049). Called
 * fire-and-forget by the booking tool: while they hold an upcoming appointment
 * the gate keeps every nudge off anyway, so the reset only takes effect once the
 * last appointment has passed — a returning customer starts pursuit at round 0.
 */
export async function resetReactivationRound(ghlConversationId: string): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase.rpc('app_reset_reactivation_round', {
    p_ghl_conversation_id: ghlConversationId,
  });
  fail('resetReactivationRound', error);
}

/** Mark a follow-up as successfully sent. `anglePool` names the pool `angleIndex`
 *  indexes into (0068) — the cursor is per pool. */
export async function markFollowUpSent(
  followUpId: string,
  angleIndex: number | null = null,
  anglePool: string | null = null,
  step: string | null = null,
): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase.rpc('app_mark_follow_up_sent', {
    p_follow_up_id: followUpId,
    p_angle_index: angleIndex,
    p_angle_pool: anglePool,
    p_step: step,
  });
  fail('markFollowUpSent', error);
}

/**
 * Sequence cursor (0070): the cover marks of the nudges already SENT on this
 * conversation, in send order. Cancelled/failed rows never count.
 */
export async function loadSentSteps(conversationId: string): Promise<string[]> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('follow_ups')
    .select('step')
    .eq('conversation_id', conversationId)
    .eq('status', 'sent')
    .not('step', 'is', null)
    .order('sent_at', { ascending: true });
  fail('loadSentSteps', error);
  return ((data ?? []) as { step: string | null }[])
    .map((r) => r.step)
    .filter((s): s is string => typeof s === 'string' && s.length > 0);
}

/**
 * Every attachment URL already sent OUT on this conversation (a nudge's file, a
 * front-desk send) — so a sequence step never re-sends a file the lead has.
 */
export async function loadOutboundAttachmentUrls(conversationId: string): Promise<string[]> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('messages')
    .select('attachments')
    .eq('conversation_id', conversationId)
    .eq('direction', 'outbound')
    .not('attachments', 'is', null);
  fail('loadOutboundAttachmentUrls', error);
  const urls: string[] = [];
  for (const row of (data ?? []) as { attachments: unknown }[]) {
    if (!Array.isArray(row.attachments)) continue;
    for (const u of row.attachments) if (typeof u === 'string' && u) urls.push(u);
  }
  return urls;
}

/**
 * Angle-pool cursor for a conversation: the indices of pool angles already SENT.
 * Drives non-repeating angle selection — cancelled/undelivered follow-ups never
 * count, so an angle scheduled but not delivered stays available. Free-formed
 * nudges (angle_index NULL) occupy no pool slot and are excluded.
 */
export async function loadSentAngleIndexes(conversationId: string, poolKey = 'tenant'): Promise<number[]> {
  const supabase = getSupabase();
  // Per pool (0068): an index only means something inside the pool it was picked from.
  // Rows written before 0068 carry NULL and belong to the legacy (tenant/variant) pool.
  let query = supabase
    .from('follow_ups')
    .select('angle_index')
    .eq('conversation_id', conversationId)
    .eq('status', 'sent')
    .not('angle_index', 'is', null);
  query = isLegacyPoolKey(poolKey)
    ? query.or(`angle_pool.is.null,angle_pool.eq.${poolKey}`)
    : query.eq('angle_pool', poolKey);
  const { data, error } = await query;
  fail('loadSentAngleIndexes', error);
  return ((data ?? []) as { angle_index: number | null }[])
    .map((r) => r.angle_index)
    .filter((n): n is number => typeof n === 'number');
}

/**
 * The files a tenant's playbook angles may deliver (0069), active rows only.
 * Config read-layer, like loadTenantConfig: no RPC. A read error returns [] —
 * a nudge without its file is a text nudge, not a missed one.
 */
export async function loadMediaAssets(clientId: string): Promise<MediaAsset[]> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('media_assets')
    .select('slot, kind, url, name, interest')
    .eq('client_id', clientId)
    .eq('active', true);
  if (error) {
    console.error('[db] loadMediaAssets failed:', error.message);
    return [];
  }
  return ((data ?? []) as Array<{ slot: string; kind: string; url: string; name: string; interest: string | null }>)
    .filter((r) => r.kind === 'image' || r.kind === 'document')
    .map((r) => ({ slot: r.slot, kind: r.kind as MediaAsset['kind'], url: r.url, name: r.name, interest: r.interest ?? null }));
}

/** Mark a follow-up as permanently failed. */
export async function markFollowUpFailed(followUpId: string): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase.rpc('app_mark_follow_up_failed', { p_follow_up_id: followUpId });
  fail('markFollowUpFailed', error);
}

/**
 * Update conversation status and atomically cancel any pending follow-ups.
 * Called by the front-desk updateConversationStatus tool.
 *
 * Returns false when the RPC refused the change (0044): the conversation is in
 * `awaiting_human` and the caller tried to write `standby`/`completed` — the two
 * reactivable states, i.e. the ones that would let the next inbound re-arm the
 * cadence for a lead who is still owed a human answer. Only removing the GHL tag
 * clears that state. **A false means: do not mirror a status tag onto the contact**,
 * or GHL ends up showing `bot-standby` on a lead still tagged `esperando-agenda`.
 *
 * Ordering note: the RPC returned `void` before 0044 and Supabase surfaces that as
 * `null`, which reads as false here. Apply the migration before deploying this.
 */
export async function updateConversationStatus(
  ghlConversationId: string,
  status: ConversationStatus,
): Promise<boolean> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_update_conversation_status', {
    p_ghl_conversation_id: ghlConversationId,
    p_status: status,
  });
  fail('updateConversationStatus', error);
  return data === true;
}

/**
 * Upsert a human agent by their GHL user id.
 * Fast path: ghl_user_id already in DB → update name/email and return id.
 * Slow path: insert new row (called after fetching from GHL Users API).
 * Returns the human_agents UUID.
 */
export async function upsertHumanAgent(params: UpsertHumanAgentParams): Promise<string> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_upsert_human_agent', params);
  fail('upsertHumanAgent', error);
  return data as string;
}

/** Look up a human_agents row by ghl_user_id. Returns null if not yet in our DB. */
export async function findHumanAgentByGhlId(ghlUserId: string): Promise<string | null> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('human_agents')
    .select('id')
    .eq('ghl_user_id', ghlUserId)
    .maybeSingle();
  fail('findHumanAgentByGhlId', error);
  return (data as { id: string } | null)?.id ?? null;
}

/**
 * Set or refresh the human-active timer for a conversation.
 * Called on every human agent outbound message — slides the window.
 */
export async function setHumanActive(ghlConversationId: string, minutes = 5): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase.rpc('app_set_human_active', {
    p_ghl_conversation_id: ghlConversationId,
    p_minutes: minutes,
  });
  fail('setHumanActive', error);
}

/**
 * Returns true if the bot should stay silent for this conversation:
 *   - manually handed off (permanent, until released), OR
 *   - human-active timer is still running (auto-expires after 5 min of no human messages).
 */
export async function isBotSuppressed(ghlConversationId: string): Promise<boolean> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_is_bot_suppressed', {
    p_ghl_conversation_id: ghlConversationId,
  });
  fail('isBotSuppressed', error);
  return Boolean(data);
}

/**
 * Trigger-keyword entry gate (atomic). Given whether the inbound matched a keyword,
 * returns the activation state for the conversation:
 *   'already'   → already activated earlier (proceed)
 *   'activated' → matched now, flag flipped (proceed, first time)
 *   'gated'     → no match and not yet activated (bot stays out)
 */
export async function botActivation(
  conversationId: string,
  matched: boolean,
): Promise<'already' | 'activated' | 'gated'> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_bot_activation', {
    p_conversation_id: conversationId,
    p_matched: matched,
  });
  fail('botActivation', error);
  return (data as 'already' | 'activated' | 'gated' | null) ?? 'gated';
}

/**
 * Returns true only if a HUMAN is actively handling the thread (sliding timer).
 * Unlike isBotSuppressed, this ignores `handed_off` — used for the post-generate
 * anti-double check so the agent's OWN self-handoff (which sets handed_off during
 * generation) doesn't suppress its own farewell message.
 */
/**
 * How many messages the conversation already has (by GHL conversation id).
 * Used to tell a cold-outreach opener (first message) from a mid-conversation
 * human takeover. 0 = brand-new conversation.
 */
export async function conversationMessageCount(ghlConversationId: string): Promise<number> {
  const supabase = getSupabase();
  const { count, error } = await supabase
    .from('messages')
    .select('id, conversations!inner(ghl_conversation_id)', { count: 'exact', head: true })
    .eq('conversations.ghl_conversation_id', ghlConversationId);
  fail('conversationMessageCount', error);
  return count ?? 0;
}

export async function isHumanActive(ghlConversationId: string): Promise<boolean> {
  return (await getHumanActiveUntil(ghlConversationId)) !== null;
}

/**
 * When the sliding human pause expires (ISO), or null when no pause is running. The
 * timestamp is what the DO re-arms its alarm to after a pause-suppressed turn; a
 * permanent mute (`handed_off`, `opted_out`) has no expiry and yields null.
 */
export async function getHumanActiveUntil(ghlConversationId: string): Promise<string | null> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('conversations')
    .select('human_active_until')
    .eq('ghl_conversation_id', ghlConversationId)
    .maybeSingle();
  fail('getHumanActiveUntil', error);
  const until = (data as { human_active_until: string | null } | null)?.human_active_until;
  return until != null && new Date(until).getTime() > Date.now() ? until : null;
}

/**
 * True when any outbound (human or bot) was sent after the given inbound message.
 * The resume gate's first check: a turn that wakes up after a human pause must not
 * answer a message somebody already answered. A NEWER inbound is a different case,
 * caught by `isLatestInboundMessage`.
 */
export async function hasReplyAfter(conversationId: string, messageId: string): Promise<boolean> {
  const supabase = getSupabase();
  const { data: msg, error: msgErr } = await supabase
    .from('messages')
    .select('sent_at')
    .eq('id', messageId)
    .maybeSingle();
  fail('hasReplyAfter:message', msgErr);
  const sentAt = (msg as { sent_at?: string } | null)?.sent_at;
  if (!sentAt) return false;

  const { count, error } = await supabase
    .from('messages')
    .select('id', { count: 'exact', head: true })
    .eq('conversation_id', conversationId)
    .eq('direction', 'outbound')
    .gt('sent_at', sentAt);
  fail('hasReplyAfter:outbound', error);
  return (count ?? 0) > 0;
}

/**
 * True once a run that had `messageId` in its history logged a reply — the `turn_answered`
 * event `runAgentTurn` writes right before sending (0060). This is the double-run guard's
 * key, and deliberately NOT "any outbound after the inbound" (`hasReplyAfter`): the previous
 * message's turn keeps generating while a new inbound lands, so its reply sits after the new
 * inbound without having seen it. That false positive dropped 22 lead messages in six days
 * (2026-08-28 → 09-02) as `run_superseded {reason:'already_answered'}`. A genuine double-run
 * (DO alarm + fallback, or DO + GHL-retry recovery) carries the SAME messageId, so the second
 * run still sees the first one's event. `hasReplyAfter` stays correct for the resume gate,
 * where the bot is paused and the only possible reply after the inbound is a human's.
 */
export async function wasAnsweredByRun(conversationId: string, messageId: string): Promise<boolean> {
  const supabase = getSupabase();
  const { count, error } = await supabase
    .from('bot_events')
    .select('id', { count: 'exact', head: true })
    .eq('conversation_id', conversationId)
    .eq('event_type', 'turn_answered')
    .eq('metadata->>messageId', messageId);
  fail('wasAnsweredByRun', error);
  return (count ?? 0) > 0;
}

/**
 * True once getAvailability released the prime-time slots to this conversation (0066): the
 * lead refused every off-peak option, so a restricted service may now book a prime slot.
 * Keyed by the GHL conversation id, like the event itself (app_log_event resolves the row).
 */
export async function wasPrimeTimeReleased(ghlConversationId: string): Promise<boolean> {
  const supabase = getSupabase();
  const { data: conv, error: convErr } = await supabase
    .from('conversations')
    .select('id')
    .eq('ghl_conversation_id', ghlConversationId)
    .maybeSingle();
  fail('wasPrimeTimeReleased:conversation', convErr);
  const conversationId = (conv as { id?: string } | null)?.id;
  if (!conversationId) return false;
  const { count, error } = await supabase
    .from('bot_events')
    .select('id', { count: 'exact', head: true })
    .eq('conversation_id', conversationId)
    .eq('event_type', 'prime_time_released');
  fail('wasPrimeTimeReleased', error);
  return (count ?? 0) > 0;
}

/**
 * True once `updateConversationStatus` ruled this conversation out with `motivo: 'no_es_lead'` —
 * the contact wrote to reach the owner, not to buy. The Meta CAPI path reads it so such a
 * conversation never becomes a conversion signal. Keyed by the GHL conversation id, like the
 * event itself.
 */
export async function wasFlaggedNotALead(ghlConversationId: string): Promise<boolean> {
  const supabase = getSupabase();
  const { data: conv, error: convErr } = await supabase
    .from('conversations')
    .select('id')
    .eq('ghl_conversation_id', ghlConversationId)
    .maybeSingle();
  fail('wasFlaggedNotALead:conversation', convErr);
  const conversationId = (conv as { id?: string } | null)?.id;
  if (!conversationId) return false;
  const { count, error } = await supabase
    .from('bot_events')
    .select('id', { count: 'exact', head: true })
    .eq('conversation_id', conversationId)
    .eq('event_type', 'lead_disqualified')
    .eq('metadata->>motivo', 'no_es_lead');
  fail('wasFlaggedNotALead', error);
  return (count ?? 0) > 0;
}

/**
 * Check if a GHL message ID belongs to a bot message in our DB.
 * Belt-and-suspenders guard in the outbound handler — primary filter is source==='api'.
 */
export async function isBotMessageById(ghlMessageId: string): Promise<boolean> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('messages')
    .select('sender_type')
    .eq('ghl_message_id', ghlMessageId)
    .maybeSingle();
  fail('isBotMessageById', error);
  return (data as { sender_type?: string } | null)?.sender_type === 'bot';
}

/**
 * Content-based echo guard: true if a bot message with this exact content was sent to
 * this conversation within the last `withinSeconds`. Backstop for our own outbound echo
 * when we couldn't capture its GHL message id (so isBotMessageById can't match it) — e.g.
 * a send GHL accepted but whose id we couldn't parse. Prevents that echo from being
 * mislabeled as a human takeover (which would wrongly pause the bot for 5 min).
 */
export async function isRecentBotEcho(
  ghlConversationId: string,
  content: string,
  withinSeconds = 90,
): Promise<boolean> {
  const supabase = getSupabase();
  const since = new Date(Date.now() - withinSeconds * 1000).toISOString();
  const { data, error } = await supabase
    .from('messages')
    .select('id, conversations!inner(ghl_conversation_id)')
    .eq('sender_type', 'bot')
    .eq('content', content)
    .gte('sent_at', since)
    .eq('conversations.ghl_conversation_id', ghlConversationId)
    .limit(1);
  fail('isRecentBotEcho', error);
  return Array.isArray(data) && data.length > 0;
}

/**
 * Reactivate a conversation to 'active' when the lead messages again.
 * Only fires if the conversation is in standby/completed/opted_out.
 */
export async function reactivateConversation(ghlConversationId: string): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase.rpc('app_reactivate_conversation', {
    p_ghl_conversation_id: ghlConversationId,
  });
  fail('reactivateConversation', error);
}

// ============================================================
// Info gaps (0054): the report queue + the escalation feed.
// ============================================================

/** Tenants with `info_gaps` set, with their last run (for the "due" decision). */
export async function loadInfoGapTenants(): Promise<InfoGapTenantRow[]> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_info_gap_tenants');
  fail('loadInfoGapTenants', error);
  type Row = {
    tenant_id: string; client_id: string; ghl_location_id: string; info_gaps: unknown;
    last_window_to: string | null; last_started_at: string | null; has_open_run: boolean;
  };
  return ((data ?? []) as Row[]).map((r) => ({
    tenantId: r.tenant_id,
    clientId: r.client_id,
    ghlLocationId: r.ghl_location_id,
    infoGaps: r.info_gaps,
    lastWindowTo: r.last_window_to,
    lastStartedAt: r.last_started_at,
    hasOpenRun: r.has_open_run === true,
  }));
}

/** How many conversations would qualify for a run over [from, to). */
export async function countInfoGapCandidates(clientId: string, fromIso: string, toIso: string): Promise<number> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_info_gap_candidates', {
    p_client_id: clientId,
    p_from: fromIso,
    p_to: toIso,
  });
  fail('countInfoGapCandidates', error);
  return ((data ?? []) as unknown[]).length;
}

/** Open a run and enqueue its candidates atomically. Returns the run id. */
export async function openInfoGapRun(
  tenantId: string,
  clientId: string,
  fromIso: string,
  toIso: string,
  limit = 60,
): Promise<string> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_open_info_gap_run', {
    p_tenant_id: tenantId,
    p_client_id: clientId,
    p_from: fromIso,
    p_to: toIso,
    p_limit: limit,
  });
  fail('openInfoGapRun', error);
  return data as string;
}

/** Claim up to `limit` pending extractions (pending → processing, attempts + 1). */
export async function claimInfoGapExtractions(limit = 5): Promise<ClaimedInfoGapExtraction[]> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_claim_info_gap_extractions', { p_limit: limit });
  fail('claimInfoGapExtractions', error);
  type Row = {
    id: string; run_id: string; tenant_id: string; client_id: string; conversation_id: string;
    ghl_conversation_id: string; reasons: string[] | null; attempts: number;
  };
  return ((data ?? []) as Row[]).map((r) => ({
    id: r.id,
    runId: r.run_id,
    tenantId: r.tenant_id,
    clientId: r.client_id,
    conversationId: r.conversation_id,
    ghlConversationId: r.ghl_conversation_id,
    reasons: r.reasons ?? [],
    attempts: r.attempts,
  }));
}

/** Finish one extraction: 'done' with its result, 'pending' to retry, 'failed' for good. */
export async function completeInfoGapExtraction(
  id: string,
  status: 'pending' | 'done' | 'failed',
  result: unknown = null,
  errorMsg: string | null = null,
): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase.rpc('app_complete_info_gap_extraction', {
    p_id: id,
    p_status: status,
    p_result: result,
    p_error: errorMsg,
  });
  fail('completeInfoGapExtraction', error);
}

/** Open runs whose queue has fully drained. */
export async function loadFinalizableInfoGapRuns(): Promise<FinalizableInfoGapRun[]> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_info_gap_finalizable_runs');
  fail('loadFinalizableInfoGapRuns', error);
  type Row = { id: string; tenant_id: string; client_id: string; window_from: string; window_to: string; candidates: number };
  return ((data ?? []) as Row[]).map((r) => ({
    id: r.id,
    tenantId: r.tenant_id,
    clientId: r.client_id,
    windowFrom: r.window_from,
    windowTo: r.window_to,
    candidates: r.candidates,
  }));
}

/** Every extraction of a run with the conversation's last activity (for first/last_seen). */
export async function loadInfoGapExtractions(runId: string): Promise<InfoGapExtractionRow[]> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('info_gap_extractions')
    .select('conversation_id, reasons, status, result, conversations(last_message_at)')
    .eq('run_id', runId);
  fail('loadInfoGapExtractions', error);
  type Row = {
    conversation_id: string; reasons: string[] | null; status: InfoGapExtractionRow['status']; result: unknown;
    conversations: { last_message_at: string | null } | { last_message_at: string | null }[] | null;
  };
  return ((data ?? []) as unknown as Row[]).map((r) => {
    const conv = Array.isArray(r.conversations) ? r.conversations[0] : r.conversations;
    return {
      conversationId: r.conversation_id,
      reasons: r.reasons ?? [],
      status: r.status,
      result: r.result,
      lastMessageAt: conv?.last_message_at ?? null,
    };
  });
}

/** Merge one extracted gap into the tenant's accumulated row; returns the row's status. */
export async function upsertInfoGap(p: UpsertInfoGapParams): Promise<'open' | 'closed' | 'dismissed'> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_upsert_info_gap', {
    p_tenant_id: p.tenantId,
    p_topic_key: p.topicKey,
    p_topic: p.topic,
    p_topic_label: p.topicLabel,
    p_target: p.target,
    p_question: p.question,
    p_human_answer: p.humanAnswer,
    p_suggested_text: p.suggestedText,
    p_seen_at: p.seenAt,
  });
  fail('upsertInfoGap', error);
  return (data as 'open' | 'closed' | 'dismissed' | null) ?? 'dismissed';
}

/** The tenant's accumulated gaps (open + closed; dismissed rows never surface). */
export async function loadInfoGaps(tenantId: string): Promise<InfoGapRow[]> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('info_gaps')
    .select('topic_key, topic, topic_label, status, target, occurrences, question_examples, human_answers, suggested_text, first_seen, last_seen')
    .eq('tenant_id', tenantId)
    .in('status', ['open', 'closed'])
    .order('occurrences', { ascending: false });
  fail('loadInfoGaps', error);
  type Row = {
    topic_key: string; topic: string; topic_label: string; status: InfoGapRow['status']; target: string;
    occurrences: number; question_examples: unknown; human_answers: unknown; suggested_text: string | null;
    first_seen: string; last_seen: string;
  };
  const strings = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : [];
  return ((data ?? []) as Row[]).map((r) => ({
    topicKey: r.topic_key,
    topic: r.topic,
    topicLabel: r.topic_label,
    status: r.status,
    target: r.target,
    occurrences: r.occurrences,
    questionExamples: strings(r.question_examples),
    humanAnswers: strings(r.human_answers),
    suggestedText: r.suggested_text,
    firstSeen: r.first_seen,
    lastSeen: r.last_seen,
  }));
}

export async function saveInfoGapReport(
  runId: string,
  tenantId: string,
  markdown: string,
  summary: Record<string, unknown>,
): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase
    .from('info_gap_reports')
    .insert({ run_id: runId, tenant_id: tenantId, markdown, summary });
  fail('saveInfoGapReport', error);
}

export async function finishInfoGapRun(
  runId: string,
  status: 'done' | 'failed',
  extracted: number,
  gapsFound: number,
): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase.rpc('app_finish_info_gap_run', {
    p_run_id: runId,
    p_status: status,
    p_extracted: extracted,
    p_gaps_found: gapsFound,
  });
  fail('finishInfoGapRun', error);
}

/** The tenant's per-tenant report key (0055). null when the tenant does not exist. */
export async function loadTenantReportKey(tenantId: string): Promise<string | null> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('tenant_config')
    .select('report_key')
    .eq('tenant_id', tenantId)
    .maybeSingle();
  fail('loadTenantReportKey', error);
  return (data as { report_key: string } | null)?.report_key ?? null;
}

/** A tenant's report: the newest one, or the one for `runId` when given. */
export async function loadLatestInfoGapReport(
  tenantId: string,
  runId?: string,
): Promise<{ runId: string; markdown: string; createdAt: string } | null> {
  const supabase = getSupabase();
  let query = supabase
    .from('info_gap_reports')
    .select('run_id, markdown, created_at')
    .eq('tenant_id', tenantId);
  if (runId) query = query.eq('run_id', runId);
  const { data, error } = await query.order('created_at', { ascending: false }).limit(1).maybeSingle();
  fail('loadLatestInfoGapReport', error);
  if (!data) return null;
  const r = data as { run_id: string; markdown: string; created_at: string };
  return { runId: r.run_id, markdown: r.markdown, createdAt: r.created_at };
}

/** The tenant's reports, newest first — the page's run navigation. */
export async function loadInfoGapReportRuns(
  tenantId: string,
  limit = 24,
): Promise<{ runId: string; createdAt: string }[]> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('info_gap_reports')
    .select('run_id, created_at')
    .eq('tenant_id', tenantId)
    .order('created_at', { ascending: false })
    .limit(limit);
  fail('loadInfoGapReportRuns', error);
  return ((data ?? []) as { run_id: string; created_at: string }[]).map((r) => ({ runId: r.run_id, createdAt: r.created_at }));
}

/** pending_info questions past the tenant's escalation window with no human reply since. */
export async function loadUnansweredPendingInfo(): Promise<UnansweredPendingInfo[]> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_unanswered_pending_info');
  fail('loadUnansweredPendingInfo', error);
  type Row = {
    tenant_id: string; client_id: string; conversation_id: string; ghl_conversation_id: string;
    ghl_contact_id: string; escalation_tag: string; question: string | null; flagged_at: string;
  };
  return ((data ?? []) as Row[]).map((r) => ({
    tenantId: r.tenant_id,
    clientId: r.client_id,
    conversationId: r.conversation_id,
    ghlConversationId: r.ghl_conversation_id,
    ghlContactId: r.ghl_contact_id,
    escalationTag: r.escalation_tag,
    question: r.question,
    flaggedAt: r.flagged_at,
  }));
}

/**
 * When the tenant's config last changed (tenant_config_history, 0039). The report uses
 * it to tell "the fact was loaded after the lead asked" from a real prompt bug. null when
 * the tenant has no history rows.
 */
export async function loadTenantConfigLastChange(tenantId: string): Promise<string | null> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('tenant_config_history')
    .select('changed_at')
    .eq('tenant_id', tenantId)
    .order('changed_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  fail('loadTenantConfigLastChange', error);
  return (data as { changed_at: string } | null)?.changed_at ?? null;
}

// ============================================================
// Paid confirmation — booking holds (0062)
// ============================================================

/** Insert the hold right after the GHL booking + Stripe session succeeded. Returns the hold id. */
export async function createBookingHold(params: CreateBookingHoldParams): Promise<string> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_create_booking_hold', params);
  fail('createBookingHold', error);
  return data as string;
}

/** The hold behind a GHL appointment, or null (no hold = the cita was not booked under the feature). */
export async function getBookingHold(ghlAppointmentId: string): Promise<BookingHoldRow | null> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('booking_holds')
    .select('id, ghl_appointment_id, stripe_session_id, checkout_url, amount_cents, currency, status, due_at, paid_at, short_code, stripe_account, created_at')
    .eq('ghl_appointment_id', ghlAppointmentId)
    .maybeSingle();
  fail('getBookingHold', error);
  if (!data) return null;
  const r = data as {
    id: string;
    ghl_appointment_id: string;
    stripe_session_id: string;
    checkout_url: string;
    amount_cents: number;
    currency: string;
    status: BookingHoldRow['status'];
    due_at: string;
    paid_at: string | null;
    short_code: string | null;
    stripe_account: string | null;
    created_at?: string;
  };
  return {
    id: r.id,
    ghlAppointmentId: r.ghl_appointment_id,
    stripeSessionId: r.stripe_session_id,
    checkoutUrl: r.checkout_url,
    amountCents: r.amount_cents,
    currency: r.currency,
    status: r.status,
    dueAt: r.due_at,
    paidAt: r.paid_at,
    shortCode: r.short_code,
    stripeAccount: r.stripe_account,
    ...(r.created_at ? { createdAt: r.created_at } : {}),
  };
}

type HoldRpcRow = {
  outcome?: string;
  id: string;
  client_id: string;
  ghl_conversation_id: string;
  ghl_contact_id: string;
  ghl_appointment_id: string;
  service_type: string | null;
  appointment_datetime: string | null;
  amount_cents: number;
  currency: string;
  checkout_url: string;
  stripe_session_id?: string;
  stripe_account?: string | null;
  short_code?: string | null;
  due_at: string;
  channel: string | null;
  contact_phone: string | null;
  ghl_location_id: string | null;
};

function mapActionableHold(r: HoldRpcRow): ActionableHold {
  return {
    id: r.id,
    clientId: r.client_id,
    ghlConversationId: r.ghl_conversation_id,
    ghlContactId: r.ghl_contact_id,
    ghlAppointmentId: r.ghl_appointment_id,
    serviceType: r.service_type,
    appointmentDatetime: r.appointment_datetime,
    amountCents: r.amount_cents,
    currency: r.currency,
    checkoutUrl: r.checkout_url,
    dueAt: r.due_at,
    channel: r.channel,
    contactPhone: r.contact_phone,
    ghlLocationId: r.ghl_location_id,
  };
}

/**
 * Settle a Stripe payment against its hold — ONE atomic decision in SQL:
 * pending → paid, expiring|expired → paid_late, anything else → null (already
 * settled or cancelled; a replayed webhook lands here and the caller ignores it).
 */
export async function settleHoldPayment(stripeSessionId: string, paymentIntent: string | null): Promise<SettledHold | null> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_settle_hold_payment', {
    p_stripe_session_id: stripeSessionId,
    p_payment_intent: paymentIntent,
  });
  fail('settleHoldPayment', error);
  const rows = (data ?? []) as HoldRpcRow[];
  const r = rows[0];
  if (!r || (r.outcome !== 'paid' && r.outcome !== 'paid_late')) return null;
  return { ...mapActionableHold(r), outcome: r.outcome };
}

/** Claim overdue pending holds (→ expiring, SKIP LOCKED) for the expiry cron. */
export async function claimExpiredHolds(limit = 20): Promise<ClaimedHold[]> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_claim_expired_holds', { p_limit: limit });
  fail('claimExpiredHolds', error);
  return ((data ?? []) as HoldRpcRow[]).map((r) => ({ ...mapActionableHold(r), stripeSessionId: r.stripe_session_id ?? '', stripeAccount: r.stripe_account ?? null }));
}

/**
 * Guarded transition (see 0062 §6). false = the row moved under us — typically a
 * payment won the race — and the caller must NOT act as if the transition happened.
 */
export async function finishHold(holdId: string, status: 'expired' | 'cancelled' | 'pending'): Promise<boolean> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_finish_hold', { p_id: holdId, p_status: status });
  fail('finishHold', error);
  return data === true;
}

/**
 * A reschedule keeps the hold; the mirrored appointment time changes and, when the new cita
 * is sooner than the deadline allows, the deadline is pulled in too (0063). false = no hold.
 */
export async function moveHold(
  ghlAppointmentId: string,
  appointmentDatetime: string,
  dueAt?: string,
  /** 0065: the recomputed reminder — a string to set it, null to clear it, undefined to keep it. */
  remindAt?: string | null,
): Promise<boolean> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_move_hold', {
    p_ghl_appointment_id: ghlAppointmentId,
    p_appointment_datetime: appointmentDatetime,
    ...(dueAt ? { p_due_at: dueAt } : {}),
    ...(remindAt ? { p_remind_at: remindAt } : {}),
    ...(remindAt === null ? { p_clear_reminder: true } : {}),
  });
  fail('moveHold', error);
  return data === true;
}

/** Claim the pending holds whose reminder is due (→ reminded_at = now(), SKIP LOCKED) for the 5-min cron (0065). */
export async function claimDueHoldReminders(limit = 20): Promise<ClaimedHoldReminder[]> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('app_claim_due_hold_reminders', { p_limit: limit });
  fail('claimDueHoldReminders', error);
  return ((data ?? []) as HoldRpcRow[]).map((r) => ({
    ...mapActionableHold(r),
    stripeSessionId: r.stripe_session_id ?? '',
    stripeAccount: r.stripe_account ?? null,
    shortCode: r.short_code ?? null,
  }));
}

/**
 * The hold behind a short payment link (0063), for the redirect route: only what the
 * route needs to decide between "go pay", "already paid" and "this expired".
 */
export async function getBookingHoldByShortCode(
  shortCode: string,
): Promise<{ status: BookingHoldRow['status']; checkoutUrl: string } | null> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('booking_holds')
    .select('status, checkout_url')
    .eq('short_code', shortCode)
    .maybeSingle();
  fail('getBookingHoldByShortCode', error);
  if (!data) return null;
  const r = data as { status: BookingHoldRow['status']; checkout_url: string };
  return { status: r.status, checkoutUrl: r.checkout_url };
}
