# Pagamento (Pix) — contrato real, wiring completo, publicado atrás de feature flag

Data: 2026-09-02
Status: **contrato real confirmado e implementado ponta a ponta (tipos, rotas internas, client server-only, client do navegador, UI, testes) — código publicado em `main`/produção (`217c5bc`), gate server-side confirmado ao vivo contra `https://toursflow.com.br` (`422 PAYMENT_PROVIDER_NOT_ENABLED`, sem chamada upstream). Nenhuma chamada real ao NauticFlow foi feita a partir do ToursFlow.** O estado das flags financeiras do NauticFlow em Production (`MARKETPLACE_PAYMENTS_ENABLED`, `MARKETPLACE_PAYMENTS_MODE`, `MARKETPLACE_WITHDRAWAL_PAYOUT_ENABLED`) deve ser confirmado diretamente no ambiente antes de qualquer E2E financeiro — não deve ser assumido a partir desta documentação ou de sessões anteriores. Em Production/main, as flags do ToursFlow permanecem `false` independentemente desse estado; apenas o Preview da branch explicitamente autorizada pode ativar a interface. Essa condição não confirma isolamento, proteção de acesso ou uso de credenciais de homologação no Preview, nem autoriza testes financeiros reais. Production/main permanecem fail-closed; qualquer validação financeira exige ambiente isolado e autorização separada.

## Contrato real do NauticFlow

### Criar/reexibir pagamento Pix

```
POST /api/marketplace/bookings/{bookingId}/payment
Authorization: Bearer <TOURSFLOW_API_SECRET>
X-ToursFlow-Client-Key: <HMAC-SHA256 do IP, calculado server-side>
Idempotency-Key: <uuid>
Content-Type: application/json

{ "paymentMethod": "pix" }
```

**Nunca envia `amount`** — o NauticFlow recalcula o valor a partir da
reserva (`bookingId`). Se `MARKETPLACE_PAYMENTS_ENABLED` estiver desligada
no NauticFlow, a chamada falha com `PAYMENT_PROVIDER_NOT_ENABLED` antes de
criar qualquer tentativa/cobrança — o estado atual dessa flag em Production
deve ser confirmado diretamente no ambiente do NauticFlow, não assumido a
partir desta documentação.

### Consultar status (polling)

```
GET /api/marketplace/bookings/{bookingId}
Authorization: Bearer <TOURSFLOW_API_SECRET>
X-ToursFlow-Client-Key: <HMAC-SHA256 do IP, calculado server-side>
```

Somente leitura, sem `Idempotency-Key`. Devolve a "view" da reserva:
`bookingId`, `bookingStatus`, `holdExpiresAt`, `quantity`, `priceCents`,
`totalCents`, `payment: { status, method }` e `pix: { payload,
encodedImage?, expirationDate }` só enquanto o pagamento está `pending`,
o hold ainda vale e a expiração do Pix, se informada, ainda está no futuro. O ToursFlow rejeita uma resposta com `bookingId` diferente
do solicitado com `503 PAYMENT_SERVICE_UNAVAILABLE`, tanto na consulta
local quanto na leitura que segue a criação.

**Correção (30/09/2026, conferido no código do NauticFlow Production
`ede8fb0`):** o POST **não** devolve a mesma view — devolve a tentativa
(`{ paymentId, status, paymentMethod, amountCents, currency, pix? }`,
`MarketplacePaymentAttemptDTO`). Antes, o navegador lia `payment.status`
(ausente → sempre "pending", inclusive num replay já `paid`) e
`totalCents` (ausente → preço inválido até o 1º polling). Agora a rota
POST do ToursFlow faz o POST e, em seguida, o GET, e devolve a view
do GET, que não identifica a tentativa de pagamento. O Pix retornado pelo
POST nunca é combinado com essa view. O Pix do GET só é repassado enquanto
o pagamento estiver `pending` e tanto o hold quanto a expiração do Pix
(quando informada) ainda valerem pelo relógio do servidor.

A interface esconde o código no primeiro prazo a vencer entre o Pix e o
hold, independentemente do polling. Com `expirationDate: null`, vale o
prazo do hold.

### Semântica de nova tentativa (contrato NauticFlow `ede8fb0`)

