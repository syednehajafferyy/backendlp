import { describe, expect, it } from 'vitest';
import {
  escapeHtml,
  sanitizeHeaderValue,
  sanitizePlainText,
} from '../../src/utils/sanitize';

describe('Input sanitization helpers', () => {
  it('strips script blocks, HTML tags, javascript: URIs, and control chars', () => {
    expect(sanitizePlainText('<script>alert("xss")</script>Acme <b>School</b>')).toBe(
      'Acme School',
    );
    expect(sanitizePlainText('javascript:alert(1)   Corp\u0000Name')).toBe(
      'alert(1) CorpName',
    );
  });

  it('escapes HTML special characters safely for email templates', () => {
    expect(escapeHtml('<img src="x" onerror=\'alert(1)\'> & `test`')).toBe(
      '&lt;img src=&quot;x&quot; onerror=&#39;alert(1)&#39;&gt; &amp; &#96;test&#96;',
    );
  });

  it('neutralizes CRLF injection in email header values', () => {
    expect(sanitizeHeaderValue("Audit Report\r\nBcc: attacker@evil.com")).toBe(
      'Audit Report Bcc: attacker@evil.com',
    );
  });
});

