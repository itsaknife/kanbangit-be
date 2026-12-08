import 'reflect-metadata';

import { plainToInstance } from 'class-transformer';

import { validate } from 'class-validator';

import { describe, expect, it } from 'vitest';

import {
  AcceptProjectInvitationDto,
  AddProjectMemberDto,
  InviteProjectMemberDto,
  SearchProjectUsersDto,
} from '../dto/project-members.dto.js';

describe('project member API validation', () => {
  it('requires a scoped project and a bounded search term', async () => {
    expect(
      await validate(plainToInstance(SearchProjectUsersDto, { q: 'person' })),
    ).not.toHaveLength(0);
    expect(
      await validate(
        plainToInstance(SearchProjectUsersDto, {
          projectId: 'dca9da94-43c5-4e9d-a1eb-e527bd086057',
          q: 'a',
        }),
      ),
    ).not.toHaveLength(0);
    const query = plainToInstance(SearchProjectUsersDto, {
      projectId: 'dca9da94-43c5-4e9d-a1eb-e527bd086057',
      q: ' person ',
    });
    expect(await validate(query)).toHaveLength(0);
    expect(query.q).toBe('person');
  });
  it('requires a UUID user ID', async () => {
    expect(
      await validate(plainToInstance(AddProjectMemberDto, { userId: 'not-an-id' })),
    ).not.toHaveLength(0);
  });
  it('trims invitation email without changing its exact case', async () => {
    const dto = plainToInstance(InviteProjectMemberDto, { email: ' Person@example.test ' });
    expect(await validate(dto)).toHaveLength(0);
    expect(dto.email).toBe('Person@example.test');
    expect(
      await validate(plainToInstance(InviteProjectMemberDto, { email: 'invalid' })),
    ).not.toHaveLength(0);
  });
  it.each([undefined, '', 'a'.repeat(63), 'A'.repeat(64), 'g'.repeat(64)])(
    'rejects invalid acceptance token %s',
    async (token) => {
      expect(
        await validate(plainToInstance(AcceptProjectInvitationDto, { token })),
      ).not.toHaveLength(0);
    },
  );
  it('accepts a 256-bit lowercase hexadecimal token', async () => {
    expect(
      await validate(plainToInstance(AcceptProjectInvitationDto, { token: 'ab'.repeat(32) })),
    ).toHaveLength(0);
  });
});
