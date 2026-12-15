import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { startServer } from './server.mjs';

for (const failReports of [false, true]) {
  const scenario = failReports
    ? 'B 续期失败，A 仍可用且有效通知连接不重新鉴权'
    : '订单与通知合并刷新，报表独立续期并可取消';
  test(scenario, { timeout: 20000 }, async (t) => {
    const { server, url, sockets } = await startServer();
    t.after(() => {
      for (const socket of sockets.clients) socket.terminate();
      server.closeAllConnections();
      server.close();
    });
    const browser = await chromium.launch(
      process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }
    );
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const requests = [];
    let streamClosed;
    server.on('request', (req, res) => {
      if (req.url === '/reports' && res.statusCode === 200) streamClosed = once(res, 'close');
      requests.push([req.url, req.headers.authorization]);
    });
    const frames = [];
    let connections = 0;
    let socketClosed;
    sockets.on('connection', (socket) => {
      connections++;
      socketClosed = once(socket, 'close');
      socket.on('message', (frame) => frames.push(frame.toString()));
    });
    await page.goto(url);
    const click = (name) => page.getByRole('button', { name }).click();
    await click(failReports ? '模拟报表失效' : '并发刷新');
    const orderResult = page.getByText(/^(订单已恢复|操作失败)/);
    assert.equal(await orderResult.first().innerText(), '订单已恢复');
    await page.getByText('收到订阅通知', { exact: true }).waitFor();
    if (failReports) {
      await page.getByText('报表凭据已失效', { exact: true }).waitFor();
      assert.equal(await page.getByText(/凭据已失效/).count(), 1);
    } else {
      await page.getByText('收到报表数据', { exact: true }).waitFor();
      await click('取消报表订阅');
      assert.ok(streamClosed);
      await streamClosed;
    }
    assert.equal(sockets.clients.size, 1);
    await click('退出登录');
    await socketClosed;
    await page.getByText('已退出登录', { exact: true }).waitFor();
    for (const name of ['A', 'B']) {
      assert.equal(await page.getByText(`${name} 本地凭据已清除`).count(), 1);
    }
    assert.equal(connections, 1);
    assert.deepEqual(
      frames,
      failReports
        ? ['auth A0', 'subscribe', 'ping']
        : ['auth A0', 'subscribe', 'challenge', 'auth A1', 'ping']
    );
    const calls = (path) => requests.filter(([url]) => url === path).map(([, auth]) => auth);
    assert.deepEqual(calls('/orders'), ['Bearer A0', 'Bearer A1']);
    assert.deepEqual(calls('/reports'), failReports ? ['Bearer B0'] : ['Bearer B0', 'Bearer B1']);
    assert.equal(calls('/refresh/A').length, 1);
    assert.equal(calls('/refresh/B').length, 1);
    assert.deepEqual(errors, []);
  });
}

test('HttpOnly Cookie 续期后重放 GET，前端不读取凭据', { timeout: 20000 }, async (t) => {
  const { server, url } = await startServer();
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const browser = await chromium.launch(
    process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }
  );
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(url);
  const { outputFiles } = await build({
    stdin: {
      contents: `import { createCredential } from 'fzkit/session';
        import { createHttpClient } from 'fzkit/http-client';
        const credential = createCredential({ cookie: true, async refresh() {
          const res = await fetch('/renew-cookie', { method: 'POST' });
          if (!res.ok) throw new Error('cookie refresh failed');
        }});
        window.result = createHttpClient({credential}).get('/profile').then(r => r.data);`,
      resolveDir: import.meta.dirname,
    },
    bundle: true,
    write: false,
  });
  const calls = [];
  server.on('request', (req) => calls.push([req.url, req.headers.authorization]));
  await page.addScriptTag({ content: outputFiles[0].text });
  assert.equal(await page.evaluate(() => window.result), 'profile');
  assert.equal(await page.evaluate(() => document.cookie), '');
  assert.deepEqual(
    calls.filter(([path]) => path === '/profile' || path === '/renew-cookie'),
    [
      ['/profile', undefined],
      ['/renew-cookie', undefined],
      ['/profile', undefined],
    ]
  );
});
