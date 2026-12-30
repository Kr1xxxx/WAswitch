// MCP 设置和连接文件。
//   mcp.json        是否开启、端口、允许过哪些 AI 软件
//   mcp-token.json  端口和 token，只有本人可读（0600）。stdio 桥接程序从这里读取。
//                   关闭 MCP 时删除，重新开启时换新 token。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeJsonAtomic } = require('../atomic');

const DEFAULT_PORT = 39393;
const TOKEN_FILE = 'mcp-token.json';
const CONSENT = 2; // 确认框里写的范围变了就加 1：以前允许的重新问一次（2：能操作页面、能发消息）

function settingsPath(dir) { return path.join(dir, 'mcp.json'); }
function tokenPath(dir) { return path.join(dir, TOKEN_FILE); }

// clients：用户允许过的 AI 软件 [{ id, name, at, v }]。允许一次一直有效，在设置里收回（shen 2026-12-29）
function loadSettings(dir) {
  let s = {};
  try { s = JSON.parse(fs.readFileSync(settingsPath(dir), 'utf8')) || {}; } catch { /* 还没有，或坏了：从头来 */ }
  return {
    enabled: s.enabled === true,
    port: Number.isInteger(s.port) && s.port > 1024 && s.port < 65536 ? s.port : DEFAULT_PORT,
    clients: (Array.isArray(s.clients) ? s.clients : [])
      .filter((c) => c && typeof c.id === 'string' && c.id && typeof c.name === 'string' && c.v === CONSENT)
      .map((c) => ({ id: c.id, name: c.name, at: Number(c.at) || 0, v: CONSENT })),
  };
}

function saveSettings(dir, settings) {
  const file = settingsPath(dir);
  writeJsonAtomic(file, settings, 2);
}

function newToken() {
  return crypto.randomBytes(32).toString('base64url');
}

// 先写临时文件再改名，保证其他程序读到的要么是旧的完整文件，要么是新的完整文件
function writeTokenFile(dir, { port, token }) {
  const file = tokenPath(dir);
  writeJsonAtomic(file, { url: `http://127.0.0.1:${port}/mcp`, port, token }, 2, { mode: 0o600 });
  return file;
}

function readTokenFile(dir) {
  try {
    const t = JSON.parse(fs.readFileSync(tokenPath(dir), 'utf8'));
    return typeof t.token === 'string' && t.token.length >= 32 ? t : null;
  } catch {
    return null;
  }
}

function removeTokenFile(dir) {
  try { fs.unlinkSync(tokenPath(dir)); } catch { /* 本来就没有 */ }
}

module.exports = { CONSENT, DEFAULT_PORT, TOKEN_FILE, tokenPath, loadSettings, saveSettings, newToken, writeTokenFile, readTokenFile, removeTokenFile };
