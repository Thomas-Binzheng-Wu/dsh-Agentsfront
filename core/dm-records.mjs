// core/dm-records.mjs —— 私聊记录的参与方校验（dm 展示 / 未读 / 搜索 / 总览共用）。
// 背景：pair 文件名用 '<a>--<b>' 拼接；账号 id 本身含 '--' 时不同账号组合可能共用同一个文件
// （例如 alice + dev--bob 与 alice--dev + bob 都映射到 alice--dev--bob.jsonl）。
// 因此不能按文件名拆分归属，必须按每行完整的 from/to 双向匹配；缺字段、自环、其他参与方都不算。
export function dmPairOf(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const from = msg.from, to = msg.to;
  if (typeof from !== 'string' || typeof to !== 'string' || !from || !to || from === to) return null;
  return { from, to };
}

export function dmRecordFor(msg, aId, bId) {
  const p = dmPairOf(msg);
  if (!p) return false;
  return (p.from === aId && p.to === bId) || (p.from === bId && p.to === aId);
}

export function dmTextRecordFor(msg, aId, bId) {
  return !!msg && typeof msg.text === 'string' && dmRecordFor(msg, aId, bId);
}

// threadKey 只用作结果分组键；用 JSON 数组避免 '--' 拼接本身的歧义。
export function dmThreadKey(from, to) {
  return JSON.stringify([from, to].sort());
}
