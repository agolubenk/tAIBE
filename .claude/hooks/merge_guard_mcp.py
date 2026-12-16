"""
MCP для merge-guard (pre-tool-use-merge-guard.py): мёрж, деплой и запись в защищённую ветку через GitHub MCP, вердикт мёржа и
подпись в очереди владельца, пути пишущих MCP-инструментов (serena и подобные). Имена — и прямые, и через хаб
(`mcp__hub__<сервер>_1mcp_<операция>`).
"""
import re

from merge_guard_git import MAIN_WRITE, is_protected

MERGE = "мёрж PR"
DEPLOY = "деплой или повтор прогона GitHub Actions"


def mcp_op(tool):
    """Имя операции MCP, в том числе через хаб: mcp__hub__github_1mcp_merge_pull_request → merge_pull_request."""
    return re.split(r"__|_1mcp_", tool)[-1]


def classify_mcp(tool, inp, cwd="."):
    op = mcp_op(tool)
    if tool.startswith("mcp__") and "github" in tool.lower():
        if op == "merge_pull_request" or "auto_merge" in op:
            return MERGE
        if op in ("push_files", "create_or_update_file", "delete_file"):
            branch = str(inp.get("branch") or "")
            return MAIN_WRITE if not branch or is_protected(branch, cwd) else None
        if re.search(r"run_workflow|rerun|dispatch|actions_run_trigger", op):
            return DEPLOY
    return None


APPROVAL_FIELDS = {"sha", "base"}
MERGE_ITEM_FIELDS = APPROVAL_FIELDS | {"deploy", "pr", "cmd", "cmd2", "chips", "kind"}


def oq_merge_write(tool, inp):
    """Вердикт «Контроля» в очереди: ops-console вливает по полям sha + base пункта мёржа, а deploy, cmd с [skip ci]
    и метка «без деплоя» снимают защиту «идёт деплой». Токен MCP у всех сессий один — различает только этот хук."""
    if not re.search(r"owner.?queue", tool) or mcp_op(tool) not in ("oq_put", "oq_patch") or inp.get("collection") != "items":
        return None
    data = inp.get("data") if isinstance(inp.get("data"), dict) else {}
    keys = {k for k, v in data.items() if v is not None}
    merge_item = str(inp.get("id", "")).startswith("m-") or data.get("kind") == "merge"
    if keys & APPROVAL_FIELDS or (merge_item and keys & MERGE_ITEM_FIELDS):
        return "вердикт или параметры мёржа в очереди владельца (sha, base, deploy, pr, cmd)"
    return None


WRITE_OP = re.compile(r"replace|insert|rename|delete|remove|write|create|edit|move|update|patch|save|apply|upload")


def mcp_paths(inp):
    """Пути во входе MCP-инструмента: значения ключей со словом path (строка или список строк)."""
    for k, v in inp.items():
        if "path" in k.lower():
            yield from ([v] if isinstance(v, str) else [x for x in v if isinstance(x, str)] if isinstance(v, list) else [])


def own_line(sid):
    """Линия сессии (r.<…>) из первого промпта её транскрипта — его пишет spawn_session.sh. Код линии берётся из
    основного checkout: копию в worktree могли изменить. None — линии нет или её не прочесть."""
    import importlib.util
    from merge_guard_identity import MAIN_ROOT
    try:
        spec = importlib.util.spec_from_file_location("lineage", MAIN_ROOT / "eval" / "tools" / "lineage.py")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod.transcript_line(sid)
    except Exception:  # noqa: BLE001 — любой сбой = линии нет, значит отказ, а не проход хука
        return None


def oq_identity(tool, inp, sid, get_sessions, get_line=own_line):
    """None — пропустить; иначе причина отказа. `session` у oq_agent_status — захват входящего (409 у чужой сессии).
    Своё — имя из реестра, его хвост или своя линия (OPS-88: наследника по линии сервер узнаёт только по r.<…>).
    source у items и session у work не проверяются: Координатор законно ставит их за исполнителя."""
    if not re.search(r"owner.?queue", tool) or mcp_op(tool) != "oq_agent_status" or not inp.get("session"):
        return None
    value = str(inp["session"]).strip()
    me = next((s for s in get_sessions() if s.get("sessionId") == sid), None)
    name = str(me.get("name", "")) if me else ""
    if not name:
        return "в oq_agent_status session — только своё имя, а этой сессии нет в реестре (~/.claude, ~/.glm-code)"
    if value in (name, name.rsplit("-", 1)[-1]):
        return None
    if value.startswith("r.") and value == get_line(sid):
        return None
    return f"в oq_agent_status session — только своё имя ({name}) или своя линия, а не «{value[:60]}»"
