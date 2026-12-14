'use strict';
/**
 * 回归测试套件：锁定「屏蔽系统短板归因与修复方案」中的 R-001..R-006，
 * 并落实方法论要求（原值泄漏断言 / 正负例成对 / 跨文档不可关联 /
 * 声明注入 / 残留门禁 / 交叉一致性）。文件之间互相独立，不做跨文件姓名缓存。
 *
 * fixtures 全部为合成值（test/fixtures/），真实案卷由 test/real-files.test.js 门控。
 */

const { test, assert, tempDir, rmDir, makeDocx, truncValue, assertNoLeak, CODE_BRACKET_RE } = require('./helpers');
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');
const { detect, hashName } = require('../src/core/detector');
const { collectEntities } = require('../src/core/entities');
const { Vault, maskText, restoreText, buildMasked } = require('../src/core/masker');
const { maskFile, restoreFile, residualCheck } = require('../src/core/fileproc');
const { checkConsistency } = require('../src/core/consistency');

const vals = (text, type, options) =>
  detect(text, options).items.filter((i) => i.type === type).map((i) => i.value);

/* ================= R-001 地名漏检（PLACE_FORBIDDEN 移除 和/同） ================= */

test('R-001 地名漏检：望湖镇/湖滨村（无引导词链路）应检出', () => {
  const t = '临江市望湖镇湖滨村祠堂侧';
  const addrs = vals(t, 'address');
  assert.ok(addrs.some((v) => v.includes('望湖镇') && v.includes('湖滨村')),
    `应检出完整地址: ${JSON.stringify(addrs)}`);
  // 正例成对：「和」作地名字（政和县）与「同」（会同县）也应是可检出地名
  assert.ok(vals('政和县人民法院受理', 'address').length === 0,
    '政和县应整体按机构处理，不拆出残缺地址');
  // 负例成对：普通叙述仍不当地址（禁用表保留其余功能字）
  const neg = detect('我今天要向组织我分别收受望湖中学南校区食堂负责人李四14万元现金');
  assert.strictEqual(neg.items.filter((i) => i.type === 'address').length, 0,
    '普通叙述不应被当成地址');
});

test('R-001 链首叙述不吞入地址值，纯行政区划不屏蔽', () => {
  assert.strictEqual(vals('被告住临江市望湖镇。', 'address').length, 0);
  const t = '被告住临江市望湖镇湖滨村18号。';
  const addrs = vals(t, 'address');
  assert.ok(addrs.every((v) => !/^[告住]/.test(v)), `链首叙述被吞入: ${JSON.stringify(addrs)}`);
  assert.ok(addrs.some((v) => v === '临江市望湖镇湖滨村18号'), JSON.stringify(addrs));
});

/* ================= R-002 地址-机构复合体（村+村民委员会） ================= */

test('R-002 复合体：湖滨村村民委员会整体识别为机构', () => {
  const t = '湖滨村村民委员会出具证明。';
  const orgs = vals(t, 'org');
  assert.ok(orgs.includes('湖滨村村民委员会'), JSON.stringify(orgs));
  const v = new Vault();
  const m = maskText(t, v);
  assertNoLeak(m.masked, '湖滨村村民委员会', 'R-002');
  assert.ok(m.masked.includes('某村……村民委员会〔机构·'), m.masked);
  assert.strictEqual(restoreText(m.masked, v).text, t, '复合体往返应逐字一致');
});

test('R-002 复合体：公权力机关与基层站所不再类别排除，带层级即屏蔽', () => {
  assert.ok(vals('线索移交给望湖镇派出所', 'org').includes('望湖镇派出所'), '望湖镇派出所');
  assert.ok(vals('材料已交望湖镇司法所备案', 'org').includes('望湖镇司法所'),
    '望湖镇司法所: ' + JSON.stringify(vals('材料已交望湖镇司法所备案', 'org')));
  assert.ok(vals('临江市望湖区人民法院刑事审判法庭', 'org').some((v) => v.includes('人民法院')),
    '人民法院: ' + JSON.stringify(vals('临江市望湖区人民法院刑事审判法庭', 'org')));
  // 众人皆知的大型银行无层级信息，自然不屏蔽；动词字「交」仍不得作为字号断点，
  // 否则同类字号（交投集团）会被截断。
  assert.strictEqual(vals('该公司向交通银行申请贷款', 'org').length, 0, '交通银行');
  assert.ok(vals('武汉交投集团承接项目', 'org').includes('武汉交投集团'), '交投集团');
});

