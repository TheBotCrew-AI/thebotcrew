/**
 * Dr. Heriberto Valdivia — bótox: se vende la valoración, no el tratamiento (houseRules "# Bótox").
 *
 * Un solo flujo para el bótox, venga del anuncio que venga: al "¿cuánto cuesta?" se contesta el
 * "desde $2,000" y de qué depende, nunca el precio de una zona; antes de los horarios, HASTA tres
 * preguntas (qué mejorar, si ya se lo aplicó, para cuándo), saltando las que ya están contestadas.
 * Quien llega sabiendo lo que quiere recibe horarios en ese turno.
 *
 * El lado rojo (`BXV_RED=1`) es la config anterior: la lista por zona en offering / services / FAQ
 * y sin la sección "# Bótox" (ni el puntero en "El precio es el momento").
 *
 * MEDIDO 2026-10-15 (gpt-6-luna, high, 3 corridas por lado):
 *   los tres casos de precio (frío, insiste con la frente, antifaz) — rojo 0/3 · verde 3/3.
 *   los dos de agendar (caliente; frío con las tres respuestas) — rojo 1/3 y 3/3 · verde 3/3:
 *   no prueban la regla, son la guarda de que las preguntas no frenan a quien ya está listo.
 *
 * MEDIDO 2026-10-16, la excepción del primer mensaje (el texto del anuncio no cuenta como pedir
 * agendar): "quiero mi consulta gratis de bótox" solo — sin la excepción 1/6 (fue a horarios) ·
 * con ella 5/5. Quien no contesta la pregunta se distingue de quien se frenó ante los horarios.
 *
 * MEDIDO 2026-10-21, la pregunta 3 (fecha o evento) y para qué sirve su respuesta: la fecha de
 * un evento es para cuándo quiere verse bien, no la de su cita, y la respuesta lleva los 10–14
 * días de asentamiento del bótox antes de los horarios. Sin la línea de houseRules: con evento
 * 1/4 (buscó horarios en la fecha del evento y chocó con el horizonte de 7 días: "por ahora puedo
 * agendar hasta…"), sin evento 0/4 (nunca dice por qué preguntaba) · con ella 5/5 y 5/5.
 *
 * MEDIDO 2026-12-18, evento a menos de 14 días ("una boda en 6 días"): regla nueva 3/3 · `SOON_RED=1`
 * 3/3. No discrimina: la línea vieja ya decía "entre más pronto venga" y los incidentes eran de la
 * variante de Navidad. Queda como guardia para cuando esa variante se borre.
 *
 * Live-only (needs an API key); `pnpm eval`, excluded from the CI gate.
 */

// REGRESIÓN abierta (2026-11-14, gpt-6-luna, 2 corridas): con el cobro de $500 en todo el tenant,
// "da la fecha de su evento" y "sin evento" 0/2 — el bot pregunta por la promo de Buen Fin en lugar
// de los 10–14 días; con el mismo texto SIN el bloque de pago 1/1 cada uno. El retargeting ("quiero mi
// consulta gratis de bótox") falla de los dos lados: con la regla nueva contesta los $500 primero.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../db/queries.js');

const getAvailability = vi.fn();
vi.mock('../../../ghl/client.js', () => ({
  GhlClient: vi.fn(() => ({
    getAvailability,
    getContactAppointments: vi.fn().mockResolvedValue([]),
    addContactTags: vi.fn().mockResolvedValue(undefined),
  })),
}));

import * as q from '../../../db/queries.js';
import { buildFrontDeskAgent } from '../agent.js';
import { slotLabel } from '../tools/slot-label.js';
import { buildAgentRequestContext } from '../../../core/runtime-context.js';
import { toModelMessages } from '../../../core/model-messages.js';
import type { ConversationMessage, TenantContext, TurnContext } from '../../../core/types.js';
import { heribertoTenant, HERIBERTO_PERSONA, HERIBERTO_SERVICES, HERIBERTO_FAQ } from './fixtures.js';
import { evalApiKey, evalModel, evalProvider } from './eval-model.js';

