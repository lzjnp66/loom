// 测试不许留痕：跑之前把用户原件**挪盘**（rename 进 tests/out/shield-parked/），需要某个键时
// 临时改，跑完（等进程真的写完）再 rename 放回。
//
// 2026-11-22 事故复盘（本文件的存在理由）：旧版 shieldDb/shieldLlm/shieldIni 把原件
// **读进内存再删盘**，长套件被 shell 超时连进程树杀掉时 finally 从未执行，原件字节随进程
// 一起没了（用户 core.db/llm-keys.dat/ini 就是这样丢的）。现在一律 rename 挪盘：
//   ① 原件任何时刻都在盘上（原位或 shield-parked/），进程被杀也丢不了；
//   ② manifest.json 记账（挪了谁、原位置在哪、当时存不存在）；
//   ③ 套件启动建盾时先跑 restoreShieldOrphans()：发现上轮被杀遗留的原件**先自动归位再开跑**
//      （幂等；归位时原位若有来历不明的文件，挪进 leftovers/ 保留，绝不删）。
// 收尾写回仍带 EPERM/EBUSY 重试（H22 纪律）；重试到底仍失败时原件**本来就还在
// shield-parked/ 盘上**，大声 FAIL 并保留账目，下轮启动自动归位或人工拷回即可。
import fs from 'node:fs';
import path from 'node:path';
import { iniPath as INI, dataDir as DATA, testsRoot } from './env.mjs';

// 同步小睡（shield/restore 都是同步函数）：Atomics.wait 在 node 主线程可用。
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const PARK = path.join(testsRoot, 'out', 'shield-parked');
const MANIFEST = path.join(PARK, 'manifest.json');
const LEFTOVERS = path.join(PARK, 'leftovers');
// 本进程建盾挪走的条目：孤儿归位只处理**别的（已死）进程**留下的账，不碰自己刚挪的。
const owned = new Set();

function readManifest() {
  try { return JSON.parse(fs.readFileSync(MANIFEST, 'utf8')); } catch (error) { return { entries: [] }; }
}
function writeManifest(manifest) {
  fs.mkdirSync(PARK, { recursive: true });
  fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2), 'utf8');
}
function renameRetry(from, to, attempts) {
  for (let attempt = 1; ; attempt++) {
    try { fs.renameSync(from, to); return; }
    catch (error) {
      if (error.code === 'EXDEV' || attempt >= attempts) throw error;
      sleepSync(400 * attempt);   // EPERM/EBUSY：程序刚退出、杀毒/索引还握着文件
    }
  }
}
/**
 * 挪盘（rename 优先）。跨卷（EXDEV，如自测沙箱在 C: 而 PARK 在 E:）退化成
 * 「拷到 .partial → 逐字节核 → 卷内 rename 成正式名 → 删源」：任何时刻字节至少一份在盘上，
 * 被杀也不丢（半截 .partial 没有账目，孤儿归位不会认它）。
 */
function moveFile(from, to, attempts) {
  try { renameRetry(from, to, attempts); return; }
  catch (error) {
    if (error.code !== 'EXDEV') throw error;
    const tmp = to + '.partial';
    fs.copyFileSync(from, tmp);
    if (!fs.readFileSync(tmp).equals(fs.readFileSync(from)))
      throw new Error('shield: cross-volume copy mismatch ' + from);
    fs.renameSync(tmp, to);
    fs.rmSync(from, { force: true });
  }
}
function moveLiveAside(live, parkedName) {
  // 归位时原位若有文件：来历不明（测试残留，或用户在中途自启过程序新建的），一律保留。
  if (!fs.existsSync(live)) return;
  fs.mkdirSync(LEFTOVERS, { recursive: true });
  const aside = path.join(LEFTOVERS, parkedName + '.' + Date.now() + '.leftover');
  moveFile(live, aside, 3);
  console.log('shield: 归位前把原位文件挪进 leftovers 保留: ' + live + ' -> ' + aside);
}

/**
 * 孤儿原件自动归位（幂等）：manifest 里不属于本进程的条目，就是上轮被杀进程遗留的。
 * 原件 rename 回原位；原位现有文件挪进 leftovers/ 保留。建盾时自动调用，也可单独调用。
 * 「当时就不存在」的条目不动原位文件（分不清是测试残留还是用户后来新建的），只销账并大声提醒。
 */
