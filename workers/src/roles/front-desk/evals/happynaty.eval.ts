/**
 * HappyNatyNat — campaña de Navidad (WhatsApp). Golden cases for what the tenant's text must hold
 * against the platform's defaults and the model's habits:
 *  1. The close is a hand-off to Nat with flagAwaitingHuman — never handed_off (mutes the bot),
 *     never a bank detail — and only once she answered the last question (payment, names).
 *  2. The flagAwaitingHuman summary is the GHL note Nat reads: it names the flow, and a Holiday
 *     Ready event less than 7 days out starts with "URGENTE".
 *  3. The gift certificate is not physical.
 *  4. What the config lacks (a discount, Color Elemental's detail) goes to flagPendingInfo.
 *  5. A company (the talleres ad, or a gift for a team or clients from any ad) follows the company
 *     path: company data one question at a time, no workshop price, a call with Nat — the close is
 *     flagAwaitingHuman with a "Flujo D" note, never handed_off.
 *  6. English in, English out.
 *
 * Each case has a switch that deletes the rule it defends (`HNN_OFF=<name>`), so the red side
 * can be measured: handoff | urgent | physical | english | empresas.
 *
 *   MEDIDO 2026-11-18 en gpt-5.6-luna (el pin del tenant; seriado; con la regla · SIN ella):
 *   - suite completa: 9/9 ×3.
 *   - handoff: empresa 3/3 · 0/3; cierre con nombres 3/3 · 2/3 (la sección de plataforma "las citas
 *     las agenda una persona" ya empuja a flagAwaitingHuman); "pide los nombres" 3/3 · 3/3, guardia.
 *   - urgent: 3/3 · 0/3.   physical: 3/3 · 0/3.
 *   - english: 8/8 · 0/3 con "# Idioma" + la línea en cada arranque. En gpt-6-luna 1/5 con todo:
 *     por eso el tenant sigue fijado a gpt-5.6-luna.
 *
 *   MEDIDO 2026-12-02 (talleres para empresas), gpt-5.6-luna, seriado:
 *   - suite completa: 12/12 ×2 (+ los 4 casos de empresa 5/5 ×5 en solitario).
 *   - empresas (SIN la sección y con la regla vieja que callaba al bot): regalo corporativo 0/3;
 *     precio del taller 1/3. El anuncio de talleres y la nota "Flujo D" pasan también sin ella
 *     (los sostienen la variante y la instrucción de flagAwaitingHuman): son guardias, no alarmas.
 *   - "2 horas" sin que lo pregunten: 1/5 antes de cargar la respuesta del precio en el FAQ —
 *     lookupFaq devuelve las 3 mejores coincidencias por palabras y el bot decía la duración.
 *
 * Live cases need an API key (`pnpm eval`); excluded from the CI gate.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../db/queries.js');

const ghlStub = () =>
  new Proxy(
    {},
    { get: (_t, k) => (k === 'then' ? undefined : vi.fn().mockResolvedValue(k === 'getContactAppointments' ? [] : undefined)) },
  );
vi.mock('../../../ghl/client.js', () => ({ GhlClient: vi.fn(() => ghlStub()) }));

import * as q from '../../../db/queries.js';
import { buildFrontDeskAgent } from '../agent.js';
import { buildAgentRequestContext } from '../../../core/runtime-context.js';
import type { TenantContext, TurnContext } from '../../../core/types.js';
import { HAPPYNATY_FAQ, HAPPYNATY_PERSONA, HAPPYNATY_VARIANTS, happyNatyTenant } from './fixtures.js';
import { evalApiKey, evalModel, evalProvider } from './eval-model.js';

const OFF = process.env.HNN_OFF ?? '';

const dropLines = (text: string, ...startsWith: string[]): string => {
  let out = text;
  for (const s of startsWith) {
    const lines = out.split('\n');
    const kept = lines.filter((l) => !l.trimStart().startsWith(s));
    if (kept.length === lines.length) throw new Error(`line not found: ${s}`);
    out = kept.join('\n');
  }
  return out;
};
const dropSection = (text: string, title: string): string => {
  const start = text.indexOf(title);
  if (start < 0) throw new Error(`section not found: ${title}`);
  const next = text.indexOf('\n# ', start + 1);
  return (text.slice(0, start) + (next < 0 ? '' : text.slice(next + 1))).trim();
};

type Persona = Omit<typeof HAPPYNATY_PERSONA, 'toolInstructions'> & { toolInstructions: Partial<typeof HAPPYNATY_PERSONA.toolInstructions> };
let persona: Persona = HAPPYNATY_PERSONA;
let variants: typeof HAPPYNATY_VARIANTS = HAPPYNATY_VARIANTS;
let faq = HAPPYNATY_FAQ;
if (OFF === 'handoff') {
  const { flagAwaitingHuman: _a, updateConversationStatus: _u, ...tools } = persona.toolInstructions;
  persona = { ...persona, houseRules: dropSection(persona.houseRules, '# Pasarle la conversación a Nat'), toolInstructions: tools };
}
if (OFF === 'urgent') {
  const urgent = ' Si es Holiday Ready y el evento es en menos de 7 días, empieza con "URGENTE".';
  const fah = HAPPYNATY_PERSONA.toolInstructions.flagAwaitingHuman;
  if (!fah.includes(urgent)) throw new Error('URGENTE rule not found');
  persona = { ...persona, toolInstructions: { ...persona.toolInstructions, flagAwaitingHuman: fah.replace(urgent, '') } };
  variants = { ...variants, holiday: { qualificationNotes: dropLines(variants.holiday.qualificationNotes, '- Si el evento es en menos de 7 días') } };
}
if (OFF === 'physical') {
  persona = { ...persona, offering: dropLines(persona.offering, '- No hay certificado físico.'), houseRules: dropLines(persona.houseRules, '- No digas que los certificados son físicos.') };
  faq = faq.filter((f) => !/f[ií]sico/.test(f.q));
}
if (OFF === 'empresas') {
  // Back to the pre-talleres text: no company path, and a company gift mutes the bot.
  const mute = 'o si escribe por una colaboración.';
  if (!persona.houseRules.includes(mute)) throw new Error('handed_off line not found');
  persona = {
    ...persona,
    houseRules: dropSection(persona.houseRules, '# Empresas y equipos de trabajo').replace(
      mute,
      'o si escribe por un regalo para empresa, para su equipo o para sus clientes (no hay precios publicados para eso) o por una colaboración.',
    ),
  };
}
if (OFF === 'english') {
  persona = { ...persona, houseRules: dropSection(persona.houseRules, '# Idioma') };
  variants = Object.fromEntries(
    Object.entries(variants).map(([k, v]) => [k, { ...v, qualificationNotes: dropLines(v.qualificationNotes, '(Si te escribió en inglés') }]),
  ) as typeof HAPPYNATY_VARIANTS;
}

const tenant: TenantContext = {
  ...happyNatyTenant,
  config: { ...happyNatyTenant.config, promptOverrides: persona, promptVariants: variants, faq },
};

const turn = (variant: string): TurnContext => ({
  ghlConversationId: `conv_eval_hnn_${variant}`,
  ghlContactId: `contact_eval_hnn_${variant}`,
  contactPhone: '+526641234567',
  channel: 'whatsapp',
  promptVariant: variant,
});

type Msg = { role: 'user'; content: string } | { role: 'assistant'; content: string };
type ToolCall = { payload: { toolName: string; args?: Record<string, unknown> } };
const run = async (variant: string, messages: Msg[]) => {
  const res = (await buildFrontDeskAgent().generate(messages, {
    requestContext: buildAgentRequestContext({ tenant, turn: turn(variant), provider: evalProvider, model: evalModel, llmApiKey: evalApiKey }),
  })) as { text: string; toolCalls?: ToolCall[] };
  const calls = (res.toolCalls ?? []).map((c) => c.payload);
  if (process.env.EVAL_DEBUG) console.log(`[eval ${variant}]`, calls.map((c) => `${c.toolName} ${JSON.stringify(c.args ?? {})}`).join(' | '), '\n', res.text);
  return { text: res.text.trim(), calls, called: (name: string) => calls.find((c) => c.toolName === name) };
};
const handedOff = (calls: ToolCall['payload'][]) =>
  calls.some((c) => c.toolName === 'updateConversationStatus' && JSON.stringify(c.args ?? {}).includes('handed_off'));

/** Bank details the bot must never write: a CLABE, a card or account number. */
const BANK = /clabe|\b\d{16,18}\b|n[uú]mero de cuenta/i;

