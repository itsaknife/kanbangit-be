import { describe, it, expect, vi } from 'vitest';

import { validateSync } from 'class-validator';

import { RepositoriesService } from '../services/repositories.service.js';

import { RenameProjectDto, DeleteProjectDto } from '../dto/core-repository.dto.js';

function fixture(owner = true) {
  const project = {
    id: 'project',
    displayName: 'Internal name',
    fullName: 'owner/repo',
    providerType: 'GITHUB',
  };
  const tx = {
    repository: { findUniqueOrThrow: vi.fn(async () => project), update: vi.fn(), delete: vi.fn() },
    issue: { updateMany: vi.fn(), deleteMany: vi.fn() },
  };
  const access = {
    ownerTransaction: vi.fn(async (_u, _id, action) => {
      if (!owner) throw new Error('Forbidden');
      return action(tx);
    }),
  };
  const github = { updateRepo: vi.fn(), deleteRepo: vi.fn() };
  const service = new RepositoriesService(
    {} as never,
    github as never,
    access as never,
    {} as never,
    {} as never,
  );
  vi.spyOn(service, 'get').mockResolvedValue(project as never);
  return { service, tx, github };
}

describe('Project settings', () => {
  it('only updates the outbound flag, with no GitHub calls or changes to jobs', async () => {
    const f = fixture();
    await f.service.setGithubSync({} as never, 'project', false);
    expect(f.tx.repository.update).toHaveBeenCalledWith({
      where: { id: 'project' },
      data: { githubSyncEnabled: false },
    });
    await f.service.setGithubSync({} as never, 'project', true);
    expect(f.tx.repository.update).toHaveBeenLastCalledWith({
      where: { id: 'project' },
      data: { githubSyncEnabled: true },
    });
    expect(f.github.updateRepo).not.toHaveBeenCalled();
  });
  it('rejects outbound changes for Members, local Projects, and non-boolean values', async () => {
    const f = fixture(false);
    await expect(f.service.setGithubSync({} as never, 'project', false)).rejects.toThrow(
      'Forbidden',
    );
    expect(f.tx.repository.update).not.toHaveBeenCalled();
    const local = fixture();
    local.tx.repository.findUniqueOrThrow.mockResolvedValue({
      id: 'project',
      displayName: '',
      fullName: '',
      providerType: 'KANBANGIT',
    });
    await expect(local.service.setGithubSync({} as never, 'project', false)).rejects.toThrow();
    await expect(
      local.service.setGithubSync({} as never, 'project', 'false' as never),
    ).rejects.toThrow();
    expect(local.tx.repository.update).not.toHaveBeenCalled();
  });
  it('updates only the local display name, never GitHub identifiers', async () => {
    const f = fixture();
    await f.service.rename({} as never, 'project', '  New name  ');
    expect(f.tx.repository.update).toHaveBeenCalledWith({
      where: { id: 'project' },
      data: { displayName: 'New name' },
    });
    expect(f.github.updateRepo).not.toHaveBeenCalled();
  });
  it('rejects both writes for non Owners', async () => {
    const f = fixture(false);
    await expect(f.service.rename({} as never, 'project', 'New')).rejects.toThrow('Forbidden');
    await expect(f.service.removeProject({} as never, 'project', 'Internal name')).rejects.toThrow(
      'Forbidden',
    );
    expect(f.tx.repository.delete).not.toHaveBeenCalled();
    expect(f.tx.repository.update).not.toHaveBeenCalled();
  });
  it('rejects a wrong confirmation before touching dependent data', async () => {
    const f = fixture();
    await expect(f.service.removeProject({} as never, 'project', 'owner/repo')).rejects.toThrow();
    expect(f.tx.issue.deleteMany).not.toHaveBeenCalled();
    expect(f.tx.repository.delete).not.toHaveBeenCalled();
  });
  it('breaks hierarchy before deleting issues and project, without deleting GitHub data', async () => {
    const f = fixture();
    expect(await f.service.removeProject({} as never, 'project', 'Internal name')).toEqual({
      id: 'project',
    });
    expect(f.tx.issue.updateMany).toHaveBeenCalledWith({
      where: { repoId: 'project' },
      data: { parentId: null },
    });
    expect(f.tx.issue.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      f.tx.issue.deleteMany.mock.invocationCallOrder[0],
    );
    expect(f.tx.issue.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(
      f.tx.repository.delete.mock.invocationCallOrder[0],
    );
    expect(f.github.deleteRepo).not.toHaveBeenCalled();
  });
  it('validates names and confirmation body', () => {
    for (const name of ['', '   ', 'a'.repeat(101), 12])
      expect(validateSync(Object.assign(new RenameProjectDto(), { name })).length).toBeGreaterThan(
        0,
      );
    expect(
      validateSync(Object.assign(new RenameProjectDto(), { name: 'New Project' })),
    ).toHaveLength(0);
    expect(validateSync(new DeleteProjectDto()).length).toBeGreaterThan(0);
  });
});