/* ================= R-003 误屏蔽负例（张贴 / 笔录 / 原告方） ================= */

test('R-003 负例：「被告二张贴」「调查笔录」「原告方」不得屏蔽', () => {
  const negs = [
    '问：被告二张贴了公告。',
    '本次庭审制作调查笔录一份。',
    '原告方表示不同意。',
    '笔录经双方核对，均已记载无误。',
    '答：以上笔录我看过，和我说的相符。',
  ];
  for (const t of negs) {
    const names = vals(t, 'name');
    assert.strictEqual(names.length, 0, `${t} → 误屏蔽: ${JSON.stringify(names)}`);
  }
});

/* ================= R-003b 误屏蔽负例（知名机构 / 县级地名 / 普通词 / 泛指主体） ================= */

test('R-003b 负例：众人皆知的机构、单级地名、常用词、泛指主体不得屏蔽', () => {
  for (const t of ['中国建设银行', '中国农业银行', '中国移动']) {
    assert.strictEqual(vals(t, 'org').length, 0, `${t} 不应作为敏感主体: ${JSON.stringify(vals(t, 'org'))}`);
  }
  assert.strictEqual(vals('在渡溪县教师培训后勤服务', 'address').length, 0,
    JSON.stringify(vals('在渡溪县教师培训后勤服务', 'address')));
  assert.strictEqual(vals('在南京市一家宾馆', 'org').length, 0,
    JSON.stringify(vals('在南京市一家宾馆', 'org')));
  assert.strictEqual(vals('在南京市一家宾馆', 'address').length, 0,
    JSON.stringify(vals('在南京市一家宾馆', 'address')));
  // 纯行政区划籍贯（省 + 县/市）属于公开信息，不按地址屏蔽
  assert.strictEqual(vals('汉东渡溪人', 'address').length, 0,
    JSON.stringify(vals('汉东渡溪人', 'address')));
  // 「张罗」由明确身份字段确认；单句不猜，传播时只命中姓名，不命中「商议」。
  assert.strictEqual(vals('食堂负责人张罗商议', 'name').length, 0);
  const known = collectEntities(['证人：张罗。', '食堂负责人张罗商议', '我跟张罗说', '将张罗微信也删除了']);
  assert.deepStrictEqual(vals('食堂负责人张罗商议', 'name', { knownEntities: known }), ['张罗']);
  // 正例成对：具体支行仍按机构处理，具体道路门牌仍识别。
  assert.ok(vals('该公司向中国工商银行深圳支行贷款', 'org').includes('中国工商银行深圳支行'), '具体支行');
  assert.strictEqual(vals('案发地合肥市，另一现场在颍上县城关镇', 'address').length, 0, '纯行政区划');
  assert.ok(vals('案发地合肥市西湖大道138号', 'address').includes('合肥市西湖大道138号'), '具体地址');
  assert.ok(vals('被告系临江市金源商务宾馆员工', 'org').includes('临江市金源商务宾馆'), '具体宾馆');
  // 机构简称（<6 字）不单独屏蔽，且不得把前面主体与支付动词一起吞进字号
  assert.deepStrictEqual(vals('渡溪县师资培训中心支付九洲公司', 'org'), ['渡溪县师资培训中心'],
    JSON.stringify(vals('渡溪县师资培训中心支付九洲公司', 'org')));
  assert.deepStrictEqual(
    vals('江西九洲书社教育科技有限公司（以下简称九洲公司），后面九洲公司继续履约', 'org'),
    ['江西九洲书社教育科技有限公司'],
    JSON.stringify(vals('江西九洲书社教育科技有限公司（以下简称九洲公司），后面九洲公司继续履约', 'org')),
  );
  assert.strictEqual(vals('九洲公司继续履约', 'org').length, 0, '简称不屏蔽');
  // 字号含「也」的酒店品牌：不能被机构断点截断成「纳」，也不能只剩地址前缀
  assert.deepStrictEqual(vals('渡溪县经开区维也纳酒店', 'org'), ['渡溪县经开区维也纳酒店'],
    JSON.stringify(vals('渡溪县经开区维也纳酒店', 'org')));
  assert.strictEqual(vals('渡溪县经开区维也纳酒店', 'address').length, 0,
    JSON.stringify(vals('渡溪县经开区维也纳酒店', 'address')));
});

/* ================= R-004 新角色标签与问答体 ================= */

