import { lockOutflowSettings } from "../withdrawals/withdrawal.config.js";

// Called inside the same transaction that moves a payment into PROCESSANDO.
// The state change is its durable reservation, shared across all API instances.
export async function canDispatchOutflow(database, amount) {
  const settings = await lockOutflowSettings(database);
  if (!settings.enabled || amount <= 0n) return false;
  const [used] = await database.$queryRaw`
    WITH outflows AS (
      SELECT GREATEST(valor_liquido_centavos, 0) AS amount,
        CASE WHEN status = 'PAGO' THEN COALESCE(processado_em, atualizado_em) END AS paid
      FROM saques
      WHERE status IN ('PROCESSANDO', 'EM_RECONCILIACAO')
        OR (status = 'PAGO' AND COALESCE(processado_em, atualizado_em) >= now() - interval '24 hours')
      UNION ALL
      SELECT GREATEST(valor_centavos, 0),
        CASE WHEN status = 'PAGO' THEN COALESCE(pago_em, atualizado_em) END
      FROM repasses_pix
      WHERE status IN ('PROCESSANDO', 'EM_RECONCILIACAO')
        OR (status = 'PAGO' AND COALESCE(pago_em, atualizado_em) >= now() - interval '24 hours')
    )
    SELECT COALESCE(sum(amount) FILTER (WHERE paid IS NULL OR paid >= now() - interval '1 hour'), 0)::bigint AS hourly,
           COALESCE(sum(amount), 0)::bigint AS daily
    FROM outflows`;
  return used.hourly + amount <= BigInt(settings.companyHourlyLimitCents)
    && used.daily + amount <= BigInt(settings.companyDailyLimitCents);
}
