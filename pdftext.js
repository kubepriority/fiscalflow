// Minimal PDF text extraction (no dependencies) for the Receita's own reports (SITFIS):
// Flate streams, fonts with a ToUnicode CMap, Tj/TJ operators. Not a general PDF parser.
import zlib from 'node:zlib';

export function pdfText(buf) {
  const s = buf.toString('latin1');
  const objs = new Map();
  for (const m of s.matchAll(/(\d+)\s+0\s+obj\b([\s\S]*?)endobj/g)) {
    const body = m[2], k = body.indexOf('stream');
    let data = null;
    if (k >= 0) {
      const start = m.index + m[0].indexOf(body) + k + (body[k + 6] === '\r' ? 8 : 7);
      try { data = zlib.inflateSync(buf.subarray(start, s.indexOf('endstream', start))).toString('latin1'); } catch { /* not flate */ }
    }
    objs.set(m[1], { dict: k >= 0 ? body.slice(0, k) : body, data });
  }
  const deref = (x) => { const r = x?.match(/^\s*(\d+)\s+0\s+R/); return r ? objs.get(r[1])?.dict ?? '' : x ?? ''; };
  const cmaps = new Map();
  const cmapOf = (ref) => {
    if (cmaps.has(ref)) return cmaps.get(ref);
    const font = objs.get(ref)?.dict || '';
    const tu = font.match(/\/ToUnicode\s+(\d+)\s+0\s+R/);
    const map = new Map(), src = tu ? objs.get(tu[1])?.data || '' : '';
    const hex = (h) => String.fromCodePoint(...(h.match(/.{4}/g) || []).map((x) => parseInt(x, 16)));
    for (const b of src.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) for (const [, c, u] of b[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) map.set(parseInt(c, 16), hex(u));
    for (const b of src.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) for (const [, a, z, u] of b[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      for (let c = parseInt(a, 16), base = parseInt(u, 16); c <= parseInt(z, 16); c++) map.set(c, String.fromCodePoint(base + c - parseInt(a, 16)));
    }
    const wide = /<[0-9A-Fa-f]{4}>\s*<[0-9A-Fa-f]{4}>/.test(src.match(/begincodespacerange([\s\S]*?)endcodespacerange/)?.[1] || '');
    const cm = { map, wide: tu ? wide : false, has: !!tu };
    cmaps.set(ref, cm);
    return cm;
  };
  const decode = (str, cm) => {
    let bytes;
    if (str[0] === '<') bytes = Buffer.from(str.slice(1, -1).replace(/\s/g, ''), 'hex');
    else bytes = Buffer.from(str.slice(1, -1).replace(/\\([nrtbf()\\]|\d{1,3})/g, (_, e) => /\d/.test(e) ? String.fromCharCode(parseInt(e, 8)) : { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[e] ?? e), 'latin1');
    if (!cm?.has) return bytes.toString('latin1');
    let out = '';
    for (let i = 0; i < bytes.length; i += cm.wide ? 2 : 1) {
      const c = cm.wide ? bytes.readUInt16BE(i) : bytes[i];
      out += cm.map.get(c) ?? '';
    }
    return out;
  };
  const lines = [];
  for (const [, page] of objs) {
    if (!/\/Type\s*\/Page\b(?!s)/.test(page.dict)) continue;
    const res = deref(page.dict.match(/\/Resources\s*(\d+\s+0\s+R|<<[\s\S]*?>>\s*>>)/)?.[1]);
    const fonts = Object.fromEntries([...(deref(res.match(/\/Font\s*(\d+\s+0\s+R|<<[\s\S]*?>>)/)?.[1]) || '').matchAll(/\/(\w+)\s+(\d+)\s+0\s+R/g)].map((m) => [m[1], m[2]]));
    const cont = page.dict.match(/\/Contents\s*(\[[^\]]*\]|\d+\s+0\s+R)/)?.[1] || '';
    for (const [, ref] of cont.matchAll(/(\d+)\s+0\s+R/g)) {
      const data = objs.get(ref)?.data || '';
      let cm = null, line = '';
      for (const t of data.matchAll(/\/(\w+)\s+[\d.]+\s+Tf|(<[0-9A-Fa-f\s]*>|\((?:\\.|[^\\)])*\))\s*Tj|\[((?:<[0-9A-Fa-f\s]*>|\((?:\\.|[^\\)])*\)|[^\]])*)\]\s*TJ|\b(ET|Td|TD|T\*)\b/g)) {
        if (t[1]) cm = fonts[t[1]] ? cmapOf(fonts[t[1]]) : null;
        else if (t[2]) line += decode(t[2], cm);
        else if (t[3] != null) for (const p of t[3].matchAll(/<[0-9A-Fa-f\s]*>|\((?:\\.|[^\\)])*\)/g)) line += decode(p[0], cm);
        else if (line) { lines.push(line); line = ''; }
      }
      if (line) lines.push(line);
    }
  }
  return lines.join('\n');
}

const MESES = { JAN: '01', FEV: '02', MAR: '03', ABR: '04', MAI: '05', JUN: '06', JUL: '07', AGO: '08', SET: '09', OUT: '10', NOV: '11', DEZ: '12' };
/** Months (AAAA-MM) listed under a SITFIS section such as "Omissão de DCTFWeb" ("2024 - FEV MAR ..." lines). */
export function sitfisMonths(text, section) {
  const lines = text.split('\n');
  const i = lines.findIndex((l) => l.includes(section));
  if (i < 0) return [];
  const out = [];
  for (const l of lines.slice(i + 1)) {
    const m = l.trim().match(/^(\d{4}) - ((?:[A-Z]{3}\s*)+)$/);
    if (m) for (const mes of m[2].trim().split(/\s+/)) { if (MESES[mes]) out.push(`${m[1]}-${MESES[mes]}`); }
    else if (out.length || !l.startsWith('(')) break; // block ends at the first line that is not a year row
  }
  return out;
}
