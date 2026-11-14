import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { TenantContext, TurnContext } from '../../../core/types.js';
import type { FrontDeskConfig } from '../config.js';

vi.mock('../../../db/queries.js');
vi.mock('../../../payments/stripe.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../payments/stripe.js')>()),
  getStripeEnv: vi.fn(),
  createCheckoutSession: vi.fn(),
  expireCheckoutSession: vi.fn(),
}));

import * as q from '../../../db/queries.js';
import { createCheckoutSession, expireCheckoutSession, getStripeEnv } from '../../../payments/stripe.js';
import { PAYMENT_PENDING_TAG, PAYMENT_REVIEW_TAG } from '../../../ghl/tags.js';
import type { GhlClient } from '../../../ghl/client.js';
import { parseFrontDeskConfig } from '../config.js';
import { checkoutMethodsFor, describeHoldForModel, earliestPayableStartMs, paymentMethodsLabel, formatHoldAmount, holdDeadlineMs, openBookingHold, payableNoticeLabel, releaseBookingHold, workerBaseUrl } from './booking-hold.js';
import { SHORT_CODE_ALPHABET } from '../../../payments/pay-link.js';

const SHORT_LINK = new RegExp(`^https://thebotcrew-agents\\.floral-credit-be7e\\.workers\\.dev/p/[${SHORT_CODE_ALPHABET}]{10}$`);

const tenant = { tenantId: 't1', clientId: 'client1', ghlLocationId: 'loc1' } as unknown as TenantContext;
const turn = { ghlContactId: 'c1', ghlConversationId: 'conv1', channel: 'whatsapp' } as TurnContext;
const ghl = { addContactTags: vi.fn(), removeContactTags: vi.fn() } as unknown as GhlClient & {
  addContactTags: ReturnType<typeof vi.fn>;
  removeContactTags: ReturnType<typeof vi.fn>;
};

const NOW = Date.parse('2026-09-20T18:00:00Z');
const START = '2026-09-23T17:00:00.000Z';

function config(payment: Record<string, unknown> | null = { amount: 500 }, services: unknown[] = [{ name: 'Consulta' }]): FrontDeskConfig {
  return parseFrontDeskConfig({
    businessName: 'Clínica Demo',
    timezone: 'America/Mexico_City',
    tone: null,
    services,
    hours: {},
    calendars: { Consulta: 'cal1' },
    faq: [],
    promptOverrides: {},
    bookingPayment: payment,
  });
}

const env = { secretKey: 'sk_test', webhookSecret: 'whsec', mode: 'test' as const };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getStripeEnv).mockReturnValue(env);
  vi.mocked(createCheckoutSession).mockResolvedValue({ id: 'cs_1', url: 'https://checkout.stripe.com/c/pay/cs_1', expiresAt: 0 });
  vi.mocked(expireCheckoutSession).mockResolvedValue('expired');
  vi.mocked(q.createBookingHold).mockResolvedValue('hold-1');
  vi.mocked(q.logBotEvent).mockResolvedValue(undefined);
  vi.mocked(q.finishHold).mockResolvedValue(true);
  vi.mocked(q.getBookingHold).mockResolvedValue(null);
  ghl.addContactTags.mockResolvedValue(undefined);
  ghl.removeContactTags.mockResolvedValue(undefined);
});

describe('formatHoldAmount', () => {
  it('whole pesos without decimals, fractions with two, currency code upper', () => {
    expect(formatHoldAmount(50000, 'mxn')).toBe('$500 MXN');
    expect(formatHoldAmount(125050, 'mxn')).toBe('$1,250.50 MXN');
  });
});

describe('workerBaseUrl', () => {
  const saved = process.env.WORKER_URL;
  afterEach(() => {
    if (saved === undefined) delete process.env.WORKER_URL;
    else process.env.WORKER_URL = saved;
  });
  it('uses WORKER_URL without a trailing slash, else the known workers.dev base', () => {
    process.env.WORKER_URL = 'https://x.example/';
    expect(workerBaseUrl()).toBe('https://x.example');
    delete process.env.WORKER_URL;
    expect(workerBaseUrl()).toMatch(/^https:\/\/thebotcrew-agents\./);
  });
});

