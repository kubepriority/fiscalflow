// eSocial (free government web service, mutual TLS with the e-CNPJ). Covers what a small company
// without employees needs: S-1000 (company registration) and S-1299 "sem movimento" per month.
// S-1299 with transDCTFWeb=S makes the Receita transmit the DCTFWeb "sem movimento" right away.
import https from 'node:https';
import tls from 'node:tls';
import { signEnveloped } from './nfse.js';

const URLS = {
  1: { envio: 'https://webservices.envio.esocial.gov.br/servicos/empregador/enviarloteeventos/WsEnviarLoteEventos.svc',
    consulta: 'https://webservices.consulta.esocial.gov.br/servicos/empregador/consultarloteeventos/WsConsultarLoteEventos.svc' },
  2: { envio: 'https://webservices.producaorestrita.esocial.gov.br/servicos/empregador/enviarloteeventos/WsEnviarLoteEventos.svc',
    consulta: 'https://webservices.producaorestrita.esocial.gov.br/servicos/empregador/consultarloteeventos/WsConsultarLoteEventos.svc' },
};
// The production servers sometimes omit their intermediate certificate when a client certificate is sent
// ("unable to verify the first certificate"). This is that public intermediate (signed by GlobalSign Root R46,
// valid until 2030-10-15; source: http://secure.globalsign.com/cacert/acserproar46ovtlsca2025.crt).
const SERPRO_TLS_CA = `-----BEGIN CERTIFICATE-----
MIIFpzCCA4+gAwIBAgIRAIRx9G2LfAoKwTKl53hyfAswDQYJKoZIhvcNAQELBQAw
RjELMAkGA1UEBhMCQkUxGTAXBgNVBAoTEEdsb2JhbFNpZ24gbnYtc2ExHDAaBgNV
BAMTE0dsb2JhbFNpZ24gUm9vdCBSNDYwHhcNMjUxMDE1MDMxMDI1WhcNMzAxMDE1
MDAwMDAwWjByMQswCQYDVQQGEwJCUjE7MDkGA1UEChMyU0VSVklDTyBGRURFUkFM
IERFIFBST0NFU1NBTUVOVE8gREUgREFET1MgKFNFUlBSTykxJjAkBgNVBAMTHUFD
IFNFUlBSTyBBUjQ2IE9WIFRMUyBDQSAyMDI1MIIBIjANBgkqhkiG9w0BAQEFAAOC
AQ8AMIIBCgKCAQEAyMRQ+shSUPjCphR87q8phTDqKNHDF4vPorY+Fyj6LQw75f6Z
cv1sGTbeqfNlrvh9hj1ealgKX/EfBnOVUzFzT0r0SoiLrXL7aun+qnIie7jpaTRd
BuvzSvjfYFVuHs9z+s2iTytmKb1AqJ3NhOvSnrrO6Bz/0ofBjaiwahAQip7SVpdA
LuZOIckg1cW9tHjJTrJKcgsk6IBSLiCI38Wq7G3v5umngmAzCCUadC3ZMz8e7sHj
I7GEo/AKG5SPHysNL44SEhzTLU+aywXMQ+n/g4+71KMbJyKoAeHHx0bv1AjLj3QS
YeG/3caYWlKVLjt7sl882Z7wY9vmlsYcH82jxQIDAQABo4IBYjCCAV4wDgYDVR0P
AQH/BAQDAgGGMBMGA1UdJQQMMAoGCCsGAQUFBwMBMBIGA1UdEwEB/wQIMAYBAf8C
AQAwHQYDVR0OBBYEFEFQmVF44XVOwf9nFeEu0LIj1D2GMB8GA1UdIwQYMBaAFANc
q3OBh6jMsKbVlOI2lkn/BZksMHsGCCsGAQUFBwEBBG8wbTAuBggrBgEFBQcwAYYi
aHR0cDovL29jc3AuZ2xvYmFsc2lnbi5jb20vcm9vdHI0NjA7BggrBgEFBQcwAoYv
aHR0cDovL3NlY3VyZS5nbG9iYWxzaWduLmNvbS9jYWNlcnQvcm9vdHI0Ni5jcnQw
NgYDVR0fBC8wLTAroCmgJ4YlaHR0cDovL2NybC5nbG9iYWxzaWduLmNvbS9yb290
cjQ2LmNybDAuBgNVHSAEJzAlMAgGBmeBDAECAjAMBgorBgEEAaAyCgECMAsGCSsG
AQQBoDIBFDANBgkqhkiG9w0BAQsFAAOCAgEAMuKjBsN1ZzTAC+2mPeg0WHz24WGF
zmR4YZgNAdniTXKZXlCwB7Sdgfx/O7nM0dDKJXvDSHM4U7A7ZIm9Kii1kDAIsi9P
UQg0uSX002FHw+6//EWxAjYp2SealDrNewpu31SWBwuY6cqwbrlIRaO5meyQL+iN
ZxNfQX7Xz2q2LJqbn5KXIaYXyUy8QGXWSJR4ezZUMFQK6MY48h8IFjxjh709yQiQ
wm6UH9pR+uCllCD0yF5GvbaII1MVp3BYud99IOu0Pcl1UPxtDsLPNy6gndm9gwDS
imc3lE6kzLdVdlDyVM/d5yY5g16OLMgAqdT0NH2rZMviIsanM3Wj8QDx2QFwoa5+
eN4gc1gCT45oiSzX4yHs61Hve+X9pArxv131lsIg5ycS+MGfF2d9PihcrJxUx0s/
dk+5Y1b9LUdDQm9VRFhaU3fhCxoTpchNZhPJpVecP7wuc+7DaphfI/y5UIKOh4dr
NpUPEy65MXw9zz/DOrFK1s4d9iz6Zk9oriZkeQq6Hzs3rQ5IZ4xWSBE6eZXYmuJF
octVsACXaDuOPSWmSAWnZQWRR/8r6lettq614jWzhFTVtV9lPCcY47r3+owtYqDG
V4NDxqRf0TrkkbR2kiPh4x1cdM9sjQukc3CkTThHXHQCP9TULHO2cgz2Oys2kBav
BheS1LHxSa8rZ7o=
-----END CERTIFICATE-----`;
const CA = [...tls.rootCertificates, SERPRO_TLS_CA];
const V = 'v_S_01_03_00';
const NS_LOTE = 'http://www.esocial.gov.br/schema/lote/eventos/envio/v1_1_1';
const NS_CONS = 'http://www.esocial.gov.br/schema/lote/eventos/envio/consulta/retornoProcessamento/v1_0_0';
const WS_ENVIO = 'http://www.esocial.gov.br/servicos/empregador/lote/eventos/envio/v1_1_0';
const WS_CONS = 'http://www.esocial.gov.br/servicos/empregador/lote/eventos/envio/consulta/retornoProcessamento/v1_1_0';
const VER_PROC = 'contas-1.0';

