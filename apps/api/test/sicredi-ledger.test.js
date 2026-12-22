import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/config/prisma.js";
import { env } from "../src/config/env.js";
import { ensureUserWallets, debitUserWallet } from "../src/modules/wallet/wallet.service.js";
import { createSicrediPaymentService } from "../src/modules/payments/sicredi/sicredi.payment.service.js";
import { sicrediTxidForPayment } from "../src/modules/payments/sicredi/sicredi.pix.client.js";
import { processAsaasWebhook } from "../src/modules/payments/asaas.service.js";
import { getWithdrawalOverview, requestWithdrawal, reconcileWithdrawal, submitApprovedWithdrawal, processAsaasWithdrawalWebhook } from "../src/modules/withdrawals/withdrawal.service.js";
import { assertDepositRefundsCleared, recoverOutstandingDepositRefunds } from "../src/modules/wallet-deposits/deposit-refund.service.js";
import { creditPaymentRefundToBalance } from "../src/modules/payments/payment-refund-wallet.service.js";
import { updateWithdrawalSettings } from "../src/modules/withdrawals/withdrawal.config.js";
import { reconcilePayout, submitPendingPayout } from "../src/modules/payouts/payout.service.js";

// Explicit opt-in, restricted to an isolated local database. Never run fixtures
// against the application's DATABASE_URL just because .env happens to exist.
const enabled = process.env.SICREDI_DB_TESTS === "true";
const options = { skip: !enabled };
let owner, account, pixWallet, salesWallet;
before(async () => {
  if (!enabled) return;
  const url = new URL(process.env.DATABASE_URL);
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname) && url.pathname.startsWith("/sicredi_validation"), "Use banco local descartavel sicredi_validation");
  Object.assign(process.env, {
    PAYMENTS_ENVIRONMENT: "sandbox", PAYMENTS_PRIMARY_GATEWAY: "ASAAS",
    SICREDI_APP_SANDBOX_ENABLED: "true", SICREDI_MULTIPAG_ENV: "sandbox",
    SICREDI_MULTIPAG_TRANSFER_ENABLED: "true", SICREDI_MULTIPAG_CLIENT_ID: "fixture",
    SICREDI_MULTIPAG_CLIENT_SECRET: "fixture", SICREDI_MULTIPAG_CONTA: "000001",
    SICREDI_MULTIPAG_COOPERATIVA: "0100", SICREDI_MULTIPAG_DOCUMENTO: "11111111000111",
    SICREDI_MULTIPAG_CERT_PATH: "/fixture/cert", SICREDI_MULTIPAG_KEY_PATH: "/fixture/key",
    SICREDI_MULTIPAG_API_URL: "https://mtls-api-parceiro.sicredi.com.br/sb/multipag-pagamento-sandbox",
    SICREDI_MULTIPAG_AUTH_URL: "https://mtls-api-parceiro.sicredi.com.br/sb/thirdparty/auth/token",
  });
  owner = await prisma.usuario.create({ data: { nivel_kyc: "TIER_2", kyc: { create: { tipo_pessoa: "FISICA", status: "APROVADO" } }, nome: "Sicredi ledger test", email: `${randomUUID()}@sicredi-test.local`, senha_hash: "unused", status: "ATIVO" } });
  await ensureUserWallets(owner.id);
  pixWallet = await prisma.carteira.findFirstOrThrow({ where: { usuario_id: owner.id, tipo_carteira: { codigo: "saldo_pix" } } });
  salesWallet = await prisma.carteira.findFirstOrThrow({ where: { usuario_id: owner.id, tipo_carteira: { codigo: "vendas" } } });
  account = await prisma.contaBancaria.create({ data: { usuario_id: owner.id, nome_titular: owner.nome, documento_titular: "11111111111", tipo_chave: "EMAIL", chave_pix: owner.email, status: "ATIVA", principal: true } });
  env.asaas.enabled = true; env.asaas.apiKey = "test-no-network";
});
after(async () => { if (enabled) await prisma.$disconnect(); });
async function payment(extra = {}) {
  const row = await prisma.pagamento.create({ data: { gateway: "SICREDI", gateway_ambiente: "sandbox", usuario_pagador_id: owner.id,
    metodo_principal: "PIX", valor_total_centavos: 2010n, valor_pago_pix_centavos: 2010n, status: "AGUARDANDO_PAGAMENTO",
    composicoes: { create: { status: "PENDENTE", tipo_origem: "PIX", valor_centavos: 2010n } }, ...extra } });
  return prisma.pagamento.update({ where: { id: row.id }, data: { gateway_pagamento_id: sicrediTxidForPayment(row.id) } });
}
function receiptService(row, devolucoes = []) {
  const e2eId = `E${String(row.id).padStart(31, "0")}`;
  return createSicrediPaymentService({ assertEnvironment() {}, receivingKey: "test-key", pixClient: {
    async getCharge() { return { txid: row.gateway_pagamento_id, chave: "test-key", valor: { original: "20.10" }, status: "CONCLUIDA", pix: [{ endToEndId: e2eId }] }; },
    async getReceivedPix() { return { txid: row.gateway_pagamento_id, endToEndId: e2eId, valor: "20.10", devolucoes }; },
    async requestRefund({ refundId }) { return { id: refundId, valor: "20.10", status: "EM_PROCESSAMENTO" }; },
    async getRefund({ refundId }) { return { id: refundId, valor: "20.10", status: "DEVOLVIDO" }; },
  } });
}
test("ledger Sicredi: deposito confirmado por consultas concorrentes credita uma vez", options, async () => {
  const row = await payment({ deposito_carteira: { create: { usuario_id: owner.id, carteira_id: pixWallet.id, chave_idempotencia: randomUUID(), valor_centavos: 2010n, taxa_processamento_centavos: 99n, valor_liquido_centavos: 1911n } } });
  const service = receiptService(row);
  const balance = (await prisma.carteira.findUnique({ where: { id: pixWallet.id } })).saldo_disponivel_centavos;
  await Promise.all([service.reconcileSicrediPayment(row.id), service.reconcileSicrediPayment(row.id)]);
  await service.reconcileSicrediPayment(row.id);
  assert.equal((await prisma.carteira.findUnique({ where: { id: pixWallet.id } })).saldo_disponivel_centavos, balance + 1911n);
  assert.equal(await prisma.eventoGatewayPagamento.count({ where: { pagamento_id: row.id } }), 1);
});
test("ledger Sicredi: webhook Asaas nao pode confirmar um recebimento Sicredi", options, async () => {
  const row = await payment();
  await processAsaasWebhook({ id: randomUUID(), event: "PAYMENT_RECEIVED", payment: { id: row.gateway_pagamento_id, externalReference: `DTJ:PAYMENT:${row.id}` } });
  assert.equal((await prisma.pagamento.findUnique({ where: { id: row.id } })).status, "AGUARDANDO_PAGAMENTO");
});

