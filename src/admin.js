// 管理接口：管理员密码登录（Worker secret ADMIN_PASSWORD），HMAC 签名的会话 Cookie

import { getConfig, saveConfig, normalizeProvider, parseModels, normalizeGroup } from './config.js';
import { createKey, deleteKey, listKeys, renameKey, reorderKeys, revokeKey, rotateKey, setKeyQuota, updateKeyConfig } from './keys.js';
import { clearLogs, queryLogs, statsSummary } from './logs.js';
import { handleProxy, listModels } from './gateway.js';
import { anthropicHeaders, anthropicUrl } from './anthropic.js';
import { errText, json, maskKey, readBodyLimited, timingSafeEqualStr } from './util.js';
import { CURRENT_VERSION } from './version.js';

const COOKIE = 'fr_admin';
const SESSION_TTL_S = 7 * 24 * 3600;
const LOGIN_MAX_FAILS = 10;
const LOGIN_LOCK_S = 15 * 60;
const ID_RE = /^[A-Za-z0-9_.-]{1,40}$/;
const RESERVED_IDS = new Set(['group', 'auto', 'flarerouter', 'admin', 'api', 'v1']);

const err = (message, status = 400) => json({ error: message }, status);
const NO_STORE = { 'Cache-Control': 'no-store' };

async function hmacHex(secret, data) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function makeSession(env) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_S;
  return `${exp}.${await hmacHex(env.ADMIN_PASSWORD, `admin-session:${exp}`)}`;
}

function readCookie(request, name) {
  const raw = request.headers.get('Cookie') || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return '';
}

export async function isAdmin(request, env) {
  if (!env.ADMIN_PASSWORD) return false;
  const tok = readCookie(request, COOKIE);
  const [expStr, sig] = tok.split('.');
  const exp = parseInt(expStr, 10);
  if (!exp || !sig || exp < Date.now() / 1000) return false;
  const expect = await hmacHex(env.ADMIN_PASSWORD, `admin-session:${exp}`);
  return timingSafeEqualStr(sig, expect);
}