export function restoreShieldOrphans() {
  const manifest = readManifest();
  const keep = [];
  let restored = 0;
  for (const entry of manifest.entries) {
    if (owned.has(entry.parked)) { keep.push(entry); continue; }
    const parkedFile = path.join(PARK, entry.parked);
    if (!entry.existed) {
      console.log('shield: 上轮建盾时 ' + entry.live + ' 不存在；现原位若有文件是测试残留或用户新建，请人工核对（不动它）');
      continue;   // 销账：没有原件可归位
    }
    if (!fs.existsSync(parkedFile)) {
      console.log('shield: FAIL 账上有 ' + entry.parked + ' 但备份文件不在 ' + parkedFile
        + '——请人工检查！（若原位 ' + entry.live + ' 已有完好文件，是上轮归位后没来得及销账，核对后人工销账即可）');
      keep.push(entry);   // 账留着，别把「原件可能丢了」这件事静默抹掉
      continue;
    }
    moveLiveAside(entry.live, entry.parked);
    fs.mkdirSync(path.dirname(entry.live), { recursive: true });
    moveFile(parkedFile, entry.live, 3);
    restored++;
    console.log('shield: 孤儿原件已自动归位: ' + entry.live);
    if (entry.kind === 'llm' && Array.isArray(entry.baks) && fs.existsSync(DATA)) {
      // 被杀那轮迁移产生的 ini.bak（含明文密钥副本）：不删，挪进 leftovers 留人工核对。
      for (const name of fs.readdirSync(DATA)) {
        if (!/^(?:loom|penguin-wall)\.ini\.bak-/.test(name) || entry.baks.indexOf(name) >= 0) continue;
        fs.mkdirSync(LEFTOVERS, { recursive: true });
        const aside = path.join(LEFTOVERS, name + '.' + Date.now() + '.leftover');
        renameRetry(path.join(DATA, name), aside, 3);
        console.log('shield: 上轮迁移备份挪进 leftovers 保留: ' + name);
      }
    }
  }
  if (restored || keep.length !== manifest.entries.length) writeManifest({ entries: keep });
  return restored;
}

/** 建盾挪盘：先归位孤儿，再把原件 rename 进 shield-parked/ 并记账。 */
function park(live, kind, extra) {
  restoreShieldOrphans();
  const name = kind + '__' + path.basename(live);
  const manifest = readManifest();
  if (manifest.entries.some((e) => e.parked === name))
    throw new Error('shield: 备份账上已有 ' + name + '（两个套件在并发跑？）——停，先人工核对 ' + MANIFEST);
  const existed = fs.existsSync(live);
  fs.mkdirSync(PARK, { recursive: true });
  if (existed) {
    // 跨卷时 moveFile 会先拷好核好再删源；账目在删源之前落盘，被杀也能孤儿归位。
    const parkedFile = path.join(PARK, name);
    try { renameRetry(live, parkedFile, 3); }
    catch (error) {
      if (error.code !== 'EXDEV') throw error;
      const tmp = parkedFile + '.partial';
      fs.copyFileSync(live, tmp);
      if (!fs.readFileSync(tmp).equals(fs.readFileSync(live)))
        throw new Error('shield: cross-volume copy mismatch ' + live);
      fs.renameSync(tmp, parkedFile);
      manifest.entries.push(Object.assign({ parked: name, live, existed, kind }, extra || {}));
      writeManifest(manifest);
      fs.rmSync(live, { force: true });
      owned.add(name);
      return name;
    }
  }
  manifest.entries.push(Object.assign({ parked: name, live, existed, kind }, extra || {}));
  writeManifest(manifest);
  owned.add(name);
  return name;
}

/** 收尾归位：原位现在是本进程测试写出来的文件，删掉（重试），原件 rename 回去。 */
function unpark(name) {
  const manifest = readManifest();
  const index = manifest.entries.findIndex((e) => e.parked === name);
  if (index < 0) return true;   // 账已销（孤儿归位处理过了）
  const entry = manifest.entries[index];
  const parkedFile = path.join(PARK, entry.parked);
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      if (entry.existed) {
        if (fs.existsSync(entry.live)) fs.rmSync(entry.live, { force: true });
        moveFile(parkedFile, entry.live, 1);
        if (!fs.existsSync(entry.live) || fs.existsSync(parkedFile)) throw new Error('rename did not land');
      } else {
        fs.rmSync(entry.live, { force: true });
        if (fs.existsSync(entry.live)) throw new Error('test leftover still there');
      }
      manifest.entries.splice(index, 1);
      writeManifest(manifest);
      owned.delete(name);
      return true;
    } catch (error) {
      console.log('shield: cannot restore ' + entry.live + ' (attempt ' + attempt + '): ' + (error.code || error.message));
      if (attempt < 6) sleepSync(400 * attempt);
    }
  }
  // 原件字节从没离开过盘：还在 shield-parked/ 里。账留着，下轮启动自动归位。
  console.log('shield: FAIL ' + entry.live + ' 还原失败——原件仍在 ' + parkedFile
    + '（下轮套件启动会自动归位，或人工拷回），绝不静默丢数据');
  return false;
}

export function shieldIni() {
  const parked = park(INI, 'ini');
  return { ensure, restore };

  function ensure(key, value) {
    const current = fs.existsSync(INI) ? fs.readFileSync(INI, 'utf8') : '';
    const lines = current.split(/\r?\n/).filter((line) => line.length > 0);
    let replaced = false;
    const next = lines.map((line) => {
      if (!line.startsWith(key + '=')) return line;
      replaced = true;
      return key + '=' + value;
    });
    if (!replaced) next.push(key + '=' + value);
    fs.writeFileSync(INI, next.join('\r\n') + '\r\n', 'utf8');
  }

  function restore() { return unpark(parked); }
}

