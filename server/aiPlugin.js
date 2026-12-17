import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { homedir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import { aiProviders, readingMarkdown } from '../src/core/aiProviders.js';
import { toMarkdown } from '../src/core/recordMarkdown.js';
import { ApiError, isValidId, readRecord, recordsDirectory, withFileLock, writeRecord } from './recordFiles.js';
import { buildReadingContext, readingInstruction } from '../src/core/readingPrompt.js';

const adapters = { gemini: generateGemini };

function isTrustedReading(req, action) {
  const origin = process.env.SHICAO_READING_ORIGIN;
  const token = process.env.SHICAO_READING_PROXY_TOKEN;
  if (action !== 'reading' || req.method !== 'POST' || !token || !origin ||
      origin !== 'https://' + req.headers.host || origin !== req.headers.origin) return false;
  const received = Buffer.from(req.headers['x-shicao-reading-token'] || '');
  const expected = Buffer.from(token);
  return received.length === expected.length && timingSafeEqual(received, expected);
}

function reply(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 16384) {
      req.resume();
      throw new Error('Invalid body');
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function readSettings(file, provider) {
  const defaultModel = provider.models[0].id;
  try {
    // 舊設定只有一行金鑰。第二行用來保存選取的模型。
    const [apiKey, model] = (await readFile(file, 'utf8')).split(/\r?\n/);
    return { apiKey, model: provider.models.some(item => item.id === model) ? model : defaultModel };
  } catch (error) {
    if (error.code === 'ENOENT') return { apiKey: '', model: defaultModel };
    throw error;
  }
}

async function updateSettings(file, provider, changes) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  return withFileLock(file, async () => {
    const { apiKey, model } = { ...await readSettings(file, provider), ...changes };
    const contents = model === provider.models[0].id ? apiKey : apiKey + '\n' + model;
    if (contents) {
      const temporary = file + '.' + randomUUID();
      try {
        await writeFile(temporary, contents, { flag: 'wx', mode: 0o600 });
        await rename(temporary, file);
      } finally {
        await rm(temporary, { force: true });
      }
    } else {
      await rm(file, { force: true });
    }
    return { configured: Boolean(apiKey), model };
  }, { retries: 8, minTimeout: 15, maxTimeout: 80 });
}

async function gemmaRetryDelay(response, fallbackMs) {
  const header = response.headers.get('Retry-After');
  let delay = fallbackMs;
  if (/^\d+$/.test(header) && Number(header) > 0) {
    delay = Number(header) * 1000;
  } else if (/^[A-Za-z]{3},/.test(header)) {
    const remaining = Date.parse(header) - Date.now();
    if (remaining > 0) delay = remaining;
  }

  // Google 也會在 google.rpc.RetryInfo 指定等待秒數。非 JSON 的閘道錯誤沿用預設間隔。
  const issue = await response.json().catch(error => {
    if (!(error instanceof SyntaxError)) throw error;
  });
  const details = issue?.error?.details;
  if (Array.isArray(details)) {
    for (const detail of details) {
      const seconds = /^(\d+(?:\.\d+)?)s$/.exec(detail?.retryDelay)?.[1];
      if (seconds) delay = Math.max(delay, Math.ceil(Number(seconds) * 1000));
    }
  }
  return delay;
}

async function requestGemini(request, model, options) {
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent';
  let response = await request(url, options);
  if (!model.startsWith('gemma-')) return response;

  // 只重送已明確失敗的請求。連線中斷或逾時時，遠端可能已完成解卦。
  for (const fallbackMs of [1000, 2000]) {
    if (response.status !== 429 && response.status < 500) break;
    const delay = await gemmaRetryDelay(response, fallbackMs);
    if (delay > 30_000) break;
    await sleep(delay, undefined, { signal: options.signal });
    response = await request(url, options);
  }
  return response;
}

async function generateGemini(request, { apiKey, model }, context) {
  const signal = AbortSignal.timeout(60_000);
  try {
    const response = await requestGemini(request, model, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: readingInstruction }] },
        contents: [{ role: 'user', parts: [{ text: context }] }],
      }),
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      if (response.status === 400) {
        const issue = await response.json().catch(() => ({}));
        if (issue.error?.details?.some(detail => detail.reason === 'API_KEY_INVALID')) {
          throw new ApiError(422, 'Google 判定這組 API Key 無效，請在設定中更換。');
        }
      }
      if ([401, 403].includes(response.status)) {
        throw new ApiError(422, 'Gemini 拒絕使用這組 API Key，請確認金鑰及其模型權限。');
      }
      if (response.status === 429) throw new ApiError(429, '已達 Gemini 使用上限，請稍後再試或確認配額。');
      throw new ApiError(502, 'Gemini 服務暫時無法解卦，請稍後再試。');
    }
    const data = await response.json();
    const candidate = data.candidates?.[0];
    const reading = candidate?.content?.parts?.filter(part => !part.thought).map(part => part.text).join('').trim();
    if (candidate?.finishReason !== 'STOP' || !reading) {
      throw new ApiError(502, 'Gemini 未回傳完整解卦。');
    }
    return reading;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (signal.aborted || error.name === 'TimeoutError') throw new ApiError(504, 'Gemini 回應逾時，請稍後再試。');
    throw new ApiError(502, '無法取得 Gemini 回應，請稍後再試。');
  }
}

