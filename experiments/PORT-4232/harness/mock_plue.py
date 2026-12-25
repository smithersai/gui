#!/usr/bin/env python3
"""Loopback model of the approval routes with fault injection. Original fixture.

Contract follows ios/Tests/SmithersiOSE2ETests/SmithersiOSE2EApprovalsFlowTests.swift:
first decision 200, any later decision 409; the list shows approved/denied. Also
answers Electric-style shape reads so the existing libsmithers core can run.
"""
import json, random, sys, threading, time, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LOCK = threading.Lock()
S = {"approvals": {}, "fault": "none", "rate": 0.0, "log": [], "rng": random.Random(1)}

class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def reply(self, code, obj, headers=()):
        b = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        for k, v in headers: self.send_header(k, v)
        self.end_headers()
        self.wfile.write(b)
    def drop(self):
        self.close_connection = True
        self.connection.shutdown(2)
    def body(self):
        return json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
    def faulted(self):
        with LOCK:
            f = S["fault"]
            return f if f != "random" else ("before" if S["rng"].random() < S["rate"] else "after" if S["rng"].random() < S["rate"] else "none")
    def do_GET(self):
        u = urllib.parse.urlsplit(self.path); q = urllib.parse.parse_qs(u.query); p = u.path.split("/")
        if u.path == "/_state":
            with LOCK: return self.reply(200, {"approvals": S["approvals"], "log": S["log"]})
        f = self.faulted()
        if f == "portal": return self.reply(200, {"login": "Welcome to Cafe WiFi"})
        if f in ("offline", "before"): return self.drop()
        if u.path.startswith("/v1/shape"):
            with LOCK: rows = [dict(a) for a in S["approvals"].values()]
            if q.get("live"): time.sleep(0.2); msgs = []
            else: msgs = [{"key": a["id"], "value": a, "headers": {"operation": "insert"}} for a in rows]
            msgs.append({"headers": {"control": "up-to-date"}})
            return self.reply(200, msgs, [("electric-handle", "h1"), ("electric-offset", "0_0"), ("electric-cursor", "1"), ("electric-up-to-date", "")])
        if not self.headers.get("Authorization"): return self.reply(401, {"message": "auth"})
        if len(p) == 6 and p[5] == "approvals":
            with LOCK: rows = [a for a in S["approvals"].values() if (a["repo_owner"], a["repo_name"]) == (p[3], p[4])]
            return self.reply(200, rows)
        self.reply(404, {"message": "not found"})
    def do_POST(self):
        d = self.body()
        if self.path == "/_control":
            with LOCK:
                if "seed" in d: S["approvals"] = {a["id"]: a for a in d["seed"]}; S["log"] = []
                if "patch" in d: S["approvals"][d["patch"]["id"]].update(d["patch"])
                for k in ("fault", "rate"): S[k] = d.get(k, S[k])
                if "rng" in d: S["rng"] = random.Random(d["rng"])
            return self.reply(200, {})
        f = self.faulted()
        if f == "portal":  # portals answer a POST with a redirect to their login page
            return self.reply(302, {}, [("Location", "http://portal.invalid/")])
        if f in ("offline", "before"): return self.drop()
        p = self.path.split("/")
        with LOCK:
            a = S["approvals"].get(p[6]) if len(p) == 8 and p[7] == "decide" else None
            if a:
                fresh = a["status"] == "pending"
                S["log"].append({"id": a["id"], "decision": d.get("decision"), "effective": fresh, "title": a["title"]})
                if fresh:
                    a["status"] = "approved" if d.get("decision") == "approved" else "denied"
                    a["decided_by"] = "me"
        if f == "after": return self.drop()  # committed, but the answer never arrives
        if not a: return self.reply(404, {"message": "not found"})
        self.reply(200, a) if fresh else self.reply(409, {"code": "approval_already_decided", "message": "approval already decided"})

class Server(ThreadingHTTPServer):
    daemon_threads = True
    def handle_error(self, *a): pass  # killed clients reset connections by design

if __name__ == "__main__":
    s = Server(("127.0.0.1", int(sys.argv[1]) if len(sys.argv) > 1 else 0), H)
    print(s.server_address[1], flush=True)
    s.serve_forever()
