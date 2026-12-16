import type { FindingCategory, FindingSeverity } from '../../domain/finding/types.js';
import type { SupportedLanguage } from '../../shared/config.js';
import { redactSensitiveData } from '../../shared/logger.js';

export const BUILTIN_RULES_VERSION = '1.0.0';

export interface BuiltInRule {
  readonly id: string;
  readonly languages: readonly SupportedLanguage[];
  readonly category: FindingCategory;
  readonly severity: FindingSeverity;
  readonly confidence: number;
  readonly title: string;
  readonly problem: string;
  readonly impact: string;
  readonly recommendation: string;
  readonly cweId: string;
  readonly owaspReference: string | null;
  readonly resourceIds: readonly string[];
  readonly pattern: RegExp;
  readonly falsePositiveGuard?: ((line: string) => boolean) | undefined;
  readonly redactEvidenceLine?: boolean | undefined;
}

const AWS_ACCESS_KEY_REGEX = /\bAKIA[0-9A-Z]{16}\b/g;
const PEM_HEADER_REGEX = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;

/**
 * Redacts common secret literals (tokens, AWS keys, PEM headers) from code evidence snippets.
 */
export function redactCodeSnippet(snippet: string): string {
  const baseRedacted = String(redactSensitiveData(snippet));
  return baseRedacted
    .replace(AWS_ACCESS_KEY_REGEX, '[REDACTED]')
    .replace(PEM_HEADER_REGEX, '[REDACTED]');
}

/**
 * Checks whether a single added source line is purely a comment line in TS/JS or Python.
 */
export function isCommentOnlyLine(line: string, language: SupportedLanguage): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return true;
  }
  if (language === 'python') {
    return trimmed.startsWith('#');
  }
  return trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*');
}

