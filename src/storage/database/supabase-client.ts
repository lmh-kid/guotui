import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { execSync } from 'child_process';
import { getReportBuffer, createWrappedFetch } from 'coze-coding-dev-sdk';

let envLoaded = false;

interface SupabaseCredentials {
  url: string;
  anonKey: string;
}

function loadEnv(): void {
  if (envLoaded || (process.env.COZE_SUPABASE_URL && process.env.COZE_SUPABASE_ANON_KEY)) {
    return;
  }

  try {
    if (process.env.COZE_SUPABASE_URL && process.env.COZE_SUPABASE_ANON_KEY) {
      envLoaded = true;
      return;
    }

    const pythonCode = `
import os
import sys
try:
    from coze_workload_identity import Client
    client = Client()
    env_vars = client.get_project_env_vars()
    client.close()
    for env_var in env_vars:
        print(f"{env_var.key}={env_var.value}")
except Exception as e:
    print(f"# Error: {e}", file=sys.stderr)
`;

    const output = execSync(`python3 -c '${pythonCode.replace(/'/g, "'\"'\"'")}'`, {
      encoding: 'utf-8',
      timeout: 10000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const lines = output.trim().split('\n');
    for (const line of lines) {
      if (line.startsWith('#')) continue;
      const eqIndex = line.indexOf('=');
      if (eqIndex > 0) {
        const key = line.substring(0, eqIndex);
        let value = line.substring(eqIndex + 1);
        if ((value.startsWith("'") && value.endsWith("'")) ||
            (value.startsWith('"') && value.endsWith('"'))) {
          value = value.slice(1, -1);
        }
        if (!process.env[key]) {
          process.env[key] = value;
        }
      }
    }

    envLoaded = true;
  } catch {
    // Silently fail
  }
}

function getSupabaseCredentials(): SupabaseCredentials {
  loadEnv();

  const url = process.env.COZE_SUPABASE_URL;
  const anonKey = process.env.COZE_SUPABASE_ANON_KEY;

  if (!url) {
    throw new Error('COZE_SUPABASE_URL is not set');
  }
  if (!anonKey) {
    throw new Error('COZE_SUPABASE_ANON_KEY is not set');
  }

  return { url, anonKey };
}

function getSupabaseServiceRoleKey(): string | undefined {
  loadEnv();
  return process.env.COZE_SUPABASE_SERVICE_ROLE_KEY;
}

/**
 * Supabase 请求的网络层重试。
 *
 * 背景：沙箱/容器出网偶发抖动时，连接阶段会直接抛
 * `TypeError: fetch failed` + `ConnectTimeoutError (UND_ERR_CONNECT_TIMEOUT)`，
 * 表现为登录失败、列表加载失败等，但重试即可恢复。这里只对「连接未建立」类
 * 错误做退避重试（请求尚未送达服务端，不会造成重复写入）。
 */
const RETRIABLE_NETWORK_ERROR =
  /fetch failed|UND_ERR_CONNECT|UND_ERR_SOCKET|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|other side closed/i;

/** 连接超时类错误不重试：已经等满超时窗口，再重试只会让用户干等更久 */
const TIMEOUT_NETWORK_ERROR = /ConnectTimeout|ETIMEDOUT|timeout/i;

function withNetworkRetry(
  baseFetch: typeof globalThis.fetch,
  maxAttempts = 3
): typeof globalThis.fetch {
  const wrapped = async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    let lastError: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        return await baseFetch(input, init);
      } catch (error) {
        lastError = error;
        const message =
          error instanceof Error
            ? `${error.message} ${String((error as { cause?: unknown }).cause ?? '')}`
            : String(error);
        const shouldRetry =
          RETRIABLE_NETWORK_ERROR.test(message) && !TIMEOUT_NETWORK_ERROR.test(message);
        if (!shouldRetry || attempt === maxAttempts - 1) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
      }
    }
    throw lastError;
  };
  return wrapped as typeof globalThis.fetch;
}

interface SupabaseGlobalOptions {
  headers?: Record<string, string>;
  fetch?: typeof globalThis.fetch;
}

function getSupabaseClient(token?: string): SupabaseClient {
  const { url, anonKey } = getSupabaseCredentials();

  let key: string;
  if (token) {
    key = anonKey;
  } else {
    const serviceRoleKey = getSupabaseServiceRoleKey();
    key = serviceRoleKey ?? anonKey;
  }

  const globalOptions: SupabaseGlobalOptions = {};
  if (token) {
    globalOptions.headers = { Authorization: `Bearer ${token}` };
  }
  let baseFetch: typeof globalThis.fetch | undefined;
  try {
    const buffer = getReportBuffer();
    if (buffer) {
      baseFetch = createWrappedFetch(buffer, 'supabase');
    }
  } catch {
    // Silent — reporting setup failure should not block client creation
  }
  globalOptions.fetch = withNetworkRetry(baseFetch ?? globalThis.fetch);

  return createClient(url, key, {
    global: globalOptions,
    db: {
      timeout: 60000,
    },
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
}

function getSupabaseAdminClient(): SupabaseClient {
  const { url } = getSupabaseCredentials();
  const serviceRoleKey = getSupabaseServiceRoleKey();

  if (!serviceRoleKey) {
    throw new Error('COZE_SUPABASE_SERVICE_ROLE_KEY is not set');
  }

  const globalOptions: SupabaseGlobalOptions = {};
  try {
    const buffer = getReportBuffer();
    if (buffer) {
      globalOptions.fetch = createWrappedFetch(buffer, 'supabase');
    }
  } catch {
    // Silent
  }

  return createClient(url, serviceRoleKey, {
    global: globalOptions,
    db: {
      timeout: 60000,
    },
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
}

export { loadEnv, getSupabaseCredentials, getSupabaseServiceRoleKey, getSupabaseClient, getSupabaseAdminClient };
