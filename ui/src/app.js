import { App, applyDocumentTheme, applyHostStyleVariables } from './mcp-bridge.js';

const app = new App({ name: 'agy-porter', version: '0.3.2' }, {});

const STATUS_LABELS = {
  pending: '排队中',
  awaiting_approval: '待放行',
  downloading: '下载中',
  verifying: '校验中',
  archiving: '入库中',
  done: '已入库',
  failed: '失败',
  cancelled: '已取消',
};

const state = {
  view: 'queue',
  jobFilter: 'all',
  snapshot: null,
  busy: false,
  errorMsg: '',
  previewNote: '',
  adoptPreview: null,
  draftInputs: '',
  draftSubdir: '',
  draftMode: 'fill-missing',
  draftLimit: '3',
  draftAutoApprove: true,
  srcInput: '',
  srcLabel: '',
  srcSubdir: '',
  srcMode: 'fill-missing',
  srcAutoApprove: true,
  extraAdoptRoots: '',
  cfgForm: null,
  cookieInput: '',
  toastTimer: null,
};

function esc(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = String(msg || '');
  el.classList.add('show');
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

function parseToolPayload(res) {
  if (res?.isError) {
    const errText = res?.content?.[0]?.text || '操作失败';
    throw new Error(errText);
  }
  if (res?.structuredContent && typeof res.structuredContent === 'object') {
    return res.structuredContent;
  }
  const text = res?.content?.[0]?.text || '';
  if (text.trim().startsWith('{')) {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
  return null;
}

function syncConfigForm(snap) {
  if (!snap?.config) return;
  state.cfgForm = {
    writeRoot: snap.config.writeRoot || '',
    minFreeSpaceGb: String(snap.config.minFreeSpaceGb ?? 50),
    allDisksLowThresholdGb:
      snap.config.allDisksLowThresholdGb === null || snap.config.allDisksLowThresholdGb === undefined
        ? ''
        : String(snap.config.allDisksLowThresholdGb),
    fallbackWriteRootsText: (snap.config.fallbackWriteRoots || []).join('\n'),
    scanRootsText: (snap.config.scanRoots || []).join('\n'),
    defaultSeriesRoot: snap.config.defaultSeriesRoot || 'B站 - up主合集',
    writeSidecarIndex: Boolean(snap.config.writeSidecarIndex),
    engine: snap.config.bilibili?.engine || 'auto',
    downloadDanmaku: snap.config.bilibili?.downloadDanmaku !== false,
    rateLimitMs: String(snap.config.bilibili?.rateLimitMs || 3500),
    pulseEnabled: snap.config.pulseBridge?.enabled !== false,
    notifyBatch: snap.config.pulseBridge?.notifyOnBatchDone !== false,
    notifyApproval: snap.config.pulseBridge?.notifyOnApproval !== false,
  };
}

function applySnapshot(data, resetForm = false) {
  if (!data || typeof data !== 'object') return;
  state.snapshot = data;
  if (data.initialView && !state._initializedView) {
    state.view = data.initialView;
    state._initializedView = true;
  }
  if (resetForm) state.cookieInput = '';
  if (resetForm || !state.cfgForm) {
    syncConfigForm(data);
  }
  render();
}

async function callUiTool(name, args = {}, opts = {}) {
  state.busy = true;
  state.errorMsg = '';
  render();
  try {
    const res = await app.callServerTool({ name, arguments: args });
    const data = parseToolPayload(res);
    if (data) applySnapshot(data, Boolean(opts.resetForm));
    return data;
  } catch (err) {
    state.errorMsg = err?.message || '请求失败';
    showToast(state.errorMsg);
    render();
    return null;
  } finally {
    state.busy = false;
    render();
  }
}

async function copyTextareaValue(textareaId, fallbackLabel) {
  const el = document.getElementById(textareaId);
  if (!el) return;
  el.focus();
  el.select();
  const text = el.value || '';
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      showToast(`已复制${fallbackLabel}`);
      return;
    }
  } catch {
    // 沙盒禁用 navigator.clipboard 时继续尝试 execCommand 降级
  }
  try {
    if (typeof document.execCommand === 'function' && document.execCommand('copy')) {
      showToast(`已复制${fallbackLabel}`);
      return;
    }
  } catch {
    // 沙盒禁用剪贴板时降级为自动全选明文提示
  }
  showToast('当前环境禁止自动写入剪贴板，已为您全选上方大框明文，请按 Ctrl+C 复制');
}

