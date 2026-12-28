#!/usr/bin/env python3
"""Корневой помощник агента для выдачи VPN-профилей (OPS-85). Только stdlib python3 (>= 3.8).

Агент работает без root и не может звать sudo (NoNewPrivileges). Поэтому помощник — отдельный
корневой сервис hrh-ops-vpn-admin.service: слушает unix-сокет в /run/hrh-ops-vpn-admin (группа
hrh-ops), проверяет запрос `{action, label, kind}` и зовёт /opt/t-boards/wg-issue.sh. Агент
общается через `--client` (единственный аргумент) и получает JSON с конфигом один раз.

`wg-issue.sh` вызывается без shell, аргументы — список: метка проверяется по [A-Za-z0-9._-]{1,32},
вид — только internal или internet. Конфиг в журнал не пишется."""
import json
import os
import re
import socket
import subprocess
import sys

WG_ISSUE = os.environ.get("OPS_VPN_ISSUE_SCRIPT", "/opt/t-boards/wg-issue.sh")
SOCKET = os.environ.get("OPS_VPN_ADMIN_SOCKET", "/run/hrh-ops-vpn-admin/admin.sock")
LABEL = re.compile(r"^[A-Za-z0-9._-]{1,32}$")
KINDS = ("internal", "internet")
MAX_BODY = 4096


SECRET_LINE = ("privatekey", "presharedkey", "publickey", "endpoint", "allowedips", "[interface]", "[peer]", "address =", "dns =", "mtu =", "persistentkeepalive")
KEYLIKE = re.compile(r"[A-Za-z0-9+/]{43}=")


def safe_error(err, out=""):
    """Текст ошибки без строк конфига: wg-issue.sh печатает профиль до QR, и ключи не должны уйти в лог."""
    lines = []
    for line in (err or "").splitlines():
        if line.strip().lower().startswith(SECRET_LINE) or "█" in line or "\x1b" in line:
            continue
        lines.append(KEYLIKE.sub("[ключ]", line))
    text = "\n".join(lines).strip()
    if not text:
        text = "wg-issue.sh завершился с ошибкой"
    return text[-300:]


def wg_issue(args, runner=subprocess.run):
    try:
        p = runner(
            ["bash", WG_ISSUE] + args,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            stdin=subprocess.DEVNULL,
            timeout=60,
        )
    except (OSError, subprocess.SubprocessError) as e:
        return 1, "", str(e)
    return p.returncode, p.stdout.decode("utf-8", "replace"), p.stderr.decode("utf-8", "replace")


def process(request, runner=subprocess.run):
    """Запрос клиента → ответ. Возвращает dict; ошибки — {"error": текст}."""
    if not isinstance(request, dict):
        return {"error": "запрос не JSON-объект"}
    action = request.get("action")
    label = request.get("label")
    if not isinstance(label, str) or not LABEL.match(label):
        return {"error": "недопустимое имя устройства"}
    if not os.path.isfile(WG_ISSUE):
        return {"error": "на хосте нет %s — VPN-профили не настроены" % WG_ISSUE}
    if action == "issue":
        kind = request.get("kind")
        if kind not in KINDS:
            return {"error": "вид профиля — internal или internet"}
        code, out, err = wg_issue([label, kind], runner)
        if code != 0:
            return {"error": safe_error(err, out)}
        m = re.search(r"^Address = (10\.77\.0\.\d{1,3})/32$", out, re.M)
        if not m:
            return {"error": "в ответе wg-issue.sh нет адреса туннеля"}
        return {"tunnelIp": m.group(1), "config": out}
    if action == "revoke":
        code, out, err = wg_issue(["--revoke", label], runner)
        if code != 0:
            return {"error": safe_error(err, out)}
        return {"ok": True}
    return {"error": "действие — issue или revoke"}


def _bind(socket_path):
    if os.path.exists(socket_path):
        os.unlink(socket_path)
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(socket_path)
    try:
        import grp

        gid = grp.getgrnam("hrh-ops").gr_gid
        os.chown(socket_path, 0, gid)
    except (ImportError, KeyError, OSError):
        pass
    os.chmod(socket_path, 0o660)
    srv.listen(8)
    return srv


def _handle(conn):
    with conn:
        conn.settimeout(5)
        try:
            raw = b""
            while len(raw) < MAX_BODY and not raw.endswith(b"\n"):
                chunk = conn.recv(1024)
                if not chunk:
                    break
                raw += chunk
            request = json.loads(raw.decode("utf-8"))
            reply = process(request)
        except (OSError, ValueError, UnicodeError) as e:
            reply = {"error": "плохой запрос: %s" % e}
        try:
            conn.sendall(json.dumps(reply, ensure_ascii=False).encode("utf-8") + b"\n")
        except OSError:
            pass


def _systemd_socket():
    """Сокет от socket-активации systemd (LISTEN_FDS=1): демон не живёт постоянно, стартует на соединение."""
    if os.environ.get("LISTEN_PID") != str(os.getpid()) or os.environ.get("LISTEN_FDS") != "1":
        return None
    return socket.socket(fileno=3)


def serve(socket_path=SOCKET):
    inherited = _systemd_socket()
    if inherited is not None:
        with inherited:
            conn, _ = inherited.accept()
            _handle(conn)
        return
    srv = _bind(socket_path)
    try:
        while True:
            conn, _ = srv.accept()
            _handle(conn)
    finally:
        srv.close()


def client(args, socket_path=SOCKET):
    if len(args) == 2 and args[0] == "revoke":
        request = {"action": "revoke", "label": args[1]}
    elif len(args) == 3 and args[0] == "issue":
        request = {"action": "issue", "label": args[1], "kind": args[2]}
    else:
        print(json.dumps({"error": "использование: issue LABEL internal|internet · revoke LABEL"}))
        return 2
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        s.connect(socket_path)
        s.sendall(json.dumps(request, ensure_ascii=False).encode("utf-8") + b"\n")
        raw = b""
        while not raw.endswith(b"\n"):
            chunk = s.recv(4096)
            if not chunk:
                break
            raw += chunk
    except OSError as e:
        print(json.dumps({"error": "помощник недоступен: %s" % e}))
        return 1
    finally:
        s.close()
    if not raw:
        print(json.dumps({"error": "пустой ответ помощника"}))
        return 1
    sys.stdout.write(raw.decode("utf-8", "replace"))
    try:
        return 0 if "error" not in json.loads(raw.decode("utf-8")) else 1
    except ValueError:
        return 1


if __name__ == "__main__":
    if not sys.argv[1:]:
        serve()
    elif sys.argv[1] == "--client":
        sys.exit(client(sys.argv[2:]))
    else:
        sys.exit(client(sys.argv[1:]))
