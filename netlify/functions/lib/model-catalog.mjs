const catalogURL = 'https://api.netlify.com/api/v1/ai-gateway/providers';
const fail = (status, code, message) => Response.json({ error: { code, message } }, { status, headers: { 'cache-control': 'no-store' } });

export async function modelResponse(request) {
  if (!['GET', 'HEAD'].includes(request.method)) return fail(405, 'method_not_allowed', 'Use GET or HEAD for model discovery.');
  const url = new URL(request.url);
  let params = new URLSearchParams(url.searchParams);
  const nativeGemini = url.pathname.startsWith('/v1beta/models');
  if (nativeGemini) {
    for (const name of params.keys()) if (!['pageSize','pageToken','key'].includes(name) || params.getAll(name).length > 1) return fail(400,'invalid_query','Unsupported or repeated Gemini model discovery parameter.');
    const size = params.get('pageSize') || '1000', token = params.get('pageToken');
    params = new URLSearchParams({ protocol:'gemini', limit:size });
    if (token) { if (token.length > 512 || !/^[a-zA-Z0-9_-]+$/.test(token)) return fail(400,'invalid_cursor','Invalid Gemini page token.'); params.set('after_id',Buffer.from(token,'base64url').toString('utf8')); }
  }
  const allowed = new Set(['protocol', 'q', 'limit', 'after_id', 'before_id', 'beta']);
  for (const name of params.keys()) if (!allowed.has(name) || params.getAll(name).length > 1) return fail(400, 'invalid_query', 'Unsupported or repeated model discovery parameter.');
  const protocol = params.get('protocol') || (request.headers.has('anthropic-version') || request.headers.has('x-api-key') ? 'anthropic' : 'all');
  const limit = params.get('limit') || '1000';
  const query = (params.get('q') || '').trim();
  if (!['all', 'openai', 'anthropic', 'gemini'].includes(protocol) || !/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 1000 || query.length > 256 || (params.has('after_id') && params.has('before_id'))) return fail(400, 'invalid_query', 'Invalid model discovery filter.');
  try {
    const response = await fetch(catalogURL, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]) });
    if (!response.ok) { await response.body?.cancel(); return fail(502, 'model_catalog_unavailable', 'The official model catalog is unavailable.'); }
    if (Number(response.headers.get('content-length')) > 1024 * 1024) { await response.body?.cancel(); throw new Error('catalog too large'); }
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 1024 * 1024) { await reader.cancel(); throw new Error('catalog too large'); }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    const catalog = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const models = new Map();
    for (const [source, nativeProtocol] of [['openai', 'openai'], ['anthropic', 'anthropic'], ['openrouter', 'openai'], ['gemini','gemini']]) {
      const entries = catalog.providers?.[source]?.models;
      if (source === 'gemini' && entries === undefined) continue;
      if (!Array.isArray(entries) || entries.length > 2000) throw new Error('invalid official catalog');
      for (const id of entries) {
        if (typeof id !== 'string' || !id.trim() || id !== id.trim() || id.length > 256 || /[\u0000-\u001f\u007f]/.test(id)) throw new Error('invalid model');
        if (!models.has(id)) models.set(id, { id, object: 'model', created: 0, owned_by: source, protocol: nativeProtocol, capabilities_verified: false });
      }
    }
    if (!models.size) throw new Error('empty catalog');
    const visible = [...models.values()].filter(x => (protocol === 'all' || x.protocol === protocol) && (!query || x.id.toLowerCase().includes(query.toLowerCase())));
    const detail = /^\/(?:v1|v1beta)\/models\/(.+[^/])$/.exec(url.pathname);
    let body;
    if (detail) {
      let id;
      try { id = decodeURIComponent(detail[1]); } catch { return fail(400, 'invalid_model_id', 'Invalid model encoding.'); }
      body = visible.find(x => x.id === id);
      if (!body) return fail(404, 'model_not_found', 'Model is not in the official catalog for this protocol.');
    } else {
      let start = 0, end = visible.length;
      for (const name of ['after_id', 'before_id']) {
        if (!params.has(name)) continue;
        const index = visible.findIndex(x => x.id === params.get(name));
        if (index < 0) return fail(400, 'invalid_cursor', 'Unknown model cursor.');
        if (name === 'after_id') start = index + 1; else end = index;
      }
      const selection = visible.slice(start, end);
      const data = params.has('before_id') ? selection.slice(-Number(limit)) : selection.slice(0, Number(limit));
      body = { object: 'list', data, has_more: selection.length > data.length, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null, total: visible.length };
    }
    if (nativeGemini) { const convert = model => ({ name:'models/' + model.id, displayName:model.id, supportedGenerationMethods:['generateContent','streamGenerateContent','countTokens'] }); body = body.data ? { models:body.data.map(convert), ...(body.has_more ? { nextPageToken:Buffer.from(body.last_id).toString('base64url') } : {}) } : convert(body); }
    const headers = { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' };
    return request.method === 'HEAD' ? new Response(null, { headers }) : Response.json(body, { headers });
  } catch {
    return fail(request.signal.aborted ? 499 : 502, 'model_catalog_unavailable', 'Could not read the official model catalog.');
  }
}