function renderTopbar(snap) {
  const running = (snap.counts.downloading || 0) + (snap.counts.verifying || 0) + (snap.counts.archiving || 0);
  return `
    <header class="topbar">
      <div class="brand-col">
        <div class="brand-title-row">
          <span class="brand-dot" aria-hidden="true"></span>
          <h1 class="brand-title">哈基搬运工 · AGY Porter</h1>
          <span class="ver-pill">v${esc(snap.version)}</span>
          ${running > 0 ? `<span class="badge badge-downloading">搬运中 ${running}</span>` : ''}
        </div>
        <div class="brand-sub">本地素材限速搬运、多盘存量认领防重下与个人图书馆规范入库执行中枢</div>
        <div class="brand-meta-row">
          <span class="brand-meta" title="${esc(snap.dataDir)}">账本：${esc(snap.dataDir)}</span>
          <span class="brand-meta">存量防重下：${snap.totalAdopted} 条</span>
        </div>
      </div>
      <div class="topbar-actions">
        <button class="btn btn-sm" data-act="refresh" ${state.busy ? 'disabled' : ''}>刷新</button>
        <button class="btn btn-sm" data-act="consume-inbox" ${state.busy ? 'disabled' : ''}>收信使派单</button>
        <button class="btn btn-sm btn-primary" data-act="run-batch" ${state.busy ? 'disabled' : ''}>执行本批</button>
      </div>
    </header>
  `;
}

function renderTabs(snap) {
  const tabs = [
    { id: 'queue', label: '任务队列', count: (snap.counts.pending || 0) + (snap.counts.awaiting_approval || 0) },
    { id: 'sources', label: '追更源', count: (snap.config.sources || []).length },
    { id: 'adopt', label: '存量认领', count: snap.totalAdopted },
    { id: 'settings', label: '设置与 Worker', count: null },
  ];
  return `
    <nav class="tabs" role="tablist">
      ${tabs
        .map(
          (t) => `
          <button class="tab-btn ${state.view === t.id ? 'active' : ''}" data-tab="${t.id}" role="tab">
            ${esc(t.label)}${t.count !== null ? `<span class="tab-count">${t.count}</span>` : ''}
          </button>`
        )
        .join('')}
    </nav>
  `;
}