export function aiPlugin({
  directory = path.join(homedir(), '.shicaobugua'),
  request = fetch,
  recordsDir = recordsDirectory,
} = {}) {

  async function handle(req, res, next) {
    const route = /^\/api\/([a-z0-9-]+)\/(settings|settings\/key|reading)$/.exec(req.url);
    if (!route) return next();
    const provider = aiProviders.find(item => item.id === route[1]);
    if (!provider) return next();
    const adapter = adapters[provider.id];
    const settings = route[2] === 'settings';
    const file = path.join(directory, provider.id + '-api-key');
    // 單人本機服務。限制 Host，並拒絕其他網頁代為改設定或耗用配額。
    const host = req.headers.host || '';
    const origin = req.headers.origin;
    const localPeer = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
    const localSite = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host) &&
      (!origin || origin === 'http://' + host || origin === 'https://' + host);
    if ((!localPeer && process.env.SHICAO_LOOPBACK_PUBLISHED !== '1') ||
        (!localSite && !isTrustedReading(req, route[2]))) {
      return reply(res, 403, { error: '請從本機卜卦網站使用 AI 解卦。' });
    }

    try {
      if (route[2] === 'settings/key') {
        if (req.method !== 'POST') return reply(res, 405, { error: '不支援此操作。' });
        const localOrigin = (req.socket.encrypted ? 'https://' : 'http://') + host;
        if (origin !== localOrigin) return reply(res, 403, { error: '請從本機設定頁面檢視金鑰。' });
        return reply(res, 200, await readSettings(file, provider));
      }
      if (settings && req.method === 'GET') {
        const { apiKey, model } = await readSettings(file, provider);
        return reply(res, 200, { configured: Boolean(apiKey), model });
      }
      if (settings && req.method === 'DELETE') {
        return reply(res, 200, await updateSettings(file, provider, { apiKey: '' }));
      }
      const saving = settings && req.method === 'PUT';
      if (req.method !== (settings ? 'PUT' : 'POST')) {
        return reply(res, 405, { error: '不支援此操作。' });
      }
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
        return reply(res, 415, { error: '請以 JSON 傳送資料。' });
      }
      let body;
      try {
        body = await readBody(req);
      } catch {
        return reply(res, 400, { error: '輸入資料格式有誤或過長。' });
      }
      if (saving) {
        const changes = {};
        if (body?.model !== undefined) {
          if (!provider.models.some(item => item.id === body.model)) return reply(res, 400, { error: '請選擇清單中的解卦模型。' });
          changes.model = body.model;
        }
        if (body?.apiKey !== undefined || !changes.model) {
          const key = typeof body?.apiKey === 'string' ? body.apiKey.trim() : '';
          if (!/^[\x21-\x7e]{1,4096}$/.test(key)) return reply(res, 400, { error: '請輸入有效的 API Key。' });
          changes.apiKey = key;
        }
        return reply(res, 200, await updateSettings(file, provider, changes));
      }
      const savedSettings = await readSettings(file, provider);
      const generate = async record => {
        if (record?.question != null && typeof record.question !== 'string') throw new ApiError(400, '所問之事須為文字。');
        const context = buildReadingContext(record ?? {});
        if (!context) throw new ApiError(400, '解卦需要完整的六爻。');
        if (!savedSettings.apiKey) throw new ApiError(409, '請先在「設定」儲存 ' + provider.keyLabel + '。');
        return adapter(request, savedSettings, context);
      };
      // 舊版用戶端及瀏覽器本機紀錄仍可使用單次解卦介面。
      if (body?.recordId === undefined) {
        const reading = await generate(body);
        return reply(res, 200, { reading, model: savedSettings.model });
      }

      const id = body.recordId;
      if (!isValidId(id)) throw new ApiError(400, '卜卦紀錄編號無效。');
      const revision = record => record.readings?.[provider.id]?.revision ?? null;
      const base = path.join(recordsDir, id);
      const saved = await withFileLock(base + '.' + provider.id, async () => {
        const before = readRecord(recordsDir, id);
        if ((body.startedAt !== undefined && body.startedAt !== before.startedAt) || revision(before) !== (body.previousRevision ?? null)) {
          throw new ApiError(412, '這筆卦解已更新，請查看最新內容。');
        }
        const text = await generate(before);
        return withFileLock(base + '.json', () => {
          const current = readRecord(recordsDir, id);
          if (current.startedAt !== before.startedAt || current.finishedAt !== before.finishedAt ||
              current.question !== before.question || String(current.lines) !== String(before.lines) || revision(current) !== revision(before)) {
            throw new ApiError(412, '卜卦紀錄已變更，請重新查看。');
          }
          const entry = { text, model: savedSettings.model, savedAt: new Date().toISOString(), revision: randomUUID() };
          const oldSection = readingMarkdown(current.readings);
          const existingMd = current.markdown ?? toMarkdown(current);
          const baseMd = oldSection && existingMd.endsWith(oldSection) ? existingMd.slice(0, -oldSection.length) : existingMd;
          current.readings = { ...current.readings, [provider.id]: entry };
          current.markdown = baseMd + readingMarkdown(current.readings);
          writeRecord(recordsDir, current);
          return entry;
        }, { retries: 8, minTimeout: 15, maxTimeout: 80 });
      });
      reply(res, 200, { reading: saved.text, model: saved.model, revision: saved.revision });
    } catch (error) {
      if (error instanceof ApiError) return reply(res, error.status, { error: error.message });
      reply(res, 500, { error: '無法存取本機設定或卜卦紀錄。' });
    }
  }

  const install = server => { server.middlewares.use(handle); };
  return { name: 'reading-ai-api', configureServer: install, configurePreviewServer: install };
}
