// Electron 虚拟屏自检：空输入框「Tab 联想」幽灵字（轻量号 + 网页号）。
//   Part A 轻量号（真实 src/shell/lite.js + shell.css）：镜像浮层、隐藏原生 placeholder、超长文本裁切不撑高、
//     聚焦空框 Tab 上屏并清除幽灵字（绝不自动发送）、非空/未聚焦/修饰键/IME 229 不拦截、打字隐藏、Esc 忽略。
//   Part B 网页号（真实 src/wa-page.js syncSuggest + src/compose-insert.js pasteToCompose + 仿 WhatsApp Lexical 结构）：
//     独立浮层定位在输入框容器之上、零向 contenteditable 内部插子节点、隐藏 WA 原生空态 placeholder 防重影、
//     跟随浅色/深色主题取合规 Radix 色、超长文本裁切、打字/compositionstart/paste/Esc 0ms 隐藏、
//     Tab 拦截并通过剪贴板保留恢复 + pasteToCompose 干净填入（激活发送态且绝不自动发送）。
// 用法：xvfb-run -a npx electron --no-sandbox scripts/check-tab-suggest-ui.js
'use strict';

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, clipboard, ClipboardItem } = require('electron');
const waPage = require('../src/wa-page');
const { pasteToCompose } = require('../src/compose-insert');
const { saveClipboard, restoreClipboard } = require('../src/draft-place');
const { makeCopyText } = require('../src/copy-text');
const RADIX = require('../src/colors/radix');

