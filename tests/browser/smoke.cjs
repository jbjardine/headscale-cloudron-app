// Real packaged pages, real local Headscale. Never uses production credentials.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const {execFileSync} = require('node:child_process');
const {chromium} = require('playwright');

(async () => {
  const target = process.argv[2];
  assert(target, 'Pass a local test image, or the URL of a disposable localhost fixture');
  const dockerArgs = process.env.HEADSCALE_TEST_DOCKER_HOST ? ['--host=' + process.env.HEADSCALE_TEST_DOCKER_HOST] : [];
  const docker = (...args) => execFileSync('docker', [...dockerArgs, ...args], {encoding: 'utf8'}).trim();
  let base, container, temporary, browser;
  const evidence = process.env.HEADSCALE_QA_DIR;
  if (evidence) fs.mkdirSync(evidence, {recursive: true});
  const failures = [];
  try {
    if (target.startsWith('http')) {
      base = new URL(target).origin;
      assert(['127.0.0.1', 'localhost'].includes(new URL(base).hostname), 'Browser fixtures must be local');
    } else {
      const port = await new Promise(resolve => { const s = net.createServer();s.listen(0, '127.0.0.1', () => { const port = s.address().port;s.close(() => resolve(port)); }); });
      base = 'http://127.0.0.1:' + port;
      temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'headscale-browser-'));
      container = 'headscale-browser-' + process.pid;
      const data = path.join(temporary, 'data');fs.mkdirSync(data);
      fs.writeFileSync(path.join(data, 'acl.hujson'), JSON.stringify({tagOwners: {'tag:browser-qa': []}}));
      const args = ['run', '-d', '--name', container, '-p', '127.0.0.1:' + port + ':8080', '-e', 'CLOUDRON_APP_ORIGIN=' + base, '--mount', 'type=bind,src=' + data + ',dst=/app/data'];
      if (process.env.CODEX_PROXY_CERT) args.push('--mount', 'type=bind,src=' + process.env.CODEX_PROXY_CERT + ',dst=/run/cloud-proxy-ca.pem,readonly', '-e', 'SSL_CERT_FILE=/run/cloud-proxy-ca.pem');
      docker(...args, target);
    }
    const proxy = process.env.HTTPS_PROXY ? {server: process.env.HTTPS_PROXY, bypass: '127.0.0.1,localhost'} : undefined;
    browser = await chromium.launch({headless: true, proxy});
    const context = await browser.newContext({viewport: {width: 1366, height: 900}, timezoneId: 'Europe/Paris', permissions: ['clipboard-read', 'clipboard-write']});
    const request = context.request;
    const deadline = Date.now() + 90000;
    while (true) {
      try { if ((await request.get(base + '/web/api/v1/user', {timeout: 1000})).ok()) break; } catch (_) {}
      assert(Date.now() < deadline, 'Packaged UI did not become ready');
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    const page = await context.newPage();
    page.on('pageerror', error => failures.push(error.message));
    const capture = async name => { if (evidence) await page.screenshot({path: path.join(evidence, name + '.png'), fullPage: true}); };
    const post = async (path, data) => {
      const response = await request.post(base + '/web/api/v1/' + path, {headers: {'X-Headscale-UI': '1'}, data});
      assert(response.ok(), path + ': ' + await response.text());return response.json();
    };
    const username = 'browser-' + Date.now();
    await page.goto(base + '/web/keys.html');
    await page.getByRole('heading', {name: 'Connect a device', exact: true}).waitFor();
    assert.equal(await page.locator('#key-options').getAttribute('open'), null);
    await page.getByLabel('Device', {exact: true}).selectOption('ios');
    assert.equal(await page.locator('#connect-address').textContent(), base);
    await capture('05-connect-device');
    // Without a sign-in page, Headscale shows a command: finish that registration inside the guide.
    const pendingUser = (await post('user', {name: 'browser-pending'})).user;
    const pendingCodes = [];
    for (const name of ['guide-command', 'guide-address', 'guide-code']) {
      // Real codes also contain - and _, including at the end.
      const code = 'hskey-authreq-' + crypto.randomBytes(16).toString('base64url') + '-_';
      await post('debug/node', {user: pendingUser.name, name, key: code});pendingCodes.push(code);
    }
    assert((await request.delete(base + '/web/api/v1/user/' + pendingUser.id, {headers: {'X-Headscale-UI': '1'}})).ok());
    const registrationPage = await context.newPage();
    await registrationPage.goto(base + '/register/' + pendingCodes[0]);
    const registrationCommand = (await registrationPage.locator('pre').textContent()).trim();await registrationPage.close();
    assert.equal(registrationCommand, 'headscale auth register --auth-id ' + pendingCodes[0] + ' --user USERNAME');
    const guideMessage = page.locator('#connect-register-message'), guideUser = page.getByLabel('Headscale user for this device', {exact: true});
    const guideCode = page.getByLabel('Command from the Headscale page', {exact: true}), guideAdd = page.getByRole('button', {name: 'Add this device', exact: true});
    await context.route('**/web/api/v1/user', route => route.fulfill({status: 503, json: {message: 'synthetic failure'}}));
    await page.getByText('Headscale shows a command instead of a sign-in page? Paste it here', {exact: true}).click();
    await page.getByRole('button', {name: 'Load users again', exact: true}).waitFor();
    assert.equal(await guideAdd.isEnabled(), false);
    assert.equal(await page.locator('#connect-address').textContent(), base, 'A failed user list broke the guide');
    await context.unroute('**/web/api/v1/user');
    const oidcGuideUser = async route => {
      const response = await route.fetch();const data = await response.json();
      data.users.push({id: '9100', name: 'managed@example.test', provider: 'oidc'});await route.fulfill({response, json: data});
    };
    await context.route('**/web/api/v1/user', oidcGuideUser);
    await page.getByRole('button', {name: 'Load users again', exact: true}).click();
    await page.waitForFunction(() => document.getElementById('connect-add')?.disabled === false);
    assert.equal(await guideUser.locator('option[value="9100"]').count(), 0, 'The guide offered an OIDC-only account');
    await context.unroute('**/web/api/v1/user', oidcGuideUser);
    await guideUser.selectOption('new');
    await guideCode.fill('headscale auth register --auth-id hskey-authreq-incomplete --user USERNAME');await guideAdd.click();
    await guideMessage.filter({hasText: 'No complete registration code found'}).waitFor();
    await page.getByLabel('New username', {exact: true}).fill('browser-guide');
    for (const [name, pasted] of [['guide-command', registrationCommand], ['guide-address', base + '/register/' + pendingCodes[1]], ['guide-code', pendingCodes[2]]]) {
      await guideCode.fill(pasted);await guideAdd.click();
      await guideMessage.filter({hasText: name + ' was added for browser-guide.'}).waitFor();
      assert.equal(await guideCode.inputValue(), '');
    }
    assert.equal(await guideMessage.getByRole('link', {name: 'View it in Devices', exact: true}).getAttribute('href'), '/web/devices.html');
    await capture('05-connect-device-added');
    await guideCode.fill(registrationCommand);await guideAdd.click();
    await guideMessage.filter({hasText: 'Headscale does not recognize this code.'}).waitFor();
    const guideNodes = (await (await request.get(base + '/web/api/v1/node')).json()).nodes.filter(node => node.user.name === 'browser-guide');
    assert.deepEqual(guideNodes.map(node => node.givenName).sort(), ['guide-address', 'guide-code', 'guide-command']);
    for (const node of guideNodes) assert((await request.delete(base + '/web/api/v1/node/' + node.id, {headers: {'X-Headscale-UI': '1'}})).ok());
    assert((await request.delete(base + '/web/api/v1/user/' + guideNodes[0].user.id, {headers: {'X-Headscale-UI': '1'}})).ok());
    await page.reload();
    await page.locator('#key-options > summary').click();
    await page.getByText('Create a user', {exact: true}).click();
    await page.getByLabel('Username', {exact: true}).fill(username);
    await page.getByRole('button', {name: 'Create user', exact: true}).click();
    await page.getByText('User created.', {exact: true}).waitFor();
    await page.waitForFunction(() => document.getElementById('create-key')?.disabled === false);
    await capture('02-keys-desktop');
    const creation = page.waitForResponse(r => r.url().endsWith('/api/v1/preauthkey') && r.request().method() === 'POST');
    const [creationResponse] = await Promise.all([creation, page.getByRole('button', {name: 'Create enrollment key', exact: true}).click()]);
    const created = (await creationResponse.json()).preAuthKey;
    assert(created.key, 'Headscale did not return the one-time enrollment secret');
    const dialog = page.getByRole('dialog');
    await dialog.waitFor();
    const secret = page.getByLabel('Your enrollment key');
    assert.equal(await secret.inputValue(), created.key);
    assert.equal(await secret.getAttribute('type'), 'password');
    await dialog.getByRole('button', {name: 'Copy key', exact: true}).click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), created.key);
    await dialog.getByRole('button', {name: 'Show key', exact: true}).click();
    assert.equal(await secret.getAttribute('type'), 'text');
    await dialog.getByRole('button', {name: 'Hide key', exact: true}).click();
    await capture('03-key-created-masked');
    await dialog.getByRole('button', {name: 'Close', exact: true}).click();
    await page.locator('#pkg-key-value').waitFor({state: 'detached'});
    assert.equal(await page.locator('#pkg-key-value').count(), 0, 'Secret was retained after closing');
    const expiry = page.waitForResponse(r => r.url().endsWith('/preauthkey/expire') && r.request().method() === 'POST');
    const [expiryResponse] = await Promise.all([expiry, page.getByRole('button', {name: 'Expire enrollment key ' + created.id, exact: true}).click()]);
    assert(expiryResponse.ok());
    await page.getByText('Key expired. Existing machines remain registered.').waitFor();
    const listed = await (await request.get(base + '/web/api/v1/preauthkey?user=' + created.user.id)).json();
    assert(Date.parse(listed.preAuthKeys.find(k => k.id === created.id).expiration) <= Date.now());
    // Display-only API fixture for non-expiring keys; no fake key is revoked.
    const noExpiryPattern = '**/web/api/v1/preauthkey?user=*';
    const noExpiryRoute = async route => route.fulfill({json: {preAuthKeys: [
      {id: '9001', expiration: null, reusable: true, used: false},
      {id: '9002', reusable: true, used: false},
      {id: '9003', expiration: '2000-01-01T00:00:00Z', reusable: true, used: false},
    ]}});
    await context.route(noExpiryPattern, noExpiryRoute);
    await page.reload();
    await page.locator('#key-options > summary').click();
    for (const id of ['9001', '9002']) {
      const row = page.locator('#key-list tbody tr').filter({hasText: '#' + id});
      await row.getByText('No expiry', {exact: true}).waitFor();
      await row.getByText('Active', {exact: true}).waitFor();
      assert.equal(await row.getByRole('button', {name: 'Expire enrollment key ' + id, exact: true}).isEnabled(), true);
    }
    const expiredFixture = page.locator('#key-list tbody tr').filter({hasText: '#9003'});
    await expiredFixture.getByText('Expired', {exact: true}).waitFor();
    assert.equal(await expiredFixture.getByRole('button').count(), 0);
    await context.unroute(noExpiryPattern, noExpiryRoute);
    // Users, keys, settings and the gateway must share the same navigation.
    await page.goto(base + '/web/users.html');
    const userCard = page.locator('details[data-user-id="' + created.user.id + '"]');
    await userCard.locator('summary').click();
    assert.equal(await userCard.locator('table').count(), 0, 'Expired key history crowds the user details');
    await userCard.getByRole('button', {name: 'Rename user', exact: true}).click();
    await page.getByRole('dialog').getByLabel('Username', {exact: true}).fill(username + '-renamed');
    await page.getByRole('button', {name: 'Save name', exact: true}).click();
    await page.getByText('User renamed.', {exact: true}).waitFor();
    await capture('01-users-desktop');
    await userCard.getByRole('link', {name: 'Create enrollment key', exact: true}).click();
    await page.waitForFunction(() => document.getElementById('create-key')?.disabled === false);
    assert.equal(await page.getByLabel('Headscale user', {exact: true}).inputValue(), String(created.user.id));
    const userCreation = page.waitForResponse(r => r.url().endsWith('/api/v1/preauthkey') && r.request().method() === 'POST');
    const [userResponse] = await Promise.all([userCreation, page.getByRole('button', {name: 'Create enrollment key', exact: true}).click()]);
    const userKey = (await userResponse.json()).preAuthKey;
    await page.getByRole('dialog').waitFor();
    assert.equal(await page.getByLabel('Your enrollment key').inputValue(), userKey.key);
    await page.getByRole('button', {name: 'Close', exact: true}).click();
    // Register real disposable nodes: grouping and administration must work with Headscale's actual schema.
    const fixtureUsers = [{id: created.user.id, name: username + '-renamed'}];
    for (const name of ['alice', 'operations', 'family']) fixtureUsers.push((await post('user', {name})).user);
    const fixtureNodes = [];
    for (let i = 0; i < 20; i++) {
      const user = fixtureUsers[i % fixtureUsers.length];
      const key = 'hskey-authreq-' + crypto.randomBytes(12).toString('hex');
      await post('debug/node', {user: user.name, name: i === 0 ? 'nas-browser' : 'machine-' + String(i).padStart(2, '0'), key});
      if (i === 0) {
        await page.goto(base + '/web/devices.html');
        await page.getByText('Register a machine with a registration key', {exact: true}).click();
        await page.waitForFunction(() => document.getElementById('register-user').options.length > 0);
        await page.getByLabel('Headscale user', {exact: true}).selectOption(String(user.id));
        await page.getByLabel('Registration key', {exact: true}).fill('headscale auth register --auth-id ' + key + ' --user USERNAME');
        await page.getByRole('button', {name: 'Register machine', exact: true}).click();
        await page.getByText('Machine registered.', {exact: true}).waitFor();
        assert.equal(await page.getByLabel('Registration key', {exact: true}).inputValue(), '');
        const result = await (await request.get(base + '/web/api/v1/node')).json();fixtureNodes.push(result.nodes[0]);
      } else {
        fixtureNodes.push((await post('node/register?user=' + encodeURIComponent(user.name) + '&key=' + encodeURIComponent(key))).node);
      }
    }
    await page.goto(base + '/web/devices.html');
    await page.waitForFunction(() => document.querySelectorAll('[data-node-id]').length === 20);
    assert.equal(await page.locator('.pkg-device-group').count(), 4);
    assert.equal(await page.getByRole('button', {name: 'Group by user', exact: true}).getAttribute('aria-pressed'), 'true');
    const group = page.locator('[data-group-user-id="' + created.user.id + '"]');
    assert.equal(await group.getAttribute('open'), '');
    await group.locator(':scope > summary').click();
    await page.waitForFunction(id => JSON.parse(localStorage.getItem('headscale-package-collapsed-users') || '[]').includes(id), String(created.user.id));
    await page.reload();
    await page.waitForFunction(() => document.querySelectorAll('[data-node-id]').length === 20);
    assert.equal(await group.getAttribute('open'), null, 'Collapsed user group was not restored');
    await group.locator(':scope > summary').press('Enter');
    assert.equal(await group.getAttribute('open'), '');
    await group.locator(':scope > summary').press('Enter');
    assert.equal(await group.getAttribute('open'), null);
    await page.getByLabel('Find a machine', {exact: true}).fill('nas-browser');
    assert.equal(await group.getAttribute('open'), '', 'Search did not reveal a matching collapsed group');
    await page.getByLabel('Find a machine', {exact: true}).fill('');
    assert.equal(await group.getAttribute('open'), null, 'Search overwrote the saved collapse preference');
    await group.locator(':scope > summary').click();
    await page.getByLabel('Find a machine', {exact: true}).fill('nas-browser');
    assert.equal(await page.locator('[data-node-id]').count(), 1);
    await page.getByLabel('Find a machine', {exact: true}).fill('');
    await page.getByLabel('User', {exact: true}).selectOption(String(created.user.id));
    assert.equal(await page.locator('[data-node-id]').count(), 5);
    await page.getByLabel('User', {exact: true}).selectOption('');
    await page.getByRole('button', {name: 'Group by user', exact: true}).click();
    assert.equal(await page.locator('.pkg-device-group').count(), 0);
    await page.reload();
    await page.waitForFunction(() => document.querySelectorAll('[data-node-id]').length === 20);
    assert.equal(await page.locator('.pkg-device-group').count(), 0, 'Grouping preference was not retained');
    await page.getByRole('button', {name: 'Group by user', exact: true}).click();
    const device = page.locator('[data-node-id="' + fixtureNodes[0].id + '"]');
    await device.locator('summary').click();
    await device.getByText('No expiry', {exact: true}).waitFor();
    await device.getByRole('button', {name: 'Rename machine', exact: true}).click();
    await page.getByRole('dialog').getByLabel('Machine name', {exact: true}).fill('nas-renamed');
    await page.getByRole('dialog').getByRole('button', {name: 'Save name', exact: true}).click();
    await page.getByText('Machine renamed.', {exact: true}).waitFor();
    assert.equal(await device.getAttribute('open'), '', 'Open machine was lost after refreshing');
    const taggedDevice = page.locator('[data-node-id="' + fixtureNodes[2].id + '"]');
    await taggedDevice.locator('summary').click();
    await taggedDevice.getByRole('button', {name: 'Edit tags', exact: true}).click();
    await page.getByRole('dialog').getByLabel('Tags', {exact: true}).fill('tag:not-in-policy');
    await page.getByRole('dialog').getByRole('button', {name: 'Save tags', exact: true}).click();
    await page.getByRole('dialog').getByRole('alert').filter({hasText: 'invalid or not permitted'}).waitFor();
    await page.getByRole('dialog').getByLabel('Tags', {exact: true}).fill('tag:browser-qa');
    await page.getByRole('dialog').getByRole('button', {name: 'Save tags', exact: true}).click();
    await page.getByText('Machine tags saved.', {exact: true}).waitFor();
    await taggedDevice.getByText('tag:browser-qa', {exact: true}).waitFor();
    assert.equal(await page.locator('[data-group-user-id=tagged] [data-node-id]').count(), 1, 'Tagged machine retained user ownership');
    await post('node/' + fixtureNodes[0].id + '/approve_routes', {routes: ['10.13.0.0/24']});
    await page.getByRole('button', {name: 'Refresh', exact: true}).click();
    await device.getByLabel('10.13.0.0/24', {exact: true}).uncheck();
    await device.getByRole('button', {name: 'Save approved routes', exact: true}).click();
    await page.getByText('Approved routes saved.', {exact: true}).waitFor();
    let realNodes = (await (await request.get(base + '/web/api/v1/node')).json()).nodes;
    assert.equal(realNodes.find(n => n.id === fixtureNodes[0].id).approvedRoutes.length, 0);
    await device.getByRole('button', {name: 'Expire machine', exact: true}).click();
    await page.getByRole('dialog').getByRole('button', {name: 'Expire machine', exact: true}).click();
    await page.getByText('Machine expired.', {exact: true}).waitFor();
    realNodes = (await (await request.get(base + '/web/api/v1/node')).json()).nodes;
    assert(Date.parse(realNodes.find(n => n.id === fixtureNodes[0].id).expiry) <= Date.now());
    // Exercise legacy response fields while keeping mutations against the real node API.
    const legacyNodeShape = async route => {
      const response = await route.fetch();const data = await response.json();
      for (const node of data.nodes) {
        if (node.id === fixtureNodes[2].id) {
          node.forcedTags = node.tags;node.tags = [];node.validTags = ['tag:browser-qa', 'tag:effective-qa'];
          node.availableRoutes = [];node.subnetRoutes = ['10.14.0.0/24'];
        }
        if (node.id === fixtureNodes[3].id) {node.tags = [];node.forcedTags = [];node.validTags = ['tag:effective-only'];}
      }
      await route.fulfill({response, json: data});
    };
    await context.route('**/web/api/v1/node', legacyNodeShape);
    await page.reload();
    await page.waitForFunction(() => document.querySelectorAll('[data-node-id]').length === 20);
    assert.equal(await page.locator('[data-group-user-id=tagged] [data-node-id]').count(), 2, 'Legacy and effective tags lost tagged ownership');
    await taggedDevice.locator('summary').click();
    await taggedDevice.getByRole('button', {name: 'Edit tags', exact: true}).click();
    assert.equal(await page.getByRole('dialog').getByLabel('Tags', {exact: true}).inputValue(), 'tag:browser-qa, tag:effective-qa');
    await page.getByRole('dialog').getByRole('button', {name: 'Cancel', exact: true}).click();
    await taggedDevice.getByLabel('10.14.0.0/24', {exact: true}).check();
    const saveLegacyRoutes = async () => {
      const saved = page.waitForResponse(r => r.url().endsWith('/node/' + fixtureNodes[2].id + '/approve_routes') && r.request().method() === 'POST');
      const [response] = await Promise.all([saved, taggedDevice.getByRole('button', {name: 'Save approved routes', exact: true}).click()]);
      assert(response.ok(), 'Legacy subnet route approval failed');
      await page.waitForFunction(id => {
        const button = document.querySelector('[data-node-id="' + id + '"] form button');
        return button && !button.disabled;
      }, fixtureNodes[2].id);
    };
    await saveLegacyRoutes();
    realNodes = (await (await request.get(base + '/web/api/v1/node')).json()).nodes;
    assert.deepEqual(realNodes.find(n => n.id === fixtureNodes[2].id).approvedRoutes, ['10.14.0.0/24']);
    await taggedDevice.getByLabel('10.14.0.0/24', {exact: true}).uncheck();
    await saveLegacyRoutes();
    realNodes = (await (await request.get(base + '/web/api/v1/node')).json()).nodes;
    assert.deepEqual(realNodes.find(n => n.id === fixtureNodes[2].id).approvedRoutes, []);
    await context.unroute('**/web/api/v1/node', legacyNodeShape);
    await page.reload();
    await page.waitForFunction(() => document.querySelectorAll('[data-node-id]').length === 20);
    await capture('08-devices-desktop');
    const disposable = page.locator('[data-node-id="' + fixtureNodes[1].id + '"]');
    await disposable.locator('summary').click();
    await disposable.getByRole('button', {name: 'Delete machine', exact: true}).click();
    await page.getByRole('dialog').getByRole('button', {name: 'Cancel', exact: true}).click();
    assert.equal(await disposable.count(), 1, 'Cancel deleted a machine');
    await disposable.getByRole('button', {name: 'Delete machine', exact: true}).click();
    await page.getByRole('dialog').getByRole('button', {name: 'Delete machine', exact: true}).click();
    await page.getByText('Machine deleted.', {exact: true}).waitFor();
    assert.equal(await disposable.count(), 0);
    // Each address can be copied on its own.
    const opened = page.locator('[data-node-id="' + fixtureNodes[2].id + '"]'), addresses = realNodes.find(n => n.id === fixtureNodes[2].id).ipAddresses;
    const quick = opened.locator('.pkg-entry-copy'), details = opened.locator('.pkg-entry-body');
    await quick.click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), addresses.find(address => !address.includes(':')));
    assert.equal(await details.isVisible(), false, 'Copying from the list opened the machine');
    await opened.locator('summary').click({position: {x: 60, y: 20}});
    for (const address of addresses) {
      await details.getByRole('button', {name: 'Copy ' + address, exact: true}).click();
      await details.getByRole('button', {name: 'Copied ' + address, exact: true}).waitFor();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), address);
      // A second click during "Copied" must not make that text permanent.
      await details.getByRole('button', {name: 'Copied ' + address, exact: true}).click();
      await details.getByRole('button', {name: 'Copy ' + address, exact: true}).waitFor({timeout: 5000});
    }
    await capture('08-devices-addresses');
    // A failed refresh keeps the last list and says so, until a refresh works.
    const deviceNotice = page.locator('#message'), deviceCount = await page.locator('[data-node-id]').count();
    const devicesFail = route => route.fulfill({status: 500, json: {message: 'Refresh failed on purpose'}});
    await page.route('**/web/api/v1/node', devicesFail);
    await page.locator('#refresh-devices').click();
    await deviceNotice.filter({hasText: 'may be out of date. Refresh failed on purpose'}).waitFor();
    assert.equal(await page.locator('[data-node-id]').count(), deviceCount, 'A failed refresh removed the list');
    await opened.getByRole('button', {name: 'Expire machine', exact: true}).click();
    await page.getByRole('dialog').getByRole('button', {name: 'Expire machine', exact: true}).click();
    await page.getByText('Machine expired. The list could not be refreshed and may be out of date.', {exact: true}).waitFor();
    await capture('08-devices-stale');
    await page.unroute('**/web/api/v1/node', devicesFail);
    await page.locator('#refresh-devices').click();await deviceNotice.waitFor({state: 'hidden'});
    await page.route('**/web/api/v1/node', devicesFail);await page.reload();
    await page.getByText('Machines could not be loaded. Try Refresh.', {exact: true}).waitFor();
    assert.equal(await deviceNotice.textContent(), 'Refresh failed on purpose');
    await page.unroute('**/web/api/v1/node', devicesFail);
    await page.goto(base + '/web/users.html');
    await page.getByRole('button', {name: 'New user', exact: true}).click();
    await page.getByRole('dialog').getByLabel('Username', {exact: true}).fill('disposable-user');
    await page.getByRole('dialog').getByRole('button', {name: 'Create user', exact: true}).click();
    await page.getByText('User created.', {exact: true}).waitFor();
    const disposableUser = page.locator('[data-user-id]').filter({hasText: 'disposable-user'});
    await disposableUser.getByRole('button', {name: 'Delete user', exact: true}).click();
    await page.getByRole('dialog').getByRole('button', {name: 'Delete user', exact: true}).click();
    await page.getByText('User deleted.', {exact: true}).waitFor();
    assert.equal(await disposableUser.count(), 0);
    await userCard.locator('summary').click();
    assert.equal(await userCard.getByRole('button', {name: 'Delete user', exact: true}).isEnabled(), false, 'User with machines can be deleted');
    await userCard.getByRole('button', {name: 'Rename user', exact: true}).click();
    await page.getByRole('dialog').getByLabel('Username', {exact: true}).fill(username + '-final');
    await page.getByRole('dialog').getByRole('button', {name: 'Save name', exact: true}).click();
    await page.getByText('User renamed.', {exact: true}).waitFor();
    await userCard.getByRole('link', {name: 'View machines', exact: true}).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-node-id]').length === 5);
    assert.equal(await page.getByLabel('User', {exact: true}).inputValue(), String(created.user.id));
    assert.equal(await group.locator(':scope > summary .pkg-entry-name').textContent(), username + '-final', 'Device group used the stale embedded user after rename');
    await page.getByLabel('Find a machine', {exact: true}).fill(username + '-final');
    assert.equal(await page.locator('[data-node-id]').count(), 5, 'Searching the renamed user lost their machines');
    await page.getByLabel('Find a machine', {exact: true}).fill(username + '-renamed');
    assert.equal(await page.locator('[data-node-id]').count(), 0, 'Search retained the former embedded username');
    await page.getByLabel('Find a machine', {exact: true}).fill('');
    await page.getByLabel('User', {exact: true}).selectOption('');
    assert.equal(await page.locator('[data-node-id]').count(), 19);
    await page.getByRole('button', {name: 'Refresh', exact: true}).click();
    await page.waitForFunction(() => document.getElementById('refresh-devices')?.disabled === false);
    assert.equal(await page.getByLabel('User', {exact: true}).inputValue(), '', 'Refresh reapplied a cleared user filter');
    assert.equal(await page.locator('[data-node-id]').count(), 19);
    await page.reload();await page.waitForFunction(() => document.getElementById('refresh-devices')?.disabled === false);
    assert.equal(await page.getByLabel('User', {exact: true}).inputValue(), '', 'Reload reapplied a cleared user filter');
    // Display-only provider fixtures: never mutate a simulated OIDC identity.
    let oidcOnly = false;
    const oidcUsers = async route => {
      const response = await route.fetch();const data = await response.json();
      for (const user of data.users) if (oidcOnly || user.id === fixtureUsers[1].id) {
        user.provider = 'oidc';user.name = 'managed-' + user.id + '@example.test';user.email = user.name;
      }
      await route.fulfill({response, json: data});
    };
    await context.route('**/web/api/v1/user', oidcUsers);
    await page.goto(base + '/web/users.html');
    const oidcCard = page.locator('[data-user-id="' + fixtureUsers[1].id + '"]');
    await oidcCard.locator('summary').click();
    assert.equal(await oidcCard.getByRole('button', {name: 'Rename user', exact: true}).count(), 0, 'OIDC accounts expose an unsupported rename action');
    await userCard.locator('summary').click();
    assert.equal(await userCard.getByRole('button', {name: 'Rename user', exact: true}).count(), 1, 'Local accounts lost renaming');
    await page.goto(base + '/web/devices.html');
    await page.waitForFunction(() => document.getElementById('refresh-devices')?.disabled === false);
    assert.equal(await page.locator('#register-user option[value="' + fixtureUsers[1].id + '"]').count(), 0, 'Manual registration offered an OIDC-only account');
    assert.equal(await page.locator('#register-user option[value="' + created.user.id + '"]').count(), 1);
    assert.equal(await page.locator('#device-user option[value="' + fixtureUsers[1].id + '"]').count(), 1, 'OIDC users cannot filter their machines');
    oidcOnly = true;
    await page.getByRole('button', {name: 'Refresh', exact: true}).click();
    await page.waitForFunction(() => document.getElementById('refresh-devices')?.disabled === false);
    assert.equal(await page.locator('#register-submit').isEnabled(), false, 'Manual registration stayed enabled without a local account');
    assert.equal(await page.locator('#register-user').inputValue(), '');
    await context.unroute('**/web/api/v1/user', oidcUsers);
    await page.goto(base + '/web/settings.html');
    await page.getByText('Connected', {exact: true}).waitFor();
    assert.equal(await page.getByRole('button', {name: 'Test connection', exact: true}).isVisible(), false);
    await page.locator('.pkg-advanced > summary').click();
    assert.equal(await page.getByLabel('Server address', {exact: true}).inputValue(), base);
    assert.equal(await page.locator('input[type=password]').count(), 0, 'Settings ask for a browser API credential');
    const info = await (await request.get(base + '/web/api/v1/package/info')).json();
    await page.locator('#versions').getByText(info.version, {exact: true}).waitFor();
    assert.deepEqual(await page.locator('#versions dd').allTextContents(), [info.version, info.headscaleVersion, info.upstreamUiVersion]);
    await capture('07-settings-desktop');
    await page.locator('#theme').selectOption('dark');
    await page.getByRole('link', {name: 'Users', exact: true}).click();
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    await page.getByRole('link', {name: 'Settings', exact: true}).click();
    assert.equal(await page.locator('#theme').inputValue(), 'dark');
    await page.locator('#theme').selectOption('light');
    await page.getByRole('link', {name: 'Tailscale gateway', exact: true}).first().click();
    await page.getByRole('button', {name: 'Save', exact: true}).waitFor({state: 'visible'});
    await page.waitForFunction(() => document.getElementById('save')?.disabled === false);
    assert.equal(await page.getByLabel('Enable gateway').isChecked(), false);
    await capture('04-gateway-desktop');
    await page.getByRole('button', {name: 'Save', exact: true}).click();
    await page.getByText('Saved. Gateway disabled.', {exact: true}).waitFor();
    await page.getByLabel('Enable gateway').check();
    await page.getByLabel('Headscale user').selectOption(String(created.user.id));
    await page.getByRole('button', {name: 'Save', exact: true}).click();
    await page.getByText('Add an official Tailscale auth key before enabling the gateway', {exact: true}).waitFor();
    // Rendering fixture: no VPN client is enrolled and the gateway stays off.
    await context.route('**/web/api/v1/node', async route => {
      await route.fulfill({json: {nodes: [{id: '123', name: 'ipv6-only-fixture', ipAddresses: ['fd7a:115c:a1e0::7']}]}});
    });
    await page.reload();
    await page.waitForFunction(() => document.getElementById('save')?.disabled === false);
    await page.getByRole('button', {name: 'Add a TCP service', exact: true}).click();
    assert.equal(await page.locator('.rule-node').first().inputValue(), '123|fd7a:115c:a1e0::7', 'IPv6-only machine missing from selector');
    await page.getByRole('button', {name: 'Add a TCP service', exact: true}).click();
    assert.deepEqual(await page.locator('.rule-listen-port').evaluateAll(fields => fields.map(field => Number(field.value))), [1445, 1446]);
    await page.getByRole('button', {name: 'Remove service', exact: true}).first().click();
    await page.getByRole('button', {name: 'Add a TCP service', exact: true}).click();
    assert.deepEqual(await page.locator('.rule-listen-port').evaluateAll(fields => fields.map(field => Number(field.value))), [1446, 1445], 'A removed rule made a duplicate default port');
    await page.getByRole('button', {name: 'Save', exact: true}).click();
    await page.getByText('Saved. Gateway disabled.', {exact: true}).waitFor();
    const savedGateway = await (await request.get(base + '/web/api/v1/package/gateway')).json();
    assert(savedGateway.settings.rules.every(rule => rule.targetIp === 'fd7a:115c:a1e0::7'));
    assert.equal(savedGateway.settings.enabled, false);
    await context.unroute('**/web/api/v1/node');
    savedGateway.settings.rules = [{nodeId: fixtureNodes[0].id, targetIp: fixtureNodes[0].ipAddresses[0], targetPort: 445, listenPort: 1445}];
    assert((await request.put(base + '/web/api/v1/package/gateway', {headers: {'X-Headscale-UI': '1'}, data: savedGateway.settings})).ok());
    const pages = [['users', 'Users'], ['devices', 'Devices'], ['keys', 'Connect a device'], ['policy', 'Access policy'], ['apps', 'App access'], ['gateway', 'Tailscale gateway'], ['settings', 'Settings']];
    const ready = async name => {
      if (name === 'users') await page.waitForFunction(() => document.getElementById('refresh-users')?.disabled === false);
      if (name === 'devices') await page.waitForFunction(() => document.getElementById('refresh-devices')?.disabled === false);
      if (name === 'keys') await page.getByRole('heading', {name: 'Connect a device', exact: true}).waitFor();
      if (name === 'policy') await page.waitForFunction(() => document.getElementById('add-group')?.disabled === false);
      if (name === 'apps') await page.locator('#apps-help li').first().waitFor({state: 'attached'});
      if (name === 'gateway') await page.waitForFunction(() => document.getElementById('save')?.disabled === false);
      if (name === 'settings') await page.getByText('Connected', {exact: true}).waitFor();
    };
    // Check every page, both direct entry and navigation, at the reported width and at phone width.
    const menuButton = page.locator('.pkg-menu-button'), pageMenu = page.locator('.pkg-sidebar nav');
    const unfold = async () => { if (await menuButton.isVisible()) await menuButton.click(); };
    const openPage = async (name, label) => { await unfold();await page.locator('.pkg-sidebar').getByRole('link', {name: label, exact: true}).click();await ready(name); };
    for (const [size, viewport] of [['desktop', {width: 1366, height: 900}], ['reported', {width: 1039, height: 911}], ['mobile', {width: 390, height: 844}]]) {
      await page.setViewportSize(viewport);await page.goto(base + '/web/');await ready('users');
      assert.equal(await page.locator('.pkg-sidebar [aria-current=page]').textContent(), 'Users');
      await page.evaluate(() => { window.headscaleDocumentProbe = true; });
      let shared;
      for (const [name, label] of pages) {
        await openPage(name, label);
        assert.equal(await menuButton.isVisible(), size === 'mobile');assert.equal(await pageMenu.isVisible(), size !== 'mobile', name + ': the phone menu stayed open');
        assert(await page.evaluate(() => window.headscaleDocumentProbe), name + ': navigation replaced the document');
        assert.equal(await page.locator('.pkg-sidebar nav a').count(), pages.length);
        assert.equal(await page.locator('.pkg-sidebar [aria-current=page]').count(), 1);
        assert.equal(await page.locator('.pkg-sidebar [aria-current=page]').textContent(), label);
        await unfold();
        const layout = await page.evaluate(() => {
          const boxes = [...document.querySelectorAll('.pkg-brand, .pkg-sidebar nav a')].map(el => el.getBoundingClientRect());
          const overlaps = boxes.some((a, i) => boxes.slice(i + 1).some(b => Math.min(a.right, b.right) > Math.max(a.left, b.left) && Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top)));
          const title = document.querySelector('h1').getBoundingClientRect();
          return {overlaps, overflow: document.documentElement.scrollWidth > innerWidth, shared: [getComputedStyle(document.body).backgroundColor, getComputedStyle(document.querySelector('.pkg-sidebar')).backgroundColor, title.x, title.y]};
        });
        await unfold();
        assert.equal(layout.overlaps, false, name + ': navigation overlaps');
        assert.equal(layout.overflow, false, name + ': horizontal overflow at ' + size);
        if (name === 'users' || name === 'devices') {
          // Lists, fields and buttons of the toolbar share one height; values share one column.
          const aligned = await page.evaluate(() => {
            const sizes = [...document.querySelectorAll('.pkg-toolbar :is(input, select, button)')].map(node => Math.round(node.getBoundingClientRect().height));
            const columns = [...document.querySelectorAll('.pkg-rows')].flatMap(list => [...list.querySelectorAll(':scope > .pkg-row > summary > :is(.pkg-entry-copy, .pkg-entry-name + .pkg-entry-cell)')]).filter(node => node.checkVisibility()).map(node => Math.round(node.getBoundingClientRect().left));
            return {heights: new Set(sizes).size, columns: new Set(columns).size, rows: columns.length};
          });
          assert(aligned.rows > 0 && aligned.heights === 1 && aligned.columns === 1, name + ': controls or columns are not aligned at ' + size + ' ' + JSON.stringify(aligned));
        }
        if (!shared) shared = layout.shared;else assert.deepEqual(layout.shared, shared, 'Page changed the shared interface: ' + name);
        if (name === 'devices' && size === 'mobile') {
          const lines = await page.locator('[data-group-user-id="' + fixtureUsers[1].id + '"] > summary .pkg-entry-name').evaluate(el => {const range = document.createRange();range.selectNodeContents(el);return range.getClientRects().length;});
          assert.equal(lines, 1, 'A short user name wraps inside the mobile group header');
        }
        if (name === 'users') await page.locator('[data-user-id="' + created.user.id + '"] > summary').click();
        if (evidence) await page.screenshot({path: path.join(evidence, name + '-' + size + '.png'), fullPage: name !== 'devices'});
      }
    }
    await page.setViewportSize({width: 1366, height: 900});
    await page.locator('#theme').selectOption('dark');
    for (const [name, label] of pages) {
      await page.locator('.pkg-sidebar').getByRole('link', {name: label, exact: true}).click();await ready(name);
      assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');await capture(name + '-dark');
    }
    await page.locator('#theme').selectOption('light');
    await page.goto(base + '/web/users.html');await ready('users');
    await page.evaluate(() => { window.headscaleDocumentProbe = true; });
    await page.locator('.pkg-sidebar').getByRole('link', {name: 'Devices', exact: true}).click();await ready('devices');
    await page.locator('.pkg-sidebar').getByRole('link', {name: 'Access policy', exact: true}).click();await ready('policy');
    await page.goBack();await ready('devices');
    assert.equal(await page.locator('.pkg-sidebar [aria-current=page]').textContent(), 'Devices');
    await page.goForward();await ready('policy');
    assert.equal(await page.locator('.pkg-sidebar [aria-current=page]').textContent(), 'Access policy');
    assert(await page.evaluate(() => window.headscaleDocumentProbe), 'Back/forward replaced the document');
    // The menu shows the current theme in words, and its list says what each choice does.
    const themeMenu = page.locator('.pkg-theme'), themeLine = themeMenu.locator('summary'), chooseTheme = async name => { await themeLine.click();await themeMenu.getByRole('button', {name}).click(); };
    await themeLine.click();assert.deepEqual(await themeMenu.getByRole('button').allInnerTexts().then(texts => texts.map(text => text.replace(/\s+/g, ' ').trim())), ['Automatic Follows your device', 'Light', 'Dark']);
    await page.keyboard.press('Escape');assert.equal(await themeMenu.evaluate(menu => menu.open), false);
    await themeLine.click();await page.locator('h1').click();assert.equal(await themeMenu.evaluate(menu => menu.open), false);
    await chooseTheme('Dark');assert.match(await themeLine.innerText(), /^Theme\s+Dark$/);
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    // The system decides until someone chooses, also where 1.3.1 had stored its own default.
    await page.emulateMedia({colorScheme: 'dark'});
    for (const [stored, choice, shown] of [[{}, 'system', 'dark'], [{'headscale-package-theme': 'light'}, 'system', 'dark'], [{'headscale-package-color-mode': 'light'}, 'light', 'light'], [{'headscale-package-theme': 'dark'}, 'dark', 'dark']]) {
      await page.evaluate(values => { localStorage.removeItem('headscale-package-color-mode');localStorage.removeItem('headscale-package-theme');for (const key in values) localStorage.setItem(key, values[key]); }, stored);
      await page.reload();await ready('policy');
      assert.deepEqual([await themeMenu.locator('[aria-pressed=true]').getAttribute('data-value'), await page.locator('html').getAttribute('data-theme')], [choice, shown], 'Wrong theme for ' + JSON.stringify(stored));
    }
    await page.emulateMedia({colorScheme: 'light'});
    await chooseTheme('Light');
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
    // Results stay on screen beside the control in use, on every page and however the page writes them.
    await page.setViewportSize({width: 390, height: 500});
    // The phone menu opens from its button and closes with Escape, its button or a tap elsewhere.
    const folded = async () => { assert.equal(await menuButton.getAttribute('aria-expanded'), 'false');assert.equal(await pageMenu.isVisible(), false); };
    await folded();
    for (const close of [() => page.keyboard.press('Escape'), () => menuButton.click(), () => page.mouse.click(5, 495)]) {
      await menuButton.click();assert.equal(await menuButton.getAttribute('aria-expanded'), 'true');
      assert(await pageMenu.isVisible() && await themeLine.isVisible() && await page.locator('.pkg-language summary').isVisible(), 'The phone menu lacks the pages, theme or language');
      await close();await folded();
    }
    await menuButton.click();await themeLine.click();await page.keyboard.press('Escape');assert(await pageMenu.isVisible(), 'Escape closed the menu with its theme list');
    await page.keyboard.press('Escape');await folded();assert(await menuButton.evaluate(el => el === document.activeElement), 'Focus did not return to the menu button');
    const notice = page.locator('#message'), dismiss = page.getByRole('button', {name: 'Dismiss message', exact: true});
    const inView = () => notice.evaluate(el => { const box = el.getBoundingClientRect();return box.height > 0 && box.top >= 0 && box.bottom <= innerHeight; });
    for (const [name, label] of pages) {
      await openPage(name, label);
      if (await dismiss.isVisible()) await dismiss.click();
      await notice.evaluate(el => { el.textContent = 'A long failure. '.repeat(150);el.className = 'pkg-notice pkg-error';el.hidden = false; });
      await page.evaluate(() => window.scrollTo(0, document.querySelector('main').getBoundingClientRect().bottom + scrollY - innerHeight));
      assert.equal(await inView(), true, name + ': message left the screen');
      assert.equal(await notice.evaluate(el => { el.scrollTop = el.scrollHeight;return el.scrollTop + el.clientHeight >= el.scrollHeight - 1; }), true, name + ': the end of a long message cannot be read');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, name + ': message causes horizontal overflow');
      await dismiss.click();
      assert.equal(await notice.isVisible(), false, name + ': message was not dismissed');
    }
    // A dialog cannot be closed while its request runs, so its failure is seen.
    await page.goto(base + '/web/users.html');await ready('users');
    await userCard.locator('summary').click();
    const renameUser = userCard.getByRole('button', {name: 'Rename user', exact: true});
    await renameUser.click();
    let failRename;
    const renameCanFail = new Promise(resolve => { failRename = resolve; });
    await page.route('**/rename/**', async route => { await renameCanFail;await route.fulfill({status: 500, json: {message: 'Rename failed on purpose'}}); });
    const renameStarted = page.waitForRequest('**/rename/**');
    await page.getByRole('dialog').getByLabel('Username', {exact: true}).fill(username + '-last');
    await page.keyboard.press('Enter');await renameStarted;
    for (let i = 0; i < 3; i++) await page.keyboard.press('Escape');
    assert.equal(await page.locator('dialog[open]').count(), 1, 'Escape closed a dialog during its request');
    failRename();
    await page.getByRole('dialog').getByText('Rename failed on purpose', {exact: true}).waitFor();
    await page.unroute('**/rename/**');
    await page.keyboard.press('Escape');
    await page.locator('dialog').waitFor({state: 'detached'});
    await renameUser.evaluate(el => window.scrollBy(0, el.getBoundingClientRect().top - 4));
    await renameUser.click();
    await page.getByRole('dialog').getByLabel('Username', {exact: true}).fill(username + '-last');
    await page.keyboard.press('Enter');
    await page.getByText('User renamed.', {exact: true}).waitFor();
    await page.waitForFunction(() => document.activeElement.textContent === 'Rename user');
    assert.equal(await renameUser.evaluate(el => el === document.activeElement), true, 'Focus did not return to the renamed user');
    assert(await page.evaluate(() => scrollY) > 0, 'The page is too short to test the message position');
    await page.waitForFunction(() => document.activeElement.getBoundingClientRect().top >= document.getElementById('message').getBoundingClientRect().bottom);
    assert.equal(await inView(), true, 'The result of a rename is off screen');
    // A failed refresh keeps the last list and says so, until a refresh works.
    const userCount = await page.locator('[data-user-id]').count(), refreshUsers = page.locator('#refresh-users');
    const nodesFail = route => route.fulfill({status: 500, json: {message: 'Refresh failed on purpose'}});
    await page.route('**/web/api/v1/node', nodesFail);
    await refreshUsers.focus();await page.keyboard.press('Enter');
    await notice.filter({hasText: 'may be out of date. Refresh failed on purpose'}).waitFor();
    assert.equal(await page.locator('[data-user-id]').count(), userCount, 'A failed refresh removed the list');
    await page.waitForFunction(() => document.activeElement.id === 'refresh-users');
    await page.unroute('**/web/api/v1/node', nodesFail);
    await refreshUsers.click();
    await notice.waitFor({state: 'hidden'});
    await page.route('**/web/api/v1/node', nodesFail);
    await page.reload();
    await page.getByText('Users could not be loaded. Try Refresh.', {exact: true}).waitFor();
    assert.equal(await notice.textContent(), 'Refresh failed on purpose');
    await page.unroute('**/web/api/v1/node', nodesFail);
    // Only real unsaved gateway edits ask before leaving.
    const prompts = [], answerPrompt = async prompt => { prompts.push(prompt.message());await prompt.dismiss(); };
    page.on('dialog', answerPrompt);
    const leaveGateway = async () => { await unfold();await page.locator('.pkg-sidebar').getByRole('link', {name: 'Settings', exact: true}).click(); };
    const openGateway = async () => { await unfold();await page.locator('.pkg-sidebar').getByRole('link', {name: 'Tailscale gateway', exact: true}).click();await ready('gateway'); };
    await openGateway();
    await page.waitForResponse(response => response.url().endsWith('/api/v1/package/gateway'));
    await leaveGateway();await ready('settings');
    assert.deepEqual(prompts, [], 'An unchanged gateway form asked for confirmation');
    await openGateway();
    const connections = page.getByLabel('Maximum connections', {exact: true}), savedConnections = await connections.inputValue();
    await connections.fill('23');await leaveGateway();
    assert.equal(prompts.length, 1, 'Unsaved gateway settings were discarded without asking');
    assert.match(prompts[0], /discard your unsaved changes/i);
    assert.equal(await connections.inputValue(), '23');
    await page.getByRole('button', {name: 'Save', exact: true}).click();
    await page.getByText('Saved. Gateway disabled.', {exact: true}).waitFor();
    await connections.fill(savedConnections);await connections.fill('23');
    await leaveGateway();await ready('settings');
    assert.equal(prompts.length, 1, 'Saved gateway settings asked for confirmation');
    page.off('dialog', answerPrompt);
    assert.deepEqual(failures, [], 'Browser JavaScript errors');
    console.log('Browser smoke passed: real users/keys/device CRUD, registration, tags, routes, expiry, grouped devices and preferences; all six pages and themes at desktop/reported/mobile sizes; gateway save/errors and IPv6; no production VPN enrollment');
  } catch (error) {
    if (browser) {
      const page = browser.contexts()[0]?.pages()[0];
      if (page) {
        console.error('UI failure at ' + new URL(page.url()).pathname + ': ' + await page.locator('#message').textContent());
        const errors = await page.locator('dialog [role=alert]').allTextContents();if (errors.length) console.error(errors.join('\n'));
        if (evidence) await page.screenshot({path: path.join(evidence, 'failure.png'), fullPage: true});
      }
    }
    throw error;
  } finally {
    if (browser) await browser.close();
    if (container) {
      try { docker('exec', container, 'chown', '-R', process.getuid() + ':' + process.getgid(), '/app/data'); } catch (_) {}
      try { docker('rm', '-f', container); } catch (_) {}
    }
    if (temporary) fs.rmSync(temporary, {recursive: true, force: true});
  }
})().catch(error => { console.error(error.message);process.exitCode = 1; });
