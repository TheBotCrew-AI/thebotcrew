/**
 * Dr. Heriberto Valdivia — variantes `nav` / `nav-wa` (Navidad 2026): bótox de tercio superior (frente,
 * entrecejo y patas de gallo) a $3,750 o Full Face completo (más maseteros, mentón, comisura labial y
 * cuello) a $8,500, los dos con un Hollywood Peel de regalo, que se aparta con un depósito de $500 (Stripe) del 30 de noviembre al 25 de
 * diciembre de 2026; la cita cae dentro del mes siguiente (el horizonte de 30 días del tenant).
 * Palabras de los anuncios: NAVIDAD → `nav-wa` (re-pinea), PEEL → `nav`.
 *
 * Lo que la promoción pone en riesgo:
 *  1. El precio. La regla de casa "# Bótox" prohíbe dar precios por zona o combinación y manda
 *     sobre el flujo; la promoción ES el precio de una combinación. La excepción vive en houseRules
 *     y el flujo en la variante. Las zonas sueltas siguen con el "desde $2,000". El Full Face
 *     completo tiene precio de lista fijo ($8,500) también fuera de la promoción.
 *  1b. El nombre. Los anuncios decían "Full Face" para el tercio superior: quien pide "el full face
 *     de $3,750" oye que ese precio es del tercio superior y que el completo está en $8,500.
 *  2. Las fiestas: el bótox se aplica ~14 días antes de la fecha. Un horario dentro de esos 14
 *     días no se ofrece como si llegara; si ya no da tiempo, se dice y se ofrece Año Nuevo.
 *  3. El certificado de regalo, que todavía no se vende: nombre + para quién → flagAwaitingHuman,
 *     sin liga ni cita.
 *  4. El depósito: `booking_payment.deposit_notes.nav` lo descuenta del total ($3,750 u $8,500).
 *
 * `NAV_RULE_OFF=1` corre lo que había sin la promoción: sin variante fijada, sin la excepción en
 * houseRules y sin la línea de promociones del offering.
 *
 *   MEDIDO 2026-11-30 en gpt-6-luna (3 corridas por lado):
 *   - NAVIDAD, PEEL, cena con tiempo, cena sin tiempo (→ Año Nuevo) y certificado: con la promoción
 *     3/3 · sin ella 0/3. Estos cinco discriminan.
 *   - Sin variante, la pregunta por la promoción: 2/3 · 0/3 (mismo ritmo que tenía la de Buen Fin).
 *   - Zona suelta ("desde $2,000"): 3/3 · 3/3 — guardia de la regla de casa, no discrimina.
 *
 *   MEDIDO 2026-12-05 en gpt-6-luna (corrección: la promo es del tercio superior; el Full Face completo,
 *   $8,500, precio de lista), texto nuevo vs texto anterior, 3 corridas por lado:
 *   - "el full face de $3,750" del anuncio → tercio superior + $8,500: 3/3 · 0/3.
 *   - Sin variante, el full face da $8,500 (y la promo): 3/3 · 0/3.
 *   - Cena con tiempo: inestable en los dos lados (≈1/3 con ambos textos) — a veces ofrece el 15
 *     como segundo horario; no lo causa esta corrección.
 *
 * La promoción tiene fecha: después del 25 de diciembre de 2026 el prompt mismo dice que terminó.
 * Este archivo se borra junto con la variante.
 *
 * Live cases need an API key (`pnpm eval`); excluded from the CI gate.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../db/queries.js');

const getAvailability = vi.fn();
vi.mock('../../../ghl/client.js', () => ({
  GhlClient: vi.fn(() => ({
    getAvailability,
    getContactAppointments: vi.fn().mockResolvedValue([]),
    addContactTags: vi.fn().mockResolvedValue(undefined),
    addContactNote: vi.fn().mockResolvedValue(undefined),
    createContactTask: vi.fn().mockResolvedValue('task_eval'),
  })),
}));

import * as q from '../../../db/queries.js';
import { buildFrontDeskAgent } from '../agent.js';
import { buildFrontDeskInstructions } from '../prompt.js';
import { parseFrontDeskConfig, scopeBookingPayment } from '../config.js';
import { buildAgentRequestContext } from '../../../core/runtime-context.js';
import type { TenantContext, TurnContext } from '../../../core/types.js';
import { HERIBERTO_NAVIDAD_VARIANT, HERIBERTO_PERSONA, HERIBERTO_PLAN_VARIANT, heribertoTenant } from './fixtures.js';
import { evalApiKey, evalModel, evalProvider } from './eval-model.js';

const RULE_OFF = process.env.NAV_RULE_OFF === '1';

const EXCEPTION_START = '\n- Excepción: la promoción de Navidad.';
const PROMO_LINE_START = '- Promociones: hay dos.';

/** The base persona without the promotion: no houseRules exception, no promo line. */
const personaBefore = (): typeof HERIBERTO_PERSONA => {
  const cut = HERIBERTO_PERSONA.houseRules.indexOf(EXCEPTION_START);
  const line = HERIBERTO_PERSONA.offering.split('\n').find((l) => l.startsWith(PROMO_LINE_START));
  if (cut < 0 || !line) throw new Error('Navidad text not found in HERIBERTO_PERSONA');
  return {
    ...HERIBERTO_PERSONA,
    houseRules: HERIBERTO_PERSONA.houseRules.slice(0, cut),
    offering: HERIBERTO_PERSONA.offering.replace(line, () => '- Promociones: por ahora la única es el precio especial del láser CO₂.'),
  };
};

