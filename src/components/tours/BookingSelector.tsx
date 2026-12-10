'use client';

import { useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useRouter } from 'next/navigation';
import { Calendar, Clock, Minus, Plus, Users } from 'lucide-react';
import type { Departure } from '@/types';
import { formatDepartureDateTime, formatPrice, priceTypeLabel } from '@/lib/format';
import {
  MIN_BOOKING_QUANTITY,
  calculateEstimatedTotal,
  canContinueBooking,
  clampQuantity,
  isSellablePriceType,
  sortDeparturesByDate,
} from '@/lib/booking-selection';
import { EMPTY_CUSTOMER_FORM_VALUES, type CustomerFormValues } from '@/lib/customer-form';
import {
  idempotencyFingerprint,
  resolveIdempotencyKey,
  resolvePaymentIdempotencyKey,
  type IdempotencyKeyState,
} from '@/lib/idempotency-key';
import { buildBookingPayload, submitBooking } from '@/lib/booking-submission';
import type { ClientBookingErrorCode } from '@/lib/booking-error-messages';
import { BOOKING_CHECKOUT_ENABLED, PAYMENTS_UI_ENABLED } from '@/lib/feature-flags';
import { ToursFlowPaymentClient } from '@/lib/payment-client';
import type { NauticFlowBookingPaymentView } from '@/types/payment';
import { CustomerForm } from './CustomerForm';
import { BookingReview, type ReviewCancellationPolicy } from './BookingReview';
import { BookingConfirmation, type BookingConfirmationData } from './BookingConfirmation';
import { PixPayment } from './PixPayment';
import { PixRecovery } from './PixRecovery';
import { BookingVoucher } from './BookingVoucher';

const UNSELLABLE_MESSAGE = 'Reserva online para este tipo de passeio ainda não está disponível.';

/** 1 -> singular; 2+ -> plural; 0 (ou menos) -> esgotado. Nunca mostra valor negativo. */
function availabilityLabel(spots: number): string {
  if (spots <= 0) return 'Esgotado';
  if (spots === 1) return '1 vaga disponível';
  return `${spots} vagas disponíveis`;
}

// Client real (chama só as rotas do próprio ToursFlow, nunca o
// NauticFlow/Asaas diretamente) — a proteção contra uso em produção é
// PAYMENTS_UI_ENABLED (`src/lib/feature-flags.ts`), não este client:
// enquanto a flag for false, nenhum componente que o chama é alcançável
// pela UI real.
const paymentClient = new ToursFlowPaymentClient();
const CAN_RECOVER_PIX = BOOKING_CHECKOUT_ENABLED && PAYMENTS_UI_ENABLED;
const STORAGE_UNAVAILABLE = Symbol('storage unavailable');
const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function attemptStorageKey() {
  return `toursflow:pix-attempt:v1:${window.location.pathname}`;
}

function readAttemptSnapshot() {
  if (!CAN_RECOVER_PIX) return null;
  try {
    return window.sessionStorage.getItem(attemptStorageKey());
  } catch {
    return STORAGE_UNAVAILABLE;
  }
}

// This component owns the only writer in the tab. Its click updates React state.
const subscribeToAttempt = () => () => {};
const serverAttemptSnapshot = () => CAN_RECOVER_PIX ? undefined : null;

function parseAttempt(raw: string): { bookingId: string; idempotencyKey: string } | null {
  try {
    const data = JSON.parse(raw);
    if (typeof data?.bookingId !== 'string' || !UUID_PATTERN.test(data.bookingId)
      || typeof data.idempotencyKey !== 'string' || !UUID_PATTERN.test(data.idempotencyKey)) return null;
    return { bookingId: data.bookingId, idempotencyKey: data.idempotencyKey };
  } catch {
    return null;
  }
}

