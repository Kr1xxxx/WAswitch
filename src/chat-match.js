// 按名字或号码认对话：AI 接口、「开聊」、「待回复」、读消息共用同一套比较。
const normName = (s) => String(s || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
const digits = (s) => String(s || '').replace(/\D/g, '');
// 像手机号：只有数字、空格、+ - ( ) .，至少 6 位数字
const looksLikePhone = (s) => /^[+\d\s().-]+$/.test(String(s || '').trim()) && digits(s).length >= 6;
// "4915123456789@s.whatsapp.net" / "4915123456789@c.us" → "4915123456789"；群（@g.us）不算号码
const jidNumber = (jid) => (/@(?:s\.whatsapp\.net|c\.us)$/.test(String(jid || '')) ? digits(String(jid).split('@')[0].split(':')[0]) : '');

// chat：对话名称或号码；open：当前打开的对话 { title, number }（number 只有数字）
function chatMatches(chat, open) {
  if (!open) return false;
  if (looksLikePhone(chat)) {
    // 去掉开头的 0（国内拨号的 0、国际拨号的 00），允许少写或多写国家码：号码末尾相同、重合至少 8 位
    const want = digits(chat).replace(/^0+/, '');
    const same = (raw) => {
      const n = String(raw || '').replace(/^0+/, '');
      return n.length >= 6 && (n === want || (Math.min(n.length, want.length) >= 8 && (n.endsWith(want) || want.endsWith(n))));
    };
    return same(open.number) || (looksLikePhone(open.title) && same(digits(open.title)));
  }
  const want = normName(chat);
  return !!want && want === normName(open.title);
}

module.exports = { chatMatches, jidNumber, looksLikePhone };
