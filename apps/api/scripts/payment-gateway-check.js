import "dotenv/config";
import { configuredPaymentGateway, gatewayAvailability, selectPaymentGateway, gatewayEnvironment, sicrediEndpointsMatchEnvironment } from "../src/modules/payments/payment-gateway.js";
import { sicrediPixConfigFromEnv } from "../src/modules/payments/sicredi/sicredi.pix.client.js";
import { sicrediMultipagConfigFromEnv } from "../src/modules/payments/sicredi/sicredi.multipag.client.js";
import { readSicrediMtls } from "../src/modules/payments/sicredi/sicredi.transport.js";
import { AppError } from "../src/utils/errors.js";

function describeMtlsError(error, mtls) {
  const files = [
    ["certificado", mtls.certPath],
    ["chave privada", mtls.keyPath],
    ["cadeia", mtls.chainPath],
  ];
  const file = files.find(([, path]) => path && path.trim() === error.path)?.[0];
  if (file && ["EACCES", "EPERM"].includes(error.code)) return `Sem permissão de leitura para ${file} dentro do container.`;
  if (file && ["ENOENT", "ENOTDIR"].includes(error.code)) return `Arquivo de ${file} ausente no container. Confira o caminho e a montagem.`;
  if (file && error.code === "EISDIR") return `O caminho de ${file} aponta para um diretório.`;
  if (error instanceof AppError) return error.message;
  return "Falha local ao carregar certificado, chave ou cadeia.";
}

const args = process.argv.slice(2);
if (args.some((arg) => !["--receive", "--withdrawal", "--ledger"].includes(arg)) || (args.includes("--receive") && args.includes("--withdrawal"))) {
  console.error("Uso: check:gateways [--receive | --withdrawal] [--ledger]");
  process.exit(1);
}
// Read-only diagnostics. --ledger also checks the database, never bank APIs.
console.log("[gateways] Ambiente:", gatewayEnvironment());
console.log("[gateways] Selecao manual:", configuredPaymentGateway(), "Fallback automatico: desabilitado.");
const flows = { receive: "checkout/QR/depositos", withdrawal: "saques", transfer: "repasses" };
const capabilities = args.includes("--receive") ? ["receive"] : args.includes("--withdrawal") ? ["withdrawal"] : Object.keys(flows);
for (const capability of capabilities) {
  const available = gatewayAvailability(capability);
  let selected = "INDISPONIVEL";
  try { selected = selectPaymentGateway(capability); } catch { process.exitCode = 1; }
  console.log("[gateways]", { fluxo: flows[capability], selected, configured: available });
  if (!available.SICREDI) {
    const transfer = capability !== "receive";
    const config = transfer ? sicrediMultipagConfigFromEnv(process.env, capability) : sicrediPixConfigFromEnv();
    const required = transfer
      ? ["PAYMENTS_ENVIRONMENT", "SICREDI_MULTIPAG_CLIENT_ID", "SICREDI_MULTIPAG_CLIENT_SECRET",
        "SICREDI_MULTIPAG_CONTA", "SICREDI_MULTIPAG_COOPERATIVA", "SICREDI_MULTIPAG_DOCUMENTO"]
      : ["PAYMENTS_ENVIRONMENT", "SICREDI_PIX_ENV", "SICREDI_PIX_API_URL",
        "SICREDI_PIX_AUTH_URL", "SICREDI_PIX_CLIENT_ID", "SICREDI_PIX_CLIENT_SECRET",
        "SICREDI_PIX_RECEIVING_KEY"];
    const missing = required.filter((key) => !String(process.env[key] ?? "").trim());
    if (!config.mtls.certPath) missing.push(transfer
      ? "SICREDI_MULTIPAG_CERT_PATH" : "SICREDI_PIX_CERT_PATH ou SICREDI_MULTIPAG_CERT_PATH");
    if (!config.mtls.keyPath) missing.push(transfer
      ? "SICREDI_MULTIPAG_KEY_PATH" : "SICREDI_PIX_KEY_PATH ou SICREDI_MULTIPAG_KEY_PATH");
    console.log(`[gateways] Sicredi ${transfer ? "Multipag transferencias" : "Pix recebimento"} indisponivel:`, {
      missingVariables: missing,
      enabled: transfer ? config.transferEnabled : process.env.SICREDI_PIX_ENABLED === "true",
      sandboxAppEnabled: gatewayEnvironment() !== "sandbox" || process.env.SICREDI_APP_SANDBOX_ENABLED === "true",
      sameEnvironment: (transfer ? process.env.SICREDI_MULTIPAG_ENV || "sandbox" : process.env.SICREDI_PIX_ENV) === gatewayEnvironment(),
      validEnvironmentUrls: sicrediEndpointsMatchEnvironment(config, gatewayEnvironment(), capability),
    });
  }
  if (selected === "SICREDI") {
    const config = capability === "receive" ? sicrediPixConfigFromEnv() : sicrediMultipagConfigFromEnv(process.env, capability);
    try {
      const agent = await readSicrediMtls(config.mtls);
      agent.destroy();
      console.log("[gateways]", capability, "certificado/chave correspondem e estao legiveis pelo usuario do container.");
    } catch (error) {
      console.error("[gateways]", capability, describeMtlsError(error, config.mtls));
      process.exitCode = 1;
    }
  }
}
if (args.includes("--ledger")) {
  const { prisma } = await import("../src/config/prisma.js");
  const { assertSandboxLedgerIsolation } = await import("../src/modules/payments/sandbox-approval.js");
  try {
    await assertSandboxLedgerIsolation(prisma);
    console.log("[gateways] Base conferida: isolamento de simulacoes Sandbox aprovado.");
  } catch {
    console.error("[gateways] Base nao liberada. Verifique conexao/migrations e simulacoes Sandbox. Nao inicie producao nesta base enquanto a verificacao falhar.");
    process.exitCode = 1;
  } finally { await prisma.$disconnect(); }
}
console.log("[gateways] Nao houve autenticacao, cobranca ou transferencia bancaria. Configurado nao significa homologado.");
