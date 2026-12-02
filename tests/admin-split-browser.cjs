const assert = require('node:assert/strict');
const { chromium } = require('playwright');

(async () => {
  const admin = process.env.ADMIN_ORIGIN;
  const coordination = process.env.COORD_ORIGIN;
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args: ['--disable-background-networking']
  });
  const context = await browser.newContext({extraHTTPHeaders: {
    'X-App-ID': process.env.ADMIN_ID, 'X-Remote-User': 'synthetic-admin'
  }});
  const page = await context.newPage();
  try {
    await page.goto(admin + '/web/keys.html');
    const user = await page.evaluate(async () => {
      const response = await fetch('/web/api/v1/user', {method: 'POST', headers: {
        'Content-Type': 'application/json', 'X-Headscale-UI': '1'
      }, body: JSON.stringify({name: 'synthetic-user'})});
      return {status: response.status, body: await response.json()};
    });
    assert.equal(user.status, 200, JSON.stringify(user.body));
    await page.selectOption('#connect-platform', 'linux');
    await page.waitForFunction(expected => document.querySelector('#connect-address').textContent === expected, coordination);
    assert.equal(await page.locator('#connect-command').textContent(), 'sudo tailscale login --login-server=' + coordination);
    assert.equal(await page.evaluate(() => localStorage.getItem('headscaleURL')), admin + '/web');
    await page.locator('#key-options > summary').click();
    await page.waitForFunction(() => !document.querySelector('#create-key').disabled);
    await page.locator('#create-key').click();
    await page.locator('#pkg-created-key').waitFor({state: 'visible'});
    await page.waitForFunction(() => !document.querySelector('#pkg-created-key button:nth-of-type(3)')?.disabled, null, {timeout: 2000}).catch(() => {});
    const command = page.locator('#pkg-created-key .pkg-command');
    await command.waitFor();
    await page.waitForFunction(expected => document.querySelector('#pkg-created-key .pkg-command').textContent.includes(expected), coordination);
    assert(!(await command.textContent()).includes(admin));
    await page.goto(admin + '/web/settings.html');
    await page.waitForFunction(expected => document.querySelector('#login-server').value === expected, coordination);

    await page.route('**/web/api/v1/package/info', route => route.fulfill({status: 503, contentType: 'application/json', body: '{"message":"synthetic failure"}'}));
    await page.goto(admin + '/web/keys.html');
    await page.selectOption('#connect-platform', 'linux');
    await page.waitForFunction(() => document.querySelector('#connect-address').textContent === 'Server address unavailable');
    assert.equal(await page.locator('#copy-connect-address').isDisabled(), true);
    assert.equal(await page.locator('#copy-connect-command').isDisabled(), true);
    assert(!(await page.locator('#connect-command').textContent()).includes(admin));
    await page.locator('#key-options > summary').click();
    await page.waitForFunction(() => !document.querySelector('#create-key').disabled);
    await page.locator('#create-key').click();
    await page.locator('#pkg-created-key').waitFor({state: 'visible'});
    await page.waitForFunction(() => document.querySelector('#pkg-created-key .pkg-command').textContent.includes('unavailable'));
    assert.equal(await page.getByRole('button', {name: 'Copy connection command (includes key)'}).isDisabled(), true);
    assert(!(await page.locator('#pkg-created-key .pkg-command').textContent()).includes(admin));
    await page.goto(admin + '/web/settings.html');
    await page.waitForFunction(() => document.querySelector('#login-server').placeholder === 'Server address unavailable');
    assert.equal(await page.locator('#login-server').inputValue(), '');
    await page.unroute('**/web/api/v1/package/info');
    await page.route('**/web/api/v1/package/info', route => route.fulfill({status: 200, contentType: 'application/json',
      body: JSON.stringify({coordinationOrigin: admin, consoleSeparated: true})}));
    await page.goto(admin + '/web/keys.html');
    await page.waitForFunction(() => document.querySelector('#connect-address').textContent === 'Server address unavailable');
    assert.equal(await page.locator('#copy-connect-address').isDisabled(), true);
    console.log('Browser: enrollment and key dialog use coordination origin; metadata failures disable copies');
  } finally {
    await context.close();
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
