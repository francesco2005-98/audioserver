import type { AirplayDeviceDescriptor } from '@/ports/OutputDiscoveryPort';
import { airplayModelFromTxt, isOwnAirplayModel } from '@/domain/outputs/airplayIdentity';
import Bonjour from 'bonjour-service';
import { createLogger } from '@/shared/logging/logger';

const log = createLogger('Transport', 'AirPlayDiscovery');

export async function discoverAirplayDevices(timeoutMs = 5000): Promise<AirplayDeviceDescriptor[]> {
  const bonjour = new Bonjour({}, (error: unknown) => {
    // Without a callback the library throws a failed answer from inside a socket callback.
    log.debug('mdns response failed', {
      message: error instanceof Error ? error.message : String(error),
    });
  });
  const services = new Map<string, AirplayDeviceDescriptor>();
  const browsers: Array<ReturnType<Bonjour['find']>> = [];

  const close = (): void => {
    browsers.forEach((browser) => {
      try {
        browser.stop();
      } catch {
        /* noop */
      }
    });
    try {
      bonjour.destroy();
    } catch {
      /* noop */
    }
  };

  return new Promise<AirplayDeviceDescriptor[]>((resolve) => {
    // Declared before finish(), which runs without a timer when browsing cannot start at all.
    let timer: NodeJS.Timeout | null = null;
    const finish = (): void => {
      if (timer) clearTimeout(timer);
      close();
      const entries = Array.from(services.values());
      entries.sort((a, b) => a.name.localeCompare(b.name));
      resolve(entries);
    };

    const handleService = (service: any, advertisedProtocol: 'airplay' | 'raop'): void => {
      const txt = service.txt as Record<string, unknown> | undefined;
      if (isOwnAirplayModel(airplayModelFromTxt(txt))) {
        return;
      }
      const protocol =
        advertisedProtocol === 'airplay' && !airplayTxtSuggestsAirPlay2(txt)
          ? 'raop'
          : advertisedProtocol;
      const addresses = Array.isArray(service.addresses)
        ? (service.addresses as string[])
        : [];
      const ipv4 = addresses.find((addr) => addr && addr.includes('.')) ?? addresses[0];
      const hostFromName = typeof service.host === 'string' && service.host ? service.host : service.name;
      const host = hostFromName || ipv4 || service.fqdn || '';
      const port =
        typeof service.port === 'number' && service.port > 0
          ? service.port
          : advertisedProtocol === 'airplay'
            ? 7000
            : 5000;
      const keyBase = (ipv4 || host || service.name || '').toLowerCase();
      const key = keyBase ? `${protocol}:${keyBase}` : '';
      const descriptor: AirplayDeviceDescriptor = {
        id: `${protocol}-${host ?? 'unknown'}-${port}`,
        name: service.name || host || `AirPlay (${protocol})`,
        host: host || 'unknown',
        address: ipv4,
        port,
        protocol,
        txt,
      };
      const existing = key ? services.get(key) : undefined;
      if (!existing) {
        if (key) {
          services.set(key, descriptor);
        } else {
          services.set(descriptor.id, descriptor);
        }
        return;
      }
    };

    try {
      browsers.push(
        bonjour.find({ type: 'airplay', protocol: 'tcp' }, (service) =>
          handleService(service, 'airplay'),
        ),
      );
      browsers.push(
        bonjour.find({ type: 'raop', protocol: 'tcp' }, (service) =>
          handleService(service, 'raop'),
        ),
      );
      browsers.forEach((browser) => browser.start());
    } catch (err) {
      log.warn('airplay discovery failed to start', { err });
      finish();
      return;
    }

    timer = setTimeout(finish, Math.max(2000, timeoutMs));
  });
}

export function airplayTxtSuggestsAirPlay2(txt: Record<string, unknown> | undefined): boolean {
  if (!txt) {
    return false;
  }
  const keys = new Set(Object.keys(txt).map((key) => key.toLowerCase()));
  return ['pi', 'psi', 'gid', 'gcgl', 'pk'].some((key) => keys.has(key));
}
