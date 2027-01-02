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
    const args = ['run', '-d', '--name', container, '-p', `127.0.0.1:${port}:8080`, '-e', 'CLOUDRON_APP_ORIGIN=' + base, '-e', 'CLOUDRON=1', '-v', container + ':/app/data',
      // The console only answers Cloudron's proxy; from here, requests come from the bridge.
      '-e', 'CLOUDRON_PROXY_IP=' + docker('network', 'inspect', 'bridge', '--format', '{{(index .IPAM.Config 0).Gateway}}')];
    if (process.env.CODEX_PROXY_CERT) args.push('-v', process.env.CODEX_PROXY_CERT + ':/run/cloud-proxy-ca.pem:ro', '-e', 'SSL_CERT_FILE=/run/cloud-proxy-ca.pem');
    const start = derpPort => docker(...args, ...(derpPort ? ['-e', 'DERP_PORT=' + derpPort] : []), target);
    const advertised = () => docker('exec', container, 'cat', '/run/headscale/cloudron-derp.yaml');
    start('3479');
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
    const page = await context.newPage();page.setDefaultTimeout(20000);
    page.on('pageerror', error => failures.push(error.message));
    const capture = async name => { if (evidence) await page.screenshot({path: path.join(evidence, name + '.png'), fullPage: true}); };
    const enabled = page.getByLabel('Run a relay on this server');
    const save = async () => {
      await page.getByRole('button', {name: 'Save and restart Headscale'}).click();
      const dialog = page.getByRole('dialog', {name: 'Restart Headscale?'});
      await dialog.waitFor();await capture('derp-confirm');
      if (!await enabled.isChecked()) await dialog.getByText(/lose that path and switch to (Tailscale’s public relays|your other configured relays)\./).waitFor();
      await dialog.getByRole('button', {name: 'Save and restart', exact: true}).click();
      return dialog;
    };
    const badge = async text => {
      await page.locator('#relay-status .pkg-badge', {hasText: new RegExp('^' + text + '$')}).waitFor({timeout: 60000});
      await page.locator('#relay-more').evaluate(node => { node.open = true; });
    };
    await page.goto(base + '/web/settings.html');
    await badge('Off');
    assert.equal(await page.locator('#relay-options').isVisible(), false);
    assert(await page.locator('#relay-save').isDisabled(), 'Nothing to save yet');
    assert.equal(await probe(), 404);
    await capture('derp-off');

    // Addresses are checked before the restart is offered.
    const before = config(), ipv4 = page.getByLabel('Public IPv4 (optional)');
    const submit = page.getByRole('button', {name: 'Save and restart Headscale'});
    await enabled.check();
    await page.locator('#relay-port', {hasText: /^UDP 3479$/}).waitFor();
    await page.getByText('Also allow UDP 3479 in your hosting provider’s firewall').waitFor();
    assert.equal(await page.locator('#relay-check').isVisible(), false, 'A stopped relay cannot be tested');
    assert.equal(await page.locator('#relay-access').isVisible(), false);
    for (const [value, reason] of [['not-an-address', 'Enter a valid public IPv4 address'], ['192.168.1.10', 'devices outside its network cannot reach it']]) {
      await ipv4.fill(value);await submit.click();
      await page.locator('#relay-ipv4-error', {hasText: reason}).waitFor();
      assert.equal(await ipv4.getAttribute('aria-invalid'), 'true');
      assert(await ipv4.evaluate(node => node === document.activeElement), 'The wrong field is not focused');
      assert.equal(await page.getByRole('dialog').count(), 0);
    }
    await capture('derp-address');
    assert.equal(config(), before);

    await ipv4.fill('9.9.9.9');
    assert.equal(await ipv4.getAttribute('aria-invalid'), null);
    // Neither Escape nor a second one closes the dialog while the server works.
    await page.route('**/api/v1/package/relay', async route => {
      if (route.request().method() === 'PUT') await new Promise(resolve => setTimeout(resolve, 1500));
      await route.continue();
    });
    let dialog = await save();
    await dialog.getByRole('status').filter({hasText: 'Checking the settings, then restarting'}).waitFor();
    await page.keyboard.press('Escape');await page.keyboard.press('Escape');
    assert(await dialog.isVisible(), 'Escape hid a running request');
    await capture('derp-pending');
    await dialog.waitFor({state: 'detached', timeout: 60000});
    await badge('On');
    await page.getByText('Relay settings saved. Headscale restarted.').waitFor();
    await page.unroute('**/api/v1/package/relay');
    const result = page.locator('#relay-result');
    const announced = async () => assert(await result.evaluate(node => { const box = node.getBoundingClientRect();return node === document.activeElement && box.top >= 0 && box.bottom <= innerHeight; }), 'The result is out of view');
    await announced();
    assert.equal(await probe(), 200);
    assert.match(config(), /^# operator note$/m);
    const map = advertised();
    assert.match(map, /stunport: 3479/);assert.match(map, /ipv4: 9\.9\.9\.9/);
    await page.locator('#relay-port', {hasText: 'UDP 3479 · not tested'}).waitFor();
    await page.getByText('Test the relay and its port').click();
    assert.equal(await page.locator('#relay-command').textContent(), 'tailscale debug derp 999');
    await page.getByText('“did not return a IPv4 STUN response”').waitFor();
    await page.locator('.pkg-derp-advanced > summary', {hasText: 'Public relays'}).click();
    await capture('derp-on');
    await page.setViewportSize({width: 390, height: 844});await capture('derp-on-mobile');
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Settings overflows on mobile');
    await page.setViewportSize({width: 1366, height: 900});

    docker('restart', container);await ready();
    assert.equal(await probe(), 200, 'The relay did not survive an app restart');
    assert.equal((await relay()).ipv4, '9.9.9.9');

    // An open relay is shown, stays open when something else changes, and can be closed.
    const edit = expression => docker('exec', container, 'sed', '-i', expression, '/app/data/config.yaml');
    edit('s/verify_clients: true/verify_clients: false/');
    await page.reload();await badge('On');
    await page.getByText('any Tailscale client on the internet').waitFor();
    const verify = page.getByLabel('Only accept devices registered on this server');
    assert.equal(await verify.isChecked(), false);
    await capture('derp-open');
    await ipv4.fill('');
    dialog = await save();await dialog.waitFor({state: 'detached', timeout: 60000});
    assert.match(config(), /verify_clients: false/);
    await verify.check();
    dialog = await save();await dialog.waitFor({state: 'detached', timeout: 60000});
    await page.getByText('any Tailscale client on the internet').waitFor({state: 'hidden'});
    assert.match(config(), /verify_clients: true/);

    // Cloudron forwards to 3478 only: another listener gets nothing.
    edit('s/stun_listen_addr: .*/stun_listen_addr: "0.0.0.0:3479"/');
    await page.reload();await badge('On');
    await page.getByText('Headscale is set to listen on 0.0.0.0:3479').waitFor();
    await capture('derp-listener');
    edit('s/stun_listen_addr: .*/stun_listen_addr: "0.0.0.0:3478"/');
    await page.reload();await badge('On');
    assert.equal(await page.locator('#relay-port-problem').isVisible(), false);

    // Cloudron recreates the app when its port is changed or switched off.
    docker('rm', '-f', container);start('4500');await ready();
    await page.reload();await badge('On');
    await page.locator('#relay-port', {hasText: 'UDP 4500 · not tested'}).waitFor();
    assert.match(advertised(), /stunport: 4500/);
    docker('rm', '-f', container);start(null);await ready();
    await page.reload();await badge('On');
    await page.locator('#relay-port', {hasText: /^Off in Cloudron$/}).waitFor();
    await page.locator('#relay-status', {hasText: 'Its STUN port is off in Cloudron.'}).waitFor();
    await page.getByText('Test the relay and its port').click();
    assert.equal(await page.getByText('“returned IPv4 STUN response”').isVisible(), false);
    await capture('derp-port-off');
    assert.match(advertised(), /stunport: -1/);

    await enabled.uncheck();
    dialog = await save();
    await dialog.waitFor({state: 'detached', timeout: 60000});
    await badge('Off');await announced();assert.equal(await probe(), 404);

    // A config.yaml that is already broken must not take the running server down.
    const pid = () => docker('exec', container, 'pgrep', '-o', '-x', 'headscale');
    const running = pid();
    edit('s/allocation: sequential/allocation: bogus/');
    assert.match(config(), /allocation: bogus/);
    await page.reload();await badge('Off');await enabled.check();
    dialog = await save();
    await dialog.getByText('Nothing was changed: Headscale would not start again with the current config.yaml').waitFor();
    assert(await dialog.getByRole('button', {name: 'Save and restart', exact: true}).evaluate(node => node === document.activeElement), 'Focus is lost after an error');
    await capture('derp-broken-config');
    assert.equal(pid(), running);assert.equal(await probe(), 404);
    await page.keyboard.press('Escape');await dialog.waitFor({state: 'detached'});
    edit('s/allocation: bogus/allocation: sequential/');

    // The error follows the user to another page.
    await page.locator('.pkg-sidebar').getByRole('link', {name: 'Users'}).click();
    await page.getByRole('heading', {name: 'Users', exact: true}).waitFor();
    await page.locator('.pkg-sidebar').getByRole('link', {name: 'Settings'}).click();
    await badge('Off');await enabled.check();
    await page.route('**/api/v1/package/relay', async route => {
      if (route.request().method() !== 'PUT') return route.continue();
      await new Promise(resolve => setTimeout(resolve, 1500));
      await route.fulfill({status: 503, json: {message: 'Simulated failure'}});
    });
    await save();await page.goBack();
    await page.locator('#message', {hasText: '“Restart Headscale?” failed: Simulated failure'}).waitFor();
    await page.unroute('**/api/v1/package/relay');

    // A start that only fails once Headscale listens gets the previous file back.
    edit('s/stun_listen_addr: .*/stun_listen_addr: "203.0.113.1:3478"/');
    const broken = config();
    await page.goto(base + '/web/settings.html');await badge('Off');
    await enabled.check();
    dialog = await save();
    await dialog.getByText('The previous configuration is back and Headscale is running').waitFor({timeout: 75000});
    assert.equal(config(), broken);assert.equal(await probe(), 404);
    await capture('derp-rollback');
    assert.deepEqual(failures, []);
    console.log('Relay browser smoke passed: refused addresses, enable, blocked Escape, restart, open relay, disable, broken configuration, error after leaving, failed start with rollback, mobile layout.');
  } finally {
    if (browser) await browser.close();
    try { docker('rm', '-f', container); } catch (_) {}
    try { docker('volume', 'rm', container); } catch (_) {}
  }
})().catch(error => { console.error(error);process.exitCode = 1; });