interface BookingSelectorProps {
  departures: Departure[];
  /** Resumo e termos da política, lidos no servidor pela página do passeio — repassados à revisão. */
  cancellationPolicy?: ReviewCancellationPolicy;
}

type Step = 'selection' | 'customer-form' | 'review' | 'confirmation' | 'payment-pix' | 'voucher';
type SubmissionStatus = 'idle' | 'submitting' | 'error';

/**
 * Interface real de reserva: saída -> quantidade -> total estimado ->
 * dados do comprador -> revisão -> confirmação (hold). O step de revisão
 * chama `POST /api/bookings` de verdade — único ponto do projeto que cria
 * uma reserva real no NauticFlow (via `submitBooking()`) — **só quando
 * `BOOKING_CHECKOUT_ENABLED` está ligada** (`src/lib/feature-flags.ts`,
 * hoje `false`): sem ela, `BookingReview` não recebe `onConfirm` e mostra
 * o mesmo aviso "fale com o operador" de antes desta fase. A rota
 * `/api/bookings` falha fechada por conta própria com a flag off — não
 * depende da ausência do botão (mesma lição do ADR-012).
 *

 * O total mostrado antes da confirmação é só para o turista decidir —
 * nunca é a fonte de verdade do preço. Depois do sucesso, o step de
 * confirmação mostra `priceCents`/`totalCents` REAIS devolvidos pelo
 * NauticFlow, nunca o total estimado calculado no cliente.
 *
 * A API pública agora envia `availableSpots` (vagas reais restantes,
 * calculadas no NauticFlow — nunca a capacidade total da embarcação, que
 * continua interna) além de `soldOut`. A UI mostra essa disponibilidade e
 * usa `availableSpots` como teto VISUAL da quantidade (ver
 * `booking-selection.ts`), mas isso é só conveniência: o NauticFlow segue
 * sendo quem decide de fato se a quantidade é aceitável no momento exato da
 * reserva (recusa com `INSUFFICIENT_CAPACITY` se a vaga já tiver sido
 * consumida por outra compra concorrente entre o carregamento da página e a
 * submissão).
 *
 * Nem todo `priceType` é vendável (ver `isSellablePriceType`): saídas
 * `starting_from` (catálogo, NauticFlow `a_partir_de`) ou `per_boat` (sem
 * equivalente confirmado no NauticFlow hoje) aparecem na lista mas não
 * podem ser selecionadas — o card fica desabilitado e a mensagem de
 * indisponibilidade é exibida, nunca é possível chegar em "Continuar".
 * Mesmo assim, o NauticFlow continua a autoridade final: se responder
 * `PRICE_TYPE_NOT_SELLABLE` (dado mudou entre o carregamento da página e a
 * submissão), o erro é tratado como qualquer outro.
 *
 * Estado (departure/quantidade/dados do comprador) vive todo aqui, em
 * memória — nunca em localStorage/sessionStorage/URL — para sobreviver à
 * navegação entre steps sem se perder. Depois de um sucesso, só o
 * subconjunto seguro da resposta (`BookingConfirmationData`) é guardado —
 * nunca a resposta bruta inteira. Antes do primeiro Pix, apenas o ID da
 * reserva e a chave de pagamento ficam na sessão da aba para consulta após reload.
 */