test("devolução parcial junto do primeiro recebimento e replay debitam só a parcela devolvida", options, async () => {
  const row = await payment({ deposito_carteira: { create: { usuario_id: owner.id, carteira_id: pixWallet.id,
    chave_idempotencia: randomUUID(), valor_centavos: 2010n, taxa_processamento_centavos: 99n, valor_liquido_centavos: 1911n } } });
  const service = receiptService(row, [{ status: "DEVOLVIDO", valor: "5.00" }]);
  const wallet = () => prisma.carteira.findUniqueOrThrow({ where: { id: pixWallet.id } });
  const before = await wallet();
  await Promise.all([service.reconcileSicrediPayment(row.id), service.reconcileSicrediPayment(row.id)]);
  assert.equal((await wallet()).saldo_disponivel_centavos, before.saldo_disponivel_centavos + 1411n);
  const dep = await prisma.depositoCarteira.findUniqueOrThrow({ where: { pagamento_id: row.id } });
  assert.equal(dep.recuperado_centavos, 500n);
  assert.equal(dep.falta_recuperar_centavos, 0n);
  await assertDepositRefundsCleared(prisma, owner.id);
});
test("ledger Sicredi: recebimento e devolucao usam composicoes e eventos idempotentes", options, async () => {
  const row = await payment(); const service = receiptService(row);
  await service.reconcileSicrediPayment(row.id);
  await service.requestSicrediRefund(row.id);
  await Promise.all([service.reconcileSicrediPayment(row.id), service.reconcileSicrediPayment(row.id)]);
  const result = await prisma.pagamento.findUnique({ where: { id: row.id }, include: { composicoes: true } });
  assert.equal(result.status, "ESTORNADO");
  assert.equal(result.composicoes[0].status, "ESTORNADO");
  assert.equal(await prisma.eventoGatewayPagamento.count({ where: { pagamento_id: row.id } }), 2);
});
async function withdrawal() {
  await prisma.carteira.update({ where: { id: pixWallet.id }, data: { saldo_bloqueado_centavos: { increment: 2010n } } });
  const row = await prisma.saque.create({ data: { usuario_id: owner.id, carteira_id: pixWallet.id, conta_bancaria_id: account.id,
    gateway: "SICREDI", gateway_ambiente: "sandbox", referencia_externa: `DTJ-TEST-${randomUUID()}`, status: "APROVADO",
    valor_centavos: 2010n, valor_liquido_centavos: 2010n, tipo_chave_pix: "EMAIL", chave_pix_destino: owner.email,
    documento_titular: "11111111111", nome_titular: owner.nome } });
  await prisma.lancamentoCarteira.create({ data: {
    carteira_id: pixWallet.id, usuario_id: owner.id, tipo_lancamento: "BLOQUEIO", status: "BLOQUEADO",
    origem: "SAQUE", origem_id: row.id, valor_centavos: 2010n, saldo_anterior_centavos: 2010n, saldo_posterior_centavos: 0n,
  } });
  return row;
}
test("ledger Sicredi: saque incerto nao reenvia; duas confirmacoes retiram a reserva uma vez", options, async () => {
  const row = await withdrawal(); let sends = 0;
  const sendTransfer = async () => { sends++; throw Object.assign(new Error("timeout"), { providerStateUnknown: true }); };
  await submitApprovedWithdrawal(row.id, { sendTransfer });
  await submitApprovedWithdrawal(row.id, { sendTransfer });
  assert.equal(sends, 1);
  assert.equal((await prisma.saque.findUnique({ where: { id: row.id } })).status, "EM_RECONCILIACAO");
  const beforeBalance = (await prisma.carteira.findUnique({ where: { id: pixWallet.id } })).saldo_bloqueado_centavos;
  const lookupTransfer = async () => ({ id: row.referencia_externa, status: "DONE" });
  await Promise.all([reconcileWithdrawal(row.id, { lookupTransfer }), reconcileWithdrawal(row.id, { lookupTransfer })]);
  assert.equal((await prisma.carteira.findUnique({ where: { id: pixWallet.id } })).saldo_bloqueado_centavos, beforeBalance - 2010n);
  assert.equal(await prisma.lancamentoCarteira.count({ where: { origem: "SAQUE", origem_id: row.id, tipo_lancamento: "DEBITO", usuario_id: owner.id } }), 1);
  assert.equal((await prisma.saque.findUnique({ where: { id: row.id } })).status, "PAGO");
});
test("ledger Sicredi: 404 nao libera reserva nem webhook Asaas altera saque Sicredi", options, async () => {
  const row = await withdrawal();
  await submitApprovedWithdrawal(row.id, { sendTransfer: async () => ({ id: row.referencia_externa, status: "PENDING" }) });
  await reconcileWithdrawal(row.id, { lookupTransfer: async () => { throw new Error("404"); } });
  const result = await processAsaasWithdrawalWebhook({ id: randomUUID(), event: "TRANSFER_DONE", transfer: { id: row.referencia_externa } });
  assert.equal(result.handled, false);
  assert.equal((await prisma.saque.findUnique({ where: { id: row.id } })).status, "EM_RECONCILIACAO");
});
test("ledger Sicredi: repasse recusado concorrente devolve a carteira apenas uma vez", options, async () => {
  const row = await payment({ status: "PAGO" });
  const transaction = await prisma.transacaoComercial.create({ data: { pagamento_id: row.id, comprador_usuario_id: owner.id, valor_bruto_centavos: 2010n } });
  const receivable = await prisma.recebivel.create({ data: { transacao_comercial_id: transaction.id, usuario_recebedor_id: owner.id, tipo_recebedor: "LOJISTA", valor_bruto_centavos: 2010n, valor_liquido_centavos: 2010n } });
  const payout = await prisma.repassePix.create({ data: { transacao_comercial_id: transaction.id, recebivel_id: receivable.id, usuario_id: owner.id,
    conta_bancaria_id: account.id, valor_centavos: 2010n, tipo_chave: "EMAIL", chave_pix_destino: owner.email, nome_titular: owner.nome,
    documento_titular: "11111111111", referencia_externa: `DTJ-REPASSE-${transaction.id}`, gateway: "SICREDI", gateway_ambiente: "sandbox" } });
  let sends = 0;
  const sendTransfer = async () => { sends++; return { id: payout.referencia_externa, status: "PENDING" }; };
  await Promise.all([submitPendingPayout(payout.id, { sendTransfer }), submitPendingPayout(payout.id, { sendTransfer })]);
  assert.equal(sends, 1);
  const beforeBalance = (await prisma.carteira.findUnique({ where: { id: salesWallet.id } })).saldo_disponivel_centavos;
  const lookupTransfer = async () => ({ id: payout.referencia_externa, status: "FAILED" });
  await Promise.all([reconcilePayout(payout.id, { lookupTransfer }), reconcilePayout(payout.id, { lookupTransfer })]);
  assert.equal((await prisma.carteira.findUnique({ where: { id: salesWallet.id } })).saldo_disponivel_centavos, beforeBalance + 2010n);
  assert.equal((await prisma.repassePix.findUnique({ where: { id: payout.id } })).status, "FALHOU");
});

