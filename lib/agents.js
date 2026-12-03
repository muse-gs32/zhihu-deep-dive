// lib/agents.js — 双 Agent 编排 + 共享记忆（零依赖，Node 标准库 only）
//
// 两个 Agent 通过一份共享记忆（SharedMemory）协作，全程不靠对方私下传话：
//   - 深潜搜索 Explorer：负责检索。每一轮按记忆里的「缺口」生成针对性查询，
//     把标题/摘要/链接写进记忆的 sources，并记录本轮查了什么。
//   - 综合撰写 Synthesizer：负责成文。先读记忆写初稿并标出「缺口」
//     （初稿里站不住脚、缺证据、缺反方的地方），再读补挖后的记忆写终稿。
// 「深潜」就是这个循环：初稿暴露缺口 → 针对性再挖一轮 → 终稿。默认最多 2 轮
// 检索（第 1 轮广撒网，第 2 轮按缺口补挖）；若初稿无缺口则只跑 1 轮。
// 每次记忆写入都会产生一条事件，前端实时展示；整份记忆随运行记录落盘。

import { generate, llmMode } from './llm.js';
import { searchRound } from './retrieve.js';

export function newMemory(question) {
  return {
    question,
    startedAt: new Date().toISOString(),
    llmMode: llmMode(),
    facts: [],       // { text, sourceIndex }
    sources: [],     // { title, url, snippet, origin, round }
    gaps: [],        // { text, round, resolved }
    rounds: [],      // { round, queries, found }
    viewpoints: { pro: [], con: [] },
    events: [],      // { at, agent, text }
  };
}

function log(memory, agent, text, emit) {
  const ev = { at: new Date().toISOString(), agent, text };
  memory.events.push(ev);
  if (emit) emit({ type: 'step', agent, text, at: ev.at });
}

function sourceBlock(memory, maxSources = 14) {
  return memory.sources.slice(0, maxSources).map((s, i) =>
    `[${i + 1}] ${s.title}（${s.origin}，第 ${s.round} 轮）\n${s.url}\n${s.snippet || ''}`).join('\n\n');
}

const DRAFT_PROMPT = (memory) => `你是一名严谨的中文深度撰写助手。请基于下面检索到的资料，为问题写一份初稿，并诚实标出证据缺口。
只使用资料里的内容；不要编造数据、不要编造不存在的来源；不确定的写“未证实”。

问题：${memory.question}

资料：
${sourceBlock(memory)}

只输出 JSON（不要 markdown 包裹），格式：
{"draft": "初稿正文，约 600-900 字，分 2-3 段，关键论断后用 [n] 标注来源编号",
 "gaps": ["缺口1：初稿里哪句话证据不足，需要补查什么", "缺口2：……（最多 3 条；无缺口时为空数组）"],
 "pro": ["支持方观点（来自资料，简述）"],
 "con": ["反方观点（来自资料，简述；若无则为空数组）"]}`;

const FINAL_PROMPT = (memory, draft) => `你是一名严谨的中文深度撰写助手。基于全部检索资料与初稿，写最终深潜答案。
只使用资料里的内容；不要编造数据、不要编造不存在的来源；不确定的写“未证实”。
回答控制在 1200-1800 字。引用格式 [n]，编号对应下面资料编号。

问题：${memory.question}

初稿：
${draft}

资料（第 1-2 轮检索汇总）：
${sourceBlock(memory, 20)}

只输出 JSON（不要 markdown 包裹），格式：
{"answer": "最终答案全文，分段清晰，论断后带 [n] 引用",
 "key_points": ["要点1（带 [n]）", "要点2", "要点3"],
 "opposing": ["反方观点1", "反方观点2（若无则为空数组）"],
 "followups": ["值得继续追问的问题1", "问题2", "问题3"],
 "unverified": ["仍未证实、需要读者自行核实的事（若无则为空数组）"]}`;

function parseJsonLoose(text) {
  const raw = String(text || '').trim();
  try { return JSON.parse(raw); } catch { /* 尝试从文本中抠出第一个 JSON 对象 */ }
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(raw.slice(start, end + 1)); } catch { /* fallthrough */ }
  }
  return null;
}

