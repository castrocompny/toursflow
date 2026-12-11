import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BookingRequestInput } from '@/types/booking';
import { BookingApiError } from './booking-errors';
import { getBookingErrorMessage } from './booking-error-messages';
import { createNauticFlowBooking } from './nauticflow-bookings';

const input: BookingRequestInput = {
  departureId: '9c858901-8a57-4791-81fe-4c455b099bc9',
  quantity: 2,
  customer: { name: 'Turista Teste', email: 'turista@example.com', phone: '+55 22 99999-0000' },
};

const IDEMPOTENCY_KEY = 'b1f4a6c2-2222-4444-8888-0123456789ab';
const CLIENT_KEY = 'a'.repeat(64);

function jsonResponse(body: unknown, init: { status: number; headers?: Record<string, string> }) {
  return new Response(JSON.stringify(body), {
    status: init.status,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
}

describe('createNauticFlowBooking', () => {
  beforeEach(() => {
    vi.stubEnv('NAUTICFLOW_API_URL', 'https://nauticflow.exemplo.test');
    vi.stubEnv('TOURSFLOW_API_SECRET', 'segredo-de-teste-nao-real');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('falha com INTERNAL_ERROR (sem chamar fetch) quando TOURSFLOW_API_SECRET está ausente', async () => {
    vi.stubEnv('TOURSFLOW_API_SECRET', '');
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await expect(createNauticFlowBooking(input, IDEMPOTENCY_KEY, CLIENT_KEY)).rejects.toMatchObject({
      status: 500,
      code: 'INTERNAL_ERROR',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('falha com INTERNAL_ERROR quando NAUTICFLOW_API_URL está ausente', async () => {
    vi.stubEnv('NAUTICFLOW_API_URL', '');
    await expect(createNauticFlowBooking(input, IDEMPOTENCY_KEY, CLIENT_KEY)).rejects.toMatchObject({
      status: 500,
      code: 'INTERNAL_ERROR',
    });
  });

  it('monta a URL correta, envia o whitelist e nunca expõe o segredo na resposta', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit = {};
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        capturedUrl = String(url);
        capturedInit = init;
        return jsonResponse(
          {
            data: {
              bookingId: 'booking-1',
              status: 'pendente',
              holdExpiresAt: '2026-09-01T12:15:00Z',
              tour: { slug: 'teste', name: 'Teste' },
              departure: { id: input.departureId, departsAt: '2026-09-01T12:00:00Z' },
              quantity: 2,
              priceType: 'por_pessoa',
              priceCents: 15000,
              totalCents: 30000,
              currency: 'BRL',
            },
          },
          { status: 201 },
        );
      }),
    );

    const result = await createNauticFlowBooking(input, IDEMPOTENCY_KEY, CLIENT_KEY);

    expect(capturedUrl).toBe('https://nauticflow.exemplo.test/api/marketplace/bookings');
    const headers = capturedInit.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer segredo-de-teste-nao-real');
    expect(headers['Idempotency-Key']).toBe(IDEMPOTENCY_KEY);
    expect(headers['X-ToursFlow-Client-Key']).toBe(CLIENT_KEY);
    const sentBody = JSON.parse(String(capturedInit.body));
    expect(sentBody).toEqual({
      departureId: input.departureId,
      quantity: 2,
      customer: input.customer,
      marketplacePolicy: expect.objectContaining({ id: 'toursflow-standard', version: '2026-10' }),
    });

    expect(result.status).toBe(201);
    expect(result.replayed).toBe(false);
    expect(result.data.bookingId).toBe('booking-1');
    // A resposta nunca deve conter o segredo em nenhum campo.
    expect(JSON.stringify(result)).not.toContain('segredo-de-teste-nao-real');
  });

  describe('marketplacePolicy (contrato NauticFlow §12)', () => {
    type SentBody = { marketplacePolicy?: Record<string, unknown> };

    function stubCreated(captured: { bodies: SentBody[]; keys: string[] }) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init: RequestInit) => {
          captured.bodies.push(JSON.parse(String(init.body)) as SentBody);
          captured.keys.push((init.headers as Record<string, string>)['Idempotency-Key']);
          return jsonResponse({ data: { bookingId: 'booking-1', status: 'pendente' } }, { status: 201 });
        }),
      );
    }

    /** Limites do §12, medidos em code points depois do trim. */
    function codePoints(value: unknown): number {
      return typeof value === 'string' ? [...value.trim()].length : -1;
    }

    it('envia a política oficial do marketplace, definida no servidor e dentro dos limites do contrato', async () => {
      const captured = { bodies: [] as SentBody[], keys: [] as string[] };
      stubCreated(captured);

      await createNauticFlowBooking(input, IDEMPOTENCY_KEY, CLIENT_KEY);

      const policy = captured.bodies[0].marketplacePolicy;
      expect(policy).toMatchObject({ id: 'toursflow-standard', version: '2026-10', title: 'Cancelamento e reembolso' });
      expect(Object.keys(policy ?? {}).sort()).toEqual(['id', 'summary', 'terms', 'title', 'version']);
      expect(codePoints(policy?.id)).toBeGreaterThan(0);
      expect(codePoints(policy?.id)).toBeLessThanOrEqual(100);
      expect(codePoints(policy?.version)).toBeGreaterThan(0);
      expect(codePoints(policy?.version)).toBeLessThanOrEqual(50);
      expect(codePoints(policy?.title)).toBeGreaterThan(0);
      expect(codePoints(policy?.title)).toBeLessThanOrEqual(200);
      expect(codePoints(policy?.summary)).toBeGreaterThan(0);
      expect(codePoints(policy?.summary)).toBeLessThanOrEqual(2000);
      const terms = policy?.terms as unknown[];
      expect(Array.isArray(terms)).toBe(true);
      expect(terms.length).toBeGreaterThanOrEqual(1);
      expect(terms.length).toBeLessThanOrEqual(20);
      for (const term of terms) {
        expect(codePoints(term)).toBeGreaterThan(0);
        expect(codePoints(term)).toBeLessThanOrEqual(1000);
      }
    });

    it('ignora qualquer marketplacePolicy que chegue junto do input do navegador', async () => {
      const captured = { bodies: [] as SentBody[], keys: [] as string[] };
      stubCreated(captured);
      const forged = {
        ...input,
        marketplacePolicy: { id: 'forjada', version: '1', title: 'x', summary: 'Reembolso total sempre', terms: ['forjado'] },
      } as unknown as BookingRequestInput;

      await createNauticFlowBooking(forged, IDEMPOTENCY_KEY, CLIENT_KEY);

      const sent = JSON.stringify(captured.bodies[0]);
      expect(captured.bodies[0].marketplacePolicy).toMatchObject({ id: 'toursflow-standard', version: '2026-10' });
      expect(sent).not.toContain('forjad');
      expect(sent).not.toContain('Reembolso total sempre');
    });

    it('repetição com a mesma Idempotency-Key envia a mesma chave e a mesma política', async () => {
      const captured = { bodies: [] as SentBody[], keys: [] as string[] };
      stubCreated(captured);

      await createNauticFlowBooking(input, IDEMPOTENCY_KEY, CLIENT_KEY);
      await createNauticFlowBooking(input, IDEMPOTENCY_KEY, CLIENT_KEY);

      expect(captured.keys).toEqual([IDEMPOTENCY_KEY, IDEMPOTENCY_KEY]);
      expect(captured.bodies[0].marketplacePolicy).toBeDefined();
      expect(captured.bodies[1].marketplacePolicy).toEqual(captured.bodies[0].marketplacePolicy);
    });
  });

  it('trata URL com barra final sem duplicar a barra', async () => {
    vi.stubEnv('NAUTICFLOW_API_URL', 'https://nauticflow.exemplo.test/');
    let capturedUrl = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        capturedUrl = String(url);
        return jsonResponse({ data: { bookingId: 'x' } }, { status: 201 });
      }),
    );
    await createNauticFlowBooking(input, IDEMPOTENCY_KEY, CLIENT_KEY).catch(() => {});
    expect(capturedUrl).toBe('https://nauticflow.exemplo.test/api/marketplace/bookings');
  });

  it('replay: status 200 + Idempotency-Replayed: true é preservado', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          { data: { bookingId: 'booking-1', status: 'pendente' } },
          { status: 200, headers: { 'idempotency-replayed': 'true' } },
        ),
      ),
    );
    const result = await createNauticFlowBooking(input, IDEMPOTENCY_KEY, CLIENT_KEY);
    expect(result.status).toBe(200);
    expect(result.replayed).toBe(true);
  });

  it('preserva status 409 + code INSUFFICIENT_CAPACITY', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({ error: { code: 'INSUFFICIENT_CAPACITY', message: 'Sem vagas suficientes.' } }, { status: 409 }),
      ),
    );
    await expect(createNauticFlowBooking(input, IDEMPOTENCY_KEY, CLIENT_KEY)).rejects.toMatchObject({
      status: 409,
      code: 'INSUFFICIENT_CAPACITY',
    });
  });

  it('preserva status 409 + code MARKETPLACE_POLICY_CONFLICT, com a mensagem curada, sem repetir o POST', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse({ error: { code: 'MARKETPLACE_POLICY_CONFLICT', message: 'texto bruto do NauticFlow' } }, { status: 409 }),
    );
    vi.stubGlobal('fetch', fetchSpy);

    await expect(createNauticFlowBooking(input, IDEMPOTENCY_KEY, CLIENT_KEY)).rejects.toMatchObject({
      status: 409,
      code: 'MARKETPLACE_POLICY_CONFLICT',
      message: 'Já existe uma reserva ligada a esta tentativa. Fale com o suporte para verificar o status antes de tentar novamente.',
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('preserva status 409 + code IDEMPOTENCY_CONFLICT', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({ error: { code: 'IDEMPOTENCY_CONFLICT', message: 'Conflito de idempotência.' } }, { status: 409 }),
      ),
    );
    await expect(createNauticFlowBooking(input, IDEMPOTENCY_KEY, CLIENT_KEY)).rejects.toMatchObject({
      status: 409,
      code: 'IDEMPOTENCY_CONFLICT',
    });
  });

  it('preserva status 422 + code PRICE_TYPE_NOT_SELLABLE', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          { error: { code: 'PRICE_TYPE_NOT_SELLABLE', message: 'Tipo de preço não vendável.' } },
          { status: 422 },
        ),
      ),
    );
    await expect(createNauticFlowBooking(input, IDEMPOTENCY_KEY, CLIENT_KEY)).rejects.toMatchObject({
      status: 422,
      code: 'PRICE_TYPE_NOT_SELLABLE',
    });
  });

  it('falha de rede (fetch rejeita) vira BOOKING_SERVICE_UNAVAILABLE, nunca sucesso mockado', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('getaddrinfo ENOTFOUND');
      }),
    );
    await expect(createNauticFlowBooking(input, IDEMPOTENCY_KEY, CLIENT_KEY)).rejects.toMatchObject({
      status: 503,
      code: 'BOOKING_SERVICE_UNAVAILABLE',
    });
  });

  it('timeout (AbortError) vira BOOKING_SERVICE_UNAVAILABLE', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const error = new Error('The operation was aborted');
        error.name = 'AbortError';
        throw error;
      }),
    );
    await expect(createNauticFlowBooking(input, IDEMPOTENCY_KEY, CLIENT_KEY)).rejects.toBeInstanceOf(BookingApiError);
    await expect(createNauticFlowBooking(input, IDEMPOTENCY_KEY, CLIENT_KEY)).rejects.toMatchObject({
      status: 503,
      code: 'BOOKING_SERVICE_UNAVAILABLE',
    });
  });

  it('preserva status 429 + code RATE_LIMITED', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({ error: { code: 'RATE_LIMITED', message: 'Muitas tentativas, tente novamente mais tarde.' } }, { status: 429 }),
      ),
    );
    await expect(createNauticFlowBooking(input, IDEMPOTENCY_KEY, CLIENT_KEY)).rejects.toMatchObject({
      status: 429,
      code: 'RATE_LIMITED',
    });
  });

  it('código de erro desconhecido do upstream cai em INTERNAL_ERROR, não quebra', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ error: { code: 'ALGO_NOVO_NUNCA_VISTO' } }, { status: 500 })),
    );
    await expect(createNauticFlowBooking(input, IDEMPOTENCY_KEY, CLIENT_KEY)).rejects.toMatchObject({
      status: 500,
      code: 'INTERNAL_ERROR',
    });
  });

  it('achado de auditoria corrigido: mensagem arbitrária do upstream (code conhecido) NUNCA chega ao navegador — só a mensagem local curada', async () => {
    const upstreamSecretLookingMessage = 'INTERNAL DATABASE PASSWORD abc123';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({ error: { code: 'INSUFFICIENT_CAPACITY', message: upstreamSecretLookingMessage } }, { status: 409 }),
      ),
    );
    await expect(createNauticFlowBooking(input, IDEMPOTENCY_KEY, CLIENT_KEY)).rejects.toMatchObject({
      status: 409,
      code: 'INSUFFICIENT_CAPACITY',
      message: getBookingErrorMessage('INSUFFICIENT_CAPACITY'),
    });
    try {
      await createNauticFlowBooking(input, IDEMPOTENCY_KEY, CLIENT_KEY);
    } catch (error) {
      expect((error as BookingApiError).message).not.toContain(upstreamSecretLookingMessage);
      expect((error as BookingApiError).message).not.toContain('PASSWORD');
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
    await expect(createNauticFlowBooking(input, IDEMPOTENCY_KEY, CLIENT_KEY)).rejects.toMatchObject({
      status: 500,
      code: 'INTERNAL_ERROR',
      message: getBookingErrorMessage('INTERNAL_ERROR'),
    });
    try {
      await createNauticFlowBooking(input, IDEMPOTENCY_KEY, CLIENT_KEY);
    } catch (error) {
      expect((error as BookingApiError).message).not.toContain(upstreamSecretLookingMessage);
    }
  });
});
