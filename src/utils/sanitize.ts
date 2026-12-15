const CONTROL_CHAR_REGEX = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const SCRIPT_BLOCK_REGEX = /<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi;
const STYLE_BLOCK_REGEX = /<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi;
const HTML_TAG_REGEX = /<\/?[^>]+(>|$)/g;
const JAVASCRIPT_PROTOCOL_REGEX = /javascript\s*:/gi;

/**
 * Strips HTML tags, script/style blocks, javascript: URIs, and control characters
 * from user-provided plain-text fields (e.g., companyName, user name).
 */
export function sanitizePlainText(input: string): string {
  return input
    .replace(CONTROL_CHAR_REGEX, '')
    .replace(SCRIPT_BLOCK_REGEX, '')
    .replace(STYLE_BLOCK_REGEX, '')
    .replace(HTML_TAG_REGEX, '')
    .replace(JAVASCRIPT_PROTOCOL_REGEX, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const HTML_ESCAPE_MAP: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
  '`': '&#96;',
};

/**
 * Escapes HTML special characters before interpolating untrusted values
 * into branded HTML outreach emails.
 */
export function escapeHtml(input: string): string {
  return input.replace(/[&<>"'`]/g, (char) => HTML_ESCAPE_MAP[char] ?? char);
}

/**
 * Prevents SMTP/email header injection by rejecting CR/LF sequences.
 */
export function sanitizeHeaderValue(input: string): string {
  return input.replace(/[\r\n]+/g, ' ').replace(CONTROL_CHAR_REGEX, '').trim();
}

