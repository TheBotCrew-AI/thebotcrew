/**
 * Etiqueta `fuera-de-zona` hacia atrás: lee cada conversación de un tenant, un modelo decide si el
 * lead dijo que vive fuera de la zona que atiende el negocio, y sólo después — con la lista revisada
 * por una persona — se escriben las etiquetas en GHL. De aquí en adelante la escribe el bot
 * (`updateConversationStatus` con motivo `fuera_de_zona`); esto cubre lo que pasó antes.
 *
 * Dos pasos, a propósito separados:
 *   node --env-file=.env scripts/backfill-out-of-area.mjs classify <clientId> "<zona>" <out.csv>
 *     → no toca GHL. Una fila por conversación: dónde vive, si está en la zona, si dijo que viene,
 *       la frase del lead que lo prueba, y `etiquetar` = sí sólo si vive fuera y no dijo que viene.
 *   node --env-file=.env scripts/backfill-out-of-area.mjs apply <tenantId> <in.csv> [--yes]
 *     → sin --yes sólo cuenta; con --yes agrega `fuera-de-zona` a los contactos con etiquetar=si.
 *       No cambia el status de la conversación ni le manda nada al lead.
 *
 * "Vive fuera" exige que el lead lo haya DICHO: sin mención, `en_zona` = desconocido y no se etiqueta.
 * La lada del teléfono no cuenta (el número de alguien no dice dónde vive hoy).
 */
import { createClient } from '@supabase/supabase-js';
import { readFileSync, writeFileSync } from 'node:fs';

const TAG = 'fuera-de-zona';
const MODEL = 'gpt-5-mini';
const CONCURRENCY = 8;

const [mode, ...args] = process.argv.slice(2);
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

const csvCell = (v) => `"${String(v ?? '').replace(/"/g, '""').replace(/\s+/g, ' ')}"`;

function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head, ...body] = rows;
  return body.filter((r) => r.length === head.length).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}

async function pool(items, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['vive_en', 'en_zona', 'piensa_venir', 'evidencia'],
  properties: {
    vive_en: { type: ['string', 'null'], description: 'Dónde dijo el lead que vive, en sus palabras; null si nunca lo dijo.' },
    en_zona: { type: 'string', enum: ['si', 'no', 'desconocido'] },
    piensa_venir: { type: 'boolean', description: 'true si dijo que viene, viaja seguido, tiene familia aquí o viene en ciertas fechas.' },
    evidencia: { type: 'string', description: 'La frase textual del LEAD que lo prueba; vacío si no hay.' },
  },
};

