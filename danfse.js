// DANFSe v2.0 (Documento Auxiliar da NFS-e) built locally from the authorized NFS-e XML, as a one-page A4 PDF
// that follows the layout of the official DANFSe issued by the national portal (header with the NFS-e mark,
// QR code for the public lookup, the same blocks and fields, and the receipt stub at the bottom).
// Used when the government's PDF service (ADN /danfse) is unavailable. No dependencies: a tiny PDF writer
// with the standard Helvetica fonts (WinAnsi encoding, so Portuguese accents work).
import zlib from 'node:zlib';
import { qrMatrix } from './qr.js';
import { LOGO } from './danfse-logo.js';

// ---------- XML helpers ----------
const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n)).replace(/&amp;/g, '&');
const block = (xml, name) => xml?.match(new RegExp(`<${name}[\\s>][\\s\\S]*?</${name}>`))?.[0] || '';
const tag = (xml, name) => { const m = xml?.match(new RegExp(`<${name}(?:\\s[^>]*)?>([^<]*)</${name}>`)); return m ? decode(m[1]) : ''; };

// ---------- Formatting ----------
const fmtDoc = (d) => d.length === 14 ? d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5')
  : d.length === 11 ? d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4') : d;
const fmtCep = (c) => c.length === 8 ? `${c.slice(0, 2)}.${c.slice(2, 5)}-${c.slice(5)}` : c || '-';
const fmtIbge = (c) => c.length === 7 ? `${c.slice(0, 2)}.${c.slice(2)}` : c || '-';
const fmtFone = (f) => f.length === 11 ? `(${f.slice(0, 2)}) ${f.slice(2, 7)}-${f.slice(7)}` : f.length === 10 ? `(${f.slice(0, 2)}) ${f.slice(2, 6)}-${f.slice(6)}` : f;
const fmtMoney = (v) => v === '' || v == null ? '-' : 'R$ ' + Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtDate = (d) => d ? d.slice(0, 10).split('-').reverse().join('/') : '';
const fmtDateTime = (d) => d ? `${fmtDate(d)} ${d.slice(11, 19)}` : '';
const address = (e) => [tag(e, 'xLgr'), tag(e, 'nro'), tag(e, 'xCpl'), tag(e, 'xBairro')].filter(Boolean).join(', ');

// ---------- Minimal PDF writer ----------
// Helvetica / Helvetica-Bold advance widths (1/1000 em) for ASCII 32..126, from the standard AFM files.
const W = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584];
const WB = [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584];
const WIN = { '€': 0x80, '‚': 0x82, '„': 0x84, '…': 0x85, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97 };
const toWin = (s) => [...s].map((ch) => { const c = ch.charCodeAt(0); return WIN[ch] ?? (c < 256 ? c : 63); });
function textWidth(s, size, bold) {
  const t = bold ? WB : W;
  let w = 0;
  for (const ch of s) { const base = ch.normalize('NFD').charCodeAt(0); w += t[base - 32] ?? 556; }
  return (w * size) / 1000;
}
function wrap(s, size, bold, maxW) {
  const lines = [];
  for (const para of String(s).split(/\r?\n/)) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (textWidth(next, size, bold) <= maxW || !line) line = next;
      else { lines.push(line); line = word; }
    }
    lines.push(line);
  }
  return lines;
}

// Cuts a text to fit a width, ending with "..." like the official layout.
function fit(s, size, bold, maxW) {
  s = String(s ?? '');
  if (textWidth(s, size, bold) <= maxW) return s;
  while (s && textWidth(s + '...', size, bold) > maxW) s = s.slice(0, -1);
  return s.trimEnd() + '...';
}

