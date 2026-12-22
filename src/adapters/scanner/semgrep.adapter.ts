import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type {
  StaticAnalysisInput,
  StaticAnalysisResult,
  StaticAnalyzer,
} from '../../application/review-orchestrator/scanner.port.js';
import {
  type CandidateFinding,
  type FindingSeverity,
  buildStableFindingId,
} from '../../domain/finding/types.js';
import type { PreparedReviewFile } from '../../domain/review/context.types.js';
import { CandidateFindingSchema } from '../../schemas/finding.schema.js';
import type { Logger } from '../../shared/logger.js';
import { redactCodeSnippet } from './builtin-rules.js';

const execFileAsync = promisify(execFile);

const ALLOWED_SCANNER_ENV_KEYS = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'SystemRoot',
] as const;

const SemgrepResultItemSchema = z.object({
  check_id: z.string().min(1),
  path: z.string().min(1),
  start: z.object({ line: z.number().int().positive() }),
  end: z.object({ line: z.number().int().positive() }),
  extra: z.object({
    message: z.string().min(1),
    severity: z.string().optional().default('WARNING'),
    lines: z.string().optional().default(''),
    metadata: z
      .object({
        cwe: z.union([z.string(), z.array(z.string())]).optional(),
        owasp: z.union([z.string(), z.array(z.string())]).optional(),
      })
      .optional(),
  }),
});

const SemgrepJsonOutputSchema = z.object({
  results: z.array(SemgrepResultItemSchema),
});

export interface SemgrepRunRequest {
  readonly targetDir: string;
  readonly rulesConfig: string;
  readonly timeoutMs: number;
  readonly env: Readonly<Record<string, string>>;
}

export interface SemgrepRunOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type SemgrepRunner = (request: SemgrepRunRequest) => Promise<SemgrepRunOutput>;

export interface SemgrepAdapterOptions {
  readonly logger: Logger;
  readonly runner?: SemgrepRunner | undefined;
  readonly rulesConfig?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

/**
 * Builds a stripped subprocess environment containing only safe OS/temp variables
 * and zero AWS, GitHub, or LLM provider credentials.
 */
export function buildIsolatedScannerEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const isolated: Record<string, string> = {
    SEMGREP_SEND_METRICS: 'off',
    SEMGREP_ENABLE_VERSION_CHECK: '0',
  };
  for (const key of ALLOWED_SCANNER_ENV_KEYS) {
    const val = baseEnv[key];
    if (typeof val === 'string' && val.length > 0) {
      isolated[key] = val;
    }
  }
  return isolated;
}

function mapSemgrepSeverity(raw: string): FindingSeverity {
  switch (raw.toUpperCase()) {
    case 'ERROR':
    case 'CRITICAL':
      return 'high';
    case 'WARNING':
      return 'medium';
    case 'INFO':
      return 'low';
    default:
      return 'medium';
  }
}

function firstStringEntry(raw: string | readonly string[] | undefined): string | null {
  if (typeof raw === 'string') {
    return raw;
  }
  if (raw === undefined) {
    return null;
  }
  const first = raw[0];
  return typeof first === 'string' ? first : null;
}

function extractCwe(raw: string | readonly string[] | undefined): string | null {
  const first = firstStringEntry(raw);
  if (!first) {
    return null;
  }
  const match = /CWE-(\d+)/i.exec(first);
  return match?.[1] ? `CWE-${match[1]}` : null;
}

function extractOwasp(raw: string | readonly string[] | undefined): string | null {
  const first = firstStringEntry(raw);
  if (!first || first.trim().length === 0) {
    return null;
  }
  return first.trim().slice(0, 120);
}

function reconstructFileContentForScan(file: PreparedReviewFile): string {
  // Prefer exact raw file content for valid syntax and exact 1-based line numbers.
  if (file.rawContent !== undefined && file.rawContent.length > 0) {
    return file.rawContent;
  }

  // Fallback: place diff lines at their true 1-based newLineNumber indices (never write "42: ..." prefixes).
  let maxLine = 0;
  for (const hunk of file.parsedDiff.hunks) {
    for (const line of hunk.lines) {
      if (line.type !== 'delete' && line.newLineNumber !== null && line.newLineNumber > maxLine) {
        maxLine = line.newLineNumber;
      }
    }
  }

  if (maxLine === 0) {
    return '';
  }

  const lines = new Array<string>(maxLine).fill('');
  for (const hunk of file.parsedDiff.hunks) {
    for (const line of hunk.lines) {
      if (line.type !== 'delete' && line.newLineNumber !== null && line.newLineNumber > 0) {
        lines[line.newLineNumber - 1] = line.content;
      }
    }
  }
  return lines.join('\n');
}

