import { Socket } from 'node:net';
import { Agent, fetch, type RequestInit } from 'undici';
import { vi } from 'vitest';

// Let Octokit read through the locked HTTP/1 parser without opening a network
// connection. Deliver the body and EOF together while the reader is paused.
export function closingResponse(data: unknown) {
  const body = JSON.stringify(data);
  const socket = new Socket();
  vi.spyOn(socket, 'write').mockImplementation(() => {
    setImmediate(() => {
      socket.push(
        'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n' +
          `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
      socket.push(null);
    });
    return true;
  });
  const dispatcher = new Agent({
    connect: (_, callback) => callback(null, socket),
  });
  return {
    fetch: (url: string, options: RequestInit) =>
      fetch(url, { ...options, dispatcher }),
    close: () => dispatcher.close(),
  };
}
