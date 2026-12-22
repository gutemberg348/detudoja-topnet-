# Regras de negócio do Brasil Cashback

Referência para desenvolvimento, suporte e tesouraria. A leitura cobre o checkout local sobre o commit `5538e50`, incluindo as alterações financeiras no diretório de trabalho. Valores padrão vêm do código. As configurações da VPS, o extrato bancário e o histórico de produção precisam ser conferidos no ambiente em que as operações ocorreram.

## Fluxos

- [Contas, identidade e permissões](#contas-identidade-e-permissões)
- [Lojas, catálogo, vendas e pedidos](#lojas-catálogo-vendas-e-pedidos)
- [Serviços, entregas e comunicação](#serviços-entregas-e-comunicação)
- [Carteiras, depósitos e pagamentos](#carteiras-depósitos-e-pagamentos)
- [Comissão, rede e liberação](#comissão-rede-e-liberação)
- [Saques e repasses](#saques-e-repasses)
- [Cancelamentos, estornos e disputas](#cancelamentos-estornos-e-disputas)
- [Segurança financeira](#segurança-financeira)
- [Operação e conciliação](#operação-e-conciliação)

## Contas, identidade e permissões

| Tema | Regra observada |
| --- | --- |
| Conta e sessão | O app e o painel administrativo têm audiências JWT distintas. O backend valida login por senha e permite login social no app. Google e Apple fornecem a identidade ao backend, que cria a sessão da plataforma. |
| CPF e perfil | O usuário pode completar o CPF quando ainda estiver ausente e a conta for elegível. A correção de um CPF já cadastrado passa pelo suporte. A alteração administrativa impede a troca enquanto houver saques ou repasses em aberto, exige nova verificação e registra auditoria. |
| KYC | Envio de documento e selfie cria solicitação com arquivos privados. A análise depende do modo configurado. O painel permite revisão e decisão. A aprovação leva a conta ao `TIER_2`. Revogar um KYC aprovado bloqueia a conta e os perfis comerciais, revoga as sessões de renovação e registra auditoria. |
| Comprador | O pagamento de pedido ou cobrança exige CPF cadastrado. A loja e seus operadores estão sujeitos às regras contra autocompra. Preços e elegibilidade da venda são conferidos no servidor. |
| Lojista e autônomo | A operação comercial exige os estados de conta, perfil comercial e KYC previstos para a jornada. Para venda autônoma, o código exige `TIER_2`, KYC aprovado e coincidência da identidade com o documento comercial. Para QR da loja, exige também chave Pix ativa do titular. |
| Equipe | O dono tem acesso à operação da loja. Vínculo ativo de funcionário permite somente as funções concedidas, como gerar cobrança, gerenciar pedidos e atender chat. |
| Administração financeira | A API aplica papéis administrativos. Aprovar ou recusar saque, alterar a política de saque e ajustar saldo exige `financeiro` ou `super_admin`. Ajustes geram lançamento `AJUSTE_ADMIN` com identificação do administrador. A política de saque de cada tipo de carteira pode ser alterada pelo painel. |

[Autenticação](../apps/api/src/modules/auth/auth.service.js) · [KYC](../apps/api/src/modules/kyc/kyc.service.js) · [Correção administrativa de CPF](../apps/api/src/modules/admin/admin-users.service.js#L137) · [Permissões de loja](../apps/api/src/modules/store-staff/store-permissions.js) · [Saques no admin](../apps/api/src/routes/admin-withdrawals.routes.js) · [Carteiras no admin](../apps/api/src/routes/admin-wallet.routes.js)

## Lojas, catálogo, vendas e pedidos

**Catálogo e descoberta.** O marketplace filtra dados pela cidade-base e pela visibilidade da loja e do produto. Lojas têm categoria, segmento e modalidades de venda. Categoria organiza a descoberta. Segmento pode definir a política comercial, a comissão e o uso de negociação pelo chat. Produtos podem ter estoque controlado e modalidades de entrega ou retirada. [Marketplace](../apps/api/src/modules/marketplace/marketplace.service.js) · [Cadastro e operação da loja](../apps/api/src/modules/seller/seller.service.js)

**Formas de venda.**

| Forma | Jornada |
| --- | --- |
| Checkout direto | O servidor carrega itens e preços do catálogo, valida modalidade e estoque, calcula subtotal, entrega e taxa de serviço, reserva estoque e cria pedido e pagamento. |
| Pedido negociado | O cliente abre o pedido pelo chat. A loja envia proposta. O cliente pode aceitar, recusar ou pagar uma proposta aceita. O pagamento fica vinculado ao mesmo pedido. |
| QR presencial da loja | Titular ou equipe autorizada gera a cobrança, se a loja tiver QR habilitado. Cobranças avulsas normais expiram em 30 minutos. O QR fixo identifica a loja e inicia uma tentativa de pagamento para o valor informado, validada no servidor. |
| Venda avulsa do autônomo | O perfil habilitado gera cobrança pelo segmento de venda autônoma, com conta Pix ativa. O pagamento confirma a cobrança e a venda vinculada. |
| Proposta de serviço | Ao aceitar, gera cobrança vinculada à proposta e à conversa. A forma pode ser online ou QR presencial. Cobranças de serviço seguem a validade do atendimento, diferente da validade de uma cobrança avulsa. |

[Criação de pedidos e propostas](../apps/api/src/modules/orders/orders.service.js) · [Criação de cobranças](../apps/api/src/modules/charges/charge.service.js#L474) · [Venda autônoma](../apps/api/src/modules/seller/seller.service.js#L719)

**Andamento do pedido.** O pedido pode aguardar pagamento ou proposta antes de ficar `RECEBIDO`. A loja avança as etapas permitidas de `RECEBIDO` para `ACEITO`, depois `PREPARANDO` e finalmente `PRONTO_RETIRADA` ou `SAIU_ENTREGA`. O cliente confirma recebimento. Na entrega vinculada, o entregador pode confirmar com o código do cliente. A conclusão do pedido pago calcula os ganhos da venda. A reserva de estoque e sua devolução têm guarda contra processamento repetido. [Transições da loja](../apps/api/src/modules/seller/seller.service.js#L1215) · [Conclusão do pedido](../apps/api/src/modules/orders/orders.service.js#L907) · [Reserva de estoque](../apps/api/src/modules/orders/order-stock.service.js)

**Limite comercial de pessoa física.** O padrão é R$ 5.000 por mês, com configuração comercial. A consulta soma pagamentos de lojas e vendas vinculados ao mesmo titular, considera cobranças em `AGUARDANDO_PAGAMENTO` e inclui pagamentos em disputa com data de pagamento. A janela é o mês em UTC. A conferência também ocorre na confirmação do pagamento. O limite comercial e o limite de saque têm regras próprias. Veja a ressalva de concorrência na seção de segurança. [Cálculo do limite](../apps/api/src/modules/earnings/commercial-limit.service.js) · [Consulta financeira do mês](../apps/api/src/modules/earnings/commercial-limit.repository.js)

## Serviços, entregas e comunicação

- O prestador cadastra serviços elegíveis, conforme segmento, modalidade e requisitos do tipo de serviço. Serviços podem ter preço fixo ou negociado. O estado de disponibilidade fica gravado e consegue permanecer ativo quando o app fecha. A busca e o despacho também consideram elegibilidade e ocupação onde aplicável.
- Um chamado pode ser direcionado ou distribuído aos entregadores elegíveis. A API controla estado, expiração e aceite do chamado. Vínculos com loja e pedido alteram quem pode receber, aceitar ou concluir. A entrega de pedido pode usar prova por código no app ou pelo link autorizado do entregador externo.
- No serviço comum pago pelo app, a confirmação do pagamento libera o atendimento para seguir. A conclusão pelo prestador calcula o líquido e inicia a proteção de 24 horas. O cliente pode contestar durante a janela. Corridas e entregas ligadas a pedido têm regras específicas de conclusão. Na corrida presencial elegível, o pagamento pode concluir uma corrida que o prestador já marcou como finalizada.
- Quando o prestador registra recebimento fora do app no fluxo autorizado, a conversa é encerrada e recebe o registro operacional. A plataforma preserva esse histórico sem gerar comissão, cashback, rede ou repasse da operação.
- Chats pessoais têm convite, aceite e bloqueio. Chats de loja, pedido e serviço verificam a participação ou a permissão comercial. Anexos privados passam pelo controle de acesso da conversa. Socket.IO atualiza as telas e a fila persistida de push entrega avisos a dispositivos cadastrados.

[Serviços e conclusão](../apps/api/src/modules/service-chats/service-chats.service.js) · [Disponibilidade](../apps/api/src/modules/service-chats/service-availability.js) · [Despacho de motoboy](../apps/api/src/modules/courier/courier-dispatch.service.js) · [Entrega externa](../apps/api/src/modules/orders/external-delivery.service.js) · [Chat pessoal](../apps/api/src/modules/personal-chats/personal-chats.service.js) · [Arquivos privados](../apps/api/src/modules/chat-media/chat-media.service.js)

## Carteiras, depósitos e pagamentos

**Carteiras.** Os valores persistidos usam centavos em `BigInt`. A posição de cada carteira se divide em disponível, pendente e bloqueada. Lançamentos explicam cada crédito, débito, bloqueio, liberação e estorno. O pagamento registra o total da compra e as composições registram a origem de cada parcela.

| Carteira padrão | Uso em compras | Saque padrão | Origem comum |
| --- | --- | --- | --- |
| Cashback | Sim | Desabilitado | Cashback da compra e indicação do consumidor |
| Saldo Pix | Sim | Habilitado | Depósito líquido e estorno da parcela Pix elegível |
| Rede | Sim | Habilitado | Bônus de rede |
| Vendas | Sim | Habilitado | Líquido de venda e indicação do vendedor |

A prioridade de consumo do saldo é **Cashback → Saldo Pix → Rede → Vendas**. Débito exige carteira elegível e saldo disponível. O backend aplica a política efetiva do tipo de carteira. Valores pendentes e bloqueados têm funções diferentes. Ganho pendente aguarda liberação. Valor bloqueado está reservado para uma operação, como um saque. [Carteiras e débito](../apps/api/src/modules/wallet/wallet.service.js) · [Modelos financeiros](../apps/api/prisma/schema.prisma#L1666)

**Depósito Pix.** O valor bruto é cobrado pelo gateway. A faixa do schema é R$ 1 a R$ 50.000 por operação e a tarifa atual de processamento é R$ 0,99. O Saldo Pix recebe o líquido após a confirmação. Um depósito de R$ 100 credita R$ 99,01. Depósito é uma entrada em carteira e fica fora da divisão de ganhos de vendas. A solicitação e a confirmação têm proteção contra repetição. [Depósito](../apps/api/src/modules/wallet-deposits/wallet-deposit.service.js) · [Faixa e taxa](../apps/api/src/modules/wallet-deposits/wallet-deposit.validator.js) · [Cálculo da taxa](../apps/api/src/modules/wallet-deposits/wallet-deposit.config.js)

**Recebimento.** Uma compra totalmente coberta pelo saldo pode ser confirmada após o débito interno. Uma compra com parcela Pix externa depende da confirmação dessa parcela. A cobrança QR implementa essa distinção, inclusive quando há saldo e Pix na mesma compra. No checkout e na proposta de pedido, existe um desvio dessa regra listado em Segurança financeira. A tela apresenta o estado persistido pelas rotas da API. [Pagamento por cobrança](../apps/api/src/modules/charges/charge.service.js#L1047) · [Checkout](../apps/api/src/modules/orders/orders.service.js#L503)

**Escolha do banco.** `PAYMENTS_PRIMARY_GATEWAY` seleciona novas operações. O padrão é Sicredi e a seleção de Asaas é explícita. Cada operação bancária guarda gateway e ambiente. A API Pix Sicredi recebe e consulta cobranças. O Multipag envia e consulta saques e repasses. Teste e produção devem ficar isolados. A aprovação manual de teste exige configuração de sandbox e gera registro de simulação. [Seleção de gateway](../apps/api/src/modules/payments/payment-gateway.js) · [Isolamento do sandbox](../apps/api/src/modules/payments/sandbox-approval.js)

## Comissão, rede e liberação

A comissão da venda é calculada sobre a base comercial. Em pedido de loja a base é o subtotal dos itens. A entrega compõe o recebível do lojista e fica fora dessa base. No pedido online, a taxa de serviço é cobrada em separado. Para venda presencial, o sistema separa da comissão primeiro a taxa de processamento, depois o cashback prioritário e então distribui o que sobrou.

O padrão de segmento sem taxa configurada é **10%**. A divisão padrão do valor distribuível é **30% cashback, 20% rede, 10% indicação do comprador, 10% indicação do vendedor e o residual para a empresa**. São percentuais da parte distribuível. O segmento pode definir uma divisão própria. A taxa da loja pode sobrescrever a comissão do segmento. Taxa de serviço online, processamento local e cashback prioritário seguem **loja → segmento → global**. [Política financeira](../apps/api/src/modules/earnings/order-earnings.config.js) · [Lançamentos de ganhos](../apps/api/src/modules/earnings/order-earnings.service.js)

| Exemplo com todos os beneficiários elegíveis | QR presencial de R$ 100 | Pedido de R$ 100 + R$ 8 de entrega + R$ 0,99 de serviço |
| --- | ---: | ---: |
| Líquido do vendedor ou lojista | R$ 90,00 | R$ 98,00 |
| Processamento ou taxa de serviço | R$ 0,99 | R$ 0,99 |
| Cashback prioritário | R$ 1,00 | R$ 0,00 |
| Cashback da divisão | R$ 2,40 | R$ 3,00 |
| Rede | R$ 1,60 | R$ 2,00 |
| Indicação do comprador | R$ 0,80 | R$ 1,00 |
| Indicação do vendedor | R$ 0,80 | R$ 1,00 |
| Residual empresa | R$ 2,41 | R$ 3,00 |
| **Total** | **R$ 100,00** | **R$ 108,99** |

**Quem recebe.** A indicação direta e o pai na matriz binária são relações distintas. A fatia de rede percorre até 20 ascendentes da matriz do vendedor e é dividida entre os qualificados. Qualificação exige conta ativa, KYC aprovado, dois indicados diretos ativos e verificados e ausência de bloqueio de ganhos de rede. As fatias sem beneficiário elegível entram no residual da empresa. A indicação do comprador é creditada em Cashback e a do vendedor em Vendas. [Qualificação](../apps/api/src/modules/network/network.qualification.js) · [Indicação e matriz](../apps/api/src/modules/auth/auth.service.js#L249) · [Rateio](../apps/api/src/modules/earnings/order-earnings.service.js#L161)

**Quando fica disponível.** Pedidos online entram em retenção de 24 horas após a conclusão. Serviço pago no app tem retenção a partir da conclusão aplicável e uma contestação em aberto impede a liberação. Venda presencial de loja e venda avulsa comum podem liberar a posição comercial assim que o pagamento for confirmado. O worker move os lançamentos de pendente para disponível. Quando existe repasse elegível, a reserva do repasse e a liberação comercial são feitas na mesma transação do banco. [Liberação comercial](../apps/api/src/modules/earnings/earnings-release.service.js) · [Fechamento de cobrança](../apps/api/src/modules/charges/charge.service.js#L837)

## Saques e repasses

| Controle | Saque solicitado | Repasse automático |
| --- | --- | --- |
| Origem | Pedido do usuário, com valor disponível em uma ou mais carteiras sacáveis. | Recebível comercial liquidado de modalidade elegível, como QR presencial. |
| Reserva | Move o bruto de disponível para bloqueado, grava `SaqueOrigemCarteira` e lançamentos de bloqueio. | Cria `RepassePix` único para o recebível e debita o líquido da carteira Vendas antes de enviar. |
| Aprovação | Manual por padrão. Configuração permite aprovação automática quando elegível. O usuário pode cancelar enquanto solicitado ou em análise. O financeiro pode recusar antes de iniciar o envio. | Entra em `PENDENTE` após reserva e segue as condições da fila. |
| Valor ao banco | Bruto menos taxa, de acordo com o valor gravado no pedido de saque. | Líquido do recebível reservado. |
| Confirmação | Baixa a reserva e lança a taxa quando a transferência termina com sucesso. | Atualiza repasse e recebível. |
| Falha ou estado incerto | Falha final elegível devolve a reserva. Resposta incerta conserva a reserva para conciliação. | Falha final elegível devolve o valor a Vendas. Resposta incerta conserva a reserva para conciliação. |

[Solicitação e reserva de saque](../apps/api/src/modules/withdrawals/withdrawal.service.js#L457) · [Reserva de repasse](../apps/api/src/modules/payouts/payout.service.js#L486)

**Chave Pix e titularidade.** A chave principal fica na conta bancária cadastrada pelo usuário. Para chave CPF, o backend usa o CPF do titular. Chave CNPJ deve corresponder a documento empresarial vinculado. E-mail, telefone e chave aleatória passam por validação de formato e associação interna. O cadastro direto atesta esse vínculo interno. O sistema copia chave, tipo e titular para a ordem. Essa cópia preserva o destino original durante a conciliação. [Conta Pix](../apps/api/src/modules/payouts/payout.service.js#L116)

**Limites e pausa.**

- Padrão do saque por usuário de R$ 10 a R$ 5.000 por solicitação, com R$ 5.000 por dia no fuso de São Paulo e taxa fixa padrão de zero. O painel pode atualizar esses valores.
- Teto compartilhado da empresa padrão de R$ 5.000 em uma hora e R$ 5.000 em 24 horas. Contabiliza saques líquidos e repasses. Operações em `PROCESSANDO` ou `EM_RECONCILIACAO` ocupam as duas janelas até a resolução. Operações pagas entram na janela de acordo com o horário da confirmação.
- Despacho e pausa usam a mesma trava transacional. Para ultrapassar a etapa de aprovação, o saque reconfere usuário ativo, KYC, pendências de depósito e integridade das reservas. A pausa segura novos envios e preserva a consulta das ordens já em processamento.
- A API grava o estado e a referência antes de chamar o banco. Resultado incerto segue por consulta da mesma operação. Idempotência, intervalo do worker e limites são mecanismos diferentes. A reserva depende do estado no banco de dados.

[Configuração financeira](../apps/api/src/modules/withdrawals/withdrawal.config.js) · [Teto compartilhado](../apps/api/src/modules/payments/outflow-budget.js) · [Despacho de saque](../apps/api/src/modules/withdrawals/withdrawal.service.js#L696) · [Despacho de repasse](../apps/api/src/modules/payouts/payout.service.js#L344)

## Cancelamentos, estornos e disputas

- **Pedido aguardando pagamento.** O cancelamento elegível encerra a cobrança conforme o gateway e devolve estoque e parcelas internas conforme o estado da operação.
- **Pedido pago sem aceite.** O worker avisa quando o prazo configurado vence, cujo padrão é 60 minutos. O cliente pode continuar esperando ou escolher a devolução disponível quando elegível. Pedidos já em atendimento seguem o controle do suporte e do financeiro.
- **Devolução na origem.** A parte Pix externa segue a devolução do banco original. A parte paga com saldo volta às carteiras de origem segundo as composições.
- **Devolução no aplicativo.** O sistema verifica titularidade e integridade das composições. Cashback e demais carteiras internas recebem de volta suas próprias parcelas. A parcela externa elegível vai para Saldo Pix. Divergência de composição pede revisão financeira.
- **Estorno de ganhos.** Uma reversão comercial elegível altera recebíveis, recompensas e lançamentos relacionados. Há limites automáticos de estado e prazo. Pagamento com repasse já liquidado ou fora da janela entra no tratamento financeiro apropriado.
- **Devolução de depósito.** A API tenta recuperar da carteira a parte já creditada que foi devolvida pelo banco. Se faltar saldo ou o valor ainda precisar de confirmação, registra pendência e impede os débitos e despachos protegidos por essa checagem.
- **Contestação de serviço.** O cliente pode contestar a conclusão dentro da janela aplicável. O estado `EM_DISPUTA` protege a liberação enquanto a operação é revisada.

[Prazo do pedido](../apps/api/src/modules/orders/order-timeout.service.js) · [Estornos](../apps/api/src/modules/admin/admin-payments.service.js) · [Origem do saldo devolvido](../apps/api/src/modules/payments/payment-refund-wallet.service.js) · [Devolução de depósito](../apps/api/src/modules/wallet-deposits/deposit-refund.service.js) · [Contestação](../apps/api/src/modules/service-chats/service-chats.service.js#L1693)

## Segurança financeira

Os itens abaixo são achados da leitura do código. A prioridade considera o efeito possível no saldo e no dinheiro enviado. A existência de uma perda depende de conciliação com o extrato e os registros do ambiente.

| Prioridade | O que o código mostra | Efeito possível e condição para fechar |
| --- | --- | --- |
| **Crítica · checkout misto** | Checkout e pagamento de proposta podem gravar `PAGO` mesmo sem conciliar uma parcela Pix. A conclusão e a liberação confiam nesse estado. | A loja pode entregar e o sistema pode criar líquido em Vendas, recompensas e receita sem a entrada externa correspondente. O líquido, após liberação, pode entrar no saque normal. Exigir confirmação bancária no checkout e uma validação independente da composição e do recebimento antes de distribuir e liberar. [Decisão do checkout](../apps/api/src/modules/payments/asaas.service.js#L136) · [Conclusão financeira](../apps/api/src/modules/earnings/order-earnings.service.js#L539) |
| **Alta · repasse pendente após bloqueio** | O despacho de repasse verifica pendência de depósito, gateway e teto. A condição de seleção não inclui o mesmo filtro de conta ativa e KYC usado no saque. | Um repasse já reservado pode seguir após bloqueio, revogação de KYC ou desativação do destino. Revalidar elegibilidade e conta de destino no momento do despacho e manter ordens incertas em conciliação. [Despacho de repasse](../apps/api/src/modules/payouts/payout.service.js#L344) · [Condição do saque](../apps/api/src/modules/withdrawals/withdrawal.service.js#L114) |
| **Alta · alteração do destino de ordem pendente** | O saque usa a chave e o titular gravados na solicitação. O despacho checa o usuário e a reserva, mas não compara esse destino com a conta Pix ativa atual. | Uma ordem ainda sem envio pode seguir para o destino anterior depois de troca ou bloqueio da chave. Suspender a ordem para revisão caso o cadastro atual deixe de corresponder ao destino gravado. A aprovação de um novo destino deve ser explícita. [Despacho de saque](../apps/api/src/modules/withdrawals/withdrawal.service.js#L696) · [Controle administrativo da chave](../apps/api/src/modules/admin/admin-users.service.js#L323) |
| **Alta · limite comercial concorrente** | A soma da venda de pessoa física é por titular. A trava da conferência usa a identidade do perfil comercial e a soma de pendências usa `AGUARDANDO_PAGAMENTO`. | A garantia do teto compartilhado pode falhar entre canais concorrentes ou enquanto uma cobrança continua incerta. O cálculo e a reserva precisam usar o mesmo titular e preservar o consumo do limite enquanto houver obrigação incerta. [Limite comercial](../apps/api/src/modules/earnings/commercial-limit.service.js) · [Estados consumidos pela soma](../apps/api/src/modules/earnings/commercial-limit.repository.js) |
| **Controle a fortalecer · confirmação Asaas** | O evento autenticado entra no processamento de pagamento pelo gateway gravado. O caminho lido não mostra a mesma conferência independente de referência e valor feita no Sicredi antes da confirmação. | Uma divergência de dados do provedor pode se propagar para a baixa. Antes de usar Asaas como gateway ativo, aplicar conferência de referência, ambiente e valor contra a operação registrada. [Processamento Asaas](../apps/api/src/modules/payments/asaas.service.js#L752) · [Validações Sicredi](../apps/api/src/modules/payments/sicredi/sicredi.validation.js) |

**Alcance do achado crítico.** A loja precisa avançar o pedido até a conclusão e a liberação antes de o valor ficar disponível em Vendas. Para sair por Pix como saque, ainda se aplicam as regras de saldo, titular, KYC, aprovação, gateway e teto. Esses controles verificam se a conta e a ordem podem enviar. A prova de recebimento deve ser garantida antes, na criação do ganho. O checkout de pedido online gera saldo de Vendas após retenção. O repasse automático tem critérios próprios de modalidade.

**Revisão histórica.** Conferir pagamentos de pedidos que registraram parcela externa como paga sem evidência correspondente no banco. Seguir `Pagamento` → `TransacaoComercial` → `Recebivel` e `LancamentoCarteira`. Para valores já disponíveis, conferir movimentações posteriores, reservas e transferências pelo mesmo titular e período. Como a carteira agrega créditos, uma saída da carteira exige conciliação antes de atribuir o valor a uma venda específica. Separar o montante ainda pendente, o valor já liberado e a saída confirmada pelo banco. Divergência automatizada é candidata a revisão.

**Teste de aceite das correções.** Cobrir checkout direto e proposta para saldo integral, Pix integral e misto, com confirmações repetidas e fora de ordem. A parcela externa pendente deve deixar o pedido aguardando e sem ganho disponível. O teste de liberação precisa barrar registros históricos inconsistentes. Cobrir também a revalidação de conta, KYC e destino em ordens ainda sem envio. Usar banco simulado para verificar que a mesma ordem nunca despacha duas vezes.

## Operação e conciliação

| Dúvida | Onde conferir |
| --- | --- |
| O comprador pagou? | `Pagamento`, composições, identificador do provedor, evento e recebimento bancário. No Sicredi a API consulta cobrança e recebimento via mTLS para validar TXID, chave, valor e identificador fim a fim. |
| A venda gerou ganho? | `TransacaoComercial`, `Recebivel`, `Recompensa` e lançamentos. Diferenciar pagamento do cliente, liberação comercial e transferência ao vendedor. |
| Por que a saída ainda espera? | `Saque` ou `RepassePix`, estado, motivo gravado, reserva, política de pausa e orçamento. A resposta do banco deve corresponder à mesma referência de envio. |
| O worker está avançando? | `/health/ready` verifica a infraestrutura da API. `/health/operations` e logs registram a situação dos workers. Conciliação de recebimentos, saques e repasses roda em intervalos de 15 segundos. Liberação de ganhos e prazos de pedidos e serviços rodam em ciclos de um minuto. |
| Onde o financeiro vê o encadeamento? | Pagamentos no painel expõe composições, repartição, recebível, lançamentos e repasse associado. Saques mostra solicitações, status, aprovação e conciliação. |

Os registros persistidos são a base de retomada após reinício. Webhooks e consultas periódicas se complementam. A pausa compartilhada pode conter novos envios em incidente financeiro. Operações já em processamento continuam acompanhadas pela própria referência. Durante a revisão, extrato e evidências do provedor determinam se houve saída.

[Conciliação Sicredi](../apps/api/src/modules/payments/sicredi/sicredi.payment.service.js) · [Detalhes no painel](../apps/api/src/modules/admin/admin-payments.service.js#L102) · [Workers](../apps/api/src/server.js#L83) · [Monitoramento](monitoramento-ci.md) · [Arquitetura](sistema.md) · [Banco](banco.md)
