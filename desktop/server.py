# -*- coding: utf-8 -*-
"""
server.py —— 「全景打点台」本地服务

启动：python server.py            （默认 http://127.0.0.1:8760 并自动打开浏览器）
      python server.py --port 9000 --no-browser
"""
import os
import sys
import json
import time
import socket
import argparse
import threading
import webbrowser
import urllib.parse
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import engine

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

LOCK = threading.RLock()
STATE = {
    "items": [],          # 内部条目（含 xmp/icc/key）
    "public": [],         # 前端条目
    "points": {},         # {文件名: {lat,lng,alt?,heading?}}
    "loaded_at": 0,
}
JOB = {
    "running": False, "phase": "idle", "done": 0, "total": 0, "current": "",
    "status": "", "started_at": 0, "finished_at": 0, "result": None, "verify": None, "error": None,
}

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
    ".svg": "image/svg+xml", ".png2": "image/png", ".ico": "image/x-icon",
    ".map": "application/json",
}


# ----------------------------------------------------------------------------
# 状态存取
# ----------------------------------------------------------------------------
def _public_item(it):
    keep = ("idx", "name", "kind", "w", "h", "size", "dt", "dt_source", "offset", "subsec",
            "make", "model", "note", "out", "ext", "decoder")
    return {k: it.get(k) for k in keep}


def load_state(rescan=False):
    with LOCK:
        if rescan or not STATE["public"]:
            items = engine.scan_sources() if rescan else engine.load_items()
            STATE["items"] = items
            STATE["public"] = [_public_item(i) for i in items]
            STATE["loaded_at"] = time.time()
        if os.path.exists(engine.POINTS_FILE):
            try:
                with open(engine.POINTS_FILE, "r", encoding="utf-8") as f:
                    pts = json.load(f)
                if isinstance(pts, dict):
                    STATE["points"] = pts
            except Exception as e:
                print("[warn] points.json 读取失败:", e)


def save_points(points):
    clean = {}
    for name, p in (points or {}).items():
        np_ = engine._normalize_point(p)
        if np_:
            clean[name] = np_
    with LOCK:
        STATE["points"] = clean
        os.makedirs(engine.DATA_DIR, exist_ok=True)
        tmp = engine.POINTS_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(clean, f, ensure_ascii=False, indent=1)
        os.replace(tmp, engine.POINTS_FILE)
    return clean


def _apply_thread(points):
    try:
        JOB.update(running=True, phase="writing", done=0, total=len(STATE["items"]), current="",
                   status="准备写入…", started_at=time.time(), finished_at=0, result=None, verify=None, error=None)

        def prog(d, t, n, st):
            JOB.update(done=d, total=t, current=n, status=st)

        res = engine.apply_points(points, only_changed=True, progress=prog, items=STATE["items"])
        JOB.update(phase="verifying", status="回读校验中…", result=res)
        try:
            ver = engine.verify_outputs(points)
            JOB["verify"] = {"ok": ver["ok"], "total": ver["total"], "bad": ver["bad"][:20]}
        except Exception as e:
            JOB["verify"] = {"ok": 0, "total": res.get("total", 0), "bad": [{"name": "-", "problems": [str(e)]}]}
        JOB.update(phase="done", status="完成", finished_at=time.time())
    except Exception as e:
        traceback.print_exc()
        JOB.update(phase="error", error="%s: %s" % (type(e).__name__, e), status="出错", finished_at=time.time())
    finally:
        JOB.update(running=False)


