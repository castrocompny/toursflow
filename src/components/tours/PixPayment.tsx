'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { PaymentClientError, type PaymentClient } from '@/lib/payment-client';
import { PAYMENT_NETWORK_ERROR_CODE, type ClientPaymentErrorCode } from '@/lib/payment-error-messages';
import { formatPrice, centsToReais } from '@/lib/format';
import { formatCountdown } from '@/lib/hold-countdown';
import type { NauticFlowBookingPaymentView } from '@/types/payment';
import { PixRecovery } from './PixRecovery';

const POLL_INTERVAL_MS = 5000;

type Phase = 'creating' | 'pending' | 'paid' | 'failed' | 'refunded' | 'partially_refunded' | 'expired' | 'error' | 'verifying';
type PixDisplay = Pick<NauticFlowBookingPaymentView, 'totalCents' | 'pix'> & { holdExpiresAt?: string };
const UNCERTAIN_CREATION_CODES = new Set<ClientPaymentErrorCode>([
  'PAYMENT_PROVIDER_ERROR', 'PAYMENT_SERVICE_UNAVAILABLE', PAYMENT_NETWORK_ERROR_CODE, 'INTERNAL_ERROR',
]);

interface PixPaymentProps {
  bookingId: string;
  holdExpiresAt?: string;
  /** Uma key por tentativa lógica de pagamento — gerada/mantida pelo `BookingSelector`, mesmo padrão de `resolveIdempotencyKey()` do booking. */
  idempotencyKey: string;
  paymentClient: PaymentClient;
  onPaid: (view: NauticFlowBookingPaymentView) => void;
}

/**
 * Fluxo Pix — Pix gerado → QR Code/copia-e-cola → aguardando pagamento →
 * confirmado/falhou/estornado/expirado. NÃO alcançável pela UI pública
 * hoje (`PAYMENTS_UI_ENABLED === false` em `BookingSelector`), mesmo já
 * usando o `ToursFlowPaymentClient` real (chama só as rotas do próprio
 * ToursFlow — `/api/bookings/[bookingId]/payment` — nunca o
 * NauticFlow/Asaas diretamente).
 *
 * O fim da vaga ou do QR interrompe a exibição, não a verificação do Pix.
 */
