import { t } from './i18n.js';
import path from 'node:path';
import { mkdir, readFile, rename, rm, open } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { CliError } from './io.js';
import { pathsFor, userHome, restrictPermissions, retryLocked } from './platform.js';

const VIDEO_ORIGIN = 'https://video.oiloil.org';
const origin = (value) => { try { return new URL(value).origin; } catch { return null; } };

export function isVideoApi(api, env = process.env) {
  const target = origin(api);
  const video = origin(env.OIL_VIDEO_API || VIDEO_ORIGIN);
  return Boolean(target && video && target === video);
}

// Oil Video 使用独立文件 video.json，不触碰 Oil UI 的 config.json。
export function configPath(env = process.env, platform = process.platform, api = null) {
  const paths = pathsFor(platform);
  const filename = api && isVideoApi(api, env) ? 'video.json' : 'config.json';
  if (platform === 'win32') {
    if (!env.APPDATA) throw new CliError(t('missingAppdata'));
    return paths.join(env.APPDATA, 'oil', filename);
  }
  return paths.join(env.XDG_CONFIG_HOME || paths.join(userHome(env, platform), '.config'), 'oil', filename);
}

export function tokenEnvFor(api, env = process.env) {
  if (isVideoApi(api, env)) {
    if (env.OIL_VIDEO_TOKEN) return { envName: 'OIL_VIDEO_TOKEN', token: env.OIL_VIDEO_TOKEN, isVideo: true };
    if (env.OIL_API && origin(env.OIL_API) === origin(api) && env.OIL_TOKEN) {
      return { envName: 'OIL_TOKEN', token: env.OIL_TOKEN, isVideo: true };
    }
    return { envName: 'OIL_VIDEO_TOKEN', token: null, isVideo: true };
  }
  return { envName: 'OIL_TOKEN', token: env.OIL_TOKEN || null, isVideo: false };
}

export function isPendingDevice(device) {
  return device && ['device_code', 'user_code', 'verification_uri', 'verification_uri_complete'].every((key) => typeof device[key] === 'string' && device[key])
    && (device.api === undefined || (typeof device.api === 'string' && origin(device.api)
      && origin(device.verification_uri) === origin(device.api) && origin(device.verification_uri_complete) === origin(device.api)))
    && Number.isFinite(device.expires_at) && device.expires_at > 0 && Number.isFinite(device.interval) && device.interval > 0;
}

const tokenHash = (token) => createHash('sha256').update(token).digest('hex');
export function isPendingCheckout(checkout) {
  if (!checkout || !['id', 'url', 'skill', 'plan', 'api', 'token_hash'].every((key) => typeof checkout[key] === 'string' && checkout[key])) return false;
  try {
    const url = new URL(checkout.url);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && /^[a-f0-9]{64}$/.test(checkout.token_hash);
  } catch { return false; }
}

async function readConfig(api = null) {
  try {
    const file = configPath(process.env, process.platform, api);
    const data = JSON.parse(await readFile(file, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('invalid config');
    const hasAuth = data.token !== undefined || data.email !== undefined;
    if (hasAuth && (typeof data.token !== 'string' || !data.token || typeof data.email !== 'string' || !data.email)) throw new Error('invalid config');
    if (data.api !== undefined && typeof data.api !== 'string') throw new Error('invalid config');
    if (data.pending_device !== undefined && !isPendingDevice(data.pending_device)) throw new Error('invalid config');
    if (data.pending_checkout !== undefined && !isPendingCheckout(data.pending_checkout)) throw new Error('invalid config');
    if (!hasAuth && !data.pending_device && !data.pending_checkout) throw new Error('invalid config');
    await restrictPermissions(file);
    return data;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new CliError(t('configRead'), 1, 'config_read');
  }
}

// 保存的令牌只发给签发它的服务器：OIL_API 指向别处时当作没有登录。
// 旧配置没有记录服务器，视为默认的 ui.oiloil.org。Video 环境变量使用 OIL_VIDEO_TOKEN，不接收 Oil UI 的 OIL_TOKEN。
export async function readAuth(api) {
  const envToken = tokenEnvFor(api).token;
  if (envToken) return { token: envToken, email: null };
  const data = await readConfig(api);
  if (!data?.token) return null;
  if (origin(data.api || 'https://ui.oiloil.org') !== origin(api)) return null;
  return { token: data.token, email: data.email };
}

export async function readPendingDevice(api) {
  const device = (await readConfig(api))?.pending_device;
  const current = origin(api);
  // 旧记录没有 api，可从授权地址判断来源；无法确认时不领取旧设备密钥。
  return device && current && origin(device.api || device.verification_uri) === current
    && origin(device.verification_uri) === current && origin(device.verification_uri_complete) === current ? device : null;
}

// 会话只能由创建它的令牌向同一服务器查询；不把环境令牌写进配置。
export async function readPendingCheckout(skill, token, api) {
  const checkout = (await readConfig(api))?.pending_checkout;
  return checkout?.skill === skill && checkout.token_hash === tokenHash(token) && origin(checkout.api) === origin(api) ? checkout : null;
}

export async function savePendingCheckout(checkout, token, api) {
  return await saveConfig({ ...await readConfig(api), pending_checkout: { ...checkout, api, token_hash: tokenHash(token) } }, api);
}

export async function clearPendingCheckout(id, api = null) {
  const data = await readConfig(api);
  if (data?.pending_checkout?.id !== id) return;
  delete data.pending_checkout;
  if (data.token || data.pending_device) await saveConfig(data, api);
  else await logout(api);
}

async function saveConfig(data, api = null) {
  const file = configPath(process.env, process.platform, api);
  const temp = `${file}.${randomUUID()}.tmp`;
  let handle;
  try {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    handle = await open(temp, 'wx', 0o600);
    await handle.writeFile(JSON.stringify(data) + '\n');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await restrictPermissions(temp);
    if (api && isVideoApi(api)) await retryLocked(() => rename(temp, file));
    else await rename(temp, file);
  } catch {
    throw new CliError(t('configWrite'), 1, 'config_write');
  } finally {
    await handle?.close().catch(() => {});
    await rm(temp, { force: true }).catch(() => {});
  }
  return file;
}

// 保存令牌时一并清除待领取记录；显式令牌登录也可修复坏配置。
export async function saveAuth(token, email, api) {
  let pending;
  // 显式令牌登录仍能修复坏配置；同一令牌重新登录时保留付款进度。
  try {
    const checkout = (await readConfig(api))?.pending_checkout;
    if (checkout && checkout.token_hash === tokenHash(token) && origin(checkout.api) === origin(api)) pending = checkout;
  } catch (error) { if (!(error instanceof CliError) || error.error !== 'config_read') throw error; }
  return await saveConfig({ token, email, api, ...(pending ? { pending_checkout: pending } : {}) }, api);
}

export async function savePendingDevice(device) {
  const api = device.api || device.verification_uri;
  return await saveConfig({ ...await readConfig(api), pending_device: device }, api);
}

export async function clearPendingDevice(api = null) {
  const data = await readConfig(api);
  if (!data?.pending_device) return;
  delete data.pending_device;
  if (data.token || data.pending_checkout) await saveConfig(data, api);
  else await logout(api);
}

export async function logout(api = null) {
  try { await rm(configPath(process.env, process.platform, api), { force: true }); }
  catch { throw new CliError(t('configDelete'), 1, 'config_write'); }
}
