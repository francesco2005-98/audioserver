import { assertSupportedNodeVersion } from '@/shared/utils/nodeVersion';
import { createLogger } from '@/shared/logging/logger';
import { createRuntime } from '@/runtime/bootstrap';
import { registerShutdownHandlers } from '@/runtime/shutdown';

assertSupportedNodeVersion();

const runtime = createRuntime();

// Before the start, which can take a minute: without the handlers a stop in that time kills the
// process mid-write, and a stray rejection from one provider ends the whole server.
registerShutdownHandlers(runtime);

runtime
  .start()
  .catch((error) => {
    const log = createLogger('Server');
    const message = error instanceof Error ? error.message : String(error);
    log.error('fatal bootstrap error', { message });
    process.exitCode = 1;
  });
