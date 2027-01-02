// Policy forms and persistence against an isolated copy of the packaged app.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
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
    const capture = async (name, fullPage = false) => {
      if (!process.env.HEADSCALE_QA_DIR) return;
      fs.mkdirSync(process.env.HEADSCALE_QA_DIR, {recursive: true});
      await page.screenshot({path: path.join(process.env.HEADSCALE_QA_DIR, name + '.png'), fullPage});
    };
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
    await dialog.getByText(/Everything else between machines stops/).waitFor();
    await dialog.getByLabel('Who can connect?', {exact: true}).selectOption('group:family');
    await dialog.getByLabel('Which devices can they reach?', {exact: true}).selectOption('demo-ha');
    await dialog.getByLabel('Which service or port?', {exact: true}).selectOption('tcp:8123');
    await dialog.getByRole('button', {name: 'Save to draft'}).click();

    await page.getByRole('button', {name: 'Allow SSH access', exact: true}).click();
    dialog = page.getByRole('dialog');
    assert.equal(await dialog.locator('.pkg-policy-advanced').getAttribute('open'), null);
    assert.equal(await dialog.getByRole('textbox').count(), 1, 'Only the name is typed outside the advanced options');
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
    assert.match(confirmation.message(), /discard your unsaved changes/i);
    await confirmation.dismiss();
    await leaveClick;
    assert.match(page.url(), /\/policy\.html$/);

    await page.getByRole('button', {name: 'Preview changes', exact: true}).click();
    await page.getByRole('heading', {name: 'Review policy changes', exact: true}).waitFor();
    await page.waitForFunction(() => document.activeElement.id === 'preview-title');
    assert.match(await page.locator('#preview-warning').innerText(), /Everything else between machines stops/);
    assert.equal(readPolicy(), original, 'Preview modified active policy');
    await page.getByRole('button', {name: 'Confirm and apply', exact: true}).click();
    const [applied] = await Promise.all([
      page.waitForResponse(response => response.url() === api + '/package/policy' && response.request().method() === 'PUT'),
      page.getByRole('dialog').getByRole('button', {name: 'Apply policy', exact: true}).click()
    ]);
    assert(applied.ok(), await applied.text());
    await page.getByRole('dialog').waitFor({state: 'hidden'});
    await page.waitForFunction(() => document.activeElement.id === 'message');
    assert.equal(await page.locator('#message').innerText(), 'Policy applied. The saved version is shown below.');
    assert(await page.locator('#message').evaluate(node => { const box = node.getBoundingClientRect();return box.top >= 0 && box.bottom <= innerHeight; }), 'The result must be in view');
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
      await page.locator('.pkg-theme summary').click();await page.locator('.pkg-theme [data-value=dark]').click();
      await page.screenshot({path: path.join(evidence, 'headscale-carbone-droits.png')});
      await page.locator('.pkg-theme summary').click();await page.locator('.pkg-theme [data-value=light]').click();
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

    // Machines as sources and destinations: one choice covers both families.
    const machines = {};
    for (const name of ['policy-laptop', 'policy-nas']) {
      const key = 'hskey-authreq-' + crypto.randomBytes(18).toString('base64url');
      const debug = await request.post(api + '/debug/node', {...write, data: {user: username, name, key}});
      assert(debug.ok(), await debug.text());
      const registered = await request.post(`${api}/node/register?user=${username}&key=${encodeURIComponent(key)}`, write);
      assert(registered.ok(), await registered.text());
      const node = (await registered.json()).node;
      assert.equal(node.ipAddresses.length, 2);
      machines[name] = {id: node.id, v4: node.ipAddresses.find(ip => !ip.includes(':')), v6: node.ipAddresses.find(ip => ip.includes(':'))};
    }
    const laptop = machines['policy-laptop'], nas = machines['policy-nas'];
    await page.reload();
    await page.getByText('IPv4 and IPv6 are both on for every machine.', {exact: true}).waitFor();
    const save = () => page.getByRole('dialog').getByRole('button', {name: 'Save to draft'}).click();
    await page.getByRole('button', {name: 'Allow SSH access', exact: true}).click();
    dialog = page.getByRole('dialog');
    assert.equal(await dialog.locator('#policy-field-pick-src option[value^="machine:"]').count(), 0, 'Headscale refuses addresses as SSH sources');
    await dialog.getByRole('button', {name: 'Cancel', exact: true}).click();
    await page.getByRole('button', {name: 'Allow access', exact: true}).click();
    dialog = page.getByRole('dialog');
    await dialog.getByLabel('Who can connect?', {exact: true}).selectOption({label: 'policy-laptop'});
    assert.equal(await dialog.locator('.pkg-policy-selected li').count(), 1, 'A machine must be one chip');
    await dialog.getByLabel('Which devices can they reach?', {exact: true}).selectOption({label: 'policy-nas'});
    await dialog.getByLabel('Which service or port?', {exact: true}).selectOption('tcp:22');
    await dialog.getByLabel('Also allow the reverse direction', {exact: true}).check();
    await capture('policy-machine-rule');
    await save();
    await page.locator('.pkg-policy-advanced > summary').first().click();
    await page.getByRole('button', {name: 'Add ACL', exact: true}).click();
    dialog = page.getByRole('dialog');
    await dialog.getByLabel('Who can connect?', {exact: true}).selectOption({label: 'policy-nas'});
    await dialog.getByLabel('Which devices can they reach?', {exact: true}).selectOption({label: 'policy-laptop'});
    await dialog.getByLabel('Port or range', {exact: true}).fill('443');
    await dialog.getByRole('button', {name: 'Add another destination', exact: true}).click();
    await dialog.getByText('policy-laptop, port 443', {exact: true}).waitFor();
    await dialog.getByLabel('Also allow the reverse direction', {exact: true}).check();
    await save();
    // An existing one-family rule and an address without a machine.
    await page.getByRole('button', {name: 'Allow access', exact: true}).click();
    dialog = page.getByRole('dialog');
    await dialog.locator('.pkg-policy-advanced > summary').click();
    await dialog.getByLabel('Source selectors', {exact: true}).fill(laptop.v4 + '\n100.99.99.99');
    await dialog.getByText('policy-laptop (IPv4 only)', {exact: true}).waitFor();
    await dialog.getByText('100.99.99.99 (no current device)', {exact: true}).waitFor();
    await dialog.getByLabel('Which devices can they reach?', {exact: true}).selectOption('demo-ha');
    await dialog.getByLabel('Which service or port?', {exact: true}).selectOption('tcp:443');
    await save();
    await page.locator('#access-rules').getByText(/No registered machine has 100\.99\.99\.99/).waitFor();

    await page.getByRole('button', {name: 'Turn off VPN IPv4', exact: true}).click();
    dialog = page.getByRole('dialog');
    const machinesPicker = dialog.getByLabel('For which machines?', {exact: true}), chips = dialog.locator('.pkg-policy-selected li');
    assert.equal(await machinesPicker.locator('option').last().getAttribute('value'), '*', 'Everyone must come last');
    await machinesPicker.focus();
    const visited = [];
    for (let step = 0; step < 4; step += 1) {
      await page.keyboard.press('ArrowDown');
      visited.push(await machinesPicker.evaluate(node => node.selectedOptions[0].text));
      assert.equal(await chips.count(), 0, 'Arrow keys must not add a choice');
    }
    assert.equal(new Set(visited).size, 4, 'Arrow keys must move through the list: ' + visited.join(', '));
    await capture('policy-keyboard-pick');
    await dialog.getByRole('button', {name: 'Save to draft', exact: true}).click();
    await dialog.getByText(/^Press Add to include/).waitFor();
    assert.equal(await chips.count(), 0, 'Saving must not add a choice that was only browsed');
    await machinesPicker.focus();
    while (await machinesPicker.evaluate(node => node.selectedOptions[0].text) !== 'policy-laptop') await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Enter');
    assert.deepEqual(await chips.locator('span').allInnerTexts(), ['policy-laptop']);
    await capture('policy-ipv4-off');
    await save();
    const ipv4List = page.locator('#ipv4-off-list');
    await ipv4List.getByText('For: policy-laptop', {exact: true}).waitFor();
    await ipv4List.getByText('Not applied yet', {exact: true}).waitFor();
    await ipv4List.getByRole('button', {name: 'Preview draft', exact: true}).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement.dataset.policyEntry), 'nodeAttrs:0');
    await page.locator('#ip-versions').scrollIntoViewIfNeeded();
    await capture('policy-draft');
    await page.setViewportSize({width: 390, height: 844});
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await page.locator('#ip-versions').scrollIntoViewIfNeeded();
    await capture('policy-machines-mobile', true);
    await page.setViewportSize({width: 1280, height: 900});
    await page.getByRole('button', {name: 'Preview changes', exact: true}).click();
    await page.getByRole('heading', {name: 'Review policy changes', exact: true}).waitFor();
    await page.locator('#change-summary').getByText(/^VPN IPv4 off — for: policy-laptop/).waitFor();
    await capture('policy-machines-desktop', true);
    await page.getByRole('button', {name: 'Confirm and apply', exact: true}).click();
    const [machinePolicy] = await Promise.all([
      page.waitForResponse(response => response.url() === api + '/package/policy' && response.request().method() === 'PUT'),
      page.getByRole('dialog').getByRole('button', {name: 'Apply policy', exact: true}).click()
    ]);
    assert(machinePolicy.ok(), await machinePolicy.text());
    await page.getByRole('dialog').waitFor({state: 'hidden'});
    const machineDocument = (await machinePolicy.json()).document, port443 = (v4, v6) => [v4 + ':443', `[${v6}]:443`];
    const pair = machine => [machine.v4, machine.v6];
    assert.deepEqual(machineDocument.grants, [
      {src: pair(laptop), dst: pair(nas), ip: ['tcp:22']}, {src: pair(nas), dst: pair(laptop), ip: ['tcp:22']},
      {src: [laptop.v4, '100.99.99.99'], dst: ['demo-ha'], ip: ['tcp:443']}]);
    assert.deepEqual(machineDocument.acls, [
      {action: 'accept', src: pair(nas), dst: port443(...pair(laptop))}, {action: 'accept', src: pair(laptop), dst: port443(...pair(nas))}]);
    assert.deepEqual(machineDocument.nodeAttrs, [{target: pair(laptop), attr: ['disable-ipv4']}]);
    // Turning it back on removes the section again.
    assert.equal(await page.getByText('Not applied yet', {exact: true}).count(), 0, 'Saved entries are not drafts');
    await page.getByRole('button', {name: 'Turn IPv4 back on for policy-laptop', exact: true}).click();
    await page.getByRole('dialog').getByRole('button', {name: 'Turn on in draft', exact: true}).click();
    await page.getByText('In this draft, IPv4 and IPv6 are on for every machine. Not applied yet.', {exact: true}).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'ip-versions-title');
    await page.getByRole('button', {name: 'Reload policy', exact: true}).click();
    await page.getByRole('dialog').getByRole('button', {name: 'Discard and reload', exact: true}).click();
    await page.locator('#ipv4-off-list').getByText('For: policy-laptop', {exact: true}).waitFor();

    // Changing a rule also offers its reverse, so no wider one stays unnoticed.
    const rules = page.locator('#access-rules');
    await rules.getByRole('button', {name: /^Edit Grant 1: policy-laptop → policy-nas \(tcp:22\)$/}).click();
    dialog = page.getByRole('dialog');
    const inStep = dialog.getByLabel('Update the reverse rule too (Grant 2)', {exact: true});
    assert(await inStep.isChecked());
    await dialog.getByRole('button', {name: 'Remove SSH port (TCP 22)', exact: true}).click();
    await dialog.getByLabel('Which service or port?', {exact: true}).selectOption('tcp:443');
    await capture('policy-reverse-update');
    await save();
    await rules.getByRole('button', {name: 'Edit Grant 2: policy-nas → policy-laptop (tcp:443)', exact: true}).click();
    await inStep.or(page.getByRole('dialog').getByLabel('Update the reverse rule too (Grant 1)', {exact: true})).uncheck();
    await page.getByRole('dialog').getByRole('button', {name: 'Remove Secure web (HTTPS, port 443)', exact: true}).click();
    await page.getByRole('dialog').getByLabel('Which service or port?', {exact: true}).selectOption('tcp:8123');
    await save();
    await rules.getByRole('button', {name: 'Edit Grant 1: policy-laptop → policy-nas (tcp:443)', exact: true}).click();
    dialog = page.getByRole('dialog');
    assert.equal(await inStep.isChecked(), false, 'A different reverse rule is not changed unless asked');
    await dialog.getByText(/Grant 2 already allows the reverse direction: policy-nas → policy-laptop \(tcp:8123\)/).waitFor();
    await dialog.getByRole('button', {name: 'Cancel', exact: true}).click();
    assert.equal(await rules.getByRole('heading', {name: /^Grant /}).count(), 3, 'No extra reverse rule');
    await page.getByRole('button', {name: 'Reload policy', exact: true}).click();
    await page.getByRole('dialog').getByRole('button', {name: 'Discard and reload', exact: true}).click();
    await rules.getByRole('button', {name: 'Edit Grant 1: policy-laptop → policy-nas (tcp:22)', exact: true}).waitFor();

    // A name replaces the number and stays with its rule, not with its position.
    const titles = () => rules.locator('[data-policy-entry^="grants:"]').evaluateAll(nodes => nodes.map(node => node.firstChild.textContent));
    const ruleNamed = page.getByRole('dialog').getByLabel('Rule name (optional)', {exact: true});
    const unnamed = (await (await request.get(api + '/package/policy')).json()).document;
    await rules.getByRole('button', {name: /^Edit Grant 1: /}).click();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'policy-field-name');
    await ruleNamed.fill('  Accès   Proxmox ');
    await capture('policy-rule-name-edit');
    await save();
    assert.deepEqual(await titles(), ['Accès Proxmox', 'Grant 2', 'Grant 3'], 'The reverse rule keeps its own title');
    await rules.getByRole('button', {name: /^Edit Grant 2: /}).click();
    await page.getByRole('dialog').getByLabel('Update the reverse rule too (Grant “Accès Proxmox”)', {exact: true}).waitFor();
    await ruleNamed.fill('Retour');
    await save();
    await page.getByRole('button', {name: 'Allow access', exact: true}).click();
    dialog = page.getByRole('dialog');
    await ruleNamed.fill('Photos');
    await dialog.getByLabel('Who can connect?', {exact: true}).selectOption('tag:policy-qa');
    await dialog.getByLabel('Which devices can they reach?', {exact: true}).selectOption({label: 'policy-nas'});
    await dialog.getByLabel('Which service or port?', {exact: true}).selectOption('tcp:443');
    await dialog.getByLabel('Also allow the reverse direction', {exact: true}).check();
    await save();
    assert.deepEqual(await titles(), ['Accès Proxmox', 'Retour', 'Grant 3', 'Photos', 'Photos (reverse)']);
    await capture('policy-rule-names', true);
    await rules.getByRole('button', {name: /^Remove Grant 3: /}).click();
    await page.getByRole('dialog').getByRole('button', {name: 'Remove from draft', exact: true}).click();
    assert.deepEqual(await titles(), ['Accès Proxmox', 'Retour', 'Photos', 'Photos (reverse)']);
    await page.getByRole('button', {name: 'Preview changes', exact: true}).click();
    await page.locator('#change-summary').getByText(/^Grant “Accès Proxmox” — sources: policy-laptop/).waitFor();
    await page.getByRole('button', {name: 'Confirm and apply', exact: true}).click();
    await page.getByRole('dialog').getByRole('button', {name: 'Apply policy', exact: true}).click();
    await page.getByText('Policy applied. The saved version is shown below.', {exact: true}).waitFor({timeout: 60000});
    await page.reload();
    await rules.getByText('Photos (reverse)', {exact: true}).waitFor();
    assert.deepEqual(await titles(), ['Accès Proxmox', 'Retour', 'Photos', 'Photos (reverse)']);
    assert.deepEqual(JSON.parse(readPolicy()).grants.slice(0, 2),
      [{...unnamed.grants[0], '#name': 'Accès Proxmox'}, {...unnamed.grants[1], '#name': 'Retour'}], 'Only the name is added to a rule');
    // An empty name brings the number back; restoring brings the names back.
    await rules.getByRole('button', {name: /^Edit Accès Proxmox: /}).click();
    await ruleNamed.fill('');
    await save();
    assert.deepEqual(await titles(), ['Grant 1', 'Retour', 'Photos', 'Photos (reverse)']);
    await page.getByRole('button', {name: 'Reload policy', exact: true}).click();
    await page.getByRole('dialog').getByRole('button', {name: 'Discard and reload', exact: true}).click();
    await rules.getByText('Accès Proxmox', {exact: true}).waitFor();
    for (const expected of [['Grant 1', 'Grant 2', 'Grant 3'], ['Accès Proxmox', 'Retour', 'Photos', 'Photos (reverse)'], ['Grant 1', 'Grant 2', 'Grant 3']]) {
      await page.getByRole('button', {name: 'Restore previous version', exact: true}).click();
      await page.getByRole('dialog').getByRole('button', {name: 'Restore previous version', exact: true}).click();
      await page.getByRole('dialog').waitFor({state: 'hidden', timeout: 60000});
      assert.deepEqual(await titles(), expected);
    }

    // OIDC references are URLs, not networks. Stub only the directory answers.
    const issuer = 'https://id.example.test/abc';
    await page.route('**/web/api/v1/user', route => route.fulfill({json: {users: [
      {id: '71', name: 'alice', email: 'alice@example.test', provider: 'oidc', providerId: issuer},
      {id: '72', name: 'bob', email: 'bob@example.test', provider: 'oidc', providerId: 'https://id.example.test/def'}]}}));
    await page.route('**/web/api/v1/node', route => route.fulfill({json: {nodes: [
      {id: '81', givenName: 'alice-v4', ipAddresses: ['100.64.0.81'], user: {id: '71'}, tags: []},
      {id: '82', givenName: 'bob-both', ipAddresses: ['100.64.1.82', 'fd7a:115c:a1e0::82'], user: {id: '72'}, tags: []}]}}));
    await page.reload();
    await ipv4List.getByText('(no current device)', {exact: false}).first().waitFor();
    const refused = /No VPN IPv6 address on: alice-v4/;
    for (const [target, expected] of [[issuer + '@', refused], ['alice@example.test', refused], ['alice@', refused], ['100.64.0.0/24', refused],
      ['bob@example.test', null], ['100.64.1.0/24', null], ['fd7a:115c:a1e0::/112', null]]) {
      await page.getByRole('button', {name: 'Turn off VPN IPv4', exact: true}).click();
      dialog = page.getByRole('dialog');
      await dialog.locator('.pkg-policy-advanced > summary').click();
      await dialog.getByLabel('Target selectors', {exact: true}).fill(target);
      await save();
      if (expected) {
        await dialog.getByText(expected).waitFor();
        await dialog.getByRole('button', {name: 'Cancel', exact: true}).click();
      } else {
        await dialog.waitFor({state: 'hidden'});
        await ipv4List.getByText('Machines concerned: bob-both', {exact: true}).last().waitFor();
      }
    }
    await page.unroute('**/web/api/v1/user');await page.unroute('**/web/api/v1/node');
    page.once('dialog', prompt => prompt.accept());

    // Rules saved apart for IPv4 and IPv6 are one line per machine.
    const replacePolicy = async text => {
      execFileSync('docker', ['exec', '-i', container, 'sh', '-c', 'cat > "$1"', 'write-policy', policyFile], {input: text});
      docker('restart', container);
      const deadline = Date.now() + 60000;
      while (true) {
        try {
          const response = await request.get(api + '/package/policy', {timeout: 1000});
          if (response.ok()) return await response.json();
        } catch (_) {}
        assert(Date.now() < deadline, 'Policy API did not recover after restart');
        await delay(250);
      }
    };
    const person = username + '@', split = JSON.stringify({
      hosts: {'nas-v4': nas.v4 + '/32', 'nas-v6': nas.v6 + '/128', 'demo-ha': '192.0.2.10/32'},
      grants: [
        {src: [person], dst: [nas.v4], ip: ['tcp:443', 'tcp:80']}, {src: [laptop.v4], dst: [nas.v4], ip: ['tcp:22']},
        {src: [person], dst: [nas.v6], ip: ['tcp:80', 'tcp:443']}, {src: [laptop.v6], dst: [nas.v6], ip: ['tcp:22']},
        {src: [nas.v4], dst: [laptop.v4], ip: ['tcp:22']}, {src: [nas.v6], dst: [laptop.v6], ip: ['tcp:22']},
        {src: [laptop.v4], dst: [person], ip: ['tcp:80']},
        {src: [person], dst: [laptop.v4], ip: ['tcp:5000']}, {src: [person], dst: [laptop.v6], ip: ['tcp:5001']},
        {src: [person], dst: ['nas-v4'], ip: ['tcp:9000']}, {src: [person], dst: ['nas-v6'], ip: ['tcp:9000']},
        {src: [person, laptop.v4], dst: [nas.v4], ip: ['tcp:7000']}, {src: [person], dst: [nas.v6], ip: ['tcp:7000']}],
      acls: [
        {action: 'accept', src: [person], dst: [nas.v4 + ':445']}, {action: 'accept', src: [person], dst: [`[${nas.v6}]:445`]},
        {action: 'accept', src: [laptop.v4], dst: [nas.v4 + ':53']}, {action: 'accept', proto: 'udp', src: [laptop.v6], dst: [`[${nas.v6}]:53`]}]
    }, null, 1) + '\n';
    await replacePolicy(split);
    await page.reload();
    await rules.getByRole('heading', {name: 'Grants 1 and 3', exact: true}).waitFor();
    assert.deepEqual(await rules.getByRole('heading', {name: /^(Grant|ACL)/}).allInnerTexts(),
      ['Grants 1 and 3', 'Grants 2 and 4', 'Grants 5 and 6', 'Grant 7', 'Grant 8', 'Grant 9', 'Grants 10 and 11', 'Grant 12', 'Grant 13', 'ACLs 1 and 2', 'ACL 3', 'ACL 4'],
      'Only rules that differ by IP version alone may share a line');
    const card = name => rules.locator('.pkg-policy-item').filter({has: page.getByRole('heading', {name: new RegExp('^' + name + '( Not applied yet)?$')})});
    for (const name of ['Grants 1 and 3', 'Grants 2 and 4', 'Grants 10 and 11', 'ACLs 1 and 2']) {
      assert.equal(await card(name).locator('.pkg-policy-partial').count(), 0, name + ' covers both addresses');
      assert.equal(await card(name).getByRole('button', {name: /^Also cover/}).count(), 0);
    }
    await card('Grants 10 and 11').getByText('policy-nas (alias nas-v4, nas-v6)', {exact: false}).waitFor();
    assert.deepEqual(await card('Grant 7').locator('.pkg-policy-partial').allInnerTexts(), ['IPv4 only']);
    assert.deepEqual(await card('Grant 9').locator('.pkg-policy-partial').allInnerTexts(), ['IPv6 only']);
    await page.getByText('Showing the saved policy. No changes pending.', {exact: true}).waitFor();
    assert.equal(readPolicy(), split, 'Showing rules together must not rewrite them');
    assert(await page.getByRole('button', {name: 'Preview changes', exact: true}).isDisabled());
    await capture('policy-one-line', true);
    // The devices page names both rules on one line too.
    await page.getByRole('link', {name: 'Devices', exact: true}).click();
    const entry = page.locator(`.pkg-entry[data-node-id="${nas.id}"]`);
    await entry.waitFor();assert.equal(await page.locator('.pkg-entry').count(), 2, 'One row per machine');
    await entry.locator('summary').click();await entry.getByRole('button', {name: 'Delete machine', exact: true}).click();
    await page.getByRole('dialog').getByText('Grants 2 and 4 (policy-laptop → policy-nas, tcp:22)', {exact: true}).waitFor();
    await page.getByRole('dialog').getByRole('button', {name: 'Cancel', exact: true}).click();
    await page.getByRole('link', {name: 'Access policy', exact: true}).click();
    // The picker offers a machine once, not again through its named addresses.
    await page.getByRole('button', {name: 'Allow access', exact: true}).click();
    dialog = page.getByRole('dialog');
    const offered = await dialog.locator('#policy-field-pick-dst option').allInnerTexts();
    assert.equal(offered.filter(text => /nas/.test(text)).length, 1, offered.join(', '));assert(offered.includes('demo-ha'));
    await dialog.getByRole('button', {name: 'Cancel', exact: true}).click();
    // Adding the other address, then changing a pair and its reverse pair.
    await card('Grant 7').getByRole('button', {name: /^Also cover IPv6: Grant 7/}).click();
    await card('Grant 7').getByText('Not applied yet', {exact: true}).waitFor();
    assert.equal(await card('Grant 7').locator('.pkg-policy-partial').count(), 0);
    assert.equal(await page.evaluate(() => document.activeElement.dataset.policyEntry), 'grants:6');
    await card('Grants 2 and 4').getByRole('button', {name: /^Edit Grants 2 and 4: policy-laptop → policy-nas/}).click();
    dialog = page.getByRole('dialog');
    await dialog.getByText(/^Grants 2 and 4 are the same rule, split by IP version/).waitFor();
    assert.deepEqual(await dialog.locator('.pkg-policy-selected li > span').allInnerTexts(), ['policy-laptop', 'policy-nas', 'SSH port (TCP 22)']);
    assert(await dialog.getByLabel('Update the reverse rule too (Grants 5 and 6)', {exact: true}).isChecked());
    await dialog.getByRole('button', {name: 'Remove SSH port (TCP 22)', exact: true}).click();
    await dialog.getByLabel('Which service or port?', {exact: true}).selectOption('tcp:8123');
    await capture('policy-one-line-edit');
    await save();await dialog.waitFor({state: 'hidden'});
    assert.equal(await page.evaluate(() => document.activeElement.dataset.policyEntry), 'grants:1');
    await rules.getByRole('button', {name: 'Remove ACLs 1 and 2: ' + person + ' → policy-nas, port 445', exact: true}).click();
    await page.getByRole('dialog').getByText(/split by IP version, and are removed together/).waitFor();
    await page.getByRole('dialog').getByRole('button', {name: 'Remove from draft', exact: true}).click();
    await page.getByRole('dialog').waitFor({state: 'hidden'});
    await page.getByRole('button', {name: 'Preview changes', exact: true}).click();
    await page.getByRole('heading', {name: 'Review policy changes', exact: true}).waitFor();
    await page.getByRole('button', {name: 'Confirm and apply', exact: true}).click();
    const [joinedReply] = await Promise.all([
      page.waitForResponse(response => response.url() === api + '/package/policy' && response.request().method() === 'PUT'),
      page.getByRole('dialog').getByRole('button', {name: 'Apply policy', exact: true}).click()
    ]);
    assert(joinedReply.ok(), await joinedReply.text());
    await page.getByRole('dialog').waitFor({state: 'hidden'});
    const before = JSON.parse(split), after = (await joinedReply.json()).document;
    assert.deepEqual(after.grants, [before.grants[0], {src: pair(laptop), dst: pair(nas), ip: ['tcp:8123']}, before.grants[2],
      {src: pair(nas), dst: pair(laptop), ip: ['tcp:8123']}, {src: pair(laptop), dst: [person], ip: ['tcp:80']}, ...before.grants.slice(7)]);
    assert.deepEqual(after.acls, before.acls.slice(2));assert.deepEqual(after.hosts, before.hosts);

    // Deleting a machine first takes its addresses out of the policy.
    const readNodes = async () => (await (await request.get(api + '/node')).json()).nodes;
    const readDocument = async () => (await (await request.get(api + '/package/policy')).json()).document;
    const names = (value, machine) => [machine.v4, machine.v6].some(address => JSON.stringify(value).includes(address));
    await replacePolicy(JSON.stringify({...after, tests: [{src: person, accept: [laptop.v4 + ':5000']}]}));
    const laptopEntry = page.locator(`.pkg-entry[data-node-id="${laptop.id}"]`), deletion = page.getByRole('dialog');
    const openDeletion = async () => {
      await page.goto(base + '/web/devices.html');await laptopEntry.locator('summary').click();
      await laptopEntry.getByRole('button', {name: 'Delete machine', exact: true}).click();await deletion.getByRole('checkbox').waitFor();
    };
    const confirmDeletion = () => deletion.getByRole('button', {name: 'Delete machine', exact: true}).click();
    await openDeletion();
    const alsoRemove = deletion.getByLabel('Also remove these access rules', {exact: true});
    assert(await alsoRemove.isChecked(), 'The cleanup is offered by default');
    await deletion.getByText('Policy test 1', {exact: false}).waitFor();
    await deletion.getByText('These settings also use this machine and are not changed:', {exact: true}).waitFor();
    await alsoRemove.uncheck();await deletion.getByText(/another machine may inherit the access/).waitFor();await alsoRemove.check();
    await confirmDeletion();
    await deletion.getByText(/could not be removed, so the machine was not deleted\. Headscale rejected the policy: test\(s\) failed/).waitFor({timeout: 60000});
    await capture('delete-machine-refused');
    assert((await readNodes()).some(node => node.id === laptop.id), 'A refused cleanup must keep the machine');
    assert.deepEqual((await readDocument()).grants, after.grants);
    await replacePolicy(JSON.stringify(after));
    await openDeletion();await capture('delete-machine-cleanup');
    await page.setViewportSize({width: 390, height: 844});await capture('delete-machine-cleanup-mobile');
    assert(await deletion.evaluate(node => node.scrollWidth <= node.clientWidth + 1), 'The dialog overflows on mobile');
    await page.setViewportSize({width: 1280, height: 900});
    const failDeletion = route => route.request().method() === 'DELETE' ? route.fulfill({status: 500, json: {message: 'Deletion failed on purpose'}}) : route.continue();
    await page.route('**/web/api/v1/node/*', failDeletion);await confirmDeletion();
    await deletion.getByText('The access rules were removed, but the machine is still there. Deletion failed on purpose', {exact: true}).waitFor({timeout: 60000});
    assert.equal(await alsoRemove.isVisible(), false, 'Removed rules are still offered');
    await page.unroute('**/web/api/v1/node/*', failDeletion);
    const cleaned = await readDocument();
    assert(!names(cleaned, laptop));assert.deepEqual(cleaned.hosts, after.hosts);
    assert.deepEqual(cleaned.grants, after.grants.filter(rule => !names(rule.dst, laptop) && !(names(rule.src, laptop) && !rule.src.includes(person)))
      .map(rule => ({...rule, src: rule.src.filter(value => !names(value, laptop))})));
    // Leaving the page between the two steps must not keep the machine.
    const cleanupPath = '**/web/api/v1/package/policy/remove-device', slowCleanup = async route => { await new Promise(done => setTimeout(done, 1500));await route.continue(); };
    await page.route(cleanupPath, slowCleanup);await confirmDeletion();
    await page.evaluate(() => document.querySelector('.pkg-sidebar a[href$="users.html"]').click());
    await page.waitForURL('**/web/users.html');
    await page.getByText('Machine deleted. Its access rules were removed.', {exact: true}).waitFor({timeout: 60000});
    assert(!(await readNodes()).some(node => node.id === laptop.id));await page.unroute(cleanupPath, slowCleanup);
    // The next machine receives the freed address, and no access with it.
    const newcomer = await request.post(api + '/user', {...write, data: {name: 'policy-newcomer'}});assert(newcomer.ok(), await newcomer.text());
    const code = 'hskey-authreq-' + crypto.randomBytes(12).toString('hex');
    assert((await request.post(api + '/debug/node', {...write, data: {user: 'policy-newcomer', name: 'policy-next', key: code}})).ok());
    const next = (await (await request.post(api + '/node/register?user=policy-newcomer&key=' + code, write)).json()).node;
    assert.deepEqual(next.ipAddresses, [laptop.v4, laptop.v6], 'Headscale gives the freed addresses again');
    const filter = docker('exec', container, 'curl', '-fsS', 'http://127.0.0.1:9090/debug/filter');
    assert(filter.includes(nas.v4), filter);assert(!names(filter, laptop), 'The next machine inherited access: ' + filter);

    // A machine removed outside the console leaves rules that name no machine.
    assert((await request.delete(api + '/node/' + nas.id, write)).ok());
    await page.goto(base + '/web/policy.html');
    await rules.getByText(nas.v4 + ' (no current device)', {exact: false}).first().waitFor();
    await rules.getByText(nas.v4 + ' (alias nas-v4, no current device)', {exact: false}).first().waitFor();
    await capture('policy-no-current-device');
    const orphans = rules.getByText('no current device', {exact: false});
    await page.route('**/web/api/v1/node', route => route.fulfill({status: 500, json: {message: 'unavailable'}}));
    await page.reload();await page.waitForLoadState('networkidle');await rules.getByText(nas.v4, {exact: false}).first().waitFor();
    assert.equal(await orphans.count(), 0, 'Nothing is known about machines without their list');
    await page.unroute('**/web/api/v1/node');
    // While IPv6 is off, the saved IPv6 address still belongs to its machine.
    await page.route('**/web/api/v1/node', route => route.fulfill({json: {nodes: [{id: '81', machineKey: 'mkey:81', givenName: 'kept', ipAddresses: [nas.v4]}]}}));
    await page.route('**/web/api/v1/package/policy', async route => {
      const response = await route.fetch();await route.fulfill({response, json: {...await response.json(), savedIpv6: [{id: '81', machineKey: 'mkey:81', ipv6: nas.v6}]}});
    });
    await page.reload();await rules.getByText('kept', {exact: false}).first().waitFor();
    assert.equal(await orphans.count(), 0, 'A saved address was reported as unused');
    await page.unroute('**/web/api/v1/node');await page.unroute('**/web/api/v1/package/policy');

    // Headscale accepts case variants. A broad legacy rule must not disappear
    // from the editor or be mistaken for the implicit default.
    const legacy = await replacePolicy('{"ACLs":[{"Action":"accept","Src":["*"],"Dst":["*:*"]}]}\n');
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
    console.log('Policy browser smoke passed: navigation, group and grant, review, apply, restore, retained broad ACL, machine rules in both families, one line per machine, reverse rules, rule names, keyboard choices, draft markers, IPv4 choice, rules of deleted machines and mobile overflow.');
  } finally {
    if (browser) await browser.close();
    try { docker('rm', '-f', '-v', container); } catch (_) {}
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
