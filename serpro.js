// SERPRO Integra Contador client: generates the DAS of the Simples Nacional, checks declarations / DAS payments
// and emits the tax situation report (SITFIS), all for the company's own CNPJ (contratante = autor = contribuinte).
// Auth: OAuth2 client credentials (Consumer Key/Secret from the SERPRO customer area) over mutual TLS with
// the company's e-CNPJ, the same certificate used for NFS-e. Each call is billed by SERPRO.
import https from 'node:https';
import zlib from 'node:zlib';

const AUTH_URL = 'https://autenticacao.sapi.serpro.gov.br/authenticate';
const BASE = 'https://gateway.apiserpro.serpro.gov.br/integra-contador/v1';
// Demonstration environment: mock data only, fixed public token, and it only answers the exact
// requests of the documentation scenarios (ids and dados below). Used to test the integration.
const TRIAL_BASE = 'https://gateway.apiserpro.serpro.gov.br/integra-contador-trial/v1';
const TRIAL_TOKEN = '06aef429-a981-3ec5-a1f8-71d38d86481e';
const TRIAL = {
  GERARDAS12: { ids: ['00000000000100', 2, '00000000000100', 2], dados: { periodoApuracao: '201801' } },
  CONSDECLARACAO13: { ids: ['00000000000000', 2, '00000000000000', 2], dados: { anoCalendario: '2018' } },
  SOLICITARPROTOCOLO91: { ids: ['00000000000000', 2, '99999999999', 1] },
  RELATORIOSITFIS92: { ids: ['00000000000000', 2, '99999999999', 1] },
  TRANSDECLARACAO141: { ids: ['00000000000000', 2, '00000000000000', 2] },
  CONSDECLARACAO142: { ids: ['00000000000000', 2, '00000000000000', 2] },
};

export class SerproError extends Error {}

