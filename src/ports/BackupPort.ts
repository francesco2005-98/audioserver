/** Why a file is no backup this server can restore. */
export type BackupProblem = 'not-a-backup' | 'newer-version' | 'incomplete' | 'too-large';

export class BackupError extends Error {
  public constructor(
    public readonly problem: BackupProblem,
    /** The part that is missing or unusable, for the log. */
    public readonly part?: string,
  ) {
    super(part ? `${problem}: ${part}` : problem);
    this.name = 'BackupError';
  }
}

/** The largest backup file that is made or accepted. */
export const MAX_BACKUP_BYTES = 128 * 1024 * 1024;

/** A playlist as a backup keeps it, its entries in order. */
export interface PlaylistBackup {
  id: number;
  name: string;
  created_at: number;
  updated_at: number;
  items: Array<{
    audiopath: string;
    title: string | null;
    artist: string | null;
    album: string | null;
    duration: number | null;
    cover: string | null;
    rel_path: string | null;
  }>;
}

export interface BackupPort {
  /** Everything this server was told, as one file. It holds logins in a readable form. */
  create(): Promise<Buffer>;
  /**
   * Checks a backup and keeps it for the next start of the services, which puts it in place.
   * Throws a {@link BackupError} for anything that cannot be restored; nothing has changed then.
   */
  stage(file: Buffer): Promise<void>;
  /** Gives up a staged backup, when the restart that was to apply it did not happen. */
  discardStaged(): Promise<void>;
}
