import { REPO_CACHE_MS } from '../constants/github-service.constants.js';
import {
  Injectable,
  Logger,
  ForbiddenException,
  ConflictException,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';

import { ConfigService } from '@nestjs/config';

import { Octokit, RequestError } from 'octokit';

import type { Env } from '../../config/types/env.types.js';

import { IN_PROGRESS_LABEL_DEFINITION, STANDARD_LABELS } from '../../common/constants/issues.js';

import { decrypt, encrypt } from '../../common/utils/crypto.js';

import type { User, Repository } from '../../generated/prisma/client.js';

import { invitationView } from '../types/github-invitation.types.js';
import type { GithubInvitation, GithubInviteResult } from '../types/github-invitation.types.js';

import type { GithubIssue, GithubRepo, GithubMember } from '../types/github.types.js';

import { PrismaService } from '../../prisma/services/prisma.service.js';

/** Mọi lời gọi tới GitHub đều đi qua đây, dùng token của chính người dùng đang thao tác. */
@Injectable()
export class GithubService {
  private static readonly refreshSkewMs = 5 * 60 * 1000;
  private readonly logger = new Logger(GithubService.name);
  private readonly repoCache = new Map<string, { expiresAt: number; repos: GithubRepo[] }>();

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
  ) {}

  async client(user: Pick<User, 'id'>): Promise<Octokit> {
    const identity = await this.prisma.authIdentity.findUnique({
      where: { userId_provider: { userId: user.id, provider: 'GITHUB' } },
    });
    if (!identity?.accessToken || identity.needsReauth) throw this.reauthRequired();
    const key = this.config.get('TOKEN_ENCRYPTION_KEY', { infer: true });
    const credential = await this.usableAccessToken(identity, key);
    // The durable outbox owns retries, including ambiguous CREATE responses.
    const client = new Octokit({
      auth: credential.token,
      request: { timeout: 30000 },
      retry: { enabled: false },
      throttle: { enabled: false },
    });
    const encryptedTokenAtCreation = credential.encryptedToken;
    client.hook.wrap('request', async (request, options) => {
      try {
        return await request(options);
      } catch (error) {
        if (!(error instanceof RequestError) || error.status !== 401) throw error;
        const latest = await this.prisma.authIdentity.findUnique({ where: { id: identity.id } });
        // Another request may have rotated credentials after this Octokit was created.
        if (
          latest?.accessToken &&
          latest.accessToken !== encryptedTokenAtCreation &&
          !latest.needsReauth
        ) {
          return new Octokit({
            auth: decrypt(latest.accessToken, key),
            request: { timeout: 30000 },
            retry: { enabled: false },
            throttle: { enabled: false },
          }).request(options);
        }
        if (!latest?.accessToken) throw this.reauthRequired();
        const renewed = await this.usableAccessToken(latest, key, true, encryptedTokenAtCreation);
        try {
          return await new Octokit({
            auth: renewed.token,
            request: { timeout: 30000 },
            retry: { enabled: false },
            throttle: { enabled: false },
          }).request(options);
        } catch (retryError) {
          if (retryError instanceof RequestError && retryError.status === 401) {
            await this.markNeedsReauth(identity.id, renewed.encryptedToken);
            throw this.reauthRequired();
          }
          throw retryError;
        }
      }
    });
    return client;
  }

  private async usableAccessToken(
    initial: { id: string; accessToken: string | null; accessTokenExpiresAt: Date | null },
    key: string,
    forceRefresh = false,
    rejectedAccessToken?: string,
  ): Promise<{ token: string; encryptedToken: string }> {
    const now = Date.now();
    if (
      !forceRefresh &&
      initial.accessToken &&
      (!initial.accessTokenExpiresAt ||
        initial.accessTokenExpiresAt.getTime() > now + GithubService.refreshSkewMs)
    ) {
      return { token: decrypt(initial.accessToken, key), encryptedToken: initial.accessToken };
    }

    const refreshed = await this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "AuthIdentity" WHERE id=${initial.id} FOR UPDATE`;
        const identity = await tx.authIdentity.findUnique({ where: { id: initial.id } });
        if (!identity?.accessToken || identity.needsReauth) return { error: true as const };
        const now = Date.now();
        // A concurrent request may already have rotated the token that received 401.
        if (rejectedAccessToken && identity.accessToken !== rejectedAccessToken)
          return {
            token: decrypt(identity.accessToken, key),
            encryptedToken: identity.accessToken,
          };
        if (
          !forceRefresh &&
          (!identity.accessTokenExpiresAt ||
            identity.accessTokenExpiresAt.getTime() > now + GithubService.refreshSkewMs)
        )
          return {
            token: decrypt(identity.accessToken, key),
            encryptedToken: identity.accessToken,
          };
        if (
          !identity.refreshToken ||
          (identity.refreshTokenExpiresAt && identity.refreshTokenExpiresAt.getTime() <= now)
        ) {
          await tx.authIdentity.update({ where: { id: initial.id }, data: { needsReauth: true } });
          return { error: true as const };
        }
        const response = await fetch('https://github.com/login/oauth/access_token', {
          method: 'POST',
          signal: AbortSignal.timeout(15000),
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            client_id: this.config.get('GITHUB_CLIENT_ID', { infer: true }),
            client_secret: this.config.get('GITHUB_CLIENT_SECRET', { infer: true }),
            grant_type: 'refresh_token',
            refresh_token: decrypt(identity.refreshToken, key),
          }),
        });
        if (response.status === 408 || response.status === 429 || response.status >= 500)
          throw new Error('GitHub token refresh temporarily failed');
        if (!response.ok) {
          await tx.authIdentity.update({
            where: { id: initial.id },
            data: { needsReauth: true },
          });
          return { error: true as const };
        }
        const payload = (await response.json()) as {
          access_token?: string;
          expires_in?: number;
          refresh_token?: string;
          refresh_token_expires_in?: number;
        };
        if (
          typeof payload.access_token !== 'string' ||
          payload.access_token.length === 0 ||
          typeof payload.expires_in !== 'number' ||
          !Number.isFinite(payload.expires_in) ||
          payload.expires_in <= 0 ||
          typeof payload.refresh_token !== 'string' ||
          payload.refresh_token.trim().length === 0 ||
          typeof payload.refresh_token_expires_in !== 'number' ||
          !Number.isFinite(payload.refresh_token_expires_in) ||
          payload.refresh_token_expires_in <= 0
        ) {
          await tx.authIdentity.update({
            where: { id: initial.id },
            data: {
              accessToken: null,
              accessTokenExpiresAt: null,
              refreshToken: null,
              refreshTokenExpiresAt: null,
              needsReauth: true,
            },
          });
          return { error: true as const };
        }

        const refreshedAt = Date.now();
        const encryptedAccessToken = encrypt(payload.access_token, key);
        await tx.authIdentity.update({
          where: { id: initial.id },
          data: {
            accessToken: encryptedAccessToken,
            refreshToken: encrypt(payload.refresh_token, key),
            accessTokenExpiresAt: new Date(refreshedAt + payload.expires_in * 1000),
            refreshTokenExpiresAt: new Date(refreshedAt + payload.refresh_token_expires_in * 1000),
            needsReauth: false,
          },
        });
        return { token: payload.access_token, encryptedToken: encryptedAccessToken };
      },
      { timeout: 20000, maxWait: 10000 },
    );
    if ('error' in refreshed) throw this.reauthRequired();
    return refreshed;
  }

  private async markNeedsReauth(identityId: string, accessToken: string): Promise<void> {
    await this.prisma.authIdentity.updateMany({
      where: { id: identityId, accessToken },
      data: { needsReauth: true },
    });
  }

  private reauthRequired(): ConflictException {
    return new ConflictException({
      code: 'GITHUB_REAUTH_REQUIRED',
      message: 'Kết nối GitHub cần được xác thực lại. Dữ liệu KanbanGit của bạn vẫn an toàn.',
    });
  }

  /** Repository mà người dùng có quyền truy cập (lưu tạm 1 phút để đỡ gọi GitHub liên tục). */
  async listRepos(user: User, forceRefresh = false): Promise<GithubRepo[]> {
    const octokit = await this.client(user);
    const cached = this.repoCache.get(user.id);
    if (!forceRefresh && cached && cached.expiresAt > Date.now()) return cached.repos;

    const data = await octokit.paginate(octokit.rest.repos.listForAuthenticatedUser, {
      per_page: 100,
      sort: 'updated',
      affiliation: 'owner,collaborator,organization_member',
    });

    const repos: GithubRepo[] = data.map((repo) => ({
      id: repo.id,
      name: repo.name,
      owner: repo.owner.login,
      fullName: repo.full_name,
      description: repo.description ?? null,
      isPrivate: repo.private,
      openIssuesCount: repo.open_issues_count ?? 0,
      canManage: repo.permissions?.admin ?? false,
      ownerType: repo.owner.type,
    }));
    this.repoCache.set(user.id, { expiresAt: Date.now() + REPO_CACHE_MS, repos });
    return repos;
  }

  async createPersonalRepo(
    user: User,
    input: { name: string; description?: string; visibility: 'PUBLIC' | 'PRIVATE' },
  ): Promise<GithubRepo> {
    const { data } = await (
      await this.client(user)
    ).rest.repos.createForAuthenticatedUser({
      name: input.name,
      description: input.description,
      private: input.visibility === 'PRIVATE',
      has_issues: true,
    });
    this.repoCache.delete(user.id);
    return {
      id: data.id,
      name: data.name,
      owner: data.owner.login,
      fullName: data.full_name,
      description: data.description,
      isPrivate: data.private,
      openIssuesCount: data.open_issues_count,
      canManage: true,
      ownerType: data.owner.type,
    };
  }

  async listMembers(user: User, owner: string, repo: string): Promise<GithubMember[]> {
    const octokit = await this.client(user);
    const [collaborators, ownerResponse] = await Promise.all([
      octokit.paginate(octokit.rest.repos.listCollaborators, {
        owner,
        repo,
        affiliation: 'all',
        per_page: 100,
      }),
      octokit.rest.users.getByUsername({ username: owner }),
    ]);
    const members: GithubMember[] = collaborators.map((member) => ({
      githubUserId: BigInt(member.id),
      login: member.login,
      avatarUrl: member.avatar_url,
      githubPermission: member.permissions?.admin
        ? 'ADMIN'
        : member.permissions?.maintain
          ? 'MAINTAIN'
          : member.permissions?.push
            ? 'WRITE'
            : member.permissions?.triage
              ? 'TRIAGE'
              : member.permissions?.pull
                ? 'READ'
                : 'UNKNOWN',
    }));
    const account = ownerResponse.data;
    const ownerMember: GithubMember = {
      githubUserId: BigInt(account.id),
      login: account.login,
      avatarUrl: account.avatar_url,
      githubPermission: 'ADMIN',
    };
    return [
      ...members.filter((member) => member.githubUserId !== ownerMember.githubUserId),
      ownerMember,
    ];
  }

  private async invitationClient(user: User, project: Repository) {
    if (project.providerType !== 'GITHUB' || !project.owner || !project.githubId)
      throw new BadRequestException('Lời mời GitHub chỉ áp dụng cho Project GitHub đã kết nối');
    const client = await this.client(user);
    const { data } = await client.rest.repos.get({ owner: project.owner, repo: project.name });
    if (String(data.id) !== String(project.githubId) || data.owner.type !== 'User')
      throw new BadRequestException(
        'Repository GitHub không khớp Project hoặc không phải repository cá nhân',
      );
    if (!data.permissions?.admin)
      throw new ForbiddenException('Cần quyền quản trị repository trên GitHub để quản lý lời mời');
    return { client, owner: project.owner, repo: project.name };
  }

  async listRepositoryInvitations(user: User, project: Repository): Promise<GithubInvitation[]> {
    const { client, owner, repo } = await this.invitationClient(user, project);
    const rows = await client.paginate(client.rest.repos.listInvitations, {
      owner,
      repo,
      per_page: 100,
    });
    return rows.filter((row) => !row.expired).map(invitationView);
  }

  async inviteRepositoryCollaborator(
    user: User,
    project: Repository,
    username: string,
  ): Promise<GithubInviteResult> {
    const { client, owner, repo } = await this.invitationClient(user, project);
    const { data: target } = await client.rest.users.getByUsername({ username });
    if (target.type !== 'User')
      throw new BadRequestException('Chỉ có thể mời tài khoản GitHub cá nhân');
    // Never use addCollaborator to update the permissions of an existing collaborator.
    try {
      await client.rest.repos.checkCollaborator({ owner, repo, username: target.login });
      return { status: 'ALREADY_MEMBER', invitation: null };
    } catch (error) {
      if (!(error instanceof Error) || !('status' in error) || error.status !== 404) throw error;
    }
    const pending = await client.paginate(client.rest.repos.listInvitations, {
      owner,
      repo,
      per_page: 100,
    });
    const existing = pending.find((row) => !row.expired && row.invitee?.id === target.id);
    if (existing) return { status: 'INVITED', invitation: invitationView(existing) };
    const response = await client.rest.repos.addCollaborator({
      owner,
      repo,
      username: target.login,
    });
    return response.status === 201
      ? { status: 'INVITED', invitation: invitationView(response.data) }
      : { status: 'ALREADY_MEMBER', invitation: null };
  }

  async cancelRepositoryInvitation(user: User, project: Repository, invitationId: number) {
    const { client, owner, repo } = await this.invitationClient(user, project);
    const rows = await client.paginate(client.rest.repos.listInvitations, {
      owner,
      repo,
      per_page: 100,
    });
    if (!rows.some((row) => row.id === invitationId && !row.expired))
      throw new NotFoundException(
        'Lời mời không còn chờ xử lý trong repository này; hãy tải lại danh sách',
      );
    await client.rest.repos.deleteInvitation({ owner, repo, invitation_id: invitationId });
    return { id: invitationId };
  }

  /** Toàn bộ issue (đang mở và đã đóng) của repository, không gồm Pull Request. */
  async listIssues(user: User, owner: string, repo: string): Promise<GithubIssue[]> {
    const octokit = await this.client(user);
    const data = await octokit.paginate(octokit.rest.issues.listForRepo, {
      owner,
      repo,
      state: 'all',
      per_page: 100,
    });
    return data.filter((issue) => !issue.pull_request);
  }

  async createIssue(
    user: User,
    owner: string,
    repo: string,
    payload: { title: string; body?: string; labels?: string[]; assignees?: string[] },
  ): Promise<GithubIssue> {
    const { data } = await (
      await this.client(user)
    ).rest.issues.create({ owner, repo, ...payload });
    return data;
  }

  async getIssue(user: User, owner: string, repo: string, number: number): Promise<GithubIssue> {
    return (await (await this.client(user)).rest.issues.get({ owner, repo, issue_number: number }))
      .data;
  }

  async requireWrite(user: User, owner: string, repo: string) {
    const { data } = await (await this.client(user)).rest.repos.get({ owner, repo });
    if (!data.permissions?.push && !data.permissions?.admin && !data.permissions?.maintain)
      throw Object.assign(new Error('GitHub write permission required'), { status: 403 });
  }

  async getParent(
    user: User,
    owner: string,
    repo: string,
    issueNumber: number,
  ): Promise<GithubIssue | null> {
    try {
      return (
        await (
          await this.client(user)
        ).request('GET /repos/{owner}/{repo}/issues/{issue_number}/parent', {
          owner,
          repo,
          issue_number: issueNumber,
        })
      ).data as GithubIssue;
    } catch (error) {
      if ((error as { status?: number }).status === 404) return null;
      throw error;
    }
  }

  async setParent(
    user: User,
    owner: string,
    repo: string,
    child: GithubIssue,
    parentNumber: number | null,
  ) {
    const previous = await this.getParent(user, owner, repo, child.number);
    if ((previous?.number ?? null) === parentNumber) return;
    if (previous)
      await (
        await this.client(user)
      ).request('DELETE /repos/{owner}/{repo}/issues/{issue_number}/sub_issue', {
        owner,
        repo,
        issue_number: previous.number,
        sub_issue_id: child.id,
      });
    if (parentNumber !== null)
      await (
        await this.client(user)
      ).request('POST /repos/{owner}/{repo}/issues/{issue_number}/sub_issues', {
        owner,
        repo,
        issue_number: parentNumber,
        sub_issue_id: child.id,
      });
  }

  async updateIssue(
    user: User,
    owner: string,
    repo: string,
    issueNumber: number,
    payload: {
      title?: string;
      body?: string;
      labels?: string[];
      assignees?: string[];
      state?: 'open' | 'closed';
      state_reason?: 'completed' | 'reopened';
    },
  ): Promise<GithubIssue> {
    const { data } = await (
      await this.client(user)
    ).rest.issues.update({
      owner,
      repo,
      issue_number: issueNumber,
      ...payload,
    });
    return data;
  }

  /** Những người có thể được giao issue trong repository (chủ repo và các collaborator). */
  async listAssignees(
    user: User,
    owner: string,
    repo: string,
  ): Promise<Array<{ login: string; avatarUrl: string }>> {
    const octokit = await this.client(user);
    const users = await octokit.paginate(octokit.rest.issues.listAssignees, {
      owner,
      repo,
      per_page: 100,
    });
    return users.map((u) => ({ login: u.login, avatarUrl: u.avatar_url }));
  }

  /** Tạo các nhãn chuẩn (bug, enhancement, task) và nhãn "in progress" nếu repository chưa có. */
  async ensureLabels(user: User, owner: string, repo: string): Promise<void> {
    const octokit = await this.client(user);
    const existing = await octokit.paginate(octokit.rest.issues.listLabelsForRepo, {
      owner,
      repo,
      per_page: 100,
    });
    const existingNames = new Set(existing.map((label) => label.name.toLowerCase()));

    for (const label of [...STANDARD_LABELS, IN_PROGRESS_LABEL_DEFINITION]) {
      if (existingNames.has(label.name)) continue;
      await octokit.rest.issues.createLabel({ owner, repo, ...label });
      this.logger.log(`Đã tạo nhãn "${label.name}" cho ${owner}/${repo}`);
    }
  }

  /** Đăng ký webhook nhận sự kiện issue. Nếu đã có webhook cùng địa chỉ thì dùng lại. */
  async ensureWebhook(user: User, owner: string, repo: string): Promise<number> {
    const octokit = await this.client(user);
    const url = this.config.get('WEBHOOK_URL', { infer: true });
    const hooks = await octokit.paginate(octokit.rest.repos.listWebhooks, {
      owner,
      repo,
      per_page: 100,
    });
    const existing = hooks.find((hook) => hook.config.url === url);
    if (existing) return existing.id;

    const { data } = await octokit.rest.repos.createWebhook({
      owner,
      repo,
      events: ['issues'],
      active: true,
      config: {
        url,
        content_type: 'json',
        secret: this.config.get('GITHUB_WEBHOOK_SECRET', { infer: true }),
      },
    });
    return data.id;
  }
}
