import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Serpro, SerproError } from './serpro.js';

// PGDAS-D body building, without calling the SERPRO.
function stub() {
  const s = new Serpro({ cred: { cnpj: '12345678000195' }, trial: false });
  s.call = async (tipo, sistema, servico, versao, dados) => {
    s.sent = { tipo, servico, dados };
    return { dados: { idDeclaracao: 'X1', valoresDevidos: [{ codigoTributo: 1001, valor: 120.5 }, { codigoTributo: 1010, valor: 300 }] } };
  };
  return s;
}
const folhas = Array.from({ length: 12 }, (_, i) => ({ period: `2025-${String(i + 1).padStart(2, '0')}`, cents: i > 9 ? 162100 : 0 }));

test('PGDAS-D: calculation only, values in reais, totals in cents', async () => {
  const s = stub();
  const r = await s.declarar({ period: '2026-01', tipo: 1, receita: 1728000, folhas, idAtividade: 11, transmitir: false });
  assert.equal(s.sent.servico, 'TRANSDECLARACAO11');
  assert.equal(s.sent.dados.pa, 202601);
  assert.equal(s.sent.dados.indicadorTransmissao, false);
  assert.equal(s.sent.dados.declaracao.receitaPaCompetenciaInterno, 17280);
  assert.equal(s.sent.dados.declaracao.folhasSalario[11].valor, 1621);
  assert.equal(s.sent.dados.declaracao.estabelecimentos[0].atividades[0].idAtividade, 11);
  assert.equal(r.total, 42050);
});

test('PGDAS-D: no revenue sends no activity and no comparison', async () => {
  const s = stub();
  await s.declarar({ period: '2026-01', tipo: 1, receita: 0, folhas, idAtividade: 11, transmitir: true, valores: [] });
  assert.deepEqual(s.sent.dados.declaracao.estabelecimentos, [{ cnpjCompleto: '12345678000195' }]);
  assert.equal(s.sent.dados.indicadorComparacao, false);
  assert.equal(s.sent.dados.declaracao.folhasSalario, undefined);
});

test('PGDAS-D: transmission compares with the values shown', async () => {
  const s = stub();
  await s.declarar({ period: '2026-01', tipo: 2, receita: 1728000, folhas, idAtividade: 11, transmitir: true, valores: [{ codigo: 1001, cents: 12050 }] });
  assert.equal(s.sent.dados.indicadorComparacao, true);
  assert.deepEqual(s.sent.dados.valoresParaComparacao, [{ codigoTributo: 1001, valor: 120.5 }]);
  assert.equal(s.sent.dados.declaracao.tipoDeclaracao, 2);
});

test('DEFIS body: service company, money in reais, partners with tax-free and taxable income', async () => {
  const { defisDados } = await import('./serpro.js');
  const d = defisDados({ ano: 2026, cnpj: '11222333000181', saldoInicial: -1050, saldoFinal: 1234567, despesas: 3200000,
    socios: [{ cpf: '52998224725', pct: 100, isentos: 5600000, tributaveis: 0 }] });
  assert.equal(d.ano, 2026);
  assert.equal(d.inatividade, undefined); // only for years before 2025
  assert.deepEqual(d.empresa.socios, [{ cpf: '52998224725', rendimentosIsentos: 56000, rendimentosTributaveis: 0, participacaoCapitalSocial: 100, irRetidoFonte: 0 }]);
  const e = d.empresa.estabelecimentos[0];
  assert.equal(e.cnpjCompleto, '11222333000181');
  assert.equal(e.saldoCaixaInicial, -10.5);
  assert.equal(e.saldoCaixaFinal, 12345.67);
  assert.equal(e.totalDespesas, 32000);
  assert.ok(e.totalEntradas >= e.aquisicoesMercadoInterno + e.importacoes + e.totalEntradasPorTransferencia + e.totalDevolucoesVendas);
});

test('declarar resends with the type the Receita asks for (MSG_ISN_041)', async () => {
  const s = new Serpro({ key: 'k', secret: 's', cred: { cnpj: '00000000000100' }, trial: false });
  const tipos = [];
  s.call = async (_t, _s, _id, _v, dados) => {
    tipos.push(dados.declaracao.tipoDeclaracao);
    if (dados.declaracao.tipoDeclaracao === 1) throw new SerproError('[EntradaIncorreta-PGDASD-MSG_ISN_041] SN-Entregar: O tipo de declaração 1-Original não está de acordo com a base de dados. O correto é 2-Retificadora.');
    assert.equal(JSON.stringify(dados).includes('tipoCorrigido'), false);
    return { dados: { valoresDevidos: [{ codigoTributo: 1001, valor: 10 }], idDeclaracao: 'X' } };
  };
  const r = await s.declarar({ period: '2026-10', tipo: 1, receita: 1650000, folhas: [], idAtividade: 1, transmitir: true, valores: [{ codigo: 1001, cents: 1000 }] });
  assert.deepEqual(tipos, [1, 2]);
  assert.equal(r.id, 'X');
});