test("ledger: duas solicitacoes concorrentes nao ultrapassam o limite diario", options, async () => {
  const previous = await prisma.configuracaoSistema.findUnique({ where: { chave: "finance.withdrawals" } });
  await prisma.configuracaoSistema.upsert({ where: { chave: "finance.withdrawals" },
    create: { chave: "finance.withdrawals", valor_json: { enabled: true, manualApproval: true, minimumCents: 1000, maximumCents: 1000, dailyLimitCents: 1000, fixedFeeCents: 0 } },
    update: { valor_json: { enabled: true, manualApproval: true, minimumCents: 1000, maximumCents: 1000, dailyLimitCents: 1000, fixedFeeCents: 0 } },
  });
  try {
    const user = await prisma.usuario.create({ data: { nome: "Limite concorrente", email: `${randomUUID()}@sicredi-test.local`, senha_hash: "unused", status: "ATIVO", nivel_kyc: "TIER_2",
      kyc: { create: { tipo_pessoa: "FISICA", status: "APROVADO" } } } });
    await ensureUserWallets(user.id);
    await prisma.contaBancaria.create({ data: { usuario_id: user.id, nome_titular: user.nome, documento_titular: "11111111111", tipo_chave: "EMAIL", chave_pix: user.email, principal: true, status: "ATIVA" } });
    const wallet = await prisma.carteira.findFirstOrThrow({ where: { usuario_id: user.id, tipo_carteira: { codigo: "saldo_pix" } } });
    await prisma.carteira.update({ where: { id: wallet.id }, data: { saldo_disponivel_centavos: 4000n } });
    const requests = [0, 1].map(() => ({ amountCents: 1000, walletCode: "saldo_pix", idempotencyKey: randomUUID() }));
    const results = await Promise.allSettled(requests.map((data) => requestWithdrawal(user.id, data)));
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.match(results.find((r) => r.status === "rejected").reason.message, /limite diario/);
    const successIndex = results.findIndex((r) => r.status === "fulfilled");
    await prisma.configuracaoSistema.update({ where: { chave: "finance.withdrawals" }, data: { valor_json: { enabled: false } } });
    const again = await requestWithdrawal(user.id, requests[successIndex]);
    assert.equal(again.withdrawal.id, results[successIndex].value.withdrawal.id);
    const updated = await prisma.carteira.findUnique({ where: { id: wallet.id } });
    assert.equal(updated.saldo_disponivel_centavos, 3000n);
    assert.equal(updated.saldo_bloqueado_centavos, 1000n);
    assert.equal(await prisma.saque.count({ where: { usuario_id: user.id } }), 1);
  } finally {
    if (previous) await prisma.configuracaoSistema.update({ where: { chave: "finance.withdrawals" }, data: { valor_json: previous.valor_json } });
    else await prisma.configuracaoSistema.delete({ where: { chave: "finance.withdrawals" } });
  }
});