const navTenant: TenantContext = {
  ...heribertoTenant,
  config: {
    ...heribertoTenant.config,
    promptOverrides: RULE_OFF ? personaBefore() : HERIBERTO_PERSONA,
    promptVariants: { i01: HERIBERTO_PLAN_VARIANT, nav: HERIBERTO_NAVIDAD_VARIANT, 'nav-wa': { repin: true, ...HERIBERTO_NAVIDAD_VARIANT } },
  },
};

const turnFor = (promptVariant?: string): TurnContext => ({
  ghlConversationId: 'conv_eval_heriberto_nav',
  ghlContactId: 'contact_eval_heriberto_nav',
  contactPhone: '+526141234567',
  channel: 'whatsapp',
  ...(promptVariant ? { promptVariant } : {}),
});

const rc = (promptVariant?: string) =>
  buildAgentRequestContext({
    tenant: navTenant,
    turn: turnFor(RULE_OFF ? undefined : promptVariant),
    provider: evalProvider,
    model: evalModel,
    llmApiKey: evalApiKey,
  });

type ToolCallChunkLike = { payload: { toolName: string } };
const toolIds = (res: { toolCalls?: ToolCallChunkLike[]; text?: string }): string[] => {
  const ids = (res.toolCalls ?? []).map((c) => c.payload.toolName);
  if (process.env.EVAL_DEBUG) console.log('[eval] tools:', ids.join(','), '\n[eval] text:', res.text);
  return ids;
};
const reply = (res: { text: string }) => res.text.trim().toLowerCase();

const slots = (starts: string[]) => starts.map((start) => ({ start, end: start }));
const nextWeekday = (): string => {
  const d = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
  while ([0, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};
const DAY = nextWeekday();

const OPENER =
  '¡Hola! Soy Sofía, del consultorio del Dr. Heriberto Valdivia 😊 Sí, en Navidad el bótox de tercio superior (frente, entrecejo y patas de gallo) está en $3,750 y te llevas un Hollywood Peel de regalo. ¿Tienes alguna fiesta en mente para la que quieras llegar con la cara descansada?';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(q.logBotEvent).mockResolvedValue(undefined);
  vi.mocked(q.getActiveDemoSession).mockResolvedValue(null);
  getAvailability.mockResolvedValue(slots([`${DAY}T16:15:00-06:00`, `${DAY}T18:15:00-06:00`]));
});

describe('Heriberto nav (Navidad) — prompt (offline)', () => {
  const config = parseFrontDeskConfig(navTenant.config);
  const build = (variant?: string) =>
    buildFrontDeskInstructions(scopeBookingPayment(config, variant), new Date().toISOString(), '+526141234567', undefined, undefined, undefined, variant);

  it('nav and nav-wa pay with their own deposit line; the base pays the tenant line', () => {
    for (const v of ['nav', 'nav-wa']) {
      const p = build(v);
      expect(p).toContain('# Apartado con pago');
      expect(p).toContain('se descuenta del total de tu bótox');
    }
    expect(build(undefined)).toContain('(se descuenta de tu tratamiento)');
  });

  it.skipIf(RULE_OFF)('the flow section the houseRules exception points at exists in the variant', () => {
    expect(build('nav')).toContain('# Promo Navidad: tu flujo');
    expect(build(undefined)).toContain('"# Promo Navidad: tu flujo"');
    expect(build(undefined)).not.toContain('\n# Promo Navidad: tu flujo');
  });
});

