ALTER TYPE "StatusDepositoCarteira" ADD VALUE 'ESTORNADO';
ALTER TYPE "StatusDepositoCarteira" ADD VALUE 'PARCIALMENTE_ESTORNADO';

ALTER TABLE "depositos_carteira"
  ADD COLUMN "devolvido_centavos" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "recuperado_centavos" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "falta_recuperar_centavos" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "devolucao_a_conferir" BOOLEAN NOT NULL DEFAULT FALSE,
  ADD CONSTRAINT "depositos_limite_recuperacao" CHECK (
    devolvido_centavos BETWEEN 0 AND valor_centavos AND recuperado_centavos >= 0
    AND falta_recuperar_centavos >= 0
    AND recuperado_centavos + falta_recuperar_centavos <= LEAST(devolvido_centavos, valor_liquido_centavos)
  );

-- Older code also recorded some partial refunds only on the payment.
UPDATE depositos_carteira d SET devolucao_a_conferir = TRUE
FROM pagamentos p WHERE p.id = d.pagamento_id
  AND (d.status = 'EM_REVISAO' OR p.status = 'EM_DISPUTA');

CREATE INDEX depositos_recuperacao_pendente ON depositos_carteira (usuario_id)
WHERE devolucao_a_conferir OR falta_recuperar_centavos > 0;
