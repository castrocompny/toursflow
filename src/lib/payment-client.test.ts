import { afterEach, describe, expect, it, vi } from 'vitest';
import { NotImplementedPaymentClient, PaymentClientError, PaymentNotAvailableError, ToursFlowPaymentClient } from './payment-client';

describe('NotImplementedPaymentClient', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('createPixPayment sempre rejeita com PaymentNotAvailableError, nunca chama rede', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const client = new NotImplementedPaymentClient();
    await expect(client.createPixPayment('booking-1', 'idem-1')).rejects.toBeInstanceOf(PaymentNotAvailableError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('getBookingPaymentStatus sempre rejeita com PaymentNotAvailableError, nunca chama rede', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const client = new NotImplementedPaymentClient();
    await expect(client.getBookingPaymentStatus('booking-1')).rejects.toBeInstanceOf(PaymentNotAvailableError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('ToursFlowPaymentClient', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const successView = {
    bookingId: 'bk-1',
    bookingStatus: 'pending',
    holdExpiresAt: '2026-09-01T12:15:00Z',
    quantity: 1,
    priceCents: 15000,
    totalCents: 15000,
    payment: { status: 'pending', method: 'pix' },
    pix: { payload: 'codigo', expirationDate: '2026-09-01T12:15:00Z' },
  };

  function mockFetch(response: { ok: boolean; status: number; body: unknown }) {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: response.ok, status: response.status, json: async () => response.body });
    vi.stubGlobal('fetch', fetchSpy);
    return fetchSpy;
  }

  /** Tentativa crua do POST do NauticFlow — nunca deve chegar ao navegador. */
  const rawAttempt = { paymentId: 'payment-1', status: 'pending', paymentMethod: 'pix', amountCents: 15000, currency: 'BRL', pix: { ...successView.pix, encodedImage: 'imagem-teste' } };

  it('createPixPayment chama POST /api/bookings/{id}/payment com Idempotency-Key e paymentMethod:pix, nunca amount, e devolve a view', async () => {
    const fetchSpy = mockFetch({ ok: true, status: 201, body: { data: successView } });
    const client = new ToursFlowPaymentClient();

    const result = await client.createPixPayment('bk-1', 'idem-1');

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('/api/bookings/bk-1/payment');
    expect(init.method).toBe('POST');
    expect(init.headers['Idempotency-Key']).toBe('idem-1');
    const sentBody = JSON.parse(init.body);
    expect(sentBody).toEqual({ paymentMethod: 'pix' });
    expect(sentBody).not.toHaveProperty('amount');
    expect(result).toEqual(successView);
  });

  it('rejeita a tentativa crua no POST (não é a view) com código de resultado incerto', async () => {
    mockFetch({ ok: true, status: 201, body: { data: rawAttempt } });
    await expect(new ToursFlowPaymentClient().createPixPayment('bk-1', 'idem-1')).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  it('aceita pix.expirationDate null na view', async () => {
    const view = { ...successView, pix: { payload: 'codigo', expirationDate: null } };
    mockFetch({ ok: true, status: 201, body: { data: view } });
    await expect(new ToursFlowPaymentClient().createPixPayment('bk-1', 'idem-1')).resolves.toEqual(view);
  });

  it('aceita view sem tentativa (payment null, sem pix) no GET', async () => {
    const view = { ...successView, payment: null, pix: undefined };
    mockFetch({ ok: true, status: 200, body: { data: view } });
    await expect(new ToursFlowPaymentClient().getBookingPaymentStatus('bk-1')).resolves.toEqual(view);
  });

  it.each([
    ['bookingId de outra reserva', { ...successView, bookingId: 'bk-2' }],
    ['status de pagamento desconhecido', { ...successView, payment: { status: 'manual_review', method: 'pix' } }],
    ['totalCents não inteiro', { ...successView, totalCents: 150.5 }],
    ['holdExpiresAt inválido', { ...successView, holdExpiresAt: 'amanhã' }],
    ['pix sem payload', { ...successView, pix: { payload: '', expirationDate: null } }],
    ['impossible hold with null Pix expiry', { ...successView, holdExpiresAt: '2099-02-30T12:00:00Z', pix: { ...successView.pix, expirationDate: null } }],
    ['impossible Pix expiry', { ...successView, pix: { ...successView.pix, expirationDate: '2099-02-30T12:00:00Z' } }],
    ['out-of-range time', { ...successView, holdExpiresAt: '2099-03-01T24:00:00Z' }],
    ['out-of-range offset', { ...successView, holdExpiresAt: '2099-03-01T12:00:00+24:00' }],
    ['expirationDate inválida', { ...successView, pix: { payload: 'x', expirationDate: 'logo' } }],
    ['corpo sem data', undefined],
  ])('validação estrita: %s vira INTERNAL_ERROR no POST e no GET', async (_label, data) => {
    mockFetch({ ok: true, status: 200, body: { data } });
    const client = new ToursFlowPaymentClient();
    await expect(client.createPixPayment('bk-1', 'idem-1')).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    await expect(client.getBookingPaymentStatus('bk-1')).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  it('getBookingPaymentStatus chama GET /api/bookings/{id}/payment', async () => {
    const fetchSpy = mockFetch({ ok: true, status: 200, body: { data: successView } });
    const client = new ToursFlowPaymentClient();

    await client.getBookingPaymentStatus('bk-1');

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('/api/bookings/bk-1/payment');
    expect(init.method).toBe('GET');
  });

  it('erro do servidor vira PaymentClientError com o code preservado e mensagem segura', async () => {
    mockFetch({ ok: false, status: 409, body: { error: { code: 'PAYMENT_ALREADY_ACTIVE', message: 'raw interno' } } });
    const client = new ToursFlowPaymentClient();

    await expect(client.createPixPayment('bk-1', 'idem-1')).rejects.toMatchObject({
      name: 'PaymentClientError',
      code: 'PAYMENT_ALREADY_ACTIVE',
    });
  });

  it('código de erro desconhecido cai em INTERNAL_ERROR, nunca lança erro não tratado', async () => {
    mockFetch({ ok: false, status: 500, body: { error: { code: 'ALGO_NUNCA_VISTO' } } });
    const client = new ToursFlowPaymentClient();

    await expect(client.createPixPayment('bk-1', 'idem-1')).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  it('fetch rejeita (rede) -> PaymentClientError NETWORK_ERROR', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    const client = new ToursFlowPaymentClient();

    await expect(client.getBookingPaymentStatus('bk-1')).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  });
});
