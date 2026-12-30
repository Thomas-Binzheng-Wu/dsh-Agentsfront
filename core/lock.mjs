// core/lock.mjs —— 稳定目录 + 原子独占 owner 文件（2026-12-28 第三轮复核后重写）。
// 为什么不再靠文件排序/等待：mtime 排序会被「先写 tmp、后改名」的进程插队击穿（双持锁）。
// 现在：
//   - 锁目录（notes.lock/、clock.lock/、rooms.lock/ …）是稳定目录，创建后永不删除（没有 mkdir/rmdir 竞态，也不会 ENOENT）。
//   - 持有权 = 目录里的 owner 文件：写 tmp → fs.linkSync(tmp, owner) 原子独占创建（内容完整；目标已存在则 EEXIST）。
//   - 释放只删 owner（校验 pid+token），不删目录。
//   - 失效 owner（pid 已死）的回收由一个原子独占的 cleanup 标记串行化：只有创建成功者才能复核并删除 owner；
//     拿到标记后重新读 owner，只有仍确认 pid 已死才删。owner 不可读（半写/损坏）时不放行、不删除，只等。
import fs from 'node:fs';
import path from 'node:path';

export function sleepSync(ms) { const sab = new SharedArrayBuffer(4); Atomics.wait(new Int32Array(sab), 0, 0, ms); }
export function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
}
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e && e.code === 'ENOENT') return undefined; return { __bad: true }; }
}
function ownerFile(lockDir) { return path.join(lockDir, 'owner'); }
function cleanupFile(lockDir) { return path.join(lockDir, 'cleanup'); }
function tmpName(target) { return target + '.tmp-' + process.pid + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8); }
function info(token) { return { pid: process.pid, token, at: new Date().toISOString() }; }

// 原子独占创建（完整内容）：写 tmp → link 到目标（目标已存在 → exists）。
function createExclusive(target, obj) {
  const tmp = tmpName(target);
  fs.writeFileSync(tmp, JSON.stringify(obj));
  try {
    fs.linkSync(tmp, target);
    return { ok: true };
  } catch (e) {
    if (e && e.code === 'EEXIST') return { ok: false, exists: true };
    // 某些文件系统不支持硬链：退回 open 'wx' 原子创建（读方对半写 owner 按「不可读=阻塞」处理）
    try {
      const fd = fs.openSync(target, 'wx');
      try { fs.writeSync(fd, JSON.stringify(obj)); } finally { fs.closeSync(fd); }
      return { ok: true };
    } catch (e2) {
      if (e2 && e2.code === 'EEXIST') return { ok: false, exists: true };
      throw e2;
    }
  } finally {
    try { fs.unlinkSync(tmp); } catch { }
  }
}

function releaseFile(file, token) {
  try {
    const o = readJson(file);
    if (o && !o.__bad && o.token === token) { try { fs.unlinkSync(file); return true; } catch { return false; } }
  } catch { }
  return false;
}
function writeAlert(lockDir, message, detail) {
  try { fs.writeFileSync(path.join(lockDir, 'alert.txt'), JSON.stringify({ at: new Date().toISOString(), pid: process.pid, message, detail: detail || null }, null, 2)); } catch { }
}

export function readLockCleanup(lockDir) {
  const o = readJson(cleanupFile(lockDir));
  return o && !o.__bad ? o : null;
}

export function readLockOwner(lockDir) {
  const o = readJson(ownerFile(lockDir));
  return o && !o.__bad ? o : null;
}

export function lockHeldByPid(lockDir, pid) {
  const o = readJson(ownerFile(lockDir));
  return !!(o && !o.__bad && o.token && Number(o.pid) === Number(pid));
}

export function acquireLock(lockDir, waitMs = 8000) {
  fs.mkdirSync(lockDir, { recursive: true }); // 稳定目录：只建不删
  const token = process.pid.toString(36) + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  const deadline = Date.now() + Math.max(0, waitMs);
  const own = ownerFile(lockDir);
  const cleanup = cleanupFile(lockDir);
  while (true) {
    // 1) 原子独占获取
    if (createExclusive(own, info(token)).ok) { try { fs.unlinkSync(path.join(lockDir, 'alert.txt')); } catch { } return token; }
    const cur = readJson(own);
    if (cur === undefined) continue; // 刚被释放：立刻重试
    if (cur && !cur.__bad && Number(cur.pid) && Number.isFinite(Number(cur.pid))) {
      if (pidAlive(Number(cur.pid))) { if (Date.now() >= deadline) return null; sleepSync(40); continue; }
      // 2) 失效 owner：先原子独占 cleanup 标记，拿到后复核仍死才删
      const marker = createExclusive(cleanup, info(token));
      if (marker.ok) {
        let changedOwner = false;
        try {
          const cur2 = readJson(own);
          if (cur2 === undefined) changedOwner = true; // 已经没了
          else if (cur2 && !cur2.__bad && Number(cur2.pid) && !pidAlive(Number(cur2.pid))) {
            try { fs.unlinkSync(own); changedOwner = true; }
            catch (e) { writeAlert(lockDir, '无法删除已死进程的 owner（unlink 失败），稍后重试或人工处理', { error: String((e && e.message) || e), owner: cur2 }); }
          }
        } finally { releaseFile(cleanup, token); }
        // 第五轮复核：清理成功后允许一次立即原子尝试（即使 waitMs=0 的 clock 也要能拿到锁）
        if (changedOwner) continue;
        if (Date.now() >= deadline) return null; // 失败路径仍限时（unlink 持续失败不会无限自旋）
        sleepSync(40);
        continue;
      }
      // 3) cleanup 已被占用：不搬走、不删除（可能属于活进程）。
      //    第四轮复核最小保守解：陈旧 cleanup（死 pid）只报警+阻塞，等所有写方停下后人工清理；不自动在线回收。
      const mo = readJson(cleanup);
      const staleCleanup = !!(mo && !mo.__bad && Number(mo.pid) && !pidAlive(Number(mo.pid)));
      if (mo && mo.__bad) writeAlert(lockDir, 'cleanup 标记不可读（不能确定归属）；不自动清理，确认无写方后人工删除', { cleanupFile: cleanup });
      else if (staleCleanup) writeAlert(lockDir, 'cleanup 标记的持有进程已死（陈旧标记）；按保守策略不自动搬走/删除；确认所有写方停下后人工清理', { cleanupFile: cleanup, cleanupOwner: mo });
      if (Date.now() >= deadline) {
        if (staleCleanup) console.error('⚠ 锁 ' + lockDir + ' 有陈旧 cleanup 标记（pid ' + mo.pid + ' 已死）；已写 alert；保守不自动清理，确认没有写方运行后请手动删掉 ' + cleanup);
        return null;
      }
      sleepSync(40); continue;
    }
    // 4) owner 不可读 / 损坏：不放行、不删除，只等
    if (Date.now() >= deadline) return null;
    sleepSync(40);
  }
}

export function releaseLock(lockDir, token) { return releaseFile(ownerFile(lockDir), token); }

export function clearLockOwnedBy(lockDir, pid) {
  let removed = false;
  for (const name of ['owner', 'cleanup']) {
    const f = path.join(lockDir, name);
    const o = readJson(f);
    if (o && !o.__bad && Number(o.pid) === Number(pid)) { try { fs.unlinkSync(f); removed = true; } catch { } }
  }
  return removed;
}