const PAGE_W = 595.28, PAGE_H = 841.89;
const hexWin = (s) => toWin(s).map((c) => c.toString(16).padStart(2, '0')).join('');
class Page {
  ops = [];
  // y is measured from the top of the page (easier for a form layout); text y is the baseline.
  text(x, y, s, { size = 7.5, bold = false, color = '0 0 0', align = 'left' } = {}) {
    s = String(s ?? '');
    if (align === 'right') x -= textWidth(s, size, bold);
    if (align === 'center') x -= textWidth(s, size, bold) / 2;
    this.ops.push(`BT ${color} rg /${bold ? 'F2' : 'F1'} ${size} Tf ${x.toFixed(2)} ${(PAGE_H - y).toFixed(2)} Td <${hexWin(s)}> Tj ET`);
  }
  fill(x, y, w, h, color) { this.ops.push(`${color} rg ${x.toFixed(2)} ${(PAGE_H - y - h).toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f`); }
  box(x, y, w, h, width = 0.8) { this.ops.push(`${width} w 0 0 0 RG ${x.toFixed(2)} ${(PAGE_H - y - h).toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re S`); }
  line(x1, y1, x2, y2, width = 0.6) { this.ops.push(`${width} w 0 0 0 RG ${x1.toFixed(2)} ${(PAGE_H - y1).toFixed(2)} m ${x2.toFixed(2)} ${(PAGE_H - y2).toFixed(2)} l S`); }
  image(x, y, w, h) { this.ops.push(`q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${x.toFixed(2)} ${(PAGE_H - y - h).toFixed(2)} cm /Im1 Do Q`); }
  qr(x, y, side, text) {
    const m = qrMatrix(text), cell = side / m.length;
    const r = [];
    m.forEach((row, j) => row.forEach((dark, i) => { if (dark) r.push(`${(x + i * cell).toFixed(3)} ${(PAGE_H - y - (j + 1) * cell).toFixed(3)} ${cell.toFixed(3)} ${cell.toFixed(3)} re`); }));
    this.ops.push(`0 0 0 rg ${r.join(' ')} f`);
  }
  // Rotated, large text for the test / cancelled watermark (drawn first, behind the form).
  stamp(s, color) {
    const size = 46, w = textWidth(s, size, true), a = Math.PI / 5, c = Math.cos(a), sn = Math.sin(a);
    const x = PAGE_W / 2 - (w / 2) * c, y = PAGE_H / 2 - (w / 2) * sn;
    this.ops.push(`q BT ${color} rg /F2 ${size} Tf ${c.toFixed(4)} ${sn.toFixed(4)} ${(-sn).toFixed(4)} ${c.toFixed(4)} ${x.toFixed(2)} ${y.toFixed(2)} Tm <${hexWin(s)}> Tj ET Q`);
  }
}
const LOGO_BYTES = Buffer.from(LOGO.data, 'base64');
function pdfBytes(page, title) {
  const content = zlib.deflateSync(Buffer.from(page.ops.join('\n'), 'latin1'));
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 5 0 R /F2 6 0 R >> /XObject << /Im1 8 0 R >> >> /Contents 4 0 R >>`,
    [`<< /Length ${content.length} /Filter /FlateDecode >>\nstream\n`, content, '\nendstream'],
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
    `<< /Title <${Buffer.from('﻿' + title, 'utf16le').swap16().toString('hex')}> /Producer (Contas e Recebimentos) >>`,
    [`<< /Type /XObject /Subtype /Image /Width ${LOGO.w} /Height ${LOGO.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${LOGO_BYTES.length} >>\nstream\n`, LOGO_BYTES, '\nendstream'],
  ];
  const parts = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let size = parts[0].length;
  const push = (b) => { b = typeof b === 'string' ? Buffer.from(b, 'latin1') : b; parts.push(b); size += b.length; };
  const offsets = [];
  objs.forEach((o, i) => { offsets.push(size); push(`${i + 1} 0 obj\n`); [].concat(o).forEach(push); push('\nendobj\n'); });
  const xref = size;
  push(`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => String(o).padStart(10, '0') + ' 00000 n \n').join('')}`);
  push(`trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info 7 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.concat(parts);
}

// ---------- DANFSe layout (positions measured on the official DANFSe v2.0) ----------
const UF = { 11: 'RO', 12: 'AC', 13: 'AM', 14: 'RR', 15: 'PA', 16: 'AP', 17: 'TO', 21: 'MA', 22: 'PI', 23: 'CE', 24: 'RN', 25: 'PB', 26: 'PE', 27: 'AL', 28: 'SE', 29: 'BA',
  31: 'MG', 32: 'ES', 33: 'RJ', 35: 'SP', 41: 'PR', 42: 'SC', 43: 'RS', 50: 'MS', 51: 'MT', 52: 'GO', 53: 'DF' };
