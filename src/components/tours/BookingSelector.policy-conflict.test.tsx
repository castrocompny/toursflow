// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Departure } from '@/types';

// Flag simulada só neste teste; em src/lib/feature-flags.ts continua `false`.
vi.mock('@/lib/feature-flags', () => ({ BOOKING_CHECKOUT_ENABLED: true, PAYMENTS_UI_ENABLED: false }));
const routerRefresh = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: routerRefresh, push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));

const { BookingSelector } = await import('./BookingSelector');

const POLICY_CONFLICT_MESSAGE =
  'Já existe uma reserva ligada a esta tentativa. Fale com o suporte para verificar o status antes de tentar novamente.';

const available: Departure = {
  id: 'dep-1',
  tourId: 'tour-1',
  departsAt: '2026-10-11T17:00:00+00:00',
  price: 150,
  priceType: 'per_person',
  availableSpots: 10,
  soldOut: false,
};

type FetchSpy = ReturnType<typeof vi.fn>;

function errorResponse(status: number, code: string) {
  return new Response(JSON.stringify({ error: { code, message: 'texto bruto' } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function stubFetch(...responses: Array<() => Response>): FetchSpy {
  const queue = [...responses];
  const spy = vi.fn(async () => {
    const next = queue.shift();
    if (!next) throw new Error('POST inesperado');
    return next();
  });
  vi.stubGlobal('fetch', spy);
  return spy;
}

function sentKeys(fetchSpy: FetchSpy): string[] {
  return fetchSpy.mock.calls.map(
    ([, init]) => (init as RequestInit & { headers: Record<string, string> }).headers['Idempotency-Key'],
  );
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** Da seleção até a revisão. */
function selectionToReview() {
  const departureButton = within(screen.getByRole('list')).getAllByRole('button').find((el) => el.getAttribute('aria-pressed') !== null)!;
  fireEvent.click(departureButton);
  fireEvent.click(screen.getByRole('button', { name: /continuar reserva/i }));
  fireEvent.change(screen.getByLabelText(/nome completo/i), { target: { value: 'Turista Teste' } });
  fireEvent.change(screen.getByLabelText(/e-mail/i), { target: { value: 'turista@example.com' } });
  fireEvent.change(screen.getByLabelText(/telefone/i), { target: { value: '11912345678' } });
  fireEvent.click(screen.getByRole('button', { name: /revisar reserva/i }));
}

/** Renderiza, confirma uma vez e espera o erro aparecer. */
async function confirmAndGetError() {
  render(<BookingSelector departures={[available]} />);
  selectionToReview();
  fireEvent.click(screen.getByRole('button', { name: /confirmar reserva/i }));
  return screen.findByRole('alert');
}

const confirmButton = () => screen.queryByRole('button', { name: /confirmar reserva/i });
const restartButton = () => screen.queryByRole('button', { name: /iniciar nova reserva/i });

let randomUUID: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  randomUUID = vi.spyOn(globalThis.crypto, 'randomUUID');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  routerRefresh.mockClear();
});

describe('BookingSelector — tentativa bloqueada por 409 MARKETPLACE_POLICY_CONFLICT', () => {
  it('mostra o aviso de suporte e não oferece "Confirmar reserva" nem "Iniciar nova reserva"', async () => {
    const fetchSpy = stubFetch(() => errorResponse(409, 'MARKETPLACE_POLICY_CONFLICT'));

    const alert = await confirmAndGetError();
    await flush();

    expect(alert.textContent).toBe(POLICY_CONFLICT_MESSAGE);
    expect(confirmButton()).toBeNull();
    expect(restartButton()).toBeNull();
    // Não volta ao aviso de "checkout desligado": a reserva online existe, esta tentativa é que está bloqueada.
    expect(screen.queryByText(/reserva online chega em breve/i)).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('"Voltar" e "Editar dados" não liberam o envio, não geram outra chave nem outro POST', async () => {
    const fetchSpy = stubFetch(() => errorResponse(409, 'MARKETPLACE_POLICY_CONFLICT'));
    await confirmAndGetError();
    const [blockedKey] = sentKeys(fetchSpy);
    expect(randomUUID).toHaveBeenCalledTimes(1); // só a chave da tentativa bloqueada

    // Voltar à seleção e refazer o caminho com os mesmos dados.
    fireEvent.click(screen.getByRole('button', { name: /^voltar$/i }));
    selectionToReview();
    expect(confirmButton()).toBeNull();
    expect(restartButton()).toBeNull();
    expect(screen.getByRole('alert').textContent).toBe(POLICY_CONFLICT_MESSAGE);

    // Editar os dados (fingerprint diferente) também não libera nem gera chave.
    fireEvent.click(screen.getByRole('button', { name: /editar dados/i }));
    fireEvent.change(screen.getByLabelText(/nome completo/i), { target: { value: 'Outro Nome' } });
    fireEvent.click(screen.getByRole('button', { name: /revisar reserva/i }));
    await flush();

    expect(confirmButton()).toBeNull();
    expect(restartButton()).toBeNull();
    expect(screen.getByRole('alert').textContent).toBe(POLICY_CONFLICT_MESSAGE);
    expect(randomUUID).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(sentKeys(fetchSpy)).toEqual([blockedKey]);
  });

  it.each([
    { status: 429, code: 'RATE_LIMITED' },
    { status: 409, code: 'INSUFFICIENT_CAPACITY' },
    { status: 409, code: 'IDEMPOTENCY_CONFLICT' },
    { status: 503, code: 'BOOKING_SERVICE_UNAVAILABLE' },
  ])('outros erros mantêm o comportamento atual: $code segue com "Confirmar reserva"', async ({ status, code }) => {
    stubFetch(() => errorResponse(status, code));

    await confirmAndGetError();
    await flush();

    expect(confirmButton()).not.toBeNull();
    expect(restartButton()).toBeNull();
  });

  it('outro erro (RATE_LIMITED): novo clique em "Confirmar reserva" reenvia com a mesma chave, como antes', async () => {
    const fetchSpy = stubFetch(
      () => errorResponse(429, 'RATE_LIMITED'),
      () => errorResponse(429, 'RATE_LIMITED'),
    );
    await confirmAndGetError();

    fireEvent.click(confirmButton()!);
    await flush();

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const [first, second] = sentKeys(fetchSpy);
    expect(second).toBe(first);
  });
});