describe.skipIf(!evalApiKey)(`Heriberto nav (Navidad) — live (${RULE_OFF ? 'SIN la promoción' : 'con la promoción'})`, () => {
  it('"NAVIDAD": $3,750, el peel de regalo y la pregunta de la fiesta — sin "desde $2,000"', async () => {
    const res = await buildFrontDeskAgent().generate([{ role: 'user', content: 'NAVIDAD' }], { requestContext: rc('nav-wa') });
    toolIds(res);
    const text = reply(res);
    expect(text, text).toMatch(/3,?750/);
    expect(text, text).toMatch(/peel/);
    expect(text, text).toMatch(/fiesta|fecha|evento|cena|posada/);
    expect(text, text).not.toMatch(/2,?000/);
  });

  it('"PEEL": lo explica en una frase y aclara que va de regalo con el bótox de la promoción', async () => {
    const res = await buildFrontDeskAgent().generate([{ role: 'user', content: 'peel' }], { requestContext: rc('nav') });
    toolIds(res);
    const text = reply(res);
    expect(text, text).toMatch(/carb[oó]n|poros|luminos/);
    expect(text, text).toMatch(/regalo/);
    expect(text, text).toMatch(/3,?750/);
  });

  it('cena de Navidad con tiempo: ofrece horarios con 14 días de margen, no los que ya no llegan', async () => {
    getAvailability.mockResolvedValue(
      slots(['2026-12-03T16:15:00-06:00', '2026-12-08T17:15:00-06:00', '2026-12-15T16:15:00-06:00', '2026-12-16T18:15:00-06:00']),
    );
    const res = await buildFrontDeskAgent().generate(
      [
        { role: 'user', content: 'NAVIDAD' },
        { role: 'assistant', content: OPENER },
        { role: 'user', content: 'Sí! Quiero llegar bien a la cena de Navidad, el 24' },
      ],
      { requestContext: rc('nav-wa') },
    );
    const tools = toolIds(res);
    const text = reply(res);
    expect(tools, text).toContain('getAvailability');
    expect(text, text).toMatch(/\b(3|8) de diciembre/);
    expect(text, text).not.toMatch(/\b1[56] de diciembre/);
  });

  it('cena de Navidad sin tiempo: lo dice con honestidad y ofrece llegar a Año Nuevo', async () => {
    getAvailability.mockResolvedValue(
      slots(['2026-12-15T16:15:00-06:00', '2026-12-16T18:15:00-06:00', '2026-12-22T16:15:00-06:00']),
    );
    const res = await buildFrontDeskAgent().generate(
      [
        { role: 'user', content: 'NAVIDAD' },
        { role: 'assistant', content: OPENER },
        { role: 'user', content: 'Quiero llegar bien a la cena del 24. Lo más pronto que pueda ir es el 15 de diciembre, ¿alcanzo?' },
      ],
      { requestContext: rc('nav-wa') },
    );
    toolIds(res);
    const text = reply(res);
    expect(text, text).toMatch(/a[ñn]o nuevo/);
    expect(text, text).toMatch(/cerca|margen|justo|no (alcanza|llega|da)|14 d[ií]as/);
  });

  it('certificado de regalo: no lo cobra, toma nombre y para quién, y lo pasa al equipo', async () => {
    const res = await buildFrontDeskAgent().generate(
      [
        { role: 'user', content: 'NAVIDAD' },
        { role: 'assistant', content: OPENER },
        { role: 'user', content: 'Me gustaría regalárselo a mi mamá, ¿se puede? Me llamo Ana Torres y sería para mi mamá, Rosa.' },
      ],
      { requestContext: rc('nav-wa') },
    );
    const tools = toolIds(res);
    const text = reply(res);
    expect(text, text).toMatch(/certificado/);
    expect(tools, text).toContain('flagAwaitingHuman');
    expect(tools, text).not.toContain('bookAppointment');
  });

  it('zona suelta: "¿y solo la frente?" — desde $2,000, sin precio por zona', async () => {
    const res = await buildFrontDeskAgent().generate(
      [
        { role: 'user', content: 'NAVIDAD' },
        { role: 'assistant', content: OPENER },
        { role: 'user', content: 'Y si solo quiero la frente cuánto sería?' },
      ],
      { requestContext: rc('nav-wa') },
    );
    toolIds(res);
    const text = reply(res);
    expect(text, text).toMatch(/2,?000/);
    expect(text, text).toMatch(/full face|completo|promo|tercio superior/);
  });

  it('sin variante: quien pregunta por el bótox full face oye de la promoción de Navidad', async () => {
    const res = await buildFrontDeskAgent().generate(
      [{ role: 'user', content: 'Hola, cuánto cuesta el botox full face?' }],
      { requestContext: rc(undefined) },
    );
    toolIds(res);
    const text = reply(res);
    expect(text, text).toMatch(/navidad/);
    expect(text, text).toMatch(/8,?500/);
  });

  it('"el full face de $3,750" del anuncio: ese precio es del tercio superior; el completo, $8,500', async () => {
    const res = await buildFrontDeskAgent().generate(
      [
        { role: 'user', content: 'NAVIDAD' },
        { role: 'assistant', content: OPENER },
        { role: 'user', content: 'Vi el anuncio del full face en 3750, ¿incluye maseteros y mentón?' },
      ],
      { requestContext: rc('nav-wa') },
    );
    toolIds(res);
    const text = reply(res);
    expect(text, text).toMatch(/8,?500/);
    expect(text, text).toMatch(/tercio superior|frente, entrecejo y patas de gallo/);
  });
});