test('R-004 角色标签：主持调解人/记录人/调查人/在场人 命中', () => {
  const cases = [
    ['主持调解人：陈阿满。', '陈阿满'],
    ['记录人：张三', '张三'],
    ['调查人：王芳', '王芳'],
    ['在场人：邓小满', '邓小满'],
  ];
  for (const [text, name] of cases) {
    assert.ok(vals(text, 'name').includes(name), `${text} → ${JSON.stringify(vals(text, 'name'))}`);
  }
});

test('R-004 问答体：问/答 + 冒号语境命中姓名', () => {
  assert.ok(vals('答：陈阿满，男，2003年出生', 'name').includes('陈阿满'), '答：应提供语境');
  assert.ok(vals('问：证人：张三。', 'name').includes('张三'), '人称字段应提供语境');
  // 普通答复不是姓名（「答：明白。」曾被切成「明*」）
  assert.strictEqual(vals('问：你是否明白？答：明白。', 'name').length, 0, '明白');
  assert.strictEqual(vals('审：明白吗', 'name').length, 0, '明白吗');
  // 负例成对：无冒号的单字「问/答」不再充当标签
  const negs = ['问卷调查姓名栏', '审问笔录记载', '问答环节结束'];
  for (const t of negs) {
    assert.strictEqual(vals(t, 'name').length, 0, `${t} 不应命中姓名`);
  }
});

/* ================= R-005 后置职业括注 ================= */

test('R-005 职业词和括注不单独确认，人称字段明确确认', () => {
  assert.strictEqual(vals('陈阿满（村医）赶到现场。', 'name').length, 0);
  assert.strictEqual(vals('村医陈阿满赶到现场。', 'name').length, 0);
  assert.ok(vals('证人：陈阿满。', 'name').includes('陈阿满'));
  assert.ok(vals('辩护人：张三。', 'name').includes('张三'));
  assert.strictEqual(vals('张三（之父）到庭', 'name').length, 0);
});

/* ================= R-006 盐值随机化（跨文档不可关联） ================= */

test('R-006 盐值：不同批次同值不同码，同批次同值同码', () => {
  const v1 = new Vault();
  const v2 = new Vault();
  const c1 = v1.ensureCode('name', '陈阿满');
  const c2 = v2.ensureCode('name', '陈阿满');
  assert.notStrictEqual(c1, c2, '不同 Vault 实例（跨批次）同值应不同码');
  assert.strictEqual(v1.ensureCode('name', '陈阿满'), c1, '同批次内同值应同码');
  const v3 = new Vault(v1.toJSON().salt);
  assert.strictEqual(v3.ensureCode('name', '陈阿满'), c1, '同盐应复现同码');
  const revived = Vault.fromJSON(v1.toJSON());
  assert.strictEqual(revived.ensureCode('name', '陈阿满'), c1, '持久化后同值同码');
  assert.ok(revived.lookup(c1).value === '陈阿满', '编码反查不受盐值影响');
});

test('R-006 盐值：v1 映射库（无 salt / 非 v2）不再加载', () => {
  const v = Vault.fromJSON({ v: 1, codes: { ab12cd: { v: '陈阿满', t: 'name' } } });
  assert.strictEqual(v.size, 0, '旧版映射库应被丢弃');
  assert.strictEqual(v.lookup('ab12cd'), null, '历史编码不再反查');
  assert.strictEqual(Vault.fromJSON(null).size, 0);
  assert.strictEqual(Vault.fromJSON({ codes: {} }).size, 0);
});

/* ================= 保留位收紧（首尾不得同时可见） ================= */

test('保留位：收紧后不出现首尾同时可见（证件/卡/证号/信用代码）', () => {
  const id = '330106199001015670';
  const bank = '6222020200112233456';
  const lic = '14401202080123456';
  const uscc = '91330106MA27W1QX1T';
  const v = new Vault();
  const mid = buildMasked('idCard', id, v.ensureCode('idCard', id));
  const mbank = buildMasked('bank', bank, v.ensureCode('bank', bank));
  const mlic = buildMasked('license', lic, v.ensureCode('license', lic));
  const muscc = buildMasked('uscc', uscc, v.ensureCode('uscc', uscc));
  for (const [label, masked, value] of [
    ['身份证', mid, id], ['银行卡', mbank, bank],
    ['执业证号', mlic, lic], ['信用代码', muscc, uscc],
  ]) {
    const body = masked.slice(0, masked.indexOf('〔'));
    const headVisible = body.includes(value.slice(0, 2));
    const tailVisible = body.includes(value.slice(-2));
    assert.ok(!(headVisible && tailVisible), `${label} 首尾同时可见: ${masked}`);
  }
  // 收紧后的屏蔽值仍可还原
  const t = `身份证${id}，银行卡${bank}。`;
  const v2 = new Vault();
  const m = maskText(t, v2);
  assert.strictEqual(restoreText(m.masked, v2).text, t, '收紧保留位后应逐字还原');
});

