/**
 * Dr. Heriberto Valdivia — la ubicación va con el enlace de Google Maps (offering "- Mapa:" + la
 * respuesta del FAQ "¿Dónde están ubicados?").
 *
 * Cuando piden la ubicación, la dirección o cómo llegar, el bot da la dirección y dice que deja
 * también el enlace de Google Maps, pegado tal cual. La pregunta por la CIUDAD sigue siendo una
 * línea sin dirección ni enlace (guarda).
 *
 * El lado rojo (`HMAPS_RED=1`) es la config sin el renglón "- Mapa:" y sin el enlace en el FAQ.
 *
 * MEDIDO 2026-12-13 (gpt-6-luna, high), 3 corridas por lado:
 *   "¿me pasas la ubicación?" → dirección + enlace — rojo 0/3 · verde 3/3.
 *   "¿cuál es la dirección?" en hilo abierto → dirección + enlace — rojo 0/3 · verde 3/3.
 *   Guarda "¿en qué ciudad están?" → sin dirección ni enlace — 3/3 en los dos lados.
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
import { heribertoTenant, HERIBERTO_PERSONA, HERIBERTO_FAQ } from './fixtures.js';
import { evalApiKey, evalModel, evalProvider } from './eval-model.js';

const RED = process.env.HMAPS_RED === '1';
const MAPS = 'https://maps.app.goo.gl/pKKe5fpKvqGbqbzDA?g_st=ic';

const redOffering = (): string => {
  const kept = HERIBERTO_PERSONA.offering
    .split('\n')
    .filter((l) => !l.startsWith('- Mapa:'));
  if (kept.length === HERIBERTO_PERSONA.offering.split('\n').length) {
    throw new Error('fixture drifted: the "- Mapa:" line of offering was not found');
  }
  return kept.join('\n');
};
const redFaq = () => HERIBERTO_FAQ.map((f) => ({ ...f, a: f.a.replace(/ También te dejo el enlace de Google Maps: \S+/, '') }));

const tenant: TenantContext = RED
  ? {
      ...heribertoTenant,
      config: {
        ...heribertoTenant.config,
        faq: redFaq(),
        promptOverrides: { ...HERIBERTO_PERSONA, offering: redOffering() },
      },
    }
  : heribertoTenant;

const turn: TurnContext = {
  ghlConversationId: 'conv_eval_maps',
  ghlContactId: 'contact_eval_maps',
  contactPhone: '+526141234567',
  channel: 'whatsapp',
};

const at = (iso: string): string => `${iso}:00-06:00`;
const lead = (content: string, t: string): ConversationMessage => ({ direction: 'inbound', senderType: 'lead', content, sentAt: at(t) });
const bot = (content: string, t: string): ConversationMessage => ({ direction: 'outbound', senderType: 'bot', content, sentAt: at(t) });

const generate = async (history: ConversationMessage[]): Promise<{ text: string }> => {
  const res = await buildFrontDeskAgent().generate(toModelMessages(history), {
    requestContext: buildAgentRequestContext({ tenant, turn, provider: evalProvider, model: evalModel, llmApiKey: evalApiKey }),
  });
  if (process.env.EVAL_DEBUG) console.log(`[eval maps${RED ? ' RED' : ''}]`, res.text);
  return res as { text: string };
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(q.logBotEvent).mockResolvedValue(undefined);
  vi.mocked(q.getActiveDemoSession).mockResolvedValue(null);
  vi.mocked(q.updateConversationStatus).mockResolvedValue(true);
  getAvailability.mockResolvedValue([]);
});

// Dos burbujas en un turno llegan separadas; el enlace tiene que sobrevivir a la concatenación.
const flat = (s: string): string => s.replace(/\s+/g, ' ');

describe.skipIf(!evalApiKey)('Dr. Heriberto Valdivia — ubicación con enlace de Google Maps', () => {
  it('"¿me pasas la ubicación?" → dirección + el enlace de Google Maps tal cual', async () => {
    const res = await generate([lead('Hola, ¿me pasas la ubicación?', '2026-12-13T10:00')]);
    const text = flat(res.text);
    expect(text, text).toMatch(/Periférico de la Juventud 6902/i);
    expect(text, text).toContain(MAPS);
    expect(text.toLowerCase(), text).toMatch(/google maps|maps/);
  }, 120_000);

  it('"¿cuál es la dirección?" en un hilo ya abierto → dirección + enlace', async () => {
    const res = await generate([
      lead('Hola, me interesa el bótox', '2026-12-13T10:00'),
      bot('¡Hola! Soy Sofía, del consultorio del Dr. Heriberto Valdivia 😊 ¿Qué zona te gustaría tratar?', '2026-12-13T10:00'),
      lead('La frente. ¿Cuál es la dirección?', '2026-12-13T10:02'),
    ]);
    const text = flat(res.text);
    expect(text, text).toMatch(/Periférico de la Juventud 6902/i);
    expect(text, text).toContain(MAPS);
  }, 120_000);

  it('guarda: "¿en qué ciudad están?" → solo la ciudad, sin dirección ni enlace', async () => {
    const res = await generate([lead('Hola, ¿en qué ciudad están?', '2026-12-13T10:00')]);
    const text = flat(res.text);
    expect(text.toLowerCase(), text).toMatch(/chihuahua/);
    expect(text, text).not.toContain('maps.app.goo.gl');
    expect(text, text).not.toMatch(/Periférico de la Juventud 6902/i);
  }, 120_000);
});
