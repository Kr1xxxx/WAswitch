// 「AI 回复」的草稿用了没有：放进输入框（insert）、复制（copy）、改过再用（edit），各告诉团队后台一次。
// 复制以后再改也算「改过再用」；放进输入框以后再改稿子不算，因为放进去的已经是改之前的。
// 只报草稿编号和哪一种，不带草稿和聊天的任何文字。报不上就算了：不提示、不写日志、不写硬盘，也不让界面等；
// 除了下面 EARLY_MS 说的那一种情况补一次，都不重试。
// 草稿编号是团队后台写回复时给的（draftId）；这次运行里没收到过的编号一律不报（老的后台不给编号，就什么都不报）。
const ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const EVENTS = ['insert', 'copy', 'edit'];
const KEEP = 500; // 最多记几份草稿，最早的先忘
// 后台把草稿记下来比回答晚一点：草稿刚到 10 秒内报、后台说不认识（known: false），过 3 秒再报一次，只补这一次
const EARLY_MS = 10000;
const AGAIN_MS = 3000;

const isDraftId = (id) => typeof id === 'string' && ID_RE.test(id);

// send({ draftId, event }) -> 后台的回答（translate.js 的 replyUse）；now、later 给自检换成假时钟
function makeReplyUse({ send, now = Date.now, later = setTimeout }) {
  const drafts = new Map(); // 编号 -> { at: 什么时候收到的, sent: 报过哪几种 }
  const post = async (draftId, event) => { try { return await send({ draftId, event }); } catch { return null; } };
  return {
    got(id) {
      if (!isDraftId(id) || drafts.has(id)) return;
      drafts.set(id, { at: now(), sent: new Set() });
      if (drafts.size > KEEP) drafts.delete(drafts.keys().next().value);
    },
    async report(id, event) {
      const d = drafts.get(id);
      if (!d || !EVENTS.includes(event) || d.sent.has(event)) return;
      if (event === 'edit' && d.sent.has('insert')) return; // 已经放进输入框了，之后再改不算
      d.sent.add(event);
      const early = now() - d.at < EARLY_MS;
      const r = await post(id, event);
      // 等的时候退出登录、换人了（clear）就不补
      if (early && r && r.ok === true && r.known === false) later(() => { if (drafts.get(id) === d) post(id, event); }, AGAIN_MS);
    },
    clear() { drafts.clear(); },
  };
}

module.exports = { makeReplyUse, isDraftId, EARLY_MS, AGAIN_MS, KEEP };