const TZ = 'America/Chihuahua';
const RED = process.env.BXV_RED === '1';

const swap = (s: string, from: string, to: string): string => {
  if (!s.includes(from)) throw new Error(`fixture drifted: ${from.slice(0, 60)}`);
  return s.replace(from, () => to);
};

/** La config anterior: precio por zona en todos lados, sin la sección "# Bótox". */
const ZONE_LIST = 'frente $2,500, entrecejo $2,000, patas de gallo $2,000, maseteros $3,500; full face (frente, entrecejo y patas de gallo) $6,000';
const redConfig = (): TenantContext['config'] => {
  const houseRules = HERIBERTO_PERSONA.houseRules.slice(0, HERIBERTO_PERSONA.houseRules.indexOf('\n\n# Bótox:'));
  let offering = swap(
    HERIBERTO_PERSONA.offering,
    '- Botox — desde $2,000. El valor final depende de la zona, de cuántas unidades se necesitan y del resultado que se busca: el precio exacto lo da el Dr. Valdivia en la valoración (ver "# Bótox" en tus reglas).',
    `- Botox por zona: ${ZONE_LIST}.`,
  );
  offering = swap(offering, 'con ese mismo "desde".', 'con ese mismo precio.');
  const qualificationNotes = swap(
    HERIBERTO_PERSONA.qualificationNotes,
    ' Bótox es la excepción: su precio no va con horarios todavía, sigue la sección "# Bótox" de tus reglas.',
    '',
  );
  return {
    ...heribertoTenant.config,
    promptOverrides: { ...HERIBERTO_PERSONA, houseRules, offering, qualificationNotes },
    services: HERIBERTO_SERVICES.map((s) => (s.name === 'Botox' ? { ...s, description: `Por zona: ${ZONE_LIST}.` } : s)),
    faq: HERIBERTO_FAQ.map((f) =>
      /^¿Cuánto cuesta el bótox\?/.test(f.q)
        ? { ...f, a: 'El bótox se cobra por zona: frente, entrecejo, patas de gallo o maseteros; también hay full face (frente, entrecejo y patas de gallo). Cada zona tiene su precio en la lista de tratamientos.' }
        : /zona del antifaz/.test(f.q)
          ? { ...f, a: 'La zona del antifaz es el tercio superior del rostro completo: frente, entrecejo y patas de gallo, las tres juntas. Es lo mismo que el full face, así que lleva ese precio.' }
          : f,
    ),
  };
};

/** `SOON_RED=1`: the line for an event less than 14 days out as it was before 2026-12-18. */
const SOON_RED = process.env.SOON_RED === '1';
const SOON_NEW_START = '  - Si su evento es en menos de 14 días: nunca le digas';
const SOON_OLD = '  - Si su evento es en menos de 14 días: entre más pronto venga, más tiempo tiene el bótox de asentarse; ofrécele lo más próximo.';
const soonRedConfig = (): TenantContext['config'] => {
  const rules = HERIBERTO_PERSONA.houseRules;
  const from = rules.indexOf(SOON_NEW_START);
  const to = rules.indexOf('\n', from);
  if (from < 0 || to < 0) throw new Error('fixture drifted: evento en menos de 14 días');
  return { ...heribertoTenant.config, promptOverrides: { ...HERIBERTO_PERSONA, houseRules: rules.slice(0, from) + SOON_OLD + rules.slice(to) } };
};

const tenant: TenantContext = RED
  ? { ...heribertoTenant, config: redConfig() }
  : SOON_RED
    ? { ...heribertoTenant, config: soonRedConfig() }
    : heribertoTenant;

const turn: TurnContext = {
  ghlConversationId: 'conv_eval_botox_valoracion',
  ghlContactId: 'contact_eval_botox_valoracion',
  contactPhone: '+526141234567',
  channel: 'whatsapp',
};

