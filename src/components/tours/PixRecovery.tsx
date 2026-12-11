'use client';

import { useEffect, useRef, useState } from 'react';
import { isBookingPayable } from '@/lib/booking-payability';
import { isBookingNotFound, type PaymentClient } from '@/lib/payment-client';
import type { NauticFlowBookingPaymentView } from '@/types/payment';
import { PixPayment } from './PixPayment';

export function PixRecovery({ bookingId, paymentClient, onPaid, savedKey, rotateKey, onDismiss }: {
  bookingId: string;
  paymentClient: PaymentClient;
  savedKey?: string;
  onDismiss: (bookingId: string) => void;
  rotateKey?: (bookingId: string, previousKey: string) => string | null;
  onPaid?: (view: NauticFlowBookingPaymentView) => void;
}) {
  const [check, setCheck] = useState(0);
  const [result, setResult] = useState<{ check: number; status: 'paid' | 'unconfirmed' | 'unavailable'; view?: NauticFlowBookingPaymentView } | null>(null);

  const [newAttempt, setNewAttempt] = useState<{ key: string; holdExpiresAt: string }>();
  const newKey = newAttempt?.key;
  const [storageError, setStorageError] = useState(false);
  const latestNewKey = useRef<string | undefined>(undefined);

  const statusRequestRef = useRef<{
    bookingId: string;
    check: number;
    client: PaymentClient;
    promise: Promise<NauticFlowBookingPaymentView>;
  } | null>(null);

  useEffect(() => {
    let current = true;
    const previous = statusRequestRef.current;
    const promise = previous?.bookingId === bookingId && previous.check === check && previous.client === paymentClient
      ? previous.promise
      : paymentClient.getBookingPaymentStatus(bookingId);
    statusRequestRef.current = { bookingId, check, client: paymentClient, promise };
    void promise.then(
      (view) => {
        if (!current) return;
        if (view?.bookingId !== bookingId) {
          setResult({ check, status: 'unavailable' });
          return;
        }
        const paid = view.payment?.status === 'paid';
        setResult({ check, status: paid ? 'paid' : 'unconfirmed', view });
        if (paid) onPaid?.(view);
      },
      (error) => {
        if (!current) return;
        if (isBookingNotFound(error)) {
          onDismiss(bookingId);
          return;
        }
        setResult({ check, status: 'unavailable' });
      },
    );
    return () => { current = false; };
  }, [bookingId, check, paymentClient, onPaid, onDismiss]);

  const status = result?.check === check ? result.status : 'checking';
  const activeKey = newKey ?? savedKey;
  if (status === 'unconfirmed' && result?.view && activeKey) {
    return (
      <PixPayment
        rotationStorageError={storageError}
        key={activeKey}
        bookingId={bookingId}
        idempotencyKey={activeKey}
        holdExpiresAt={newAttempt?.holdExpiresAt}
        initialView={newKey ? undefined : result.view}
        paymentClient={paymentClient}
        onStartNewBooking={() => onDismiss(bookingId)}
        onBookingNotFound={() => onDismiss(bookingId)}
        onPaid={(view) => {
          setResult({ check, status: 'paid', view });
          onPaid?.(view);
        }}
        onNewAttempt={(view) => {
          if (latestNewKey.current !== newKey || !isBookingPayable(view)) return;
          const key = rotateKey?.(bookingId, activeKey);
          if (!key) {
            setStorageError(true);
            return;
          }
          latestNewKey.current = key;
          setStorageError(false);
          setNewAttempt({ key, holdExpiresAt: view.holdExpiresAt });
        }}
      />
    );
  }
  return (
    <div className="rounded-card border border-ink/10 bg-white p-6">
      {status !== 'paid' && <h3 className="font-display text-xl font-bold">Pagamento em verificação</h3>}
      <p role="status">{status === 'paid' ? 'Pix recebido' : status === 'checking'
        ? 'Verificando o pagamento da reserva anterior…' : status === 'unavailable'
          ? 'Não foi possível consultar o pagamento agora.' : 'O pagamento ainda não foi confirmado nesta consulta.'}</p>
      <p className="mt-2 text-sm text-ink-muted">Para ajuda com esta reserva, informe ao suporte a referência {bookingId}. Não inicie outra compra para a mesma reserva.</p>
      {status === 'paid' && (
        <button type="button" className="btn-primary mt-3" onClick={() => onDismiss(bookingId)}>Fazer outra reserva</button>
      )}
      {status !== 'checking' && status !== 'paid' && (
        <button type="button" className="btn-primary mt-3" onClick={() => setCheck(check + 1)}>Verificar pagamento</button>
      )}
    </div>
  );
}
