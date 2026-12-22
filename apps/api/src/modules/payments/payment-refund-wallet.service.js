import { AppError } from "../../utils/errors.js";
import { creditUserWallet } from "../wallet/wallet.service.js";

function cents(value) {
  return Number(value ?? 0);
}

export async function restorePaymentWalletCompositions(
  database,
  payment,
  { reason, requireFullAmount = false } = {},
) {
  const compositions = payment.composicoes ?? await database.pagamentoComposicao.findMany({
    include: { carteira: true },
    where: { pagamento_id: payment.id },
  });
  const walletCompositions = compositions.filter((composition) => (
    composition.carteira_id && composition.status === "CONFIRMADO"
  ));
  const restoredCents = walletCompositions.reduce(
    (total, composition) => total + cents(composition.valor_centavos),
    0,
  );

  if (requireFullAmount && restoredCents !== cents(payment.valor_total_centavos)) {
    throw new AppError(
      "Pagamento antigo sem origem completa de carteira; encaminhe para revisao financeira manual",
      409,
    );
  }

  const userIds = new Set();

  for (const composition of walletCompositions) {
    const amount = cents(composition.valor_centavos);
    const wallet = await database.carteira.update({
      data: { saldo_disponivel_centavos: { increment: BigInt(amount) } },
      select: { saldo_disponivel_centavos: true, usuario_id: true },
      where: { id: composition.carteira_id },
    });
    const balanceAfter = cents(wallet.saldo_disponivel_centavos);

    await database.lancamentoCarteira.create({
      data: {
        carteira_id: composition.carteira_id,
        descricao: `Estorno do pagamento ${payment.id}. ${reason ?? "Pagamento cancelado."}`,
        origem: "ESTORNO",
        origem_id: payment.id,
        saldo_anterior_centavos: BigInt(balanceAfter - amount),
        saldo_posterior_centavos: BigInt(balanceAfter),
        status: "PROCESSADO",
        tipo_lancamento: "ESTORNO",
        usuario_id: wallet.usuario_id,
        valor_centavos: BigInt(amount),
      },
    });
    userIds.add(wallet.usuario_id);
  }

  if (walletCompositions.length) {
    await database.pagamentoComposicao.updateMany({
      data: { status: "ESTORNADO" },
      where: {
        carteira_id: { not: null },
        pagamento_id: payment.id,
        status: "CONFIRMADO",
      },
    });
  }

  return { restoredCents, userIds: [...userIds] };
}

export async function creditPaymentRefundToBalance(database, payment, reason) {
  const compositions = await database.pagamentoComposicao.findMany({
    where: { pagamento_id: payment.id },
    include: { carteira: { include: { tipo_carteira: true } } },
    orderBy: { carteira_id: "asc" },
  });
  const inconsistent = () => new AppError("Origem do pagamento inconsistente. Encaminhe o estorno para revisão financeira.", 409);
  let pix = 0n;
  let internal = 0n;
  for (const part of compositions) {
    if (part.status !== "CONFIRMADO" || part.valor_centavos <= 0n) throw inconsistent();
    if (part.tipo_origem === "PIX" && !part.carteira_id && ["SICREDI", "ASAAS"].includes(payment.gateway)) {
      pix += part.valor_centavos;
    } else {
      if (!part.carteira || part.carteira.usuario_id !== payment.usuario_pagador_id) throw inconsistent();
      const code = part.carteira.tipo_carteira.codigo;
      const source = code === "cashback" ? "CASHBACK" : code === "saldo_pix" ? "SALDO_PIX" : "BONUS";
      if (part.tipo_origem !== source) throw inconsistent();
      internal += part.valor_centavos;
    }
  }
  if (internal + pix !== payment.valor_total_centavos || internal !== payment.valor_pago_saldo_centavos
    || pix !== payment.valor_pago_pix_centavos || !compositions.length
    || payment.valor_total_centavos > BigInt(Number.MAX_SAFE_INTEGER)) throw inconsistent();

  await restorePaymentWalletCompositions(database, { ...payment, composicoes: compositions }, { reason });
  if (pix > 0n) {
    await creditUserWallet({
      database, description: `Estorno da parcela Pix do pagamento ${payment.id}. ${reason}`,
      origin: "ESTORNO", originId: payment.id, userId: payment.usuario_pagador_id,
      valueCents: Number(pix), walletCode: "saldo_pix",
    });
    await database.pagamentoComposicao.updateMany({
      data: { status: "ESTORNADO" },
      where: { pagamento_id: payment.id, tipo_origem: "PIX", status: "CONFIRMADO" },
    });
  }
  return { pixCents: Number(pix), restoredCents: Number(internal), userIds: [payment.usuario_pagador_id] };
}
