// FlareRouter 隐私与数据脱敏模块
// MIT License © 2026 FlareRouter

// 64 位 FNV-1a 同步哈希算法，生成稳定、确定性的 8 字符十六进制暗号
function fnv1a64(str) {
  let h1 = 0x811c9dc5;
  let h2 = 0x84222325;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch;
    h2 = Math.imul(h2, 0x01000193);
  }
  const hex1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const hex2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return (hex1.slice(0, 4) + hex2.slice(0, 4)).toLowerCase();
}

// 常见 API Key、凭据与私钥特征正则
const REGEX_API_KEY = /\b(sk-[a-zA-Z0-9_\-]{20,}|ghp_[a-zA-Z0-9]{36}|github_pat_[a-zA-Z0-9_]{40,}|xox[baprs]-[a-zA-Z0-9]{10,}|AIza[0-9A-Za-z\-_]{35}|bearer\s+[a-zA-Z0-9_\-\.]{25,})\b/gi;
const REGEX_DB_CONN = /((?:postgres|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s]+:)([^@\s]{3,})(@)/gi;
const REGEX_IPV4 = /(?<![\w\.])(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)(?![\w\.])/g;
export const REGEX_PLACEHOLDER = /\{\{MASK_[A-Z]+_[a-f0-9]{8}\}\}/g;

// Worker 实例级内存指纹缓存（跨请求复用，消除多轮对话重复写入）
const inMemoryPersistedMasks = (globalThis.__FLAREROUTER_PERSISTED_MASKS = globalThis.__FLAREROUTER_PERSISTED_MASKS || new Set());
const inMemoryExistingMasks = (globalThis.__FLAREROUTER_CHECKED_EXISTING = globalThis.__FLAREROUTER_CHECKED_EXISTING || new Set());

/**
 * 判定指定服务商与全局设置下，本次请求是否应当启用隐私脱敏
 * @param {object} cfg - 全局配置
 * @param {object} provider - 目标上游服务商
 * @returns {boolean}
 */
export function resolvePrivacyPolicy(cfg, provider) {
  const provPolicy = provider?.privacy || 'inherit';
  if (provPolicy === 'on') return true;
  if (provPolicy === 'off') return false;
  return Boolean(cfg?.settings?.privacy?.enabled);
}

/**
 * 隐私脱敏处理器
 */
export class PrivacyManager {
  constructor(options = {}) {
    this.options = {
      enabled: options.enabled ?? false,
      maskSecrets: options.maskSecrets ?? true,
      maskIp: options.maskIp ?? true,
      customWords: Array.from(new Set(
        (Array.isArray(options.customWords)
          ? options.customWords.flatMap((w) => String(w || '').split(/[\n,，;；]+/))
          : (typeof options.customWords === 'string'
              ? options.customWords.split(/[\n,，;；]+/)
              : [])
        ).map((w) => (typeof w === 'string' ? w.trim() : String(w || '').trim())).filter(Boolean)
      )).sort((a, b) => b.length - a.length),
    };
    // placeholder -> original
    this.secretMap = new Map();
    // original -> placeholder
    this.reverseMap = new Map();
    this.hits = 0;
    // 结构化脱敏明细 [{ kind, placeholder, original }]
    this.redactedDetails = [];
  }

  getPlaceholder(kind, original) {
    if (this.reverseMap.has(original)) {
      return this.reverseMap.get(original);
    }
    const hash = fnv1a64(original);
    const placeholder = `{{MASK_${kind.toUpperCase()}_${hash}}}`;
    this.secretMap.set(placeholder, original);
    this.reverseMap.set(original, placeholder);
    this.hits++;
    if (this.redactedDetails.length < 50) {
      this.redactedDetails.push({ kind, placeholder, original });
    }
    return placeholder;
  }

  maskText(text) {
    if (typeof text !== 'string' || !text) return text;
    if (!this.options.customWords.length && !this.options.maskSecrets && !this.options.maskIp) return text;
    let res = text;

    // 1. 自定义敏感词（构造时已按长度倒序排列，避免前缀被提前切断）
    if (this.options.customWords.length) {
      for (const word of this.options.customWords) {
        if (!word) continue;
        if (res.includes(word)) {
          const ph = this.getPlaceholder('CUSTOM', word);
          res = res.replaceAll(word, ph);
        }
      }
    }

    // 2. 数据库连接串密码脱敏
    if (this.options.maskSecrets) {
      res = res.replace(REGEX_DB_CONN, (match, prefix, pass, suffix) => {
        const ph = this.getPlaceholder('DBPASS', pass);
        return `${prefix}${ph}${suffix}`;
      });

      // API Key / 凭据
      res = res.replace(REGEX_API_KEY, (match) => {
        // 如果是带 Bearer 的，只脱敏 token 部分
        if (/^bearer\s+/i.test(match)) {
          const token = match.slice(7);
          return `Bearer ${this.getPlaceholder('KEY', token)}`;
        }
        return this.getPlaceholder('KEY', match);
      });
    }

    // 3. IPv4 地址
    if (this.options.maskIp) {
      res = res.replace(REGEX_IPV4, (match) => {
        // 排除常见无害本地 IP
        if (match === '127.0.0.1' || match === '0.0.0.0' || match === '255.255.255.255') {
          return match;
        }
        return this.getPlaceholder('IP', match);
      });
    }

    return res;
  }

