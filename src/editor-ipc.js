// 编辑账号页（新建和修改共用）的接口：读表单、查本机代理端口、测试代理、保存。
// 从 main.js 拆出来。会变的界面状态（accounts、page、activeId 等）通过 ctx 读写，见 main.js 里的 ctx。
const { safeStorage } = require('electron');
const crypto = require('crypto');
const fingerprint = require('./fingerprint');
const proxy = require('./proxy');
const ports = require('./ports');
const { canEncrypt } = require('./secure-storage');
const { newAccountId } = require('./account-id');
const EMOJI = require('./emoji/list');

function setupEditorIpc(ctx) {
  const {
    handleShell, findAcc, isParked, isLite, visibleAccounts, nextName, nextColor, cleanNote, cleanPhone, applyPhone,
    COLORS, LITE_SCHEMES, newLiteKey, regionName, exitIps, exitChanges, recordExit, problems,
    saveAccounts, startAccount, startLite, createView, destroyView, dropBootQueued, refresh, notifier,
  } = ctx;
  // 新号的图标：随机挑一个别的号没用的
  const nextEmoji = () => EMOJI.pick(ctx.accounts.map((a) => a.emoji));
  let saving = false; // 保存互斥锁，防并发双击保存创建重复账号
  let lastTest = null; // 编辑页最近一次测试的结果，保存时记下出口所在地
  let testGeneration = 0;
  const resetTest = () => { lastTest = null; testGeneration += 1; };
  const testIdentity = (acc, text, password, mode) => {
    const parsed = proxy.parse(String(text || ''));
    return crypto.createHash('sha256').update(JSON.stringify([
      acc?.id || null, mode, parsed?.display || '', parsed?.error || '',
      proxy.passwordFor(acc?.proxy || '', acc?.proxyPassword || '', String(text || ''), password),
    ])).digest('hex');
  };
  const groupIdOf = (acc) => (acc && acc.groupId && ctx.groups.some((g) => g.id === acc.groupId) ? acc.groupId : '');

  handleShell('editor:load', (id) => {
    resetTest();
    const acc = findAcc(id);
    return {
      id: acc ? acc.id : null,
      isNew: !acc,
      name: acc ? acc.name : String(ctx.editorPrefill?.name || nextName()).slice(0, 40),
      note: acc ? acc.note : '',
      phone: acc ? acc.phone : '',
      color: acc ? acc.color : ctx.editorColor || nextColor(),
      emoji: acc ? acc.emoji : ctx.editorEmoji || nextEmoji(),
      proxy: acc ? acc.proxy : '',
      hasPassword: !!(acc && acc.proxyPassword),
      uiLanguage: fingerprint.UI_LANGUAGE_LABEL,
      mode: acc ? acc.mode : 'web',
      allowCalls: !!(acc && acc.allowCalls),
      // 分组：有分组时编辑页里选。新号默认放进正在看的那个号所在的组
      groups: ctx.groups.map((g) => ({ id: g.id, name: g.name })),
      groupId: groupIdOf(acc || findAcc(ctx.activeId)),
      // 新账号：还没有主号时默认就是主号
      primary: acc ? acc.primary : !ctx.accounts.some((a) => a.primary),
      primaryName: ctx.accounts.find((a) => a.primary && a.id !== id)?.name || '',
      // 别的直连号（编辑页选直连时提醒一句同一出口 IP）：网页版跟随系统代理，轻量版用真实 IP，分开算
      otherDirect: visibleAccounts().filter((a) => a.id !== id && !a.proxy && !isLite(a)).map((a) => a.name),
      otherLiteDirect: visibleAccounts().filter((a) => a.id !== id && !a.proxy && isLite(a)).map((a) => a.name),
      liteAvailable: canEncrypt(safeStorage),
      platform: process.platform,
    };
  });

  // 编辑页的代理预设：本机 7890–7899 哪些端口开着、能不能用、被哪个号占了
  handleShell('editor:ports', async (id) => {
    const list = await ports.probeAll();
    const used = ports.usage(ctx.accounts.filter((a) => !isParked(a)), id);
    return list.map((p) => ({ ...p, usedBy: used[p.port] || [] }));
  });

  // 主号的出口 IP（轻量小号不能和主号用同一个 IP）。主号没设代理时跟随系统代理，按系统代理查。
  async function primaryExit(exceptId) {
    const primary = ctx.accounts.find((a) => a.primary && a.id !== exceptId);
    if (!primary) return { ip: null };
    if (primary.proxy && exitIps.has(primary.id)) return { ip: exitIps.get(primary.id), name: primary.name };
    const res = primary.proxy ? await proxy.test(primary.proxy, proxy.decryptPassword(primary.proxyPassword)) : await proxy.testSystem();
    if (!res.ok) return { error: `查不到主号「${primary.name}」的出口 IP（${res.error}），没法确认这个号和主号不在同一个 IP，暂时不能保存。请确认主号的网络正常后再试。` };
    if (primary.proxy) recordExit(primary, res.ip);
    return { ip: res.ip, name: primary.name };
  }

  // 测试代理：返回出口 IP、所在地、时区，给出匹配的地区，并提示和别的账号出口相同。
  // 不填代理也能测：网页号按系统代理查（它就是这么上网的），轻量号查这台电脑的真实 IP
  handleShell('editor:test', async ({ id, proxy: proxyText, password, mode } = {}) => {
    resetTest();
    const generation = testGeneration;
    const acc = findAcc(id);
    const direct = !String(proxyText || '').trim();
    const lite = acc ? isLite(acc) : mode === 'lite';
    const identity = testIdentity(acc, proxyText, password, lite ? 'lite' : 'web');
    let res;
    if (direct) res = lite ? await proxy.testDirect() : await proxy.testSystem();
    else res = await proxy.test(String(proxyText || ''), proxy.passwordFor(acc ? acc.proxy : '', acc ? acc.proxyPassword : '', String(proxyText || ''), password));
    if (!res.ok) return res;
    res.country = regionName(res.country);
    const same = ctx.accounts.find((a) => a.id !== id && exitIps.get(a.id) === res.ip);
    const before = same ? null : ctx.accounts.find((a) => a.id !== id && a.lastExit && a.lastExit.ip === res.ip);
    if (same) res.sameAs = same.name;
    else if (before) { res.sameAs = before.name; res.sameAt = before.lastExit.at; }
    if (direct) res.direct = lite ? 'real' : 'system';
    // 包含模式、账号和实际凭据；旧测试晚返回也不能覆盖新的测试结果。
    if (generation === testGeneration) lastTest = { identity, ip: res.ip, label: res.country };
    return res;
  });

  handleShell('editor:save', async ({ id, name, note, phone, color, emoji, proxy: proxyText, password, mode, primary, liteConfirm, allowCalls, groupId } = {}) => {
    if (saving) return { error: '正在保存，请稍候' };
    saving = true;
    try {
      name = String(name || '').trim().slice(0, 40);
      note = cleanNote(note);
      phone = cleanPhone(phone);
      if (!name) return { error: '请填写名称' };
      if (!COLORS.includes(color)) color = nextColor();
      if (!EMOJI.valid(emoji)) emoji = findAcc(id)?.emoji || nextEmoji();
      const parsed = proxy.parse(String(proxyText || ''));
      if (parsed && parsed.error) return { error: parsed.error };
      const proxyStored = parsed ? parsed.display : '';
      // 允许通话只对网页版直连号有意义
      const callsWanted = allowCalls === true && !parsed && mode !== 'lite';
      let acc = findAcc(id);
      // 模式只在添加时选，之后不能改（换模式等于换一台关联设备）
      mode = acc ? acc.mode : (mode === 'lite' ? 'lite' : 'web');
      // 主号只能在别的账号里勾选来更换，不能直接取消
      const wantPrimary = mode === 'web' && (primary === true || !!(acc && acc.primary) || !ctx.accounts.some((a) => a.primary && a.id !== id));
      const identity = testIdentity(acc, proxyText, password, mode);
      const testedNow = lastTest && parsed && lastTest.identity === identity ? lastTest : null;
      if (mode === 'lite') {
        if (primary === true) return { error: '主号只能用网页版，不能用轻量模式' };
        if (!acc && liteConfirm !== true) return { error: '请先勾选下面的风险确认' };
        // 直连可以（用户自己选，编辑页有风险提示）；设了代理就要测试通过、出口不能和主号相同
        if (parsed && !LITE_SCHEMES.includes(parsed.scheme)) return { error: '轻量模式只支持 socks5 和 http 代理' };
        const proxyChanged = !acc || acc.proxy !== proxyStored
          || proxy.passwordFor(acc.proxy, acc.proxyPassword, String(proxyText || ''), password) !== proxy.decryptPassword(acc.proxyPassword);
        if (parsed && proxyChanged) {
          if (!testedNow) return { error: '请先点「测试」，代理测试通过后才能保存' };
          const pe = await primaryExit(id);
          if (lastTest !== testedNow) return { error: '测试结果已变化，请重新测试后保存' };
          if (pe.error) return { error: pe.error };
          if (pe.ip && pe.ip === testedNow.ip) return { error: `这个代理的出口 IP（${testedNow.ip}）和主号「${pe.name}」相同。轻量小号必须和主号用不同的 IP，请换一个代理端口或节点。` };
        }
      }

      // 后台分来的号第一次保存：填了代理必须测试通过；不填就是直连（编辑页有一行风险提示，不拦）
      if (acc && acc.teamNeedsProxy && mode === 'web' && parsed && !testedNow) return { error: '请先点「测试」，代理测试通过后才能保存' };

      // 密码：新填的优先；地址里带的其次；都没有时，只有主机、端口、用户名都没变才保留原来的，否则清掉
      const plan = proxy.passwordPlan(acc ? acc.proxy : '', String(proxyText || ''), password);
      // 重新填了同一个密码也算没改，沿用原来那份（下面比较 changed 时才不会误判）
      const keepOld = !!acc && proxy.keepOldPassword(plan, plan.kind === 'new' ? proxy.decryptPassword(acc.proxyPassword) : '');
      let encPassword = keepOld ? acc.proxyPassword : '';
      try {
        if (plan.kind === 'new' && !keepOld) encPassword = proxy.encryptPassword(plan.password);
      } catch (e) {
        return { error: e.message };
      }
      let liteKey = '';
      if (mode === 'lite' && !acc) {
        try { liteKey = newLiteKey(); } catch (e) { return { error: e.message }; }
      }
      // 换了主号、或主号换了代理：轻量小号只在保存时和主号比过出口，提醒跑一次隔离自检
      const oldPrimary = ctx.accounts.find((a) => a.primary);
      const primaryMoved = wantPrimary && oldPrimary && oldPrimary.id !== id;
      const primaryProxyChanged = wantPrimary && acc && acc.primary && acc.proxy !== proxyStored;
      const remindCheck = (primaryMoved || primaryProxyChanged) && ctx.accounts.some(isLite);
      if (wantPrimary) for (const a of ctx.accounts) if (a.id !== id) a.primary = false;

      const teamFirstSave = !!(acc && acc.teamNeedsProxy);
      if (teamFirstSave) { acc.teamNeedsProxy = false; problems.delete(acc.id); }
      if (!acc) {
        acc = { id: newAccountId(ctx.accounts), name, note, phone, phoneManual: !!phone, color, emoji, proxy: proxyStored, proxyPassword: encPassword, exitLabel: testedNow ? testedNow.label : '', fingerprint: fingerprint.generate(), muted: false, mode, primary: wantPrimary, liteKey, loggedIn: false, allowCalls: callsWanted };
        ctx.accounts.push(acc);
        if (testedNow) recordExit(acc, testedNow.ip);
        saveAccounts();
        ctx.page = 'account';
        ctx.activeId = acc.id;
        await startAccount(acc);
        refresh();
      } else if (isLite(acc)) {
        const changed = acc.proxy !== proxyStored || acc.proxyPassword !== encPassword;
        if (acc.proxy !== proxyStored) { acc.exitLabel = ''; acc.lastExit = null; exitIps.delete(acc.id); exitChanges.delete(acc.id); }
        if (testedNow) { acc.exitLabel = testedNow.label; recordExit(acc, testedNow.ip); }  // 测试过的出口所在地显示在侧栏
        acc.name = name;
        acc.note = note;
        applyPhone(acc, phone);
        acc.color = color;
        acc.emoji = emoji;
        acc.proxy = proxyStored;
        acc.proxyPassword = encPassword;
        saveAccounts();
        ctx.page = 'account';
        ctx.activeId = acc.id;
        if (changed || teamFirstSave) { dropBootQueued?.(acc.id); problems.delete(acc.id); startLite(acc); }
        // 换了代理：上面已经和主号比过；改成直连的没比过，后台再比一次
        if (changed) { ctx.primaryClash.delete(acc.id); if (!parsed) ctx.comparePrimary(); }
        refresh();
      } else {
        acc.primary = wantPrimary;
        const changed = acc.proxy !== proxyStored || acc.proxyPassword !== encPassword || acc.allowCalls !== callsWanted;
        acc.allowCalls = callsWanted;
        if (acc.proxy !== proxyStored) { acc.exitLabel = ''; acc.lastExit = null; exitIps.delete(acc.id); exitChanges.delete(acc.id); }
        if (testedNow) { acc.exitLabel = testedNow.label; recordExit(acc, testedNow.ip); }  // 测试过的出口所在地显示在侧栏
        acc.name = name;
        acc.note = note;
        applyPhone(acc, phone);
        acc.color = color;
        acc.emoji = emoji;
        acc.proxy = proxyStored;
        acc.proxyPassword = encPassword;
        saveAccounts();
        ctx.page = 'account';
        ctx.activeId = acc.id;
        if (changed || teamFirstSave) {
          dropBootQueued?.(acc.id);
          destroyView(acc.id);
          problems.delete(acc.id);
          await startAccount(acc);
        }
        refresh();
      }
      // 选了别的分组：放到那个组的最后（没传就不动）
      if (typeof groupId === 'string' && groupId !== groupIdOf(acc) && (!groupId || ctx.groups.some((g) => g.id === groupId))) ctx.moveAccount(acc.id, groupId, null);
      notifier.refresh();
      // 不弹窗提醒去自检：后台自动和主号比一次出口，撞了在侧栏和顶栏标出来
      if (remindCheck) ctx.comparePrimary();
      return { ok: true };
    } finally {
      saving = false;
    }
  });

  return {
    resetTest, // 打开编辑页时清掉上一次的测试结果，并作废尚未返回的测试
  };
}

module.exports = { setupEditorIpc };
