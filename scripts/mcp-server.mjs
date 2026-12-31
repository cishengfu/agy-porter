#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { adoptExistingRoots } from '../lib/adopt.mjs';
import { listAdapters } from '../lib/adapters/index.mjs';
import { formatBytesHuman, inspectWriteRootsSpace } from '../lib/disk.mjs';
import { needsPostArchive, runPostArchiveHook } from '../lib/pipeline.mjs';
import {
  addSourceRule,
  approveJobs,
  cancelJobs,
  consumeInbox,
  enqueueInput,
  getQueueOverview,
  recoverStaleJobs,
  removeSourceRule,
  retryFailedJobs,
  runQueueBatch,
} from '../lib/queue.mjs';
import { PublicError, redactSecrets } from '../lib/redact.mjs';
import {
  ensureStore,
  getDataDir,
  getPublicConfig,
  readAdopted,
  readConfig,
  readDiskAlertState,
  readSecrets,
  saveConfig,
  saveSecrets,
} from '../lib/store.mjs';
import { detectMediaTools } from '../lib/tools.mjs';

const APP_URI = 'ui://agy-porter/app.html';
const APP_MIME = 'text/html;profile=mcp-app';
const DEFAULT_APP_HTML_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../ui/porter.html'
);

const PKG_VERSION = (() => {
  for (const rel of ['../plugin.json', '../package.json']) {
    try {
      const raw = JSON.parse(
        fs.readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/^\uFEFF/, '')
      );
      if (typeof raw?.version === 'string' && raw.version.trim()) return raw.version.trim();
    } catch {
      // 安装态仅携带 plugin.json
    }
  }
  return '0.3.1';
})();

const SERVER_INFO = {
  name: 'agy-porter',
  version: PKG_VERSION,
};

function readAppHtml() {
  const overridePath = process.env.AGY_PORTER_APP_HTML?.trim();
  const targetPath = overridePath ? path.resolve(overridePath) : DEFAULT_APP_HTML_PATH;
  if (
    path.extname(targetPath).toLowerCase() !== '.html' ||
    !fs.lstatSync(targetPath, { throwIfNoEntry: false })?.isFile()
  ) {
    throw new PublicError(`未找到哈基搬运工面板 HTML：${targetPath}（请先运行 npm run build:ui）`);
  }
  return fs.readFileSync(targetPath, 'utf8');
}

const APP_ONLY_META = { ui: { visibility: ['app'] } };

