import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeGitHubSignature256 } from '../src/application/webhook/signature.js';

export type SmokeFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface SmokeCheckItem {
  readonly name: string;
  readonly ok: boolean;
  readonly statusCode?: number;
  readonly message: string;
}

export interface EndpointSmokeOptions {
  readonly baseUrl: string;
  readonly webhookSecret?: string;
  readonly fetchFn?: SmokeFetch;
  readonly timeoutMs?: number;
}

export interface EndpointSmokeReport {
  readonly ok: boolean;
  readonly baseUrl: string;
  readonly checks: readonly SmokeCheckItem[];
  readonly checkedAt: string;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const PING_PAYLOAD = JSON.stringify({
  zen: 'Design for failure.',
  hook_id: 1,
});

function normalizeAndValidateBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid smoke-check baseUrl: "${rawUrl}"`);
  }

  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');

  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    throw new Error(
      `Smoke-check baseUrl must use HTTPS for non-local targets (received ${parsed.protocol})`,
    );
  }

  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}

async function parseJsonSafely(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const data: unknown = await response.json();
    if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
      return data as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

async function safeRequest(
  fetchFn: SmokeFetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ response?: Response; errorMessage?: string }> {
  try {
    const response = await fetchFn(url, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { response };
  } catch (error) {
    return {
      errorMessage: error instanceof Error ? error.message : 'Request failed unexpectedly',
    };
  }
}

/**
 * Verifies a deployed or local WebhookHttpApi endpoint:
 * 1. GET /health returns 200 `{ status: "ok" }`
 * 2. Unsigned POST /webhooks/github is rejected with 401
 * 3. Forged-signature POST /webhooks/github is rejected with 401
 * 4. Optional signed GitHub `ping` delivery returns 200 `{ outcome: "pong" }`
 */
export async function runEndpointSmokeCheck(
  options: EndpointSmokeOptions,
): Promise<EndpointSmokeReport> {
  const baseUrl = normalizeAndValidateBaseUrl(options.baseUrl);
  const fetchFn: SmokeFetch = options.fetchFn ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const checks: SmokeCheckItem[] = [];

  // 1. Health endpoint
  const healthResult = await safeRequest(
    fetchFn,
    `${baseUrl}/health`,
    {
      method: 'GET',
      headers: { accept: 'application/json' },
    },
    timeoutMs,
  );

  if (!healthResult.response) {
    checks.push({
      name: 'health_check',
      ok: false,
      message: healthResult.errorMessage ?? 'Health endpoint unreachable',
    });
  } else {
    const body = await parseJsonSafely(healthResult.response);
    const ok = healthResult.response.status === 200 && body?.['status'] === 'ok';
    checks.push({
      name: 'health_check',
      ok,
      statusCode: healthResult.response.status,
      message: ok
        ? 'GET /health returned 200 { status: "ok" }'
        : `GET /health returned ${String(healthResult.response.status)} with unexpected payload`,
    });
  }

  // 2. Unsigned webhook rejection
  const unsignedResult = await safeRequest(
    fetchFn,
    `${baseUrl}/webhooks/github`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'ping',
        'x-github-delivery': `smoke-unsigned-${randomUUID()}`,
      },
      body: PING_PAYLOAD,
    },
    timeoutMs,
  );

  if (!unsignedResult.response) {
    checks.push({
      name: 'unsigned_webhook_rejected',
      ok: false,
      message: unsignedResult.errorMessage ?? 'Webhook endpoint unreachable for unsigned probe',
    });
  } else {
    const ok = unsignedResult.response.status === 401;
    checks.push({
      name: 'unsigned_webhook_rejected',
      ok,
      statusCode: unsignedResult.response.status,
      message: ok
        ? 'Unsigned webhook request properly rejected with HTTP 401'
        : `Expected HTTP 401 for unsigned webhook, got ${String(unsignedResult.response.status)}`,
    });
  }

  // 3. Forged signature rejection
  const forgedSig = `sha256=${'0'.repeat(64)}`;
  const forgedResult = await safeRequest(
    fetchFn,
    `${baseUrl}/webhooks/github`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'ping',
        'x-github-delivery': `smoke-forged-${randomUUID()}`,
        'x-hub-signature-256': forgedSig,
      },
      body: PING_PAYLOAD,
    },
    timeoutMs,
  );

  if (!forgedResult.response) {
    checks.push({
      name: 'forged_signature_rejected',
      ok: false,
      message:
        forgedResult.errorMessage ?? 'Webhook endpoint unreachable for forged-signature probe',
    });
  } else {
    const ok = forgedResult.response.status === 401;
    checks.push({
      name: 'forged_signature_rejected',
      ok,
      statusCode: forgedResult.response.status,
      message: ok
        ? 'Forged HMAC signature properly rejected with HTTP 401'
        : `Expected HTTP 401 for forged signature, got ${String(forgedResult.response.status)}`,
    });
  }

  // 4. Optional signed ping delivery
  if (options.webhookSecret !== undefined && options.webhookSecret.length > 0) {
    const deliveryId = `smoke-ping-${randomUUID()}`;
    const signature = computeGitHubSignature256(
      Buffer.from(PING_PAYLOAD, 'utf8'),
      options.webhookSecret,
    );

    const signedResult = await safeRequest(
      fetchFn,
      `${baseUrl}/webhooks/github`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'ping',
          'x-github-delivery': deliveryId,
          'x-hub-signature-256': signature,
        },
        body: PING_PAYLOAD,
      },
      timeoutMs,
    );

    if (!signedResult.response) {
      checks.push({
        name: 'signed_ping_accepted',
        ok: false,
        message: signedResult.errorMessage ?? 'Webhook endpoint unreachable for signed ping probe',
      });
    } else {
      const body = await parseJsonSafely(signedResult.response);
      const ok = signedResult.response.status === 200 && body?.['outcome'] === 'pong';
      checks.push({
        name: 'signed_ping_accepted',
        ok,
        statusCode: signedResult.response.status,
        message: ok
          ? 'Signed ping delivery returned 200 { outcome: "pong" }'
          : `Expected 200 pong for signed ping, got ${String(signedResult.response.status)}`,
      });
    }
  }

  return {
    ok: checks.every((check) => check.ok),
    baseUrl,
    checks,
    checkedAt: new Date().toISOString(),
  };
}

function parseCliArgs(argv: readonly string[]): { baseUrl?: string; webhookSecret?: string } {
  let baseUrl = process.env['SMOKE_BASE_URL'];
  const webhookSecret = process.env['SMOKE_WEBHOOK_SECRET'];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--url' && argv[i + 1] !== undefined) {
      baseUrl = argv[i + 1];
      i += 1;
    }
  }

  return {
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(webhookSecret !== undefined ? { webhookSecret } : {}),
  };
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (!args.baseUrl) {
    process.stderr.write('Missing base URL. Pass --url <https://...> or set SMOKE_BASE_URL.\n');
    process.exitCode = 1;
    return;
  }

  const report = await runEndpointSmokeCheck({
    baseUrl: args.baseUrl,
    ...(args.webhookSecret !== undefined ? { webhookSecret: args.webhookSecret } : {}),
  });

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report.ok) {
    process.exitCode = 1;
  }
}

const isDirectExecution =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Smoke check failed';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
