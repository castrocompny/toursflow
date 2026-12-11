'use client';

import type { Departure } from '@/types';
import type { CustomerFormValues } from '@/lib/customer-form';
import { maskCpf, maskEmail, maskPhone } from '@/lib/customer-form';
import { formatDepartureDateTime, formatPrice, priceTypeLabel } from '@/lib/format';
import { MARKETPLACE_CANCELLATION_POLICY } from '@/lib/marketplace-cancellation-policy';

/**
 * Política de cancelamento entregue pela página do passeio (só resumo e
 * termos, derivados de `MARKETPLACE_CANCELLATION_POLICY`). Usada pelo
 * `BookingReview` apenas como sinal de exibição — o texto exibido vem sempre
 * da constante central, a mesma enviada ao NauticFlow.
 */
export interface ReviewCancellationPolicy {
  summary: string;
  terms: readonly string[];
}

interface BookingReviewProps {
  departure: Departure;
  quantity: number;
  estimatedTotal: number;
  customer: CustomerFormValues;
  onEdit: () => void;
  onBack: () => void;
  /** Presente só quando `BOOKING_CHECKOUT_ENABLED` está ligada (`src/lib/feature-flags.ts`) — hoje nunca é passado pela UI real. */
  onConfirm?: () => void;
  /**
   * `true` depois de `409 MARKETPLACE_POLICY_CONFLICT`: a tentativa está
   * bloqueada — nenhum botão de confirmação, só o aviso (`errorMessage`).
   */
  confirmationBlocked?: boolean;
  submitting?: boolean;
  errorMessage?: string | null;
  cancellationPolicy?: ReviewCancellationPolicy;
}

/**
 * Step de revisão. Exibe os dados já preenchidos, com e-mail/telefone/CPF
 * mascarados (nunca o valor completo no DOM). O botão "Confirmar reserva"
 * só existe quando `onConfirm` é passado (`BOOKING_CHECKOUT_ENABLED`
 * ligada em `BookingSelector`) — chama `onConfirm` (que dispara
 * `POST /api/bookings`) — nunca "Pagar": pagamento não existe ainda.
 * Desabilitado enquanto `submitting` é true, para nunca permitir duplo
 * clique/múltiplas submissões simultâneas.
 *
 * Sem `onConfirm` (hoje, real): mesmo estado seguro de antes da Fase 3 —
 * nenhum botão funcional, só o aviso de que a reserva online chega em
 * breve (nunca instrui o turista a contatar o operador diretamente).
 */
