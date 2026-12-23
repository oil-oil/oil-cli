import path from 'node:path';
import { homedir } from 'node:os';
import { chmod } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

export const pathsFor = (platform = process.platform) => platform === 'win32' ? path.win32 : path.posix;
export const userHome = (env = process.env, platform = process.platform) =>
  (platform === 'win32' ? env.USERPROFILE || env.HOME : env.HOME) || homedir();

// Windows 的路径比较忽略大小写、分隔符和 Win32 扩展路径前缀。
export function directoryKey(value, platform = process.platform, resolvePath = platform === 'win32' && process.platform === 'win32' ? realpathSync.native : null) {
  const paths = pathsFor(platform);
  if (platform === 'win32') {
    value = value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
    value = paths.resolve(value);
    // 8.3 短路径与长路径必须比较为同一实体；新目标从最近存在的父目录解析。
    if (resolvePath) {
      const suffix = [];
      for (;;) {
        try { value = paths.join(resolvePath(value), ...suffix); break; }
        catch (error) {
          const parent = paths.dirname(value);
          if (!['ENOENT', 'ENOTDIR'].includes(error.code) || parent === value) throw error;
          suffix.unshift(paths.basename(value));
          value = parent;
        }
      }
    }
    return paths.resolve(value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')).toLowerCase();
  }
  return paths.resolve(value);
}
export const sameDirectory = (a, b) => directoryKey(a) === directoryKey(b);

// Windows chmod 不能表达 owner/group/others；凭据权限继承 APPDATA 的 ACL。
export async function restrictPermissions(file, platform = process.platform, changeMode = chmod) {
  if (platform !== 'win32') await changeMode(file, 0o600);
}

// Windows 上杀毒软件、索引或另一个 oil 进程短暂打开文件时，改名会被拒绝；稍等再试，最多约 1.5 秒。
export const isLocked = (error, platform = process.platform) => platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(error?.code);
export async function retryLocked(operation, platform = process.platform, sleep = delay) {
  for (const ms of [50, 100, 200, 400, 800]) {
    try { return await operation(); }
    catch (error) { if (!isLocked(error, platform)) throw error; }
    await sleep(ms);
  }
  return await operation();
}

export function tarInvocation(archive, destination, platform = process.platform, env = process.env) {
  const paths = pathsFor(platform);
  const windows = env.SystemRoot || env.WINDIR;
  return {
    command: platform === 'win32' ? windows ? paths.join(windows, 'System32', 'tar.exe') : 'tar.exe' : 'tar',
    // 归档名不带盘符，兼容 bsdtar 和 GNU tar；不使用 GNU 专有的 --force-local。
    args: ['-xzf', paths.basename(archive), '-C', destination],
    cwd: paths.dirname(archive),
  };
}
