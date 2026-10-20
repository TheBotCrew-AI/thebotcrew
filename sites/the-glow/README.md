# The Glow — sitio

Consultorio de medicina estética del Dr. José Humberto en Zona Río, Tijuana
(Blvd. Gral. Rodolfo Sánchez Taboada 9012, C.P. 22010, junto a Costco Zona Río). Dominio: **theglowtj.com**.

Tres HTML autocontenidos (markup + CSS inline, cero JS, sólo Google Fonts), pensados para
pegarse en GHL o hostearse tal cual. Propósito: verificación en Meta + una página honesta
para la campaña de exosomas; los leads los capta el bot por WhatsApp.

| Archivo | Página |
| --- | --- |
| `index.html` | `/` |
| `privacidad.html` | `/privacidad` |
| `terminos.html` | `/terminos` |

## Pendiente antes de publicar

Quedan marcadores (`grep '{{' sites/the-glow/*.html`): `{{WA}}` (E.164 sin +), `{{TELEFONO}}`,
`{{IG}}`, `{{CORREO}}` — datos de contacto que el doctor no ha dado. Días de atención asumidos
lunes a viernes (sólo dijo "de 10 a 3"). Sin logo ni fotos: el sitio no los necesita para
verificar. Ver `docs/tenants/the-glow-info-gaps.md`.

## Concepto de diseño

**La tesis es la frase del doctor: "ninguna es relleno, no se verá la cara falsa".** El sitio
la repite en el hero, la tira, la banda oscura y el FAQ, porque es lo que diferencia la
oferta de cualquier clínica de rellenos en Tijuana.

- **Paleta:** marfil `#FBF8F2`, lino `#F3EDE2`, tinta ciruela `#241F22`, banda ciruela
  `#2A2226`. Acento **oro mate `#B9894A`**: la "luz" del nombre, usada en numerales, eyebrows,
  el fondo del hero (resplandor dorado, no gris) y el botón de WhatsApp.
- **Tipografía:** Cormorant Garamond (display, con la segunda mitad del titular en itálica) +
  Albert Sans (texto). `--radio: 10px`: ni clínico duro ni spa.
- **Elemento firma: "La escalera"** bajo el hero — tres niveles de intervención (piel →
  músculo → estructura; regenerar → relajar → reafirmar), cada uno etiquetado "no es relleno".
  Convierte el catálogo en una lectura desde qué se trabaja, y dice que cuál conviene lo define
  el doctor.
- **Precios:** tarjetas con precio de campaña en USD y el regular tachado
  (`.site-precio--antes`). Al terminar la campaña, borra el tachado y pon el regular.
- **Banda oscura:** tres números del doctor (0 rellenos, 50 UI Revitari, 12–18 meses).
  Añadida la regla `.site-banda .site-h2 { color: var(--base) }` — el `_template` pinta ese
  h2 en tinta sobre la banda oscura (bug heredado).

## Cómo editar

Identidad en el bloque `MARCA` al inicio del `<style>` de `index.html`; las legales repiten los
valores en su propio bloque. WhatsApp aparece 8 veces en `index.html` como `wa.me/{{WA}}`.
Dirección NAP idéntica en las tres páginas: no la reformatees.

## Pasarlo a GHL

Igual que los otros sitios: Sites → New → elemento Custom Code → pegar lo que va entre
`COPIAR DESDE AQUÍ ↓` y `COPIAR HASTA AQUÍ ↑`; repetir para `/privacidad` y `/terminos`;
title y meta description en los ajustes SEO de cada página. Luego apuntar `theglowtj.com` al
funnel (Sites → Domains). Nombre, dirección y teléfono deben coincidir letra por letra con
Business Manager.

Los textos legales son un punto de partida, no asesoría jurídica; que el doctor los revise y
ponga su razón social.
