import { t } from './i18n.js';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { CliError } from './io.js';
import { discoveryRoots, inspectSkill, uniqueDirectories } from './skills.js';
import { userHome, retryLocked } from './platform.js';

// 仅用于 Oil Video。用户会改官方风格，也会往安装目录里放东西，更新前要能认出来并留一份。
const MANIFEST = '.oil-manifest.json';
const IGNORED = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', MANIFEST]);
const STAGE = '.oil-stage-';

export const backupRoot = () => path.join(userHome(), '.oil-video', 'backups');

async function entryOrNull(file) {
  try { return await lstat(file); }
  catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null; throw error; }
}

async function digests(directory, prefix = '', result = {}) {
  for (const entry of await readdir(path.join(directory, prefix), { withFileTypes: true })) {
    if (IGNORED.has(entry.name)) continue;
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const file = path.join(directory, relative);
    if (entry.isDirectory()) await digests(directory, relative, result);
    else if (entry.isSymbolicLink()) result[relative] = `link:${await readlink(file)}`;
    else if (entry.isFile()) result[relative] = createHash('sha256').update(await readFile(file)).digest('hex');
    else result[relative] = 'other';
  }
  return result;
}

export async function writeManifest(directory) {
  await writeFile(path.join(directory, MANIFEST), JSON.stringify(await digests(directory)));
}

// 没有改动返回 null。没有清单（网页下载或旧版 CLI 装的）时 known 为 false，按可能有改动处理。
export async function localChanges(directory) {
  if (!(await entryOrNull(directory))?.isDirectory()) return null;
  let installed;
  try { installed = JSON.parse(await readFile(path.join(directory, MANIFEST), 'utf8')); } catch { /* 视为没有清单 */ }
  if (!installed || typeof installed !== 'object') return { known: false, files: [] };
  const current = await digests(directory);
  // 只删掉文件不算：旧目录里没有需要找回的内容。
  const files = Object.keys(current).filter((file) => installed[file] !== current[file]).sort();
  return files.length ? { known: true, files } : null;
}

async function linksIn(directory, prefix = '') {
  const found = [];
  for (const entry of await readdir(path.join(directory, prefix), { withFileTypes: true })) {
    const relative = path.join(prefix, entry.name);
    if (entry.isSymbolicLink()) found.push(relative);
    else if (entry.isDirectory()) found.push(...await linksIn(directory, relative));
  }
  return found;
}

// Windows 上 fs.cp 会把 junction 改建成符号链接，普通用户没有这个权限，备份会一直失败；这里按 junction 重建。
async function copyDirectory(from, to) {
  if (process.platform !== 'win32') return await cp(from, to, { recursive: true, verbatimSymlinks: true });
  const links = await linksIn(from);
  await cp(from, to, { recursive: true, filter: async (file) => !(await lstat(file)).isSymbolicLink() });
  for (const relative of links) {
    const target = await readlink(path.join(from, relative));
    const info = await stat(path.join(from, relative)).catch(() => null);
    const isFile = info ? !info.isDirectory() : !path.isAbsolute(target);
    await symlink(target, path.join(to, relative), isFile ? 'file' : path.isAbsolute(target) ? 'junction' : 'dir');
  }
}

// 整份复制，不移动：复制完成前原安装一直可用，中途失败也只需删掉没写完的备份。
export async function backupChanged({ path: directory, previousName, previousVersion }) {
  let backup;
  try {
    const changes = await localChanges(directory);
    if (!changes) return [];
    await mkdir(backupRoot(), { recursive: true });
    backup = await mkdtemp(path.join(backupRoot(), `${previousName}-${previousVersion || 'unknown'}-${new Date().toISOString().slice(0, 10)}-`));
    await copyDirectory(directory, backup);
    return [t(changes.known ? 'backedUp' : 'backedUpUnknown', { path: directory, backup, count: changes.files.length, files: changes.files.slice(0, 5).join(', ') })];
  } catch {
    if (backup) await rm(backup, { recursive: true, force: true }).catch(() => {});
    throw new CliError(t('backupFailed', { path: directory, backup: backupRoot() }), 1, 'backup_failed', { path: directory });
  }
}

// 进程在「旧目录已移走、新目录还没就位」时被强制结束，旧版只剩在暂存目录里，扫描找不到它。
export async function findInterrupted(name, roots = discoveryRoots(), folder = name) {
  const found = [];
  for (const root of await uniqueDirectories(roots)) {
    const target = path.join(root, folder);
    if (await entryOrNull(target)) continue;
    let entries;
    try { entries = await readdir(root); }
    catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) continue; throw new CliError(t('scanRead', { path: root }), 1, 'skill_read'); }
    const stages = [];
    for (const entry of entries.filter((value) => value.startsWith(STAGE))) {
      const old = path.join(root, entry, 'old');
      if ((await entryOrNull(old))?.isDirectory() && (await inspectSkill(old, [name]))) stages.push({ path: target, old, stage: path.join(root, entry), at: (await lstat(path.join(root, entry))).mtimeMs });
    }
    if (stages.length) found.push(stages.sort((a, b) => b.at - a.at)[0]);
  }
  return found;
}

export async function restoreInterrupted(items) {
  for (const item of items) {
    try { await retryLocked(() => rename(item.old, item.path)); }
    catch { throw new CliError(t('rollbackFailed'), 1, 'rollback_failed', { recovery_paths: [item.old] }); }
    await rm(item.stage, { recursive: true, force: true }).catch(() => {});
  }
  return items;
}