const TOOLS = [
  {
    name: 'porter_open',
    title: '哈基搬运工',
    description:
      '打开哈基搬运工侧边栏/分屏控制台，管理素材搬运队列、审批待放行任务、执行多盘存量认领防重下及配置落盘目录。',
    inputSchema: {
      type: 'object',
      properties: {
        view: {
          type: 'string',
          enum: ['queue', 'sources', 'adopt', 'settings'],
          description: '可选初始页签：queue（任务队列）/ sources（追更源）/ adopt（存量认领）/ settings（设置）。',
        },
      },
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: '哈基搬运工 · 队列' },
          { type: 'global', title: '哈基搬运工' },
        ],
      },
    },
  },
  {
    name: 'porter_status',
    description: '查询哈基搬运工队列各状态计数、存量认领总数、Worker 状态与本机外部媒体工具探测结果。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'porter_enqueue',
    description:
      '展开单条链接、B 站合集/视频列表/公开收藏夹或 UP 主关键词并按存量去重入队，支持 dryRun 预演缺集清单。',
    inputSchema: {
      type: 'object',
      properties: {
        input: { type: 'string', description: '待搬运的链接、BV 号、mlID 或 mid:sid 简写。' },
        adapter: { type: 'string', description: '可选显式指定适配器（如 bilibili）。' },
        keyword: { type: 'string', description: '可选 UP 主投稿标题关键词过滤。' },
        targetSubdir: { type: 'string', description: '可选相对 writeRoot 的目标子目录。' },
        mode: {
          type: 'string',
          enum: ['fill-missing', 'latest-n', 'new-only'],
          description: '去重模式：fill-missing（补缺）/ latest-n（仅看最新 N 期）/ new-only。',
        },
        limit: { type: 'integer', description: '最多展开或截取的条目数量。' },
        autoApprove: { type: 'boolean', description: '是否自动放行入 pending，默认 true；false 则停在待放行。' },
        dryRun: { type: 'boolean', description: '仅预览将入队与将跳过的存量，不写入队列。' },
      },
      required: ['input'],
    },
  },
  {
    name: 'porter_adopt',
    description: '严格只读扫描本机一个或多个视频目录，按 BVID/CID 认领已有存量至去重账本，零改动老文件防重下。',
    inputSchema: {
      type: 'object',
      properties: {
        roots: {
          type: 'array',
          items: { type: 'string' },
          description: '可选绝对路径数组；省略时使用配置中的 scanRoots。',
        },
        dryRun: { type: 'boolean', description: '仅预览扫描统计结果，不落盘更新账本。' },
      },
    },
  },
  {
    name: 'porter_approve',
    description: '管理队列任务状态：审批待放行项（approve）、重试失败项（retry）、取消任务（cancel）或恢复中断僵尸任务（recover）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['approve', 'retry', 'cancel', 'recover'],
          description: '要执行的队列操作。',
        },
        jobIds: { type: 'array', items: { type: 'string' }, description: '目标任务 ID 列表。' },
        all: { type: 'boolean', description: '对 approve / retry 操作全部匹配任务。' },
      },
      required: ['action'],
    },
  },
  {
    name: 'porter_run',
    description: '消费来自哈基信使等外部插件的 inbox 派单，并顺序执行最多 maxJobs 条排队任务（先下载到 staging 校验后再原子入库）。',
    inputSchema: {
      type: 'object',
      properties: {
        maxJobs: { type: 'integer', description: '本轮最多执行的搬运任务数，默认 5。' },
        consumeInboxOnly: { type: 'boolean', description: '仅消费 inbox 派单不启动下载。' },
      },
    },
  },
  {
    name: 'porter_sources',
    description: '管理固定追更订阅源（list / add / remove / sync）或更新非敏感目录与策略配置（set_config）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'add', 'remove', 'sync', 'set_config'],
        },
        id: { type: 'string', description: 'remove 时指定的追更源 ID。' },
        input: { type: 'string', description: 'add 时指定的链接或源标识。' },
        label: { type: 'string', description: 'add 时的可读名称。' },
        targetSubdir: { type: 'string', description: 'add 时的落盘相对子目录。' },
        mode: { type: 'string', enum: ['fill-missing', 'latest-n', 'new-only'] },
        autoApprove: { type: 'boolean' },
        configPatch: {
          type: 'object',
          description:
            'set_config 时传入的非敏感配置补丁（如 scanRoots / writeRoot / minFreeSpaceGb / allDisksLowThresholdGb / fallbackWriteRoots）。',
        },
      },
      required: ['action'],
    },
  },
  // 以下为仅侧边栏面板调用的 UI 工具，不暴露给对话模型
  {
    name: 'porter_ui_snapshot',
    description: '（仅面板调用）读取完整面板快照。',
    inputSchema: { type: 'object', properties: { filter: { type: 'string' } } },
    _meta: APP_ONLY_META,
  },
  {
    name: 'porter_ui_enqueue',
    description: '（仅面板调用）面板批量/单条入队或预演。',
    inputSchema: {
      type: 'object',
      properties: {
        inputs: { type: 'array', items: { type: 'string' } },
        targetSubdir: { type: 'string' },
        mode: { type: 'string' },
        limit: { type: 'integer' },
        autoApprove: { type: 'boolean' },
        dryRun: { type: 'boolean' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'porter_ui_job_action',
    description: '（仅面板调用）审批、重试、取消或恢复僵尸任务。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        jobIds: { type: 'array', items: { type: 'string' } },
        all: { type: 'boolean' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'porter_ui_adopt',
    description: '（仅面板调用）执行多盘只读存量认领。',
    inputSchema: {
      type: 'object',
      properties: {
        roots: { type: 'array', items: { type: 'string' } },
        dryRun: { type: 'boolean' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'porter_ui_run',
    description: '（仅面板调用）消费 inbox 并运行单批队列。',
    inputSchema: {
      type: 'object',
      properties: { maxJobs: { type: 'integer' }, consumeInboxOnly: { type: 'boolean' } },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'porter_ui_source',
    description: '（仅面板调用）管理追更源清单或一键同步。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        id: { type: 'string' },
        input: { type: 'string' },
        label: { type: 'string' },
        targetSubdir: { type: 'string' },
        mode: { type: 'string' },
        autoApprove: { type: 'boolean' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'porter_ui_config',
    description: '（仅面板调用）保存公开配置或本机受限凭据。',
    inputSchema: {
      type: 'object',
      properties: {
        scanRoots: { type: 'array', items: { type: 'string' } },
        writeRoot: { type: 'string' },
        minFreeSpaceGb: { type: 'number' },
        allDisksLowThresholdGb: { type: ['number', 'null'] },
        fallbackWriteRoots: { type: 'array', items: { type: 'string' } },
        defaultSeriesRoot: { type: 'string' },
        writeSidecarIndex: { type: 'boolean' },
        bilibili: { type: 'object' },
        pulseBridge: { type: 'object' },
        bilibiliCookie: { type: 'string' },
        clearCookie: { type: 'boolean' },
      },
    },
    _meta: APP_ONLY_META,
  },
];

async function buildUiSnapshot(dataDir) {
  const overview = getQueueOverview(dataDir);
  const config = getPublicConfig(dataDir);
  const tools = detectMediaTools(config.bilibili);
  const adopted = readAdopted(dataDir);
  const diskSpace = await inspectWriteRootsSpace(config);
  const diskAlertState = readDiskAlertState(dataDir);

  const seriesCounts = new Map();
  for (const entry of Object.values(adopted.entries)) {
    const key = entry?.seriesLabel || '.';
    seriesCounts.set(key, (seriesCounts.get(key) || 0) + 1);
  }
  const adoptedTopSeries = [...seriesCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([seriesDir, count]) => ({ seriesDir, count }));

  return {
    version: PKG_VERSION,
    dataDir: overview.dataDir,
    counts: overview.counts,
    totalJobs: overview.totalJobs,
    totalAdopted: overview.totalAdopted,
    workerAlive: overview.workerAlive,
    state: overview.state,
    recentJobs: overview.recentJobs,
    adoptedTopSeries,
    adapters: listAdapters(),
    tools,
    diskSpace,
    diskAlertState,
    config,
    workerCommand: `node "${path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'worker.mjs')}" --data-dir "${overview.dataDir}"`,
  };
}

function sendJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}
function sendResult(id, result) {
  sendJson({ jsonrpc: '2.0', id, result });
}
function sendError(id, code, message) {
  sendJson({ jsonrpc: '2.0', id, error: { code, message } });
}
function textResult(text, isError = false) {
  return { content: [{ type: 'text', text: String(text) }], ...(isError ? { isError: true } : {}) };
}
function appResult(text, structuredContent) {
  return { content: [{ type: 'text', text: String(text) }], structuredContent };
}

function sanitizeOutput(result, secrets) {
  const secretList = [secrets.bilibiliCookie, secrets.bilibiliCookieFile].filter(Boolean);
  const visit = (node) => {
    if (typeof node === 'string') return redactSecrets(node, secretList);
    if (Array.isArray(node)) return node.map(visit);
    if (node && typeof node === 'object') {
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, visit(v)]));
    }
    return node;
  };
  return visit(result);
}

async function handleToolCall(name, args = {}) {
  const dataDir = ensureStore();
  const pulseDataDir = process.env.AGY_PULSE_HOME?.trim() || undefined;

  if (name === 'porter_open') {
    const snap = await buildUiSnapshot(dataDir);
    const payload = { ...snap, initialView: args.view || 'queue' };
    return appResult(
      `已打开哈基搬运工控制台（排队 ${snap.counts.pending} / 待放行 ${snap.counts.awaiting_approval} / 已入库 ${snap.counts.done} / 存量已认领 ${snap.totalAdopted}）。`,
      payload
    );
  }

  if (name === 'porter_status') {
    const snap = await buildUiSnapshot(dataDir);
    const primaryDisk = snap.diskSpace?.roots?.find((r) => !r.isFallback);
    const fallbackDisks = (snap.diskSpace?.roots || []).filter((r) => r.isFallback);
    const formatDiskHint = (entry) => {
      if (!entry) return '';
      if (!entry.accessible) return `（不可访问：${entry.error}）`;
      const warn = snap.diskSpace.thresholdEnabled && !entry.sufficient ? '，低于阈值' : '';
      return `（剩余 ${formatBytesHuman(entry.freeBytes)}${warn}）`;
    };
    const fallbackSummary =
      fallbackDisks.length > 0
        ? fallbackDisks.map((d) => `${d.root}${formatDiskHint(d)}`).join(' ; ')
        : snap.config.fallbackWriteRoots.length > 0
          ? snap.config.fallbackWriteRoots.join(' ; ')
          : '（未配置）';
    const thresholdText =
      snap.config.minFreeSpaceGb > 0 ? `${snap.config.minFreeSpaceGb} GB` : '已关闭（0 GB）';
    const allDisksThresholdText =
      snap.config.allDisksLowThresholdGb !== null && snap.config.allDisksLowThresholdGb !== undefined
        ? snap.config.allDisksLowThresholdGb > 0
          ? `${snap.config.allDisksLowThresholdGb} GB`
          : '已关闭（0 GB）'
        : `跟随 minFreeSpaceGb（${snap.diskSpace.allDisksLowThresholdGb > 0 ? `${snap.diskSpace.allDisksLowThresholdGb} GB` : '已关闭'}）`;
    const allDisksBanner = snap.diskSpace?.allDisksLow
      ? `⚠️ 全盘余量预警：已触发（全部写入盘均低于 ${snap.diskSpace.allDisksLowThresholdGb} GB，搬运已自动暂停）`
      : '全盘余量预警：正常';

    const lines = [
      `数据目录：${snap.dataDir}`,
      `队列状态：排队 ${snap.counts.pending}｜待放行 ${snap.counts.awaiting_approval}｜进行中 ${snap.counts.downloading + snap.counts.verifying + snap.counts.archiving}｜已入库 ${snap.counts.done}｜失败 ${snap.counts.failed}`,
      `存量已认领：${snap.totalAdopted} 条（防重下生效中）`,
      `外部工具：BBDown=${snap.tools.bbdown.available ? '就绪' : '未装'}｜yt-dlp=${snap.tools.ytdlp.available ? '就绪' : '未装'}｜ffmpeg=${snap.tools.ffmpeg.available ? '就绪' : '未装'}`,
      `落盘根目录：${snap.config.writeRoot ? `${snap.config.writeRoot}${formatDiskHint(primaryDisk)}` : '（尚未配置）'}`,
      `磁盘余量安全阈值：${thresholdText}｜全盘总预警线：${allDisksThresholdText}`,
      allDisksBanner,
      `备用溢流根目录：${fallbackSummary}`,
      `存量扫描根目录：${snap.config.scanRoots.length ? snap.config.scanRoots.join(' ; ') : '（尚未配置）'}`,
    ];
    return textResult(lines.join('\n'));
  }

  if (name === 'porter_enqueue') {
    if (!args.input || typeof args.input !== 'string') {
      throw new PublicError('请提供待搬运的链接或 B 站源标识（input）。');
    }
    const res = await enqueueInput({
      input: args.input,
      adapter: args.adapter,
      keyword: args.keyword,
      targetSubdir: args.targetSubdir,
      mode: args.mode,
      limit: args.limit,
      autoApprove: args.autoApprove,
      dryRun: Boolean(args.dryRun),
      dataDir,
      pulseDataDir,
    });
    return textResult(JSON.stringify(res, null, 2));
  }

  if (name === 'porter_adopt') {
    const res = await adoptExistingRoots({
      roots: Array.isArray(args.roots) ? args.roots : undefined,
      dryRun: Boolean(args.dryRun),
      dataDir,
    });
    return textResult(JSON.stringify(res, null, 2));
  }

  if (name === 'porter_approve') {
    if (args.action === 'approve') {
      return textResult(
        JSON.stringify(await approveJobs({ jobIds: args.jobIds, all: args.all, dataDir, pulseDataDir }))
      );
    }
    if (args.action === 'retry') {
      return textResult(JSON.stringify(await retryFailedJobs({ jobIds: args.jobIds, all: args.all, dataDir })));
    }
    if (args.action === 'cancel') {
      return textResult(JSON.stringify(await cancelJobs({ jobIds: args.jobIds || [], dataDir })));
    }
    if (args.action === 'recover') {
      return textResult(JSON.stringify(await recoverStaleJobs(dataDir)));
    }
    throw new PublicError('未知的队列操作 action。');
  }

  if (name === 'porter_run') {
    if (args.consumeInboxOnly) {
      return textResult(JSON.stringify(await consumeInbox({ dataDir, pulseDataDir }), null, 2));
    }
    const maxJobs = Math.max(1, Math.min(50, Number(args.maxJobs) || 5));
    const res = await runQueueBatch({ dataDir, pulseDataDir, maxJobs });
    if (needsPostArchive(dataDir, res.archivedCount)) {
      res.postArchive = await runPostArchiveHook({
        dataDir,
        archivedCount: res.archivedCount,
        source: 'mcp:porter_run',
      });
    }
    return textResult(JSON.stringify(res, null, 2));
  }

  if (name === 'porter_sources') {
    if (args.action === 'list') {
      return textResult(JSON.stringify(getPublicConfig(dataDir), null, 2));
    }
    if (args.action === 'add') {
      const res = await addSourceRule(
        {
          input: args.input,
          label: args.label,
          targetSubdir: args.targetSubdir,
          mode: args.mode,
          autoApprove: args.autoApprove,
        },
        dataDir
      );
      return textResult(JSON.stringify(res, null, 2));
    }
    if (args.action === 'remove') {
      return textResult(JSON.stringify(await removeSourceRule(args.id, dataDir), null, 2));
    }
    if (args.action === 'set_config') {
      if (!args.configPatch || typeof args.configPatch !== 'object' || Array.isArray(args.configPatch)) {
        throw new PublicError('请提供合法的 configPatch 对象。');
      }
      const next = saveConfig(args.configPatch, dataDir);
      return textResult(JSON.stringify(next, null, 2));
    }
    if (args.action === 'sync') {
      const cfg = readConfig(dataDir);
      const summary = [];
      for (const src of cfg.sources.filter((s) => s.enabled !== false)) {
        try {
          const r = await enqueueInput({
            input: src.input,
            adapter: src.adapter,
            kind: src.kind,
            keyword: src.keyword,
            targetSubdir: src.targetSubdir || undefined,
            mode: src.mode,
            autoApprove: src.autoApprove,
            origin: `source:${src.label}`,
            dataDir,
            pulseDataDir,
          });
          summary.push({ label: src.label, queued: r.queued, skippedAdopted: r.skippedAdopted });
        } catch (err) {
          summary.push({
            label: src.label,
            error: err instanceof PublicError ? err.message : '追更同步失败，请稍后重试。',
          });
        }
      }
      return textResult(JSON.stringify({ synced: summary.length, summary }, null, 2));
    }
    throw new PublicError('未知的 porter_sources action。');
  }

  // ===== UI 专用工具 =====
  if (name === 'porter_ui_snapshot') {
    const snap = await buildUiSnapshot(dataDir);
    return appResult(JSON.stringify(snap), snap);
  }

  if (name === 'porter_ui_enqueue') {
    const inputs = Array.isArray(args.inputs) ? args.inputs.map((s) => String(s).trim()).filter(Boolean) : [];
    if (inputs.length === 0) throw new PublicError('请至少粘贴一条链接或 BV 号。');
    const results = [];
    for (const input of inputs.slice(0, 30)) {
      results.push(
        await enqueueInput({
          input,
          targetSubdir: args.targetSubdir || undefined,
          mode: args.mode || 'fill-missing',
          limit: args.limit,
          autoApprove: args.autoApprove !== false,
          dryRun: Boolean(args.dryRun),
          dataDir,
          pulseDataDir,
        })
      );
    }
    const snap = await buildUiSnapshot(dataDir);
    const payload = { ...snap, enqueueResults: results };
    return appResult(JSON.stringify(payload), payload);
  }

  if (name === 'porter_ui_job_action') {
    let opResult = {};
    if (args.action === 'approve') {
      opResult = await approveJobs({ jobIds: args.jobIds, all: args.all, dataDir, pulseDataDir });
    } else if (args.action === 'retry') {
      opResult = await retryFailedJobs({ jobIds: args.jobIds, all: args.all, dataDir });
    } else if (args.action === 'cancel') {
      opResult = await cancelJobs({ jobIds: args.jobIds || [], dataDir });
    } else if (args.action === 'recover') {
      opResult = await recoverStaleJobs(dataDir);
    } else {
      throw new PublicError('不支持的队列操作。');
    }
    const snap = await buildUiSnapshot(dataDir);
    const payload = { ...snap, opResult };
    return appResult(JSON.stringify(payload), payload);
  }

  if (name === 'porter_ui_adopt') {
    const adoptResult = await adoptExistingRoots({
      roots: Array.isArray(args.roots) && args.roots.length > 0 ? args.roots : undefined,
      dryRun: Boolean(args.dryRun),
      dataDir,
    });
    const snap = await buildUiSnapshot(dataDir);
    const payload = { ...snap, adoptResult };
    return appResult(JSON.stringify(payload), payload);
  }

  if (name === 'porter_ui_run') {
    const runResult = args.consumeInboxOnly
      ? await consumeInbox({ dataDir, pulseDataDir })
      : await runQueueBatch({
          dataDir,
          pulseDataDir,
          maxJobs: Math.max(1, Math.min(20, Number(args.maxJobs) || 3)),
        });
    if (!args.consumeInboxOnly && needsPostArchive(dataDir, runResult.archivedCount)) {
      runResult.postArchive = await runPostArchiveHook({
        dataDir,
        archivedCount: runResult.archivedCount,
        source: 'ui:porter_ui_run',
      });
    }
    const snap = await buildUiSnapshot(dataDir);
    const payload = { ...snap, runResult };
    return appResult(JSON.stringify(payload), payload);
  }

  if (name === 'porter_ui_source') {
    let sourceResult = {};
    if (args.action === 'add') {
      sourceResult = await addSourceRule(args, dataDir);
    } else if (args.action === 'remove') {
      sourceResult = await removeSourceRule(args.id, dataDir);
    } else if (args.action === 'sync') {
      const cfg = readConfig(dataDir);
      const summary = [];
      for (const src of cfg.sources.filter((s) => s.enabled !== false)) {
        try {
          const r = await enqueueInput({
            input: src.input,
            adapter: src.adapter,
            kind: src.kind,
            keyword: src.keyword,
            targetSubdir: src.targetSubdir || undefined,
            mode: src.mode,
            autoApprove: src.autoApprove,
            origin: `source:${src.label}`,
            dataDir,
            pulseDataDir,
          });
          summary.push({ label: src.label, queued: r.queued, skippedAdopted: r.skippedAdopted });
        } catch (err) {
          summary.push({
            label: src.label,
            error: err instanceof PublicError ? err.message : '追更同步失败，请稍后重试。',
          });
        }
      }
      sourceResult = { synced: summary.length, summary };
    } else {
      throw new PublicError('不支持的追更源操作。');
    }
    const snap = await buildUiSnapshot(dataDir);
    const payload = { ...snap, sourceResult };
    return appResult(JSON.stringify(payload), payload);
  }

  if (name === 'porter_ui_config') {
    const patch = {};
    if (Array.isArray(args.scanRoots)) patch.scanRoots = args.scanRoots;
    if (typeof args.writeRoot === 'string') patch.writeRoot = args.writeRoot;
    if (Object.hasOwn(args, 'minFreeSpaceGb')) patch.minFreeSpaceGb = args.minFreeSpaceGb;
    if (Object.hasOwn(args, 'allDisksLowThresholdGb')) patch.allDisksLowThresholdGb = args.allDisksLowThresholdGb;
    if (Array.isArray(args.fallbackWriteRoots)) patch.fallbackWriteRoots = args.fallbackWriteRoots;
    if (typeof args.defaultSeriesRoot === 'string') patch.defaultSeriesRoot = args.defaultSeriesRoot;
    if (typeof args.writeSidecarIndex === 'boolean') patch.writeSidecarIndex = args.writeSidecarIndex;
    if (args.bilibili && typeof args.bilibili === 'object' && !Array.isArray(args.bilibili)) patch.bilibili = args.bilibili;
    if (args.pulseBridge && typeof args.pulseBridge === 'object' && !Array.isArray(args.pulseBridge)) patch.pulseBridge = args.pulseBridge;
    if (Object.keys(patch).length > 0) saveConfig(patch, dataDir);
    if (args.clearCookie) {
      saveSecrets({ bilibiliCookie: '' }, dataDir);
    } else if (typeof args.bilibiliCookie === 'string' && args.bilibiliCookie.trim()) {
      saveSecrets({ bilibiliCookie: args.bilibiliCookie.trim() }, dataDir);
    }
    const snap = await buildUiSnapshot(dataDir);
    return appResult(JSON.stringify(snap), snap);
  }

  throw new PublicError(`未知工具：${name}`);
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;

  try {
    if (method === 'initialize') {
      return sendResult(id, {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {}, resources: {} },
        serverInfo: SERVER_INFO,
      });
    }
    if (method === 'ping') return sendResult(id, {});
    if (method === 'tools/list') return sendResult(id, { tools: TOOLS });
    if (method === 'tools/call') {
      if (typeof params?.name !== 'string' || !params.name.trim()) {
        throw new PublicError('缺少有效的工具名称。');
      }
      const hasArgs = params && Object.hasOwn(params, 'arguments') && params.arguments !== undefined;
      if (hasArgs && (typeof params.arguments !== 'object' || params.arguments === null || Array.isArray(params.arguments))) {
        throw new PublicError('工具参数必须为合法对象。');
      }
      const args = hasArgs ? params.arguments : {};
      const dir = getDataDir();
      const secretsBefore = readSecrets(dir);
      const rawRes = await handleToolCall(params?.name, args);
      const secretsAfter = readSecrets(dir);
      const mergedSecrets = {
        bilibiliCookie: secretsAfter.bilibiliCookie || secretsBefore.bilibiliCookie,
      };
      return sendResult(id, sanitizeOutput(rawRes, mergedSecrets));
    }
    if (method === 'resources/list') {
      return sendResult(id, {
        resources: [
          {
            uri: APP_URI,
            name: '哈基搬运工',
            description: '本地素材自动搬运、存量目录认领与个人图书馆归档控制台',
            mimeType: APP_MIME,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      });
    }
    if (method === 'resources/read') {
      if (params?.uri !== APP_URI) return sendError(id, -32602, '未知资源 URI。');
      return sendResult(id, {
        contents: [
          {
            uri: APP_URI,
            mimeType: APP_MIME,
            text: readAppHtml(),
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      });
    }
    return sendError(id, -32601, '未知方法。');
  } catch (err) {
    if (method === 'tools/call') {
      const msgText = err instanceof PublicError ? err.message : '操作失败，请检查输入或配置。';
      return sendResult(id, textResult(msgText, true));
    }
    return sendError(id, -32603, err instanceof PublicError ? err.message : '请求处理失败。');
  }
}

try {
  ensureStore();
} catch {
  process.stderr.write('[agy-porter:mcp] 存储初始化失败，将在首次调用时重试。\n');
}

const MAX_REQUEST_BYTES = 1024 * 1024;
let fragments = [];
let size = 0;
let discard = false;

function dispatch(line) {
  if (!line.trim()) return;
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return sendError(null, -32700, 'JSON 格式无效。');
  }
  handleMessage(parsed).catch(() => process.stderr.write('[agy-porter:mcp] 请求处理异常。\n'));
}

process.stdin.on('data', (chunk) => {
  let offset = 0;
  while (offset < chunk.length) {
    const lf = chunk.indexOf(10, offset);
    const piece = chunk.subarray(offset, lf < 0 ? chunk.length : lf);
    if (!discard) {
      size += piece.length;
      if (size > MAX_REQUEST_BYTES) {
        fragments = [];
        discard = true;
        sendError(null, -32600, '请求超过 1 MiB 限制。');
      } else if (piece.length) {
        fragments.push(piece);
      }
    }
    if (lf < 0) break;
    if (!discard) dispatch(Buffer.concat(fragments, size).toString('utf8'));
    fragments = [];
    size = 0;
    discard = false;
    offset = lf + 1;
  }
});
process.stdin.on('end', () => {
  if (!discard && size) dispatch(Buffer.concat(fragments, size).toString('utf8'));
});
process.stdin.on('error', () => process.exit(1));
process.stdout.on('error', (error) => {
  process.exit(error.code === 'EPIPE' ? 0 : 1);
});