- **Mesma `Idempotency-Key`** → replay: devolve a tentativa existente
  (antes de checar hold) e reconcilia a cobrança no Asaas por
  `externalReference` — nunca cobrança duplicada. É o que o botão
  "Tentar gerar Pix novamente" faz depois de erro ambíguo/transitório.
- **`Idempotency-Key` nova** → só cria outra tentativa se nenhuma estiver
  `pending`/`paid` (índice único `payments_one_active_per_reservation`);
  senão `PAYMENT_ALREADY_ACTIVE`. Depois de `failed` é "retry legítimo"
  (comentário da migration 0052) — é o que "Gerar novo Pix" faz. Hold
  vencido → `HOLD_EXPIRED`, sem cobrança.

**Estados confirmados de `payment.status`:** `pending`, `paid`, `failed`,
`refunded`, `partially_refunded`. `manual_review` **não é** um status
confirmado do contrato — removido da modelagem depois de revisão; se vier
a existir, precisa ser confirmado antes de qualquer código assumir isso
de novo.

Modelagem completa: `src/types/payment.ts` (comentário no topo do arquivo
espelha exatamente este contrato).

## Arquitetura implementada (trust boundary)

```
Browser
   │  fetch same-origin, sem credencial nenhuma
   ▼
ToursFlow server           <- src/app/api/bookings/[bookingId]/payment/route.ts
   │  IP confiável -> HMAC (X-ToursFlow-Client-Key), sempre server-side
   │  Authorization: Bearer <TOURSFLOW_API_SECRET>
   ▼
NauticFlow                  <- cria cobrança no Asaas, aplica split, recebe webhook
   │
   ▼
Asaas
```

O navegador **nunca** fala com o NauticFlow nem com o Asaas — só com a
própria rota do ToursFlow, exatamente como o fluxo de booking
(`/api/bookings`). Nenhum arquivo alcançável pelo bundle do navegador lê
`TOURSFLOW_API_SECRET` (confirmado por grep antes de cada entrada deste
documento).

## Arquivos

| Arquivo | Camada | Responsabilidade |
|---|---|---|
| `src/types/payment.ts` | contrato | Tipos exatos do contrato real (`PaymentStatus`, `NauticFlowBookingPaymentView`, `PaymentErrorCode`) |
| `src/lib/payment-errors.ts` | server | `PaymentApiError` (status + code + message), mesmo padrão de `booking-errors.ts` |
| `src/lib/payment-error-messages.ts` | server + client | Mensagem segura por `PaymentErrorCode` (+ `NETWORK_ERROR`, só do cliente) |
| `src/lib/payment-validation.ts` | server | Whitelist: só `bookingId` (UUID), `Idempotency-Key`, `paymentMethod: "pix"` — nunca `amount` |
| `src/lib/nauticflow-payments.ts` | server-only | Único módulo que fala com o NauticFlow para pagamento — lê `TOURSFLOW_API_SECRET` |
| `src/lib/http-guards.ts` | server | Origin/Sec-Fetch-Site, Content-Type, limite real de corpo — extraído de `/api/bookings` (Fase 2) para ser reaproveitado aqui sem duplicar |
| `src/app/api/bookings/[bookingId]/payment/route.ts` | server | `POST` (criar Pix) e `GET` (status/polling) — únicas rotas do ToursFlow para pagamento |
| `src/lib/payment-client.ts` | client | `PaymentClient` (interface), `ToursFlowPaymentClient` (real — chama só as rotas acima), `NotImplementedPaymentClient` (mantido) |
| `src/components/tours/PixPayment.tsx` | client (`'use client'`) | QR/copia-e-cola, countdown, polling, os 5 estados reais + `reconciling`/`expired` (derivados; countdown local nunca decide settlement — ver changelog 2026-09-29) |
| `src/components/tours/BookingVoucher.tsx` | client | Tela final (reserva confirmada) — comprovante ToursFlow + compartilhamento manual via WhatsApp (ver ADR-017 em DECISIONS.md) |
| `src/lib/whatsapp-voucher.ts` | puro/testável | Monta a mensagem do comprovante e a URL `wa.me` — só campos públicos, nenhum campo de PII no tipo de entrada |
| `src/test/fake-payment-client.ts` | teste | Fake em memória — nunca importado por código de produção |