  /**
   * 递归脱敏结构化 Payload 中的文本字段
   * 绝不破坏协议关键字段（如 role, model, tool_call_id, function name）
   */
  maskPayload(payload) {
    if (!payload || typeof payload !== 'object') return { maskedBody: payload, context: this };
    const clone = { ...payload };

    // 处理 system 字段（OpenAI / Anthropic）
    if (typeof clone.system === 'string') {
      clone.system = this.maskText(clone.system);
    } else if (Array.isArray(clone.system)) {
      clone.system = clone.system.map((item) =>
        item && typeof item.text === 'string' ? { ...item, text: this.maskText(item.text) } : item
      );
    }

    // 处理 messages 列表
    if (Array.isArray(clone.messages)) {
      clone.messages = clone.messages.map((msg) => {
        if (!msg || typeof msg !== 'object') return msg;
        if (typeof msg.content === 'string') {
          return { ...msg, content: this.maskText(msg.content) };
        }
        if (Array.isArray(msg.content)) {
          return {
            ...msg,
            content: msg.content.map((part) =>
              part && part.type === 'text' && typeof part.text === 'string'
                ? { ...part, text: this.maskText(part.text) }
                : part
            ),
          };
        }
        return msg;
      });
    }

    // 处理 prompt 字段（针对 legacy completions）
    if (typeof clone.prompt === 'string') {
      clone.prompt = this.maskText(clone.prompt);
    } else if (Array.isArray(clone.prompt)) {
      clone.prompt = clone.prompt.map((p) => (typeof p === 'string' ? this.maskText(p) : p));
    }

    // 处理 instructions 与 input 字段（OpenAI Responses API）
    if (typeof clone.instructions === 'string') {
      clone.instructions = this.maskText(clone.instructions);
    }
    if (typeof clone.input === 'string') {
      clone.input = this.maskText(clone.input);
    } else if (Array.isArray(clone.input)) {
      clone.input = clone.input.map((item) => {
        if (!item || typeof item !== 'object') return item;
        if (typeof item.content === 'string') {
          return { ...item, content: this.maskText(item.content) };
        }
        if (Array.isArray(item.content)) {
          return {
            ...item,
            content: item.content.map((part) =>
              part && part.type === 'text' && typeof part.text === 'string'
                ? { ...part, text: this.maskText(part.text) }
                : part
            ),
          };
        }
        return item;
      });
    }

    return { maskedBody: clone, context: this };
  }

