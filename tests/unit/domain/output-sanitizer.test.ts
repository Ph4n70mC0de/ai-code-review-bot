import { describe, expect, it } from 'vitest';
import {
  sanitizeCodeExample,
  sanitizeMarkdownText,
  sanitizeSingleLineTitle,
} from '../../../src/domain/finding/output-sanitizer.js';

describe('finding output sanitizer', () => {
  it('escapes raw HTML tags, neutralizes Markdown links/images, redacts secrets, and neutralizes fence breakouts', () => {
    const raw =
      'Use validation <script>alert(1)</script> ![tracker](https://evil.example/px.png) [Click me](javascript:alert(1)) token ghp_1234567890abcdef123456 ```ts\nbad()\n```';

    const sanitized = sanitizeMarkdownText(raw, 1000);

    expect(sanitized).not.toContain('<script>');
    expect(sanitized).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(sanitized).not.toContain('https://evil.example');
    expect(sanitized).not.toContain('javascript:alert(1)');
    expect(sanitized).toContain('tracker');
    expect(sanitized).toContain('Click me');
    expect(sanitized).not.toContain('ghp_1234567890abcdef123456');
    expect(sanitized).not.toContain('```');
  });

  it('normalizes single-line titles by collapsing newlines and HTML/Markdown', () => {
    const raw = 'XSS <img src=x onerror=alert(1)>\n[phish](https://evil.example)';
    const title = sanitizeSingleLineTitle(raw, 200);

    expect(title).not.toContain('\n');
    expect(title).not.toContain('<img');
    expect(title).not.toContain('https://evil.example');
    expect(title).toContain('&lt;img');
  });

  it('sanitizes code examples by redacting secrets and neutralizing backtick fences without HTML-escaping code syntax', () => {
    expect(sanitizeCodeExample(null)).toBeNull();
    expect(sanitizeCodeExample('   ')).toBeNull();

    const code = 'const ok = a < b && key !== "AKIAIOSFODNN7EXAMPLE"; ```break';
    const sanitized = sanitizeCodeExample(code);
    expect(sanitized).toContain('a < b');
    expect(sanitized).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(sanitized).not.toContain('```');
  });

  it('blocks escaped brackets, deep nesting, entity-encoded schemes, protocol-relative URLs, mailto, and SVG data URLs', () => {
    const samples = [
      '[click \\]here](https&#58;//evil.com/phish)',
      '![pixel \\]](//evil.com/track.png)',
      '[[[nested]]](https&#58;//evil.com)',
      '[click \\]here](mailto:phish@evil.com)',
      '[click \\]here](data:image/svg+xml;base64,PHN2Zz4=)',
      '[x \\]]: //evil.com/phish\n[x \\]]',
    ];
    for (const sample of samples) {
      const sanitized = sanitizeMarkdownText(sample, 500);
      expect(sanitized).not.toContain('evil.com');
      expect(sanitized).not.toContain('mailto:');
      expect(sanitized).not.toContain('image/svg+xml');
    }
  });
});
