// IPv6 for the whole network, against an isolated copy of the packaged app.
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const {chromium} = require('playwright');

const target = process.argv[2];
assert(target && !target.includes('://'), 'Pass the Docker image to test');
const container = 'headscale-ipv-browser-' + process.pid;
const docker = (...args) => execFileSync('docker', args, {encoding: 'utf8'}).trim();
const evidence = process.env.HEADSCALE_QA_DIR;
const failures = [];

(async () => {
  const port = await new Promise(resolve => { const s = net.createServer();s.listen(0, '127.0.0.1', () => { const {port} = s.address();s.close(() => resolve(port)); }); });
  const base = 'http://127.0.0.1:' + port;
  let browser;
  try {
    if (evidence) fs.mkdirSync(evidence, {recursive: true});
    const args = ['run', '-d', '--name', container, '-p', `127.0.0.1:${port}:8080`, '-e', 'CLOUDRON_APP_ORIGIN=' + base, '-e', 'CLOUDRON=1',
      '-e', 'CLOUDRON_PROXY_IP=' + docker('network', 'inspect', 'bridge', '--format', '{{(index .IPAM.Config 0).Gateway}}')];
    if (process.env.CODEX_PROXY_CERT) args.push('-v', process.env.CODEX_PROXY_CERT + ':/run/cloud-proxy-ca.pem:ro', '-e', 'SSL_CERT_FILE=/run/cloud-proxy-ca.pem');
    docker(...args, target);
    browser = await chromium.launch({headless: true});
    const context = await browser.newContext({viewport: {width: 1366, height: 900}, deviceScaleFactor: 2});
    const deadline = Date.now() + 60000;
    while (true) {
      try { if ((await context.request.get(base + '/web/api/v1/user', {timeout: 1000})).ok()) break; } catch (_) {}
      assert(Date.now() < deadline, 'Packaged UI did not become ready');
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    const file = name => docker('exec', container, 'cat', '/app/data/' + name);
    const policy = async document => {
      const url = base + '/web/api/v1/package/policy', {revision} = await (await context.request.get(url)).json();
      const saved = await context.request.put(url, {headers: {'X-Headscale-UI': '1'}, data: {revision, document}, timeout: 90000});
      assert(saved.ok(), await saved.text());
    };
    const page = await context.newPage();page.setDefaultTimeout(20000);
    page.on('pageerror', error => failures.push(error.message));
    const card = page.locator('.pkg-ipv-card'), capture = async name => { if (evidence) await page.screenshot({path: path.join(evidence, name + '.png'), fullPage: true}); };
    const badge = text => card.locator('#ipv-status .pkg-badge', {hasText: new RegExp('^' + text + '$')}).waitFor({timeout: 60000});
    const original = file('config.yaml');

    // A rule that only names an IPv6 address must be corrected first.
    await policy({grants: [{src: ['*'], dst: ['fd7a:115c:a1e0::9'], ip: ['22']}]});
    await page.goto(base + '/web/settings.html');await badge('IPv4 and IPv6');
    await card.getByText('Grant 1 covers fd7a:115c:a1e0::9 only by IPv6').waitFor();
    assert(await card.getByRole('button', {name: 'Use IPv4 only'}).isDisabled());
    await capture('ipv-blocked');
    await policy({grants: [{src: ['*'], dst: ['*'], ip: ['22']}]});

    // A page that is out of date changes nothing.
    await page.reload();await badge('IPv4 and IPv6');
    await policy({grants: [{src: ['*'], dst: ['*'], ip: ['80']}]});
    const change = async (button, title, confirm) => {
      await card.getByRole('button', {name: button}).click();
      const dialog = page.getByRole('dialog', {name: title});await dialog.waitFor();
      assert(await dialog.locator('li').count() >= 3, 'The effects are missing');
      await capture('ipv-confirm');
      await dialog.getByRole('button', {name: confirm, exact: true}).click();return dialog;
    };
    let dialog = await change('Use IPv4 only', 'Use IPv4 only?', 'Use IPv4 only');
    await dialog.waitFor({state: 'detached'});
    await page.locator('#ipv-result.pkg-error', {hasText: 'Nothing was saved: the configuration changed'}).waitFor();
    assert.equal(file('config.yaml'), original);

    dialog = await change('Use IPv4 only', 'Use IPv4 only?', 'Use IPv4 only');
    await dialog.waitFor({state: 'detached', timeout: 90000});await badge('IPv4 only');
    const result = card.locator('#ipv-result');
    await result.filter({hasText: 'IPv6 is off.'}).waitFor();
    assert(await result.evaluate(node => node === document.activeElement), 'The result is not announced');
    assert.match(file('config.yaml'), /^ {2}v6: ""$/m);
    await capture('ipv-off');
    await page.setViewportSize({width: 390, height: 844});await capture('ipv-off-mobile');
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Settings overflows on mobile');
    await page.setViewportSize({width: 1366, height: 900});

    // The access policy page cannot take the only address left.
    const access = await context.newPage();await access.goto(base + '/web/policy.html');
    await access.getByText('IPv6 is off for the whole network, so IPv4 cannot be turned off here.').waitFor();
    assert(await access.getByRole('button', {name: 'Turn off VPN IPv4', exact: true}).isDisabled());
    await access.close();

    // It survives an app restart, and the way back restores the same file.
    docker('restart', container);
    await assert.doesNotReject(async () => {
      for (const end = Date.now() + 60000; ;) {
        try { if ((await context.request.get(base + '/web/api/v1/user', {timeout: 1000})).ok()) return; } catch (_) {}
        assert(Date.now() < end, 'No restart');await new Promise(resolve => setTimeout(resolve, 250));
      }
    });
    await page.reload();await badge('IPv4 only');

    // Both cards write config.yaml: neither blocks the other, and typed values stay.
    const relayIpv4 = page.getByLabel('Public IPv4 (optional)');
    const saveRelay = async () => {
      await page.getByRole('button', {name: 'Save and restart Headscale'}).click();
      const confirm = page.getByRole('dialog', {name: 'Restart Headscale?'});
      await confirm.getByRole('button', {name: 'Save and restart', exact: true}).click();
      await confirm.waitFor({state: 'detached', timeout: 90000});
      await page.getByText('Relay settings saved. Headscale restarted.').waitFor();
    };
    await page.locator('#relay-more > summary').click();
    await page.getByLabel('Run a relay on this server').check();await saveRelay();
    await relayIpv4.fill('9.9.9.9');
    dialog = await change('Turn IPv6 back on', 'Turn IPv6 back on?', 'Turn IPv6 on');
    await dialog.waitFor({state: 'detached', timeout: 90000});await badge('IPv4 and IPv6');
    assert.match(file('config.yaml'), /^ {2}v6: "fd7a:115c:a1e0::\/48"$/m);
    assert.equal(await relayIpv4.inputValue(), '9.9.9.9');await saveRelay();
    assert.match(file('config.yaml'), /9\.9\.9\.9/);
    assert.deepEqual(failures, []);
    console.log('IP version browser smoke passed: blocked by a rule, stale page, off, restart, relay and IPv6 in turn, on, mobile layout.');
  } finally {
    if (browser) await browser.close();
    try { docker('rm', '-f', container); } catch (_) {}
  }
})().catch(error => { console.error(error);process.exitCode = 1; });