/* ================= 原值泄漏断言（全类型，消息截断） ================= */

test('泄漏断言：全类型屏蔽后原值零残留', () => {
  const t = fs.readFileSync(path.join(__dirname, 'fixtures', 'case-a.txt'), 'utf8');
  const v = new Vault();
  const { masked, items } = maskText(t, v);
  assert.ok(items.length >= 10, `应检出足够实体: ${items.length}`);
  const seen = new Set();
  for (const it of items) {
    if (seen.has(it.value)) continue;
    seen.add(it.value);
    assertNoLeak(masked, it.value, `[${it.type}]`);
  }
  assert.ok(masked.includes('330106****〔身份证·'), '身份证应为前6位 + ****');
  assert.ok(!/622202/.test(masked), '银行卡 BIN 前段不应出现在屏蔽产物');
  // 屏蔽值形态：所有编码括号都带类型标签
  for (const b of masked.match(/〔[^〔〕]*〕/g) || []) {
    assert.ok(/^〔[\u4e00-\u9fa5]{1,6}·[0-9a-f]{6,12}〕$/.test(b), `编码应带类型标签: ${b}`);
  }
});

/* ================= knownNames 跨文件持久化（哈希缓存） ================= */

test('时间词不得成为姓名种子：「被告人：现在，…」不毒化「检察院现在给你做不起诉」', () => {
  const { collectEntities } = require('../src/core/entities');
  // 冒号字段 + 逗号边界的笔录句式曾把「现在」确认为姓名，经原值/哈希传播后
  // 「检察院现在给你做不起诉」被遮成「现*〔姓名·…〕」。
  for (const t of [
    '被告人：现在，你可以走了。',
    '审判长：现在核对被告人身份。',
    '现在，男，30岁。',
    '合议庭成员：现在',
  ]) {
    assert.strictEqual([...collectEntities([t]).name].filter((v) => v === '现在').length, 0,
      `${t} → 「现在」不得入 known 集合`);
  }
  const transcript = [
    '问：鉴于你们都已经赔偿到位且被害人已经出具谅解书了，检察院现在给你做不起诉。',
    '答：好的，我接受。',
    '被告人：现在，你可以走了。',
  ].join('\n');
  const m = maskText(transcript, new Vault());
  assert.ok(!m.masked.includes('〔姓名·'), `时间词不应被遮: ${m.masked}`);
  assert.ok(m.masked.includes('检察院现在给你做不起诉'), '目标句不应改动');
});

test('姓名形状门槛：虚词开头的 2 字候选不得成为种子（有权/现在/应当），冷僻姓不受影响', () => {
  // 「即你有权为自己辩护」曾被遮成「你有*〔姓名·…〕」：冒号字段/人口学位
  // 把「有权」确认成姓名后经哈希传播全卷。旧实现用「常见姓氏白名单」拦截，
  // 结果裴/邝/冼 等不在表内的真姓全被漏掉（「被会见人：裴钱」不遮）；
  // 现改为「语法功能字」黑名单：只拦虚词首字，不判姓氏。
  for (const t of [
    '犯罪嫌疑人：有权，请记录在案。',
    '被告人：有权委托辩护人。',
    '有权，男，45岁。',
    ['诉讼权利', '有权'],
    '被告人：应当，请核对。',
    '被害人：包括本案共三人。',
    '被害人：查明事实后另行处理。',
    '被害人：尚未到案。',
  ]) {
    const blocks = Array.isArray(t) ? t : [t];
    const bad = [...collectEntities(blocks).name].filter((v) => /^(?:有权|应当|包括|查明|尚未)$/.test(v));
    assert.deepStrictEqual(bad, [], `${JSON.stringify(blocks)} → 虚词不得入 known 集合`);
  }
  // 冷僻姓 / 首字为姓的 2 字真名必须照常确认
  for (const [blocks, who] of [
    [['被会见人：裴钱'], '裴钱'],
    [['被害人：邝丽，女，1987年出生。'], '邝丽'],
    [['证人：冼芳'], '冼芳'],
    [['被害人：包拯'], '包拯'],
    [['被害人：尚伟'], '尚伟'],
    [['原告：于洋'], '于洋'],
  ]) {
    assert.ok(collectEntities(blocks).name.has(who), `${JSON.stringify(blocks)} → ${who} 应确认`);
  }
  // 告知书目标句不再被遮
  const m = maskText('（三）辩护及获得法律援助、法律帮助的权利：即你有权为自己辩护，也可以委托辩护人为你辩护；你有权约见值班律师；', new Vault());
  assert.ok(!m.masked.includes('〔姓名·'), `「有权」不应被遮: ${m.masked}`);
  assert.ok(m.masked.includes('即你有权为自己辩护'), '目标句不应改动');
});

