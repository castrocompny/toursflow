// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Departure } from '@/types';

const routerRefresh = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: routerRefresh, push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));

/**
 * Complementar a `BookingSelector.test.tsx` (que exercita o valor REAL de
 * `PAYMENTS_UI_ENABLED`, `false`, e prova que "Pagar com Pix" não
 * aparece). Este arquivo mocka a flag como `true` para testar o glue real
 * do fluxo de pagamento — mesmo padrão de arquivo separado já usado em
 * `route.test.ts`/`route.disabled.test.ts` (achado MEDIUM da revisão
 * final: `vi.mock()` se aplica ao arquivo inteiro, então misturar os dois
 * valores da flag num único arquivo quebraria o teste que depende do
 * valor real `false`).
 *
 * `BookingSelector` usa `ToursFlowPaymentClient` real (singleton de
 * módulo, não injetável) — a única forma de testar sem tocar
 * NauticFlow/Asaas é mockar `fetch` global, mesmo padrão já usado para
 * `/api/bookings` em `BookingSelector.test.tsx`.
 *
 * `BOOKING_CHECKOUT_ENABLED` também precisa ser mockada `true` aqui: sem
 * ela, a revisão nem mostra "Confirmar reserva" — não haveria como chegar
 * ao step de pagamento para testar o glue de `PAYMENTS_UI_ENABLED`.
 */
vi.mock('@/lib/feature-flags', () => ({ BOOKING_CHECKOUT_ENABLED: true, PAYMENTS_UI_ENABLED: true }));

const { BookingSelector } = await import('./BookingSelector');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const available: Departure = {
  id: 'dep-1',
  tourId: 'tour-1',
  departsAt: '2026-10-11T17:00:00+00:00',
  price: 150,
  priceType: 'per_person',
  availableSpots: 10,
  soldOut: false,
};

const BOOKING_ID = '9c858901-8a57-4791-81fe-4c455b099bc9';

const successBookingData = {
  bookingId: BOOKING_ID,
  status: 'pendente',
  holdExpiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
  tour: { slug: 't', name: 'T' },
  departure: { id: available.id, departsAt: available.departsAt },
  quantity: 1,
  priceType: 'per_person',
  priceCents: 15000,
  totalCents: 15000,
  currency: 'BRL',
};

function paymentView(status: 'pending' | 'paid') {
  return {
    bookingId: BOOKING_ID,
    bookingStatus: 'pending',
    holdExpiresAt: successBookingData.holdExpiresAt,
    quantity: 1,
    priceCents: 15000,
    totalCents: 15000,
    payment: { status, method: 'pix' as const },
    ...(status === 'pending'
      ? { pix: { payload: 'codigo-pix-teste', expirationDate: successBookingData.holdExpiresAt } }
      : {}),
  };
}

/**
 * Roteia por URL/método — mesmo `fetch` global usado por `submitBooking()`
 * e `ToursFlowPaymentClient`, nunca o NauticFlow/Asaas real. Qualquer
 * chamada fora das três esperadas lança, para nunca passar batido uma
 * chamada indevida.
 */
function makeRoutedFetch({ uncertainPayment = false } = {}) {
  const fn = vi.fn(async (url: string, init?: any) => {
    const method = init?.method ?? 'GET';

    if (url === '/api/bookings' && method === 'POST') {
      return { ok: true, status: 201, json: async () => ({ data: successBookingData }), headers: { get: () => null } };
    }
    if (url === `/api/bookings/${BOOKING_ID}/payment` && method === 'POST') {
      if (uncertainPayment) {
        return new Response(JSON.stringify({ error: { code: 'PAYMENT_PROVIDER_ERROR', message: 'Resposta incerta' } }), { status: 502 });
      }
      return Response.json({ data: {
        paymentId: 'payment-1', status: 'pending', paymentMethod: 'pix', amountCents: 15000, currency: 'BRL',
        pix: { ...paymentView('pending').pix, encodedImage: 'imagem-teste' },
      } }, { status: 201 });
    }
    if (url === `/api/bookings/${BOOKING_ID}/payment` && method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ data: paymentView('paid') }) };
    }
    throw new Error(`fetch não esperado nesta suíte: ${method} ${url}`);
  });
  return fn;
}