export function BookingSelector({ departures, cancellationPolicy }: BookingSelectorProps) {
  const router = useRouter();
  const [selectedDepartureId, setSelectedDepartureId] = useState<string | null>(null);
  const [quantity, setQuantity] = useState(MIN_BOOKING_QUANTITY);
  const [customer, setCustomer] = useState<CustomerFormValues>(EMPTY_CUSTOMER_FORM_VALUES);
  const [step, setStep] = useState<Step>('selection');
  // Estado bruto ({key, fingerprint}) para resolveIdempotencyKey() decidir
  // reaproveitar ou regenerar. Reaproveitada em retry/re-render (mesmo
  // pedido lógico); resetada para {key: null, fingerprint: null} depois
  // de um sucesso definitivo OU de um IDEMPOTENCY_CONFLICT (nunca faz
  // sentido reusar uma key que o servidor já rejeitou por conflito).
  const [idempotencyKeyState, setIdempotencyKeyState] = useState<IdempotencyKeyState>({
    key: null,
    fingerprint: null,
  });
  const [submissionStatus, setSubmissionStatus] = useState<SubmissionStatus>('idle');
  const [submissionError, setSubmissionError] = useState<{ code: ClientBookingErrorCode; message: string } | null>(
    null,
  );
  // `409 MARKETPLACE_POLICY_CONFLICT`: esta tentativa (esta Idempotency-Key)
  // nunca vai passar (contrato NauticFlow §12). Bloqueia a confirmação neste
  // fluxo — Voltar/Editar dados não liberam nem trocam a key; o turista fala
  // com o suporte.
  const [policyConflictBlocked, setPolicyConflictBlocked] = useState(false);
  const [bookingResult, setBookingResult] = useState<BookingConfirmationData | null>(null);
  // Guarda síncrona contra duplo-clique/duplo-submit — não depende do
  // re-render de `submissionStatus` (state) ter acontecido a tempo.
  const isSubmittingRef = useRef(false);
  // Preenchido só quando PixPayment confirma 'paid' — hoje inatingível
  // pela UI real (PAYMENTS_UI_ENABLED === false).
  const [paymentResult, setPaymentResult] = useState<NauticFlowBookingPaymentView | null>(null);
  // Uma key por tentativa lógica de PAGAMENTO — conceito separado da
  // Idempotency-Key da reserva (`idempotencyKeyState` acima). Gerada uma
  // vez ao entrar no step `payment-pix`; como não há dado editável nesse
  // step (o método é sempre "pix"), não precisa de fingerprint — só não
  // pode ser gerada de novo a cada re-render.
  const [paymentIdempotencyKey, setPaymentIdempotencyKey] = useState<string | null>(null);
  const [pixStorageError, setPixStorageError] = useState(false);
  const storedAttempt = useSyncExternalStore(subscribeToAttempt, readAttemptSnapshot, serverAttemptSnapshot);

  const sorted = useMemo(() => sortDeparturesByDate(departures), [departures]);
  const selectedDeparture = sorted.find((departure) => departure.id === selectedDepartureId) ?? null;
  const estimatedTotal = selectedDeparture ? calculateEstimatedTotal(selectedDeparture, quantity) : null;
  const canContinue = canContinueBooking(selectedDeparture, quantity);

  function handleSelectDeparture(departure: Departure) {
    if (departure.soldOut || !isSellablePriceType(departure.priceType)) return;
    setSelectedDepartureId(departure.id);
    // reajusta a quantidade pro teto da NOVA saída escolhida (uma saída
    // anterior podia ter mais vagas que esta) -- nunca deixa uma quantidade
    // já inválida escondida atrás de "Continuar" desabilitado sem motivo.
    setQuantity((current) => clampQuantity(current, departure.availableSpots));
  }

  function handleQuantityChange(next: number) {
    setQuantity(clampQuantity(next, selectedDeparture?.availableSpots));
  }

  function handleContinue() {
    if (!canContinue) return;
    setStep('customer-form');
  }

  function handleCustomerSubmit(values: CustomerFormValues) {
    setCustomer(values);

    if (policyConflictBlocked) {
      // Tentativa bloqueada: mantém a key e o aviso; nada aqui libera o envio.
      setStep('review');
      return;
    }

    // Reaproveita a Idempotency-Key existente se os dados relevantes não
    // mudaram desde a última vez, ou gera uma nova.
    const fingerprint = idempotencyFingerprint({ departureId: selectedDepartureId, quantity, ...values });
    const resolved = resolveIdempotencyKey(idempotencyKeyState, fingerprint);
    setIdempotencyKeyState({ key: resolved.key, fingerprint: resolved.fingerprint });
    setSubmissionError(null);

    setStep('review');
  }

  async function handleConfirmBooking() {
    if (isSubmittingRef.current || !selectedDeparture || !idempotencyKeyState.key) return;
    isSubmittingRef.current = true;
    setSubmissionStatus('submitting');
    setSubmissionError(null);

    const payload = buildBookingPayload(selectedDeparture.id, quantity, customer);
    const result = await submitBooking(payload, idempotencyKeyState.key);

    if (result.ok) {
      // Só o subconjunto seguro em memória — nunca a resposta bruta inteira.
      setBookingResult({
        bookingId: result.data.bookingId,
        status: result.data.status,
        holdExpiresAt: result.data.holdExpiresAt,
        priceCents: result.data.priceCents,
        totalCents: result.data.totalCents,
        quantity: result.data.quantity,
      });
      // Sucesso definitivo (criação real ou replay da mesma reserva): a
      // próxima tentativa de reserva (mesmo com dados idênticos) precisa
      // de uma key nova — nunca reaproveitar a de uma reserva concluída.
      setIdempotencyKeyState({ key: null, fingerprint: null });
      setSubmissionStatus('idle');
      isSubmittingRef.current = false;
      setStep('confirmation');
      return;
    }

    setSubmissionError({ code: result.code, message: result.message });
    setSubmissionStatus('error');
    isSubmittingRef.current = false;

    if (result.code === 'IDEMPOTENCY_CONFLICT') {
      // O servidor já rejeitou esta key por conflito — reusá-la de novo
      // só repetiria o mesmo 409. Força uma key nova na próxima tentativa.
      setIdempotencyKeyState({ key: null, fingerprint: null });
    }

    if (result.code === 'MARKETPLACE_POLICY_CONFLICT') {
      // Nada é reenviado nem gerado aqui: só bloqueia esta tentativa.
      setPolicyConflictBlocked(true);
    }

    if (result.code === 'INSUFFICIENT_CAPACITY') {
      // Atualiza a disponibilidade real (soldOut) sem tentar outra saída
      // automaticamente — o turista decide, ao voltar para a seleção, com
      // dado fresco (Server Component reexecuta `listDepartures`).
      router.refresh();
    }
  }

  if (step === 'selection') {
    if (storedAttempt === undefined) return <p role="status">Verificando se há uma tentativa anterior…</p>;
    if (storedAttempt !== null) {
      const attempt = typeof storedAttempt === 'string' ? parseAttempt(storedAttempt) : null;
      if (!attempt) return <p role="alert">Não foi possível recuperar a tentativa nesta aba. Fale com o suporte antes de iniciar outra compra.</p>;
      return <PixRecovery key={attempt.bookingId} bookingId={attempt.bookingId} paymentClient={paymentClient} />;
    }
  }

  if (departures.length === 0) {
    return (
      <p className="rounded-card border border-dashed border-ink/20 bg-sand px-5 py-6 text-center text-sm text-ink-muted">
        Nenhuma saída programada no momento. Fale com o operador para saber a próxima disponibilidade.
      </p>
    );
  }

  if (step === 'customer-form' && selectedDeparture) {
    return (
      <CustomerForm
        values={customer}
        onChange={setCustomer}
        onSubmit={handleCustomerSubmit}
        onBack={() => setStep('selection')}
      />
    );
  }

  if (step === 'review' && selectedDeparture) {
    return (
      <BookingReview
        departure={selectedDeparture}
        quantity={quantity}
        estimatedTotal={estimatedTotal ?? 0}
        customer={customer}
        onEdit={() => setStep('customer-form')}
        onBack={() => setStep('selection')}
        onConfirm={BOOKING_CHECKOUT_ENABLED && !policyConflictBlocked ? handleConfirmBooking : undefined}
        confirmationBlocked={BOOKING_CHECKOUT_ENABLED && policyConflictBlocked}
        submitting={submissionStatus === 'submitting'}
        errorMessage={submissionError?.message ?? null}
        cancellationPolicy={cancellationPolicy}
      />
    );
  }

  if (step === 'confirmation' && selectedDeparture && bookingResult) {
    if (pixStorageError) return <p role="alert">Não foi possível guardar a tentativa. Nenhum Pix foi solicitado nesta ação. Fale com o suporte sobre esta reserva.</p>;
    return (
      <BookingConfirmation
        departure={selectedDeparture}
        booking={bookingResult}
        onPayWithPix={
          CAN_RECOVER_PIX
            ? () => {
                try {
                  const key = attemptStorageKey();
                  if (window.sessionStorage.getItem(key) !== null) {
                    setStep('selection');
                    return;
                  }
                  const idempotencyKey = resolvePaymentIdempotencyKey(paymentIdempotencyKey);
                  window.sessionStorage.setItem(key, JSON.stringify({ bookingId: bookingResult.bookingId, idempotencyKey }));
                  setPaymentIdempotencyKey(idempotencyKey);
                } catch {
                  setPixStorageError(true);
                  return;
                }
                setStep('payment-pix');
              }
            : undefined
        }
      />
    );
  }

  if (step === 'payment-pix' && bookingResult && paymentIdempotencyKey) {
    return (
      <PixPayment
        bookingId={bookingResult.bookingId}
        holdExpiresAt={bookingResult.holdExpiresAt}
        idempotencyKey={paymentIdempotencyKey}
        paymentClient={paymentClient}
        onPaid={(data) => {
          setPaymentResult(data);
          // Sucesso definitivo: uma eventual nova tentativa de pagamento
          // (outra reserva) precisa de key nova, nunca reaproveitar esta.
          setPaymentIdempotencyKey(null);
          setStep('voucher');
        }}
      />
    );
  }

  if (step === 'voucher' && selectedDeparture && paymentResult) {
    return <BookingVoucher departure={selectedDeparture} bookingId={paymentResult.bookingId} payment={paymentResult} />;
  }

  const allSoldOut = sorted.every((departure) => departure.soldOut);
  const hasUnsellable = sorted.some((departure) => !isSellablePriceType(departure.priceType));

  return (
    <div className="space-y-5">
      <ul className="grid gap-3 sm:grid-cols-2">
        {sorted.map((departure) => {
          const { date, time } = formatDepartureDateTime(departure.departsAt);
          const isSelected = selectedDepartureId === departure.id;
          const sellable = isSellablePriceType(departure.priceType);
          const isDisabled = departure.soldOut || !sellable;

          return (
            <li key={departure.id}>
              <button
                type="button"
                disabled={isDisabled}
                aria-pressed={isSelected}
                onClick={() => handleSelectDeparture(departure)}
                className={`flex w-full flex-col gap-2 rounded-card border p-4 text-left transition-colors ${
                  isDisabled
                    ? 'cursor-not-allowed border-ink/10 bg-sand opacity-60'
                    : isSelected
                      ? 'border-sea bg-foam'
                      : 'border-ink/15 bg-white hover:border-sea'
                }`}
              >
                <div className="flex items-center justify-between gap-3">
                  <span className="inline-flex items-center gap-1.5 text-sm font-semibold capitalize text-ink">
                    <Calendar size={14} aria-hidden />
                    {date}
                  </span>
                  {departure.soldOut ? (
                    <span className="rounded-full bg-ink/10 px-2.5 py-1 text-xs font-semibold text-ink-muted">
                      Esgotado
                    </span>
                  ) : !sellable ? (
                    <span className="rounded-full bg-ink/10 px-2.5 py-1 text-xs font-semibold text-ink-muted">
                      Indisponível
                    </span>
                  ) : null}
                </div>
                <span className="inline-flex items-center gap-1.5 text-sm text-ink-muted">
                  <Clock size={14} aria-hidden />
                  {time}
                </span>
                <span className="font-display text-base font-bold text-ink">
                  {formatPrice(departure.price)}{' '}
                  <span className="text-xs font-medium text-ink-muted">{priceTypeLabel(departure.priceType)}</span>
                </span>
                {!isDisabled ? (
                  <span className="inline-flex items-center gap-1.5 text-xs text-ink-muted">
                    <Users size={13} aria-hidden />
                    {availabilityLabel(departure.availableSpots)}
                  </span>
                ) : null}
              </button>
            </li>
          );
        })}
      </ul>

      {allSoldOut ? (
        <p className="rounded-card border border-dashed border-ink/20 bg-sand px-5 py-4 text-center text-sm text-ink-muted">
          Todas as saídas programadas estão esgotadas no momento.
        </p>
      ) : null}

      {hasUnsellable ? (
        <p className="rounded-card border border-dashed border-ink/20 bg-sand px-5 py-4 text-center text-sm text-ink-muted">
          {UNSELLABLE_MESSAGE}
        </p>
      ) : null}

      {selectedDeparture ? (
        <div className="rounded-card border border-ink/10 bg-white p-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <label htmlFor="booking-quantity" className="text-sm font-semibold text-ink">
              Quantas pessoas?
            </label>
            <div className="flex items-center gap-2">
              <button
                type="button"
                aria-label="Diminuir quantidade de pessoas"
                onClick={() => handleQuantityChange(quantity - 1)}
                disabled={quantity <= MIN_BOOKING_QUANTITY}
                className="flex h-9 w-9 items-center justify-center rounded-full border border-ink/15 text-ink transition-colors hover:border-ink/40 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Minus size={16} aria-hidden />
              </button>
              <input
                id="booking-quantity"
                name="quantity"
                type="number"
                inputMode="numeric"
                min={MIN_BOOKING_QUANTITY}
                max={selectedDeparture.availableSpots}
                value={quantity}
                onChange={(event) => handleQuantityChange(Number(event.target.value))}
                aria-label="Quantidade de pessoas"
                className="w-14 rounded-lg border border-ink/15 bg-white py-1.5 text-center font-semibold text-ink outline-none focus-visible:border-sea"
              />
              <button
                type="button"
                aria-label="Aumentar quantidade de pessoas"
                onClick={() => handleQuantityChange(quantity + 1)}
                disabled={quantity >= selectedDeparture.availableSpots}
                className="flex h-9 w-9 items-center justify-center rounded-full border border-ink/15 text-ink transition-colors hover:border-ink/40 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Plus size={16} aria-hidden />
              </button>
            </div>
          </div>
          <p className="mt-2 inline-flex items-center gap-1.5 text-xs text-ink-muted">
            <Users size={13} aria-hidden />
            {availabilityLabel(selectedDeparture.availableSpots)}
          </p>

          <dl className="mt-4 space-y-2 border-t border-ink/10 pt-4 text-sm">
            <div className="flex justify-between gap-4">
              <dt className="text-ink-muted">Preço {priceTypeLabel(selectedDeparture.priceType)}</dt>
              <dd className="font-semibold">{formatPrice(selectedDeparture.price)}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-ink-muted">Total estimado</dt>
              <dd className="font-display text-lg font-bold">{formatPrice(estimatedTotal ?? 0)}</dd>
            </div>
          </dl>
          <p className="mt-2 text-xs text-ink-muted">
            Valor estimado. O preço final é sempre confirmado pelo operador no momento da reserva.
          </p>
        </div>
      ) : null}

      <button
        type="button"
        onClick={handleContinue}
        disabled={!canContinue}
        className="btn-primary w-full disabled:cursor-not-allowed disabled:opacity-40"
      >
        Continuar reserva
      </button>
    </div>
  );
}