describe('openBookingHold', () => {
  const open = (cfg = config()) =>
    openBookingHold({ tenant, turn, config: cfg, ghl, ghlAppointmentId: 'appt1', serviceName: 'Consulta', startTime: START, frameTz: cfg.timezone, now: NOW });

  it('creates a 24h card session for the tenant amount, records the hold, tags pago-pendiente, returns link + labels', async () => {
    const res = await open();
    // The model gets the SHORT link, never Stripe's URL (0063).
    expect(res).toMatchObject({ paymentUrl: expect.stringMatching(SHORT_LINK), amountLabel: '$500 MXN' });
    expect('dueLabel' in res && res.dueLabel).toMatch(/lunes, 21 de septiembre/);

    expect(createCheckoutSession).toHaveBeenCalledWith(
      env,
      expect.objectContaining({
        amountCents: 50000,
        currency: 'mxn',
        productName: 'Apartado — Consulta · Clínica Demo',
        idempotencyKey: 'hold:appt1',
        metadata: expect.objectContaining({ ghlAppointmentId: 'appt1', clientId: 'client1', ghlConversationId: 'conv1' }),
      }),
    );
    const call = vi.mocked(createCheckoutSession).mock.calls[0]![1];
    expect(call.expiresAt.getTime()).toBe(NOW + 24 * 3600_000);
    expect(call.successUrl).toMatch(/\/pay\/ok$/);

    expect(q.createBookingHold).toHaveBeenCalledWith(
      expect.objectContaining({
        p_ghl_appointment_id: 'appt1',
        p_amount_cents: 50000,
        p_currency: 'mxn',
        p_stripe_session_id: 'cs_1',
        p_checkout_url: 'https://checkout.stripe.com/c/pay/cs_1',
        p_due_at: new Date(NOW + 24 * 3600_000).toISOString(),
        p_short_code: expect.stringMatching(new RegExp(`^[${SHORT_CODE_ALPHABET}]{10}$`)),
      }),
    );
    // The one reminder (0065): due is NOW+24h (13:00 CDMX), target = due − 3 h = 10:00 CDMX, awake → as is.
    expect(q.createBookingHold).toHaveBeenCalledWith(expect.objectContaining({ p_remind_at: new Date(NOW + 21 * 3600_000).toISOString() }));
    // The code in the row is the one in the link.
    const code = vi.mocked(q.createBookingHold).mock.calls[0]![0].p_short_code;
    expect('paymentUrl' in res && res.paymentUrl).toBe(`https://thebotcrew-agents.floral-credit-be7e.workers.dev/p/${code}`);
    expect(ghl.addContactTags).toHaveBeenCalledWith('c1', [PAYMENT_PENDING_TAG]);
    expect(q.logBotEvent).toHaveBeenCalledWith('client1', 'conv1', 'hold_created', expect.objectContaining({ amountCents: 50000 }));
  });

  it('a per-service deposit wins over the tenant amount; hold_hours and statement suffix ride along', async () => {
    const cfg = config({ amount: 500, hold_hours: 48, statement_suffix: 'DR VALDIVIA' }, [{ name: 'Consulta', deposit: 250 }]);
    const res = await open(cfg);
    expect(res).toMatchObject({ amountLabel: '$250 MXN' });
    const call = vi.mocked(createCheckoutSession).mock.calls[0]![1];
    expect(call.amountCents).toBe(25000);
    expect(call.statementSuffix).toBe('DR VALDIVIA');
    expect(call.expiresAt.getTime()).toBe(NOW + 48 * 3600_000);
  });

  it('Stripe not configured → error, nothing written, loud event', async () => {
    vi.mocked(getStripeEnv).mockReturnValue(null);
    const res = await open();
    expect(res).toEqual({ error: 'stripe_not_configured' });
    expect(createCheckoutSession).not.toHaveBeenCalled();
    expect(q.createBookingHold).not.toHaveBeenCalled();
  });

  it('Stripe rejects the session → error + payment_error event, no hold row', async () => {
    vi.mocked(createCheckoutSession).mockRejectedValue(new Error('[stripe] 400 nope'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await open();
    expect(res).toEqual({ error: 'checkout_session_failed' });
    expect(q.createBookingHold).not.toHaveBeenCalled();
    expect(q.logBotEvent).toHaveBeenCalledWith('client1', 'conv1', 'payment_error', expect.objectContaining({ stage: 'create_checkout_session' }));
    spy.mockRestore();
  });

  it('the hold row fails after the session exists → the orphan session is expired, error returned', async () => {
    vi.mocked(q.createBookingHold).mockRejectedValue(new Error('db down'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await open();
    expect(res).toEqual({ error: 'hold_row_failed' });
    expect(expireCheckoutSession).toHaveBeenCalledWith(env, 'cs_1', undefined);
    expect(ghl.addContactTags).not.toHaveBeenCalled();
    expect(q.logBotEvent).toHaveBeenCalledWith('client1', 'conv1', 'payment_error', expect.objectContaining({ stage: 'create_hold_row', stripeSessionId: 'cs_1' }));
    spy.mockRestore();
  });

  it('another run is mid-request with Stripe for this cita (409 idempotency_key_in_use) → hold_in_progress, nothing logged', async () => {
    vi.mocked(createCheckoutSession).mockRejectedValue(new Error('[stripe] createCheckoutSession failed 409: {"error":{"code":"idempotency_key_in_use"}}'));
    expect(await open()).toEqual({ error: 'hold_in_progress' });
    expect(q.logBotEvent).not.toHaveBeenCalled();
    expect(q.createBookingHold).not.toHaveBeenCalled();
  });

  it('the hold row fails because another run already stored this same session → its link is left live', async () => {
    vi.mocked(q.createBookingHold).mockRejectedValue(new Error('duplicate key value violates unique constraint "booking_holds_ghl_appointment_id_key"'));
    vi.mocked(q.getBookingHold).mockResolvedValue({ stripeSessionId: 'cs_1', status: 'pending' } as never);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await open()).toEqual({ error: 'hold_exists' });
    expect(expireCheckoutSession).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('a tag failure never fails the hold', async () => {
    ghl.addContactTags.mockRejectedValue(new Error('ghl down'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await open();
    expect('paymentUrl' in res).toBe(true);
    spy.mockRestore();
  });

  // 2026-09-22, live: a 6:30 a.m. cita got "paga antes de las 6:46 p.m." — a deadline AFTER
  // the cita. The deadline is the sooner of now + holdHours and cita − margin (default 2 h).
  it('a cita sooner than holdHours pulls the deadline to cita − margin (Stripe session included)', async () => {
    const soon = new Date(NOW + 5 * 3600_000).toISOString(); // cita in 5 h
    const res = await openBookingHold({ tenant, turn, config: config(), ghl, ghlAppointmentId: 'appt1', serviceName: 'Consulta', startTime: soon, frameTz: 'America/Mexico_City', now: NOW });
    expect('dueAt' in res && res.dueAt).toBe(new Date(NOW + 3 * 3600_000).toISOString());
    const call = vi.mocked(createCheckoutSession).mock.calls[0]![1];
    expect(call.expiresAt.getTime()).toBe(NOW + 3 * 3600_000);
    expect(q.createBookingHold).toHaveBeenCalledWith(expect.objectContaining({ p_due_at: new Date(NOW + 3 * 3600_000).toISOString() }));
  });

  it('a cita this afternoon: no reminder fits → p_remind_at null (0065)', async () => {
    const soon = new Date(NOW + 3.5 * 3600_000).toISOString(); // due in 1.5 h: earliest (+1 h) > latest (due − 1 h)
    await openBookingHold({ tenant, turn, config: config(), ghl, ghlAppointmentId: 'appt1', serviceName: 'Consulta', startTime: soon, frameTz: 'America/Mexico_City', now: NOW });
    expect(q.createBookingHold).toHaveBeenCalledWith(expect.objectContaining({ p_remind_at: null }));
  });

  it('reminder_hours_before: 0 turns the reminder off', async () => {
    await openBookingHold({ tenant, turn, config: config({ amount: 500, reminder_hours_before: 0 }), ghl, ghlAppointmentId: 'appt1', serviceName: 'Consulta', startTime: START, frameTz: 'America/Mexico_City', now: NOW });
    expect(q.createBookingHold).toHaveBeenCalledWith(expect.objectContaining({ p_remind_at: null }));
  });

  it('a cita too close to pay for → too_soon_to_pay, before Stripe is even called', async () => {
    const soon = new Date(NOW + 2 * 3600_000).toISOString(); // cita in 2 h: deadline would be now
    const res = await openBookingHold({ tenant, turn, config: config(), ghl, ghlAppointmentId: 'appt1', serviceName: 'Consulta', startTime: soon, frameTz: 'America/Mexico_City', now: NOW });
    expect(res).toEqual({ error: 'too_soon_to_pay' });
    expect(createCheckoutSession).not.toHaveBeenCalled();
    expect(q.createBookingHold).not.toHaveBeenCalled();
  });
});

describe('openBookingHold — Stripe Connect (0064)', () => {
  it('a tenant with stripe_account: the session is created ON that account, with the platform fee, and the row remembers it', async () => {
    const cfg = config({ amount: 500, stripe_account: 'acct_1UIf7kBByPT1k8lc', platform_fee: 150 });
    const res = await openBookingHold({ tenant, turn, config: cfg, ghl, ghlAppointmentId: 'appt1', serviceName: 'Consulta', startTime: START, frameTz: cfg.timezone, now: NOW });
    expect('paymentUrl' in res).toBe(true);
    const call = vi.mocked(createCheckoutSession).mock.calls[0]![1];
    expect(call.stripeAccount).toBe('acct_1UIf7kBByPT1k8lc');
    expect(call.applicationFeeCents).toBe(15000);
    expect(q.createBookingHold).toHaveBeenCalledWith(expect.objectContaining({ p_stripe_account: 'acct_1UIf7kBByPT1k8lc' }));
    expect(q.logBotEvent).toHaveBeenCalledWith('client1', 'conv1', 'hold_created', expect.objectContaining({ stripeAccount: 'acct_1UIf7kBByPT1k8lc' }));
  });

  it('without stripe_account: no header, no fee, NULL on the row (the platform account)', async () => {
    await openBookingHold({ tenant, turn, config: config(), ghl, ghlAppointmentId: 'appt1', serviceName: 'Consulta', startTime: START, frameTz: 'America/Mexico_City', now: NOW });
    const call = vi.mocked(createCheckoutSession).mock.calls[0]![1];
    expect(call.stripeAccount).toBeUndefined();
    expect(call.applicationFeeCents).toBeUndefined();
    expect(q.createBookingHold).toHaveBeenCalledWith(expect.objectContaining({ p_stripe_account: null }));
  });

  it('a failed hold row expires the orphan session on the connected account', async () => {
    const cfg = config({ amount: 500, stripe_account: 'acct_x' });
    vi.mocked(q.createBookingHold).mockRejectedValue(new Error('db down'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await openBookingHold({ tenant, turn, config: cfg, ghl, ghlAppointmentId: 'appt1', serviceName: 'Consulta', startTime: START, frameTz: cfg.timezone, now: NOW });
    expect(expireCheckoutSession).toHaveBeenCalledWith(env, 'cs_1', 'acct_x');
    spy.mockRestore();
  });

  it('releasing a hold expires the session on the account the ROW remembers, not the config', async () => {
    vi.mocked(q.getBookingHold).mockResolvedValue({
      id: 'hold-1', ghlAppointmentId: 'appt1', stripeSessionId: 'cs_1', checkoutUrl: 'u', shortCode: null, stripeAccount: 'acct_row',
      amountCents: 50000, currency: 'mxn', status: 'pending', dueAt: '2026-09-21T18:00:00Z', paidAt: null,
    });
    await releaseBookingHold({ tenant, ghl, ghlContactId: 'c1', ghlConversationId: 'conv1', ghlAppointmentId: 'appt1' });
    expect(expireCheckoutSession).toHaveBeenCalledWith(env, 'cs_1', 'acct_row');
  });
});

describe('holdDeadlineMs / earliestPayableStartMs / payableNoticeLabel', () => {
  const H = 3600_000;
  const pay = { holdHours: 24, deadlineMarginHours: 2 };
  it('far cita → now + holdHours', () => {
    expect(holdDeadlineMs(NOW, NOW + 3 * 24 * H, pay)).toBe(NOW + 24 * H);
  });
  it('near cita → cita − margin', () => {
    expect(holdDeadlineMs(NOW, NOW + 6 * H, pay)).toBe(NOW + 4 * H);
  });
  it("closer than Stripe's 30-minute minimum → null", () => {
    expect(holdDeadlineMs(NOW, NOW + 2 * H + 29 * 60_000, pay)).toBeNull();
    expect(holdDeadlineMs(NOW, NOW + 2 * H + 30 * 60_000, pay)).toBe(NOW + 30 * 60_000);
  });
  it('margin 0 → the cita itself is the deadline', () => {
    expect(holdDeadlineMs(NOW, NOW + 1 * H, { holdHours: 24, deadlineMarginHours: 0 })).toBe(NOW + 1 * H);
  });
  it('earliestPayableStartMs = now + margin + 30 min; the label says it in hours or minutes', () => {
    expect(earliestPayableStartMs(NOW, pay)).toBe(NOW + 2 * H + 30 * 60_000);
    expect(payableNoticeLabel(pay)).toBe('2.5 h');
    expect(payableNoticeLabel({ deadlineMarginHours: 0 })).toBe('30 min');
    expect(payableNoticeLabel({ deadlineMarginHours: 1.5 })).toBe('2 h');
  });
  it('the config default is a 2 h margin; deadline_margin_hours overrides it', () => {
    expect(config().bookingPayment?.deadlineMarginHours).toBe(2);
    expect(config({ amount: 500, deadline_margin_hours: 0.5 }).bookingPayment?.deadlineMarginHours).toBe(0.5);
  });
});

describe('releaseBookingHold', () => {
  const hold = (status: string) => ({
    id: 'hold-1', ghlAppointmentId: 'appt1', stripeSessionId: 'cs_1', checkoutUrl: 'u', shortCode: null, stripeAccount: null, amountCents: 50000, currency: 'mxn', status, dueAt: '2026-09-21T18:00:00Z', paidAt: null,
  });
  const release = () => releaseBookingHold({ tenant, ghl, ghlContactId: 'c1', ghlConversationId: 'conv1', ghlAppointmentId: 'appt1' });

  it('no hold → none, nothing touched', async () => {
    vi.mocked(q.getBookingHold).mockResolvedValue(null);
    expect(await release()).toBe('none');
    expect(q.finishHold).not.toHaveBeenCalled();
  });

  it('pending → cancelled: session expired, tag removed, event logged', async () => {
    vi.mocked(q.getBookingHold).mockResolvedValue(hold('pending') as never);
    expect(await release()).toBe('released');
    expect(q.finishHold).toHaveBeenCalledWith('hold-1', 'cancelled');
    expect(expireCheckoutSession).toHaveBeenCalledWith(env, 'cs_1', null);
    expect(ghl.removeContactTags).toHaveBeenCalledWith('c1', [PAYMENT_PENDING_TAG]);
    expect(q.logBotEvent).toHaveBeenCalledWith('client1', 'conv1', 'hold_released', expect.objectContaining({ status: 'pending' }));
  });

  it('paid → left as is, flagged pago-revisar, no Stripe call', async () => {
    vi.mocked(q.getBookingHold).mockResolvedValue(hold('paid') as never);
    expect(await release()).toBe('paid');
    expect(q.finishHold).not.toHaveBeenCalled();
    expect(expireCheckoutSession).not.toHaveBeenCalled();
    expect(ghl.addContactTags).toHaveBeenCalledWith('c1', [PAYMENT_REVIEW_TAG]);
    expect(q.logBotEvent).toHaveBeenCalledWith('client1', 'conv1', 'hold_released', expect.objectContaining({ status: 'paid', review: true }));
  });

  it('the race: a payment lands between the read and the cancel → re-read as paid', async () => {
    vi.mocked(q.getBookingHold).mockResolvedValueOnce(hold('pending') as never).mockResolvedValueOnce(hold('paid') as never);
    vi.mocked(q.finishHold).mockResolvedValue(false);
    expect(await release()).toBe('paid');
    expect(expireCheckoutSession).not.toHaveBeenCalled();
    expect(ghl.addContactTags).toHaveBeenCalledWith('c1', [PAYMENT_REVIEW_TAG]);
  });

  it('expired / cancelled → none (already closed)', async () => {
    vi.mocked(q.getBookingHold).mockResolvedValue(hold('expired') as never);
    expect(await release()).toBe('none');
    expect(q.finishHold).not.toHaveBeenCalled();
  });
});

describe('describeHoldForModel', () => {
  const tz = 'America/Mexico_City';
  const base = { checkoutUrl: 'https://pay/x', shortCode: null, amountCents: 50000, currency: 'mxn', dueAt: '2026-09-21T18:00:00Z' };
  it('pending → link, amount, deadline, and the "don\'t assume paid" rule', () => {
    const s = describeHoldForModel({ ...base, status: 'pending' }, tz, tz);
    expect(s).toContain('APARTADA');
    expect(s).toContain('$500 MXN');
    expect(s).toContain('https://pay/x');
    expect(s).toMatch(/lunes, 21 de septiembre/);
    expect(s).toContain('no la des por pagada');
  });
  // 2026-09-22: the model pasted the link and then the words that followed it in the note.
  // So the link is the LAST thing, alone on its own line — and the short one when there is a code.
  it('pending → the link is the last thing in the note, on its own line; short when the hold has a code', () => {
    const legacy = describeHoldForModel({ ...base, status: 'pending' }, tz, tz);
    expect(legacy.endsWith('\nhttps://pay/x')).toBe(true);
    const short = describeHoldForModel({ ...base, shortCode: 'abcdefghjk', status: 'pending' }, tz, tz);
    expect(short.endsWith('\nhttps://thebotcrew-agents.floral-credit-be7e.workers.dev/p/abcdefghjk')).toBe(true);
    expect(short).not.toContain('https://pay/x');
    expect(short).toContain('no abre');
  });
  it('paid → confirmed; paid_late → under review; expired → released; none → empty', () => {
    expect(describeHoldForModel({ ...base, status: 'paid' }, tz, tz)).toContain('PAGADA');
    expect(describeHoldForModel({ ...base, status: 'paid_late' }, tz, tz)).toContain('revisando');
    expect(describeHoldForModel({ ...base, status: 'expired' }, tz, tz)).toContain('se liberó');
    expect(describeHoldForModel(null, tz, tz)).toBe('');
  });
});

describe('payment methods (card / SPEI / OXXO)', () => {
  const HOUR = 3600_000;

  it('checkoutMethodsFor: OXXO only when the cita is ≥ 72 h away; never an empty list', () => {
    expect(checkoutMethodsFor(['card', 'spei', 'oxxo'], NOW, NOW + 72 * HOUR)).toEqual(['card', 'spei', 'oxxo']);
    expect(checkoutMethodsFor(['card', 'spei', 'oxxo'], NOW, NOW + 71 * HOUR)).toEqual(['card', 'spei']);
    expect(checkoutMethodsFor(['oxxo'], NOW, NOW + 10 * HOUR)).toEqual(['card']);
  });

  it('paymentMethodsLabel reads as one Spanish list', () => {
    expect(paymentMethodsLabel(['card'])).toBe('tarjeta');
    expect(paymentMethodsLabel(['card', 'spei'])).toBe('tarjeta o transferencia SPEI');
    expect(paymentMethodsLabel(['card', 'spei', 'oxxo'])).toBe('tarjeta, transferencia SPEI o efectivo en OXXO');
  });

  it('config: payment_methods parses (default card), an unknown method turns the feature off loudly', () => {
    expect(config({ amount: 500 }).bookingPayment?.paymentMethods).toEqual(['card']);
    expect(config({ amount: 500, payment_methods: ['card', 'spei', 'oxxo'] }).bookingPayment?.paymentMethods).toEqual(['card', 'spei', 'oxxo']);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(config({ amount: 500, payment_methods: ['paypal'] }).bookingPayment).toBeNull();
    err.mockRestore();
  });

  it('openBookingHold passes the cita\'s methods to Stripe, logs them, and returns the label', async () => {
    const cfg = config({ amount: 500, payment_methods: ['card', 'spei', 'oxxo'] });
    // START is 71 h after NOW → no OXXO for this cita.
    const res = await openBookingHold({ tenant, turn, config: cfg, ghl, ghlAppointmentId: 'appt1', serviceName: 'Consulta', startTime: START, frameTz: cfg.timezone, now: NOW });
    expect(vi.mocked(createCheckoutSession).mock.calls[0]![1].paymentMethods).toEqual(['card', 'spei']);
    expect('methodsLabel' in res && res.methodsLabel).toBe('tarjeta o transferencia SPEI');
    expect(q.logBotEvent).toHaveBeenCalledWith('client1', 'conv1', 'hold_created', expect.objectContaining({ paymentMethods: ['card', 'spei'] }));
  });
});
