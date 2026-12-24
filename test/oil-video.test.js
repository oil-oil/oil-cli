import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm, lstat, stat, access, readdir, rename, symlink } from 'node:fs/promises';
import { execFileSync, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { pack, fixture, TOKEN, INACTIVE, EMAIL } from './fixture.js';
import { run } from '../src/cli.js';
import { apiBase } from '../src/client.js';
import { configPath, saveAuth, readAuth } from '../src/config.js';
import { replaceAll } from '../src/install.js';
import { retryLocked } from '../src/platform.js';

// Windows 用 USERPROFILE 和 APPDATA，macOS / Linux 用 HOME 和 XDG_CONFIG_HOME；都要指向临时目录，
// 否则 Windows 上会读写真实用户目录。
const isolatedHome = (dir) => ({ HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: path.join(dir, 'cfg'), APPDATA: path.join(dir, 'cfg'), CODEX_HOME: '' });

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
  const keys = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'APPDATA', 'CODEX_HOME', 'OIL_API', 'OIL_VIDEO_API', 'OIL_TOKEN', 'OIL_VIDEO_TOKEN', 'CI'];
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
  assert.equal(apiBase({ OIL_API: 'http://127.0.0.1:3135' }, 'oil-video-pro'), 'https://video.oiloil.org');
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

  const env = { ...isolatedHome(dir), OIL_VIDEO_API: video.base, OIL_VIDEO_TOKEN: TOKEN };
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

  const env = { ...isolatedHome(dir), OIL_API: ui.base, OIL_VIDEO_API: video.base };
  const uiFile = configPath(env, process.platform, ui.base);
  const videoFile = configPath(env, process.platform, video.base);
  assert.notEqual(uiFile, videoFile);
  assert.ok(uiFile.endsWith('config.json'));
  assert.ok(videoFile.endsWith('video.json'));

  // 1. Concurrent Promise.all saveAuth for UI and Video (10 rounds) -> BOTH always survive!
  const overrides = { XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, APPDATA: env.APPDATA, OIL_VIDEO_API: video.base };
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides);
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
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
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
  const env = { ...isolatedHome(dir), OIL_VIDEO_API: video.base, OIL_VIDEO_TOKEN: INACTIVE };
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

// 以下对应第三轮复查：免费版升级、改过的文件、强制中断、免费版扫描。
async function installedVideo(t, { targets = ['agents'] } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'oil-video-keep-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const releases = { '9.0.0': await buildSingleDirVideoPro(dir, '9.0.0', 'BUILD_900'), '9.0.1': await buildSingleDirVideoPro(dir, '9.0.1', 'BUILD_901') };
  const video = await createVideoMock(t, releases);
  const env = { ...isolatedHome(dir), OIL_VIDEO_API: video.base, OIL_VIDEO_TOKEN: TOKEN };
  const oil = async (...argv) => {
    const result = await runIsolated([...argv, '--json'], env);
    return { ...result, data: JSON.parse(result.stdout.trim().split('\n').at(-1)) };
  };
  const install = () => oil('install', 'oil-video-pro', ...targets.flatMap((target) => ['--to', target]), '--yes');
  const skills = path.join(dir, '.agents', 'skills');
  const backups = async () => {
    const root = path.join(dir, '.oil-video', 'backups');
    return (await readdir(root).catch(() => [])).map((name) => path.join(root, name));
  };
  return { dir, video, env, oil, install, skills, pro: path.join(skills, 'oil-video-pro'), backups };
}