function cookieHeader(value, maxAge) {
  return `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

async function handleLogin(request, env) {
  if (!env.ADMIN_PASSWORD) return err('Worker 未设置 ADMIN_PASSWORD：请先执行 npx wrangler secret put ADMIN_PASSWORD', 503);
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  const failKey = `login_fail:${ip}`;
  const fails = parseInt((await env.CONFIG.get(failKey)) || '0', 10);
  if (fails >= LOGIN_MAX_FAILS) return err(`密码连续错误 ${fails} 次，已锁定 15 分钟（按 IP ${ip}）`, 429);
  const limited = await readBodyLimited(request, env);
  if (limited.tooLarge) return err(`请求体过大（上限 ${limited.tooLarge} 字节）`, 413);
  let body = {};
  if (!limited.readError) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(limited.bytes));
      if (parsed && typeof parsed === 'object') body = parsed;
    } catch { /* 空 */ }
  }
  if (!timingSafeEqualStr(String(body.password || ''), env.ADMIN_PASSWORD)) {
    await env.CONFIG.put(failKey, String(fails + 1), { expirationTtl: LOGIN_LOCK_S });
    return err(`密码错误（剩余 ${LOGIN_MAX_FAILS - fails - 1} 次）`, 401);
  }
  if (fails) await env.CONFIG.delete(failKey);
  return json({ ok: true }, 200, { 'Set-Cookie': cookieHeader(await makeSession(env), SESSION_TTL_S) });
}

// 管理端已鉴权：返回上游明文 Key，便于自建网关查看/复制（与调用密钥 raw_key、配置导出一致）
function publicProvider(p) {
  return { ...p, hasKey: !!p.apiKey, apiKeyPreview: maskKey(p.apiKey) };
}

function sanitizeFallbackChain(cfg, chain) {
  const providerIds = new Set((cfg.providers || []).map((p) => p.id.toLowerCase()));
  const groupIds = new Set((cfg.groups || []).map((g) => g.id.toLowerCase()));
  return parseModels(chain).filter((item) => {
    const low = item.toLowerCase();
    if (low.startsWith('group/')) return groupIds.has(low.slice(6));
    const slash = low.indexOf('/');
    return slash > 0 && providerIds.has(low.slice(0, slash));
  });
}

function publicConfig(cfg) {
  return { providers: cfg.providers.map(publicProvider), groups: cfg.groups || [], settings: cfg.settings };
}

async function readJson(request) {
  try { return await request.json(); } catch { return {}; }
}

// 上游模型列表里的输出上限：Anthropic 官方给 max_tokens；OpenRouter 等给 top_provider.max_completion_tokens。
// OpenAI 官方和大多数中转站不给，就留空，转换时退回默认值。
export function extractModelLimits(arr) {
  const out = {};
  for (const m of arr) {
    if (!m || typeof m !== 'object') continue;
    const id = m.id || m.name;
    const v = m.max_tokens ?? m.max_output_tokens ?? m.max_completion_tokens ?? m.top_provider?.max_completion_tokens;
    const n = Math.floor(Number(v));
    if (id && Number.isFinite(n) && n > 0) out[id] = n;
  }
  return out;
}

async function fetchUpstreamModels(baseUrl, apiKey, protocol) {
  const isAnth = protocol === 'anthropic';
  const url = isAnth
    ? `${anthropicUrl(baseUrl, 'models')}?limit=1000`
    : `${String(baseUrl || '').replace(/\/+$/, '').replace(/\/(chat\/completions|responses|models)$/, '')}/models`;
  let res;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const headers = isAnth ? anthropicHeaders(apiKey) : { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' };
    res = await fetch(url, { headers, signal: controller.signal });
  } catch (e) {
    clearTimeout(timer);
    return { error: `${errText(e)}（${url}）` };
  }
  clearTimeout(timer);
  const text = await res.text();
  if (!res.ok) return { error: `HTTP ${res.status} ${res.statusText || ''} ${text}`.slice(0, 3000) };
  try {
    const j = JSON.parse(text);
    const arr = Array.isArray(j) ? j : Array.isArray(j.data) ? j.data : Array.isArray(j.models) ? j.models : [];
    const models = arr.map((m) => (typeof m === 'string' ? m : m.id || m.name)).filter(Boolean);
    return { models: [...new Set(models)].sort(), limits: extractModelLimits(arr) };
  } catch (e) {
    return { error: `返回内容不是 JSON：${text.slice(0, 1000)}` };
  }
}

const UPSTREAM_REPO = 'HenryYannis/FlareRouter';

function parseSemver(v) {
  const m = String(v || '').trim().replace(/^v/i, '').split('-')[0].split('.');
  return [parseInt(m[0], 10) || 0, parseInt(m[1], 10) || 0, parseInt(m[2], 10) || 0];
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

async function handleVersion() {
  const fallbackUrl = `https://github.com/${UPSTREAM_REPO}/releases`;
  try {
    const apiUrl = `https://api.github.com/repos/${UPSTREAM_REPO}/releases/latest`;
    const res = await fetch(apiUrl, {
      headers: {
        'User-Agent': 'FlareRouter-Version-Check/1.0',
        'Accept': 'application/vnd.github.v3+json',
      },
      cf: { cacheTtl: 3600, cacheEverything: true },
    });
    if (!res.ok) {
      // 仓库尚未发布任何 Release 时（404）或网络限流，默认当前为最新正式版
      return json({
        success: true,
        current: CURRENT_VERSION,
        latest: CURRENT_VERSION,
        status: 'latest',
        releaseUrl: fallbackUrl,
      }, 200, { 'Cache-Control': 'public, max-age=1800, s-maxage=3600' });
    }
    const data = await res.json();
    const latestTag = String(data.tag_name || '').trim() || CURRENT_VERSION;
    const hasUpdate = compareSemver(latestTag, CURRENT_VERSION) > 0;

    return json({
      success: true,
      current: CURRENT_VERSION,
      latest: latestTag,
      status: hasUpdate ? 'update' : 'latest',
      releaseUrl: data.html_url || fallbackUrl,
    }, 200, { 'Cache-Control': 'public, max-age=1800, s-maxage=3600' });
  } catch (e) {
    return json({
      success: true,
      current: CURRENT_VERSION,
      latest: CURRENT_VERSION,
      status: 'latest',
      releaseUrl: fallbackUrl,
    }, 200, { 'Cache-Control': 'public, max-age=1800, s-maxage=3600' });
  }
}