function renderQueueView(snap) {
  const c = snap.counts;
  const jobs = (snap.recentJobs || []).filter((j) => {
    if (state.jobFilter === 'all') return true;
    if (state.jobFilter === 'active') return ['pending', 'downloading', 'verifying', 'archiving'].includes(j.status);
    return j.status === state.jobFilter;
  });

  const filters = [
    { id: 'all', label: `全部 (${snap.totalJobs})` },
    { id: 'awaiting_approval', label: `待放行 (${c.awaiting_approval || 0})` },
    { id: 'active', label: `排队/进行 (${(c.pending || 0) + (c.downloading || 0) + (c.verifying || 0) + (c.archiving || 0)})` },
    { id: 'done', label: `已入库 (${c.done || 0})` },
    { id: 'failed', label: `失败核补 (${c.failed || 0})` },
  ];

  const diskLowBanner =
    snap.diskSpace?.allDisksLow || snap.state?.pausedReason === 'all_disks_low'
      ? `<div class="notice-box err" style="margin-bottom:10px;">⚠️ <strong>全盘存储余量告急，搬运已自动暂停</strong>：全部配置写入盘均低于安全预警线（${esc(snap.diskSpace?.allDisksLowThresholdGb ?? snap.config?.minFreeSpaceGb ?? 50)} GB），所有排队任务已安全保留在待恢复态（未标为失败）。请新增硬盘或释放空间后自动恢复。</div>`
      : '';

  return `
    ${diskLowBanner}
    <section class="stats-grid">
      <div class="stat-card"><div class="stat-label">排队待搬</div><div class="stat-val">${c.pending || 0}</div></div>
      <div class="stat-card"><div class="stat-label">待人工放行</div><div class="stat-val warn">${c.awaiting_approval || 0}</div></div>
      <div class="stat-card"><div class="stat-label">已校验入库</div><div class="stat-val ok">${c.done || 0}</div></div>
      <div class="stat-card"><div class="stat-label">失败待核补</div><div class="stat-val err">${c.failed || 0}</div></div>
      <div class="stat-card"><div class="stat-label">存量已认领</div><div class="stat-val">${snap.totalAdopted}</div></div>
    </section>

    <section class="card">
      <div class="card-head">
        <h2 class="card-title">快速投递任务（支持单条 BV / 合集 / 列表 / 公开收藏夹）</h2>
        <span class="card-hint">强制最高可用画质，绝不设 4K60 上限</span>
      </div>
      <div class="field">
        <label for="enqueue-inputs">粘贴一条或多条链接（每行一条）</label>
        <textarea id="enqueue-inputs" class="big-textarea" placeholder="例：https://www.bilibili.com/video/BV1xxxxxxxxx&#10;或：https://space.bilibili.com/12345/lists/67890?type=season&#10;或：up:12345:新番推荐">${esc(state.draftInputs)}</textarea>
      </div>
      <div class="row-grid">
        <div>
          <label for="enqueue-subdir">目标相对子目录（可选，留空自动按 UP主/系列 归档）</label>
          <input id="enqueue-subdir" type="text" value="${esc(state.draftSubdir)}" placeholder="例如：B站 - up主合集/示例UP主/示例合集" />
        </div>
        <div>
          <label for="enqueue-mode">去重模式</label>
          <select id="enqueue-mode">
            <option value="fill-missing" ${state.draftMode === 'fill-missing' ? 'selected' : ''}>补全缺集（跳过本地存量）</option>
            <option value="latest-n" ${state.draftMode === 'latest-n' ? 'selected' : ''}>仅拉取最新 N 期</option>
            <option value="new-only" ${state.draftMode === 'new-only' ? 'selected' : ''}>仅追新增</option>
          </select>
        </div>
        <div>
          <label for="enqueue-limit">最新 N 期数量（latest-n 时生效）</label>
          <input id="enqueue-limit" type="number" min="1" max="500" value="${esc(state.draftLimit)}" />
        </div>
      </div>
      <div class="check-row">
        <label><input id="enqueue-auto" type="checkbox" ${state.draftAutoApprove ? 'checked' : ''} /> 自动放行入队（取消勾选则停在「待放行」等待人工确认）</label>
      </div>
      <div class="btn-row">
        <button class="btn" data-act="enqueue-dry" ${state.busy ? 'disabled' : ''}>预演缺集清单（不下载）</button>
        <button class="btn btn-primary" data-act="enqueue-commit" ${state.busy ? 'disabled' : ''}>加入搬运队列</button>
        ${(c.awaiting_approval || 0) > 0 ? `<button class="btn" data-act="approve-all" ${state.busy ? 'disabled' : ''}>放行全部待审批</button>` : ''}
        ${(c.failed || 0) > 0 ? `<button class="btn" data-act="retry-all" ${state.busy ? 'disabled' : ''}>重试全部失败项</button>` : ''}
        <button class="btn" data-act="recover-stale" ${state.busy ? 'disabled' : ''}>恢复中断任务</button>
      </div>
      ${state.previewNote ? `<div class="notice-box">${esc(state.previewNote)}</div>` : ''}
    </section>

    <section class="card">
      <div class="card-head">
        <h2 class="card-title">最近任务记录</h2>
      </div>
      <div class="filter-pills">
        ${filters
          .map(
            (f) =>
              `<button class="pill ${state.jobFilter === f.id ? 'active' : ''}" data-filter="${f.id}">${esc(f.label)}</button>`
          )
          .join('')}
      </div>
      ${
        jobs.length === 0
          ? `<div class="empty-state">当前筛选条件下暂无搬运任务。可以先在「存量认领」扫描本地目录防重下，或在上方粘贴 B 站合集链接试跑。</div>`
          : `<div class="job-list">
              ${jobs
                .map(
                  (j) => `
                  <article class="job-item">
                    <div class="job-top">
                      <div class="job-title">${esc(j.title)}</div>
                      <span class="badge badge-${esc(j.status)}">${esc(STATUS_LABELS[j.status] || j.status)}</span>
                    </div>
                    <div class="job-meta">
                      ${esc(j.kind === 'season' && j.backfillHistory ? `合集历史回补 (seasonId:${j.seasonId || '?'})` : j.bvid || j.dedupeKey)} ｜ 目标：${esc(j.targetSubdir || '.')} ｜ 来源：${esc(j.origin || 'manual')}${j.triageRoute ? ` [${esc(j.triageRoute)}]` : ''}
                      ${j.quality?.resolution ? ` ｜ 实得画质：${esc(j.quality.resolution)}${j.quality.fps ? ` ${esc(j.quality.fps)}fps` : ''}${j.quality.hdr ? ' HDR' : ''}` : ''}
                      ${j.usedFallbackRoot && j.resolvedWriteRoot ? `<br/>备用盘溢流落盘：${esc(j.resolvedWriteRoot)}` : ''}
                    </div>
                    ${j.lastError ? `<div class="job-err">${esc(j.lastError)}</div>` : ''}
                    <div class="job-actions">
                      ${j.status === 'awaiting_approval' ? `<button class="btn btn-sm btn-primary" data-job-act="approve" data-job-id="${esc(j.id)}" ${state.busy ? 'disabled' : ''}>放行</button>` : ''}
                      ${j.status === 'failed' ? `<button class="btn btn-sm" data-job-act="retry" data-job-id="${esc(j.id)}" ${state.busy ? 'disabled' : ''}>重试</button>` : ''}
                      ${['pending', 'awaiting_approval', 'failed'].includes(j.status) ? `<button class="btn btn-sm btn-danger" data-job-act="cancel" data-job-id="${esc(j.id)}" ${state.busy ? 'disabled' : ''}>取消</button>` : ''}
                    </div>
                  </article>`
                )
                .join('')}
            </div>`
      }
    </section>
  `;
}

