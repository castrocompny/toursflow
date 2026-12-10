'use client';

import { useEffect, useState } from 'react';
import type { PaymentClient } from '@/lib/payment-client';
import type { NauticFlowBookingPaymentView } from '@/types/payment';

export function PixRecovery({ bookingId, paymentClient, onPaid }: {
  bookingId: string;
  paymentClient: Pick<PaymentClient, 'getBookingPaymentStatus'>;
  onPaid?: (view: NauticFlowBookingPaymentView) => void;
}) {
  const [check, setCheck] = useState(0);
  const [result, setResult] = useState<{ check: number; status: 'paid' | 'unconfirmed' | 'unavailable' } | null>(null);

  useEffect(() => {
    let current = true;
    void paymentClient.getBookingPaymentStatus(bookingId).then(
      (view) => {
        if (!current) return;
        if (view?.bookingId !== bookingId) {
          setResult({ check, status: 'unavailable' });
          return;
        }
        const paid = view.payment?.status === 'paid';
        setResult({ check, status: paid ? 'paid' : 'unconfirmed' });
        if (paid) onPaid?.(view);
      },
      () => { if (current) setResult({ check, status: 'unavailable' }); },
    );
    return () => { current = false; };
  }, [bookingId, check, paymentClient, onPaid]);

  const status = result?.check === check ? result.status : 'checking';
  return (
    <div className="rounded-card border border-ink/10 bg-white p-6">
      {status !== 'paid' && <h3 className="font-display text-xl font-bold">Pagamento em verificação</h3>}
      <p role="status">{status === 'paid' ? 'Pix recebido' : status === 'checking'
        ? 'Verificando o pagamento da reserva anterior…' : status === 'unavailable'
          ? 'Não foi possível consultar o pagamento agora.' : 'O pagamento ainda não foi confirmado nesta consulta.'}</p>
      <p className="mt-2 text-sm text-ink-muted">Para ajuda com esta reserva, informe ao suporte a referência {bookingId}. Não inicie outra compra para a mesma reserva.</p>
      {status !== 'checking' && status !== 'paid' && (
        <button type="button" className="btn-primary mt-3" onClick={() => setCheck(check + 1)}>Verificar pagamento</button>
      )}
    </div>
  );
}
