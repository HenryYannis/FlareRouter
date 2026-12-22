// 本地自测：Miniflare 跑 Worker + Node 起一个假的上游服务商
// 用法：npm test
import http from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { Miniflare } from 'miniflare';

const ADMIN_PASSWORD = 'test-admin-pass';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
let fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra); }
};

// ---------- 假上游 ----------
const seen = []; // 记录上游收到的请求
const upstream = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const rawBuf = Buffer.concat(chunks);
  const raw = rawBuf.toString('latin1');
  let body = null;
  if (raw) {
    try { body = JSON.parse(rawBuf.toString('utf8')); } catch { body = raw; }
  }
  seen.push({ path: req.url, auth: req.headers.authorization, xkey: req.headers['x-api-key'], ver: req.headers['anthropic-version'], beta: req.headers['anthropic-beta'], body });
  const send = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const lastText = () => {
    const m = (body && body.messages || []).filter((x) => x.role === 'user').at(-1);
    if (!m) return '';
    return typeof m.content === 'string' ? m.content : (m.content || []).map((c) => c.text || '').join(' ');
  };
  const wantTool = () => body && Array.isArray(body.tools) && body.tools.length && /weather/.test(lastText());

  // ---- 假 Anthropic 上游 ----
  if (req.url === '/anth/v1/models?limit=1000') return send(200, { data: [{ id: 'claude-x', type: 'model', display_name: 'Claude X' }, { id: 'claude-y', type: 'model', max_tokens: 64000 }], has_more: false });
  if (req.url.startsWith('/anthbad/')) return send(529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded upstream anth 原文' } });
  if (req.url === '/anth/v1/messages/count_tokens') return send(200, { input_tokens: 42 });
  if (req.url === '/anth/v1/messages') {
    const sse = (ev, o) => res.write(`event: ${ev}\ndata: ${JSON.stringify(o)}\n\n`);
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      if (JSON.stringify(body).includes('stream-error')) {
        sse('error', { type: 'error', error: { type: 'api_error', message: 'boom-anth' } });
        return res.end();
      }
      sse('message_start', { type: 'message_start', message: { id: 'msg_up1', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 21, output_tokens: 1 } } });
      sse('ping', { type: 'ping' });
      if (wantTool()) {
        sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '查一下' } });
        sse('content_block_stop', { type: 'content_block_stop', index: 0 });
        sse('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_s1', name: 'get_weather', input: {} } });
        for (const pj of ['{"ci', 'ty":"上', '海"}']) sse('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: pj } });
        sse('content_block_stop', { type: 'content_block_stop', index: 1 });
        sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 9 } });
      } else {
        sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        for (const p of ['克', '劳', '德']) {
          const line = `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: p } })}\n\n`;
          res.write(line.slice(0, 15)); await sleep(5); res.write(line.slice(15));
        }
        sse('content_block_stop', { type: 'content_block_stop', index: 0 });
        sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 6 } });
      }
      sse('message_stop', { type: 'message_stop' });
      return res.end();
    }
    if (wantTool()) {
      return send(200, { id: 'msg_up2', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: '好的' }, { type: 'tool_use', id: 'toolu_n1', name: 'get_weather', input: { city: '北京' } }], stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 30, output_tokens: 12 } });
    }
    if (JSON.stringify(body).includes('need-signature')) {
      return send(200, {
        id: 'msg_th', type: 'message', role: 'assistant', model: body.model,
        content: [{ type: 'thinking', thinking: '先想一下', signature: 'sig_abc' }, { type: 'text', text: '答案' }],
        stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 2 },
      });
    }
    return send(200, { id: 'msg_up3', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: `claude pong from ${body.model}` }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 11, output_tokens: 4, cache_read_input_tokens: 5 }, echo_beta: req.headers['anthropic-beta'] || null });
  }

  // ---- 假 Responses 上游 ----
  if (req.url === '/resp/v1/models') return send(200, { data: [{ id: 'resp-m1' }, { id: 'resp-m2' }] });
  if (req.url === '/resp/v1/responses') {
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      const respId = 'resp_mock_123';
      const itemId = 'item_mock_123';
      res.write(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', sequence_number: 0, response: { id: respId, object: 'response', status: 'in_progress', model: body.model, output: [] } })}\n\n`);
      res.write(`event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { id: itemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] } })}\n\n`);
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', sequence_number: 2, output_index: 0, delta: `responses pong from ${body.model}` })}\n\n`);
      res.write(`event: response.output_text.done\ndata: ${JSON.stringify({ type: 'response.output_text.done', sequence_number: 3, output_index: 0, text: `responses pong from ${body.model}` })}\n\n`);
      res.write(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', sequence_number: 4, response: { id: respId, object: 'response', status: 'completed', model: body.model, output: [{ id: itemId, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: `responses pong from ${body.model}` }] }], usage: { input_tokens: 12, output_tokens: 6, total_tokens: 18, input_token_details: { cached_tokens: 2 } } } })}\n\n`);
      return res.end();
    }
    return send(200, {
      id: 'resp_mock_sync',
      object: 'response',
      status: 'completed',
      model: body.model,
      output: [
        {
          id: 'item_mock_sync',
          type: 'message',
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: `responses pong from ${body.model}` }],
        },
      ],
      usage: {
        total_tokens: 18,
        input_tokens: 12,
        output_tokens: 6,
        input_token_details: { cached_tokens: 3 },
      },
      echo: { input: body.input, instructions: body.instructions },
    });
  }

  if (req.url === '/good/v1/models') return send(200, { data: [{ id: 'm1' }, { id: 'm2' }, { id: 'vendor/m3' }] });
  if (req.url.startsWith('/bad/')) return send(500, { error: { message: 'upstream exploded: quota of key sk-xxx exhausted' } });
  if (req.url.startsWith('/slow/')) { await sleep(3000); return send(200, {}); }
  if (req.url.startsWith('/brokenstream/')) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"半"}}]}\n\n');
    setTimeout(() => res.destroy(), 50);
    return;
  }
  if (req.url === '/good/v1/embeddings') return send(200, { object: 'list', data: [{ embedding: [0.1, 0.2] }], usage: { prompt_tokens: 3, total_tokens: 3 } });
  if (req.url === '/good/v1/images/generations') {
    return send(200, { created: 1, data: [{ url: 'https://example.com/a.png', revised_prompt: body.prompt || '' }], model: body.model });
  }
  if (req.url === '/good/v1/images/edits') {
    const rawBody = typeof body === 'string' ? body : '';
    const m = rawBody.match(/name="model"\r?\n\r?\n([^\r\n]*)/);
    return send(200, { created: 1, data: [{ b64_json: 'aaa' }], model: m ? m[1] : 'unknown' });
  }
  if (req.url === '/good/v1/audio/transcriptions') {
    const rawBody = typeof body === 'string' ? body : '';
    const m = rawBody.match(/name="model"\r?\n\r?\n([^\r\n]*)/);
    return send(200, { text: '你好世界', model: m ? m[1] : 'unknown' });
  }
  if (req.url === '/good/v1/audio/speech') {
    res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
    return res.end(Buffer.from('ID3fake-mp3-' + (body && body.model || '') + '-' + (body && body.voice || '')));
  }
  if (req.url === '/bad/v1/images/generations') return send(500, { error: { message: 'image upstream down' } });
  if (req.url === '/bad/v1/audio/speech') return send(500, { error: { message: 'tts upstream down' } });
  const wantParallel = () => body && /parallel-tools/.test(lastText());
  if (req.url === '/good/v1/chat/completions' && wantParallel() && body.stream) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    const chunks = [
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_p0', type: 'function', function: { name: 'get_weather', arguments: '' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_p1', type: 'function', function: { name: 'get_time', arguments: '' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":"Paris"}' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: '{"tz":"UTC"}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ];
    for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
    return res.end('data: [DONE]\n\n');
  }
  if (req.url === '/good/v1/chat/completions' && body && body.stream && /no-usage-tools/.test(lastText())) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    const chunks = [
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_nu', type: 'function', function: { name: 'get_weather', arguments: '' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":"杭州杭州杭州"}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ];
    for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
    return res.end('data: [DONE]\n\n');
  }
  if (req.url === '/good/v1/chat/completions' && wantTool()) {
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      const chunks = [
        { choices: [{ delta: { role: 'assistant', content: '让我查' } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_s1', type: 'function', function: { name: 'get_weather', arguments: '' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"杭州"}' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        { choices: [], usage: { prompt_tokens: 15, completion_tokens: 8, total_tokens: 23 } },
      ];
      for (const c of chunks) { res.write(`data: ${JSON.stringify(c)}\n\n`); await sleep(3); }
      return res.end('data: [DONE]\n\n');
    }
    return send(200, {
      id: 'tc1', object: 'chat.completion', model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call.n1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"广州"}' } }] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 20, completion_tokens: 6, total_tokens: 26 },
    });
  }
  if (req.url === '/good/v1/chat/completions' && JSON.stringify(body || {}).includes('show-reasoning')) {
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '先想一下' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '答案' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
      return res.end('data: [DONE]\n\n');
    }
    return send(200, {
      id: 'rsn', object: 'chat.completion', model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: '答案', reasoning_content: '先想一下', reasoning_signature: 'sig_from_oa' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    });
  }
  if (req.url === '/good/v1/chat/completions') {
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      const parts = ['你', '好', '，世界'];
      for (const p of parts) {
        // 故意把一行拆成两次写，验证跨 chunk 解析
        const line = `data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: p } }] })}\n\n`;
        res.write(line.slice(0, 10));
        await sleep(5);
        res.write(line.slice(10));
      }
      if (body.stream_options && body.stream_options.include_usage) {
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 } })}\n\n`);
      }
      res.end('data: [DONE]\n\n');
      return;
    }
    return send(200, {
      id: 'x', object: 'chat.completion', model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: `pong from ${body.model}` } }],
      usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13, prompt_tokens_details: { cached_tokens: 4 } },
      echo: { temperature: body.temperature, tools: body.tools, custom: body.custom_field },
    });
  }
  if (req.url.startsWith('/err200/')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: { message: 'quota exceeded but HTTP 200', type: 'upstream' } }));
  }
  if (req.url.startsWith('/html200/')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<html>not json</html>');
  }
  if (req.url.startsWith('/errin/')) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write('data: {"choices":[{"delta":{"content":"半"}}]}\n\n');
    res.write('data: {"error":{"message":"boom","type":"server_error"}}\n\n');
    return res.end();
  }
  send(404, { error: { message: `mock: no route ${req.url}` } });
});
await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
const UP = `http://127.0.0.1:${upstream.address().port}`;

// ---------- Worker ----------
const mf = new Miniflare({
  modules: true,
  scriptPath: 'src/index.js',
  modulesRules: [
    { type: 'Text', include: ['**/*.html', '**/*.css', '*app.js', '*chat.js', '*i18n.js', '**/admin/app.js', '**/admin/chat.js', '**/admin/i18n.js'] },
    { type: 'ESModule', include: ['**/*.js'] },
  ],
  compatibilityDate: '2026-03-15',
  kvNamespaces: ['CONFIG'],
  d1Databases: ['DB'],
  bindings: { ADMIN_PASSWORD },
});
const db = await mf.getD1Database('DB');
const kv = await mf.getKVNamespace('CONFIG');
for (const f of readdirSync('migrations').filter((x) => x.endsWith('.sql')).sort()) {
  const sql = readFileSync(`migrations/${f}`, 'utf8').split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
  for (const stmt of sql.split(';').map((s) => s.replace(/--.*$/gm, '').trim()).filter(Boolean)) await db.prepare(stmt).run();
}

const B = 'https://gateway.example.com';
const req = (path, init = {}) => mf.dispatchFetch(B + path, init);
const j = async (r) => { const t = await r.text(); try { return JSON.parse(t); } catch { return t; } };

