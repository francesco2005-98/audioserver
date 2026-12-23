import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createLogger } from '@/shared/logging/logger';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { ContentManager } from '@/adapters/content/contentManager';
import { getMimeType } from '@/adapters/http/utils/mimeTypes';
import {
  DAV_ROOT,
  davRelativePath,
  encodeDavHref,
  isJunkName,
  isProtectedPath,
  normalizeIncomingPath,
  resolveDavTarget,
} from '@/adapters/webdav/davPaths';
import { WebdavAuthenticator } from '@/adapters/webdav/webdavAuthenticator';
import { buildLockResponse, buildMultiStatus, type DavResource } from '@/adapters/webdav/propfindResponse';

/** Lock lifetime handed back to clients. Nothing enforces it — see handleLock. */
const LOCK_TIMEOUT_SECONDS = 3600;

/** Cap on a single uploaded file, mirroring the intent of the upload endpoint's limit. */
const MAX_PUT_BYTES = 2 * 1024 * 1024 * 1024;

/** Whether `candidate` is `parent` itself or lies below it. */
function isWithin(parent: string, candidate: string): boolean {
  return candidate === parent || candidate.startsWith(`${parent}${path.sep}`);
}

/** A path as a case-insensitive, normalizing filesystem would compare it. */
function foldName(value: string): string {
  return value.normalize('NFC').toLowerCase();
}

export type WebdavServerDeps = {
  configPort: ConfigPort;
  contentManager: ContentManager;
  /** Directory the share exposes — the local library folder. */
  baseDir: string;
  /**
   * Where {@link baseDir} sits relative to the music dir, because the library
   * index keys tracks from there ('local'). Paths crossing into the indexer get
   * this put back in front; see {@link toLibraryPath}.
   */
  storagePrefix: string;
};

/**
 * WebDAV share over the music library.
 *
 * Exists because the JSON upload endpoint is a poor fit for real libraries: it
 * base64s a whole file into a request body, handles one file per call, and has no
 * notion of folders. Mounting the library as a network drive lets people drag an
 * album in with the tools they already use.
 *
 * Writes are indexed incrementally (`contentManager.syncLibraryPath`) rather than
 * by full rescan — copying an album is a burst of PUTs, and a rescan per file would
 * both re-read the entire library each time and get dropped by the scan guard.
 *
 * Class 2 (LOCK/UNLOCK) is advertised, but only nominally — see {@link handleLock}.
 */
export class WebdavServer {
  private readonly log = createLogger('WebDAV', 'Server');
  private readonly auth: WebdavAuthenticator;
  private readonly baseDir: string;
  private readonly contentManager: ContentManager;
  private readonly configPort: ConfigPort;
  private readonly storagePrefix: string;

  constructor(deps: WebdavServerDeps) {
    this.auth = new WebdavAuthenticator(deps.configPort);
    this.baseDir = deps.baseDir;
    this.contentManager = deps.contentManager;
    this.configPort = deps.configPort;
    this.storagePrefix = deps.storagePrefix.replace(/^\/+|\/+$/g, '');
  }

  /**
   * Share-relative path → the path the library index uses.
   *
   * The share is rooted at the local library folder so a client lands directly in
   * the music, but the index keys everything from the music dir above it. Every
   * path handed to the indexer goes through here.
   */
  private toLibraryPath(relative: string): string {
    return this.storagePrefix ? `${this.storagePrefix}/${relative}` : relative;
  }

  public matches(pathname: string): boolean {
    return pathname === DAV_ROOT || pathname.startsWith(`${DAV_ROOT}/`);
  }

  /**
   * Streams one file into the library, creating parent folders as needed.
   *
   * Shared with the admin UI's drop zone so both routes write identically: same
   * non-mangling path handling, same streaming write, same incremental index.
   * Previously the drop zone had its own base64-JSON endpoint that rewrote every
   * non-ASCII character to '_', so the same album arrived under a different name
   * depending on how it was added.
   *
   * Callers are responsible for authenticating; this does no auth of its own and
   * works regardless of whether the WebDAV protocol endpoint is enabled.
   */
  public async writeFile(
    req: IncomingMessage,
    res: ServerResponse,
    relativePath: string,
    relocate?: (writtenRelative: string, libraryPath: string) => Promise<string>,
  ): Promise<void> {
    const relative = normalizeIncomingPath(relativePath);
    if (!relative || isProtectedPath(relative)) {
      this.sendStatus(res, 403);
      return;
    }
    const target = resolveDavTarget(this.baseDir, relative);
    if (!target) {
      this.log.warn('blocked upload path traversal', { relativePath });
      this.sendStatus(res, 403);
      return;
    }
    // Unlike a WebDAV client, the browser never issues MKCOL first.
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await this.handlePut(req, res, relative, target, relocate);
  }

