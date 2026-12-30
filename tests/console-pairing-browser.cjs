const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require('playwright');

const main = process.env.MAIN_ORIGIN, second = process.env.CONSOLE_ORIGIN;
const shots = process.env.HEADSCALE_QA_DIR;

const steps = {
  async pair(page, shot) {
    await page.goto(second + '/web/settings.html');
    await page.getByRole('link', {name: 'Manage the separate console'}).click();
    await page.getByLabel('Address of your main Headscale').fill(second);
    await page.getByRole('button', {name: 'Use this app as its console'}).click();
    await page.getByText('not this one').waitFor();
    await shot('single');
    await page.getByLabel('Address of your main Headscale').fill(main + '/web/');
    await page.getByRole('button', {name: 'Use this app as its console'}).click();

    await page.waitForURL(main + '/**');
    await page.getByRole('heading', {name: 'Allow this app to manage Headscale?'}).waitFor();
    assert.equal(await page.locator('#approve-origin').textContent(), second);
    await shot('approve');
    await page.getByRole('button', {name: 'Allow', exact: true}).click();

    await page.waitForURL(second + '/**');
    await page.getByRole('heading', {name: 'The new console works'}).waitFor({timeout: 60000});
    assert.equal(new URL(page.url()).search, '', 'The one-time code stayed in the address');
    await shot('confirm');
    const old = await page.context().newPage();
    await old.goto(main + '/web/console.html');
    await old.getByRole('heading', {name: 'Finish in the new console'}).waitFor();
    assert.equal(await old.locator('#waiting-link').getAttribute('href'), second + '/web/console.html');
    await old.close();
    await page.getByRole('button', {name: 'Finish'}).click();
    await page.getByRole('heading', {name: 'This app is the only console'}).waitFor();
    await shot('separated');
    await page.goto(second + '/');
    await page.waitForURL(second + '/web/');
    await page.goto(second + '/web/settings.html');
    await page.waitForFunction(expected => document.querySelector('#login-server').value === expected, main);
    // Ports, files and restarts belong to the main app, not to this one.
    await page.locator('#main-app-note', {hasText: new URL(main).host}).waitFor();
    await shot('settings');
  },
  async undo(page) {
    await page.goto(second + '/web/console.html');
    await page.getByRole('button', {name: 'Return to one app'}).click();
    await page.getByRole('dialog').getByRole('button', {name: 'Return to one app'}).click();
    await page.waitForURL(main + '/web/console.html');
    await page.getByRole('heading', {name: 'Use a second Headscale app as the console'}).waitFor();
    await steps.leave(page);
  },
  async offline(page, shot) {
    await page.goto(second + '/web/');
    await page.getByRole('heading', {name: 'The main Headscale is not answering'}).waitFor();
    await shot('offline');
  },
  async leave(page) {
    await page.goto(second + '/web/');
    await page.getByRole('heading', {name: 'The main Headscale is not answering'}).waitFor();
    await steps.disconnectForm(page);
  },
  async disconnect(page) {
    await page.goto(second + '/web/console-connection');
    await steps.disconnectForm(page);
    await page.getByText('available again on your main Headscale').waitFor();
  },
  async disconnectForm(page) {
    await page.getByRole('button', {name: 'Disconnect'}).click();
    await page.getByRole('heading', {name: 'Console disconnected'}).waitFor();
  }
};

(async () => {
  const browser = await chromium.launch({headless: true, args: ['--disable-background-networking']});
  const page = await (await browser.newContext()).newPage();
  const shot = async name => { if (shots) await page.screenshot({path: path.join(shots, 'console-' + name + '.png'), fullPage: true}); };
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await steps[process.env.STEP](page, shot);
    assert.deepEqual(errors, []);
  } catch (error) {
    console.error(page.url(), (await page.locator('body').innerText().catch(() => '')).slice(0, 1500));
    throw error;
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