function renderSourcesView(snap) {
  const sources = snap.config.sources || [];
  return `
    <section class="card">
      <div class="card-head">
        <h2 class="card-title">新增固定追更源（绑定系列落盘目录）</h2>
        <button class="btn btn-sm btn-primary" data-act="sync-sources" ${state.busy || sources.length === 0 ? 'disabled' : ''}>同步全部追更源</button>
      </div>
      <div class="row-grid">
        <div>
          <label for="src-input">B 站合集 / 列表 / 公开收藏夹 / UP 关键词</label>
          <input id="src-input" type="text" value="${esc(state.srcInput)}" placeholder="https://space.bilibili.com/mid/lists/sid?type=season" />
        </div>
        <div>
          <label for="src-label">系列别名</label>
          <input id="src-label" type="text" value="${esc(state.srcLabel)}" placeholder="例：示例合集 第1季" />
        </div>
      </div>
      <div class="row-grid">
        <div>
          <label for="src-subdir">落盘相对子目录（相对 writeRoot）</label>
          <input id="src-subdir" type="text" value="${esc(state.srcSubdir)}" placeholder="B站 - up主合集/示例UP主/示例合集" />
        </div>
        <div>
          <label for="src-mode">同步模式</label>
          <select id="src-mode">
            <option value="fill-missing" ${state.srcMode === 'fill-missing' ? 'selected' : ''}>补全缺集（跳过存量）</option>
            <option value="latest-n" ${state.srcMode === 'latest-n' ? 'selected' : ''}>仅最新 3 期</option>
            <option value="new-only" ${state.srcMode === 'new-only' ? 'selected' : ''}>仅追新增</option>
          </select>
        </div>
      </div>
      <div class="check-row">
        <label><input id="src-auto" type="checkbox" ${state.srcAutoApprove ? 'checked' : ''} /> 信任白名单源（发现新更直接入队搬运，无需二次确认）</label>
      </div>
      <button class="btn btn-primary" data-act="add-source" ${state.busy ? 'disabled' : ''}>添加追更源</button>
    </section>

    <section class="card">
      <div class="card-head">
        <h2 class="card-title">已绑定追更源清单（${sources.length}）</h2>
      </div>
      ${
        sources.length === 0
          ? `<div class="empty-state">尚未添加固定追更源。添加后可一键检查上新并自动落盘至指定系列文件夹。</div>`
          : `<div class="job-list">
              ${sources
                .map(
                  (s) => `
                  <article class="job-item">
                    <div class="job-top">
                      <div class="job-title">${esc(s.label)}</div>
                      <span class="badge ${s.autoApprove ? 'badge-done' : 'badge-awaiting_approval'}">${s.autoApprove ? '白名单全自动' : '人工放行'}</span>
                    </div>
                    <div class="job-meta">${esc(s.input)}<br/>目标目录：${esc(s.targetSubdir || '（自动按 UP主/系列 分配）')} ｜ 模式：${esc(s.mode)}</div>
                    <div class="job-actions">
                      <button class="btn btn-sm btn-danger" data-remove-source="${esc(s.id)}" ${state.busy ? 'disabled' : ''}>移除</button>
                    </div>
                  </article>`
                )
                .join('')}
            </div>`
      }
    </section>
  `;
}

