// lib/llm.js — Gemini 调用（零依赖，Node 标准库 only）
//
// 两种调用方式（按顺序尝试）：
//   1. 直连 REST：环境变量 GEMINI_API_KEY 存在时使用，请求
//      generativelanguage.googleapis.com，完整输出，无截断。演示/部署推荐。
//   2. 本地 helper：未配置 key 时，若本机存在 gemini CLI helper（环境变量
//      GEMINI_CLI 指定路径，或默认 ~/workspace/custom-connectors/custom.gemini/bin/gemini.py），
//      通过子进程调用它生成。helper 的输出会被截断在约 4000 字符 JSON，
//      因此提示词会要求回答紧凑；直连方式无此限制。
// 两种方式都不把 key 写进代码、日志或仓库。

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const REST_HOST = 'generativelanguage.googleapis.com';
const DEFAULT_HELPER = join(homedir(), 'workspace/custom-connectors/custom.gemini/bin/gemini.py');

function helperPath() {
  if (process.env.GEMINI_CLI && existsSync(process.env.GEMINI_CLI)) return process.env.GEMINI_CLI;
  if (existsSync(DEFAULT_HELPER)) return DEFAULT_HELPER;
  return null;
}

export function llmMode() {
  if (process.env.GEMINI_API_KEY) return 'rest';
  if (process.env.LLM_API_KEY) return 'openai';
  if (helperPath()) return 'helper';
  return 'none';
}

// OpenAI 兼容端点（Groq / SambaNova / NVIDIA 等）：LLM_API_KEY 必填，
// LLM_BASE_URL 默认 Groq，LLM_MODEL 默认 openai/gpt-oss-120b。
async function generateOpenAI(prompt) {
  const base = (process.env.LLM_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/$/, '');
  const model = process.env.LLM_MODEL || 'openai/gpt-oss-120b';
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.LLM_API_KEY}` },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.7,
      max_tokens: 4096,
    }),
    signal: AbortSignal.timeout(90000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`LLM REST ${res.status}: ${body.slice(0, 200)}`);
  }
  const out = await res.json();
  const text = out?.choices?.[0]?.message?.content || '';
  if (!text) throw new Error('LLM REST 返回空内容');
  return text;
}

function extractText(out) {
  const parts = out?.candidates?.[0]?.content?.parts || [];
  return parts.map((p) => p.text || '').join('');
}

async function generateRest(prompt, model) {
  const url = `https://${REST_HOST}/v1beta/models/${model}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.7, maxOutputTokens: 4096 },
    }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Gemini REST ${res.status}: ${body.slice(0, 200)}`);
  }
  const out = await res.json();
  const text = extractText(out);
  if (!text) throw new Error('Gemini REST 返回空内容');
  return text;
}

// 从可能被截断的 helper JSON 输出里抢救 text 字段。
function salvageText(raw) {
  const m = raw.match(/"text":\s*"/);
  if (!m) return '';
  let rest = raw.slice(m.index + m[0].length);
  // 找到未转义的收尾引号；截断的输出没有收尾引号，直接取到结尾。
  let out = '';
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (ch === '\\') { out += rest.slice(i, i + 2); i++; continue; }
    if (ch === '"') break;
    out += ch;
  }
  try {
    return JSON.parse(`"${out}"`);
  } catch {
    return out.replace(/\\n/g, '\n').replace(/\\"/g, '"');
  }
}

function generateHelper(prompt, model) {
  const helper = helperPath();
  return new Promise((resolve, reject) => {
    execFile('python3', [helper, 'generate', model, prompt], { timeout: 90000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        // 只保留最后一行有意义的错误（如 HTTP Error 503），不要把整段
        // traceback（含完整提示词）往上抛。
        const lines = String(stderr || err.message || '').split('\n').map((l) => l.trim()).filter(Boolean);
        const meaningful = lines.reverse().find((l) => /Error|error|503|429|500|timeout|Timeout/i.test(l)) || lines[0] || err.message;
        return reject(new Error(`gemini helper 调用失败: ${String(meaningful).slice(0, 200)}`));
      }
      const raw = String(stdout || '');
      try {
        const text = extractText(JSON.parse(raw));
        if (text) return resolve(text);
      } catch { /* 截断导致 JSON 不完整，走抢救分支 */ }
      const salvaged = salvageText(raw);
      if (salvaged) return resolve(salvaged);
      reject(new Error('gemini helper 未返回可用文本'));
    });
  });
}

function isTransient(err) {
  const m = String(err && err.message || err);
  return /503|429|500|502|504|overloaded|Service Unavailable|timeout|Timeout|ECONNRESET|ETIMEDOUT/i.test(m);
}

export async function generate(prompt, model = DEFAULT_MODEL) {
  const mode = llmMode();
  if (mode === 'none') throw new Error('未配置 LLM：请设置 GEMINI_API_KEY，或在本机安装 gemini helper 后重试');
  const fn = mode === 'rest' ? generateRest : mode === 'openai' ? generateOpenAI : generateHelper;
  try {
    return await fn(prompt, model);
  } catch (e) {
    if (!isTransient(e)) throw e;
    await new Promise((r) => setTimeout(r, 5000));
    return fn(prompt, model);
  }
}