export class EsocialError extends Error {}

// Event Id: ID + tpInsc + nrInsc (14, CNPJ root padded) + AAAAMMDDHHMMSS + sequence (5)
export function eventId(cnpj, date, seq) {
  const ts = date.toISOString().replace(/\D/g, '').slice(0, 14);
  return `ID1${cnpj.slice(0, 8)}000000${ts}${String(seq).padStart(5, '0')}`;
}

const emp = (cnpj) => `<ideEmpregador><tpInsc>1</tpInsc><nrInsc>${cnpj.slice(0, 8)}</nrInsc></ideEmpregador>`;

function signEvent(evt, inner, id, cred) {
  const ns = `http://www.esocial.gov.br/schema/evt/${evt}/${V}`;
  return signEnveloped('eSocial', `<${evt} xmlns="${ns}" Id="${id}">${inner}</${evt}>`, id, cred, { ns, attrs: '', decl: '', whole: true });
}

/** S-1000: company registration. Simples Nacional with CPP inside the DAS = classTrib 01. */
export function s1000({ cnpj, ambiente, iniValid, classTrib = '01' }, id, cred) {
  const regEletron = iniValid < '2026-02' ? '<indOptRegEletron>0</indOptRegEletron>' : ''; // field removed from 2026-02 on
  return signEvent('evtInfoEmpregador',
    `<ideEvento><tpAmb>${ambiente}</tpAmb><procEmi>1</procEmi><verProc>${VER_PROC}</verProc></ideEvento>${emp(cnpj)}` +
    `<infoEmpregador><inclusao><idePeriodo><iniValid>${iniValid}</iniValid></idePeriodo>` +
    `<infoCadastro><classTrib>${classTrib}</classTrib><indCoop>0</indCoop><indConstr>0</indConstr><indDesFolha>0</indDesFolha><indPorte>S</indPorte>${regEletron}</infoCadastro>` +
    `</inclusao></infoEmpregador>`, id, cred);
}

/** S-1299 without movement (no payroll, no pró-labore) for one month, asking for the DCTFWeb right away. */
export function s1299({ cnpj, ambiente, period }, id, cred) {
  return signEvent('evtFechaEvPer',
    `<ideEvento><indApuracao>1</indApuracao><perApur>${period}</perApur><tpAmb>${ambiente}</tpAmb><procEmi>1</procEmi><verProc>${VER_PROC}</verProc></ideEvento>${emp(cnpj)}` +
    `<infoFech><evtRemun>N</evtRemun><evtPgtos>N</evtPgtos><evtComProd>N</evtComProd><evtContratAvNP>N</evtContratAvNP><evtInfoComplPer>N</evtInfoComplPer><transDCTFWeb>S</transDCTFWeb></infoFech>`, id, cred);
}