export const BUILTIN_RULES: readonly BuiltInRule[] = [
  {
    id: 'builtin.ts.dynamic-code-eval',
    languages: ['typescript', 'javascript'],
    category: 'security',
    severity: 'high',
    confidence: 0.92,
    title: 'Avoid dynamic code evaluation via eval() or new Function()',
    problem: 'Dynamic code evaluation executes arbitrary strings as JavaScript code.',
    impact:
      'If any part of the input is attacker-controlled, this enables arbitrary code execution.',
    recommendation:
      'Replace eval() / new Function() with static logic or safe JSON/expression parsing.',
    cweId: 'CWE-95',
    owaspReference: 'A03:2021',
    resourceIds: ['code-injection-prevention'],
    pattern: /\b(?:eval\s*\(|new\s+Function\s*\()/,
  },
  {
    id: 'builtin.ts.unsafe-child-process',
    languages: ['typescript', 'javascript'],
    category: 'security',
    severity: 'high',
    confidence: 0.9,
    title: 'Avoid shell-backed child_process execution',
    problem: 'Executing child processes via a shell or exec() interprets shell metacharacters.',
    impact: 'Untrusted arguments can lead to OS command injection.',
    recommendation: 'Use execFile() or spawn() with an argument array and shell: false.',
    cweId: 'CWE-78',
    owaspReference: 'A03:2021',
    resourceIds: ['os-command-injection-defense'],
    pattern: /(?:\b(?:exec|execSync)\s*\(|\bshell\s*:\s*true\b)/,
  },
  {
    id: 'builtin.ts.dom-xss-sink',
    languages: ['typescript', 'javascript'],
    category: 'security',
    severity: 'high',
    confidence: 0.88,
    title: 'Potential DOM XSS sink via raw HTML assignment',
    problem:
      'Assigning raw HTML directly into innerHTML, outerHTML, dangerouslySetInnerHTML, or document.write() bypasses text escaping.',
    impact: 'Untrusted content can execute arbitrary scripts in the user browser.',
    recommendation: 'Use textContent/innerText or sanitize untrusted HTML with a vetted sanitizer.',
    cweId: 'CWE-79',
    owaspReference: 'A03:2021',
    resourceIds: ['xss-prevention'],
    pattern:
      /(?:\bdangerouslySetInnerHTML\b|\.innerHTML\s*(?:=|\+=)|\.outerHTML\s*(?:=|\+=)|\bdocument\.write\s*\()/,
  },
  {
    id: 'builtin.ts.sql-interpolation',
    languages: ['typescript', 'javascript'],
    category: 'security',
    severity: 'high',
    confidence: 0.9,
    title: 'Potential SQL injection via string interpolation or concatenation',
    problem:
      'Query execution uses template interpolation or string concatenation rather than bound parameters.',
    impact:
      'Attacker-controlled values may alter query structure and expose or modify database records.',
    recommendation:
      'Use parameterized queries or prepared statements instead of interpolating values.',
    cweId: 'CWE-89',
    owaspReference: 'A03:2021',
    resourceIds: ['sql-injection-prevention'],
    pattern:
      /(?:\.(?:query|execute|raw)\s*\(\s*`[^`]*\$\{[^`]*`|\.(?:query|execute|raw)\s*\([^)]*\+[^)]*\))/,
  },
  {
    id: 'builtin.py.dynamic-code-eval',
    languages: ['python'],
    category: 'security',
    severity: 'high',
    confidence: 0.92,
    title: 'Avoid dynamic Python code execution with eval() or exec()',
    problem: 'eval() and exec() evaluate arbitrary strings as Python code.',
    impact: 'Untrusted inputs reaching eval() or exec() allow arbitrary code execution.',
    recommendation: 'Use ast.literal_eval() for safe literal parsing or explicit dispatch tables.',
    cweId: 'CWE-95',
    owaspReference: 'A03:2021',
    resourceIds: ['code-injection-prevention'],
    pattern: /\b(?:eval|exec)\s*\(/,
  },
  {
    id: 'builtin.py.unsafe-deserialization',
    languages: ['python'],
    category: 'security',
    severity: 'high',
    confidence: 0.91,
    title: 'Unsafe deserialization with pickle or yaml.load()',
    problem:
      'pickle and untrusted yaml.load() can instantiate arbitrary Python objects during deserialization.',
    impact: 'Deserializing untrusted payloads can result in remote code execution.',
    recommendation: 'Use JSON or yaml.safe_load() instead of pickle or unsafe yaml.load().',
    cweId: 'CWE-502',
    owaspReference: 'A08:2021',
    resourceIds: ['deserialization-cheat-sheet'],
    pattern: /(?:\bpickle\.(?:loads?|Unpickler)\s*\(|\byaml\.(?:load|unsafe_load)\s*\()/,
    falsePositiveGuard: (line) => /\bSafeLoader\b/.test(line),
  },
  {
    id: 'builtin.py.sql-interpolation',
    languages: ['python'],
    category: 'security',
    severity: 'high',
    confidence: 0.9,
    title: 'Potential SQL injection in Python database execute() call',
    problem:
      'SQL statement is formatted via f-string, concatenation, %, or .format() before execute().',
    impact: 'Untrusted input can modify SQL query semantics and compromise database security.',
    recommendation: 'Pass query parameters as a separate tuple/mapping argument to execute().',
    cweId: 'CWE-89',
    owaspReference: 'A03:2021',
    resourceIds: ['sql-injection-prevention'],
    pattern: /\.(?:execute|executemany)\s*\(\s*(?:f["']|["'][^"']*["']\s*(?:\+|%|\.format\s*\())/,
  },
  {
    id: 'builtin.py.unsafe-subprocess',
    languages: ['python'],
    category: 'security',
    severity: 'high',
    confidence: 0.9,
    title: 'Avoid shell=True or os.system() in Python subprocess execution',
    problem: 'Invoking system commands with a shell interprets shell metacharacters in arguments.',
    impact: 'User-controlled inputs can lead to OS command injection.',
    recommendation: 'Use subprocess.run() with an explicit argument list and shell=False.',
    cweId: 'CWE-78',
    owaspReference: 'A03:2021',
    resourceIds: ['os-command-injection-defense'],
    pattern: /(?:\bos\.system\s*\(|\bsubprocess\.[a-zA-Z_]+\s*\([^)]*shell\s*=\s*True)/,
  },
  {
    id: 'builtin.shared.hardcoded-secret',
    languages: ['typescript', 'javascript', 'python'],
    category: 'security',
    severity: 'critical',
    confidence: 0.95,
    title: 'Potential hardcoded credential or private key detected',
    problem:
      'A high-confidence token, API key, or private key literal appears in added source code.',
    impact: 'Committed credentials can be harvested from repository history and abused.',
    recommendation:
      'Remove the secret from source, rotate the credential immediately, and load it from a secrets manager.',
    cweId: 'CWE-798',
    owaspReference: 'A07:2021',
    resourceIds: ['secrets-management-cheat-sheet'],
    pattern:
      /(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)/,
    redactEvidenceLine: true,
  },
];
