import { buildResponse } from '@/adapters/loxone/commands/responses';
import { loxonePairingMonitor } from '@/adapters/loxone/pairingMonitor';
import type { HandlerFn } from '@/adapters/loxone/commands/types';

/**
 * Returns a handler that explicitly reports "not implemented" for a command.
 *
 * It also shows up in the Loxone window: what these commands carry is not documented,
 * and seeing one arrive is the only way to learn it.
 */
export function createPlaceholderHandler(name: string): HandlerFn {
  return (command) => {
    loxonePairingMonitor.unhandled(command);
    return buildResponse(command, name, { error: 'not-implemented' });
  };
}
