import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PaymentApiError } from './payment-errors';
import { getPaymentErrorMessage } from './payment-error-messages';
import { createNauticFlowPayment, getNauticFlowBookingStatus, mergePaymentAttemptIntoView } from './nauticflow-payments';
import type { NauticFlowBookingPaymentView, NauticFlowPaymentAttempt } from '@/types/payment';

const BOOKING_ID = '9c858901-8a57-4791-81fe-4c455b099bc9';
const IDEMPOTENCY_KEY = 'b1f4a6c2-2222-4444-8888-0123456789ab';
const CLIENT_KEY = 'a'.repeat(64);

function jsonResponse(body: unknown, init: { status: number; headers?: Record<string, string> }) {
  return new Response(JSON.stringify(body), {
    status: init.status,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
}

describe('nauticflow-payments', () => {
  beforeEach(() => {
    vi.stubEnv('NAUTICFLOW_API_URL', 'https://nauticflow.exemplo.test');
    vi.stubEnv('TOURSFLOW_API_SECRET', 'segredo-de-teste-nao-real');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('createNauticFlowPayment: falha com INTERNAL_ERROR (sem chamar fetch) quando config ausente', async () => {
    vi.stubEnv('TOURSFLOW_API_SECRET', '');
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await expect(createNauticFlowPayment(BOOKING_ID, IDEMPOTENCY_KEY, CLIENT_KEY)).rejects.toMatchObject({
      status: 500,
      code: 'INTERNAL_ERROR',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('createNauticFlowPayment: monta URL/headers/body corretos e nunca expõe o segredo na resposta', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit = {};
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        capturedUrl = String(url);
        capturedInit = init;
        return jsonResponse(
          { data: { paymentId: 'pay-1', status: 'pending', paymentMethod: 'pix', amountCents: 15000, currency: 'BRL' } },
          { data: { paymentId: 'payment-1', status: 'pending', paymentMethod: 'pix', amountCents: 15000, currency: 'BRL' } },
          { status: 201 },
        );
      }),
    );

    const result = await createNauticFlowPayment(BOOKING_ID, IDEMPOTENCY_KEY, CLIENT_KEY);

    expect(capturedUrl).toBe(`https://nauticflow.exemplo.test/api/marketplace/bookings/${BOOKING_ID}/payment`);
    const headers = capturedInit.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer segredo-de-teste-nao-real');
    expect(headers['Idempotency-Key']).toBe(IDEMPOTENCY_KEY);
    expect(headers['X-ToursFlow-Client-Key']).toBe(CLIENT_KEY);
    expect(JSON.parse(String(capturedInit.body))).toEqual({ paymentMethod: 'pix' });
    expect(result.paymentId).toBe('pay-1');
    expect(result).toEqual({ paymentId: 'payment-1', status: 'pending', paymentMethod: 'pix', amountCents: 15000, currency: 'BRL' });
    expect(JSON.stringify(result)).not.toContain('segredo-de-teste-nao-real');
  });

  it('getNauticFlowBookingStatus: GET sem Idempotency-Key, mesmo client-key', async () => {
    let capturedInit: RequestInit = {};
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        capturedInit = init;
        return jsonResponse({ data: { bookingId: BOOKING_ID, bookingStatus: 'pending', holdExpiresAt: '2026-09-01T12:15:00Z', quantity: 1, priceCents: 15000, totalCents: 15000, payment: { status: 'paid', method: 'pix' } } }, { status: 200 });
      }),
    );

    await getNauticFlowBookingStatus(BOOKING_ID, CLIENT_KEY);

    expect(capturedInit.method).toBe('GET');
    expect((capturedInit.headers as Record<string, string>)['Idempotency-Key']).toBeUndefined();
    expect((capturedInit.headers as Record<string, string>)['X-ToursFlow-Client-Key']).toBe(CLIENT_KEY);
  });

  it.each(['cabeçalhos', 'corpo 201', 'corpo 502'] as const)('interrompe %s aos 55 s, sem novo POST', async (stage) => {
    vi.useFakeTimers();
    const fetchSpy = vi.fn((_url: string, init: RequestInit) => {
      const signal = init.signal!;
      if (stage === 'cabeçalhos') {
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      // Entrega cabeçalhos perto do prazo e deixa o JSON incompleto até o abort.
      const stream = new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(new TextEncoder().encode('{"data":'));
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
      } });
      return new Promise<Response>((resolve) => setTimeout(() => resolve(new Response(stream, {
        status: stage === 'corpo 201' ? 201 : 502,
        headers: { 'content-type': 'application/json' },
      })), 54_500));
    });
    vi.stubGlobal('fetch', fetchSpy);
    const settled = vi.fn();
    void createNauticFlowPayment(BOOKING_ID, IDEMPOTENCY_KEY, CLIENT_KEY).then(
      (value) => settled({ value }), (error) => settled({ error }),
    );

    await vi.advanceTimersByTimeAsync(54_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled.mock.calls).toEqual([[{ error: expect.objectContaining({ status: 503, code: 'PAYMENT_SERVICE_UNAVAILABLE' }) }]]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0][1].signal?.aborted).toBe(true);
    expect((fetchSpy.mock.calls[0][1].headers as Record<string, string>)['Idempotency-Key']).toBe(IDEMPOTENCY_KEY);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('obtém o pagamento e o QR se toda a resposta do POST chegar após 8 s, mas antes de 55 s', async () => {
    vi.useFakeTimers();
    const data = { paymentId: 'payment-1', status: 'pending', paymentMethod: 'pix', amountCents: 15000, currency: 'BRL', pix: { encodedImage: 'img-de-teste', payload: 'pix-de-teste', expirationDate: null } };
    const fetchSpy = vi.fn((_url: string, { signal }: RequestInit) => new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(jsonResponse({ data }, { status: 201 })), 47_600);
      signal!.addEventListener('abort', () => { clearTimeout(timer); reject(signal!.reason); }, { once: true });
    }));
    vi.stubGlobal('fetch', fetchSpy);
    const settled = vi.fn();
    void createNauticFlowPayment(BOOKING_ID, IDEMPOTENCY_KEY, CLIENT_KEY).then(
      (value) => settled({ value }), (error) => settled({ error }),
    );

    await vi.advanceTimersByTimeAsync(8_000);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(39_600);
    expect(settled.mock.calls).toEqual([[{ value: data }]]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('consulta o status com o prazo total de 8 s, inclusive se o corpo ficar incompleto', async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.fn(async (_url: string, { signal }: RequestInit) => new Response(
      new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(new TextEncoder().encode('{"data":'));
        signal!.addEventListener('abort', () => controller.error(signal!.reason), { once: true });
      } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchSpy);
    const settled = vi.fn();
    void getNauticFlowBookingStatus(BOOKING_ID, CLIENT_KEY).then(
      (value) => settled({ value }), (error) => settled({ error }),
    );

    await vi.advanceTimersByTimeAsync(7_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled.mock.calls).toEqual([[{ error: expect.objectContaining({ status: 503, code: 'PAYMENT_SERVICE_UNAVAILABLE' }) }]]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0][1].method).toBe('GET');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('falha de rede (fetch rejeita) vira PAYMENT_SERVICE_UNAVAILABLE, nunca sucesso mockado', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('getaddrinfo ENOTFOUND');
      }),
    );
    await expect(createNauticFlowPayment(BOOKING_ID, IDEMPOTENCY_KEY, CLIENT_KEY)).rejects.toMatchObject({
      status: 503,
      code: 'PAYMENT_SERVICE_UNAVAILABLE',
    });
  });

  it('código de erro desconhecido do upstream cai em INTERNAL_ERROR, não quebra', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ error: { code: 'ALGO_NOVO_NUNCA_VISTO' } }, { status: 500 })),
    );
    await expect(createNauticFlowPayment(BOOKING_ID, IDEMPOTENCY_KEY, CLIENT_KEY)).rejects.toMatchObject({
      status: 500,
      code: 'INTERNAL_ERROR',
    });
  });

  it('achado de auditoria corrigido: mensagem arbitrária do upstream (code conhecido) NUNCA chega ao navegador — só a mensagem local curada', async () => {
    const upstreamSecretLookingMessage = 'INTERNAL DATABASE PASSWORD abc123';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({ error: { code: 'PAYMENT_ALREADY_ACTIVE', message: upstreamSecretLookingMessage } }, { status: 409 }),
      ),
    );
    await expect(createNauticFlowPayment(BOOKING_ID, IDEMPOTENCY_KEY, CLIENT_KEY)).rejects.toMatchObject({
      status: 409,
      code: 'PAYMENT_ALREADY_ACTIVE',
      message: getPaymentErrorMessage('PAYMENT_ALREADY_ACTIVE'),
    });
    try {
      await createNauticFlowPayment(BOOKING_ID, IDEMPOTENCY_KEY, CLIENT_KEY);
    } catch (error) {
      expect((error as PaymentApiError).message).not.toContain(upstreamSecretLookingMessage);
      expect((error as PaymentApiError).message).not.toContain('PASSWORD');
    }
  });

  it('achado de auditoria corrigido: código desconhecido + mensagem arbitrária do upstream vira INTERNAL_ERROR com mensagem genérica segura, nunca o texto arbitrário', async () => {
    const upstreamSecretLookingMessage = 'INTERNAL DATABASE PASSWORD abc123';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({ error: { code: 'ALGO_NUNCA_VISTO', message: upstreamSecretLookingMessage } }, { status: 500 }),
      ),
    );
    await expect(getNauticFlowBookingStatus(BOOKING_ID, CLIENT_KEY)).rejects.toMatchObject({
      status: 500,
      code: 'INTERNAL_ERROR',
      message: getPaymentErrorMessage('INTERNAL_ERROR'),
    });
    try {
      await getNauticFlowBookingStatus(BOOKING_ID, CLIENT_KEY);
    } catch (error) {
      expect((error as PaymentApiError).message).not.toContain(upstreamSecretLookingMessage);
    }
  });
});

