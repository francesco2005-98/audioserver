/**
 * Where the catalogue provider gets a fresh Tidal token from.
 *
 * The refresh token belongs to the stream service, which renews and persists it; the
 * provider is built with only an access token, and that one dies within a day. This is the
 * hand-over between the two: the stream service registers how to renew, the provider asks
 * when Tidal answers 401.
 */
export type TidalTokenRenewer = (
  providerId: string,
  staleToken: string,
) => Promise<string | null>;

let renewer: TidalTokenRenewer | null = null;

export function registerTidalTokenRenewer(next: TidalTokenRenewer | null): void {
  renewer = next;
}

export async function renewTidalToken(
  providerId: string,
  staleToken: string,
): Promise<string | null> {
  return renewer ? renewer(providerId, staleToken) : null;
}
