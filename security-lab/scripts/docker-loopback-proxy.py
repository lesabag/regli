#!/usr/bin/env python3
"""Loopback-only Docker API proxy for the security lab.

Supabase CLI 2.112.0 creates containers with an empty HostIp in every port binding, and
Docker Desktop 29 then publishes those ports on all interfaces. This proxy sits between
the CLI and the Docker socket (DOCKER_HOST=unix://<socket>) and makes every published
port loopback-only *in the container-create request itself*, so no container is ever
created with a non-loopback binding.

Policy (fail closed; anything unexpected is rejected, never passed through):
  POST /containers/create
    - HostConfig.PortBindings: empty/missing HostIp -> 127.0.0.1; 127.0.0.1 kept;
      any other address (0.0.0.0, ::, ::1, LAN IPs) -> request rejected
    - HostConfig.PublishAllPorts=true  -> rejected
    - HostConfig.NetworkMode=host      -> rejected
    - unparseable body                 -> rejected
  POST /containers/{id}/start with a body (legacy start-time HostConfig) -> rejected
  /services, /swarm, /plugins, /nodes, /secrets, /configs -> rejected
  everything else -> forwarded unchanged (one request per connection; hijacked
  attach/exec streams are piped as-is)

Parser-differential hardening (Docker is a Go server; the proxy must see exactly what
Docker will act on):
  - request target must be a canonical origin-form path: absolute-form targets,
    percent-encoding, backslashes, empty or dot segments are rejected (Go routes on the
    decoded, cleaned path)
  - methods must be upper-case tokens
  - JSON: Go's encoding/json matches field names case-insensitively, so a duplicate key
    (case-insensitive) in any object is rejected, and the guarded fields (HostConfig,
    PortBindings, HostIp, PublishAllPorts, NetworkMode) must use their canonical spelling
  - Connection: Upgrade is honoured only on the hijacking endpoints (attach, exec start);
    every other request is forced to Connection: close, so nothing can be pipelined
    behind an inspected request

Threat model: prevents accidental LAN exposure by a trusted client (the Supabase CLI).
It is not a sandbox: any local process of the same user can reach the real Docker socket.

Usage: docker-loopback-proxy.py <listen-socket> <upstream-docker-socket>
Never logs request bodies (they can carry lab container environment variables).
"""

import json
import os
import re
import socket
import sys
import threading

LOOPBACK = "127.0.0.1"
API_PREFIX = r"(?:/v[0-9.]+)?"
CREATE_RE = re.compile(rf"^{API_PREFIX}/containers/create(?:\?.*)?$")
START_RE = re.compile(rf"^{API_PREFIX}/containers/[^/?]+/start(?:\?.*)?$")
DENY_RE = re.compile(rf"^{API_PREFIX}/(?:services|swarm|plugins|nodes|secrets|configs)(?:[/?].*)?$")
HIJACK_RE = re.compile(rf"^{API_PREFIX}/(?:containers/[^/?]+/attach|exec/[^/?]+/start)$")
METHOD_RE = re.compile(r"^[A-Z]+$")
GUARDED_KEYS = ("HostConfig", "PortBindings", "HostIp", "PublishAllPorts", "NetworkMode")
MAX_HEAD = 64 * 1024
MAX_BODY = 16 * 1024 * 1024


class Rejected(Exception):
    pass


def log(message):
    sys.stderr.write(f"docker-loopback-proxy: {message}\n")
    sys.stderr.flush()


def read_head(conn):
    data = b""
    while b"\r\n\r\n" not in data:
        chunk = conn.recv(4096)
        if not chunk:
            return None, b""
        data += chunk
        if len(data) > MAX_HEAD:
            raise Rejected("request head too large")
    head, rest = data.split(b"\r\n\r\n", 1)
    return head.decode("latin-1"), rest


def recv_exact(conn, buffered, length):
    data = buffered
    while len(data) < length:
        chunk = conn.recv(min(65536, length - len(data)))
        if not chunk:
            raise Rejected("truncated body")
        data += chunk
    return data[:length], data[length:]


def read_body(conn, headers, buffered):
    if headers.get("transfer-encoding", "").lower() == "chunked":
        body, data = b"", buffered
        while True:
            while b"\r\n" not in data:
                more = conn.recv(65536)
                if not more:
                    raise Rejected("truncated chunked body")
                data += more
            size_line, data = data.split(b"\r\n", 1)
            size = int(size_line.split(b";")[0].strip(), 16)
            chunk, data = recv_exact(conn, data, size + 2)
            if size == 0:
                return body
            body += chunk[:-2]
            if len(body) > MAX_BODY:
                raise Rejected("body too large")
    length = int(headers.get("content-length", "0") or "0")
    if length > MAX_BODY:
        raise Rejected("body too large")
    body, _ = recv_exact(conn, buffered, length)
    return body


def unique_keys(pairs):
    seen = {}
    for key, _ in pairs:
        folded = key.lower()
        if folded in seen:
            raise Rejected(f"duplicate JSON key {key!r}")
        seen[folded] = key
        for guarded in GUARDED_KEYS:
            if folded == guarded.lower() and key != guarded:
                raise Rejected(f"non-canonical JSON key {key!r}")
    return dict(pairs)


