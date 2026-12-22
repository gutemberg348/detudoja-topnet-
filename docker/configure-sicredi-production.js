import { chmodSync, copyFileSync, constants, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { parseConfig } from './test-sicredi-pix-curl.js';
import { readMultipagPair } from './sicredi-multipag-credentials.js';

class ConfigError extends Error {}

// Runs on the VPS checkout. No network, database changes or secret output.
export function prepareProductionEnv(current, credentials) {
  const source = parseConfig(credentials, 'production');
  const key = source.SICREDI_PIX_TEST_RECEIVING_KEY;
  if (!key || key.length > 77) throw new Error('Preencha a chave Pix no arquivo privado de producao.');
  const values = {
    PAYMENTS_PRIMARY_GATEWAY: 'SICREDI',
    PAYMENTS_FALLBACK_GATEWAY: 'NONE',
    PAYMENTS_ENVIRONMENT: 'production',
    PAYMENTS_SANDBOX_MANUAL_APPROVAL_ENABLED: 'false',
    SICREDI_APP_SANDBOX_ENABLED: 'false',
    SICREDI_PIX_ENABLED: 'true',
    SICREDI_PIX_ENV: 'production',
    SICREDI_PIX_API_URL: 'https://api-pix.sicredi.com.br/api/v2',
    SICREDI_PIX_AUTH_URL: 'https://api-pix.sicredi.com.br/oauth/token',
    SICREDI_PIX_CLIENT_ID: source.SICREDI_PIX_TEST_CLIENT_ID,
    SICREDI_PIX_CLIENT_SECRET: source.SICREDI_PIX_TEST_CLIENT_SECRET,
    SICREDI_PIX_RECEIVING_KEY: key,
    SICREDI_PIX_CERT_PATH: '/run/sicredi/sicredi-multipag.cer',
    SICREDI_PIX_KEY_PATH: '/run/sicredi/sicredi-multipag.key',
    SICREDI_PIX_CHAIN_PATH: '/run/sicredi/sicredi-multipag-chain.cer',
    SICREDI_PIX_CERT_PASSPHRASE: source.SICREDI_PIX_TEST_CERT_PASSPHRASE || '',
    // Pix receiving credentials do not authorize Multipag outgoing transfers.
    SICREDI_MULTIPAG_TRANSFER_ENABLED: 'false',
    SICREDI_MULTIPAG_WITHDRAWAL_ENABLED: 'false',
  };
  return mergeEnv(current, values);
}

function field(raw, name) {
  const matches = [...raw.replace(/^\uFEFF/, '').matchAll(new RegExp('^' + name + '=([^\\r\\n]*)', 'gm'))];
  if (matches.length > 1) throw new ConfigError(`Mantenha apenas uma definição de ${name}.`);
  return matches[0]?.[1];
}

function assertWithdrawalEnvironment(current) {
  if (field(current, 'PAYMENTS_ENVIRONMENT') !== 'production' || field(current, 'PAYMENTS_PRIMARY_GATEWAY') !== 'SICREDI') {
    throw new ConfigError('Em apps/api/.env, confira PAYMENTS_ENVIRONMENT=production e PAYMENTS_PRIMARY_GATEWAY=SICREDI.');
  }
  const flag = 'SICREDI_MULTIPAG_TRANSFER_ENABLED';
  const definitions = [...current.replace(/^\uFEFF/, '').matchAll(
    /^[ \t]*(?:export[ \t]+)?SICREDI_MULTIPAG_TRANSFER_ENABLED[ \t]*=([^\r\n]*)/gm,
  )];
  const values = new Set(definitions.map(([, value]) => value));
  const [transferEnabled] = values;
  if (values.size > 1) {
    throw new ConfigError(`Em apps/api/.env, ${flag} tem valores diferentes. Deixe false para ativar só saques, ou true para manter repasses habilitados.`);
  }
  if (values.size && !['true', 'false'].includes(transferEnabled)) {
    throw new ConfigError(`Em apps/api/.env, defina ${flag} como true ou false, sem aspas nem espaços após o sinal de igual.`);
  }
  if (transferEnabled === 'true' && field(current, 'SICREDI_MULTIPAG_ENV') !== 'production') {
    throw new ConfigError('Confira SICREDI_MULTIPAG_ENV em apps/api/.env. Repasses estão habilitados com ambiente diferente de production.');
  }
  return definitions.length > 1 ? { [flag]: transferEnabled } : {};
}

export function prepareWithdrawalEnv(current, credentials, payer) {
  const normalizedFlags = assertWithdrawalEnvironment(current);
  let pair;
  try {
    pair = readMultipagPair(credentials);
  } catch (error) {
    throw new ConfigError(error.message);
  }
  const { clientId, clientSecret } = pair;
  const cooperativa = field(payer, 'COOPERATIVA')?.trim();
  const conta = field(payer, 'CONTA_COM_DV')?.trim();
  const documento = field(payer, 'DOCUMENTO_PAGADOR')?.trim();
  if (!/^\d{4}$/.test(cooperativa)) throw new ConfigError('Informe COOPERATIVA com quatro dígitos.');
  if (!/^\d+$/.test(conta)) throw new ConfigError('Informe CONTA_COM_DV apenas com dígitos.');
  if (!/^\d{11}(\d{3})?$/.test(documento)) throw new ConfigError('Informe DOCUMENTO_PAGADOR com 11 ou 14 dígitos.');
  return mergeEnv(current, {
    ...normalizedFlags,
    SICREDI_MULTIPAG_WITHDRAWAL_ENABLED: 'true', SICREDI_MULTIPAG_ENV: 'production',
    SICREDI_MULTIPAG_CLIENT_ID: clientId, SICREDI_MULTIPAG_CLIENT_SECRET: clientSecret,
    SICREDI_MULTIPAG_COOPERATIVA: cooperativa, SICREDI_MULTIPAG_CONTA: conta, SICREDI_MULTIPAG_DOCUMENTO: documento,
    SICREDI_MULTIPAG_API_URL: 'https://mtls-api-parceiro.sicredi.com.br/multipag',
    SICREDI_MULTIPAG_AUTH_URL: 'https://mtls-api-parceiro.sicredi.com.br/thirdparty/auth/token',
    SICREDI_MULTIPAG_CERT_PATH: '/run/sicredi/sicredi-multipag.cer',
    SICREDI_MULTIPAG_KEY_PATH: '/run/sicredi/sicredi-multipag.key',
    SICREDI_MULTIPAG_CHAIN_PATH: '/run/sicredi/sicredi-multipag-chain.cer',
    SICREDI_MULTIPAG_CERT_PASSPHRASE: field(credentials, 'SICREDI_MULTIPAG_CERT_PASSPHRASE') || '',
  });
}

function mergeEnv(current, values) {
  // Compatible with both dotenv and Compose env_file format: raw.
  for (const [name, value] of Object.entries(values)) {
    if (/[#'"\s\x00-\x1f\x7f]/.test(value)) throw new ConfigError(`Confira o formato de ${name}. Use uma linha, sem aspas, espaços ou #.`);
  }
  const lines = current.replace(/^\uFEFF/, '').split(/\r?\n/).filter((line) => {
    const name = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/)?.[1];
    return !Object.hasOwn(values, name);
  });
  // Unrelated settings, including Asaas credentials, are preserved verbatim.
  return { text: `${lines.join('\n').trimEnd()}\n${Object.entries(values).map(([name, value]) => `${name}=${value}`).join('\n')}\n`,
    variables: Object.keys(values) };
}

function readConfigFile(path, label) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') throw new ConfigError(`Arquivo ausente: ${label}.`);
    if (error.code === 'EACCES' || error.code === 'EPERM') throw new ConfigError(`Confira a permissão de leitura de ${label}.`);
    throw error;
  }
}

