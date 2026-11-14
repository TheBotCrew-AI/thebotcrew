import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { TenantContext } from '../core/types.js';

vi.mock('../db/queries.js');
const ghl = {
  removeContactTags: vi.fn(),
  addContactNote: vi.fn(),
  getContactAppointments: vi.fn(),
  listCalendars: vi.fn(),
};
vi.mock('../ghl/client.js', () => ({ GhlClient: vi.fn(() => ghl) }));
vi.mock('./system-message.js', () => ({ sendSystemMessage: vi.fn() }));
vi.mock('../roles/front-desk/tools/booking-hold.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../roles/front-desk/tools/booking-hold.js')>()),
  openBookingHold: vi.fn(),
}));

import * as q from '../db/queries.js';
import { GENERATE_PAY_LINK_TAG } from '../ghl/tags.js';
import { openBookingHold } from '../roles/front-desk/tools/booking-hold.js';
import { sendSystemMessage } from './system-message.js';
import { handleStaffPayLink, pickUpcomingCita } from './staff-pay-link.js';

const NOW = Date.parse('2026-11-14T18:00:00Z');
const IN_5_DAYS = '2026-11-19T22:15:00.000Z';
const IN_9_DAYS = '2026-11-23T22:15:00.000Z';

const rawConfig = (bookingPayment: unknown = { amount: 500, payment_methods: ['card', 'oxxo'], policy_note: 'El depósito no es reembolsable.' }) => ({
  businessName: 'Dr. Heriberto Valdivia',
  timezone: 'America/Chihuahua',
  services: [{ name: 'Consulta' }, { name: 'Consulta de Bariatría' }],
  calendars: { Consulta: 'cal_consulta', 'Consulta de Bariatría': 'cal_bari' },
  bookingPayment,
});
const tenantWith = (cfg = rawConfig()) => ({ tenantId: 't1', clientId: 'client1', config: cfg }) as unknown as TenantContext;

const OPENED = {
  paymentUrl: 'https://tbcpagos.com/p/abcdefghjk',
  dueAt: '2026-11-15T18:00:00.000Z',
  amountLabel: '$500 MXN',
  dueLabel: 'domingo, 15 de noviembre, 11:00 a.m.',
  methodsLabel: 'tarjeta o efectivo en OXXO',
};

beforeEach(() => {
  vi.clearAllMocks();
  ghl.removeContactTags.mockResolvedValue(undefined);
  ghl.addContactNote.mockResolvedValue(undefined);
  ghl.getContactAppointments.mockResolvedValue([
    { id: 'appt_later', startTime: IN_9_DAYS, status: 'new', calendarId: 'cal_consulta' },
    { id: 'appt_next', startTime: IN_5_DAYS, status: 'confirmed', calendarId: 'cal_bari' },
  ]);
  ghl.listCalendars.mockResolvedValue([{ id: 'cal_botox', name: 'Bótox' }]);
  vi.mocked(q.getContactSendTarget).mockResolvedValue({ ghlConversationId: 'conv1', channel: 'whatsapp', contactPhone: '+526141234567' });
  vi.mocked(q.getBookingHold).mockResolvedValue(null);
  vi.mocked(q.logBotEvent).mockResolvedValue(undefined);
  vi.mocked(openBookingHold).mockResolvedValue(OPENED);
  vi.mocked(sendSystemMessage).mockResolvedValue('sent');
});

describe('pickUpcomingCita', () => {
  const cal = { Consulta: 'cal_consulta' };
  const names = new Map([['cal_botox', 'Bótox']]);
  it('soonest upcoming, active, on any calendar — a mapped calendar names its service', () => {
    const pick = pickUpcomingCita(
      [
        { id: 'past', startTime: '2026-11-13T18:00:00Z', calendarId: 'cal_consulta' },
        { id: 'cancelled', startTime: '2026-11-15T18:00:00Z', status: 'cancelled', calendarId: 'cal_consulta' },
        { id: 'deleted', startTime: '2026-11-15T19:00:00Z', calendarId: 'cal_consulta', deleted: true },
        { id: 'later', startTime: '2026-11-20T18:00:00Z', status: 'new', calendarId: 'cal_botox' },
        { id: 'next', startTime: '2026-11-16T18:00:00Z', status: 'confirmed', calendarId: 'cal_consulta' },
      ],
      cal,
      names,
      NOW,
    );
    expect(pick).toEqual({ id: 'next', startTime: '2026-11-16T18:00:00Z', serviceName: 'Consulta' });
  });

  it('a calendar the bot does not map → named after the GHL calendar; unknown name → "Cita"', () => {
    expect(pickUpcomingCita([{ id: 'b', startTime: '2026-11-16T18:00:00Z', calendarId: 'cal_botox' }], cal, names, NOW)?.serviceName).toBe('Bótox');
    expect(pickUpcomingCita([{ id: 'x', startTime: '2026-11-16T18:00:00Z', calendarId: 'cal_x' }], cal, names, NOW)?.serviceName).toBe('Cita');
  });

  it('nothing upcoming → null', () => {
    expect(pickUpcomingCita([{ id: 'x', startTime: '2026-11-15T18:00:00Z', status: 'noshow', calendarId: 'cal_consulta' }], cal, names, NOW)).toBeNull();
  });
});

