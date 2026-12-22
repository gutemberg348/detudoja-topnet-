import { prisma } from "../../config/prisma.js";
import { AppError } from "../../utils/errors.js";

const unresolvedDepositRefund = {
  creditado_em: { not: null },
  OR: [{ falta_recuperar_centavos: { gt: 0n } }, { devolucao_a_conferir: true }],
};

export const userClearedForOutflow = { depositos_carteira: { none: unresolvedDepositRefund } };

export async function assertDepositRefundsCleared(database, userId) {
  const blocked = await database.depositoCarteira.findFirst({
    where: { usuario_id: userId, ...unresolvedDepositRefund }, select: { id: true },
  });
  if (blocked) throw new AppError("As saídas estão pausadas enquanto conciliamos um depósito devolvido. Consulte o suporte pelo Perfil.", 409);
}

// Caller holds the participant lock in the same transaction. Only the original
// credit is recoverable; reservations for in-flight transfers belong to those transfers.
export async function recoverDepositRefund(database, deposit, totalReturned, needsReview) {
  const returned = totalReturned > deposit.devolvido_centavos ? totalReturned : deposit.devolvido_centavos;
  const target = returned < deposit.valor_liquido_centavos ? returned : deposit.valor_liquido_centavos;
  const remaining = deposit.creditado_em ? target - deposit.recuperado_centavos : 0n;
  let recovered = 0n;
  if (remaining > 0n) {
    const [wallet] = await database.$queryRaw`SELECT saldo_disponivel_centavos FROM carteiras
      WHERE id = ${deposit.carteira_id} FOR UPDATE`;
    const available = wallet.saldo_disponivel_centavos;
    recovered = available > 0n ? (available < remaining ? available : remaining) : 0n;
    if (recovered > 0n) {
      await database.carteira.update({
        where: { id: deposit.carteira_id },
        data: { saldo_disponivel_centavos: { decrement: recovered } },
      });
      await database.lancamentoCarteira.create({ data: {
        carteira_id: deposit.carteira_id, usuario_id: deposit.usuario_id,
        origem: "DEPOSITO_PIX", origem_id: deposit.id, tipo_lancamento: "DEBITO", status: "PROCESSADO",
        descricao: "Devolução bancária de depósito Pix", valor_centavos: recovered,
        saldo_anterior_centavos: available, saldo_posterior_centavos: available - recovered,
      } });
    }
  }
  const outstanding = remaining - recovered;
  const awaitingAmount = needsReview && returned < deposit.valor_centavos;
  let status = "EM_REVISAO";
  if (deposit.creditado_em && !awaitingAmount && outstanding === 0n) {
    status = returned === deposit.valor_centavos ? "ESTORNADO" : "PARCIALMENTE_ESTORNADO";
  }
  await database.depositoCarteira.update({
    where: { id: deposit.id },
    data: {
      status, devolvido_centavos: returned, devolucao_a_conferir: awaitingAmount,
      recuperado_centavos: deposit.recuperado_centavos + recovered, falta_recuperar_centavos: outstanding,
    },
  });
}

export async function recoverOutstandingDepositRefunds(batchSize = 25) {
  const candidates = await prisma.depositoCarteira.findMany({
    where: { falta_recuperar_centavos: { gt: 0n }, carteira: { saldo_disponivel_centavos: { gt: 0n } } },
    select: { id: true, usuario_id: true }, orderBy: { id: "asc" }, take: batchSize,
  });
  for (const candidate of candidates) {
    await prisma.$transaction(async database => {
      await database.$queryRaw`SELECT id FROM usuarios WHERE id = ${candidate.usuario_id} FOR UPDATE`;
      const deposit = await database.depositoCarteira.findUniqueOrThrow({ where: { id: candidate.id } });
      if (deposit.falta_recuperar_centavos > 0n) {
        await recoverDepositRefund(database, deposit, deposit.devolvido_centavos, deposit.devolucao_a_conferir);
      }
    });
  }
}
