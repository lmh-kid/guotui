import type { NextConfig } from 'next';
import path from 'path';

const nextConfig: NextConfig = {
  // outputFileTracingRoot: path.resolve(__dirname, '../../'),  // Uncomment and add 'import path from "path"' if needed
  /* config options here */
  serverExternalPackages: ['coze-coding-dev-sdk'],
  // 沙箱仅 2GB 内存：lint/tsc 与 dev server 并发时会触发 OOM（next-server 被内核杀掉），
  // 开启官方低内存优化并限制编译 worker 数
  experimental: {
    webpackMemoryOptimizations: true,
    cpus: 1,
  },
  webpack: (config, { dev }) => {
    if (dev && config.cache && config.cache.type === 'filesystem') {
      config.cache.cacheDirectory = path.resolve(
        'node_modules/.cache/next-webpack',
      );
    }
    return config;
  },
  // 本地开发代理：扣子托管的 Supabase 只在平台内网可达，本地直连必然超时。
  // 设 LOCAL_API_PROXY_TARGET=https://<预览域名> 后，本地 next dev 只跑前端，
  // /api/* 全部转发到线上实例，从而复用同一份数据库（登录态 x-session 自动透传）。
  async rewrites() {
    const target = process.env.LOCAL_API_PROXY_TARGET?.replace(/\/+$/, '');
    if (!target) return [];
    return [
      { source: '/api/:path*', destination: `${target}/api/:path*` },
      { source: '/supabase-config', destination: `${target}/supabase-config` },
    ];
  },
  allowedDevOrigins: ['*.dev.coze.site'],
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: '*',
        pathname: '/**',
      },
    ],
  },
};

export default nextConfig;
