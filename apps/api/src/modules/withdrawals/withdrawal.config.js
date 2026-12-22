import { prisma } from "../../config/prisma.js";
import { systemSettingsRepository } from "../settings/system-settings.repository.js";

export const withdrawalSettingsKey = "finance.withdrawals";

export const defaultWithdrawalSettings = Object.freeze({
  companyHourlyLimitCents: 500000,
  companyDailyLimitCents: 500000,
  dailyLimitCents: 500000,
  enabled: true,
  fixedFeeCents: 0,
  manualApproval: true,
  maximumCents: 500000,
  minimumCents: 1000,
});

function integer(value, fallback) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

export function normalizeWithdrawalSettings(value = {}) {
  const minimumCents = integer(value.minimumCents, defaultWithdrawalSettings.minimumCents);
  const maximumCents = Math.max(
    minimumCents,
    integer(value.maximumCents, defaultWithdrawalSettings.maximumCents),
  );

  return {
    companyHourlyLimitCents: integer(value.companyHourlyLimitCents, defaultWithdrawalSettings.companyHourlyLimitCents),
    companyDailyLimitCents: integer(value.companyDailyLimitCents, defaultWithdrawalSettings.companyDailyLimitCents),
    dailyLimitCents: Math.max(
      maximumCents,
      integer(value.dailyLimitCents, defaultWithdrawalSettings.dailyLimitCents),
    ),
    enabled: value.enabled !== false,
    fixedFeeCents: integer(value.fixedFeeCents, defaultWithdrawalSettings.fixedFeeCents),
    manualApproval: value.manualApproval !== false,
    maximumCents,
    minimumCents,
  };
}

export async function getWithdrawalSettings() {
  const setting = await systemSettingsRepository.findByKey(withdrawalSettingsKey);
  return normalizeWithdrawalSettings(setting?.valor_json ?? {});
}

export async function updateWithdrawalSettings(adminId, value) {
  return prisma.$transaction(async database => {
    const previous = await lockOutflowSettings(database);
    const settings = normalizeWithdrawalSettings({ ...previous, ...value });
    await database.configuracaoSistema.upsert({
      where: { chave: withdrawalSettingsKey },
      create: { chave: withdrawalSettingsKey, valor_json: settings, atualizado_por_admin_id: adminId },
      update: { valor_json: settings, atualizado_por_admin_id: adminId },
    });
    return settings;
  }, { isolationLevel: "ReadCommitted" });
}

export async function lockOutflowSettings(database) {
  // One transaction lock for both queues and the admin switch, even before the setting exists.
  await database.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(43117, 1)`;
  const setting = await database.configuracaoSistema.findUnique({ where: { chave: withdrawalSettingsKey } });
  return normalizeWithdrawalSettings(setting?.valor_json ?? {});
}