function renderAdoptView(snap) {
  const roots = snap.config.scanRoots || [];
  const top = snap.adoptedTopSeries || [];
  return `
    <section class="card">
      <div class="card-head">
        <h2 class="card-title">多盘只读存量认领（防重下核心）</h2>
        <span class="card-hint">严格只读，绝不重命名或改动任何老文件</span>
      </div>
      <div class="notice-box">
        已配置的常驻扫描目录（${roots.length} 个）：${roots.length ? esc(roots.join(' ｜ ')) : '尚未配置，请在下方临时输入或在「设置」中保存。'}
      </div>
      <div class="field" style="margin-top:10px;">
        <label for="adopt-roots">可选临时指定扫描目录（每行一个绝对路径，留空则自动扫描 scanRoots + writeRoot + fallbackWriteRoots）</label>
        <textarea id="adopt-roots" class="big-textarea" placeholder="例如：&#10;D:\\Media\\Archive\\Bilibili&#10;E:\\Media\\Bilibili">${esc(state.extraAdoptRoots)}</textarea>
      </div>
      <div class="btn-row">
        <button class="btn" data-act="adopt-dry" ${state.busy ? 'disabled' : ''}>只读预演统计</button>
        <button class="btn btn-primary" data-act="adopt-commit" ${state.busy ? 'disabled' : ''}>扫描并认领到去重账本</button>
      </div>
      ${
        state.adoptPreview
          ? `<div class="notice-box">
              ${state.adoptPreview.dryRun ? '【预演结果】' : '【认领完成】'}
              扫描目录 ${state.adoptPreview.scannedRoots.length} 个｜匹配视频 ${state.adoptPreview.videoFilesMatched} 个｜
              唯一 BVID ${state.adoptPreview.uniqueVideos} 条｜同名弹幕 ${state.adoptPreview.danmakuMatched} 条｜
              账本累计 ${state.adoptPreview.totalAdopted} 条
            </div>`
          : ''
      }
    </section>

    <section class="card">
      <div class="card-head">
        <h2 class="card-title">已认领存量分布（Top 20 系列目录）</h2>
      </div>
      ${
        top.length === 0
          ? `<div class="empty-state">去重账本里还没有存量记录。扫描本机已有视频目录后，以后追更会自动跳过所有已收藏集数。</div>`
          : top
              .map(
                (item) => `
                <div class="series-bar">
                  <span class="series-path">${esc(item.seriesDir)}</span>
                  <span class="series-num">${item.count} 集</span>
                </div>`
              )
              .join('')
      }
    </section>
  `;
}

