// look 不填脚本时给的总览：每个账号一行，加上没回的客户（带还没回的那几句和客户资料）。
// 「谁没回」「有什么新消息」这一次就答得完，不用再调用第二次。
const { stateOf, stamp } = require('./api');

const MAX_ROWS = 25;
const MAX_LINE = 240;
const MAX_MINE = 80; // 我们自己那一句只要看得出说到哪了
const MAX_THEIRS = 5;

const cut = (s, n = MAX_LINE) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };
function waited(min) {
  if (min === null) return '';
  if (min < 60) return `等了 ${min} 分钟`;
  if (min < 48 * 60) return `等了 ${Math.floor(min / 60)} 小时${min % 60 && min < 180 ? ` ${min % 60} 分` : ''}`;
  return `等了 ${Math.floor(min / 1440)} 天`;
}
// 今天的只写钟点
const short = (time, today) => (time && time.startsWith(today) ? time.slice(11) : (time || '').slice(5));

async function overview(api, { account } = {}) {
  const t = api.now();
  const today = stamp(t).slice(0, 10);
  const accs = account ? [api.account(account)] : api.hooks.listAccounts();
  if (!accs.length) return 'WAswitch 里还没有账号。可以用 act 的 wa.addAccount() 打开「添加账号」。';

  const pairs = [];
  let known = 0;
  const skipped = { archived: 0, muted: 0, done: 0, old: 0 };
  const lines = await Promise.all(accs.map(async (acc) => {
    const head = `- ${acc.name}（id ${acc.id}）：${stateOf(acc)}${acc.unread ? `，${acc.unread} 个对话未读` : ''}${acc.problem ? `，${cut(acc.problem, 80)}` : ''}`;
    try {
      const w = await api.waitingOf(acc);
      known += w.total;
      for (const chat of w.list) pairs.push({ acc, chat });
      for (const k of Object.keys(skipped)) skipped[k] += w.skipped[k];
      return `${head}，没回 ${w.list.length} 个${w.source === 'visible' ? `（只读到列表最上面的 ${w.total} 个对话）` : `（共 ${w.total} 个对话）`}`;
    } catch (e) {
      return `${head}。没读到聊天：${e.message}`;
    }
  }));

  const total = pairs.length;
  const rows = await api.waitingRows(pairs, MAX_ROWS);
  const one = rows.length > 1 && rows.every((r) => r.account === rows[0].account); // 都在一个号里：只在标题写一次
  const out = [`现在 ${stamp(t)}`, '', `账号 ${accs.length} 个`, ...lines, '', total ? `没回的客户 ${total} 个${one ? `，都在 ${rows[0].account}` : ''}，等得最久的在前` : '没有没回的客户。'];
  rows.forEach((r, i) => {
    const facts = [one ? '' : r.account, r.number, waited(r.waitMinutes), r.unread ? `未读 ${r.unread}` : '', r.customer && r.customer !== r.chat ? `客户 ${r.customer}` : '', r.country, r.stage ? `阶段 ${r.stage}` : '', r.level ? `等级 ${r.level}` : '', r.tags ? `标签 ${r.tags.join('、')}` : '', r.followUpAt ? `跟进 ${r.followUpAt}` : ''].filter(Boolean);
    out.push(`${i + 1}. ${r.chat}（${facts.join('，')}）`);
    if (r.note) out.push(`   备注：${cut(r.note)}`);
    // 我们最后一句，加上客户之后说的
    const mine = r.recent.findLastIndex((m) => m.me);
    const theirs = r.recent.slice(mine + 1);
    if (mine >= 0) out.push(`   我 ${short(r.recent[mine].time, today)}：${cut(r.recent[mine].text, MAX_MINE)}`);
    if (theirs.length > MAX_THEIRS) out.push('   （前面还有，用 wa.messages 看）');
    for (const m of theirs.slice(-MAX_THEIRS)) out.push(`   客户 ${short(m.time, today)}：${cut(m.text)}`);
  });
  if (api.noCards) out.push(api.noCards);
  if (total > rows.length) out.push(`还有 ${total - rows.length} 个没列，用脚本 return wa.waiting() 看全部。`);
  const left = [[skipped.archived, '归档的'], [skipped.muted, '静音的'], [skipped.done, '用户点过办完的'], [skipped.old, '超过 7 天的']].filter(([n]) => n).map(([n, s]) => `${s} ${n} 个`);
  if (left.length) out.push(`没算进去：${left.join('，')}。`);
  // 不说的话，AI 会当成全部就这些：问「有没有人投诉」，只看没回的就回答了
  if (known > total) out.push(`另外 ${known - total} 个对话不在上面：在 script 里用 wa.chats() 列出来，wa.search 找说过的话，wa.messages 看一个人。`);
  return out.join('\n');
}

module.exports = { overview };
