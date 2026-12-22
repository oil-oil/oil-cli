import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm, lstat, stat, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { pack, fixture, TOKEN, INACTIVE, EMAIL } from './fixture.js';
import { run } from '../src/cli.js';
import { apiBase } from '../src/client.js';
import { configPath, saveAuth, readAuth } from '../src/config.js';

async function buildSingleDirVideoPro(dir, version, marker = `v${version}`) {
  const src = path.join(dir, `src-${version}`);
  await mkdir(path.join(src, 'oil-video-pro', 'kit'), { recursive: true });
  await mkdir(path.join(src, 'oil-video-pro', 'styles', 'freeform-canvas'), { recursive: true });
  await writeFile(
    path.join(src, 'oil-video-pro', 'SKILL.md'),
    `---\nname: oil-video-pro\ndescription: Oil Video Pro\nmetadata:\n  version: "${version}"\n---\n# Oil Video Pro ${marker}\n`,
  );
  await writeFile(path.join(src, 'oil-video-pro', 'kit', 'oil.mjs'), `console.log(${JSON.stringify(marker)})\n`);
  await writeFile(path.join(src, 'oil-video-pro', 'styles', 'catalog.html'), `<html>${marker}</html>\n`);
  await writeFile(path.join(src, 'oil-video-pro', 'styles', 'freeform-canvas', 'VIDEO_STYLE.md'), `# ${marker}\n`);
  const archive = path.join(dir, `oil-video-pro-${version}.tar.gz`);
  await pack(archive, src, ['oil-video-pro']);
  const bytes = await readFile(archive);
  return { bytes, sha: createHash('sha256').update(bytes).digest('hex'), version };
}

