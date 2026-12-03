import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { eventId, s1299, parseConsulta } from './esocial.js';

const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
const cred = { key: privateKey, cert: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----' };

test('event id has 36 chars in the eSocial pattern', () => {
  const id = eventId('53817604000191', new Date('2026-12-03T00:07:43Z'), 7);
  assert.equal(id, 'ID1538176040000002026120300074300007');
  assert.match(id, /^ID\d[A-Z0-9]{12}\d{21}$/);
});

test('S-1299 sem movimento: all N, DCTFWeb right away, whole-document signature', () => {
  const xml = s1299({ cnpj: '53817604000191', ambiente: 2, period: '2024-02' }, 'ID1538176040000002026120300074300001', cred);
  assert.match(xml, /^<eSocial xmlns="http:\/\/www.esocial.gov.br\/schema\/evt\/evtFechaEvPer\/v_S_01_03_00"><evtFechaEvPer Id=/);
  assert.match(xml, /<perApur>2024-02<\/perApur><tpAmb>2<\/tpAmb>/);
  assert.match(xml, /<evtRemun>N<\/evtRemun><evtPgtos>N<\/evtPgtos>.*<transDCTFWeb>S<\/transDCTFWeb>/);
  assert.match(xml, /<Reference URI="">/);
});

test('lote result: processing, success and error per event', () => {
  assert.equal(parseConsulta('<status><cdResposta>101</cdResposta></status>'), null);
  const r = parseConsulta('<retornoProcessamentoLoteEventos><status><cdResposta>201</cdResposta></status><retornoEventos>' +
    '<evento Id="A"><retornoEvento><processamento><cdResposta>201</cdResposta><descResposta>Sucesso.</descResposta></processamento><recibo><nrRecibo>1.2.3</nrRecibo></recibo></retornoEvento></evento>' +
    '<evento Id="B"><retornoEvento><processamento><cdResposta>401</cdResposta><descResposta>Inválido.</descResposta><ocorrencias><ocorrencia><codigo>620</codigo><descricao>Já fechada</descricao></ocorrencia></ocorrencias></processamento></retornoEvento></evento>' +
    '</retornoEventos></retornoProcessamentoLoteEventos>');
  assert.deepEqual(r.map((e) => [e.id, e.ok, e.recibo]), [['A', true, '1.2.3'], ['B', false, null]]);
  assert.deepEqual(r[1].erros, ['Inválido.', '620: Já fechada']);
});
