import { createServer, request as httpRequest } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { aiPlugin } from '../server/aiPlugin.js';

vi.mock('node:timers/promises', async importOriginal => ({ ...await importOriginal(), setTimeout: vi.fn() }));

let directory, server, base, google;
const record = { question: '合作應如何起步？', lines: [7, 9, 7, 7, 7, 7] };
const defaultModel = 'gemini-3.5-flash-lite';

async function start() {
  const plugin = aiPlugin({ directory, recordsDir: directory, request: google });
  plugin.configurePreviewServer({ middlewares: { use(handler) { server = createServer(handler); } } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
}

function stop() {
  return new Promise(resolve => server.close(resolve));
}

function api(endpoint, method = 'GET', body, headers = {}) {
  return fetch(base + '/api/gemini/' + endpoint, {
    method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
}

beforeEach(async () => {
  sleep.mockReset();
  directory = await mkdtemp(path.join(tmpdir(), 'shicao-test-'));
  google = vi.fn();
  await start();
});

afterEach(async () => {
  await stop();
  await rm(directory, { recursive: true, force: true });
});

it('重啟後沿用設定，更換後只使用新金鑰，每一卦獨立送出一次', async () => {
  expect((await api('reading', 'POST', record)).status).toBe(409);
  expect(await (await api('settings', 'PUT', { apiKey: ' first-test-key ' })).json()).toEqual({ configured: true, model: defaultModel });
  await stop();
  await start();
  expect(await (await api('settings')).json()).toEqual({ configured: true, model: defaultModel });
  google.mockImplementation(() => Response.json({
    candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '草稿', thought: true }, { text: '卦意。' }] } }],
  }));
  for (const [i, key] of ['first-test-key', 'second-test-key'].entries()) {
    if (i) await api('settings', 'PUT', { apiKey: key });
    const question = i ? '' : record.question;
    expect(await (await api('reading', 'POST', { ...record, question })).json()).toMatchObject({ reading: '卦意。' });
    const [url, options] = google.mock.calls[i];
    expect(new URL(url).hostname).toBe('generativelanguage.googleapis.com');
    expect(url).not.toContain(key);
    expect(options.headers['x-goog-api-key']).toBe(key);
    const body = JSON.parse(options.body);
    expect(body.systemInstruction.parts[0].text).toContain('不追問');
    expect(body.contents).toHaveLength(1);
    const context = body.contents[0].parts[0].text;
    expect(context).toContain('所問之事：' + (question || '未填寫'));
    expect(context).toContain('見龍在田，利見大人。');
    if (i) expect(context).not.toContain(record.question);
  }
  expect(await (await api('settings', 'DELETE')).json()).toEqual({ configured: false, model: defaultModel });
  expect((await api('reading', 'POST', record)).status).toBe(409);
  expect(google).toHaveBeenCalledTimes(2);
});

it('無效六爻與跨網站請求均不使用配額或更動設定', async () => {
  expect((await api('settings', 'PUT', { apiKey: 'key' }, { Origin: 'https://example.org' })).status).toBe(403);
  expect((await api('settings', 'PUT', { apiKey: '   ' })).status).toBe(400);
  expect((await api('settings', 'PUT', { apiKey: 'a'.repeat(17000) })).status).toBe(400);
  expect((await api('reading', 'POST', { lines: [9] })).status).toBe(400);
  expect(await (await api('settings')).json()).toEqual({ configured: false, model: defaultModel });
  expect(google).not.toHaveBeenCalled();
});