function resolveDefaultLocalRulesPath(): string {
  const bundledPath = path.resolve(import.meta.dirname, 'resources', 'semgrep', 'rules.yml');
  if (existsSync(bundledPath)) {
    return bundledPath;
  }
  return path.resolve(import.meta.dirname, '..', '..', '..', 'resources', 'semgrep', 'rules.yml');
}

const DEFAULT_LOCAL_RULES_PATH = resolveDefaultLocalRulesPath();

async function defaultSemgrepRunner(request: SemgrepRunRequest): Promise<SemgrepRunOutput> {
  const args = [
    '--json',
    '--quiet',
    '--no-git-ignore',
    '--disable-version-check',
    '--metrics=off',
    '--no-autofix',
    '--config',
    request.rulesConfig,
    request.targetDir,
  ];

  try {
    const { stdout, stderr } = await execFileAsync('semgrep', args, {
      timeout: request.timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env: request.env,
      windowsHide: true,
    });

    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    // Semgrep exits with code 1 when findings are detected.
    const err = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
    if (err.code === 1) {
      return {
        exitCode: 1,
        stdout:
          typeof err.stdout === 'string'
            ? err.stdout
            : Buffer.isBuffer(err.stdout)
              ? err.stdout.toString('utf8')
              : '',
        stderr:
          typeof err.stderr === 'string'
            ? err.stderr
            : Buffer.isBuffer(err.stderr)
              ? err.stderr.toString('utf8')
              : '',
      };
    }
    throw error;
  }
}

/**
 * Optional Semgrep CLI static-analysis adapter running in an isolated credential-free
 * environment with pinned local rules, distinguishing missing CLI (`unavailable`) from errors (`failed`).
 */
export class SemgrepAdapter implements StaticAnalyzer {
  private readonly logger: Logger;
  private readonly runner: SemgrepRunner;
  private readonly rulesConfig: string;
  private readonly timeoutMs: number;

  constructor(options: SemgrepAdapterOptions) {
    this.logger = options.logger;
    this.runner = options.runner ?? defaultSemgrepRunner;
    this.rulesConfig =
      options.rulesConfig ?? process.env['SEMGREP_RULES_CONFIG'] ?? DEFAULT_LOCAL_RULES_PATH;
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  async scan(input: StaticAnalysisInput): Promise<StaticAnalysisResult> {
    const startMs = Date.now();
    if (input.files.length === 0) {
      return {
        status: 'completed',
        findings: [],
        reports: [{ engine: 'semgrep', status: 'completed', durationMs: 0, findingsCount: 0 }],
      };
    }

    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'ai-review-semgrep-'));
    const fileMap = new Map<string, PreparedReviewFile>();

