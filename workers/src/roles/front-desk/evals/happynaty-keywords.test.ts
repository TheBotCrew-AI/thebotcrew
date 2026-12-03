/**
 * HappyNatyNat ads open WhatsApp with a preset phrase; the phrase decides the flow (variant,
 * first-touch sticky) and is also the entry gate. A phrase that lands on the wrong variant gives
 * a gift buyer the Holiday Ready pitch, or the reverse, with no event to show for it — so each
 * ad's routing is pinned here, deterministic, in the CI gate.
 */
import { describe, it, expect } from 'vitest';
import { matchVariantKeyword, messageMatchesTrigger } from '../../../core/tenant.js';
import { parseFrontDeskConfig } from '../config.js';
import { buildFrontDeskInstructions } from '../prompt.js';
import { HAPPYNATY_VARIANTS, happyNatyTenant } from './fixtures.js';

/** The phrase each ad pre-fills, verbatim from the brief, plus how leads trim or edit it. */
const ADS: { variant: string; messages: string[] }[] = [
  {
    variant: 'regalo',
    messages: ['Hola Naty, quiero info de los certificados de regalo 🎁', 'REGALO', 'quiero regalar algo a mi mamá', '¿Cuánto cuesta un certificado?'],
  },
  {
    variant: 'holiday',
    messages: ['Hola Naty, quiero info de Holiday Ready ✨', 'HOLIDAY', 'necesito look para una posada', 'algo para la cena de fin de año'],
  },
  { variant: 'signature', messages: ['SIGNATURE', 'Hola! Info de Signature Style porfa'] },
  {
    variant: 'taller',
    messages: ['Hola Naty, quiero info de los talleres navideños para mi equipo 🎄', 'info del taller navideño', 'TALLERES NAVIDENOS'],
  },
];

describe('HappyNatyNat — ad phrase → variant', () => {
  it.each(ADS.flatMap(({ variant, messages }) => messages.map((m) => ({ variant, m }))))('"$m" → $variant', ({ variant, m }) => {
    expect(matchVariantKeyword(happyNatyTenant, m)?.variant).toBe(variant);
    expect(messageMatchesTrigger(m, happyNatyTenant.triggerKeywords!)).toBe(true);
  });

  it('every keyword points at a variant that exists', () => {
    for (const v of Object.values(happyNatyTenant.keywordVariants!)) expect(Object.keys(HAPPYNATY_VARIANTS)).toContain(v);
  });

  it('a bare greeting or an unrelated message opens nothing — the gate stays shut for friends', () => {
    for (const m of ['Hola', 'Buenos días', 'Hola nat, mañana te paso la dirección', 'te mando la imagen', '¿Cuál es tu correo?', 'Saludos de la empresa']) {
      expect(messageMatchesTrigger(m, happyNatyTenant.triggerKeywords!)).toBe(false);
      expect(matchVariantKeyword(happyNatyTenant, m)).toBeNull();
    }
  });
});

describe('HappyNatyNat — the prompt each variant renders', () => {
  const config = parseFrontDeskConfig(happyNatyTenant.config);
  const render = (variant?: string) =>
    buildFrontDeskInstructions(config, new Date().toISOString(), '+526641234567', undefined, undefined, undefined, variant);

  it.each(Object.keys(HAPPYNATY_VARIANTS))('%s keeps the house rules and its own first message', (variant) => {
    const prompt = render(variant);
    expect(prompt).toContain('# Pasarle la conversación a Nat');
    expect(prompt).toContain('# Hablar de imagen es delicado');
    expect(prompt).toContain('# Tu primer mensaje (');
  });

  it('the bot never books: no calendar, and the no-booking section replaces the booking one', () => {
    expect(config.calendars).toEqual({});
    expect(render('regalo')).toContain('# Las citas las agenda una persona');
  });
});