async function createVideoMock(t, releasesByVersion, { latest = '9.0.0', entitledTokens = new Set([TOKEN]) } = {}) {
  const state = {
    latest,
    entitledTokens,
    requests: [],
    revoked: [],
    checkoutStatus: null,
    checkoutCreated: 0,
  };
  const server = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    let bodyText = '';
    for await (const chunk of req) bodyText += chunk;
    const token = req.headers.authorization?.replace(/^Bearer /, '');
    state.requests.push({ method: req.method, path: u.pathname, token, body: bodyText ? JSON.parse(bodyText) : null });
    const json = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (u.pathname === '/api/store/catalog') {
      return json(200, [{
        id: 'oil-video',
        name: 'Oil Video Pro',
        summary: '一次买断 · 永久更新',
        free: 'oil-video',
        paid: 'oil-video-pro',
        offer: ['lifetime'],
        prices: { lifetime: { amount: 9900, currency: 'cny', interval: null, interval_count: null } },
        products: [
          { name: 'Oil Video', skill: 'oil-video', install: 'npx skills add oil-oil/oil-video' },
          { name: 'Oil Video Pro', skill: 'oil-video-pro', amount: 9900, currency: 'cny' },
        ],
      }]);
    }
    if (u.pathname === '/api/store/versions') {
      const history = Object.keys(releasesByVersion).sort().reverse().map((v) => ({ version: v, published_at: '2026-12-23', notes: `v${v}` }));
      return json(200, { skills: { 'oil-video-pro': { latest: state.latest, published_at: '2026-12-23', history } } });
    }
    if (u.pathname === '/api/auth/me') {
      if (!token) return json(401, { error: 'unauthorized' });
      const active = state.entitledTokens.has(token);
      return json(200, {
        email: active ? 'video-owner@example.test' : 'video-free@example.test',
        subscriptions: active ? [{ skill: 'oil-video-pro', name: 'Oil Video Pro', plan: 'lifetime', status: 'lifetime', renews: null, ends: null }] : [],
      });
    }
    if (u.pathname === '/api/cli/logout' && req.method === 'POST') {
      state.revoked.push(token);
      return json(200, { ok: true });
    }
    if (u.pathname === '/api/store/checkout' && req.method === 'POST') {
      state.checkoutCreated += 1;
      const id = `cs_video_${state.checkoutCreated}`;
      return json(200, { id, url: `http://127.0.0.1:${port}/pay/${id}`, reused: false, amount: 9900, currency: 'cny' });
    }
    if (u.pathname === '/api/store/checkout/status') {
      return json(200, state.checkoutStatus || { status: 'open', order_status: 'open', paid: false, entitled: false });
    }
    if (u.pathname === '/api/store/download/oil-video-pro') {
      if (!token) return json(401, { error: 'unauthorized' });
      if (!state.entitledTokens.has(token)) return json(402, { error: 'inactive' });
      const reqVer = u.searchParams.get('version') || state.latest;
      const pkg = releasesByVersion[reqVer === 'latest' ? state.latest : reqVer];
      if (!pkg) return json(404, { error: 'no_release' });
      res.writeHead(200, { 'Content-Type': 'application/gzip', 'X-Skill-Version': pkg.version, 'X-Content-SHA256': pkg.sha });
      return res.end(pkg.bytes);
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  return { base: `http://127.0.0.1:${port}`, state };
}

async function runIsolated(argv, envOverrides = {}, runtime = {}) {
  const keys = ['HOME', 'XDG_CONFIG_HOME', 'OIL_API', 'OIL_VIDEO_API', 'OIL_TOKEN', 'OIL_VIDEO_TOKEN', 'CI'];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) {
    if (Object.hasOwn(envOverrides, k)) {
      if (envOverrides[k] === undefined) delete process.env[k];
      else process.env[k] = envOverrides[k];
    } else if (['OIL_API', 'OIL_VIDEO_API', 'OIL_TOKEN', 'OIL_VIDEO_TOKEN', 'CI'].includes(k)) {
      delete process.env[k];
    }
  }
  const origWrite = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  let stdout = '', stderr = '';
  process.stdout.write = (chunk) => { stdout += String(chunk); return true; };
  process.stderr.write = (chunk) => { stderr += String(chunk); return true; };
  try {
    const code = await run(argv, { interactive: false, openBrowser: async () => false, ...runtime });
    return { code, stdout, stderr };
  } finally {
    process.stdout.write = origWrite;
    process.stderr.write = origErr;
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

test('apiBase routes oil-video / oil-video-pro to video.oiloil.org and supports --site ui|video', () => {
  assert.equal(apiBase({}, 'oil-video-pro'), 'https://video.oiloil.org');
  assert.equal(apiBase({}, 'oil-video'), 'https://video.oiloil.org');
  assert.equal(apiBase({}, 'oil-ui-pro'), 'https://ui.oiloil.org');
  assert.equal(apiBase({}, null, 'video'), 'https://video.oiloil.org');
  assert.equal(apiBase({}, null, 'ui'), 'https://ui.oiloil.org');
  assert.equal(apiBase({ OIL_API: 'http://127.0.0.1:3135' }, 'oil-video-pro'), 'http://127.0.0.1:3135');
  assert.equal(
    apiBase({ OIL_API: 'http://127.0.0.1:3135', OIL_VIDEO_API: 'http://127.0.0.1:3136' }, 'oil-video-pro'),
    'http://127.0.0.1:3136',
  );
});

test('single-directory oil-video-pro: native install, status, update, update --path, multi-host symlinks, and external user styles untouched', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'oil-video-single-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const v900 = await buildSingleDirVideoPro(dir, '9.0.0', 'BUILD_900');
  const v901 = await buildSingleDirVideoPro(dir, '9.0.1', 'BUILD_901');
  const video = await createVideoMock(t, { '9.0.0': v900, '9.0.1': v901 }, { latest: '9.0.0' });

  await mkdir(path.join(dir, '.claude'), { recursive: true });
  await mkdir(path.join(dir, '.agents'), { recursive: true });
  // User custom style lives OUTSIDE the managed skill dir
  const userStyle = path.join(dir, '.local', 'share', 'oil-video', 'styles', 'my-brand', 'VIDEO_STYLE.md');
  await mkdir(path.dirname(userStyle), { recursive: true });
  await writeFile(userStyle, '# User custom style\n');

  const env = { HOME: dir, XDG_CONFIG_HOME: path.join(dir, 'cfg'), OIL_VIDEO_API: video.base, OIL_VIDEO_TOKEN: TOKEN };
  const inst = await runIsolated(['install', 'oil-video-pro', '--yes', '--json'], env);
  assert.equal(inst.code, 0, inst.stdout + inst.stderr);
  const claudeDir = path.join(dir, '.claude', 'skills', 'oil-video-pro');
  const agentsDir = path.join(dir, '.agents', 'skills', 'oil-video-pro');
  assert.ok((await stat(path.join(claudeDir, 'SKILL.md'))).isFile());
  assert.ok((await stat(path.join(claudeDir, 'styles', 'catalog.html'))).isFile());
  assert.ok((await lstat(agentsDir)).isSymbolicLink());

  // status reports 9.0.0 up to date
  const st = await runIsolated(['status', '--site', 'video', '--json'], env);
  assert.equal(st.code, 0, st.stdout);
  const stJson = JSON.parse(st.stdout.trim());
  assert.equal(stJson.installations[0].name, 'oil-video-pro');
  assert.equal(stJson.installations[0].current, '9.0.0');
  assert.equal(stJson.installations[0].update_available, false);

  // update to 9.0.1 upgrades atomically, preserves symlink, and never touches external user style
  video.state.latest = '9.0.1';
  const upd = await runIsolated(['update', 'oil-video-pro', '--yes', '--json'], env);
  assert.equal(upd.code, 0, upd.stdout + upd.stderr);
  const updJson = JSON.parse(upd.stdout.trim());
  assert.equal(updJson.status, 'updated');
  assert.equal(updJson.installations[0].previous, '9.0.0');
  assert.equal(updJson.installations[0].version, '9.0.1');
  assert.match(await readFile(path.join(claudeDir, 'styles', 'catalog.html'), 'utf8'), /BUILD_901/);
  assert.ok((await lstat(agentsDir)).isSymbolicLink());
  assert.equal(await readFile(userStyle, 'utf8'), '# User custom style\n');

  // update --path works natively
  const custom = path.join(dir, 'custom');
  video.state.latest = '9.0.0';
  assert.equal((await runIsolated(['install', 'oil-video-pro', '--to', custom, '--yes', '--json'], env)).code, 0);
  video.state.latest = '9.0.1';
  const updPath = await runIsolated(['update', 'oil-video-pro', '--path', path.join(custom, 'oil-video-pro'), '--yes', '--json'], env);
  assert.equal(updPath.code, 0, updPath.stdout + updPath.stderr);
  assert.equal(JSON.parse(updPath.stdout.trim()).status, 'updated');
});

test('separate video.json: concurrent UI + Video saveAuth never lose either, corrupt video.json never breaks UI, and OIL_TOKEN never leaks to Video', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'oil-video-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ui = await fixture(t);
  const v900 = await buildSingleDirVideoPro(dir, '9.0.0');
  const VIDEO_TOKEN = 'oil_VideoSeparate0123456789abcdefghijklmNOPQ';
  const video = await createVideoMock(t, { '9.0.0': v900 }, { entitledTokens: new Set([VIDEO_TOKEN]) });

  const cfgDir = path.join(dir, 'cfg');
  const env = { HOME: dir, XDG_CONFIG_HOME: cfgDir, OIL_API: ui.base, OIL_VIDEO_API: video.base };
  const uiFile = configPath(env, process.platform, ui.base);
  const videoFile = configPath(env, process.platform, video.base);
  assert.notEqual(uiFile, videoFile);
  assert.ok(uiFile.endsWith('config.json'));
  assert.ok(videoFile.endsWith('video.json'));

  // 1. Concurrent Promise.all saveAuth for UI and Video (10 rounds) -> BOTH always survive!
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const prevVideoApi = process.env.OIL_VIDEO_API;
  process.env.XDG_CONFIG_HOME = cfgDir;
  process.env.OIL_VIDEO_API = video.base;
  try {
    for (let i = 0; i < 10; i++) {
      await Promise.all([
        saveAuth(TOKEN, EMAIL, ui.base),
        saveAuth(VIDEO_TOKEN, 'video-owner@example.test', video.base),
      ]);
      assert.equal((await readAuth(ui.base))?.token, TOKEN);
      assert.equal((await readAuth(video.base))?.token, VIDEO_TOKEN);
    }
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevXdg;
    if (prevVideoApi === undefined) delete process.env.OIL_VIDEO_API; else process.env.OIL_VIDEO_API = prevVideoApi;
  }

  // 2. Corrupt video.json + logout --site video leaves Oil UI config.json 100% untouched!
  await writeFile(videoFile, '{"pending_device":"corrupt"}', { mode: 0o600 });
  const uiStatusStillWorks = await runIsolated(['status', '--json'], env);
  assert.equal(uiStatusStillWorks.code, 0, uiStatusStillWorks.stdout);
  assert.equal(JSON.parse(uiStatusStillWorks.stdout.trim()).account.email, EMAIL);

  const videoLogoutOnCorrupt = await runIsolated(['logout', '--site', 'video', '--json'], env);
  assert.equal(videoLogoutOnCorrupt.code, 0);
  await assert.rejects(access(videoFile), { code: 'ENOENT' });
  assert.deepEqual(JSON.parse(await readFile(uiFile, 'utf8')), { token: TOKEN, email: EMAIL, api: ui.base });

  // 3. Login Video again, default UI logout revokes ONLY UI and preserves Video
  assert.equal((await runIsolated(['login', '--site', 'video', '--token', VIDEO_TOKEN, '--json'], env)).code, 0);
  const uiLogout = await runIsolated(['logout', '--json'], env);
  assert.equal(uiLogout.code, 0);
  assert.equal(JSON.parse(uiLogout.stdout.trim()).revoked, true);
  assert.equal(video.state.revoked.length, 0);
  assert.equal(JSON.parse(await readFile(videoFile, 'utf8')).token, VIDEO_TOKEN);

  // 4. Logout --site video revokes Video token on Video server
  const videoLogout = await runIsolated(['logout', '--site', 'video', '--json'], env);
  assert.equal(videoLogout.code, 0);
  assert.equal(JSON.parse(videoLogout.stdout.trim()).revoked, true);
  assert.deepEqual(video.state.revoked, [VIDEO_TOKEN]);

  // 5. OIL_TOKEN (UI global env var) must NEVER leak to Video!
  video.state.requests.length = 0;
  const leakCheck = await runIsolated(
    ['install', 'oil-video-pro', '--to', path.join(dir, 'leak'), '--yes', '--json'],
    { ...env, CI: '1', OIL_TOKEN: TOKEN },
  );
  assert.equal(leakCheck.code, 3);
  assert.ok(video.state.requests.every((r) => r.token !== TOKEN));
  assert.match(leakCheck.stdout, /OIL_VIDEO_TOKEN/);

  // 6. manage --site video opens Video /account directly without 401
  const manageRes = await runIsolated(['manage', '--site', 'video', '--json'], env);
  assert.equal(manageRes.code, 0, manageRes.stdout);
  assert.equal(JSON.parse(manageRes.stdout.trim()).url, `${video.base}/account`);
});

