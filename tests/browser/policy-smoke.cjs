// Policy forms and persistence against an isolated copy of the packaged app.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { chromium } = require('playwright');

const target = process.argv[2];
assert(target && !target.includes('://'), 'Pass the Docker image to test');
const container = 'headscale-policy-browser-' + process.pid;
const policyFile = '/app/data/acl.hujson';
const original = '{\n  // Preserve this file exactly when restoring.\n  "tagOwners": {"tag:policy-qa": []},\n  "hosts": {"demo-ha": "192.0.2.10"},\n}\n';
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const readPolicy = () => execFileSync('docker', ['exec', container, 'cat', policyFile], { encoding: 'utf8' });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const port = await new Promise(resolve => {
    const socket = net.createServer();
    socket.listen(0, '127.0.0.1', () => {
      const {port} = socket.address();
      socket.close(() => resolve(port));
    });
  });
  const base = `http://127.0.0.1:${port}`;
  let browser;
  try {
    // Keep files inside the disposable container and seed only on first start.
    docker('run', '-d', '--name', container, '-p', `127.0.0.1:${port}:8080`,
      '-e', `CLOUDRON_APP_ORIGIN=${base}`, target, 'sh', '-ec',
      'mkdir -p /app/data; [ -e "$2" ] || printf "%s" "$1" > "$2"; exec /app/code/start.sh', 'seed-policy', original, policyFile);
    browser = await chromium.launch({headless: true});
    const context = await browser.newContext({viewport: {width: 1280, height: 900}});
    const api = `${base}/web/api/v1`;
    const request = context.request;
    const write = {headers: {'X-Headscale-UI': '1'}};
    const expires = Date.now() + 60000;
    while (true) {
      try { if ((await request.get(api + '/package/policy', {timeout: 1000})).ok()) break; } catch (_) {}
      assert(Date.now() < expires, 'Policy API did not become ready');
      await delay(250);
    }
    const username = 'policy-browser-user';
    const created = await request.post(api + '/user', {...write, data: {name: username}});
    assert(created.ok(), await created.text());

    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base + '/web/');
    await page.getByRole('link', {name: 'Access policy', exact: true}).click();
    await page.getByRole('heading', {name: 'Access policy', exact: true}).waitFor();
    await page.locator('#allow-all-warning').waitFor({state: 'visible'});
    const info = await (await request.get(api + '/package/info')).json();
    const footer = page.locator('footer[aria-label="Versions"]');
    for (const [label, value] of [['Package', info.version], ['Headscale', info.headscaleVersion], ['Upstream UI', info.upstreamUiVersion]]) {
      await footer.getByText(`${label} ${value}`, {exact: true}).waitFor();
    }
    const footerText = await footer.innerText();
    assert.equal(await page.locator('link[rel="icon"]').getAttribute('href'), '/web/headscale-mark.svg');
    const favicon = await request.get(base + '/web/headscale-mark.svg');
    assert(favicon.ok());
    assert.match(favicon.headers()['content-type'], /image\/svg\+xml/);

    await page.getByRole('button', {name: 'Add group', exact: true}).click();
    let dialog = page.getByRole('dialog');
    await dialog.getByLabel('Group name', {exact: true}).fill('group:family');
    await dialog.getByLabel('Group members', {exact: true}).selectOption(username + '@');
    await dialog.getByRole('button', {name: 'Save to draft'}).click();
    await page.getByRole('button', {name: 'Allow access', exact: true}).click();
    dialog = page.getByRole('dialog');
    await dialog.getByLabel('Who can connect?', {exact: true}).selectOption('group:family');
    await dialog.getByLabel('Which devices can they reach?', {exact: true}).selectOption('demo-ha');
    await dialog.getByLabel('Which service or port?', {exact: true}).selectOption('tcp:8123');
    await dialog.getByRole('button', {name: 'Save to draft'}).click();

    await page.getByRole('button', {name: 'Allow SSH access', exact: true}).click();
    dialog = page.getByRole('dialog');
    assert.equal(await dialog.locator('.pkg-policy-advanced').getAttribute('open'), null);
    assert.equal(await dialog.getByRole('textbox').count(), 0);
    await dialog.getByRole('button', {name: 'Save to draft'}).click();
    await dialog.getByText('Choose who can connect.', {exact: true}).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'policy-field-pick-src');
    await dialog.getByLabel('Who can connect?', {exact: true}).selectOption('group:family');
    await dialog.getByRole('button', {name: 'Save to draft'}).click();
    await dialog.getByText('Choose which devices they can reach.', {exact: true}).waitFor();
    await dialog.getByLabel('Which devices can they reach?', {exact: true}).selectOption('autogroup:self');
    await dialog.getByLabel('Which system accounts?', {exact: true}).selectOption('autogroup:nonroot');
    await dialog.getByRole('button', {name: 'Remove Group: family', exact: true}).waitFor();
    if (process.env.HEADSCALE_QA_DIR) {
      fs.mkdirSync(process.env.HEADSCALE_QA_DIR, {recursive:true});
      await page.setViewportSize({width:1101,height:906});
      await page.screenshot({path:path.join(process.env.HEADSCALE_QA_DIR, 'headscale-ssh-guided.png')});
      await page.setViewportSize({width:1280,height:900});
    }
    await dialog.getByRole('button', {name: 'Save to draft'}).click();

    const leavePrompt = page.waitForEvent('dialog');
    const leaveClick = page.getByRole('navigation', {name: 'Main navigation'}).getByRole('link', {name: 'Users', exact: true}).click();
    const confirmation = await leavePrompt;
    assert.match(confirmation.message(), /discard its policy draft/i);
    await confirmation.dismiss();
    await leaveClick;
    assert.match(page.url(), /\/policy\.html$/);

    await page.getByRole('button', {name: 'Preview changes', exact: true}).click();
    await page.getByRole('heading', {name: 'Review policy changes', exact: true}).waitFor();
    assert.match(await page.locator('#preview-warning').innerText(), /implicit allow-all policy will end/i);
    assert.equal(readPolicy(), original, 'Preview modified active policy');
    await page.getByRole('button', {name: 'Confirm and apply', exact: true}).click();
    const [applied] = await Promise.all([
      page.waitForResponse(response => response.url() === api + '/package/policy' && response.request().method() === 'PUT'),
      page.getByRole('dialog').getByRole('button', {name: 'Apply policy', exact: true}).click()
    ]);
    assert(applied.ok(), await applied.text());
    await page.getByRole('dialog').waitFor({state: 'hidden'});
    const current = await (await request.get(api + '/package/policy')).json();
    assert.equal(current.implicitAllowAll, false);
    assert.deepEqual(current.document.groups['group:family'], [username + '@']);
    assert.deepEqual(current.document.grants, [{src: ['group:family'], dst: ['demo-ha'], ip: ['tcp:8123']}]);
    assert.deepEqual(current.document.ssh, [{action:'accept', src:['group:family'], dst:['autogroup:self'], users:['autogroup:nonroot']}]);
    assert.deepEqual(current.document.tagOwners, {'tag:policy-qa': []});
    assert.equal(current.rollbackAvailable, true);

    const evidence = process.env.HEADSCALE_QA_DIR;
    if (evidence) {
      fs.mkdirSync(evidence, {recursive: true});
      await page.mouse.move(1269, 889);
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.getByRole('radio', {name: 'Dark', exact: true}).check();
      await page.screenshot({path: path.join(evidence, 'headscale-carbone-droits.png')});
      await page.getByRole('radio', {name: 'Light', exact: true}).check();
      await page.setViewportSize({width: 390, height: 844});
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({path: path.join(evidence, 'headscale-carbone-mobile.png')});
      await page.setViewportSize({width: 1280, height: 900});
    }

    await page.getByRole('button', {name: 'Restore previous version', exact: true}).click();
    const [restored] = await Promise.all([
      page.waitForResponse(response => response.url() === api + '/package/policy/restore' && response.request().method() === 'POST'),
      page.getByRole('dialog').getByRole('button', {name: 'Restore previous version', exact: true}).click()
    ]);
    assert(restored.ok(), await restored.text());
    await page.getByRole('dialog').waitFor({state: 'hidden'});
    assert.equal(readPolicy(), original);

    // Keep the current view visible while the destination is still loading.
    let resumeNodes;
    const nodesCanLoad = new Promise(resolve => { resumeNodes = resolve; });
    await page.route('**/web/api/v1/node', async route => {
      await nodesCanLoad;
      await route.continue();
    });
    const nodeStarted = page.waitForRequest('**/web/api/v1/node');
    try {
      await page.getByRole('link', {name: 'Devices', exact: true}).click();
      await nodeStarted;
      assert.match(page.url(), /\/policy\.html$/);
      assert.equal(await page.getByRole('heading', {name: 'Access policy', exact: true}).count(), 1);
      assert.equal(await footer.innerText(), footerText);
    } finally {
      resumeNodes();
    }
    await page.getByRole('heading', {name: 'Devices', exact: true}).waitFor();
    assert.equal(await page.getByText('Loading machines…', {exact: true}).count(), 0);
    assert.equal(await footer.innerText(), footerText);
    await page.unroute('**/web/api/v1/node');
    await page.getByRole('link', {name: 'Access policy', exact: true}).click();
    await page.getByRole('heading', {name: 'Access policy', exact: true}).waitFor();

    // Headscale accepts case variants. A broad legacy rule must not disappear
    // from the editor or be mistaken for the implicit default.
    execFileSync('docker', ['exec', '-i', container, 'sh', '-c', 'cat > "$1"', 'write-policy', policyFile], {
      input: '{"ACLs":[{"Action":"accept","Src":["*"],"Dst":["*:*"]}]}\n'
    });
    docker('restart', container);
    const restartedBy = Date.now() + 60000;
    let legacy;
    while (!legacy) {
      try {
        const response = await request.get(api + '/package/policy', {timeout: 1000});
        if (response.ok()) legacy = await response.json();
      } catch (_) {}
      assert(Date.now() < restartedBy, 'Policy API did not recover after restart');
      if (!legacy) await delay(250);
    }
    assert.equal(legacy.implicitAllowAll, false);
    assert.deepEqual(legacy.document.acls, [{action: 'accept', src: ['*'], dst: ['*:*']}]);
    await page.reload();
    await page.locator('#access-rules').getByText('*:*', {exact: false}).first().waitFor();
    await page.getByRole('button', {name: 'Allow access', exact: true}).click();
    dialog = page.getByRole('dialog');
    await dialog.getByLabel('Who can connect?', {exact: true}).selectOption(username + '@');
    await dialog.getByLabel('Which devices can they reach?', {exact: true}).selectOption('autogroup:self');
    await dialog.getByLabel('Which service or port?', {exact: true}).selectOption('tcp:8123');
    await dialog.getByRole('button', {name: 'Save to draft'}).click();
    await page.getByRole('button', {name: 'Preview changes', exact: true}).click();
    await page.getByRole('heading', {name: 'Review policy changes', exact: true}).waitFor();
    await page.locator('#wide-rule-warning').waitFor({state: 'visible'});
    assert.match(await page.locator('#wide-rule-warning').innerText(), /broad explicit rule remains/i);

    await page.setViewportSize({width: 390, height: 844});
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    assert.deepEqual(errors, []);
    console.log('Policy browser smoke passed: navigation, group and grant, review, apply, restore, retained broad ACL and mobile overflow.');
  } finally {
    if (browser) await browser.close();
    try { docker('rm', '-f', '-v', container); } catch (_) {}
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
