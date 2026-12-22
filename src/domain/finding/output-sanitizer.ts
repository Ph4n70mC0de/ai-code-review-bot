import { redactCodeSnippet } from '../../shared/redaction.js';

const MARKDOWN_REF_DEF_PATTERN = /^\s*\[(?:\\.|[^\]])+\]:\s*\S+.*$/gm;
const BARE_URL_PATTERN =
  /(?<![A-Za-z0-9])(?:(?:https?(?::|&#x?0*(?:58|3a);?)\/\/)|www\.)[^\s<>)\]]+/gi;
const PROTOCOL_RELATIVE_URL_PATTERN =
  /(?<![A-Za-z0-9:/])\/\/[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+[^\s<>)\]]*/gi;
const UNSAFE_SCHEME_PATTERN =
  /\b(?:javascript|vbscript|mailto)(?::|&#x?0*(?:58|3a);?)|\bdata(?::|&#x?0*(?:58|3a);?)(?:text\/html|image\/svg\+xml|application\/xhtml\+xml)/gi;
const TRIPLE_BACKTICK_PATTERN = /```/g;
const TRIPLE_TILDE_PATTERN = /~~~/g;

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

function findMatchingBracket(input: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '[') {
      depth += 1;
    } else if (ch === ']') {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function findMatchingParen(input: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function stripBalancedMarkdownLinks(input: string): string {
  let result = '';
  let i = 0;
  while (i < input.length) {
    const isImage = input[i] === '!' && input[i + 1] === '[';
    const openBracket = isImage ? i + 1 : input[i] === '[' ? i : -1;
    if (openBracket !== -1) {
      const closeBracket = findMatchingBracket(input, openBracket);
      if (closeBracket !== -1) {
        const inner = input.slice(openBracket + 1, closeBracket);
        // Inline link/image: [text](url) or ![alt](url)
        if (input[closeBracket + 1] === '(') {
          const closeParen = findMatchingParen(input, closeBracket + 1);
          if (closeParen !== -1) {
            result += stripBalancedMarkdownLinks(inner);
            i = closeParen + 1;
            continue;
          }
        }
        // Reference link/image: [text][ref] or [text] [ref]
        let refStart = closeBracket + 1;
        while (refStart < input.length && (input[refStart] === ' ' || input[refStart] === '\t')) {
          refStart += 1;
        }
        if (input[refStart] === '[') {
          const closeRef = findMatchingBracket(input, refStart);
          if (closeRef !== -1) {
            result += stripBalancedMarkdownLinks(inner);
            i = closeRef + 1;
            continue;
          }
        }
      }
    }
    result += input[i] ?? '';
    i += 1;
  }
  return result;
}

function stripMarkdownLinksAndUrls(input: string): string {
  let current = input;
  // Strip reference definitions first so shortcut links cannot resolve to them.
  current = current.replace(MARKDOWN_REF_DEF_PATTERN, '');
  // Iteratively peel nested image/link wrappers such as [![](https://...)](https://...).
  for (let i = 0; i < 6; i += 1) {
    const next = stripBalancedMarkdownLinks(current);
    if (next === current) {
      break;
    }
    current = next;
  }

  return current
    .replace(BARE_URL_PATTERN, '[external-url-removed]')
    .replace(PROTOCOL_RELATIVE_URL_PATTERN, '[external-url-removed]')
    .replace(UNSAFE_SCHEME_PATTERN, '[unsafe-scheme-removed]');
}

/**
 * Redacts secrets, strips unsafe HTML/Markdown links and bare URLs, neutralizes code-fence
 * breakouts, and caps length for safe GitHub Markdown prose rendering.
 */
export function sanitizeMarkdownText(input: string, maxLength?: number): string {
  const redacted = redactCodeSnippet(input);
  const cleaned = stripMarkdownLinksAndUrls(stripControlChars(redacted))
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(TRIPLE_BACKTICK_PATTERN, '` ` `')
    .replace(TRIPLE_TILDE_PATTERN, '~ ~ ~')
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
  const cleaned = stripControlChars(redacted)
    .replace(TRIPLE_BACKTICK_PATTERN, '` ` `')
    .replace(TRIPLE_TILDE_PATTERN, '~ ~ ~')
    .trim();

  if (cleaned.length === 0) {
    return null;
  }

  return cleaned.length > maxLength ? cleaned.slice(0, maxLength).trimEnd() : cleaned;
}