const id = '20261129-120000';
it('外部入口只授權同源且持有代理權杖的解卦請求', async () => {
  const host = 'reading.example.test';
  const origin = 'https://' + host;
  vi.stubEnv('SHICAO_READING_ORIGIN', origin);
  vi.stubEnv('SHICAO_READING_PROXY_TOKEN', 'test-reading-token');
  const headers = { Host: host, Origin: origin, 'X-Shicao-Reading-Token': 'test-reading-token' };
  function post(action, overrides = {}) {
    return new Promise((resolve, reject) => {
      const req = httpRequest(base + '/api/gemini/' + action, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', ...overrides },
      }, res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject);
      req.end(JSON.stringify(record));
    });
  }
  try {
    expect(await post('reading')).toBe(409); // 已通過驗證，測試資料夾尚未設定金鑰。
    expect(await post('reading', { 'X-Shicao-Reading-Token': 'wrong' })).toBe(403);
    expect(await post('reading', { Origin: 'https://other.example.test' })).toBe(403);
    expect(await post('settings/key')).toBe(403);
    expect(await post('settings')).toBe(403);
  } finally {
    vi.unstubAllEnvs();
  }
});
it('在同源設定頁讀回完整金鑰，修改後可重讀，移除後欄位清空', async () => {
  const viewKey = () => api('settings/key', 'POST', undefined, { Origin: base });
  expect(await (await viewKey()).json()).toEqual({ apiKey: '', model: defaultModel });
  for (const apiKey of ['fixture-before', 'fixture-after']) {
    await api('settings', 'PUT', { apiKey });
    const response = await viewKey();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ apiKey, model: defaultModel });
    expect(await (await api('settings')).json()).toEqual({ configured: true, model: defaultModel });
  }
  expect((await api('settings/key', 'POST')).status).toBe(403);
  expect((await api('settings/key', 'POST', undefined, { Origin: 'https://example.org' })).status).toBe(403);
  expect((await api('settings/key')).status).toBe(405);
  await api('settings', 'DELETE');
  expect(await (await viewKey()).json()).toEqual({ apiKey: '', model: defaultModel });
  expect(google).not.toHaveBeenCalled();
});

const recordFile = () => path.join(directory, id + '.json');
const stored = async () => JSON.parse(await readFile(recordFile(), 'utf8'));
const answer = text => Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }] });

it('Gemma 遇到 503、429 後以相同內容和總時限重試，第三次成功才寫入卦解', async () => {
  const model = 'gemma-4-26b-a4b-it';
  await api('settings', 'PUT', { apiKey: 'test-key', model });
  await writeFile(recordFile(), JSON.stringify({ ...record, id, markdown: '原始卦辭\n\n' }));
  google.mockResolvedValueOnce(new Response('busy', { status: 503 }))
    .mockResolvedValueOnce(new Response('', { status: 429 }))
    .mockResolvedValueOnce(answer('成功的卦解。'));
  const res = await api('reading', 'POST', { recordId: id });
  expect(res.status).toBe(200);
  const { revision } = await res.json();
  expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([1000, 2000]);
  expect(google).toHaveBeenCalledTimes(3);
  const [url, options] = google.mock.calls[0];
  expect(url).toContain(model + ':generateContent');
  for (const [target, request] of google.mock.calls.slice(1)) {
    expect(target).toBe(url);
    expect(request.body).toBe(options.body);
    expect(request.signal).toBe(options.signal);
  }
  for (const [, , wait] of sleep.mock.calls) expect(wait.signal).toBe(options.signal);
  const saved = await stored();
  expect(saved.readings.gemini).toMatchObject({ text: '成功的卦解。', model, revision });
  expect(saved.markdown).toBe('原始卦辭\n\n## Gemini 卦解\n\n成功的卦解。\n\n');
});

it('Gemma 重試用盡後保留原卦解與匯出檔，不洩漏上游內容', async () => {
  await api('settings', 'PUT', { apiKey: 'test-key', model: 'gemma-4-31b-it' });
  await writeFile(recordFile(), JSON.stringify({ ...record, id, markdown: '原始卦辭\n\n' }));
  google.mockResolvedValueOnce(answer('原卦解。'));
  const { revision } = await (await api('reading', 'POST', { recordId: id })).json();
  const before = await stored();
  google.mockClear().mockImplementation(() => new Response('secret detail', { status: 503 }));
  const res = await api('reading', 'POST', { recordId: id, previousRevision: revision });
  expect(res.status).toBe(502);
  expect(await res.text()).not.toMatch(/secret detail|test-key/);
  expect(google).toHaveBeenCalledTimes(3);
  expect(sleep).toHaveBeenCalledTimes(2);
  expect(await stored()).toEqual(before);
  expect(await readFile(path.join(directory, id + '.md'), 'utf8')).toBe(before.markdown);
});