// grupo: 1 = tables (S-1000), 2 = non periodic, 3 = periodic (S-1299). Max 50 events per lote.
export function lote(cnpj, grupo, events) {
  return `<eSocial xmlns="${NS_LOTE}"><envioLoteEventos grupo="${grupo}">${emp(cnpj)}` +
    `<ideTransmissor><tpInsc>1</tpInsc><nrInsc>${cnpj}</nrInsc></ideTransmissor><eventos>` +
    events.map((e) => `<evento Id="${e.id}">${e.xml}</evento>`).join('') + '</eventos></envioLoteEventos></eSocial>';
}

const soap = (ns, op, param, body) => '<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" ' +
  `xmlns:v1="${ns}"><soapenv:Header/><soapenv:Body><v1:${op}><v1:${param}>${body}</v1:${param}></v1:${op}></soapenv:Body></soapenv:Envelope>`;

function post(url, action, xml, { key, cert }) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: 'POST', key, cert, ca: CA, timeout: 90_000, family: 4,
      headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: `"${action}"`, 'Content-Length': Buffer.byteLength(xml) },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode >= 400) reject(new EsocialError(`eSocial respondeu HTTP ${res.statusCode}: ${tag(body, 'faultstring') || body.slice(0, 300)}`));
        else resolve(body);
      });
    });
    req.on('timeout', () => req.destroy(new EsocialError('Tempo esgotado falando com o eSocial')));
    req.on('error', reject);
    req.end(xml);
  });
}

const unesc = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const tag = (x, name) => x.match(new RegExp(`<(?:\\w+:)?${name}\\b[^>]*>([\\s\\S]*?)</(?:\\w+:)?${name}>`))?.[1]?.trim() ?? null;
const all = (x, name) => [...x.matchAll(new RegExp(`<(?:\\w+:)?${name}\\b[^>]*>([\\s\\S]*?)</(?:\\w+:)?${name}>`, 'g'))].map((m) => m[1]);
const ocorrencias = (x) => all(x, 'ocorrencia').map((o) => `${tag(o, 'codigo')}: ${unesc(tag(o, 'descricao') || '')}`);

/** Sends a lote. Returns the protocol to check later. */
export async function enviar(ambiente, cred, cnpj, grupo, events) {
  const body = await post(URLS[ambiente].envio, `${WS_ENVIO}/ServicoEnviarLoteEventos/EnviarLoteEventos`, soap(WS_ENVIO, 'EnviarLoteEventos', 'loteEventos', lote(cnpj, grupo, events)), cred);
  const status = tag(body, 'status') || '';
  const cd = tag(status, 'cdResposta');
  if (cd !== '201') throw new EsocialError(`eSocial recusou o lote (${cd}): ${unesc(tag(status, 'descResposta') || '')} ${ocorrencias(body).join(' | ')}`.trim());
  return tag(body, 'protocoloEnvio');
}

/** Checks a lote: null while processing, else [{ id, ok, recibo, erros }] per event. */
export async function consultar(ambiente, cred, protocolo) {
  const body = await post(URLS[ambiente].consulta, `${WS_CONS}/ServicoConsultarLoteEventos/ConsultarLoteEventos`,
    soap(WS_CONS, 'ConsultarLoteEventos', 'consulta', `<eSocial xmlns="${NS_CONS}"><consultaLoteEventos><protocoloEnvio>${protocolo}</protocoloEnvio></consultaLoteEventos></eSocial>`), cred);
  return parseConsulta(body);
}

export function parseConsulta(body) {
  const status = tag(body, 'status') || '';
  const cd = tag(status, 'cdResposta');
  if (cd === '101') return null; // still processing
  if (cd !== '201') throw new EsocialError(`Lote não processado (${cd}): ${unesc(tag(status, 'descResposta') || '')} ${ocorrencias(body).join(' | ')}`.trim());
  return [...body.matchAll(/<(?:\w+:)?evento\b[^>]*Id="([^"]+)"[^>]*>([\s\S]*?)<\/(?:\w+:)?evento>/g)].map(([, id, x]) => {
    const proc = tag(x, 'processamento') || '';
    const c = tag(proc, 'cdResposta');
    return { id, ok: c === '201' || c === '202', recibo: tag(x, 'nrRecibo'), codigo: c, erros: [unesc(tag(proc, 'descResposta') || ''), ...ocorrencias(proc)].filter(Boolean) };
  });
}
