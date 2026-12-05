# Onboarding a new tenant

> The full, no-exploration-needed procedure for putting a new client live.
> Everything here is data + a GHL install — **no code change, no redeploy**.
> Business rules the config feeds into live in [`business-logic.md`](business-logic.md).

## The URLs you always forget

The Worker lives on the account's `workers.dev` subdomain (`floral-credit-be7e`) for every
webhook and OAuth URL below. Since 2026-09-22 it ALSO answers on **`tbcpagos.com`** — the
payment domain (`WORKER_URL`): the short links the lead taps (`/p/<code>`) and Checkout's
return pages use it; nothing else should be pointed there.

| What | URL |
| --- | --- |
| Worker base | `https://thebotcrew-agents.floral-credit-be7e.workers.dev` |
| **GHL app install** | `<base>/oauth/ghl/install` |
| OAuth callback (GHL app config) | `<base>/oauth/callback` |
| InboundMessage webhook | `<base>/webhooks/ghl` |
| OutboundMessage webhook | `<base>/webhooks/ghl/outbound` |
| ContactTagUpdate webhook | `<base>/webhooks/ghl/tags` |

The subdomain is not stored in the repo. To re-derive it:
`curl -H "Authorization: Bearer $(grep -m1 '^oauth_token' ~/Library/Preferences/.wrangler/config/default.toml | sed 's/.*= *"//; s/"//')" \
 "https://api.cloudflare.com/client/v4/accounts/cc283929a3469ed5084692cc58bc0c16/workers/subdomain"`

Supabase project: **`ywkdlsfdxnqftbalglov`** (`thebotcrew`, us-east-2).

## Order of operations (it matters)

```
1. Seed DB (client → tenant → tenant_config)   ← silent: enabled_channels NULL
2. Install the GHL app on the subaccount        ← needs step 1 or it 404s
3. Read the tenant's real calendar IDs           ← needs step 2 (OAuth token)
4. Test with test_contact_ids
5. Go live: set enabled_channels
```

**Step 2 fails without step 1.** `/oauth/callback` resolves the tenant by
`locationId`; with no `tenants` row it returns `{"error":"unknown_location"}` and no
token is stored.

---

## 1. Seed the DB

One statement, transactional — if any part fails nothing is written. Replace the
bracketed values.

```sql
with c as (
  insert into clients (name, niche, country, is_active, active_since)
  values ('<Client Name>', '<niche>', 'MX', true, current_date)
  returning id
), t as (
  insert into tenants (client_id, ghl_location_id, is_active)
  select c.id, '<GHL locationId>', true from c
  returning id
)
insert into tenant_config (
  tenant_id, business_name, timezone, tone,
  services, hours, calendars, faq,
  enabled_roles, prompt_overrides,
  enabled_channels, test_contact_ids, trigger_keywords,
  booking_horizon_days, follow_up_cadence, follow_up_angles
)
select t.id,
  '<Business Name>', 'America/Tijuana', null,
  '[...]'::jsonb,    -- services
  '{...}'::jsonb,    -- hours
  '{}'::jsonb,       -- calendars — filled in step 3
  '[...]'::jsonb,    -- faq
  array['front-desk'],
  '{...}'::jsonb,    -- prompt_overrides
  null, null, null,  -- enabled_channels / test_contact_ids / trigger_keywords
  7,                 -- booking_horizon_days
  '[15,180,360,720]'::jsonb,
  '[...]'::jsonb     -- follow_up_angles
from t;
```

### Column gotchas

- `follow_up_cadence` and `follow_up_angles` are **`jsonb`**, not `text[]` — a bare
  `array[...]` literal fails with `42804`. `enabled_channels`, `test_contact_ids` and
  `trigger_keywords` *are* `text[]`. Easy to mix up; the error is loud, not silent.
- Use dollar-quoting (`$json$…$json$::jsonb`) for the prompt blobs. Prices like `$999`
  never collide with the `$json$` delimiter.
- `timezone` is an IANA name and drives every slot label (`America/Tijuana`,
  `America/Mexico_City`, …). Getting it wrong silently shifts every offered time.

### What each field actually does

