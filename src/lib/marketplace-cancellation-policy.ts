import 'server-only';

/**
 * Política de cancelamento/reembolso do MARKETPLACE, enviada ao NauticFlow
 * como `marketplacePolicy` em toda criação de reserva (contrato da API
 * pública do NauticFlow, seção 12). O NauticFlow grava uma cópia imutável
 * dela na reserva.
 *
 * Definida só no servidor: `createNauticFlowBooking` monta o campo a partir
 * desta constante e nunca a partir do corpo enviado pelo navegador.
 *
 * Versionada: toda mudança de texto exige `version` nova. Mudar o texto e
 * manter a versão faz um replay com a mesma Idempotency-Key responder
 * `409 MARKETPLACE_POLICY_CONFLICT`.
 */
export interface MarketplaceCancellationPolicy {
  id: string;
  version: string;
  title: string;
  summary: string;
  terms: readonly string[];
}

export const MARKETPLACE_CANCELLATION_POLICY: MarketplaceCancellationPolicy = {
  id: 'toursflow-standard',
  version: '2026-10',
  title: 'Cancelamento e reembolso',
  summary:
    'Reembolso integral com pelo menos 48 horas de antecedência, 50% entre 24 e 48 horas antes do passeio e sem reembolso com menos de 24 horas ou em caso de não comparecimento.',
  terms: [
    'Cancelamentos solicitados com pelo menos 48 horas de antecedência: reembolso integral.',
    'Cancelamentos solicitados entre 24 e 48 horas antes do passeio: reembolso de 50%.',
    'Cancelamentos com menos de 24 horas de antecedência: sem reembolso.',
    'Não comparecimento (no-show): sem reembolso.',
    'Se o passeio for cancelado pelo operador por condições climáticas, condições marítimas, segurança ou impossibilidade operacional, você pode escolher entre remarcação ou reembolso integral.',
    'Reembolsos aprovados são processados pelo mesmo meio de pagamento utilizado na reserva, respeitando o prazo operacional do meio de pagamento.',
  ],
};
