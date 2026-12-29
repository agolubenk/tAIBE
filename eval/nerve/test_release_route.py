# -*- coding: utf-8 -*-
"""SE-60 S60-2: merge route of a release row (release_route.py) — acceptance 4 of `docs/specs/merge-train.md`."""
import json
import os
import sys
import types
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import release_route  # noqa: E402
import sources  # noqa: E402

REPO = "o/r"
HEAD = "a" * 40
INSTANCES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "instances", "_shared.json")
OWNER = [".claude/", "boards/deploy/vps/install.sh", "boards/apps/api/drizzle/", "instances/"]


def cfg(merge=None, drop=False):
    g = {"repo": REPO}
    if not drop:
        g["merge"] = merge
    return {"github": g}


def ctx(merge=None, drop=False):
    return types.SimpleNamespace(cfg=cfg(merge, drop))


CONTROL = {"mode": "control", "owner_paths": OWNER}


class Gh:
    """Fake sources.run: gh pr view files and REST pulls/<n>/files."""

    def __init__(self, files, total=None, head=HEAD, rest=None, rest_code=0):
        self.files, self.total, self.head = files, len(files) if total is None else total, head
        self.rest, self.rest_code, self.calls = rest, rest_code, []

    def __call__(self, cmd, timeout=None):
        self.calls.append(cmd)
        if cmd[:3] == ["gh", "pr", "view"]:
            return 0, json.dumps({"files": self.files, "changedFiles": self.total, "headRefOid": self.head}), ""
        if cmd[:2] == ["gh", "api"] and cmd[2].startswith(f"repos/{REPO}/pulls/"):
            if self.rest_code:
                return self.rest_code, "", "HTTP 502"
            return 0, json.dumps(self.rest if self.rest is not None else []), ""
        raise AssertionError(cmd)


def f(path, change="MODIFIED"):
    return {"path": path, "changeType": change}