test("saque automático do app reserva o bruto, envia o líquido ao titular e confirma no histórico", options, async t => {
  const oldPrimary = process.env.PAYMENTS_PRIMARY_GATEWAY;
  const oldTransfer = process.env.SICREDI_MULTIPAG_TRANSFER_ENABLED;
  const oldWithdrawal = process.env.SICREDI_MULTIPAG_WITHDRAWAL_ENABLED;
  const previous = await prisma.configuracaoSistema.findUnique({ where: { chave: "finance.withdrawals" } });
  const settings = { enabled: true, manualApproval: false, fixedFeeCents: 100, minimumCents: 1000 };
  t.after(async () => {
    process.env.PAYMENTS_PRIMARY_GATEWAY = oldPrimary;
    process.env.SICREDI_MULTIPAG_TRANSFER_ENABLED = oldTransfer;
    if (oldWithdrawal === undefined) delete process.env.SICREDI_MULTIPAG_WITHDRAWAL_ENABLED;
    else process.env.SICREDI_MULTIPAG_WITHDRAWAL_ENABLED = oldWithdrawal;
    if (previous) await prisma.configuracaoSistema.update({ where: { chave: "finance.withdrawals" }, data: { valor_json: previous.valor_json } });
    else await prisma.configuracaoSistema.deleteMany({ where: { chave: "finance.withdrawals" } });
  });
  Object.assign(process.env, { PAYMENTS_PRIMARY_GATEWAY: "SICREDI", SICREDI_MULTIPAG_TRANSFER_ENABLED: "false", SICREDI_MULTIPAG_WITHDRAWAL_ENABLED: "true" });
  await prisma.configuracaoSistema.upsert({ where: { chave: "finance.withdrawals" },
    create: { chave: "finance.withdrawals", valor_json: settings }, update: { valor_json: settings } });
  const user = await prisma.usuario.create({ data: { nome: "Saque", email: randomUUID() + "@test.local", senha_hash: "unused", status: "ATIVO",
    nivel_kyc: "TIER_2", kyc: { create: { tipo_pessoa: "FISICA", status: "APROVADO" } } } });
  await ensureUserWallets(user.id);
  await prisma.contaBancaria.create({ data: { usuario_id: user.id, nome_titular: user.nome, documento_titular: "11111111111", tipo_chave: "EMAIL", chave_pix: user.email, status: "ATIVA", principal: true } });
  const wallet = await prisma.carteira.findFirstOrThrow({ where: { usuario_id: user.id, tipo_carteira: { codigo: "saldo_pix" } } });
  await prisma.carteira.update({ where: { id: wallet.id }, data: { saldo_disponivel_centavos: 2500n } });
  const request = { amountCents: 2000, walletSources: [{ walletCode: "saldo_pix", amountCents: 2000 }], idempotencyKey: randomUUID() };
  let sends = 0;
  const submitApproved = id => submitApprovedWithdrawal(id, { sendTransfer: async (record, capability) => {
    sends++;
    assert.equal(capability, "withdrawal");
    assert.equal(record.gateway, "SICREDI");
    assert.equal(record.chave_pix_destino, user.email);
    assert.equal(record.valor_liquido_centavos, 1900n);
    return { id: record.referencia_externa, status: "PENDING" };
  } });
  const { withdrawal } = await requestWithdrawal(user.id, request, { submitApproved });
  assert.equal(withdrawal.status, "PROCESSANDO");
  assert.equal((await requestWithdrawal(user.id, request, { submitApproved })).withdrawal.id, withdrawal.id);
  assert.equal(sends, 1);
  await reconcileWithdrawal(withdrawal.id, { lookupTransfer: async () => ({ id: withdrawal.reference, status: "DONE" }) });
  const overview = await getWithdrawalOverview(user.id);
  assert.equal(overview.identityVerified, true);
  assert.equal(overview.settings.gatewayAvailable, true);
  assert.equal(overview.withdrawals[0].status, "PAGO");
  assert.equal(overview.wallets.find(w => w.id === wallet.id).availableCents, 500);
  assert.equal((await prisma.carteira.findUnique({ where: { id: wallet.id } })).saldo_bloqueado_centavos, 0n);
});

