import { redactCodeSnippet } from '../../shared/redaction.js';

const MARKDOWN_IMAGE_PATTERN = /!\[([^\]]*)\]\([^)]*\)/g;
const MARKDOWN_LINK_PATTERN = /\[([^\]]+)\]\([^)]*\)/g;
const TRIPLE_BACKTICK_PATTERN = /```/g;

function stripControlChars(input: string): string {
  let result = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code === 9 || code === 10 || (code >= 32 && code !== 127)) {
      result += input[i] ?? '';
    }
  }
  return result;
}

/**
 * Redacts secrets, strips unsafe HTML/Markdown links, neutralizes code-fence breakouts,
 * and caps length for safe GitHub Markdown prose rendering.
 */
export function sanitizeMarkdownText(input: string, maxLength?: number): string {
  const redacted = redactCodeSnippet(input);
  const cleaned = stripControlChars(redacted)
    .replace(MARKDOWN_IMAGE_PATTERN, '$1')
    .replace(MARKDOWN_LINK_PATTERN, '$1')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(TRIPLE_BACKTICK_PATTERN, '` ` `')
    .trim();

  if (maxLength !== undefined && cleaned.length > maxLength) {
    return cleaned.slice(0, maxLength).trimEnd();
  }
  return cleaned;
}

/**
 * Sanitizes a single-line finding title by neutralizing HTML/Markdown and collapsing whitespace.
 */
export function sanitizeSingleLineTitle(input: string, maxLength = 200): string {
  const collapsed = sanitizeMarkdownText(input).replace(/\s+/g, ' ').trim();
  return collapsed.length > maxLength ? collapsed.slice(0, maxLength).trimEnd() : collapsed;
}

/**
 * Sanitizes an optional code example snippet by redacting secrets and neutralizing backtick fences.
 */
export function sanitizeCodeExample(input: string | null, maxLength = 2000): string | null {
  if (input === null) {
    return null;
  }

  const redacted = redactCodeSnippet(input);
  const cleaned = stripControlChars(redacted).replace(TRIPLE_BACKTICK_PATTERN, '` ` `').trim();

  if (cleaned.length === 0) {
    return null;
  }

  return cleaned.length > maxLength ? cleaned.slice(0, maxLength).trimEnd() : cleaned;
}
