/**
 * 零依赖 MCP Apps JSON-RPC 2.0 轻量客户端桥接（基于 window.parent.postMessage）。
 * 完全替代 @modelcontextprotocol/ext-apps，剥离 zod 与 @modelcontextprotocol/client 体积负担。
 */

export const LATEST_PROTOCOL_VERSION = '2026-01-26';

export function applyDocumentTheme(theme) {
  if ((theme !== 'dark' && theme !== 'light') || typeof document === 'undefined') return;
  const root = document.documentElement;
  if (!root) return;
  root.setAttribute('data-theme', theme);
  if (root.style) {
    root.style.colorScheme = theme;
  }
}

export function applyHostStyleVariables(
  variables,
  root = typeof document !== 'undefined' ? document.documentElement : null
) {
  if (!variables || typeof variables !== 'object' || !root?.style) return;
  for (const [key, value] of Object.entries(variables)) {
    if (value !== undefined && value !== null) {
      root.style.setProperty(key, String(value));
    }
  }
}

export function applyHostFonts(cssText) {
  if (!cssText || typeof cssText !== 'string' || typeof document === 'undefined') return;
  if (document.getElementById('__mcp-host-fonts')) return;
  const style = document.createElement('style');
  style.id = '__mcp-host-fonts';
  style.textContent = cssText;
  document.head?.appendChild(style);
}

export class App {
  constructor(appInfo, appCapabilities = {}, options = { autoResize: true }) {
    this._appInfo = appInfo || { name: 'mcp-app', version: '0.0.0' };
    this._appCapabilities = appCapabilities || {};
    this._options = options || { autoResize: true };
    this._target = null;
    this._source = null;
    this._connected = false;
    this._initialized = false;
    this._nextId = 1;
    this._pending = new Map();
    this._hostCapabilities = undefined;
    this._hostInfo = undefined;
    this._hostContext = undefined;
    this._resizeCleanup = null;
    this._messageListener = (event) => this._handleMessage(event);

    this.ontoolinput = undefined;
    this.ontoolinputpartial = undefined;
    this.ontoolresult = undefined;
    this.ontoolcancelled = undefined;
    this.onhostcontextchanged = undefined;
    this.onteardown = undefined;
  }

  getHostCapabilities() {
    return this._hostCapabilities;
  }

  getHostVersion() {
    return this._hostInfo;
  }

  getHostContext() {
    return this._hostContext;
  }

  _post(message) {
    if (!this._target || typeof this._target.postMessage !== 'function') {
      throw new Error('MCP App 宿主连接未就绪');
    }
    this._target.postMessage(message, '*');
  }

  _sendNotification(method, params = {}) {
    this._post({ jsonrpc: '2.0', method, params });
  }