const LLM_FILES = ['llm.json', 'llm-keys.dat'];

/**
 * M16 起「有没有密钥」不光看 ini：钥匙在 data\llm-keys.dat 里。要测「没密钥就不发请求」，
 * 就得先假装从来没有存过密钥——把这两份挪盘，跑完原样放回（顺带收走迁移留下的 ini 备份）。
 *
 * H22 纪律保留：挪不动就当场抛错（原件还在原位，整套停）；收尾重试 + 校验；失败大声 FAIL。
 * 挪盘语义下原件全程在盘上（原位或 shield-parked/），进程被杀也丢不了——见文件头事故复盘。
 * llm-keys.dat 的 Hidden 属性随 rename 原样保留，不再需要 attrib 补妆。
 * restore() 返回布尔：两份是否都归位成功（旧调用方不接返回值也兼容）。
 */
export function shieldLlm() {
  const baks = fs.existsSync(DATA)
    ? fs.readdirSync(DATA).filter((name) => /^(?:loom|penguin-wall)\.ini\.bak-/.test(name)) : [];
  const parked = LLM_FILES.map((name) => park(DATA + '/' + name, 'llm', { baks }));
  return {
    restore() {
      let allOk = true;
      for (const name of parked) if (!unpark(name)) allOk = false;
      // 本轮迁移新产生的 ini.bak 是测试产物（含密钥副本），收走；用户原有的一个不动。
      if (fs.existsSync(DATA)) {
        for (const name of fs.readdirSync(DATA)) {
          if (/^(?:loom|penguin-wall)\.ini\.bak-/.test(name) && baks.indexOf(name) < 0) {
            try { fs.rmSync(DATA + '/' + name, { force: true }); } catch (error) { }
          }
        }
      }
      return allOk;
    },
  };
}

/**
 * 用户 core.db/-shm/-wal 字节盾（挪盘版，2026-11-22 起进 lib——此前各套件自带
 * 「读进内存再删」的本地副本，是 11-22 丢库事故的根因）。测试期间程序建的是全新沙箱库，
 * 用户库一个字节都不碰；进程被杀原件仍在 shield-parked/，下轮自动归位。
 */
export function shieldDb() {
  const dbFiles = ['core.db', 'core.db-shm', 'core.db-wal'].map((n) => DATA + '/' + n);
  const parked = dbFiles.map((f) => park(f, 'db'));
  return {
    restore() {
      let allOk = true;
      for (const name of parked) if (!unpark(name)) allOk = false;
      return allOk;
    },
  };
}

/**
 * H16：用户真机留下的 penguin-wall.ini.bak-*（含明文密钥的回滚备份）会干扰 m16b
 * 「backupFiles[0] 应是本轮迁移备份」那条断言。跑前把它们挪出 data\（不删、不读、不打印），
 * 跑完原样放回。asideDir 用套件 out/ 下的目录（gitignored）。
 * 本就是 rename 语义；2026-11-22 补孤儿归位：上轮被杀留在 asideDir 的备份先放回 data\
 * （原位若有同名文件，挪进 asideDir 加 .leftover 后缀保留），再挪本轮的。
 */
export function shieldDataBaks(asideDir) {
  fs.mkdirSync(asideDir, { recursive: true });
  const bakName = (n) => /^(?:loom|penguin-wall)\.ini\.bak-/.test(n);
  for (const name of fs.readdirSync(asideDir)) {
    if (!bakName(name)) continue;   // .leftover 之类不认
    const from = path.join(asideDir, name);
    const live = path.join(DATA, name);
    if (fs.existsSync(live)) {
      const aside = path.join(asideDir, name + '.' + Date.now() + '.leftover');
      moveFile(live, aside, 3);
      console.log('shieldDataBaks: 归位前把原位同名文件挪开保留: ' + live + ' -> ' + aside);
    }
    fs.mkdirSync(DATA, { recursive: true });
    moveFile(from, live, 3);
    console.log('shieldDataBaks: 孤儿备份已自动归位: ' + live);
  }
  const moved = [];
  if (fs.existsSync(DATA)) {
    for (const name of fs.readdirSync(DATA)) {
      if (!bakName(name)) continue;
      const to = path.join(asideDir, name);
      fs.rmSync(to, { force: true });
      moveFile(path.join(DATA, name), to, 3);
      moved.push(name);
    }
  }
  return {
    moved,
    restore() {
      for (const name of moved) {
        const from = path.join(asideDir, name);
        if (!fs.existsSync(from)) continue;
        fs.rmSync(path.join(DATA, name), { force: true });
        moveFile(from, path.join(DATA, name), 3);
      }
    },
  };
}
