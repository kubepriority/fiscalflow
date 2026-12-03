import test from 'node:test';
import assert from 'node:assert/strict';
import { sitfisMonths } from './pdftext.js';

const text = `Omissão de PGDAS-D ____
(Período de Apuração)
2026 - JUN JUL
Pendência - Omissão de DCTFWeb* ____
(Período de Apuração)
2024 - NOV DEZ
2025 - JAN
*Ausência de entrega de DCTFWeb original`;

test('SITFIS omission months per section', () => {
  assert.deepEqual(sitfisMonths(text, 'Omissão de DCTFWeb'), ['2024-11', '2024-12', '2025-01']);
  assert.deepEqual(sitfisMonths(text, 'Omissão de PGDAS-D'), ['2026-06', '2026-07']);
  assert.deepEqual(sitfisMonths(text, 'Omissão de DEFIS'), []);
});