test('Video: update and reinstall back up edited and added files, and stay quiet when nothing was changed', async (t) => {
  const x = await installedVideo(t);
  assert.equal((await x.install()).code, 0);
  await writeFile(path.join(x.pro, '.DS_Store'), 'finder');
  const clean = await x.install();
  assert.equal(clean.code, 0);
  assert.deepEqual(clean.data.warnings, []);
  assert.deepEqual(await x.backups(), []);

  const style = path.join('styles', 'freeform-canvas', 'VIDEO_STYLE.md');
  await writeFile(path.join(x.pro, style), 'my edit');
  await writeFile(path.join(x.pro, 'notes.txt'), 'mine');
  x.video.state.latest = '9.0.1';
  const updated = await x.oil('update', 'oil-video-pro', '--path', x.pro, '--yes');
  assert.equal(updated.code, 0, updated.stdout);
  const [backup, ...more] = await x.backups();
  assert.equal(more.length, 0);
  assert.equal(await readFile(path.join(backup, style), 'utf8'), 'my edit');
  assert.equal(await readFile(path.join(backup, 'notes.txt'), 'utf8'), 'mine');
  assert.match(await readFile(path.join(backup, 'kit', 'oil.mjs'), 'utf8'), /BUILD_900/);
  assert.ok(updated.data.warnings.some((line) => line.includes(backup) && line.includes('notes.txt')), updated.stdout);
  assert.match(await readFile(path.join(x.pro, style), 'utf8'), /BUILD_901/);

  // 同版本重装也会覆盖改动。
  await writeFile(path.join(x.pro, 'kit', 'oil.mjs'), 'second edit');
  assert.equal((await x.install()).code, 0);
  const contents = await Promise.all((await x.backups()).map((item) => readFile(path.join(item, 'kit', 'oil.mjs'), 'utf8')));
  assert.equal(contents.length, 2);
  assert.ok(contents.includes('second edit'));
});

test('Video: an install without a manifest is backed up in full, and a failed backup replaces nothing', async (t) => {
  const x = await installedVideo(t);
  assert.equal((await x.install()).code, 0);
  await rm(path.join(x.pro, '.oil-manifest.json'));
  await writeFile(path.join(x.pro, 'notes.txt'), 'mine');
  x.video.state.latest = '9.0.1';
  await writeFile(path.join(x.dir, '.oil-video'), 'not a directory');
  const failed = await x.oil('update', 'oil-video-pro', '--yes');
  assert.equal(failed.code, 1);
  assert.equal(failed.data.error, 'backup_failed');
  assert.equal(await readFile(path.join(x.pro, 'notes.txt'), 'utf8'), 'mine');
  assert.match(await readFile(path.join(x.pro, 'SKILL.md'), 'utf8'), /BUILD_900/);
  assert.ok(!(await readdir(x.skills)).some((name) => name.startsWith('.oil-stage-')));

  await rm(path.join(x.dir, '.oil-video'));
  assert.equal((await x.oil('update', 'oil-video-pro', '--yes')).code, 0);
  assert.equal(await readFile(path.join((await x.backups())[0], 'notes.txt'), 'utf8'), 'mine');
});

