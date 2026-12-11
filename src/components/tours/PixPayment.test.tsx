// @vitest-environment jsdom
import { Profiler, StrictMode, useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotImplementedPaymentClient, PaymentClientError, ToursFlowPaymentClient } from '@/lib/payment-client';
import { createFakePaymentClient } from '@/test/fake-payment-client';
import { PixPayment } from './PixPayment';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Com fake timers ativos, `waitFor` trava (depende de setTimeout real) — flush manual do microtask queue em vez disso. */
async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

/**
 * Avança o relógio fake de 5s em 5s (um tick de polling por `act`), para o
 * React re-renderizar e trocar o interval entre ticks quando a fase muda.
 */
async function advance(ms: number) {
  for (let elapsed = 0; elapsed < ms; elapsed += 5000) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(Math.min(5000, ms - elapsed));
    });
  }
}

describe('PixPayment', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-01T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['cancelada', 'confirmada', 'unknown'])('hides Pix for booking status %s and verifies without POST', async (bookingStatus) => {
    const fake = createFakePaymentClient();
    const initialView = { ...fake.current, bookingStatus };
    const createPixPayment = vi.fn();
    const getBookingPaymentStatus = vi.fn().mockResolvedValue(initialView);
    render(<PixPayment bookingId="booking-1" idempotencyKey="idem-1" initialView={initialView}
      paymentClient={{ createPixPayment, getBookingPaymentStatus }} onPaid={vi.fn()} />);
    await flush();

    expect(screen.queryByTestId('pix-copy-paste')).toBeNull();
    expect(screen.queryByRole('button', { name: /recuperar pix|gerar.*pix/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Verificar pagamento' }));
    await flush();
    expect(getBookingPaymentStatus).toHaveBeenCalledExactlyOnceWith('booking-1');
    expect(createPixPayment).not.toHaveBeenCalled();
  });

  it.each([null, '2099-03-01T12:00:00Z'])('never renders an existing Pix with an impossible hold (Pix expiry %s)', async (expirationDate) => {
    const fake = createFakePaymentClient();
    const initialView = {
      ...fake.current,
      holdExpiresAt: '2099-02-30T12:00:00Z',
      pix: { payload: 'invalid-hold-pix', expirationDate },
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const commits: string[] = [];
    render(<Profiler id="pix" onRender={() => commits.push(container.textContent ?? '')}>
      <PixPayment bookingId="booking-1" holdExpiresAt={fake.current.holdExpiresAt} idempotencyKey="idem-1"
        paymentClient={fake.client} initialView={initialView} onPaid={vi.fn()} />
    </Profiler>, { container });
    await flush();
    expect(commits.length).toBeGreaterThan(0);
    expect(commits.join()).not.toContain('invalid-hold-pix');
    expect(screen.queryByTestId('pix-copy-paste')).toBeNull();
  });

  it.each([undefined, 'invalid', '2000-01-01T00:00:00Z'])('does not POST with an unusable hold (%s)', async (holdExpiresAt) => {
    const fake = createFakePaymentClient();
    const createPixPayment = vi.fn(fake.client.createPixPayment);
    render(<PixPayment bookingId="booking-1" holdExpiresAt={holdExpiresAt} idempotencyKey="idem-1"
      paymentClient={{ ...fake.client, createPixPayment }} onPaid={vi.fn()} />);
    await flush();
    expect(createPixPayment).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Verificar pagamento' })).toBeTruthy();
  });

  it('keeps manual verification after an ambiguous create when the hold expires before retry', async () => {
    const fake = createFakePaymentClient();
    const createPixPayment = vi.fn().mockRejectedValue(new PaymentClientError('NETWORK_ERROR', 'Network error'));
    const getBookingPaymentStatus = vi.fn().mockResolvedValue(fake.current);
    const expires = '2026-09-01T12:01:00Z';
    const container = document.createElement('div');
    document.body.appendChild(container);
    const commits: string[] = [];
    render(<Profiler id="pix" onRender={() => commits.push(container.textContent ?? '')}>
      <PixPayment bookingId="booking-1" holdExpiresAt={expires} idempotencyKey="idem-1"
        paymentClient={{ createPixPayment, getBookingPaymentStatus }} onPaid={vi.fn()} />
    </Profiler>, { container });
    await flush();
    const retry = screen.getByRole('button', { name: 'Tentar gerar Pix novamente' });
    vi.setSystemTime(Date.parse(expires));
    commits.length = 0;
    fireEvent.click(retry);
    await flush();
    expect(createPixPayment).toHaveBeenCalledTimes(1);
    expect(commits.join()).not.toContain('Gerando Pix');
    fireEvent.click(screen.getByRole('button', { name: 'Verificar pagamento' }));
    await flush();
    expect(getBookingPaymentStatus).toHaveBeenCalledExactlyOnceWith('booking-1');
  });

  it.each(['manual', 'polling'])('keeps a conflicted key verification-only after %s reports pending without Pix', async (source) => {
    const fake = createFakePaymentClient();
    const pending = { ...fake.current, pix: undefined };
    const createPixPayment = vi.fn().mockRejectedValue(
      new PaymentClientError('PAYMENT_IDEMPOTENCY_CONFLICT', 'Chave em conflito'),
    );
    const getBookingPaymentStatus = vi.fn()
      .mockResolvedValueOnce(source === 'manual' ? pending : fake.current)
      .mockResolvedValue(pending);
    render(<PixPayment bookingId="booking-1" holdExpiresAt={pending.holdExpiresAt} idempotencyKey="idem-1"
      paymentClient={{ createPixPayment, getBookingPaymentStatus }} onPaid={vi.fn()} />);
    await flush();

    fireEvent.click(screen.getByRole('button', { name: 'Verificar pagamento' }));
    await flush();
    if (source === 'polling') {
      expect(screen.getByTestId('pix-copy-paste')).toBeTruthy();
      await advance(5000);
    }

    expect(screen.queryByTestId('pix-copy-paste')).toBeNull();
    expect(screen.queryByRole('button', { name: /recuperar pix|gerar.*pix/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Verificar pagamento' }));
    await flush();
    expect(getBookingPaymentStatus).toHaveBeenCalledTimes(source === 'manual' ? 2 : 3);
    expect(createPixPayment).toHaveBeenCalledExactlyOnceWith('booking-1', 'idem-1');
  });

  it('issues one POST per create and new-attempt click in StrictMode', async () => {
    const fake = createFakePaymentClient();
    const createPixPayment = vi.fn()
      .mockResolvedValueOnce({ ...fake.current, payment: { status: 'failed', method: 'pix' } })
      .mockResolvedValue(fake.current);
    const paymentClient = { ...fake.client, createPixPayment };

    function Checkout() {
      const [key, setKey] = useState<string>();
      if (!key) return <button onClick={() => setKey('first')}>Pagar com Pix</button>;
      return <PixPayment key={key} bookingId="booking-1" idempotencyKey={key}
        holdExpiresAt={fake.current.holdExpiresAt}
        paymentClient={paymentClient} onPaid={vi.fn()} onNewAttempt={() => setKey('second')} />;
    }

    render(<StrictMode><Checkout /></StrictMode>);
    expect(createPixPayment).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Pagar com Pix' }));
    await flush();
    expect(createPixPayment.mock.calls).toEqual([['booking-1', 'first']]);
    fireEvent.click(screen.getByRole('button', { name: 'Gerar novo Pix' }));
    await flush();
    expect(createPixPayment.mock.calls).toEqual([['booking-1', 'first'], ['booking-1', 'second']]);
    expect(screen.getByTestId('pix-copy-paste')).toBeTruthy();
  });

  it('gera o Pix e mostra QR/copia-e-cola + countdown', async () => {
    const fake = createFakePaymentClient({
      pix: { payload: 'codigo-teste-123', expirationDate: '2026-09-01T12:15:00Z' },
    });
    render(<PixPayment bookingId="booking-1" holdExpiresAt={fake.current.holdExpiresAt} idempotencyKey="idem-1" paymentClient={fake.client} onPaid={vi.fn()} />);
    await flush();

    expect(screen.getByText(/pague com pix/i)).toBeTruthy();
    expect(screen.getByTestId('pix-copy-paste').textContent).toBe('codigo-teste-123');
    expect(screen.getByTestId('pix-countdown').textContent).toBe('15:00');
  });

  it('view do POST (rota real) com expirationDate nula: mostra totalCents e usa o prazo da vaga', async () => {
    const view = {
      ...createFakePaymentClient({ bookingId: 'booking-1' }).current,
      holdExpiresAt: '2026-09-01T12:10:00Z',
      totalCents: 12345,
      pix: { payload: 'codigo-teste', encodedImage: 'imagem-teste', expirationDate: null },
    };
    const fetchSpy = vi.fn().mockResolvedValueOnce(Response.json({ data: view }, { status: 201 }));
    vi.stubGlobal('fetch', fetchSpy);
    render(<PixPayment bookingId="booking-1" idempotencyKey="idem-1" holdExpiresAt={view.holdExpiresAt} paymentClient={new ToursFlowPaymentClient()} onPaid={vi.fn()} />);
    await flush();
    await flush();

    expect(screen.getByTestId('pix-countdown').textContent).toBe('10:00');
    expect(screen.getByText(/123,45/)).toBeTruthy();
    expect(fetchSpy.mock.calls.map(([, init]) => init.method)).toEqual(['POST']);
  });

  it('view do POST já paid: entrega a view ao onPaid sem GET extra e sem QR', async () => {
    const paid = { ...createFakePaymentClient({ bookingId: 'booking-1', payment: { status: 'paid', method: 'pix' } }).current, pix: undefined };
    const fetchSpy = vi.fn().mockResolvedValueOnce(Response.json({ data: paid }, { status: 201 }));
    vi.stubGlobal('fetch', fetchSpy);
    const onPaid = vi.fn();
    render(<PixPayment bookingId="booking-1" idempotencyKey="idem-1" holdExpiresAt={paid.holdExpiresAt} paymentClient={new ToursFlowPaymentClient()} onPaid={onPaid} />);
    await flush();
    await flush();

    expect(fetchSpy.mock.calls.map(([, init]) => init.method)).toEqual(['POST']);
    expect(onPaid.mock.calls).toEqual([[paid]]);
    expect(screen.queryByTestId('pix-copy-paste')).toBeNull();
  });

  it('POST devolvendo a tentativa crua (fora do contrato) é resultado incerto: oferece retry com a mesma key, sem GET automático', async () => {
    const fetchSpy = vi.fn().mockResolvedValueOnce(Response.json({ data: {
      paymentId: 'payment-1', status: 'pending', paymentMethod: 'pix', amountCents: 12345, currency: 'BRL',
    } }, { status: 201 }));
    vi.stubGlobal('fetch', fetchSpy);
    render(<PixPayment bookingId="booking-1" idempotencyKey="idem-1" holdExpiresAt={createFakePaymentClient().current.holdExpiresAt} paymentClient={new ToursFlowPaymentClient()} onPaid={vi.fn()} />);
    await flush();
    await flush();

    expect(screen.getByRole('button', { name: /tentar gerar pix novamente/i })).toBeTruthy();
    expect(screen.queryByTestId('pix-copy-paste')).toBeNull();
    expect(fetchSpy.mock.calls.map(([, init]) => init.method)).toEqual(['POST']);
  });

  it.each(['hold', 'QR'] as const)('never commits the Pix payload at the initial %s expiry', async (first) => {
    const expired = new Date(Date.now()).toISOString();
    const live = '2026-09-01T12:15:00Z';
    const fake = createFakePaymentClient({
      holdExpiresAt: first === 'hold' ? expired : live,
      pix: { payload: 'expired-pix', expirationDate: first === 'QR' ? expired : live },
    });
    const visibleAtCommit: boolean[] = [];
    render(
      <Profiler id="pix" onRender={() => visibleAtCommit.push(screen.queryByTestId('pix-copy-paste') !== null)}>
        <PixPayment bookingId="booking-1" idempotencyKey="idem-1" initialView={fake.current}
          paymentClient={fake.client} onPaid={vi.fn()} />
      </Profiler>,
    );
    await flush();

    expect(visibleAtCommit).not.toContain(true);
    expect(screen.getByRole('button', { name: /verificar pagamento/i })).toBeTruthy();
  });

  it('countdown diminui com o tempo', async () => {
    const fake = createFakePaymentClient({ pix: { payload: 'x', expirationDate: '2026-09-01T12:15:00Z' } });
    render(<PixPayment bookingId="booking-1" holdExpiresAt={fake.current.holdExpiresAt} idempotencyKey="idem-1" paymentClient={fake.client} onPaid={vi.fn()} />);
    await flush();

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByTestId('pix-countdown').textContent).toBe('14:00');
  });

  it('quando o status muda para paid (via polling), chama onPaid e mostra confirmação', async () => {
    const fake = createFakePaymentClient({ pix: { payload: 'x', expirationDate: '2026-09-01T12:15:00Z' } });
    const onPaid = vi.fn();
    render(<PixPayment bookingId="booking-1" holdExpiresAt={fake.current.holdExpiresAt} idempotencyKey="idem-1" paymentClient={fake.client} onPaid={onPaid} />);
    await flush();

    fake.setStatus('paid');
    await act(async () => {
      vi.advanceTimersByTime(5000); // próximo tick do polling
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText(/pix recebido/i)).toBeTruthy();
    expect(onPaid).toHaveBeenCalledTimes(1);
    expect(onPaid.mock.calls[0][0].payment.status).toBe('paid');
  });

  it('status failed mostra mensagem de falha', async () => {
    const fake = createFakePaymentClient({ pix: { payload: 'x', expirationDate: '2026-09-01T12:15:00Z' } });
    render(<PixPayment bookingId="booking-1" holdExpiresAt={fake.current.holdExpiresAt} idempotencyKey="idem-1" paymentClient={fake.client} onPaid={vi.fn()} />);
    await flush();

    fake.setStatus('failed');
    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText(/não foi possível confirmar este pagamento/i)).toBeTruthy();
  });

  it('status refunded mostra mensagem de estorno', async () => {
    const fake = createFakePaymentClient({ pix: { payload: 'x', expirationDate: '2026-09-01T12:15:00Z' } });
    render(<PixPayment bookingId="booking-1" holdExpiresAt={fake.current.holdExpiresAt} idempotencyKey="idem-1" paymentClient={fake.client} onPaid={vi.fn()} />);
    await flush();

    fake.setStatus('refunded');
    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText(/pagamento estornado/i)).toBeTruthy();
  });

  it('status partially_refunded mostra mensagem específica', async () => {
    const fake = createFakePaymentClient({ pix: { payload: 'x', expirationDate: '2026-09-01T12:15:00Z' } });
    render(<PixPayment bookingId="booking-1" holdExpiresAt={fake.current.holdExpiresAt} idempotencyKey="idem-1" paymentClient={fake.client} onPaid={vi.fn()} />);
    await flush();

    fake.setStatus('partially_refunded');
    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText(/pagamento parcialmente estornado/i)).toBeTruthy();
  });

  it.each(['vaga', 'QR'] as const)('vence primeiro o prazo de %s: esconde o QR, reconcilia e ainda confirma um recebimento posterior', async (first) => {
    const short = '2026-09-01T12:00:02Z';
    const long = '2026-09-01T12:15:00Z';
    const fake = createFakePaymentClient({
      bookingId: 'booking-1',
      holdExpiresAt: first === 'vaga' ? short : long,
      pix: { payload: 'x', expirationDate: first === 'QR' ? short : long },
    });
    const create = vi.spyOn(fake.client, 'createPixPayment');
    const get = vi.spyOn(fake.client, 'getBookingPaymentStatus');
    const onPaid = vi.fn();
    render(<PixPayment bookingId="booking-1" idempotencyKey="idem-1" holdExpiresAt={fake.current.holdExpiresAt} paymentClient={fake.client} onPaid={onPaid} />);
    await flush();
    expect(screen.getByTestId('pix-countdown').textContent).toBe('0:02');

    await advance(1999);
    expect(screen.getByTestId('pix-copy-paste')).toBeTruthy();
    await advance(1);
    expect(get).not.toHaveBeenCalled();
    expect(screen.queryByTestId('pix-copy-paste')).toBeNull();
    expect(screen.getByText(/verificando pagamento/i)).toBeTruthy();

    fake.setStatus('paid');
    fireEvent.click(screen.getByRole('button', { name: /verificar pagamento/i }));
    await flush();
    expect(onPaid).toHaveBeenCalledTimes(1);
    expect(get.mock.calls.every(([id]) => id === 'booking-1')).toBe(true);
    expect(create.mock.calls).toEqual([['booking-1', 'idem-1']]);
  });

  it.each(['HOLD_EXPIRED', 'BOOKING_NOT_PENDING', null] as const)(
    'keeps verifying an explicit replay when the hold expires before its result (%s)',
    async (code) => {
      const live = createFakePaymentClient({ bookingId: 'booking-1', payment: null, pix: undefined }).current;
      const expired = { ...live, holdExpiresAt: new Date(Date.now() + 1000).toISOString() };
      let complete!: () => void;
      const create = vi.fn(() => new Promise<typeof live>((resolve, reject) => {
        complete = () => code ? reject(new PaymentClientError(code, 'Prazo vencido.')) : resolve(expired);
      }));
      const get = vi.fn().mockResolvedValueOnce(expired).mockResolvedValue({
        ...expired, payment: { status: 'paid', method: 'pix' },
      });
      const onPaid = vi.fn();
      render(<PixPayment bookingId="booking-1" idempotencyKey="idem-1" initialView={expired}
        paymentClient={{ createPixPayment: create, getBookingPaymentStatus: get }}
        onPaid={onPaid} onStartNewBooking={vi.fn()} />);
      await flush();
      expect(create).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: /recuperar pix/i }));
      vi.setSystemTime(Date.now() + 1001);
      complete();
      await flush();

      expect(screen.queryByRole('button', { name: /fazer outra reserva/i })).toBeNull();
      expect(screen.queryByText(/nenhum valor foi cobrado/i)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /verificar pagamento/i }));
      await flush();
      if (!code) {
        fireEvent.click(screen.getByRole('button', { name: /verificar pagamento/i }));
        await flush();
      }
      expect(onPaid).toHaveBeenCalledTimes(1);
      expect(get.mock.calls).toEqual([['booking-1'], ['booking-1']]);
      expect(create.mock.calls).toEqual([['booking-1', 'idem-1']]);
    },
  );

  it('keeps manual verification after a null GET and shows a later definitive failure', async () => {
    const fake = createFakePaymentClient({ bookingId: 'booking-1', payment: null, pix: undefined });
    const expired = { ...fake.current, holdExpiresAt: new Date(Date.now() - 1).toISOString() };
    const create = vi.fn().mockRejectedValue(new PaymentClientError('PAYMENT_ALREADY_ACTIVE', 'Verifique.'));
    const get = vi.fn().mockResolvedValueOnce(expired).mockResolvedValue({
      ...expired, payment: { status: 'failed', method: 'pix' },
    });
    render(<PixPayment bookingId="booking-1" idempotencyKey="idem-1"
      holdExpiresAt={fake.current.holdExpiresAt}
      paymentClient={{ createPixPayment: create, getBookingPaymentStatus: get }}
      onPaid={vi.fn()} onNewAttempt={vi.fn()} onStartNewBooking={vi.fn()} />);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: /verificar pagamento/i }));
    await flush();
    expect(screen.queryByRole('button', { name: /fazer outra reserva/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /verificar pagamento/i }));
    await flush();
    expect(screen.getByRole('button', { name: /fazer outra reserva/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /gerar novo pix/i })).toBeNull();
    expect(create.mock.calls).toEqual([['booking-1', 'idem-1']]);
    expect(get.mock.calls).toEqual([['booking-1'], ['booking-1']]);
  });

  it('client indisponível (NotImplementedPaymentClient): mostra erro seguro, nunca quebra', async () => {
    render(
      <PixPayment
        bookingId="booking-1"
        idempotencyKey="idem-1"
        holdExpiresAt={createFakePaymentClient().current.holdExpiresAt}
        paymentClient={new NotImplementedPaymentClient()}
        onPaid={vi.fn()}
      />,
    );
    await flush();

    expect(screen.getByText(/pagamento pix ainda não está disponível/i)).toBeTruthy();
  });

  it.each(['PAYMENT_PROVIDER_ERROR', 'PAYMENT_SERVICE_UNAVAILABLE', 'NETWORK_ERROR', 'INTERNAL_ERROR'] as const)(
    '%s (resultado incerto): nenhum POST automático; retry explícito usa a MESMA key e recupera a mesma tentativa', async (code) => {
      const fake = createFakePaymentClient({ bookingId: 'booking-1' });
      const paid = { ...fake.current, payment: { status: 'paid', method: 'pix' }, pix: undefined } as const;
      const client = {
        createPixPayment: vi.fn()
          .mockRejectedValueOnce(new PaymentClientError(code, 'Tente novamente.'))
          .mockResolvedValueOnce(paid),
        getBookingPaymentStatus: vi.fn(),
      };
      const onPaid = vi.fn();
      render(<PixPayment bookingId="booking-1" idempotencyKey="idem-1" holdExpiresAt={fake.current.holdExpiresAt} paymentClient={client} onPaid={onPaid} />);
      await flush();

      expect(screen.getByRole('alert').textContent).toBe('Tente novamente.');
      expect(screen.queryByTestId('pix-copy-paste')).toBeNull();
      expect(onPaid).not.toHaveBeenCalled();
      await advance(60_000);
      expect(client.createPixPayment).toHaveBeenCalledTimes(1); // nada automático

      fireEvent.click(screen.getByRole('button', { name: /tentar gerar pix novamente/i }));
      await flush();
      expect(client.createPixPayment.mock.calls).toEqual([['booking-1', 'idem-1'], ['booking-1', 'idem-1']]);
      expect(client.getBookingPaymentStatus).not.toHaveBeenCalled();
      expect(onPaid.mock.calls).toEqual([[paid]]);
    },
  );

  it('verifies an ambiguous create error by GET without replaying the POST', async () => {
    const paid = createFakePaymentClient({ payment: { status: 'paid', method: 'pix' } }).current;
    const client = {
      createPixPayment: vi.fn().mockRejectedValue(new PaymentClientError('NETWORK_ERROR', 'Tente novamente.')),
      getBookingPaymentStatus: vi.fn().mockResolvedValue(paid),
    };
    const onPaid = vi.fn();
    render(<PixPayment bookingId="booking-1" idempotencyKey="idem-1" holdExpiresAt={paid.holdExpiresAt} paymentClient={client} onPaid={onPaid} />);
    await flush();
    expect(client.getBookingPaymentStatus).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /tentar gerar pix novamente/i })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /verificar pagamento/i }));
    await flush();
    expect(client.getBookingPaymentStatus.mock.calls).toEqual([['booking-1']]);
    expect(client.createPixPayment.mock.calls).toEqual([['booking-1', 'idem-1']]);
    expect(onPaid.mock.calls).toEqual([[paid]]);
  });

  it('erro do servidor na criação (ex.: PAYMENT_PROVIDER_NOT_ENABLED) mostra a mensagem segura mapeada', async () => {
    const client = {
      async createPixPayment() {
        const { PaymentClientError } = await import('@/lib/payment-client');
        throw new PaymentClientError('PAYMENT_PROVIDER_NOT_ENABLED', 'Pagamento online ainda não está disponível. Volte em breve.');
      },
      async getBookingPaymentStatus() {
        throw new Error('não deveria ser chamado');
      },
    };

    render(<PixPayment bookingId="booking-1" idempotencyKey="idem-1" holdExpiresAt={createFakePaymentClient().current.holdExpiresAt} paymentClient={client} onPaid={vi.fn()} />);
    await flush();

    expect(screen.getByText(/pagamento online ainda não está disponível/i)).toBeTruthy();
  });
});