## `client-ip.ts` generalizado

`getTrustedClientIp()` passou a receber `onUnavailable: () => never` em
vez de lançar `BookingApiError` fixo — permite ser reaproveitado pela
rota de pagamento (que lança `PaymentApiError`) sem acoplar o módulo
compartilhado a um tipo de erro específico. Mesmo padrão já usado em
`readBodyWithLimit()` (`http-guards.ts`). Comportamento idêntico ao
anterior, só a forma de sinalizar erro mudou — testado (`client-ip.test.ts`).

## Feature flag — e por que ela sozinha NUNCA foi suficiente

`BOOKING_CHECKOUT_ENABLED` e `PAYMENTS_UI_ENABLED` (`src/lib/feature-flags.ts`)
só ficam `true` em build Preview da Vercel para a branch
`frontend/mobile-booking-ux`. A condição é derivada das variáveis de sistema
`VERCEL_ENV=preview` e `VERCEL_GIT_COMMIT_REF=frontend/mobile-booking-ux`,
congeladas por `next.config.mjs`; não existe env var própria que possa ligar
o fluxo. Production (inclusive `main`), outros Previews, build local e testes
sem esses valores exatos falham fechados (`false`).

O Preview autorizado ativa a flag neste build, mas isso não é autorização para usar o checkout. Antes de qualquer uso, confirme que a migration `0080_marketplace_policy_snapshot.sql` foi aplicada e verificada no NauticFlow, que o deployment está isolado e que as credenciais/integrações são de homologação. A flag não converte chamadas de rede em mocks nem prova isolamento ou credenciais sandbox. Até essas confirmações e autorização separada, não use o fluxo de reserva/Pix em Preview; os testes desta worktree usam somente rede mockada.

Fora desse Preview, em especial em Production/main, aplica-se o comportamento bloqueado:

- `BookingConfirmation` não recebe `onPayWithPix` — mostra só o aviso de
  que pagamento vem depois.
- Os steps `payment-pix`/`voucher` de `BookingSelector` são inatingíveis
  pela UI real — só testados diretamente.

**Achado de segurança corrigido em 2026-09-02 (ADR-012): "a UI esconde o
botão" nunca foi uma proteção de segurança.** Até essa correção,
`POST`/`GET /api/bookings/[bookingId]/payment` não verificavam a flag —
um `curl`/`fetch` direto à rota, com headers corretos, chegaria ao
NauticFlow de verdade, independente do que a UI mostrasse. Corrigido:
`throwIfPaymentsDisabled()` é a **primeira** checagem de ambos os
handlers (antes de Origin, Content-Type, parsing) — a rota falha fechada
por conta própria, não porque o React não oferece o botão.

**Cadeia de defesa em profundidade real, hoje:**

```
Browser
   │  (nenhum botão "Pagar com Pix" — mas isso é UX, não segurança)
   ▼
ToursFlow server-side feature gate      <- throwIfPaymentsDisabled(), PRIMEIRA linha da rota
   │  (mesma constante PAYMENTS_UI_ENABLED, checada aqui de verdade)
   ▼
ToursFlow server-side auth/client-key   <- Origin, Content-Type, IP confiável -> HMAC, Bearer
   ▼
NauticFlow feature gate                  <- MARKETPLACE_PAYMENTS_ENABLED (independente, do outro lado)
   ▼
Asaas
```

Cada camada falha fechada por conta própria — nenhuma depende da anterior
ter funcionado. Confirmado por teste (`route.disabled.test.ts`, sem mock
de `feature-flags`, exercitando o valor real `false`) e por chamada
`curl` real contra o dev server local (`POST`/`GET` bem-formados, ambos
`422 PAYMENT_PROVIDER_NOT_ENABLED` em menos de 1 segundo — tempo
incompatível com uma tentativa real de rede ao NauticFlow).

**`GET` também está travado**, apesar de não ter efeito financeiro —
decisão deliberada (não existe status de pagamento legítimo para
consultar com a flag off; reduz superfície de leitura sem custo real).
Ver ADR-012 para a análise completa.