async function classifyOne(zone, transcript) {
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      reasoning_effort: 'low',
      response_format: { type: 'json_schema', json_schema: { name: 'zona', strict: true, schema: SCHEMA } },
      messages: [
        {
          role: 'system',
          content:
            `Lees una conversación de WhatsApp/Instagram/Facebook entre un consultorio y un lead. La zona que atiende el consultorio es: ${zone}. ` +
            'Decide dónde VIVE el lead, sólo por lo que el LEAD escribió (no por lo que dijo el consultorio, no por su teléfono). ' +
            'en_zona = "si" si dijo que vive dentro de la zona; "no" si dijo que vive fuera (otra ciudad, aunque sea del mismo estado, otro estado u otro país); ' +
            '"desconocido" si no lo dijo o es ambiguo. Estar de viaje o de vacaciones fuera NO es vivir fuera.',
        },
        { role: 'user', content: transcript },
      ],
    }),
  });
  if (!res.ok) throw new Error(`openai ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return JSON.parse((await res.json()).choices[0].message.content);
}

async function classify(clientId, zone, outPath) {
  const { data: convs, error } = await supabase
    .from('conversations')
    .select('id, ghl_contact_id, channel, status, started_at')
    .eq('client_id', clientId)
    .order('started_at', { ascending: true })
    .range(0, 9999);
  if (error) throw error;
  console.log(`${convs.length} conversaciones`);

  let done = 0;
  const rows = await pool(convs, async (c) => {
    const { data: msgs, error: mErr } = await supabase
      .from('messages')
      .select('sender_type, content, sent_at')
      .eq('conversation_id', c.id)
      .order('sent_at', { ascending: true })
      .range(0, 999);
    if (mErr) throw mErr;
    const leadSaid = msgs.filter((m) => m.sender_type === 'lead' && m.content).length;
    let verdict = { vive_en: null, en_zona: 'desconocido', piensa_venir: false, evidencia: '' };
    let err = '';
    if (leadSaid > 0) {
      const transcript = msgs
        .filter((m) => m.content)
        .map((m) => `${m.sender_type === 'lead' ? 'LEAD' : 'CONSULTORIO'}: ${m.content.slice(0, 600)}`)
        .join('\n')
        .slice(-24000);
      try {
        verdict = await classifyOne(zone, transcript);
      } catch (e) {
        try {
          verdict = await classifyOne(zone, transcript);
        } catch (e2) {
          err = e2.message;
        }
      }
    }
    if (++done % 50 === 0) console.log(`${done}/${convs.length}`);
    const etiquetar = verdict.en_zona === 'no' && !verdict.piensa_venir ? 'si' : 'no';
    return { ...c, ...verdict, etiquetar, err };
  });

  const cols = ['ghl_contact_id', 'id', 'channel', 'status', 'started_at', 'vive_en', 'en_zona', 'piensa_venir', 'evidencia', 'etiquetar', 'err'];
  writeFileSync(outPath, [cols.join(','), ...rows.map((r) => cols.map((k) => csvCell(r[k])).join(','))].join('\n') + '\n');
  const count = (f) => rows.filter(f).length;
  console.log(
    `listo → ${outPath}\n` +
      `  en zona: ${count((r) => r.en_zona === 'si')} · fuera: ${count((r) => r.en_zona === 'no')} ` +
      `(de ésas, dijo que viene: ${count((r) => r.en_zona === 'no' && r.piensa_venir)}) · sin dato: ${count((r) => r.en_zona === 'desconocido')}\n` +
      `  a etiquetar: ${count((r) => r.etiquetar === 'si')} · errores: ${count((r) => r.err)}`,
  );
}

async function ghlToken(tenantId) {
  const { data, error } = await supabase
    .from('ghl_oauth_tokens')
    .select('access_token, refresh_token, expires_at')
    .eq('tenant_id', tenantId)
    .maybeSingle();
  if (error || !data) throw new Error(`sin token OAuth: ${error?.message ?? 'sin fila'}`);
  if (!data.expires_at || Date.parse(data.expires_at) > Date.now() + 10 * 60_000) return data.access_token;
  const res = await fetch('https://services.leadconnectorhq.com/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GHL_CLIENT_ID,
      client_secret: process.env.GHL_CLIENT_SECRET,
      grant_type: 'refresh_token',
      refresh_token: data.refresh_token,
      user_type: 'Location',
    }),
  });
  if (!res.ok) throw new Error(`refresh falló: ${res.status}`);
  const fresh = await res.json();
  await supabase
    .from('ghl_oauth_tokens')
    .update({
      access_token: fresh.access_token,
      refresh_token: fresh.refresh_token,
      expires_at: new Date(Date.now() + fresh.expires_in * 1000).toISOString(),
    })
    .eq('tenant_id', tenantId);
  return fresh.access_token;
}

async function apply(tenantId, inPath, yes) {
  const rows = parseCsv(readFileSync(inPath, 'utf8')).filter((r) => r.etiquetar === 'si' && r.ghl_contact_id);
  const contacts = [...new Set(rows.map((r) => r.ghl_contact_id))];
  console.log(`${contacts.length} contactos con etiquetar=si`);
  if (!yes) {
    console.log('dry-run: nada escrito. Repite con --yes para etiquetar.');
    return;
  }
  const token = await ghlToken(tenantId);
  const headers = { Authorization: `Bearer ${token}`, Version: '2021-07-28', 'Content-Type': 'application/json' };
  const failed = [];
  await pool(contacts, async (id) => {
    const res = await fetch(`https://services.leadconnectorhq.com/contacts/${id}/tags`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ tags: [TAG] }),
    });
    if (!res.ok) failed.push(`${id} ${res.status} ${(await res.text()).slice(0, 120)}`);
  });
  console.log(`etiquetados: ${contacts.length - failed.length} · fallaron: ${failed.length}`);
  for (const f of failed) console.log(`  ${f}`);
}

if (mode === 'classify' && args.length === 3) await classify(args[0], args[1], args[2]);
else if (mode === 'apply' && args.length >= 2) await apply(args[0], args[1], args.includes('--yes'));
else {
  console.error(
    'uso:\n  classify <clientId> "<zona>" <out.csv>\n  apply <tenantId> <in.csv> [--yes]',
  );
  process.exit(1);
}
