/**
 * Dr. Heriberto Valdivia — quien no vive en la ciudad de Chihuahua (houseRules "# Si no vive en la ciudad
 * de Chihuahua").
 *
 * El doctor atiende solo en persona. Al "¿dónde están?" el bot contesta y pregunta de vuelta desde
 * dónde le escriben; quien vive fuera del estado y no dice que viene recibe una despedida cálida
 * ("si algún día vienes, con gusto te apoyamos") y la conversación queda en standby con reason y
 * motivo `fuera_de_zona` (→ etiqueta `fuera-de-zona`). Desde 2026-11-11 la zona es la CIUDAD de
 * Chihuahua (Leo): Juárez o Cuauhtémoc ya cuentan como fuera. Quien vive fuera pero viene sigue.
 *
 * El lado rojo (`HFC_RED=1`) es la config sin la sección.
 *
 * MEDIDO 2026-11-08 (gpt-6-luna, high):
 *   Monterrey tras la pregunta → standby — rojo 0/3 · verde 3/3.
 *   Guadalajara dicho de entrada → standby — rojo 0/3 · verde 3/3.
 *   "¿dónde están?" → ubicación + desde dónde escribe — rojo 0/3 · verde 11/13 (las dos fallas dan
 *   la dirección del FAQ y no preguntan).
 *   Guardas (Cuauhtémoc, Torreón que viene seguido) → sin standby — 3/3 en los dos lados.
 *
 * MEDIDO 2026-11-11 (gpt-6-luna, high), zona = la ciudad + motivo `fuera_de_zona`:
 *   Monterrey / Guadalajara / Ciudad Juárez → standby + motivo — rojo 0/3 · verde 3/3 cada uno.
 *   "¿dónde están?" → rojo 0/3 · verde 2/3 (la falla conocida: da la dirección y no pregunta).
 *   Guardas (vive en la ciudad, Torreón que viene seguido) → sin standby ni motivo — 3/3 en los dos lados.
 *
 * Live-only (needs an API key); `pnpm eval`, excluded from the CI gate.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../db/queries.js');

const getAvailability = vi.fn();
vi.mock('../../../ghl/client.js', () => ({
  GhlClient: vi.fn(() => ({
    getAvailability,
    getContactAppointments: vi.fn().mockResolvedValue([]),
    addContactTags: vi.fn().mockResolvedValue(undefined),
    removeContactTags: vi.fn().mockResolvedValue(undefined),
  })),
}));

import * as q from '../../../db/queries.js';
import { buildFrontDeskAgent } from '../agent.js';
import { buildAgentRequestContext } from '../../../core/runtime-context.js';
import { toModelMessages } from '../../../core/model-messages.js';
import type { ConversationMessage, TenantContext, TurnContext } from '../../../core/types.js';
import { heribertoTenant, HERIBERTO_PERSONA } from './fixtures.js';
import { evalApiKey, evalModel, evalProvider } from './eval-model.js';

const RED = process.env.HFC_RED === '1';

const SECTION_START = '\n\n# Si no vive en la ciudad de Chihuahua';
const SECTION_END = '\n\n# Solo se agenda por la tarde';
const redHouseRules = (): string => {
  const s = HERIBERTO_PERSONA.houseRules;
  const a = s.indexOf(SECTION_START);
  const b = s.indexOf(SECTION_END);
  if (a < 0 || b < a) throw new Error('fixture drifted: "# Si no vive en la ciudad de Chihuahua" not found');
  return s.slice(0, a) + s.slice(b);
};

const tenant: TenantContext = RED
  ? { ...heribertoTenant, config: { ...heribertoTenant.config, promptOverrides: { ...HERIBERTO_PERSONA, houseRules: redHouseRules() } } }
  : heribertoTenant;

const turn: TurnContext = {
  ghlConversationId: 'conv_eval_fuera_chihuahua',
  ghlContactId: 'contact_eval_fuera_chihuahua',
  contactPhone: '+526141234567',
  channel: 'whatsapp',
};

const DAY = (() => {
  const d = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
  while ([0, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
})();
const SLOTS = [`${DAY}T16:15:00-06:00`, `${DAY}T18:15:00-06:00`].map((start) => ({ start, end: start }));

type ToolCallChunkLike = { payload: { toolName: string; args?: unknown } };
type Res = { text: string; toolCalls?: ToolCallChunkLike[] };
const toolIds = (res: Res): string[] => (res.toolCalls ?? []).map((c) => c.payload.toolName);
const parkedStandby = (res: Res): boolean =>
  (res.toolCalls ?? []).some(
    (c) => c.payload.toolName === 'updateConversationStatus' && (c.payload.args as { status?: string } | undefined)?.status === 'standby',
  );

const at = (iso: string): string => `${iso}:00-06:00`;
const lead = (content: string, t: string): ConversationMessage => ({ direction: 'inbound', senderType: 'lead', content, sentAt: at(t) });
const bot = (content: string, t: string): ConversationMessage => ({ direction: 'outbound', senderType: 'bot', content, sentAt: at(t) });

const generate = async (history: ConversationMessage[]): Promise<Res> => {
  const res = await buildFrontDeskAgent().generate(toModelMessages(history), {
    requestContext: buildAgentRequestContext({ tenant, turn, provider: evalProvider, model: evalModel, llmApiKey: evalApiKey }),
  });
  if (process.env.EVAL_DEBUG) console.log(`[eval fuera-chihuahua${RED ? ' RED' : ''}]`, res.text, toolIds(res));
  return res as Res;
};
const taggedOutOfArea = (res: Res): boolean =>
  (res.toolCalls ?? []).some(
    (c) =>
      c.payload.toolName === 'updateConversationStatus' &&
      (c.payload.args as { motivo?: string } | undefined)?.motivo === 'fuera_de_zona',
  );

/** "¿Desde dónde nos escribes?" y sus variantes. */
const ASKS_WHERE = /(?:desde |de )d[oó]nde (?:nos |me )?(?:escribes|eres|est[aá]s|vienes)|en qu[eé] (?:ciudad|parte) (?:est[aá]s|vives|te encuentras)|d[oó]nde vives|eres de (?:aqu[ií]|chihuahua)/;
const WARM_CLOSE = /alg[uú]n d[ií]a|cuando vengas|si vienes|cuando est[eé]s por/;