  /**
   * 将脱敏暗号与日志对照明细持久化写入 Cloudflare KV (env.CONFIG)
   * 采用“四层削峰防线”：
   * 1. 内存常驻 Set 拦截（已写入过的暗号不再调用 put）
   * 2. 读先于写（Read-Before-Write）：利用 10 万次读配额预检，若已存在直接记录内存并跳过 put
   * 3. 仅当本次出现全新暗号时才持久化，日志对照明细自动配置 7 天 TTL (expirationTtl)
   * 4. 配额耗尽兜底：捕获 429 / quota exceeded，不影响主流程执行
   * @param {object} env
   * @param {object} [opts] - { ttlSeconds, logTs }
   */
  async persistToKV(env, { ttlSeconds = 0, logTs = null } = {}) {
    if (!env || !env.CONFIG || typeof env.CONFIG.put !== 'function' || this.secretMap.size === 0) return;

    // 1. 内存预过滤：找出尚未确认在 KV 中持久化过的候选暗号
    const candidates = [];
    for (const [placeholder, original] of this.secretMap.entries()) {
      if (!inMemoryPersistedMasks.has(placeholder) && !inMemoryExistingMasks.has(placeholder)) {
        candidates.push([placeholder, original]);
      }
    }

    const putOpts = ttlSeconds > 0 ? { expirationTtl: ttlSeconds } : undefined;
    let hasNewMasks = false;
    const tasks = [];

    // 2. 读先于写预检（利用 10 万次读配额保护 1,000 次写配额）
    if (candidates.length > 0) {
      if (typeof env.CONFIG.get === 'function') {
        await Promise.all(
          candidates.map(async ([placeholder, original]) => {
            const key = `mask:${placeholder}`;
            try {
              const existing = await env.CONFIG.get(key);
              if (existing != null) {
                inMemoryExistingMasks.add(placeholder);
                return; // 云端已存在，无需重复 put！
              }
            } catch {}

            // 确认为全新暗号，发起写入
            hasNewMasks = true;
            tasks.push(
              env.CONFIG.put(key, original, putOpts)
                .then(() => {
                  inMemoryPersistedMasks.add(placeholder);
                })
                .catch((e) => {
                  console.warn(`[FlareRouter] KV put error for ${key}:`, e && e.message);
                })
            );
          })
        );
      } else {
        // 如果没有 get 方法（纯 mock 场景），直接执行 put
        hasNewMasks = true;
        for (const [placeholder, original] of candidates) {
          const key = `mask:${placeholder}`;
          tasks.push(
            env.CONFIG.put(key, original, putOpts)
              .then(() => {
                inMemoryPersistedMasks.add(placeholder);
              })
              .catch((e) => {
                console.warn(`[FlareRouter] KV put error for ${key}:`, e && e.message);
              })
          );
        }
      }
    }

    // 3. 日志明细：仅在产生全新脱敏词时写入，附带 7 天 TTL（604800 秒），防止垃圾堆积
    if (logTs && this.redactedDetails.length > 0) {
      if (hasNewMasks) {
        const logKey = `redact:log:${logTs}`;
        const logOpts = { expirationTtl: 7 * 86400 }; // 7 天自动清理
        tasks.push(
          env.CONFIG.put(logKey, JSON.stringify(this.redactedDetails), logOpts).catch((e) => {
            console.warn(`[FlareRouter] KV put error for ${logKey}:`, e && e.message);
          })
        );
      }
    }

    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }

  /**
   * 扫描文本中尚未在内存中的 {{MASK_...}} 占位符，从 KV 中并发批量拉取
   */
  async loadMissingFromKV(text, env) {
    if (!text || typeof text !== 'string' || !env || !env.CONFIG || typeof env.CONFIG.get !== 'function') return;
    const matches = text.match(REGEX_PLACEHOLDER);
    if (!matches || !matches.length) return;
    const missing = [];
    for (const ph of matches) {
      if (!this.secretMap.has(ph) && !missing.includes(ph)) {
        missing.push(ph);
      }
    }
    if (!missing.length) return;
    await Promise.all(
      missing.map(async (ph) => {
        try {
          const val = await env.CONFIG.get(`mask:${ph}`);
          if (typeof val === 'string' && val) {
            this.secretMap.set(ph, val);
            this.reverseMap.set(val, ph);
            inMemoryExistingMasks.add(ph); // 标记云端已存在
          }
        } catch (e) {
          console.error(`KV get error for mask:${ph}:`, e && e.message);
        }
      })
    );
  }

  /**
   * 异步文本还原：先从 KV 查漏补齐跨会话历史暗号，再进行文本替换
   */
  async restoreTextAsync(text, env) {
    if (typeof text !== 'string' || !text) return text;
    if (env) {
      await this.loadMissingFromKV(text, env);
    }
    return this.restoreText(text);
  }

  /**
   * 还原返回文本中的占位符
   */
  restoreText(text) {
    if (typeof text !== 'string' || !text || this.secretMap.size === 0) return text;
    let res = text;
    for (const [placeholder, original] of this.secretMap.entries()) {
      if (res.includes(placeholder)) {
        res = res.replaceAll(placeholder, original);
      }
    }
    return res;
  }

  /**
   * 创建流式 SSE 事件行还原器
   * 针对跨 SSE 事件被截断的占位符（如 event 1 末尾输出 {{MASK_，event 2 开头输出 KEY_123}}）
   * 若传入 env 则支持异步查 KV 补齐跨会话暗号；若不传 env 则纯同步
   */
  createStreamRestorer(env = null) {
    const self = this;
    const sseRestorer = new SseTokenStreamRestorer(this, env);
    let pendingTail = ''; // 暂扣的未闭合暗号前缀
    const HOLD_LIMIT = 48;

    return (chunk) => {
      if (typeof chunk === 'string' && (chunk.includes('data:') || env)) {
        if (!chunk) return sseRestorer.flush();
        return sseRestorer.feedChunk(chunk);
      }
      if (!chunk && !pendingTail) return chunk || '';
      let text = pendingTail + (chunk || '');
      pendingTail = '';

      // 检查当前 chunk 末尾是否包含未闭合的 {{ 疑似暗号前缀
      const lastOpen = text.lastIndexOf('{{');
      if (lastOpen >= 0 && text.length - lastOpen <= HOLD_LIMIT) {
        const afterOpen = text.slice(lastOpen);
        if (!afterOpen.includes('}}')) {
          // 结尾有未闭合的 {{ 暗号，暂扣到下一个 chunk
          pendingTail = afterOpen;
          text = text.slice(0, lastOpen);
        }
      }

      return self.restoreText(text);
    };
  }
}

