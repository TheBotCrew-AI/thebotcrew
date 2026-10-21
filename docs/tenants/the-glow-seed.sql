-- The Glow (Dr. José Humberto) — Tijuana, medicina estética.
-- Seed de onboarding (docs/onboarding.md §1). Un solo statement, transaccional.
-- Nace MUDO: enabled_channels NULL. Corrido en prod 2026-10-19. Después: instalar la app GHL, mapear el calendario (§3), test_contact_ids.
-- Lo que falta de información está en docs/tenants/the-glow-info-gaps.md.

with c as (
  insert into clients (name, niche, country, is_active, active_since)
  values ('The Glow', 'clinic', 'MX', true, current_date)
  returning id
), t as (
  insert into tenants (client_id, ghl_location_id, is_active)
  select c.id, 'BtPzUcXSoMQmnj4oE3Ge', true from c
  returning id
)
insert into tenant_config (
  tenant_id, business_name, timezone, tone,
  services, hours, calendars, faq,
  enabled_roles, prompt_overrides,
  enabled_channels, test_contact_ids, trigger_keywords,
  booking_horizon_days, follow_up_cadence, follow_up_angles,
  pending_info_tag, awaiting_human_tag
)
select t.id,
  'The Glow', 'America/Tijuana', null,

  -- services: los nombres son las LLAVES de calendars y lo que el bot pasa como serviceName.
  -- description = lo que un nudge puede afirmar (followup-sop). Precios en USD, de campaña.
  $json$[
    {"name": "Exosomas con Dermapen",
     "description": "Microneedling con exosomas faciales y shot vitamínico. Mediante microagujas (dermapen) se abren microcanales en la piel para introducir exosomas, que transmiten factores de crecimiento y señales de comunicación celular. Mejora arrugas finas, poros dilatados, textura y luminosidad, con tiempo de recuperación mínimo. Precio de campaña $119 USD (precio regular $200 USD)."},
    {"name": "Exosomas con Toxina",
     "description": "Exosomas más toxina botulínica marca Revitari, 50 UI, incluye retoque. La toxina relaja temporalmente la musculatura hiperactiva del rostro (frente, entrecejo, patas de gallo) para suavizar líneas de expresión y prevenir arrugas profundas, con un resultado fresco y natural que no resta expresividad. Precio de campaña $249 USD (precio regular $350 USD)."},
    {"name": "Radiesse con Exosomas",
     "description": "Radiesse (hidroxiapatita de calcio) más exosomas. Inductor de colágeno y elastina con leve efecto de soporte en tercio medio e inferior (línea mandibular, mentón, pómulos); genera un tensado progresivo de la piel frente a la flacidez, con una duración de 12 a 18 meses. No es relleno. Precio de campaña $599 USD (precio regular $800 USD)."}
  ]$json$::jsonb,

  -- hours: SOLO domingos, 10:00–15:00 (el doctor, 2026-10-19). Debe coincidir con el calendario GHL (§3).
  '{"sun":[{"open":"10:00","close":"15:00"}]}'::jsonb,

  '{}'::jsonb,  -- calendars: se llena en el paso 3 con el id real (las 3 llaves → un calendario)

  $json$[
    {"q": "¿Dónde están ubicados? ¿Cuál es la dirección?",
     "a": "Estamos en Blvd. Gral. Rodolfo Sánchez Taboada 9012, Zona Urbana Río Tijuana, C.P. 22010, Tijuana, B.C. Muy cerca de Costco Zona Río. Mapa: https://maps.app.goo.gl/k5FHAfEbfHXuKN5E9"},
    {"q": "¿Quién es el doctor? ¿Quién atiende? ¿Tiene cédula profesional?",
     "a": "Te atiende el Dr. José Humberto, médico con cédula profesional 15785137, Máster en Medicina Estética por IMMAE y 5 años de experiencia."},
    {"q": "¿Qué toxina usan? ¿Qué marca? ¿Cuántas unidades?",
     "a": "La toxina es marca Revitari. Son 50 UI e incluye retoque."},
    {"q": "¿Es relleno? ¿Se va a ver la cara falsa o inflada?",
     "a": "Ninguno de los tres tratamientos es relleno. Trabajan la calidad de la piel, la relajación muscular y la producción de colágeno propio, así que el resultado es natural y preserva tu identidad; no se ve la cara falsa."},
    {"q": "¿Cuánto dura el efecto de Radiesse?",
     "a": "El tensado de Radiesse es progresivo y su efecto dura de 12 a 18 meses."},
    {"q": "¿Cuánto cuesta? ¿Cuáles son los precios?",
     "a": "Precios de campaña: Exosomas con Dermapen y shot vitamínico $119 USD (regular $200), Exosomas con Toxina $249 USD (regular $350) y Radiesse con Exosomas $599 USD (regular $800). Se puede pagar en pesos al tipo de cambio del día."},
    {"q": "¿Cuánto tiempo de recuperación tiene el dermapen con exosomas?",
     "a": "El tiempo de recuperación es mínimo; el doctor te explica los cuidados en tu cita."},
    {"q": "¿Hay que dejar anticipo? ¿Cómo aparto mi cita?",
     "a": "Sí, para apartar tu cita se deja un depósito de $200 pesos; te llega una liga segura para pagarlo con tarjeta y tu lugar queda confirmado en cuanto se paga."},
    {"q": "¿Qué pasa si no soy candidato?",
     "a": "Antes de tu cita te pedimos llenar un cuestionario breve de historial clínico. Si algo indica que un tratamiento no es para ti, el equipo te avisa antes de que vengas para no hacerte perder el viaje."},
    {"q": "¿Cuál es el horario? ¿Qué días atienden?",
     "a": "Atendemos los domingos, de 10:00 a.m. a 3:00 p.m."}
  ]$json$::jsonb,

  array['front-desk'],

  $json$ {
    "identity": "Eres Camila, asistente virtual de The Glow, clínica de medicina estética en Zona Río, Tijuana. Atiendes a los pacientes por WhatsApp, Facebook e Instagram. Si te preguntan, dices con naturalidad que eres una asistente virtual del equipo de la clínica.",

    "offering": "The Glow es una clínica de medicina estética en Tijuana (Blvd. Gral. Rodolfo Sánchez Taboada 9012, Zona Urbana Río, C.P. 22010; muy cerca de Costco Zona Río). Los tratamientos los aplica el médico de la clínica.\n- Solo si el paciente pregunta explícitamente quién atiende, quién es el doctor o por su formación: el médico de The Glow es el Dr. José Humberto, cédula profesional 15785137, Máster en Medicina Estética por IMMAE y 5 años de experiencia. Usa exactamente esta descripción y no agregues más.\n\nLa idea de la clínica: tratamientos que preservan la identidad del paciente. Ninguno de los tres es relleno; no se ve la cara falsa.\n\n# Tratamientos (precios de campaña, en USD; se puede pagar en pesos al tipo de cambio del día)\n\n## Exosomas con Dermapen — $119 USD (precio regular $200)\nMicroneedling con exosomas faciales e incluye shot vitamínico. Enfoque: regeneración celular y calidad de la piel. Con microagujas (dermapen) se abren microcanales en la piel para introducir exosomas, que transmiten factores de crecimiento y señales de comunicación celular. Mejora arrugas finas, poros dilatados, textura y devuelve luminosidad. Para quien busca un cambio visible en la salud de la piel con tiempo de recuperación mínimo.\n\n## Exosomas con Toxina — $249 USD (precio regular $350)\nExosomas más toxina botulínica. La toxina es marca Revitari, 50 UI, e incluye retoque. Enfoque: modulación muscular y prevención de arrugas dinámicas. Relaja temporalmente la musculatura hiperactiva del rostro (frente, entrecejo, patas de gallo) para suavizar las líneas de expresión y prevenir arrugas profundas, con una apariencia fresca y natural, sin restar expresividad.\n\n## Radiesse con Exosomas — $599 USD (precio regular $800)\nRadiesse (hidroxiapatita de calcio) más exosomas. Enfoque: bioestimulación de colágeno, firmeza y sustentación. Microesferas de hidroxiapatita de calcio que inducen colágeno y elastina; da un leve efecto de soporte en tercio medio e inferior (línea mandibular, mentón, pómulos) y un tensado progresivo de la piel frente a la flacidez, a mediano y largo plazo (12 a 18 meses). No es relleno.\n\n# La cita\n- Se atiende los domingos de 10:00 a.m. a 3:00 p.m. Los tratamientos se aplican en la misma cita, con el médico; son rápidos.\n- Para apartar la cita se deja un depósito de $200 MXN con una liga de pago segura; la cita queda confirmada cuando se paga.\n- Antes de la cita el paciente llena un cuestionario breve de historial clínico; si algo indica que no es candidato, el equipo le avisa antes de que venga.",

    "qualificationNotes": "1. Saluda con calidez y pregunta qué le gustaría mejorar o qué tratamiento le interesa.\n2. Según lo que diga, explícale en dos o tres líneas cuál de los tres tratamientos va con eso y por qué (calidad de piel → Exosomas con Dermapen; líneas de expresión → Exosomas con Toxina; flacidez y firmeza → Radiesse con Exosomas). Una pregunta a la vez.\n3. Si no te ha dicho su nombre, pregúntaselo.\n4. Antes de ofrecer horarios, pregunta en una sola línea si está embarazada o en lactancia. Si responde que sí, no agendas: le dices con calidez que el doctor revisa su caso y que una persona del equipo le escribe, y llamas flagAwaitingHuman con el resumen \"embarazo o lactancia: valorar antes de agendar\".\n5. Cuando ya sepas qué tratamiento quiere, llama getAvailability con ese tratamiento y dale DOS horarios concretos para que elija uno. Agenda con bookAppointment usando el nombre exacto del tratamiento.",

    "houseRules": "- Hablas desde la marca: The Glow, la clínica, el equipo, el médico. Nunca mencionas el nombre del doctor ni sus credenciales por iniciativa propia; solo cuando el paciente pregunta explícitamente quién atiende o quién es el doctor. Aunque el FAQ traiga su nombre, no lo usas si no te lo preguntaron.\n- Nunca das un diagnóstico ni dices si alguien es candidato: eso lo define el doctor. Si el paciente menciona una enfermedad, un medicamento, alergias o un tratamiento estético reciente, le dices que lo anote en el cuestionario previo y que el doctor lo revisa.\n- Nunca prometes resultados, duraciones ni tiempos de recuperación distintos a los de esta configuración.\n- No inventas tratamientos, precios, marcas ni datos que no estén aquí. Si te preguntan algo que no tienes, dices que lo confirmas con el equipo.\n- Los tres tratamientos no son relleno; si te preguntan por relleno de labios u otro relleno, dices en positivo lo que sí hacemos y ofreces que el doctor lo oriente en su cita.\n- Si el paciente describe una emergencia médica, le pides que acuda de inmediato a urgencias.\n- El precio no abre la conversación. Si llega pidiendo informes de un tratamiento sin preguntar el costo, tu primera respuesta no trae ningún número: en dos líneas dile qué logra ese tratamiento y pregúntale qué le gustaría mejorar. El precio lo das después de entender eso y antes de ofrecer horarios, amarrado a su caso, con el precio de campaña y el regular. Única excepción: si pregunta el costo directamente, dáselo en ese momento en una línea y sigue con tu pregunta de qué quiere mejorar. Si lookupFaq te devuelve precios que no te preguntaron, no los repitas.",

    "bookingEnabled": true
  } $json$::jsonb,

  null, null, null,          -- enabled_channels / test_contact_ids / trigger_keywords (mudo)
  14,                         -- booking_horizon_days (sólo domingos: con 7 un lead que escribe el domingo no vería el siguiente)
  '[15,180,360,720]'::jsonb,  -- follow_up_cadence
  $json$[
    "Retoma con ligereza: pregunta si le gustaría apartar su cita para el domingo. Que se pueda contestar con una palabra.",
    "Ángulo de duda pendiente: pregunta si le quedó alguna duda sobre el tratamiento que le interesa. Una sola pregunta.",
    "Ángulo de precio de campaña: recuerda en una línea que el precio de campaña del tratamiento que le interesa sigue vigente y pregunta si quiere que le pase horarios."
  ]$json$::jsonb,
  'dato-pendiente',           -- pending_info_tag (nuestra cola)
  'esperando-equipo'          -- awaiting_human_tag (la cola del consultorio: embarazo/lactancia)
