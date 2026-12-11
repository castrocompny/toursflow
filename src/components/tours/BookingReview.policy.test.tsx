// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Departure } from '@/types';
// Só o teste lê o módulo do servidor, para usar a mesma política que a página
// passa ao componente cliente (sem duplicar o texto aqui).
import { MARKETPLACE_CANCELLATION_POLICY } from '@/lib/marketplace-cancellation-policy';

// Flag simulada só neste teste; em src/lib/feature-flags.ts continua `false`.
const flags = vi.hoisted(() => ({ checkout: false }));
vi.mock('@/lib/feature-flags', () => ({
  get BOOKING_CHECKOUT_ENABLED() {
    return flags.checkout;
  },
  PAYMENTS_UI_ENABLED: false,
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));

const { BookingSelector } = await import('./BookingSelector');

const available: Departure = {
  id: 'dep-1',
  tourId: 'tour-1',
  departsAt: '2026-10-11T17:00:00+00:00',
  price: 150,
  priceType: 'per_person',
  availableSpots: 10,
  soldOut: false,
};

/** Os dados que a página (servidor) passa: só summary e terms. */
const policy = {
  summary: MARKETPLACE_CANCELLATION_POLICY.summary,
  terms: [...MARKETPLACE_CANCELLATION_POLICY.terms],
};

function goToReview(withPolicy = true) {
  render(<BookingSelector departures={[available]} cancellationPolicy={withPolicy ? policy : undefined} />);
  const departureButton = within(screen.getByRole('list')).getAllByRole('button').find((el) => el.getAttribute('aria-pressed') !== null)!;
  fireEvent.click(departureButton);
  fireEvent.click(screen.getByRole('button', { name: /continuar reserva/i }));
  fireEvent.change(screen.getByLabelText(/nome completo/i), { target: { value: 'Turista Teste' } });
  fireEvent.change(screen.getByLabelText(/e-mail/i), { target: { value: 'turista@example.com' } });
  fireEvent.change(screen.getByLabelText(/telefone/i), { target: { value: '11912345678' } });
  fireEvent.click(screen.getByRole('button', { name: /revisar reserva/i }));
}

afterEach(() => {
  cleanup();
  flags.checkout = false;
  vi.unstubAllGlobals();
});

describe('BookingReview — política de cancelamento antes de confirmar', () => {
  it('com checkout ligado (simulado), mostra o resumo e todos os termos, na mesma ordem, antes de "Confirmar reserva"', () => {
    flags.checkout = true;
    goToReview();

    expect(screen.getByText(/revisão da reserva/i)).toBeTruthy();
    const summary = screen.getByText(policy.summary);
    const items = screen.getAllByRole('listitem').map((item) => item.textContent);
    expect(items).toEqual(policy.terms);

    const confirm = screen.getByRole('button', { name: /confirmar reserva/i });
    const lastTerm = screen.getByText(policy.terms[policy.terms.length - 1]);
    // DOCUMENT_POSITION_FOLLOWING: o botão vem depois do resumo e do último termo.
    expect(summary.compareDocumentPosition(confirm) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(lastTerm.compareDocumentPosition(confirm) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('com checkout desligado, a confirmação continua bloqueada e nada é enviado', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    flags.checkout = false;

    goToReview();

    expect(screen.getByText(/revisão da reserva/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /confirmar reserva/i })).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('sem a política vinda do servidor (checkout desligado na página), a revisão não mostra bloco de política', () => {
    goToReview(false);

    expect(screen.getByText(/revisão da reserva/i)).toBeTruthy();
    expect(screen.queryByText(/política de cancelamento/i)).toBeNull();
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: /confirmar reserva/i })).toBeNull();
  });
});
