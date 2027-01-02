// The console in French and English, against a real local Headscale.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const {chromium} = require('playwright');

const target = process.argv[2];
assert(target, 'Pass a local test image, or the URL of a disposable localhost fixture');
const container = 'headscale-language-browser-' + process.pid;
const docker = (...args) => execFileSync('docker', args, {encoding: 'utf8'}).trim();
const evidence = process.env.HEADSCALE_QA_DIR;
const PAGES = {users: 'Users', devices: 'Devices', keys: 'Connect a device', policy: 'Access policy', apps: 'App access', gateway: 'Tailscale gateway', settings: 'Settings', console: 'Separate console'};
const failures = [], escaped = new Set(), layout = new Map();

// Every text of the page, shown or not yet, that is still an English source text.
function englishTexts(data) {
  const plain = text => text.replace(/<\/?\d+\/?>/g, '').replace(/\s+/g, ' ').trim();
  const exact = new Set(), patterns = [];
  // A translation may quote the English label of another app, as in "says <1>Connected</1>".
  const quoted = new Set(Object.values(data.texts).flatMap(value => typeof value === 'string' ? Array.from(value.matchAll(/<(\d+)>([^<]+)<\/\1>/g), match => match[2]) : []));
  for (const [key, value] of [...Object.entries(data.texts), ...Object.entries(data.messages)]) {
    if (typeof value === 'string' ? value === key : value.other === key) continue;
    const text = plain(key), fixed = text.split(/\{\+?\w+\}/);
    if (fixed.length === 1) exact.add(text);
    // A few letters around a value could match a name or an address.
    else if (fixed.join('').replace(/\P{L}/gu, '').length > 7) patterns.push(new RegExp('^' + fixed.map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.+?') + '$', 's'));
  }
  const found = new Set(), check = text => { text = plain(text);if (text && (exact.has(text) || patterns.some(pattern => pattern.test(text)))) found.add(text); };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const text = walker.currentNode.data, parent = walker.currentNode.parentElement;
    if (!parent.closest('script, style') && !(quoted.has(text) && parent.matches('b, strong'))) check(text);
  }
  document.body.querySelectorAll('*').forEach(node => {
    if (node.children.length && node.textContent.length < 2000) check(node.textContent);
    for (const name of ['placeholder', 'title', 'aria-label', 'label', 'data-label']) if (node.hasAttribute(name)) check(node.getAttribute(name));
  });
  return [...found];
}

// A label must stay inside its button and the window; the page must not scroll sideways.
function layoutProblems() {
  const problems = [], range = document.createRange(), canvas = document.createElement('canvas').getContext('2d');
  if (document.documentElement.scrollWidth > innerWidth) problems.push('page is ' + document.documentElement.scrollWidth + ' px wide');
  const scope = document.querySelector('dialog[open]') || document.body;
  if (scope.scrollWidth > scope.clientWidth + 1) problems.push('content is wider than its ' + scope.tagName.toLowerCase());
  scope.querySelectorAll('button, a.pkg-button, nav a, .pkg-preference summary').forEach(node => {
    if (!node.checkVisibility()) return;
    range.selectNodeContents(node);const text = range.getBoundingClientRect(), box = node.getBoundingClientRect();
    if (text.left < box.left - 1 || text.right > box.right + 1 || text.top < box.top - 1 || text.bottom > box.bottom + 1 || box.left < -1 || box.right > innerWidth + 1) problems.push('clipped: ' + node.textContent);
  });
  scope.querySelectorAll('.pkg-brand').forEach(node => {
    range.selectNodeContents(node);const name = range.getBoundingClientRect(), choices = document.querySelector('.pkg-theme').getBoundingClientRect();
    if (name.bottom > choices.top) problems.push('the name runs under the theme and language menus');
  });
  scope.querySelectorAll('#language').forEach(node => {
    const style = getComputedStyle(node);canvas.font = style.font;
    const needed = Math.max(...Array.from(node.options, option => canvas.measureText(option.text).width)) + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    if (needed > node.clientWidth + 1) problems.push('clipped language selector: ' + Math.ceil(needed) + ' px in ' + node.clientWidth);
  });
  return problems;
}

(async () => {
  let base, browser;
  try {
    if (evidence) fs.mkdirSync(evidence, {recursive: true});
    if (target.startsWith('http')) {
      base = new URL(target).origin;
      assert(['127.0.0.1', 'localhost'].includes(new URL(base).hostname), 'Browser fixtures must be local');
    } else {
      const port = await new Promise(resolve => { const s = net.createServer();s.listen(0, '127.0.0.1', () => { const {port} = s.address();s.close(() => resolve(port)); }); });
      base = 'http://127.0.0.1:' + port;
      const args = ['run', '-d', '--name', container, '-p', `127.0.0.1:${port}:8080`, '-e', 'CLOUDRON_APP_ORIGIN=' + base,
        '-e', 'CLOUDRON_PROXY_IP=' + docker('network', 'inspect', 'bridge', '--format', '{{(index .IPAM.Config 0).Gateway}}')];
      if (process.env.CODEX_PROXY_CERT) args.push('-v', process.env.CODEX_PROXY_CERT + ':/run/cloud-proxy-ca.pem:ro', '-e', 'SSL_CERT_FILE=/run/cloud-proxy-ca.pem');
      docker(...args, target);
    }
    browser = await chromium.launch({headless: true});
    const open = async locale => {
      const context = await browser.newContext({locale, viewport: {width: 1366, height: 900}}), page = await context.newPage();
      page.setDefaultTimeout(20000);page.on('pageerror', error => failures.push(locale + ': ' + error.message));return page;
    };
    const page = await open('fr-FR'), request = page.context().request;
    for (const deadline = Date.now() + 90000; ;) {
      try { if ((await request.get(base + '/web/api/v1/user', {timeout: 1000})).ok()) break; } catch (_) {}
      assert(Date.now() < deadline, 'Packaged UI did not become ready');await new Promise(resolve => setTimeout(resolve, 250));
    }
    const visit = (on, name) => on.goto(base + '/web/' + name + '.html', {waitUntil: 'networkidle'});
    const speaks = async (on, code, heading) => {
      await on.locator(`html[lang="${code}"]:not(.pkg-translating)`).waitFor();
      await on.getByRole('heading', {level: 1, name: heading, exact: true}).waitFor();
      assert.equal(await on.title(), heading + ' · Headscale');
    };

    // English for English and for a language the console does not have.
    for (const locale of ['en-US', 'de-DE']) {
      const english = await open(locale);
      for (const [name, title] of Object.entries(PAGES)) { await visit(english, name);await speaks(english, 'en', title); }
      await english.context().close();
    }
    const served = await request.get(base + '/web/lang/fr.json');
    assert(served.ok() && /json/.test(served.headers()['content-type']), 'web/lang/fr.json is not served');
    const french = await served.json(), tr = text => { assert.equal(typeof french.texts[text], 'string', 'No French for: ' + text);return french.texts[text]; };

    // Without its file, the console still opens, in English.
    const broken = await open('fr-FR');await broken.route('**/web/lang/fr.json', route => route.abort());
    await visit(broken, 'users');await speaks(broken, 'en', 'Users');
    assert.equal(await broken.evaluate(() => getComputedStyle(document.body).visibility), 'visible');
    await broken.context().close();

    // Both selectors; the choice survives a reload and applies to the other pages.
    const chooser = await open('fr-FR'), menu = chooser.locator('.pkg-language'), setting = chooser.locator('#language');
    await visit(chooser, 'users');await speaks(chooser, 'fr', tr('Users'));
    for (const [select, value, code] of [[menu, 'en', 'en'], [setting, 'fr', 'fr'], [setting, 'en', 'en'], [menu, 'auto', 'fr'], [menu, 'en', 'en'], [setting, 'auto', 'fr']]) {
      await visit(chooser, 'settings');
      if (select === menu) { await menu.locator('summary').click();await menu.locator(`[data-value=${value}]`).click(); } else await select.selectOption(value);
      const say = text => code === 'fr' ? tr(text) : text;
      await speaks(chooser, code, say('Settings'));await chooser.reload();await speaks(chooser, code, say('Settings'));
      assert.deepEqual([await menu.locator('[aria-pressed=true]').getAttribute('data-value'), await setting.inputValue()], [value, value]);
      await visit(chooser, 'devices');await speaks(chooser, code, say('Devices'));
    }
    await chooser.context().close();

    // Something to show on every page.
    const send = async (method, url, data) => {
      const response = await request.fetch(base + '/web/api/v1/' + url, {method, headers: {'X-Headscale-UI': '1'}, data, timeout: 90000});
      assert(response.ok(), url + ': ' + await response.text());return response.json();
    };
    const user = (await send('POST', 'user', {name: 'camille'})).user;await send('POST', 'user', {name: 'zoe'});
    const nodes = [];
    for (const name of ['portable', 'nas', 'atelier']) {
      const key = 'hskey-authreq-' + crypto.randomBytes(12).toString('hex');
      await send('POST', 'debug/node', {user: user.name, name, key, routes: name === 'nas' ? ['10.9.0.0/24'] : []});
      nodes.push((await send('POST', 'node/register?user=' + user.name + '&key=' + key)).node);
    }
    for (const reusable of [true, false]) await send('POST', 'preauthkey', {user: user.id, reusable, ephemeral: reusable, expiration: new Date(Date.now() + 3600000).toISOString()});
    const {revision} = await send('GET', 'package/policy');
    const policy = {groups: {'group:bureau': ['camille@']}, grants: [{src: ['*'], dst: ['*'], ip: ['*']}], ssh: [{action: 'accept', src: ['group:bureau'], dst: ['autogroup:self'], users: ['autogroup:nonroot']}]};
    await send('PUT', 'package/policy', {revision, document: policy});

    const button = (text, scope = page) => scope.getByRole('button', {name: tr(text), exact: true}).first(), dialog = page.locator('dialog[open]');
    const inspect = async (name, widths = [1366, 768, 390, 320]) => {
      await page.waitForLoadState('networkidle');
      await page.evaluate(() => document.querySelectorAll('details').forEach(node => { node.open = true; }));
      for (const text of await page.evaluate(englishTexts, french)) escaped.add(name + ': ' + text);
      for (const width of widths) {
        await page.setViewportSize({width, height: 900});
        // On a phone, the menu is folded: check what it holds too, also behind a dialog.
        await page.evaluate(() => { const menu = document.querySelector('.pkg-menu-button');if (menu.checkVisibility() && menu.getAttribute('aria-expanded') !== 'true') menu.click(); });
        for (const problem of await page.evaluate(layoutProblems)) if (!layout.has(width + ' px: ' + problem)) layout.set(width + ' px: ' + problem, name);
        if (evidence) await page.screenshot({path: path.join(evidence, `fr-${name}-${width}.png`), fullPage: !await dialog.count()});
      }
      await page.setViewportSize({width: 1366, height: 900});
    };
    const inspectDialog = async (name, opener) => { await opener.click();await dialog.waitFor();await inspect(name, [1366, 320]); };
    const cancel = async (text = 'Cancel') => { await button(text, dialog).click();await dialog.waitFor({state: 'detached'}); };
    for (const [name, title] of Object.entries(PAGES)) {
      await visit(page, name);await speaks(page, 'fr', tr(title));
      if (name === 'gateway') await page.locator('#add-rule').click();
      if (name === 'keys') for (const system of ['ios', 'android', 'macos', 'windows', 'linux']) { await page.locator('#connect-platform').selectOption(system);await inspect('keys-' + system, [320]); }
      await inspect(name);
      if (name === 'users') {
        await inspectDialog('users-new', page.locator('#new-user'));await cancel();
        for (const text of ['Rename user', 'Delete user']) { await inspectDialog('users-' + text.split(' ')[0].toLowerCase(), page.locator('[data-user-id]', {hasText: 'zoe'}).getByRole('button', {name: tr(text), exact: true}));await cancel(); }
      } else if (name === 'devices') {
        for (const text of ['Rename machine', 'Edit tags', 'Expire machine', 'Delete machine']) { await inspectDialog('devices-' + text.split(' ')[0].toLowerCase(), button(text));await cancel(); }
        await inspectDialog('devices-user', button('Change user'));
        await button('Continue', dialog).click();await dialog.locator('pre').first().waitFor();await inspect('devices-user-command', [1366, 320]);await cancel();
        await page.locator('#message').filter({hasText: /./}).waitFor();await inspect('devices-user-cancelled', [320]);
      } else if (name === 'keys') {
        await page.locator('#user').selectOption(String(user.id));await inspect('keys-list', [390]);
        await inspectDialog('keys-created', page.locator('#create-key'));await cancel('Close');
      } else if (name === 'settings') {
        await page.locator('#relay-enabled').check();await inspectDialog('settings-relay', page.locator('#relay-save'));await cancel();
        await inspectDialog('settings-ip', page.locator('#ipv-change'));await cancel();
      } else if (name === 'apps') {
        // While it is off, the page asks only for the apps; the limits are shown before it is turned on.
        const main = page.locator('#apps-switch'), field = page.locator('#apps-domain'), app = page.locator('.pkg-access-app');
        await page.getByText(tr('Off'), {exact: true}).waitFor();assert.equal(await page.locator('#apps-who').isVisible(), false);
        await main.click();await page.getByText(tr('Add at least one app address'), {exact: true}).waitFor();
        await field.fill('not-an-address https://cloud.example.com/login');await field.press('Enter');
        assert.equal(await field.inputValue(), 'not-an-address');assert.equal(await app.locator('.pkg-entry-name').textContent(), 'cloud.example.com');
        await inspect('apps-refused', [320]);await field.fill('');
        await inspectDialog('apps-turn-on', main);
        assert(await dialog.locator('li').count() >= 3);await cancel();assert.equal(await main.isChecked(), false);
        await app.getByRole('button').click();assert.equal(await app.count(), 0);
        await page.locator('.pkg-access-more summary').first().click();
        // No Cloudron here to turn it on for real: the page reads it as on, the choices go to the server.
        const turnedOn = route => route.fetch().then(async response => {
          const json = await response.json();if (json.settings) { json.settings.enabled = true;json.status = {state: 'running', message: ''}; }
          await route.fulfill({response, json});
        });
        await page.route('**/api/v1/package/apps**', turnedOn);
        await page.getByRole('switch', {name: user.name, exact: true}).waitFor();
        await page.getByText(tr('Nobody has access yet. Choose users or devices below.'), {exact: true}).waitFor();
        assert.equal(await page.locator('#apps-who .pkg-switch:checked').count(), 0);
        // Devices are under their user, closed at first; a choice keeps the list open and the focus in place.
        const owner = page.locator(`#apps-users [data-user-id="${user.id}"]`), nas = owner.locator(`[data-node-id="${nodes[1].id}"]`), counted = count => tr('{count} of {total} with access').replace('{count}', count).replace('{total}', nodes.length);
        assert.equal(await nas.isVisible(), false);
        await page.getByRole('switch', {name: user.name, exact: true}).check();await owner.getByText(counted(3), {exact: true}).waitFor();
        await owner.getByRole('button', {name: tr('Devices of {name}').replace('{name}', user.name), exact: true}).click();
        await button('Block', nas).focus();await page.keyboard.press('Enter');await owner.getByText(counted(2), {exact: true}).waitFor();
        assert.equal(await nas.locator('[aria-pressed=true]').textContent(), tr('Block'));
        await page.waitForFunction(id => document.activeElement.closest('[data-node-id]')?.dataset.nodeId === id && document.activeElement.matches('.pkg-access-deny'), String(nodes[1].id));
        await inspect('apps-access', [1366, 320]);
        await page.locator('#apps-search').fill('atelier');assert.equal(await owner.locator('[data-node-id]:visible').count(), 1);await page.locator('#apps-search').fill('');
        await page.unroute('**/api/v1/package/apps**', turnedOn);
      } else if (name === 'gateway') {
        // A refusal of the server is shown in French.
        await page.locator('#allowed-sources').fill('not-an-address');
        const [refused] = await Promise.all([page.waitForResponse(r => r.url().endsWith('/package/gateway') && r.request().method() === 'PUT'), page.locator('#save').click()]);
        const reason = (await refused.json()).message;assert.equal(refused.ok(), false);
        assert(french.messages[reason] && french.messages[reason] !== reason, 'No French for the server message: ' + reason);
        await page.locator('#message.pkg-error').getByText(french.messages[reason], {exact: true}).waitFor();await inspect('gateway-error', [320]);
      } else if (name === 'policy') {
        for (const id of ['add-group', 'add-acl', 'add-ssh', 'add-ipv4-off']) { await inspectDialog('policy-' + id, page.locator('#' + id));await cancel(); }
        // A rule built from the French page is saved without any French word.
        await inspectDialog('policy-add-grant', page.locator('#add-grant'));
        await dialog.locator('#policy-field-name').fill('Office NAS');
        await dialog.locator('#policy-field-pick-src').selectOption('group:bureau');await dialog.locator('#policy-field-pick-dst').selectOption('machine:' + nodes[1].id);
        await dialog.locator('#policy-field-pick-ip').selectOption('tcp:443');await dialog.locator('#policy-field-reverse').check();
        await inspect('policy-rule-filled', [320]);await button('Save to draft', dialog).click();await dialog.waitFor({state: 'detached'});
        await inspectDialog('policy-discard', page.locator('#refresh-policy'));await cancel();
        await page.locator('#preview-policy').click();await page.locator('#policy-preview').waitFor();await inspect('policy-preview');
        await inspectDialog('policy-apply', page.locator('#apply-policy'));await button('Apply policy', dialog).click();
        await dialog.waitFor({state: 'detached', timeout: 90000});await inspect('policy-applied');
        const nas = nodes[1].ipAddresses;
        assert.deepEqual((await send('GET', 'package/policy')).document, {...policy, grants: [...policy.grants, {src: ['group:bureau'], dst: nas, ip: ['tcp:443'], '#name': 'Office NAS'}, {src: nas, dst: ['group:bureau'], ip: ['tcp:443'], '#name': 'Office NAS (sens inverse)'}]});
        await inspectDialog('policy-restore', page.locator('#restore-policy'));await cancel();
      }
    }
    assert.deepEqual({failures, english: [...escaped], layout: Array.from(layout, ([problem, name]) => problem + ' (first on ' + name + ')')}, {failures: [], english: [], layout: []});
    console.log('Language browser smoke passed: French on every page and in the dialogs, English otherwise or without the file, both selectors, server errors, saved policy, four widths.');
  } finally {
    if (browser) await browser.close();
    try { if (!target.startsWith('http')) docker('rm', '-f', '-v', container); } catch (_) {}
  }
})().catch(error => { console.error(error);process.exitCode = 1; });
