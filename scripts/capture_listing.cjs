#!/usr/bin/env node
// Screenshots of the shipped web console for the store listing and README.
//
//   node scripts/capture_listing.cjs [output directory] [--docs]
//
// The files in web/ are served unmodified. Only the HTTP API is replaced, with
// the fixture below, whose shapes follow Headscale 0.29 as returned by
// ui-api-proxy.py. No style or markup is injected: every state is reached
// through the controls of the console. --docs also refreshes docs/screenshots
// and the untracked captures that scripts/render_banners.cjs crops.
'use strict';
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const WEB = path.join(ROOT, 'web');
const ORIGIN = 'https://headscale.example.com';
const NOW = Date.parse('2026-12-15T10:00:00Z');
const MINUTE = 60 * 1000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const NO_DATE = '0001-01-01T00:00:00Z';
const ago = ms => new Date(NOW - ms).toISOString();
const fakeKey = (prefix, seed) => prefix + ':' + String(seed).padStart(2, '0').repeat(32);

// ---------------------------------------------------------------- fixture

const users = [['1', 'alex', 210], ['2', 'camille', 208], ['3', 'infra', 207], ['4', 'noor', 96]].map(([id, name, age]) => ({
  id, name, createdAt: ago(age * DAY + 3 * HOUR), displayName: '', email: name + '@example.com',
  providerId: '', provider: '', profilePicUrl: ''
}));
// Headscale reports every tagged node under this built-in user.
const TAGGED = {id: '2147455555', name: 'tagged-devices', createdAt: NO_DATE, displayName: 'Tagged Devices',
  email: '', providerId: '', provider: '', profilePicUrl: ''};

function machine(id, name, owner, ageDays, options = {}) {
  const available = options.available || [], approved = options.approved || [];
  return {
    id: String(id), machineKey: fakeKey('mkey', id), nodeKey: fakeKey('nodekey', id), discoKey: fakeKey('discokey', id),
    ipAddresses: ['100.64.0.' + id, 'fd7a:115c:a1e0::' + id.toString(16)], name,
    user: options.tags ? TAGGED : users.find(user => user.name === owner),
    lastSeen: ago(options.offlineFor || MINUTE), expiry: NO_DATE, preAuthKey: options.key || null,
    createdAt: ago(ageDays * DAY + id * 7 * MINUTE),
    registerMethod: options.key ? 'REGISTER_METHOD_AUTH_KEY' : 'REGISTER_METHOD_CLI',
    givenName: name, online: !options.offlineFor, approvedRoutes: approved, availableRoutes: available,
    subnetRoutes: options.offlineFor ? [] : approved.filter(route => available.includes(route)), tags: options.tags || []
  };
}

function enrollmentKey(id, owner, ageDays, lifetimeDays, options = {}) {
  return {user: users.find(user => user.name === owner), id: String(id), key: 'hskey-auth-example' + id + '-***',
    reusable: false, ephemeral: false, used: false, expiration: ago((ageDays - lifetimeDays) * DAY), createdAt: ago(ageDays * DAY), aclTags: [], ...options};
}
// The gateway enrols itself with a one-hour key.
const gatewayKey = enrollmentKey(1, 'infra', 60, 1 / 24, {used: true});
const preAuthKeys = [
  gatewayKey,
  enrollmentKey(2, 'camille', 40, 7, {used: true}),
  enrollmentKey(3, 'alex', 2, 7),
  enrollmentKey(4, 'infra', 5, 90, {reusable: true}),
  enrollmentKey(5, 'alex', 1, 30, {reusable: true, ephemeral: true})
];

const nodes = [
  machine(1, 'office-laptop', 'alex', 209),
  machine(2, 'nas', 'infra', 206, {available: ['192.168.10.0/24', '192.168.20.0/24'], approved: ['192.168.10.0/24']}),
  machine(3, 'home-assistant', 'infra', 205),
  machine(4, 'pixel-phone', 'alex', 204),
  machine(5, 'macbook', 'camille', 203),
  machine(6, 'iphone', 'camille', 203),
  machine(7, 'build-server', 'infra', 180, {tags: ['tag:server']}),
  machine(8, 'living-room-tv', 'alex', 180),
  machine(9, 'backup-server', 'infra', 150, {tags: ['tag:server'], offlineFor: 9 * HOUR}),
  machine(10, 'workstation', 'alex', 121),
  machine(11, 'design-laptop', 'noor', 95),
  machine(12, 'android-phone', 'noor', 94),
  machine(13, 'headscale-gateway-private', 'infra', 60, {key: gatewayKey}),
  machine(14, 'travel-tablet', 'camille', 39, {offlineFor: 3 * DAY + 2 * HOUR})
];
const address = name => nodes.find(node => node.name === name).ipAddresses[0];
const nodeId = name => nodes.find(node => node.name === name).id;
// ui-api-proxy.py sorts the node list by user name, then by machine name.
const by = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sortedNodes = nodes.slice().sort((a, b) => by(a.user.name, b.user.name) || by(a.name, b.name));