describe('handleStaffPayLink', () => {
  it('removes the tag first, opens the hold for the next cita, sends past the human pause, notes the link', async () => {
    expect(await handleStaffPayLink(tenantWith(), 'c1', NOW)).toBe('sent');
    expect(ghl.removeContactTags).toHaveBeenCalledWith('c1', [GENERATE_PAY_LINK_TAG]);
    expect(ghl.removeContactTags.mock.invocationCallOrder[0]!).toBeLessThan(vi.mocked(openBookingHold).mock.invocationCallOrder[0]!);
    expect(openBookingHold).toHaveBeenCalledWith(
      expect.objectContaining({
        ghlAppointmentId: 'appt_next',
        serviceName: 'Consulta de Bariatría',
        startTime: IN_5_DAYS,
        turn: expect.objectContaining({ ghlConversationId: 'conv1', ghlContactId: 'c1', channel: 'whatsapp' }),
        now: NOW,
      }),
    );
    const sent = vi.mocked(sendSystemMessage).mock.calls[0]![0];
    expect(sent).toMatchObject({ ghlConversationId: 'conv1', channel: 'whatsapp', requestedByStaff: true });
    expect(sent.text).toContain('$500 MXN');
    expect(sent.text).toContain('tarjeta o efectivo en OXXO');
    expect(sent.text).toContain('no es reembolsable');
    expect(sent.text.split('\n').at(-1)).toBe(OPENED.paymentUrl);
    expect(ghl.addContactNote).toHaveBeenCalledWith('c1', expect.stringContaining(OPENED.paymentUrl));
    expect(q.logBotEvent).not.toHaveBeenCalled();
  });

  it('a cita on a calendar the bot does not book (Bótox) → tenant amount, named after the calendar', async () => {
    ghl.getContactAppointments.mockResolvedValue([{ id: 'appt_botox', startTime: IN_5_DAYS, status: 'new', calendarId: 'cal_botox' }]);
    expect(await handleStaffPayLink(tenantWith(), 'c1', NOW)).toBe('sent');
    expect(ghl.listCalendars).toHaveBeenCalled();
    expect(openBookingHold).toHaveBeenCalledWith(expect.objectContaining({ ghlAppointmentId: 'appt_botox', serviceName: 'Bótox' }));
  });

  it('every cita on a mapped calendar → no calendar listing call', async () => {
    await handleStaffPayLink(tenantWith(), 'c1', NOW);
    expect(ghl.listCalendars).not.toHaveBeenCalled();
  });

  it('only_variants does not apply: the team asked for this cita to be paid', async () => {
    const t = tenantWith(rawConfig({ amount: 500, only_variants: ['i01'] }));
    expect(await handleStaffPayLink(t, 'c1', NOW)).toBe('sent');
    expect(vi.mocked(openBookingHold).mock.calls[0]![0].config.bookingPayment).toMatchObject({ amount: 500 });
  });

  it('the tag cannot be removed → nothing else runs (a retry would loop on our own tag writes)', async () => {
    ghl.removeContactTags.mockRejectedValue(new Error('401'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await handleStaffPayLink(tenantWith(), 'c1', NOW)).toBe('tag_removal_failed');
    expect(openBookingHold).not.toHaveBeenCalled();
    expect(sendSystemMessage).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('the channel refuses the send → the note tells the team to send it themselves', async () => {
    vi.mocked(sendSystemMessage).mockResolvedValue('failed');
    expect(await handleStaffPayLink(tenantWith(), 'c1', NOW)).toBe('not_delivered');
    expect(ghl.addContactNote).toHaveBeenCalledWith('c1', expect.stringMatching(/NO le llegó.*\n.*abcdefghjk$/s));
    expect(q.logBotEvent).toHaveBeenCalledWith('client1', 'conv1', 'payment_error', expect.objectContaining({ outcome: 'not_delivered' }));
  });

  it('a pending hold for that cita → the same link again, no second hold', async () => {
    vi.mocked(q.getBookingHold).mockResolvedValue({
      status: 'pending', shortCode: 'zzzzzzzzzz', checkoutUrl: 'https://checkout.stripe.com/x', amountCents: 50000, currency: 'mxn', dueAt: '2026-11-15T18:00:00.000Z',
    } as never);
    expect(await handleStaffPayLink(tenantWith(), 'c1', NOW)).toBe('resent');
    expect(openBookingHold).not.toHaveBeenCalled();
    const text = vi.mocked(sendSystemMessage).mock.calls[0]![0].text;
    expect(text).toMatch(/\/p\/zzzzzzzzzz$/);
    expect(text).toContain('$500');
    expect(text).toContain('OXXO');
  });

  it('a pending hold opened seconds ago → the same tag burst: silent, nothing sent or noted', async () => {
    vi.mocked(q.getBookingHold).mockResolvedValue({
      status: 'pending', shortCode: 'zzzzzzzzzz', checkoutUrl: 'x', amountCents: 50000, currency: 'mxn', dueAt: '2026-11-15T18:00:00.000Z',
      createdAt: new Date(NOW - 20_000).toISOString(),
    } as never);
    expect(await handleStaffPayLink(tenantWith(), 'c1', NOW)).toBe('concurrent');
    expect(sendSystemMessage).not.toHaveBeenCalled();
    expect(ghl.addContactNote).not.toHaveBeenCalled();
  });

  it('another run is mid-request with Stripe (hold_in_progress) → silent', async () => {
    vi.mocked(openBookingHold).mockResolvedValue({ error: 'hold_in_progress' });
    expect(await handleStaffPayLink(tenantWith(), 'c1', NOW)).toBe('concurrent');
    expect(ghl.addContactNote).not.toHaveBeenCalled();
    expect(q.logBotEvent).not.toHaveBeenCalled();
  });

  it('a paid cita → note only, nothing sent', async () => {
    vi.mocked(q.getBookingHold).mockResolvedValue({ status: 'paid' } as never);
    expect(await handleStaffPayLink(tenantWith(), 'c1', NOW)).toBe('already_paid');
    expect(sendSystemMessage).not.toHaveBeenCalled();
    expect(ghl.addContactNote).toHaveBeenCalledWith('c1', expect.stringContaining('ya está pagada'));
  });

  it('no upcoming cita → note + payment_error, no hold', async () => {
    ghl.getContactAppointments.mockResolvedValue([]);
    expect(await handleStaffPayLink(tenantWith(), 'c1', NOW)).toBe('no_appointment');
    expect(openBookingHold).not.toHaveBeenCalled();
    expect(ghl.addContactNote).toHaveBeenCalledWith('c1', expect.stringContaining('no encontré una cita'));
  });

  it('no conversation with the bot → note, no hold', async () => {
    vi.mocked(q.getContactSendTarget).mockResolvedValue(null);
    expect(await handleStaffPayLink(tenantWith(), 'c1', NOW)).toBe('no_conversation');
    expect(openBookingHold).not.toHaveBeenCalled();
  });

  it('tenant without booking_payment → note, nothing else', async () => {
    expect(await handleStaffPayLink(tenantWith(rawConfig(null)), 'c1', NOW)).toBe('payments_off');
    expect(q.getContactSendTarget).not.toHaveBeenCalled();
  });

  it('the cita is too soon to pay → the note says why', async () => {
    vi.mocked(openBookingHold).mockResolvedValue({ error: 'too_soon_to_pay' });
    expect(await handleStaffPayLink(tenantWith(), 'c1', NOW)).toBe('hold_failed');
    expect(ghl.addContactNote).toHaveBeenCalledWith('c1', expect.stringContaining('demasiado pronto'));
    expect(sendSystemMessage).not.toHaveBeenCalled();
  });

  it('a second delivery of the same webhook (hold_exists) → silent: the first run sends', async () => {
    vi.mocked(openBookingHold).mockResolvedValue({ error: 'hold_exists' });
    expect(await handleStaffPayLink(tenantWith(), 'c1', NOW)).toBe('concurrent');
    expect(sendSystemMessage).not.toHaveBeenCalled();
    expect(ghl.addContactNote).not.toHaveBeenCalled();
  });
});
