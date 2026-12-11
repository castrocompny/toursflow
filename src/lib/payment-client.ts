import type { NauticFlowBookingPaymentView, PaymentStatus } from '@/types/payment';
import {
  PAYMENT_NETWORK_ERROR_CODE,
  type ClientPaymentErrorCode,
  getClientPaymentErrorMessage,
} from '@/lib/payment-error-messages';
import { isKnownPaymentErrorCode } from '@/lib/payment-errors';
import { isStrictIsoTimestamp } from '@/lib/iso-timestamp';

/**
 * Abstração do lado do navegador para o fluxo de pagamento — usada por
 * `PixPayment`/`BookingSelector`. `ToursFlowPaymentClient` (abaixo) é a
 * implementação real: chama SÓ as rotas do próprio ToursFlow
 * (`/api/bookings/[bookingId]/payment`), nunca o NauticFlow/Asaas
 * diretamente — o segredo e o cálculo de `X-ToursFlow-Client-Key`
 * continuam exclusivos do servidor (`src/lib/nauticflow-payments.ts`,
 * `import 'server-only'`).
 */
export interface PaymentClient {
  /** `POST` da rota do ToursFlow — que já faz POST + GET no NauticFlow e devolve a view normalizada. */
  createPixPayment(bookingId: string, idempotencyKey: string): Promise<NauticFlowBookingPaymentView>;
  getBookingPaymentStatus(bookingId: string): Promise<NauticFlowBookingPaymentView>;
}

export class PaymentClientError extends Error {
  readonly code: ClientPaymentErrorCode;

  constructor(code: ClientPaymentErrorCode, message: string, readonly status?: number) {
    super(message);
    this.name = 'PaymentClientError';
    this.code = code;
  }
}

export class PaymentNotAvailableError extends Error {
  constructor() {
    super('Pagamento Pix ainda não está disponível.');
    this.name = 'PaymentNotAvailableError';
  }
}

/**
 * Client "não implementado" — nunca chama rede, falha explícito. Mantido
 * por compatibilidade/uso em contextos que precisem de um `PaymentClient`
 * garantidamente inerte (ex.: um teste que queira provar ausência de
 * chamada). `BookingSelector` usa `ToursFlowPaymentClient` (abaixo) desde
 * que o contrato real foi confirmado — a proteção contra uso real em
 * produção é `PAYMENTS_UI_ENABLED`, não mais este client.
 */
export class NotImplementedPaymentClient implements PaymentClient {
  async createPixPayment(_bookingId: string, _idempotencyKey: string): Promise<NauticFlowBookingPaymentView> {
    throw new PaymentNotAvailableError();
  }

  async getBookingPaymentStatus(_bookingId: string): Promise<NauticFlowBookingPaymentView> {
    throw new PaymentNotAvailableError();
  }
}

/** Use only for errors from a booking status GET. */
export function isBookingNotFound(error: unknown): boolean {
  return error instanceof PaymentClientError && error.status === 404 && error.code === 'BOOKING_NOT_FOUND';
}

interface PaymentErrorEnvelope {
  error?: { code?: string };
}

async function parseResponse(response: Response): Promise<unknown> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new PaymentClientError('INTERNAL_ERROR', getClientPaymentErrorMessage('INTERNAL_ERROR'), response.status);
  }

  if (!response.ok) {
    const rawCode = (body as PaymentErrorEnvelope | null)?.error?.code;
    const code: ClientPaymentErrorCode = isKnownPaymentErrorCode(rawCode) ? rawCode : 'INTERNAL_ERROR';
    throw new PaymentClientError(code, getClientPaymentErrorMessage(code), response.status);
  }

  return (body as { data?: unknown } | null)?.data;
}

const paymentStatuses: ReadonlySet<unknown> = new Set<PaymentStatus>(['pending', 'paid', 'failed', 'refunded', 'partially_refunded']);

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Validação estrita da view normalizada (`NauticFlowBookingPaymentView`)
 * devolvida pelas duas rotas do ToursFlow — POST (já com POST + GET no
 * NauticFlow) e GET. Qualquer outro formato (inclusive a tentativa crua do
 * POST do NauticFlow) é resposta inesperada: vira `INTERNAL_ERROR`, que a UI
 * trata como resultado incerto (retry só com a MESMA Idempotency-Key).
 * `pix.expirationDate` pode ser `null` (o prazo local cai para o da vaga).
 */
function isBookingPaymentView(value: unknown, bookingId: string): value is NauticFlowBookingPaymentView {
  if (!value || typeof value !== 'object') return false;
  const data = value as Partial<NauticFlowBookingPaymentView>;
  if (data.bookingId !== bookingId || typeof data.bookingStatus !== 'string' || !data.bookingStatus) return false;
  if (!isStrictIsoTimestamp(data.holdExpiresAt)) return false;
  if (!isNonNegativeInteger(data.quantity) || !isNonNegativeInteger(data.priceCents) || !isNonNegativeInteger(data.totalCents)) {
    return false;
  }
  const payment = data.payment;
  if (payment !== null && (!payment || typeof payment !== 'object' || !paymentStatuses.has(payment.status) || payment.method !== 'pix')) {
    return false;
  }
  const pix = data.pix;
  if (pix === undefined) return true;
  return (
    !!pix &&
    typeof pix === 'object' &&
    typeof pix.payload === 'string' &&
    pix.payload.length > 0 &&
    (pix.encodedImage === undefined || typeof pix.encodedImage === 'string') &&
    (pix.expirationDate === null || isStrictIsoTimestamp(pix.expirationDate))
  );
}

function requireBookingPaymentView(data: unknown, bookingId: string): NauticFlowBookingPaymentView {
  if (!isBookingPaymentView(data, bookingId)) {
    throw new PaymentClientError('INTERNAL_ERROR', getClientPaymentErrorMessage('INTERNAL_ERROR'));
  }
  return data;
}

/**
 * Implementação real de `PaymentClient` — chama só
 * `/api/bookings/{bookingId}/payment` (POST para criar, GET para
 * consultar status/polling), sempre same-origin. Nunca envia `amount`;
 * nunca lê/conhece `TOURSFLOW_API_SECRET`.
 */
export class ToursFlowPaymentClient implements PaymentClient {
  async createPixPayment(bookingId: string, idempotencyKey: string): Promise<NauticFlowBookingPaymentView> {
    let response: Response;
    try {
      response = await fetch(`/api/bookings/${bookingId}/payment`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({ paymentMethod: 'pix' }),
      });
    } catch {
      throw new PaymentClientError(PAYMENT_NETWORK_ERROR_CODE, getClientPaymentErrorMessage(PAYMENT_NETWORK_ERROR_CODE));
    }
    return requireBookingPaymentView(await parseResponse(response), bookingId);
  }

  async getBookingPaymentStatus(bookingId: string): Promise<NauticFlowBookingPaymentView> {
    let response: Response;
    try {
      response = await fetch(`/api/bookings/${bookingId}/payment`, { method: 'GET' });
    } catch {
      throw new PaymentClientError(PAYMENT_NETWORK_ERROR_CODE, getClientPaymentErrorMessage(PAYMENT_NETWORK_ERROR_CODE));
    }
    return requireBookingPaymentView(await parseResponse(response), bookingId);
  }
}