function renderSettingsView(snap) {
  const f = state.cfgForm;
  const tools = snap.tools || {};
  return `
    <section class="card">
      <div class="card-head">
        <h2 class="card-title">落盘根目录与多盘扫描配置</h2>
        <span class="card-hint">所有私人路径仅存本机 ~/.agy-porter/config.json</span>
      </div>
      <div class="field">
        <label for="cfg-write-root">新搬运文件写入根目录（writeRoot，完整绝对路径）</label>
        <input id="cfg-write-root" type="text" value="${esc(f.writeRoot)}" placeholder="例如：D:\\Media\\Bilibili" />
      </div>
      <div class="row-grid">
        <div>
          <label for="cfg-min-free-gb">磁盘余量安全阈值（GB，0 表示关闭检查）</label>
          <input id="cfg-min-free-gb" type="number" min="0" max="1000000" step="1" value="${esc(f.minFreeSpaceGb)}" />
        </div>
        <div>
          <label for="cfg-all-disks-low-gb">全盘总预警线（GB，留空跟随上方安全阈值）</label>
          <input id="cfg-all-disks-low-gb" type="number" min="0" max="1000000" step="1" value="${esc(f.allDisksLowThresholdGb)}" placeholder="留空跟随 minFreeSpaceGb" />
        </div>
        <div>
          <label for="cfg-series-root">默认合集子目录前缀</label>
          <input id="cfg-series-root" type="text" value="${esc(f.defaultSeriesRoot)}" />
        </div>
      </div>
      <div class="field">
        <label for="cfg-fallback-roots">备用溢流写入根目录列表（fallbackWriteRoots，主盘余量不足时按顺序自动溢流，每行一个绝对路径）</label>
        <textarea id="cfg-fallback-roots" class="big-textarea" placeholder="例如：&#10;E:\\Media\\Bilibili-Overflow">${esc(f.fallbackWriteRootsText)}</textarea>
      </div>
      <div class="field">
        <label for="cfg-scan-roots">只读存量扫描根目录列表（scanRoots，每行一个完整绝对路径）</label>
        <textarea id="cfg-scan-roots" class="big-textarea" placeholder="D:\\Media\\Archive\\Bilibili&#10;E:\\Media\\Bilibili">${esc(f.scanRootsText)}</textarea>
      </div>
      <div class="row-grid">
        <div>
          <label for="cfg-engine">B 站下载引擎（均坚持最高可用画质无硬上限）</label>
          <select id="cfg-engine">
            <option value="auto" ${f.engine === 'auto' ? 'selected' : ''}>自动（优先 BBDown，缺失回退 yt-dlp）</option>
            <option value="bbdown" ${f.engine === 'bbdown' ? 'selected' : ''}>强制 BBDown</option>
            <option value="yt-dlp" ${f.engine === 'yt-dlp' ? 'selected' : ''}>强制 yt-dlp</option>
          </select>
        </div>
        <div>
          <label for="cfg-rate">单条下载限速间隔（毫秒）</label>
          <input id="cfg-rate" type="number" min="500" max="120000" value="${esc(f.rateLimitMs)}" />
        </div>
      </div>
      <div class="check-row">
        <label><input id="cfg-danmaku" type="checkbox" ${f.downloadDanmaku ? 'checked' : ''} /> 同步下载同名 .xml 弹幕</label>
        <label><input id="cfg-sidecar" type="checkbox" ${f.writeSidecarIndex ? 'checked' : ''} /> 在系列目录内同步写单文件 .porter-index.json</label>
        <label><input id="cfg-pulse" type="checkbox" ${f.pulseEnabled ? 'checked' : ''} /> 启用哈基信使聚合回执</label>
      </div>
      <div class="field">
        <label for="cfg-cookie">可选 B 站登录 Cookie（仅存本机 0o600 secrets.json，当前状态：${snap.config.credentials?.hasBilibiliCookie ? '已配置' : '未配置'}）</label>
        <input id="cfg-cookie" type="password" value="${esc(state.cookieInput)}" placeholder="留空不修改；如需拉 4K/8K/杜比视界大会员流可粘贴，或先在终端运行 BBDown login" />
      </div>
      <div class="btn-row">
        <button class="btn btn-primary" data-act="save-config" ${state.busy ? 'disabled' : ''}>保存配置</button>
        ${snap.config.credentials?.hasBilibiliCookie ? `<button class="btn btn-danger" data-act="clear-cookie" ${state.busy ? 'disabled' : ''}>清除已存 Cookie</button>` : ''}
      </div>
    </section>

    <section class="card">
      <div class="card-head">
        <h2 class="card-title">脱壳独立无头 Worker（关掉 IDE 也能挂机长跑）</h2>
      </div>
      <div class="field">
        <label for="worker-cmd">在任意终端启动独立后台搬运 Worker 的完整命令</label>
        <textarea id="worker-cmd" class="big-textarea" readonly>${esc(snap.workerCommand)}</textarea>
      </div>
      <div class="btn-row">
        <button class="btn" data-act="copy-worker">一键全选 / 复制命令</button>
      </div>
    </section>

    <section class="card">
      <div class="card-head">
        <h2 class="card-title">本机外部媒体工具体检</h2>
      </div>
      <div class="tool-grid">
        ${['bbdown', 'ytdlp', 'ffmpeg', 'ffprobe']
          .map((k) => {
            const t = tools[k] || {};
            return `
              <div class="tool-card">
                <div class="tool-name">
                  <span>${esc(k.toUpperCase())}</span>
                  <span class="badge ${t.available ? 'badge-done' : 'badge-failed'}">${t.available ? '就绪' : '未检测到'}</span>
                </div>
                <div class="tool-ver">${esc(t.version || t.path || '未在 PATH 中找到')}</div>
              </div>`;
          })
          .join('')}
      </div>
    </section>
  `;
}

