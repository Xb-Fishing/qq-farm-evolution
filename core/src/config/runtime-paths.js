const fs = require('node:fs');
const path = require('node:path');
const process = require('node:process');

/** 是否被打包为 pkg 可执行文件 */
const isPackaged = !!process.pkg;

/** 获取资源根目录 */
function getResourceRoot() {
    return path.join(__dirname, '..');
}

/**
 * 获取资源文件路径
 * @param  {...string} segments - 路径片段
 */
function getResourcePath(...segments) {
    return path.join(getResourceRoot(), ...segments);
}

/** 获取可写文件的根目录（打包模式用 exe 同级，源码模式用上级目录） */
function getAppRootForWritable() {
    return isPackaged
        ? path.dirname(process.execPath)
        : path.join(__dirname, '../..');
}

/** 获取数据存储目录 */
function getDataDir() {
    if (process.env.FARM_DATA_DIR) {
        return path.resolve(process.env.FARM_DATA_DIR);
    }
    return path.join(getAppRootForWritable(), 'data');
}

function ensurePrivateMode(target, info, mode) {
    // Windows 的 chmod 只能更改写权限，不能用 POSIX 的组权限判断是否需要重写。
    const mask = process.platform === 'win32' ? 0o200 : 0o7777;
    if ((info.mode & mask) !== (mode & mask)) fs.chmodSync(target, mode);
}

/** 确保数据目录存在 */
function ensureDataDir() {
    const dir = getDataDir();
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    try {
        const info = fs.statSync(dir);
        if (info.isDirectory()) ensurePrivateMode(dir, info, 0o700);
    } catch {}
    return dir;
}

/**
 * 运行数据包含登录凭据、管理会话、日志和抓包 CA，启动时统一收紧权限。
 * 逐项检查，权限正确时避免重写历史记录。不跟随数据目录内的符号链接。
 */
function secureRuntimeDataTree() {
    const root = ensureDataDir();
    const pending = [root];
    while (pending.length > 0) {
        const current = pending.pop();
        try {
            if (current !== root) {
                const info = fs.lstatSync(current);
                if (!info.isFile() && !info.isDirectory()) continue;
                ensurePrivateMode(current, info, info.isFile() ? 0o600 : 0o700);
                if (info.isFile()) continue;
            }
            for (const name of fs.readdirSync(current)) {
                pending.push(path.join(current, name));
            }
        } catch {
            // 其他进程可能正在清理历史记录，继续检查同级文件。
        }
    }
    return root;
}

/**
 * 获取数据文件完整路径
 * @param {string} filename - 文件名
 */
function getDataFile(filename) {
    return path.join(getDataDir(), filename);
}

/** 获取分享文件路径 */
function getShareFilePath() {
    if (process.env.FARM_DATA_DIR) {
        // Threads inherit env but have no process.connected. A managed default
        // data folder has exactly one legacy share file next to it.
        const legacy = path.join(path.dirname(getDataDir()), 'share.txt');
        if (path.basename(getDataDir()) === 'data' && process.env.FARM_PANEL_SHARE_FILE === legacy) return legacy;
        return path.join(getDataDir(), 'share.txt');
    }
    return path.join(getAppRootForWritable(), 'share.txt');
}

module.exports = {
    isPackaged,
    getResourcePath,
    getDataDir,
    getDataFile,
    ensureDataDir,
    secureRuntimeDataTree,
    getShareFilePath
};
