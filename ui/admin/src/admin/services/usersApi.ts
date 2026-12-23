import { API_BASE } from '../config/apiConfig';
import { requestJson } from './http';

/** An account of this server. The server never sends a password back. */
export type ServerUser = {
  username: string;
  admin: boolean;
  /** `loxone` for an account that came from a Miniserver login. */
  source: 'local' | 'loxone';
};

/** What the server accepts as a name, checked here first so the form can say so. */
export const USERNAME_PATTERN = /^[A-Za-z0-9._@-]{1,64}$/;
export const MAX_PASSWORD_LENGTH = 128;

type UsersResponse = { users: ServerUser[] };

export async function listServerUsers(): Promise<ServerUser[]> {
  const { users } = await requestJson<UsersResponse>(`${API_BASE}/users`, {
    errorMessage: 'Failed to load users',
  });
  return users;
}

/** Creates the account, or changes it when it exists. Without a password the stored one stays. */
export async function saveServerUser(user: {
  username: string;
  admin: boolean;
  password?: string;
}): Promise<ServerUser[]> {
  const { users } = await requestJson<UsersResponse>(`${API_BASE}/users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(user),
    errorMessage: 'Failed to save user',
  });
  return users;
}

export async function deleteServerUser(username: string): Promise<ServerUser[]> {
  const { users } = await requestJson<UsersResponse>(
    `${API_BASE}/users/${encodeURIComponent(username)}`,
    { method: 'DELETE', errorMessage: 'Failed to delete user' },
  );
  return users;
}