describe('mergePaymentAttemptIntoView', () => {
  const NOW = new Date('2026-09-01T12:00:00Z').getTime();
  const attempt: NauticFlowPaymentAttempt = {
    paymentId: 'pay-1',
    status: 'pending',
    paymentMethod: 'pix',
    amountCents: 15000,
    currency: 'BRL',
    pix: { payload: 'pix-da-tentativa', expirationDate: '2026-09-01T12:15:00Z' },
  };
  const view: NauticFlowBookingPaymentView = {
    bookingId: 'b-1',
    bookingStatus: 'pendente',
    holdExpiresAt: '2026-09-01T12:15:00Z',
    quantity: 1,
    priceCents: 15000,
    totalCents: 15000,
    payment: { status: 'pending', method: 'pix' },
  };

  it('status/valores vêm sempre do GET', () => {
    const merged = mergePaymentAttemptIntoView({ ...attempt, status: 'pending' }, { ...view, payment: { status: 'paid', method: 'pix' } }, NOW);
    expect(merged.payment?.status).toBe('paid');
    expect(merged.totalCents).toBe(15000);
  });

  it('Pix do GET tem prioridade sobre o da tentativa', () => {
    const merged = mergePaymentAttemptIntoView(attempt, { ...view, pix: { payload: 'pix-do-get', expirationDate: '2026-09-01T12:15:00Z' } }, NOW);
    expect(merged.pix?.payload).toBe('pix-do-get');
  });

  it('GET sem QR, pending e hold válido: usa o Pix da tentativa', () => {
    expect(mergePaymentAttemptIntoView(attempt, view, NOW).pix?.payload).toBe('pix-da-tentativa');
  });

  it('nunca reexibe o Pix da tentativa com hold vencido ou pagamento fora de pending', () => {
    expect(mergePaymentAttemptIntoView(attempt, view, new Date('2026-09-01T12:16:00Z').getTime()).pix).toBeUndefined();
    expect(mergePaymentAttemptIntoView(attempt, { ...view, payment: { status: 'failed', method: 'pix' } }, NOW).pix).toBeUndefined();
  });

  it('GET ainda sem payment: usa o status da tentativa', () => {
    expect(mergePaymentAttemptIntoView(attempt, { ...view, payment: null }, NOW).payment).toEqual({ status: 'pending', method: 'pix' });
  });
});