test('Oil UI fulfillmentPending parity (exact reviewer repro) + Video explicit order_status=refunded + external free oil-video', async (t) => {
  // 1. Exact reviewer repro from pay-review.md: Oil UI paid=true, entitled=false on poll 1, entitled=true on poll 2 -> MUST SUCCEED!
  const ui = await fixture(t);
  Object.assign(ui.state, {
    checkoutStatusActiveAfter: 1,
    fulfillmentPending: true,
    checkoutActiveAfter: 2,
  });
  const uiRes = await ui.run(
    ['install', 'oil-ui-pro', '--to', 'codex', '--yes', '--json'],
    { OIL_TOKEN: INACTIVE },
    { browserDelay: 0 },
  );
  assert.equal(uiRes.code, 0, uiRes.stdout + uiRes.stderr);
  assert.equal(ui.state.checkoutStatusPolls, 2);

  // 2. Video explicit order_status='refunded' clears pending checkout in 0ms with payment_refunded
  const dir = await mkdtemp(path.join(tmpdir(), 'oil-video-refund-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const v900 = await buildSingleDirVideoPro(dir, '9.0.0');
  const video = await createVideoMock(t, { '9.0.0': v900 }, { entitledTokens: new Set() });
  const env = { HOME: dir, XDG_CONFIG_HOME: path.join(dir, 'cfg'), OIL_VIDEO_API: video.base, OIL_VIDEO_TOKEN: INACTIVE };
  let now = 1_000_000;
  const delays = [];
  const fakeClock = { now: () => now, sleep: async (ms) => { delays.push(ms); now += ms; } };

  const first = await runIsolated(['subscribe', 'oil-video-pro', '--json'], env, fakeClock);
  assert.equal(first.code, 3);
  assert.equal(video.state.checkoutCreated, 1);

  video.state.checkoutStatus = { status: 'complete', order_status: 'refunded', paid: true, entitled: false };
  delays.length = 0;
  const second = await runIsolated(['subscribe', 'oil-video-pro', '--json'], env, fakeClock);
  assert.equal(second.code, 3);
  assert.equal(delays.length, 0);
  assert.equal(JSON.parse(second.stdout.trim().split('\n').at(-1)).error, 'payment_refunded');

  video.state.checkoutStatus = { status: 'open', order_status: 'open', paid: false, entitled: false };
  const third = await runIsolated(['subscribe', 'oil-video-pro', '--json'], env, fakeClock);
  assert.equal(third.code, 3);
  assert.equal(video.state.checkoutCreated, 2);

  // 3. Free oil-video returns external_install with npx skills add oil-oil/oil-video
  const freeRes = await runIsolated(['install', 'oil-video', '--to', path.join(dir, 'free'), '--yes', '--json'], env);
  assert.equal(freeRes.code, 2);
  const freeJson = JSON.parse(freeRes.stdout.trim());
  assert.equal(freeJson.error, 'external_install');
  assert.equal(freeJson.install_command, 'npx skills add oil-oil/oil-video');
});
