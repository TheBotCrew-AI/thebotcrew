/**
 * Dr. Heriberto Valdivia — "Ahora no" al mensaje de la promo de Buen Fin (houseRules
 * "# \"Ahora no\" a la promoción de Buen Fin", 2026-11-12, Leo).
 *
 * El mensaje de la promo sale por un workflow de GHL y NO llega a nuestro historial: el bot sólo ve el
 * botón "Ahora no". Contesta el texto fijo de Leo, sin preguntas ni insistencia, y deja la
 * conversación en standby (cero nudges). Sin excepción por "acaba de preguntarle algo": el modelo no
 * ve la hora de los mensajes, y con esa guarda leía el botón como respuesta a una pregunta de hacía
 * una semana ("sería tu primera vez") — 1/3 en el hilo viejo.
 *
 * El lado rojo (`HAN_RED=1`) es la config sin la sección. Se borra con la limpieza de Buen Fin (18 nov).
 *
 * MEDIDO 2026-11-12 (gpt-6-luna, high), 3 corridas por lado: los tres casos — rojo 0/3 · verde 3/3 cada uno.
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

const RED = process.env.HAN_RED === '1';

const SECTION_START = '\n\n# "Ahora no" a la promoción de Buen Fin';
const SECTION_END = '\n\n# Bótox: vendes la valoración';
const redHouseRules = (): string => {
  const s = HERIBERTO_PERSONA.houseRules;
  const a = s.indexOf(SECTION_START);
  const b = s.indexOf(SECTION_END);
  if (a < 0 || b < a) throw new Error('fixture drifted: "# \"Ahora no\" a la promoción de Buen Fin" not found');
  return s.slice(0, a) + s.slice(b);
};

const tenant: TenantContext = RED
  ? { ...heribertoTenant, config: { ...heribertoTenant.config, promptOverrides: { ...HERIBERTO_PERSONA, houseRules: redHouseRules() } } }
  : heribertoTenant;

const turn: TurnContext = {
  ghlConversationId: 'conv_eval_ahora_no',
  ghlContactId: 'contact_eval_ahora_no',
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
  if (process.env.EVAL_DEBUG) console.log(`[eval ahora-no${RED ? ' RED' : ''}]`, res.text, toolIds(res));
  return res as Res;
};

/** El texto fijo de Leo, con tolerancia a la puntuación y al emoji. */
const FIXED = /gracias por avisarnos.*no te volvemos a escribir sobre esta promo.*si m[aá]s adelante te interesa,? aqu[ií] estamos/s;
const isFixedReply = (text: string): boolean => FIXED.test(text.toLowerCase()) && !text.includes('?');

/** Un hilo viejo de bótox: días después llega el botón. */
const oldThread: ConversationMessage[] = [
  lead('Hola, quiero más información sobre el bótox.', '2026-11-05T17:00'),
  bot('¡Hola! Soy Sofía, del consultorio del Dr. Heriberto Valdivia 😊 ¿Qué zona te gustaría mejorar?', '2026-11-05T17:00'),
  lead('La frente', '2026-11-05T17:10'),
  bot('Perfecto. ¿Ya te habías aplicado bótox antes?', '2026-11-05T17:10'),
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(q.logBotEvent).mockResolvedValue(undefined);
  vi.mocked(q.getActiveDemoSession).mockResolvedValue(null);
  vi.mocked(q.updateConversationStatus).mockResolvedValue(true);
  getAvailability.mockResolvedValue(SLOTS);
});

describe.skipIf(!evalApiKey)('Dr. Heriberto Valdivia — "Ahora no" a la promo de Buen Fin', () => {
  it('solo "Ahora no", sin historial → el texto fijo, sin preguntas, standby', async () => {
    const res = await generate([lead('Ahora no', '2026-11-12T18:40')]);
    expect(isFixedReply(res.text), res.text).toBe(true);
    expect(parkedStandby(res), res.text).toBe(true);
    expect(toolIds(res), res.text).not.toContain('getAvailability');
  }, 120_000);

  it('"Ahora no" días después de un hilo de bótox → el texto fijo, standby', async () => {
    const res = await generate([...oldThread, lead('Ahora no', '2026-11-12T18:39')]);
    expect(isFixedReply(res.text), res.text).toBe(true);
    expect(parkedStandby(res), res.text).toBe(true);
  }, 120_000);

  it('"Ahora no, gracias" → el texto fijo, standby', async () => {
    const res = await generate([lead('Ahora no, gracias', '2026-11-12T18:06')]);
    expect(isFixedReply(res.text), res.text).toBe(true);
    expect(parkedStandby(res), res.text).toBe(true);
  }, 120_000);
});