test("ledger: repasse desabilitado devolve reserva uma vez sem envio", options, async () => {
  const row = await payment({ status: "PAGO" });
  const transaction = await prisma.transacaoComercial.create({ data: { pagamento_id: row.id, comprador_usuario_id: owner.id, valor_bruto_centavos: 2010n } });
  const receivable = await prisma.recebivel.create({ data: { transacao_comercial_id: transaction.id, usuario_recebedor_id: owner.id, tipo_recebedor: "LOJISTA", valor_bruto_centavos: 2010n, valor_liquido_centavos: 2010n } });
  const payout = await prisma.repassePix.create({ data: { transacao_comercial_id: transaction.id, recebivel_id: receivable.id, usuario_id: owner.id,
    conta_bancaria_id: account.id, valor_centavos: 2010n, tipo_chave: "EMAIL", chave_pix_destino: owner.email, nome_titular: owner.nome,
    documento_titular: "11111111111", referencia_externa: `DTJ-REPASSE-${transaction.id}`, gateway: "SICREDI", gateway_ambiente: "sandbox" } });
  const beforeBalance = (await prisma.carteira.findUnique({ where: { id: salesWallet.id } })).saldo_disponivel_centavos;
  const dependencies = { gatewayEnabled: () => false, sendTransfer: async () => assert.fail("Gateway desligado nao deve enviar") };
  await Promise.all([submitPendingPayout(payout.id, dependencies), submitPendingPayout(payout.id, dependencies)]);
  await submitPendingPayout(payout.id, dependencies);
  assert.equal((await prisma.carteira.findUnique({ where: { id: salesWallet.id } })).saldo_disponivel_centavos, beforeBalance + 2010n);
  assert.equal((await prisma.repassePix.findUnique({ where: { id: payout.id } })).status, "FALHOU");
});