try {
  // ---- 版本号一致性 ----
  const { VERSION, CURRENT_VERSION } = await import('../src/version.js');
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  ok(CURRENT_VERSION === 'v' + pkg.version && VERSION === pkg.version, '版本号单一真值：version.js 与 package.json 统一');

  // ---- 管理页与登录 ----
  let r = await req('/admin');
  let t = await r.text();
  ok(
    r.status === 200 &&
      t.includes('FlareRouter') &&
      t.includes('night-theme') &&
      t.includes('theme-color') &&
      t.includes('viewport-fit=cover') &&
      t.includes('data-theme-toggle') &&
      t.includes('data-lang-select') &&
      t.includes('data-i18n') &&
      t.includes('var $$ = function') &&
      !/gradient/i.test(t),
    'GET /admin 返回管理页（主题、三语国际化、保留 var $$、无渐变）',
  );
  let rFavicon = await req('/favicon.ico');
  ok(rFavicon.status === 204, 'GET /favicon.ico -> 204');
  r = await req('/admin/api/config');
  ok(r.status === 401, '未登录访问管理接口 -> 401');
  r = await req('/admin/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'wrong' }) });
  ok(r.status === 401 && (await j(r)).error.includes('密码错误'), '错误密码 -> 401');
  r = await req('/admin/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: ADMIN_PASSWORD }) });
  const setCookie = r.headers.get('set-cookie') || '';
  ok(r.status === 200 && /HttpOnly/.test(setCookie) && /SameSite=Strict/.test(setCookie), '正确密码 -> 会话 Cookie');
  const cookie = setCookie.split(';')[0];
  const admin = (path, body, method) => req(path, {
    method: method || (body === undefined ? 'GET' : 'POST'),
    headers: { Cookie: cookie, 'X-Admin': '1', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  r = await req('/admin/api/providers', { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}' });
  ok(r.status === 403, '写操作缺 X-Admin -> 403（防 CSRF）');
  r = await req('/admin/api/me', { headers: { Cookie: cookie.replace(/.$/, (c) => (c === 'a' ? 'b' : 'a')) } });
  ok(r.status === 401, '篡改的 Cookie -> 401');

  // ---- 服务商 ----
  const providers = [
    { id: 'good', name: '好服务商', baseUrl: `${UP}/good/v1`, apiKey: 'sk-good-secret-1234567890', models: 'm1, m2\nvendor/m3' },
    { id: 'bad', name: '坏服务商', baseUrl: `${UP}/bad/v1`, apiKey: 'sk-bad-secret-abcdefghij', models: 'x' },
    { id: 'slow', name: '慢服务商', baseUrl: `${UP}/slow/v1`, apiKey: 'sk-slow-secret-zzzzzzzzz', models: 'y', timeoutMs: 1000 },
    { id: 'off', name: '停用的', baseUrl: `${UP}/good/v1`, apiKey: 'sk-off', models: 'm1', enabled: false },
    { id: 'broken', name: '流中断', baseUrl: `${UP}/brokenstream/v1`, apiKey: 'k', models: 'z' },
  ];
  for (const p of providers) {
    r = await admin('/admin/api/providers', { provider: p });
    if (r.status !== 200) console.log(await r.text());
  }
  r = await admin('/admin/api/providers', { provider: { id: 'a/b', baseUrl: UP } });
  ok(r.status === 400, '服务商 ID 含「/」被拒');
  r = await admin('/admin/api/config');
  t = await r.text();
  let cfg = JSON.parse(t);
  const goodP = cfg.providers.find((p) => p.id === 'good');
  ok(cfg.providers.length === 5 && goodP.apiKey === 'sk-good-secret-1234567890' && goodP.apiKeyPreview === 'sk-g****7890' && goodP.hasKey === true, '配置接口返回明文 Key（管理端查看/复制，与调用密钥一致）', t.slice(0, 300));
  ok(JSON.stringify(goodP.models) === '["m1","m2","vendor/m3"]', '模型列表按逗号/换行解析');
  ok(cfg.providers[0].id === 'broken', '新建服务商默认排在最上方', JSON.stringify(cfg.providers.map((p) => p.id)));
  // 编辑时 Key 留空 -> 保留原 Key
  r = await admin('/admin/api/providers', { originalId: 'good', provider: { ...providers[0], apiKey: '', note: '备注' } });
  r = await admin('/admin/api/fetch-nothing');
  ok(r.status === 404, '未知管理接口 -> 404');
  r = await admin('/admin/api/providers/fetch-models', { id: 'good' });
  let d = await j(r);
  ok(r.status === 200 && d.models.includes('vendor/m3') && seen.at(-1).auth === 'Bearer sk-good-secret-1234567890', '拉取模型用已保存 Key（编辑留空未清掉 Key）', JSON.stringify(d));
  // 模型列表留空保存：立即落盘、不阻塞上游拉取；提示去点「从服务商拉取」
  r = await admin('/admin/api/providers', { provider: { id: 'autom', baseUrl: `${UP}/good/v1`, apiKey: 'sk-auto' } });
  d = await j(r);
  { const ap = d.providers.find((x) => x.id === 'autom'); ok(r.status === 200 && ap && ap.models.length === 0 && /从服务商拉取/.test(d.modelsNotice || ''), '模型留空保存不自动拉取', JSON.stringify(d).slice(0, 300)); }
  await admin('/admin/api/providers/delete', { id: 'autom' });
  r = await admin('/admin/api/providers/fetch-models', { id: 'bad' });
  d = await j(r);
  ok(r.status === 502 && d.error.includes('upstream exploded'), '拉取模型失败时返回上游原文', JSON.stringify(d));

  // ---- 调用密钥 ----
  r = await req('/v1/models');
  ok(r.status === 401, '无调用密钥 -> 401');
  r = await req('/v1/models', { headers: { Authorization: 'Bearer sk-fr-nope' } });
  ok(r.status === 401, '错误调用密钥 -> 401');
  r = await admin('/admin/api/keys', { name: '笔记本' });
  const key = (await j(r)).key;
  ok(/^sk-fr-[0-9a-f]{48}$/.test(key), '生成调用密钥');
  const keyRow = await db.prepare('SELECT * FROM api_keys').first();
  ok(keyRow && keyRow.raw_key === key, 'D1 记录明文密钥供自用随时查看');
  const listKeysRes = await admin('/admin/api/keys');
  const listKeysData = await j(listKeysRes);
  ok(listKeysData.items && listKeysData.items[0].raw_key === key, '密钥列表包含 raw_key 供前端一键复制与查看');
  const H = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  const chat = (body, extra = {}) => req('/v1/chat/completions', { method: 'POST', headers: { ...H, ...extra }, body: JSON.stringify(body) });

  r = await req('/v1/models', { headers: H });
  d = await j(r);
  const ids = d.data.map((m) => m.id);
  ok(r.status === 200 && ids.includes('good/m1') && ids.includes('good/vendor/m3') && !ids.some((i) => i.startsWith('off/')) && ids.includes('FlareRouter/auto'), '/v1/models 只列启用服务商，带前缀', ids.join(','));

  // ---- 转发 ----
  r = await chat({ model: 'good/m1', messages: [{ role: 'user', content: 'hi' }], temperature: 0.2, tools: [{ type: 'function' }], custom_field: 'keep' });
  d = await j(r);
  let up = seen.at(-1);
  ok(r.status === 200 && d.choices[0].message.content === 'pong from m1' && r.headers.get('x-gateway-provider') === 'good', '服务商/模型 寻址，非流式转发');
  ok(up.body.model === 'm1' && up.auth === 'Bearer sk-good-secret-1234567890' && d.echo.temperature === 0.2 && d.echo.tools && d.echo.custom === 'keep', '上游收到去前缀模型名、上游 Key、参数原样透传');
  r = await chat({ model: 'good/vendor/m3', messages: [{ role: 'user', content: 'hi' }] });
  ok(r.status === 200 && seen.at(-1).body.model === 'vendor/m3', '模型名自身带斜杠也能寻址');
  r = await chat({ model: 'm2', messages: [{ role: 'user', content: 'hi' }] });
  ok(r.status === 200 && r.headers.get('x-gateway-model') === 'm2', '不带前缀的模型名按模型列表匹配');
  r = await chat({ model: 'nope/zzz', messages: [] });
  d = await j(r);
  ok(r.status === 404 && d.error.message.includes('找不到模型'), '未知模型 -> 404 + 原因');
  r = await chat({ model: 'off/m1', messages: [] });
  ok(r.status === 400 && (await j(r)).error.message.includes('已停用'), '停用的服务商 -> 400');
  r = await req('/v1/chat/completions', { method: 'POST', headers: H, body: '{bad json' });
  ok(r.status === 400 && (await j(r)).error.message.includes('不是合法 JSON'), '非法 JSON -> 400 带原文');

  // ---- 容灾 ----
  await admin('/admin/api/settings', { fallbackEnabled: true, fallbackChain: ['bad/x', 'slow/y', 'off/m1', 'good/m1'] });
  r = await chat({ model: 'bad/x', messages: [{ role: 'user', content: 'hi' }] });
  d = await j(r);
  ok(r.status === 200 && d.choices[0].message.content === 'pong from m1' && r.headers.get('x-gateway-attempts') === '3' && r.headers.get('x-gateway-fallback') === '1', '容灾：bad -> slow(超时) -> 跳过停用 -> good', JSON.stringify([...r.headers]));
  r = await chat({ model: 'bad/x', messages: [{ role: 'user', content: 'hi' }] }, { 'x-gateway-fallback': 'off' });
  d = await j(r);
  ok(r.status === 500 && d.error.message.includes('upstream exploded') && d.error.attempts.length === 1, '关闭容灾时直接返回上游原始错误', JSON.stringify(d));
  r = await chat({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] });
  ok(r.status === 200 && r.headers.get('x-gateway-provider') === 'good', 'auto 按容灾链');

  // 全部失败
  await admin('/admin/api/settings', { fallbackChain: ['bad/x', 'slow/y'] });
  r = await chat({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] });
  d = await j(r);
  ok(r.status === 502 && d.error.attempts.length === 2 && d.error.message.includes('请求超时') && d.error.message.includes('upstream exploded'), '全部失败：返回每次尝试的原文', JSON.stringify(d).slice(0, 400));

  await admin('/admin/api/providers', { provider: { id: 'err200', name: '伪200', baseUrl: `${UP}/err200/v1`, apiKey: 'k', models: 'm' } });
  await admin('/admin/api/settings', { fallbackEnabled: true, fallbackChain: ['good/m1'] });
  r = await chat({ model: 'err200/m', messages: [{ role: 'user', content: 'hi' }] });
  d = await j(r);
  ok(r.status === 200 && d.choices?.[0]?.message?.content === 'pong from m1' && r.headers.get('x-gateway-provider') === 'good' && !JSON.stringify(d).includes('quota exceeded'), '同协议 HTTP 200 错误体切换到下一家，不把错误当成功', JSON.stringify(d).slice(0, 300));
  await admin('/admin/api/providers/delete', { id: 'err200' });

  // ---- 流式 ----
  await admin('/admin/api/settings', { fallbackChain: ['bad/x', 'good/m1'] });
  r = await chat({ model: 'good/m2', stream: true, messages: [{ role: 'user', content: '你好' }] });
  t = await r.text();
  const content = (s) => s.split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6))).map((o) => o.choices?.[0]?.delta?.content || '').join('');
  ok(r.status === 200 && r.headers.get('content-type').includes('text/event-stream') && content(t) === '你好，世界' && t.includes('[DONE]'), '流式原样透传', t.slice(0, 200));
  ok(seen.at(-1).body.stream_options?.include_usage === true, '流式自动加 include_usage');

  // 流式脱敏：开启脱敏并测试同协议流式透传暗号还原（杜绝 0 字节与 EmptyStreamError）
  await admin('/admin/api/settings', { privacy: { enabled: true, customWords: ['敏感机密'] } });
  r = await chat({ model: 'good/m2', stream: true, messages: [{ role: 'user', content: '查询 敏感机密 内容' }] });
  t = await r.text();
  ok(r.status === 200 && content(t) === '你好，世界' && t.includes('[DONE]'), '开启隐私脱敏时流式透传正常输出，不丢包不报空流');
  ok(!JSON.stringify(seen.at(-1).body).includes('敏感机密'), '上游收到的请求已被脱敏替换为暗号占位符');
  await admin('/admin/api/settings', { privacy: { enabled: false, customWords: [] } });
  r = await chat({ model: 'bad/x', stream: true, messages: [{ role: 'user', content: 'hi' }] });
  t = await r.text();
  ok(r.status === 200 && content(t) === '你好，世界' && r.headers.get('x-gateway-provider') === 'good', '流式容灾：开始返回前切换到 good');
  r = await chat({ model: 'broken/z', stream: true, messages: [{ role: 'user', content: 'hi' }] }, { 'x-gateway-fallback': 'off' });
  t = await r.text().catch((e) => `ERR ${e}`);
  ok(r.status === 200, '上游流中途断开不致崩溃', t.slice(0, 100));
  await admin('/admin/api/providers', { provider: { id: 'err200', name: '伪200', baseUrl: `${UP}/err200/v1`, apiKey: 'k', models: 'm' } });
  await admin('/admin/api/settings', { fallbackEnabled: true, fallbackChain: ['good/m1'] });
  r = await chat({ model: 'err200/m', stream: true, messages: [{ role: 'user', content: '你好' }] });
  t = await r.text();
  ok(r.status === 200 && content(t) === '你好，世界' && r.headers.get('x-gateway-provider') === 'good', '流式请求遇到 HTTP 200 JSON 错误体时，在写出 SSE 前切换', t.slice(0, 200));
  await admin('/admin/api/providers/delete', { id: 'err200' });

  // ---- embeddings ----
  r = await req('/v1/embeddings', { method: 'POST', headers: H, body: JSON.stringify({ model: 'good/m1', input: 'abc' }) });
  d = await j(r);
  ok(r.status === 200 && d.data[0].embedding.length === 2 && seen.at(-1).path === '/good/v1/embeddings', '/v1/embeddings 转发');
  {
    const huge = 'x'.repeat(25 * 1024 * 1024 + 32);
    const tooBig = async (label, res) => {
      const body = await j(res);
      const msg = (body && body.error && (body.error.message || body.error)) || '';
      ok(res.status === 413 && String(msg).includes('请求体过大') && String(msg).includes(String(25 * 1024 * 1024)), label, JSON.stringify(body).slice(0, 200));
    };
    await tooBig('chat 超过 25MB -> 413', await chat({ model: 'good/m1', messages: [{ role: 'user', content: huge }] }));
    await tooBig('messages 超过 25MB -> 413', await req('/v1/messages', { method: 'POST', headers: H, body: JSON.stringify({ model: 'good/m1', max_tokens: 8, messages: [{ role: 'user', content: huge }] }) }));
    await tooBig('embeddings 超过 25MB -> 413', await req('/v1/embeddings', { method: 'POST', headers: H, body: JSON.stringify({ model: 'good/m1', input: huge }) }));
    await tooBig('count_tokens 超过 25MB -> 413', await req('/v1/messages/count_tokens', { method: 'POST', headers: H, body: JSON.stringify({ model: 'anth/claude-x', messages: [{ role: 'user', content: huge }] }) }));
    await tooBig('图片生成 JSON 超过 25MB -> 413', await req('/v1/images/generations', { method: 'POST', headers: H, body: JSON.stringify({ model: 'good/m1', prompt: huge }) }));
    await tooBig('登录请求体超过 25MB -> 413', await req('/admin/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: huge }) }));
  }

  // ---- 图片 / 语音（对齐控制台网关） ----
  r = await req('/v1/images/generations', { method: 'POST', headers: H, body: JSON.stringify({ model: 'good/m1', prompt: 'a cat', size: '256x256' }) });
  d = await j(r);
  ok(r.status === 200 && d.data[0].url && seen.at(-1).path === '/good/v1/images/generations' && seen.at(-1).body.model === 'm1' && seen.at(-1).body.prompt === 'a cat', '/v1/images/generations 转发并去掉服务商前缀', JSON.stringify(d));
  await admin('/admin/api/settings', { fallbackChain: ['bad/x', 'good/m1'], fallbackEnabled: true });
  r = await req('/v1/images/generations', { method: 'POST', headers: H, body: JSON.stringify({ model: 'auto', prompt: 'failover' }) });
  d = await j(r);
  ok(r.status === 200 && r.headers.get('x-gateway-provider') === 'good' && Number(r.headers.get('x-gateway-attempts')) >= 2, '/v1/images/generations 容灾', JSON.stringify({ status: r.status, h: Object.fromEntries([...r.headers]), d }));

  const boundary = '----flaretest';
  const mp = (fields) => {
    let s = '';
    for (const [name, val] of Object.entries(fields)) {
      s += `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${val}\r\n`;
    }
    s += `--${boundary}--\r\n`;
    return s;
  };
  r = await req('/v1/images/edits', {
    method: 'POST',
    headers: { ...H, 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    body: mp({ model: 'good/m2', prompt: 'edit me' }),
  });
  d = await j(r);
  ok(r.status === 200 && d.data[0].b64_json === 'aaa' && seen.at(-1).path === '/good/v1/images/edits' && d.model === 'm2', '/v1/images/edits multipart 转发', JSON.stringify(d));
  const lf = (fields) => {
    let s = '';
    for (const [name, val] of Object.entries(fields)) {
      s += `--${boundary}\nContent-Disposition: form-data; name="${name}"\n\n${val}\n`;
    }
    s += `--${boundary}--\n`;
    return s;
  };
  r = await req('/v1/images/edits', {
    method: 'POST',
    headers: { ...H, 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    body: lf({ model: 'good/m2', prompt: 'lf edit' }),
  });
  d = await j(r);
  ok(r.status === 200 && d.model === 'm2', 'multipart 使用 LF 时也会把模型名换成上游模型', JSON.stringify(d));
  r = await req('/v1/audio/transcriptions', {
    method: 'POST',
    headers: { ...H, 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    body: mp({ model: 'good/m1', language: 'zh' }),
  });
  d = await j(r);
  ok(r.status === 200 && d.text === '你好世界' && seen.at(-1).path === '/good/v1/audio/transcriptions', '/v1/audio/transcriptions 转发', JSON.stringify(d));
  r = await req('/v1/images/generations', { method: 'POST', headers: H, body: JSON.stringify({ prompt: 'no model' }) });
  ok(r.status === 400, '/v1/images/generations 缺 model -> 400');

  r = await req('/v1/audio/speech', { method: 'POST', headers: H, body: JSON.stringify({ model: 'good/m1', input: '你好', voice: 'alloy' }) });
  t = await r.text();
  ok(r.status === 200 && (r.headers.get('content-type') || '').includes('audio/mpeg') && t.includes('ID3fake-mp3-m1-alloy') && seen.at(-1).path === '/good/v1/audio/speech' && seen.at(-1).body.model === 'm1', '/v1/audio/speech TTS 二进制转发', t.slice(0, 80));
  await admin('/admin/api/settings', { fallbackChain: ['bad/x', 'good/m1'], fallbackEnabled: true });
  r = await req('/v1/audio/speech', { method: 'POST', headers: H, body: JSON.stringify({ model: 'auto', input: 'failover', voice: 'nova' }) });
  t = await r.text();
  ok(r.status === 200 && r.headers.get('x-gateway-provider') === 'good' && Number(r.headers.get('x-gateway-attempts')) >= 2 && t.includes('ID3fake-mp3-m1-nova'), '/v1/audio/speech 容灾', t.slice(0, 80));

  // ================= Anthropic 协议 =================
  r = await admin('/admin/api/providers', { provider: { id: 'anth', name: 'Claude 官方', protocol: 'anthropic', baseUrl: `${UP}/anth`, apiKey: 'sk-ant-secret-1234567890', models: 'claude-x\nclaude-y' } });
  cfg = await j(r);
  const anthP = cfg.providers && cfg.providers.find((p) => p.id === 'anth');
  ok(r.status === 200 && anthP && anthP.protocol === 'anthropic' && cfg.providers.find((p) => p.id === 'good').protocol === 'openai', '服务商协议类型：anthropic 可保存，旧配置默认 openai', JSON.stringify(cfg).slice(0, 300));
  await admin('/admin/api/providers', { provider: { id: 'anthbad', name: '过载的 Claude', protocol: 'anthropic', baseUrl: `${UP}/anthbad/v1`, apiKey: 'sk-ant-bad', models: 'claude-z' } });
  r = await admin('/admin/api/providers/fetch-models', { id: 'anth' });
  d = await j(r);
  up = seen.at(-1);
  ok(r.status === 200 && JSON.stringify(d.models) === '["claude-x","claude-y"]' && d.limits && d.limits['claude-y'] === 64000 && d.limits['claude-x'] == null && up.path === '/anth/v1/models?limit=1000' && up.xkey === 'sk-ant-secret-1234567890' && up.ver === '2023-06-01' && !up.auth, 'anthropic 拉取模型：/v1/models + x-api-key + anthropic-version', JSON.stringify({ d, up }));

  const XH = { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' };
  const msgs = (b, extra = {}) => req('/v1/messages', { method: 'POST', headers: { ...XH, ...extra }, body: JSON.stringify(b) });
  await admin('/admin/api/providers', { provider: { id: 'err200', name: '伪200', baseUrl: `${UP}/err200/v1`, apiKey: 'k', models: 'm' } });
  await admin('/admin/api/settings', { fallbackEnabled: true, fallbackChain: ['good/m1'] });
  r = await msgs({ model: 'err200/m', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] });
  d = await j(r);
  ok(r.status === 200 && d.type === 'message' && d.content?.[0]?.text === 'pong from m1' && d.content.length === 1 && !JSON.stringify(d).includes('quota exceeded'), '跨协议 HTTP 200 错误体不转成空的 end_turn', JSON.stringify(d).slice(0, 300));
  await admin('/admin/api/providers/delete', { id: 'err200' });
  await admin('/admin/api/providers', { provider: { id: 'html200', name: 'HTML200', protocol: 'openai', baseUrl: `${UP}/html200/v1`, apiKey: 'k', models: 'm' } });
  await admin('/admin/api/settings', { fallbackEnabled: true, fallbackChain: ['good/m1'] });
  {
    const before = seen.length;
    r = await msgs({ model: 'html200/m', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] });
    d = await j(r);
    const paths = seen.slice(before).map((s) => s.path);
    ok(r.status === 502 && d.type === 'error' && /不是 JSON/.test(d.error.message) && paths.some((p) => String(p).includes('html200')) && !paths.some((p) => String(p).includes('/good/')), '跨协议 200 但不是 JSON 时停止切换，不再请求下一家', JSON.stringify({ status: r.status, d, paths }));
  }
  await admin('/admin/api/providers/delete', { id: 'html200' });
  const parseSSE = (s) => s.split('\n\n').filter((x) => x.trim()).map((blk) => {
    const ev = (blk.match(/^event: (.*)$/m) || [])[1];
    const da = (blk.match(/^data: (.*)$/m) || [])[1];
    let data = null; try { data = JSON.parse(da); } catch { data = da; }
    return { ev, data };
  });

  // 鉴权
  r = await req('/v1/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  d = await j(r);
  ok(r.status === 401 && d.type === 'error' && d.error.type === 'authentication_error', '/v1/messages 无密钥 -> 401（Anthropic 错误格式）', JSON.stringify(d));
  r = await req('/v1/messages', { method: 'POST', headers: { ...XH, 'x-api-key': 'sk-fr-wrong' }, body: '{}' });
  ok(r.status === 401, '/v1/messages 错误 x-api-key -> 401');

  // 透传（非流式）
  const anthBody = { model: 'anth/claude-x', max_tokens: 100, system: [{ type: 'text', text: '你是助手', cache_control: { type: 'ephemeral' } }], messages: [{ role: 'user', content: 'hi' }], thinking: { type: 'enabled', budget_tokens: 1024 } };
  r = await msgs(anthBody, { 'anthropic-beta': 'interleaved-thinking-2025-05-14' });
  d = await j(r);
  up = seen.at(-1);
  ok(r.status === 200 && d.type === 'message' && d.content[0].text === 'claude pong from claude-x' && r.headers.get('x-gateway-protocol') === 'anthropic->anthropic', 'x-api-key 鉴权 + Anthropic 透传（非流式）', JSON.stringify(d));
  ok(up.path === '/anth/v1/messages' && up.body.model === 'claude-x' && JSON.stringify({ ...up.body, model: anthBody.model }) === JSON.stringify(anthBody) && up.xkey === 'sk-ant-secret-1234567890' && up.beta === 'interleaved-thinking-2025-05-14' && !up.auth, '透传：只换 model，其余字段与 anthropic-beta 原样', JSON.stringify(up));
  r = await req('/v1/messages', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'claude-y', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }) });
  ok(r.status === 200 && seen.at(-1).ver === '2023-06-01' && seen.at(-1).body.model === 'claude-y', '/v1/messages 也接受 Bearer；缺 anthropic-version 时补默认值');

  // 透传（流式）
  r = await msgs({ ...anthBody, stream: true });
  t = await r.text();
  let evs = parseSSE(t);
  ok(r.status === 200 && evs[0].ev === 'message_start' && evs.at(-1).ev === 'message_stop' && evs.filter((e) => e.ev === 'content_block_delta').map((e) => e.data.delta.text).join('') === '克劳德' && t.includes('event: ping'), 'Anthropic 流式原样透传', t.slice(0, 200));
  await admin('/admin/api/providers', { provider: { id: 'errin', name: '流内错误', baseUrl: `${UP}/errin/v1`, apiKey: 'k', models: 'm' } });
  r = await msgs({ model: 'errin/m', max_tokens: 8, stream: true, messages: [{ role: 'user', content: 'hi' }] }, { 'x-gateway-fallback': 'off' });
  t = await r.text();
  evs = parseSSE(t);
  {
    const errAt = evs.findIndex((e) => e.ev === 'error');
    ok(errAt >= 0 && !evs.slice(errAt + 1).some((e) => e.ev === 'message_delta' || e.ev === 'message_stop'), 'OpenAI 流内 error 之后不再补 message_delta/message_stop', evs.map((e) => e.ev).join(','));
  }
  r = await chat({ model: 'anth/claude-x', stream: true, messages: [{ role: 'user', content: 'stream-error' }] }, { 'x-gateway-fallback': 'off' });
  t = await r.text();
  ok(t.includes('boom-anth') && !t.includes('[DONE]') && !/"finish_reason":"stop"/.test(t), 'Anthropic 流内 error 之后不再补成功 chunk 和 [DONE]', t.slice(0, 300));
  await sleep(400);
  r = await admin('/admin/api/logs?limit=20');
  d = await j(r);
  ok(d.items.some((l) => l.provider_id === 'errin' && l.status === 502 && /boom/.test(l.error || '')), '流内错误的日志状态记为失败', JSON.stringify(d.items.find((l) => l.provider_id === 'errin')));
  await admin('/admin/api/providers/delete', { id: 'errin' });

  // /v1/messages → OpenAI 上游（非流式）
  const img = 'iVBORw0KGgo=';
  const convBody = {
    model: 'good/m1', max_tokens: 200, temperature: 0.3, stop_sequences: ['END'],
    system: '系统提示',
    tools: [{ name: 'get_weather', description: '查天气', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }, { type: 'web_search_20250305', name: 'web_search' }],
    tool_choice: { type: 'auto' },
    messages: [
      { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: img } }] },
      { role: 'assistant', content: [{ type: 'text', text: '我查一下' }, { type: 'tool_use', id: 'toolu_01', name: 'get_weather', input: { city: '上海' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_01', content: [{ type: 'text', text: '晴 25 度' }] }, { type: 'text', text: '谢谢，再说一句' }] },
    ],
  };
  r = await msgs(convBody);
  d = await j(r);
  up = seen.at(-1);
  const um = up.body.messages || [];
  ok(up.path === '/good/v1/chat/completions' && up.auth === 'Bearer sk-good-secret-1234567890' && um[0].role === 'system' && um[0].content === '系统提示'
    && um[1].content[1].type === 'image_url' && um[1].content[1].image_url.url === `data:image/png;base64,${img}`
    && um[2].role === 'assistant' && um[2].content === '我查一下' && um[2].tool_calls[0].id === 'toolu_01' && JSON.parse(um[2].tool_calls[0].function.arguments).city === '上海'
    && um[3].role === 'tool' && um[3].tool_call_id === 'toolu_01' && um[3].content === '晴 25 度' && um[4].role === 'user' && um[4].content === '谢谢，再说一句',
  'Anthropic→OpenAI 请求：system、多轮、图片、tool_use、tool_result 转换', JSON.stringify(um));
  ok(up.body.max_tokens === 200 && up.body.temperature === 0.3 && JSON.stringify(up.body.stop) === '["END"]' && up.body.tools.length === 1 && up.body.tools[0].function.parameters.properties.city && up.body.tool_choice === 'auto' && !up.body.system, 'Anthropic→OpenAI 请求：参数与 tools 转换（丢弃服务端工具）', JSON.stringify(up.body).slice(0, 400));

  r = await msgs({
    model: 'good/m1', max_tokens: 40,
    messages: [
      { role: 'user', content: '查一下' },
      { role: 'assistant', content: [{ type: 'text', text: '我搜一下' }, { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: '天气' } }] },
      { role: 'user', content: [
        { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [{ type: 'web_search_result', title: '晴', url: 'https://example.com/w' }] },
        { type: 'text', text: '总结' },
      ] },
    ],
  });
  up = seen.at(-1);
  {
    const sm = up.body.messages || [];
    const asst = sm.find((m) => m.role === 'assistant');
    const toolMsg = sm.find((m) => m.role === 'tool');
    const callId = asst && asst.tool_calls && asst.tool_calls[0] && asst.tool_calls[0].id;
    ok(
      r.status === 200 && asst && asst.tool_calls && asst.tool_calls[0].function.name === 'web_search'
        && toolMsg && toolMsg.tool_call_id === callId && String(toolMsg.content).includes('晴')
        && sm.some((m) => m.role === 'user' && (m.content === '总结' || (Array.isArray(m.content) && m.content.some((c) => c.text === '总结')))),
      'server_tool_use 与 web_search_tool_result 成对转成 tool_calls / tool 消息',
      JSON.stringify(sm),
    );
  }
  ok(r.status === 200 && d.type === 'message' && d.role === 'assistant' && d.model === 'good/m1' && d.content[0].type === 'text' && d.content[0].text === 'pong from m1' && d.stop_reason === 'end_turn' && d.usage.input_tokens === 6 && d.usage.output_tokens === 3 && d.usage.cache_read_input_tokens === 4 && r.headers.get('x-gateway-protocol') === 'anthropic->openai', 'OpenAI→Anthropic 响应（非流式，usage 含缓存）', JSON.stringify(d));

  // tool_use 非流式
  const toolAsk = { model: 'good/m1', max_tokens: 100, tools: [convBody.tools[0]], messages: [{ role: 'user', content: 'weather in 广州?' }] };
  r = await msgs(toolAsk);
  d = await j(r);
  ok(r.status === 200 && d.stop_reason === 'tool_use' && d.content[0].type === 'tool_use' && d.content[0].id === 'call_n1' && d.content[0].name === 'get_weather' && d.content[0].input.city === '广州', 'OpenAI tool_calls → Anthropic tool_use（id 去掉非法字符）', JSON.stringify(d));

  // /v1/messages → OpenAI 上游（流式）
  r = await msgs({ model: 'good/m1', max_tokens: 50, stream: true, messages: [{ role: 'user', content: '你好' }] });
  t = await r.text();
  evs = parseSSE(t);
  const names = evs.map((e) => e.ev);
  ok(r.status === 200 && r.headers.get('content-type').includes('text/event-stream') && names[0] === 'message_start' && names[1] === 'content_block_start' && names.at(-3) === 'content_block_stop' && names.at(-2) === 'message_delta' && names.at(-1) === 'message_stop' && evs.every((e) => e.data && e.data.type === e.ev), 'OpenAI 流 → Anthropic 事件顺序', names.join(','));
  const md = evs.find((e) => e.ev === 'message_delta');
  ok(evs.filter((e) => e.ev === 'content_block_delta').map((e) => e.data.delta.text).join('') === '你好，世界' && md.data.delta.stop_reason === 'end_turn' && md.data.usage.output_tokens === 5 && seen.at(-1).body.stream_options?.include_usage === true, 'OpenAI 流 → Anthropic：文字、stop_reason、usage', JSON.stringify(md));

  // tool_use 流式
  r = await msgs({ ...toolAsk, stream: true });
  t = await r.text();
  evs = parseSSE(t);
  const toolStart = evs.find((e) => e.ev === 'content_block_start' && e.data.content_block.type === 'tool_use');
  const pj = evs.filter((e) => e.ev === 'content_block_delta' && e.data.delta.type === 'input_json_delta' && e.data.index === toolStart?.data.index).map((e) => e.data.delta.partial_json).join('');
  const md2 = evs.find((e) => e.ev === 'message_delta');
  ok(toolStart && toolStart.data.content_block.id === 'call_s1' && toolStart.data.content_block.name === 'get_weather' && JSON.parse(pj).city === '杭州' && md2.data.delta.stop_reason === 'tool_use' && evs.filter((e) => e.ev === 'content_block_start').length === 2, 'OpenAI 流式 tool_calls → Anthropic tool_use + input_json_delta', t.slice(0, 600));
  r = await msgs({ model: 'good/m1', max_tokens: 40, stream: true, tools: [convBody.tools[0]], messages: [{ role: 'user', content: 'no-usage-tools' }] });
  t = await r.text();
  evs = parseSSE(t);
  {
    const mdU = evs.find((e) => e.ev === 'message_delta');
    const startU = evs.find((e) => e.ev === 'message_start');
    ok(
      startU?.data?.message?.usage?.input_tokens === 0
        && mdU?.data?.usage
        && Object.prototype.hasOwnProperty.call(mdU.data.usage, 'input_tokens')
        && mdU.data.usage.output_tokens > 0,
      '上游不回 usage 时 message_delta 仍带 input/output，且工具参数计入 output',
      JSON.stringify({ start: startU?.data?.message?.usage, delta: mdU?.data?.usage }),
    );
  }

  // 并行工具：OpenAI 会交错推送多个 index，必须等一块参数收齐再关闭
  r = await msgs({
    model: 'good/m1', max_tokens: 80, stream: true,
    tools: [
      { name: 'get_weather', input_schema: { type: 'object', properties: {} } },
      { name: 'get_time', input_schema: { type: 'object', properties: {} } },
    ],
    messages: [{ role: 'user', content: 'parallel-tools' }],
  });
  t = await r.text();
  evs = parseSSE(t);
  {
    const toolStarts = evs.filter((e) => e.ev === 'content_block_start' && e.data?.content_block?.type === 'tool_use');
    const argsOf = (index) => evs.filter((e) => e.ev === 'content_block_delta' && e.data?.index === index && e.data?.delta?.type === 'input_json_delta').map((e) => e.data.delta.partial_json).join('');
    const pos = (pred) => evs.findIndex(pred);
    const i0 = toolStarts[0]?.data.index;
    const i1 = toolStarts[1]?.data.index;
    const stop0 = pos((e) => e.ev === 'content_block_stop' && e.data?.index === i0);
    const stop1 = pos((e) => e.ev === 'content_block_stop' && e.data?.index === i1);
    const delta0 = pos((e) => e.ev === 'content_block_delta' && e.data?.index === i0 && e.data?.delta?.type === 'input_json_delta');
    const start1 = pos((e) => e.ev === 'content_block_start' && e.data?.index === i1);
    let city = null; let tz = null; let parseOk = false;
    try { city = JSON.parse(argsOf(i0)).city; tz = JSON.parse(argsOf(i1)).tz; parseOk = true; } catch { /* 参数被串块时 JSON 非法 */ }
    ok(
      r.status === 200 && toolStarts.length === 2 && toolStarts[0].data.content_block.name === 'get_weather' && toolStarts[1].data.content_block.name === 'get_time'
        && parseOk && city === 'Paris' && tz === 'UTC'
        && delta0 >= 0 && delta0 < stop0 && stop0 < start1 && start1 < stop1
        && evs.find((e) => e.ev === 'message_delta')?.data?.delta?.stop_reason === 'tool_use',
      '并行 tool_calls 按块收齐参数后再 content_block_stop，两段 JSON 不串',
      t.slice(0, 900),
    );
  }

  // /v1/chat/completions → Anthropic 上游（非流式）
  r = await chat({
    model: 'anth/claude-x', temperature: 1.5, stop: 'STOP', tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }], tool_choice: 'required',
    messages: [
      { role: 'system', content: '系统A' },
      { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${img}` } }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'get_weather', arguments: '{"city":"深圳"}' } }] },
      { role: 'tool', tool_call_id: 'call_9', content: '多云' },
      { role: 'user', content: '然后呢' },
    ],
  });
  d = await j(r);
  up = seen.at(-1);
  const am = up.body.messages || [];
  ok(up.path === '/anth/v1/messages' && up.xkey === 'sk-ant-secret-1234567890' && up.body.system === '系统A' && up.body.max_tokens === 4096 && up.body.temperature === 1 && JSON.stringify(up.body.stop_sequences) === '["STOP"]'
    && up.body.tools[0].input_schema.properties.city && up.body.tool_choice.type === 'any'
    && am[0].role === 'user' && am[0].content[1].type === 'image' && am[0].content[1].source.media_type === 'image/jpeg'
    && am[1].role === 'assistant' && am[1].content[0].type === 'tool_use' && am[1].content[0].input.city === '深圳'
    && am[2].role === 'user' && am[2].content[0].type === 'tool_result' && am[2].content[0].tool_use_id === 'call_9' && am[2].content[1].text === '然后呢',
  'OpenAI→Anthropic 请求：system、图片、tool_calls、tool 消息合并、max_tokens 默认、温度截断', JSON.stringify(up.body).slice(0, 600));
  r = await chat({ model: 'anth/claude-x', response_format: { type: 'json_object' }, messages: [{ role: 'user', content: 'hi' }] });
  ok(String(seen.at(-1).body.system || '').includes('JSON'), 'response_format=json_object 折进 Anthropic system', JSON.stringify(seen.at(-1).body.system));
  r = await msgs({ model: 'good/o3-mini', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] });
  ok(seen.at(-1).body.max_completion_tokens === 32 && seen.at(-1).body.max_tokens == null, 'o 系列上游使用 max_completion_tokens', JSON.stringify({ max_tokens: seen.at(-1).body.max_tokens, max_completion_tokens: seen.at(-1).body.max_completion_tokens }));
  r = await chat({ model: 'anth/claude-y', messages: [{ role: 'user', content: 'hi' }] });
  ok(seen.at(-1).body.max_tokens === 64000, '上游模型列表给了输出上限时，缺省 max_tokens 用该上限', JSON.stringify(seen.at(-1).body.max_tokens));
  r = await chat({ model: 'anth/claude-y', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] });
  ok(seen.at(-1).body.max_tokens === 100, '调用方显式 max_tokens 优先于上游上限', JSON.stringify(seen.at(-1).body.max_tokens));
  r = await chat({ model: 'anth/claude-x', max_tokens: 0, messages: [{ role: 'user', content: 'hi' }] });
  ok(seen.at(-1).body.max_tokens === 0, '显式 max_tokens: 0 不会被默认值替换', JSON.stringify(seen.at(-1).body.max_tokens));
  r = await chat({ model: 'anth/claude-x', max_completion_tokens: 123, messages: [{ role: 'user', content: 'hi' }] });
  ok(seen.at(-1).body.max_tokens === 123, '只传 max_completion_tokens 时映射为 Anthropic max_tokens', JSON.stringify(seen.at(-1).body.max_tokens));
  ok(r.status === 200 && d.object === 'chat.completion' && d.choices[0].message.content === 'claude pong from claude-x' && d.choices[0].finish_reason === 'stop' && d.usage.prompt_tokens === 16 && d.usage.completion_tokens === 4 && d.usage.prompt_tokens_details?.cached_tokens === 5 && d.model === 'anth/claude-x', 'Anthropic→OpenAI 响应（非流式，usage 含缓存）', JSON.stringify(d));
  r = await chat({ model: 'anth/claude-x', tools: [{ type: 'function', function: { name: 'get_weather', parameters: {} } }], messages: [{ role: 'user', content: 'weather?' }] });
  d = await j(r);
  ok(d.choices[0].finish_reason === 'tool_calls' && d.choices[0].message.content === '好的' && d.choices[0].message.tool_calls[0].id === 'toolu_n1' && JSON.parse(d.choices[0].message.tool_calls[0].function.arguments).city === '北京', 'Anthropic tool_use → OpenAI tool_calls', JSON.stringify(d));
  r = await chat({
    model: 'anth/claude-x',
    messages: [
      { role: 'assistant', content: null, tool_calls: [{ id: '', type: 'function', function: { name: 'get_weather', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: '', content: 'ok' },
      { role: 'user', content: '然后呢' },
    ],
  });
  up = seen.at(-1);
  {
    const asstEmpty = (up.body.messages || []).find((m) => m.role === 'assistant');
    const userEmpty = (up.body.messages || []).find((m) => m.role === 'user');
    const id1 = (asstEmpty?.content || []).find((b) => b.type === 'tool_use')?.id;
    const id2 = (userEmpty?.content || []).find((b) => b.type === 'tool_result')?.tool_use_id;
    ok(id1 && id1 === id2, '空 tool id 在同一次请求里配对成同一个 id', JSON.stringify({ id1, id2, messages: up.body.messages }));
  }
  r = await chat({
    model: 'anth/claude-x',
    messages: [
      { role: 'user', content: '第一轮' },
      { role: 'system', content: '中途提醒' },
      { role: 'user', content: '第二轮' },
    ],
  });
  up = seen.at(-1);
  ok(up.body.system === '中途提醒' && up.body.messages.length === 2 && up.body.messages[0].content[0].text === '第一轮' && up.body.messages[1].content[0].text === '第二轮', '对话中间的 system 不会把两条 user 粘成一条', JSON.stringify(up.body));

  r = await msgs({ model: 'good/m1', max_tokens: 20, messages: [{ role: 'user', content: 'show-reasoning' }] });
  d = await j(r);
  ok(d.content?.[0]?.type === 'thinking' && d.content[0].thinking === '先想一下' && d.content[0].signature === 'sig_from_oa' && d.content[1]?.text === '答案', 'OpenAI reasoning_content 转成 Anthropic thinking 块', JSON.stringify(d.content));
  r = await msgs({ model: 'good/m1', max_tokens: 20, stream: true, messages: [{ role: 'user', content: 'show-reasoning' }] });
  t = await r.text();
  evs = parseSSE(t);
  ok(evs.some((e) => e.ev === 'content_block_delta' && e.data?.delta?.type === 'thinking_delta' && e.data.delta.thinking === '先想一下') && evs.filter((e) => e.data?.delta?.type === 'text_delta').map((e) => e.data.delta.text).join('') === '答案', 'OpenAI 流式 reasoning_content 转成 thinking_delta', t.slice(0, 400));
  r = await chat({ model: 'anth/claude-x', messages: [{ role: 'user', content: 'need-signature' }] });
  d = await j(r);
  ok(d.choices?.[0]?.message?.reasoning_content === '先想一下' && d.choices[0].message.reasoning_signature === 'sig_abc' && d.choices[0].message.content === '答案', 'Anthropic thinking 签名写入 reasoning_signature', JSON.stringify(d.choices?.[0]?.message));
  r = await chat({
    model: 'anth/claude-x',
    messages: [
      { role: 'assistant', content: '答案', reasoning_content: '先想一下', reasoning_signature: 'sig_ok' },
      { role: 'user', content: '继续' },
    ],
  });
  up = seen.at(-1);
  {
    const th = (up.body.messages.find((m) => m.role === 'assistant')?.content || []).find((b) => b.type === 'thinking');
    ok(th && th.thinking === '先想一下' && th.signature === 'sig_ok', '带签名的 reasoning 送回 Anthropic thinking 块', JSON.stringify(up.body.messages));
  }
  r = await chat({
    model: 'anth/claude-x',
    messages: [
      { role: 'assistant', content: '答案', reasoning_content: '没有签名' },
      { role: 'user', content: '继续' },
    ],
  });
  up = seen.at(-1);
  ok(!(up.body.messages.find((m) => m.role === 'assistant')?.content || []).some((b) => b.type === 'thinking'), '没有签名的 reasoning 不会变成 thinking 块', JSON.stringify(up.body.messages));
  r = await msgs({
    model: 'anth/claude-x', max_tokens: 8,
    messages: [
      { role: 'assistant', content: [{ type: 'thinking', thinking: '未签名思路' }, { type: 'text', text: '好' }] },
      { role: 'user', content: '继续 need-plain' },
    ],
  });
  up = seen.at(-1);
  {
    const blocks = up.body.messages.find((m) => m.role === 'assistant')?.content || [];
    ok(!blocks.some((b) => b.type === 'thinking') && blocks.some((b) => b.type === 'text' && b.text === '未签名思路'), '透传前把无签名 thinking 改成文本', JSON.stringify(blocks));
  }

  // /v1/chat/completions → Anthropic 上游（流式）
  r = await chat({ model: 'anth/claude-x', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'hi' }] });
  t = await r.text();
  const chunks = t.split('\n\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)));
  ok(r.status === 200 && content(t) === '克劳德' && t.trim().endsWith('data: [DONE]') && chunks[0].choices[0].delta.role === 'assistant' && chunks.some((c) => c.choices[0]?.finish_reason === 'stop') && chunks.at(-1).usage?.total_tokens === 27 && chunks.every((c) => c.object === 'chat.completion.chunk'), 'Anthropic 流 → OpenAI chunk（含 include_usage）', t.slice(0, 300));
  r = await chat({ model: 'anth/claude-x', stream: true, tools: [{ type: 'function', function: { name: 'get_weather', parameters: {} } }], messages: [{ role: 'user', content: 'weather?' }] });
  t = await r.text();
  const tch = t.split('\n\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)));
  const tcs = tch.flatMap((c) => c.choices?.[0]?.delta?.tool_calls || []);
  ok(tcs[0]?.id === 'toolu_s1' && tcs[0].function.name === 'get_weather' && JSON.parse(tcs.map((x) => x.function.arguments || '').join('')).city === '上海' && tch.some((c) => c.choices?.[0]?.finish_reason === 'tool_calls') && content(t) === '查一下' && !tch.some((c) => c.usage), 'Anthropic 流式 tool_use → OpenAI tool_calls（未要 usage 不发）', t.slice(0, 500));

  // count_tokens
  r = await req('/v1/messages/count_tokens', { method: 'POST', headers: XH, body: JSON.stringify({ model: 'anth/claude-x', messages: [{ role: 'user', content: 'hi' }] }) });
  d = await j(r);
  ok(r.status === 200 && d.input_tokens === 42 && seen.at(-1).path === '/anth/v1/messages/count_tokens' && seen.at(-1).body.model === 'claude-x', 'count_tokens：anthropic 上游直接转发');
  r = await req('/v1/messages/count_tokens', { method: 'POST', headers: XH, body: JSON.stringify({ model: 'good/m1', system: '系统', messages: [{ role: 'user', content: '你好你好你好' }] }) });
  d = await j(r);
  ok(r.status === 200 && d.input_tokens > 0 && r.headers.get('x-gateway-estimated') === '1', 'count_tokens：openai 上游返回估算', JSON.stringify(d));
  r = await req('/v1/messages/count_tokens', { method: 'POST', headers: XH, body: JSON.stringify([{ model: 'good/m1' }]) });
  d = await j(r);
  ok(r.status === 400 && d.type === 'error' && /JSON 对象/.test(d.error.message), 'count_tokens 拒绝 JSON 数组', JSON.stringify(d));
  r = await req('/v1/messages/count_tokens', { method: 'POST', headers: XH, body: JSON.stringify({ model: 'good/m1', messages: [null, { role: 'user', content: '你好' }] }) });
  d = await j(r);
  ok(r.status === 200 && d.input_tokens > 0, 'count_tokens 跳过 null 消息而不是 500', JSON.stringify(d));
  await admin('/admin/api/settings', { fallbackEnabled: true, fallbackChain: ['good/m1', 'anth/claude-x'] });
  {
    const before = seen.length;
    r = await req('/v1/messages/count_tokens', { method: 'POST', headers: XH, body: JSON.stringify({ model: 'anthbad/claude-z', messages: [{ role: 'user', content: 'hi' }] }) });
    d = await j(r);
    const paths = seen.slice(before).map((s) => s.path);
    ok(r.status === 200 && d.input_tokens === 42 && r.headers.get('x-gateway-estimated') !== '1' && r.headers.get('x-gateway-provider') === 'anth' && paths.some((p) => String(p).includes('/anth/v1/messages/count_tokens')) && !paths.some((p) => String(p).includes('/good/')), 'count_tokens：Anthropic 失败后跳过 OpenAI 估算，继续问下一家 Anthropic', JSON.stringify({ d, h: r.headers.get('x-gateway-provider'), paths }));
  }

  // 跨协议容灾
  await admin('/admin/api/settings', { fallbackEnabled: true, fallbackChain: ['anthbad/claude-z', 'good/m1', 'anth/claude-x'] });
  r = await msgs({ model: 'anthbad/claude-z', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] });
  d = await j(r);
  ok(r.status === 200 && d.type === 'message' && d.content[0].text === 'pong from m1' && r.headers.get('x-gateway-attempts') === '2' && r.headers.get('x-gateway-protocol') === 'anthropic->openai', '跨协议容灾：/v1/messages anthropic(529) → openai', JSON.stringify(d));
  await admin('/admin/api/settings', { fallbackChain: ['bad/x', 'anth/claude-x'] });
  r = await chat({ model: 'bad/x', messages: [{ role: 'user', content: 'hi' }] });
  d = await j(r);
  ok(r.status === 200 && d.choices[0].message.content === 'claude pong from claude-x' && r.headers.get('x-gateway-protocol') === 'openai->anthropic' && r.headers.get('x-gateway-fallback') === '1', '跨协议容灾：/v1/chat/completions openai(500) → anthropic', JSON.stringify(d));
  r = await chat({ model: 'bad/x', stream: true, messages: [{ role: 'user', content: 'hi' }] });
  t = await r.text();
  ok(r.status === 200 && content(t) === '克劳德' && r.headers.get('x-gateway-provider') === 'anth', '跨协议容灾（流式）：开始前切到 anthropic 并转成 OpenAI chunk', t.slice(0, 200));

  // 错误格式：保留上游原文
  r = await msgs({ model: 'anthbad/claude-z', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }, { 'x-gateway-fallback': 'off' });
  d = await j(r);
  ok(r.status === 529 && d.type === 'error' && d.error.type === 'overloaded_error' && d.error.message.includes('Overloaded upstream anth 原文') && d.error.attempts.length === 1, '入口 Anthropic：错误按 Anthropic 格式，保留上游原文', JSON.stringify(d));
  await admin('/admin/api/settings', { fallbackChain: ['anthbad/claude-z', 'bad/x'] });
  r = await msgs({ model: 'auto', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] });
  d = await j(r);
  ok(r.status === 500 && d.type === 'error' && d.error.message.includes('Overloaded upstream anth 原文') && d.error.message.includes('upstream exploded'), '入口 Anthropic 全部失败：每次尝试原文都在', JSON.stringify(d).slice(0, 300));
  r = await chat({ model: 'anthbad/claude-z', messages: [{ role: 'user', content: 'hi' }] }, { 'x-gateway-fallback': 'off' });
  d = await j(r);
  ok(r.status === 529 && d.error && d.error.type === 'upstream_error' && d.error.message.includes('Overloaded upstream anth 原文'), '入口 OpenAI 调 anthropic 失败：OpenAI 格式 + 上游原文', JSON.stringify(d));
  r = await msgs({ model: 'nope/zz', messages: [] });
  d = await j(r);
  ok(r.status === 404 && d.type === 'error' && d.error.type === 'not_found_error' && d.error.message.includes('找不到模型'), '/v1/messages 未知模型 -> Anthropic 格式 404');
  r = await req('/v1/messages', { method: 'POST', headers: XH, body: '{bad' });
  d = await j(r);
  ok(r.status === 400 && d.type === 'error' && d.error.message.includes('不是合法 JSON'), '/v1/messages 非法 JSON -> Anthropic 格式 400');

  // embeddings 不发给 anthropic 服务商
  r = await req('/v1/embeddings', { method: 'POST', headers: { ...H, 'x-gateway-fallback': 'off' }, body: JSON.stringify({ model: 'anth/claude-x', input: 'a' }) });
  d = await j(r);
  ok(r.status === 502 && d.error.message.includes('不支持 /embeddings'), 'anthropic 服务商不接 embeddings（跳过并说明）', JSON.stringify(d));

  // /v1/models 兼容两种格式
  r = await req('/v1/models', { headers: XH });
  d = await j(r);
  ok(r.status === 200 && d.has_more === false && d.data.some((m) => m.id === 'anth/claude-x' && m.type === 'model' && m.display_name && m.object === 'model'), '/v1/models 带 Anthropic 字段，x-api-key 可用');

  // 日志协议字段
  await sleep(400);
  r = await admin('/admin/api/logs?limit=200');
  d = await j(r);
  ok(d.items.some((l) => l.endpoint === 'messages' && l.client_protocol === 'anthropic' && l.upstream_protocol === 'openai' && l.status === 200)
    && d.items.some((l) => l.endpoint === 'chat/completions' && l.client_protocol === 'openai' && l.upstream_protocol === 'anthropic')
    && d.items.some((l) => l.client_protocol === 'anthropic' && l.upstream_protocol === 'anthropic' && l.stream && l.prompt_tokens === 21 && l.completion_tokens === 6), '日志记录入口协议与上游协议（含 Anthropic 流式 usage）');
  const crossLog = d.items.find((l) => l.client_protocol === 'anthropic' && l.fallback && l.upstream_protocol === 'openai');
  ok(crossLog && crossLog.trail[0].protocol === 'anthropic' && crossLog.trail[0].error.includes('Overloaded upstream anth 原文'), '跨协议容灾日志：失败尝试带协议与原文', JSON.stringify(crossLog && crossLog.trail));
  r = await admin('/admin/api/logs?protocol=anthropic');
  d = await j(r);
  ok(d.items.length > 0 && d.items.every((l) => l.client_protocol === 'anthropic' || l.upstream_protocol === 'anthropic'), '日志按协议筛选');
  await admin('/admin/api/settings', { fallbackChain: ['bad/x', 'good/m1'] });

  // 转换后的流中途断开：给客户端补一个 Anthropic error 事件
  r = await msgs({ model: 'broken/z', max_tokens: 10, stream: true, messages: [{ role: 'user', content: 'hi' }] }, { 'x-gateway-fallback': 'off' });
  t = await r.text().catch((e) => `ERR ${e}`);
  evs = parseSSE(t);
  ok(r.status === 200 && evs[0].ev === 'message_start' && evs.some((e) => e.ev === 'content_block_delta' && e.data.delta.text === '半') && evs.at(-1).ev === 'error' && /流读取中断/.test(evs.at(-1).data.error.message), '转换流中途断开：先转发已收到内容，再发 error 事件（原文）', t.slice(0, 400));

  // ================= OpenAI Responses 协议 =================
  r = await admin('/admin/api/providers', {
    provider: {
      id: 'resp',
      name: 'Responses 官方',
      protocol: 'responses',
      baseUrl: `${UP}/resp/v1`,
      apiKey: 'sk-11111111112222222222333333333366',
      models: 'resp-m1\nresp-m2',
    },
  });
  cfg = await j(r);
  const respP = cfg.providers && cfg.providers.find((p) => p.id === 'resp');
  ok(r.status === 200 && respP && respP.protocol === 'responses', '服务商协议类型：responses 可保存');

  r = await admin('/admin/api/providers/fetch-models', { id: 'resp' });
  d = await j(r);
  ok(r.status === 200 && JSON.stringify(d.models) === '["resp-m1","resp-m2"]', 'responses 拉取模型：/v1/models + Bearer Key');

  const responsesReq = (b, extra = {}) =>
    req('/v1/responses', {
      method: 'POST',
      headers: { ...H, ...extra },
      body: JSON.stringify(b),
    });

  // 1. 原生透传：非流式
  r = await responsesReq({ model: 'resp/resp-m1', input: 'hi' });
  d = await j(r);
  ok(
    r.status === 200 &&
      d.object === 'response' &&
      d.status === 'completed' &&
      d.output?.[0]?.content?.[0]?.type === 'output_text' &&
      d.output?.[0]?.content?.[0]?.text?.includes('responses pong from resp-m1') &&
      d.usage?.input_tokens === 12 &&
      d.usage?.output_tokens === 6 &&
      r.headers.get('x-gateway-protocol') === 'responses->responses',
    'Responses 原生透传（非流式）',
    JSON.stringify(d)
  );

  // 2. 原生透传：流式 SSE
  r = await responsesReq({ model: 'resp/resp-m1', input: 'hi', stream: true });
  t = await r.text();
  ok(
    r.status === 200 &&
      (r.headers.get('content-type') || '').includes('text/event-stream') &&
      t.includes('event: response.created') &&
      t.includes('event: response.output_text.delta') &&
      t.includes('event: response.completed') &&
      t.includes('"type":"output_text"') &&
      t.includes('responses pong from resp-m1'),
    'Responses 原生透传（流式 SSE）',
    t.slice(0, 300)
  );

  // 3. 跨协议互转：客户端 responses → 上游 openai (chat/completions)
  r = await responsesReq({ model: 'good/m1', input: 'hello world', instructions: 'system instruction' });
  d = await j(r);
  up = seen.at(-1);
  ok(
    r.status === 200 &&
      d.object === 'response' &&
      d.status === 'completed' &&
      d.output?.[0]?.content?.[0]?.type === 'output_text' &&
      d.output?.[0]?.content?.[0]?.text === 'pong from m1' &&
      r.headers.get('x-gateway-protocol') === 'responses->openai' &&
      up.body.messages.some((m) => m.role === 'system' && m.content === 'system instruction') &&
      up.body.messages.some((m) => m.role === 'user' && m.content === 'hello world'),
    '跨协议：responses 入口 → openai 上游（非流式）',
    JSON.stringify(d)
  );

  // 4. 跨协议互转：客户端 responses → 上游 openai (chat/completions) 流式 SSE
  r = await responsesReq({ model: 'good/m1', input: 'hello stream', stream: true });
  t = await r.text();
  ok(
    r.status === 200 &&
      (r.headers.get('content-type') || '').includes('text/event-stream') &&
      t.includes('event: response.created') &&
      t.includes('event: response.output_text.delta') &&
      t.includes('event: response.completed') &&
      t.includes('"type":"output_text"') &&
      t.includes('你') &&
      r.headers.get('x-gateway-protocol') === 'responses->openai',
    '跨协议：responses 入口 → openai 上游（流式 SSE）',
    t.slice(0, 300)
  );

  // 5. 跨协议互转：客户端 responses → 上游 anthropic (messages)
  r = await responsesReq({ model: 'anth/claude-x', input: 'hello claude' });
  d = await j(r);
  ok(
    r.status === 200 &&
      d.object === 'response' &&
      d.status === 'completed' &&
      d.output?.[0]?.content?.[0]?.type === 'output_text' &&
      d.output?.[0]?.content?.[0]?.text?.includes('claude pong from claude-x') &&
      r.headers.get('x-gateway-protocol') === 'responses->anthropic',
    '跨协议：responses 入口 → anthropic 上游（非流式）',
    JSON.stringify(d)
  );

  // 6. 跨协议互转：客户端 openai (chat/completions) → 上游 responses
  r = await chat({ model: 'resp/resp-m1', messages: [{ role: 'user', content: 'hello from chat' }] });
  d = await j(r);
  up = seen.at(-1);
  ok(
    r.status === 200 &&
      d.object === 'chat.completion' &&
      d.choices?.[0]?.message?.content?.includes('responses pong from resp-m1') &&
      up.body.input?.[0]?.content?.[0]?.type === 'input_text' &&
      r.headers.get('x-gateway-protocol') === 'openai->responses',
    '跨协议：openai chat 入口 → responses 上游（非流式）',
    JSON.stringify(d)
  );

  // 7. 跨协议互转：客户端 anthropic (messages) → 上游 responses
  r = await msgs({ model: 'resp/resp-m1', max_tokens: 100, messages: [{ role: 'user', content: 'hello from messages' }] });
  d = await j(r);
  ok(
    r.status === 200 &&
      d.type === 'message' &&
      d.content?.[0]?.text?.includes('responses pong from resp-m1') &&
      r.headers.get('x-gateway-protocol') === 'anthropic->responses',
    '跨协议：anthropic messages 入口 → responses 上游（非流式）',
    JSON.stringify(d)
  );

  // 8. 容灾与未知接口
  r = await responsesReq({ model: 'nope/nonexistent', input: 'hi' });
  d = await j(r);
  ok(r.status === 404 && d.error && d.error.message.includes('找不到模型'), 'responses 入口未知模型 -> 404');

  r = await req('/v1/unknown_endpoint', { method: 'POST', headers: H, body: '{}' });
  d = await j(r);
  ok(r.status === 404 && d.error && d.error.message.includes('未知接口'), '未知接口依然返回 404');

  // 管理页带协议选项
  t = await (await req('/admin')).text();
  ok(t.includes('id="p-protocol"') && t.includes('Anthropic Messages'), '管理页服务商表单有协议类型选项');
  ok(t.includes('id="usage-docs"') && t.includes('id="p-key-toggle"') && t.includes('id="p-key-copy"'), '管理页含调用方式文档与编辑弹窗 Key 眼睛');

  // ---- 管理页测试调用 ----
  r = await admin('/admin/api/test', { model: 'good/m1', prompt: 'ping' });
  d = await j(r);
  ok(r.status === 200 && d.choices[0].message.content === 'pong from m1', '管理页测试调用走同一链路');
  r = await admin('/admin/api/test', {
    model: 'good/m1',
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
      { role: 'user', content: 'ping' },
    ],
  });
  d = await j(r);
  ok(r.status === 200 && d.choices[0].message.content === 'pong from m1', '管理页测试支持 messages 多轮');
  r = await admin('/admin/api/test', {
    model: 'good/m1',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'ping' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${img}` } },
        { type: 'file', file: { filename: 'note.txt', file_data: 'data:text/plain;base64,aGVsbG8=' } },
      ],
    }],
  });
  d = await j(r);
  up = seen.at(-1);
  const adminParts = up && up.body && up.body.messages && up.body.messages[0] && up.body.messages[0].content;
  ok(r.status === 200 && d.choices[0].message.content === 'pong from m1'
    && Array.isArray(adminParts) && adminParts[0].type === 'text' && adminParts[0].text === 'ping'
    && adminParts[1].type === 'image_url' && adminParts[1].image_url.url === `data:image/png;base64,${img}`
    && adminParts[2].type === 'file' && adminParts[2].file.filename === 'note.txt',
  '管理页测试透传多模态 content', JSON.stringify(adminParts));
  t = await (await req('/admin')).text();
  ok(t.includes('data-pane="chat"') && t.includes('id="c-messages"') && !t.includes('data-pane="test"'), '管理页对话栏目已合并测试');
  ok(t.includes('id="c-compose"') && t.includes('id="c-attach"') && t.includes('id="c-file"') && t.includes('chat-compose-actions') && /id="c-clear"[^>]*>[\s\S]*?清空/.test(t) && t.indexOf('id="c-clear"') > t.indexOf('chat-compose-actions'), '管理页对话：清空在发送侧栏且文案为清空');
  ok(t.includes('data-pane="settings"') && t.includes('id="fb-on"') && t.includes('id="chain"') && !t.includes('data-pane="fallback"') && !t.includes('data-tab="fallback"'), '容灾已并入设置栏目');
  ok(t.includes('custom-dialog-overlay') || t.includes('function showConfirm'), '管理页含自有弹窗入口');
  // app.js 内嵌于页面脚本；断言不再调用系统弹窗
  ok(!/\balert\s*\(/.test(t) && !/\bconfirm\s*\(/.test(t) && !/window\.prompt\s*\(/.test(t), '管理页不再使用系统 alert/confirm/prompt');
  {
    const chatJs = readFileSync('src/admin/chat.js', 'utf8');
    ok(/Array\.isArray\(dl\.tool_calls\)/.test(chatJs) && /out\.reasoning_content = m\.reasoning/.test(chatJs) && /if \(o\.error\)/.test(chatJs), '管理页对话会拼接工具调用、显示流内错误，并把思考带回下一轮');
  }

  // ---- 日志 ----
  await sleep(500);
  r = await admin('/admin/api/logs?limit=100');
  d = await j(r);
  ok(r.status === 200 && d.total >= 12, `日志异步写入 D1（${d.total} 条）`);
  const streamLog = d.items.find((l) => l.stream && l.model === 'm2');
  ok(streamLog && streamLog.total_tokens === 12 && streamLog.prompt_tokens === 7 && streamLog.key_name === '笔记本' && streamLog.ttfb_ms != null, '流式日志带上游 usage、密钥名、首包', JSON.stringify(streamLog));
  const anthCacheLog = d.items.find((l) => l.provider_id === 'anth' && !l.stream && l.cache_read_tokens === 5);
  ok(!!anthCacheLog, 'Anthropic 上游 cache_read 写入日志', JSON.stringify(anthCacheLog && { cache_read_tokens: anthCacheLog.cache_read_tokens, prompt_tokens: anthCacheLog.prompt_tokens }));
  const oaCacheLog = d.items.find((l) => l.provider_id === 'good' && !l.stream && l.cache_read_tokens === 4);
  ok(!!oaCacheLog, 'OpenAI cached_tokens 写入日志', JSON.stringify(oaCacheLog && { cache_read_tokens: oaCacheLog.cache_read_tokens, prompt_tokens: oaCacheLog.prompt_tokens }));
  const fbLog = d.items.find((l) => l.fallback && l.status === 200 && l.attempts === 3);
  ok(fbLog && fbLog.trail.length === 2 && fbLog.trail[0].error.includes('upstream exploded') && fbLog.trail[1].error.includes('AbortError'), '容灾日志记录失败服务商、模型与原始错误', JSON.stringify(fbLog && fbLog.trail));
  const brokenLog = d.items.find((l) => l.provider_id === 'broken');
  ok(brokenLog && /流读取中断|客户端提前断开/.test(brokenLog.error || ''), '流中断写入错误原因', JSON.stringify(brokenLog));
  ok(d.items.some((l) => l.key_id === 'admin'), '管理页测试调用也写日志');
  ok(d.items.every((l) => !JSON.stringify(l).includes('sk-good-secret')), '日志不含上游 Key');
  r = await admin('/admin/api/logs?status=fail');
  d = await j(r);
  ok(d.items.length > 0 && d.items.every((l) => l.status < 200 || l.status >= 300), '日志按失败筛选');
  r = await admin('/admin/api/logs?provider=good&model=m2');
  d = await j(r);
  ok(d.items.length > 0 && d.items.every((l) => l.provider_id === 'good'), '日志按服务商/模型筛选');
  r = await admin('/admin/api/logs?q=exploded');
  d = await j(r);
  ok(d.items.length > 0, '日志按错误关键词筛选');
  r = await admin('/admin/api/logs?q=' + encodeURIComponent('找不到模型') + '&limit=5');
  d = await j(r);
  ok(d.items.some((l) => l.status === 404 && l.attempts === 0), '找不到模型时日志 attempts 为 0', JSON.stringify(d.items.map((l) => l.attempts)));
  r = await admin('/admin/api/stats?days=1');
  d = await j(r);
  ok(r.status === 200 && d.total > 0 && d.byProvider.length > 0, '统计接口');
  ok(d.cache_read_tokens != null && d.cache_read_tokens >= 5 && d.prompt_tokens_for_cache > 0, '统计含缓存读 Token 与占比分母', JSON.stringify({ cache_read_tokens: d.cache_read_tokens, prompt_tokens_for_cache: d.prompt_tokens_for_cache }));

  // 日志保留清理（Cron）
  await db.prepare("INSERT INTO call_logs (ts, endpoint, status) VALUES (?, 'chat/completions', 200)").bind(Date.now() - 40 * 86400000).run();
  const before = (await db.prepare('SELECT COUNT(*) AS n FROM call_logs').first()).n;
  const worker = await mf.getWorker();
  await worker.scheduled({ cron: '0 19 * * *' });
  await sleep(200);
  const after = (await db.prepare('SELECT COUNT(*) AS n FROM call_logs').first()).n;
  ok(after === before - 1, `Cron 按保留天数清理（${before} -> ${after}）`);

  // 脱敏明细接口与反查兜底测试（严格测试真实的 8 位暗号）
  const testMaskPh = '{{MASK_CUSTOM_01234567}}';
  const testMaskTs = 1700000000000;
  await kv.put(`mask:${testMaskPh}`, '机密原词测试');
  await db.prepare("INSERT INTO call_logs (ts, endpoint, status, prompt) VALUES (?, 'chat/completions', 200, ?)").bind(testMaskTs, `用户提问中包含 ${testMaskPh}`).run();
  r = await admin(`/admin/api/logs/redacted?ts=${testMaskTs}`);
  d = await j(r);
  ok(r.status === 200 && Array.isArray(d.items) && d.items.length === 1 && d.items[0].original === '机密原词测试', '脱敏明细接口支持从日志占位符反查兜底');

  r = await admin('/admin/api/logs/clear', {});
  d = await j(r);
  ok(r.status === 200 && (await db.prepare('SELECT COUNT(*) AS n FROM call_logs').first()).n === 0, '清空日志');

  // ---- 改名 / 吊销 / 删除（响应带 items，免二次 GET）----
  r = await admin('/admin/api/keys/rename', { id: keyRow.id, name: '工作站' });
  d = await j(r);
  ok(r.status === 200 && d.ok && Array.isArray(d.items) && d.items.some((k) => k.id === keyRow.id && k.name === '工作站'), '改名返回 items 且名称已更新', JSON.stringify(d).slice(0, 300));
  r = await admin('/admin/api/keys/rename', { id: keyRow.id, name: '   ' });
  ok(r.status === 400, '空名称改名 -> 400');
  r = await admin('/admin/api/keys/revoke', { id: keyRow.id });
  d = await j(r);
  ok(r.status === 200 && d.ok && Array.isArray(d.items) && d.items.some((k) => k.id === keyRow.id && k.revoked), '吊销返回 items', JSON.stringify(d).slice(0, 300));
  r = await req('/v1/models', { headers: H });
  ok(r.status === 401, '吊销后立即 401');
  r = await admin('/admin/api/keys', { name: '排序测试Key' });
  const key2 = await j(r);
  r = await admin('/admin/api/keys/reorder', { ids: [keyRow.id, key2.id] });
  d = await j(r);
  ok(r.status === 200 && d.ok && Array.isArray(d.items) && d.items[0].id === keyRow.id && d.items[1].id === key2.id, '密钥重排持久化生效', JSON.stringify(d).slice(0, 300));
  await admin('/admin/api/keys/delete', { id: key2.id });
  r = await admin('/admin/api/keys/delete', { id: keyRow.id });
  d = await j(r);
  ok(r.status === 200 && d.ok && Array.isArray(d.items) && !d.items.some((k) => k.id === keyRow.id), '删除返回 items 且已去掉该密钥', JSON.stringify(d).slice(0, 300));

  // ---- 导出含明文、导入 ----
  r = await admin('/admin/api/export');
  t = await r.text();
  ok(t.includes('sk-good-secret-1234567890'), '导出配置含明文 Key（仅手动导出）');
  r = await admin('/admin/api/import', { providers: [{ id: 'a/b', name: '坏', baseUrl: 'http://127.0.0.1', apiKey: 'k' }] });
  d = await j(r);
  ok(r.status === 400 && String(d.error || '').includes('不合法'), '导入含斜杠的服务商 ID 被拒绝', JSON.stringify(d));
  r = await admin('/admin/api/config');
  ok(!(await j(r)).providers.some((p) => p.id === 'a/b'), '非法导入不会写入配置');
  r = await admin('/admin/api/providers/delete', { id: 'bad' });
  cfg = await j(r);
  ok(!cfg.providers.some((p) => p.id === 'bad') && !cfg.settings.fallbackChain.some((s) => s.startsWith('bad/')), '删除服务商同步清理容灾链');
  r = await admin('/admin/api/settings', { fallbackChain: ['bad/x', 'group/no-such-group', 'off/m1', 'good/m1'] });
  cfg = await j(r);
  ok(
    JSON.stringify(cfg.settings.fallbackChain) === JSON.stringify(['off/m1', 'good/m1']),
    '保存容灾链自动剔除已删除服务商与不存在的分组',
    JSON.stringify(cfg.settings.fallbackChain)
  );

  // ---- 登录锁定 ----
  for (let i = 0; i < 10; i++) {
    await req('/admin/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4' }, body: '{"password":"x"}' });
  }
  r = await req('/admin/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4' }, body: JSON.stringify({ password: ADMIN_PASSWORD }) });
  ok(r.status === 429, '连续 10 次错误后锁定');
  // 日志标准列全字段直接写入
  {
    const { writeLog } = await import('../src/logs.js');
    const calls = [];
    const fakeDb = { prepare: (q) => ({ bind: (...a) => ({ run: async () => {
      calls.push({ q, n: a.length });
      return {};
    } }) }) };
    const waits = [];
    await writeLog({ DB: fakeDb }, { waitUntil: (p) => waits.push(p) }, { ts: 1, endpoint: 'messages', status: 200, clientProtocol: 'anthropic', upstreamProtocol: 'openai', cacheReadTokens: 3 });
    await Promise.all(waits);
    ok(calls.length === 1 && calls[0].n === 24 && calls[0].q.includes('client_protocol') && calls[0].q.includes('cache_read_tokens'), '日志：全字段单次直接写入', JSON.stringify(calls));
    const bound = [];
    const fakeDb2 = { prepare: () => ({ bind: (...a) => ({ run: async () => { bound.push(a); return {}; } }) }) };
    const waits2 = [];
    const longTrail = Array.from({ length: 6 }, (_, i) => ({ provider: 'p' + i, providerName: 'P' + i, model: 'm', status: 500, error: 'E'.repeat(2000) }));
    await writeLog({ DB: fakeDb2 }, { waitUntil: (p) => waits2.push(p) }, { ts: 2, endpoint: 'chat/completions', status: 500, attempts: 6, trail: longTrail });
    await Promise.all(waits2);
    const trailVal = bound[0].find((x) => typeof x === 'string' && x.startsWith('['));
    let parsedTrail = null;
    try { parsedTrail = JSON.parse(trailVal); } catch { parsedTrail = null; }
    ok(Array.isArray(parsedTrail) && trailVal.length <= 8000 && parsedTrail.length >= 1 && parsedTrail.every((x) => x && x.provider), '超长 trail 截断后仍是合法 JSON', JSON.stringify({ len: trailVal && trailVal.length, n: parsedTrail && parsedTrail.length }));
  }
  {
    const { handleProxy } = await import('../src/gateway.js');
    const { saveConfig, _resetConfigCache } = await import('../src/config.js');
    const store = new Map();
    const env = {
      CONFIG: {
        get: async (k, opts) => {
          const v = store.get(k);
          if (v == null) return null;
          return opts && opts.type === 'json' ? JSON.parse(v) : v;
        },
        put: async (k, v) => { store.set(k, v); },
      },
      DB: { prepare() { throw new Error('D1 binding missing'); } },
    };
    _resetConfigCache();
    await saveConfig(env, {
      providers: [{ id: 'good', name: '好', protocol: 'openai', baseUrl: 'http://up.test/good/v1', apiKey: 'k', models: ['m'], enabled: true }],
      settings: { fallbackEnabled: false, fallbackChain: [], logPrompts: false, logRetentionDays: 30 },
    });
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({
      id: 'ok', choices: [{ message: { role: 'assistant', content: 'pong-sync' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    let res;
    let threw = null;
    try {
      res = await handleProxy(new Request('https://flarerouter/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'good/m', messages: [{ role: 'user', content: 'hi' }] }),
      }), env, { waitUntil() {} }, { endpoint: 'chat/completions', caller: { id: 'k', name: 't' } });
    } catch (e) { threw = e; }
    globalThis.fetch = realFetch;
    const text = res ? await res.text() : '';
    ok(!threw && text.includes('pong-sync'), '日志同步抛错时仍返回上游成功正文', threw && threw.message);
  }
  {
    const { usageForLog } = await import('../src/anthropic.js');
    const c = (u) => usageForLog('openai', u).cacheReadTokens;
    ok(c({ prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 7 } }) === 7, '缓存字段：OpenAI prompt_tokens_details');
    ok(c({ prompt_tokens: 10, prompt_cache_hit_tokens: 6 }) === 6, '缓存字段：DeepSeek prompt_cache_hit_tokens');
    ok(c({ prompt_tokens: 10, cached_tokens: 5 }) === 5, '缓存字段：顶层 cached_tokens');
    ok(c({ prompt_tokens: 10, cache_read_input_tokens: 4 }) === 4, '缓存字段：透传 cache_read_input_tokens');
    ok(c({ prompt_tokens: 10 }) === undefined, '缓存字段：无字段保持空');
    ok(c({ prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 0 }, cache_read_input_tokens: 4800 }) === 4800, '缓存字段：嵌套恒 0 不挡顶层真值');
    ok(c({ prompt_tokens: 10, input_tokens_details: { cached_tokens: '7' } }) === 7, '缓存字段：字符串数字');
    ok(c({ prompt_tokens: 10, cacheReadInputTokens: 9 }) === 9, '缓存字段：驼峰');
    ok(c({ prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } }) === 0, '缓存字段：报了 0 记 0');
  }

  // ---- 分组 (Groups) 与大粒度权限测试 ----
  {
    const { resolveTargets, isModelAllowed, listModels, _resetGroupCounters } = await import('../src/gateway.js');
    const { normalizeConfig } = await import('../src/config.js');

    const mockCfg = normalizeConfig({
      providers: [
        { id: 'p1', name: '服务商1', enabled: true, models: ['glm5.3-flash', 'other-model'] },
        { id: 'p2', name: '服务商2', enabled: true, models: ['GLM-5.3-Flash', 'backup-model'] },
        { id: 'p3', name: '服务商3', enabled: false, models: ['GLM-5.3-Flash'] },
      ],
      groups: [
        {
          id: 'glm',
          name: 'GLM 综合池',
          strategy: 'failover',
          targets: ['p1/glm5.3-flash', 'p2/GLM-5.3-Flash', 'p3/GLM-5.3-Flash'],
          enabled: true,
        },
        {
          id: 'glm-rr',
          name: 'GLM 轮询池',
          strategy: 'round-robin',
          targets: ['p1/glm5.3-flash', 'p2/GLM-5.3-Flash'],
          enabled: true,
        },
        {
          id: 'glm-rnd',
          name: 'GLM 随机池',
          strategy: 'random',
          targets: ['p1/glm5.3-flash', 'p2/GLM-5.3-Flash'],
          enabled: true,
        },
        {
          id: 'empty-group',
          name: '无可用节点分组',
          strategy: 'failover',
          targets: ['p3/GLM-5.3-Flash'],
          enabled: true,
        },
        {
          id: 'disabled-group',
          name: '已停用分组',
          strategy: 'failover',
          targets: ['p1/glm5.3-flash'],
          enabled: false,
        }
      ],
      settings: { fallbackEnabled: false, fallbackChain: [] }
    });

    // 1. 测试 listModels 输出包含分组 group/glm，且不生成重复的裸别名
    const modelsOutput = listModels(mockCfg);
    ok(modelsOutput.data.some((m) => m.id === 'group/glm' && m.owned_by === 'group'), 'listModels 包含 group/glm 分组');
    ok(!modelsOutput.data.some((m) => m.id === 'glm'), 'listModels 不输出重复的裸别名 glm');

    // 2. 测试 group/glm 寻址与过滤已停用服务商
    const tFailover = resolveTargets(mockCfg, 'group/glm', { allowFallback: false });
    ok(tFailover.targets && tFailover.targets.length === 2, '分组成功解析出 2 个有效节点 (过滤掉 p3 停用服务商)');
    ok(tFailover.targets[0].provider.id === 'p1' && tFailover.targets[0].model === 'glm5.3-flash', '顺序容灾第 1 个是 p1');
    ok(tFailover.targets[1].provider.id === 'p2' && tFailover.targets[1].model === 'GLM-5.3-Flash', '顺序容灾第 2 个是 p2');

    // 3. 测试直接别名 glm 寻址
    const tAlias = resolveTargets(mockCfg, 'glm', { allowFallback: false });
    ok(tAlias.targets && tAlias.targets.length === 2 && tAlias.targets[0].provider.id === 'p1', '直接别名 glm 成功命中分组');

    // 4. 测试轮询策略 (round-robin) 与 随机策略 (random)
    _resetGroupCounters();
    const rr1 = resolveTargets(mockCfg, 'group/glm-rr', { allowFallback: false });
    const rr2 = resolveTargets(mockCfg, 'group/glm-rr', { allowFallback: false });
    ok(rr1.targets[0].provider.id === 'p1' && rr2.targets[0].provider.id === 'p2', '轮询策略按请求轮换首选节点');
    const tRnd = resolveTargets(mockCfg, 'group/glm-rnd', { allowFallback: false });
    ok(tRnd.targets && tRnd.targets.length === 2, '随机分流策略正确解析全部有效候选节点');

    // 5. 测试停用分组与空可用节点报错
    const tDisabled = resolveTargets(mockCfg, 'group/disabled-group');
    ok(tDisabled.error && tDisabled.error.status === 400, '停用分组返回 400');
    const tEmpty = resolveTargets(mockCfg, 'group/empty-group');
    ok(tEmpty.error && tEmpty.error.status === 503, '无可用节点分组返回 503');

    // 6. 测试大粒度密钥权限策略 (isModelAllowed) 与防逃逸校验
    ok(isModelAllowed('group/glm', 'allow', 'group/glm', mockCfg), '密钥白名单直接放行 group/glm');
    ok(isModelAllowed('group/glm', 'allow', 'glm', mockCfg), '密钥白名单使用别名 glm 放行');
    ok(isModelAllowed('glm', 'allow', 'group/glm', mockCfg), '密钥白名单请求别名 glm 匹配 group/glm 放行');
    ok(isModelAllowed('group/glm', 'allow', 'group/*', mockCfg), '密钥白名单通配符 group/* 放行');
    ok(isModelAllowed('glm', 'allow', 'group/*', mockCfg), '密钥白名单请求别名 glm 匹配通配符 group/* 放行');
    ok(!isModelAllowed('other-model', 'allow', 'group/*', mockCfg), '未在分组中的裸模型名不能逃逸 group/* 白名单');
    ok(!isModelAllowed('auto', 'allow', 'group/*', mockCfg), '请求 auto 不能逃逸 group/* 白名单');
    ok(isModelAllowed('p1/glm5.3-flash', 'allow', 'p1/*', mockCfg), '密钥白名单按服务商通配符 p1/* 放行');
    ok(isModelAllowed('p1/glm5.3-flash', 'allow', 'p1', mockCfg), '密钥白名单按服务商 p1 放行旗下模型');
    ok(isModelAllowed('glm5.3-flash', 'allow', 'p1/*', mockCfg), '密钥白名单按服务商通配符 p1/* 放行纯模型名 glm5.3-flash');

    // 7. 测试容灾链配置 group/glm
    mockCfg.settings.fallbackEnabled = true;
    mockCfg.settings.fallbackChain = ['group/glm'];
    const tFallback = resolveTargets(mockCfg, 'auto', { allowFallback: true });
    ok(tFallback.targets && tFallback.targets.length === 2, '容灾链中的 group/glm 成功展开为 2 个目标');
    ok(tFallback.targets[0].provider.id === 'p1' && tFallback.targets[1].provider.id === 'p2', '容灾链中的 group/glm 正确按目标顺序排列');
    ok(!isModelAllowed('p2/GLM-5.3-Flash', 'allow', 'p1/*', mockCfg), '密钥白名单正确隔离未授权服务商 p2');
    ok(!isModelAllowed('group/other', 'allow', 'group/glm', mockCfg), '密钥白名单隔离未授权分组 group/other');
    ok(!isModelAllowed('group/glm', 'deny', 'group/glm', mockCfg), '密钥黑名单正确拦截被拉黑分组');
    ok(!isModelAllowed('p1/glm5.3-flash', 'deny', 'p1/*', mockCfg), '密钥黑名单正确拦截被拉黑服务商');
    ok(isModelAllowed('nonexistent', 'deny', 'p1/*', mockCfg), '密钥黑名单对未拉黑的未知模型返回 true (后续由网关报 404)');
  }

  await import('./privacy.test.mjs');
} catch (e) {
  fail++;
  console.log('FAIL 测试异常', e && e.stack);
} finally {
  await mf.dispose();
  upstream.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
