import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { mockSource } from '@/data/sources/mock-source';
import type { BookingRequestInput } from '@/types/booking';
import type { TourWithRelations } from '@/types';
import { createNauticFlowBooking } from '@/lib/nauticflow-bookings';

// A política mostrada ao turista antes de reservar é a mesma constante que a
// rota server-side envia ao NauticFlow (`marketplacePolicy`, contrato §12).
// A persistência do snapshot depende da migration 0080 aplicada/verificada.
// Com ou sem checkout, a página exibe só a política do marketplace (ADR-016), uma vez.

const flags = vi.hoisted(() => ({ checkout: false }));
vi.mock('@/lib/feature-flags', () => ({
  get BOOKING_CHECKOUT_ENABLED() {
    return flags.checkout;
  },
  PAYMENTS_UI_ENABLED: false,
}));

const repository = vi.hoisted(() => ({
  getTour: vi.fn(),
  listTours: vi.fn(),
  listDepartures: vi.fn(),
}));
vi.mock('@/data/repository', () => repository);
vi.mock('next/image', () => ({
  // eslint-disable-next-line @next/next/no-img-element -- stub de teste do next/image
  default: ({ alt }: { alt: string }) => <img alt={alt} />,
}));
// Componente cliente: o teste só registra as props que a página (servidor) entrega.
const selectorProps = vi.hoisted(() => ({ last: null as Record<string, unknown> | null }));
vi.mock('@/components/tours/BookingSelector', () => ({
  BookingSelector: (props: Record<string, unknown>) => {
    selectorProps.last = props;
    return <div data-booking-selector />;
  },
}));

import TourPage from './page';

const OPERATOR_POLICY = 'TEXTO-DO-OPERADOR: cancelamento conforme combinado com o barqueiro.';

/** Texto visível, sem marcações do React e sem tags. */
function visibleText(html: string) {
  return html
    .replace(/<!-- -->/g, '')
    .replace(/<script[\s\S]*?<\/script>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');
}

async function renderTourPage() {
  const html = renderToStaticMarkup(
    await TourPage({
      params: Promise.resolve({ destino: 'buzios', slug: 'passeio-de-lancha-pelas-ilhas' }),
      searchParams: Promise.resolve({}),
    }),
  );
  return visibleText(html);
}

/** A política que `createNauticFlowBooking` de fato envia ao NauticFlow (fetch simulado). */
async function sentMarketplacePolicy(): Promise<{ summary: string; terms: string[] }> {
  let body: { marketplacePolicy: { summary: string; terms: string[] } } | null = null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ data: { bookingId: 'booking-1', status: 'pendente' } }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  const input: BookingRequestInput = {
    departureId: '9c858901-8a57-4791-81fe-4c455b099bc9',
    quantity: 1,
    customer: { name: 'Turista Teste', email: 'turista@example.com', phone: '+55 22 99999-0000' },
  };
  await createNauticFlowBooking(input, 'b1f4a6c2-2222-4444-8888-0123456789ab', 'a'.repeat(64));
  if (!body) throw new Error('fetch não foi chamado');
  return (body as { marketplacePolicy: { summary: string; terms: string[] } }).marketplacePolicy;
}

beforeEach(async () => {
  selectorProps.last = null;
  vi.stubEnv('NAUTICFLOW_API_URL', 'https://nauticflow.exemplo.test');
  vi.stubEnv('TOURSFLOW_API_SECRET', 'segredo-de-teste-nao-real');
  const tour = (await mockSource.getTour('buzios', 'passeio-de-lancha-pelas-ilhas')) as TourWithRelations;
  repository.getTour.mockResolvedValue({ ...tour, cancellationPolicy: OPERATOR_POLICY });
  repository.listTours.mockResolvedValue({ tours: [], page: 1, limit: 4, total: 0, totalPages: 0 });
  repository.listDepartures.mockResolvedValue([]);
});

afterEach(() => {
  flags.checkout = false;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('/passeios/[destino]/[slug] — política de cancelamento', () => {
  it('com checkout ligado, exibe a política registrada na reserva (mesmos termos enviados ao NauticFlow), não a do operador', async () => {
    flags.checkout = true;
    const sent = await sentMarketplacePolicy();

    const text = await renderTourPage();

    expect(text).not.toContain(OPERATOR_POLICY);
    expect(text).toContain(sent.summary);
    let lastIndex = -1;
    for (const term of sent.terms) {
      const index = text.indexOf(term);
      expect(index, `termo ausente ou fora de ordem: ${term}`).toBeGreaterThan(lastIndex);
      lastIndex = index;
    }
  });

  it('com checkout desligado, a página continua exibindo só a política do marketplace (ADR-016), nunca a do operador', async () => {
    flags.checkout = false;
    const sent = await sentMarketplacePolicy();

    const text = await renderTourPage();

    expect(text).not.toContain(OPERATOR_POLICY);
    expect(text).toContain(sent.summary);
    for (const term of sent.terms) expect(text).toContain(term);
  });

  it.each([true, false])('checkout=%s: cada termo da política aparece uma única vez na página', async (checkout) => {
    flags.checkout = checkout;
    const sent = await sentMarketplacePolicy();

    const text = await renderTourPage();

    expect(text.split(sent.summary).length - 1).toBe(1);
    for (const term of sent.terms) expect(text.split(term).length - 1, term).toBe(1);
  });

  it('com checkout ligado, entrega ao BookingSelector (cliente) só summary e terms, iguais aos enviados ao NauticFlow', async () => {
    flags.checkout = true;
    const sent = await sentMarketplacePolicy();

    await renderTourPage();

    expect(selectorProps.last?.cancellationPolicy).toEqual({ summary: sent.summary, terms: sent.terms });
  });

  it('com checkout desligado, não entrega a política do marketplace ao BookingSelector', async () => {
    flags.checkout = false;

    await renderTourPage();

    expect(selectorProps.last).not.toBeNull();
    expect(selectorProps.last?.cancellationPolicy).toBeUndefined();
  });
});