# ----------------------------------------------------------------------------
# HTTP
# ----------------------------------------------------------------------------
class Handler(BaseHTTPRequestHandler):
    server_version = "GeoTagStudio/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # 精简日志
        if "/api/" in (args[0] if args else "") and "status" in str(args[0]):
            return
        sys.stdout.write("  %s %s\n" % (self.address_string(), fmt % args))

    # ---- helpers ---------------------------------------------------------
    def _send(self, code, body=b"", ctype="text/plain; charset=utf-8", extra=None):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
            pass

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj, ensure_ascii=False), "application/json; charset=utf-8")

    def _file(self, path, ctype=None, cache="no-cache"):
        if not os.path.isfile(path):
            return self._send(404, "not found")
        ext = os.path.splitext(path)[1].lower()
        ctype = ctype or MIME.get(ext, "application/octet-stream")
        with open(path, "rb") as f:
            body = f.read()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
            pass

    def _body_json(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n <= 0:
            return {}
        raw = self.rfile.read(n)
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception:
            return {}

    def _find_item(self, idx):
        for it in STATE["items"]:
            if it["idx"] == idx:
                return it
        return None

    # ---- GET -------------------------------------------------------------
    def do_GET(self):
        try:
            self._do_get()
        except Exception as e:
            traceback.print_exc()
            self._json({"ok": False, "error": str(e)}, 500)

    def _do_get(self):
        parsed = urllib.parse.urlparse(self.path)
        path = urllib.parse.unquote(parsed.path)

        if path in ("/", "/index.html"):
            return self._file(os.path.join(BASE_DIR, "index.html"), "text/html; charset=utf-8")
        if path == "/favicon.ico":
            return self._send(204, b"")

        # 静态资源（白名单目录）
        for prefix, folder in (("/vendor/", os.path.join(BASE_DIR, "vendor")),
                               ("/static/", BASE_DIR)):
            if path.startswith(prefix):
                rel = path[len(prefix):].replace("\\", "/")
                full = os.path.normpath(os.path.join(folder, rel))
                if not full.startswith(os.path.normpath(folder)):
                    return self._send(403, "forbidden")
                return self._file(full)
        if path in ("/app.js", "/style.css"):
            return self._file(os.path.join(BASE_DIR, path[1:]))

        if path == "/api/bootstrap":
            load_state()
            with LOCK:
                items = list(STATE["public"])
                pts = dict(STATE["points"])
            return self._json({
                "ok": True, "items": items, "points": pts,
                "dirs": {"src": engine.SRC_DIR, "out": engine.OUT_DIR},
                "job": JOB, "version": engine.ENGINE_VERSION,
                "has_apply": bool(os.path.exists(os.path.join(engine.OUT_DIR, ".."))),
            })

        if path == "/api/state":
            with LOCK:
                return self._json({"ok": True, "points": STATE["points"]})

        if path == "/api/export":
            with LOCK:
                data = json.dumps(STATE["points"], ensure_ascii=False, indent=1)
            return self._send(200, data, "application/json; charset=utf-8",
                              {"Content-Disposition": 'attachment; filename="gps.json"'})

        if path == "/api/apply/status":
            j = dict(JOB)
            res = j.get("result")
            if res:
                j["result"] = {k: v for k, v in res.items() if k != "names"}
            return self._json({"ok": True, "job": j})

        if path == "/api/verify":
            load_state()
            with LOCK:
                pts = dict(STATE["points"])
            rep = engine.verify_outputs(pts)
            return self._json({"ok": True, "okCount": rep["ok"], "total": rep["total"], "bad": rep["bad"][:30]})

        # 缓存图片：/thumbs/001.jpg /preview/001.jpg /pano/001.jpg
        for prefix, folder in (("/thumbs/", engine.THUMB_DIR), ("/preview/", engine.PREVIEW_DIR), ("/pano/", engine.PANO_DIR)):
            if path.startswith(prefix):
                fn = os.path.basename(path)
                fp = os.path.join(folder, fn)
                if not os.path.exists(fp):
                    try:
                        idx = int(os.path.splitext(fn)[0])
                    except Exception:
                        return self._send(404, "not found")
                    it = self._find_item(idx)
                    if not it:
                        return self._send(404, "not found")
                    engine.build_cache_for(it)
                if not os.path.exists(fp):
                    return self._send(404, "not found")
                return self._file(fp, "image/jpeg", "private, max-age=600")

        return self._send(404, "not found")

    # ---- POST ------------------------------------------------------------
    def do_POST(self):
        try:
            self._do_post()
        except Exception as e:
            traceback.print_exc()
            self._json({"ok": False, "error": str(e)}, 500)

    def _do_post(self):
        parsed = urllib.parse.urlparse(self.path)
        path = urllib.parse.unquote(parsed.path)
        body = self._body_json()

        if path == "/api/state":
            pts = save_points(body.get("points") or {})
            return self._json({"ok": True, "count": len(pts), "saved_at": time.time()})

        if path == "/api/apply":
            if JOB["running"]:
                return self._json({"ok": False, "error": "已有写入任务在进行中"}, 409)
            load_state()
            with LOCK:
                pts = dict(STATE["points"])
            if body.get("points") is not None:
                pts = save_points(body["points"])
            t = threading.Thread(target=_apply_thread, args=(dict(pts),), daemon=True)
            t.start()
            return self._json({"ok": True, "started": True})

        if path == "/api/open":
            target = body.get("target") or "out"
            folder = engine.OUT_DIR if target == "out" else engine.SRC_DIR
            os.makedirs(folder, exist_ok=True)
            try:
                os.startfile(folder)  # noqa: 仅 Windows
                return self._json({"ok": True, "path": folder})
            except Exception as e:
                return self._json({"ok": False, "error": str(e)})

        if path == "/api/rescan":
            if JOB["running"]:
                return self._json({"ok": False, "error": "正在写入，稍后再试"}, 409)
            load_state(rescan=True)
            with LOCK:
                return self._json({"ok": True, "items": STATE["public"], "points": STATE["points"]})

        return self._send(404, "not found")


def port_free(port):
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        s.bind(("127.0.0.1", port))
        return True
    except OSError:
        return False
    finally:
        s.close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8760)
    ap.add_argument("--no-browser", action="store_true")
    args = ap.parse_args()

    port = args.port
    for p in range(port, port + 20):
        if port_free(p):
            port = p
            break
    else:
        print("端口 %d~%d 都被占用，无法启动" % (port, port + 19))
        return

    url = "http://127.0.0.1:%d/" % port
    print("=" * 62)
    print("  全景打点台 · GeoTag Studio")
    print("  源目录  :", engine.SRC_DIR)
    print("  输出目录:", engine.OUT_DIR)
    print("  访问地址:", url)
    print("  关闭本窗口或按 Ctrl+C 即可停止服务")
    print("=" * 62)
    t0 = time.time()
    load_state()
    print("  已载入 %d 张图片，已有打点 %d 个（%.1fs）" % (len(STATE["items"]), len(STATE["points"]), time.time() - t0))

    if not args.no_browser:
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()
    httpd = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    httpd.daemon_threads = True
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")


if __name__ == "__main__":
    main()
