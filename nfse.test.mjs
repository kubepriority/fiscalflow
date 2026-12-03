// node --test   (needs the openssl CLI, used to make a throwaway certificate)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildInfDps, signDps, readConfig, dpsId, loadCertificate, buildCancel } from './nfse.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nfse-test-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=EMPRESA TESTE LTDA:12345678000195',
  '-keyout', `${dir}/k.pem`, '-out', `${dir}/c.pem`], { stdio: 'ignore' });
execFileSync('openssl', ['pkcs12', '-export', '-inkey', `${dir}/k.pem`, '-in', `${dir}/c.pem`, '-out', `${dir}/c.pfx`, '-passout', 'pass:segredo'], { stdio: 'ignore' });
const cred = loadCertificate(`${dir}/c.pfx`, 'segredo');
const env = { NFSE_COD_MUNICIPIO: '5300108', NFSE_COD_TRIB_NAC: '010101', NFSE_COD_NBS: '115021000', NFSE_P_TOT_TRIB_SN: '6.00' };
const input = {
  nDPS: 7, dhEmi: '2026-12-01T10:00:00-03:00', dCompet: '2026-12-01', amount: 1650000, description: 'Serviço "x" & <y>',
  toma: { doc: '22.254.857/0001-70', name: 'CLIENTE', cmun: '4106902', cep: '80740-015', street: 'RUA A', number: '1', district: 'CENTRO' },
};

test('reads CNPJ from the certificate and rejects a wrong password', () => {
  assert.equal(cred.cnpj, '12345678000195');
  assert.throws(() => loadCertificate(`${dir}/c.pfx`, 'errada'));
});

test('DPS id has 45 chars as the layout requires', () => {
  const id = dpsId({ cLocEmi: '5300108', cnpj: '12345678000195', serie: '1', nDPS: 7 });
  assert.equal(id, 'DPS530010821234567800019500001000000000000007');
  assert.equal(id.length, 45);
});

test('signature and digest verify against the signed content', () => {
  const cfg = readConfig({ ...env, NFSE_AMBIENTE: '1' }, cred.cnpj);
  const { id, xml } = buildInfDps(cfg, input);
  const doc = signDps(xml, id, cred);
  assert.match(doc, /<vServ>16500\.00<\/vServ>/);
  assert.match(doc, /Serviço "x" &amp; &lt;y&gt;/); // C14N escaping: quotes stay literal
  const digest = doc.match(/<DigestValue>([^<]+)</)[1];
  assert.equal(digest, crypto.createHash('sha256').update(xml).digest('base64'));
  const signedInfo = doc.match(/<SignedInfo>[\s\S]+<\/SignedInfo>/)[0].replace('<SignedInfo>', '<SignedInfo xmlns="http://www.w3.org/2000/09/xmldsig#">');
  const sig = Buffer.from(doc.match(/<SignatureValue>([^<]+)</)[1], 'base64');
  assert.ok(crypto.verify('sha256', Buffer.from(signedInfo), cred.cert, sig));
});

test('layout differs between production (1.01) and test (NT 009)', () => {
  const prod = buildInfDps(readConfig({ ...env, NFSE_AMBIENTE: '1' }, cred.cnpj), input).xml;
  const rtc = buildInfDps(readConfig({ ...env, NFSE_AMBIENTE: '2' }, cred.cnpj), input).xml;
  assert.doesNotMatch(prod, /finNFSe|indDest/);
  assert.match(prod, /<\/xDescServ><cNBS>/);
  assert.match(rtc, /<tpEmit>1<\/tpEmit><finNFSe>0<\/finNFSe>/);
  assert.match(rtc, /<\/toma><indDest>0<\/indDest>/);
  assert.match(rtc, /<\/cNBS><xDescServ>/);
});

test('cancel event: id, fields and a valid signature', () => {
  const cfg = readConfig({ ...env, NFSE_AMBIENTE: '2' }, cred.cnpj);
  const chave = '5'.repeat(50);
  const doc = buildCancel(cfg, cred, { chave, cMotivo: '1', xMotivo: 'Erro no valor & "x"', dhEvento: '2026-12-02T10:00:00-03:00' });
  assert.match(doc, new RegExp(`<pedRegEvento xmlns="[^"]+" versao="1.01"><infPedReg Id="PRE${chave}101101">`));
  assert.match(doc, /<tpAmb>2<\/tpAmb>.*<CNPJAutor>12345678000195<\/CNPJAutor><chNFSe>5{50}<\/chNFSe><e101101><xDesc>Cancelamento de NFS-e<\/xDesc><cMotivo>1<\/cMotivo><xMotivo>Erro no valor &amp; "x"<\/xMotivo><\/e101101>/);
  const inf = doc.match(/<infPedReg[\s\S]+<\/infPedReg>/)[0].replace('<infPedReg ', '<infPedReg xmlns="http://www.sped.fazenda.gov.br/nfse" ');
  assert.equal(doc.match(/<DigestValue>([^<]+)</)[1], crypto.createHash('sha256').update(inf).digest('base64'));
  const signedInfo = doc.match(/<SignedInfo>[\s\S]+<\/SignedInfo>/)[0].replace('<SignedInfo>', '<SignedInfo xmlns="http://www.w3.org/2000/09/xmldsig#">');
  assert.ok(crypto.verify('sha256', Buffer.from(signedInfo), cred.cert, Buffer.from(doc.match(/<SignatureValue>([^<]+)</)[1], 'base64')));
});
