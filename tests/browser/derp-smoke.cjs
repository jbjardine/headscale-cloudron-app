// Relay settings against an isolated copy of the packaged app.
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const {chromium} = require('playwright');

const target = process.argv[2];
assert(target && !target.includes('://'), 'Pass the Docker image to test');
const container = 'headscale-derp-browser-' + process.pid;
const docker = (...args) => execFileSync('docker', args, {encoding: 'utf8'}).trim();
const config = () => docker('exec', container, 'cat', '/app/data/config.yaml');
const evidence = process.env.HEADSCALE_QA_DIR;
const failures = [];

(async () => {
  const port = await new Promise(resolve => { const s = net.createServer();s.listen(0, '127.0.0.1', () => { const {port} = s.address();s.close(() => resolve(port)); }); });
  const base = 'http://127.0.0.1:' + port;
  let browser;
  try {
    if (evidence) fs.mkdirSync(evidence, {recursive: true});
    const args = ['run', '-d', '--name', container, '-p', `127.0.0.1:${port}:8080`, '-e', 'CLOUDRON_APP_ORIGIN=' + base, '-e', 'CLOUDRON=1', '-e', 'DERP_PORT=3479'];
    if (process.env.CODEX_PROXY_CERT) args.push('-v', process.env.CODEX_PROXY_CERT + ':/run/cloud-proxy-ca.pem:ro', '-e', 'SSL_CERT_FILE=/run/cloud-proxy-ca.pem');
    docker(...args, target);
    browser = await chromium.launch({headless: true});
    const context = await browser.newContext({viewport: {width: 1366, height: 900}});
    const relay = async () => (await context.request.get(base + '/web/api/v1/package/relay', {timeout: 5000})).json();
    const ready = async () => {
      const deadline = Date.now() + 60000;
      while (true) {
        try { if ((await context.request.get(base + '/web/api/v1/user', {timeout: 1000})).ok()) return; } catch (_) {}
        assert(Date.now() < deadline, 'Packaged UI did not become ready');
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    };
    const probe = async () => (await context.request.get(base + '/derp/probe')).status();
    await ready();
    docker('exec', container, 'sed', '-i', '1i # operator note', '/app/data/config.yaml');
    const page = await context.newPage();
    page.on('pageerror', error => failures.push(error.message));
    const capture = async name => { if (evidence) await page.screenshot({path: path.join(evidence, name + '.png'), fullPage: true}); };
    const save = async () => {
      await page.getByRole('button', {name: 'Save and restart Headscale'}).click();
      const dialog = page.getByRole('dialog', {name: 'Restart Headscale?'});
      await dialog.waitFor();await capture('derp-confirm');
      await dialog.getByRole('button', {name: 'Save and restart', exact: true}).click();
      return dialog;
    };
    const badge = text => page.locator('#relay-status .pkg-badge', {hasText: new RegExp('^' + text + '$')}).waitFor({timeout: 60000});
    await page.goto(base + '/web/settings.html');
    await badge('Off');
    assert.equal(await page.locator('#relay-options').isVisible(), false);
    assert(await page.locator('#relay-save').isDisabled(), 'Nothing to save yet');
    assert.equal(await probe(), 404);
    await capture('derp-off');

    // Invalid input is refused inside the dialog and changes nothing.
    const before = config();
    await page.getByLabel('Run a relay on this server').check();
    await page.getByText('Open UDP port 3479').waitFor();
    await page.getByLabel('Public IPv4 (optional)').fill('not-an-address');
    let dialog = await save();
    await dialog.getByText('Enter a valid public IPv4 address').waitFor();
    await dialog.getByRole('button', {name: 'Cancel'}).click();
    assert.equal(config(), before);

    await page.getByLabel('Public IPv4 (optional)').fill('9.9.9.9');
    dialog = await save();
    await dialog.waitFor({state: 'detached', timeout: 60000});
    await badge('On');
    await page.getByText('Relay settings saved. Headscale restarted.').waitFor();
    assert.equal(await probe(), 200);
    assert.match(config(), /^# operator note$/m);
    const map = docker('exec', container, 'cat', '/run/headscale/cloudron-derp.yaml');
    assert.match(map, /stunport: 3479/);assert.match(map, /ipv4: 9\.9\.9\.9/);
    await page.locator('.pkg-derp-advanced > summary').click();
    await capture('derp-on');
    await page.setViewportSize({width: 390, height: 844});await capture('derp-on-mobile');
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Settings overflows on mobile');
    await page.setViewportSize({width: 1366, height: 900});

    docker('restart', container);await ready();
    assert.equal(await probe(), 200, 'The relay did not survive an app restart');
    assert.equal((await relay()).ipv4, '9.9.9.9');

    await page.reload();await badge('On');
    await page.getByLabel('Run a relay on this server').uncheck();
    dialog = await save();await dialog.waitFor({state: 'detached', timeout: 60000});
    await badge('Off');assert.equal(await probe(), 404);

    // A server that cannot start with the change gets its previous file back.
    docker('exec', container, 'sed', '-i', 's#private_key_path: /app/data/derp_server_private.key#private_key_path: /app/data#', '/app/data/config.yaml');
    const broken = config();
    await page.reload();await badge('Off');
    await page.getByLabel('Run a relay on this server').check();
    dialog = await save();
    await dialog.getByText('The previous configuration is back and Headscale is running').waitFor({timeout: 75000});
    assert.equal(config(), broken);assert.equal(await probe(), 404);
    await capture('derp-rollback');
    assert.deepEqual(failures, []);
    console.log('Relay browser smoke passed: refused address, enable, restart, disable, failed start with rollback, mobile layout.');
  } finally {
    if (browser) await browser.close();
    try { docker('rm', '-f', container); } catch (_) {}
  }
})().catch(error => { console.error(error);process.exitCode = 1; });
