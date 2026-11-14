import { describe, it, expect } from 'vitest';
import { buildHoldExpiredMessage, buildHoldPaidLateMessage, buildHoldPaidMessage, buildHoldLinkMessage, buildHoldReminderMessage } from './hold-messages.js';

describe('hold messages (LLM-free)', () => {
  // Live 2026-09-23 (Heriberto's Connect test): "…3:45 p.m.." — the label already ends in a period.
  it('paid: no double period after a "p.m." label, still a period after a plain one', () => {
    expect(buildHoldPaidMessage('lunes, 28 de septiembre, 3:45 p.m.', 'Dr. Heriberto Valdivia')).toContain('3:45 p.m. Si algo');
    expect(buildHoldPaidMessage('lunes, 28 de septiembre, 3:45 p.m.', 'X')).not.toContain('..');
    expect(buildHoldPaidMessage('lunes 28, 15:45', 'X')).toContain('15:45. Si algo');
  });
  // Live 2026-09-26: "tu cita en Dr. Heriberto Valdivia" — "en" only reads right for a place,
  // and a business can be a person's name. "con" / "del equipo de" read right for both.
  it('the business name reads right whether it is a clinic or a person', () => {
    const paid = buildHoldPaidMessage('lunes, 28 de septiembre, 3:45 p.m.', 'Dr. Heriberto Valdivia');
    expect(paid).toContain('tu cita con Dr. Heriberto Valdivia quedó confirmada');
    expect(paid).not.toContain('cita en ');
    expect(buildHoldPaidLateMessage('Dr. Heriberto Valdivia')).toContain('Alguien del equipo de Dr. Heriberto Valdivia');
  });
  it('expired and paid_late carry the label / the business, nothing about refunds', () => {
    expect(buildHoldExpiredMessage('lunes, 28 de septiembre, 3:45 p.m.')).toContain('3:45 p.m. y el lugar');
    expect(buildHoldPaidLateMessage('Clínica')).toContain('Clínica');
    expect(buildHoldPaidLateMessage('Clínica')).not.toMatch(/reembolso|devoluci/);
  });
  it('reminder (0065): cita, deadline, "ignora si ya pagaste", and the link LAST on its own line', () => {
    const m = buildHoldReminderMessage('lunes, 28 de septiembre, 3:45 p.m.', 'lunes, 28 de septiembre, 1:45 p.m.', 'https://tbcpagos.com/p/abcdefghjk');
    expect(m).toContain('3:45 p.m. sigue apartado hasta el lunes, 28 de septiembre, 1:45 p.m. Si ya lo pagaste');
    expect(m.endsWith('\nhttps://tbcpagos.com/p/abcdefghjk')).toBe(true);
    expect(m).not.toContain('..');
  });
});

describe('buildHoldLinkMessage (generar-liga)', () => {
  const base = {
    citaLabel: 'lunes, 30 de noviembre, 4:15 p.m.',
    businessName: 'Dr. Heriberto Valdivia',
    amountLabel: '$500 MXN',
    deadlineLabel: 'martes, 17 de noviembre, 1:00 p.m.',
    paymentUrl: 'https://tbcpagos.com/p/abcdefghjk',
  };

  it('cita, amount, methods, deadline, policy, and the link alone on the last line', () => {
    const m = buildHoldLinkMessage({ ...base, methodsLabel: 'tarjeta o efectivo en OXXO', policyNote: 'El depósito no es reembolsable.' });
    expect(m).toContain('30 de noviembre, 4:15 p.m. Para');
    expect(m).toContain('$500 MXN, que puedes pagar con tarjeta o efectivo en OXXO hasta el martes, 17 de noviembre, 1:00 p.m. El depósito');
    expect(m.split('\n').at(-1)).toBe(base.paymentUrl);
    expect(m).not.toMatch(/\.\./);
  });

  it('card only and no policy: no "con tarjeta", no dangling space', () => {
    const m = buildHoldLinkMessage({ ...base, methodsLabel: 'tarjeta' });
    expect(m).not.toContain('con tarjeta');
    expect(m).toContain('1:00 p.m. Aquí tienes la liga de pago:\n');
  });
});
