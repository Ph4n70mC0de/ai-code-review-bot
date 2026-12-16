export type InstallationStatus = 'active' | 'suspended' | 'deleted';

export interface InstallationRecord {
  readonly installationId: number;
  readonly accountId: number;
  readonly accountLogin: string;
  readonly status: InstallationStatus;
  readonly updatedAt: string;
}

export interface RepositoryInstallationRef {
  readonly repositoryId: number;
  readonly fullName: string;
}