  /**
   * Off unless explicitly switched on. This is a writable network share over the
   * music folder, so it stays opt-in rather than appearing by default.
   */
  private get enabled(): boolean {
    return this.configPort.getConfig().content?.webdav?.enabled === true;
  }

  public async handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();

    if (!this.enabled) {
      res.writeHead(404, { 'Content-Length': '0' });
      res.end();
      return;
    }

    // OPTIONS must answer unauthenticated: clients probe for DAV support before
    // they have anywhere to put credentials, and a 401 here reads as "not WebDAV".
    if (method === 'OPTIONS') {
      this.handleOptions(res);
      return;
    }

    if (this.auth.unconfigured) {
      // No local account exists yet, so there is no credential that could work.
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('WebDAV unavailable until an admin account exists');
      return;
    }

    const user = this.auth.authenticate(req);
    if (!user) {
      res.writeHead(401, this.auth.challenge());
      res.end();
      return;
    }

    // From the URL as it was sent: the gateway hands over a path it has already decoded, and
    // decoding that again turns a file called `100%.mp3` into a malformed escape.
    const relative = davRelativePath((req.url ?? '').split('?')[0] || pathname);
    if (relative === null) {
      this.sendStatus(res, 403);
      return;
    }
    // The index database lives in this directory; it is not part of the share.
    if (relative && isProtectedPath(relative)) {
      this.sendStatus(res, 403);
      return;
    }
    const target = resolveDavTarget(this.baseDir, relative);
    if (!target) {
      this.log.warn('blocked webdav path traversal', { pathname });
      this.sendStatus(res, 403);
      return;
    }

    try {
      switch (method) {
        case 'PROPFIND':
          await this.handlePropfind(req, res, relative, target);
          return;
        case 'GET':
        case 'HEAD':
          await this.handleGet(req, res, target, method === 'HEAD');
          return;
        case 'PUT':
          await this.handlePut(req, res, relative, target);
          return;
        case 'MKCOL':
          await this.handleMkcol(res, target);
          return;
        case 'DELETE':
          await this.handleDelete(res, relative, target);
          return;
        case 'MOVE':
        case 'COPY':
          await this.handleMoveOrCopy(req, res, relative, target, method === 'COPY');
          return;
        case 'LOCK':
          this.handleLock(res, relative);
          return;
        case 'UNLOCK':
          this.sendStatus(res, 204);
          return;
        case 'PROPPATCH':
          // Property writes are not supported, but failing outright makes Finder
          // abort a copy. Report each requested property as forbidden instead.
          res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
          res.end(buildMultiStatus([]));
          return;
        default:
          this.sendStatus(res, 405);
          return;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log.warn('webdav request failed', { method, pathname, message });
      if (!res.headersSent) {
        this.sendStatus(res, 500);
      } else {
        res.end();
      }
    }
  }

  private handleOptions(res: ServerResponse): void {
    res.writeHead(200, {
      // '2' claims lock support; Finder mounts class-1 shares read-only.
      DAV: '1, 2',
      Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, MOVE, COPY, LOCK, UNLOCK',
      'MS-Author-Via': 'DAV',
      'Content-Length': '0',
    });
    res.end();
  }

  private async handlePropfind(
    req: IncomingMessage,
    res: ServerResponse,
    relative: string,
    target: string,
  ): Promise<void> {
    // Body may carry a <prop> selection; we always return the same fixed set, so
    // it only needs draining to free the socket.
    await this.drain(req);

    let stat: fs.Stats;
    try {
      stat = await fsp.stat(target);
    } catch {
      this.sendStatus(res, 404);
      return;
    }

    // Depth: 0 = this resource, 1 = this plus children. 'infinity' is refused
    // because a deep library would generate an enormous response.
    const depthHeader = String(req.headers.depth ?? '1').toLowerCase();
    if (depthHeader === 'infinity') {
      res.writeHead(403, { 'Content-Type': 'application/xml; charset=utf-8' });
      res.end(
        '<?xml version="1.0" encoding="utf-8"?><D:error xmlns:D="DAV:"><D:propfind-finite-depth/></D:error>',
      );
      return;
    }

    const resources: DavResource[] = [this.toResource(relative, path.basename(target) || 'dav', stat)];

    if (depthHeader === '1' && stat.isDirectory()) {
      const entries = await fsp.readdir(target, { withFileTypes: true });
      for (const entry of entries) {
        const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
        if (isJunkName(entry.name) || isProtectedPath(childRelative)) {
          continue;
        }
        try {
          const childStat = await fsp.stat(path.join(target, entry.name));
          resources.push(this.toResource(childRelative, entry.name, childStat));
        } catch {
          // Vanished between readdir and stat; just leave it out.
        }
      }
    }

    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(buildMultiStatus(resources));
  }

