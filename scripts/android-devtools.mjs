// Local emulator diagnostics only; never imported by the application.
export class DevTools {
  constructor(url, {
    socketFactory = (endpoint) => new WebSocket(endpoint),
    connectTimeoutMs = 10_000,
    commandTimeoutMs = 60_000,
  } = {}) {
    this.url = url;
    this.socketFactory = socketFactory;
    this.connectTimeoutMs = connectTimeoutMs;
    this.commandTimeoutMs = commandTimeoutMs;
    this.nextId = 0;
    this.pending = new Map();
  }

  rejectPending(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  async open() {
    this.ws = this.socketFactory(this.url);
    this.ws.addEventListener("message", (event) => {
      let result;
      try { result = JSON.parse(String(event.data)); } catch { return; }
      const pending = this.pending.get(result.id);
      if (!pending) return;
      this.pending.delete(result.id);
      clearTimeout(pending.timer);
      if (result.error) pending.reject(new Error(result.error.message));
      else pending.resolve(result.result || {});
    });
    this.ws.addEventListener("close", () => {
      this.rejectPending(new Error("Android WebView DevTools connection closed"));
    });
    this.ws.addEventListener("error", () => {
      this.rejectPending(new Error("Android WebView DevTools connection failed"));
    });
    await new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.ws.removeEventListener("open", opened);
        this.ws.removeEventListener("error", failed);
        this.ws.removeEventListener("close", closed);
      };
      const opened = () => { cleanup(); resolve(); };
      const failed = () => { cleanup(); reject(new Error("Android WebView DevTools connection failed")); };
      const closed = () => { cleanup(); reject(new Error("Android WebView DevTools closed before connecting")); };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("Android WebView DevTools connection timed out"));
        this.close();
      }, this.connectTimeoutMs);
      this.ws.addEventListener("open", opened, { once: true });
      this.ws.addEventListener("error", failed, { once: true });
      this.ws.addEventListener("close", closed, { once: true });
    });
    await this.call("Runtime.enable");
    await this.call("Page.enable");
  }

  call(method, params = {}) {
    if (this.ws?.readyState !== 1) {
      return Promise.reject(new Error("Android WebView DevTools is not connected: " + method));
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Android WebView DevTools command timed out: " + method));
      }, this.commandTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async js(expression) {
    const result = await this.call("Runtime.evaluate", {
      expression, returnByValue: true, awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error("Android WebView JS exception: " +
        JSON.stringify(result.exceptionDetails).slice(0, 850));
    }
    return result.result?.value;
  }

  close() {
    this.rejectPending(new Error("Android WebView DevTools client closed"));
    try { this.ws?.close(); } catch { /* Already disconnected. */ }
  }
}