const ufOf = (cMun) => UF[String(cMun).slice(0, 2)] || '';
const TRIB_ISSQN = { 1: 'Operação Tributável', 2: 'Imunidade', 3: 'Exportação de Serviço', 4: 'Não Incidência' };
const RET_ISSQN = { 1: 'Não Retido', 2: 'Retido pelo Tomador', 3: 'Retido pelo Intermediário' };
const SIMPLES = { 1: 'Não Optante', 2: 'Optante - Microempreendedor Individual (MEI)', 3: 'Optante - Microempresa ou Empresa de Pequeno Porte (ME/EPP)' };
const AP_SN = { 1: 'Regime de apuração dos tributos federais e municipal pelo Simples Nacional',
  2: 'Regime de apuração dos tributos federais pelo SN e o ISSQN pela NFS-e conforme legislação municipal',
  3: 'Regime de apuração dos tributos federais e municipal pela NFS-e conforme legislação' };
const RET_PISCOFINS = { 0: '0 - PIS/COFINS/CSLL Não Retidos', 1: '1 - PIS/COFINS/CSLL Retidos', 2: '2 - PIS/COFINS Retidos, CSLL Não Retido' };
const EMITENTE = { 1: 'Prestador', 2: 'Tomador', 3: 'Intermediário' };
// "CURITIBA/PR" (customer registry) -> "Curitiba / PR"
const cityUf = (s) => {
  const [c, uf] = String(s || '').split('/');
  return c ? `${c.toLowerCase().replace(/(^|\s)\S/g, (l) => l.toUpperCase()).replace(/\s(De|Da|Do|Das|Dos)\s/g, (w) => w.toLowerCase())}${uf ? ' / ' + uf.trim() : ''}` : '-';
};

/**
 * @param {string} xml   authorized NFS-e XML (<NFSe>…)
 * @param {object} extra { tomaCity: "CURITIBA/PR", cancelled: { at, reason } }
 */