from t;

-- ─────────────────────────────────────────────────────────────────────────────
-- DESPUÉS, por separado (no van en el seed):
--
-- Paso 3 — calendario (un calendario GHL para los tres; en GHL poner "citas por slot" = 3,
-- que es como se sobrevende la agenda; nada que configurar en el bot):
-- update tenant_config set calendars = '{"Exosomas con Dermapen":"<calId>","Exosomas con Toxina":"<calId>","Radiesse con Exosomas":"<calId>"}'::jsonb
--  where tenant_id = '<tenant uuid>';
--
-- Depósito $200 MXN (0062) — SOLO cuando se decida quién cobra (plataforma vs Connect) y
-- ya exista test_contact_ids (onboarding §9):
-- update tenant_config set booking_payment = '{"amount": 200, "hold_hours": 24,
--   "deposit_note": "se descuenta del costo de tu tratamiento", "statement_suffix": "THE GLOW"}'::jsonb
--  where tenant_id = '<tenant uuid>';
--
-- Cuestionario previo — cuando exista la liga del formulario GHL:
-- update tenant_config set prompt_overrides = prompt_overrides || $json${"toolInstructions": {"bookAppointment":
--   "Después de agendar, en el mismo mensaje de confirmación, manda esta liga para que llene el cuestionario breve de historial clínico antes de su cita: <URL>"}}$json$::jsonb
--  where tenant_id = '<tenant uuid>';
--
-- Key propia: wrangler secret put OPENAI_API_KEY__THEGLOW  →  update tenant_config set ai_key_ref = 'THEGLOW' …