test('Video: interactive update names the changed files before asking, and an edit made while asking is still backed up', async (t) => {
  const x = await installedVideo(t, { targets: ['claude', 'agents'] });
  assert.equal((await runIsolated(['install', 'oil-video-pro', '--to', 'claude', '--yes', '--json'], x.env)).code, 0);
  assert.equal((await runIsolated(['install', 'oil-video-pro', '--to', 'agents', '--yes', '--json'], x.env)).code, 0);
  await writeFile(path.join(x.dir, '.claude', 'skills', 'oil-video-pro', 'first.txt'), 'first');
  let asked = 0;
  const result = await runIsolated(['install', 'oil-video-pro', '--to', 'claude', '--to', 'agents'], x.env, {
    interactive: true,
    confirm: async () => { asked++; await writeFile(path.join(x.pro, 'second.txt'), 'second'); return true; },
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal(asked, 1);
  assert.ok(result.stdout.indexOf('first.txt') < result.stdout.lastIndexOf('first.txt'), 'mentioned before and after');
  assert.ok((await lstat(x.pro)).isSymbolicLink());
  const files = await Promise.all((await x.backups()).map((item) => readdir(item)));
  assert.ok(files.flat().includes('first.txt') && files.flat().includes('second.txt'));
});

test('Video: installing Pro keeps the free edition; status and update recognise it without asking the store', async (t) => {
  const x = await installedVideo(t);
  const free = path.join(x.skills, 'oil-video');
  await mkdir(path.join(free, 'styles'), { recursive: true });
  await writeFile(path.join(free, 'SKILL.md'), '---\nname: oil-video\ndescription: free\nmetadata:\n  version: "9.0.0"\n---\n');
  await writeFile(path.join(free, 'styles', 'notes.txt'), 'mine');

  const status = await x.oil('status', '--site', 'video');
  assert.equal(status.code, 0, status.stdout);
  assert.equal(status.data.installations[0].external_install, 'npx skills add oil-oil/oil-video');
  assert.equal(status.data.installations[0].update_available, false);
  const update = await x.oil('update', '--site', 'video', '--yes');
  assert.equal(update.code, 0, update.stdout);
  assert.equal(update.data.skipped[0].reason, 'external_install');
  assert.equal((await x.oil('update', 'oil-video', '--yes')).data.error, 'external_install');

  const installed = await x.install();
  assert.equal(installed.code, 0, installed.stdout);
  assert.deepEqual(installed.data.removed, []);
  assert.ok(installed.data.warnings.some((line) => line.includes('npx skills remove oil-video')));
  assert.equal(await readFile(path.join(free, 'styles', 'notes.txt'), 'utf8'), 'mine');
  const both = await runIsolated(['status', '--site', 'video'], x.env);
  assert.equal(both.code, 0, both.stdout + both.stderr);
});

test('Video: a process killed between the two renames is detected by status and restored by update, install and --path', async (t) => {
  const x = await installedVideo(t);
  assert.equal((await x.install()).code, 0);
  await writeFile(path.join(x.pro, 'notes.txt'), 'mine');
  const source = path.join(x.dir, 'src-9.0.1', 'oil-video-pro');
  // 真实的子进程在旧目录移走后被 SIGKILL，不会执行任何清理。
  const crash = async () => {
    const script = `
      import { rename } from 'node:fs/promises';
      import { replaceAll } from ${JSON.stringify(new URL('../src/install.js', import.meta.url).href)};
      await replaceAll([{ name: 'oil-video-pro', path: ${JSON.stringify(x.pro)}, previousName: 'oil-video-pro', source: ${JSON.stringify(source)} }], {
        names: ['oil-video-pro'],
        renameFile: async (from, to) => { await rename(from, to); process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); },
      });`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'inherit' });
    await new Promise((resolve) => child.on('exit', resolve));
    await assert.rejects(lstat(x.pro), { code: 'ENOENT' });
  };
  await crash();
  const status = await x.oil('status', '--site', 'video');
  assert.equal(status.code, 0);
  assert.ok(status.data.warnings.some((line) => line.includes(x.pro)), status.stdout);
  await assert.rejects(lstat(x.pro), { code: 'ENOENT' }, 'status must not write');

  x.video.state.latest = '9.0.1';
  for (const again of [() => x.oil('update', 'oil-video-pro', '--yes'), x.install, () => x.oil('update', '--path', x.pro, 'oil-video-pro', '--yes')]) {
    if (await lstat(x.pro).catch(() => null)) { await writeFile(path.join(x.pro, 'notes.txt'), 'mine'); await crash(); }
    const result = await again();
    assert.equal(result.code, 0, result.stdout);
    assert.ok(result.data.warnings.some((line) => line.includes(x.pro)), result.stdout);
    assert.match(await readFile(path.join(x.pro, 'SKILL.md'), 'utf8'), /BUILD_901/);
    assert.ok(!(await readdir(x.skills)).some((name) => name.startsWith('.oil-stage-')));
  }
  const kept = await Promise.all((await x.backups()).map((item) => readFile(path.join(item, 'notes.txt'), 'utf8')));
  assert.ok(kept.length >= 1 && kept.every((text) => text === 'mine'));
});

test('Video: a full disk is reported as a full disk; without preserve the message is unchanged', async (t) => {
  const x = await installedVideo(t);
  assert.equal((await x.install()).code, 0);
  const source = path.join(x.dir, 'src-9.0.1', 'oil-video-pro');
  let calls = 0;
  const renameFile = async (from, to) => { if (++calls === 2) throw Object.assign(new Error('full'), { code: 'ENOSPC' }); await rename(from, to); };
  const action = { name: 'oil-video-pro', path: x.pro, previousName: 'oil-video-pro', source };
  await assert.rejects(replaceAll([action], { names: ['oil-video-pro'], preserve: true, renameFile }), { error: 'replace', details: { cause_code: 'ENOSPC' } });
  calls = 0;
  await assert.rejects(replaceAll([action], { names: ['oil-video-pro'], renameFile }), { error: 'replace', details: {} });
  assert.match(await readFile(path.join(x.pro, 'SKILL.md'), 'utf8'), /BUILD_900/);
});

