import assert from 'node:assert/strict';
import { test } from 'node:test';
import { plainSummaryText } from '../../src/lib/ticket-types';

test('AI summary text drops Markdown bold, headings and star bullets', () => {
  assert.equal(
    plainSummaryText('**Contexto**\n## Testes\n* item um\n- item dois\nTexto com 2 * 3 = 6'),
    'Contexto\nTestes\n- item um\n- item dois\nTexto com 2 * 3 = 6',
  );
});
