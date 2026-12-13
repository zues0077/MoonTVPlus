/* eslint-disable @typescript-eslint/no-explicit-any,no-console */

import { NextRequest, NextResponse } from 'next/server';

import { getAuthInfoFromCookie } from '@/lib/auth';
import { getConfig } from '@/lib/config';
import { API_CONFIG } from '@/lib/config';
import { parseJsonLosslessIntegers } from '@/lib/json';

export const runtime = 'nodejs';

/**
 * 视频源可用性检测（修复版）
 *
 * 修复要点（针对原实现"并发自伤 + 一键误禁"）：
 * 1. 有限并发（默认 5）替代 apiSites.map 全并发，避免同 IP 突发被采集站 403/429/超时。
 * 2. 单源超时从 10s 放宽到 25s，慢源不再被一律掐断。
 * 3. 每个源请求之间加入小间隔（默认 120ms），进一步削峰。
 * 4. 区分"源本身失效"与"临时性失败"：
 *    - 超时 / 连接错误 / 403 / 429 / 5xx 视为临时失败，标记 no_results（不进 invalid 禁用列表）；
 *    - 只有拿到响应、但确实无法解析出任何条目时才判 invalid。
 * 5. 临时失败自动重试 1 次。
 * 6. 判定放宽：接口能返回非空 list 即认为源存活（valid），不再要求标题精确包含关键词——
 *    原逻辑对"第一页排序不含关键词"的活源假阴性严重。
 *
 * SSE 事件格式与 status 取值（valid | no_results | invalid）保持不变，前端无需改动。
 */

const CONCURRENCY = 8;          // 并发 worker 数（削峰，避免同IP突发被限流）
const PER_REQUEST_DELAY = 80;   // 每个请求后的削峰间隔(ms)
const TIMEOUT_MS = 15000;       // 单源超时（放宽但不过长）
const RETRY_DELAY_MS = 600;     // 临时失败重试间隔
const MAX_RETRIES = 1;          // 仅对 HTTP 403/429 等快速失败重试（超时不重试）

type ValidateStatus = 'valid' | 'no_results' | 'invalid';

interface ValidateOutcome {
  status: ValidateStatus;
  message?: string;
  transient?: boolean; // 临时失败（超时/网络/限流），不应被批量禁用
}

/** 判断是否为"临时性失败"（不应导致源被禁用） */
function isTransientError(status?: number, message = ''): boolean {
  if (status !== undefined && (status === 403 || status === 429 || status === 408 || status >= 500)) return true;
  const m = message.toLowerCase();
  return (
    m.includes('abort') ||
    m.includes('timeout') ||
    m.includes('timed out') ||
    m.includes('econnreset') ||
    m.includes('econnrefused') ||
    m.includes('socket') ||
    m.includes('network') ||
    m.includes('fetch failed') ||
    m.includes('eof')
  );
}

/** 对单个源做一次检测（含重试），返回最终状态 */
async function validateSite(site: any, keyword: string): Promise<ValidateOutcome> {
  const searchUrl = `${site.api}?ac=videolist&wd=${encodeURIComponent(keyword)}`;
  let lastTransient = false;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    }
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await fetch(searchUrl, {
        headers: API_CONFIG.search.headers,
        signal: controller.signal,
      });

      if (!response.ok) {
        lastTransient = isTransientError(response.status);
        // 仅对 403/429 等快速失败重试（超时/网络异常不重试，避免时长叠加）
        if (lastTransient && attempt < MAX_RETRIES && response.status < 500) continue;
        // 明确的 404 等持久性 HTTP 错误才算 invalid；其余临时错误归 no_results
        return lastTransient
          ? { status: 'no_results', message: `临时错误 HTTP ${response.status}`, transient: true }
          : { status: 'invalid', message: `HTTP ${response.status}` };
      }

      const text = await response.text();
      const data = parseJsonLosslessIntegers<any>(text);

      // 接口能返回数组（哪怕为空）说明源存活；有条目即判有效。
      if (data && Array.isArray(data.list)) {
        const total = Array.isArray(data.list) ? data.list.length : 0;
        return total > 0
          ? { status: 'valid', message: `搜索正常 (${total})` }
          : { status: 'no_results', message: '接口正常但无结果' };
      }

      // 拿到了响应但结构异常：可能是加密/HTML 载荷，归 no_results，避免误伤
      if (text && text.trim().length > 0) {
        return { status: 'no_results', message: '响应格式无法识别', transient: true };
      }
      return { status: 'invalid', message: '空响应' };
    } catch (error: any) {
      lastTransient = true; // 异常基本都是超时/网络类临时失败
      // 超时/网络异常不重试（否则叠加时长导致整批超过前端窗口），直接归 no_results
      console.warn(`验证失败 ${site.name}:`, error);
      return { status: 'no_results', message: `临时失败: ${error?.message || error}`, transient: true };
    } finally {
      clearTimeout(timeoutId);
    }
  }
  return { status: 'no_results', message: lastTransient ? '临时失败' : '未知' };
}

export async function GET(request: NextRequest) {
  const authInfo = getAuthInfoFromCookie(request);
  if (!authInfo || !authInfo.username) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const searchKeyword = searchParams.get('q');

  if (!searchKeyword) {
    return new Response(JSON.stringify({ error: '搜索关键词不能为空' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const config = await getConfig();
  const apiSites = config.SourceConfig;

  let streamClosed = false;

  const stream = new ReadableStream({
    async start(controller) {
      const encoder = new TextEncoder();
      const safeEnqueue = (data: Uint8Array) => {
        try {
          if (streamClosed || (!controller.desiredSize && controller.desiredSize !== 0)) {
            return false;
          }
          controller.enqueue(data);
          return true;
        } catch (error) {
          console.warn('Failed to enqueue data:', error);
          streamClosed = true;
          return false;
        }
      };

      const emit = (obj: unknown) => {
        if (streamClosed) return;
        safeEnqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
      };

      emit({ type: 'start', totalSources: apiSites.length });

      let completedSources = 0;
      const finishOne = () => {
        completedSources++;
        if (completedSources === apiSites.length && !streamClosed) {
          emit({ type: 'complete', completedSources });
          try {
            controller.close();
          } catch (error) {
            console.warn('Failed to close controller:', error);
          }
          streamClosed = true;
        }
      };

      // 有限并发 worker 池：共享一个游标，各 worker 取下一个源
      let cursor = 0;
      const worker = async () => {
        while (!streamClosed) {
          const idx = cursor++;
          if (idx >= apiSites.length) break;
          const site = apiSites[idx];
          const outcome = await validateSite(site, searchKeyword);
          if (streamClosed) break;
          emit({
            type: outcome.status === 'invalid' ? 'source_error' : 'source_result',
            source: site.key,
            status: outcome.status,
            transient: outcome.transient === true,
          });
          finishOne();
          if (PER_REQUEST_DELAY > 0) {
            await new Promise((r) => setTimeout(r, PER_REQUEST_DELAY));
          }
        }
      };

      const workerCount = Math.min(CONCURRENCY, Math.max(1, apiSites.length));
      await Promise.allSettled(Array.from({ length: workerCount }, () => worker()));

      // 兜底：正常情况下 finishOne 已关闭；异常时确保闭合
      if (!streamClosed) {
        emit({ type: 'complete', completedSources });
        try { controller.close(); } catch { /* already closed */ }
        streamClosed = true;
      }
    },

    cancel() {
      streamClosed = true;
      console.log('Client disconnected, cancelling validation stream');
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET',
      'Access-Control-Allow-Headers': 'Content-Type',
    },
  });
}