export async function handleAdminApi(request, env, ctx, path) {
  const method = request.method;
  if (path === '/admin/api/version' && method === 'GET') return handleVersion();
  if (path === '/admin/api/login' && method === 'POST') return handleLogin(request, env);
  if (path === '/admin/api/logout' && method === 'POST') return json({ ok: true }, 200, { 'Set-Cookie': cookieHeader('', 0) });
  if (!env.ADMIN_PASSWORD) return err('Worker 未设置 ADMIN_PASSWORD：请先执行 npx wrangler secret put ADMIN_PASSWORD', 503);
  if (!(await isAdmin(request, env))) return err('未登录或会话已过期', 401);
  // 防 CSRF：写操作必须带自定义头（跨站表单无法携带）
  if (method !== 'GET' && request.headers.get('X-Admin') !== '1') return err('缺少 X-Admin 请求头', 403);

  const url = new URL(request.url);

  if (path === '/admin/api/me' && method === 'GET') return json({ ok: true }, 200, NO_STORE);

  // ---- 配置 / 服务商 ----
  if (path === '/admin/api/config' && method === 'GET') {
    const cfg = await getConfig(env, { fresh: true });
    return json({ ...publicConfig(cfg), models: listModels(cfg).data.map((m) => m.id) }, 200, NO_STORE);
  }

  if (path === '/admin/api/providers' && method === 'POST') {
    const b = await readJson(request);
    const cfg = await getConfig(env, { fresh: true });
    const input = b.provider || {};
    const id = String(input.id || '').trim();
    if (!ID_RE.test(id)) return err('服务商 ID 只能用字母、数字、下划线、点、短横线，1–40 位，且不能含「/」');
    if (RESERVED_IDS.has(id.toLowerCase())) return err(`服务商 ID「${id}」为系统保留关键字，不可使用`);
    const originalId = String(b.originalId || '').trim();
    const idx = originalId ? cfg.providers.findIndex((p) => p.id === originalId) : -1;
    if (originalId && idx < 0) return err(`找不到原服务商 ${originalId}`, 404);
    const clash = cfg.providers.findIndex((p) => p.id.toLowerCase() === id.toLowerCase());
    if (clash >= 0 && clash !== idx) return err(`服务商 ID「${id}」已存在`);
    if ((cfg.groups || []).some((g) => g.id.toLowerCase() === id.toLowerCase())) return err(`服务商 ID「${id}」与已有分组重名`);
    const old = idx >= 0 ? cfg.providers[idx] : null;
    let apiKey = old ? old.apiKey : '';
    if (b.clearKey) apiKey = '';
    else if (typeof input.apiKey === 'string' && input.apiKey.trim()) apiKey = input.apiKey.trim();
    const p = normalizeProvider({ ...(old || {}), ...input, id, apiKey });
    if (!p.baseUrl) return err('Base URL 不能为空');
    if (!/^https?:\/\//i.test(p.baseUrl)) return err('Base URL 需以 http:// 或 https:// 开头');
    // 模型列表留空时不再同步拉上游（避免保存卡顿）；用户可点「从服务商拉取」
    const modelsNotice = p.models.length ? '' : '模型列表为空，可点「从服务商拉取」写入';
    if (idx >= 0) cfg.providers[idx] = p;
    else cfg.providers.unshift(p);
    if (old && old.id !== id) {
      cfg.settings.fallbackChain = cfg.settings.fallbackChain.map((s) => (s.startsWith(`${old.id}/`) ? `${id}/${s.slice(old.id.length + 1)}` : s));
      cfg.groups = (cfg.groups || []).map((g) => ({
        ...g,
        targets: (g.targets || []).map((s) => (s.startsWith(`${old.id}/`) ? `${id}/${s.slice(old.id.length + 1)}` : s)),
      }));
    }
    const saved = await saveConfig(env, cfg);
    return json({ ...publicConfig(saved), modelsNotice });
  }

  if (path === '/admin/api/providers/delete' && method === 'POST') {
    const { id } = await readJson(request);
    const cfg = await getConfig(env, { fresh: true });
    const targetLow = String(id || '').toLowerCase();
    cfg.providers = cfg.providers.filter((p) => p.id !== id);
    cfg.settings.fallbackChain = sanitizeFallbackChain(cfg, cfg.settings.fallbackChain);
    if (targetLow) {
      cfg.groups = (cfg.groups || []).map((g) => ({
        ...g,
        targets: (g.targets || []).filter((s) => !s.toLowerCase().startsWith(`${targetLow}/`)),
      }));
    }
    return json(publicConfig(await saveConfig(env, cfg)));
  }

  if (path === '/admin/api/providers/toggle' && method === 'POST') {
    const { id, enabled } = await readJson(request);
    const cfg = await getConfig(env, { fresh: true });
    const p = cfg.providers.find((x) => x.id === id);
    if (!p) return err(`找不到服务商 ${id}`, 404);
    p.enabled = !!enabled;
    return json(publicConfig(await saveConfig(env, cfg)));
  }

  if (path === '/admin/api/providers/reorder' && method === 'POST') {
    const { ids } = await readJson(request);
    const cfg = await getConfig(env, { fresh: true });
    if (!Array.isArray(ids)) return err('ids 必须是数组');
    const map = new Map(cfg.providers.map((p) => [p.id, p]));
    const next = ids.map((i) => map.get(i)).filter(Boolean);
    for (const p of cfg.providers) if (!next.includes(p)) next.push(p);
    cfg.providers = next;
    return json(publicConfig(await saveConfig(env, cfg)));
  }

  // ---- 分组 ----
  if (path === '/admin/api/groups' && method === 'POST') {
    const b = await readJson(request);
    const cfg = await getConfig(env, { fresh: true });
    const input = b.group || {};
    const id = String(input.id || '').trim();
    if (!ID_RE.test(id)) return err('分组 ID 只能用字母、数字、下划线、点、短横线，1–40 位，且不能含「/」');
    if (RESERVED_IDS.has(id.toLowerCase())) return err(`分组 ID「${id}」为系统保留关键字，不可使用`);
    const originalId = String(b.originalId || '').trim();
    const idx = originalId ? (cfg.groups || []).findIndex((g) => g.id === originalId) : -1;
    if (originalId && idx < 0) return err(`找不到原分组 ${originalId}`, 404);
    const clash = (cfg.groups || []).findIndex((g) => g.id.toLowerCase() === id.toLowerCase());
    if (clash >= 0 && clash !== idx) return err(`分组 ID「${id}」已存在`);
    if (cfg.providers.some((p) => p.id.toLowerCase() === id.toLowerCase())) return err(`分组 ID「${id}」与已有服务商重名`);
    const old = idx >= 0 ? cfg.groups[idx] : null;
    const g = normalizeGroup({ ...(old || {}), ...input, id });
    if (!g.targets.length) return err('请至少选择一个上游模型加入分组');
    if (!Array.isArray(cfg.groups)) cfg.groups = [];
    if (idx >= 0) cfg.groups[idx] = g;
    else cfg.groups.unshift(g);
    if (old && old.id !== id) {
      cfg.settings.fallbackChain = (cfg.settings.fallbackChain || []).map((s) => (s === `group/${old.id}` ? `group/${id}` : (s === old.id ? id : s)));
    }
    const saved = await saveConfig(env, cfg);
    return json(publicConfig(saved));
  }

  if (path === '/admin/api/groups/delete' && method === 'POST') {
    const { id } = await readJson(request);
    const cfg = await getConfig(env, { fresh: true });
    cfg.groups = (cfg.groups || []).filter((g) => g.id !== id);
    cfg.settings.fallbackChain = sanitizeFallbackChain(cfg, cfg.settings.fallbackChain || []);
    return json(publicConfig(await saveConfig(env, cfg)));
  }

  if (path === '/admin/api/groups/toggle' && method === 'POST') {
    const { id, enabled } = await readJson(request);
    const cfg = await getConfig(env, { fresh: true });
    const g = (cfg.groups || []).find((x) => x.id === id);
    if (!g) return err(`找不到分组 ${id}`, 404);
    g.enabled = !!enabled;
    return json(publicConfig(await saveConfig(env, cfg)));
  }

  if (path === '/admin/api/groups/reorder' && method === 'POST') {
    const { ids } = await readJson(request);
    const cfg = await getConfig(env, { fresh: true });
    if (!Array.isArray(ids)) return err('ids 必须是数组');
    const map = new Map((cfg.groups || []).map((g) => [g.id, g]));
    const next = ids.map((i) => map.get(i)).filter(Boolean);
    for (const g of (cfg.groups || [])) if (!next.includes(g)) next.push(g);
    cfg.groups = next;
    return json(publicConfig(await saveConfig(env, cfg)));
  }

  if (path === '/admin/api/providers/fetch-models' && method === 'POST') {
    const b = await readJson(request);
    let { baseUrl, apiKey, protocol } = b;
    if (b.id && (!apiKey || !baseUrl || !protocol)) {
      const cfg = await getConfig(env);
      const p = cfg.providers.find((x) => x.id === b.id);
      if (p) {
        apiKey = apiKey || p.apiKey;
        baseUrl = baseUrl || p.baseUrl;
        protocol = protocol || p.protocol;
      }
    }
    if (!baseUrl) return err('缺少 Base URL');
    const r = await fetchUpstreamModels(baseUrl, apiKey || '', protocol);
    if (r.error) return err(r.error, 502);
    // 已存在的服务商：顺手把拉到的输出上限存进去（新服务商由保存时带上）
    if (b.id && Object.keys(r.limits).length) {
      const cfg = await getConfig(env, { fresh: true });
      const p = cfg.providers.find((x) => x.id === b.id);
      if (p) {
        p.modelLimits = { ...(p.modelLimits || {}), ...r.limits };
        await saveConfig(env, cfg);
      }
    }
    return json(r);
  }

  if (path === '/admin/api/providers/test-model' && method === 'POST') {
    const b = await readJson(request);
    let { id, baseUrl, apiKey, protocol, model } = b;
    if (id && (!apiKey || !baseUrl || !protocol)) {
      const cfg = await getConfig(env);
      const p = cfg.providers.find((x) => x.id === id);
      if (p) {
        apiKey = apiKey || p.apiKey;
        baseUrl = baseUrl || p.baseUrl;
        protocol = protocol || p.protocol;
      }
    }
    if (!baseUrl) return err('缺少 Base URL');
    if (!model) return err('缺少模型名称');

    const isAnth = protocol === 'anthropic';
    const isResp = protocol === 'responses';
    const url = isAnth
      ? anthropicUrl(baseUrl, 'messages')
      : isResp
        ? `${String(baseUrl || '').replace(/\/+$/, '').replace(/\/(chat\/completions|responses|models)$/, '')}/responses`
        : `${String(baseUrl || '').replace(/\/+$/, '').replace(/\/(chat\/completions|responses|models)$/, '')}/chat/completions`;

    const isReasoning = typeof model === 'string' && /^o[13]/i.test(model);
    const testTool = isAnth
      ? [{ name: 'probe_test', description: 'probe', input_schema: { type: 'object', properties: {} } }]
      : [{ type: 'function', function: { name: 'probe_test', description: 'probe', parameters: { type: 'object', properties: {} } } }];

    const makeBody = (withTools) => {
      if (isAnth) {
        return JSON.stringify({
          model,
          messages: [{ role: 'user', content: 'hi' }],
          max_tokens: 1,
          ...(withTools ? { tools: testTool } : {}),
        });
      }
      if (isResp) {
        return JSON.stringify({
          model,
          input: 'hi',
          max_output_tokens: 1,
          stream: false,
          ...(withTools ? { tools: [{ type: 'function', name: 'probe_test', description: 'probe', parameters: { type: 'object', properties: {} } }] } : {}),
        });
      }
      return JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'hi' }],
        ...(isReasoning ? { max_completion_tokens: 1 } : { max_tokens: 1 }),
        stream: false,
        ...(withTools ? { tools: testTool } : {}),
      });
    };

    const headers = isAnth
      ? anthropicHeaders(apiKey || '')
      : {
          'Content-Type': 'application/json',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    const start = Date.now();
    try {
      let res = await fetch(url, { method: 'POST', headers, body: makeBody(true), signal: controller.signal });
      let text = await res.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch (_) {}

      let caps = [];
      let isOk = res.ok && !(parsed && parsed.error);

      // 若带 tools 报 400，重发一次无 tools 纯文本请求验证基础连通性
      if (!isOk && res.status === 400) {
        try {
          const fallbackRes = await fetch(url, { method: 'POST', headers, body: makeBody(false), signal: controller.signal });
          const fbText = await fallbackRes.text();
          let fbParsed = null;
          try { fbParsed = JSON.parse(fbText); } catch (_) {}
          if (fallbackRes.ok && !(fbParsed && fbParsed.error)) {
            res = fallbackRes;
            text = fbText;
            parsed = fbParsed;
            isOk = true;
          }
        } catch (_) {}
      } else if (isOk) {
        caps.push('tools');
      }

      clearTimeout(timer);
      const latencyMs = Date.now() - start;

      if (isOk) {
        const msg = parsed?.choices?.[0]?.message || parsed?.content?.[0] || {};
        const reasoning = msg.reasoning_content || msg.reasoning || msg.thinking || '';
        const contentStr = typeof msg.content === 'string' ? msg.content : (typeof msg.text === 'string' ? msg.text : '');
        if (reasoning || (typeof contentStr === 'string' && contentStr.includes('<think>'))) {
          caps.push('thinking');
        }
        return json({ ok: true, status: res.status, latencyMs, caps });
      } else {
        let errMsg = `HTTP ${res.status}`;
        if (parsed && parsed.error) {
          errMsg = typeof parsed.error === 'string' ? parsed.error : (parsed.error.message || JSON.stringify(parsed.error));
        } else if (text) {
          errMsg = text.slice(0, 300);
        }
        return json({ ok: false, status: res.status, error: String(errMsg).slice(0, 300), latencyMs });
      }
    } catch (e) {
      clearTimeout(timer);
      const latencyMs = Date.now() - start;
      const errorMsg = controller.signal.aborted ? '请求超时（10秒）' : errText(e);
      return json({ ok: false, status: 0, error: errorMsg, latencyMs });
    }
  }

  if (path === '/admin/api/settings' && method === 'POST') {
    const b = await readJson(request);
    const cfg = await getConfig(env, { fresh: true });
    const s = cfg.settings;
    if (typeof b.fallbackEnabled === 'boolean') s.fallbackEnabled = b.fallbackEnabled;
    if (typeof b.logPrompts === 'boolean') s.logPrompts = b.logPrompts;
    if (b.logRetentionDays !== undefined) s.logRetentionDays = Math.max(0, Math.min(3650, parseInt(b.logRetentionDays, 10) || 0));
    if (b.fallbackChain !== undefined) s.fallbackChain = sanitizeFallbackChain(cfg, b.fallbackChain);
    if (b.privacy && typeof b.privacy === 'object') {
      s.privacy = {
        enabled: Boolean(b.privacy.enabled),
        maskSecrets: b.privacy.maskSecrets !== false,
        maskIp: b.privacy.maskIp !== false,
        customWords: Array.from(new Set(
          (Array.isArray(b.privacy.customWords)
            ? b.privacy.customWords.flatMap((w) => String(w || '').split(/[\n,，;；]+/))
            : (typeof b.privacy.customWords === 'string'
                ? b.privacy.customWords.split(/[\n,，;；]+/)
                : [])
          ).map((w) => w.trim()).filter(Boolean)
        )),
      };
    }
    return json(publicConfig(await saveConfig(env, cfg)));
  }

  // 导出完整配置（含上游明文 Key，只在用户点「导出」时）
  if (path === '/admin/api/export' && method === 'GET') {
    const cfg = await getConfig(env, { fresh: true });
    return new Response(JSON.stringify(cfg, null, 2), {
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': 'attachment; filename="flarerouter-config.json"' },
    });
  }

  if (path === '/admin/api/import' && method === 'POST') {
    const b = await readJson(request);
    if (!b || !Array.isArray(b.providers)) return err('导入内容需包含 providers 数组');
    for (const p of b.providers) {
      const id = String((p && p.id) || '').trim();
      if (!ID_RE.test(id)) return err(`服务商 ID「${id || '(空)'}」不合法：只能用字母、数字、下划线、点、短横线，1–40 位，且不能含「/」`);
      if (RESERVED_IDS.has(id.toLowerCase())) return err(`服务商 ID「${id}」为系统保留关键字，不可使用`);
    }
    if (Array.isArray(b.groups)) {
      for (const g of b.groups) {
        const id = String((g && g.id) || '').trim();
        if (!ID_RE.test(id)) return err(`分组 ID「${id || '(空)'}」不合法：只能用字母、数字、下划线、点、短横线，1–40 位，且不能含「/」`);
        if (RESERVED_IDS.has(id.toLowerCase())) return err(`分组 ID「${id}」为系统保留关键字，不可使用`);
      }
    }
    return json(publicConfig(await saveConfig(env, b)));
  }

  // ---- 测试 / 对话调用（走同一条转发/容灾/日志链路）----
  if (path === '/admin/api/test' && method === 'POST') {
    const b = await readJson(request);
    const MAX_MESSAGES = 40;
    const MAX_CONTENT = 32000;
    const MAX_PAYLOAD_CHARS = 8 * 1024 * 1024;
    const normalizeTestContent = (raw) => {
      if (typeof raw === 'string') return raw.slice(0, MAX_CONTENT);
      if (!Array.isArray(raw)) return '';
      const parts = [];
      let used = 0;
      for (const p of raw) {
        if (!p || typeof p !== 'object') continue;
        if (p.type === 'text') {
          const text = String(p.text == null ? '' : p.text).slice(0, MAX_CONTENT);
          if (!text) continue;
          used += text.length;
          if (used > MAX_PAYLOAD_CHARS) break;
          parts.push({ type: 'text', text });
        } else if (p.type === 'image_url') {
          const url = typeof p.image_url === 'string' ? p.image_url : (p.image_url && p.image_url.url);
          if (!url || typeof url !== 'string') continue;
          if (!(url.startsWith('data:image/') || /^https?:\/\//i.test(url))) continue;
          used += url.length;
          if (used > MAX_PAYLOAD_CHARS) break;
          parts.push({ type: 'image_url', image_url: { url } });
        } else if (p.type === 'file' && p.file && typeof p.file === 'object') {
          const fileData = typeof p.file.file_data === 'string' ? p.file.file_data : '';
          if (!fileData.startsWith('data:')) continue;
          const filename = String(p.file.filename || 'file').slice(0, 200);
          used += fileData.length + filename.length;
          if (used > MAX_PAYLOAD_CHARS) break;
          parts.push({ type: 'file', file: { filename, file_data: fileData } });
        }
      }
      if (!parts.length) return '';
      if (parts.length === 1 && parts[0].type === 'text') return parts[0].text;
      return parts;
    };
    const contentNonEmpty = (content) => {
      if (typeof content === 'string') return content.length > 0;
      return Array.isArray(content) && content.length > 0;
    };
    let messages;
    if (Array.isArray(b.messages) && b.messages.length) {
      messages = [];
      for (const m of b.messages.slice(0, MAX_MESSAGES)) {
        if (!m || typeof m !== 'object') continue;
        const role = String(m.role || '').trim();
        if (!/^(system|user|assistant)$/.test(role)) continue;
        const content = normalizeTestContent(m.content);
        if (!contentNonEmpty(content) && role !== 'assistant') continue;
        messages.push({ role, content: contentNonEmpty(content) ? content : '' });
      }
      if (!messages.length) return err('messages 无效：需要至少一条合法的 system/user/assistant 消息');
    } else {
      messages = [{ role: 'user', content: String(b.prompt || '你好，用一句话介绍你自己。').slice(0, MAX_CONTENT) }];
    }
    const payload = {
      model: b.model || 'FlareRouter/auto',
      stream: !!b.stream,
      messages,
    };
    const headers = { 'Content-Type': 'application/json' };
    if (b.noFallback) headers['x-gateway-fallback'] = 'off';
    const req = new Request(new URL('/v1/chat/completions', request.url), { method: 'POST', headers, body: JSON.stringify(payload) });
    return handleProxy(req, env, ctx, { endpoint: 'chat/completions', caller: { id: 'admin', name: '管理页测试' } });
  }

  // ---- 调用密钥 ----
  if (path === '/admin/api/keys' && method === 'GET') return json({ items: await listKeys(env) }, 200, NO_STORE);
  if (path === '/admin/api/keys' && method === 'POST') {
    const { name } = await readJson(request);
    return json(await createKey(env, String(name || '').trim() || '未命名'));
  }
  if (path === '/admin/api/keys/rename' && method === 'POST') {
    const { id, name } = await readJson(request);
    try {
      await renameKey(env, id, name);
    } catch (e) {
      return err((e && e.message) || String(e));
    }
    return json({ ok: true, items: await listKeys(env) });
  }
  if (path === '/admin/api/keys/revoke' && method === 'POST') {
    const { id } = await readJson(request);
    await revokeKey(env, id);
    return json({ ok: true, items: await listKeys(env) });
  }
  if (path === '/admin/api/keys/rotate' && method === 'POST') {
    const { id } = await readJson(request);
    try {
      return json(await rotateKey(env, id));
    } catch (e) {
      return err((e && e.message) || String(e));
    }
  }
  if (path === '/admin/api/keys/quota' && method === 'POST') {
    const b = await readJson(request);
    try {
      return json(await setKeyQuota(env, b.id, b));
    } catch (e) {
      return err((e && e.message) || String(e));
    }
  }
  if (path === '/admin/api/keys/config' && method === 'POST') {
    const b = await readJson(request);
    try {
      return json(await updateKeyConfig(env, b.id, b));
    } catch (e) {
      return err((e && e.message) || String(e));
    }
  }
  if (path === '/admin/api/keys/delete' && method === 'POST') {
    const { id } = await readJson(request);
    await deleteKey(env, id);
    return json({ ok: true, items: await listKeys(env) });
  }
  if (path === '/admin/api/keys/reorder' && method === 'POST') {
    const { ids } = await readJson(request);
    if (!Array.isArray(ids)) return err('ids 必须是数组');
    return json({ ok: true, items: await reorderKeys(env, ids) });
  }

  // ---- 日志 ----
  if (path === '/admin/api/logs' && method === 'GET') {
    return json(await queryLogs(env, Object.fromEntries(url.searchParams)), 200, NO_STORE);
  }
  if (path === '/admin/api/logs/redacted' && method === 'GET') {
    const ts = url.searchParams.get('ts');
    if (!ts || !env.CONFIG || typeof env.CONFIG.get !== 'function') return json({ items: [] }, 200, NO_STORE);
    const raw = await env.CONFIG.get(`redact:log:${ts}`);
    if (raw) {
      try { return json({ items: JSON.parse(raw) }, 200, NO_STORE); } catch {}
    }
    // 削峰兜底：若无专门时间戳明细（削峰已跳过重复写入），从 D1 对应日志中反查暗号原词
    if (env.DB && typeof env.DB.prepare === 'function') {
      try {
        const row = await env.DB.prepare('SELECT prompt, error FROM call_logs WHERE ts = ? LIMIT 1').bind(Number(ts)).first();
        const text = `${(row && row.prompt) || ''} ${(row && row.error) || ''}`;
        const regex = /\{\{MASK_([A-Z0-9]+)_[a-f0-9]{8}\}\}/g;
        const matches = text.match(regex);
        if (matches && matches.length) {
          const unique = [...new Set(matches)];
          const items = (await Promise.all(
            unique.map(async (ph) => {
              try {
                const orig = await env.CONFIG.get(`mask:${ph}`);
                if (!orig) return null;
                const m = ph.match(/\{\{MASK_([A-Z0-9]+)_/);
                const kind = m ? m[1] : 'TEXT';
                return { kind, placeholder: ph, original: orig };
              } catch {
                return null;
              }
            })
          )).filter(Boolean);
          if (items.length) return json({ items }, 200, NO_STORE);
        }
      } catch {}
    }
    return json({ items: [] }, 200, NO_STORE);
  }
  if (path === '/admin/api/logs/clear' && method === 'POST') {
    const { before } = await readJson(request);
    return json({ ok: true, deleted: await clearLogs(env, before) });
  }
  if (path === '/admin/api/stats' && method === 'GET') {
    const days = Math.max(1, Math.min(90, parseInt(url.searchParams.get('days') || '1', 10) || 1));
    return json(await statsSummary(env, Date.now() - days * 86400000), 200, NO_STORE);
  }

  return err(`未知接口 ${method} ${path}`, 404);
}
