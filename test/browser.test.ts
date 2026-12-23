import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { createApp } from '../src/server.ts';

const workerUrl = process.env.TEST_WORKER_URL;

test('five browser sessions play, reconnect, vote and rematch', { timeout: workerUrl ? 250_000 : 60_000 }, async t => {
  let time = 1_000_000;
  let url = workerUrl;
  if (!url) {
    const server = createApp({ clock: () => time });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    url = 'http://127.0.0.1:' + address.port;
    t.after(() => { server.close(); server.closeAllConnections(); });
  }
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
  });
  t.after(() => browser.close());
  const names = ['アキ', 'ハル', 'ソラ', 'ヒナ', 'ユキ'];
  const contexts = await Promise.all(names.map((_, index) => browser.newContext({
    viewport: index === names.length - 1 ? { width: 390, height: 844 } : { width: 1440, height: 900 },
  })));
  const pages = await Promise.all(contexts.map(context => context.newPage()));
  const [host, guest] = pages;
  let webSockets = 0;
  host.on('websocket', () => { webSockets++; });
  const errors: Error[] = [];
  for (const page of pages) page.on('pageerror', error => errors.push(error));
  await host.goto(url);
  await host.getByRole('textbox', { name: 'ニックネーム' }).fill(names[0]);
  await host.getByRole('button', { name: 'ルームを作成' }).click();
  await host.getByRole('heading', { name: 'ロビー' }).waitFor();
  const room = new URL(host.url()).searchParams.get('play');
  assert.ok(room);
  const base = '/api/rooms/' + room;
  const qr = host.getByRole('img', { name: 'ルーム参加用QRコード' });
  assert.ok(await qr.evaluate(async image => {
    await (image as HTMLImageElement).decode();
    return (image as HTMLImageElement).naturalWidth > 0;
  }));
  const viewer = await browser.newPage();
  viewer.on('pageerror', error => errors.push(error));
  await viewer.goto(url);
  await viewer.getByRole('tab', { name: '観戦' }).click();
  await viewer.getByLabel('観戦するルームのコード').fill(room);
  await viewer.getByRole('button', { name: '観戦画面を開く' }).click();
  await viewer.getByRole('heading', { name: '招待を受け取って、通話に集合' }).waitFor();
  await viewer.getByText('1/8', { exact: true }).waitFor();
  assert.equal((await viewer.context().cookies()).length, 0);
  await viewer.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await viewer.getByRole('button', { name: '招待URLをコピー' }).click();
  await viewer.getByText('招待URLをコピーしました。').waitFor();
  assert.equal(await viewer.evaluate(() => navigator.clipboard.readText()), url + '/?room=' + room);
  const outsider = await fetch(url + base);
  assert.equal(outsider.status, 401);
  for (const [index, page] of pages.slice(1).entries()) {
    await page.goto(index === 0 ? url + '/?room=' + room : url);
    const joinTab = page.getByRole('tab', { name: 'ルーム参加' });
    if (index === 0) assert.equal(await joinTab.getAttribute('aria-selected'), 'true');
    else await joinTab.click();
    assert.equal(await page.getByLabel('参加コード').inputValue(), index === 0 ? room : '');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.getByRole('textbox', { name: 'ニックネーム' }).fill(names[index + 1]);
    if (index !== 0) await page.getByLabel('参加コード').fill(room);
    await page.getByRole('button', { name: 'ルームに参加' }).click();
    await page.getByRole('heading', { name: 'ロビー' }).waitFor();
  }
  await host.getByText('5/8', { exact: true }).waitFor();
  if (workerUrl) assert.ok(webSockets > 0);
  const denied = await guest.request.post(url + base + '/action', {
    data: { type: 'start', round: 0 },
  });
  assert.equal(denied.status(), 403);
  await host.getByLabel('自由会話（分）').selectOption('3');
  await host.getByRole('button', { name: '設定を保存' }).click();
  await host.getByText('ゲーム設定を保存しました。', { exact: true }).waitFor();
  await guest.getByText('自由会話 3分 ・ 任務 3件').waitFor();
  await host.getByRole('button', { name: 'ゲーム開始' }).click();
  await Promise.all(pages.map(page => page.getByRole('button', { name: '達成', exact: true }).first().waitFor()));
  const own = await host.locator('.mission h2').first().textContent();
  assert.ok(own);
  await viewer.getByRole('heading', { name: '通話の中で秘密の任務を遂行' }).waitFor();
  await viewer.getByRole('timer').waitFor();
  assert.equal(await viewer.getByRole('button', { name: '招待URLをコピー' }).isVisible(), true);
  assert.equal(await viewer.getByText(own, { exact: true }).count(), 0);
  const audience = await (await fetch(url + base + '/spectate')).json();
  assert.deepEqual(Object.keys(audience).sort(),
    ['code', 'count', 'deadline', 'minutes', 'now', 'phase', 'players', 'round', 'standings'].sort());
  assert.equal(audience.players.length, 5);
  for (const page of pages.slice(1)) assert.equal(await page.getByText(own, { exact: true }).count(), 0);
  await host.getByRole('button', { name: '達成', exact: true }).first().click();
  await host.getByRole('button', { name: '達成済み' }).waitFor();
  await host.reload();
  await host.getByRole('button', { name: '達成済み' }).waitFor();
  await contexts[1].setOffline(true);
  time += 180_000;
  await host.getByRole('heading', { name: 'ミッション推理' }).waitFor({ timeout: workerUrl ? 195_000 : 10_000 });
  await contexts[1].setOffline(false);
  await guest.getByRole('heading', { name: 'ミッション推理' }).waitFor();
  for (const page of pages) {
    const groups = page.locator('fieldset');
    await groups.first().waitFor();
    assert.equal(await groups.count(), 4);
    for (const group of await groups.all()) {
      assert.equal(await group.getByRole('radio').count(), 4);
      await group.getByRole('radio').first().check();
    }
    await page.getByRole('button', { name: '回答を送信' }).click();
  }
  await Promise.all(pages.map(page => page.getByRole('heading', { name: '答え合わせ' }).waitFor()));
  assert.equal(await host.getByRole('button', { name: '承認する', exact: true }).count(), 0);
  for (const page of pages.slice(1)) {
    await page.getByRole('button', { name: '承認する', exact: true }).click();
  }
  await Promise.all(pages.map(page => page.getByRole('heading', { name: '最終ランキング' }).waitFor()));
  await viewer.getByRole('heading', { name: 'ランキング' }).waitFor();
  assert.equal(await viewer.getByText(own, { exact: true }).count(), 0);
  const hostScore = host.locator('.score-row').filter({ hasText: names[0] });
  assert.match(await hostScore.textContent() ?? '', /達成 100/);
  assert.equal(await hostScore.getByText(own, { exact: true }).count(), 1);
  assert.equal(await pages[4].evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await host.getByRole('button', { name: '同じメンバーで再戦' }).click();
  await Promise.all(pages.map(page => page.getByRole('heading', { name: 'ロビー' }).waitFor()));
  await host.getByText('5/8', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
});