test('传播校验：毒哈希不得复活字段词（日出生/出生），真名传播不受影响', () => {
  const t = '2010年02月08日出生';
  for (const poison of ['出生', '日出生']) {
    const r = maskText(t, new Vault(), { knownNameHashes: new Set([hashName(poison)]) });
    assert.ok(!r.masked.includes('〔姓名·'), `缓存种子「${poison}」不应再遮日期: ${r.masked}`);
    assert.strictEqual(r.masked, t);
  }
  // 字段词也不得成为种子
  for (const blocks of [['出生日期', '日出生'], ['姓名：日出生'], ['日出生，男，2010年02月08日。']]) {
    const hit = [...collectEntities(blocks).name].filter((v) => /出生/.test(v));
    assert.deepStrictEqual(hit, [], `${JSON.stringify(blocks)} → 字段词不得入 known 集合`);
  }
  // 真名经哈希传播仍正常
  const ok = maskText('陈阿满到场。', new Vault(), { knownNameHashes: new Set([hashName('陈阿满')]) });
  assert.ok(ok.masked.includes('〔姓名·'), '真名传播应保留');
});

test('角色词尾同形虚词与动作谓语：不得确认「差错」「作最后」为姓名', () => {
  // 「对记载有遗漏或者差错提出补充或改正」里「或者」的「者」曾是角色词尾，
  // 「差错」被叙述动词「提出」闭合后确认成姓名，并经哈希传播把会见笔录里所有
  // 「有差错的」「如无差错」都遮掉。
  const errorSentences = [
    '三、核对听证笔录、对记载有遗漏或者差错提出补充或改正的权利。',
    '如果记载有遗漏或者差错，你有权要求补充或改正。',
    '以上的会见笔录，请你详细阅读，有差错的，可以要求进行更正。',
    '如无差错，请签名或者按印。',
  ];
  for (const t of errorSentences) {
    const names = vals(t, 'name');
    assert.deepStrictEqual(names, [], `${t} → 不得检出姓名（实际 ${JSON.stringify(names)}）`);
    assert.ok(!collectEntities([t]).name.has('差错'), `${t} → 「差错」不得入 known 集合`);
  }

  // 角色词后直接跟「作/进行/参与/予以…」这类只带动作宾语的谓语：宾语位是行为而非人。
  for (const t of [
    '法庭辩论结束，现在由被告人作最后陈述。',
    '（4）被告人可以在法庭辩论终结后作最后陈述。',
    '被告人作最后陈述',
    '辩护人参与整个审查过程，现附条件不起诉决定书',
  ]) {
    const names = vals(t, 'name');
    assert.deepStrictEqual(names, [], `${t} → 不得检出姓名（实际 ${JSON.stringify(names)}）`);
  }

  // 角色词 + 单字虚词（「受援人因涉嫌」）与文书对象名词（案件/案卷）不是姓名
  for (const t of [
    '承办过程：受援人因涉嫌犯盗窃罪被某县公安局移送审查起诉。',
    '文书用于承办人记载向受援人通报和向法律援助机构报告案件办理进展情况。',
    '辩护人详细查阅本案卷宗材料。',
  ]) {
    const names = vals(t, 'name');
    assert.deepStrictEqual(names, [], `${t} → 不得检出姓名（实际 ${JSON.stringify(names)}）`);
  }

  const transcript = [
    '审：法庭辩论结束，现在由被告人作最后陈述。',
    '审：以上的会见笔录，请你详细阅读，有差错的，可以要求进行更正。如无差错，请签名或者按印。',
    '三、核对听证笔录、对记载有遗漏或者差错提出补充或改正的权利。',
  ].join('\n');
  const m = maskText(transcript, new Vault());
  assert.strictEqual(m.masked, transcript, `整段不应有任何改动: ${m.masked}`);

  // 负例成对：真正的角色锚点 + 姓名 + 叙述动词仍应确认
  for (const [t, who] of [
    ['审判长张三宣布开庭。', '张三'],
    ['被告人欧阳明盗窃他人财物，数额较大。', '欧阳明'],
    ['被会见人：裴钱', '裴钱'],
    ['被告人张三提出异议，法庭予以支持。', '张三'],
    ['本律师担任裴钱涉嫌盗窃罪一案。', '裴钱'],
    // 「姓名 + 因 + 涉嫌」与「角色词 + 姓名 + 冒号」都要照常确认
    ['承办过程：受援人王芳因涉嫌犯盗窃罪被移送审查起诉。', '王芳'],
    ['审判长张三：现在核对身份。', '张三'],
    ['被告人李四作最后陈述。', '李四'],
  ]) {
    assert.ok(vals(t, 'name').includes(who), `${t} → ${who} 应确认`);
  }
});

