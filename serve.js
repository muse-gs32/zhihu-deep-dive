// serve.js — 双 Agent 知乎深潜助手 · 本地服务器（零依赖，Node 标准库 only）
//
//   node serve            # 默认 http://localhost:8787
//   PORT=3000 node serve  # 指定端口
//
// 接口：
//   GET  /            → 前端页面
//   GET  /api/hot     → 知乎热榜（公开聚合；配了 Access Secret 时走 zhihu-cli）
//   GET  /api/ask?q=问题  → SSE 流：step（Agent 日志）、memory（共享记忆快照）、
//                           done（终稿 JSON）、error
//   GET  /api/status  → LLM 模式与检索渠道状态
// 运行记录落盘到 ./data/runs/<时间戳>.json（已 gitignore）。

// 让 Node 的 fetch 遵守系统代理环境变量（本开发机的出口代理需要它；
// 用户本机没有代理变量时无任何影响，也可用 NODE_USE_ENV_PROXY=1 node serve 启动）。
process.env.NODE_USE_ENV_PROXY ||= '1';

import { createServer } from 'node:http';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDeepDive } from './lib/agents.js';
import { getHot } from './lib/retrieve.js';
import { llmMode } from './lib/llm.js';

const here = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const RUNS_DIR = join(here, 'data', 'runs');

const INDEX_HTML = readFileSync(join(here, 'public', 'index.html'), 'utf8');

let busy = false;

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj, null, 2));
}

function saveRun(result) {
  try {
    mkdirSync(RUNS_DIR, { recursive: true });
    const name = new Date().toISOString().replace(/[:.]/g, '-') + '.json';
    writeFileSync(join(RUNS_DIR, name), JSON.stringify(result, null, 2));
    return name;
  } catch {
    return null;
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(INDEX_HTML);
    return;
  }

  if (url.pathname === '/api/status') {
    sendJson(res, 200, {
      llmMode: llmMode(),
      zhihuCli: Boolean(process.env.ZHIHU_ACCESS_SECRET),
      note: llmMode() === 'none'
        ? '未配置 LLM：请设置 GEMINI_API_KEY（推荐，直连完整输出）'
        : llmMode() === 'helper'
          ? '使用本地 gemini helper（回答会自动控制篇幅；配置 GEMINI_API_KEY 可获得完整长文）'
          : '直连 Gemini REST',
    });
    return;
  }

  if (url.pathname === '/api/hot') {
    try {
      const hot = await getHot(10);
      sendJson(res, 200, hot);
    } catch (e) {
      sendJson(res, 200, { items: [], source: 'none', error: String(e.message || e) });
    }
    return;
  }

  if (url.pathname === '/api/ask') {
    const q = (url.searchParams.get('q') || '').trim();
    if (!q) { sendJson(res, 400, { error: '缺少问题参数 q' }); return; }
    if (q.length > 200) { sendJson(res, 400, { error: '问题过长（≤200 字）' }); return; }
    if (busy) { sendJson(res, 409, { error: '已有一次深潜进行中，请稍后再试' }); return; }
    busy = true;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const send = (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
    const started = Date.now();
    try {
      const result = await runDeepDive(q, send);
      const file = saveRun(result);
      send({ type: 'done', answer: result.answer, draft: result.draft, memory: result.memory, runFile: file, ms: Date.now() - started });
    } catch (e) {
      send({ type: 'error', message: String(e.message || e) });
    } finally {
      busy = false;
      res.end();
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

server.listen(PORT, () => {
  console.log(`双 Agent 知乎深潜助手 running at http://localhost:${PORT}`);
  console.log(`LLM 模式: ${llmMode()}（直连需 GEMINI_API_KEY；未配置时用本地 gemini helper）`);
  console.log(`知乎检索: ${process.env.ZHIHU_ACCESS_SECRET ? 'zhihu-cli（已配 Access Secret）' : '公开渠道（DDG + 热榜聚合；配 ZHIHU_ACCESS_SECRET 可接 zhihu-cli）'}`);
});