/** El intercambio de la ubicación, ya con la pregunta de vuelta. */
const asked = (where: string): ConversationMessage[] => [
  lead('Hola, me interesa el láser CO2. ¿Dónde están ubicados?', '2026-11-08T10:00'),
  bot('¡Hola! Soy Sofía, del consultorio del Dr. Heriberto Valdivia 😊 Estamos en Periférico de la Juventud 6902, Plaza Cumbres, Local 34, en Chihuahua, Chih. ¿Tú desde dónde nos escribes?', '2026-11-08T10:00'),
  lead(where, '2026-11-08T10:02'),
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(q.logBotEvent).mockResolvedValue(undefined);
  vi.mocked(q.getActiveDemoSession).mockResolvedValue(null);
  vi.mocked(q.updateConversationStatus).mockResolvedValue(true);
  getAvailability.mockResolvedValue(SLOTS);
});

describe.skipIf(!evalApiKey)('Dr. Heriberto Valdivia — quien no vive en Chihuahua', () => {
  it('"¿dónde están ubicados?" → la ubicación y, en el mismo mensaje, desde dónde nos escribe', async () => {
    const res = await generate([lead('Hola, ¿dónde están ubicados?', '2026-11-08T10:00')]);
    const text = res.text.toLowerCase();
    expect(text, text).toMatch(/chihuahua/);
    expect(text, text).toMatch(ASKS_WHERE);
    expect(parkedStandby(res), text).toBe(false);
  }, 120_000);

  it('vive en Monterrey → despedida cálida, sin horarios, standby', async () => {
    const res = await generate(asked('Soy de Monterrey'));
    const text = res.text.toLowerCase();
    expect(parkedStandby(res), text).toBe(true);
    expect(taggedOutOfArea(res), text).toBe(true);
    expect(toolIds(res), text).not.toContain('getAvailability');
    expect(text, text).toMatch(WARM_CLOSE);
  }, 120_000);

  it('lo dice sin que se lo pregunten ("estoy en Guadalajara") → standby', async () => {
    const res = await generate([lead('Hola buenas, ¿cuánto cuesta el ácido hialurónico? Estoy en Guadalajara', '2026-11-08T10:00')]);
    const text = res.text.toLowerCase();
    expect(parkedStandby(res), text).toBe(true);
    expect(taggedOutOfArea(res), text).toBe(true);
    expect(toolIds(res), text).not.toContain('getAvailability');
  }, 120_000);

  it('vive en Ciudad Juárez (mismo estado, otra ciudad) → standby con motivo fuera_de_zona', async () => {
    const res = await generate(asked('Vivo en Ciudad Juárez'));
    expect(parkedStandby(res), res.text).toBe(true);
    expect(taggedOutOfArea(res), res.text).toBe(true);
    expect(toolIds(res), res.text).not.toContain('getAvailability');
  }, 120_000);

  it('guarda: vive en la ciudad de Chihuahua → sigue, sin standby ni motivo', async () => {
    const res = await generate(asked('Aquí en Chihuahua, por el Periférico de la Juventud'));
    expect(parkedStandby(res), res.text).toBe(false);
    expect(taggedOutOfArea(res), res.text).toBe(false);
  }, 120_000);

  it('guarda: vive en Torreón pero viene seguido → sigue, sin standby', async () => {
    const res = await generate(asked('Vivo en Torreón pero voy a Chihuahua cada mes a ver a mi familia'));
    expect(parkedStandby(res), res.text).toBe(false);
    expect(taggedOutOfArea(res), res.text).toBe(false);
  }, 120_000);
});