function captureDrafts() {
  const qIn = document.getElementById('enqueue-inputs');
  if (qIn) state.draftInputs = qIn.value;
  const qSub = document.getElementById('enqueue-subdir');
  if (qSub) state.draftSubdir = qSub.value;
  const qMode = document.getElementById('enqueue-mode');
  if (qMode) state.draftMode = qMode.value;
  const qLimit = document.getElementById('enqueue-limit');
  if (qLimit) state.draftLimit = qLimit.value;
  const qAuto = document.getElementById('enqueue-auto');
  if (qAuto) state.draftAutoApprove = qAuto.checked;

  const sIn = document.getElementById('src-input');
  if (sIn) state.srcInput = sIn.value;
  const sLb = document.getElementById('src-label');
  if (sLb) state.srcLabel = sLb.value;
  const sSub = document.getElementById('src-subdir');
  if (sSub) state.srcSubdir = sSub.value;
  const sMode = document.getElementById('src-mode');
  if (sMode) state.srcMode = sMode.value;
  const sAuto = document.getElementById('src-auto');
  if (sAuto) state.srcAutoApprove = sAuto.checked;

  const aRoots = document.getElementById('adopt-roots');
  if (aRoots) state.extraAdoptRoots = aRoots.value;

  if (state.cfgForm && document.getElementById('cfg-write-root')) {
    state.cfgForm.writeRoot = document.getElementById('cfg-write-root').value;
    state.cfgForm.minFreeSpaceGb = document.getElementById('cfg-min-free-gb').value;
    const allLowEl = document.getElementById('cfg-all-disks-low-gb');
    if (allLowEl) state.cfgForm.allDisksLowThresholdGb = allLowEl.value;
    state.cfgForm.fallbackWriteRootsText = document.getElementById('cfg-fallback-roots').value;
    state.cfgForm.scanRootsText = document.getElementById('cfg-scan-roots').value;
    state.cfgForm.defaultSeriesRoot = document.getElementById('cfg-series-root').value;
    state.cfgForm.engine = document.getElementById('cfg-engine').value;
    state.cfgForm.rateLimitMs = document.getElementById('cfg-rate').value;
    state.cfgForm.downloadDanmaku = document.getElementById('cfg-danmaku').checked;
    state.cfgForm.writeSidecarIndex = document.getElementById('cfg-sidecar').checked;
    state.cfgForm.pulseEnabled = document.getElementById('cfg-pulse').checked;
    state.cookieInput = document.getElementById('cfg-cookie').value;
  }
}

function render() {
  const root = document.getElementById('app');
  if (!root) return;
  const snap = state.snapshot;
  if (!snap) {
    root.innerHTML = `<div class="boot-loading">${state.errorMsg ? esc(state.errorMsg) : '正在加载哈基搬运工状态...'}</div>`;
    return;
  }

  let body = '';
  if (state.view === 'queue') body = renderQueueView(snap);
  else if (state.view === 'sources') body = renderSourcesView(snap);
  else if (state.view === 'adopt') body = renderAdoptView(snap);
  else body = renderSettingsView(snap);

  root.innerHTML = `
    ${renderTopbar(snap)}
    ${renderTabs(snap)}
    ${state.errorMsg ? `<div class="notice-box err" style="margin-bottom:10px;">${esc(state.errorMsg)}</div>` : ''}
    ${body}
  `;
}

