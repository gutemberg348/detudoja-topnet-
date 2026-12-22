import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureProduction, prepareProductionEnv, prepareWithdrawalEnv } from '../../../docker/configure-sicredi-production.js';
import { selectPaymentGateway } from '../src/modules/payments/payment-gateway.js';
import { parse } from 'dotenv';

const credentials = 'SICREDI_PIX_TEST_ENV=production\nSICREDI_PIX_TEST_CLIENT_ID=fixture-id\nSICREDI_PIX_TEST_CLIENT_SECRET=fixture-secret\nSICREDI_PIX_TEST_RECEIVING_KEY=receiver@example.com\n';
const current = '# Keep application settings\nDATABASE_URL=unchanged\nASAAS_API_KEY=$unchanged-secret\nPAYMENTS_PRIMARY_GATEWAY=ASAAS\nPAYMENTS_ENVIRONMENT=sandbox\nPAYMENTS_ENVIRONMENT=sandbox\nSICREDI_MULTIPAG_TRANSFER_ENABLED=true\n';

test('saques usam credenciais e conta de origem testadas, preservam recebimento e mantêm repasses desligados', () => {
  const env = prepareProductionEnv(current, credentials).text;
  const credentialsFile = 'SICREDI_MULTIPAG_CLIENT_ID=fixture-prod\nSICREDI_MULTIPAG_CLIENT_SECRET=fixture-outgoing';
  const payerFile = 'COOPERATIVA=0001\nCONTA_COM_DV=0123456\nDOCUMENTO_PAGADOR=11111111000111\nCHAVE_PIX=destino-privado';
  const result = prepareWithdrawalEnv(env, credentialsFile, payerFile);
  const source = parse(result.text);
  assert.equal(source.SICREDI_MULTIPAG_CONTA, '0123456');
  assert.equal(source.SICREDI_MULTIPAG_CLIENT_SECRET, 'fixture-outgoing');
  assert.equal(source.SICREDI_PIX_CLIENT_SECRET, 'fixture-secret');
  assert.equal(selectPaymentGateway('receive', source), 'SICREDI');
  assert.equal(selectPaymentGateway('withdrawal', source), 'SICREDI');
  assert.throws(() => selectPaymentGateway('transfer', source));
  assert.doesNotMatch(result.text, /destino-privado/);
  assert.equal(prepareWithdrawalEnv(result.text, credentialsFile, payerFile).text, result.text);
  assert.throws(() => prepareWithdrawalEnv(env, credentialsFile, payerFile.replace('0123456', 'abc')));
  assert.throws(() => prepareWithdrawalEnv(current, credentialsFile, payerFile));
});

test('production config reuses isolated Pix credentials, removes duplicate settings and preserves Asaas', () => {
  const result = prepareProductionEnv(current, credentials);
  assert.match(result.text, /SICREDI_PIX_CLIENT_ID=fixture-id\n/);
  assert.match(result.text, /SICREDI_PIX_CLIENT_SECRET=fixture-secret\n/);
  assert.match(result.text, /SICREDI_PIX_RECEIVING_KEY=receiver@example.com\n/);
  assert.match(result.text, /ASAAS_API_KEY=\$unchanged-secret\n/);
  assert.match(result.text, /DATABASE_URL=unchanged\n/);
  assert.match(result.text, /PAYMENTS_PRIMARY_GATEWAY=SICREDI\n/);
  assert.match(result.text, /PAYMENTS_FALLBACK_GATEWAY=NONE\n/);
  assert.match(result.text, /SICREDI_MULTIPAG_TRANSFER_ENABLED=false\n/);
  assert.match(result.text, /PAYMENTS_SANDBOX_MANUAL_APPROVAL_ENABLED=false\n/);
  assert.equal(result.text.match(/^PAYMENTS_ENVIRONMENT=/gm).length, 1);
  assert.equal(prepareProductionEnv(result.text, credentials).text, result.text);
});