export function PixPayment({ bookingId, holdExpiresAt, idempotencyKey, paymentClient, onPaid }: PixPaymentProps) {
  const [phase, setPhase] = useState<Phase>('creating');
  const [view, setView] = useState<PixDisplay | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const onPaidRef = useRef(onPaid);
  onPaidRef.current = onPaid;
  const onRecoveredPaid = useCallback((data: NauticFlowBookingPaymentView) => onPaidRef.current(data), []);
  const holdDeadline = Date.parse(view?.holdExpiresAt ?? holdExpiresAt ?? '');
  const qrDeadline = Date.parse(view?.pix?.expirationDate ?? '');
  const deadline = Number.isFinite(qrDeadline) ? Math.min(holdDeadline, qrDeadline) : holdDeadline;
  const deadlineReached = phase === 'pending' && Number.isFinite(deadline) && now >= deadline;

  useEffect(() => {
    let cancelled = false;

    async function create() {
      try {
        const data = await paymentClient.createPixPayment(bookingId, idempotencyKey);
        if (cancelled) return;
        setNow(Date.now());
        setView({ totalCents: data.amountCents, pix: data.status === 'pending' ? data.pix : undefined });
        // O POST não contém os dados da reserva necessários para o voucher.
        setPhase(data.status === 'paid' ? 'verifying' : data.status);
      } catch (error) {
        if (cancelled) return;
        if (error instanceof PaymentClientError && error.code === 'HOLD_EXPIRED') {
          setPhase('expired');
          return;
        }
        if (error instanceof PaymentClientError && UNCERTAIN_CREATION_CODES.has(error.code)) {
          setPhase('verifying');
          return;
        }
        setErrorMessage(error instanceof PaymentClientError ? error.message : 'Pagamento Pix ainda não está disponível.');
        setPhase('error');
      }
    }

    create();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookingId, idempotencyKey]);

  useEffect(() => {
    if (phase !== 'pending' || !view || deadlineReached) return;
    let cancelled = false;

    const interval = setInterval(async () => {
      const checkedAt = Date.now();
      setNow(checkedAt);
      if (checkedAt >= deadline) return;
      try {
        const updated = await paymentClient.getBookingPaymentStatus(bookingId);
        if (cancelled || Date.now() >= deadline) return;
        setView(updated);
        const status = updated.payment?.status ?? 'pending';
        if (status === 'paid') {
          setPhase('paid');
          onPaidRef.current(updated);
        } else if (status !== 'pending') {
          setPhase(status);
        }
      } catch {
        // Falha transitória de polling não derruba o fluxo — tenta de novo no próximo tick.
      }
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [phase, view, bookingId, paymentClient, deadline, deadlineReached]);

  useEffect(() => {
    if (phase !== 'pending' || !Number.isFinite(deadline) || deadlineReached) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [phase, deadline, deadlineReached]);

  if (phase === 'creating') {
    return (
      <div className="rounded-card border border-ink/10 bg-white p-6">
        <p className="text-sm text-ink-muted">Gerando Pix...</p>
      </div>
    );
  }

  if (phase === 'verifying') {
    return <PixRecovery bookingId={bookingId} paymentClient={paymentClient} onPaid={onRecoveredPaid} />;
  }

  if (phase === 'expired' || deadlineReached) {
    return (
      <div className="space-y-3">
        <p className="text-sm text-ink-muted">O prazo para usar este Pix terminou. Ainda é possível verificar se o pagamento foi recebido.</p>
        <PixRecovery bookingId={bookingId} paymentClient={paymentClient} onPaid={onRecoveredPaid} />
      </div>
    );
  }

  if (phase === 'error') {
    return (
      <div className="rounded-card border border-ink/10 bg-white p-6">
        <p role="alert" className="text-sm text-red-700">
          {errorMessage}
        </p>
      </div>
    );
  }

  if (!view) return null;

  if (phase === 'paid') {
    return (
      <div className="rounded-card border border-ink/10 bg-white p-6">
        <p className="eyebrow">Pagamento confirmado</p>
        <h3 className="mt-2 font-display text-xl font-bold">Pix recebido</h3>
      </div>
    );
  }

  if (phase === 'failed') {
    return (
      <div className="rounded-card border border-ink/10 bg-white p-6">
        <p role="alert" className="text-sm text-red-700">
          Não foi possível confirmar este pagamento. Tente gerar um novo Pix.
        </p>
      </div>
    );
  }

  if (phase === 'refunded' || phase === 'partially_refunded') {
    return (
      <div className="rounded-card border border-ink/10 bg-white p-6">
        <p className="eyebrow">Estornado</p>
        <h3 className="mt-2 font-display text-xl font-bold">
          {phase === 'refunded' ? 'Pagamento estornado' : 'Pagamento parcialmente estornado'}
        </h3>
        <p className="mt-2 text-sm text-ink-muted">Fale com o operador para mais detalhes.</p>
      </div>
    );
  }

  // phase === 'pending'
  if (!view.pix || !Number.isFinite(deadline)) {
    return (
      <div className="rounded-card border border-ink/10 bg-white p-6">
        <p className="text-sm text-ink-muted">Aguardando confirmação...</p>
      </div>
    );
  }

  const remaining = deadline - now;

  return (
    <div className="rounded-card border border-ink/10 bg-white p-6">
      <p className="eyebrow">Aguardando pagamento</p>
      <h3 className="mt-2 font-display text-xl font-bold">Pague com Pix</h3>
      <p className="mt-2 text-sm text-ink-muted">
        Escaneie o QR Code ou copie o código abaixo. Expira em{' '}
        <span className="font-semibold text-ink" data-testid="pix-countdown">
          {formatCountdown(remaining)}
        </span>
        .
      </p>

      <div className="mt-4 break-all rounded-2xl bg-sand p-4 text-xs text-ink-muted" data-testid="pix-copy-paste">
        {view.pix.payload}
      </div>

      <p className="mt-4 font-display text-lg font-bold">{formatPrice(centsToReais(view.totalCents))}</p>
    </div>
  );
}