def check_target(target):
    if not target.startswith("/") or target.startswith("//"):
        raise Rejected("request target must be an origin-form path")
    path = target.split("?", 1)[0]
    if "%" in path or "\\" in path or "//" in path:
        raise Rejected("non-canonical request path")
    if any(seg in (".", "..") for seg in path.split("/")[1:]):
        raise Rejected("dot segment in request path")
    return path


def enforce_create_policy(body):
    try:
        spec = json.loads(body or b"{}", object_pairs_hook=unique_keys)
    except ValueError as exc:
        raise Rejected("container create body is not JSON") from exc
    if not isinstance(spec, dict):
        raise Rejected("container create body is not an object")
    host = spec.get("HostConfig") or {}
    if not isinstance(host, dict):
        raise Rejected("HostConfig is not an object")
    if host.get("PublishAllPorts"):
        raise Rejected("PublishAllPorts is not allowed")
    if str(host.get("NetworkMode", "")).lower() == "host":
        raise Rejected("host networking is not allowed")
    bindings = host.get("PortBindings") or {}
    if not isinstance(bindings, dict):
        raise Rejected("PortBindings is not an object")
    rewritten = 0
    for port, entries in bindings.items():
        for entry in entries or []:
            if not isinstance(entry, dict):
                raise Rejected(f"malformed binding for {port}")
            ip = entry.get("HostIp") or ""
            if ip == "":
                entry["HostIp"] = LOOPBACK
                rewritten += 1
            elif ip != LOOPBACK:
                raise Rejected(f"non-loopback binding {ip} for {port}")
    return json.dumps(spec).encode(), rewritten, sum(len(v or []) for v in bindings.values())


def forward_head(lines, extra_body=None, keep_upgrade=False):
    out = [lines[0]]
    for line in lines[1:]:
        name = line.split(":", 1)[0].strip().lower()
        if name in ("connection", "keep-alive", "proxy-connection") and not keep_upgrade:
            continue
        if extra_body is not None and name in ("content-length", "transfer-encoding"):
            continue
        out.append(line)
    if not keep_upgrade:
        out.append("Connection: close")
    if extra_body is not None:
        out.append(f"Content-Length: {len(extra_body)}")
    return ("\r\n".join(out) + "\r\n\r\n").encode("latin-1")


def pipe(src, dst):
    try:
        while True:
            data = src.recv(65536)
            if not data:
                break
            dst.sendall(data)
    except OSError:
        pass
    finally:
        try:
            dst.shutdown(socket.SHUT_WR)
        except OSError:
            pass


def reject(conn, reason):
    log(f"REJECTED: {reason}")
    body = json.dumps({"message": f"security-lab loopback proxy: {reason}"}).encode()
    conn.sendall(
        b"HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nConnection: close\r\n"
        + f"Content-Length: {len(body)}\r\n\r\n".encode()
        + body
    )


def handle(client, upstream_path):
    upstream = None
    try:
        head, buffered = read_head(client)
        if head is None:
            return
        lines = head.split("\r\n")
        parts = lines[0].split(" ")
        if len(parts) != 3:
            raise Rejected("malformed request line")
        method, target = parts[0], parts[1]
        if not METHOD_RE.match(method):
            raise Rejected("malformed method")
        headers = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()
        path = check_target(target)

        if DENY_RE.match(path):
            raise Rejected(f"{method} {path} is not allowed")

        upstream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        upstream.connect(upstream_path)

        if method == "POST" and CREATE_RE.match(target):
            body = read_body(client, headers, buffered)
            new_body, rewritten, total = enforce_create_policy(body)
            log(f"container create: {total} port binding(s), {rewritten} pinned to {LOOPBACK}")
            upstream.sendall(forward_head(lines, extra_body=new_body) + new_body)
            buffered = b""
        elif method == "POST" and START_RE.match(path):
            body = read_body(client, headers, buffered)
            if body.strip() not in (b"", b"{}", b"null"):
                raise Rejected("start-time HostConfig is not allowed")
            upstream.sendall(forward_head(lines, extra_body=b""))
            buffered = b""
        else:
            upgrade = "upgrade" in headers.get("connection", "").lower() and bool(HIJACK_RE.match(path))
            upstream.sendall(forward_head(lines, keep_upgrade=upgrade) + buffered)
            buffered = b""

        back = threading.Thread(target=pipe, args=(upstream, client), daemon=True)
        back.start()
        pipe(client, upstream)
        back.join()
    except Rejected as exc:
        try:
            reject(client, str(exc))
        except OSError:
            pass
    except Exception as exc:  # fail closed on anything unexpected
        log(f"ERROR: {type(exc).__name__}")
        try:
            reject(client, "proxy error")
        except OSError:
            pass
    finally:
        for s in (client, upstream):
            if s is not None:
                try:
                    s.close()
                except OSError:
                    pass


def main():
    if len(sys.argv) != 3:
        sys.exit("usage: docker-loopback-proxy.py <listen-socket> <upstream-docker-socket>")
    listen_path, upstream_path = sys.argv[1], sys.argv[2]
    if os.path.exists(listen_path):
        sys.exit(f"refusing to reuse existing socket {listen_path}")
    os.umask(0o077)
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(listen_path)
    os.chmod(listen_path, 0o600)
    server.listen(64)
    log(f"listening on {listen_path} -> {upstream_path}")
    while True:
        client, _ = server.accept()
        threading.Thread(target=handle, args=(client, upstream_path), daemon=True).start()


if __name__ == "__main__":
    main()