it.each([
  ['30', '4s', 30_000],
  ['3', '4.5s', 4500],
])('Gemma 遵守 Retry-After %s 和 RetryInfo %s，成功後立即停止', async (header, retryDelay, expectedMs) => {
  await api('settings', 'PUT', { apiKey: 'test-key', model: 'gemma-4-31b-it' });
  const details = [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay }];
  google.mockResolvedValueOnce(Response.json({ error: { details } }, { status: 429, headers: { 'Retry-After': header } }))
    .mockResolvedValueOnce(answer('卦意。'));
  expect((await api('reading', 'POST', record)).status).toBe(200);
  expect(google).toHaveBeenCalledTimes(2);
  expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([expectedMs]);
});

it('Gemma 在等待重試時達到總時限就結束，不再送出', async () => {
  await api('settings', 'PUT', { apiKey: 'test-key', model: 'gemma-4-31b-it' });
  const controller = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
  try {
    google.mockResolvedValueOnce(new Response('', { status: 503 }));
    sleep.mockImplementationOnce(() => {
      controller.abort();
      throw new DOMException('等待取消', 'AbortError');
    });
    expect((await api('reading', 'POST', record)).status).toBe(504);
    expect(timeout).toHaveBeenCalledWith(60_000);
    expect(google).toHaveBeenCalledTimes(1);
  } finally {
    timeout.mockRestore();
  }
});

it('Gemma 遇到超過 30 秒的等待、金鑰錯誤、逾時、斷線或不完整回應不重送', async () => {
  await api('settings', 'PUT', { apiKey: 'test-key', model: 'gemma-4-31b-it' });
  google.mockResolvedValueOnce(new Response('secret detail', { status: 429, headers: { 'Retry-After': '31' } }))
    .mockResolvedValueOnce(Response.json({ error: { details: [{ retryDelay: '60s' }] } }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ error: { details: [{ reason: 'API_KEY_INVALID' }] } }, { status: 400 }))
    .mockResolvedValueOnce(new Response('secret detail', { status: 403 }))
    .mockRejectedValueOnce(new DOMException('secret detail', 'TimeoutError'))
    .mockRejectedValueOnce(new TypeError('secret detail'))
    .mockResolvedValueOnce(Response.json({ candidates: [{ finishReason: 'MAX_TOKENS' }] }));
  const statuses = [429, 502, 422, 422, 504, 502, 502];
  for (const status of statuses) {
    const res = await api('reading', 'POST', record);
    expect(res.status).toBe(status);
    expect(await res.text()).not.toMatch(/secret detail|test-key/);
  }
  expect(google).toHaveBeenCalledTimes(statuses.length);
  expect(sleep).not.toHaveBeenCalled();
});

it('舊金鑰套用預設模型；選取模型與更換或移除金鑰可分開儲存', async () => {
  const view = async () => (await api('settings/key', 'POST', undefined, { Origin: base })).json();
  await writeFile(path.join(directory, 'gemini-api-key'), 'legacy-key');
  expect(await view()).toEqual({ apiKey: 'legacy-key', model: defaultModel });
  const model = 'gemma-4-26b-a4b-it';
  await api('settings', 'PUT', { model });
  await api('settings', 'PUT', { apiKey: 'replacement' });
  await stop();
  await start();
  expect(await view()).toEqual({ apiKey: 'replacement', model });
  for (const invalid of ['gemini-2.5-flash', 'gemini-4-carbon', 'gemini-3.8-flash-tts', '']) {
    expect((await api('settings', 'PUT', { apiKey: 'discard-me', model: invalid })).status).toBe(400);
  }
  expect(await view()).toEqual({ apiKey: 'replacement', model });
  expect(google).not.toHaveBeenCalled();
  google.mockResolvedValueOnce(answer('卦意。'));
  expect(await (await api('reading', 'POST', record)).json()).toEqual({ reading: '卦意。', model });
  expect(google.mock.calls[0][0]).toBe('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent');
  await api('settings', 'DELETE');
  expect(await view()).toEqual({ apiKey: '', model });
  expect((await api('reading', 'POST', record)).status).toBe(409);
  expect(google).toHaveBeenCalledTimes(1);
});