export async function runDeepDive(question, emit) {
  const memory = newMemory(question);
  const send = (ev) => { if (emit) emit(ev); };
  const emitMemory = () => send({ type: 'memory', memory: publicMemory(memory) });

  log(memory, 'explorer', `收到问题，开始第 1 轮检索：知乎站内 + 全网。`, send);
  const r1 = await searchRound(question, 6);
  const base = memory.sources.length;
  r1.sources.forEach((s) => memory.sources.push({ ...s, round: 1 }));
  memory.rounds.push({ round: 1, queries: [`site:zhihu.com ${question}`, question], found: memory.sources.length - base });
  r1.errors.forEach((e) => log(memory, 'explorer', e, send));
  log(memory, 'explorer', `第 1 轮完成：新增 ${memory.sources.length - base} 条来源（知乎 ${memory.sources.filter((s) => s.origin.includes('zhihu')).length} 条，全网 ${memory.sources.filter((s) => s.origin === 'web').length} 条）。`, send);
  emitMemory();

  if (memory.sources.length === 0) {
    throw new Error('检索未返回任何来源（网络或检索端点不可用），无法继续。');
  }

  // Synthesizer：初稿 + 缺口
  log(memory, 'synthesizer', '读入共享记忆，撰写初稿并标出证据缺口。', send);
  const draftRaw = await generate(DRAFT_PROMPT(memory));
  const draft = parseJsonLoose(draftRaw);
  if (!draft || typeof draft.draft !== 'string') {
    throw new Error('综合撰写初稿解析失败（模型未返回预期 JSON）。');
  }
  (draft.gaps || []).slice(0, 3).forEach((g) => memory.gaps.push({ text: String(g), round: 1, resolved: false }));
  memory.viewpoints.pro = (draft.pro || []).map(String);
  memory.viewpoints.con = (draft.con || []).map(String);
  log(memory, 'synthesizer', `初稿完成（约 ${draft.draft.length} 字），标出 ${memory.gaps.length} 个证据缺口。`, send);
  emitMemory();

  // Explorer：第 2 轮按缺口补挖
  if (memory.gaps.length > 0) {
    const gapQueries = memory.gaps.map((g) => g.text.replace(/^缺口\d*[：:]\s*/, '').slice(0, 40));
    log(memory, 'explorer', `按缺口补挖第 2 轮：${gapQueries.join(' / ')}`, send);
    for (const q of gapQueries) {
      const r = await searchRound(q, 4);
      const before = memory.sources.length;
      r.sources.forEach((s) => memory.sources.push({ ...s, round: 2 }));
      memory.rounds.push({ round: 2, queries: [q], found: memory.sources.length - before });
      r.errors.forEach((e) => log(memory, 'explorer', e, send));
    }
    memory.gaps.forEach((g) => { g.resolved = true; });
    log(memory, 'explorer', `第 2 轮完成：来源总数 ${memory.sources.length} 条。`, send);
    emitMemory();
  } else {
    log(memory, 'explorer', '初稿无缺口，跳过第 2 轮，直接成文。', send);
  }

  // Synthesizer：终稿
  log(memory, 'synthesizer', '读入补挖后的共享记忆，撰写最终深潜答案。', send);
  const finalRaw = await generate(FINAL_PROMPT(memory, draft.draft));
  const final = parseJsonLoose(finalRaw);
  if (!final || typeof final.answer !== 'string') {
    throw new Error('综合撰写终稿解析失败（模型未返回预期 JSON）。');
  }
  log(memory, 'synthesizer', `终稿完成（约 ${final.answer.length} 字，${(final.key_points || []).length} 个要点，${(final.opposing || []).length} 条反方观点）。`, send);
  memory.finishedAt = new Date().toISOString();
  emitMemory();

  return { memory: publicMemory(memory), answer: final, draft: draft.draft };
}

// 去掉 events 明细后的记忆快照（给前端展示与落盘用，events 另存）。
function publicMemory(memory) {
  const { events, ...rest } = memory;
  return { ...rest, eventCount: events.length };
}