function post(url, { headers, body, key, cert }) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: 'POST', key, cert, headers: { ...headers, 'Content-Length': Buffer.byteLength(body) }, timeout: 60_000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new SerproError('SERPRO não respondeu (tempo esgotado)')));
    req.on('error', reject);
    req.end(body);
  });
}
const parse = (t) => { try { return JSON.parse(t); } catch { return null; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function serproFromEnv(env, cred) {
  const trial = env.SERPRO_TRIAL === '1';
  if (!trial && !(env.SERPRO_CONSUMER_KEY && env.SERPRO_CONSUMER_SECRET)) return null;
  if (!cred) return null;
  return new Serpro({ key: env.SERPRO_CONSUMER_KEY, secret: env.SERPRO_CONSUMER_SECRET, cred, trial });
}

export class Serpro {
  constructor({ key, secret, cred, trial }) {
    Object.assign(this, { consumerKey: key, consumerSecret: secret, cred, trial });
    this.cnpj = cred.cnpj;
    this.auth = null; // { access, jwt, until }
  }

  async token(force = false) {
    if (this.trial) return { access: TRIAL_TOKEN, jwt: '' };
    if (!force && this.auth && Date.now() < this.auth.until) return this.auth;
    const r = await post(AUTH_URL, {
      key: this.cred.key, cert: this.cred.cert,
      headers: { Authorization: 'Basic ' + Buffer.from(`${this.consumerKey}:${this.consumerSecret}`).toString('base64'), 'Role-Type': 'TERCEIROS', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=client_credentials',
    });
    const j = parse(r.text);
    if (r.status !== 200 || !j?.access_token) throw new SerproError(`Autenticação no SERPRO falhou (HTTP ${r.status}): ${j?.error_description || j?.message || r.text.slice(0, 200)}`);
    this.auth = { access: j.access_token, jwt: j.jwt_token || '', until: Date.now() + Math.max(60, (j.expires_in || 1800) - 120) * 1000 };
    return this.auth;
  }

  // One Integra Contador call. Returns the parsed "dados" (the API sends it as a JSON string).
  async call(tipo, idSistema, idServico, versaoSistema, dados) {
    const fx = this.trial ? TRIAL[idServico] : null;
    const [autor, autorTipo, contrib, contribTipo] = fx ? fx.ids : [this.cnpj, 2, this.cnpj, 2];
    if (fx?.dados) dados = fx.dados;
    const body = JSON.stringify({
      contratante: { numero: autor, tipo: autorTipo },
      autorPedidoDados: { numero: autor, tipo: autorTipo },
      contribuinte: { numero: contrib, tipo: contribTipo },
      pedidoDados: { idSistema, idServico, versaoSistema, dados: dados == null ? '' : JSON.stringify(dados) },
    });
    for (let attempt = 0; ; attempt++) {
      const t = await this.token(attempt > 0);
      const r = await post(`${this.trial ? TRIAL_BASE : BASE}/${tipo}`, {
        key: this.trial ? undefined : this.cred.key, cert: this.trial ? undefined : this.cred.cert,
        headers: { Authorization: `Bearer ${t.access}`, jwt_token: t.jwt, 'Content-Type': 'application/json', accept: 'application/json' },
        body,
      });
      if (r.status === 401 && attempt === 0 && !this.trial) continue; // expired token: authenticate again once
      const j = parse(r.text);
      if (r.status === 429) throw new SerproError('Limite de requisições do SERPRO atingido, tente em alguns minutos');
      const msgs = (j?.mensagens || []).map((m) => `${m.codigo} ${m.texto}`.trim()).join(' | ');
      if (r.status >= 400 || !j || (j.status && j.status >= 400)) throw new SerproError(msgs || j?.message || `SERPRO respondeu HTTP ${r.status}`);
      const d = typeof j.dados === 'string' && j.dados ? parse(j.dados) ?? j.dados : j.dados;
      return { status: j.status || r.status, dados: d, mensagens: msgs };
    }
  }

  /** DAS of a competência (YYYY-MM), with fine and interest when late. */
  async gerarDas(period) {
    const { dados } = await this.call('Emitir', 'PGDASD', 'GERARDAS12', '1.0', { periodoApuracao: period.replace('-', '') });
    return parseDas(dados);
  }

  /** DAS for a debt already in collection (e.g. an old DAS paid short). */
  async gerarDasCobranca(period) {
    const { dados } = await this.call('Emitir', 'PGDASD', 'GERARDASCOBRANCA17', '1.0', { periodoApuracao: period.replace('-', '') });
    return parseDas(dados);
  }

  /**
   * PGDAS-D monthly declaration (TRANSDECLARACAO11). With transmitir = false the Receita only calculates and
   * nothing is saved; with true it transmits, and "valores" (from the calculation the user saw) must match
   * the Receita's own calculation to the cent, or nothing is transmitted.
   * Money in cents. folhas: [{ period, cents }] for the 12 months before the competência.
   */
  async declarar({ period, tipo, receita, folhas, idAtividade, transmitir, valores }) {
    const r2 = (c) => Math.round(c) / 100;
    const comparar = !!(transmitir && valores?.some((v) => v.cents > 0));
    const dados = {
      cnpjCompleto: this.cnpj,
      pa: Number(period.replace('-', '')),
      indicadorTransmissao: !!transmitir,
      indicadorComparacao: comparar,
      declaracao: {
        tipoDeclaracao: tipo,
        receitaPaCompetenciaInterno: r2(receita),
        receitaPaCompetenciaExterno: 0,
        // payroll only goes with a Fator R activity; the Receita rejects it on a "sem movimento" declaration
        ...(receita > 0 ? { folhasSalario: folhas.map((f) => ({ pa: Number(f.period.replace('-', '')), valor: r2(f.cents) })) } : {}),
        estabelecimentos: [{
          cnpjCompleto: this.cnpj,
          // no revenue = no activity list ("sem movimento")
          ...(receita > 0 ? { atividades: [{ idAtividade, valorAtividade: r2(receita), receitasAtividade: [{ valor: r2(receita) }] }] } : {}),
        }],
      },
      ...(comparar ? { valoresParaComparacao: valores.map((v) => ({ codigoTributo: v.codigo, valor: r2(v.cents) })) } : {}),
    };
    let res;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await this.call('Declarar', 'PGDASD', 'TRANSDECLARACAO11', '1.0', dados);
        break;
      } catch (err) {
        // MSG_ISN_041: the Receita already holds a record for this month (e.g. left by an ISN_031 failure) and
        // states the right type; same values the user confirmed, so send once more with that type.
        const fix = /MSG_ISN_041[\s\S]*O correto é (\d)/.exec(err.message);
        if (fix && Number(fix[1]) !== dados.declaracao.tipoDeclaracao && !dados.tipoCorrigido) {
          dados.declaracao.tipoDeclaracao = Number(fix[1]);
          Object.defineProperty(dados, 'tipoCorrigido', { value: true }); // not sent in the JSON
          continue;
        }
        // MSG_ISN_031 = internal error at the Receita; retry once. It has happened that the month still got a record.
        if (!/MSG_ISN_031/.test(err.message)) throw err;
        if (attempt >= 1) throw new SerproError('A Receita está com instabilidade e não confirmou o envio. Use "Conferir na Receita" antes de tentar de novo: às vezes a declaração é recebida mesmo com esse erro.');
        await sleep(8000);
      }
    }
    const d = (Array.isArray(res.dados) ? res.dados[0] : res.dados) || {};
    const cents = (v) => Math.round(Number(v || 0) * 100);
    const vals = (d.valoresDevidos || []).map((v) => ({ codigo: Number(v.codigoTributo), nome: TRIBUTOS[v.codigoTributo] || String(v.codigoTributo), cents: cents(v.valor) }));
    const maed = d.detalhamentoDarfMaed;
    const d8 = (x) => x && `${x.slice(0, 4)}-${x.slice(4, 6)}-${x.slice(6, 8)}`;
    return {
      valores: vals,
      total: vals.reduce((a, v) => a + v.cents, 0),
      id: d.idDeclaracao || null,
      transmitidaEm: d.dataHoraTransmissao || null,
      pdfDeclaracao: d.declaracao ? Buffer.from(d.declaracao, 'base64') : null,
      pdfRecibo: d.recibo ? Buffer.from(d.recibo, 'base64') : null,
      maed: d.darf && maed ? { pdf: Buffer.from(d.darf, 'base64'), notificacao: d.notificacaoMaed ? Buffer.from(d.notificacaoMaed, 'base64') : null,
        total: cents(maed.valores?.total), vencimento: d8(maed.dataVencimento), numero: maed.numeroDocumento, linhaDigitavel: linhaDigitavel(Buffer.from(d.darf, 'base64')) } : null,
      mensagens: res.mensagens,
    };
  }

  /** Declarations of a calendar year: per competência, whether it was declared and whether its DAS was paid. */
  async declaracoes(ano) {
    const { dados } = await this.call('Consultar', 'PGDASD', 'CONSDECLARACAO13', '1.0', { anoCalendario: String(ano) });
    const root = dados?.DeclaracoesEntregues || dados?.declaracoesEntregues || dados || {};
    const periodos = [].concat(root.periodos || root.periodo || []);
    const out = {};
    for (const per of periodos) {
      const pa = String(per.periodoApuracao || '');
      if (!/^\d{6}$/.test(pa)) continue;
      const ops = [].concat(per.operacoes || []);
      out[`${pa.slice(0, 4)}-${pa.slice(4)}`] = {
        declarado: ops.some((o) => o.indiceDeclaracao),
        pago: ops.some((o) => o.indiceDas?.dasPago === true),
        das: ops.filter((o) => o.indiceDas).map((o) => ({ numero: o.indiceDas.numeroDas, pago: o.indiceDas.dasPago === true })),
      };
    }
    return out;
  }

  /** Caixa Postal (e-CAC): 0 = no new message, 1 = one, 2 = several. */
  async novasMensagens() {
    const { dados } = await this.call('Monitorar', 'CAIXAPOSTAL', 'INNOVAMSG63', '1.0', null);
    return Number((Array.isArray(dados?.conteudo) ? dados.conteudo[0] : dados)?.indicadorMensagensNovas || 0);
  }

  /** Latest messages of the Caixa Postal (first page, up to 50). Listing does not count as reading. */
  async mensagens() {
    const { dados } = await this.call('Consultar', 'CAIXAPOSTAL', 'MSGCONTRIBUINTE61', '1.0', { statusLeitura: 0, indicadorPagina: 0 });
    const root = Array.isArray(dados?.conteudo) ? dados.conteudo[0] : dados;
    return [].concat(root?.listaMensagens || []).map((m) => ({
      isn: String(m.isn),
      assunto: String(m.assuntoModelo || '').replace('++VARIAVEL++', m.valorParametroAssunto || ''),
      data: d8(String(m.dataEnvio || '')),
      lida: String(m.indicadorLeitura) === '1' || !!Number(m.dataLeitura),
      relevante: String(m.relevancia) === '2',
      origem: m.descricaoOrigem || (String(m.tipoOrigem) === '3' ? 'Município' : String(m.tipoOrigem) === '2' ? 'Estado' : 'Receita Federal'),
    }));
  }

  /** Opens one message. Like in the e-CAC, opening it counts as being formally notified (ciência). */
  async mensagem(isn) {
    const { dados } = await this.call('Consultar', 'CAIXAPOSTAL', 'MSGDETALHAMENTO62', '1.0', { isn: String(isn) });
    const m = [].concat(dados?.conteudo || [])[0];
    if (!m) throw new SerproError('Mensagem não encontrada');
    const vars = [].concat(m.variaveis || []);
    const corpo = htmlToText(String(m.corpoModelo || '').replace(/\+\+(\d+)\+\+/g, (_, i) => vars[Number(i) - 1] ?? ''));
    return { assunto: String(m.assuntoModelo || '').replace('++VARIAVEL++', m.valorParametroAssunto || ''), data: d8(String(m.dataEnvio || '')), corpo };
  }

  /** DEFIS already delivered: [{ ano, id, tipo, dataHora }]. */
  async defisEntregues() {
    try {
      const { dados } = await this.call('Consultar', 'DEFIS', 'CONSDECLARACAO142', '1.0', null);
      return [].concat(dados || []).map((d) => ({ ano: Number(d.anoCalendario), id: String(d.idDefis), tipo: Number(d.tipo), dataHora: String(d.dataHora || '') }));
    } catch (err) {
      if (/MSG_0044/.test(err.message)) return []; // none delivered
      throw err;
    }
  }

  /** Delivers the annual DEFIS (TRANSDECLARACAO141). Sending again for the same year = retificadora. */
  async entregarDefis(input) {
    const { dados } = await this.call('Declarar', 'DEFIS', 'TRANSDECLARACAO141', '1.0', defisDados({ ...input, cnpj: this.cnpj }));
    return { id: String(dados?.idDefis || ''), pdf: dados?.declaracaoPdf ? Buffer.from(dados.declaracaoPdf, 'base64') : null,
      recibo: dados?.reciboPdf ? Buffer.from(dados.reciboPdf, 'base64') : null };
  }

  /** Tax situation report (SITFIS) as a PDF: request a protocol, then fetch the report when it is ready. */
  async sitfis() {
    const ask = await this.call('Apoiar', 'SITFIS', 'SOLICITARPROTOCOLO91', '2.0', null);
    const protocolo = ask.dados?.protocoloRelatorio;
    if (!protocolo) throw new SerproError('SERPRO não devolveu o protocolo do relatório');
    let wait = Number(ask.dados?.tempoEspera) || 3000;
    for (let i = 0; i < 6; i++) {
      await sleep(Math.min(wait, 20_000));
      const r = await this.call('Emitir', 'SITFIS', 'RELATORIOSITFIS92', '2.0', { protocoloRelatorio: protocolo });
      if (r.dados?.pdf) return Buffer.from(r.dados.pdf, 'base64');
      wait = Number(r.dados?.tempoEspera) || 5000;
    }
    throw new SerproError('O relatório de situação fiscal ainda não ficou pronto; tente de novo em alguns minutos');
  }
}

const d8 = (x) => (/^\d{8}$/.test(x) ? `${x.slice(0, 4)}-${x.slice(4, 6)}-${x.slice(6, 8)}` : null);
const ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", ordm: 'º', ordf: 'ª', ldquo: '"', rdquo: '"', lsquo: "'", rsquo: "'", ndash: '-', mdash: '-' };
const ACCENT = { acute: '́', grave: '̀', circ: '̂', tilde: '̃', uml: '̈', cedil: '̧' };
function htmlToText(h) {
  return h.replace(/<\/(p|div|li|tr|h\d)>|<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&([a-z]+);/gi, (x, n) => {
      if (ENTITIES[n]) return ENTITIES[n];
      const m = n.match(/^([a-z])(acute|grave|circ|tilde|uml|cedil)$/i); // &atilde; -> ã
      return m ? (m[1] + ACCENT[m[2]]).normalize('NFC') : x;
    })
    .replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

const TRIBUTOS = { 1001: 'IRPJ', 1002: 'CSLL', 1004: 'COFINS', 1005: 'PIS', 1006: 'INSS (CPP)', 1007: 'ICMS', 1008: 'IPI', 1010: 'ISS' };

function parseDas(dados) {
  const das = Array.isArray(dados) ? dados[0] : dados;
  const det = das?.detalhamentoDas || das?.detalhamento;
  if (!das?.pdf || !det) throw new SerproError('Resposta do SERPRO sem a guia (DAS)');
  const pdf = Buffer.from(das.pdf, 'base64');
  const d8 = (s) => s && `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  const cents = (v) => Math.round(Number(v || 0) * 100);
  return {
    pdf,
    numero: det.numeroDocumento,
    vencimento: d8(det.dataVencimento),
    pagarAte: d8(det.dataLimiteAcolhimento),
    principal: cents(det.valores?.principal), multa: cents(det.valores?.multa), juros: cents(det.valores?.juros), total: cents(det.valores?.total),
    linhaDigitavel: linhaDigitavel(pdf),
    observacao: [det.observacao1, det.observacao2, det.observacao3].filter(Boolean).join(' '),
  };
}

// "Linha digitável" printed on the DAS PDF: four blocks of 11 digits + check digit, each checked (mod 10 or 11).
/**
 * DEFIS body for a service company without employees, stock or exports. Money in cents.
 * socios: [{ cpf, pct, isentos, tributaveis }] (pct in %, isentos = profit paid, tributaveis = pró-labore).
 */
export function defisDados({ ano, cnpj, socios, saldoInicial, saldoFinal, despesas }) {
  const r2 = (c) => Math.round(c) / 100;
  return {
    ano,
    empresa: {
      ganhoCapital: 0, qtdEmpregadoInicial: 0, qtdEmpregadoFinal: 0, receitaExportacaoDireta: 0, ganhoRendaVariavel: 0,
      socios: socios.map((x) => ({ cpf: x.cpf, rendimentosIsentos: r2(x.isentos), rendimentosTributaveis: r2(x.tributaveis), participacaoCapitalSocial: x.pct, irRetidoFonte: 0 })),
      estabelecimentos: [{
        cnpjCompleto: cnpj, estoqueInicial: 0, estoqueFinal: 0, saldoCaixaInicial: r2(saldoInicial), saldoCaixaFinal: r2(saldoFinal),
        aquisicoesMercadoInterno: 0, importacoes: 0, totalEntradasPorTransferencia: 0, totalSaidasPorTransferencia: 0,
        totalDevolucoesVendas: 0, totalEntradas: 0, totalDevolucoesCompras: 0, totalDespesas: r2(despesas),
      }],
    },
  };
}

export function linhaDigitavel(pdf) {
  const s = pdf.toString('latin1');
  let text = '';
  for (const m of s.matchAll(/stream\r?\n/g)) {
    const a = m.index + m[0].length, e = s.indexOf('endstream', a);
    try { text += zlib.inflateSync(Buffer.from(s.slice(a, e), 'latin1')).toString('latin1') + '\n'; } catch { /* not a flate stream */ }
  }
  const blocks = [...text.matchAll(/\((\d{11}) (\d)\)\s*Tj/g)].map((x) => [x[1], x[2]]);
  for (let i = 0; i + 4 <= blocks.length; i++) {
    const four = blocks.slice(i, i + 4);
    if (four[0][0][0] !== '8') continue;
    const ref = four[0][0][2]; // 6/7: mod 10, 8/9: mod 11
    if (four.every(([d, dv]) => checkDigit(d, ref) === Number(dv))) return four.map(([d, dv]) => `${d}${dv}`).join('');
  }
  return '';
}
function checkDigit(digits, ref) {
  if (ref === '6' || ref === '7') {
    let sum = 0;
    [...digits].reverse().forEach((c, i) => { let v = Number(c) * (i % 2 === 0 ? 2 : 1); if (v > 9) v -= 9; sum += v; });
    return (10 - (sum % 10)) % 10;
  }
  let sum = 0;
  [...digits].reverse().forEach((c, i) => { sum += Number(c) * ((i % 8) + 2); });
  const r = sum % 11;
  return r === 0 || r === 1 ? 0 : r === 10 ? 1 : 11 - r;
}