it('舊紀錄的解讀寫入 JSON 與 Markdown，重啟後可重讀，再次成功才取代同一供應商的版本', async () => {
  await writeFile(recordFile(), JSON.stringify({ ...record, id, markdown: '原始卦辭\n\n' }));
  await api('settings', 'PUT', { apiKey: 'test-only' });
  google.mockResolvedValueOnce(answer('第一版卦解。'));
  expect((await api('reading', 'POST', { recordId: id })).status).toBe(200);
  const first = await stored();
  const previousRevision = first.readings.gemini.revision;
  expect(first.readings.gemini).toMatchObject({ text: '第一版卦解。', model: defaultModel, savedAt: expect.any(String) });
  const model = 'gemini-4-hydrogen';
  expect((await api('settings', 'PUT', { model })).status).toBe(200);
  await stop();
  await start();
  expect((await stored()).readings).toEqual(first.readings);
  expect((await api('reading', 'POST', { recordId: id, previousRevision: null })).status).toBe(412);
  expect(google).toHaveBeenCalledTimes(1);
  google.mockResolvedValueOnce(new Response('', { status: 429 }));
  expect((await api('reading', 'POST', { recordId: id, previousRevision })).status).toBe(429);
  expect(await stored()).toEqual(first);
  google.mockResolvedValueOnce(answer('更新的卦解。'));
  await api('reading', 'POST', { recordId: id, previousRevision });
  const updated = await stored();
  expect(updated.readings.gemini).toMatchObject({ text: '更新的卦解。', model });
  expect(google.mock.calls.at(-1)[0]).toBe('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent');
  expect(updated.readings.gemini.revision).not.toBe(previousRevision);
  expect(updated.markdown).toBe('原始卦辭\n\n## Gemini 卦解\n\n更新的卦解。\n\n');
  expect(await readFile(path.join(directory, id + '.md'), 'utf8')).toBe(updated.markdown);
  await api('settings', 'DELETE');
  expect(await stored()).toEqual(updated);
});

it('同一卦同一模型的並行請求只呼叫一次，生成途中刪除的紀錄不會復活', async () => {
  await writeFile(recordFile(), JSON.stringify({ ...record, id }));
  await api('settings', 'PUT', { apiKey: 'test-only' });
  let finish;
  google.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const running = api('reading', 'POST', { recordId: id });
  await vi.waitFor(() => expect(google).toHaveBeenCalledTimes(1));
  expect((await api('reading', 'POST', { recordId: id })).status).toBe(423);
  await rm(recordFile());
  finish(answer('回應'));
  expect((await running).status).toBe(404);
  await expect(stored()).rejects.toMatchObject({ code: 'ENOENT' });
  expect(google).toHaveBeenCalledTimes(1);
});

it('配額不足、上游錯誤及不完整內容只回傳可顯示的錯誤訊息', async () => {
  await api('settings', 'PUT', { apiKey: 'test-key' });
  google.mockResolvedValueOnce(new Response('secret detail', { status: 429 }))
    .mockResolvedValueOnce(Response.json({ error: { details: [{ reason: 'API_KEY_INVALID' }] } }, { status: 400 }))
    .mockResolvedValueOnce(new Response('secret detail', { status: 403 }))
    .mockResolvedValueOnce(Response.json({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'secret detail' }] } }] }));
  for (const status of [429, 422, 422, 502]) {
    const res = await api('reading', 'POST', record);
    expect(res.status).toBe(status);
    expect(await res.text()).not.toMatch(/secret detail|test-key/);
  }
});