class RouteTest(unittest.TestCase):
    def setUp(self):
        self.run = sources.run

    def tearDown(self):
        sources.run = self.run

    def route(self, files, merge=CONTROL, **kw):
        gh = Gh(files, **kw)
        sources.run = gh
        p = {"head": HEAD}
        release_route.route(ctx(merge), 7, p)
        return p["route"], gh

    @unittest.skipUnless(os.path.exists(INSTANCES), "нет instances/ — выгрузка только eval")
    def test_live_taibe_classes_a_and_b(self):
        """SE-38 (владелец 25.12, вариант B): по конфигу tAIBE PR, меняющий одни .md, вливает Контроль; с файлом не
        .md — m-пункт."""
        import products as P
        cfg = P.config_for("taibe")
        for files, via in (([f("docs/a.md"), f("README.md", "ADDED")], "control"),
                           ([f("docs/a.md"), f("eval/nerve/x.py")], "m"),
                           ([f(".claude/rules/x.md")], "control")):
            sources.run = Gh(files)
            p = {"head": HEAD}
            release_route.route(types.SimpleNamespace(cfg=cfg), 7, p)
            self.assertEqual(p["route"]["via"], via, files)

    def test_no_merge_block_is_owner_item_without_requests(self):
        for c in (ctx(drop=True), ctx(None), ctx("control"), ctx({"mode": "fast"}),
                  ctx({"mode": "control", "owner_paths": ".claude/"}), ctx({"mode": "control", "owner_paths": [""]})):
            sources.run = Gh([f("a.py")])
            p = {"head": HEAD}
            release_route.route(c, 7, p)
            self.assertEqual(p["route"]["via"], "m", c.cfg)
            self.assertIn("owner_item", p["route"]["why"])
            self.assertEqual(sources.run.calls, [], "режим owner_item — без запросов")

    def test_control_clean_files(self):
        r, gh = self.route([f("eval/nerve/x.py"), f("docs/a.md", "ADDED"), f(".github/workflows/ci.yml")])
        self.assertEqual((r["via"], r["why"]), ("control", ""))
        self.assertEqual(len(gh.calls), 1)

    def test_owner_path_names_the_path(self):
        for path in (".claude/settings.json", "boards/deploy/vps/install.sh", "boards/apps/api/drizzle/0042.sql",
                     "instances/taibe.json", ".CLAUDE/settings.json", "Instances/x.json"):
            r, _ = self.route([f("a.py"), f(path)])
            self.assertEqual(r["via"], "m", path)
            self.assertTrue(r["why"].startswith("путь "), r)

    def test_deleted_owner_file_is_m(self):
        r, _ = self.route([f(".claude/rules/x.md", "DELETED")])
        self.assertEqual(r["via"], "m")

    def test_changed_files_more_than_list(self):
        r, _ = self.route([f("a.py")] * 100, total=101)
        self.assertEqual(r["via"], "m")
        self.assertIn("101", r["why"])
        r, _ = self.route([f("a.py")], total=None)
        self.assertEqual(r["via"], "control")

    def test_missing_changed_files_is_m(self):
        gh = Gh([f("a.py")])
        gh.total = None
        sources.run = lambda cmd, timeout=None: (0, json.dumps({"files": [f("a.py")], "headRefOid": HEAD}), "")
        p = {"head": HEAD}
        release_route.route(ctx(CONTROL), 7, p)
        self.assertEqual(p["route"]["via"], "m")

    def test_file_without_path_is_m(self):
        r, _ = self.route([{"changeType": "MODIFIED"}])
        self.assertEqual((r["via"], r["why"]), ("m", "файл без пути"))

    def test_new_workflow_is_m(self):
        for change in ("ADDED", "COPIED", "RENAMED"):
            r, _ = self.route([f(".github/workflows/deploy.yml", change)], rest=[{"previous_filename": "x.yml"}])
            self.assertEqual(r["via"], "m", change)
            self.assertIn("workflow", r["why"])

    def test_rename_out_of_owner_path_is_m(self):
        rest = [{"filename": "boards/skills/x.md", "previous_filename": ".claude/skills/x.md"}]
        r, gh = self.route([f("boards/skills/x.md", "RENAMED")], rest=rest)
        self.assertEqual(r["via"], "m")
        self.assertIn(".claude/", r["why"])
        self.assertEqual(len(gh.calls), 2, "REST — только при переименовании")

    def test_rename_outside_owner_paths_is_control(self):
        rest = [{"filename": "docs/b.md", "previous_filename": "docs/a.md"}]
        r, _ = self.route([f("docs/b.md", "RENAMED")], rest=rest)
        self.assertEqual(r["via"], "control")

    def test_rest_failure_or_short_answer_is_m(self):
        r, _ = self.route([f("docs/b.md", "RENAMED")], rest_code=1)
        self.assertEqual((r["via"], r["why"]), ("m", "переименование: REST не ответил"))
        r, _ = self.route([f("docs/b.md", "RENAMED"), f("c.py")], rest=[{"previous_filename": "docs/a.md"}])
        self.assertEqual((r["via"], r["why"]), ("m", "переименование: REST неполон"))

    def test_gh_failure_keeps_old_route(self):
        sources.run = lambda cmd, timeout=None: (1, "", "HTTP 502")
        p = {"head": HEAD, "route": {"head": "b" * 40, "key": "k", "via": "control", "why": ""}}
        with self.assertRaises(RuntimeError):
            release_route.route(ctx(CONTROL), 7, p)
        self.assertEqual(p["route"]["head"], "b" * 40)

    def test_other_head_in_view_raises(self):
        sources.run = Gh([f("a.py")], head="c" * 40)
        with self.assertRaises(RuntimeError):
            release_route.route(ctx(CONTROL), 7, {"head": HEAD})

    def test_route_is_cached_by_head_and_key(self):
        r, gh = self.route([f("a.py")])
        p = {"head": HEAD, "route": r}
        sources.run = gh
        release_route.route(ctx(CONTROL), 7, p)
        self.assertEqual(len(gh.calls), 1, "та же голова и правило — без запроса")
        release_route.route(ctx({"mode": "control", "owner_paths": OWNER + ["eval/"]}), 7, p)
        self.assertEqual(len(gh.calls), 2, "правило сменилось — сверка заново")
        self.assertEqual(p["route"]["via"], "control")
        release_route.route(ctx(None), 7, p)
        self.assertEqual(p["route"]["via"], "m", "блок снят — owner_item")

    def test_key_differs_by_mode_and_paths(self):
        keys = {release_route.merge_mode(cfg(m))["key"] for m in
                (None, CONTROL, {"mode": "owner_item", "owner_paths": OWNER}, {"mode": "control", "owner_paths": []},
                 {"mode": "control", "md_only": True})}
        self.assertEqual(len(keys), 5)

    def test_md_only_class(self):
        """SE-38: md_only — Контроль вливает PR, меняющий одни .md; любой файл не .md — m-пункт."""
        md = {"mode": "control", "md_only": True}
        r, _ = self.route([f("docs/a.md"), f("README.md", "DELETED")], merge=md)
        self.assertEqual((r["via"], r["why"]), ("control", ""))
        r, _ = self.route([f("docs/a.md"), f("eval/nerve/x.py")], merge=md)
        self.assertEqual(r["via"], "m")
        self.assertIn("не .md", r["why"])
        r, _ = self.route([f("docs/a.MD")], merge=md)
        self.assertEqual(r["via"], "control")
        r, _ = self.route([f("docs/b.md", "RENAMED")], merge=md,
                          rest=[{"filename": "docs/b.md", "previous_filename": "docs/a.py"}])
        self.assertEqual(r["via"], "m")
        self.assertIn("не .md", r["why"])
        r, _ = self.route([f("docs/b.md", "RENAMED")], merge=md,
                          rest=[{"filename": "docs/b.md", "previous_filename": "docs/a.md"}])
        self.assertEqual(r["via"], "control")


if __name__ == "__main__":
    unittest.main()