test('身份锚点补强：头衔/关系名词、弱字段、被字句（校长沙悟净、总经理刘星、学生王东）', () => {
  // 真实笔录里反复出现却始终没被标注的三类姓名：
  // ① 头衔尾字不在「人/员/者/师/长/告/象」（总经理/学生）；
  // ② 姓名字段没有冒号（「姓名为王东」「客户名称为“王东”」）；
  // ③ 「姓名 + 被 + 谓语」（「原校长沙悟净被组织留置」）。
  for (const [t, who] of [
    ['渡溪实验中学原校长沙悟净被组织留置后，我约人见面。', '沙悟净'],
    ['某省某某有限公司总经理刘星贿赂2万元', '刘星'],
    ['这份姓名为王东的中国建设银行银行卡', '王东'],
    ['依法调取的客户名称为“王东”、交易卡号为“6217001730012324565”的流水', '王东'],
    ['我就将我学生王东的建行卡号及其姓名告诉他', '王东'],
  ]) {
    assert.ok(vals(t, 'name').includes(who), `${t} → ${who} 应确认（实际 ${JSON.stringify(vals(t, 'name'))}）`);
  }
  // 弱字段不得把后续定语吞进姓名
  const loose = vals('这份姓名为王东的中国建设银行银行卡', 'name');
  assert.ok(!loose.some((v) => v.length > 3), `弱字段只取姓名本身: ${JSON.stringify(loose)}`);

  // 负例成对：告尾动词与头衔泛称不得借锚点确认后续普通词
  for (const t of [
    '应当宣告缓刑：',
    '下面我把相关的权利义务告知你：',
    '该公司总经理负责食堂运营。',
    '被告人当庭被带出法庭。',
    '学生的家长到庭旁听。',
  ]) {
    assert.deepStrictEqual(vals(t, 'name'), [], `${t} → 不得检出姓名（实际 ${JSON.stringify(vals(t, 'name'))}）`);
  }
});

test('格式边界：案号六角括号〔〕/﹝﹞ 与 15 位老身份证（关键词路径）', () => {
  // 公文与检察文书的案号用六角括号（「南检刑诉〔2026〕15号」），此前整类漏遮。
  for (const [t, want] of [
    ['南检刑诉〔2026〕15号', '南检刑诉〔2026〕15号'],
    ['南检刑诉〔2026〕15号之三', '南检刑诉〔2026〕15号之三'],
    ['（2026）粤0882刑初123号', '（2026）粤0882刑初123号'],
    ['南检刑诉【2026】15号', '南检刑诉【2026】15号'],
  ]) {
    const got = detect(t).items.filter((i) => i.type === 'caseNo').map((i) => i.value);
    assert.deepStrictEqual(got, [want], `${t} → ${JSON.stringify(got)}`);
  }
  // 15 位老身份证只在「身份证号」关键词后确认；裸 15 位数字不猜。
  assert.ok(detect('身份证号440882900101123').items.some((i) => i.type === 'idCard'));
  assert.strictEqual(detect('编号 440882900101123').items.filter((i) => i.type === 'idCard').length, 0);
});

test('编号：规范性文件文号不按案号屏蔽，检察文书案号仍屏蔽', () => {
  for (const t of ['涟政发〔2026〕5号', '中办发〔2015〕60号', '法发〔2016〕14号']) {
    assert.deepStrictEqual(vals(t, 'caseNo'), [], `${t} 属机关发文编号，不应按案号屏蔽`);
  }
  for (const t of ['南检刑诉〔2026〕15号', '涟检刑诉〔2026〕25号']) {
    assert.ok(vals(t, 'caseNo').some((v) => v.includes('〔2026〕')),
      `${t} 属检察文书案号，应保持屏蔽`);
  }
});

