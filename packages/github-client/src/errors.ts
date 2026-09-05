/** Base error for every non-2xx GitHub API response. */
export class GitHubApiError extends Error {
  readonly status: number;
  readonly path: string;

  constructor(message: string, status: number, path: string) {
    super(message);
    this.name = new.target.name;
    this.status = status;
    this.path = path;
  }
}

/** Authentication failed. With a retried fresh token this indicates a real credential problem. */
export class UnauthorizedError extends GitHubApiError {}

/** The installation or resource does not exist (or the app cannot see it). */
export class NotFoundError extends GitHubApiError {}

/** Primary rate limit exhausted. */
export class RateLimitError extends GitHubApiError {
  /** ISO-8601 timestamp of when the rate limit window resets, when GitHub provides it. */
  readonly resetAt?: string;

  constructor(message: string, status: number, path: string, resetAt?: string) {
    super(message, status, path);
    this.name = new.target.name;
    this.resetAt = resetAt;
  }
}

/** Request rejected by GitHub validation (bad payload, bad parameters). */
export class ValidationError extends GitHubApiError {
  /** GitHub's structured error list, when provided. */
  readonly issues?: unknown;

  constructor(message: string, status: number, path: string, issues?: unknown) {
    super(message, status, path);
    this.name = new.target.name;
    this.issues = issues;
  }
}

/** App-level credential problems: JWT signing failures, bad app id or installation id. */
export class AppAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AppAuthError';
  }
}
