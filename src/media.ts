export interface ParsedByteRange {
  kind: 'ok' | 'unsatisfiable' | 'ignore';
  start: number;
  end: number;
}

/**
 * Parses a single HTTP Range header against a known total byte length.
 */
export function parseByteRange(rangeHeader: string | undefined, total: number): ParsedByteRange {
  if (!rangeHeader) return { kind: 'ignore', start: 0, end: total - 1 };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return { kind: 'ignore', start: 0, end: total - 1 };
  if (!match[1] && !match[2]) return { kind: 'unsatisfiable', start: 0, end: 0 };

  let start: number;
  let end: number;
  if (!match[1] && match[2]) {
    const suffix = Number.parseInt(match[2], 10);
    if (!Number.isFinite(suffix) || suffix <= 0 || total <= 0) {
      return { kind: 'unsatisfiable', start: 0, end: 0 };
    }
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number.parseInt(match[1], 10);
    end = match[2] ? Number.parseInt(match[2], 10) : total - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || end < start) {
    return { kind: 'unsatisfiable', start: 0, end: 0 };
  }
  return { kind: 'ok', start, end: Math.min(end, total - 1) };
}

/**
 * Streams only [start, end] inclusive bytes from an upstream ReadableStream,
 * cancelling the reader early once end is passed to avoid buffering the full file.
 */
export function sliceReadableStream(
  stream: ReadableStream<Uint8Array>,
  start: number,
  end: number
): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  let offset = 0;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        if (!value || value.byteLength === 0) continue;
        const len = value.byteLength;
        const chunkEnd = offset + len - 1;
        if (chunkEnd < start) {
          offset += len;
          continue;
        }
        if (offset > end) {
          await reader.cancel().catch(() => {});
          controller.close();
          return;
        }
        const sliceStart = Math.max(0, start - offset);
        const sliceEnd = Math.min(len, end - offset + 1);
        offset += len;
        controller.enqueue(value.slice(sliceStart, sliceEnd));
        if (offset > end) {
          await reader.cancel().catch(() => {});
          controller.close();
          return;
        }
        return;
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {});
    },
  });
}

function buildRangeResponse(
  method: string,
  rangeHeader: string | undefined,
  total: number,
  baseHeaders: Headers,
  getBodyStream: () => ReadableStream<Uint8Array> | null,
  sliceBytes?: (start: number, end: number) => ArrayBuffer
): Response {
  const parsed = parseByteRange(rangeHeader, total);
  const headers = new Headers(baseHeaders);

  if (parsed.kind === 'unsatisfiable') {
    const body = getBodyStream();
    if (body) void body.cancel().catch(() => {});
    headers.set('Content-Range', `bytes */${total}`);
    headers.delete('Content-Length');
    return new Response(null, { status: 416, headers });
  }

  if (parsed.kind === 'ok') {
    const len = parsed.end - parsed.start + 1;
    headers.set('Content-Range', `bytes ${parsed.start}-${parsed.end}/${total}`);
    headers.set('Content-Length', String(len));
    if (method === 'HEAD') {
      const body = getBodyStream();
      if (body) void body.cancel().catch(() => {});
      return new Response(null, { status: 206, headers });
    }
    if (sliceBytes) {
      return new Response(sliceBytes(parsed.start, parsed.end), { status: 206, headers });
    }
    const stream = getBodyStream();
    if (!stream) {
      return new Response(null, { status: 500, headers });
    }
    return new Response(sliceReadableStream(stream, parsed.start, parsed.end), { status: 206, headers });
  }

  headers.set('Content-Length', String(total));
  if (method === 'HEAD') {
    const body = getBodyStream();
    if (body) void body.cancel().catch(() => {});
    return new Response(null, { status: 200, headers });
  }
  return new Response(getBodyStream(), { status: 200, headers });
}

/**
 * Serves static MP3 assets with Edge Cache API support and zero-copy streaming HTTP 206 ranges.
 */