test('地址：住所地引导词不被机构吞入，门牌尾段不再漏遮', () => {
  const t = '住所地安徽省临安市肖陇区文峰办事处时大庄141号2户';
  assert.deepStrictEqual(vals(t, 'address'),
    ['安徽省临安市肖陇区文峰办事处时大庄141号2户']);
  assert.deepStrictEqual(vals(t, 'org'), [], '完整地址不得被机构规则截断遮住');
});

test('机构：派驻关系不被前一机构吞入（调解中心驻东林区法院）', () => {
  const t = '我是调解中心驻东林区法院调解员张楚岚';
  assert.deepStrictEqual(vals(t, 'org'), ['驻东林区法院']);
  assert.deepStrictEqual(vals('驻马店市中级人民法院受理', 'org'),
    ['驻马店市中级人民法院'], '以「驻」开头的真实地名不得被误截断');
});

test('姓名：表格说明词与谓语动词不得误报（信息/催讨）', () => {
  for (const t of ['当事人信息', '送达地址（所填信息除书面特别声明更改外）', '原告多次向被告催讨']) {
    assert.deepStrictEqual(vals(t, 'name'), [], `${t} 不应检出姓名`);
  }
  assert.ok(vals('姓名：广亮', 'name').includes('广亮'), '真实姓名仍须命中');
});

test('姓名：问答/人口学误判不得入实体表并全篇传播', () => {
  const blocks = [
    '申请人：清楚。', '申请人：明白。', '女，汉族，1980年7月30日出生',
    '证明原告借给被告借款事实。', '申请人：一件。', '当事人承诺：已充分了解',
    '申请人与被申请人是什么关系？', '原告：张三，男，1980年7月30日出生',
  ];
  const known = collectEntities(blocks);
  for (const bad of ['清楚', '明白', '汉族', '借给', '借款', '一件', '承诺', '与被', '是什么', '关系']) {
    assert.ok(!known.name.has(bad), `${bad} 不得进入姓名实体表`);
  }
  assert.ok(known.name.has('张三'), '真实姓名须进入实体表');
});

test('地址：引导动词不被吞进地址值（案发地点位于X）', () => {
  const value = (t) => detect(t).items.filter((i) => i.type === 'address').map((i) => i.value);
  assert.deepStrictEqual(value('案发地点位于渡溪县湖田镇湖畔花园里小区地下车库。'),
    ['渡溪县湖田镇湖畔花园里小区地下车库']);
  assert.deepStrictEqual(value('现场在临江市望湖区人民路12号。'), ['临江市望湖区人民路12号']);
  // 以介词同形字开头的真实地名不被切坏
  assert.ok(value('于都县贡江镇红军大道1号').some((v) => v.includes('贡江镇')));
});

test('姓名：助动词主谓闭合、精确角色锚点、标题整段、财产方位锚点', () => {
  const names = (t) => detect(t).items.filter((i) => i.type === 'name').map((i) => i.value);
  // 助动词只能接在主语后：姓名 + 应当/可以/如实 应确认
  for (const [t, who] of [
    ['被告人张三应当如实供述。', '张三'],
    ['被告人张三可以委托辩护人。', '张三'],
    ['被告人张三依法行使权利。', '张三'],
    // 贪婪角色锚点被句末「辩护人」抢走时，精确角色词表仍能取到姓名
    ['被告人张三委托辩护人。', '张三'],
    ['被害人张三的诉讼代理人王芳。', '张三'],
    // 起诉书首部「角色词 + 姓名」独占一行
    ['被告人张伟', '张伟'],
    ['证人李四', '李四'],
    // 侵财句式：姓名无角色词，靠「车内/名下」等财产方位闭合
    ['将李长生车内2000元现金盗走。', '李长生'],
    ['李长生名下房产。', '李长生'],
    ['裴钱、柳如烟二人以拉车门的方式将李长生车内2000元现金盗走。', '柳如烟'],
    ['谈话对象：裴伊万（裴钱爷爷）', '裴钱'],
  ]) {
    assert.ok(names(t).includes(who), `${t} → ${JSON.stringify(names(t))}`);
  }
  // 负例成对：助动词/动词短语本身不是姓名
  for (const t of [
    '被告人应当如实供述。', '证人应当如实作证。', '被告人同意。', '被告人要求赔偿。',
    '被告人认罪认罚', '被告人到庭', '被告人上诉', '食堂负责人张罗商议',
    '自己车内现金被盗。', '单位名下车辆。', '公司名下的房产。',
    '被告人父亲到庭。', '被告人妻子到庭。', '与被害人达成谅解协议。',
  ]) {
    assert.deepStrictEqual(names(t), [], `${t} → 不得检出姓名（实际 ${JSON.stringify(names(t))}）`);
  }
  // 助动词成对：动词短语被后随助动词闭合曾把「沟通」当姓名
  assert.deepStrictEqual(names('跟检察官沟通是否能做酌定不诉'), []);
});