function paymentPostCalls(fetchSpy: ReturnType<typeof makeRoutedFetch>) {
  return fetchSpy.mock.calls.filter(([url, init]) => url === `/api/bookings/${BOOKING_ID}/payment` && init?.method === 'POST');
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function fillAndReview() {
  const departureButton = screen.getAllByRole('button').find((el) => el.getAttribute('aria-pressed') !== null)!;
  fireEvent.click(departureButton);
  fireEvent.click(screen.getByRole('button', { name: /continuar reserva/i }));
  fireEvent.change(screen.getByLabelText(/nome completo/i), { target: { value: 'Turista Teste' } });
  fireEvent.change(screen.getByLabelText(/e-mail/i), { target: { value: 'turista@example.com' } });
  fireEvent.change(screen.getByLabelText(/telefone/i), { target: { value: '11912345678' } });
  fireEvent.click(screen.getByRole('button', { name: /revisar reserva/i }));
}

describe('BookingSelector — integração do fluxo de pagamento (PAYMENTS_UI_ENABLED mockada true)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    sessionStorage.clear();
    routerRefresh.mockClear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('cadeia completa: seleção -> confirmação (bookingResult) -> Pagar com Pix -> pending -> paid (polling) -> voucher (paymentResult)', async () => {
    const fetchSpy = makeRoutedFetch();
    vi.stubGlobal('fetch', fetchSpy);

    const { rerender } = render(<BookingSelector departures={[available]} />);
    fillAndReview();
    fireEvent.click(screen.getByRole('button', { name: /confirmar reserva/i }));
    await flush();

    // bookingResult existe antes de payment-pix: STEP 4 mostra o bookingId real do backend.
    expect(screen.getByText(BOOKING_ID)).toBeTruthy();
    const payButton = screen.getByRole('button', { name: /pagar com pix/i });

    fireEvent.click(payButton);
    await flush();

    // Entrou em payment-pix -> PixPayment criou o Pix (POST .../payment), com Idempotency-Key real.
    expect(paymentPostCalls(fetchSpy)).toHaveLength(1);
    const idempotencyKeySent = paymentPostCalls(fetchSpy)[0][1].headers['Idempotency-Key'];
    expect(idempotencyKeySent).toMatch(UUID_RE);

    // voucher (paymentResult) não existe ainda — pagamento continua pending.
    expect(screen.queryByText(/pagamento recebido/i)).toBeNull();
    expect(screen.getByText(/pague com pix/i)).toBeTruthy();

    // Re-render do pai com props idênticas não pode gerar um novo POST nem uma nova key
    // (paymentIdempotencyKey vive em useState — resolvePaymentIdempotencyKey só roda no clique).
    rerender(<BookingSelector departures={[available]} />);
    await flush();
    expect(paymentPostCalls(fetchSpy)).toHaveLength(1);
    expect(paymentPostCalls(fetchSpy)[0][1].headers['Idempotency-Key']).toBe(idempotencyKeySent);

    // Poll (5s) devolve status paid -> onPaid -> step voucher.
    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
      await Promise.resolve();
    });

    // paymentResult existe: BookingVoucher renderizado com o bookingId da view de pagamento.
    expect(screen.getByText(/pagamento recebido/i)).toBeTruthy();
    expect(screen.getByText(BOOKING_ID)).toBeTruthy();
    expect(screen.queryByText(/pague com pix/i)).toBeNull();

    // Nunca recriado no polling: um único POST de criação durante todo o fluxo.
    expect(paymentPostCalls(fetchSpy)).toHaveLength(1);
  });

  it('após recarregar com Pix de resultado incerto, consulta a reserva original sem enviar outro POST', async () => {
    const fetchSpy = makeRoutedFetch({ uncertainPayment: true });
    let storedAtPost: unknown;
    let statusReads = 0;
    const originalFetch = fetchSpy.getMockImplementation()!;
    fetchSpy.mockImplementation(async (url, init) => {
      if (url === `/api/bookings/${BOOKING_ID}/payment` && init?.method === 'POST') {
        storedAtPost = Object.values(sessionStorage).map((value) => JSON.parse(value));
      }
      if (url === `/api/bookings/${BOOKING_ID}/payment` && (init?.method ?? 'GET') === 'GET' && statusReads++ === 0) {
        return new Response(JSON.stringify({ data: { ...paymentView('pending'), payment: null, pix: undefined } }));
      }
      return originalFetch(url, init);
    });
    vi.stubGlobal('fetch', fetchSpy);

    const { unmount } = render(<BookingSelector departures={[available]} />);
    fillAndReview();
    fireEvent.click(screen.getByRole('button', { name: /confirmar reserva/i }));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: /pagar com pix/i }));
    await flush();
    expect(paymentPostCalls(fetchSpy)).toHaveLength(1);
    expect(paymentPostCalls(fetchSpy)[0][1].headers['Idempotency-Key']).toMatch(UUID_RE);

    unmount();
    const beforeReload = fetchSpy.mock.calls.length;
    render(<BookingSelector departures={[available]} />);
    await flush();

    const afterReload = fetchSpy.mock.calls.slice(beforeReload).map(([url, init]) => [init?.method ?? 'GET', url]);
    expect(afterReload).toEqual([['GET', `/api/bookings/${BOOKING_ID}/payment`]]);
    expect(storedAtPost).toEqual([{
      bookingId: BOOKING_ID,
      idempotencyKey: paymentPostCalls(fetchSpy)[0][1].headers['Idempotency-Key'],
    }]);
    expect(screen.getByText(/pix recebido/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /continuar reserva/i })).toBeNull();
  });

  it('não envia Pix quando não consegue salvar a tentativa antes do POST', async () => {
    const fetchSpy = makeRoutedFetch();
    vi.stubGlobal('fetch', fetchSpy);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage bloqueado'); });

    render(<BookingSelector departures={[available]} />);
    fillAndReview();
    fireEvent.click(screen.getByRole('button', { name: /confirmar reserva/i }));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: /pagar com pix/i }));
    await flush();

    expect(paymentPostCalls(fetchSpy)).toHaveLength(0);
    expect(screen.getByRole('alert').textContent).toMatch(/não foi possível guardar/i);
  });

  it('se a consulta de recuperação falhar, permite verificar novamente sem nenhum POST', async () => {
    sessionStorage.setItem(`toursflow:pix-attempt:v1:${window.location.pathname}`, JSON.stringify({
      bookingId: BOOKING_ID, idempotencyKey: crypto.randomUUID(),
    }));
    const fetchSpy = makeRoutedFetch();
    fetchSpy.mockRejectedValueOnce(new Error('conexão indisponível'));
    vi.stubGlobal('fetch', fetchSpy);

    render(<BookingSelector departures={[]} />);
    await flush();
    expect(screen.getByRole('status').textContent).toMatch(/não foi possível consultar/i);
    fireEvent.click(screen.getByRole('button', { name: /verificar pagamento/i }));
    await flush();
    expect(screen.getByRole('status').textContent).toBe('Pix recebido');
    expect(fetchSpy.mock.calls.map(([url, init]) => [init?.method, url])).toEqual([
      ['GET', `/api/bookings/${BOOKING_ID}/payment`],
      ['GET', `/api/bookings/${BOOKING_ID}/payment`],
    ]);
  });
});