test("devolução após reserva preserva o bloqueado e impede o envio até recuperar a diferença", options, async () => {
  const row = await payment({ deposito_carteira: { create: { usuario_id: owner.id, carteira_id: pixWallet.id,
    chave_idempotencia: randomUUID(), valor_centavos: 2010n, taxa_processamento_centavos: 99n, valor_liquido_centavos: 1911n } } });
  await receiptService(row).reconcileSicrediPayment(row.id);
  const approved = await withdrawal();
  const wallet = await prisma.carteira.update({ where: { id: pixWallet.id }, data: { saldo_disponivel_centavos: 400n } });
  await receiptService(row, [{ status: "DEVOLVIDO", valor: "20.10" }]).reconcileSicrediPayment(row.id);
  const findDeposit = () => prisma.depositoCarteira.findUniqueOrThrow({ where: { pagamento_id: row.id } });
  assert.equal((await findDeposit()).falta_recuperar_centavos, 1511n);
  await assert.rejects(assertDepositRefundsCleared(prisma, owner.id), /saídas estão pausadas/);
  await assert.rejects(requestWithdrawal(owner.id, { amountCents: 1000, walletCode: "vendas", idempotencyKey: randomUUID() }), /saídas estão pausadas/);
  await assert.rejects(debitUserWallet({ userId: owner.id, walletId: salesWallet.id, valueCents: 100 }), /saídas estão pausadas/);
  let sends = 0;
  await submitApprovedWithdrawal(approved.id, { sendTransfer: async () => { sends++; } });
  assert.equal(sends, 0);
  assert.equal((await prisma.saque.findUniqueOrThrow({ where: { id: approved.id } })).status, "APROVADO");
  const balance = await prisma.carteira.findUniqueOrThrow({ where: { id: pixWallet.id } });
  assert.equal(balance.saldo_disponivel_centavos, 0n);
  assert.equal(balance.saldo_bloqueado_centavos, wallet.saldo_bloqueado_centavos);
  await prisma.carteira.update({ where: { id: pixWallet.id }, data: { saldo_disponivel_centavos: { increment: 1511n } } });
  await Promise.all([recoverOutstandingDepositRefunds(), recoverOutstandingDepositRefunds()]);
  await assertDepositRefundsCleared(prisma, owner.id);
  assert.equal((await findDeposit()).recuperado_centavos, 1911n);
});