export function BookingReview({
  departure,
  quantity,
  estimatedTotal,
  customer,
  onEdit,
  onBack,
  onConfirm,
  confirmationBlocked = false,
  submitting = false,
  errorMessage = null,
  cancellationPolicy,
}: BookingReviewProps) {
  const { date, time } = formatDepartureDateTime(departure.departsAt);
  // O conteúdo vem sempre de `MARKETPLACE_CANCELLATION_POLICY` — a mesma
  // constante enviada ao NauticFlow como `marketplacePolicy`. A prop
  // `cancellationPolicy` (montada pela página a partir dessa constante) só
  // sinaliza que a página habilitou a política; nunca é uma segunda fonte.
  const showPolicy = Boolean(onConfirm || confirmationBlocked || cancellationPolicy);

  return (
    <div className="rounded-card border border-ink/10 bg-white p-6">
      <p className="eyebrow">Revisão da reserva</p>
      <h3 className="mt-2 font-display text-xl font-bold">Confira os dados</h3>
      <p className="mt-2 text-sm text-ink-muted">
        {onConfirm || confirmationBlocked
          ? 'Confira os dados antes de confirmar a reserva.'
          : 'Reserva online chega em breve pelo ToursFlow. Por enquanto, confira o resumo abaixo.'}
      </p>

      <dl className="mt-5 space-y-2 rounded-2xl bg-sand p-4 text-sm">
        <div className="flex justify-between gap-4">
          <dt className="text-ink-muted">Data</dt>
          <dd className="font-semibold capitalize">{date}</dd>
        </div>
        <div className="flex justify-between gap-4">
          <dt className="text-ink-muted">Horário</dt>
          <dd className="font-semibold">{time}</dd>
        </div>
        <div className="flex justify-between gap-4">
          <dt className="text-ink-muted">Pessoas</dt>
          <dd className="font-semibold">{quantity}</dd>
        </div>
        <div className="flex justify-between gap-4">
          <dt className="text-ink-muted">Modelo de preço</dt>
          <dd className="font-semibold">{priceTypeLabel(departure.priceType)}</dd>
        </div>
        <div className="flex justify-between gap-4 border-t border-ink/10 pt-2">
          <dt className="text-ink-muted">Total estimado</dt>
          <dd className="font-display text-base font-bold">{formatPrice(estimatedTotal)}</dd>
        </div>
      </dl>

      <dl className="mt-4 space-y-2 rounded-2xl bg-sand p-4 text-sm">
        <div className="flex justify-between gap-4">
          <dt className="text-ink-muted">Nome</dt>
          <dd className="font-semibold">{customer.name}</dd>
        </div>
        <div className="flex justify-between gap-4">
          <dt className="text-ink-muted">E-mail</dt>
          <dd className="font-semibold">{maskEmail(customer.email)}</dd>
        </div>
        <div className="flex justify-between gap-4">
          <dt className="text-ink-muted">Telefone</dt>
          <dd className="font-semibold">{maskPhone(customer.phone)}</dd>
        </div>
        {customer.cpf ? (
          <div className="flex justify-between gap-4">
            <dt className="text-ink-muted">CPF</dt>
            <dd className="font-semibold">{maskCpf(customer.cpf)}</dd>
          </div>
        ) : null}
      </dl>

      <p className="mt-2 text-xs text-ink-muted">
        Valor estimado. O preço final é sempre confirmado pelo operador no momento da reserva.
      </p>

      {errorMessage ? (
        <p role="alert" className="mt-4 rounded-2xl bg-red-50 px-4 py-3 text-sm text-red-700">
          {errorMessage}
        </p>
      ) : null}

      <div className="mt-6 flex gap-3">
        <button type="button" onClick={onBack} disabled={submitting} className="btn-secondary flex-1">
          Voltar
        </button>
        <button type="button" onClick={onEdit} disabled={submitting} className="btn-secondary flex-1">
          Editar dados
        </button>
      </div>

      {/* Política de cancelamento do MARKETPLACE (ADR-016), sempre antes do
          botão "Confirmar reserva", com as condições concretas visíveis — vem
          só de `MARKETPLACE_CANCELLATION_POLICY`, nunca de
          `tour.cancellationPolicy` do operador. Só exibição: sem checkbox de
          aceite (decisão de produto pendente, ADR-016). A rota server-side
          envia `id`/`version` em `marketplacePolicy`; a gravação do snapshot
          upstream depende da migration 0080 aplicada/verificada no ambiente
          alvo (CANCELLATION_POLICY_SNAPSHOT_PENDING). A UI não prova persistência.
          Um único bloco: aparece com o checkout ligado (`onConfirm`), na
          tentativa bloqueada por 409 ou quando a página entrega a política. */}
      {showPolicy ? (
        <section
          aria-labelledby="booking-review-cancellation-policy"
          className="mt-6 rounded-2xl bg-foam px-4 py-3"
          data-testid="booking-review-cancellation-policy"
          data-policy-id={MARKETPLACE_CANCELLATION_POLICY.id}
          data-policy-version={MARKETPLACE_CANCELLATION_POLICY.version}
        >
          <h4 id="booking-review-cancellation-policy" className="text-sm font-semibold">
            {MARKETPLACE_CANCELLATION_POLICY.title}
          </h4>
          <p className="mt-1 text-xs text-ink-muted">{MARKETPLACE_CANCELLATION_POLICY.summary}</p>
          <ul className="mt-2 list-disc space-y-1 pl-4 text-xs text-ink-muted" data-testid="booking-review-cancellation-terms">
            {MARKETPLACE_CANCELLATION_POLICY.terms.map((term) => (
              <li key={term}>{term}</li>
            ))}
          </ul>
        </section>
      ) : null}
      {onConfirm && !confirmationBlocked ? (
        <button
          type="button"
          onClick={onConfirm}
          disabled={submitting}
          className="btn-primary mt-3 w-full disabled:cursor-not-allowed disabled:opacity-40"
        >
          {submitting ? 'Confirmando...' : 'Confirmar reserva'}
        </button>
      ) : null}
    </div>
  );
}