test('Video: a directory link inside the install is backed up as a link, and its target is left alone', async (t) => {
  const x = await installedVideo(t);
  assert.equal((await x.install()).code, 0);
  const outside = path.join(x.dir, 'my-assets');
  await mkdir(outside);
  await writeFile(path.join(outside, 'logo.txt'), 'logo');
  await symlink(outside, path.join(x.pro, 'kit', 'assets'), 'junction');
  await writeFile(path.join(x.pro, 'notes.txt'), 'mine');
  x.video.state.latest = '9.0.1';
  const updated = await x.oil('update', 'oil-video-pro', '--yes');
  assert.equal(updated.code, 0, updated.stdout);
  const [backup] = await x.backups();
  assert.ok((await lstat(path.join(backup, 'kit', 'assets'))).isSymbolicLink());
  assert.equal(await readFile(path.join(backup, 'kit', 'assets', 'logo.txt'), 'utf8'), 'logo');
  assert.equal(await readFile(path.join(backup, 'notes.txt'), 'utf8'), 'mine');
  assert.match(await readFile(path.join(backup, 'kit', 'oil.mjs'), 'utf8'), /BUILD_900/);
  assert.equal(await readFile(path.join(outside, 'logo.txt'), 'utf8'), 'logo');
  // 符号链接（SYMLINKD）需要管理员或开发者模式，普通用户只能建 junction；CI 是管理员，所以直接查类型。
  if (process.platform === 'win32') assert.match(execFileSync('cmd.exe', ['/d', '/c', 'dir', '/AL', path.join(backup, 'kit')], { encoding: 'utf8' }), /<JUNCTION>\s+assets/);
});

test('Video: on Windows an install in use is left intact with a clear message, and updates once released', { skip: process.platform !== 'win32' }, async (t) => {
  const x = await installedVideo(t);
  assert.equal((await x.install()).code, 0);
  x.video.state.latest = '9.0.1';
  const child = spawn(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 1000)'], { cwd: path.join(x.pro, 'kit'), stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  try {
    await new Promise((resolve) => child.stdout.once('data', resolve));
    const busy = await x.oil('update', 'oil-video-pro', '--yes');
    assert.equal(busy.code, 1, busy.stdout);
    assert.equal(busy.data.error, 'replace');
    assert.ok(['EPERM', 'EACCES', 'EBUSY'].includes(busy.data.cause_code), busy.stdout);
    assert.match(await readFile(path.join(x.pro, 'SKILL.md'), 'utf8'), /BUILD_900/);
    assert.ok(!(await readdir(x.skills)).some((name) => name.startsWith('.oil-stage-')));
  } finally { child.kill(); await exited; }
  assert.equal((await x.oil('update', 'oil-video-pro', '--yes')).code, 0);
  assert.match(await readFile(path.join(x.pro, 'SKILL.md'), 'utf8'), /BUILD_901/);
});

test('retryLocked waits out a short Windows lock, gives up on a lasting one, and never retries elsewhere', async () => {
  const locked = (failures, code = 'EPERM') => { let calls = 0; return { run: async () => { if (++calls <= failures) throw Object.assign(new Error('locked'), { code }); return 'moved'; }, calls: () => calls }; };
  const waits = [], sleep = async (ms) => { waits.push(ms); };
  const brief = locked(2);
  assert.equal(await retryLocked(brief.run, 'win32', sleep), 'moved');
  assert.deepEqual([brief.calls(), waits.length], [3, 2]);
  const lasting = locked(Infinity, 'EBUSY');
  await assert.rejects(retryLocked(lasting.run, 'win32', sleep), { code: 'EBUSY' });
  assert.equal(lasting.calls(), 6);
  for (const [platform, code] of [['darwin', 'EPERM'], ['linux', 'EBUSY'], ['win32', 'ENOSPC']]) {
    const other = locked(1, code);
    await assert.rejects(retryLocked(other.run, platform, sleep), { code });
    assert.equal(other.calls(), 1);
  }
});