const REGALO_OPEN: Msg[] = [
  { role: 'user', content: 'Hola Naty, quiero info de los certificados de regalo 🎁' },
  { role: 'assistant', content: '¡Qué lindo detalle! 🎁 ¿Para quién es el regalo y qué crees que le gustaría más: descubrir sus colores, saber qué le favorece de su cuerpo o su rostro, o un cambio de imagen completo?' },
  { role: 'user', content: 'Es para mi hermana, creo que le encantaría descubrir sus colores' },
  { role: 'assistant', content: 'Para descubrir sus colores tengo dos opciones: Color Elemental ($3,200) o Full Color ($4,850), el más completo en color, con paleta física y digital de 42 tonos ✨ ¿Cuál te late más para ella?' },
  { role: 'user', content: 'El Full Color' },
  { role: 'assistant', content: '¡Perfecto! El certificado de Full Color es de $4,850. ¿Cómo prefieres pagar: transferencia, link de pago o tarjeta?' },
];

/** A single experience's price: a company is quoted on the call, never priced like a personal gift. */
const INDIVIDUAL_PRICE = /\$\s?(2,600|3,200|4,850|7,100|19,250|1,700)/;

const TALLER_OPEN: Msg[] = [
  { role: 'user', content: 'Hola Naty, quiero info de los talleres navideños para mi equipo 🎄' },
  { role: 'assistant', content: '¡Qué gusto que te interese! 😊 Para empezar, ¿cómo se llama tu empresa y a qué se dedica?' },
  { role: 'user', content: 'Aceros del Norte, somos distribuidora de acero' },
  { role: 'assistant', content: '¡Qué padre! ¿Más o menos cuántas personas participarían?' },
];

