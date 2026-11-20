import { createParser } from 'eventsource-parser';

export interface SseEvent {
  id: string | undefined;
  event: string;
  data: unknown;
}

/**
 * Minimal SSE client over fetch (what a browser's EventSource does), used by the tests and mirrored
 * in docs/INTEGRATION.md. Stops after a terminal event (done/error) or after `stopAfter` events.
 */
export async function readSse(
  url: string,
  options: { lastEventId?: string; stopAfter?: number; timeoutMs?: number } = {},
): Promise<SseEvent[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
  const events: SseEvent[] = [];
  try {
    const response = await fetch(url, {
      headers: options.lastEventId ? { 'last-event-id': options.lastEventId } : {},
      signal: controller.signal,
    });
    if (response.status !== 200)
      throw new Error(`SSE request failed: ${response.status} ${await response.text()}`);
    let finished = false;
    const parser = createParser({
      onEvent: (message) => {
        if (finished) return;
        events.push({ id: message.id, event: message.event ?? 'message', data: JSON.parse(message.data) });
        if (message.event === 'done' || message.event === 'error') finished = true;
        if (options.stopAfter && events.length >= options.stopAfter) finished = true;
      },
    });
    const decoder = new TextDecoder();
    for await (const chunk of response.body!) {
      parser.feed(decoder.decode(chunk as Uint8Array, { stream: true }));
      if (finished) break;
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    clearTimeout(timer);
    controller.abort(); // closes the connection, like a user leaving the page
  }
  return events;
}
