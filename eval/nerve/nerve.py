#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""nerve.py — «Нерв» команды сессий (supertick-eval П7, П8, П10). stdlib, python3 -I.

  python3 -I nerve.py run [--interval 60]     демон (launchd): опрос источников, журнал, авто-действия
  python3 -I nerve.py once [--seed]           один проход; --seed — без доставки (ключи запомнены, никому не слать)
  python3 -I nerve.py tap <роль> [--once]     для Monitor роли: строка — только когда роли нужно действовать
  python3 -I nerve.py emit <роль> <текст>     нервное событие вручную (назначение от Координатора)
  python3 -I nerve.py status                  режим, окно 5 ч, лимит, пульс, ошибки источников
  tap, emit, status: --product <slug> (иначе env TAIBE_PRODUCT, иначе продукт по умолчанию из instances/)

Продукты (OPS-25, docs/plans/roadmap/nerve-per-product.md): один процесс. Проход продукта по умолчанию — как раньше,
в state/; другие активные продукты (instances/<slug>.json, active: true) — GitHub своего репо, журнал и курсоры в
state/products/<slug>/. Режим, пульс, cycle.json, бюджет и замок — общие, в state/.

Журнал — state/journal.jsonl (append-only, ключ идемпотентности, запись до доставки). Режим — state/mode.json.
Откат: launchctl bootout gui/$(id -u)/space.hrhelper.nerve; сессии возвращаются к правилу 3 TEAM-0."""
import argparse
import fcntl
import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone

STARTED = time.time()     # SE-70: код старше этого — загружен; правка позже — выход и перезапуск launchd

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import budget  # noqa: E402
import release  # noqa: E402
import digest  # noqa: E402
import sources  # noqa: E402
from journal import ALL, DIGEST, NERVOUS, Journal, addressed, now_iso, read_from  # noqa: E402

STATE_DIR = os.environ.get("NERVE_STATE_DIR", os.path.join(HERE, "state"))
from heartbeat import (AWAKE_CLOCK, MAX_CYCLE_SECONDS, as_obj, awake_seconds, awake_since_sleep,  # noqa: E402,F401
                       cycle_seconds, finite_number, heartbeat_silent, heartbeat_stale_after, slept_cycle)
from pass_watch import close_pass, code_restart, pass_lines, poll_source, silence_alarm  # noqa: E402
import state_io  # noqa: E402
from state_io import load_json, save_json  # noqa: E402,F401


def wakes_on():
    """The product's switch `nerveWakes` (tAI-Boards pipeline settings): off — events are still journaled, but
    nobody is woken. Errors and missing layer → on."""
    try:
        sys.path.insert(0, os.path.join(HERE, "..", "..", ".claude", "scripts"))
        import pipeline_settings
        return pipeline_settings.enabled("nerveWakes")
    except Exception:  # noqa: BLE001 — the watchdog never dies on settings
        return True


def local_tz():
    return datetime.now().astimezone().tzinfo


def _id_matches(pattern, item_id):
    """`queue.match` (SE-109) — `re.search` по id пункта; битое выражение не роняет проход: тогда подстрока."""
    try:
        return re.search(pattern, item_id) is not None
    except re.error:
        return pattern in item_id


class Ctx:
    def __init__(self, cfg, state_dir, deliver=True):
        self.cfg = cfg
        self.state_dir = state_dir
        self.deliver = deliver
        self.tz = local_tz()
        self.now = datetime.now(timezone.utc)
        self.t0 = time.monotonic()
        self.pass_started = self.now.isoformat(timespec="seconds")
        self.pulse_dir = state_dir     # другой продукт пишет пульс прохода в папку продукта по умолчанию (attach_peers)
        self.projects_root = os.path.expanduser(cfg["team"]["projects_root"])
        self.state = load_json(os.path.join(state_dir, "state.json"), {})
        self.journal = Journal(os.path.join(state_dir, "journal.jsonl"))
        self._token = None
        self.token_name = "OQ_TOKEN"   # секрет токена очереди; другой продукт — OQ_TOKEN_<slug> (peer_contexts)
        self.emitted = 0
        self.peers = None              # {slug: Ctx} других активных продуктов (attach_peers), None — не собраны

    def emit(self, key, kind, cls, to, text, src="", **extra):
        ok = self.journal.emit(key, kind, cls, to if self.deliver else [], text, src, **extra)
        self.emitted += ok
        return ok

    def for_item(self, item_id, product=None):
        """R-6: продукт пункта очереди. Поле `product` документа с продуктом из peers — он. Иначе — `queue.match`,
        даже если поле называет продукт по умолчанию (SE-88): консоль заполняет поле сама по началу id (`products.ts`
        namespaceOf: `taibe-…` → taibe, иначе HR), поэтому `d-taibe-…` приходит с HR. `queue.match` — регулярное
        выражение для `re.search` по id (SE-109: `-taibe(-|\\d|$)` ловит и `m-taibe310-1411`). `products.py`
        проверяет его при загрузке, битое здесь сравнивается как подстрока. Нет совпадения — продукт по умолчанию."""
        peers = self.peers or {}
        if product in peers:
            return peers[product]
        for peer in peers.values():
            match = (peer.cfg.get("queue") or {}).get("match")
            if match and _id_matches(match, str(item_id)):
                return peer
        return self

    def emit_account(self, key, kind, cls, to, text, src=""):
        """R-5: событие аккаунта — в журнал каждого активного продукта с тем же ключом. Роли продукта по умолчанию —
        как раньше (плюс сессии в worktree, R-9); у другого продукта `limit.resume` — его живые роли, остальное —
        только coord (будилка стоит денег). Сбой продукта не мешает ни продукту по умолчанию, ни остальным."""
        import wake  # OPS-119: на limit.resume у другого продукта — тоже только роли с открытым назначением
        ok = self.emit(key, kind, cls, to, text, src)
        for peer in (self.peers or {}).values():
            peer_emit(peer, lambda p: p.emit(key, kind, cls, wake.resume_roles(p)
                                             if kind == "limit.resume" else ["coord"], text, src))
        return ok

    def _secret(self, name):
        p = subprocess.run(["bash", self.cfg["queue"]["secret_cmd"], name], capture_output=True, text=True,
                           timeout=20, cwd=self.cfg["repo_root"])
        return p.stdout.strip()

    def oq_token(self):
        """Токен очереди продукта: основной — OQ_TOKEN, другой — OQ_TOKEN_<slug> (имя как tokenName у owner-queue-mcp).
        Токен продукта видит только свой продукт: срез «Сессий» другого продукта токеном основного консоль не примет.
        Секрета продукта нет — OQ_TOKEN (как у owner-queue-mcp): консоль откажет явно, а не молча."""
        if self._token is None:
            self._token = self._secret(self.token_name)
            if not self._token and self.token_name != "OQ_TOKEN":
                print(f"нет {self.token_name} — работаю с OQ_TOKEN", file=sys.stderr, flush=True)
                self._token, self.token_name = self._secret("OQ_TOKEN"), "OQ_TOKEN"  # видно, чей ключ (SE-240)
            if not self._token:
                raise RuntimeError(f"нет {self.token_name} (mcp-secret.sh)")
        return self._token

    def write_mode(self, mode):
        save_json(os.path.join(self.state_dir, "mode.json"), mode)

    def save(self):
        save_json(os.path.join(self.state_dir, "state.json"), self.state)

    def pulse(self, source):
        state_io.write_pulse(self.pulse_dir, source, self.pass_started, now_iso())


def peer_emit(peer, write):
    """Запись в журнал другого продукта: сбой — в его errors (`route`), исключение наружу не идёт (Ф2b, линза 1)."""
    try:
        return write(peer)
    except Exception as e:  # noqa: BLE001
        peer.state.setdefault("errors", {}).setdefault("route", {"since": now_iso()})["msg"] = \
            f"{type(e).__name__}: {e}"[:200]
        return False


from polls import POLLS, PRODUCT_POLLS  # noqa: E402  источники прохода (S45-4b: + guard)


def one_pass(ctx, polls=None, finish=True):
    """finish=False — пульс и запись state.json оставить run_products (одна запись ≈1 МБ за проход, а не две)."""
    durs = {}
    tag = "" if polls is None else f"@{ctx.cfg.get('slug', '?')}"
    for name, fn in (POLLS if polls is None else polls):
        if ctx.cfg["sources"].get(name, True):
            poll_source(ctx, name, fn, tag, durs)  # пульс, сбой источника — событием, длительность (pass_watch)
    ctx.state["durations"] = {"at": ctx.pass_started, "sources": durs}
    if polls is not None:          # проход другого продукта: пульс и режим пишет только проход по умолчанию
        ctx.save()
        return
    if not finish:
        return
    close_pass(ctx)


# ---------- Продукты (OPS-25): PRODUCT_POLLS — polls.py ----------


def load_products():
    """(default_slug, {slug: cfg}) из instances/; без instances/ — (None, {}) и один продукт из config.json."""
    if not os.path.isdir(os.path.join(HERE, "..", "..", "instances")):
        return None, {}
    import products as P
    shared, items = P.load()
    return shared["default_product"], {slug: P.config_for(slug, shared, items) for slug in items}


def product_state(slug, default):
    import products as P
    return P.product_dir(slug, STATE_DIR, default)


def apply_default_slug(cfg):
    """SE-265: slug продукта по умолчанию — из instances/ (`default_product`): `render` его в config.json не пишет,
    и контекст по умолчанию оставался без ключа продукта (`wake._slug` брал repo_root — путь, а не имя). Без
    instances/ (копия слоя) продукт один: ключ остаётся пустым."""
    if cfg.get("slug"):
        return cfg
    try:
        default, _ = load_products()
    except Exception:  # noqa: BLE001 — сломанный instances/ виден в resolve_product и attach_peers
        return cfg
    if default:
        cfg["slug"] = default
    return cfg


_LAST_PRODUCTS = []      # последняя удачная загрузка instances/: сбой файла не отрезает продукты от событий (линза 1)


def peer_contexts(deliver, loaded=None):
    """{slug: Ctx} активных продуктов, кроме продукта по умолчанию; сбой загрузки instances/ — исключение вызывающему.
    R-4: seed — пока нет отметки «seeded», а не пока нет файла журнала: emit до первого прохода или сбой gh в первом
    проходе иначе отдали бы все открытые PR будилками. Отметка — только после прохода без сбоя GitHub. Выключенный
    продукт отметку теряет: повторное включение — снова seed, накопленное за простой будилками не уходит."""
    default, cfgs = loaded or load_products()
    _LAST_PRODUCTS[:] = [(default, cfgs)]
    peers = {}
    for slug, pcfg in cfgs.items():
        if slug == default:
            continue
        pdir = product_state(slug, default)
        if pcfg.get("active") is not True:
            _unseed(pdir)
            continue
        os.makedirs(pdir, exist_ok=True)
        open(os.path.join(pdir, "journal.jsonl"), "a").close()
        ctx = Ctx(pcfg, pdir)
        ctx.token_name = f"OQ_TOKEN_{slug}"
        ctx.deliver = deliver and bool(ctx.state.get("seeded"))
        peers[slug] = ctx
    return peers


def _unseed(pdir):
    path = os.path.join(pdir, "state.json")
    if os.path.exists(path):
        st = load_json(path, {})
        changed = bool(st.pop("seeded", None))
        queue = st.get("queue")
        if isinstance(queue, dict) and queue.pop("seeded", None) is not None:
            changed = True
        if changed:
            save_json(path, st)


def attach_peers(ctx, deliver):
    """Контексты других продуктов — до прохода по умолчанию: ему писать в их журналы события аккаунта и ответы (Ф2b).
    Сбой instances/ — событие release в журнале по умолчанию (один раз на текст ошибки), проход идёт с продуктами
    последней удачной загрузки (без неё — без продуктов)."""
    try:
        ctx.peers = peer_contexts(deliver)
    except Exception as e:  # noqa: BLE001
        _products_error(ctx, e)
        try:
            ctx.peers = peer_contexts(deliver, _LAST_PRODUCTS[0]) if _LAST_PRODUCTS else {}
        except Exception:  # noqa: BLE001
            ctx.peers = {}
    for peer in ctx.peers.values():
        peer.pulse_dir = ctx.state_dir


def _products_error(ctx, e):
    msg = f"{type(e).__name__}: {e}"[:200]
    print(f"продукты: {msg}", file=sys.stderr, flush=True)
    ctx.emit(f"err:products:{msg}", "nerve.error", DIGEST, ["release"], f"instances/ не читается: {msg}", "nerve")


def other_product_passes(deliver, peers=None):
    """Проход каждого активного продукта, кроме продукта по умолчанию. Сбой продукта — в его errors, остальным не
    мешает; сбой загрузки instances/ — исключение вызывающему (run_products пишет его в журнал по умолчанию)."""
    for ctx in (peer_contexts(deliver) if peers is None else peers).values():
        seeded = bool(ctx.state.get("seeded"))
        one_pass(ctx, PRODUCT_POLLS)
        if not seeded and "github" not in ctx.state.get("errors", {}):
            ctx.state["seeded"] = now_iso()
            ctx.save()


def run_products(ctx, deliver):
    """Проходы других продуктов после прохода по умолчанию; сбой загрузки instances/ — событие release в журнале по
    умолчанию (один раз на текст ошибки) и stderr, демон продукта по умолчанию живёт дальше."""
    try:
        other_product_passes(deliver, ctx.peers)
    except Exception as e:  # noqa: BLE001
        _products_error(ctx, e)
    # Пульс — после всех продуктов: долгий проход другого продукта не даёт ложное «НЕРВ МОЛЧИТ» ролям по умолчанию.
    close_pass(ctx, ctx.peers)


def resolve_product(cfg, a):
    """(cfg, папка журнала и курсоров, slug) для tap/emit/status: --product → TAIBE_PRODUCT → продукт по умолчанию.
    Фолбэк без флага и env — одна строка в stderr: ошибка видна, а живые Monitor ролей продукта по умолчанию не
    падают — даже если instances/ сломан."""
    want = getattr(a, "product", None) or os.environ.get("TAIBE_PRODUCT", "")
    try:
        default, cfgs = load_products()
    except Exception as e:  # noqa: BLE001 — сломанный instances/ (в том числе файл неактивного продукта)
        if want:
            raise SystemExit(f"--product {want}: instances/ не читается: {e}") from None
        print(f"instances/ не читается ({type(e).__name__}: {str(e)[:120]}) — продукт по умолчанию из config.json; "
              "проверка: python3 -I eval/nerve/products.py render --check", file=sys.stderr)
        return cfg, STATE_DIR, ""
    if default is None:
        if want:
            raise SystemExit(f"--product {want}: нет instances/ — продукт один")
        return cfg, STATE_DIR, ""
    if not want:
        # Строка — только когда есть другой включённый продукт: иначе она будила бы Monitor каждой роли (2>&1) зря.
        if any(c.get("active") is True for s, c in cfgs.items() if s != default):
            print(f"продукт не задан (--product, TAIBE_PRODUCT) — продукт по умолчанию {default}", file=sys.stderr)
        want = default
    if want not in cfgs:
        raise SystemExit(f"нет продукта {want}: {', '.join(sorted(cfgs))}")
    if want == default:
        return cfg, STATE_DIR, want
    return cfgs[want], product_state(want, default), want


def cmd_run(cfg, a):
    os.makedirs(STATE_DIR, exist_ok=True)
    lock = open(os.path.join(STATE_DIR, "nerve.lock"), "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        lock.close()
        print("нерв уже работает (замок state/nerve.lock)", file=sys.stderr)
        return 0
    seed = not os.path.exists(os.path.join(STATE_DIR, "journal.jsonl"))
    while True:
        deliver = wakes_on()
        ctx = Ctx(cfg, STATE_DIR, deliver=not seed and deliver)
        ctx.pulse("start")
        attach_peers(ctx, not seed and deliver)
        one_pass(ctx, finish=False)
        seed = False
        run_products(ctx, deliver)
        pause = cycle_seconds(cfg, load_json(os.path.join(STATE_DIR, "mode.json"), {}), a.interval)
        save_json(os.path.join(STATE_DIR, "cycle.json"), {"seconds": pause, "at": now_iso(), "awake": awake_seconds()})
        if code_restart(ctx, STARTED):
            lock.close()
            return 3      # launchd (KeepAlive.SuccessfulExit=false, ThrottleInterval 30) поднимет демон с новым кодом
        time.sleep(pause)


def resolve_roles(cfg, spec, strict=True):
    """Target of emit/tap → role keys. Takes a key («boards»), the role number of the team registry (1 = coord …
    6 = boards, the order of team.roles), «all» and comma lists («backend,release»). A record whose «to» no tap
    matches is lost without a trace: on 04.11 21 assignments went to «6», «4» and «backend,release» and reached
    nobody. strict (emit) refuses an unknown name; tap stays lenient only for named helper taps such as «selftest».
    A number outside 1…N is refused in both modes: emit can never write it, so a tap on it would listen to nobody."""
    roles = list(cfg.get("team", {}).get("roles", []))
    out = []
    for part in (p.strip() for p in spec.split(",")):
        if part.isdigit():
            if not 1 <= int(part) <= len(roles):
                raise ValueError(part)
            part = roles[int(part) - 1]
        if strict and part != ALL and part not in roles:
            raise ValueError(part or spec)
        if part and part not in out:
            out.append(part)
    if not out:
        raise ValueError(spec)
    return out


def cmd_once(cfg, a):
    os.makedirs(STATE_DIR, exist_ok=True)
    ctx = Ctx(cfg, STATE_DIR, deliver=not a.seed and wakes_on())
    attach_peers(ctx, not a.seed and wakes_on())
    one_pass(ctx, finish=False)
    run_products(ctx, not a.seed and wakes_on())
    print(f"проход: событий {ctx.emitted}, ошибки {list(ctx.state.get('errors', {}))}")
    return 0


def fmt(rec, tz):
    t = datetime.fromisoformat(rec["ts"]).astimezone(tz).strftime("%H:%M")
    return f"НЕРВ {t} {rec['kind']}: {rec['text']}"


def cmd_tap(cfg, a):
    cfg, pdir, slug = resolve_product(cfg, a)
    if cfg.get("active") is False:
        print(f"продукт {slug} не включён (active: false) — событий нет до active: true в checkout демона", file=sys.stderr)
    try:
        roles = resolve_roles(cfg, a.role, strict=False)
    except ValueError:
        roles = []
    if len(roles) != 1:
        print(f"tap слушает одну роль, а не «{a.role}»: {', '.join(cfg['team']['roles'])} или номер 1–"
              f"{len(cfg['team']['roles'])}", file=sys.stderr)
        return 2
    role = roles[0]
    tc = cfg["tap"]
    os.makedirs(pdir, exist_ok=True)                 # tap нового продукта может стартовать раньше его первого прохода
    jpath = os.path.join(pdir, "journal.jsonl")      # журнал и курсор — продукта
    cpath = os.path.join(pdir, f"tap-{role}.json")
    cur = load_json(cpath, None)
    if cur is None:
        cur = {"offset": os.path.getsize(jpath) if os.path.exists(jpath) else 0, "pending": [], "held": [],
               "last_flush": now_iso(), "dead_warned": False}
    tz = local_tz()
    while True:
        recs, cur["offset"] = read_from(jpath, cur["offset"])
        mode = as_obj(load_json(os.path.join(STATE_DIR, "mode.json"), {}))
        now = datetime.now(timezone.utc)
        pause = bool(mode.get("pause"))
        for r in recs:
            if not addressed(r, role):
                continue
            if r["class"] == NERVOUS:
                if pause and r["kind"] not in tc["pass_in_pause"]:
                    cur["held"].append(fmt(r, tz))
                else:
                    print(fmt(r, tz), flush=True)
            else:
                digest.pend(cur, r)
        if not pause and cur["held"]:
            for line in cur["held"]:
                print(line + " (придержано на время лимита)", flush=True)
            cur["held"] = []
        every = timedelta(minutes=tc["digest_minutes"] * (tc["batch_factor"] if mode.get("batch") else 1))
        due = now - datetime.fromisoformat(cur["last_flush"]) >= every
        if cur["pending"] and due and not pause and mode.get("phase", "day") == "day":
            line = digest.line(digest.fresh(cur, pdir), tc["digest_max"])   # SE-106: pr.changes на сменённой голове выпадает
            if line:
                print(f"НЕРВ {datetime.now(tz):%H:%M} {line}", flush=True)
            cur["pending"], cur["changes_meta"] = [], []
            cur["last_flush"] = now_iso()
        elif not cur["pending"]:
            cur["last_flush"] = now_iso() if due else cur["last_flush"]
        if role in tc["heartbeat_watchers"]:
            alarm = silence_alarm(cfg, mode, now, STATE_DIR)
            kind = " ".join(alarm.split()[:2])   # «НЕРВ ЗАСТРЯЛ» → «НЕРВ МОЛЧИТ»: хуже — новая строка, иначе одна на эпизод
            if alarm and cur["dead_warned"] != kind:
                print(alarm, flush=True)
            cur["dead_warned"] = kind
        save_json(cpath, cur)
        if a.once:
            return 0
        time.sleep(tc["poll_seconds"])


def read_heartbeat():
    return state_io.read_heartbeat(STATE_DIR)


def cmd_emit(cfg, a):
    cfg, pdir, slug = resolve_product(cfg, a)
    if cfg.get("active") is False:   # журнал невключённого продукта никто не обходит и не читает
        print(f"продукт {slug} не включён (active: false) — ничего не записано", file=sys.stderr)
        return 2
    try:
        to = resolve_roles(cfg, a.role)
    except ValueError as e:
        print(f"неизвестная роль «{e}» — ничего не записано. Роли: {', '.join(cfg['team']['roles'])}, {ALL}, "
              f"номер 1–{len(cfg['team']['roles'])} или список через запятую", file=sys.stderr)
        return 2
    j = Journal(os.path.join(pdir, "journal.jsonl"))
    key = f"manual:{now_iso()}:{','.join(to)}:{abs(hash(a.text)) % 10**8}"
    j.emit(key, a.kind, NERVOUS, to, a.text, "manual")
    print(f"записано: {key} → {', '.join(to)}")
    return 0


def cmd_status(cfg, a):
    _cfg, pdir, slug = resolve_product(cfg, a)
    st = load_json(os.path.join(STATE_DIR, "state.json"), {})
    pst = st if pdir == STATE_DIR else load_json(os.path.join(pdir, "state.json"), {})
    mode = load_json(os.path.join(STATE_DIR, "mode.json"), {})
    b = st.get("budget", {})
    print(f"пульс: {st.get('heartbeat', '—')}")
    for line in pass_lines(st, STATE_DIR):
        print(line)
    print(f"режим: {json.dumps(mode, ensure_ascii=False)}")
    print(budget.shares_text(mode))
    print(f"лимит: {json.dumps(b.get('limit'), ensure_ascii=False)}")
    waves = b.get("waves", [])
    print(f"волн лимита окна: {len(waves)}; последние: " +
          ", ".join(f"{w['hit'][5:16]} ${w['usd']}" for w in waves[-6:]))
    if slug:
        print(f"продукт: {slug}")
    print(f"ошибки источников (общие и продукта по умолчанию): {json.dumps(st.get('errors', {}), ensure_ascii=False)}")
    if pst is not st:
        print(f"ошибки источников {slug}: {json.dumps(pst.get('errors', {}), ensure_ascii=False)}")
    recs, _ = read_from(os.path.join(pdir, "journal.jsonl"), 0)
    live = [r for r in recs if r.get("to")]
    print(f"журнал: записей {len(recs)}, адресных {len(live)}")
    for r in live[-a.last:]:
        print(f"  {r['ts'][5:16]} {r['class'][:3]} {','.join(r['to'])} {r['kind']}: {r['text'][:100]}")
    return 0


def main():
    cfg = load_json(os.path.join(HERE, "config.json"), None)
    if cfg is None:
        print("нет config.json", file=sys.stderr)
        return 2
    apply_default_slug(cfg)
    p = argparse.ArgumentParser(prog="nerve")
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    r.add_argument("--interval", type=int, default=cfg["interval_seconds"])
    o = sub.add_parser("once")
    o.add_argument("--seed", action="store_true")
    t = sub.add_parser("tap")
    t.add_argument("role")
    t.add_argument("--once", action="store_true")
    e = sub.add_parser("emit")
    e.add_argument("role")
    e.add_argument("text")
    e.add_argument("--kind", default="assign")
    s = sub.add_parser("status")
    s.add_argument("--last", type=int, default=10)
    for q in (t, e, s):
        q.add_argument("--product", help="slug продукта из instances/ (OPS-25)")
    a = p.parse_args()
    global STATE_DIR   # SE-171: emit, tap и status из worktree — состояние основного checkout
    STATE_DIR = state_io.shared_state_dir(HERE, STATE_DIR, a.cmd)
    return {"run": cmd_run, "once": cmd_once, "tap": cmd_tap, "emit": cmd_emit, "status": cmd_status}[a.cmd](cfg, a)


if __name__ == "__main__":
    sys.exit(main())
