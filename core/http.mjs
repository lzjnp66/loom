/* One JSON GET, with the options the sidecar always needs.
 *
 * Both the lyric fallback and the search route ask a platform for JSON, and both have to keep
 * working on a machine whose local resolver answers with 0.0.0.0 - so the caller hands in the
 * resolver's `lookup` and this module delegates to net-transport: Keep-Alive, proxy, DoH,
 * AbortSignal, timeout and decompression.
 *
 * Encoding is not always UTF-8: 酷我 and 咪咕 still answer in GB18030, and node can decode that
 * (full ICU), so the caller says which one it expects.
 */

import { DEFAULT_UA, requestTransport } from './net-transport.mjs';

const TimeoutMs = 8000;

/** -> parsed JSON body; rejects on non-200, timeout or a body that is not JSON. */
export async function getJson(target, options = {}) {
  const text = await getText(target, options);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('not JSON');
  }
}

/** -> body as a string, decoded with `options.encoding` or whatever charset the header names. */
export async function getText(target, { referer, lookup, timeout = TimeoutMs, encoding, signal } = {}) {
  const headers = { 'user-agent': DEFAULT_UA, accept: '*/*' };
  if (referer) headers.referer = referer;

  const res = await requestTransport(target, {
    method: 'GET',
    headers,
    timeoutMs: timeout,
    lookup,
    signal,
    encoding: encoding || '',
    decompress: true,
  });

  if (res.statusCode !== 200) {
    throw new Error('HTTP ' + res.statusCode);
  }
  return res.body;
}