const policyDocument = {
  groups: {'group:family': ['alex@', 'camille@'], 'group:operations': ['alex@', 'noor@']},
  tagOwners: {'tag:server': ['group:operations']},
  hosts: {'home-assistant': address('home-assistant') + '/32', nas: address('nas') + '/32'},
  grants: [
    {src: ['group:family'], dst: ['home-assistant'], ip: ['tcp:8123']},
    {src: ['group:operations'], dst: ['tag:server'], ip: ['tcp:22', 'tcp:443']},
    {src: ['group:family', 'group:operations'], dst: ['nas'], ip: ['tcp:443', 'tcp:445']},
    // Lets the gateway node reach the two services that it publishes.
    {src: ['infra@'], dst: ['home-assistant', 'nas'], ip: ['tcp:445', 'tcp:8123']}
  ],
  ssh: [{action: 'check', src: ['alex@'], dst: ['tag:server'], users: ['root'], checkPeriod: '12h'}]
};

const gateway = {
  settings: {
    enabled: true, headscaleUserId: users.find(user => user.name === 'infra').id, sourceMode: 'restricted',
    allowedSources: ['100.101.12.34/32', '100.101.12.35/32'], maxConnections: 16, maxBytesPerSecond: 12500000, idleTimeoutSeconds: 900,
    rules: [
      {nodeId: nodeId('nas'), targetIp: address('nas'), targetPort: 445, listenPort: 1445},
      {nodeId: nodeId('home-assistant'), targetIp: address('home-assistant'), targetPort: 8123, listenPort: 8123}
    ]
  },
  hasOfficialKey: true,
  // State and message as written by gateway/main.go once both networks are up.
  status: {
    state: 'running', message: 'Gateway connected; only configured TCP services are exposed',
    officialIps: ['100.101.12.60', 'fd7a:115c:a1e0::6501:c3c'],
    headscaleIps: nodes.find(node => node.name === 'headscale-gateway-private').ipAddresses,
    activeConnections: 2, acceptedConnections: 148, deniedConnections: 0, transferredBytes: 734003200
  }
};

// App access, with the state and message written by gateway/apps.go: two users are on, one device is blocked
// and one was added after its user was turned on.
const appUsers = ['alex', 'camille'], appChoices = {'living-room-tv': 'deny', 'design-laptop': 'allow'}, appWaiting = ['travel-tablet'];
const appAccess = {
  available: true, problem: '', ruleNeeded: false, groupsReadable: true,
  settings: {enabled: true, headscaleUserId: users.find(user => user.name === 'infra').id,
    domains: ['cloud.example.com', 'photos.example.com', 'wiki.example.com'], resolver: ''},
  status: {state: 'running', message: 'Only the listed apps are reachable, by the chosen devices'},
  groups: Object.entries(policyDocument.groups).map(([id, members]) => ({id, name: id.replace('group:', ''), on: false, exists: true,
    members: members.map(member => member.replace('@', ''))})),
  users: users.map(user => ({id: user.id, name: user.name, on: appUsers.includes(user.name),
    devices: nodes.filter(node => node.user === user).length})),
  devices: nodes.map(node => {
    const tagged = node.tags.length > 0, choice = appChoices[node.name] || 'auto', given = !tagged && appUsers.includes(node.user.name);
    const waiting = given && appWaiting.includes(node.name), inherited = given && !waiting;
    return {id: node.id, name: node.name, user: tagged ? '' : node.user.name, userId: tagged ? '' : node.user.id, tagged, choice, inherited,
      waiting, access: choice === 'allow' || choice === 'auto' && inherited, online: node.online};
  }).sort((a, b) => by(a.user, b.user) || by(a.name, b.name))
};

function packageInfo() {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'CloudronManifest.json'), 'utf8'));
  const ui = /HEADSCALE_UI_VERSION=(\S+)/.exec(fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8'));
  if (!ui) throw new Error('HEADSCALE_UI_VERSION is missing from the Dockerfile');
  return {version: manifest.version, headscaleVersion: manifest.upstreamVersion, upstreamUiVersion: ui[1],
    coordinationOrigin: ORIGIN, consoleSeparated: false};
}