  private toResource(relative: string, name: string, stat: fs.Stats): DavResource {
    return {
      relative,
      name,
      isDirectory: stat.isDirectory(),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      contentType: stat.isDirectory() ? undefined : getMimeType(name),
    };
  }

  private async handleGet(
    req: IncomingMessage,
    res: ServerResponse,
    target: string,
    headOnly: boolean,
  ): Promise<void> {
    let stat: fs.Stats;
    try {
      stat = await fsp.stat(target);
    } catch {
      this.sendStatus(res, 404);
      return;
    }
    if (stat.isDirectory()) {
      // A browser hitting a collection gets no body; clients use PROPFIND.
      this.sendStatus(res, 405);
      return;
    }

    const rangeHeader = req.headers.range;
    const match = rangeHeader ? /^bytes=(\d*)-(\d*)$/.exec(rangeHeader) : null;

    if (match && (match[1] || match[2])) {
      // `-500` is the last 500 bytes, and an end beyond the file means its last byte.
      const start = match[1] ? Number(match[1]) : Math.max(0, stat.size - Number(match[2]));
      const end = match[1] && match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
      if (start > end || start >= stat.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        'Content-Type': getMimeType(target),
        'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
      });
      if (headOnly) {
        res.end();
        return;
      }
      await this.sendFile(target, res, { start, end });
      return;
    }

