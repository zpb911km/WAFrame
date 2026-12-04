/*
 * waframe_bridge.js —— 任务窗口（TaskActivity 的原生 WebView）里注入的兼容层。
 *
 * 任务窗口不是 TauriActivity，没有 Tauri 的插件注入。这个文件把 webapps 里
 * 实际用到的能力补回成和 @tauri-apps/plugin-fs 一致的形状，
 * 于是 editor.html / notebook.html 这类写死了 __TAURI_PLUGIN_FS__ 的页面不用改一行。
 *
 *   提供：window.__TAURI_PLUGIN_FS__（readDir/readTextFile/readFile/writeTextFile/
 *          writeFile/mkdir/remove/rename/copyFile/exists/BaseDirectory）
 *        window.__waframe（openExternal/clipboard/toast/setTitle/download）
 *   顺带：把 <a download> 的 blob:/data: 下载接管到系统下载目录（WebView 原生做不到）
 */
(function () {
  "use strict";
  var N = window.__waframeNative;
  if (!N) return;

  // ---------------------------------------------------------------- 基础设施

  // 原生 @JavascriptInterface 方法各有固定形参（fs(command, json) / download(name, mime, b64) …），
  // 这里把「方法名 + payload 对象」翻译成对应的真实调用。
  var NATIVE_CALLS = {
    fs: function (p) { return N.fs(String(p.command || ""), JSON.stringify(p)); },
    download: function (p) {
      return N.download(String(p.name || ""), String(p.mime || ""), String(p.base64Data || ""));
    },
    openExternal: function (p) { return N.openExternal(String(p.url || "")); },
    clipboardWrite: function (p) { return N.clipboardWrite(String(p.text || "")); },
    clipboardRead: function () { return N.clipboardRead(); },
    // 存储网关：多参方法，payload 自己取，不走 JSON.stringify（import 的正文可能几 MB）。
    // 每个调用都带上 location.host 供原生核对调用方身份：它是只读 getter，页面无法伪造，
    // 原生侧拿它和「本卡应用的虚拟域名」精确比对（比 webView.url 可靠，后者实测可能恒 null）。
    storageList: function () { return N.storageList(location.host); },
    storageExport: function (p) { return N.storageExport(String(p.app || ""), location.host); },
    storageRead: function (p) { return N.storageRead(String(p.app || ""), location.host); },
    storageImport: function (p) { return N.storageImport(String(p.app || ""), String(p.jsonText || ""), location.host); },
    storageClear: function (p) { return N.storageClear(String(p.app || ""), location.host); },
    storageSaveSelf: function (p) { return N.storageSaveSelf(String(p.base64Json || ""), location.host); },
  };

  function call(method, payload) {
    return new Promise(function (resolve, reject) {
      var raw;
      try {
        var fn = NATIVE_CALLS[method];
        raw = fn ? fn(payload || {}) : N[method](JSON.stringify(payload || {}));
      } catch (e) {
        reject(new Error(String(e)));
        return;
      }
      var r;
      try {
        r = JSON.parse(raw);
      } catch (e) {
        reject(new Error("bad bridge response: " + raw));
        return;
      }
      if (r && r.ok) resolve(r.v);
      else reject(new Error((r && r.e) || "bridge error"));
    });
  }

  // 与 @tauri-apps/api 的 BaseDirectory 数值保持一致（页面只做透传，不解析）
  var BaseDirectory = {
    Audio: 1, Cache: 2, Config: 3, Data: 4, LocalData: 5, Document: 6, Download: 7,
    Executable: 8, Font: 9, Home: 10, Picture: 11, Public: 12, Runtime: 13, Temp: 14,
    Template: 15, Video: 16, Resource: 17, AppConfig: 18, AppData: 19, AppLocalData: 20,
    AppCache: 21, AppLog: 22, Desktop: 23,
  };
  var BASE_NAMES = {};
  Object.keys(BaseDirectory).forEach(function (k) { BASE_NAMES[BaseDirectory[k]] = k; });

  function splitPath(path, opts) {
    var o = opts || {};
    var baseDir = o.baseDir != null ? BASE_NAMES[o.baseDir] || null : null;
    // 传错签名（例如 writeTextFile({...}) 而不是 writeTextFile(path, contents, opts)）时
    // String(obj) 会变成 "[object Object]" 并在 Documents 下真的建出这个文件，必须挡掉。
    if (path != null && typeof path !== "string") {
      throw new TypeError("fs 路径必须是字符串，收到 " + Object.prototype.toString.call(path));
    }
    return { baseDir: baseDir, path: String(path == null ? "" : path) };
  }

  function toBase64(bytes) {
    // 分块 fromCharCode：逐字节拼接在 MB 级数据上会退化成 O(n²)
    var s = "", CH = 8192;
    for (var i = 0; i < bytes.length; i += CH) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    }
    return btoa(s);
  }

  // 字符串 → base64（UTF-8）。不用 unescape(encodeURIComponent(...))：遇到孤立代理项会抛 URIError
  function utf8ToBase64(text) {
    return toBase64(new TextEncoder().encode(String(text == null ? "" : text)));
  }

  function fromBase64(b64) {
    var s = atob(b64 || "");
    var out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }

  // base64 → 字符串（UTF-8）。原生侧桥一律用 base64 回灌，避免 JSON/JS 字面量被引号、
  // U+2028 或 `</` 打断 —— 这里就是那个反解码入口。
  function decodeUtf8Base64(text) {
    return new TextDecoder().decode(fromBase64(text));
  }

  // ---------------------------------------------------------------- fs

  var fsApi = {
    BaseDirectory: BaseDirectory,
    sep: "/",

    readDir: function (path, opts) {
      return call("fs", Object.assign(splitPath(path, opts), { command: "readDir" }));
    },
    readTextFile: function (path, opts) {
      return call("fs", Object.assign(splitPath(path, opts), { command: "readTextFile" }));
    },
    readFile: function (path, opts) {
      return call("fs", Object.assign(splitPath(path, opts), { command: "readFile" }))
        .then(fromBase64);
    },
    writeTextFile: function (path, contents, opts) {
      return call("fs", Object.assign(splitPath(path, opts), {
        command: "writeTextFile",
        contents: String(contents == null ? "" : contents),
      }));
    },
    writeFile: function (path, data, opts) {
      var b64 = data instanceof Uint8Array ? toBase64(data) : String(data || "");
      return call("fs", Object.assign(splitPath(path, opts), { command: "writeFile", contents: b64 }));
    },
    mkdir: function (path, opts) {
      return call("fs", Object.assign(splitPath(path, opts), {
        command: "mkdir",
        recursive: !!(opts && opts.recursive),
      }));
    },
    remove: function (path, opts) {
      return call("fs", Object.assign(splitPath(path, opts), {
        command: "remove",
        recursive: !!(opts && opts.recursive),
      }));
    },
    rename: function (oldPath, newPath, opts) {
      var o = opts || {};
      return call("fs", Object.assign(splitPath(oldPath, o), {
        command: "rename",
        newPath: String(newPath == null ? "" : newPath),
      }));
    },
    copyFile: function (from, to, opts) {
      var o = opts || {};
      return call("fs", Object.assign(splitPath(from, o), {
        command: "copyFile",
        newPath: String(to == null ? "" : to),
      }));
    },
    exists: function (path, opts) {
      return call("fs", Object.assign(splitPath(path, opts), { command: "exists" }));
    },
  };

  // 页面写死 window.parent.__TAURI_PLUGIN_FS__（原来是 iframe 内嵌），这里 parent === self
  try { window.__TAURI_PLUGIN_FS__ = fsApi; } catch (e) {}
  try { window.__TAURI_PLUGIN_FS_PLUGIN__ = fsApi; } catch (e) {}

  // ---------------------------------------------------------------- 其它原生能力

  var waframe = {
    BaseDirectory: BaseDirectory,
    platform: "android",
    appName: (window.__waframeAppName || ""),

    openExternal: function (url) {
      return call("openExternal", { url: String(url) });
    },
    clipboard: {
      writeText: function (text) { return call("clipboardWrite", { text: String(text) }); },
      readText: function () { return call("clipboardRead", {}); },
    },
    toast: function (message) { try { N.toast(String(message)); } catch (e) {} },
    setTitle: function (title) { try { N.setTaskTitle(String(title)); } catch (e) {} },
    /** 把内存里的内容直接落到系统「下载」目录 */
    download: function (name, content, mime) {
      var blob = content instanceof Blob ? content : new Blob([content], { type: mime || "application/octet-stream" });
      return blobToBase64(blob).then(function (b64) {
        return call("download", { name: String(name), mime: mime || blob.type || "", base64Data: b64 });
      });
    },
  };
  // ---------------------------------------------------------------- 存储网关（跨应用 localStorage）

  // 导出/导入要起一个离屏 WebView 到目标应用的 origin 上跑，几百毫秒到几秒。
  // 原生侧先把 pending id 同步返回，结果通过 window.__waframeStorageResult(id, base64json) 回灌。
  var storageWaiters = {};

  window.__waframeStorageResult = function (id, b64) {
    var w = storageWaiters[id];
    if (!w) return;
    delete storageWaiters[id];
    var r;
    try {
      r = JSON.parse(decodeUtf8Base64(String(b64 || "")));
    } catch (e) {
      w.reject(new Error("存储网关返回无法解析"));
      return;
    }
    if (r && r.ok) w.resolve(r);
    else w.reject(new Error((r && r.e) || "存储网关返回失败"));
  };

  function storageAsync(method, payload) {
    return new Promise(function (resolve, reject) {
      call(method, payload).then(function (r) {
        var id = r && r.id;
        if (!id) { reject(new Error("存储网关没有返回任务号")); return; }
        storageWaiters[id] = { resolve: resolve, reject: reject };
        window.setTimeout(function () {
          if (storageWaiters[id]) {
            delete storageWaiters[id];
            reject(new Error("超时：目标应用没有响应（它可能正在被系统回收）"));
          }
        }, 25000);
      }, reject);
    });
  }

  waframe.storage = {
    /** 有哪些应用可管 */
    list: function () { return call("storageList", {}); },
    /** 导出到 Documents/.waframe/dumps/<app>-<时间>.json */
    exportApp: function (app) { return storageAsync("storageExport", { app: String(app) }); },
    /**
     * 只读查看：拿回整库 JSON 内容（不落盘）。
     * resolve({ app, json: '{...}', count, bytes })。
     */
    readApp: function (app) { return storageAsync("storageRead", { app: String(app) }); },
    /** 整库覆盖（原生会先自动快照到 .waframe/snapshots/） */
    importApp: function (app, jsonText) {
      return storageAsync("storageImport", { app: String(app), jsonText: String(jsonText) });
    },
    /** 清空（同样先快照） */
    clearApp: function (app) { return storageAsync("storageClear", { app: String(app) }); },
    /**
     * 导自己：数据就在当前页面手里，不必再起离屏 WebView。
     * 同步落盘，返回 { path, bytes, count }。
     */
    saveSelf: function (jsonText) {
      var text = String(jsonText);
      var b64 = utf8ToBase64(text);
      return call("storageSaveSelf", { base64Json: b64 });
    },
    /** 把当前 origin 的 localStorage 读成 { key: value } 普通对象（只读，纯本地） */
    snapshotSelf: function () {
      var o = {};
      try {
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          o[k] = localStorage.getItem(k);
        }
      } catch (e) {}
      return o;
    }
  };

  window.__waframe = waframe;

  function blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onload = function () {
        var s = String(fr.result || "");
        resolve(s.substring(s.indexOf(",") + 1));
      };
      fr.onerror = function () { reject(fr.error || new Error("read blob failed")); };
      fr.readAsDataURL(blob);
    });
  }

  // ---------------------------------------------------------------- 下载接管
  // WebView 没有浏览器的下载管理器：<a download href="blob:...">.click() 在原生 WebView 里
  // 是空操作（storageMGR.html 的导出口就是这么写的）。这里把它转成落盘。

  function downloadFromUrl(url, name) {
    return fetch(url)
      .then(function (r) { return r.blob(); })
      .then(function (blob) {
        // base64 要过一遍字符串，太大就不做 —— 宁可明确告诉用户，也别把页面卡死
        if (blob.size > 64 * 1024 * 1024) {
          waframe.toast("文件超过 64MB，请在电脑上处理");
          return null;
        }
        return waframe.download(name, blob, blob.type);
      })
      .then(function () { waframe.toast("已保存 " + name); })
      .catch(function (e) { waframe.toast("保存失败：" + e.message); });
  }

  var rawClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    try {
      var href = this.href || "";
      var dl = this.getAttribute("download");
      if (dl != null && /^(blob|data):/i.test(href)) {
        downloadFromUrl(href, dl || "download");
        return;
      }
      // 外部网络地址**不再自己接管**：交给原生 DownloadManager（它能断点、能大文件、
      // 现在也落公共「下载」目录并有 toast）。只在内存里转 base64 会把大文件撑爆。
      if (dl != null && /^https?:/i.test(href) && href.indexOf(".waframe.local") >= 0) {
        downloadFromUrl(href, dl || "download");
        return;
      }
    } catch (e) {}
    return rawClick.apply(this, arguments);
  };

  // 用户**手指点**在真实链接上的情况走不到上面的原型补丁（那是给脚本 a.click() 用的）。
  // 以前这类下载直接落到原生 DownloadListener：blob: 被丢弃（点了没反应），
  // 本地虚拟域名的地址又被 DownloadManager 当网络请求（必然失败）。
  // 在捕获阶段接住，还能拿到 download 属性里的真实文件名 —— 原生侧拿不到它。
  document.addEventListener(
    "click",
    function (e) {
      try {
        var a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
        if (!a) return;
        var href = a.getAttribute("href") || "";
        var dl = a.getAttribute("download");
        if (dl == null) return; // 没 download 属性就是普通跳转，别多管
        if (/^(blob|data):/i.test(href)) {
          e.preventDefault();
          e.stopPropagation();
          downloadFromUrl(a.href, dl || "download");
          return;
        }
        if (/^https?:/i.test(href) && href.indexOf(".waframe.local") >= 0) {
          // 只有「卡片自己的目录」在这里接管：本地文件不该被当成网络地址去下载。
          // 真正的网络下载让原生 DownloadManager 干（大文件、可续传、落公共下载目录）。
          e.preventDefault();
          e.stopPropagation();
          downloadFromUrl(a.href, dl || "download");
        }
      } catch (err) {}
    },
    true
  );

  // ══════════════════════════════════════════════════════════════════════
  // 系统通知 + 振动（Web 标准 API 的原生垫片）
  // 原生 WebView 没有 Notification / Vibration API，但 webapps 里「通知演示.html」
  // 写的是标准 API。这里补成 Web Notification 标准形状，底层落到 __waframeNative。
  // 只在浏览器原生不提供时注入，避免覆盖（将来 WebView 若实现则自动让位）。
  // ══════════════════════════════════════════════════════════════════════

  // 通知权限请求是异步的：N.requestNotificationPermission() 之后系统弹窗结果由原生
  // 回调 window.__waframeNotifyPerm(permission) 送回来（见 TaskActivity.onNotifyPermissionResult）。
  var notifyPermWaiters = [];
  window.__waframeNotifyPerm = function (permission) {
    var list = notifyPermWaiters.slice();
    notifyPermWaiters.length = 0;
    list.forEach(function (w) {
      try { w(permission); } catch (e) {}
    });
  };

  // tag -> Notification 实例。点击通知时原生回灌 __waframeNotifyClick(tag)，靠它找到
  // 对应实例触发 onclick（标准里每条通知各有自己的 onclick）。
  var notifyInstances = Object.create(null);
  window.__waframeNotifyClick = function (tag) {
    var n = notifyInstances[tag];
    if (!n) return;
    try {
      var ev = { target: n, preventDefault: function () {}, stopPropagation: function () {} };
      if (typeof n.onclick === "function") n.onclick.call(n, ev);
    } catch (e) {}
    try { window.focus && window.focus(); } catch (e) {}
  };

  function NativeNotification(title, options) {
    var o = options || {};
    // tag 缺省时生成一个，保证 close / click / 原生 id 三处同一个键
    var tag = o.tag != null ? String(o.tag) : ("waframe-" + Date.now() + "-" + Math.random().toString(36).slice(2));
    this.tag = tag;
    this.title = String(title == null ? "" : title);
    this.body = o.body != null ? String(o.body) : "";
    this.icon = o.icon != null ? String(o.icon) : "";
    this.onclick = null;
    this.onclose = null;
    this.onerror = null;
    this._closed = false;

    var self = this;
    var payload = {
      title: this.title,
      body: this.body,
      icon: this.icon,
      tag: tag,
      silent: !!o.silent,
      requireInteraction: !!o.requireInteraction,
    };
    var raw;
    try {
      raw = N.notify(JSON.stringify(payload));
    } catch (e) {
      if (typeof self.onerror === "function") {
        try { self.onerror.call(self, { message: String(e) }); } catch (_) {}
      }
      throw e;
    }
    var res;
    try { res = JSON.parse(raw); } catch (e) { res = null; }
    if (!res || !res.ok) {
      var msg = (res && res.e) || "通知发送失败";
      if (typeof self.onerror === "function") {
        try { self.onerror.call(self, { message: msg }); } catch (_) {}
      }
      throw new Error(msg);
    }
    notifyInstances[tag] = this;
  }

  NativeNotification.prototype.close = function () {
    if (this._closed) return;
    this._closed = true;
    delete notifyInstances[this.tag];
    try { N.closeNotification(this.tag); } catch (e) {}
    if (typeof this.onclose === "function") {
      try { this.onclose.call(this, {}); } catch (e) {}
    }
  };

  Object.defineProperty(NativeNotification, "permission", {
    configurable: true,
    get: function () {
      try { return N.notificationPermission(); } catch (e) { return "denied"; }
    },
  });
  NativeNotification.requestPermission = function (callback) {
    return new Promise(function (resolve) {
      notifyPermWaiters.push(function (permission) {
        if (typeof callback === "function") {
          try { callback(permission); } catch (e) {}
        }
        resolve(permission);
      });
      try {
        N.requestNotificationPermission();
      } catch (e) {
        // 原生调用本身抛错：用 denied 结束，别让 Promise 永远悬着
        window.__waframeNotifyPerm("denied");
      }
    });
  };

  if (!("Notification" in window)) {
    define(window, "Notification", NativeNotification);
  }

  // Vibration API：navigator.vibrate(number | number[])，返回 boolean（标准里 true=新模式已接受）
  if (!("vibrate" in navigator)) {
    define(navigator, "vibrate", function (pattern) {
      try {
        N.vibrate(JSON.stringify(pattern));
        return true;
      } catch (e) {
        return false;
      }
    });
  }

  function define(obj, name, value) {
    Object.defineProperty(obj, name, { configurable: true, writable: true, value: value });
  }
})();