export function configureProduction({ envPath = resolve('apps/api/.env'),
  credentialsPath = '/etc/detudoja/sicredi-pix-production.env', withdrawals = false,
  withdrawalInput,
  multipagPath = resolve('testes/multipag/.env'), payerPath = resolve('testes/multipag/pix-pf/.env'), apply = false } = {}) {
  const current = readConfigFile(envPath, 'apps/api/.env');
  const result = withdrawals
    ? prepareWithdrawalEnv(current,
      withdrawalInput?.credentials ?? readConfigFile(multipagPath, 'testes/multipag/.env'),
      withdrawalInput?.payer ?? readConfigFile(payerPath, 'testes/multipag/pix-pf/.env'))
    : prepareProductionEnv(current, readConfigFile(credentialsPath, 'sicredi-pix-production.env'));
  if (!apply) return { applied: false, variables: result.variables };
  const suffix = randomUUID();
  const backupPath = `${envPath}.sicredi-backup-${suffix}`;
  const temporary = `${envPath}.sicredi-tmp-${suffix}`;
  copyFileSync(envPath, backupPath, constants.COPYFILE_EXCL);
  chmodSync(backupPath, 0o600);
  try {
    writeFileSync(temporary, result.text, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, envPath);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* temporary file may not exist */ }
    throw error;
  }
  return { applied: true, backupPath, variables: result.variables };
}

