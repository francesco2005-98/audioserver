/**
 * Which start of a zone is the latest one.
 *
 * Resolving a track can take seconds. A stop or another start during that time has to win, or the
 * room plays something nobody asked for any more. Keyed by the zone's context object, so a zone
 * that a config push replaces starts afresh.
 */
type Order = { started: number; stopped: number };

const orders = new WeakMap<object, Order>();

function orderOf(ctx: object): Order {
  let order = orders.get(ctx);
  if (!order) {
    order = { started: 0, stopped: 0 };
    orders.set(ctx, order);
  }
  return order;
}

/** Registers a start; the returned check is false once a stop or a newer start came in. */
export function beginStart(ctx: object): () => boolean {
  const order = orderOf(ctx);
  const started = (order.started += 1);
  const stopped = order.stopped;
  return () => order.started === started && order.stopped === stopped;
}

export function noteStop(ctx: object): void {
  orderOf(ctx).stopped += 1;
}

/** False once the zone was stopped after this call. */
export function watchForStop(ctx: object): () => boolean {
  const order = orderOf(ctx);
  const stopped = order.stopped;
  return () => order.stopped === stopped;
}
