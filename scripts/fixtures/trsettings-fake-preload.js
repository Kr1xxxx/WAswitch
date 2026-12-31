// 设置 › 翻译自检用：假的主进程接口。翻译只走来财，配置里没有服务商、密钥；tr:cloud-status 的回答由自检改 window.__status，tr:cloud-check 的改 window.__check
window.__cbs = {};
window.__calls = [];
window.__status = { ready: true, overBudget: false };
window.__check = { services: null };
window.__hold = false;
window.__pending = [];
window.__cfg = {
  providers: [{ id: 'cloud', preset: 'cloud', name: '来财', model: 'DeepSeek' }], primaryId: 'cloud', fallbackId: '', fixId: 'cloud',
  langs: ['英语', '德语', '法语', '西班牙语', '中文'], wigTerms: true, lashTerms: true,
  wigList: [{ zh: '蕾丝前发', en: 'lace front wig' }, { zh: '头套', en: 'wig' }], lashList: [{ zh: '假睫毛', en: 'false lashes' }],
  accountLang: {}, accountAuto: {}, dailyCap: 500, dailyCaps: [100, 500, 1000], floatInMode: '', rolePrompt: '', trPlace: 'inline', loggedIn: true, busy: false,
};
// 设置 › 翻译 › 语音转文字：真的语言包清单，英语内置，法德下载中，中文上次没下成，荷兰语等已下载
window.__asr = (() => {
  const P = require('../../src/asr-packs');
  const os = require('os');
  const fsx = require('fs');
  const pathx = require('path');
  const ps = new P.AsrPacks({ builtinDir: pathx.join(__dirname, '..', '..', 'asr'), userDir: fsx.mkdtempSync(pathx.join(os.tmpdir(), 'trset-asr-')) });
  return ps.list().map((r) => (r.file === 'fr-de.tzf.gz' ? { ...r, state: 'downloading', pct: 45 }
    : r.file === 'zh.tzf.gz' ? { ...r, error: '下载的文件不完整，请重试' }
      : r.file === 'nl-sv-no-da-is-af.tzf.gz' ? { ...r, state: 'ready' } : r));
})();
const modes = [{ id: 'm1', name: '商务正式', direction: 'out', prompt: '翻译得正式、礼貌。' }, { id: 'm2', name: '收到的消息', direction: 'in', prompt: '把客户的话翻成中文。' }];
const state = () => ({ config: JSON.parse(JSON.stringify(window.__cfg)), modes: JSON.parse(JSON.stringify(modes)) });
window.wa = new Proxy({}, { get: (_t, k) => {
  if (k === 'onState') return (cb) => { window.__cbs.state = cb; };
  if (k === 'trConfig') return async () => state();
  if (k === 'trCloudStatus') return async () => { window.__calls.push(['status']); return JSON.parse(JSON.stringify(window.__status)); };
  // tr:cloud-check：window.__check 是回答（null = 来财还没有这个功能时 preload 的样子）；__hold 为真时先挂着，自检调 __pending 里的 res、rej 放出去
  if (k === 'trCloudCheck') return () => { window.__calls.push(['check']);
    if (!window.__hold) return Promise.resolve(JSON.parse(JSON.stringify(window.__check)));
    return new Promise((res, rej) => window.__pending.push({ res, rej })); };
  if (k === 'showLogin') return () => { window.__calls.push(['login']); };
  if (k === 'showPage') return async (page) => { window.__calls.push(['page', page]); };
  if (k === 'asrPacks') return async () => JSON.parse(JSON.stringify(window.__asr));
  if (k === 'asrDownload' || k === 'asrRemove') return async (file) => { window.__calls.push([k, file]); return JSON.parse(JSON.stringify(window.__asr)); };
  if (k.startsWith('on')) return () => {};
  return async () => null;
} });
