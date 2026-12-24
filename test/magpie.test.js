import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import plugin from '../lib/magpie.js';
import { DEFAULT_BASE_URL, DEFAULT_MODEL_ID } from '../lib/scnet-models.js';

const ACCOUNT = {
  type: 'oauth', access: 'sk-fake', cookies: { Token: 'fake-cookie' },
};
const chatURL = `${DEFAULT_BASE_URL}/chat/completions`;
const chatRequest = { method: 'POST', body: JSON.stringify({ model: DEFAULT_MODEL_ID }) };
const json = (data) => Response.json({ code: '0', data });

function stubFetch(t, fn) {
  t.mock.method(globalThis, 'fetch', (input, init) => fn(new URL(String(input)), init));
}

function volume(balance) {
  return json({
    totalBalance: balance + 150,
    totalPurchaseCount: 300,
    totalUsed: 150 - balance,
    list: [
      {
        status: 'enable', resourceId: 'GLM-5.3-Flash', balance: 150, purchaseCount: 200,
        expireTime: '2099-06-01 00:00:00',
      },
      {
        status: 'enable', resourceId: DEFAULT_MODEL_ID, balance, purchaseCount: 100,
        expireTime: '2099-05-01 00:00:00',
      },
    ],
  });
}

test('registers the model and sends compatible chat requests without credentials from the caller', async (t) => {
  let chatCalls = 0;
  stubFetch(t, (url, init) => {
    if (url.pathname.endsWith('/models')) return Response.json({ data: [{ id: DEFAULT_MODEL_ID }, { id: 'paid-only' }] });
    assert.equal(url.href, chatURL);
    assert.equal(init.headers.get('authorization'), 'Bearer sk-test');
    assert.equal(init.headers.get('cookie'), null);
    assert.equal(init.headers.get('x-api-key'), null);
    assert.equal(init.redirect, 'error');
    assert.deepEqual(JSON.parse(init.body), { model: DEFAULT_MODEL_ID, max_tokens: 12, reasoning_effort: 'none', stream: true });
    chatCalls += 1;
    return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  const hooks = await plugin.server();
  const config = {};
  await hooks.config(config);
  const provider = config.provider.scnet;
  assert.ok(provider.models[DEFAULT_MODEL_ID]);
  assert.ok(provider.models[DEFAULT_MODEL_ID].limit.context > 0);
  const auth = { type: 'api', key: 'sk-test' };
  const models = await hooks.provider.models(provider, { auth });
  assert.ok(models['paid-only']);
  assert.equal(models['paid-only'].free, false);
  assert.ok(models[DEFAULT_MODEL_ID]);
  assert.equal(models[DEFAULT_MODEL_ID].capabilities.reasoning, true);
  assert.equal(models[DEFAULT_MODEL_ID].api.npm, '@ai-sdk/openai-compatible');
  const loader = await hooks.auth.loader(async () => auth);
  assert.equal((await loader.fetch('https://example.invalid/chat/completions', chatRequest)).status, 400);
  const response = await loader.fetch(chatURL, {
    method: 'POST',
    headers: { cookie: 'caller=secret', 'x-api-key': 'caller-key', 'x-magpie-effort': 'off' },
    body: JSON.stringify({ model: DEFAULT_MODEL_ID, max_completion_tokens: 12, stream: true }),
  });
  assert.equal(await response.text(), 'data: [DONE]\n\n');
  assert.equal(chatCalls, 1);
});

test('SMS callback stores an account and can exchange its session again at renewal', async (t) => {
  let ticketTarget = '/ac/api/auth/loginSsoRedirect.action?ticket=fake';
  let smsStatus = '1004';
  stubFetch(t, (url) => {
    assert.equal(url.origin, 'https://www.scnet.cn');
    switch (url.pathname) {
      case '/sso/sendRegisterMessageCode.action': return Response.json({ code: smsStatus });
      case '/sso/auth/login.action': return json(ticketTarget);
      case '/ac/api/auth/loginSsoRedirect.action': return new Response(null, { headers: { 'set-cookie': 'Token=fake-token; Path=/' } });
      case '/acx/user/users/current-user-info': return json({ id: 7, mobilephoneNum: '13800001234' });
      case '/acx/llm/api-key/createActivityApiKey': return json({ apiKey: 'sk-fake-key' });
      default: assert.fail(`Unexpected request ${url.pathname}`);
    }
  });
  const { auth } = await plugin.server();
  const [sms] = auth.methods;
  const session = await sms.authorize({ phone: '13800001234' });
  assert.equal(session.method, 'code');
  const result = await session.callback('123456');
  assert.equal(result.type, 'success');
  assert.equal(result.uid, '7');
  assert.equal(result.accountId, '138****1234');
  assert.equal(result.cookies.Token, 'fake-token');
  assert.equal((await auth.refresh(result)).access, 'sk-fake-key');
  ticketTarget = 'https://example.invalid/ticket';
  assert.equal((await session.callback('123456')).type, 'failed');
  smsStatus = '3002';
  assert.match((await sms.authorize({ phone: '13800001234' })).error, /图形验证/);
});

test('SMS accounts forward chat directly and map upstream quota errors to 429', async (t) => {
  let status = 402;
  const calls = [];
  stubFetch(t, (url) => {
    calls.push(url.href);
    return status === 200 ? Response.json({ choices: [] }) : Response.json({ error: { message: 'Insufficient balance' } }, { status });
  });
  const { auth } = await plugin.server();
  const loader = await auth.loader(async () => ACCOUNT);
  const response = await loader.fetch(chatURL, chatRequest);
  assert.equal(response.status, 429);
  assert.equal((await response.json()).error.code, 'SCNET_FREE_CREDIT_EMPTY');
  status = 200;
  assert.equal((await loader.fetch(chatURL, chatRequest)).status, 200);
  assert.deepEqual(calls, [chatURL, chatURL]);
});

test('usage reports the balance and check-in claims the daily reward once', async (t) => {
  let claimed = false;
  stubFetch(t, (url) => {
    switch (url.pathname) {
      case '/acx/user/customer/group/curuser-group-list': return json([{ accountId: 'account' }]);
      case '/acx/charge/account/llmapi/resource/list/statistics': return volume(claimed ? 100 : 0);
      case '/acx/operation/market/activity/published/list': return json({
        records: [{
          marketActivityId: 'daily', activityName: '客户端每日领取Token活动', status: 'enable',
          activityGoals: '每日免费领 Tokens', contentLinkExtra: '每日领取', hasResource: true, eligible: true,
        }],
        pages: 1,
      });
      case '/acx/market/coupon/redeem-status': return json({ status: claimed ? 20 : 0 });
      case '/acx/market/coupon/claim-and-redeem': claimed = true; return json({});
      default: assert.fail(`Unexpected request ${url.pathname}`);
    }
  });
  const { auth } = await plugin.server();
  const apiUsage = await auth.usage(async () => ({ type: 'api', key: 'sk-test' }));
  assert.deepEqual(apiUsage.windows, []);
  assert.match(apiUsage.error, /纯 API Key/);
  const getAuth = async () => ACCOUNT;
  const before = await auth.usage(getAuth);
  assert.equal(before.windows.length, 2);
  assert.deepEqual(before.windows[0].models, [DEFAULT_MODEL_ID]);
  assert.equal(before.windows[0].amount, 100);
  assert.equal(before.windows[0].limit, 100);
  assert.deepEqual(before.windows[1].models, ['GLM-5.3-Flash']);
  assert.equal(before.windows[1].amount, 50);
  assert.equal(before.windows[1].limit, 200);
  assert.ok(before.windows[1].runsOutAt);
  assert.equal((await auth.checkin(getAuth)).outcome, 'claimed');
  assert.equal((await auth.checkin(getAuth)).outcome, 'done');
  const after = await auth.usage(getAuth);
  assert.equal(after.windows[0].amount, 0);
  assert.equal(after.windows[0].limit, 100);
});

test('provider.models marks models with active free credit balance as FREE', async (t) => {
  // 免费与否来自客户端目录的 priceLabel：注入一份，免得不装客户端的机器（CI）拿兜底模型跑出相反结果
  const readFileSync = fs.readFileSync.bind(fs);
  const catalog = { providers: { scnet: { models: [{ id: DEFAULT_MODEL_ID, priceLabel: 'none' }] } } };
  t.mock.method(fs, 'readFileSync', (file, ...rest) =>
    String(file).endsWith('models.json') ? JSON.stringify(catalog) : readFileSync(file, ...rest));
  stubFetch(t, (url) => {
    if (url.pathname.endsWith('/models')) {
      return Response.json({ data: [{ id: DEFAULT_MODEL_ID }, { id: 'GLM-5.3-Flash' }] });
    }
    if (url.pathname === '/acx/user/customer/group/curuser-group-list') return json([{ accountId: 'account' }]);
    if (url.pathname === '/acx/charge/account/llmapi/resource/list/statistics') return volume(0);
    assert.fail(`Unexpected request ${url.pathname}`);
  });
  const hooks = await plugin.server();
  const config = {};
  await hooks.config(config);
  const models = await hooks.provider.models(config.provider.scnet, { auth: ACCOUNT });
  assert.equal(models['GLM-5.3-Flash'].free, true);
  assert.equal(models['GLM-5.3-Flash'].tag, 'FREE');
  assert.equal(models[DEFAULT_MODEL_ID].free, false);
  assert.equal(models[DEFAULT_MODEL_ID].tag, undefined);
});

test('unknown gateway ids are not given a limit or reasoning', async (t) => {
  stubFetch(t, (url) => {
    if (url.pathname.endsWith('/models')) return Response.json({ data: [{ id: 'unknown-paid-model' }] });
    if (url.pathname === '/acx/user/customer/group/curuser-group-list') return json([{ accountId: 'account' }]);
    if (url.pathname === '/acx/charge/account/llmapi/resource/list/statistics') return volume(0);
    assert.fail(`Unexpected request ${url.pathname}`);
  });
  const readFileSync = fs.readFileSync.bind(fs);
  t.mock.method(fs, 'readFileSync', (file, ...rest) =>
    String(file).endsWith('models.json') ? '{"models":[]}' : readFileSync(file, ...rest));
  const hooks = await plugin.server();
  const config = {};
  await hooks.config(config);
  const models = await hooks.provider.models(config.provider.scnet, { auth: ACCOUNT });
  assert.deepEqual(Object.keys(models), ['unknown-paid-model']);
  assert.equal(models['unknown-paid-model'].limit, undefined);
  assert.equal(models['unknown-paid-model'].capabilities.reasoning, false);
  assert.deepEqual(models['unknown-paid-model'].variants, {});
  assert.equal(models['unknown-paid-model'].free, false);
});

test('cookie login opens console URL, parses browser cookies, and exchanges API key', async (t) => {
  let valid = true;
  stubFetch(t, (url, init) => {
    assert.equal(url.origin, 'https://www.scnet.cn');
    if (url.pathname === '/acx/user/users/current-user-info') {
      if (!valid) return new Response(null, { status: 401 });
      assert.match(init.headers.cookie, /Token=browser-token/);
      return json({ id: 9, mobilephoneNum: '13900005678' });
    }
    if (url.pathname === '/acx/llm/api-key/createActivityApiKey') {
      return json({ apiKey: 'sk-cookie-key' });
    }
    assert.fail(`Unexpected request ${url.pathname}`);
  });
  const { auth } = await plugin.server();
  const cookieLogin = auth.methods.find((m) => m.label.includes('Cookie'));
  assert.ok(cookieLogin);
  const session = await cookieLogin.authorize();
  assert.equal(session.url, 'https://www.scnet.cn/ui/console/index.html#/llm/free-credit');
  assert.equal(session.method, 'code');
  assert.match(session.instructions, /F12/);
  const fullHeader = await session.callback('Cookie: jsessionid=sid-1; Token=browser-token; foo=bar');
  assert.equal(fullHeader.type, 'success');
  assert.equal(fullHeader.access, 'sk-cookie-key');
  assert.equal(fullHeader.cookies.Token, 'browser-token');
  assert.equal(fullHeader.cookies.jsessionid, 'sid-1');
  assert.equal(fullHeader.accountId, '139****5678');
  const rawToken = await session.callback('browser-token');
  assert.equal(rawToken.type, 'success');
  assert.equal(rawToken.cookies.Token, 'browser-token');
  const empty = await session.callback('   ');
  assert.equal(empty.type, 'failed');
  valid = false;
  const expired = await session.callback('Token=expired-token');
  assert.equal(expired.type, 'failed');
});

test('usage reads the paginated statistics payload (records) without rejecting it', async (t) => {
  stubFetch(t, (url) => {
    switch (url.pathname) {
      case '/acx/user/customer/group/curuser-group-list': return json([{ accountId: 'account' }]);
      case '/acx/charge/account/llmapi/resource/list/statistics': return json({
        total: 2,
        pages: 1,
        totalBalance: '558855',
        totalPurchaseCount: '340000000',
        totalUsed: '338306285',
        records: [
          { status: 'enable', resourceId: 'GLM-5.3-Flash', balance: '558855', purchaseCount: '100000000', expireTime: '2027-01-10 23:59:59' },
          { status: 'disable', resourceId: DEFAULT_MODEL_ID, balance: '0', purchaseCount: '30000000', expireTime: '2026-12-31 23:59:59' },
        ],
      });
      default: assert.fail(`Unexpected request ${url.pathname}`);
    }
  });
  const { auth } = await plugin.server();
  const usage = await auth.usage(async () => ACCOUNT);
  assert.equal(usage.error, undefined);
  const glm = usage.windows.find((w) => w.models.includes('GLM-5.3-Flash'));
  assert.ok(glm, 'GLM-5.3-Flash window present');
  assert.equal(glm.amount, 100000000 - 558855);
  assert.equal(glm.limit, 100000000);
});
