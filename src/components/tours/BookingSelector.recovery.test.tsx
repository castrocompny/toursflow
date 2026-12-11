// @vitest-environment jsdom
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Departure } from '@/types';
import { BOOKING_RECOVERY_STORAGE_KEY } from '@/lib/booking-recovery';

const pathname = { current: '/passeios/buzios/passeio-teste' };
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => pathname.current,
}));

/**
 * Achado HIGH do Codex (02/10/2026): reload no meio do checkout perdia a
 * reserva/pagamento (só em estado React). Recuperação via `sessionStorage`
 * (só referências opacas) + GET autoritativo — nunca POST automático.
 * Flags mockadas ON, mesmo padrão de `BookingSelector.payment.test.tsx`.
 */
vi.mock('@/lib/feature-flags', () => ({ BOOKING_CHECKOUT_ENABLED: true, PAYMENTS_UI_ENABLED: true }));

const { BookingSelector } = await import('./BookingSelector');
const { BookingRecoveryFallback } = await import('./BookingRecoveryFallback');

const BOOKING_ID = '9c858901-8a57-4791-81fe-4c455b099bc9';
const TOUR_SLUG = 'passeio-teste';
const SAVED_KEY = 'b1f4a6c2-2222-4444-8888-0123456789ab';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// CPF de teste público com checksum válido — não pertence a ninguém real.
const TEST_CPF = '111.444.777-35';

const available: Departure = {
  id: 'dep-1',
  tourId: 'tour-1',
  departsAt: '2026-10-11T17:00:00+00:00',
  price: 150,
  priceType: 'per_person',
  availableSpots: 10,
  soldOut: false,
};

const holdExpiresAt = () => new Date(Date.now() + 15 * 60 * 1000).toISOString();

function view(
  payment: null | 'pending' | 'paid' | 'failed',
  withPix = payment === 'pending',
  hold: string = holdExpiresAt(),
) {
  return {
    bookingId: BOOKING_ID,
    bookingStatus: payment === 'paid' ? 'confirmada' : 'pendente',
    holdExpiresAt: hold,
    quantity: 1,
    priceCents: 15000,
    totalCents: 15000,
    payment: payment ? { status: payment, method: 'pix' as const } : null,
    ...(withPix ? { pix: { payload: 'codigo-pix-recuperado', expirationDate: holdExpiresAt() } } : {}),
  };
}

const ok = (data: unknown, status = 200) => ({ ok: true, status, json: async () => ({ data }), headers: { get: () => null } });
const fail = (status: number, code: string) => ({ ok: false, status, json: async () => ({ error: { code } }) });

/** `get`: fila de respostas do GET de status; POSTs de reserva/pagamento respondem sucesso, mas os testes provam quando NÃO são chamados. */
function makeFetch(gets: Array<() => unknown> = [], bookingId = BOOKING_ID) {
  const queue = [...gets];
  return vi.fn(async (url: string, init?: any) => {
    const method = init?.method ?? 'GET';
    if (url === '/api/bookings' && method === 'POST') {
      return ok(
        {
          bookingId,
          status: 'pendente',
          holdExpiresAt: holdExpiresAt(),
          tour: { slug: 't', name: 'T' },
          departure: { id: available.id, departsAt: available.departsAt },
          quantity: 1,
          priceType: 'per_person',
          priceCents: 15000,
          totalCents: 15000,
          currency: 'BRL',
        },
        201,
      );
    }
    if (url === `/api/bookings/${bookingId}/payment` && method === 'POST') return ok({ ...view('pending'), bookingId }, 201);
    if (url === `/api/bookings/${bookingId}/payment` && method === 'GET') {
      const next = queue.shift();
      if (!next) return ok({ ...view('pending'), bookingId });
      return next();
    }
    throw new Error(`fetch não esperado: ${method} ${url}`);
  });
}

function calls(fetchSpy: ReturnType<typeof makeFetch>, url: string, method: string) {
  return fetchSpy.mock.calls.filter(([u, init]) => u === url && (init?.method ?? 'GET') === method);
}
const bookingPosts = (f: ReturnType<typeof makeFetch>) => calls(f, '/api/bookings', 'POST');
const paymentPosts = (f: ReturnType<typeof makeFetch>) => calls(f, `/api/bookings/${BOOKING_ID}/payment`, 'POST');
const statusGets = (f: ReturnType<typeof makeFetch>) => calls(f, `/api/bookings/${BOOKING_ID}/payment`, 'GET');

