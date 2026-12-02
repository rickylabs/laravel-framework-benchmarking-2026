export interface LiveChirpEvent {
  seq: number;
  text: string;
  author: string;
}

type Subscriber = (chunk: Uint8Array) => void;

interface EventsBusState {
  seq: number;
  subscribers: Set<Subscriber>;
}

const globalForEvents = globalThis as typeof globalThis & {
  __wave2S1EventsBus?: EventsBusState;
};

function getBus(): EventsBusState {
  if (!globalForEvents.__wave2S1EventsBus) {
    globalForEvents.__wave2S1EventsBus = {
      seq: 0,
      subscribers: new Set<Subscriber>(),
    };
  }
  return globalForEvents.__wave2S1EventsBus;
}

const encoder = new TextEncoder();

export function addEventSubscriber(fn: Subscriber): () => void {
  const bus = getBus();
  bus.subscribers.add(fn);
  return () => {
    bus.subscribers.delete(fn);
  };
}

export function publishEvent(text: string, author: string): number {
  const bus = getBus();
  const seq = ++bus.seq;
  const payload: LiveChirpEvent = { seq, text, author };
  const frame = `id: ${seq}\ndata: ${JSON.stringify(payload)}\n\n`;
  const bytes = encoder.encode(frame);
  for (const sub of Array.from(bus.subscribers)) {
    try {
      sub(bytes);
    } catch {
      bus.subscribers.delete(sub);
    }
  }
  return seq;
}