/**
 * Achado HIGH do Codex (29/09/2026): o countdown local nunca pode, sozinho,
 * encerrar o fluxo — senão um pagamento feito perto da expiração, com
 * webhook atrasado, some para sempre da tela do cliente.
 */
describe('PixPayment — reconciliação pós-expiração local', () => {
  // Pix expira 5s depois do "agora" → 1º tick (5s) entra em `reconciling`;
  // reconciliação = ticks 10s..125s (24), consulta final = tick 130s.
  const SHORT_PIX = { payload: 'codigo-curto', expirationDate: '2026-09-01T12:00:05Z' };
  const RECONCILE_WINDOW_MS = 24 * 5000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-01T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(pix = SHORT_PIX) {
    const fake = createFakePaymentClient({ pix });
    const getStatus = vi.spyOn(fake.client, 'getBookingPaymentStatus');
    const createPix = vi.spyOn(fake.client, 'createPixPayment');
    const onPaid = vi.fn();
    render(<PixPayment bookingId="booking-1" idempotencyKey="idem-1" holdExpiresAt={fake.current.holdExpiresAt} paymentClient={fake.client} onPaid={onPaid} />);
    return { fake, getStatus, createPix, onPaid };
  }

  it('B: countdown zera ainda pending → entra em reconciliação, não em terminal, e continua consultando', async () => {
    const { getStatus } = setup();
    await flush();

    await advance(5000);
    expect(screen.getByText(/verificando pagamento/i)).toBeTruthy();
    expect(screen.queryByText(/o pix expirou/i)).toBeNull();
    expect(screen.queryByTestId('pix-copy-paste')).toBeNull(); // QR expirado não é mais oferecido

    const callsAtExpiry = getStatus.mock.calls.length;
    await advance(15_000);
    expect(getStatus.mock.calls.length).toBe(callsAtExpiry + 3);
  });

  it('A/C: pago antes da expiração, servidor só confirma paid depois dela → paid vence e chama onPaid uma vez', async () => {
    const { fake, onPaid } = setup();
    await flush();

    await advance(5000); // expirou localmente, servidor ainda pending
    await advance(60_000); // webhook atrasado 1 min
    expect(screen.getByText(/verificando pagamento/i)).toBeTruthy();

    fake.setStatus('paid');
    await advance(5000);

    expect(screen.getByText(/pix recebido/i)).toBeTruthy();
    expect(onPaid).toHaveBeenCalledTimes(1);
    expect(onPaid.mock.calls[0][0].payment.status).toBe('paid');
  });

  it('D + I: servidor confirma failed durante a reconciliação → encerra em failed e para de consultar', async () => {
    const { fake, getStatus } = setup();
    await flush();
    await advance(5000);

    fake.setStatus('failed');
    await advance(5000);
    expect(screen.getByText(/não foi possível confirmar este pagamento/i)).toBeTruthy();

    const calls = getStatus.mock.calls.length;
    await advance(10 * 60_000);
    expect(getStatus.mock.calls.length).toBe(calls);
  });

  it('E + I: janela termina ainda pending → UMA consulta final antes de expired, depois nenhum polling', async () => {
    const { getStatus } = setup();
    await flush();
    await advance(5000); // 1 consulta (pending) → reconciling
    expect(getStatus).toHaveBeenCalledTimes(1);

    await advance(RECONCILE_WINDOW_MS);
    expect(getStatus).toHaveBeenCalledTimes(25);
    expect(screen.getByText(/verificando pagamento/i)).toBeTruthy(); // ainda não terminal

    await advance(5000); // consulta final autoritativa
    expect(getStatus).toHaveBeenCalledTimes(26);
    expect(screen.getByText(/o pix expirou/i)).toBeTruthy();

    await advance(10 * 60_000);
    expect(getStatus).toHaveBeenCalledTimes(26);
  });

  it('E: consulta final devolve paid → mostra confirmação, não expired', async () => {
    const { fake, onPaid } = setup();
    await flush();
    await advance(5000 + RECONCILE_WINDOW_MS);

    fake.setStatus('paid');
    await advance(5000);

    expect(screen.getByText(/pix recebido/i)).toBeTruthy();
    expect(screen.queryByText(/o pix expirou/i)).toBeNull();
    expect(onPaid).toHaveBeenCalledTimes(1);
  });

  it('E: consulta final falha por rede → encerra em expired (sem loop), com "Verificar pagamento" disponível', async () => {
    const { getStatus } = setup();
    await flush();
    await advance(5000 + RECONCILE_WINDOW_MS);

    getStatus.mockRejectedValueOnce(new Error('rede'));
    await advance(5000);

    expect(screen.getByText(/o pix expirou/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: /verificar pagamento/i })).toBeTruthy();
  });

  it('F: relógio do navegador adiantado → reconcilia em vez de encerrar, e paid posterior aparece', async () => {
    // Navegador 20 min adiantado: o Pix (válido no servidor) já parece vencido no primeiro render.
    vi.setSystemTime(new Date('2026-09-01T12:20:00Z'));
    const { fake, onPaid } = setup({ payload: 'x', expirationDate: '2026-09-01T12:15:00Z' });
    await flush();

    expect(screen.getByText(/verificando pagamento/i)).toBeTruthy();
    expect(screen.queryByText(/o pix expirou/i)).toBeNull();

    await advance(30_000);
    fake.setStatus('paid');
    await advance(5000);

    expect(screen.getByText(/pix recebido/i)).toBeTruthy();
    expect(onPaid).toHaveBeenCalledTimes(1);
  });

  it('G: "Verificar pagamento" só consulta status (GET) — nunca cria booking/cobrança/Pix — e recupera paid tardio após expired', async () => {
    const { fake, getStatus, createPix, onPaid } = setup();
    await flush();
    await advance(5000 + RECONCILE_WINDOW_MS + 5000);
    expect(screen.getByText(/o pix expirou/i)).toBeTruthy();

    const callsBefore = getStatus.mock.calls.length;
    fake.setStatus('paid');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /verificar pagamento/i }));
    });
    await flush();

    expect(getStatus.mock.calls.length).toBe(callsBefore + 1);
    expect(createPix).toHaveBeenCalledTimes(1); // só a criação original
    expect(screen.getByText(/pix recebido/i)).toBeTruthy();
    expect(onPaid).toHaveBeenCalledTimes(1);
  });

  it('G: "Verificar pagamento" ignora clique repetido enquanto consulta; ainda pending mostra aviso', async () => {
    const { getStatus } = setup();
    await flush();
    await advance(5000);

    let release: () => void = () => {};
    getStatus.mockImplementationOnce(
      (id) =>
        new Promise((resolve) => {
          release = () => resolve(createFakePaymentClient({ bookingId: id }).current);
        }),
    );
    const callsBefore = getStatus.mock.calls.length;
    const button = screen.getByRole('button', { name: /verificar pagamento/i });
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(button);
      fireEvent.click(button);
    });
    expect(getStatus.mock.calls.length).toBe(callsBefore + 1);
    expect((screen.getByRole('button', { name: /verificando/i }) as HTMLButtonElement).disabled).toBe(true);

    await act(async () => {
      release();
    });
    await flush();
    expect(screen.getByTestId('pix-check-message').textContent).toMatch(/ainda não foi confirmado/i);
  });

  it('H: erro de rede no "Verificar pagamento" não perde o bookingId — nova verificação usa o mesmo id e recupera paid', async () => {
    const { fake, getStatus, onPaid } = setup();
    await flush();
    await advance(5000);

    getStatus.mockRejectedValueOnce(new PaymentClientError('NETWORK_ERROR', 'Sem conexão.'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /verificar pagamento/i }));
    });
    await flush();
    expect(screen.getByTestId('pix-check-message').textContent).toBe('Sem conexão.');

    fake.setStatus('paid');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /verificar pagamento/i }));
    });
    await flush();

    expect(screen.getByText(/pix recebido/i)).toBeTruthy();
    expect(onPaid).toHaveBeenCalledTimes(1);
    expect(getStatus.mock.calls.every(([id]) => id === 'booking-1')).toBe(true);
  });
});