test('saques removem duplicatas idênticas de repasse e identificam valores conflitantes', () => {
  const env = prepareProductionEnv(current, credentials).text;
  const pair = 'SICREDI_MULTIPAG_CLIENT_ID=fixture-prod\nSICREDI_MULTIPAG_CLIENT_SECRET=fixture-outgoing';
  const payer = 'COOPERATIVA=0001\nCONTA_COM_DV=0123456\nDOCUMENTO_PAGADOR=11111111000111';
  const duplicated = env + 'SICREDI_MULTIPAG_TRANSFER_ENABLED=false\n';
  const result = prepareWithdrawalEnv(duplicated, pair, payer);
  assert.equal(result.text.match(/^SICREDI_MULTIPAG_TRANSFER_ENABLED=false$/gm).length, 1);
  assert.equal(parse(result.text).SICREDI_MULTIPAG_WITHDRAWAL_ENABLED, 'true');
  const conflicting = env + 'SICREDI_MULTIPAG_TRANSFER_ENABLED=true\n';
  assert.throws(() => prepareWithdrawalEnv(conflicting, pair, payer), /SICREDI_MULTIPAG_TRANSFER_ENABLED tem valores diferentes/);
});

test('sandbox credentials, missing key and ambiguous dotenv values are refused', () => {
  for (const invalid of [credentials.replace('production', 'sandbox'), credentials.replace('receiver@example.com', ''), credentials.replace('fixture-secret', 'fixture#secret')]) {
    assert.throws(() => prepareProductionEnv(current, invalid));
  }
});

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'sicredi-config-test-'));
  t.after(() => {
    for (const name of readdirSync(directory)) unlinkSync(join(directory, name));
    rmdirSync(directory);
  });
  const paths = { envPath: join(directory, '.env'), credentialsPath: join(directory, 'private.env') };
  writeFileSync(paths.envPath, current);
  writeFileSync(paths.credentialsPath, credentials);
  return { directory, paths };
}

test('preview never changes files or returns credential values', (t) => {
  const { directory, paths } = fixture(t);
  const result = configureProduction(paths);
  assert.equal(result.applied, false);
  assert.equal(readFileSync(paths.envPath, 'utf8'), current);
  assert.equal(readdirSync(directory).length, 2);
  assert.doesNotMatch(JSON.stringify(result), /fixture-id|fixture-secret|receiver@example.com|unchanged-secret/);
});

test('apply backs up exact env, writes configuration and does not leak secrets in result', (t) => {
  const { directory, paths } = fixture(t);
  const result = configureProduction({ ...paths, apply: true });
  assert.equal(readFileSync(result.backupPath, 'utf8'), current);
  assert.equal(readFileSync(paths.envPath, 'utf8'), prepareProductionEnv(current, credentials).text);
  assert.equal(readFileSync(paths.credentialsPath, 'utf8'), credentials);
  assert.equal(readdirSync(directory).length, 3);
  assert.doesNotMatch(JSON.stringify(result), /fixture-id|fixture-secret|receiver@example.com|unchanged-secret/);
});

test('invalid credentials leave original env untouched and create no backup', (t) => {
  const { directory, paths } = fixture(t);
  writeFileSync(paths.credentialsPath, credentials.replace('production', 'sandbox'));
  assert.throws(() => configureProduction({ ...paths, apply: true }));
  assert.equal(readFileSync(paths.envPath, 'utf8'), current);
  assert.equal(readdirSync(directory).length, 2);
});

test('saques podem ser preenchidos sem os arquivos de teste e com backup do env', (t) => {
  const { directory, paths } = fixture(t);
  const prepared = prepareProductionEnv(current, credentials).text;
  writeFileSync(paths.envPath, prepared);
  const options = {
    envPath: paths.envPath, withdrawals: true, apply: true,
    multipagPath: join(directory, 'multipag-ausente.env'),
    payerPath: join(directory, 'conta-ausente.env'),
  };
  assert.throws(() => configureProduction(options), /Arquivo ausente: testes\/multipag\/\.env/);
  const withdrawalInput = {
    credentials: 'SICREDI_MULTIPAG_ENV=production\nSICREDI_MULTIPAG_CLIENT_ID=teste-interativo\nSICREDI_MULTIPAG_CLIENT_SECRET=fixture-oculto',
    payer: '\uFEFFCOOPERATIVA=0001 \nCONTA_COM_DV=000123 \nDOCUMENTO_PAGADOR=11111111000111',
  };
  const result = configureProduction({ ...options, withdrawalInput });
  const source = parse(readFileSync(paths.envPath, 'utf8'));
  assert.equal(source.SICREDI_MULTIPAG_CONTA, '000123');
  assert.equal(source.SICREDI_MULTIPAG_CLIENT_SECRET, 'fixture-oculto');
  assert.equal(source.SICREDI_MULTIPAG_WITHDRAWAL_ENABLED, 'true');
  assert.equal(readFileSync(result.backupPath, 'utf8'), prepared);
  assert.doesNotMatch(JSON.stringify(result), /fixture-oculto|teste-interativo/);
});