    res.writeHead(200, {
      'Content-Type': getMimeType(target),
      'Content-Length': stat.size,
      'Accept-Ranges': 'bytes',
      'Last-Modified': new Date(stat.mtimeMs).toUTCString(),
    });
    if (headOnly) {
      res.end();
      return;
    }
    await this.sendFile(target, res);
  }

  /**
   * Streams a file out. Not a bare `pipe`: that leaves the read stream without an error handler, so
   * a file that cannot be opened took the process down, and a client hanging up kept it open.
   */
  private async sendFile(
    target: string,
    res: ServerResponse,
    range?: { start: number; end: number },
  ): Promise<void> {
    try {
      await pipeline(fs.createReadStream(target, range), res);
    } catch (error) {
      // The headers are out, so the only honest answer left is the cut connection pipeline made.
      const message = error instanceof Error ? error.message : String(error);
      this.log.debug('webdav download ended early', { target, message });
    }
  }

  private async handlePut(
    req: IncomingMessage,
    res: ServerResponse,
    relative: string,
    target: string,
    /**
     * Optional final placement, applied after the bytes land but before the file
     * is indexed. Used by the admin upload to file a loose track under its tags;
     * WebDAV clients pass nothing and keep the path they chose.
     *
     * Receives and returns *share-relative* paths. The library-relative form the
     * indexer wants is derived here, so callers never juggle both.
     */
    relocate?: (writtenRelative: string, libraryPath: string) => Promise<string>,
  ): Promise<void> {
    if (!relative) {
      this.sendStatus(res, 403);
      return;
    }
    const name = path.basename(target);

    // Desktop clients write sidecar files everywhere. Accept them so the copy
    // doesn't error, but never let them reach the disk or the index.
    if (isJunkName(name)) {
      await this.drain(req);
      this.sendStatus(res, 201);
      return;
    }

    // The parent must already exist — clients MKCOL first, and auto-creating it
    // would turn a typo'd path into a new folder tree.
    try {
      const parentStat = await fsp.stat(path.dirname(target));
      if (!parentStat.isDirectory()) {
        this.sendStatus(res, 409);
        return;
      }
    } catch {
      this.sendStatus(res, 409);
      return;
    }

    const existing = await fsp.stat(target).catch(() => null);
    if (existing?.isDirectory()) {
      // Refused before the upload rather than by the rename after it.
      this.sendStatus(res, 405);
      return;
    }
    const existed = existing !== null;

    if (Number(req.headers['content-length']) > MAX_PUT_BYTES) {
      // Said up front, while there is still a connection to say it on.
      res.writeHead(413, { 'Content-Length': '0', Connection: 'close' });
      res.end();
      return;
    }

    // Write to a temp file next to the target, then rename. A half-written file
    // under its real name would otherwise be indexed mid-copy.
    const tempPath = this.stagingPath(target);
    let written = 0;
    let tooLarge = false;

    try {
      const meter = new Transform({
        transform: (chunk: Buffer, _encoding, done) => {
          written += chunk.length;
          tooLarge = written > MAX_PUT_BYTES;
          done(tooLarge ? new Error('payload-too-large') : null, chunk);
        },
      });
      // Settles whichever end goes first, and closes the file when a client disappears mid-upload.
      await pipeline(req, meter, fs.createWriteStream(tempPath));

      await fsp.rename(tempPath, target);
    } catch (error) {
      await fsp.rm(tempPath, { force: true }).catch(() => undefined);
      if (tooLarge) {
        this.sendStatus(res, 413);
        return;
      }
      throw error;
    }

    let finalRelative = relative;
    if (relocate) {
      try {
        const moved = await relocate(relative, this.toLibraryPath(relative));
        if (moved && moved !== relative) {
          const movedTarget = resolveDavTarget(this.baseDir, moved);
          // Never overwrite a track that is already filed there — the upload
          // simply stays where it was written rather than replacing it.
          if (movedTarget && !(await this.exists(movedTarget))) {
            await fsp.mkdir(path.dirname(movedTarget), { recursive: true });
            await fsp.rename(target, movedTarget);
            finalRelative = moved;
          }
        }
      } catch (error) {
        // Filing is a convenience; a failure must not lose the upload.
        const message = error instanceof Error ? error.message : String(error);
        this.log.debug('upload relocation skipped', { relative, message });
      }
    }

    // Index just this path once the write burst settles.
    this.contentManager.syncLibraryPath(this.toLibraryPath(finalRelative));
    this.log.debug('webdav put', { relative: finalRelative, bytes: written });
    this.sendStatus(res, existed ? 204 : 201);
  }

  private async handleMkcol(res: ServerResponse, target: string): Promise<void> {
    if (await this.exists(target)) {
      this.sendStatus(res, 405);
      return;
    }
    try {
      // Non-recursive on purpose: MKCOL against a missing parent is a 409.
      await fsp.mkdir(target);
    } catch {
      this.sendStatus(res, 409);
      return;
    }
    this.sendStatus(res, 201);
  }

  private async handleDelete(
    res: ServerResponse,
    relative: string,
    target: string,
  ): Promise<void> {
    if (!relative) {
      // Never let a client delete the share root itself.
      this.sendStatus(res, 403);
      return;
    }

    let stat: fs.Stats;
    try {
      stat = await fsp.stat(target);
    } catch {
      this.sendStatus(res, 404);
      return;
    }

    // Collect the audio paths first — after the unlink there is nothing to walk,
    // and the index still holds rows for every one of them.
    const removed = stat.isDirectory() ? await this.collectFiles(relative, target) : [relative];

    await fsp.rm(target, { recursive: true, force: true });
    for (const removedPath of removed) {
      this.contentManager.syncLibraryPath(this.toLibraryPath(removedPath));
    }
    this.sendStatus(res, 204);
  }

  private async handleMoveOrCopy(
    req: IncomingMessage,
    res: ServerResponse,
    relative: string,
    target: string,
    isCopy: boolean,
  ): Promise<void> {
    const destinationHeader = req.headers.destination;
    if (typeof destinationHeader !== 'string' || !destinationHeader) {
      this.sendStatus(res, 400);
      return;
    }

    // Destination is an absolute URL; only its path matters to us.
    let destPathname: string;
    try {
      destPathname = new URL(destinationHeader, 'http://localhost').pathname;
    } catch {
      this.sendStatus(res, 400);
      return;
    }

    const destRelative = davRelativePath(destPathname);
    if (destRelative === null || !destRelative || isProtectedPath(destRelative)) {
      this.sendStatus(res, 403);
      return;
    }
    const destTarget = resolveDavTarget(this.baseDir, destRelative);
    if (!destTarget) {
      this.sendStatus(res, 403);
      return;
    }

    if (!(await this.exists(target))) {
      this.sendStatus(res, 404);
      return;
    }

    // Replacing a path with itself, with something inside it, or with the folder it lives in
    // starts by removing the source. This also covers moving the share root.
    if (isWithin(target, destTarget) || isWithin(destTarget, target)) {
      this.sendStatus(res, 403);
      return;
    }

    // As with PUT: a missing parent is the client's to create.
    const destParent = await fsp.stat(path.dirname(destTarget)).catch(() => null);
    if (!destParent?.isDirectory()) {
      this.sendStatus(res, 409);
      return;
    }

    const sourceStat = await fsp.stat(target);
    const destBefore = await fsp.stat(destTarget).catch(() => null);
    // On a case-insensitive disk `album` -> `Album` finds its own source at the destination.
    const sameEntry =
      destBefore !== null &&
      destBefore.ino === sourceStat.ino &&
      destBefore.dev === sourceStat.dev &&
      foldName(target) === foldName(destTarget);
    if (sameEntry && isCopy) {
      this.sendStatus(res, 403);
      return;
    }
    const destExisted = destBefore !== null && !sameEntry;
    // Overwrite defaults to 'T'; an explicit 'F' means don't clobber.
    if (destExisted && String(req.headers.overwrite ?? 'T').toUpperCase() === 'F') {
      this.sendStatus(res, 412);
      return;
    }

    const sourceFiles = sourceStat.isDirectory()
      ? await this.collectFiles(relative, target)
      : [relative];

    // What is about to be replaced is still in the index, under names the new folder may not have.
    const replacedFiles = destBefore?.isDirectory() && !sameEntry
      ? await this.collectFiles(destRelative, destTarget)
      : [];

    if (isCopy) {
      // Copied aside first, so a copy that fails half way has not cost the destination.
      const staged = this.stagingPath(destTarget);
      try {
        await fsp.cp(target, staged, { recursive: true });
        await this.replaceEntry(staged, destTarget, destExisted);
      } catch (error) {
        await fsp.rm(staged, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    } else {
      await this.replaceEntry(target, destTarget, destExisted);
    }

    // A move invalidates the old paths; both operations create new ones.
    for (const stalePath of isCopy ? replacedFiles : [...sourceFiles, ...replacedFiles]) {
      this.contentManager.syncLibraryPath(this.toLibraryPath(stalePath));
    }
    const destStat = await fsp.stat(destTarget);
    const destFiles = destStat.isDirectory()
      ? await this.collectFiles(destRelative, destTarget)
      : [destRelative];
    for (const destFile of destFiles) {
      this.contentManager.syncLibraryPath(this.toLibraryPath(destFile));
    }

    this.sendStatus(res, destExisted ? 204 : 201);
  }

  /** A name next to `target` that is short whatever the target is called, on the same filesystem. */
  private stagingPath(target: string): string {
    return path.join(path.dirname(target), `.dav-${randomUUID()}.part`);
  }

  /** Puts `source` at `dest`, giving back what was there if that turns out not to be possible. */
  private async replaceEntry(source: string, dest: string, destExists: boolean): Promise<void> {
    if (!destExists) {
      await fsp.rename(source, dest);
      return;
    }
    const previous = this.stagingPath(dest);
    await fsp.rename(dest, previous);
    try {
      await fsp.rename(source, dest);
    } catch (error) {
      await fsp.rename(previous, dest);
      throw error;
    }
    await fsp.rm(previous, { recursive: true, force: true });
  }

  /**
   * Issues a lock token without actually locking anything.
   *
   * macOS Finder mounts a share read-only unless the server advertises class 2,
   * and it takes a lock before every write. Real locking would need shared state
   * with a timeout reaper; for a single-user music share the contention it guards
   * against does not meaningfully exist. So the token is well-formed and always
   * granted — enough for Finder to proceed, honest about enforcing nothing.
   */
  private handleLock(res: ServerResponse, relative: string): void {
    const token = `opaquelocktoken:${randomUUID()}`;
    res.writeHead(200, {
      'Content-Type': 'application/xml; charset=utf-8',
      'Lock-Token': `<${token}>`,
    });
    res.end(buildLockResponse(token, encodeDavHref(relative), LOCK_TIMEOUT_SECONDS));
  }

  /** Every file below a directory, as share-relative paths. */
  private async collectFiles(relative: string, absolute: string): Promise<string[]> {
    const found: string[] = [];
    const walk = async (rel: string, abs: string): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(abs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          await walk(childRel, path.join(abs, entry.name));
        } else if (entry.isFile()) {
          found.push(childRel);
        }
      }
    };
    await walk(relative, absolute);
    return found;
  }

  private async exists(target: string): Promise<boolean> {
    try {
      await fsp.stat(target);
      return true;
    } catch {
      return false;
    }
  }

  /** Consumes a request body we don't need, so the connection can be reused. */
  private async drain(req: IncomingMessage): Promise<void> {
    if (req.method === 'GET' || req.method === 'HEAD') {
      return;
    }
    await new Promise<void>((resolve) => {
      req.on('data', () => undefined);
      req.on('end', resolve);
      req.on('error', () => resolve());
      // A client that hung up before the listeners were on emits nothing else any more.
      req.on('close', () => resolve());
      if (req.destroyed) {
        resolve();
      }
    });
  }

  private sendStatus(res: ServerResponse, status: number): void {
    res.writeHead(status, { 'Content-Length': '0' });
    res.end();
  }
}