export async function serveRangeAsset(
  req: Request,
  assetsFetch: (req: Request) => Promise<Response>,
  cache: Cache | null,
  waitUntil: (p: Promise<unknown>) => void,
  applyHeaders: (h: Headers) => void
): Promise<Response> {
  const method = req.method.toUpperCase();
  const url = new URL(req.url);
  url.search = '';
  const canonicalUrl = url.toString();
  const cacheKey = new Request(canonicalUrl, { method: 'GET' });
  const rangeHeader = req.headers.get('range') ?? undefined;
  const ifNoneMatch = req.headers.get('if-none-match');

  if (cache) {
    // Pass range/conditional headers to Cloudflare's Cache API for native 206/304 edge serving
    const lookupReq = new Request(canonicalUrl, { method: 'GET', headers: req.headers });
    const hit = await cache.match(lookupReq);
    if (hit) {
      const headers = new Headers(hit.headers);
      applyHeaders(headers);
      headers.set('Accept-Ranges', 'bytes');

      if (hit.status === 304) {
        return new Response(null, { status: 304, headers });
      }
      if (hit.status === 416) {
        if (hit.body) void hit.body.cancel().catch(() => {});
        const rangeHdr = headers.get('content-range') || '';
        if (!rangeHdr || rangeHdr.endsWith('/0')) {
          const baseHit = await cache.match(cacheKey);
          const totalHdr = baseHit?.headers.get('content-length');
          if (baseHit?.body) void baseHit.body.cancel().catch(() => {});
          if (totalHdr) headers.set('Content-Range', `bytes */${totalHdr}`);
        }
        headers.delete('Content-Length');
        return new Response(null, { status: 416, headers });
      }
      if (hit.status === 206 || !rangeHeader) {
        if (method === 'HEAD') {
          if (hit.body) void hit.body.cancel().catch(() => {});
          return new Response(null, { status: hit.status, headers });
        }
        return new Response(hit.body, { status: hit.status, headers });
      }

      // Fallback when local runtime cache returns 200 for a Range request (e.g., Miniflare)
      const totalHdr = hit.headers.get('content-length');
      const total = totalHdr ? Number.parseInt(totalHdr, 10) : NaN;
      if (Number.isFinite(total) && total > 0 && hit.body) {
        return buildRangeResponse(method, rangeHeader, total, headers, () => hit.body);
      }
      const buf = await hit.arrayBuffer();
      return buildRangeResponse(
        method,
        rangeHeader,
        buf.byteLength,
        headers,
        () => null,
        (start, end) => buf.slice(start, end + 1)
      );
    }
  }

  const upstream = await assetsFetch(new Request(canonicalUrl, { method: 'GET' }));
  if (!upstream.ok) return upstream;

  const baseHeaders = new Headers({
    'Content-Type': 'audio/mpeg',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=86400, stale-while-revalidate=604800',
  });
  const etag = upstream.headers.get('etag');
  if (etag) baseHeaders.set('ETag', etag);
  applyHeaders(baseHeaders);

  if (ifNoneMatch && etag && ifNoneMatch.trim() === etag) {
    if (upstream.body) void upstream.body.cancel().catch(() => {});
    return new Response(null, { status: 304, headers: baseHeaders });
  }

  const contentLengthHdr = upstream.headers.get('content-length');
  const knownTotal = contentLengthHdr ? Number.parseInt(contentLengthHdr, 10) : NaN;

  if (Number.isFinite(knownTotal) && knownTotal > 0 && upstream.body) {
    baseHeaders.set('Content-Length', String(knownTotal));
    let responseBody = upstream.body;
    if (cache) {
      const [forCache, forClient] = upstream.body.tee();
      responseBody = forClient;
      waitUntil(cache.put(cacheKey, new Response(forCache, { status: 200, headers: new Headers(baseHeaders) })));
    }
    return buildRangeResponse(method, rangeHeader, knownTotal, baseHeaders, () => responseBody);
  }

  // Fallback only if ASSETS omits Content-Length: materialize once and populate cache with Content-Length
  const buf = await upstream.arrayBuffer();
  baseHeaders.set('Content-Length', String(buf.byteLength));
  if (cache) {
    waitUntil(cache.put(cacheKey, new Response(buf.slice(0), { status: 200, headers: new Headers(baseHeaders) })));
  }
  return buildRangeResponse(
    method,
    rangeHeader,
    buf.byteLength,
    baseHeaders,
    () => null,
    (start, end) => buf.slice(start, end + 1)
  );
}
