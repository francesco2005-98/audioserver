import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ComponentLogger } from '@/shared/logging/logger';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { AdminSessionStore } from '@/adapters/http/adminApi/auth/adminSessionStore';
import type { Route } from '@/adapters/http/adminApi/routeTypes';
import { listUsers, removeUser, saveUser } from '@/application/auth/localUsers';

const MAX_CREDENTIAL_LENGTH = 128;
const USERNAME_PATTERN = /^[A-Za-z0-9._@-]{1,64}$/;

export type UsersHandlerDeps = {
  log: ComponentLogger;
  configPort: ConfigPort;
  /** Ends a user's admin sessions once their access or password changed. */
  sessionStore?: Pick<AdminSessionStore, 'revokeUser'>;
  readJsonBody: (req: IncomingMessage, res: ServerResponse, maxBytes?: number) => Promise<unknown>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
};

/**
 * Admin API for the server's own accounts.
 *
 * These accounts back both the admin UI and the Subsonic API, so this is the one
 * place to add someone. `admin: true` grants configuration access; without it an
 * account can stream but not log into the admin UI — which is what a household
 * member should get.
 *
 * Passwords are never returned. They are stored encrypted but recoverable (Subsonic's
 * salted-token login needs the original, see {@link UserAccount}), so not echoing them
 * back keeps them out of browser caches, logs and screenshots.
 */
export function buildUsersRoutes(deps: UsersHandlerDeps): Route[] {
  return [
    {
      method: 'GET',
      pattern: /^\/users$/,
      handler: (_req, res) => handleList(res, deps),
    },
    {
      method: 'POST',
      pattern: /^\/users$/,
      handler: async (req, res) => handleUpsert(req, res, deps),
    },
    {
      method: 'DELETE',
      pattern: /^\/users\/([^/]+)$/,
      handler: async (_req, res, match) =>
        handleDelete(decodeURIComponent(match[1] ?? ''), res, deps),
    },
  ];
}

function handleList(res: ServerResponse, deps: UsersHandlerDeps): void {
  deps.sendJson(res, 200, { users: listUsers(deps.configPort) });
}

type UpsertBody = {
  username?: string;
  /** Omit on an update to keep the stored password. */
  password?: string;
  admin?: boolean;
  label?: string;
};

async function handleUpsert(
  req: IncomingMessage,
  res: ServerResponse,
  deps: UsersHandlerDeps,
): Promise<void> {
  const body = (await deps.readJsonBody(req, res)) as UpsertBody | null;
  if (res.writableEnded) {
    return;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    deps.sendJson(res, 400, { error: 'invalid-user-payload' });
    return;
  }

  const username = typeof body.username === 'string' ? body.username.trim() : '';
  if (!USERNAME_PATTERN.test(username)) {
    // Constrained because the name travels in URLs and Subsonic query strings.
    deps.sendJson(res, 400, { error: 'invalid-username' });
    return;
  }

  const existing = (deps.configPort.getConfig().system?.users ?? []).find(
    (user) => user?.username?.trim() === username,
  );
  if (typeof body.password === 'string' && body.password.length > MAX_CREDENTIAL_LENGTH) {
    deps.sendJson(res, 400, { error: 'credential-too-long', max: MAX_CREDENTIAL_LENGTH });
    return;
  }
  if (body.password === '' || (typeof body.password !== 'string' && !existing?.password)) {
    deps.sendJson(res, 400, { error: 'password-required' });
    return;
  }
  if (body.admin === false && isLastAdmin(deps.configPort, username)) {
    refuseLastAdmin(res, deps);
    return;
  }

  await saveUser(deps.configPort, {
    username,
    ...(typeof body.password === 'string' ? { password: body.password } : {}),
    ...(typeof body.admin === 'boolean' ? { admin: body.admin } : {}),
    ...(typeof body.label === 'string' ? { label: body.label.trim() } : {}),
    // Editing an entry by hand makes it locally managed, so a later Loxone
    // login will not overwrite it.
    source: 'local',
  });

  if (typeof body.password === 'string') {
    // Whoever changes their own password keeps the session they did it with.
    deps.sessionStore?.revokeUser(username, req);
  } else if (body.admin === false) {
    deps.sessionStore?.revokeUser(username);
  }

  deps.log.info('user saved', { username });
  handleList(res, deps);
}

async function handleDelete(
  username: string,
  res: ServerResponse,
  deps: UsersHandlerDeps,
): Promise<void> {
  const wanted = username.trim();
  const users = deps.configPort.getConfig().system?.users ?? [];
  if (!users.some((user) => user?.username?.trim() === wanted)) {
    deps.sendJson(res, 404, { error: 'unknown-user' });
    return;
  }

  if (isLastAdmin(deps.configPort, wanted)) {
    refuseLastAdmin(res, deps);
    return;
  }

  await removeUser(deps.configPort, wanted);
  deps.sessionStore?.revokeUser(wanted);
  deps.log.info('user removed', { username: wanted });
  handleList(res, deps);
}

/**
 * Whether this account is the only admin left.
 *
 * The admin API asks for a login only while an admin account exists, so losing the last one does
 * not lock the operator out: it opens the whole API, first-run setup included, to everyone on the
 * network. A Miniserver pairing does not change that, so it is no exception.
 */
function isLastAdmin(configPort: ConfigPort, username: string): boolean {
  const admins = listUsers(configPort).filter((user) => user.admin);
  return admins.length === 1 && admins[0]?.username === username;
}

function refuseLastAdmin(res: ServerResponse, deps: UsersHandlerDeps): void {
  deps.sendJson(res, 409, {
    error: 'last-admin',
    message: 'This is the only admin account. Create another admin first.',
  });
}
