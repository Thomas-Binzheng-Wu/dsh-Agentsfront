// 路径：Agent 前端的所有位置定义。
// 数据根可用环境变量 AGENTS_FRONT_DATA 覆盖（测试/多套数据用）。
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FRONT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_ROOT = process.env.AGENTS_FRONT_DATA ? path.resolve(process.env.AGENTS_FRONT_DATA) : path.join(FRONT_ROOT, 'data');
export const ACCOUNTS_PATH = path.join(DATA_ROOT, 'accounts.json');
export const WECHAT_DATA = path.join(DATA_ROOT, 'wechat');
export const AGENT_CLI = path.join(FRONT_ROOT, 'agent.mjs');
export const APPS_DIR = path.join(FRONT_ROOT, 'apps');