    try {
      for (const file of input.files) {
        const normalized = file.path.replace(/\\/g, '/');
        fileMap.set(normalized, file);
        const destPath = path.resolve(tempDir, normalized);
        if (!destPath.startsWith(tempDir + path.sep)) {
          continue;
        }
        await mkdir(path.dirname(destPath), { recursive: true });
        await writeFile(destPath, reconstructFileContentForScan(file), 'utf8');
      }

      const runResult = await this.runner({
        targetDir: tempDir,
        rulesConfig: this.rulesConfig,
        timeoutMs: this.timeoutMs,
        env: buildIsolatedScannerEnv(),
      });

      if (runResult.exitCode !== 0 && runResult.exitCode !== 1) {
        const durationMs = Date.now() - startMs;
        this.logger.warn('Semgrep exited with non-zero failure status', {
          correlation_id: input.correlationId,
          review_id: input.reviewId,
          exit_code: runResult.exitCode,
        });
        return {
          status: 'failed',
          findings: [],
          reports: [
            {
              engine: 'semgrep',
              status: 'failed',
              durationMs,
              findingsCount: 0,
              detail: `Semgrep exited with code ${String(runResult.exitCode)}`,
            },
          ],
        };
      }

      const parsedJson = SemgrepJsonOutputSchema.safeParse(JSON.parse(runResult.stdout));
      if (!parsedJson.success) {
        const durationMs = Date.now() - startMs;
        return {
          status: 'failed',
          findings: [],
          reports: [
            {
              engine: 'semgrep',
              status: 'failed',
              durationMs,
              findingsCount: 0,
              detail: 'Semgrep output failed JSON schema validation',
            },
          ],
        };
      }

      const canonicalTempDir = await realpath(tempDir);
      const findings: CandidateFinding[] = [];
      for (const item of parsedJson.data.results) {
        const resolvedItemPath = path.resolve(tempDir, item.path);
        const relFromTemp = path.relative(tempDir, resolvedItemPath);
        const relFromCanonical = path.relative(canonicalTempDir, resolvedItemPath);
        const relRaw = relFromTemp.startsWith('..') ? relFromCanonical : relFromTemp;
        const relPath = relRaw.replace(/\\/g, '/');
        const preparedFile = fileMap.get(relPath);
        if (!preparedFile) {
          continue;
        }

        const lineStart = item.start.line;
        const lineEnd = Math.max(lineStart, item.end.line);
        let touchesChangedLine = false;
        for (let line = lineStart; line <= lineEnd; line += 1) {
          if (preparedFile.parsedDiff.changedRightLines.has(line)) {
            touchesChangedLine = true;
            break;
          }
        }
        if (!touchesChangedLine) {
          continue;
        }

        const sanitizedLines = redactCodeSnippet(item.extra.lines.trim());
        const cweId = extractCwe(item.extra.metadata?.cwe);
        const evidence =
          sanitizedLines.length > 0
            ? `${item.extra.message} (${sanitizedLines})`
            : item.extra.message;

        const candidate: CandidateFinding = {
          schema_version: '1.0',
          finding_id: buildStableFindingId({
            ruleId: item.check_id,
            path: preparedFile.path,
            lineStart,
            category: 'security',
          }),
          rule_id: item.check_id,
          category: 'security',
          severity: mapSemgrepSeverity(item.extra.severity),
          confidence: 0.9,
          title: item.extra.message.slice(0, 200),
          path: preparedFile.path,
          line_start: lineStart,
          line_end: lineEnd,
          side: 'RIGHT',
          evidence: evidence.slice(0, 1000),
          problem: item.extra.message.slice(0, 1000),
          impact: 'Potential security or reliability weakness flagged by static analysis.',
          recommendation: 'Review the flagged construct and apply safe input validation or APIs.',
          code_example: null,
          cwe_id: cweId,
          owasp_reference: extractOwasp(item.extra.metadata?.owasp),
          resource_ids: [],
          source: ['static-analysis'],
          requires_human_confirmation: true,
        };

        const validated = CandidateFindingSchema.safeParse(candidate);
        if (validated.success) {
          findings.push(validated.data);
        }
      }

      const durationMs = Date.now() - startMs;
      return {
        status: 'completed',
        findings,
        reports: [
          {
            engine: 'semgrep',
            status: 'completed',
            durationMs,
            findingsCount: findings.length,
          },
        ],
      };
    } catch (error) {
      const durationMs = Date.now() - startMs;
      const errCode =
        typeof error === 'object' && error !== null
          ? (error as { code?: unknown }).code
          : undefined;
      if (errCode === 'ENOENT') {
        return {
          status: 'unavailable',
          findings: [],
          reports: [
            {
              engine: 'semgrep',
              status: 'unavailable',
              durationMs,
              findingsCount: 0,
              detail: 'Semgrep CLI binary is not installed in this environment',
            },
          ],
        };
      }

      this.logger.warn('Semgrep execution failed', {
        correlation_id: input.correlationId,
        review_id: input.reviewId,
        error,
      });

      return {
        status: 'failed',
        findings: [],
        reports: [
          {
            engine: 'semgrep',
            status: 'failed',
            durationMs,
            findingsCount: 0,
            detail: 'Semgrep execution failed',
          },
        ],
      };
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }
}
