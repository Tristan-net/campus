#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
ZMU 课表 · 本地服务
--------------------
一个只跑在本机的小服务：
  * 代理访问 https://jwxt.zmu.edu.cn （登录 & 抓课表，cookie 只保存在本机 data/ 目录）
  * 给手机/电脑浏览器提供课表页面（app/ 目录）

用法：  python server.py            （默认 8787 端口，自动打开浏览器）
        python server.py --no-open  （不自动开浏览器）
"""
import argparse
import base64
import datetime
import gzip
import hashlib
import http.cookiejar
import http.server
import json
import os
import re
import secrets
import socket
import ssl
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib
from http.cookies import SimpleCookie
from pathlib import Path

ROOT = Path(__file__).resolve().parent
APP_DIR = ROOT / "app"
DATA_DIR = ROOT / "data"
PAGES_DIR = DATA_DIR / "pages"
STATIC_CACHE = DATA_DIR / "static_cache"
UPSTREAM = "https://jwxt.zmu.edu.cn"
DEFAULT_PORT = 8787
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

DATA_DIR.mkdir(exist_ok=True)
PAGES_DIR.mkdir(exist_ok=True)
STATIC_CACHE.mkdir(exist_ok=True)

_lock = threading.RLock()
_cookie_file = DATA_DIR / "cookies.txt"
_jar = http.cookiejar.MozillaCookieJar(str(_cookie_file))
if os.environ.get("CAMPUS_MULTI", "0") != "1" and _cookie_file.exists():
    try:
        _jar.load(ignore_discard=True, ignore_expires=True)
    except Exception as e:  # noqa
        print("[warn] 读取 cookie 失败:", e)

_ssl_ctx = ssl.create_default_context()

# 学校服务器 IPv6 不通：默认解析会先试 AAAA 记录、每次白等约 15 秒才回落 IPv4。
# 这里统一强制走 IPv4，教务系统请求从 ~15s 降到 ~0.3s。
_orig_getaddrinfo = socket.getaddrinfo


def _getaddrinfo_ipv4(host, port, family=0, type=0, proto=0, flags=0):
    try:
        res = _orig_getaddrinfo(host, port, socket.AF_INET, type, proto, flags)
        if res:
            return res
    except OSError:
        pass
    return _orig_getaddrinfo(host, port, family, type, proto, flags)


socket.getaddrinfo = _getaddrinfo_ipv4

_opener = urllib.request.build_opener(
    urllib.request.HTTPCookieProcessor(_jar),
    urllib.request.HTTPSHandler(context=_ssl_ctx),
)


def _save_cookies():
    try:
        _jar.save(ignore_discard=True, ignore_expires=True)
    except Exception:
        pass


# ------------------------------------------------------------------ 多用户（公网部署）支持
# 本地运行（默认）：沿用上面的单用户 cookie jar 和 data/*.json 缓存。
# 公网运行（环境变量 CAMPUS_MULTI=1）：每个浏览器分配独立 sid cookie，
# 各自持有自己的教务 cookie / 账号 / 课表缓存，互不影响；数据只存内存。

MULTI = os.environ.get("CAMPUS_MULTI", "0") == "1"
_tls = threading.local()
_sessions = {}
_sessions_lock = threading.RLock()
SESSION_COOKIE = "campus_sid"
SESSION_MAX_AGE = 7 * 24 * 3600
SESSION_IDLE = 24 * 3600


def now_cn():
    """北京时间字符串（云端服务器默认 UTC 时也正确）。"""
    tz = datetime.timezone(datetime.timedelta(hours=8))
    return datetime.datetime.now(tz).strftime("%Y-%m-%d %H:%M")


def _new_session():
    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(
        urllib.request.HTTPCookieProcessor(jar),
        urllib.request.HTTPSHandler(context=_ssl_ctx),
    )
    return {
        "jar": jar,
        "opener": opener,
        "lock": threading.RLock(),
        "state": {},
        "timetable": None,
        "exams": None,
        "lastSeen": time.time(),
    }


def _prune_sessions():
    now = time.time()
    dead = [k for k, v in _sessions.items() if now - v.get("lastSeen", 0) > SESSION_IDLE]
    for k in dead:
        _sessions.pop(k, None)


def get_or_create_session(sid):
    """返回 (session, is_new)。"""
    with _sessions_lock:
        s = _sessions.get(sid) if sid else None
        if s is not None:
            s["lastSeen"] = time.time()
            return s, False
        if len(_sessions) > 400:
            _prune_sessions()
        s = _new_session()
        _sessions[sid] = s
        return s, True


def cur_session():
    return getattr(_tls, "session", None)


def cur_jar():
    s = cur_session()
    return s["jar"] if s is not None else _jar


def ci_get(headers, name):
    """大小写不敏感取响应头"""
    low = name.lower()
    for k, v in headers.items():
        if k.lower() == low:
            return v
    return None


def forward(path_qs, method="GET", data=None, headers=None, timeout=45):
    """向教务系统发请求。返回 (status, headers_dict, body_bytes, final_url)"""
    url = UPSTREAM + path_qs
    h = {
        "User-Agent": UA,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9",
        "Accept-Encoding": "gzip, deflate",
        "Referer": UPSTREAM + "/",
        "Origin": UPSTREAM,
    }
    if headers:
        h.update(headers)
    req = urllib.request.Request(url, data=data, headers=h, method=method)
    status, rh, body, final_url = 0, {}, b"", url
    sess = cur_session()
    opener = sess["opener"] if sess is not None else _opener
    lock = sess["lock"] if sess is not None else _lock
    with lock:
        try:
            resp = opener.open(req, timeout=timeout)
            status = resp.status
            rh = dict(resp.headers.items())
            body = resp.read()
            final_url = resp.geturl()
            resp.close()
        except urllib.error.HTTPError as e:
            status = e.code
            rh = dict(e.headers.items())
            try:
                body = e.read()
            except Exception:
                body = b""
            final_url = url
        except Exception as e:
            return 599, {"X-Err": str(e)}, json.dumps(
                {"code": -599, "message": "网络异常：%s" % e}, ensure_ascii=False).encode("utf-8"), url
        if sess is None:
            _save_cookies()
    enc = (ci_get(rh, "Content-Encoding") or "").lower()
    if "gzip" in enc and body:
        try:
            body = gzip.decompress(body)
        except Exception:
            pass
    elif "deflate" in enc and body:
        try:
            body = zlib.decompress(body)
        except Exception:
            try:
                body = zlib.decompress(body, -zlib.MAX_WBITS)
            except Exception:
                pass
    return status, rh, body, final_url


# ------------------------------------------------------------------ 状态文件

def read_json(path, default=None):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def write_json(path, obj):
    tmp = str(path) + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False)
    os.replace(tmp, path)


def state_path():
    return DATA_DIR / "state.json"


def timetable_path():
    return DATA_DIR / "timetable.json"


def update_state(**kw):
    st = read_json(state_path(), {}) or {}
    st.update(kw)
    write_json(state_path(), st)
    return st


def has_session(jar=None):
    j = jar if jar is not None else cur_jar()
    for c in j:
        if c.name.upper() == "JSESSIONID" and c.value:
            return True
    return False


def clear_session():
    sess = cur_session()
    if sess is not None:
        with sess["lock"]:
            sess["jar"].clear()
            sess["state"] = {}
            sess["timetable"] = None
            sess["exams"] = None
        return
    with _lock:
        _jar.clear()
        _save_cookies()


# ------------------------------------------------------------------ 业务接口

MIME = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
    ".ttf": "font/ttf",
    ".txt": "text/plain; charset=utf-8",
}


def build_offline_html(tt=None, ex=None):
    """把页面 + 样式 + 脚本 + 当前课表/考试数据打包成一个可离线打开的 HTML。"""
    # 本地单用户模式才允许回落读取 data 目录的缓存；公网多用户模式绝不跨用户读取
    if tt is None and not MULTI:
        tt = read_json(DATA_DIR / "timetable.json", None)
    if ex is None and not MULTI:
        ex = read_json(DATA_DIR / "exams.json", None)
    if not tt or not tt.get("courses"):
        return None, ("还没有课表数据，请先登录并刷新一次课表" if MULTI
                      else "还没有课表数据，请先在电脑上刷新一次课表")
    html = (APP_DIR / "index.html").read_text(encoding="utf-8")
    css = (APP_DIR / "style.css").read_text(encoding="utf-8")
    js = (APP_DIR / "app.js").read_text(encoding="utf-8")

    def data_uri(name):
        p = APP_DIR / "icons" / name
        return "data:image/png;base64," + base64.b64encode(p.read_bytes()).decode("ascii")

    # 去掉离线用不到的外链声明
    html = re.sub(r'\s*<link rel="manifest"[^>]*>', '', html)
    html = re.sub(r'\s*<link rel="apple-touch-icon"[^>]*>', '', html)
    html = re.sub(r'\s*<link rel="icon"[^>]*>', '', html)
    html = html.replace('<link rel="stylesheet" href="/fonts/oppo/css/opposans4.css">', '')
    html = html.replace('/icons/logo-word.png', data_uri('logo-word.png'))
    html = html.replace('/icons/icon-192.png', data_uri('icon-192.png'))
    html = html.replace('<link rel="stylesheet" href="/style.css">',
                        '<style>\n' + css + '\n</style>')
    font_css = ('<style>/* 离线版用系统字体（字体文件未内嵌） */\n'
                '*{font-family:-apple-system,BlinkMacSystemFont,"HarmonyOS Sans SC","MiSans",'
                '"Noto Sans SC","PingFang SC","Microsoft YaHei",sans-serif !important;}\n</style>')
    html = html.replace('</head>', font_css + '\n</head>')

    data = {"timetable": tt, "exams": ex, "exportedAt": now_cn()}
    json_text = json.dumps(data, ensure_ascii=False).replace('</', '<\\/')
    js_safe = js.replace('</script>', '<\\/script>')
    inject = ('<script>window.__CAMPUS_OFFLINE__ = ' + json_text + ';</script>\n'
              '<script>\n' + js_safe + '\n</script>')
    if '<script src="/app.js"></script>' not in html:
        return None, "页面模板缺少脚本入口"
    html = html.replace('<script src="/app.js"></script>', inject)
    return html, None


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "ZMU-KEBIAO/1.0"

    def log_message(self, fmt, *args):  # 简化日志
        sys.stdout.write("[%s] %s\n" % (time.strftime("%H:%M:%S"), fmt % args))
        sys.stdout.flush()

    def end_headers(self):
        # 多用户模式：首次访问时给浏览器种一个会话 cookie
        hdr = getattr(self, "_set_sid_header", None)
        if hdr:
            self.send_header("Set-Cookie", hdr)
            self._set_sid_header = None
        super().end_headers()

    def _resolve_multi_session(self):
        sid = None
        raw = self.headers.get("Cookie")
        if raw:
            try:
                ck = SimpleCookie()
                ck.load(raw)
                if SESSION_COOKIE in ck:
                    sid = ck[SESSION_COOKIE].value
            except Exception:
                pass
        with _sessions_lock:
            sess = _sessions.get(sid) if sid else None
            if sess is not None:
                sess["lastSeen"] = time.time()
                return sess
            if len(_sessions) > 400:
                _prune_sessions()
            sid = secrets.token_urlsafe(24)
            sess = _new_session()
            _sessions[sid] = sess
            self._set_sid_header = "%s=%s; Path=/; HttpOnly; SameSite=Lax; Max-Age=%d" % (
                SESSION_COOKIE, sid, SESSION_MAX_AGE)
            return sess

    # 会话级存储（本地模式落文件，公网模式放各自内存）
    def _tt(self):
        s = cur_session()
        return s["timetable"] if s is not None else read_json(timetable_path(), None)

    def _set_tt(self, data):
        s = cur_session()
        if s is not None:
            s["timetable"] = data
        else:
            write_json(timetable_path(), data)

    def _ex(self):
        s = cur_session()
        return s["exams"] if s is not None else read_json(DATA_DIR / "exams.json", None)

    def _set_ex(self, data):
        s = cur_session()
        if s is not None:
            s["exams"] = data
        else:
            write_json(DATA_DIR / "exams.json", data)

    def _state(self):
        s = cur_session()
        if s is not None:
            return s["state"]
        return read_json(state_path(), {}) or {}

    def _update_state(self, **kw):
        s = cur_session()
        if s is not None:
            s["state"].update(kw)
            return s["state"]
        return update_state(**kw)

    def handle_one_request(self):
        try:
            super().handle_one_request()
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
            self.close_connection = True

    # ---------------- 基础输出
    def send_bytes(self, status, body, ctype="application/json; charset=utf-8", extra=None):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if extra:
            for k, v in extra.items():
                self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_json(self, obj, status=200):
        self.send_bytes(status, json.dumps(obj, ensure_ascii=False))

    def read_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""

    # ---------------- 路由
    def do_GET(self):
        self.route("GET")

    def do_HEAD(self):
        self.route("GET")

    def do_POST(self):
        self.route("POST")

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Allow", "GET,POST,OPTIONS")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def route(self, method):
        parsed = urllib.parse.urlsplit(self.path)
        path = urllib.parse.unquote(parsed.path)
        self._set_sid_header = None
        multi_sess = self._resolve_multi_session() if MULTI else None
        if multi_sess is not None:
            _tls.session = multi_sess
        try:
            if path.startswith("/jw/"):
                return self.handle_proxy(method, parsed)
            if path.startswith("/api/"):
                return self.handle_api(method, path, parsed)
            return self.handle_static(path)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:  # noqa
            try:
                self.send_json({"ok": False, "error": repr(e)}, 500)
            except Exception:
                pass
        finally:
            _tls.session = None

    # ---------------- 静态页面
    def handle_static(self, path):
        if path == "/":
            path = "/index.html"
        fp = (APP_DIR / path.lstrip("/")).resolve()
        try:
            fp.relative_to(APP_DIR.resolve())
        except ValueError:
            return self.send_bytes(403, "forbidden", "text/plain; charset=utf-8")
        if not fp.is_file():
            return self.send_bytes(404, "not found", "text/plain; charset=utf-8")
        data = fp.read_bytes()
        ctype = MIME.get(fp.suffix.lower(), "application/octet-stream")
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        if fp.suffix.lower() in (".html", ".js", ".css", ".webmanifest"):
            self.send_header("Cache-Control", "no-cache")
        else:
            self.send_header("Cache-Control", "public, max-age=86400")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    # ---------------- 反向代理 /jw/*
    def handle_proxy(self, method, parsed):
        target = self.path[len("/jw"):] or "/"
        raw = self.path
        if raw.startswith("/jw"):
            target = raw[3:]
        if not target.startswith("/"):
            target = "/" + target
        body_in = self.read_body() if method == "POST" else None
        hdrs = {}
        for k in ("X-Requested-With", "Content-Type"):
            v = self.headers.get(k)
            if v:
                hdrs[k] = v

        # 教务系统的静态资源（js/css/图片）很慢，第一次取回后缓存在本机
        cacheable = method == "GET" and (target.startswith("/static/") or target.startswith("/styles/"))
        cache_file = meta_file = None
        if cacheable:
            key = hashlib.sha1(target.split("?")[0].encode("utf-8")).hexdigest()
            cache_file = STATIC_CACHE / (key + ".bin")
            meta_file = STATIC_CACHE / (key + ".json")
            if cache_file.exists() and meta_file.exists():
                try:
                    meta = json.loads(meta_file.read_text(encoding="utf-8"))
                    data = cache_file.read_bytes()
                    self.send_response(200)
                    self.send_header("Content-Type", meta.get("ctype", "application/octet-stream"))
                    self.send_header("Content-Length", str(len(data)))
                    self.send_header("Cache-Control", "public, max-age=86400")
                    self.end_headers()
                    if self.command != "HEAD":
                        self.wfile.write(data)
                    return
                except Exception:
                    pass

        status, rh, data, _ = forward(target, method, body_in, hdrs)
        ctype = ci_get(rh, "Content-Type") or "application/octet-stream"
        if cacheable and status == 200 and data:
            try:
                cache_file.write_bytes(data)
                meta_file.write_text(json.dumps({"ctype": ctype}), encoding="utf-8")
            except Exception:
                pass
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    # ---------------- /api/*
    def handle_api(self, method, path, parsed):
        qs = urllib.parse.parse_qs(parsed.query)

        if path == "/api/status" and method == "GET":
            tt = self._tt()
            st = self._state()
            return self.send_json({
                "ok": True,
                "hasSession": has_session(),
                "user": st.get("user"),
                "hasTimetable": bool(tt),
                "updatedAt": (tt or {}).get("updatedAt"),
                "term": (tt or {}).get("term"),
            })

        if path == "/api/login" and method == "POST":
            try:
                payload = json.loads(self.read_body().decode("utf-8") or "{}")
            except Exception:
                return self.send_json({"code": -1, "message": "参数错误"}, 400)
            form = urllib.parse.urlencode({
                "account": payload.get("account", ""),
                "pwd": payload.get("pwd", ""),
                "captchaToken": payload.get("captchaToken", ""),
                "clientId": payload.get("clientId", ""),
            }).encode("utf-8")
            status, rh, data, _ = forward(
                "/new/login", "POST", form,
                {"X-Requested-With": "XMLHttpRequest",
                 "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"})
            try:
                j = json.loads(data.decode("utf-8"))
            except Exception:
                j = {"code": -1, "message": data.decode("utf-8", "ignore")[:300]}
            if j.get("code") == 0:
                account = str(payload.get("account", ""))
                sess = cur_session()
                if sess is not None and sess["state"].get("user") not in (None, "", account):
                    # 同一浏览器换账号登录：清掉上一个账号的课表/考试缓存
                    sess["timetable"] = None
                    sess["exams"] = None
                    sess["state"] = {}
                self._update_state(user=account, lastLoginAt=int(time.time()))
            return self.send_json(j)

        if path == "/api/logout" and method == "POST":
            clear_session()
            return self.send_json({"ok": True})

        if path == "/api/timetable" and method == "GET":
            force = qs.get("force", ["0"])[0] == "1"
            return self.handle_timetable(force)

        if path == "/api/exams" and method == "GET":
            force = qs.get("force", ["0"])[0] == "1"
            return self.handle_exams(force)

        if path == "/api/offline-file" and method == "GET":
            return self.handle_offline_file()

        if path == "/api/debug/grab" and method == "GET":
            if MULTI:
                return self.send_json({"ok": False, "error": "disabled"}, 404)
            target = qs.get("path", ["/"])[0]
            name = qs.get("save", ["grab"])[0]
            status, rh, data, final_url = forward(target, "GET")
            ct = ci_get(rh, "Content-Type") or ""
            if "charset" not in ct.lower() and ("html" in ct or "javascript" in ct or "json" in ct):
                text = data.decode("utf-8", "ignore")
            else:
                text = data.decode("utf-8", "ignore")
            out = PAGES_DIR / (name + ".html")
            out.write_text(text, encoding="utf-8")
            return self.send_json({
                "ok": True, "status": status, "contentType": ct, "finalUrl": final_url,
                "length": len(text), "saved": str(out),
                "head": text[:1500],
            })

        return self.send_json({"ok": False, "error": "unknown api " + path}, 404)

    # ---------------- 课表
    def handle_timetable(self, force=False):
        from kb import fetch_timetable  # 延迟导入，方便后续调整解析
        cached = self._tt()
        if not force and cached and (time.time() - cached.get("fetchedAt", 0)) < 120:
            return self.send_json({"ok": True, "cached": True, "data": cached})
        try:
            data = fetch_timetable()
            data["fetchedAt"] = int(time.time())
            data["updatedAt"] = now_cn()
            self._set_tt(data)
            return self.send_json({"ok": True, "cached": False, "data": data})
        except Exception as e:  # noqa
            if cached:
                return self.send_json({"ok": False, "error": str(e), "data": cached})
            return self.send_json({"ok": False, "error": str(e)}, 502)

    # ---------------- 单文件离线版
    def handle_offline_file(self):
        try:
            html, err = build_offline_html(self._tt(), self._ex())
        except Exception as e:  # noqa
            html, err = None, str(e)
        if err:
            return self.send_json({"ok": False, "error": err}, 400)
        body = html.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Disposition", 'attachment; filename="campus-offline.html"')
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    # ---------------- 考试安排
    def handle_exams(self, force=False):
        from kb import fetch_exams
        cached = self._ex()
        if not force and cached and (time.time() - cached.get("fetchedAt", 0)) < 120:
            return self.send_json({"ok": True, "cached": True, "data": cached})
        try:
            data = fetch_exams()
            data["fetchedAt"] = int(time.time())
            data["updatedAt"] = now_cn()
            self._set_ex(data)
            return self.send_json({"ok": True, "cached": False, "data": data})
        except Exception as e:  # noqa
            if cached:
                return self.send_json({"ok": False, "error": str(e), "data": cached})
            return self.send_json({"ok": False, "error": str(e)}, 502)


class ThreadingServer(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def lan_ips():
    ips = set()
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.connect(("223.5.5.5", 80))
            ips.add(s.getsockname()[0])
        finally:
            s.close()
    except Exception:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if not ip.startswith("127."):
                ips.add(ip)
    except Exception:
        pass
    return sorted(ips)


def main():
    # 直接运行 server.py 时，模块名是 __main__；kb.py 里 import server 会再加载一份
    # server.py，导致 threading.local 会话与全局 opener 分属两个模块实例。
    # 这里统一指向同一份模块，保证多用户会话隔离生效。
    sys.modules["server"] = sys.modules[__name__]
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=DEFAULT_PORT)
    ap.add_argument("--no-open", action="store_true")
    args = ap.parse_args()

    port = args.port
    srv = None
    env_port = os.environ.get("PORT")
    if env_port:
        # 云端/公网托管：必须监听平台指定的端口
        port = int(env_port)
        srv = ThreadingServer(("0.0.0.0", port), Handler)
    else:
        for i in range(20):
            try:
                srv = ThreadingServer(("0.0.0.0", port), Handler)
                break
            except OSError:
                port += 1
    if srv is None:
        print("找不到可用端口，请手动指定 --port")
        sys.exit(1)

    print("=" * 56)
    print("  campus · 服务已启动%s" % ("（公网多用户模式）" if MULTI else ""))
    if env_port:
        print("  监听端口：%d" % port)
    else:
        print("  电脑访问： http://127.0.0.1:%d" % port)
        for ip in lan_ips():
            print("  手机访问： http://%s:%d   （需与电脑在同一 Wi-Fi）" % (ip, port))
        print("  关闭本窗口即停止服务")
    print("=" * 56)
    sys.stdout.flush()

    if not args.no_open and not env_port:
        try:
            import webbrowser
            threading.Timer(0.8, lambda: webbrowser.open("http://127.0.0.1:%d" % port)).start()
        except Exception:
            pass

    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")


if __name__ == "__main__":
    main()