/** Registro v3: uma entrada por bookingId; acrescenta sem apagar as existentes. */
function saveRecovery(state: Record<string, unknown>) {
  const raw = window.sessionStorage.getItem(BOOKING_RECOVERY_STORAGE_KEY);
  const registry = raw ? JSON.parse(raw) : { version: 3, bookings: {} };
  const entry: Record<string, unknown> = { tourSlug: TOUR_SLUG, departsAt: available.departsAt, paymentIdempotencyKey: null, ...state };
  registry.bookings[entry.bookingId as string] = entry;
  window.sessionStorage.setItem(BOOKING_RECOVERY_STORAGE_KEY, JSON.stringify(registry));
}
function savedRecovery(bookingId = BOOKING_ID) {
  const raw = window.sessionStorage.getItem(BOOKING_RECOVERY_STORAGE_KEY);
  return raw ? (JSON.parse(raw).bookings?.[bookingId] ?? null) : null;
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function bookAndOpenPix() {
  // Pode haver mais de uma lista na tela (ex.: reservas pagas) — a de saídas é a que tem botões aria-pressed.
  const departureButton = screen
    .getAllByRole('list')
    .flatMap((list) => within(list).queryAllByRole('button'))
    .find((el) => el.getAttribute('aria-pressed') !== null)!;
  fireEvent.click(departureButton);
  fireEvent.click(screen.getByRole('button', { name: /continuar reserva/i }));
  fireEvent.change(screen.getByLabelText(/nome completo/i), { target: { value: 'Turista Teste' } });
  fireEvent.change(screen.getByLabelText(/e-mail/i), { target: { value: 'turista@example.com' } });
  fireEvent.change(screen.getByLabelText(/telefone/i), { target: { value: '11912345678' } });
  fireEvent.change(screen.getByLabelText(/^cpf/i), { target: { value: TEST_CPF } });
  fireEvent.click(screen.getByRole('button', { name: /revisar reserva/i }));
  fireEvent.click(screen.getByRole('button', { name: /confirmar reserva/i }));
  await flush();
}

describe('BookingSelector — recuperação depois de reload (sem POST automático)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    window.sessionStorage.clear();
  });

  it('keeps GET verification and sends no payment POST for an unknown booking status', async () => {
    saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: SAVED_KEY });
    const fetchSpy = makeFetch([() => ok({ ...view(null), bookingStatus: 'em_analise' }), () => ok(view('paid', false))]);
    vi.stubGlobal('fetch', fetchSpy);

    render(<BookingSelector departures={[]} tourSlug={TOUR_SLUG} />);
    await flush();
    const replay = screen.queryByRole('button', { name: 'Recuperar Pix' });
    if (replay) fireEvent.click(replay);
    await flush();
    expect(paymentPosts(fetchSpy)).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Verificar pagamento' }));
    await flush();
    expect(screen.getByRole('heading', { name: 'Pagamento recebido' })).toBeTruthy();
    expect(statusGets(fetchSpy)).toHaveLength(2);
  });

  it.each(['initial', 'manual'] as const)('exits marker-only paid recovery after the %s GET', async (source) => {
    const marker = `toursflow:pix-attempt:v1:${window.location.pathname}`;
    const original = JSON.stringify({ bookingId: BOOKING_ID, idempotencyKey: SAVED_KEY });
    const otherRoute = 'toursflow:pix-attempt:v1:/outro-passeio';
    window.sessionStorage.setItem(marker, original);
    window.sessionStorage.setItem(otherRoute, original);
    const paid = () => ok(view('paid', false));
    const fetchSpy = makeFetch(source === 'initial' ? [paid] : [() => ok(view(null)), paid]);
    const dismiss = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    render(<BookingSelector departures={[]} tourSlug={TOUR_SLUG} onRecoveryDismissed={dismiss} />);
    await flush();
    if (source === 'manual') {
      fireEvent.click(screen.getByRole('button', { name: 'Verificar pagamento' }));
      await flush();
    }

    expect(screen.getByText('Pix recebido')).toBeTruthy();
    expect(window.sessionStorage.getItem(marker)).toBe(original);
    fireEvent.click(screen.getByRole('button', { name: 'Fazer outra reserva' }));
    expect(window.sessionStorage.getItem(marker)).toBeNull();
    expect(window.sessionStorage.getItem(otherRoute)).toBe(original);
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(paymentPosts(fetchSpy)).toHaveLength(0);
    expect(bookingPosts(fetchSpy)).toHaveLength(0);
  });

  it.each(['registry', 'marker-only'] as const)(
    'retains %s recovery after non-404 BOOKING_NOT_FOUND on initial and manual GETs',
    async (source) => {
      if (source === 'registry') saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: SAVED_KEY });
      const marker = `toursflow:pix-attempt:v1:${window.location.pathname}`;
      const original = JSON.stringify({ bookingId: BOOKING_ID, idempotencyKey: SAVED_KEY });
      window.sessionStorage.setItem(marker, original);
      const fetchSpy = makeFetch([
        () => fail(500, 'BOOKING_NOT_FOUND'),
        () => ok(view(null)),
        () => fail(400, 'BOOKING_NOT_FOUND'),
        () => ok(view('paid', false)),
      ]);
      const dismiss = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);

      render(<BookingSelector departures={[]} tourSlug={TOUR_SLUG} onRecoveryDismissed={dismiss} />);
      await flush();
      expect(window.sessionStorage.getItem(marker)).toBe(original);
      fireEvent.click(screen.getByRole('button', { name: /verificar (pagamento|novamente)/i }));
      await flush();
      fireEvent.click(screen.getByRole('button', { name: 'Verificar pagamento' }));
      await flush();
      expect(window.sessionStorage.getItem(marker)).toBe(original);
      expect(dismiss).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Verificar pagamento' }));
      await flush();
      expect(statusGets(fetchSpy)).toHaveLength(4);
      expect(paymentPosts(fetchSpy)).toHaveLength(0);
    },
  );

  it.each(['manual', 'closed'] as const)('cleans fresh recovery only after a definitive %s GET', async (source) => {
    const fetchSpy = makeFetch([() => fail(400, 'BOOKING_NOT_FOUND'), () => fail(404, 'BOOKING_NOT_FOUND')]);
    const fallback = fetchSpy.getMockImplementation()!;
    fetchSpy.mockImplementation((url, init) => url.endsWith('/payment') && init?.method === 'POST'
      ? Promise.resolve(source === 'closed' ? fail(422, 'HOLD_EXPIRED') : fail(404, 'BOOKING_NOT_FOUND'))
      : fallback(url, init));
    const marker = `toursflow:pix-attempt:v1:${window.location.pathname}`;
    const dismiss = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    render(<BookingSelector departures={[available]} onRecoveryDismissed={dismiss} />);
    await bookAndOpenPix();
    fireEvent.click(screen.getByRole('button', { name: /pagar com pix/i }));
    await flush();
    if (source === 'manual') {
      fireEvent.click(screen.getByRole('button', { name: 'Verificar pagamento' }));
      await flush();
    }

    expect(window.sessionStorage.getItem(marker)).not.toBeNull();
    expect(dismiss).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Verificar pagamento' }));
    await flush();
    expect(window.sessionStorage.getItem(marker)).toBeNull();
    expect(statusGets(fetchSpy)).toHaveLength(2);
    expect(paymentPosts(fetchSpy)).toHaveLength(1);
  });

  it('keeps replay conflict available for GET verification with the same saved key', async () => {
    saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: SAVED_KEY });
    const fetchSpy = makeFetch([() => ok(view(null)), () => ok(view('paid', false))]);
    const fallback = fetchSpy.getMockImplementation()!;
    fetchSpy.mockImplementation((url, init) => url.endsWith('/payment') && init?.method === 'POST'
      ? Promise.resolve(fail(409, 'PAYMENT_IDEMPOTENCY_CONFLICT'))
      : fallback(url, init));
    vi.stubGlobal('fetch', fetchSpy);

    render(<BookingSelector departures={[]} tourSlug={TOUR_SLUG} />);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Recuperar Pix' }));
    await flush();
    expect(screen.queryByRole('button', { name: /gerar pix|recuperar pix/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Verificar pagamento' }));
    await flush();

    expect(screen.getByRole('heading', { name: 'Pagamento recebido' })).toBeTruthy();
    expect(savedRecovery().paymentIdempotencyKey).toBe(SAVED_KEY);
    expect(statusGets(fetchSpy)).toHaveLength(2);
    expect(paymentPosts(fetchSpy)).toHaveLength(1);
    expect(paymentPosts(fetchSpy)[0][1].headers['Idempotency-Key']).toBe(SAVED_KEY);
    expect(bookingPosts(fetchSpy)).toHaveLength(0);
  });

  it('keeps the payment screen and GET verification when a registry key rotation cannot be saved', async () => {
    saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: SAVED_KEY });
    const fetchSpy = makeFetch([() => ok(view('failed')), () => ok(view('paid', false))]);
    vi.stubGlobal('fetch', fetchSpy);

    render(<BookingSelector departures={[]} tourSlug={TOUR_SLUG} />);
    await flush();
    const storage = window.sessionStorage;
    const write = vi.fn(() => { throw new DOMException('Storage quota exceeded', 'QuotaExceededError'); });
    vi.stubGlobal('sessionStorage', { getItem: storage.getItem.bind(storage), setItem: write });
    fireEvent.click(screen.getByRole('button', { name: 'Gerar novo Pix' }));
    await flush();
    vi.stubGlobal('sessionStorage', storage);

    expect(write).toHaveBeenCalledWith(BOOKING_RECOVERY_STORAGE_KEY, expect.any(String));

    expect(savedRecovery().paymentIdempotencyKey).toBe(SAVED_KEY);
    expect(screen.getByText(/não foi possível guardar a.*tentativa/i)).toBeTruthy();
    expect(screen.getByText('Não foi possível confirmar este pagamento.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Verificar pagamento' }));
    await flush();

    expect(screen.getByRole('heading', { name: 'Pagamento recebido' })).toBeTruthy();
    expect(savedRecovery().paymentIdempotencyKey).toBe(SAVED_KEY);
    expect(statusGets(fetchSpy)).toHaveLength(2);
    expect(paymentPosts(fetchSpy)).toHaveLength(0);
    expect(bookingPosts(fetchSpy)).toHaveLength(0);
  });

  it.each([true, false])('uses an expired marker only for the registry booking it belongs to (%s)', async (sameBooking) => {
    saveRecovery({ bookingId: BOOKING_ID });
    const bookingId = sameBooking ? BOOKING_ID : 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    window.sessionStorage.setItem(`toursflow:pix-attempt:v1:${window.location.pathname}`,
      JSON.stringify({ bookingId, idempotencyKey: SAVED_KEY }));
    const expired = new Date(Date.now() - 60_000).toISOString();
    const fetchSpy = makeFetch([() => ok(view(null, false, expired)), () => ok(view('paid', false))]);
    vi.stubGlobal('fetch', fetchSpy);

    render(<BookingSelector departures={[]} tourSlug={TOUR_SLUG} />);
    await flush();

    if (sameBooking) {
      expect(screen.queryByRole('button', { name: 'Fazer outra reserva' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Verificar pagamento' }));
      await flush();
      expect(screen.getByRole('heading', { name: 'Pagamento recebido' })).toBeTruthy();
      expect(statusGets(fetchSpy)).toHaveLength(2);
    } else {
      expect(screen.getByRole('button', { name: 'Fazer outra reserva' })).toBeTruthy();
      expect(statusGets(fetchSpy)).toHaveLength(1);
    }
    expect(paymentPosts(fetchSpy)).toHaveLength(0);
    expect(bookingPosts(fetchSpy)).toHaveLength(0);
  });

  it('replays the registry key ahead of a different route-marker key for the same booking', async () => {
    saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: SAVED_KEY });
    window.sessionStorage.setItem(`toursflow:pix-attempt:v1:${window.location.pathname}`,
      JSON.stringify({ bookingId: BOOKING_ID, idempotencyKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }));
    const fetchSpy = makeFetch([() => ok(view(null))]);
    vi.stubGlobal('fetch', fetchSpy);

    render(<BookingSelector departures={[]} tourSlug={TOUR_SLUG} />);
    await flush();
    expect(paymentPosts(fetchSpy)).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Recuperar Pix' }));
    await flush();
    const posts = paymentPosts(fetchSpy);
    expect(posts).toHaveLength(1);
    expect(posts[0][1].headers['Idempotency-Key']).toBe(SAVED_KEY);
    expect(bookingPosts(fetchSpy)).toHaveLength(0);
  });

  it.each(['registry', 'marker-only', 'registry with unrelated marker'])(
    'dismisses %s recovery on BOOKING_NOT_FOUND and clears only its matching route marker',
    async (source) => {
      if (source !== 'marker-only') saveRecovery({ bookingId: BOOKING_ID });
      const marker = `toursflow:pix-attempt:v1:${window.location.pathname}`;
      const unrelated = source === 'registry with unrelated marker';
      const bookingId = unrelated ? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' : BOOKING_ID;
      const original = JSON.stringify({ bookingId, idempotencyKey: SAVED_KEY });
      const otherRoute = 'toursflow:pix-attempt:v1:/outro-passeio';
      window.sessionStorage.setItem(marker, original);
      window.sessionStorage.setItem(otherRoute, original);
      const fetchSpy = makeFetch([() => fail(404, 'BOOKING_NOT_FOUND')]);
      const dismiss = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);

      render(<BookingSelector departures={[]} tourSlug={TOUR_SLUG} onRecoveryDismissed={dismiss} />);
      await flush();

      expect(window.sessionStorage.getItem(marker)).toBe(unrelated ? original : null);
      expect(window.sessionStorage.getItem(otherRoute)).toBe(original);
      expect(savedRecovery()).toBeNull();
      expect(dismiss).toHaveBeenCalledTimes(1);
      if (!unrelated) expect(screen.getByText(/nenhuma saída programada/i)).toBeTruthy();
      expect(paymentPosts(fetchSpy)).toHaveLength(0);
    },
  );

  it.each(['registry', 'marker-only'])('dismisses %s when a subsequent status check returns BOOKING_NOT_FOUND', async (source) => {
    if (source === 'registry') saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: SAVED_KEY });
    const marker = `toursflow:pix-attempt:v1:${window.location.pathname}`;
    window.sessionStorage.setItem(marker, JSON.stringify({ bookingId: BOOKING_ID, idempotencyKey: SAVED_KEY }));
    const fetchSpy = makeFetch([() => ok(view(null)), () => fail(404, 'BOOKING_NOT_FOUND')]);
    const dismiss = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    render(<BookingSelector departures={[]} tourSlug={TOUR_SLUG} onRecoveryDismissed={dismiss} />);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Verificar pagamento' }));
    await flush();

    expect(window.sessionStorage.getItem(marker)).toBeNull();
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(paymentPosts(fetchSpy)).toHaveLength(0);
  });

  it.each(['failed', 'refunded', 'partially_refunded'] as const)(
    'exits marker-only %s recovery to the catalog fallback on request',
    async (status) => {
      const originalPath = window.location.pathname;
      window.history.replaceState(null, '', pathname.current);
      try {
        const marker = `toursflow:pix-attempt:v1:${pathname.current}`;
        const original = JSON.stringify({ bookingId: BOOKING_ID, idempotencyKey: SAVED_KEY });
        window.sessionStorage.setItem(marker, original);
        const expired = new Date(Date.now() - 60_000).toISOString();
        const fetchSpy = makeFetch([() => ok({
          ...view(null, false, expired), payment: { status, method: 'pix' },
        })]);
        vi.stubGlobal('fetch', fetchSpy);

        render(<BookingRecoveryFallback>404 público</BookingRecoveryFallback>);
        await flush();

        expect(window.sessionStorage.getItem(marker)).toBe(original);
        fireEvent.click(screen.getByRole('button', { name: 'Fazer outra reserva' }));
        expect(screen.getByText('404 público')).toBeTruthy();
        expect(window.sessionStorage.getItem(marker)).toBeNull();
        expect(paymentPosts(fetchSpy)).toHaveLength(0);
      } finally {
        window.history.replaceState(null, '', originalPath);
      }
    },
  );

  it.each(['pending', 'ambiguous', 'network'] as const)(
    'preserves marker-only %s recovery without offering another booking',
    async (outcome) => {
      const marker = `toursflow:pix-attempt:v1:${window.location.pathname}`;
      const original = JSON.stringify({ bookingId: BOOKING_ID, idempotencyKey: SAVED_KEY });
      window.sessionStorage.setItem(marker, original);
      const fetchSpy = makeFetch([() => {
        if (outcome === 'network') throw new Error('offline');
        return ok(view(outcome === 'pending' ? 'pending' : null));
      }]);
      const dismiss = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);

      render(<BookingSelector departures={[]} tourSlug={TOUR_SLUG} onRecoveryDismissed={dismiss} />);
      await flush();

      expect(screen.queryByRole('button', { name: 'Fazer outra reserva' })).toBeNull();
      expect(screen.queryByText(/nenhuma saída programada/i)).toBeNull();
      expect(window.sessionStorage.getItem(marker)).toBe(original);
      expect(dismiss).not.toHaveBeenCalled();
      expect(paymentPosts(fetchSpy)).toHaveLength(0);
    },
  );

  it('mounts marker-only recovery through the catalog fallback and replays only on an explicit click', async () => {
    const originalPath = window.location.pathname;
    window.history.replaceState(null, '', pathname.current);
    try {
      window.sessionStorage.setItem(`toursflow:pix-attempt:v1:${pathname.current}`,
        JSON.stringify({ bookingId: BOOKING_ID, idempotencyKey: SAVED_KEY }));
      const fetchSpy = makeFetch([() => ok(view(null))]);
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingRecoveryFallback>404 público</BookingRecoveryFallback>);
      await flush();

      expect(statusGets(fetchSpy)).toHaveLength(1);
      expect(screen.queryByText('404 público')).toBeNull();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole('button', { name: 'Recuperar Pix' }));
      await flush();
      expect(paymentPosts(fetchSpy).map(([, init]) => init.headers['Idempotency-Key'])).toEqual([SAVED_KEY]);
      expect(bookingPosts(fetchSpy)).toHaveLength(0);
    } finally {
      window.history.replaceState(null, '', originalPath);
    }
  });

  it.each(['', 'invalid', '2000-01-01T00:00:00Z'])('keeps legacy failed recovery GET-only with an unusable hold (%s)', async (hold) => {
    const marker = `toursflow:pix-attempt:v1:${window.location.pathname}`;
    const original = JSON.stringify({ bookingId: BOOKING_ID, idempotencyKey: SAVED_KEY });
    window.sessionStorage.setItem(marker, original);
    const fetchSpy = makeFetch([() => ok(view('failed', false, hold)), () => ok(view('paid', false))]);
    vi.stubGlobal('fetch', fetchSpy);
    render(<BookingSelector departures={[]} tourSlug={TOUR_SLUG} />);
    await flush();

    expect(screen.queryByRole('button', { name: 'Gerar novo Pix' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Verificar pagamento' }));
    await flush();
    expect(screen.getByText('Pix recebido')).toBeTruthy();
    expect(window.sessionStorage.getItem(marker)).toBe(original);
    expect(statusGets(fetchSpy)).toHaveLength(2);
    expect(paymentPosts(fetchSpy)).toHaveLength(0);
  });

  it('grava só referências opacas assim que a reserva é criada, e a key ANTES do POST do Pix — nunca PII', async () => {
    const fetchSpy = makeFetch();
    vi.stubGlobal('fetch', fetchSpy);
    render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
    await bookAndOpenPix();

    expect(savedRecovery()).toEqual({
      bookingId: BOOKING_ID,
      tourSlug: TOUR_SLUG,
      departsAt: available.departsAt,
      paymentIdempotencyKey: null,
    });

    fireEvent.click(screen.getByRole('button', { name: /pagar com pix/i }));
    await flush();

    const sentKey = paymentPosts(fetchSpy)[0][1].headers['Idempotency-Key'];
    expect(savedRecovery().paymentIdempotencyKey).toBe(sentKey);
    const raw = window.sessionStorage.getItem(BOOKING_RECOVERY_STORAGE_KEY)!;
    expect(raw).not.toMatch(/Turista|turista@example|11912345678|11144477735|111\.444|codigo-pix|15000/);
    expect(window.sessionStorage.length).toBe(1);
  });

  it('reload com Pix pendente: GET restaura o QR existente, sem POST de reserva nem de Pix, e paid tardio leva ao voucher com a MESMA key', async () => {
    const first = makeFetch();
    vi.stubGlobal('fetch', first);
    const { unmount } = render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
    await bookAndOpenPix();
    fireEvent.click(screen.getByRole('button', { name: /pagar com pix/i }));
    await flush();
    const keyBeforeReload = savedRecovery().paymentIdempotencyKey;
    unmount(); // "reload"

    const afterReload = makeFetch([() => ok(view('pending')), () => ok(view('paid', false))]);
    vi.stubGlobal('fetch', afterReload);
    render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
    await flush();

    expect(screen.getByTestId('pix-copy-paste').textContent).toBe('codigo-pix-recuperado');
    expect(bookingPosts(afterReload)).toHaveLength(0);
    expect(paymentPosts(afterReload)).toHaveLength(0);
    expect(statusGets(afterReload)).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(screen.getByText(/pagamento recebido/i)).toBeTruthy();
    expect(paymentPosts(afterReload)).toHaveLength(0);
    expect(savedRecovery().paymentIdempotencyKey).toBe(keyBeforeReload);
  });

  it('reload depois de pago: GET devolve paid e o voucher reaparece; referência continua salva', async () => {
    saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: null });
    const fetchSpy = makeFetch([() => ok(view('paid', false))]);
    vi.stubGlobal('fetch', fetchSpy);
    render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
    await flush();

    expect(screen.getByText(/pagamento recebido/i)).toBeTruthy();
    expect(screen.getByText(BOOKING_ID)).toBeTruthy();
    expect(bookingPosts(fetchSpy)).toHaveLength(0);
    expect(paymentPosts(fetchSpy)).toHaveLength(0);
    expect(savedRecovery()).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /fazer outra reserva/i }));
    expect(savedRecovery()).toMatchObject({ bookingId: BOOKING_ID, completed: true }); // comprovante guardado
    expect(screen.getByRole('button', { name: /continuar reserva/i })).toBeTruthy();
  });

  it('reload antes de iniciar o Pix: volta à confirmação; só o clique em "Pagar com Pix" cria o pagamento', async () => {
    saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: null });
    const fetchSpy = makeFetch([() => ok(view(null))]);
    vi.stubGlobal('fetch', fetchSpy);
    render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
    await flush();

    expect(screen.getByText(BOOKING_ID)).toBeTruthy();
    expect(screen.getByRole('button', { name: /pagar com pix/i })).toBeTruthy();
    expect(paymentPosts(fetchSpy)).toHaveLength(0);
    expect(bookingPosts(fetchSpy)).toHaveLength(0);
  });

  it('reload com tentativa failed: mostra a falha; "Gerar novo Pix" (ação explícita) usa key NOVA no mesmo booking', async () => {
    saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: SAVED_KEY });
    const fetchSpy = makeFetch([() => ok(view('failed', false))]);
    vi.stubGlobal('fetch', fetchSpy);
    render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
    await flush();

    expect(screen.getByText(/não foi possível confirmar este pagamento/i)).toBeTruthy();
    expect(paymentPosts(fetchSpy)).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: /gerar novo pix/i }));
    await flush();

    const posts = paymentPosts(fetchSpy);
    expect(posts).toHaveLength(1);
    expect(posts[0][1].headers['Idempotency-Key']).toMatch(UUID_RE);
    expect(posts[0][1].headers['Idempotency-Key']).not.toBe(SAVED_KEY);
    expect(savedRecovery().paymentIdempotencyKey).toBe(posts[0][1].headers['Idempotency-Key']);
    expect(bookingPosts(fetchSpy)).toHaveLength(0);
  });

  it('bloqueia um novo Pix quando a chave da tentativa não pode ser salva', async () => {
    saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: SAVED_KEY });
    const fetchSpy = makeFetch([() => ok(view('failed', false))]);
    vi.stubGlobal('fetch', fetchSpy);
    render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
    await flush();

    expect(statusGets(fetchSpy)).toHaveLength(1);
    expect(paymentPosts(fetchSpy)).toHaveLength(0);

    const storage = window.sessionStorage;
    const writeSpy = vi.fn((key: string, value: string) => {
      if (key === BOOKING_RECOVERY_STORAGE_KEY) {
        throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
      }
      storage.setItem(key, value);
    });
    vi.stubGlobal('sessionStorage', { getItem: storage.getItem.bind(storage), setItem: writeSpy });

    fireEvent.click(screen.getByRole('button', { name: /gerar novo pix/i }));
    await flush();

    expect(writeSpy).toHaveBeenCalledWith(BOOKING_RECOVERY_STORAGE_KEY, expect.any(String));
    expect(paymentPosts(fetchSpy)).toHaveLength(0);
    expect(screen.getByRole('alert').textContent).toMatch(/não foi possível guardar a tentativa\. nenhum pix foi solicitado/i);
    expect(savedRecovery().paymentIdempotencyKey).toBe(SAVED_KEY);
  });

  it('recovers the route marker on the tourSlug path and posts a new key after storage readback', async () => {
    const markerKey = `toursflow:pix-attempt:v1:${window.location.pathname}`;
    const original = JSON.stringify({ bookingId: BOOKING_ID, idempotencyKey: SAVED_KEY });
    window.sessionStorage.setItem(markerKey, original);
    const storage = window.sessionStorage;
    const fetchSpy = makeFetch([() => ok(view(null))]);
    const get = fetchSpy.getMockImplementation()!;
    fetchSpy.mockImplementation(async (url, init) => {
      if (url !== `/api/bookings/${BOOKING_ID}/payment` || init?.method !== 'POST') return get(url, init);
      expect(JSON.parse(storage.getItem(markerKey)!).idempotencyKey).toBe(init.headers['Idempotency-Key']);
      return ok(view('failed', false));
    });
    vi.stubGlobal('fetch', fetchSpy);
    render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
    await flush();
    expect(statusGets(fetchSpy)).toHaveLength(1);
    expect(paymentPosts(fetchSpy)).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: /recuperar pix/i }));
    await flush();
    expect(paymentPosts(fetchSpy).map(([, init]) => init.headers['Idempotency-Key'])).toEqual([SAVED_KEY]);
    const retry = screen.getByRole('button', { name: /gerar novo pix/i });
    const write = vi.fn();
    vi.stubGlobal('sessionStorage', { getItem: storage.getItem.bind(storage), setItem: write });
    fireEvent.click(retry);
    await flush();
    expect(write).toHaveBeenCalledWith(markerKey, expect.any(String));
    expect(storage.getItem(markerKey)).toBe(original);
    expect(paymentPosts(fetchSpy)).toHaveLength(1);

    vi.stubGlobal('sessionStorage', storage);
    fireEvent.click(retry);
    await flush();
    const newKey = JSON.parse(storage.getItem(markerKey)!).idempotencyKey;
    expect(newKey).toMatch(UUID_RE);
    expect(newKey).not.toBe(SAVED_KEY);
    expect(paymentPosts(fetchSpy).map(([, init]) => init.headers['Idempotency-Key'])).toEqual([SAVED_KEY, newKey]);
    expect(bookingPosts(fetchSpy)).toHaveLength(0);
  });

  it.each([
    { outcome: 'restores the previous marker', otherMarker: null },
    {
      outcome: 'preserves another reservation’s marker',
      otherMarker: JSON.stringify({
        bookingId: '1c858901-8a57-4791-81fe-4c455b099bc9',
        idempotencyKey: 'a1f4a6c2-2222-4444-8888-0123456789ab',
      }),
    },
  ])('$outcome when a rotated key fails storage readback', async ({ otherMarker }) => {
    const markerKey = `toursflow:pix-attempt:v1:${window.location.pathname}`;
    const original = JSON.stringify({ bookingId: BOOKING_ID, idempotencyKey: SAVED_KEY });
    window.sessionStorage.setItem(markerKey, original);
    const storage = window.sessionStorage;
    const originalGet = storage.getItem.bind(storage);
    const originalSet = storage.setItem.bind(storage);
    let mismatchRead = false;
    const fetchSpy = makeFetch([() => ok(view(null))]);
    const get = fetchSpy.getMockImplementation()!;
    fetchSpy.mockImplementation(async (url, init) => {
      if (url === `/api/bookings/${BOOKING_ID}/payment` && init?.method === 'POST') return ok(view('failed', false));
      return get(url, init);
    });
    vi.stubGlobal('fetch', fetchSpy);
    render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: /recuperar pix/i }));
    await flush();
    expect(paymentPosts(fetchSpy)).toHaveLength(1);

    const write = vi.fn((key: string, value: string) => {
      originalSet(key, value);
      if (key === markerKey && value !== original) {
        if (otherMarker === null) mismatchRead = true;
        else originalSet(key, otherMarker);
      }
    });
    vi.stubGlobal('sessionStorage', {
      getItem: vi.fn((key: string) => {
        if (key === markerKey && mismatchRead) {
          mismatchRead = false;
          return null;
        }
        return originalGet(key);
      }),
      setItem: write,
    });
    fireEvent.click(screen.getByRole('button', { name: /gerar novo pix/i }));
    await flush();

    vi.stubGlobal('sessionStorage', storage);
    expect(write).toHaveBeenCalledWith(markerKey, expect.not.stringContaining(SAVED_KEY));
    expect(storage.getItem(markerKey)).toBe(otherMarker ?? original);
    expect(paymentPosts(fetchSpy)).toHaveLength(1);
    const previousGets = statusGets(fetchSpy).length;
    fireEvent.click(screen.getByRole('button', { name: /verificar pagamento/i }));
    await flush();
    expect(statusGets(fetchSpy)).toHaveLength(previousGets + 1);
    expect(paymentPosts(fetchSpy)).toHaveLength(1);
    expect(storage.getItem(markerKey)).toBe(otherMarker ?? original);
  });

  it.each(['primary', 'legacy'] as const)('blocks rotation on a stale failed button (%s)', async (path) => {
    const hold = holdExpiresAt();
    const markerKey = `toursflow:pix-attempt:v1:${window.location.pathname}`;
    if (path === 'primary') {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: SAVED_KEY });
    } else {
      window.sessionStorage.setItem(markerKey, JSON.stringify({ bookingId: BOOKING_ID, idempotencyKey: SAVED_KEY }));
    }
    const storage = window.sessionStorage;
    const key = path === 'primary' ? BOOKING_RECOVERY_STORAGE_KEY : markerKey;
    const fetchSpy = makeFetch([() => ok(view('failed', false, hold))]);
    vi.stubGlobal('fetch', fetchSpy);
    render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
    await flush();
    const retry = screen.getByRole('button', { name: /gerar novo pix/i });
    const saved = storage.getItem(key);
    const write = vi.spyOn(Storage.prototype, 'setItem');
    try {
      vi.setSystemTime(Date.parse(hold));
      fireEvent.click(retry);
      await flush();
      expect(write).not.toHaveBeenCalled();
      expect(storage.getItem(key)).toBe(saved);
      expect(paymentPosts(fetchSpy)).toHaveLength(0);
      expect(screen.queryByRole('button', { name: /gerar novo pix/i })).toBeNull();
      expect(screen.queryByRole('alert')).toBeTruthy();
    } finally {
      write.mockRestore();
    }
  });

  it.each(['primary', 'legacy'] as const)('checks the hold again before POST after persistence (%s)', async (path) => {
    const hold = holdExpiresAt();
    const storage = window.sessionStorage;
    const markerKey = `toursflow:pix-attempt:v1:${window.location.pathname}`;
    if (path === 'primary') {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: SAVED_KEY });
    } else {
      storage.setItem(markerKey, JSON.stringify({ bookingId: BOOKING_ID, idempotencyKey: SAVED_KEY }));
    }
    const fetchSpy = makeFetch([() => ok(view('failed', false, hold))]);
    vi.stubGlobal('fetch', fetchSpy);
    render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
    await flush();
    const key = path === 'primary' ? BOOKING_RECOVERY_STORAGE_KEY : markerKey;
    const write = vi.fn((name: string, value: string) => {
      storage.setItem(name, value);
      if (name === key) vi.setSystemTime(Date.parse(hold));
    });
    vi.stubGlobal('sessionStorage', { getItem: storage.getItem.bind(storage), setItem: write });
    fireEvent.click(screen.getByRole('button', { name: /gerar novo pix/i }));
    await flush();
    expect(write).toHaveBeenCalledWith(key, expect.any(String));
    expect(paymentPosts(fetchSpy)).toHaveLength(0);
    expect(screen.getByRole('button', { name: /verificar pagamento/i })).toBeTruthy();
  });

  it('bloqueia um novo Pix sem tourSlug quando o marcador legado não pode ser atualizado', async () => {
    const fetchSpy = makeFetch([() => ok(view('failed', false))]);
    vi.stubGlobal('fetch', fetchSpy);
    render(<BookingSelector departures={[available]} />);
    await bookAndOpenPix();
    expect(bookingPosts(fetchSpy)).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: /pagar com pix/i }));
    await flush();

    const storage = window.sessionStorage;
    const markerKey = `toursflow:pix-attempt:v1:${window.location.pathname}`;
    const originalMarker = storage.getItem(markerKey)!;
    const posts = paymentPosts(fetchSpy);
    expect(posts).toHaveLength(1);
    const originalKey = posts[0][1].headers['Idempotency-Key'];
    expect(JSON.parse(originalMarker)).toEqual({ bookingId: BOOKING_ID, idempotencyKey: originalKey });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(statusGets(fetchSpy)).toHaveLength(1);
    expect(screen.getByText(/não foi possível confirmar este pagamento/i)).toBeTruthy();

    const writeSpy = vi.fn((key: string, value: string) => {
      if (key === markerKey && JSON.parse(value).idempotencyKey !== originalKey) {
        throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
      }
      storage.setItem(key, value);
    });
    vi.stubGlobal('sessionStorage', { getItem: storage.getItem.bind(storage), setItem: writeSpy });

    fireEvent.click(screen.getByRole('button', { name: /gerar novo pix/i }));
    await flush();

    expect(paymentPosts(fetchSpy)).toHaveLength(1);
    expect(writeSpy).toHaveBeenCalledWith(markerKey, expect.any(String));
    expect(screen.getByRole('alert').textContent).toMatch(/não foi possível guardar a tentativa\. nenhum pix foi solicitado/i);
    expect(storage.getItem(markerKey)).toBe(originalMarker);
  });

  it('erro de rede no GET: mantém a referência, não cria nada, e "Verificar novamente" (GET) recupera', async () => {
    saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: SAVED_KEY });
    const fetchSpy = makeFetch([() => Promise.reject(new TypeError('Failed to fetch')), () => ok(view('pending'))]);
    vi.stubGlobal('fetch', fetchSpy);
    render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
    await flush();

    expect(screen.getByRole('alert').textContent).toMatch(/não foi possível verificar sua reserva agora/i);
    expect(savedRecovery()).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /verificar novamente/i }));
    await flush();

    expect(screen.getByTestId('pix-copy-paste')).toBeTruthy();
    expect(statusGets(fetchSpy)).toHaveLength(2);
    expect(paymentPosts(fetchSpy)).toHaveLength(0);
    expect(bookingPosts(fetchSpy)).toHaveLength(0);
  });

  it('BOOKING_NOT_FOUND: limpa só a referência e volta ao fluxo normal, sem POST', async () => {
    saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: null });
    const fetchSpy = makeFetch([() => fail(404, 'BOOKING_NOT_FOUND')]);
    vi.stubGlobal('fetch', fetchSpy);
    render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
    await flush();

    expect(savedRecovery()).toBeNull();
    expect(screen.getByRole('button', { name: /continuar reserva/i })).toBeTruthy();
    expect(bookingPosts(fetchSpy)).toHaveLength(0);
    expect(paymentPosts(fetchSpy)).toHaveLength(0);
  });

  it('storage corrompido: fail-safe — fluxo normal, chave removida, nenhuma requisição', async () => {
    window.sessionStorage.setItem(BOOKING_RECOVERY_STORAGE_KEY, '{lixo');
    const fetchSpy = makeFetch();
    vi.stubGlobal('fetch', fetchSpy);
    render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
    await flush();

    expect(screen.getByRole('button', { name: /continuar reserva/i })).toBeTruthy();
    expect(window.sessionStorage.getItem(BOOKING_RECOVERY_STORAGE_KEY)).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reserva de outro passeio (tourSlug diferente): ignorada e preservada, nenhuma requisição', async () => {
    saveRecovery({ bookingId: BOOKING_ID, tourSlug: 'outro-passeio', paymentIdempotencyKey: null });
    const fetchSpy = makeFetch();
    vi.stubGlobal('fetch', fetchSpy);
    render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
    await flush();

    expect(screen.getByRole('button', { name: /continuar reserva/i })).toBeTruthy();
    expect(savedRecovery().tourSlug).toBe('outro-passeio');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('React Strict Mode (efeitos em dobro): um único GET, nenhum POST', async () => {
    saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: SAVED_KEY });
    const fetchSpy = makeFetch([() => ok(view('pending'))]);
    vi.stubGlobal('fetch', fetchSpy);
    render(
      <StrictMode>
        <BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />
      </StrictMode>,
    );
    await flush();

    expect(screen.getByTestId('pix-copy-paste')).toBeTruthy();
    expect(statusGets(fetchSpy)).toHaveLength(1);
    expect(paymentPosts(fetchSpy)).toHaveLength(0);
    expect(bookingPosts(fetchSpy)).toHaveLength(0);
  });

  /** Achado HIGH do Codex (02/10/2026): a compra não pode depender da saída continuar à venda. */
  describe('independente do catálogo de venda', () => {
    it('departures = [] + GET paid: voucher com a data/hora salva, sem POST', async () => {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: null });
      const fetchSpy = makeFetch([() => ok(view('paid', false))]);
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingSelector departures={[]} tourSlug={TOUR_SLUG} />);
      await flush();

      expect(screen.getByText(/pagamento recebido/i)).toBeTruthy();
      expect(screen.getByText(BOOKING_ID)).toBeTruthy();
      expect(screen.queryByText(/nenhuma saída programada/i)).toBeNull();
      expect(statusGets(fetchSpy)).toHaveLength(1);
      expect(bookingPosts(fetchSpy)).toHaveLength(0);
      expect(paymentPosts(fetchSpy)).toHaveLength(0);
    });

    const otherDeparture: Departure = { ...available, id: 'dep-2', departsAt: '2026-11-01T12:00:00+00:00' };

    it('saída fora do catálogo + GET pending: recupera o Pix existente, sem POST', async () => {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: SAVED_KEY });
      const fetchSpy = makeFetch([() => ok(view('pending'))]);
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingSelector departures={[otherDeparture]} tourSlug={TOUR_SLUG} />);
      await flush();

      expect(screen.getByTestId('pix-copy-paste').textContent).toBe('codigo-pix-recuperado');
      expect(paymentPosts(fetchSpy)).toHaveLength(0);
      expect(bookingPosts(fetchSpy)).toHaveLength(0);
    });

    it('saída fora do catálogo + GET paid: voucher acessível', async () => {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: null });
      const fetchSpy = makeFetch([() => ok(view('paid', false))]);
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingSelector departures={[otherDeparture]} tourSlug={TOUR_SLUG} />);
      await flush();

      expect(screen.getByText(/pagamento recebido/i)).toBeTruthy();
      expect(paymentPosts(fetchSpy)).toHaveLength(0);
    });
  });

  /** Achado MEDIUM do Codex (02/10/2026): reserva vencida sem pagamento não pode prender a aba. */
  describe('reserva expirada sem pagamento', () => {
    const pastHold = () => new Date(Date.now() - 60_000).toISOString();

    it('hold vencido e nenhuma tentativa: "Esta reserva expirou." + "Fazer outra reserva", sem POST', async () => {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: null });
      const fetchSpy = makeFetch([() => ok(view(null, false, pastHold()))]);
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
      await flush();

      expect(screen.getByText(/esta reserva expirou/i)).toBeTruthy();
      expect(screen.queryByRole('button', { name: /pagar com pix/i })).toBeNull();
      expect(bookingPosts(fetchSpy)).toHaveLength(0);
      expect(paymentPosts(fetchSpy)).toHaveLength(0);
    });

    it('reload de novo sem clicar: continua expirada (referência mantida), sem criar nada', async () => {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: null });
      const first = makeFetch([() => ok(view(null, false, pastHold()))]);
      vi.stubGlobal('fetch', first);
      const { unmount } = render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
      await flush();
      unmount();

      const second = makeFetch([() => ok(view(null, false, pastHold()))]);
      vi.stubGlobal('fetch', second);
      render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
      await flush();

      expect(screen.getByText(/esta reserva expirou/i)).toBeTruthy();
      expect(savedRecovery()).not.toBeNull();
      expect(bookingPosts(second)).toHaveLength(0);
      expect(paymentPosts(second)).toHaveLength(0);
    });

    it('"Fazer outra reserva": limpa só a referência e volta à seleção, sem POST automático', async () => {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: null });
      window.sessionStorage.setItem('outra-chave', 'intacta');
      const fetchSpy = makeFetch([() => ok(view(null, false, pastHold()))]);
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
      await flush();

      fireEvent.click(screen.getByRole('button', { name: /fazer outra reserva/i }));
      await flush();

      expect(savedRecovery()).toBeNull();
      expect(window.sessionStorage.getItem('outra-chave')).toBe('intacta');
      expect(screen.getByRole('button', { name: /continuar reserva/i })).toBeTruthy();
      expect(bookingPosts(fetchSpy)).toHaveLength(0);
      expect(paymentPosts(fetchSpy)).toHaveLength(0);
    });

    it('reserva cancelada pelo servidor (sem pagamento): mesmo estado expirado', async () => {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: null });
      const fetchSpy = makeFetch([() => ok({ ...view(null), bookingStatus: 'cancelada' })]);
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
      await flush();

      expect(screen.getByText(/esta reserva expirou/i)).toBeTruthy();
    });

    it('pagamento PENDING com prazo local vencido NÃO vira reserva abandonada: reconcilia, e paid tardio leva ao voucher', async () => {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: SAVED_KEY });
      const fetchSpy = makeFetch([
        () => ok(view('pending', false, pastHold())),
        () => ok(view('pending', false, pastHold())),
        () => ok(view('paid', false, pastHold())),
      ]);
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
      await flush();

      expect(screen.queryByText(/esta reserva expirou/i)).toBeNull();
      expect(screen.queryByRole('button', { name: /fazer outra reserva/i })).toBeNull();
      expect(screen.getByText(/verificando pagamento/i)).toBeTruthy();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });

      expect(screen.getByText(/pagamento recebido/i)).toBeTruthy();
      expect(paymentPosts(fetchSpy)).toHaveLength(0);
      expect(bookingPosts(fetchSpy)).toHaveLength(0);
    });

    it('confirmação ao vivo que expira na tela também oferece "Fazer outra reserva"', async () => {
      const fetchSpy = makeFetch();
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
      await bookAndOpenPix();
      expect(screen.getByRole('button', { name: /pagar com pix/i })).toBeTruthy();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(16 * 60 * 1000);
      });

      expect(screen.queryByRole('button', { name: /pagar com pix/i })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /fazer outra reserva/i }));
      expect(savedRecovery()).toBeNull();
      expect(screen.getByRole('button', { name: /continuar reserva/i })).toBeTruthy();
      expect(bookingPosts(fetchSpy)).toHaveLength(1);
      expect(paymentPosts(fetchSpy)).toHaveLength(0);
    });
  });

  /** Achado HIGH do Codex (02/10/2026): reservar outro passeio não pode apagar a recuperação de um Pix pendente. */
  describe('várias reservas na mesma aba (registro v3, uma entrada por bookingId)', () => {
    const BOOKING_ID_B = '2f0d6a3e-1c4b-4b7e-9a51-6d2e8f0c3a77';
    const departureB: Departure = { ...available, id: 'dep-b', tourId: 'tour-b', departsAt: '2026-11-20T13:00:00+00:00' };

    it('Pix pendente em A → reserva B → volta para A: A recuperada por GET, sem nova reserva nem novo Pix; paid tardio → voucher de A', async () => {
      // Passeio A: reserva + Pix pendente.
      const fetchA = makeFetch();
      vi.stubGlobal('fetch', fetchA);
      const pageA = render(<BookingSelector departures={[available]} tourSlug="passeio-a" />);
      await bookAndOpenPix();
      fireEvent.click(screen.getByRole('button', { name: /pagar com pix/i }));
      await flush();
      const keyA = savedRecovery(BOOKING_ID).paymentIdempotencyKey;
      expect(keyA).toMatch(UUID_RE);
      pageA.unmount();

      // Passeio B: outra reserva na mesma aba.
      const fetchB = makeFetch([], BOOKING_ID_B);
      vi.stubGlobal('fetch', fetchB);
      const pageB = render(<BookingSelector departures={[departureB]} tourSlug="passeio-b" />);
      await flush();
      expect(statusGets(fetchB)).toHaveLength(0); // a reserva de A não pertence a esta página
      await bookAndOpenPix();
      expect(bookingPosts(fetchB)).toHaveLength(1);

      expect(savedRecovery(BOOKING_ID)).toEqual({ bookingId: BOOKING_ID, tourSlug: 'passeio-a', departsAt: available.departsAt, paymentIdempotencyKey: keyA });
      expect(savedRecovery(BOOKING_ID_B)).toEqual({ bookingId: BOOKING_ID_B, tourSlug: 'passeio-b', departsAt: departureB.departsAt, paymentIdempotencyKey: null });
      pageB.unmount();

      // Volta para A.
      const backToA = makeFetch([() => ok(view('pending')), () => ok(view('paid', false))]);
      vi.stubGlobal('fetch', backToA);
      render(<BookingSelector departures={[available]} tourSlug="passeio-a" />);
      await flush();

      expect(screen.getByTestId('pix-copy-paste').textContent).toBe('codigo-pix-recuperado');
      expect(bookingPosts(backToA)).toHaveLength(0);
      expect(paymentPosts(backToA)).toHaveLength(0);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(screen.getByText(/pagamento recebido/i)).toBeTruthy();
      expect(screen.getByText(BOOKING_ID)).toBeTruthy();
      expect(paymentPosts(backToA)).toHaveLength(0);
      expect(savedRecovery(BOOKING_ID_B)).not.toBeNull();
    });

    it('"Fazer outra reserva" num voucher pago guarda a entrada como comprovante — a de outro passeio e outras chaves continuam', async () => {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: null });
      saveRecovery({ bookingId: BOOKING_ID_B, tourSlug: 'passeio-b', departsAt: departureB.departsAt, paymentIdempotencyKey: SAVED_KEY });
      window.sessionStorage.setItem('outra-chave', 'intacta');
      const fetchSpy = makeFetch([() => ok(view('paid', false))]);
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
      await flush();

      fireEvent.click(screen.getByRole('button', { name: /fazer outra reserva/i }));

      expect(savedRecovery(BOOKING_ID)).toMatchObject({ completed: true }); // paga: vira comprovante, nunca apagada
      expect(savedRecovery(BOOKING_ID_B)).toEqual({
        bookingId: BOOKING_ID_B,
        tourSlug: 'passeio-b',
        departsAt: departureB.departsAt,
        paymentIdempotencyKey: SAVED_KEY,
      });
      expect(window.sessionStorage.getItem('outra-chave')).toBe('intacta');
    });

    it('BOOKING_NOT_FOUND remove só aquele bookingId', async () => {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: null });
      saveRecovery({ bookingId: BOOKING_ID_B, tourSlug: 'passeio-b', departsAt: departureB.departsAt });
      const fetchSpy = makeFetch([() => fail(404, 'BOOKING_NOT_FOUND')]);
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
      await flush();

      expect(savedRecovery(BOOKING_ID)).toBeNull();
      expect(savedRecovery(BOOKING_ID_B)).not.toBeNull();
    });

    it('A paga + reserva B gravada → volta para A: voucher de A por GET; B intacta', async () => {
      saveRecovery({ bookingId: BOOKING_ID, tourSlug: 'passeio-a', paymentIdempotencyKey: SAVED_KEY });
      saveRecovery({ bookingId: BOOKING_ID_B, tourSlug: 'passeio-b', departsAt: departureB.departsAt });
      const fetchSpy = makeFetch([() => ok(view('paid', false))]);
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingSelector departures={[available]} tourSlug="passeio-a" />);
      await flush();

      expect(screen.getByText(/pagamento recebido/i)).toBeTruthy();
      expect(screen.getByText(BOOKING_ID)).toBeTruthy();
      expect(bookingPosts(fetchSpy)).toHaveLength(0);
      expect(paymentPosts(fetchSpy)).toHaveLength(0);
      expect(savedRecovery(BOOKING_ID_B)).not.toBeNull();
    });

    it('erro de rede ao recuperar A: A e B continuam no registro, nada é criado', async () => {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: SAVED_KEY });
      saveRecovery({ bookingId: BOOKING_ID_B, tourSlug: 'passeio-b', departsAt: departureB.departsAt });
      const fetchSpy = makeFetch([() => Promise.reject(new TypeError('Failed to fetch'))]);
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
      await flush();

      expect(screen.getByRole('button', { name: /verificar novamente/i })).toBeTruthy();
      expect(savedRecovery(BOOKING_ID)).not.toBeNull();
      expect(savedRecovery(BOOKING_ID_B)).not.toBeNull();
      expect(bookingPosts(fetchSpy)).toHaveLength(0);
      expect(paymentPosts(fetchSpy)).toHaveLength(0);
    });

    it('A expirada sem pagamento + "Fazer outra reserva": remove só A; B continua', async () => {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: null });
      saveRecovery({ bookingId: BOOKING_ID_B, tourSlug: 'passeio-b', departsAt: departureB.departsAt });
      const pastHold = new Date(Date.now() - 60_000).toISOString();
      const fetchSpy = makeFetch([() => ok(view(null, false, pastHold))]);
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
      await flush();

      expect(screen.getByText(/esta reserva expirou/i)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: /fazer outra reserva/i }));

      expect(savedRecovery(BOOKING_ID)).toBeNull();
      expect(savedRecovery(BOOKING_ID_B)).not.toBeNull();
      expect(bookingPosts(fetchSpy)).toHaveLength(0);
    });

    it('já existe reserva recuperável deste passeio na aba: "Confirmar reserva" NÃO cria outra, retoma a existente por GET', async () => {
      const fetchSpy = makeFetch();
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
      // Outra aba (sessionStorage duplicado) gravou uma reserva deste passeio depois da montagem.
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: SAVED_KEY });

      await bookAndOpenPix();

      expect(bookingPosts(fetchSpy)).toHaveLength(0);
      expect(statusGets(fetchSpy)).toHaveLength(1);
      expect(screen.getByTestId('pix-copy-paste')).toBeTruthy();
      expect(paymentPosts(fetchSpy)).toHaveLength(0);
    });
  });

  /**
   * Achado HIGH do Codex (07/10/2026): passeio despublicado (404) ou catálogo
   * fora do ar (error boundary) não podem esconder uma compra existente.
   * `BookingRecoveryFallback` é o que os boundaries do segmento renderizam.
   */
  describe('recuperação fora do catálogo (404 / erro do catálogo)', () => {
    const FALLBACK = <p>Esta página não existe</p>;

    it('passeio despublicado + reserva paga salva: voucher em vez do 404, sem POST', async () => {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: SAVED_KEY });
      const fetchSpy = makeFetch([() => ok(view('paid', false))]);
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingRecoveryFallback>{FALLBACK}</BookingRecoveryFallback>);
      await flush();

      expect(screen.getByText(/pagamento recebido/i)).toBeTruthy();
      expect(screen.getByText(BOOKING_ID)).toBeTruthy();
      expect(screen.queryByText(/esta página não existe/i)).toBeNull();
      expect(bookingPosts(fetchSpy)).toHaveLength(0);
      expect(paymentPosts(fetchSpy)).toHaveLength(0);
    });

    it('catálogo fora do ar + Pix pendente salvo: QR recuperado por GET, sem POST', async () => {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: SAVED_KEY });
      const fetchSpy = makeFetch([() => ok(view('pending'))]);
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingRecoveryFallback>{<p>Não conseguimos carregar agora</p>}</BookingRecoveryFallback>);
      await flush();

      expect(screen.getByTestId('pix-copy-paste').textContent).toBe('codigo-pix-recuperado');
      expect(paymentPosts(fetchSpy)).toHaveLength(0);
      expect(bookingPosts(fetchSpy)).toHaveLength(0);
    });

    it('sem reserva salva deste passeio: 404/erro público de sempre, nenhuma requisição', async () => {
      saveRecovery({ bookingId: BOOKING_ID, tourSlug: 'outro-passeio' });
      const fetchSpy = makeFetch();
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingRecoveryFallback>{FALLBACK}</BookingRecoveryFallback>);
      await flush();

      expect(screen.getByText(/esta página não existe/i)).toBeTruthy();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('"Fazer outra reserva" (passeio indisponível) num voucher pago: guarda como comprovante e volta ao 404 — nunca uma seleção vazia', async () => {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: null });
      const fetchSpy = makeFetch([() => ok(view('paid', false))]);
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingRecoveryFallback>{FALLBACK}</BookingRecoveryFallback>);
      await flush();

      fireEvent.click(screen.getByRole('button', { name: /fazer outra reserva/i }));

      expect(savedRecovery()).toMatchObject({ completed: true });
      expect(screen.getByText(/esta página não existe/i)).toBeTruthy();
      expect(screen.queryByText(/nenhuma saída programada/i)).toBeNull();
    });

    it('BOOKING_NOT_FOUND no fallback: limpa a referência e mostra o 404', async () => {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: null });
      const fetchSpy = makeFetch([() => fail(404, 'BOOKING_NOT_FOUND')]);
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingRecoveryFallback>{FALLBACK}</BookingRecoveryFallback>);
      await flush();

      expect(savedRecovery()).toBeNull();
      expect(screen.getByText(/esta página não existe/i)).toBeTruthy();
    });
  });

  /**
   * Achado MEDIUM do Codex (07/10/2026): criação do Pix interrompida antes
   * do QR → reload → GET pending sem Pix. Nunca POST automático; replay só
   * por clique, sempre com a MESMA key.
   */
  describe('Pix pendente sem QR depois de reload (replay explícito com a mesma key)', () => {
    async function reloadIntoPendingWithoutPix(posts: Array<() => unknown>, gets: Array<() => unknown> = []) {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: SAVED_KEY });
      const queue = [...posts];
      const base = makeFetch([() => ok(view('pending', false)), ...gets]);
      const fetchSpy = vi.fn(async (url: string, init?: any) => {
        if (url === `/api/bookings/${BOOKING_ID}/payment` && init?.method === 'POST' && queue.length) return queue.shift()!();
        return base(url, init);
      });
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
      await flush();
      return fetchSpy;
    }
    const posts = (f: ReturnType<typeof vi.fn>) =>
      f.mock.calls.filter(([u, init]) => u === `/api/bookings/${BOOKING_ID}/payment` && init?.method === 'POST');

    it('reload: nenhum POST automático; key K preservada; "Recuperar Pix" oferecido', async () => {
      const fetchSpy = await reloadIntoPendingWithoutPix([]);

      expect(screen.getByText(/aguardando confirmação/i)).toBeTruthy();
      expect(screen.getByRole('button', { name: /recuperar pix/i })).toBeTruthy();
      expect(posts(fetchSpy)).toHaveLength(0);
      expect(fetchSpy.mock.calls.filter(([u, i]) => u === '/api/bookings' && i?.method === 'POST')).toHaveLength(0);
      expect(savedRecovery().paymentIdempotencyKey).toBe(SAVED_KEY);
    });

    it('clique: POST com a MESMA key K (nunca nova) e o QR aparece; duplo clique = uma chamada', async () => {
      const fetchSpy = await reloadIntoPendingWithoutPix([() => ok(view('pending'), 201)]);

      const button = screen.getByRole('button', { name: /recuperar pix/i });
      await act(async () => {
        fireEvent.click(button);
        fireEvent.click(button);
      });
      await flush();

      expect(posts(fetchSpy)).toHaveLength(1);
      expect(posts(fetchSpy)[0][1].headers['Idempotency-Key']).toBe(SAVED_KEY);
      expect(screen.getByTestId('pix-copy-paste').textContent).toBe('codigo-pix-recuperado');
      expect(savedRecovery().paymentIdempotencyKey).toBe(SAVED_KEY);
    });

    it('replay com novo timeout: K continua, retry disponível com a mesma K', async () => {
      const fetchSpy = await reloadIntoPendingWithoutPix([
        () => Promise.reject(new TypeError('Failed to fetch')),
        () => ok(view('pending'), 201),
      ]);

      fireEvent.click(screen.getByRole('button', { name: /recuperar pix/i }));
      await flush();
      expect(screen.getByRole('button', { name: /tentar gerar pix novamente/i })).toBeTruthy();
      expect(savedRecovery().paymentIdempotencyKey).toBe(SAVED_KEY);

      fireEvent.click(screen.getByRole('button', { name: /tentar gerar pix novamente/i }));
      await flush();

      expect(posts(fetchSpy)).toHaveLength(2);
      expect(posts(fetchSpy).every(([, init]) => init.headers['Idempotency-Key'] === SAVED_KEY)).toBe(true);
      expect(screen.getByTestId('pix-copy-paste')).toBeTruthy();
    });

    it('paid chega pelo polling antes do clique: voucher, sem replay', async () => {
      const fetchSpy = await reloadIntoPendingWithoutPix([], [() => ok(view('paid', false))]);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });

      expect(screen.getByText(/pagamento recebido/i)).toBeTruthy();
      expect(screen.queryByRole('button', { name: /recuperar pix/i })).toBeNull();
      expect(posts(fetchSpy)).toHaveLength(0);
    });

    it('replay de A não toca na entrada de B do registro', async () => {
      const BOOKING_ID_B = '2f0d6a3e-1c4b-4b7e-9a51-6d2e8f0c3a77';
      saveRecovery({ bookingId: BOOKING_ID_B, tourSlug: 'passeio-b', paymentIdempotencyKey: null });
      const before = savedRecovery(BOOKING_ID_B);
      await reloadIntoPendingWithoutPix([() => ok(view('pending'), 201)]);

      fireEvent.click(screen.getByRole('button', { name: /recuperar pix/i }));
      await flush();

      expect(savedRecovery(BOOKING_ID_B)).toEqual(before);
    });

    it('sem key original salva: nunca oferece replay (só "Verificar pagamento")', async () => {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: null });
      const fetchSpy = makeFetch([() => ok(view('pending', false))]);
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
      await flush();

      expect(screen.queryByRole('button', { name: /recuperar pix/i })).toBeNull();
      expect(screen.getByRole('button', { name: /verificar pagamento/i })).toBeTruthy();
      expect(paymentPosts(fetchSpy)).toHaveLength(0);
    });
  });

  /** Achado MEDIUM do Codex (review-muyso6rm-x7pxqg): pagamento recuperado em estado final precisa de saída. */
  describe('recuperação de pagamento em estado final', () => {
    const BOOKING_ID_B = '2f0d6a3e-1c4b-4b7e-9a51-6d2e8f0c3a77';
    const pastHold = () => new Date(Date.now() - 60_000).toISOString();
    const failedView = (hold: string, bookingStatus = 'pendente') => ({ ...view('failed', false, hold), bookingStatus });

    async function recover(viewData: unknown, extraPosts: Array<() => unknown> = [], extraGets: Array<() => unknown> = []) {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: SAVED_KEY });
      saveRecovery({ bookingId: BOOKING_ID_B, tourSlug: 'passeio-b', paymentIdempotencyKey: null });
      const posts = [...extraPosts];
      const base = makeFetch([() => ok(viewData), ...extraGets]);
      const fetchSpy = vi.fn(async (url: string, init?: any) => {
        if (url === `/api/bookings/${BOOKING_ID}/payment` && init?.method === 'POST' && posts.length) return posts.shift()!();
        return base(url, init);
      });
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
      await flush();
      return fetchSpy;
    }
    const posts = (f: ReturnType<typeof vi.fn>, url: string) => f.mock.calls.filter(([u, i]) => u === url && i?.method === 'POST');

    it('A: failed + reserva ainda pagável → "Gerar novo Pix" (sem saída prematura)', async () => {
      await recover(failedView(holdExpiresAt()));
      expect(screen.getByRole('button', { name: /gerar novo pix/i })).toBeTruthy();
      expect(screen.queryByRole('button', { name: /fazer outra reserva/i })).toBeNull();
    });

    it('B: failed + hold vencido → sem "Gerar novo Pix"; "Fazer outra reserva" remove só A e volta à seleção, sem POST', async () => {
      const fetchSpy = await recover(failedView(pastHold()));

      expect(screen.getByText(/não foi concluída e a reserva expirou/i)).toBeTruthy();
      expect(screen.queryByRole('button', { name: /gerar novo pix/i })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /fazer outra reserva/i }));

      expect(savedRecovery(BOOKING_ID)).toBeNull();
      expect(savedRecovery(BOOKING_ID_B)).not.toBeNull();
      expect(screen.getByRole('button', { name: /continuar reserva/i })).toBeTruthy();
      expect(posts(fetchSpy, '/api/bookings')).toHaveLength(0);
      expect(posts(fetchSpy, `/api/bookings/${BOOKING_ID}/payment`)).toHaveLength(0);
    });

    it('C: failed + reserva cancelada (hold ainda no futuro) → sem "Gerar novo Pix", com saída', async () => {
      await recover(failedView(holdExpiresAt(), 'cancelada'));
      expect(screen.getByText(/esta reserva foi cancelada/i)).toBeTruthy();
      expect(screen.queryByRole('button', { name: /gerar novo pix/i })).toBeNull();
      expect(screen.getByRole('button', { name: /fazer outra reserva/i })).toBeTruthy();
    });

    it.each([
      ['D: refunded', 'refunded', /pagamento estornado/i],
      ['E: partially_refunded', 'partially_refunded', /parcialmente estornado/i],
    ])('%s → estado exibido, nenhum Pix, "Fazer outra reserva" remove só A', async (_label, status, text) => {
      const fetchSpy = await recover({ ...view('failed', false), payment: { status, method: 'pix' } });

      expect(screen.getByText(text)).toBeTruthy();
      expect(screen.queryByRole('button', { name: /gerar novo pix/i })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /fazer outra reserva/i }));
      expect(savedRecovery(BOOKING_ID)).toBeNull();
      expect(savedRecovery(BOOKING_ID_B)).not.toBeNull();
      expect(posts(fetchSpy, `/api/bookings/${BOOKING_ID}/payment`)).toHaveLength(0);
    });

    it('F: "Gerar novo Pix" recebe HOLD_EXPIRED (relógio local achava o hold válido) → GET → reserva encerrada, saída; sem nova tentativa automática', async () => {
      const fetchSpy = await recover(
        failedView(holdExpiresAt()),
        [() => fail(422, 'HOLD_EXPIRED')],
        [() => ok(failedView(holdExpiresAt()))],
      );

      fireEvent.click(screen.getByRole('button', { name: /gerar novo pix/i }));
      await flush();

      expect(screen.queryByRole('button', { name: /gerar novo pix/i })).toBeNull();
      expect(screen.getByRole('button', { name: /fazer outra reserva/i })).toBeTruthy();
      expect(posts(fetchSpy, `/api/bookings/${BOOKING_ID}/payment`)).toHaveLength(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(posts(fetchSpy, `/api/bookings/${BOOKING_ID}/payment`)).toHaveLength(1);
      expect(posts(fetchSpy, '/api/bookings')).toHaveLength(0);
      expect(savedRecovery(BOOKING_ID)).not.toBeNull(); // só some no clique
    });

    it('F2: BOOKING_NOT_PENDING porque a reserva já foi paga → GET revela paid → voucher', async () => {
      await recover(failedView(holdExpiresAt()), [() => fail(409, 'BOOKING_NOT_PENDING')], [() => ok(view('paid', false))]);

      fireEvent.click(screen.getByRole('button', { name: /gerar novo pix/i }));
      await flush();

      expect(screen.getByText(/pagamento recebido/i)).toBeTruthy();
    });

    it('I: fallback (passeio despublicado) + failed com hold vencido → saída volta ao 404 público', async () => {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: SAVED_KEY });
      vi.stubGlobal('fetch', makeFetch([() => ok(failedView(pastHold()))]));
      render(<BookingRecoveryFallback>{<p>Esta página não existe</p>}</BookingRecoveryFallback>);
      await flush();

      expect(screen.getByText(/não foi concluída e a reserva expirou/i)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: /fazer outra reserva/i }));

      expect(savedRecovery()).toBeNull();
      expect(screen.getByText(/esta página não existe/i)).toBeTruthy();
      expect(screen.queryByText(/nenhuma saída programada/i)).toBeNull();
    });

    it('J: pending (QR válido ou já em reconciliação) nunca ganha "Fazer outra reserva"', async () => {
      await recover(view('pending', true, pastHold()));
      // Hold vencido: QR some e o status fica em reconciliação, sem liberar
      // outra reserva enquanto o pagamento ainda consta pendente.
      expect(screen.getByText(/verificando pagamento/i)).toBeTruthy();
      expect(screen.queryByRole('button', { name: /fazer outra reserva/i })).toBeNull();
      cleanup();

      await recover(view('pending', false, pastHold()));
      expect(screen.getByText(/verificando pagamento/i)).toBeTruthy();
      expect(screen.queryByRole('button', { name: /fazer outra reserva/i })).toBeNull();
    });
  });

  /** Achado HIGH do Codex (review-muytl0wb-7efpju): GET com payment=null nunca pode descartar a key salva. */
  describe('key salva + GET ainda sem pagamento (POST original possivelmente em andamento)', () => {
    async function reloadBeforeOriginalPostCommits(postResponses: Array<() => unknown>, getResponses: Array<() => unknown>) {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: SAVED_KEY });
      const posts = [...postResponses];
      const base = makeFetch([() => ok(view(null)), ...getResponses]);
      const fetchSpy = vi.fn(async (url: string, init?: any) => {
        if (url === `/api/bookings/${BOOKING_ID}/payment` && init?.method === 'POST' && posts.length) return posts.shift()!();
        return base(url, init);
      });
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
      await flush();
      return fetchSpy;
    }
    const paymentPostCalls = (f: ReturnType<typeof vi.fn>) =>
      f.mock.calls.filter(([u, i]) => u === `/api/bookings/${BOOKING_ID}/payment` && i?.method === 'POST');
    const bookingPostCalls = (f: ReturnType<typeof vi.fn>) => f.mock.calls.filter(([u, i]) => u === '/api/bookings' && i?.method === 'POST');

    it('A/B/C: K restaurada, nenhuma key nova, nenhum POST automático, nenhuma reserva nova; "Recuperar Pix" oferecido (não a confirmação)', async () => {
      const fetchSpy = await reloadBeforeOriginalPostCommits([], []);

      expect(screen.queryByRole('button', { name: /pagar com pix/i })).toBeNull();
      expect(screen.getByRole('button', { name: /recuperar pix/i })).toBeTruthy();
      expect(paymentPostCalls(fetchSpy)).toHaveLength(0);
      expect(bookingPostCalls(fetchSpy)).toHaveLength(0);
      expect(savedRecovery().paymentIdempotencyKey).toBe(SAVED_KEY);
    });

    it('K salva prevalece sobre hold expirado quando o GET ainda não vê o pagamento', async () => {
      const expiredHold = new Date(Date.now() - 60_000).toISOString();
      const fetchSpy = await reloadBeforeOriginalPostCommits([], [() => ok(view(null, false, expiredHold))]);

      expect(screen.queryByText(/esta reserva expirou/i)).toBeNull();
      expect(screen.getByRole('button', { name: /recuperar pix/i })).toBeTruthy();
      expect(paymentPostCalls(fetchSpy)).toHaveLength(0);
      expect(savedRecovery().paymentIdempotencyKey).toBe(SAVED_KEY);
    });

    it('D/E: clique → POST com exatamente K; o replay devolve a tentativa que terminou durante o reload (QR)', async () => {
      const fetchSpy = await reloadBeforeOriginalPostCommits([() => ok(view('pending'), 201)], []);

      fireEvent.click(screen.getByRole('button', { name: /recuperar pix/i }));
      await flush();

      expect(paymentPostCalls(fetchSpy)).toHaveLength(1);
      expect(paymentPostCalls(fetchSpy)[0][1].headers['Idempotency-Key']).toBe(SAVED_KEY);
      expect(screen.getByTestId('pix-copy-paste').textContent).toBe('codigo-pix-recuperado');
      expect(savedRecovery().paymentIdempotencyKey).toBe(SAVED_KEY);
    });

    it('F: replay com novo timeout → K continua; novo retry usa K', async () => {
      const fetchSpy = await reloadBeforeOriginalPostCommits(
        [() => Promise.reject(new TypeError('Failed to fetch')), () => ok(view('pending'), 201)],
        [],
      );

      fireEvent.click(screen.getByRole('button', { name: /recuperar pix/i }));
      await flush();
      expect(savedRecovery().paymentIdempotencyKey).toBe(SAVED_KEY);
      fireEvent.click(screen.getByRole('button', { name: /tentar gerar pix novamente/i }));
      await flush();

      expect(paymentPostCalls(fetchSpy).map(([, i]) => i.headers['Idempotency-Key'])).toEqual([SAVED_KEY, SAVED_KEY]);
      expect(bookingPostCalls(fetchSpy)).toHaveLength(0);
    });

    it('G: PAYMENT_ALREADY_ACTIVE no replay → K preservada; GET reconcilia com o Pix ativo', async () => {
      const fetchSpy = await reloadBeforeOriginalPostCommits([() => fail(409, 'PAYMENT_ALREADY_ACTIVE')], [() => ok(view('pending'))]);

      fireEvent.click(screen.getByRole('button', { name: /recuperar pix/i }));
      await flush();
      fireEvent.click(screen.getByRole('button', { name: /verificar pagamento/i }));
      await flush();

      expect(screen.getByTestId('pix-copy-paste')).toBeTruthy();
      expect(savedRecovery().paymentIdempotencyKey).toBe(SAVED_KEY);
      expect(paymentPostCalls(fetchSpy)).toHaveLength(1);
    });

    it('H: o polling vê paid (o POST original terminou e foi pago) → voucher, sem replay', async () => {
      const fetchSpy = await reloadBeforeOriginalPostCommits([], [() => ok(view('paid', false))]);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });

      expect(screen.getByText(/pagamento recebido/i)).toBeTruthy();
      expect(paymentPostCalls(fetchSpy)).toHaveLength(0);
    });

    it('sem key salva + GET sem pagamento: confirmação normal ("Pagar com Pix"), como antes', async () => {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: null });
      vi.stubGlobal('fetch', makeFetch([() => ok(view(null))]));
      render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
      await flush();

      expect(screen.getByRole('button', { name: /pagar com pix/i })).toBeTruthy();
      expect(screen.queryByRole('button', { name: /recuperar pix/i })).toBeNull();
    });
  });

  /** Achado MEDIUM do Codex (review-muytl0wb-7efpju): começar outra reserva não pode apagar o comprovante pago. */
  describe('compras pagas guardadas como comprovante', () => {
    const BOOKING_ID_B = '2f0d6a3e-1c4b-4b7e-9a51-6d2e8f0c3a77';

    async function payThenStartAnother() {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: SAVED_KEY });
      const fetchSpy = makeFetch([() => ok(view('paid', false))]);
      vi.stubGlobal('fetch', fetchSpy);
      const page = render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
      await flush();
      expect(screen.getByText(/pagamento recebido/i)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: /fazer outra reserva/i }));
      return { fetchSpy, page };
    }

    it('A: voucher pago → "Fazer outra reserva" → A continua no registro como comprovante e aparece na lista', async () => {
      await payThenStartAnother();

      expect(savedRecovery(BOOKING_ID)).toMatchObject({ bookingId: BOOKING_ID, completed: true, paymentIdempotencyKey: SAVED_KEY });
      const list = screen.getByTestId('completed-bookings');
      expect(within(list).getByText(BOOKING_ID)).toBeTruthy();
      expect(screen.getByRole('button', { name: /continuar reserva/i })).toBeTruthy();
    });

    it('B/C/D/G: depois disso, reserva B do MESMO passeio é criada; A (paga) e B (ativa) coexistem, B não sobrescreve A', async () => {
      const { page } = await payThenStartAnother();
      page.unmount();

      const fetchB = makeFetch([], BOOKING_ID_B);
      vi.stubGlobal('fetch', fetchB);
      render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
      await flush();
      expect(statusGets(fetchB)).toHaveLength(0); // A concluída não é retomada como checkout
      await bookAndOpenPix();
      fireEvent.click(screen.getByRole('button', { name: /pagar com pix/i }));
      await flush();

      expect(calls(fetchB, '/api/bookings', 'POST')).toHaveLength(1);
      expect(savedRecovery(BOOKING_ID)).toMatchObject({ completed: true });
      expect(savedRecovery(BOOKING_ID_B)).toMatchObject({ bookingId: BOOKING_ID_B, tourSlug: TOUR_SLUG });
      expect(savedRecovery(BOOKING_ID_B).completed).toBeUndefined();
    });

    it('E/F: após reload, "Ver comprovante" reabre o voucher de A só por GET (nenhum POST)', async () => {
      const { page } = await payThenStartAnother();
      page.unmount();

      const fetchSpy = makeFetch([() => ok(view('paid', false))]);
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
      await flush();
      expect(statusGets(fetchSpy)).toHaveLength(0); // nada é consultado sozinho

      fireEvent.click(within(screen.getByTestId('completed-bookings')).getByRole('button', { name: /ver comprovante/i }));
      await flush();

      expect(screen.getByText(/pagamento recebido/i)).toBeTruthy();
      expect(screen.getByText(BOOKING_ID)).toBeTruthy();
      expect(statusGets(fetchSpy)).toHaveLength(1);
      expect(bookingPosts(fetchSpy)).toHaveLength(0);
      expect(paymentPosts(fetchSpy)).toHaveLength(0);
    });

    it('H: duas reservas pagas do mesmo passeio — ambas listadas, nenhuma apagada', async () => {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: null, completed: true });
      saveRecovery({ bookingId: BOOKING_ID_B, paymentIdempotencyKey: null, completed: true });
      vi.stubGlobal('fetch', makeFetch());
      render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
      await flush();

      const list = screen.getByTestId('completed-bookings');
      expect(within(list).getByText(BOOKING_ID)).toBeTruthy();
      expect(within(list).getByText(BOOKING_ID_B)).toBeTruthy();
    });

    it('I: encerrar uma reserva terminal (expirada) remove só ela — as pagas ficam', async () => {
      const BOOKING_ID_C = '5e7b9c1d-2a3f-4b6c-8d9e-1f2a3b4c5d6e';
      saveRecovery({ bookingId: BOOKING_ID_B, paymentIdempotencyKey: null, completed: true });
      saveRecovery({ bookingId: BOOKING_ID_C, paymentIdempotencyKey: null });
      const pastHold = new Date(Date.now() - 60_000).toISOString();
      vi.stubGlobal('fetch', makeFetch([() => ok({ ...view(null, false, pastHold), bookingId: BOOKING_ID_C })], BOOKING_ID_C));
      render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
      await flush();

      expect(screen.getByText(/esta reserva expirou/i)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: /fazer outra reserva/i }));

      expect(savedRecovery(BOOKING_ID_C)).toBeNull();
      expect(savedRecovery(BOOKING_ID_B)).toMatchObject({ completed: true });
      expect(within(screen.getByTestId('completed-bookings')).getByText(BOOKING_ID_B)).toBeTruthy();
    });

    it('fallback (passeio despublicado) só com comprovante: lista aparece e reabre o voucher por GET', async () => {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: null, completed: true });
      const fetchSpy = makeFetch([() => ok(view('paid', false))]);
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingRecoveryFallback>{<p>Esta página não existe</p>}</BookingRecoveryFallback>);
      await flush();

      fireEvent.click(within(screen.getByTestId('completed-bookings')).getByRole('button', { name: /ver comprovante/i }));
      await flush();

      expect(screen.getByText(/pagamento recebido/i)).toBeTruthy();
      expect(paymentPosts(fetchSpy)).toHaveLength(0);
    });

    it('comprovante inexistente: BOOKING_NOT_FOUND remove a entrada da lista sem exigir reload', async () => {
      saveRecovery({ bookingId: BOOKING_ID, paymentIdempotencyKey: null, completed: true });
      const fetchSpy = makeFetch([() => fail(404, 'BOOKING_NOT_FOUND')]);
      vi.stubGlobal('fetch', fetchSpy);
      render(<BookingSelector departures={[available]} tourSlug={TOUR_SLUG} />);
      await flush();

      fireEvent.click(within(screen.getByTestId('completed-bookings')).getByRole('button', { name: /ver comprovante/i }));
      await flush();

      expect(savedRecovery()).toBeNull();
      expect(screen.queryByTestId('completed-bookings')).toBeNull();
      expect(screen.getByRole('button', { name: /continuar reserva/i })).toBeTruthy();
      expect(paymentPosts(fetchSpy)).toHaveLength(0);
    });
  });
});