  _sendRequest(method, params, opts = {}) {
    const id = this._nextId++;
    const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 60000;
    return new Promise((resolve, reject) => {
      const pending = this._pending;
      const entry = {
        resolve,
        reject,
        timeoutMs,
        timer: null,
        resetTimer() {
          if (entry.timer) clearTimeout(entry.timer);
          entry.timer = setTimeout(() => {
            if (pending.delete(id)) {
              reject(new Error(`MCP 请求超时（${method}）`));
            }
          }, entry.timeoutMs);
        },
      };
      pending.set(id, entry);
      entry.resetTimer();
      try {
        this._post({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        if (entry.timer) clearTimeout(entry.timer);
        pending.delete(id);
        reject(err);
      }
    });
  }

  _handleMessage(event) {
    if (this._source && event?.source && event.source !== this._source) return;
    const msg = event?.data;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const hasMethod = typeof msg.method === 'string';

    if (hasId && !hasMethod) {
      const entry = this._pending.get(msg.id);
      if (!entry) return;
      this._pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(msg.error?.message || `MCP 错误（code=${msg.error?.code ?? 'unknown'}）`);
        err.code = msg.error?.code;
        err.data = msg.error?.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (hasId && hasMethod) {
      this._handleHostRequest(msg.id, msg.method, msg.params || {});
      return;
    }

    if (!hasId && hasMethod) {
      this._handleHostNotification(msg.method, msg.params || {});
    }
  }

  async _handleHostRequest(id, method, params) {
    try {
      let result = {};
      if (method === 'ping') {
        result = {};
      } else if (method === 'ui/resource-teardown') {
        const res = this.onteardown ? await this.onteardown(params) : {};
        result = res && typeof res === 'object' ? res : {};
      } else {
        this._post({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
        return;
      }
      this._post({ jsonrpc: '2.0', id, result });
    } catch (err) {
      this._post({ jsonrpc: '2.0', id, error: { code: -32603, message: err?.message || String(err) } });
    }
  }

  _handleHostNotification(method, params) {
    if (method === 'ui/notifications/tool-input') {
      this.ontoolinput?.(params);
    } else if (method === 'ui/notifications/tool-input-partial') {
      this.ontoolinputpartial?.(params);
    } else if (method === 'ui/notifications/tool-result') {
      this.ontoolresult?.(params);
    } else if (method === 'ui/notifications/tool-cancelled') {
      this.ontoolcancelled?.(params);
    } else if (method === 'ui/notifications/host-context-changed') {
      this._hostContext = { ...(this._hostContext || {}), ...params };
      this.onhostcontextchanged?.(params);
    } else if (method === 'notifications/progress') {
      const token = params?.progressToken;
      if (token !== undefined && this._pending.has(token)) {
        this._pending.get(token).resetTimer();
      }
    }
  }

  sendSizeChanged(size) {
    if (this._connected) {
      this._sendNotification('ui/notifications/size-changed', size);
    }
  }

  setupSizeChangedNotifications() {
    if (typeof window === 'undefined' || typeof document === 'undefined' || typeof ResizeObserver !== 'function') {
      return () => {};
    }
    let scheduled = false;
    let lastW = 0;
    let lastH = 0;
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
    const measure = () => {
      if (scheduled) return;
      scheduled = true;
      raf(() => {
        scheduled = false;
        const el = document.documentElement;
        if (!el) return;
        const prevH = el.style.height;
        el.style.height = 'max-content';
        const h = Math.ceil(el.getBoundingClientRect().height);
        el.style.height = prevH;
        const w = Math.ceil(window.innerWidth || 0);
        if (w !== lastW || h !== lastH) {
          lastW = w;
          lastH = h;
          this.sendSizeChanged({ width: w, height: h });
        }
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    if (document.documentElement) observer.observe(document.documentElement);
    if (document.body) observer.observe(document.body);
    return () => observer.disconnect();
  }

  async connect(target = typeof window !== 'undefined' ? window.parent : null, source = target) {
    if (this._connected) {
      throw new Error('App is already connected. Call close() before connecting again.');
    }
    if (!target || typeof target.postMessage !== 'function') {
      throw new Error('未检测到有效的 MCP App 宿主窗口');
    }
    this._target = target;
    this._source = source || null;
    this._connected = true;
    this._initialized = false;
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('message', this._messageListener);
    }
    try {
      const res = await this._sendRequest('ui/initialize', {
        appInfo: this._appInfo,
        appCapabilities: this._appCapabilities,
        protocolVersion: LATEST_PROTOCOL_VERSION,
      });
      if (!res || typeof res !== 'object') {
        throw new Error(`宿主返回无效的 ui/initialize 响应：${String(res)}`);
      }
      this._hostCapabilities = res.hostCapabilities;
      this._hostInfo = res.hostInfo;
      this._hostContext = res.hostContext;
      this._sendNotification('ui/notifications/initialized', {});
      this._initialized = true;
      if (this._options?.autoResize !== false) {
        this._resizeCleanup = this.setupSizeChangedNotifications();
      }
    } catch (err) {
      this.close();
      throw err;
    }
  }

  async callServerTool(params, opts = {}) {
    if (!params || typeof params !== 'object') {
      throw new Error('callServerTool 参数必须为对象：{ name, arguments }');
    }
    return this._sendRequest('tools/call', params, { timeoutMs: opts.timeoutMs ?? 300000 });
  }

  async openLink(params, opts = {}) {
    return this._sendRequest('ui/open-link', params, { timeoutMs: opts.timeoutMs ?? 15000 });
  }

  async sendMessage(params, opts = {}) {
    return this._sendRequest('ui/message', params, { timeoutMs: opts.timeoutMs ?? 30000 });
  }

  close() {
    if (this._resizeCleanup) {
      try {
        this._resizeCleanup();
      } catch {
        // 清理失败不阻断关闭
      }
      this._resizeCleanup = null;
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('message', this._messageListener);
    }
    for (const [, entry] of this._pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new Error('MCP App 连接已关闭'));
    }
    this._pending.clear();
    this._connected = false;
    this._initialized = false;
    this._target = null;
    this._source = null;
  }
}