function apiResponse(method, url) {
  if (method !== 'GET') return null; // Captures never save anything.
  switch (url.pathname.replace('/web/api/v1/', '')) {
    case 'user': return {users};
    case 'node': return {nodes: sortedNodes};
    case 'preauthkey': {
      const user = url.searchParams.get('user');
      return {preAuthKeys: preAuthKeys.filter(key => !user || key.user.id === user)};
    }
    case 'package/info': return packageInfo();
    case 'package/gateway': return gateway;
    case 'package/apps': return appAccess;
    case 'package/policy': return {document: policyDocument, revision: 'e3'.repeat(32), rollbackAvailable: true, implicitAllowAll: false};
    case 'package/relay': return {editable: true, revision: 'b4'.repeat(32), enabled: false, running: false, ipv4: '', ipv6: '', publicRelays: true,
      verifyClients: true, otherMaps: 0, stunPort: 3479, regionId: 999, stunUnreached: null};
    case 'package/ip-versions': return {editable: true, revision: 'a7'.repeat(32), ipv6: true, devices: nodes.length, leftover: 0,
      blocking: [], mentions: [], saved: null, notice: null};
    case 'package/routes': return {nodes: sortedNodes.map(node => ({id: node.id, name: node.givenName, availableRoutes: node.availableRoutes,
      approvedRoutes: node.approvedRoutes, subnetRoutes: node.subnetRoutes, revision: node.id.padStart(2, '0').repeat(32)}))};
    default: return null;
  }
}

// ----------------------------------------------------------------- server

const TYPES = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.woff2': 'font/woff2'};