test("pausa, conta bloqueada, KYC revogado e reserva sem lastro impedem o envio aprovado", options, async t => {
  const row = await withdrawal();
  const submit = () => submitApprovedWithdrawal(row.id, { sendTransfer: () => assert.fail("envio indevido") });
  const previous = await prisma.configuracaoSistema.findUnique({ where: { chave: "finance.withdrawals" } });
  t.after(async () => {
    if (previous) await prisma.configuracaoSistema.update({ where: { id: previous.id }, data: { valor_json: previous.valor_json } });
    else await prisma.configuracaoSistema.deleteMany({ where: { chave: "finance.withdrawals" } });
  });
  await updateWithdrawalSettings(null, { enabled: false });
  assert.equal(await submit(), null);
  await updateWithdrawalSettings(null, { enabled: true });
  await prisma.usuario.update({ where: { id: owner.id }, data: { status: "BLOQUEADO" } });
  assert.equal(await submit(), null);
  await prisma.usuario.update({ where: { id: owner.id }, data: { status: "ATIVO" } });
  await prisma.kycUsuario.update({ where: { usuario_id: owner.id }, data: { status: "PENDENTE" } });
  assert.equal(await submit(), null);
  await prisma.kycUsuario.update({ where: { usuario_id: owner.id }, data: { status: "APROVADO" } });
  const wallet = await prisma.carteira.findUniqueOrThrow({ where: { id: pixWallet.id } });
  // A second reservation still has its own proof but both cannot draw on the same blocked amount.
  await withdrawal();
  await prisma.carteira.update({ where: { id: wallet.id }, data: { saldo_bloqueado_centavos: wallet.saldo_bloqueado_centavos } });
  assert.equal(await submit(), null);
  await prisma.carteira.update({ where: { id: wallet.id }, data: { saldo_bloqueado_centavos: { increment: 2010n } } });
  await prisma.lancamentoCarteira.deleteMany({ where: { origem: "SAQUE", origem_id: row.id, tipo_lancamento: "BLOQUEIO" } });
  assert.equal(await submit(), null);
  const held = await prisma.saque.findUniqueOrThrow({ where: { id: row.id } });
  assert.equal(held.status, "APROVADO");
  assert.equal(held.tentativas, 0);
  assert.match(held.motivo_falha, /Reserva/);
});

test("estorno misto preserva cashback e credita somente a parcela Pix; composição incompleta exige revisão", options, async () => {
  const cashback = await prisma.carteira.findFirstOrThrow({ where: { usuario_id: owner.id, tipo_carteira: { codigo: "cashback" } } });
  const row = await payment({ status: "PAGO", valor_pago_pix_centavos: 810n, valor_pago_saldo_centavos: 1200n,
    composicoes: { create: [
      { tipo_origem: "PIX", status: "CONFIRMADO", valor_centavos: 810n },
      { tipo_origem: "CASHBACK", status: "CONFIRMADO", valor_centavos: 1200n, carteira_id: cashback.id },
    ] } });
  const balance = async id => (await prisma.carteira.findUniqueOrThrow({ where: { id } })).saldo_disponivel_centavos;
  const oldPix = await balance(pixWallet.id), oldCashback = await balance(cashback.id);
  const refund = p => prisma.$transaction(db => creditPaymentRefundToBalance(db, p, "Teste"));
  await assert.rejects(refund({ ...row, valor_total_centavos: 2020n }), /revisão/);
  assert.equal(await balance(cashback.id), oldCashback);
  assert.equal(await balance(pixWallet.id), oldPix);
  await refund(row);
  await assert.rejects(refund(row), /revisão/);
  assert.equal(await balance(cashback.id), oldCashback + 1200n);
  assert.equal(await balance(pixWallet.id), oldPix + 810n);
});