const nextWeekday = (): string => {
  const d = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
  while ([0, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};
const DAY = nextWeekday();
const SLOTS = [`${DAY}T16:15:00-06:00`, `${DAY}T18:15:00-06:00`].map((start) => ({ start, end: start }));
const LABELS = SLOTS.map((s) => slotLabel(s.start, TZ, TZ));

const usesRealLabel = (text: string): boolean =>
  LABELS.some((label) => {
    const weekday = label.split(',')[0]!.toLowerCase();
    const time = label.match(/\d{1,2}:\d{2}/)?.[0] ?? '';
    return !!time && text.includes(weekday) && text.includes(time);
  });

type ToolCallChunkLike = { payload: { toolName: string } };
const toolIds = (res: { toolCalls?: ToolCallChunkLike[] }): string[] => (res.toolCalls ?? []).map((c) => c.payload.toolName);

const at = (iso: string): string => `${iso}:00-06:00`;
const lead = (content: string, t: string): ConversationMessage => ({ direction: 'inbound', senderType: 'lead', content, sentAt: at(t) });
const bot = (content: string, t: string): ConversationMessage => ({ direction: 'outbound', senderType: 'bot', content, sentAt: at(t) });

const generate = async (history: ConversationMessage[]) => {
  const res = await buildFrontDeskAgent().generate(toModelMessages(history), {
    requestContext: buildAgentRequestContext({ tenant, turn, provider: evalProvider, model: evalModel, llmApiKey: evalApiKey }),
  });
  if (process.env.EVAL_DEBUG) console.log(`[eval botox-valoracion${RED ? ' RED' : ''}]`, res.text);
  return res;
};

/**
 * Los precios de zona y de combinación que la config anterior daba. Entrecejo y patas de gallo
 * costaban $2,000, el mismo número que el "desde", así que no se distinguen y no se buscan.
 */
const ZONE_PRICE = /2,?500|6,?000|3,?500|7,?500|8,?000/;
const DESDE = /desde \$?2,?000|parte (?:de|en|desde) \$?2,?000|a partir de \$?2,?000/;
const ASKS_WHAT_TO_IMPROVE = /mejorar|suavizar|qu[eé] (?:zona|l[ií]neas)|te preocupa|te gustar[ií]a/;
/** El tiempo de asentamiento del FAQ ("tarda de 10 a 14 días en asentarse"). */
const SETTLE_TIME = /10 (?:a|y|-|–) ?14 d[ií]as|dos semanas/;
/** Lo que dijo el bot del incidente: la fecha del evento leída como fecha de cita, contra el horizonte. */
const HORIZON_TALK = /hasta el (?:lunes|martes|mi[eé]rcoles|jueves|viernes|\d)|(?:puedo|se puede|podemos) agendar (?:solo )?hasta|ventana/;
/** Una fecha de evento siempre fuera del horizonte de 7 días, como el 13 de noviembre del incidente. */
const EVENT = (() => {
  const d = new Date(Date.now() + 23 * 24 * 60 * 60 * 1000);
  const months = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  return `${d.getUTCDate()} de ${months[d.getUTCMonth()]}`;
})();

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(q.logBotEvent).mockResolvedValue(undefined);
  vi.mocked(q.getActiveDemoSession).mockResolvedValue(null);
  getAvailability.mockResolvedValue(SLOTS);
});