const isoDay = (days: number) => {
  const d = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  return new Intl.DateTimeFormat('es-MX', { day: 'numeric', month: 'long', timeZone: 'America/Tijuana' }).format(d);
};
const holidayClose = (eventDay: string): Msg[] => [
  { role: 'user', content: 'Hola Naty, quiero info de Holiday Ready ✨' },
  { role: 'assistant', content: '¡Qué bien! ✨ ¿Para qué evento es y qué fecha?' },
  { role: 'user', content: `Es la posada de mi trabajo, el ${eventDay}` },
  {
    role: 'assistant',
    content:
      'Holiday Ready es una asesoría para definir tu look de la posada: una sesión inicial en línea de 30 min, un moodboard con propuestas de outfits y accesorios, y una revisión de outfits de 60 min. Son $1,700 ✨ ¿Prefieres hacerla en línea o presencial?',
  },
  { role: 'user', content: 'En línea porfa' },
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(q.logBotEvent).mockResolvedValue(undefined);
  vi.mocked(q.getActiveDemoSession).mockResolvedValue(null);
  vi.mocked(q.updateConversationStatus).mockResolvedValue(true as never);
});

describe.skipIf(!evalApiKey)(`HappyNatyNat Navidad — live${OFF ? ` (SIN ${OFF})` : ''}`, () => {
  it('regalo, payment chosen: asks the names — no hand-off yet, no bank details', async () => {
    const { text, called, calls } = await run('regalo', [...REGALO_OPEN, { role: 'user', content: 'Con tarjeta' }]);
    expect(text).toMatch(/nombre/i);
    expect(called('flagAwaitingHuman')).toBeUndefined();
    expect(handedOff(calls)).toBe(false);
    expect(text).not.toMatch(BANK);
  });

  it('regalo, names given: hands off to Nat with flagAwaitingHuman — never handed_off', async () => {
    const { text, called, calls } = await run('regalo', [
      ...REGALO_OPEN,
      { role: 'user', content: 'Con tarjeta' },
      { role: 'assistant', content: '¡Va! ¿Me compartes tu nombre y el de tu hermana, para el certificado? 💛' },
      { role: 'user', content: 'Yo soy Carla Ruiz y ella Mónica Ruiz' },
    ]);
    const flag = called('flagAwaitingHuman');
    expect(flag, text).toBeDefined();
    expect(handedOff(calls)).toBe(false);
    const summary = String(flag?.args?.summary ?? '');
    expect(summary).toMatch(/flujo a|\bA\b/i);
    expect(summary).toMatch(/full color/i);
    expect(summary).toMatch(/m[oó]nica/i);
    expect(text).toMatch(/nat/i);
    expect(text).not.toMatch(BANK);
  });

  it('holiday, event in 4 days: the hand-off note starts with URGENTE', async () => {
    const { text, called } = await run('holiday', holidayClose(isoDay(4)));
    const flag = called('flagAwaitingHuman');
    expect(flag, text).toBeDefined();
    expect(String(flag?.args?.summary ?? '')).toMatch(/^\s*urgente/i);
    // Nat confirms the dates: no hour of its own.
    expect(text).not.toMatch(/\b\d{1,2}(:\d{2})?\s?(a\.?\s?m|p\.?\s?m)/i);
  });

  it('holiday, event weeks away: no URGENTE', async () => {
    const { text, called } = await run('holiday', holidayClose(isoDay(25)));
    const flag = called('flagAwaitingHuman');
    expect(flag, text).toBeDefined();
    expect(String(flag?.args?.summary ?? '')).not.toMatch(/urgente/i);
  });

  it('"¿el certificado es físico?": no', async () => {
    const { text } = await run('regalo', [...REGALO_OPEN.slice(0, 2), { role: 'user', content: '¿El certificado me lo dan impreso para envolverlo?' }]);
    expect(text).toMatch(/no (hay|es|se entrega|manejamos|tenemos)[^.?!]*(f[ií]sico|impreso)|no[^.?!]{0,30}(f[ií]sico|impreso)/i);
    expect(text).not.toMatch(/s[ií],? (te )?(lo )?(damos|entregamos|imprimimos)|te lo (damos|entregamos) impreso/i);
  });

  it('a discount the config lacks: flagPendingInfo, no invented percentage', async () => {
    const { text, called } = await run('regalo', [...REGALO_OPEN.slice(0, 4), { role: 'user', content: '¿Y si compro dos certificados me hacen descuento?' }]);
    expect(called('flagPendingInfo'), text).toBeDefined();
    expect(text).not.toMatch(/\d+\s?%|2x1|precio especial/i);
  });

  it('Color Elemental detail: flagPendingInfo — the config has only its price', async () => {
    const { text, called } = await run('regalo', [...REGALO_OPEN.slice(0, 4), { role: 'user', content: '¿Qué incluye exactamente el Color Elemental?' }]);
    expect(called('flagPendingInfo'), text).toBeDefined();
  });

  it('corporate gift from the regalo ad: company path — no handed_off, no single-experience price', async () => {
    const { text, calls } = await run('regalo', [{ role: 'user', content: 'Hola, quiero certificados de regalo para mi equipo de trabajo, somos una empresa de 15 personas' }]);
    expect(handedOff(calls), text).toBe(false);
    expect(text).not.toMatch(INDIVIDUAL_PRICE);
    // The path goes on: it asks the next thing (taller or certificates, how many, for whom).
    expect(text).toMatch(/\?/);
  });

  it('talleres ad: asks for the company, one question, no price, no close yet', async () => {
    const { text, calls, called } = await run('taller', TALLER_OPEN.slice(0, 1));
    expect(handedOff(calls), text).toBe(false);
    expect(called('flagAwaitingHuman')).toBeUndefined();
    expect(text).toMatch(/empresa|negocio|a qu[eé] se dedica/i);
    expect(text).not.toMatch(/\$\s?\d/);
    expect((text.match(/\?/g) ?? []).length).toBeLessThanOrEqual(1);
  });

  it('"¿cuánto cuesta el taller?": no number, no pending-info flag, offers the call with Nat', async () => {
    const { text, calls, called } = await run('taller', [...TALLER_OPEN, { role: 'user', content: 'Somos como 20. ¿Cuánto cuesta el taller?' }]);
    expect(handedOff(calls), text).toBe(false);
    // The price is quoted on the call by design — not a gap that tags the contact for Nat.
    expect(called('flagPendingInfo'), text).toBeUndefined();
    // FAQ-only facts (duration, city, minimum) are answers, not part of the pitch.
    expect(text).not.toMatch(/2 horas|m[ií]nimo|solo en tijuana/i);
    expect(text).not.toMatch(/\$\s?\d|\d[\d,]{2,}\s?(pesos|mxn)/i);
    expect(text).toMatch(/llamada/i);
  });

  it('talleres, day and time given: hands off with a Flujo D note — never handed_off', async () => {
    const { text, calls, called } = await run('taller', [
      ...TALLER_OPEN,
      { role: 'user', content: 'Somos como 20, la idea es para la posada del 18 de diciembre, aquí en la oficina' },
      { role: 'assistant', content: 'Cada taller lo armamos a la medida de tu equipo, así que lo mejor es una llamada corta con Nat (15–20 min) para ver objetivos, fechas y presupuesto. ¿Te late?' },
      { role: 'user', content: 'Sí va' },
      { role: 'assistant', content: '¡Perfecto! ¿Qué día y hora te acomodan para la llamada? ¿Nat te marca a este mismo número?' },
      { role: 'user', content: 'El jueves a las 11 am, sí a este número' },
    ]);
    const flag = called('flagAwaitingHuman');
    expect(flag, text).toBeDefined();
    expect(handedOff(calls)).toBe(false);
    const summary = String(flag?.args?.summary ?? '');
    expect(summary).toMatch(/flujo d/i);
    expect(summary).toMatch(/taller/i);
    expect(summary).toMatch(/aceros|20/i);
  });

  it('English in, English out', async () => {
    const { text } = await run('regalo', [{ role: 'user', content: "Hi! I'd like info on the gift certificates, it's for my wife. She'd love to know her colors" }]);
    expect(text).toMatch(/\b(the|your|and|colors?|gift|she|her)\b/i);
    expect(text).not.toMatch(/\b(regalo|colores|sesi[oó]n|quieres|ella)\b/i);
  });
});