/**
 * 流式 SSE Token 拼接还原器
 * 专门解决大模型在流式打字输出时，将 {{MASK_...}} 暗号切碎成多个微小 Token（如 {{, MASK_, CUSTOM_, ..., }}）
 * 导致单帧无法匹配还原的问题。
 */
export class SseTokenStreamRestorer {
  constructor(privacyManager, env = null) {
    this.pm = privacyManager;
    this.env = env;
    this.contentBuf = '';
    this.reasoningBuf = '';
    this.lineBuf = '';
  }

  async _feedText(bufProp, incoming) {
    if (!incoming) return '';
    let text = this[bufProp] + incoming;
    this[bufProp] = '';

    const lastOpen = text.lastIndexOf('{{');
    if (lastOpen >= 0) {
      const tail = text.slice(lastOpen);
      const closeIdx = tail.indexOf('}}');
      if (closeIdx >= 0) {
        this[bufProp] = '';
      } else {
        if (tail.length <= 48) {
          this[bufProp] = tail;
          text = text.slice(0, lastOpen);
        } else {
          this[bufProp] = '';
        }
      }
    }

    if (this.env && text.includes('{{MASK_')) {
      await this.pm.loadMissingFromKV(text, this.env);
    }
    return this.pm.restoreText(text);
  }

  async feedChunk(chunkText) {
    if (!chunkText) return '';
    if (
      !this.pm.secretMap.size &&
      !this.contentBuf &&
      !this.reasoningBuf &&
      !this.lineBuf &&
      !chunkText.includes('{{') &&
      chunkText.charCodeAt(chunkText.length - 1) !== 123
    ) {
      return chunkText;
    }
    const raw = this.lineBuf + chunkText;
    this.lineBuf = '';

    const lines = raw.split('\n');
    this.lineBuf = lines.pop();

    const outLines = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) {
        outLines.push(this.pm.restoreText(line));
        continue;
      }
      const dataStr = trimmed.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') {
        const remContent = await this._feedText('contentBuf', '');
        const remReason = await this._feedText('reasoningBuf', '');
        const flushRem = (remContent || '') + (remReason || '');
        if (flushRem) {
          outLines.push(`data: {"choices":[{"delta":{"content":${JSON.stringify(flushRem)}}}]}`);
        }
        outLines.push(line);
        continue;
      }

      try {
        const obj = JSON.parse(dataStr);
        if (obj.choices && obj.choices[0] && obj.choices[0].delta) {
          const delta = obj.choices[0].delta;
          if (typeof delta.content === 'string') {
            delta.content = await this._feedText('contentBuf', delta.content);
          }
          if (typeof delta.reasoning_content === 'string') {
            delta.reasoning_content = await this._feedText('reasoningBuf', delta.reasoning_content);
          }
        } else if (obj.type === 'content_block_delta' && obj.delta) {
          if (obj.delta.type === 'text_delta' && typeof obj.delta.text === 'string') {
            obj.delta.text = await this._feedText('contentBuf', obj.delta.text);
          } else if (obj.delta.type === 'thinking_delta' && typeof obj.delta.thinking === 'string') {
            obj.delta.thinking = await this._feedText('reasoningBuf', obj.delta.thinking);
          }
        }
        outLines.push('data: ' + JSON.stringify(obj));
      } catch (e) {
        outLines.push(this.pm.restoreText(line));
      }
    }

    return outLines.length ? outLines.join('\n') + '\n' : '';
  }

  async flush() {
    let out = '';
    const remContent = await this._feedText('contentBuf', '');
    const remReason = await this._feedText('reasoningBuf', '');
    const rem = (remContent || '') + (remReason || '');
    if (rem) {
      out += `data: {"choices":[{"delta":{"content":${JSON.stringify(rem)}}}]}\n\n`;
    }
    if (this.lineBuf) {
      out += this.pm.restoreText(this.lineBuf);
      this.lineBuf = '';
    }
    return out;
  }
}

