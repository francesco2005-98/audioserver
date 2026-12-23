import { spawn } from 'node:child_process';

/** How long a killed command gets to clean up after itself before it is killed outright. */
const KILL_GRACE_MS = 5000;

/**
 * Runs a program to its end and rejects unless it exits with 0 in time.
 *
 * On a timeout the whole process group goes, since npm works through children, and the promise
 * settles only once they are gone: the caller rolls back files they might still be writing.
 */
export async function runCommand(
  command: string,
  args: string[],
  options: { cwd?: string; timeoutMs: number },
): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, {
      cwd: options.cwd,
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: true,
    });
    let stderr = '';
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;

    const killGroup = (signal: NodeJS.Signals): void => {
      if (proc.pid === undefined) return;
      try {
        process.kill(-proc.pid, signal);
      } catch {
        // Already gone.
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup('SIGTERM');
      killTimer = setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS);
    }, options.timeoutMs);

    proc.stderr?.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    proc.on('error', (error) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      reject(error);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (timedOut) {
        reject(new Error(`${command} did not finish within ${Math.round(options.timeoutMs / 1000)} seconds`));
      } else if (code !== 0) {
        reject(new Error(`${command} exited with code ${code}${stderr.trim() ? `: ${stderr.trim()}` : ''}`));
      } else {
        resolve();
      }
    });
  });
}