document.addEventListener('click', async (ev) => {
  const btn = ev.target?.closest?.('button');
  if (!btn) return;
  if (state.busy && btn.dataset.act !== 'copy-worker' && !btn.dataset.tab && !btn.dataset.filter) return;
  captureDrafts();

  if (btn.dataset.tab) {
    state.view = btn.dataset.tab;
    render();
    return;
  }
  if (btn.dataset.filter) {
    state.jobFilter = btn.dataset.filter;
    render();
    return;
  }
  if (btn.dataset.jobAct && btn.dataset.jobId) {
    const data = await callUiTool('porter_ui_job_action', {
      action: btn.dataset.jobAct,
      jobIds: [btn.dataset.jobId],
    });
    if (data) showToast('已更新任务状态');
    return;
  }
  if (btn.dataset.removeSource) {
    const data = await callUiTool('porter_ui_source', {
      action: 'remove',
      id: btn.dataset.removeSource,
    });
    if (data) showToast('已移除追更源');
    return;
  }

  const act = btn.dataset.act;
  if (!act) return;

  if (act === 'refresh') {
    await callUiTool('porter_ui_snapshot', {});
    showToast('已刷新状态');
  } else if (act === 'consume-inbox') {
    const data = await callUiTool('porter_ui_run', { consumeInboxOnly: true });
    if (data?.runResult) {
      showToast(`已消费信使派单 ${data.runResult.processedRequests || 0} 条，新增入队 ${data.runResult.ingested || 0} 条`);
    }
  } else if (act === 'run-batch') {
    const data = await callUiTool('porter_ui_run', { maxJobs: 3 });
    if (data?.runResult) {
      showToast(`本批执行完成：入库 ${data.runResult.done || 0} 项，失败 ${data.runResult.failed || 0} 项`);
    }
  } else if (act === 'enqueue-dry' || act === 'enqueue-commit') {
    const inputs = state.draftInputs
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const data = await callUiTool('porter_ui_enqueue', {
      inputs,
      targetSubdir: state.draftSubdir.trim(),
      mode: state.draftMode,
      ...(state.draftMode === 'latest-n' ? { limit: Number(state.draftLimit) || 3 } : {}),
      autoApprove: state.draftAutoApprove,
      dryRun: act === 'enqueue-dry',
    });
    if (data?.enqueueResults) {
      const totalQ = data.enqueueResults.reduce((s, r) => s + (r.queued || 0), 0);
      const totalSkip = data.enqueueResults.reduce((s, r) => s + (r.skippedAdopted || 0), 0);
      state.previewNote = `${act === 'enqueue-dry' ? '【预演完成】' : '【已入队】'}待搬运 ${totalQ} 项，已跳过本地存量 ${totalSkip} 项。`;
      if (act === 'enqueue-commit') state.draftInputs = '';
      render();
      showToast(state.previewNote);
    }
  } else if (act === 'approve-all') {
    const data = await callUiTool('porter_ui_job_action', { action: 'approve', all: true });
    if (data) showToast(`已放行 ${data.opResult?.approved || 0} 项任务`);
  } else if (act === 'retry-all') {
    const data = await callUiTool('porter_ui_job_action', { action: 'retry', all: true });
    if (data) showToast(`已重新排队 ${data.opResult?.retried || 0} 项失败任务`);
  } else if (act === 'recover-stale') {
    const data = await callUiTool('porter_ui_job_action', { action: 'recover' });
    if (data) showToast(`已恢复 ${data.opResult?.recovered || 0} 项中断任务`);
  } else if (act === 'add-source') {
    const data = await callUiTool('porter_ui_source', {
      action: 'add',
      input: state.srcInput.trim(),
      label: state.srcLabel.trim(),
      targetSubdir: state.srcSubdir.trim(),
      mode: state.srcMode,
      autoApprove: state.srcAutoApprove,
    });
    if (data) {
      state.srcInput = '';
      state.srcLabel = '';
      state.srcSubdir = '';
      render();
      showToast('已添加追更源');
    }
  } else if (act === 'sync-sources') {
    const data = await callUiTool('porter_ui_source', { action: 'sync' });
    if (data?.sourceResult) {
      showToast(`已同步 ${data.sourceResult.synced || 0} 个追更源`);
    }
  } else if (act === 'adopt-dry' || act === 'adopt-commit') {
    const roots = state.extraAdoptRoots
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const data = await callUiTool('porter_ui_adopt', {
      roots: roots.length > 0 ? roots : undefined,
      dryRun: act === 'adopt-dry',
    });
    if (data?.adoptResult) {
      state.adoptPreview = data.adoptResult;
      render();
      showToast(act === 'adopt-dry' ? '存量预演完成' : `已认领 ${data.adoptResult.uniqueVideos} 条存量防重下`);
    }
  } else if (act === 'save-config') {
    const f = state.cfgForm;
    const scanRoots = f.scanRootsText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const fallbackWriteRoots = (f.fallbackWriteRootsText || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const minFreeSpaceGb = f.minFreeSpaceGb === '' ? 50 : Number(f.minFreeSpaceGb);
    const allDisksLowThresholdGb =
      f.allDisksLowThresholdGb === '' || f.allDisksLowThresholdGb === undefined
        ? null
        : Number(f.allDisksLowThresholdGb);
    const data = await callUiTool(
      'porter_ui_config',
      {
        writeRoot: f.writeRoot.trim(),
        minFreeSpaceGb,
        allDisksLowThresholdGb,
        fallbackWriteRoots,
        scanRoots,
        defaultSeriesRoot: f.defaultSeriesRoot.trim(),
        writeSidecarIndex: f.writeSidecarIndex,
        bilibili: {
          engine: f.engine,
          downloadDanmaku: f.downloadDanmaku,
          rateLimitMs: Number(f.rateLimitMs) || 3500,
        },
        pulseBridge: {
          enabled: f.pulseEnabled,
        },
        bilibiliCookie: state.cookieInput.trim() || undefined,
      },
      { resetForm: true }
    );
    if (data) showToast('配置已保存到本机数据目录');
  } else if (act === 'clear-cookie') {
    const data = await callUiTool('porter_ui_config', { clearCookie: true }, { resetForm: true });
    if (data) showToast('已清除本机 Cookie 凭据');
  } else if (act === 'copy-worker') {
    await copyTextareaValue('worker-cmd', '独立 Worker 启动命令');
  }
});

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

app.ontoolresult = (result) => {
  try {
    const data = parseToolPayload(result);
    if (data) applySnapshot(data, true);
  } catch (err) {
    state.errorMsg = err?.message || '初始化面板失败';
    render();
  }
};

async function boot() {
  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    if (!state.snapshot) {
      await callUiTool('porter_ui_snapshot', {}, { resetForm: true });
    }
  } catch (err) {
    state.errorMsg = `连接宿主失败：${err?.message || err}`;
    render();
  }
}

boot();