| Field | Effect |
| --- | --- |
| `hours` | **Always rendered** into the prompt as `# Horario`, even when `prompt_overrides.offering` is set. |
| `services` | Rendered **only if** `prompt_overrides.offering` is absent — `offering` replaces that whole section. |
| `calendars` | `{ "<service name>": "<GHL calendar id>" }`. `getAvailability`/`bookAppointment` look up the **exact string** the model passes as `serviceName`. A miss returns "No hay un calendario configurado" and the bot cannot book. |
| `faq` | Fed to the `lookupFaq` tool, not inlined into the prompt. **When nothing overlaps the question, the tool returns the WHOLE FAQ**, so an entry is in front of the model on most turns anyway — a fact meant to be stated only when asked (Dr. Valdivia's free consulta) needs its answer self-conditioned ("Solo si el lead pregunta por…: …") plus a `houseRules` prohibition; a line in the flow alone measured 3/5 vs 4/5, i.e. nothing. |
| `booking_horizon_days` | Deterministically clamps `getAvailability`, and the prompt states the cutoff as a pre-computed date. `NULL` = no cap. |
| `booking_min_notice_days` | Near-side twin (0059): `1` = never today — `getAvailability` starts at local midnight of tomorrow, booking/rescheduling a same-day slot is refused (`too_soon`), and the prompt names the first bookable day. `NULL` = same-day allowed. Dr. Valdivia = 1. |
| `book_unconfirmed` | `false` (default): citas are created `confirmed`. `true` (0061): created — and left, on a reschedule — as `new`, i.e. **"No confirmada"** in the GHL calendar, so the tenant's confirmation workflow owns the flip to Confirmed (CONFIRMO). Only turn it on for a tenant that actually runs that workflow, and check first that their other GHL workflows don't filter on status = Confirmed. Dr. Valdivia = `true` (2026-09-08); everyone else `false`. See business-logic §5. |
| `booking_payment` | `NULL` (default): citas confirm on the lead's word. Set (0062) = the bot books `new`, sends a **Stripe Checkout link for the platform's account** and the cita confirms only when the lead pays; the 5-min cron cancels it after `hold_hours`. `'{"amount": 500, "hold_hours": 24, "deposit_note": "se descuenta del costo de tu consulta", "statement_suffix": "DR VALDIVIA"}'::jsonb` — `amount` in pesos, `services[].deposit` overrides per service, `statement_suffix` ≤ 22 chars (letters/digits/spaces). Needs the platform Stripe secrets set once (§9). See business-logic §5e. |
| `prime_time` | `NULL` (default): every service sees every slot. Set (0066) = the windows go first to paying services: `'{"windows": [{"days": ["mon","tue","wed","thu","fri"], "start": "17:00", "end": "20:00"}], "restricted_services": ["Valoración"]}'::jsonb` — `days` are `mon`…`sun`, times are `HH:MM` in the tenant's timezone, `restricted_services` are exact `services[].name`. A restricted lead is offered the off-peak slots first and gets a prime one only after saying none works (`prime_time_released` event); a malformed value logs and turns the feature off. See business-logic §5. |
| `quiet_hours` | `NULL` = platform default 21:00–08:00 local. |
| `lead_timezone_enabled` | `false` (default): times in `timezone`. `true`: times in the **lead's** zone (guessed from the WhatsApp area code, or stated by the lead), suffixed "hora de …" when it differs. **Only for remote services** (a video call) — for a walk-in business it shifts hours for anyone with an out-of-town number. See business-logic §5d. |
| `follow_up_rounds` | Cadences for reactivation **rounds 1+** (0049) as an array of arrays of minutes, e.g. `'[[360,1080],[960]]'::jsonb` — each time the lead ghosts again the next (shorter, softer) round runs, and past the last one pursuit stops for good. `NULL` = platform default taper (`[[360,1080],[960]]`); `[]` = round 0 only (one ghost cycle, then stop). Round 0 always runs `follow_up_cadence`. See business-logic §4.3. |
| `segment_tags` | `false` (default). `true` = the classifier also names the service (`interes:<slug>`), the zones the lead said (`zona:<slug>`) and the objection they gave (`objecion:<slug>`), from `zone_catalog` / `objection_catalog`. Costs one extra aux call per replied turn. `interest_tags` is the older alias (interest only). Setup in §12; behaviour in business-logic §9. |
| `ai_provider` / `ai_model` | `NULL` = platform default (`openai` / `gpt-6-luna`). Only override with reason — an override also opts the tenant out of the per-role reasoning effort unless the model accepts it. |

### What goes inside `prompt_overrides` (the jsonb blob)

This is the tenant's voice. Every key is optional; omit one and the platform default for
that section renders instead. Full precedence model and a diagram:
[`config-model.md`](config-model.md).

| Key | Effect |
| --- | --- |
| `identity` | Replaces the opening identity line. Where you disclose the AI nature, the role and the channels. |
| `offering` | Replaces the whole `# Servicios` section — so `services` stops being rendered (it still drives `calendars` lookups). Also the right home for commercial framing and objection answers: base-level, and a variant only loses them if it overrides this field. |
| `qualificationNotes` | Replaces the built-in `# Tu objetivo` / `# Flujo de calificación` block. **The conversational FLOW, and only the flow** — this is the field a campaign variant replaces wholesale, and it is also emptied on `closer` turns. Anything parked here is absent from both. |
| `houseRules` | Tenant-wide rules that outrank the flow (who we will/won't serve, what we never promise). Rendered after the flow, labelled as governing it. **A campaign variant cannot override this** — that is the entire point. Suppressed in demo mode. Put anything that must survive a campaign HERE, not in `qualificationNotes`. |
| `toolInstructions` | `{ "<toolId>": "<rule>" }` — a per-tool section. Merged **per key** by a variant, so base rules survive unless that exact tool is overridden. |
| `bookingEnabled` | `false` strips every booking instruction from the prompt (see business-logic §5a). Variant-overridable. |
| `confirmContactName` | Enables the deterministic post-turn name backstop. Read from **base** config by the handler, so a variant can never half-enable it. |

### Adapting a demo persona into a real tenant

Demo personas live in another tenant's `demo_prompt_overrides` and are written for a
**demo context**. Copying one into `prompt_overrides` verbatim ships three bugs:

1. **Control-keyword opener.** The demo's `qualificationNotes` usually starts with "if
   the last message is just `demo on` / a control word, don't comment on it…". Real
   leads never send that. Replace with a normal opening instruction.
2. **Borrowed calendar.** The demo books against the *host* tenant's calendar and
   service name ("Sesión de instalación"), often with "never mention this internal name
   to the lead". Rewrite `toolInstructions` **and** the AGENDAR paragraph to the real
   tenant's service name, and make that name a key in `calendars`.
3. **Stale "not confirmed" list.** The demo's `offering` lists facts it must not invent
   (hours, payment methods…). Anything you now configure for real must be **removed
   from that list**, or the agent will refuse to state a fact it actually has. Hours in
   particular are always rendered, so leaving "horarios de atención" in the do-not-state
   list makes the agent contradict its own prompt.

## 2. Install the GHL app

Open, logged into the client's subaccount:

```
https://thebotcrew-agents.floral-credit-be7e.workers.dev/oauth/ghl/install
```

Choose the location → approve. A token lands in `ghl_oauth_tokens` keyed by `tenant_id`.

Verify:
```sql
select t.ghl_location_id, o.expires_at > now() as valid, o.scope
from ghl_oauth_tokens o join tenants t on t.id = o.tenant_id
where t.ghl_location_id = '<locationId>';
```

**Scope drift is a real failure mode.** Tokens issued before a scope was added to
`SCOPES` in `ghl/oauth.ts` silently lack it and 401 at runtime — that is exactly how
every merged Facebook Instant-Form lead went unanswered on 2026-07-06. When scopes
change, every tenant must **re-authorize** through this same URL. Current set:
`conversations/message.readonly`, `conversations/message.write`, `conversations.readonly`,
`calendars/events.write`, `calendars.readonly`, `calendars/events.readonly`,
`contacts.readonly`, `contacts.write`.

> The two calendar **read** scopes were added 2026-07-22. Tenants installed before that
> date (The Bot Crew, happy Naty Nat, MADI Skin Care) lack both:
> - `calendars.readonly` — onboarding-only; its absence just means step 3 is manual.
> - `calendars/events.readonly` — **runtime**: without it `getAppointment` 401s and the bot
>   reports a stale time for any appointment moved or cancelled directly in the GHL UI.
>
> So re-authorizing an old tenant is worth it for the second one, not just for convenience.

## 3. Fill in the calendars

List the location's calendars (needs `calendars.readonly`):

```
GET https://services.leadconnectorhq.com/calendars/?locationId=<locationId>
Authorization: Bearer <access_token from ghl_oauth_tokens>
Version: 2021-04-15
```

Then map service name → calendar id:

```sql
update tenant_config
set calendars = '{"<service name>":"<ghl calendar id>"}'::jsonb
where tenant_id = '<tenant uuid>';
```

The key must match, character for character, the `serviceName` the prompt tells the
agent to pass.

### Then reconcile the calendar against `hours` — do not skip this

`hours` and the GHL calendar are two independent sources of truth, and the agent uses
**both**: it *states* `hours` in its prompt, but it *offers* whatever `/free-slots`
returns. When they disagree, the bot contradicts itself — promising Saturdays it can
never book, or offering 8 a.m. right after saying they open at 10.

Dump the real availability before going live:

```bash
curl -s -H "Authorization: Bearer <token>" -H "Version: 2021-04-15" \
  "https://services.leadconnectorhq.com/calendars/<calendarId>/free-slots?startDate=<nowMs>&endDate=<nowMs+7d>"
```

Check the first/last slot per weekday and which weekdays appear at all, then make
`hours` match — or have the client fix the calendar's availability in GHL. Slot strings
carry their offset (`2026-07-22T11:00:00-07:00`); if that offset doesn't match the
tenant's `timezone`, the timezone is wrong and every offered time will be shifted.

## 4. Test before going live

```sql
update tenant_config set test_contact_ids = array['<your GHL contactId>']
where tenant_id = '<tenant uuid>';
```

While `test_contact_ids` is non-empty the bot replies **only** to those contacts, on
**any** channel (it bypasses the channel gate). Inbound messages from everyone else are
still stored — only the reply is gated.

Watch it work:
```sql
select event_type, payload, created_at from bot_events
where client_id = '<client uuid>' order by created_at desc limit 20;
```

## 5. Go live

```sql
update tenant_config
set enabled_channels = array['whatsapp'],   -- 'whatsapp' | 'instagram' | 'facebook'
    test_contact_ids = null
where tenant_id = '<tenant uuid>';
```

Optional: `trigger_keywords` for ad-CTA flows — an **entry** gate, not a per-message
one. Once a conversation is activated (`conversations.bot_activated`) it flows without
the keyword.

### Recommended for every tenant: the pending-info queue (0050)

```sql
update tenant_config set pending_info_tag = 'dato-pendiente'
where tenant_id = '<tenant uuid>';
```

When a lead asks something the config doesn't answer, the bot says it will confirm with
the team and tags the contact with this (business-logic §6b). **Create the tag in GHL**
and make a smart list for it — it is *your* queue, not the client's: each hit is a hole
in the config you can close, and closing it is what stops the next lead from hitting it.
Keep it distinct from `awaiting_human_tag` (the client's booking queue) or the signal is
lost the moment the receptionist answers and clears the tag.

The lead stays parked (no automated nudges) until **both** tags are off the contact — so
this queue has to actually be worked. What's pending, ranked:

```sql
select metadata->>'topic' as tema, count(*), max(created_at) as ultima
from bot_events where event_type = 'pending_info'
group by 1 order by 2 desc;
```

`NULL` = the tenant doesn't use it: the bot still promises to confirm and still stops the
nudges, it just writes no tag — the promise is then only visible in `bot_events`.

---

### Recommended once the tenant has traffic: escalation + the info-gap report (0054)

Two columns and one jsonb, all NULL by default (off):

```sql
update tenant_config set
  pending_info_escalation_tag   = 'dato-sin-respuesta',  -- added when a pending_info aged out unanswered
  pending_info_escalation_hours = 24,                    -- NULL = 24
  info_gaps = '{"enabled": true, "min_candidates": 10, "max_days": 7, "min_for_time_run": 3}'
where tenant_id = '<tenant uuid>';
```

- The escalation tag needs the `contacts.write` scope (same as the other tags). Tell the
  client's team what the third tag means: *the bot promised to confirm something and
  nobody answered the lead in a day*.
- The report runs by itself (5-minute cron drains the queue, a run opens when the
  cadence says so). To force a tenant's FIRST report right after enabling it:
  `POST /internal/run-info-gaps` with the cron bearer, every 5 minutes until
  `runsFinished` is 1 — or just wait. Read it in a browser at
  `https://thebotcrew-agents.floral-credit-be7e.workers.dev/reports/info-gaps/<tenant uuid>?key=<report_key>`
  (HTML; add `&format=md` for the markdown; `&run=<id>` opens an earlier report — the page
  lists them; a `Authorization: Bearer` header also works for curl). The last report always
  carries every still-open gap in its section 5, so skipping one loses nothing. The key is
  the tenant's own `tenant_config.report_key` (0055) — the DB generated
  it, nothing to set: `select report_key from tenant_config where tenant_id = '…'`. It can
  be handed to the client (it opens only their report). It travels in the URL so the page
  opens without tooling, which means it lands in browser history — rotate it with
  `update tenant_config set report_key = encode(gen_random_bytes(16), 'hex') where …`.
- Loading what the report proposes is a prompt change: edit the tenant row, mirror the
  fixture, add the golden case, run it red then green — same as any other prompt edit.
  Then mark the `info_gaps` row `closed` (or `dismissed` for noise) so the next report
  stops proposing it; a `closed` topic that keeps being asked is reported as a prompt bug.

See docs/business-logic.md §8.

## 6. Give the tenant its own AI key

**No longer optional for The Bot Crew's current offer** (2026-07-31): the commercial model
is that Leo covers his service, his time and every tool, while the client covers **only the
AI consumption, in their own account, at cost** — because that spend scales with their
message volume and can't be promised blind. That promise is only true if the client's
account is the one being billed, so a new client gets their own key as part of onboarding,
not as an upgrade. Skipping it means Leo silently eats their AI spend and the bot's pricing
answer becomes a lie.

(For a tenant on some other arrangement it remains optional — skip it and the tenant runs
on the platform key; token accounting in `llm_usage` still works either way, tagged
`key_source='platform'`.)

**This is the one onboarding step that is NOT just a DB row**, because key material
never goes in the database.

1. In the OpenAI dashboard create a **project** for the client (a project, not just a
   loose key — that's what gives you cost breakdown *and* a per-project spend limit),
   and issue a key inside it.
2. Store it as a Worker secret named `OPENAI_API_KEY__<SLUG>` (or
   `ANTHROPIC_API_KEY__<SLUG>`). The slug is uppercase A–Z0–9, other characters become `_`:

   ```bash
   pnpm --filter @thebotcrew/workers exec wrangler secret put OPENAI_API_KEY__MADI
   ```

3. Point the tenant at it — the DB stores the **slug only**, never the key:

   ```sql
   update tenant_config set ai_key_ref = 'MADI' where tenant_id = '<tenant uuid>';
   ```

**Order matters:** set the secret *before* the `ai_key_ref`. A ref with no matching
secret does not break the tenant — `resolveAiApiKey` falls back to the platform key so
the bot keeps answering — but every turn in between is billed to the platform key and
logs a `bot_events` row:

```sql
select created_at, metadata from bot_events
where event_type = 'ai_key_fallback' order by created_at desc limit 20;
```

Verify the key is actually being used (should read `MADI`, not `platform`):

```sql
select key_source, count(*), sum(input_tokens + output_tokens) as tokens
from llm_usage u join conversations c on c.id = u.conversation_id
where u.client_id = '<client uuid>' and u.created_at > now() - interval '1 day'
group by key_source;
```

---

## 7. Meta CAPI — send lead-quality signals back to Meta (0048)

> **Follow the step-by-step SOP instead of this section:**
> [`capi-setup-sop.md`](capi-setup-sop.md) — IDs to collect, the Meta wizard per channel,
> system-user assignments, the config row, per-channel verification, and every error we've
> hit with its fix. This section stays as the reference for the config shape and rationale.

Optional, per tenant. For a client running **click-to-WhatsApp (CTWA) ads**: without
this, Meta optimizes toward "anyone who messages" and the ads fill with bad leads.
With it, the platform reports back which conversations became real leads
(`LeadSubmitted` on first contact — or on the lead's first *reply* with
`lead_replies_required: 1`, the right setting for click-to-message ads — and
`QualifiedLead` on booking by default), and the campaigns can train on that. Full behavior: `docs/business-logic.md` § Meta CAPI.

Attribution is automatic and per channel: GHL stores Meta's matching key on the contact
(`attributionSource.ctwaClid` for click-to-WhatsApp, `.pSid` for Facebook/Messenger,
`.igSid` for Instagram) and the Worker captures it on the first turn. A WhatsApp lead
that didn't come from a CTWA ad has no key and produces no events; every Facebook and
Instagram lead has one, so those channels signal all leads and Meta attributes.
**Events only flow for leads whose first turn ran after `meta_capi` was configured** —
the capture happens at turn time, so there is no backfill for older conversations.

Needs three Meta assets from the account that runs the ads, plus one or two account ids
depending on the channels (theirs or ours — for a client-owned Business Manager, ask for
admin access to Events Manager or have them do step 1 and send you the values):

1. **Dataset + access token** — Events Manager → the ad account's dataset (create one
   if none) → Settings → Conversions API → **Generate access token**. Note the
   **dataset id** (the pixel id) and grab a **test event code** from the *Test events*
   tab while you're there.
2. **Page id** — the Facebook page the ads run from (used by WhatsApp and Messenger events).
   - **WhatsApp Business Account id** (WhatsApp Manager → Account tools → Business
     settings) — **required for WhatsApp events in practice**: Meta gives the WABA its
     own dataset, and events to it carry the WABA id instead of the page id.
   - **Instagram business account id** (Business Settings → Instagram accounts) —
     **required for Instagram events**; without it IG leads are skipped, with a warn.
3. Store the token as a Worker secret (slug rules same as AI keys — this is the second
   onboarding step that is not just a DB row):

   ```bash
   pnpm --filter @thebotcrew/workers exec wrangler secret put META_CAPI_TOKEN__MADI
   ```

4. Point the tenant at it, **with the test code on** for verification:

   ```sql
   update tenant_config set meta_capi = '{
     "dataset_id": "<dataset id>",
     "page_id":    "<page id>",
     "token_ref":  "MADI",
     "whatsapp_business_account_id":  "<WABA id>",
     "instagram_business_account_id": "<IG account id>",
     "datasets": { "whatsapp": "<the WABA's own dataset id, if Meta gave it one>" },
     "test_event_code": "<TESTxxxx>",
     "test_event_codes": { "whatsapp": "<that dataset's own test code>" }
   }' where tenant_id = '<tenant uuid>';
   ```

   Meta keeps **one dataset per asset**. Connecting the WhatsApp account in the wizard
   usually creates a dataset of its own (The Bot Crew: page dataset `2871…`, WABA dataset
   `4439…`); `datasets.<channel>` points that channel at it, everything else uses
   `dataset_id`. Ads optimize per ad set, and a CTWA ad set reads the WABA's dataset, so
   the split costs nothing.

5. **Verify end-to-end**: click one of the live ads from a personal phone (a
   click-to-WhatsApp ad for the WhatsApp path; a Messenger/Instagram one for those), send
   a message, let the bot answer. The conversation must be NEW — the key is captured on
   the first turn only, so a test thread the bot already answered captures nothing
   (delete the test contact in GHL first). Within ~2 minutes a `LeadSubmitted` should
   appear in Events Manager → Test events, attributed to the ad. Check our side too:

   ```sql
   select kind, event_name, status, attempts, last_error from capi_events
   order by created_at desc limit 10;
   select created_at, event_type, metadata from bot_events
   where event_type in ('capi_event_sent','capi_error') order by created_at desc limit 10;
   ```

6. **Remove `test_event_code`** (set the jsonb without that key) — events now count
   for real ad optimization.

**Order matters, but it self-heals:** a `token_ref` with no secret does NOT lose
events — the queue parks them `pending` (one loud `capi_error` per tenant, stage
`missing_token_secret`) and sends as soon as the secret lands. There is deliberately
**no platform fallback token**: a Meta token belongs to one advertiser. Rows unsent
after 48h expire (`failed`, reason `expired`) because the click id's attribution value
decays in days anyway.

Per-tenant event tuning (all optional, in the same jsonb): move `lead_started` to the
lead's N-th reply (`"lead_replies_required": 1` — on a click-to-message ad the first inbound
is the ad's pre-filled greeting, so 0/absent signals every click), rename an event or attach
a value, or disable a kind —

```jsonc
"events": {
  "lead_started": false,                                            // don't signal first contact
  "appointment_booked": { "name": "Purchase", "value": 350, "currency": "MXN" },
  "conversation_completed": { "name": "QualifiedLead" }             // off unless configured
}
```

Ads-side follow-through (the actual payoff, manual): once `QualifiedLead` events flow
for a couple of weeks, switch the CTWA campaigns from plain engagement to optimizing on
the dataset's qualified-lead events (or enable lead filtering) in Ads Manager.

---

## 8. Staff bookings — the appointment workflow webhook (0049 follow-up)

Our `appointments` store only sees what the **bot** books. For tenants where staff books
in the GHL calendar (every `bookingEnabled=false` tenant, and package rebookings
anywhere), those citas never reach the stats — unless the tenant has this workflow.

**One-time platform setup** (already done if `wrangler secret list` shows it):
`wrangler secret put GHL_WORKFLOW_SECRET` with a strong random value
(`openssl rand -hex 32`). The endpoint 401s (fails closed) while it is unset.

**Per-tenant setup, in the GHL sub-account** — create a workflow:

1. **Trigger:** `Customer Booked Appointment` (all calendars).
2. **Action:** `Webhook` →
   - Method `POST`, URL `<worker base>/webhooks/ghl/appointments`
   - Header: `Authorization` = `Bearer <the GHL_WORKFLOW_SECRET value>`
   - Body: **the default payload is enough** — the parser reads `location.id`, root
     `contact_id` (root `phone`/`email` as a search fallback) and
     `calendar.appointmentId`. The appointment object only rides along when the
     workflow's trigger is appointment-shaped, which step 1 guarantees.
   - Custom data (optional but recommended): key `action`, value `booked` — and on
     the status-change trigger variants, `cancelled` / `rescheduled`. Omitted =
     `booked`. GHL ships it nested as `customData.action` (not at the root); the
     handler reads both. Until 2026-10-14 only the root was read, so every workflow
     landed as `booked` and the dedup silently ate the cancel/reschedule ones.

Notes that save debugging time:

- **Only the IDs are read.** The endpoint fetches startTime/title live from GHL
  (`getContactAppointments`) — the default payload's `calendar.startTime` is a
  wall-clock string in the calendar's timezone with NO offset, the exact class of
  the 5:15→10:15 booking bug. Everything else in the payload is ignored.
  `getContactAppointments` returns the SAME offset-less shape (`"2026-10-06 08:00:00"`);
  the client reads it in the tenant's timezone (`ghl/appointment-time.ts`) — this assumes
  every calendar shares the tenant's zone. Until 2026-10-06 it was stored as UTC (a 8:00 a.m.
  Tijuana cita landed as 1:00 a.m.).
- **Bot bookings fire the workflow too** — that's fine: the endpoint dedups by
  appointment id + action (the bot's own row lands first).
- On `booked` the endpoint also cancels pending nudges, resets
  `reactivation_round`, **clears `awaiting_human` and removes the tenant's
  awaiting-human tag** from the contact — staff booking IS the "I've handled this"
  action, so the esperando-agenda loop closes itself (business-logic §4.3). Rows
  land with `source='ghl-workflow'`. It does **not** touch `pending_info_tag`: a
  booking doesn't answer a question we still owe her, so if that tag is still on, the
  ContactTagUpdate webhook parks her again on purpose (§6b).

---

## 9. Paid confirmation — the lead pays to hold the cita (0062)

One Stripe account for the whole platform (ours — this is how the platform gets paid under
the free-install offer), two Worker secrets set **once**, then per tenant it is a DB field.

1. **Stripe, once.** In the platform Stripe account: Developers → API keys → a **restricted
   key** with only *Checkout Sessions: Write* (the Worker creates and expires sessions, nothing
   else; the webhook is verified with its signing secret, not the key). If a Connect call ever
   answers "This API key does not have permission", add *Connect: Write* to the same key;
   Developers → Webhooks → add endpoint `<WORKER_URL>/webhooks/stripe` listening to
   `checkout.session.completed` and `checkout.session.async_payment_succeeded` → copy its
   signing secret. Then:
   ```bash
   cd workers && pnpm exec wrangler secret put STRIPE_SECRET_KEY
   cd workers && pnpm exec wrangler secret put STRIPE_WEBHOOK_SECRET
   ```
   **Rehearse in test mode first**, without swapping keys: set the test-mode pair as
   `STRIPE_SECRET_KEY_TEST_MODE` / `STRIPE_WEBHOOK_SECRET_TEST_MODE` (a test-mode key + the
   signing secret of a *test-mode* endpoint at the same URL) and `STRIPE_MODE=test`; the
   Worker then uses only that pair — test cards, no real charge. Going live is
   `wrangler secret delete STRIPE_MODE` (or setting it to `live`). Both secrets of the active
   mode or the feature is off: a tenant with `booking_payment` set and no secrets gets
   `booking_failed {reason:'payment_link_failed'}` on every booking and the bot tells the
   lead to retry — loud, not silent.
2. **Per tenant.**
   ```sql
   update tenant_config
   set booking_payment = '{"amount": 500, "hold_hours": 24,
                           "deposit_note": "se descuenta del costo de tu consulta",
                           "statement_suffix": "DR VALDIVIA"}'::jsonb
   where tenant_id = '<tenant uuid>';
   ```
   `deposit_note` is what the bot says the deposit IS (credited to the service, a booking
   fee, …) — agree it with the client, it is a promise the clinic honours. Per-service
   amounts: add `"deposit": 250` to the entry in `services`. `deadline_margin_hours`
   (default 2, 0063) is how long before the cita the payment must be in: the deadline is the
   sooner of `now + hold_hours` and `cita − margin`, and a slot closer than margin + 30 min is
   neither offered nor booked (`too_soon_to_pay`). `reminder_hours_before` (default 3, 0065):
   the one pre-deadline reminder aims for that many hours before the deadline and is moved out
   of `quiet_hours` by code (evening before / 08:00 / none) — `0` turns it off.
   **The lead never sees the Stripe URL**: the bot sends `https://tbcpagos.com/p/<code>` (0063),
   which the Worker redirects while the hold is pending. `WORKER_URL` is a Worker var set in
   the `CloudflareDeployer` config (`mastra/index.ts`, with the `routes` custom domain) — it is
   the tenant-agnostic payment domain, bought on Cloudflare Registrar 2026-09-22.
3. **Verify.** Book through the bot: `bot_events` shows `hold_created`, the contact carries
   `pago-pendiente`, the GHL event is "No confirmada". Pay the link: `booking_paid`, the
   event flips to Confirmed, tag `cita-pagada`, the lead gets the fixed confirmation. Let one
   expire (or `POST /internal/run-hold-expiry` with the cron bearer after backdating
   `booking_holds.due_at`): `hold_expired`, GHL cancelled, tag `apartado-vencido`.
4. **Watch for `pago-revisar`** — a person's queue: a payment that arrived after the slot
   was released. Refund or rebook by hand; the bot never promises either. A paid cita the
   lead wants to cancel never lands here: the bot refuses the cancel and offers to move it.
5. **What the lead is told, and when.** The first message with slots says the amount and
   that a paid cita moves but does not cancel. Agree the `deposit_note` wording with the
   client — it is the one sentence the bot adds to that notice (business-logic §5e).

6. **A client paid directly — Stripe Connect (0064).** When the deal is that the money is the
   client's (Dr. Valdivia), not the platform's:
   1. Platform Stripe → Connect → Accounts → Create → **Standard** → send the client the
      onboarding link (they log into or create their Stripe there; RFC, CLABE, ID are between
      them and Stripe). Copy the `acct_…`. **Test-mode connected accounts are separate
      objects with their own ids** — the live `acct_…` will differ. **The account needs a
      business name before its first Checkout** (Stripe 400 "you must set an account or
      business name", 2026-09-23): in test mode fill the onboarding form with Stripe's test
      data; live, the client's onboarding sets it.
      **If the client ALREADY has a Stripe account, connect that one instead (OAuth)** — an
      onboarding link does not attach an existing account: the client logs in, lands in their
      own dashboard ("no hay tareas pendientes") and the account you created stays empty and
      Restricted (Dr. Valdivia, 2026-09-23). Connect → Settings → OAuth: enable OAuth for
      Standard accounts, add the redirect URI `https://tbcpagos.com/stripe/oauth/callback`
      (test and live), and send the client
      `https://connect.stripe.com/oauth/authorize?response_type=code&client_id=ca_…&scope=read_write`.
      The Worker exchanges the code (`worker/stripe-oauth-handler.ts`, tries the current mode's
      key then the other one), shows the client "¡Listo!" with the `acct_…`, and logs
      `[stripe-oauth] connected account=acct_… livemode=…`. Nothing is written to the tenant.
      If the exchange logs "does not have permission", the restricted key needs *Connect: Write*.
      Delete the empty account you created, if any.
   2. Once, per mode: a SECOND webhook endpoint at the same `<WORKER_URL>/webhooks/stripe`
      with "Listen to events on **Connected accounts**", same two events. Its secret:
      ```bash
      cd workers && pnpm exec wrangler secret put STRIPE_CONNECT_WEBHOOK_SECRET
      cd workers && pnpm exec wrangler secret put STRIPE_CONNECT_WEBHOOK_SECRET_TEST_MODE
      ```
   3. Per tenant, in `booking_payment`: `"stripe_account": "acct_…"` and, if the platform
      keeps a cut of each paid cita, `"platform_fee": 150` (pesos → Stripe's application fee).
      To charge for ONE campaign only, add `"only_variants": ["<variant key>"]`: every other
      conversation books free, as if `booking_payment` were NULL (business-logic §5e).
      Two paying campaigns whose deposit means different things: `"deposit_notes":
      {"<variant key>": "…"}` gives a variant its own `deposit_note` (business-logic §5e).
      `"policy_note": "…"` replaces the platform's up-front "pagada se reagenda, no se cancela"
      with the tenant's own line, said only in the message with the link (business-logic §5e).
   4. **On a LIVE tenant, fence the rehearsal first**: `test_contact_ids = {<your contact>}`
      BEFORE `booking_payment` (real leads get no bot reply while fenced — minutes, outside
      hours), and clear both when done. Then verify: book + pay in the client's name — the Checkout page shows THEIR business, the
      payment appears in THEIR dashboard (and the fee in ours), `booking_holds.stripe_account`
      is set, the hold settles `paid`. The Worker logs `STRIPE_CONNECT_WEBHOOK_SECRET not set`
      if step 2 was skipped: the payment is real but the cita never confirms until it's fixed.

7. **After any rehearsal**: cancel the test cita in GHL (`scripts/cancel-appointment.mjs`),
   clear the contact's tags (`scripts/reset-test-contact.mjs`), and DELETE the test row from
   `booking_holds` — a `paid` test hold counts in `paid_bookings_monthly`. Check `capi_events`
   for an `appointment_paid` Purchase on a CAPI-live tenant.

Revenue: `select * from paid_bookings_monthly order by month desc;` (platform-account charges
and connected-account charges alike — the ledger is ours either way).

## Costs per client — the pricing table

`llm_usage` records **tokens**, which we measure. Turning tokens into USD needs
**prices**, which we don't — so `model_pricing` ships empty and is filled by hand from
the provider's pricing page. A model with no price row reports `cost_usd = NULL` in
`llm_cost_monthly`: that is a *missing price*, never a free call. Nothing in this
system guesses a price.

### Adding a model

Prices are **USD per 1 million tokens**, exactly as the provider lists them.

```sql
insert into model_pricing (model, effective_from, input_usd_per_1m, output_usd_per_1m, cached_input_usd_per_1m)
values ('<model id>', '<ISO timestamp>', <input>, <output>, <cached>);
```

- `model` must match `tenant_config.ai_model` (and `DEFAULT_MODEL`) **character for
  character** — it's the join key. A typo silently yields NULL costs forever.
- `effective_from` should be **backdated** past the oldest usage you want costed.
  Rows older than the earliest price stay NULL.
- `cached_input_usd_per_1m` may be NULL; then cached tokens bill at the full input rate.

Currently loaded:

| model | effective_from | input | cached input | output |
| --- | --- | ---: | ---: | ---: |
| `gpt-5-mini` | 2026-01-01 | $0.25 | $0.025 | $2.00 |
| `gpt-5.6-luna` | 2026-08-11 | $0.20 | $0.02 | $1.20 |
| `gpt-6-luna` | 2026-10-13 | $0.10 | $0.01 | $0.50 |

### When a price changes — insert, don't update

**Never edit an existing row.** Insert a new one with a new `effective_from`:

```sql
insert into model_pricing (model, effective_from, input_usd_per_1m, output_usd_per_1m, cached_input_usd_per_1m)
values ('gpt-5-mini', '2026-09-01T00:00:00Z', 0.30, 2.50, 0.030);
```

The view prices each usage row at the rate in force **when the tokens were burned**, so
last month's reports don't silently change. `update` rewrites history — the one thing
that makes a cost report untrustworthy. (The primary key is `(model, effective_from)`,
so re-running the same insert is a conflict, not a duplicate.)

### Reading it

```sql
-- What each client cost this month
select client_name, model, call_kind, calls, input_tokens, output_tokens, cost_usd
from llm_cost_monthly
where month = date_trunc('month', now())
order by cost_usd desc nulls last;
```

`call_kind` splits the spend by what caused it: `front-desk` (the agent turn — the bulk),
`reactivation` (follow-ups), `classify` and `extract-name` (the cheap per-turn helpers).
If `classify` ever rivals `front-desk`, that's the signal to stop running it every turn.

To go per-conversation (cost per lead, cost per booked appointment), join `llm_usage`
straight to `conversations` — the view aggregates by month, `llm_usage` doesn't.

---

## Live tenants

| Client | `ghl_location_id` | tenant_id | Channels |
| --- | --- | --- | --- |
Verified against the DB on **2026-07-31**. When in doubt the DB is the truth — this table
has been stale before; re-run the query under it rather than trusting the row.

| Client | `ghl_location_id` | tenant_id | Channels |
| --- | --- | --- | --- |
| The Bot Crew | `wRMDr6h3anwYpM64XAUe` | `04385692-5c0d-436e-af77-4b1aa3fcc223` | **Paid confirmation LIVE since 2026-09-23** (`booking_payment` $500, platform account, real charges; links on `tbcpagos.com`). whatsapp, instagram, facebook — **live, no entry gate** (`trigger_keywords` NULL since 2026-08-20: the ad is click-to-WhatsApp, a keyword would drop leads). No campaign variants (`keyword_variants`/`prompt_variants` NULL), `demo_sessions_enabled=false`. **Offer changed 2026-09-07:** the Sprint de Bótox (ads + lead gen + 10-appointment guarantee, $3,000/mo) was replaced by the response system — answering WhatsApp/FB/IG 24/7, booking when the business takes appointments, follow-up — at $500/mo that covers only the tools (Leo's work is free; 5 spots, frozen price). No ads, no lead gen, and **nobody is disqualified any more**: the flow captures giro / message volume / who answers today / main channel and books the call. The botox demo was retired with it (`demo_on_keywords`, `demo_off_keywords`, `demo_prompt_overrides` all NULL). `houseRules` carries who-it-serves, the call-offer rule and the absolute rules; `offering` carries the offer (price, what it is NOT, objections); `qualificationNotes` the flow. Calendar `Llamada con Leo` (20-min slot, `booking_horizon_days=3`, `lead_timezone_enabled=true` — leads nationwide, calendar in Tijuana; see business-logic §5d). The whole `prompt_overrides` is mirrored in `evals/fixtures.ts` (`BOT_CREW_PERSONA`, regenerated with `node workers/scripts/sync-botcrew-fixture.mjs`) and drift-checked. See [`config-model.md`](config-model.md) § Where to put a given piece of text. |
| happy Naty Nat | `X8zdJcQaVckHuF3W4grr` | `ceb2b145-e644-432e-b48d-3f92ba4a49bf` | **Since 2026-12-05: no fixed prices** — the only price is the range $3,500–$19,000, Nat builds each experience to measure on a call; the bot asks day/time + number and closes with `flagAwaitingHuman` (no calendar). No named packages in the prompt; Holiday Ready keeps its fixed $1,700; companies hear no price. Rule lives in `houseRules` "# El precio y la llamada con Nat". (History below.) **LIVE since 2026-10-07** on whatsapp + instagram + facebook, gated (`test_contact_ids` NULL). **Rebuilt 2026-10-07 for the Full Color ads:** six variants keyed on each ad's preset phrase — `p2b`/`p4`/`p8` presentación (value first), `c1`/`c2`/`c3` cierre (offer up front) — each = its first-message brief + one common flow; `trigger_keywords` = exactly the variant keywords, so every activated thread is pinned. The bot books the **free 30-min Google Meet call** with Nat (`Llamada de diagnóstico`, `uao69NXxt7qHliwP6xvS`, Tuesdays 08–18, one Tuesday open at a time — set in GHL, `booking_horizon_days=7`), never the $4,850 presencial session itself. Tijuana / San Diego only; answers in the lead's language. Own key `ai_key_ref='HAPPYNATY'`; `pending_info_tag` `dato-pendiente`; follow-ups on; `book_unconfirmed` true (2026-10-07: calls are born "No confirmada" in GHL). Mirrored whole in `evals/fixtures.ts` (`HAPPYNATY_*`, `node workers/scripts/sync-happynaty-fixture.mjs`) and drift-checked; battery `pnpm battery happynaty`. Old Método CLARO / Imagen Completa offer removed; never put the Full Transformation in the prompt (Nat presents it at the end of the session). |
| MADI Skin Care | `lIpNJhsKoGK8fPuDHeIn` | `19cf934b-2e36-4f4b-aa77-d3287e8d38fb` | whatsapp — **live, on purpose** (confirmed by Leo 2026-07-31; this doc had said "test mode, Leo only", which was stale — `test_contact_ids` is NULL, so every WhatsApp lead is answered). **No bot booking** (`bookingEnabled: false`, `calendars` cleared; see business-logic §5a). Own AI key (`ai_key_ref='MADI'`), `booking_horizon_days=7`. Original calendar id, if booking is ever restored: `fW2lw3VcAoa9Ns6jwaII` |
| Dr. Heriberto Valdivia | `rfL7uM3c5mpfIUGxCR3C` | `bfad47bf-ccec-4820-a3ed-1f9dc964f3f1` | **LIVE** on whatsapp + instagram + facebook, `test_contact_ids` NULL (verified in prod 2026-09-22 — this row had said "silent" since the 2026-08-28 seed, and a flag was flipped on him under that belief). `book_unconfirmed` true. **Paid confirmation LIVE since 2026-09-26, PLAN campaign only** (`booking_payment` $500, `only_variants: ["i01"]`, no platform fee, `stripe_account` `acct_1UJ0f0DUCpIpsFwV` = his pre-existing Stripe account connected by OAuth; the deposit is inside the $1,000 credit, not added to it). Rehearsed fenced with a real $10 charge. Medicina estética y regenerativa, Chihuahua, `America/Chihuahua`. Bot books: `calendars` keys `Consulta` (everything aesthetic — the first consult includes the valoración) and `Consulta de Bariatría`, both → the one GHL calendar `qh8yxxSnb4DAo72obVmG` (30-min slots, matches `hours`, offset -06:00 verified 2026-08-28). **The first consult is free since 2026-10-12** — the laser evaluation too (the $3,500 precio especial still counts 14 days from it); bariatría stays $1,500 and the PLAN campaign (`i01`) keeps its $500 online deposit. Own key `ai_key_ref='HERIBERTO'`. Persona "Sofía"; `houseRules` = medical limit (GLP-1: never a drug name/dose) + nothing invented. Mirrored in `evals/fixtures.ts` (`HERIBERTO_PERSONA`). Site: `sites/dr-valdivia/`. **Since 2026-10-14:** five calendars — `qh8yxxSnb4DAo72obVmG` renamed "Valoración general" (the only one the bot books) + four TREATMENT calendars booked by staff, never by the bot: Bótox `mj7foCMMIU7FBkmcN5qj`, Láser CO₂ Fraccionado `PO62wtXWvdkx6cD082OO`, PDRN Salmón `wcLo7ExLFl4x48WeWKwC`, Ácido Hialurónico `I8Xmrblh6qfyaicQMl6T`. `segment_tags` ON (0073: `interes:`/`zona:`/`objecion:`, 21 zones + 6 objections, laser `tagSlug: laser-co2`). `funnel_tags` ON (0074: the five calendars mapped; DATE fields `ultima-visita` `rUFbPJahDn4H9lvngeWB`, `ultimo-botox` `G3bhiW6ls6vHtnu41N00`, `ultimo-acido-hialuronico` `DFosaHpfxwUUYlV5kD9N`, `ultimo-pdrn-salmon` `UNlTLdLcn0XTqn4wFALt`); the ONE status workflow (6 branches: booked/confirmed/showed/noshow/cancelled/rescheduled) replaced the per-calendar tag workflows, validated e2e on his test contact. Backfilled by hand from the calendar history: 24 contacts with `agendo:valoracion` (+13 `valorado`+`paciente:`, 5 `noshow:valoracion`) and 12 with `cita-cancelada`. |
| Medicina Regenerativa (Rafael Ruiz Castillo) | `nmf4Fx6cBL1WMsAGn8jI` | `65abb7c6-b41a-4e2d-a0f3-444849363c4e` | **test mode** (seeded 2026-09-22): `test_contact_ids` = Leo's two contacts, `trigger_keywords` = `{TEST}`, `enabled_channels` NULL. Tijuana, `America/Tijuana`, Mon–Sat 09:00–18:00. GHL app installed. Persona "Sofía" (kept). Real catalog of 6 treatments in `offering` + `services` (2026-09-28); FAQ still empty. **Bot books** (2026-09-29): one GHL calendar `Valoración` `qBOgVhcb5nNt410h0dVo` (personal, Rafael Ruiz, 30 min, Mon–Sat 9–18, -07:00 verified, Saturdays included); `calendars` maps `Valoración` + all 6 treatment names to it. Created through a temporary Private Integration Token — our app has no `calendars.write`. `pending_info_tag` = `dato-pendiente`; `awaiting_human_tag` unset. Own key `ai_key_ref='MED_REGENERATIVA'`. Go-live target: **facebook + instagram** (no WhatsApp connected yet). |
| The Glow (Dr. José Humberto) | `BtPzUcXSoMQmnj4oE3Ge` | `4d73c1e8-a6b3-4200-b17d-4a3238f71025` | **LIVE since 2026-10-20** on whatsapp + instagram + facebook, no gate (seeded 2026-10-19; E2E with paid hold rehearsed in Stripe test mode the same night). Tijuana Zona Río, `America/Tijuana`, **Sundays only** 10:00–15:00 → `booking_horizon_days=14`. Three campaign treatments in USD (Exosomas con Dermapen $119 / Exosomas con Toxina $249 / Radiesse con Exosomas $599), bot books the treatment directly; GHL app installed 2026-10-20; one calendar `Tratamientos The Glow` `QcDbg7FVDpEZl3sHaUZy` (round robin, 30 min, **3 per slot**, Sundays from the USER's availability) mapped to the three services; -07:00 verified. `booking_payment` $200 MXN **Connect** (`stripe_account` `acct_1URLEhPWL3HaPP9p`, the doctor's own Stripe, no platform fee; deposit credited to the treatment). Own key `ai_key_ref='THEGLOW'`. Persona "Camila"; `pending_info_tag` `dato-pendiente`, `awaiting_human_tag` `esperando-equipo` (pregnancy/lactation goes to the team). Tracker: `docs/tenants/the-glow-info-gaps.md`; site `sites/the-glow/`. |
| Cliente Demo | `loc_demo_0001` | `73e8d3c3-0fdb-44e4-9e1a-3995c5d73bf4` | local dev seed |

`clients` also holds **Médica Center Fem** (6.5k conversations, last bot reply 2026-06-05):
legacy n8n-era data with **no `tenants`/`tenant_config` row**, so the platform never routes
to it. Don't mistake its volume for a live tenant.

```sql
-- the truth, any time this table looks doubtful
select tc.business_name, tc.enabled_channels, tc.test_contact_ids, tc.trigger_keywords,
       tc.ai_key_ref, tc.prompt_overrides ? 'houseRules' as house_rules, t.ghl_location_id
from tenant_config tc join tenants t on t.id = tc.tenant_id order by tc.business_name;
```

## 10. Media assets — the files a follow-up delivers (0069)

A playbook angle (`follow_up_playbook`, business-logic §4.5/§4.6) may name a **slot**
(`{"asset": "precios", "text": "…"}`). The file for that slot lives in `media_assets`; with
no row the angle is skipped and the touch goes out as text, so load files whenever they
arrive — nothing else changes.

1. Upload the file to the subaccount's **Media Library** in GHL (or any host that serves a
   public, direct URL — no redirects). Copy the URL (`https://assets.cdn.filesafe.space/…`).
2. Insert the row. `kind` is `image` or `document`; `name` is the filename the lead sees on
   WhatsApp; `interest` is a `services[].name` when the file is for one treatment (NULL =
   any treatment; a treatment row wins over the generic one):

```sql
insert into media_assets (client_id, slot, kind, url, name, interest) values
  ('<client_id>', 'precios',     'image',    'https://assets.cdn.filesafe.space/<loc>/media/<id>.png', 'precios-botox.png', 'Botox'),
  ('<client_id>', 'que-esperar', 'document', 'https://assets.cdn.filesafe.space/<loc>/media/<id>.pdf', 'que-esperar-laser.pdf', 'Láser CO₂ Fraccionado'),
  ('<client_id>', 'consultorio', 'image',    'https://assets.cdn.filesafe.space/<loc>/media/<id>.png', 'consultorio.png', null);
```

3. Replace a file: `update media_assets set url = …, name = … where client_id = … and slot = … and interest is not distinct from …`.
   Retire one without deleting: `active = false`.

Channel limits the runner applies on its own: Instagram carries images only (a PDF slot is
skipped there), WhatsApp and Facebook carry both. Slot names are kebab-case; the platform's
suggested set is `precios`, `que-esperar`, `antes-despues`, `testimonio`, `consultorio`.

## 11. Follow-up playbook — start from the preset (0070)

> Full procedure per tenant and per service, with checks: [`docs/followup-sop.md`](followup-sop.md).

Short version: `follow_up_cadence` set, `interest_tags = true`, then
`update tenant_config set follow_up_playbook = '{"preset": "medicina-estetica"}'::jsonb`.
Write every `services[].description` as the sentences the nudge may say (price with unit,
what it includes, what to expect, evaluation cost); load files per §10 as they arrive.
Overrides per treatment only when there is a hook the preset can't say — reference
`docs/playbooks/heriberto-follow-up-playbook.sql`.

## 12. Segment tags — `prefijo:valor` on the GHL contact (0073)

> Behaviour and the why: [`business-logic.md` §9–9.3](business-logic.md). This is the operator's
> checklist.

**Who writes what.** Two owners, never crossed:

| Tag | Written by | Removed by |
|---|---|---|
| `interes:<slug>` | the bot (classifier) | nobody |
| `zona:<slug>` | the bot (classifier) | nobody |
| `objecion:<slug>` | the bot (classifier) | the CLIENT's GHL workflow, when the lead books the valoración |
| `no-promos` | the bot (opt-out, `flagNoPromos`) | a person, in GHL (the webhook clears the column) |
| `paciente:<slug>`, `cotizo:<slug>`, `valorado`, `noshow:<…>`, `agendo:<…>`, `fuente:<…>` | the CLIENT's GHL workflows | the client |

The bot **reads** the second group every turn and tells the agent ("Este contacto: ya es paciente
de Botox; le preocupan labios y ojeras."). The Worker has no code that writes them — don't add any.

**Turn it on for a tenant.**

1. Agree the slugs with the client. The value after the colon must be identical in three places:
   the tag they create in GHL, `services[].name` slugged (lowercase, no accents, `₂`→`2`, dashes)
   or `services[].tagSlug` when the GHL tag spells it differently (`"Láser CO₂ Fraccionado"` →
   `tagSlug: "laser-co2"`), and `zone_catalog[].slug`. GHL lowercases tag names on its own.
2. The client creates every tag in GHL by hand, with category and color: `interes:<slug>` per
   service, `zona:<slug>` per catalog entry **plus `zona:otro`**, `objecion:<slug>` per entry
   **plus `objecion:otro`**, and `no-promos`. A tag the bot assigns that doesn't exist is created
   uncategorized — fine functionally, ugly in their smart lists.
3. Seed the catalogs. Copy Heriberto's from migration `0073_segment_tags.sql` (21 zones, 6
   objections for medicina estética) and adjust, or start from them and let §12's review grow it:
   ```sql
   update tenant_config
      set segment_tags = true,
          zone_catalog = (select zone_catalog from tenant_config where business_name = 'Dr. Heriberto Valdivia'),
          objection_catalog = (select objection_catalog from tenant_config where business_name = 'Dr. Heriberto Valdivia')
    where tenant_id = '<tenant uuid>';
   ```
   Each entry is `{"slug","label","hints":[…]}`; `hints` are the synonyms the classifier sees
   next to the slug ("el 11" → `entrecejo`). `otro` is implicit — never an entry.
4. The client builds two GHL workflows: one that writes `paciente:`/`cotizo:`/`valorado`/`noshow:`
   from their own pipeline, and one that **removes `objecion:*` when a valoración is booked**.
   Without the second, a lead who already booked stays in the "precio" smart list.
5. Test on your contact: send "me interesa el botox, me molesta el 11 pero está caro" and check
   `bot_events` for `interest_tagged` / `zone_tagged` / `objection_tagged`, then the tags in GHL.

**Grow the catalog (weekly).** Anything outside the catalog lands as `zona:otro` /
`objecion:otro` **and** a contact note `[zona: otro] Lead dijo: «…»`. Read those notes; when a
term repeats, create the tag in GHL first, then:
```bash
node workers/scripts/segment-catalog.mjs <tenantId> zones list
node workers/scripts/segment-catalog.mjs <tenantId> zones add papada "papada" "doble mentón" "debajo de la barbilla"
node workers/scripts/segment-catalog.mjs <tenantId> objections add "sin-tiempo-ahora" "sin tiempo ahora"
node workers/scripts/segment-catalog.mjs <tenantId> zones remove papada
```
Takes effect on the next message — the prompt is built from the catalog each turn. The system
never grows a catalog on its own.

**Reading the results.**
```sql
-- zones and objections per week, one tenant
select date_trunc('week', created_at) wk, event_type, metadata->>'tag' tag, count(*)
  from bot_events
 where client_id = '<client uuid>' and event_type in ('zone_tagged','objection_tagged')
 group by 1,2,3 order by 1 desc, 4 desc;
-- what fell outside the catalog (the review queue)
select created_at, metadata->>'quote' from bot_events
 where client_id = '<client uuid>' and event_type = 'segment_note_added' order by 1 desc;
```

**When something looks off.**
- A tag appears in GHL with a different spelling than the smart list expects → the slug differs
  in one of the three places of step 1; fix `tagSlug` or the catalog, the old tag stays as history.
- No `zone_tagged` ever → `segment_tags` is false, or the catalog column is NULL/malformed
  (`parseCatalog` drops bad entries silently; `zones list` shows what the Worker sees).
- Follow-ups stopped for a contact → check `conversations.no_promos` and the `no-promos` tag;
  removing the tag in GHL turns them back on (`followup_aborted {reason:'no_promos'}` in events).
- A false positive (an objection tagged on a lead who only asked a question) → send the lead's
  message to the eval `worker/segment-classify.eval.ts` as a new case; the prompt wording or a
  hint is the fix, not code.

## 13. Funnel tags from appointment status — one GHL workflow, no branches (0074)

> Behaviour: [`business-logic.md` §9.4](business-logic.md). The table is `core/funnel-tags.ts`.

The client's workflows used to write `agendo:` / `valorado` / `noshow:` / `paciente:` with one
branch per calendar. Now the appointment webhook does it from **one** workflow per tenant and a
calendar map in `tenant_config.funnel_tags`. The status is always **verified live** with GHL —
the workflow's value is a hint, so a mis-wired branch cannot mark anyone a patient.

**The one workflow** (replaces every per-calendar status workflow; keep the 0049 "Customer Booked
Appointment" one if it already exists, or fold it in — `booked` and `confirmed` are one step):
1. Trigger **Appointment Status**, no filters (every calendar, every status).
2. A **switch on status** with one **Webhook** action per branch — same URL and header as §8
   (`POST <base>/webhooks/ghl/appointments`, `Authorization: Bearer <GHL_WORKFLOW_SECRET>`),
   custom data `action` **hardcoded** per branch: `confirmed`, `showed`, `noshow`, `cancelled`,
   and `booked` for New. Lowercase, no dash (`noshow`). There is no `{{appointment.status}}`
   merge tag in GHL — that is why the switch.

**The map.** Calendar ids from `node workers/scripts/ghl-calendars.mjs <tenantId>`; field ids from
Settings → Custom Fields (the id, never the name — resolving a name needs a scope we don't have):
```sql
update tenant_config set funnel_tags = '{
  "enabled": true,
  "calendars": {
    "<valoración calendarId>": {"slug": "valoracion", "kind": "assessment"},
    "<botox calendarId>":      {"slug": "botox",      "kind": "treatment"},
    "<laser calendarId>":      {"slug": "laser-co2",  "kind": "treatment"}
  },
  "fields": {"last_visit": "<fieldId ultima-visita>", "last_treatment": {"botox": "<fieldId ultimo-botox>"}}
}'::jsonb where tenant_id = '<tenant uuid>';
```
A calendar outside the map is ignored (warning in the log). A treatment slug without a
`last_treatment` field writes `ultima-visita` only. Slugs must match the `interes:` / `paciente:`
values (§12 step 1).

**What each status does** (`kind` = the calendar's):

| status | assessment | treatment |
|---|---|---|
| booked / confirmed / new | `agendo:<slug>`; removes every `objecion:*` | `agendo:<slug>` |
| showed | `valorado`; removes `noshow:<slug>`; `ultima-visita` = cita date | `paciente:<slug>`; removes `interes:`/`cotizo:`/`noshow:` of that slug; `ultima-visita` + `ultimo-<slug>` |
| noshow | `noshow:<slug>` | `noshow:<slug>` |
| cancelled | unchanged (§8: `cita-cancelada`) | unchanged |

Dates are the appointment's **start** in the tenant's clock, never the webhook's time. Idempotent
per (appointment, status) via `bot_events` `appointment_status`; a noshow later corrected to showed
applies the showed row (its removal covers the noshow tag). Writes go out in three batched calls
(add, remove, fields), each retried once; a failure logs `funnel_error` and leaves **no** dedupe
key, so re-marking the status in GHL replays it. The bot's own bookings fire the workflow too —
`agendo:valoracion` + the objection cleanup happen for them without touching `bookAppointment`.

**Add a treatment:** create its calendar; create in GHL `agendo:<slug>`, `noshow:<slug>`,
`paciente:<slug>` (and `interes:<slug>` for §12) plus the `ultimo-<slug>` date field; add one line
to `calendars` and, if recurring, one to `last_treatment`. No deploy.

**Workflows you can turn off** once this is on: every "appointment status → add/remove tag" and
"→ update field" workflow with calendar branches. Keep the confirmation/reminder ones.

**Reading it:** `select created_at, metadata from bot_events where event_type in
('funnel_tagged','funnel_error') and client_id = '<client uuid>' order by 1 desc;`