let failures = 0;
const out = (line) => fs.writeSync(1, `${line}\n`);
const check = (ok, text) => { out(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const LOOK = {
  light: {
    fsS: '12px', fsM: '14px', rS: '6px',
    ghost: RADIX.hex('sand', 9),
    badgeText: RADIX.hex('sand', 11),
    badgeBg: RADIX.hex('sand', 3),
    badgeLine: RADIX.hex('sand', 6),
  },
  dark: {
    fsS: '12px', fsM: '14px', rS: '6px',
    ghost: RADIX.hexDark('sand', 9),
    badgeText: RADIX.hexDark('sand', 11),
    badgeBg: RADIX.hexDark('sand-a', 4),
    badgeLine: RADIX.hexDark('sand-a', 6),
  },
};

const WEB_FIXTURE_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>WhatsApp</title>
<style>
  body { margin: 0; font: 14px sans-serif; background: #fff; color: #111b21; }
  body.dark { background: #0b141a; color: #e9edef; }
  #main { display: flex; flex-direction: column; height: 100vh; }
  header { padding: 10px 16px; border-bottom: 1px solid #ddd; }
  .msgs { flex: 1; padding: 12px 16px; }
  footer { padding: 10px 16px; border-top: 1px solid #ddd; display: flex; align-items: center; gap: 8px; }
  .compose-shell { position: relative; flex: 1; background: #f0f2f5; border-radius: 8px; padding: 9px 12px; }
  body.dark .compose-shell { background: #2a3942; }
  .native-ph { position: absolute; inset: 9px 12px; pointer-events: none; color: #667781; }
  #compose { min-height: 20px; max-height: 80px; outline: none; color: inherit; }
  #search { margin-left: 16px; padding: 4px 8px; }
</style></head>
<body>
  <div id="side"><div id="search" contenteditable="true"></div></div>
  <div id="main">
    <header><span dir="auto" title="Anna Schmidt">Anna Schmidt</span></header>
    <div class="msgs">
      <div data-id="false_4915111111111@c.us_M1" class="message-in">
        <div class="copyable-text" data-pre-plain-text="[10:01, 06/12/2026] Anna Schmidt: ">
          <span class="selectable-text"><span>Can you ship 200 lash trays to Hamburg this week?</span></span>
        </div>
      </div>
    </div>
    <footer>
      <div class="compose-shell">
        <div id="native-ph" class="native-ph" aria-hidden="true">Type a message</div>
        <div id="compose" contenteditable="true" role="textbox" aria-placeholder="Type a message" data-lexical-editor="true"><p><br></p></div>
      </div>
      <button id="send-btn" type="button" disabled>Send</button>
    </footer>
  </div>
  <script>
    window.__ev = { sent: 0, enter: 0, escBubbled: 0, tabNotPrevented: 0, pasteCount: 0 };
    const box = document.getElementById('compose');
    const sendBtn = document.getElementById('send-btn');
    const syncSend = () => { sendBtn.disabled = !(box.innerText || '').trim(); };
    box.addEventListener('paste', () => { window.__ev.pasteCount += 1; setTimeout(syncSend, 0); });
    box.addEventListener('input', syncSend);
    sendBtn.addEventListener('click', () => { window.__ev.sent += 1; });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') window.__ev.enter += 1;
      if (e.key === 'Escape') window.__ev.escBubbled += 1;
      if (e.key === 'Tab' && !e.defaultPrevented) window.__ev.tabNotPrevented += 1;
    });
  </script>
</body></html>`;

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: true,
    width: 960,
    height: 640,
    webPreferences: { sandbox: true, contextIsolation: true },
  });
  const wc = win.webContents;
  wc.on('console-message', (_e, level, msg) => { if (level >= 2) fs.writeSync(2, `[console] ${msg}\n`); });

  try {
    // ================= Part A: 轻量号（src/shell/lite.js + shell.css） =================
    await win.loadFile(path.join(__dirname, 'fixtures', 'lite-tr.html'));
    const page = (code) => wc.executeJavaScript(code);
    const jid = '4915123456789@s.whatsapp.net';

    await page(`(() => {
      const jid = ${JSON.stringify(jid)};
      window.__suggestEvents = { composer: [], dismiss: [], accept: [], sends: 0 };
      window.wa.liteSend = async () => { window.__suggestEvents.sends += 1; return { ok: true }; };
      window.wa.suggestComposer = (d) => window.__suggestEvents.composer.push(d);
      window.wa.suggestDismiss = (d) => window.__suggestEvents.dismiss.push(d);
      window.wa.suggestAccept = (d) => window.__suggestEvents.accept.push(d);
      const acc = { id: 'l1', proxyLabel: 'DE 7891', direct: false };
      const view = {
        rev: 1,
        jid,
        title: 'Anna Müller',
        chats: [{ jid, name: 'Anna Müller', ts: 0, unread: 0, preview: 'Hi' }],
        messages: [{ id: 'M1', me: false, text: 'Can you confirm DHL delivery time?', ts: 1793370000 }],
      };
      document.getElementById('host').append(litePage(acc, { id: 'l1', status: 'open', openJid: jid, view }));
      return true;
    })()`);

    const baseHeight = await page("document.querySelector('.lite-compose textarea').getBoundingClientRect().height");
    const longSuggest = 'Yes, DHL Express to Munich normally takes 3 to 5 business days and we can pack your 200 lash trays right after confirmation.';
    await page(`window.__onSuggest({ accountId: 'l1', jid: ${JSON.stringify(jid)}, chatKey: 'ck1', lastIncomingSig: 'sig1', target: '英语', text: ${JSON.stringify(longSuggest)} }); true`);

    const liteLook = await page(`(() => {
      const ta = document.querySelector('.lite-compose textarea');
      const gh = document.querySelector('.lite-ghost');
      const kbd = document.querySelector('.lite-ghost-kbd');
      const cs = getComputedStyle(gh);
      const kcs = getComputedStyle(kbd);
      return {
        hidden: gh.hidden,
        hasGhostClass: ta.classList.contains('has-ghost'),
        pe: cs.pointerEvents,
        overflow: cs.overflow,
        kbdText: kbd.textContent,
        kbdWrap: kcs.whiteSpace,
        taHeight: ta.getBoundingClientRect().height,
        ghHeight: gh.getBoundingClientRect().height,
        ghText: document.querySelector('.lite-ghost-text').textContent,
      };
    })()`);
    check(
      !liteLook.hidden && liteLook.hasGhostClass && liteLook.pe === 'none' && liteLook.overflow === 'hidden'
      && liteLook.kbdText === 'Tab' && liteLook.kbdWrap === 'nowrap'
      && Math.abs(liteLook.taHeight - baseHeight) < 1 && Math.abs(liteLook.ghHeight - liteLook.taHeight) < 1,
      '轻量号：空输入框显示镜像幽灵字与不换行 Tab 徽标、隐藏原生 placeholder、pointer-events:none、超长建议不撑破输入栏',
    );

    // 未聚焦、Shift+Tab、IME 组合态：均不拦截 Tab
    const guarded = await page(`(() => {
      const ta = document.querySelector('.lite-compose textarea');
      ta.blur();
      const e1 = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
      ta.dispatchEvent(e1);
      ta.focus();
      const e2 = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
      ta.dispatchEvent(e2);
      const e3 = new KeyboardEvent('keydown', { key: 'Tab', isComposing: true, bubbles: true, cancelable: true });
      ta.dispatchEvent(e3);
      return { p1: e1.defaultPrevented, p2: e2.defaultPrevented, p3: e3.defaultPrevented, val: ta.value };
    })()`);
    check(!guarded.p1 && !guarded.p2 && !guarded.p3 && guarded.val === '', '轻量号：未聚焦 / Shift+Tab / 输入法态不拦截 Tab');

    // 聚焦空框按 Tab：上屏全文、光标在末尾、隐藏幽灵字、不自动发送
    const tabRes = await page(`(() => {
      const ta = document.querySelector('.lite-compose textarea');
      ta.focus();
      const e = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
      ta.dispatchEvent(e);
      return {
        prevented: e.defaultPrevented,
        val: ta.value,
        caret: ta.selectionStart,
        hidden: document.querySelector('.lite-ghost').hidden,
        accepts: window.__suggestEvents.accept.length,
        sends: window.__suggestEvents.sends,
      };
    })()`);
    check(
      tabRes.prevented && tabRes.val === longSuggest && tabRes.caret === longSuggest.length
      && tabRes.hidden && tabRes.accepts === 1 && tabRes.sends === 0,
      '轻量号：聚焦空框按 Tab 干净上屏、光标移至末尾、清除幽灵字且绝不自动发送',
    );

    // B-1 回归：Tab 上屏后发送清空立即上报 empty:true，且发送失败 restore 后同步上报 empty:false
    const sendCycle = await page(`(async () => {
      window.__suggestEvents.composer.length = 0;
      document.querySelector('.lite-compose button').click();
      await new Promise((r) => setTimeout(r, 20));
      const afterSend = window.__suggestEvents.composer.slice();
      // 模拟发送失败触发 restore()：写回原文并上报 empty:false
      const ta = document.querySelector('.lite-compose textarea');
      ta.value = 'Retry draft';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      window.__suggestEvents.composer.length = 0;
      const origSend = window.wa.liteSend;
      window.wa.liteSend = async () => ({ error: '发送失败' });
      document.querySelector('.lite-compose button').click();
      await new Promise((r) => setTimeout(r, 20));
      const afterFail = window.__suggestEvents.composer.slice();
      const restoredVal = ta.value;
      window.wa.liteSend = origSend;
      return { afterSend, afterFail, restoredVal };
    })()`);
    check(
      sendCycle.afterSend.some((e) => e.empty === true)
      && sendCycle.restoredVal === 'Retry draft'
      && sendCycle.afterFail.length >= 2
      && sendCycle.afterFail[sendCycle.afterFail.length - 1].empty === false,
      '轻量号 B-1：send() 清空后立即上报 empty:true，发送失败 restore() 写回并上报 empty:false',
    );

    // 清空后重新给出幽灵字 -> 按 Esc 立即隐藏并上报 suggestDismiss
    const escRes = await page(`(() => {
      const ta = document.querySelector('.lite-compose textarea');
      ta.value = '';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      window.__onSuggest({ accountId: 'l1', jid: ${JSON.stringify(jid)}, chatKey: 'ck1', lastIncomingSig: 'sig1', target: '英语', text: 'Short reply.' });
      const shownBefore = !document.querySelector('.lite-ghost').hidden;
      ta.focus();
      const e = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      ta.dispatchEvent(e);
      return {
        shownBefore,
        hiddenAfter: document.querySelector('.lite-ghost').hidden,
        dismiss: window.__suggestEvents.dismiss,
      };
    })()`);
    check(
      escRes.shownBefore && escRes.hiddenAfter && escRes.dismiss.length === 1 && escRes.dismiss[0].lastIncomingSig === 'sig1',
      '轻量号：按 Esc 立即隐藏幽灵字并上报本轮忽略',
    );

    // B-2 回归：切到聊天 B（空框）时，若收到聊天 A 的过期 suggest:state（jid 不匹配），绝不显示也不上屏
    const crossChat = await page(`(() => {
      const jidA = ${JSON.stringify(jid)};
      const jidB = '4915199999999@s.whatsapp.net';
      const acc = { id: 'l1', proxyLabel: 'DE 7891', direct: false };
      const viewB = {
        rev: 2,
        jid: jidB,
        title: 'Lukas Becker',
        chats: [
          { jid: jidA, name: 'Anna Müller', ts: 0, unread: 0, preview: 'Hi' },
          { jid: jidB, name: 'Lukas Becker', ts: 0, unread: 0, preview: 'Hallo' },
        ],
        messages: [{ id: 'MB1', me: false, text: 'Guten Tag!', ts: 1793370100 }],
      };
      litePage(acc, { id: 'l1', status: 'open', openJid: jidB, view: viewB });
      window.__onSuggest({ accountId: 'l1', jid: jidA, chatKey: 'ckA', lastIncomingSig: 'sigA', target: '英语', text: 'STALE_FOR_ANNA' });
      const ta = document.querySelector('.lite-compose textarea');
      ta.focus();
      const e = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
      ta.dispatchEvent(e);
      return { hidden: document.querySelector('.lite-ghost').hidden, val: ta.value, prevented: e.defaultPrevented };
    })()`);
    check(
      crossChat.hidden && crossChat.val === '' && !crossChat.prevented,
      '轻量号 B-2：聊天 B 空框收到聊天 A 过期 jid 建议时严格拦截，绝不跨聊串台',
    );

    // ================= Part B: 网页号（src/wa-page.js syncSuggest + pasteToCompose） =================
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(WEB_FIXTURE_HTML)}`);
    win.focus();
    wc.focus();
    await wait(60);

    const beforeChildren = await page("document.getElementById('compose').childNodes.length");
    const webSuggestText = 'Yes, we have 200 lash trays ready and can dispatch to Hamburg tomorrow via DHL.';
    const key1 = 'a1\0ckWeb1\0sigWeb1';
    const r1 = await waPage.syncSuggest(wc, { key: key1, text: webSuggestText }, LOOK);
    const webInspect = await page(`(() => {
      const box = document.getElementById('compose');
      const ph = document.getElementById('native-ph');
      const ov = document.querySelector('[data-wasw-suggest]');
      const kbd = document.querySelector('[data-wasw-suggest-kbd]');
      const br = box.getBoundingClientRect();
      const or = ov.getBoundingClientRect();
      return {
        visible: !!ov && !ov.hidden,
        inBody: !!ov && ov.parentElement === document.body,
        inBox: !!ov && box.contains(ov),
        boxChildren: box.childNodes.length,
        phHidden: ph.getAttribute('data-wasw-ph-hide') === '1' && getComputedStyle(ph).opacity === '0',
        pe: getComputedStyle(ov).pointerEvents,
        tone: ov.getAttribute('data-tone'),
        color: getComputedStyle(ov).color,
        kbdWrap: getComputedStyle(kbd).whiteSpace,
        aligned: Math.abs(or.left - br.left) <= 1 && Math.abs(or.top - br.top) <= 1 && Math.abs(or.width - br.width) <= 1,
        text: document.querySelector('[data-wasw-suggest-text]').textContent,
      };
    })()`);
    check(
      r1.visible && webInspect.visible && webInspect.inBody && !webInspect.inBox
      && webInspect.boxChildren === beforeChildren
      && webInspect.phHidden && webInspect.pe === 'none'
      && webInspect.tone === 'light' && webInspect.kbdWrap === 'nowrap' && webInspect.aligned,
      '网页号：浮层挂在 body 覆盖输入框上方、零污染 Lexical contenteditable 子节点、隐藏 WA 原生 placeholder 防重影',
    );

    // 切到深色主题：跟随 WhatsApp 主题自动切换 Radix 深色字色
    await page("document.body.classList.add('dark'); true");
    await waPage.syncSuggest(wc, { key: key1, text: webSuggestText }, LOOK);
    const darkInspect = await page(`(() => {
      const ov = document.querySelector('[data-wasw-suggest]');
      return { tone: ov.getAttribute('data-tone'), color: getComputedStyle(ov).color };
    })()`);
    check(darkInspect.tone === 'dark' && darkInspect.color !== webInspect.color, '网页号：跟随 WhatsApp 深色主题切换 Radix 深色色阶');
    await page("document.body.classList.remove('dark'); true");
    await waPage.syncSuggest(wc, { key: key1, text: webSuggestText }, LOOK);

    // compositionstart 立即 0ms 隐藏并恢复 WA 原生 placeholder
    const compHide = await page(`(() => {
      const box = document.getElementById('compose');
      box.focus();
      box.dispatchEvent(new Event('compositionstart', { bubbles: true }));
      const hiddenDuring = document.querySelector('[data-wasw-suggest]').hidden;
      const phBack = getComputedStyle(document.getElementById('native-ph')).opacity === '1';
      box.dispatchEvent(new Event('compositionend', { bubbles: true }));
      return { hiddenDuring, phBack };
    })()`);
    check(compHide.hiddenDuring && compHide.phBack, '网页号：compositionstart 同步 0ms 隐藏幽灵字并恢复原生 placeholder');

    // 重新显示，测 Esc 立即隐藏、阻止冒泡关聊天、且返回 pending.dismiss
    await waPage.syncSuggest(wc, { key: key1, text: webSuggestText }, LOOK);
    await page(`(() => {
      const box = document.getElementById('compose');
      box.focus();
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      return true;
    })()`);
    const afterEsc = await waPage.syncSuggest(wc, null, LOOK);
    const escBubbled = await page('window.__ev.escBubbled');
    check(
      !afterEsc.visible && afterEsc.pending && afterEsc.pending.type === 'dismiss' && afterEsc.pending.key === key1 && escBubbled === 0,
      '网页号：按 Esc 立即隐藏幽灵字、不冒泡关闭聊天并上报 dismiss',
    );

    // 换新指纹 key2：测搜索框/Shift+Tab/Ctrl+Tab 不拦截且保留幽灵字；IME 组合态不拦截且隐藏幽灵字不误接受
    const key2 = 'a1\0ckWeb1\0sigWeb2';
    await waPage.syncSuggest(wc, { key: key2, text: webSuggestText }, LOOK);
    const webGuard = await page(`(() => {
      const search = document.getElementById('search');
      search.focus();
      const eSearch = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
      search.dispatchEvent(eSearch);
      const box = document.getElementById('compose');
      box.focus();
      const eShift = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
      box.dispatchEvent(eShift);
      const eCtrl = new KeyboardEvent('keydown', { key: 'Tab', ctrlKey: true, bubbles: true, cancelable: true });
      box.dispatchEvent(eCtrl);
      const stillVis = !document.querySelector('[data-wasw-suggest]').hidden;
      const eIme = new KeyboardEvent('keydown', { key: 'Tab', isComposing: true, bubbles: true, cancelable: true });
      box.dispatchEvent(eIme);
      const hiddenOnIme = document.querySelector('[data-wasw-suggest]').hidden;
      return { s: eSearch.defaultPrevented, sh: eShift.defaultPrevented, ct: eCtrl.defaultPrevented, ime: eIme.defaultPrevented, stillVis, hiddenOnIme };
    })()`);
    const afterIme = await waPage.syncSuggest(wc, null, LOOK);
    check(
      !webGuard.s && !webGuard.sh && !webGuard.ct && !webGuard.ime
      && webGuard.stillVis && webGuard.hiddenOnIme && afterIme.pending === null,
      '网页号：搜索框 / Shift+Tab / Ctrl+Tab / IME 组合态均不拦截 Tab 且不误接受',
    );
    await waPage.syncSuggest(wc, { key: key2, text: webSuggestText }, LOOK);

    await page(`(() => {
      const box = document.getElementById('compose');
      box.focus();
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
      return true;
    })()`);
    const afterTab = await waPage.syncSuggest(wc, null, LOOK);
    check(
      !afterTab.visible && afterTab.pending && afterTab.pending.type === 'accept' && afterTab.pending.text === webSuggestText,
      '网页号：聚焦空框按 Tab 拦截并隐藏幽灵字，上报 accept',
    );

    // 通过 pasteToCompose + 剪贴板保留恢复上屏
    const copyText = makeCopyText(clipboard, wait);
    await clipboard.writeText('KEEP_MY_CLIPBOARD_123');
    const saved = await saveClipboard(clipboard);
    const pasteRes = await pasteToCompose(afterTab.pending.text, {
      blocked: () => '',
      wc: () => wc,
      copyText,
      focusCompose: waPage.focusCompose,
      composeState: waPage.composeState,
    });
    await restoreClipboard(clipboard, saved, ClipboardItem);
    const finalWeb = await page(`(() => ({
      text: (document.getElementById('compose').innerText || '').replace(/\\s+/g, ' ').trim(),
      sendEnabled: !document.getElementById('send-btn').disabled,
      ev: window.__ev,
    }))()`);
    const clipAfter = await clipboard.readText();
    check(
      pasteRes === 'ok' && finalWeb.text === webSuggestText && finalWeb.sendEnabled
      && finalWeb.ev.enter === 0 && finalWeb.ev.sent === 0 && clipAfter === 'KEEP_MY_CLIPBOARD_123',
      '网页号：pasteToCompose 干净填入建议文本、激活发送按钮、恢复原剪贴板且绝不自动发送',
    );
    // I-1 回归：旧框正显示着 A 聊天幽灵字，切聊替换新空 #compose 节点时，probe 立即清旧幽灵字不把 A 建议画到 B 空框；footer 撑高时 ResizeObserver 自动重定位
    await page("document.getElementById('compose').innerHTML = '<p><br></p>'; true");
    const preSwitch = await waPage.syncSuggest(wc, { key: 'a1\0ckWebOld\0sigOld\0英语', text: 'OLD_CHAT_GHOST' }, LOOK);
    const i1Res = await page(`(() => {
      const oldBox = document.getElementById('compose');
      const newBox = document.createElement('div');
      newBox.id = 'compose';
      newBox.setAttribute('contenteditable', 'true');
      newBox.setAttribute('role', 'textbox');
      newBox.setAttribute('aria-placeholder', 'Type a message');
      newBox.innerHTML = '<p><br></p>';
      oldBox.replaceWith(newBox);
      return true;
    })()`);
    const probeSwitched = await waPage.syncSuggest(wc, null, LOOK);
    const ovHiddenOnSwitch = await page("document.querySelector('[data-wasw-suggest]').hidden");
    check(
      preSwitch.visible && i1Res && !probeSwitched.visible && ovHiddenOnSwitch,
      '网页号 I-1：旧框有幽灵字时切聊换新空输入框节点立即清旧，不把 A 建议画到 B 空框',
    );

    const keyRo = 'a1\0ckWeb2\0sigWebRo\0英语';
    await waPage.syncSuggest(wc, { key: keyRo, text: webSuggestText }, LOOK);
    const beforeTop = await page("document.querySelector('[data-wasw-suggest]').getBoundingClientRect().top");
    await page(`(() => {
      const ft = document.querySelector('#main footer');
      ft.style.flexWrap = 'wrap';
      const panel = document.createElement('div');
      panel.id = 'emoji-drawer';
      panel.style.cssText = 'width:100%;height:48px;';
      ft.append(panel);
      return true;
    })()`);
    await wait(80);
    const roPos = await page(`(() => {
      const br = document.getElementById('compose').getBoundingClientRect();
      const or = document.querySelector('[data-wasw-suggest]').getBoundingClientRect();
      return { brTop: br.top, orTop: or.top };
    })()`);
    check(
      Math.abs(roPos.brTop - beforeTop) >= 20 && Math.abs(roPos.orTop - roPos.brTop) <= 1,
      `网页号 I-1：footer 展开表情栏撑高后 ResizeObserver 自动重定位浮层（before=${Math.round(beforeTop)}, boxTop=${Math.round(roPos.brTop)}, ovTop=${Math.round(roPos.orTop)}）`,
    );

    // I-2 回归：IME 组合态下失焦 / 换输入框节点均立即复位 w.composing = false，不永久锁死
    await page(`(() => {
      const box = document.getElementById('compose');
      box.focus();
      box.dispatchEvent(new Event('compositionstart', { bubbles: true }));
      box.blur();
      return true;
    })()`);
    const afterBlur = await waPage.syncSuggest(wc, null, LOOK);
    await page(`(() => {
      const box = document.getElementById('compose');
      box.focus();
      box.dispatchEvent(new Event('compositionstart', { bubbles: true }));
      const nextBox = document.createElement('div');
      nextBox.id = 'compose';
      nextBox.setAttribute('contenteditable', 'true');
      nextBox.setAttribute('role', 'textbox');
      nextBox.innerHTML = '<p><br></p>';
      box.replaceWith(nextBox);
      return true;
    })()`);
    const afterBoxSwap = await waPage.syncSuggest(wc, null, LOOK);
    const reShown = await waPage.syncSuggest(wc, { key: 'a1\0ckWeb3\0sigWeb3\0英语', text: webSuggestText }, LOOK);
    check(
      afterBlur.composer && afterBlur.composer.composing === false
      && afterBoxSwap.composer && afterBoxSwap.composer.composing === false
      && reShown.visible,
      '网页号 I-2：IME 组合态下失焦或切聊换框均立即复位 composing=false，后续联想不锁死',
    );
  } finally {
    win.destroy();
  }

  fs.writeSync(2, failures ? `check-tab-suggest-ui FAIL (${failures})\n` : 'check-tab-suggest-ui OK\n');
  app.exit(failures ? 1 : 0);
}).catch((e) => {
  fs.writeSync(2, `check-tab-suggest-ui FAIL: ${e.stack || e}\n`);
  app.exit(1);
});