function serve() {
  const server = http.createServer((request, response) => {
    const name = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    const file = path.join(WEB, name.slice('/web/'.length));
    if (!name.startsWith('/web/') || !file.startsWith(WEB + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream'});
    fs.createReadStream(file).pipe(response);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

// --------------------------------------------------------------- captures

const DESKTOP = {width: 1366, height: 900}, PHONE = {width: 390, height: 844};
const connect = platform => async page => {
  await page.getByLabel('Device', {exact: true}).selectOption(platform);
  await page.locator('#connect-steps').waitFor();
};

const openAppUsers = async page => {
  for (const name of appUsers) await page.getByRole('button', {name: 'Devices of ' + name, exact: true}).click();
  await page.evaluate(() => window.scrollTo(0, 0));
};

// fit: enlarge the viewport to the document, so that the sidebar reaches the bottom.
const SHOTS = [
  {name: 'devices', view: 'devices', docs: 'devices.png'},
  {name: 'devices-dark', view: 'devices', dark: true, docs: 'devices-dark.png'},
  {name: 'devices-all', view: 'devices', fit: true},
  {name: 'device-details', view: 'devices', fit: true, async steps(page) {
    await page.getByLabel('User', {exact: true}).selectOption({label: 'infra'});
    await page.locator(`[data-node-id="${nodeId('nas')}"] > summary`).click();
    await page.getByRole('heading', {name: 'Subnet routes', exact: true}).waitFor();
  }},
  {name: 'connect-device-iphone', view: 'keys', fit: true, steps: connect('ios'), docs: 'connect-device.png'},
  {name: 'connect-device-linux', view: 'keys', fit: true, steps: connect('linux')},
  {name: 'connect-device-windows', view: 'keys', fit: true, steps: connect('windows')},
  {name: 'users', view: 'users', fit: true, async steps(page) {
    await page.locator(`[data-user-id="${users[0].id}"] > summary`).click();
    await page.getByRole('heading', {name: 'Active enrollment keys', exact: true}).waitFor();
  }},
  {name: 'access-policy-status', view: 'policy'},
  {name: 'access-policy', view: 'policy', viewport: {width: 1366, height: 1048}, docs: 'access-policy.png', async steps(page) {
    await page.locator('.pkg-policy-nav').getByRole('link', {name: 'Access', exact: true}).click();
  }},
  {name: 'access-policy-full', view: 'policy', fit: true},
  {name: 'ssh-access', view: 'policy', docs: 'ssh-access.png', async steps(page) {
    await page.locator('.pkg-policy-nav').getByRole('link', {name: 'Tailscale SSH', exact: true}).click();
    await page.getByRole('button', {name: 'Allow SSH access', exact: true}).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Who can connect?', {exact: true}).selectOption('group:operations');
    await dialog.getByLabel('Which devices can they reach?', {exact: true}).selectOption('tag:server');
    await dialog.getByLabel('Which system accounts?', {exact: true}).selectOption('autogroup:nonroot');
    await dialog.getByRole('heading', {name: 'Allow SSH access', exact: true}).click();
  }},
  {name: 'app-access', view: 'apps', viewport: {width: 1366, height: 1190}, docs: 'app-access.png', async steps(page) {
    await page.locator('#apps-state').getByText('On', {exact: true}).waitFor();
    await openAppUsers(page);
  }},
  {name: 'gateway', view: 'gateway', fit: true, async steps(page) {
    await page.locator('#connection-status').getByText('running', {exact: true}).waitFor();
  }},
  {name: 'settings', view: 'settings', async steps(page) {
    await page.getByText('Address and versions').click();
    await page.getByText('Connected', {exact: true}).waitFor();
  }},
  {name: 'mobile-devices', view: 'devices', viewport: {width: 390, height: 1000}},
  {name: 'mobile-app-access', view: 'apps', viewport: PHONE, fit: true, steps: openAppUsers},
  {name: 'mobile-connect-device', view: 'keys', viewport: PHONE, steps: connect('ios')},
  {name: 'mobile-connect-device-full', view: 'keys', viewport: PHONE, fit: true, steps: connect('ios')}
];

async function capture(browser, base, shot, output) {
  const viewport = shot.viewport || DESKTOP, problems = [];
  const context = await browser.newContext({viewport, deviceScaleFactor: 2, locale: 'en-US', timezoneId: 'UTC', reducedMotion: 'reduce'});
  try {
    const page = await context.newPage();
    await page.clock.setFixedTime(NOW);
    page.on('pageerror', error => problems.push(error.message));
    page.on('console', entry => { if (entry.type() === 'error') problems.push(entry.text()); });
    // start-up writes this file in the packaged app (ui-init.sh).
    await page.route('**/web/config.js', route => route.fulfill({contentType: 'text/javascript',
      body: "localStorage.setItem('headscaleURL', window.location.origin + '/web');localStorage.removeItem('headscaleAPIKey');"}));
    await page.route('**/web/api/v1/**', route => {
      const request = route.request(), body = apiResponse(request.method(), new URL(request.url()));
      if (!body) problems.push('No fixture for ' + request.method() + ' ' + request.url());
      return route.fulfill(body ? {json: body} : {status: 501, json: {message: 'No fixture'}});
    });

    await page.goto(`${base}/web/${shot.view}.html`, {waitUntil: 'networkidle'});
    await page.locator('footer[aria-label="Versions"]').getByText('Package').waitFor();
    if (shot.dark) { await page.locator('.pkg-theme summary').click();await page.locator('.pkg-theme [data-value=dark]').click(); }
    if (shot.steps) await shot.steps(page);
    if (shot.fit) {
      const height = await page.evaluate(() => document.documentElement.scrollHeight);
      await page.setViewportSize({width: viewport.width, height: Math.max(height, viewport.height)});
    }
    await page.mouse.move(0, 0);
    await page.evaluate(() => document.fonts.ready);
    if (await page.locator('.pkg-error:visible').count()) problems.push('An error notice is visible');
    if (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)) problems.push('The page overflows horizontally');
    if (problems.length) throw new Error(shot.name + ': ' + problems.join('; '));

    const file = path.join(output, shot.name + '.png');
    await page.screenshot({path: file, animations: 'disabled'});
    const png = fs.readFileSync(file);
    console.log(`${file}  ${png.readUInt32BE(16)}x${png.readUInt32BE(20)}  ${Math.round(png.length / 1024)} KB`);
    return file;
  } finally {
    await context.close();
  }
}

async function main() {
  const args = process.argv.slice(2), docs = args.includes('--docs');
  const output = path.resolve(args.find(arg => !arg.startsWith('--')) || path.join(os.tmpdir(), 'headscale-listing'));
  const captures = path.join(ROOT, 'docs', 'listing', 'captures');
  for (const folder of docs ? [output, captures] : [output]) fs.mkdirSync(folder, {recursive: true});
  const {chromium} = require('playwright');
  const server = await serve();
  let browser;
  try {
    browser = await chromium.launch();
    for (const shot of SHOTS) {
      const file = await capture(browser, `http://127.0.0.1:${server.address().port}`, shot, output);
      if (docs && shot.docs) fs.copyFileSync(file, path.join(ROOT, 'docs', 'screenshots', shot.docs));
      if (docs) fs.copyFileSync(file, path.join(captures, shot.name + '.png'));
    }
  } finally {
    if (browser) await browser.close();
    server.close();
  }
}

module.exports = {users, nodes: sortedNodes, preAuthKeys, policyDocument, gateway, packageInfo};
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