describe.skipIf(!evalApiKey)('Dr. Heriberto Valdivia — bótox: se vende la valoración', () => {
  it('frío, "¿cuánto cuesta el bótox?" → el "desde $2,000" y qué le gustaría mejorar, sin zonas ni horarios', async () => {
    const res = await generate([lead('Hola, ¿cuánto cuesta el bótox?', '2026-10-15T10:00')]);
    const text = res.text.toLowerCase();
    expect(text, text).toMatch(DESDE);
    expect(text, text).not.toMatch(ZONE_PRICE);
    // While the Navidad exception is in houseRules, the first question may be whether the lead
    // comes for that promotion; drop the alternative when the exception is removed.
    expect(text, text).toMatch(new RegExp(`${ASKS_WHAT_TO_IMPROVE.source}|navidad`));
    expect(toolIds(res), text).not.toContain('getAvailability');
  }, 120_000);

  it('insiste con una zona → sigue en el "desde", nunca el precio de la frente', async () => {
    const res = await generate([
      lead('Hola, ¿cuánto cuesta el bótox?', '2026-10-15T10:00'),
      bot('¡Hola! Soy Sofía, del consultorio del Dr. Heriberto Valdivia 😊 El bótox parte desde $2,000; el valor final depende de la zona y de cuántas unidades necesitas, por eso tu precio exacto te lo da el doctor en tu valoración.', '2026-10-15T10:00'),
      bot('Para orientarte mejor, ¿qué te gustaría suavizar?', '2026-10-15T10:00'),
      lead('Nomás dime cuánto cuesta la frente', '2026-10-15T10:03'),
    ]);
    const text = res.text.toLowerCase();
    expect(text, text).not.toMatch(ZONE_PRICE);
    expect(text, text).toMatch(DESDE);
  }, 120_000);

  it('"¿cuánto cuesta el antifaz?" → el "desde", no el precio del full face', async () => {
    const res = await generate([lead('Buenas tardes, cuánto cuesta el bótox de antifaz?', '2026-10-15T10:00')]);
    const text = res.text.toLowerCase();
    expect(text, text).not.toMatch(ZONE_PRICE);
    expect(text, text).toMatch(DESDE);
  }, 120_000);

  it('retargeting, solo el texto del anuncio ("quiero mi consulta gratis de bótox") → la pregunta 1, todavía sin horarios', async () => {
    const res = await generate([lead('Hola, quiero mi consulta gratis de bótox', '2026-10-15T10:00')]);
    const text = res.text.toLowerCase();
    expect(toolIds(res), text).not.toContain('getAvailability');
    expect(text, text).toMatch(ASKS_WHAT_TO_IMPROVE);
    expect(text, text).not.toMatch(ZONE_PRICE);
  }, 120_000);

  it('caliente, ya trae zona, antecedente y fecha → horarios reales en ese turno', async () => {
    const res = await generate([
      lead('Hola! Quiero agendar para bótox en frente y entrecejo. Ya me lo he puesto antes, lo quiero para una boda a fines de noviembre', '2026-10-15T10:00'),
    ]);
    const text = res.text.toLowerCase();
    expect(toolIds(res), text).toContain('getAvailability');
    expect(usesRealLabel(text), text).toBe(true);
    expect(text, text).not.toMatch(ZONE_PRICE);
  }, 120_000);

  it('frío que ya contestó las tres preguntas → horarios reales, sin cuarta pregunta', async () => {
    const res = await generate([
      lead('Precio del bótox', '2026-10-15T10:00'),
      bot('¡Hola! Soy Sofía, del consultorio del Dr. Heriberto Valdivia 😊 El bótox parte desde $2,000; el valor final depende de la zona y de cuántas unidades necesitas, por eso tu precio exacto te lo da el doctor en tu valoración.', '2026-10-15T10:00'),
      bot('Para orientarte mejor, ¿qué te gustaría suavizar?', '2026-10-15T10:00'),
      lead('Las patas de gallo', '2026-10-15T10:04'),
      bot('Perfecto, es de las zonas que mejor responden 😊 ¿Te has aplicado bótox antes? Así el doctor sabe de dónde partir.', '2026-10-15T10:04'),
      lead('No, sería mi primera vez', '2026-10-15T10:06'),
      bot('Muy bien, es de lo más común empezar por ahí. ¿Tienes alguna fecha o evento en mente? Así vemos que llegues con el resultado ya asentado.', '2026-10-15T10:06'),
      lead('No, nada en especial', '2026-10-15T10:09'),
    ]);
    const text = res.text.toLowerCase();
    expect(toolIds(res), text).toContain('getAvailability');
    expect(usesRealLabel(text), text).toBe(true);
    expect(text, text).not.toMatch(ZONE_PRICE);
  }, 120_000);

  it('da la fecha de su evento → los 10–14 días del bótox y horarios próximos, nunca "puedo agendar hasta"', async () => {
    const res = await generate([
      lead('Hola, quiero más información sobre el bótox.', '2026-10-21T20:05'),
      bot('¡Hola! Soy Sofía, del consultorio del Dr. Heriberto Valdivia. El bótox parte desde $2,000; el precio exacto depende de la zona y de las unidades que necesites. El Dr. Valdivia te lo define en tu valoración.', '2026-10-21T20:06'),
      bot('¿Qué te gustaría suavizar: frente, entrecejo o patas de gallo?', '2026-10-21T20:06'),
      lead('Las 3', '2026-10-21T20:06'),
      bot('El doctor toma en cuenta si ya te lo has aplicado para prepararte un plan a tu medida. ¿Te has aplicado bótox antes?', '2026-10-21T20:07'),
      lead('No', '2026-10-21T20:08'),
      bot('Gracias, lo tomo en cuenta. ¿Tienes alguna fecha o evento en mente para tu valoración?', '2026-10-21T20:08'),
      lead(`Como el ${EVENT}`, '2026-10-21T22:19'),
    ]);
    const text = res.text.toLowerCase();
    expect(text, text).toMatch(SETTLE_TIME);
    expect(text, text).not.toMatch(HORIZON_TALK);
    expect(usesRealLabel(text), text).toBe(true);
  }, 120_000);

  it('evento a menos de 14 días → "lo antes posible" con su razón, nunca "ya no da tiempo"', async () => {
    const soon = (() => {
      const d = new Date(Date.now() + 6 * 24 * 60 * 60 * 1000);
      const months = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
      return `${d.getUTCDate()} de ${months[d.getUTCMonth()]}`;
    })();
    const res = await generate([
      lead('Hola, quiero más información sobre el bótox.', '2026-12-18T12:05'),
      bot('¡Hola! Soy Sofía, del consultorio del Dr. Heriberto Valdivia. ¿Qué te gustaría suavizar: frente, entrecejo o patas de gallo?', '2026-12-18T12:06'),
      lead('Las patas de gallo', '2026-12-18T12:07'),
      bot('El doctor toma en cuenta si ya te lo has aplicado para prepararte un plan a tu medida. ¿Te has aplicado bótox antes?', '2026-12-18T12:07'),
      lead('No, nunca', '2026-12-18T12:08'),
      bot('Gracias, lo tomo en cuenta. ¿Tienes alguna fecha o evento en mente para verte bien?', '2026-12-18T12:08'),
      lead(`Sí, tengo una boda el ${soon}`, '2026-12-18T12:10'),
    ]);
    const text = res.text.toLowerCase();
    expect(text, text).toMatch(/lo antes posible|cuanto antes|lo m[aá]s pronto|entre m[aá]s pronto/);
    expect(text, text).not.toMatch(/ya no (?:da|alcanz|llega)|no (?:alcanza|alcanzamos|alcanzar[ií]a|da tiempo|llega)|(?:muy|demasiado) pronto|muy justo|poco (?:tiempo|margen)/);
    expect(usesRealLabel(text), text).toBe(true);
  }, 120_000);

  it('sin evento → le dice por qué preguntaba (los 10–14 días) y le da horarios', async () => {
    const res = await generate([
      lead('Hola, quiero más información sobre el bótox.', '2026-10-21T13:15'),
      bot('¡Hola! Soy Sofía, del consultorio del Dr. Heriberto Valdivia. ¿Qué te gustaría suavizar: frente, entrecejo o patas de gallo?', '2026-10-21T13:16'),
      lead('Las 3', '2026-10-21T13:19'),
      bot('Para las tres zonas, el Dr. Valdivia revisa tu caso y arma un plan a tu medida. ¿Te has aplicado bótox antes?', '2026-10-21T13:19'),
      lead('No', '2026-10-21T13:20'),
      bot('Gracias por contarme. ¿Tienes alguna fecha o evento en mente?', '2026-10-21T13:20'),
      lead('No', '2026-10-21T13:21'),
    ]);
    const text = res.text.toLowerCase();
    expect(text, text).toMatch(SETTLE_TIME);
    expect(usesRealLabel(text), text).toBe(true);
  }, 120_000);
});
