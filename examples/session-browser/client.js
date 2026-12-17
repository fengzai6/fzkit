import { createCredential, createSession } from 'fzkit/session';
import { createHttpClient } from 'fzkit/http-client';

const run = document.querySelector('#run');
const fail = document.querySelector('#fail');
const cancel = document.querySelector('#cancel');
const logout = document.querySelector('#logout');
const restart = document.querySelector('a');
function log(text) {
  const item = document.createElement('li');
  item.textContent = text;
  document.querySelector('ol').append(item);
}

function start(failReports) {
  run.hidden = fail.hidden = true;
  logout.hidden = false;
  let active = true;
  let reports;
  const controller = new AbortController();
  function credential(name) {
    let stored = { accessToken: `${name}0`, service: name };
    let count = 0;
    return createCredential({
      store: {
        read: () => stored,
        write(value) {
          stored = value;
          if (stored === null) log(`${name} 本地凭据已清除`);
        },
      },
      resolve: (value) => ({ token: value.accessToken }),
      async refresh() {
        log(`${name} 第 ${++count} 次续期`);
        // 不通过绑定了本凭据的客户端刷新。
        const response = await fetch(`/refresh/${name}`, {
          method: 'POST',
          signal: controller.signal,
          headers: { 'X-Reject': name === 'B' && failReports ? 'yes' : 'no' },
        });
        if (response.status === 401) return null;
        if (!response.ok) throw new Error(`续期失败：HTTP ${response.status}`);
        return { accessToken: await response.text(), service: name };
      },
      onExpired: () => log(name === 'B' ? '报表凭据已失效' : '订单与通知凭据已失效'),
    });
  }
  const session = createSession({
    credentials: { orders: credential('A'), reports: credential('B') },
  });
  const shared = session.credentials.orders;
  const orders = createHttpClient({ credential: shared });
  const reporting = createHttpClient({ credential: session.credentials.reports });
  const socket = new WebSocket(`ws://${location.host}/notifications`);
  let bound;
  const renewed = Promise.withResolvers();
  function showError(error) {
    if (active) log(`操作失败：${error.message}。请退出后重新运行。`);
  }
  socket.onopen = async () => {
    try {
      bound = await shared.getCredential();
      if (!active) return;
      socket.send(`auth ${bound.token}`);
      socket.send('subscribe');
    } catch (error) {
      showError(error);
    }
  };
  socket.onmessage = async ({ data }) => {
    if (!active) return;
    try {
      if (data === 'subscribed') {
        log('通知已订阅');
        if (!failReports) socket.send('challenge');
        reports = reporting.sse('/reports', {
          onMessage() {
            if (!active) return;
            log('收到报表数据');
            cancel.hidden = false;
          },
          onClose(reason) {
            cancel.hidden = true;
            if (active) log(`报表订阅已关闭：${reason}`);
          },
        });
        const response = await orders.get('/orders', { signal: controller.signal });
        if (!active || response.data !== 'ok') return;
        log('订单已恢复');
        if (!failReports) await renewed.promise;
        if (active) socket.send('ping');
      } else if (data === 'reauth') {
        // 仅收到明确的重新鉴权信号时恢复，不因 HTTP 刷新而重连。
        bound = await shared.recover(bound);
        if (active) socket.send(`auth ${bound.token}`);
      } else if (data === 'renewed') {
        log('原通知连接已重新鉴权');
        renewed.resolve();
      } else if (data === 'notification') log('收到订阅通知');
    } catch (error) {
      showError(error);
    }
  };
  socket.onclose = () => {
    if (active) log('通知连接已断开，请退出后重新运行。');
  };
  cancel.onclick = () => reports.close();
  logout.onclick = async () => {
    active = false;
    cancel.hidden = logout.hidden = true;
    reports?.close();
    socket.close();
    controller.abort();
    renewed.resolve();
    await session.logout();
    log('已退出登录');
    restart.hidden = false;
  };
}

run.onclick = () => start(false);
fail.onclick = () => start(true);