test("saque e repasse de titulares distintos disputam os mesmos limites; conciliação segue durante a pausa", options, async t => {
  const other = await prisma.usuario.create({ data: { nome: "Recebedor", email: `${randomUUID()}@sicredi-test.local`, senha_hash: "unused" } });
  const bank = await prisma.contaBancaria.create({ data: { usuario_id: other.id, nome_titular: other.nome, documento_titular: "11111111111", tipo_chave: "EMAIL", chave_pix: other.email } });
  const row = await payment({ status: "PAGO" });
  const transaction = await prisma.transacaoComercial.create({ data: { pagamento_id: row.id, comprador_usuario_id: owner.id, valor_bruto_centavos: 2010n } });
  const receivable = await prisma.recebivel.create({ data: { transacao_comercial_id: transaction.id, usuario_recebedor_id: other.id, tipo_recebedor: "LOJISTA", valor_bruto_centavos: 2010n, valor_liquido_centavos: 2010n } });
  const payout = await prisma.repassePix.create({ data: { transacao_comercial_id: transaction.id, recebivel_id: receivable.id, usuario_id: other.id,
    conta_bancaria_id: bank.id, valor_centavos: 2010n, tipo_chave: "EMAIL", chave_pix_destino: other.email, nome_titular: other.nome,
    documento_titular: bank.documento_titular, referencia_externa: `DTJ-REPASSE-${transaction.id}`, gateway: "SICREDI", gateway_ambiente: "sandbox" } });
  const w = await withdrawal();
  const previous = await prisma.configuracaoSistema.findUnique({ where: { chave: "finance.withdrawals" } });
  t.after(async () => {
    if (previous) await prisma.configuracaoSistema.update({ where: { id: previous.id }, data: { valor_json: previous.valor_json } });
    else await prisma.configuracaoSistema.deleteMany({ where: { chave: "finance.withdrawals" } });
  });
  // Include current company usage to allow this test to run on a reused fixture database.
  const used = async since => {
    const statuses = ["PROCESSANDO", "EM_RECONCILIACAO"];
    const s = await prisma.saque.aggregate({ _sum: { valor_liquido_centavos: true }, where: { OR: [{ status: { in: statuses } }, { status: "PAGO", processado_em: { gte: since } }] } });
    const r = await prisma.repassePix.aggregate({ _sum: { valor_centavos: true }, where: { OR: [{ status: { in: statuses } }, { status: "PAGO", pago_em: { gte: since } }] } });
    return Number((s._sum.valor_liquido_centavos ?? 0n) + (r._sum.valor_centavos ?? 0n));
  };
  const hour = await used(new Date(Date.now() - 3600000));
  const day = await used(new Date(Date.now() - 86400000));
  await updateWithdrawalSettings(null, { enabled: true, companyHourlyLimitCents: hour + 2010, companyDailyLimitCents: day + 4020 });
  const sent = [];
  const options = { sendTransfer: async record => { sent.push(record.referencia_externa); throw new Error("resposta incerta"); } };
  const sendBoth = () => Promise.all([submitApprovedWithdrawal(w.id, options), submitPendingPayout(payout.id, options)]);
  await sendBoth();
  assert.equal(sent.length, 1);
  const withdrawalWon = sent[0] === w.referencia_externa;
  const winner = withdrawalWon ? prisma.saque : prisma.repassePix;
  const winnerId = withdrawalWon ? w.id : payout.id;
  const old = new Date(Date.now() - 48 * 3600000);
  await winner.update({ where: { id: winnerId }, data: { solicitado_em: old, atualizado_em: old } });
  await updateWithdrawalSettings(null, { companyHourlyLimitCents: hour + 4020, companyDailyLimitCents: day + 2010 });
  await sendBoth();
  assert.equal(sent.length, 1);
  await updateWithdrawalSettings(null, { enabled: false });
  const lookupTransfer = async () => ({ id: sent[0], status: "DONE" });
  if (withdrawalWon) await reconcileWithdrawal(w.id, { lookupTransfer });
  else await reconcilePayout(payout.id, { lookupTransfer });
  assert.equal((await winner.findUniqueOrThrow({ where: { id: winnerId } })).status, "PAGO");
  await sendBoth();
  assert.equal(sent.length, 1);
  await updateWithdrawalSettings(null, { enabled: true });
  await sendBoth();
  assert.equal(sent.length, 1); // Confirmado ainda conta durante a janela.
  await winner.update({ where: { id: winnerId }, data: withdrawalWon ? { processado_em: old } : { pago_em: old } });
  await sendBoth();
  assert.equal(sent.length, 2);
});