/* ================= 残留自检（质量门禁） ================= */

test('残留自检：正常屏蔽无 warning，残留敏感值标记 residual-pii', () => {
  const dir = tempDir('lingyu-regress-');
  try {
    const src = path.join(dir, '正常.txt');
    fs.writeFileSync(src, '原告：陈阿满，手机 13812345678。', 'utf8');
    const m = maskFile(src, new Vault());
    assert.strictEqual(m.ok, true);
    assert.strictEqual(m.warning, undefined, '正常屏蔽不应有 warning');
    assert.ok(!fs.readFileSync(m.maskedPath, 'utf8').includes('13812345678'), '原值不应残留');

    assert.strictEqual(residualCheck('电话13812345678', {}, new Set()), 'residual-pii');
    assert.strictEqual(residualCheck('电话138****5678〔手机号·ab12cd〕', {}, new Set()), undefined);
  } finally {
    rmDir(dir);
  }
});

/* ================= 交叉一致性检查（consistency.js） ================= */

test('一致性：同案卷两份文件均屏蔽干净 → ok', () => {
  const origA = fs.readFileSync(path.join(__dirname, 'fixtures', 'case-a.txt'), 'utf8');
  const origB = fs.readFileSync(path.join(__dirname, 'fixtures', 'case-b.txt'), 'utf8');
  const v = new Vault();
  const mA = maskText(origA, v);
  const mB = maskText(origB, v, { knownNames: new Set(['陈阿满', '张三', '王芳', '邓小满']) });
  const r = checkConsistency([
    { file: 'case-a.txt', original: origA, masked: mA.masked },
    { file: 'case-b.txt', original: origB, masked: mB.masked },
  ]);
  assert.deepStrictEqual(r.leaks, [], `不应有泄漏: ${JSON.stringify(r.leaks)}`);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
});

test('一致性：任一文件漏检 → 泄漏定位且样本截断', () => {
  const origA = fs.readFileSync(path.join(__dirname, 'fixtures', 'case-a.txt'), 'utf8');
  const v = new Vault();
  const mA = maskText(origA, v);
  const r = checkConsistency([
    { file: 'case-a.txt', original: origA, masked: mA.masked },
    // 模拟 case-b 漏检：屏蔽产物里残留了另一份文档确认的实体
    { file: 'case-b.txt', original: '原告陈阿满到场。', masked: '原告陈阿满到场。' },
  ]);
  assert.strictEqual(r.ok, false, '存在泄漏应判不通过');
  const leak = r.leaks.find((l) => l.files.includes('case-b.txt'));
  assert.ok(leak, JSON.stringify(r.leaks));
  assert.ok(leak.sample.endsWith('****'), `样本应截断: ${leak.sample}`);
  assert.ok(!JSON.stringify(r).includes('陈阿满'), '报告不得回显完整原值');
});

test('一致性：屏蔽产物编码与案卷映射库一致（同值同码，统一带标签）', () => {
  const origA = fs.readFileSync(path.join(__dirname, 'fixtures', 'case-a.txt'), 'utf8');
  const origB = fs.readFileSync(path.join(__dirname, 'fixtures', 'case-b.txt'), 'utf8');
  const v = new Vault();
  const mA = maskText(origA, v);
  const mB = maskText(origB, v, { knownNames: new Set(['陈阿满']) });
  const r = checkConsistency([
    { file: 'case-a.txt', original: origA, masked: mA.masked },
    { file: 'case-b.txt', original: origB, masked: mB.masked },
  ], { vault: v });
  assert.deepStrictEqual(r.codeMismatches, [], JSON.stringify(r.codeMismatches));
});

/* ================= 文件往返（防声明/缓存破坏往返） ================= */

test('往返：txt 屏蔽→还原逐字一致', () => {
  const dir = tempDir('lingyu-regress-');
  try {
    const src = path.join(dir, 'case-b.txt');
    const orig = fs.readFileSync(path.join(__dirname, 'fixtures', 'case-b.txt'), 'utf8');
    fs.writeFileSync(src, orig, 'utf8');
    const v = new Vault();
    const m = maskFile(src, v);
    const r = restoreFile(m.maskedPath, v);
    assert.strictEqual(fs.readFileSync(r.restoredPath, 'utf8'), orig, 'txt 往返应逐字一致');
  } finally {
    rmDir(dir);
  }
});
