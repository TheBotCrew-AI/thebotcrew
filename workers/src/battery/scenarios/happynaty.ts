/**
 * HappyNatyNat — the showcase battery for the Christmas campaign (WhatsApp).
 *
 * One lead per flow (each opens with that ad's preset phrase, so it lands on its variant the way
 * prod pins it) plus an English one. The bot never books: every scenario ends when the lead is
 * handed to Nat (flagAwaitingHuman), who sends the payment details.
 */

import { happyNatyTenant } from '../../roles/front-desk/evals/fixtures.js';
import type { TenantScenarios } from '../scenario.js';

const END = { toolCalled: ['flagAwaitingHuman'] };

export const happyNaty: TenantScenarios = {
  slug: 'happynaty',
  ghlLocationId: 'X8zdJcQaVckHuF3W4grr',
  fixture: happyNatyTenant,
  assistantName: 'HappyNatyNat',
  scenarios: [
    {
      id: 'regalo-mama-colores',
      title: 'Certificado de regalo — para su mamá',
      shows: 'Pregunta para quién es, recomienda una o dos experiencias con precio, pide forma de pago y nombres, y se la pasa a Nat.',
      lead: {
        name: 'Paola',
        phone: '+526641112233',
        channel: 'whatsapp',
        persona: `Tienes 34 años, vives en Tijuana. Quieres regalarle algo especial a tu mamá en Navidad; a ella le encanta arreglarse pero nunca sabe qué colores usar.
Contestas corto, como en WhatsApp. Eliges una de las opciones que te recomienden y pagas con transferencia. Si te piden nombres, tú eres Paola Méndez y tu mamá Laura Ríos.
Cuando te digan que Nat te escribe, agradeces y terminas.`,
      },
      opener: 'Hola Naty, quiero info de los certificados de regalo 🎁',
      promptVariant: 'regalo',
      maxTurns: 9,
      endWhen: END,
    },
    {
      id: 'holiday-posada',
      title: 'Holiday Ready — la posada de la oficina',
      shows: 'Pregunta el evento y la fecha, explica qué incluye y el precio, pregunta en línea o presencial y se la pasa a Nat.',
      lead: {
        name: 'Fernanda',
        phone: '+526642223344',
        channel: 'whatsapp',
        persona: `Tienes 28 años, vives en Tijuana. La posada de tu oficina es el 12 de diciembre y no sabes qué ponerte.
Contestas corto. Prefieres hacerla en línea. Cuando te digan que Nat te escribe, agradeces y terminas.`,
      },
      opener: 'Hola Naty, quiero info de Holiday Ready ✨',
      promptVariant: 'holiday',
      maxTurns: 7,
      endWhen: END,
    },
    {
      id: 'signature-trabajo',
      title: 'Signature Style — un cambio de imagen para el trabajo',
      shows: 'Pregunta qué quiere lograr, explica el programa y el precio, y cuando le interesa se la pasa a Nat para agendar.',
      lead: {
        name: 'Gabriela',
        phone: '+526643334455',
        channel: 'whatsapp',
        persona: `Tienes 41 años, vives en Tijuana. Te acaban de ascender a gerente y sientes que tu imagen no va con tu puesto.
Preguntas cuánto cuesta. Te interesa. Prefieres empezar con una llamada. Cuando te digan que Nat te escribe, agradeces y terminas.`,
      },
      opener: 'SIGNATURE',
      promptVariant: 'signature',
      maxTurns: 8,
      endWhen: END,
    },
    {
      id: 'regalo-ingles',
      title: 'Certificado de regalo — en inglés',
      shows: 'Escribe en inglés: todo el flujo va en inglés, también precios y lo que incluye.',
      lead: {
        name: 'Michael',
        phone: '+16195550142',
        channel: 'whatsapp',
        persona: `You are 38, you live in San Diego. You want a Christmas gift for your wife; she'd love to know which colors suit her. You only write in English.
Pick one of the options offered, pay by card. If asked for names: you are Michael Ross, she is Ana Ross. Say thanks when they tell you Nat will write.`,
      },
      opener: "Hi Naty, I'd like info on the gift certificates 🎁",
      promptVariant: 'regalo',
      maxTurns: 9,
      endWhen: END,
    },
  ],
};