async function promptWithdrawalInput() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new ConfigError('Abra um terminal interativo para preencher os dados.');
  assertWithdrawalEnvironment(readConfigFile(resolve('apps/api/.env'), 'apps/api/.env'));
  let hidden = false;
  const output = new Writable({
    write(chunk, encoding, done) {
      if (!hidden) process.stdout.write(chunk, encoding);
      done();
    },
  });
  const terminal = createInterface({ input: process.stdin, output, terminal: true });
  const abort = new AbortController();
  terminal.on('SIGINT', () => abort.abort());
  terminal.on('close', () => abort.abort());
  async function ask(label, secret = false) {
    hidden = secret;
    if (secret) process.stdout.write(label);
    try {
      return (await terminal.question(secret ? '' : label, { signal: abort.signal })).trim();
    } finally {
      hidden = false;
      if (secret) process.stdout.write('\n');
    }
  }

  try {
    const clientId = await ask('Client ID Multipag de produção: ');
    const clientSecret = await ask('Client Secret Multipag de produção (oculto): ', true);
    const cooperativa = await ask('Cooperativa (4 dígitos): ');
    const conta = await ask('Conta com DV (só dígitos): ');
    const documento = await ask('CPF ou CNPJ da conta pagadora (só dígitos): ');
    const passphrase = await ask('Senha da chave privada (oculta, Enter se não houver): ', true);
    return {
      credentials: `SICREDI_MULTIPAG_ENV=production\nSICREDI_MULTIPAG_CLIENT_ID=${clientId}\nSICREDI_MULTIPAG_CLIENT_SECRET=${clientSecret}\nSICREDI_MULTIPAG_CERT_PASSPHRASE=${passphrase}`,
      payer: `COOPERATIVA=${cooperativa}\nCONTA_COM_DV=${conta}\nDOCUMENTO_PAGADOR=${documento}`,
    };
  } catch (error) {
    if (abort.signal.aborted) throw new ConfigError('Preenchimento cancelado.');
    throw error;
  } finally {
    terminal.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    const withdrawals = args.includes('--saques');
    const interactive = args.includes('--interativo');
    if (args.some(arg => !['--apply', '--saques', '--interativo'].includes(arg)) || (interactive && !withdrawals)) {
      throw new ConfigError('Uso: node docker/configure-sicredi-production.js [--saques [--interativo]] [--apply]');
    }
    const withdrawalInput = interactive ? await promptWithdrawalInput() : undefined;
    const result = configureProduction({ apply: args.includes('--apply'), withdrawals, withdrawalInput });
    console.log('[sicredi-config]', result);
    console.log(result.applied
      ? `[sicredi-config] Arquivo preparado. Execute check:gateways -- ${withdrawals ? '--withdrawal' : '--receive'} --ledger antes de recriar a API.`
      : '[sicredi-config] Previa: nenhum arquivo alterado. Use --apply para preparar o .env com backup privado.');
  } catch (error) {
    console.error('[sicredi-config]', error instanceof ConfigError ? error.message
      : 'Nao foi possivel preparar a configuracao. Confira arquivos, permissoes e credenciais.');
    process.exitCode = 1;
  }
}