export function buildDanfse(xml, extra = {}) {
  const inf = block(xml, 'infNFSe');
  if (!inf) throw new Error('XML da NFS-e inválido');
  const chave = inf.match(/Id="NFS(\d{50})"/)?.[1] || '';
  const emit = block(inf, 'emit'), dps = block(inf, 'infDPS'), prest = block(dps, 'prest'), toma = block(dps, 'toma');
  const serv = block(dps, 'serv'), trib = block(dps, 'trib'), valNfse = block(inf.replace(block(inf, 'DPS'), ''), 'valores');
  const tm = block(trib, 'tribMun'), pc = block(trib, 'piscofins'), vDps = block(dps, 'valores');
  // tpAmb 2 = produção restrita. (ambGer is who generated the note: 2 = Sefin Nacional, also in production.)
  const test = tag(dps, 'tpAmb') === '2';
  const numero = tag(inf, 'nNFSe');
  const ee = block(emit, 'enderNac'), te = block(toma, 'end');
  const emitUf = tag(ee, 'UF') || ufOf(tag(ee, 'cMun'));

  const p = new Page();
  if (extra.cancelled) p.stamp('CANCELADA', '1 0.86 0.86');
  else if (test) p.stamp('SEM VALIDADE JURÍDICA', '1 0.91 0.83');

  // Columns and helpers.
  const L = 5, R = 590, C = [12, 157, 301, 446], CW = 140;
  const LBL = 6.2, VAL = 7.2;
  const label = (col, y, s) => p.text(C[col], y + 5.5, s, { size: LBL, bold: true });
  const val = (col, y, s, span = 1) => p.text(C[col], y + 13, fit(s || '-', VAL, false, CW * span + (span - 1) * 5), { size: VAL });
  const field = (col, y, l, v, span) => { label(col, y, l); val(col, y, v, span); };
  const title = (y, s, h = 20) => { p.fill(8, y, 145, h, '0.945 0.945 0.945'); p.text(C[0], y + 6.5, s, { size: 7.4, bold: true }); };
  const rule = (y) => p.line(8, y, 587, y);

  // Frame and header.
  p.box(L, 5, R - L, 831, 0.9);
  p.fill(L + 0.5, 5.5, R - L - 1, 34.5, '0.945 0.945 0.945');
  p.image(11.9, 10.3, 115.65, 22.92);
  p.text(298, 20, 'DANFSe v2.0', { size: 8.6, bold: true, align: 'center' });
  p.text(298, 30, 'Documento Auxiliar da NFS-e', { size: 8.6, bold: true, align: 'center' });
  p.text(446, 18, `Município: ${tag(inf, 'xLocEmi')}${emitUf ? ' - ' + emitUf : ''}`, { size: 7.8 });
  p.text(446, 26, `Ambiente Gerador: ${tag(inf, 'ambGer')}`, { size: 5.8 });
  p.text(446, 33, `Tipo de Ambiente: ${tag(dps, 'tpAmb')}`, { size: 5.8 });
  p.line(L, 40, R, 40, 0.8);

  // Identification.
  field(0, 43, 'CHAVE DE ACESSO DA NFS-e', chave, 3);
  field(0, 64, 'NÚMERO DA NFS-e', numero);
  field(1, 64, 'COMPETÊNCIA DA NFS-e', fmtDate(tag(dps, 'dCompet')));
  field(2, 64, 'DATA E HORA DA EMISSÃO DA NFS-e', fmtDateTime(tag(inf, 'dhProc')));
  field(0, 84, 'NÚMERO DA DPS', tag(dps, 'nDPS'));
  field(1, 84, 'SÉRIE DA DPS', tag(dps, 'serie'));
  field(2, 84, 'DATA E HORA DA EMISSÃO DA DPS', fmtDateTime(tag(dps, 'dhEmi')));
  p.fill(8, 104, 145, 21, '0.945 0.945 0.945');
  field(0, 104, 'EMITENTE DA NFS-e', EMITENTE[tag(dps, 'tpEmit')] || '-');
  field(1, 104, 'SITUAÇÃO DA NFS-e', extra.cancelled ? 'NFS-e Cancelada' : 'NFS-e Gerada');
  field(2, 104, 'FINALIDADE', tag(dps, 'finNFSe') === '0' ? 'NFS-e regular' : '-');
  p.qr(492, 44.8, 45, `https://www.nfse.gov.br/ConsultaPublica?tpc=1&chave=${chave}`);
  ['A autenticidade desta NFS-e pode ser verificada', 'pela leitura deste código QR ou pela consulta da', 'chave de acesso no portal nacional da NFS-e']
    .forEach((s, i) => p.text(446, 98 + i * 6.6, s, { size: 5.6 }));

  // Prestador.
  rule(125.5);
  title(125.5, 'PRESTADOR / FORNECEDOR');
  field(1, 126, 'CNPJ / CPF / NIF', fmtDoc(tag(emit, 'CNPJ') || tag(emit, 'CPF')));
  field(2, 126, 'Indicador Municipal (Inscrição)', tag(prest, 'IM') || tag(emit, 'IM') || '-');
  field(3, 126, 'Telefone', fmtFone(tag(prest, 'fone') || tag(emit, 'fone')) || '-');
  field(0, 145, 'Nome / Nome Empresarial', tag(emit, 'xNome'), 2);
  field(2, 145, 'Município / Sigla UF', `${tag(inf, 'xLocEmi')}${emitUf ? ' / ' + emitUf : ''}`);
  field(3, 145, 'Código IBGE / CEP', `${fmtIbge(tag(ee, 'cMun'))} / ${fmtCep(tag(ee, 'CEP'))}`);
  field(0, 164, 'Endereço', address(ee), 2);
  field(2, 164, 'E-mail', (tag(prest, 'email') || tag(emit, 'email')).toLowerCase(), 2);
  field(0, 183, 'Simples Nacional na Data de Competência', SIMPLES[tag(prest, 'opSimpNac')]);
  field(1, 183, 'Regime de Apuração Tributária pelo SN', AP_SN[tag(prest, 'regApTribSN')], 3);

  // Tomador.
  rule(202.5);
  title(202.5, 'TOMADOR / ADQUIRENTE');
  field(1, 203, 'CNPJ / CPF / NIF', fmtDoc(tag(toma, 'CNPJ') || tag(toma, 'CPF') || tag(toma, 'NIF')));
  field(2, 203, 'Indicador Municipal (Inscrição)', tag(toma, 'IM') || '-');
  field(3, 203, 'Telefone', fmtFone(tag(toma, 'fone')) || '-');
  field(0, 222, 'Nome / Nome Empresarial', tag(toma, 'xNome'), 2);
  field(2, 222, 'Município / Sigla UF', extra.tomaCity ? cityUf(extra.tomaCity) : ufOf(tag(te, 'cMun')) || '-');
  field(3, 222, 'Código IBGE / CEP', `${fmtIbge(tag(te, 'cMun'))} / ${fmtCep(tag(te, 'CEP'))}`);
  label(0, 241, 'Endereço');
  wrap(address(te) || '-', VAL, false, 285).slice(0, 2).forEach((ln, i, a) =>
    p.text(C[0], 254 + i * 7.8, i === 1 && wrap(address(te), VAL, false, 285).length > 2 ? fit(ln + ' ...', VAL, false, 285) : ln, { size: VAL }));
  field(2, 241, 'E-mail', tag(toma, 'email').toLowerCase() || '-', 2);

  // Destinatário / intermediário (not used by this app).
  rule(267.5);
  p.text(298, 274, 'DESTINATÁRIO DA OPERAÇÃO NÃO IDENTIFICADO NA NFS-e', { size: 7, align: 'center' });
  rule(276);
  p.text(298, 282.5, 'INTERMEDIÁRIO DA OPERAÇÃO NÃO IDENTIFICADO NA NFS-e', { size: 7, align: 'center' });
  rule(284.5);

  // Serviço.
  const cTribNac = tag(serv, 'cTribNac').replace(/^(\d{2})(\d{2})(\d{2})$/, '$1.$2.$3');
  const cLocPrest = tag(serv, 'cLocPrestacao');
  p.text(C[0], 291, 'SERVIÇO PRESTADO', { size: 7.4, bold: true });
  field(1, 285, 'Código de Tributação Nacional/Municipal', `${cTribNac}${tag(serv, 'cTribMun') ? ' / ' + tag(serv, 'cTribMun') : ''}`);
  field(2, 285, 'Código da NBS', tag(serv, 'cNBS').replace(/^(\d)(\d{4})(\d{2})(\d{2})$/, '$1.$2.$3.$4') || '-');
  field(3, 285, 'Local da Prestação / Sigla UF / País', `${tag(inf, 'xLocPrestacao')} / ${ufOf(cLocPrest) || '-'} / ${tag(serv, 'cPaisPrestacao') || '-'}`);
  p.text(C[0], 310, fit(tag(inf, 'xTribMun') || tag(inf, 'xTribNac'), VAL, false, 570), { size: VAL });
  label(0, 316, 'Descrição do Serviço');
  const desc = wrap(tag(serv, 'xDescServ') || '-', VAL, false, 570);
  desc.slice(0, 4).forEach((ln, i) => p.text(C[0], 329 + i * 8, ln, { size: VAL }));
  let y = 334.5 + Math.max(0, Math.min(desc.length, 4) - 1) * 8;

  // Tributação municipal.
  rule(y);
  p.text(C[0], y + 6.5, 'TRIBUTAÇÃO MUNICIPAL (ISSQN)', { size: 7.4, bold: true });
  field(1, y, 'Tipo de Tributação do ISSQN', TRIB_ISSQN[tag(tm, 'tribISSQN')]);
  field(2, y, 'Município / Sigla UF / País de Incidência do ISSQN', `${tag(inf, 'xLocIncid') || '-'} / ${ufOf(tag(inf, 'cLocIncid')) || '-'} / -`, 2);
  y += 19;
  field(0, y, 'BC ISSQN', fmtMoney(tag(valNfse, 'vBC')));
  field(1, y, 'Alíquota Aplicada', tag(valNfse, 'pAliqAplic') ? tag(valNfse, 'pAliqAplic').replace('.', ',') + '%' : '-');
  field(2, y, 'Retenção do ISSQN', RET_ISSQN[tag(tm, 'tpRetISSQN')]);
  field(3, y, 'ISSQN Apurado', fmtMoney(tag(valNfse, 'vISSQN')));
  y += 20;

  // Tributação federal.
  rule(y);
  p.text(C[0], y + 6.5, 'TRIBUTAÇÃO FEDERAL (EXCETO CBS)', { size: 7.4, bold: true });
  field(1, y, 'IRRF', fmtMoney(tag(trib, 'vRetIRRF')));
  field(2, y, 'Contribuição Previdenciária - Retida', fmtMoney(tag(trib, 'vRetCP')));
  field(3, y, 'Contribuições Sociais - Retidas', fmtMoney(tag(trib, 'vRetCSLL')));
  y += 19;
  field(0, y, 'PIS - Débito Apuração Própria', fmtMoney(tag(pc, 'vPis')));
  field(1, y, 'COFINS - Débito Apuração Própria', fmtMoney(tag(pc, 'vCofins')));
  field(2, y, 'Descrição Contrib. Sociais - Retidas', RET_PISCOFINS[tag(pc, 'tpRetPisCofins')] || '-', 2);
  y += 20;

  // IBS/CBS (reforma tributária): this app does not send the group yet, so the fields stay empty as in the official.
  rule(y);
  p.text(C[0], y + 6.5, 'TRIBUTAÇÃO IBS/CBS', { size: 7.4, bold: true });
  field(1, y, 'CST / cClassTrib', '- / -');
  field(2, y, 'Indicador de Operação / Código IBGE Incidência / Município Incidência / Sigla UF', '- / - / - / -', 2);
  y += 19;
  field(0, y, 'Exclusões e Reduções da Base de Cálculo', 'R$ 0,00');
  field(1, y, 'Base de Cálculo Após Exclusões e Reduções', '-');
  field(2, y, 'Red. Alíquota IBS / Red. Alíquota CBS', '- / - / -');
  field(3, y, 'Alíquota - IBS UF / IBS Mun', '- / -');
  y += 19;
  field(0, y, 'Alíq. Efetiva Municipal - IBS', '-');
  field(1, y, 'Valor Apurado Municipal - IBS', '-');
  field(2, y, 'Alíq. Efetiva Estadual - IBS', '-');
  field(3, y, 'Valor Apurado Estadual - IBS', '-');
  y += 19;
  field(0, y, 'Valor Total Apurado - IBS', '-');
  field(1, y, 'Alíquota - CBS', '-');
  field(2, y, 'Alíquota Efetiva - CBS', '-');
  field(3, y, 'Valor Total Apurado - CBS', '-');
  y += 20;

  // Valores.
  const vServ = tag(vDps, 'vServ'), vLiq = tag(valNfse, 'vLiq') || vServ;
  rule(y);
  p.text(C[0], y + 6.5, 'VALOR TOTAL DA NFS-e', { size: 7.4, bold: true });
  field(1, y, 'VALOR DA OPERAÇÃO / SERVIÇO', fmtMoney(vServ));
  field(2, y, 'Desconto Incondicionado', fmtMoney(tag(vDps, 'vDescIncond')));
  field(3, y, 'Desconto Condicionado', fmtMoney(tag(vDps, 'vDescCond')));
  y += 19;
  p.fill(443, y, 144, 19, '0.945 0.945 0.945');
  field(0, y, 'Total das Retenções (ISSQN / Federais)', fmtMoney(tag(valNfse, 'vTotalRet')));
  field(1, y, 'VALOR LÍQUIDO DA NFS-e', fmtMoney(vLiq));
  field(2, y, 'Total do IBS/CBS', 'R$ 0,00');
  field(3, y, 'VALOR LÍQUIDO DA NFS-e + IBS/CBS', 'R$ 0,00');
  y += 20;

  // Informações complementares.
  rule(y);
  p.text(C[0], y + 6.5, 'INFORMAÇÕES COMPLEMENTARES', { size: 7.4, bold: true });
  const pSN = tag(trib, 'pTotTribSN');
  const info = [
    pSN ? `Totais aproximados dos Tributos cfe. Lei n° 12.741/2012: Simples Nacional: ${pSN.replace('.', ',')}%`
      : 'Totais aproximados dos Tributos cfe. Lei n° 12.741/2012: Federais: -; Estaduais: -; Municipais: -;',
    tag(block(dps, 'infoCompl'), 'xInfComp'),
    extra.cancelled ? `NFS-e CANCELADA em ${extra.cancelled.at || ''}${extra.cancelled.reason ? '. Motivo: ' + extra.cancelled.reason : ''}` : '',
    test ? 'Emitida no ambiente de produção restrita (testes): sem validade jurídica.' : '',
  ].filter(Boolean);
  let iy = y + 25;
  for (const para of info) for (const ln of wrap(para, VAL, false, 570)) { if (iy < 785) p.text(C[0], iy, ln, { size: VAL }); iy += 9; }

  // Receipt stub.
  p.box(8, 795.5, 579, 20.5, 0.9);
  p.line(153, 795.5, 153, 816, 0.9);
  p.line(298, 795.5, 298, 816, 0.9);
  p.text(13, 802, 'DATA CIENTIFICAÇÃO:', { size: LBL, bold: true });
  p.text(157, 802, 'IDENTIFICAÇÃO E ASSINATURA', { size: LBL, bold: true });
  p.text(301, 802, 'N° NFS-e / CHAVE NFS-e', { size: LBL, bold: true });
  p.text(301, 810, `${numero} / ${chave}`, { size: VAL });

  return pdfBytes(p, `NFS-e ${numero}`);
}
