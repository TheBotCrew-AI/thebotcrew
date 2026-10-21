# The Glow (Dr. José Humberto, Tijuana) — pendientes de onboarding

Seed: `docs/tenants/the-glow-seed.sql` — **corrido en prod 2026-10-19**. tenant `4d73c1e8-a6b3-4200-b17d-4a3238f71025`, client `c0ee5e4a-0534-41a5-84ec-cddd2bf30c41`, location `BtPzUcXSoMQmnj4oE3Ge`. **LIVE 2026-10-20** en whatsapp + instagram + facebook, sin gate (`test_contact_ids` NULL, `trigger_keywords` NULL). `booking_payment` $200 MXN, **Connect**: `stripe_account acct_1URLEhPWL3HaPP9p` (la cuenta del doctor, 2026-10-20), sin platform_fee, se descuenta del tratamiento. `ai_key_ref = THEGLOW`.
Sitio: `sites/the-glow/`. Fuente: chat de WhatsApp con el doctor, 15–16 oct 2026.

## Lo que falta del cliente
1. **Cuestionario de historial clínico.** Formulario GHL (embarazo/lactancia, enfermedades autoinmunes o neuromusculares, alergias, anticoagulantes, tratamientos estéticos recientes, medicamentos). Con la URL, correr el UPDATE de `toolInstructions` del seed. Quien revisa las respuestas y avisa al paciente no candidato es el equipo del doctor: definir quién.
3. **Logo y fotos** del consultorio (el sitio no lleva ninguno).
4. **Dominio theglowtj.com**: apuntarlo al funnel de GHL (recomendado: el sitio es de una página y se pega en GHL; Vercel sólo si crece a multipágina).
5. Razón social = José Humberto (dato dado 2026-10-19; ponerla en el aviso de privacidad si el doctor quiere persona física con nombre completo).

## Resuelto 2026-10-20
- **E2E aprobado** en el contacto de prueba de Leo (`38G4uIgShPj2AJkdULL2`, WhatsApp): exosomas → patas de gallo → precio → embarazo/lactancia → 2 slots del domingo → nombre → hold + liga corta → pago test (4242) → `booking_paid`, cita Confirmed, tag `cita-pagada`, mensaje de confirmación. Todo limpiado después (cita cancelada en GHL, tags, hold, conversación). `STRIPE_MODE` quitado; `stripe_account` del doctor restaurado. Go-live el mismo día.
- **2026-10-20, regla de precio** (Leo): el primer lead real de FB pidió "informes de exosomas con Dermapen" y la primera burbuja fue el precio. Se quitó "si pregunta por precios, dáselos de una vez" del paso 1 y se agregó una houseRule: sin precio en la primera respuesta salvo que lo pregunten; primero qué logra el tratamiento + qué quiere mejorar; el precio va amarrado a su caso, antes de los horarios. Sondeo (faq-probe, 3× el mensaje del lead + Radiesse): 0/4 con precio; "¿cuánto cuesta?" 2/2 con precio en una línea.
- Calendario **Tratamientos The Glow** `QcDbg7FVDpEZl3sHaUZy` creado por API (round robin, Humberto `pxNfjs6IIn4IeMVGCI9m`, 30 min, **3 por slot**, ventana 14 días); los 5 calendarios copiados del snapshot de Heriberto se borraron. La disponibilidad sale del USUARIO (Settings → My Staff → User Availability, domingo 10–15), no del `openHours` del calendario: con el usuario sin horario, free-slots devuelve vacío. Verificado: dom 2026-10-25, 10 slots 10:00→14:30, offset -07:00. `calendars` mapea los 3 tratamientos.
- App GHL: la versión Live estaba deprecada (no acepta installs nuevos); se creó app nueva + rotación de GHL_CLIENT_ID/SECRET + reinstalación en los 7 subaccounts.

## Resuelto 2026-10-19
- locationId, WhatsApp +1 (619) 679-9839 (número de San Diego), IG `the_glow_clinica`, FB "The Glow Clinica".
- Días: **solo domingos**, 10:00–15:00 → `booking_horizon_days = 14` (con 7, un lead del domingo no vería el siguiente).
- Depósito: plataforma cobra, se descuenta del tratamiento. Pesos al tipo de cambio del día: sí.

## Decisiones tomadas
- 2026-10-20 (instrucción del cliente): el bot habla desde la MARCA; el nombre y las credenciales del doctor solo si el paciente pregunta explícitamente (bloque autocondicionado en `offering` + regla en `houseRules`; el FAQ conserva la entrada "¿quién es el doctor?"). (cambiar si el doctor dice otra cosa)
- El bot agenda el **tratamiento directo** (no una valoración): los tres son rápidos y el doctor quiere citar pacientes.
- Un solo calendario GHL para los tres tratamientos; `services[].name` = llaves de `calendars`.
- Filtro de candidatura en chat: UNA pregunta (embarazo/lactancia) → `flagAwaitingHuman` + tag `esperando-equipo`. Todo lo demás va al cuestionario; el bot nunca dice si alguien es candidato.
- Persona "Camila" (no "Sofía", que ya usan dos tenants en Tijuana).
- `booking_horizon_days = 7`, follow-ups con la escalera plana; `pending_info_tag = dato-pendiente`.

## Orden para ir en vivo
~~seed~~ → ~~instalar app GHL~~ → ~~calendario + `calendars`~~ → ~~test_contact_ids + apartado con pago~~ → ~~key propia~~ → formulario de historial → terminar la configuración de WhatsApp Business del +1 619 (aviso de Meta 2026-10-20) → sitio + dominio → ~~enabled_channels~~ (LIVE 2026-10-20). Formulario de historial: decisión pendiente de Leo/Humberto.
