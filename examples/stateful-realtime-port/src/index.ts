import type {
  SimulatedDurableObjectState,
  SimulatedQueueBatch,
} from '../../../src/verifier/simulator.ts';
import type { Env } from './env.d.ts';

interface ChatMessage {
  author: string;
  text: string;
  at: string;
}

interface RoomSnapshot {
  room: string;
  count: number;
  messages: ChatMessage[];
}

interface RoomQueueEvent {
  roomId: string;
  count: number;
  entry: ChatMessage;
}

export class RoomDO {
  private readonly state: SimulatedDurableObjectState;
  private readonly env: Env;

  constructor(state: SimulatedDurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    void this.env;
    const url = new URL(request.url);
    const method = request.method.toUpperCase();

    if (method === 'GET' && url.pathname === '/messages') {
      const messages = (await this.state.storage.get<ChatMessage[]>('messages')) ?? [];
      return Response.json({
        room: this.state.id.name ?? 'default',
        count: messages.length,
        messages,
      });
    }

    if (method === 'POST' && url.pathname === '/messages') {
      let body: { author?: unknown; text?: unknown };
      try {
        body = (await request.json()) as { author?: unknown; text?: unknown };
      } catch {
        return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
      }
      const author = typeof body.author === 'string' ? body.author.trim() : '';
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!author || !text) {
        return Response.json({ error: 'author and text are required' }, { status: 400 });
      }

      const existing = (await this.state.storage.get<ChatMessage[]>('messages')) ?? [];
      const entry: ChatMessage = { author, text, at: new Date().toISOString() };
      const updated = [...existing, entry];
      await this.state.storage.put('messages', updated);

      return Response.json(
        { ok: true, count: updated.length, entry },
        { status: 201 },
      );
    }

    return Response.json({ error: 'Not Found' }, { status: 404 });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();

    if (method === 'GET' && url.pathname === '/health') {
      return Response.json({ ok: true, service: env.SERVICE_NAME });
    }

    const roomMatch = url.pathname.match(/^\/rooms\/([^/]+)\/messages$/);
    if (roomMatch?.[1]) {
      const roomId = decodeURIComponent(roomMatch[1]);
      const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));

      if (method === 'GET') {
        return stub.fetch('https://room.internal/messages', { method: 'GET' });
      }

      if (method === 'POST') {
        const rawBody = await request.text();
        const doRes = await stub.fetch('https://room.internal/messages', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: rawBody,
        });
        const payloadText = await doRes.text();
        if (doRes.ok) {
          const parsed = JSON.parse(payloadText) as { count: number; entry: ChatMessage };
          await env.EVENTS.send({
            roomId,
            count: parsed.count,
            entry: parsed.entry,
          });
        }
        return new Response(payloadText, {
          status: doRes.status,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        });
      }
    }

    const transcriptMatch = url.pathname.match(/^\/transcripts\/([^/]+)$/);
    if (method === 'GET' && transcriptMatch?.[1]) {
      const roomId = decodeURIComponent(transcriptMatch[1]);
      const obj = await env.TRANSCRIPTS.get(`transcripts/${roomId}.json`);
      if (!obj) {
        return Response.json({ error: 'Transcript not found' }, { status: 404 });
      }
      const headers = new Headers();
      obj.writeHttpMetadata(headers);
      return new Response(obj.body, { status: 200, headers });
    }

    return Response.json({ error: 'Not Found' }, { status: 404 });
  },

  async queue(batch: SimulatedQueueBatch, env: Env): Promise<void> {
    const roomsSeen = new Set<string>();
    for (const msg of batch.messages) {
      const event = msg.body as RoomQueueEvent;
      if (event?.roomId) {
        roomsSeen.add(event.roomId);
      }
      msg.ack();
    }

    for (const roomId of roomsSeen) {
      const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
      const snapshotRes = await stub.fetch('https://room.internal/messages', { method: 'GET' });
      const snapshot = (await snapshotRes.json()) as RoomSnapshot;

      await env.TRANSCRIPTS.put(`transcripts/${roomId}.json`, JSON.stringify(snapshot), {
        httpMetadata: {
          contentType: 'application/json; charset=utf-8',
          cacheControl: 'no-cache',
        },
        customMetadata: {
          roomId,
          totalMessages: String(snapshot.count),
        },
      });

      await env.METADATA.put(
        `room:${roomId}`,
        JSON.stringify({ roomId, count: snapshot.count }),
        {
          metadata: {
            lastCount: snapshot.count,
            updatedAt: new Date().toISOString(),
          },
        },
      );
    }
  },
};
