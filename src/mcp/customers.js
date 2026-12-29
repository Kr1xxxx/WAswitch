// 客户资料：按名字、号码、标签搜本机的客户名单（右侧面板里的那份），带备注和跟进时间。只读。
// 停着的号（团队收回等）名下的客户不会出现，和面板一样。
const { fold, digits } = require('./match');

// 返回匹配的客户（已排序）和总数。query 匹配名字、号码（至少 3 位数字）或标签；tag 要求标签完全一致（不分大小写）
function searchCustomers(list, { query = '', tag = '', accountId = '' } = {}) {
  const q = fold(query);
  const qd = digits(query);
  const t = fold(tag);
  const hits = [];
  for (const c of list) {
    if (accountId && c.accountId !== accountId) continue;
    const tags = (c.tags || []).map(fold);
    if (t && !tags.includes(t)) continue;
    let rank = 3;
    if (q) {
      const name = fold(c.name);
      if (name === q) rank = 0;
      else if (name.startsWith(q)) rank = 1;
      else if (name.includes(q)) rank = 2;
      else if (qd.length >= 3 && digits(c.phone).includes(qd)) rank = 1;
      else if (tags.some((x) => x.includes(q))) rank = 2;
      else continue;
    }
    hits.push({ c, rank });
  }
  // 先按匹配程度，再把有跟进时间的排前面（最早到期的在前），最后按名字
  hits.sort((a, b) => a.rank - b.rank
    || (a.c.followUpAt ? 0 : 1) - (b.c.followUpAt ? 0 : 1)
    || (a.c.followUpAt || 0) - (b.c.followUpAt || 0)
    || String(a.c.name || a.c.phone).localeCompare(String(b.c.name || b.c.phone)));
  return hits.map(({ c }) => ({
    id: c.id,
    account: c.accountName || '',
    name: c.name || '',
    phone: c.phone || '',
    tags: c.tags || [],
    note: c.note || '',
    followUpAt: c.followUpAt || 0,
  }));
}

module.exports = { searchCustomers };
