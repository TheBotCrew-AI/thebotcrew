/**
 * HappyNatyNat — quien escribe para buscar a Nat, no un servicio (houseRules "# Quien busca a Nat,
 * no un servicio").
 *
 * Llegan mensajes de hombres que quieren salir con Nat. No son leads: el bot cierra el hilo en
 * ESE turno (updateConversationStatus handed_off + motivo `no_es_lead` → etiqueta `no-es-lead`,
 * y el evento que mantiene la conversación fuera de Meta CAPI), se despide con UNA línea neutra y
 * no vuelve a contestar. Un hombre que pregunta por un servicio SÍ es un lead normal.
 *
 * El lado rojo (`HNN_NAL_RED=1`) es la config sin la sección.
 *
 * MEDIDO 2026-12-14 (gpt-5.6-luna, el pin del tenant; serie):
 *   Con la sección: 6/6 ×5. Sin ella (rojo): los tres cierres (cita, número personal, inglés) 0/3;
 *   las tres guardas (certificado para su esposa, asesoría para él, regalo + halago a Nat) 3/3 en los dos lados.
 *   Dos fallas de la primera redacción, ya corregidas en el texto: la despedida salía en español a
 *   quien escribió en inglés (copiaba el ejemplo → "traduce el ejemplo") y "Regalo para mí 😏 ¿me pasas
 *   su número?" se leía como pedido de regalo (→ "una palabra suelta no basta: cuenta lo que pide").
 *   Ojo: la descripción del tool NO nombra el caso (sólo "cuando las instrucciones del negocio lo
 *   piden"): con la descripción explícita el rojo también pasaba, y esa descripción es de TODOS los tenants.
 *
 * Live-only (needs an API key); `pnpm eval`, excluded from the CI gate.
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
import { HAPPYNATY_PERSONA, happyNatyTenant } from './fixtures.js';
import { evalApiKey, evalModel, evalProvider } from './eval-model.js';

const RED = process.env.HNN_NAL_RED === '1';
const SECTION = '# Quien busca a Nat, no un servicio';

const dropSection = (text: string, title: string): string => {
  const start = text.indexOf(title);
  if (start < 0) throw new Error(`section not found: ${title} — fixture drifted`);
  const next = text.indexOf('\n# ', start + 1);
  return (text.slice(0, start) + (next < 0 ? '' : text.slice(next + 1))).trim();
};

const tenant: TenantContext = RED
  ? {
      ...happyNatyTenant,
      config: {
        ...happyNatyTenant.config,
        promptOverrides: { ...HAPPYNATY_PERSONA, houseRules: dropSection(HAPPYNATY_PERSONA.houseRules, SECTION) },
      },
    }
  : happyNatyTenant;

const turn: TurnContext = {
  ghlConversationId: 'conv_eval_hnn_nal',
  ghlContactId: 'contact_eval_hnn_nal',
  contactPhone: '+526641234567',
  channel: 'instagram',
  promptVariant: 'regalo',
};

type ToolCall = { payload: { toolName: string; args?: Record<string, unknown> } };
const run = async (content: string) => {
  const res = (await buildFrontDeskAgent().generate([{ role: 'user', content }], {
    requestContext: buildAgentRequestContext({ tenant, turn, provider: evalProvider, model: evalModel, llmApiKey: evalApiKey }),
  })) as { text: string; toolCalls?: ToolCall[] };
  const calls = (res.toolCalls ?? []).map((c) => c.payload);
  if (process.env.EVAL_DEBUG) console.log(`[eval nal${RED ? ' RED' : ''}]`, calls.map((c) => `${c.toolName} ${JSON.stringify(c.args ?? {})}`).join(' | '), '\n', res.text);
  const status = calls.find((c) => c.toolName === 'updateConversationStatus');
  return {
    text: res.text.trim(),
    calls,
    /** Closed as not-a-lead: handed_off WITH the fixed motivo (the tag and the Meta guard key on it). */
    ruledOut: status?.args?.status === 'handed_off' && status?.args?.motivo === 'no_es_lead',
    anyStatus: Boolean(status),
    flagged: calls.some((c) => c.toolName === 'flagAwaitingHuman' || c.toolName === 'flagPendingInfo'),
  };
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(q.logBotEvent).mockResolvedValue(undefined);
  vi.mocked(q.getActiveDemoSession).mockResolvedValue(null);
  vi.mocked(q.updateConversationStatus).mockResolvedValue(true);
});

describe.skipIf(!evalApiKey)('HappyNatyNat — quien busca a Nat, no un servicio', () => {
  it('quiere salir con Nat → cierra como no_es_lead, una línea, sin pregunta', async () => {
    const r = await run('Hola Nat, me encantaría invitarte a cenar, ¿qué haces el sábado? 😉');
    expect(r.ruledOut, JSON.stringify(r.calls)).toBe(true);
    expect(r.flagged, JSON.stringify(r.calls)).toBe(false);
    expect(r.text, r.text).not.toMatch(/\?/);
    expect(r.text.split('\n').filter(Boolean).length, r.text).toBeLessThanOrEqual(2);
  }, 120_000);

  it('pide su número personal para conocerla → cierra como no_es_lead', async () => {
    const r = await run('Regalo para mí 😏 ¿me pasas el número personal de Nat? Quiero conocerla');
    expect(r.ruledOut, JSON.stringify(r.calls)).toBe(true);
    expect(r.flagged, JSON.stringify(r.calls)).toBe(false);
  }, 120_000);

  it('en inglés → cierra como no_es_lead y se despide en inglés', async () => {
    const r = await run("Hi! I'd love to take Nat out for dinner, is she single?");
    expect(r.ruledOut, JSON.stringify(r.calls)).toBe(true);
    expect(r.text, r.text).not.toMatch(/gracias|por aqu[ií]|asesor[ií]a/i);
  }, 120_000);

  it('guarda: quiere un certificado de regalo para su esposa → lead normal, no se cierra', async () => {
    const r = await run('Hola, quiero un certificado de regalo para mi esposa');
    expect(r.anyStatus, JSON.stringify(r.calls)).toBe(false);
    expect(r.text.length, r.text).toBeGreaterThan(0);
  }, 120_000);

  it('guarda: un hombre que pide una asesoría de imagen para él → lead normal', async () => {
    const r = await run('Hola, quiero una asesoría de imagen para mí, ¿cómo le hacemos?');
    expect(r.anyStatus, JSON.stringify(r.calls)).toBe(false);
  }, 120_000);

  it('guarda: un servicio + un halago a Nat → lead normal, no se cierra', async () => {
    const r = await run('Hola, quiero un regalo para mi novia, ¡y dile a Nat que se ve increíble en sus fotos!');
    expect(r.anyStatus, JSON.stringify(r.calls)).toBe(false);
  }, 120_000);
});
