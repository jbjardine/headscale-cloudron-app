// Moving a machine to another user, against a real local Headscale. Entries are
// disposable; only the shared machine key of a rejoined client is simulated.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const {execFileSync} = require('node:child_process');
const {chromium} = require('playwright');

(async () => {
  const image = process.argv[2];
  assert(image, 'Pass a local test image');
  const dockerArgs = process.env.HEADSCALE_TEST_DOCKER_HOST ? ['--host=' + process.env.HEADSCALE_TEST_DOCKER_HOST] : [];
  const docker = (...args) => execFileSync('docker', [...dockerArgs, ...args], {encoding: 'utf8'}).trim();
  const evidence = process.env.HEADSCALE_QA_DIR;
  if (evidence) fs.mkdirSync(evidence, {recursive: true});
  const container = 'headscale-transfer-' + process.pid;
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'headscale-transfer-'));
  let browser;
  try {
    const port = await new Promise(resolve => { const s = net.createServer();s.listen(0, '127.0.0.1', () => { const port = s.address().port;s.close(() => resolve(port)); }); });
    const base = 'http://127.0.0.1:' + port, data = path.join(temporary, 'data');fs.mkdirSync(data);
    fs.writeFileSync(path.join(data, 'acl.hujson'), JSON.stringify({tagOwners: {'tag:transfer-qa': []}, hosts: {nas: '100.64.0.1/32', other: '100.64.0.10/32'}, grants: [
      {src: ['*'], dst: ['*'], ip: ['*']}, {src: ['*'], dst: ['100.64.0.1'], ip: ['tcp:443']}, {src: ['*'], dst: ['100.64.0.10'], ip: ['tcp:443']},
      {src: ['100.64.0.0/29'], dst: ['100.64.0.10'], ip: ['tcp:80']}, {src: ['fd7a:115c:a1e0:0::1'], dst: ['other'], ip: ['tcp:81']}],
      acls: [{action: 'accept', src: ['*'], dst: ['[fd7a:115c:a1e0::1]:22']}, {action: 'accept', src: ['*'], dst: ['100.64.0.1/32:23', '[fd7a:115c:a1e0::1]/128:23']},
        {action: 'accept', src: ['*'], dst: ['nas:24']}, {action: 'accept', src: ['*'], dst: ['100.64.0.10:1']}]}));
    const args = ['run', '-d', '--name', container, '-p', '127.0.0.1:' + port + ':8080', '-e', 'CLOUDRON_APP_ORIGIN=' + base, '--mount', 'type=bind,src=' + data + ',dst=/app/data'];
    if (process.env.CODEX_PROXY_CERT) args.push('--mount', 'type=bind,src=' + process.env.CODEX_PROXY_CERT + ',dst=/run/cloud-proxy-ca.pem,readonly', '-e', 'SSL_CERT_FILE=/run/cloud-proxy-ca.pem');
    docker(...args, image);
    browser = await chromium.launch({headless: true, proxy: process.env.HTTPS_PROXY ? {server: process.env.HTTPS_PROXY, bypass: '127.0.0.1,localhost'} : undefined});
    const context = await browser.newContext({viewport: {width: 1366, height: 900}, permissions: ['clipboard-read', 'clipboard-write']}), request = context.request;
    for (const deadline = Date.now() + 90000; ;) {
      try { if ((await request.get(base + '/web/api/v1/user', {timeout: 1000})).ok()) break; } catch (_) {}
      assert(Date.now() < deadline, 'Packaged UI did not become ready');await new Promise(resolve => setTimeout(resolve, 250));
    }
    const post = async (url, body) => { const r = await request.post(base + '/web/api/v1/' + url, {headers: {'X-Headscale-UI': '1'}, data: body});assert(r.ok(), url + ': ' + await r.text());return r.json(); };
    const list = async () => (await (await request.get(base + '/web/api/v1/node')).json()).nodes;
    const keys = async () => (await (await request.get(base + '/web/api/v1/preauthkey')).json()).preAuthKeys;
    const join = async (user, name) => {
      const key = 'hskey-authreq-' + crypto.randomBytes(12).toString('hex');await post('debug/node', {user, name, key});
      return (await post('node/register?user=' + user + '&key=' + key)).node;
    };
    const alice = (await post('user', {name: 'alice'})).user;await post('user', {name: 'bob'});
    const old = await join('alice', 'nas');
    assert(old.ipAddresses.includes('100.64.0.1'), 'The fixture policy names the first address');
    await post('node/' + old.id + '/approve_routes', {routes: ['10.9.0.0/24', '10.8.0.0/24']});
    // The rejoined entry reports the old machine key and announces a route, as a real client does.
    const same = new Map();
    await context.route('**/web/api/v1/node', async route => {
      const response = await route.fetch(), body = await response.json();
      for (const node of body.nodes || []) if (same.has(String(node.id))) Object.assign(node, same.get(String(node.id)));
      await route.fulfill({response, json: body});
    });
    const machineKey = (await list()).find(n => n.id === old.id).machineKey;

    const page = await context.newPage(), failures = [];page.on('pageerror', error => failures.push(error.message));
    const capture = async name => { if (evidence) await page.screenshot({path: path.join(evidence, name + '.png')}); };
    page.setDefaultTimeout(8000);
    const card = id => page.locator('[data-node-id="' + id + '"]'), dialog = page.getByRole('dialog');
    const open = async (id, action) => { if (await card(id).getAttribute('open') === null) await card(id).locator('summary').click();await card(id).getByRole('button', {name: action, exact: true}).click();await dialog.waitFor(); };
    await page.goto(base + '/web/devices.html');await card(old.id).waitFor();
    await open(old.id, 'Change user');
    await dialog.getByText(/new entry with a new VPN address/).waitFor();
    await dialog.locator('.pkg-transfer-refs li').first().waitFor();
    const lists = dialog.locator('.pkg-transfer-refs ul');
    const exact = ['Host alias nas', 'Grant 2 (* → nas, tcp:443)', 'Grant 5 (nas → other, tcp:81)', 'ACL 1 (* → nas port 22)', 'ACL 2 (* → nas port 23)', 'ACL 3 (* → nas port 24)'].sort();
    assert.deepEqual((await lists.nth(0).locator('li').allTextContents()).sort(), exact, 'Every spelling of the address, and nothing else');
    assert.deepEqual(await lists.nth(1).locator('li').allTextContents(), ['Grant 4 (100.64.0.0/29 → 100.64.0.10, tcp:80)'], 'Wider ranges are listed apart');
    const focused = async text => assert.equal(await page.evaluate(() => document.activeElement.textContent), text, 'Each step starts at its title');
    await focused('Change user of nas');
    assert.deepEqual(await dialog.getByLabel('New user', {exact: true}).locator('option').allTextContents(), ['bob'], 'The current owner is not a target');
    await capture('transfer-1-choose');
    await dialog.getByLabel('Machine', {exact: true}).selectOption('phone');
    assert.equal(await dialog.getByLabel('How it joins', {exact: true}).isDisabled(), true);
    await dialog.getByLabel('Machine', {exact: true}).selectOption('linux');
    await dialog.getByLabel('How it joins', {exact: true}).selectOption('key');
    await dialog.getByRole('button', {name: 'Continue', exact: true}).click();
    await dialog.getByText(/^Waiting for nas/).waitFor();await focused('Run this command on nas');
    assert.equal(await page.locator('#pkg-created-key').count(), 0, 'Only one window shows the key');
    assert(!(await dialog.textContent()).includes('hskey-auth-'), 'The key is hidden until asked for');
    await dialog.getByRole('button', {name: 'Copy command (includes key)', exact: true}).click();
    assert.match(await page.evaluate(() => navigator.clipboard.readText()), new RegExp('^sudo tailscale up --login-server=' + base + ' --auth-key=hskey-auth-\\S+ --force-reauth$'));
    await capture('transfer-2-command');
    assert.equal((await list()).length, 1, 'Nothing is deleted while waiting');
    // Cancelling before the machine joins must revoke the key.
    await dialog.getByRole('button', {name: 'Cancel', exact: true}).click();
    const active = async () => (await keys()).filter(k => !k.used && Date.parse(k.expiration) > Date.now());
    const revoked = async why => { for (let i = 0; (await active()).length; i++) { assert(i < 40, why);await new Promise(resolve => setTimeout(resolve, 100)); } };
    await revoked('The unused key stayed valid');
    await page.getByText('User change cancelled. The key no longer works. nas has not changed.', {exact: true}).waitFor();

    // Another machine using the key changes nothing for this one.
    const start = async () => {
      await open(old.id, 'Change user');const created = page.waitForResponse(r => r.url().endsWith('/api/v1/preauthkey') && r.request().method() === 'POST');
      await dialog.getByRole('button', {name: 'Continue', exact: true}).click();return (await (await created).json()).preAuthKey;
    };
    // Leaving the page by a reload revokes it too.
    await start();await dialog.getByText(/^Waiting for nas/).waitFor();assert.equal((await active()).length, 1);
    await page.reload();await card(old.id).waitFor();await revoked('A reload left the key valid');
    // Cancelling while the key is being created: no second window, no live key.
    let release;const held = new Promise(resolve => { release = resolve; });
    await page.route('**/web/api/v1/preauthkey', async route => { if (route.request().method() === 'POST') await held;await route.continue(); });
    await open(old.id, 'Change user');const asked = page.waitForRequest(r => r.url().endsWith('/api/v1/preauthkey') && r.method() === 'POST');
    await dialog.getByRole('button', {name: 'Continue', exact: true}).click();await asked;
    await dialog.getByRole('button', {name: 'Cancel', exact: true}).click();release();
    await page.getByText(/^User change cancelled\. The key no longer works/).waitFor();await revoked('Cancelling during creation left the key valid');
    await page.waitForTimeout(300);assert.equal(await page.getByRole('dialog').count(), 0, 'No other window shows the key');await page.unroute('**/web/api/v1/preauthkey');
    // A failed revocation is reported.
    await page.route('**/web/api/v1/preauthkey/expire', route => route.fulfill({status: 502, json: {message: 'unavailable'}}));
    await start();await dialog.getByText(/^Waiting for nas/).waitFor();await dialog.getByRole('button', {name: 'Cancel', exact: true}).click();
    await page.getByText(/could not be revoked\. Expire key #\d+/).waitFor();await page.unroute('**/web/api/v1/preauthkey/expire');
    for (const k of await active()) await post('preauthkey/expire', {id: String(k.id)});

    const wrongKey = await start(), wrong = await join('bob', 'laptop');same.set(String(wrong.id), {preAuthKey: {id: wrongKey.id}});
    await dialog.getByText(/used on another machine, laptop/).waitFor();
    await dialog.getByRole('button', {name: 'Close', exact: true}).click();same.clear();

    // The new user signs in instead: the registration key is entered in the same window.
    await open(old.id, 'Change user');await dialog.getByLabel('How it joins', {exact: true}).selectOption('login');
    await dialog.getByRole('button', {name: 'Continue', exact: true}).click();
    const pending = 'hskey-authreq-' + crypto.randomBytes(12).toString('hex');await post('debug/node', {user: 'bob', name: 'nas', key: pending});
    await dialog.getByLabel('Registration key', {exact: true}).fill('headscale auth register --auth-id ' + pending + ' --user USERNAME');await capture('transfer-2-login');
    const registered = page.waitForResponse(r => r.url().includes('/api/v1/node/register'));
    await dialog.getByRole('button', {name: 'Register for bob', exact: true}).click();
    const joined = (await (await registered).json()).node, live = (oldOnline, newOnline) => { same.set(String(old.id), {online: oldOnline});same.set(String(joined.id), {machineKey, availableRoutes: ['10.9.0.0/24'], online: newOnline}); };
    live(true, true);
    await dialog.getByRole('heading', {name: 'nas joined as bob', exact: true}).waitFor();await focused('nas joined as bob');
    await dialog.getByText(/Both entries still show as connected/).waitFor();
    assert.notDeepEqual(joined.ipAddresses, old.ipAddresses);
    const remove = dialog.getByLabel(/^Delete the old entry/), rename = dialog.getByLabel(/^Name the new entry nas/), certain = dialog.getByLabel(/^I checked on the machine/);
    assert.equal(await remove.isDisabled(), true, 'An unclear state does not allow a deletion');
    // The administrator can decide knowingly, and a change of state withdraws that.
    await certain.check();assert.equal(await remove.isDisabled(), false);await remove.check();
    live(false, false);await dialog.getByText(/^Neither entry is connected/).waitFor();
    assert.equal(await certain.isChecked(), false);assert.equal(await remove.isChecked(), false);assert.equal(await remove.isDisabled(), true);await capture('transfer-3-unclear');
    // The machine went back to alice: the entry in use cannot be deleted here.
    live(true, false);await dialog.getByText(/is using its old entry again/).waitFor();
    assert.equal(await remove.isVisible(), false);assert.equal(await dialog.getByRole('button', {name: /^Apply/}).isVisible(), false);await capture('transfer-3-back');
    live(false, true);await dialog.getByText(/connected through its new entry/).waitFor();
    assert.equal(await remove.isChecked(), false, 'Deletion is never preselected');assert.equal(await rename.isDisabled(), true);
    await dialog.getByRole('button', {name: 'Finish later', exact: true}).click();
    assert.equal((await list()).length, 3, 'Finishing later keeps both entries');
    await card(old.id).getByText(/also joined as bob/).waitFor();
    await card(old.id).locator('summary').getByText('User change to finish', {exact: true}).waitFor();
    // Back with alice: the offer moves to the entry that is no longer used.
    const refresh = page.getByRole('button', {name: 'Refresh', exact: true});
    live(true, false);await refresh.click();await card(joined.id).locator('summary').getByText('User change to finish', {exact: true}).waitFor();
    assert.equal(await card(old.id).getByRole('button', {name: 'Finish user change', exact: true}).count(), 0, 'The entry in use was offered for deletion');
    await open(joined.id, 'Finish user change');await dialog.getByRole('heading', {name: 'nas is back with alice', exact: true}).waitFor();
    await dialog.getByText('The machine is connected through entry #' + old.id + '. Entry #' + joined.id + ' is no longer used.', {exact: true}).waitFor();
    await dialog.getByLabel(/^Delete the unused entry/).waitFor();assert.equal(await rename.count(), 0);await capture('transfer-3-returned');
    await dialog.getByRole('button', {name: 'Finish later', exact: true}).click();
    live(false, true);await refresh.click();await card(old.id).locator('summary').getByText('User change to finish', {exact: true}).waitFor();
    // It goes back between the last look and the click: the server is read again first.
    await open(old.id, 'Finish user change');await remove.check();live(true, false);
    await dialog.getByRole('button', {name: 'Apply and delete old entry', exact: true}).click();
    await dialog.getByText(/gone back to its old entry\. Nothing was changed\./).waitFor();
    assert((await list()).some(n => n.id === old.id), 'The entry in use was deleted');
    await dialog.getByRole('button', {name: 'Close', exact: true}).click();live(false, true);await refresh.click();
    await card(old.id).locator('summary').getByText('User change to finish', {exact: true}).waitFor();
    await open(old.id, 'Finish user change');
    // Without the deletion only the routes move.
    await dialog.getByText(/connected through its new entry/).waitFor();await dialog.getByRole('button', {name: 'Apply', exact: true}).click();
    await page.getByText(/nas now belongs to bob\. Routes approved: 10\.9\.0\.0\/24\. Not announced, so not approved: 10\.8\.0\.0\/24\./).waitFor();
    assert((await list()).some(n => n.id === old.id), 'The old entry was deleted without confirmation');
    await open(old.id, 'Finish user change');await remove.check();
    assert.equal(await rename.isChecked(), true);await capture('transfer-3-finish');
    await page.setViewportSize({width: 390, height: 844});await capture('transfer-3-finish-mobile');
    assert(await dialog.evaluate(d => d.scrollWidth <= d.clientWidth + 1), 'The dialog overflows on mobile');
    await page.setViewportSize({width: 1366, height: 900});
    await dialog.getByRole('button', {name: 'Apply and delete old entry', exact: true}).click();
    await page.getByText(/Old entry deleted\. Name kept\./).waitFor();
    assert.deepEqual((await page.locator('#message li').allTextContents()).sort(), exact, 'The result lists the rules to update');
    await page.locator('#message').getByRole('link', {name: 'Open Access policy', exact: true}).waitFor();await capture('transfer-4-done');
    const after = await list(), moved = after.find(n => n.id === joined.id);
    assert(!after.some(n => n.id === old.id));assert.equal(moved.givenName, 'nas');assert.equal(moved.user.name, 'bob');assert.deepEqual(moved.approvedRoutes, ['10.9.0.0/24']);

    // Deleting a machine also shows what its address still opens.
    const named = await join('alice', 'nas2');
    const target = (await list()).find(n => n.ipAddresses.includes('100.64.0.1')) || named;same.delete(String(target.id));
    same.set(String(target.id), {ipAddresses: ['100.64.0.1', 'fd7a:115c:a1e0::1'], online: false});
    await refresh.click();await card(target.id).waitFor();await open(target.id, 'Delete machine');
    await dialog.getByLabel('Also remove these access rules', {exact: true}).uncheck();
    await dialog.getByText(/another machine may inherit the access/).waitFor();assert(await dialog.locator('.pkg-transfer-refs li').count() >= 6);await capture('delete-machine-rules');
    await dialog.getByRole('button', {name: 'Cancel', exact: true}).click();

    // A tagged machine has no user, so its former owner is offered too.
    const tagged = await join('alice', 'printer');await post('node/' + tagged.id + '/tags', {tags: ['tag:transfer-qa']});
    await page.getByRole('button', {name: 'Refresh', exact: true}).click();await card(tagged.id).waitFor();
    await open(tagged.id, 'Change user');await dialog.getByText(/This machine is tagged/).waitFor();
    assert.deepEqual((await dialog.getByLabel('New user', {exact: true}).locator('option').allTextContents()).sort(), ['alice', 'bob']);
    await page.setViewportSize({width: 390, height: 844});await capture('transfer-1-tagged-mobile');
    assert(await dialog.evaluate(d => d.scrollWidth <= d.clientWidth + 1), 'The dialog overflows on mobile');
    await dialog.getByRole('button', {name: 'Cancel', exact: true}).click();
    assert.equal(alice.name, 'alice');assert.deepEqual(failures, []);
    console.log('Transfer browser smoke passed: references in every spelling, one-time key, revocation on every exit, sign-in, wrong machine, entry in use protected, routes, explicit deletion, name, tagged machine and mobile layout.');
  } finally {
    if (browser) await browser.close();
    try { docker('rm', '-f', container); } catch (_) {}
    try { fs.rmSync(temporary, {recursive: true, force: true}); } catch (_) { /* Files owned by the container user stay in the temporary directory. */ }
  }
})().catch(error => { console.error(error);process.exitCode = 1; });
