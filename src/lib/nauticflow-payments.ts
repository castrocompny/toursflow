import 'server-only';
import type { NauticFlowBookingPaymentView, NauticFlowPaymentAttempt } from '@/types/payment';
import type { NauticFlowBookingPaymentView, NauticFlowPaymentCreation } from '@/types/payment';
import { PaymentApiError, isKnownPaymentErrorCode } from './payment-errors';
import { getPaymentErrorMessage } from './payment-error-messages';

/**
 * Único ponto que fala com o payment endpoint do NauticFlow. Lê
 * `TOURSFLOW_API_SECRET` — por isso `import 'server-only'` no topo,
 * mesmo padrão de `nauticflow-bookings.ts`.
 *
 * Nunca envia `amount`: o NauticFlow sempre recalcula o valor a partir da
 * reserva (`bookingId`) — o ToursFlow não é e nunca foi autoridade de
 * preço. Nunca faz fallback para sucesso simulado.
 */

const TIMEOUT_MS = 8000;

interface NauticFlowPaymentSuccessEnvelope<T> {
  data: T;
}
const PIX_CREATION_TIMEOUT_MS = 55_000;
const PAYMENT_STATUS_TIMEOUT_MS = 8_000;

interface NauticFlowPaymentErrorEnvelope {
  error?: { code?: string };
}

async function callNauticFlow<T>(
  method: 'GET' | 'POST',
  url: string,
  secret: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<T> {
  const controller = new AbortController();
  const timeoutMs = method === 'POST' ? PIX_CREATION_TIMEOUT_MS : PAYMENT_STATUS_TIMEOUT_MS;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  let responseBody: unknown = null;
  try {
    response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${secret}`,
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal,
      cache: 'no-store',
    });
    // O mesmo prazo cobre tanto a espera pelos cabeçalhos quanto a leitura do JSON.
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      responseBody = await response.json();
    }
  } catch (error) {
    throw new PaymentApiError(
      503,
      'PAYMENT_SERVICE_UNAVAILABLE',
      'Não foi possível se comunicar com o serviço de pagamento agora.',
      { cause: error },
    );
  } finally {
    clearTimeout(timeout);
  }

  if (!response.ok) {
    const errorBody = (responseBody ?? {}) as NauticFlowPaymentErrorEnvelope;
    const code = isKnownPaymentErrorCode(errorBody.error?.code) ? errorBody.error!.code! : 'INTERNAL_ERROR';
    // Preserva o status e o código do NauticFlow (nunca vira 500 genérico),
    // mas NUNCA o `message` bruto do upstream — só o catálogo local seguro,
    // pelo mesmo `code` já saneado por whitelist. O NauticFlow é um sistema
    // externo: uma mensagem verbosa/de debug dele (stack, SQL, hostname
    // interno) nunca deve alcançar o navegador.
    throw new PaymentApiError(response.status, code, getPaymentErrorMessage(code));
  }

  const success = responseBody as NauticFlowPaymentSuccessEnvelope<T> | null;
  const success = responseBody as { data?: T } | null;
  if (!success?.data) {
    throw new PaymentApiError(503, 'PAYMENT_SERVICE_UNAVAILABLE', 'Resposta inesperada do serviço de pagamento.');
  }

  return success.data;
}

function requireConfig(): { baseUrl: string; secret: string } {
  const baseUrl = process.env.NAUTICFLOW_API_URL;
  const secret = process.env.TOURSFLOW_API_SECRET;
  if (!baseUrl || !secret) {
    throw new PaymentApiError(500, 'INTERNAL_ERROR', 'Configuração do serviço de pagamento ausente.');
  }
  return { baseUrl: baseUrl.replace(/\/+$/, ''), secret };
}

/**
 * `POST /api/marketplace/bookings/{bookingId}/payment` — body sempre
 * `{ paymentMethod: "pix" }`, nunca `amount`. Devolve a TENTATIVA, não a
 * view da reserva (ver `src/types/payment.ts`).
 */
export async function createNauticFlowPayment(
  bookingId: string,
  idempotencyKey: string,
  clientKey: string,
): Promise<NauticFlowPaymentAttempt> {
  const { baseUrl, secret } = requireConfig();
  const url = `${baseUrl}/api/marketplace/bookings/${bookingId}/payment`;

  return callNauticFlow<NauticFlowPaymentAttempt>(
): Promise<NauticFlowPaymentCreation> {
  const { baseUrl, secret } = requireConfig();
  const url = `${baseUrl}/api/marketplace/bookings/${bookingId}/payment`;

  return callNauticFlow<NauticFlowPaymentCreation>(
    'POST',
    url,
    secret,
    {
      'Content-Type': 'application/json',
      'Idempotency-Key': idempotencyKey,
      'X-ToursFlow-Client-Key': clientKey,
    },
    { paymentMethod: 'pix' },
  );
}

/** `GET /api/marketplace/bookings/{bookingId}` — somente leitura, sem Idempotency-Key. */
export async function getNauticFlowBookingStatus(
  bookingId: string,
  clientKey: string,
): Promise<NauticFlowBookingPaymentView> {
  const { baseUrl, secret } = requireConfig();
  const url = `${baseUrl}/api/marketplace/bookings/${bookingId}`;

  return callNauticFlow<NauticFlowBookingPaymentView>('GET', url, secret, {
    'X-ToursFlow-Client-Key': clientKey,
  });
}

/**
 * Junta a tentativa do POST com a view autoritativa do GET feito logo em
 * seguida. Status/booking/valores vêm sempre do GET; o Pix da tentativa só
 * entra como fallback quando o GET não trouxe QR (ex.: falha pontual ao
 * reconsultar o QR no Asaas), o pagamento ainda está `pending` e o hold
 * ainda vale pelo relógio do servidor — nunca reexibe QR de hold vencido.
 */
export function mergePaymentAttemptIntoView(
  attempt: NauticFlowPaymentAttempt,
  view: NauticFlowBookingPaymentView,
  now: number = Date.now(),
): NauticFlowBookingPaymentView {
  const payment = view.payment ?? { status: attempt.status, method: attempt.paymentMethod };
  const holdStillValid = Boolean(view.holdExpiresAt) && new Date(view.holdExpiresAt).getTime() > now;
  const pix = view.pix ?? (payment.status === 'pending' && holdStillValid ? attempt.pix : undefined);
  return { ...view, payment, pix };
}
