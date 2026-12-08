'use client';

import { SESSION_TOKEN_KEY } from './auth-provider';

export async function apiRequest<T = unknown>(
  path: string,
  options?: RequestInit
): Promise<T> {
  const token = localStorage.getItem(SESSION_TOKEN_KEY);

  if (!token) {
    window.location.href = '/login';
    throw new Error('未登录');
  }

  const response = await fetch(path, {
    ...options,
    headers: {
      ...(options?.headers || {}),
      'Content-Type': 'application/json',
      'x-session': token,
    },
  });

  if (response.status === 401) {
    localStorage.removeItem(SESSION_TOKEN_KEY);
    window.location.href = '/login';
    throw new Error('登录已过期，请重新登录');
  }

  // 后端异常时（Next 错误页、反代 502 等）可能返回 HTML 而非 JSON，
  // 直接 response.json() 会抛 "Unexpected token '<'"，用户完全看不懂。
  // 这里先取文本再尝试解析，保证任何情况下都能给出可读的错误信息。
  const rawText = await response.text();
  let data: unknown = null;
  let parseFailed = false;
  if (rawText) {
    try {
      data = JSON.parse(rawText);
    } catch {
      parseFailed = true;
    }
  }

  if (parseFailed) {
    const snippet = rawText.replace(/\s+/g, ' ').slice(0, 120);
    throw new Error(
      `服务返回异常（HTTP ${response.status}）：${snippet || '空响应'}${
        response.status >= 500 ? '，请查看服务端日志' : ''
      }`
    );
  }

  const payload = (data ?? {}) as { error?: string; message?: string };

  if (!response.ok) {
    throw new Error(payload.error || payload.message || `请求失败（HTTP ${response.status}）`);
  }

  return (data ?? {}) as T;
}
