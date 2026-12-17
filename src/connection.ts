import { request } from 'node:https';
import { createVault, type Vault, type RoomList } from '@cifer-security/vault';

export const ORIGIN = 'https://app.vault.cifer.network';

// Node networking keeps the desktop plugin independent of the renderer's CORS,
// session cookies and browser redirect behavior. The SDK only needs these routes.
export const transport: typeof fetch = async (input, options = {}) => {
  if (typeof input !== 'string' && !('href' in input)) throw new Error('Unexpected CIFER request.');
  const url = new URL(typeof input === 'string' ? input : input.href);
  const method = options.method ?? 'GET';
  const route = method + ' ' + url.pathname;
  const original = /^GET \/ai-download\/[a-f0-9-]{36}\/[A-Za-z0-9_-]{43}$/.test(route) && options.credentials === 'omit';
  if (url.origin !== ORIGIN || url.username || url.password || url.search || url.hash ||
      !original && !(['POST /oauth/register', 'POST /oauth/token', 'POST /mcp', 'DELETE /mcp/session'].includes(route) ||
        (/^PUT \/ai-transfer\/[a-f0-9-]{36}$/.test(route) && options.credentials === 'omit'))) {
    throw new Error('Unexpected CIFER endpoint.');
  }
  const data = options.body;
  if (data != null && typeof data !== 'string' && !(data instanceof URLSearchParams) && !Buffer.isBuffer(data)) throw new Error('Unsupported body.');
  const headers = new Headers(options.headers);
  if (method === 'PUT' || original) headers.delete('Authorization');
  const bytes = data == null ? undefined : Buffer.isBuffer(data) ? data : Buffer.from(String(data));
  if (bytes) headers.set('Content-Length', String(bytes.length));
  return new Promise<Response>((resolve, reject) => {
    // Use a string URL since renderer and Node URL classes can differ.
    const req = request(url.href, { method, headers: Object.fromEntries(headers), signal: options.signal ?? undefined }, res => {
      const status = res.statusCode ?? 0;
      if (status < 200 || (status >= 300 && status < 400)) {
        res.resume();
        reject(new Error('Unexpected response.'));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > (original ? 50 : 8) * 1024 * 1024) res.destroy(new Error('Response too large.'));
        else chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => {
        try {
          resolve(new Response(status === 204 || status === 205 ? null : new Uint8Array(Buffer.concat(chunks)), { status }));
        } catch { reject(new Error('Invalid CIFER response.')); }
      });
    });
    req.on('error', reject);
    req.end(bytes);
  });
};

export function openCifer(address: string): Promise<void> {
  const url = new URL(address);
  if (url.origin !== ORIGIN || url.username || url.password) throw new Error('Unexpected destination.');
  return (require('electron') as { shell: { openExternal(url: string): Promise<void> } }).shell.openExternal(url.href);
}

export function newSession() {
  // No file store. Each vault window gets its own short-lived session.
  return createVault({ fetchImpl: transport });
}

export async function approve(vault: Vault, signal: AbortSignal, launch = openCifer): Promise<RoomList> {
  // Reject the launch promise on cancellation so the SDK closes its one-time
  // callback listener immediately, even if the browser tab is left open.
  let cancel: (() => void) | undefined;
  try {
    signal.throwIfAborted();
    const result = await vault.connect({
      mode: 'local',
      openBrowser: address => new Promise<void>((_, reject) => {
        cancel = () => reject(new Error('Cancelled.'));
        if (signal.aborted) return cancel();
        signal.addEventListener('abort', cancel, { once: true });
        void launch(address).catch(reject);
      }),
    });
    if (!('rooms' in result)) throw new Error('Expected local browser approval.');
    return result.rooms;
  } finally {
    if (cancel) signal.removeEventListener('abort', cancel);
  }
}
