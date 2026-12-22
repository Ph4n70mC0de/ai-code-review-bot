import { describe, expect, it, vi } from 'vitest';
import {
  parseRepoConfigCliArgs,
  runManageRepoConfigCli,
} from '../../../scripts/manage-repo-config.js';
import type { RepositoryConfig } from '../../../src/domain/policies/repository-config.js';

describe('manage-repo-config CLI', () => {
  it('parses set/get/delete args and validates required flags', () => {
    const parsed = parseRepoConfigCliArgs([
      '--action',
      'set',
      '--installation-id',
      '10',
      '--repository-id',
      '20',
      '--table-name',
      'my-table',
      '--config-json',
      '{"enabled":false,"disabledCategories":["maintainability"]}',
    ]);

    expect(parsed).toEqual({
      action: 'set',
      tableName: 'my-table',
      installationId: 10,
      repositoryId: 20,
      configJson: '{"enabled":false,"disabledCategories":["maintainability"]}',
    });

    expect(() => parseRepoConfigCliArgs(['--action', 'invalid'])).toThrow(/Invalid --action/);
    expect(() =>
      parseRepoConfigCliArgs(['--action', 'set', '--installation-id', '1', '--repository-id', '2']),
    ).toThrow(/--config-json/);
  });

  it('invokes getRepositoryConfig, putRepositoryConfig, and deleteRepositoryConfig cleanly', async () => {
    let saved: RepositoryConfig | null = null;
    const store = {
      getRepositoryConfig: vi.fn().mockImplementation(() => Promise.resolve(saved)),
      putRepositoryConfig: vi
        .fn()
        .mockImplementation((_inst: number, _repo: number, cfg: RepositoryConfig) => {
          saved = cfg;
          return Promise.resolve();
        }),
      deleteRepositoryConfig: vi.fn().mockImplementation(() => {
        saved = null;
        return Promise.resolve();
      }),
    };

    const setRes = await runManageRepoConfigCli(
      {
        action: 'set',
        installationId: 10,
        repositoryId: 20,
        configJson: JSON.stringify({
          enabled: true,
          enabledCategories: ['security', 'correctness'],
          excludedPathPrefixes: ['generated/'],
        }),
      },
      store,
    );
    expect(setRes).toMatchObject({
      enabled: true,
      enabledCategories: ['security', 'correctness'],
    });
    expect(store.putRepositoryConfig).toHaveBeenCalledTimes(1);

    const getRes = await runManageRepoConfigCli(
      { action: 'get', installationId: 10, repositoryId: 20 },
      store,
    );
    expect(getRes).toMatchObject({ enabled: true, excludedPathPrefixes: ['generated/'] });

    const delRes = await runManageRepoConfigCli(
      { action: 'delete', installationId: 10, repositoryId: 20 },
      store,
    );
    expect(delRes).toEqual({ deleted: true });
    expect(saved).toBeNull();
  });
});