Ativar o fluxo em Production exige: `MARKETPLACE_PAYMENTS_ENABLED` ligada
em produção no NauticFlow **e** revisão explícita autorizando a mudança de
código/flag — as duas, não uma ou outra. A condição de Preview acima não
altera nem habilita Production.

**Camada abaixo, também travada (ADR-013):** `BOOKING_CHECKOUT_ENABLED`
(mesmo arquivo, mesmo padrão) controla se existe reserva/hold público —
logicamente anterior a esta flag, já que não há pagamento sem uma reserva
primeiro. Usa a mesma condição restrita ao Preview autorizado e permanece
`false` em Production/main, local e outros Previews, com trava server-side em
`POST /api/bookings` (`throwIfBookingCheckoutDisabled()`). Detalhe:
[RESERVAS-SERVER-TO-SERVER.md](RESERVAS-SERVER-TO-SERVER.md),
[SECURITY.md](SECURITY.md#16-rota-de-reserva-também-falha-fechada-server-side--booking_checkout_enabled-adr-013).

## Idempotência (dois conceitos separados)

- **Idempotency-Key da reserva** (`idempotencyKeyState` em
  `BookingSelector`) — já existia desde a Fase 2/3, usada em
  `/api/bookings`.
- **Idempotency-Key do pagamento** (`paymentIdempotencyKey`, novo) —
  gerada uma única vez ao entrar no step `payment-pix`
  (`createIdempotencyKey()`), reaproveitada em qualquer retry dentro da
  mesma tentativa de pagamento, resetada para `null` depois de um
  `onPaid` (sucesso definitivo) — a próxima tentativa de pagamento
  (ex.: nova reserva) sempre recebe key nova.

`GET` (polling) nunca precisa de `Idempotency-Key` — é leitura pura,
nunca cria nada.

Recuperação de falha na criação do Pix (`PixPayment`, 30/09/2026): o
`bookingId` nunca se perde (estado do `BookingSelector`). Erro
ambíguo/transitório (`NETWORK_ERROR`, `PAYMENT_SERVICE_UNAVAILABLE`,
`INTERNAL_ERROR`, `PAYMENT_PROVIDER_ERROR`, `RATE_LIMITED`,
`CLIENT_IP_UNAVAILABLE`, `INVALID_CLIENT_KEY`, `UNAUTHORIZED`) →
"Verificar pagamento" (GET) ou, em uma ação separada, "Tentar gerar Pix
novamente" com a **mesma** key. `PAYMENT_ALREADY_ACTIVE`,
`HOLD_EXPIRED`, `BOOKING_NOT_PENDING`, `BOOKING_NOT_FOUND` no POST e
`PAYMENT_IDEMPOTENCY_CONFLICT` mantêm a verificação por GET. Um GET com
HTTP 404 e `BOOKING_NOT_FOUND` encerra a recuperação e remove a referência
daquela reserva. Após conflito de idempotência, a tela mantém o replay
da mesma key bloqueado mesmo se a consulta voltar a indicar pagamento
pendente sem Pix. Demais códigos exibem a mensagem de erro. Com `failed`
confirmado e reserva ainda pagável, "Gerar novo Pix" usa uma key **nova**
(`BookingSelector` remonta o `PixPayment` com `key={paymentIdempotencyKey}`).
Se a key inicial ou sua rotação não puder ser salva e conferida, a tela
mantém a verificação manual por GET.

A view de pagamento só inclui Pix para uma reserva `pendente` com hold
válido no futuro e pagamento `pending`. O Pix precisa ter payload não
vazio, imagem opcional em formato string e expiração futura válida ou
`null`. A remoção do Pix preserva os dados de reserva e pagamento para
verificação.

## Recuperação depois de reload (ADR-018)

Achado HIGH do Codex `review-murpf4bf-6614rm`. Desde 02/10/2026, com
`PAYMENTS_UI_ENABLED`, o checkout sobrevive a um reload da aba (o caso do
app do banco).

- **O que fica guardado:** `sessionStorage` com `bookingId`,
  `departureId` e `paymentIdempotencyKey`. Sem PII. Detalhes em
  `src/lib/booking-recovery.ts`.
- **Ao recarregar:** a UI faz só `GET /api/bookings/{id}/payment`, nunca
  POST automático, e reconstrói:

| Resposta do GET | O que a UI mostra |
|---|---|
| `paid` | Voucher pelo registro de recuperação ou confirmação “Pix recebido” pelo marcador de rota, com a saída “Fazer outra reserva”. |
| `pending` com Pix utilizável | Exibe o código Pix e acompanha o pagamento por GET. |
| `pending` sem Pix utilizável | Mantém a recuperação por GET. Com chave salva e reserva apta a pagamento, pode oferecer replay explícito com a mesma chave. |
| `failed` | “Gerar novo Pix” com chave nova enquanto a reserva aceita pagamento. Com hold inutilizável ou reserva encerrada, oferece “Fazer outra reserva”. |
| `refunded` ou `partially_refunded` | Exibe o estado do estorno e oferece “Fazer outra reserva”. |
| `payment: null` com chave salva | Mantém a tentativa em verificação por GET mesmo com hold inutilizável ou reserva encerrada. O replay explícito usa a mesma chave enquanto a reserva aceita pagamento. |
| `payment: null` sem chave salva, com reserva ainda apta a pagamento | Volta à confirmação da reserva. |
| `payment: null` sem chave salva, com reserva cancelada ou hold vencido | Oferece “Fazer outra reserva”. |

- **Retry explícito:** usa a chave salva, inclusive quando o marcador
  por rota é o único registro de recuperação. "Gerar novo Pix" depois
  de `failed` exige status `pendente` e hold válido no clique e antes de solicitar o Pix.
  A nova chave é gravada e relida do storage antes do POST. Se a gravação
  falhar, a tela mantém a chave anterior e oferece “Verificar pagamento”.
- **Erro de rede:** a referência é mantida e aparece "Verificar
  novamente".
- **GET com HTTP 404 e `BOOKING_NOT_FOUND`:** encerra a recuperação, remove a
  referência dessa reserva do registro, quando presente, e limpa o marcador
  da rota atual se ele aponta para o mesmo `bookingId`. A regra vale para
  tentativas novas e recuperadas. Com outro HTTP status, a referência e a
  verificação por GET continuam disponíveis.
- **Depois de pago:** o registro permite reabrir o voucher. Na recuperação
  só por marcador, “Fazer outra reserva” limpa o marcador correspondente.

**Atualização (v2).** A recuperação não depende mais do catálogo de
venda.

- **Escopo:** é definido por `tourSlug`, e o storage guarda `departsAt`
  para exibir a data. Com catálogo vazio ou saída esgotada, o voucher e o
  Pix continuam recuperáveis.
- **GET com `payment: null` e hold vencido ou reserva cancelada:** com
  chave de pagamento salva, a tela mantém a reconciliação por GET, com
  "Verificar pagamento" disponível enquanto o resultado estiver incerto.
  Isso vale também após replay explícito, verificação manual ou recusa
  da criação por `HOLD_EXPIRED` / `BOOKING_NOT_PENDING`. A ausência de
  uma tentativa nesta leitura não comprova ausência de cobrança.
- **Com tentativa `pending`:** a reconciliação continua, mesmo com o
  prazo local vencido.

**Atualização (v3).** Agora há várias reservas por aba.

- **Estrutura:** um registro com uma entrada por `bookingId`; o
  `tourSlug` é só o índice de busca.
- **Passeios diferentes:** reservar o passeio B não apaga a recuperação
  do passeio A, e cada um é recuperado na própria página.
- **Remoção:** "Fazer outra reserva" e `BOOKING_NOT_FOUND` removem só a
  entrada atual.
- **Mesmo passeio:** se já existe uma reserva recuperável dele, a tela
  retoma essa reserva por GET em vez de criar outra.

**Atualização (07/10/2026).**

- **Recuperação independente do catálogo:** com o passeio despublicado
  (404) ou o catálogo fora do ar (erro), os boundaries do segmento
  montam a recuperação via `BookingRecoveryFallback`, só por GET. Sem
  reserva salva, aparece o 404 ou o erro de sempre.
- **Pix pendente sem QR:** aparece "Recuperar Pix", que faz o POST de
  replay com a **mesma** key salva, só no clique. Nunca há POST
  automático no reload.

- **Recuperação legada por rota (sem `tourSlug`):** o reload começa por GET.
  Com hold válido, se ainda não há pagamento ou se ele está pendente sem
  código, "Recuperar
  Pix" reutiliza a chave salva em um clique explícito. Com `failed` e hold
  válido, "Gerar novo Pix" só envia o POST depois de gravar e reler a nova
  chave no marcador da mesma reserva.

**Estados finais (07/10/2026).** "Gerar novo Pix" só aparece se a reserva
ainda aceita pagamento (`isBookingPayable`: não `cancelada`/`confirmada`
e hold no futuro).

- **`failed` com reserva expirada ou cancelada, `refunded` e
  `partially_refunded`:** mostram o estado e "Fazer outra reserva", que
  remove só o `bookingId` atual.
- **`HOLD_EXPIRED` / `BOOKING_NOT_PENDING` ao criar o Pix:** um GET
  decide o estado da tentativa e quais ações da tabela acima se aplicam.
  Se o pagamento estiver pendente e sem Pix utilizável após a recusa,
  a ação disponível é “Verificar pagamento”.

- **Pagamento pendente:** nunca ganha saída.

## CPF obrigatório no checkout com Pix

Contrato real (NauticFlow `ede8fb0`): `POST /bookings` aceita CPF
opcional (11 dígitos se informado), mas a criação do Pix exige CPF/CNPJ
válido do cliente, senão devolve `CUSTOMER_DOCUMENT_REQUIRED` (checagem
dentro da RPC da migration 0059, antes de qualquer cobrança). Não existe
endpoint para corrigir o CPF de uma reserva já criada.

Regra (02/10/2026, achado [medium] do Codex `review-muroohvc-k067jh`):
com `PAYMENTS_UI_ENABLED`, o CPF válido (checksum) é obrigatório **antes**
de criar a reserva:

- `CustomerForm` com `cpfRequired`: rótulo "obrigatório para pagar com
  Pix", `aria-required`, sem avançar para a revisão.
- `BookingSelector.handleConfirmBooking` confere de novo antes do POST.
- `/api/bookings` recusa (400 `INVALID_REQUEST`) sem CPF válido quando
  `PAYMENTS_UI_ENABLED` — cobre chamada direta/build antigo.
- Com pagamentos OFF, o CPF continua opcional (comportamento anterior).
- CPF enviado só em dígitos (`normalizeCpf`), igual ao validado.
- Defesa residual: se `CUSTOMER_DOCUMENT_REQUIRED` ainda vier, o
  `PixPayment` mostra erro explícito sem retry, sem nova reserva e sem
  nova cobrança (a mensagem não promete corrigir o CPF da reserva).

## Política de cancelamento no checkout

Desde 02/10/2026 o `BookingReview` exibe, antes de "Confirmar reserva",
a política aprovada `MARKETPLACE_CANCELLATION_POLICY`
(`toursflow-standard`, versão `2026-10`; texto em
`src/lib/marketplace-cancellation-policy.ts`):

1. Cancelamentos com pelo menos 48 horas de antecedência: reembolso integral.
2. Cancelamentos entre 24 e 48 horas antes do passeio: reembolso de 50%.
3. Cancelamentos com menos de 24 horas de antecedência: sem reembolso.
4. Não comparecimento (no-show): sem reembolso.
5. Cancelamento pelo operador por condições climáticas, condições
   marítimas, segurança ou impossibilidade operacional: o cliente escolhe
   entre remarcação ou reembolso integral.
6. Reembolsos aprovados são processados pelo mesmo meio de pagamento da
   reserva, respeitando o prazo operacional desse meio.

Sem checkbox de aceite (ADR-016). A rota server-side do ToursFlow envia
`marketplacePolicy` com `id`/`version` ao NauticFlow conforme o contrato
§12 (ver `RESERVAS-SERVER-TO-SERVER.md`). A persistência do snapshot no
NauticFlow depende da migration `0080_marketplace_policy_snapshot.sql`
estar aplicada e verificada no ambiente alvo; essa confirmação permanece
pendente (`CANCELLATION_POLICY_SNAPSHOT_PENDING`). Não confundir o payload
enviado com uma gravação confirmada.

`TOURSFLOW_AUTH=VALIDATED` em 02/10/2026 (sonda com departure
inexistente: `404 DEPARTURE_NOT_FOUND`). E2E financeiro ainda não
executado.

## Segurança

- **`amount` nunca sai do ToursFlow.** Nem o `PaymentClient` do
  navegador, nem a rota interna, nem `nauticflow-payments.ts` aceitam ou
  enviam esse campo — confirmado por grep. O valor mostrado
  (`totalCents`) sempre vem da resposta do NauticFlow.
- **PII:** `PixPayment`/`BookingVoucher` continuam sem tocar
  `cpf`/`email`/`phone`/`customer` — o pagamento opera só sobre
  `bookingId` (já criado com esses dados na Fase 3). A mensagem de
  compartilhamento do WhatsApp (`whatsapp-voucher.ts`) segue a mesma
  regra: o tipo de entrada (`VoucherShareData`) não tem campo de
  nome/CPF/e-mail/telefone do comprador, Idempotency-Key nem id técnico
  de payment provider — não porque um filtro os remove, mas porque a
  interface nunca os aceita. `tourName`/`boardingPointName`/
  `boardingPointReference` chegam por prop explícita (nunca por URL,
  nunca persistidos em localStorage/sessionStorage).
- **Erros nunca vazam detalhe técnico:** todo `PaymentApiError`/
  `PaymentClientError` vira uma das 17 mensagens curadas em
  `payment-error-messages.ts` — nunca o texto bruto do NauticFlow/Asaas.
- **`CUSTOMER_DOCUMENT_REQUIRED`:** o NauticFlow pode exigir CPF para
  Pix — mapeado com mensagem própria ("Para pagar com Pix, informe o CPF
  nos dados do comprador"). Como o CPF já é coletado (opcional) na Fase 2,
  isso é um erro possível de acontecer de verdade quando o fluxo for
  ligado — a UI trata, mas não força o campo a virar obrigatório no
  formulário (fora do escopo desta entrada).

## O que ainda falta (não bloqueante para esta entrega, bloqueante para publicar)

1. Ligar `MARKETPLACE_PAYMENTS_ENABLED` em produção no NauticFlow.
2. Ligar `PAYMENTS_UI_ENABLED` no ToursFlow — só com revisão explícita.
3. **E2E financeiro real da primeira venda** — nenhuma chamada real foi
   feita nesta entrega nem nas anteriores; a primeira transação real
   (mesmo de teste, com Asaas sandbox ou produção controlada) continua
   pendente, e precisa de um mecanismo de cleanup/estorno definido antes
   de acontecer (mesma ressalva do booking, ver
   [DECISIONS.md](DECISIONS.md), ADR-009).
4. Decidir se CPF deve virar obrigatório no `CustomerForm` quando o
   passeio aceitar Pix (hoje é opcional) — para reduzir a chance real de
   `CUSTOMER_DOCUMENT_REQUIRED` no fluxo.

## PLANEJADO / NÃO IMPLEMENTADO

- Qualquer chamada real ao endpoint de pagamento (nenhuma foi feita).
- `PAYMENTS_UI_ENABLED = true` em Production/main, build local ou qualquer
  Preview fora de `frontend/mobile-booking-ux` continua bloqueado. O Preview
  dessa branch é a única exceção técnica; não use o checkout nele até a
  migration 0080 estar aplicada/verificada, o isolamento confirmado e haver
  autorização separada.
- Cartão, split visível ao ToursFlow, webhook (o ToursFlow nunca recebe
  webhook do Asaas — isso é responsabilidade do NauticFlow), voucher
  operacional real do NauticFlow (formato/entrega ainda não definidos —
  `BookingVoucher` é só o comprovante ToursFlow do lado turista, com
  compartilhamento manual via WhatsApp; não é, nem substitui, o voucher
  operacional do NauticFlow — ver ADR-017 em DECISIONS.md).
- Envio automático de WhatsApp (WhatsApp Business API/Meta) — hoje o
  compartilhamento é sempre uma ação explícita do turista
  (`https://wa.me/?text=...`, sem número de destino). Envio automático
  ao telefone do comprador quando o pagamento é confirmado é evolução
  futura separada, não implementada — exigiria credenciais de
  provedor/Meta, templates aprovados, consentimento/base legal, retry e
  observabilidade (ver ADR-017).
