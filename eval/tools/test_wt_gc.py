# -*- coding: utf-8 -*-
"""OPS-52: уборка worktree после мёржа — на настоящем git во временной папке (origin — голый репозиторий)."""
import contextlib
import io
import json
import os
import plistlib
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import wt_gc  # noqa: E402


def git(cwd, *args):
    subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True)


class WtGcTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        # Свежий worktree «активен» (индекс изменён секунды назад): проверка активности — в отдельном тесте.
        self.addCleanup(setattr, wt_gc, "ACTIVE_S", wt_gc.ACTIVE_S)
        wt_gc.ACTIVE_S = 0
        self.origin = os.path.join(self.tmp, "origin.git")
        self.repo = os.path.join(self.tmp, "repo")
        git(self.tmp, "init", "-q", "--bare", "-b", "main", self.origin)
        git(self.tmp, "clone", "-q", self.origin, self.repo)
        for k, v in (("user.email", "t@example.com"), ("user.name", "t"), ("commit.gpgsign", "false")):
            git(self.repo, "config", k, v)
        open(os.path.join(self.repo, "a.txt"), "w").write("a\n")
        git(self.repo, "add", "a.txt")
        git(self.repo, "commit", "-q", "-m", "init")
        git(self.repo, "push", "-q", "origin", "main")
        git(self.repo, "remote", "set-head", "origin", "main")  # основная ветка — как у живых репозиториев

    def wt(self, branch, push=True, extra_commit=False):
        path = os.path.join(self.repo, "worktrees", branch)
        git(self.repo, "worktree", "add", "-q", "-b", branch, path)
        open(os.path.join(path, f"{branch.replace('/', '_')}.txt"), "w").write("x\n")
        git(path, "add", ".")
        git(path, "commit", "-q", "-m", branch)
        if push:
            git(path, "push", "-q", "origin", branch)
        if extra_commit:
            open(os.path.join(path, "later.txt"), "w").write("y\n")
            git(path, "add", ".")
            git(path, "commit", "-q", "-m", "после пуша")
        return path

    def test_clean_pushed_worktree_is_removed_and_branch_stays(self):
        path = self.wt("fix/done")
        # Игнорируемое (node_modules) не мешает и уходит вместе с копией.
        open(os.path.join(self.repo, ".git", "info", "exclude"), "a").write("node_modules/\n")
        os.makedirs(os.path.join(path, "node_modules", "x"))
        res = wt_gc.gc_branch(self.repo, "fix/done", cwds=set(), refs={})
        self.assertEqual([r["removed"] for r in res], [True])
        self.assertFalse(os.path.exists(path))
        out = subprocess.run(["git", "branch", "--list", "fix/done"], cwd=self.repo, capture_output=True, text=True).stdout
        self.assertIn("fix/done", out)

    def test_worktree_whose_pnpm_others_use_is_kept(self):
        path = self.wt("fix/store-owner")
        # Основной checkout смотрит в .pnpm этого worktree (TB-262): удалять нельзя.
        os.makedirs(os.path.join(path, "boards", "node_modules", ".pnpm"), exist_ok=True)
        main_nm = os.path.join(self.repo, "boards", "node_modules")
        os.makedirs(main_nm, exist_ok=True)
        with open(os.path.join(main_nm, ".modules.yaml"), "w") as f:
            # pnpm's real format: JSON, and virtualStoreDir is followed by a comma.
            json.dump({"hoistedDependencies": {},
                       "virtualStoreDir": "../../worktrees/fix/store-owner/boards/node_modules/.pnpm",
                       "virtualStoreDirMaxLength": 120}, f, indent=2)
        res = wt_gc.gc_branch(self.repo, "fix/store-owner", cwds=set(), refs={})
        self.assertEqual([r["removed"] for r in res], [False])
        self.assertIn("TB-262", res[0]["reason"])
        self.assertTrue(os.path.exists(path))
        # Блочный YAML (пишут другие инструменты) читается так же.
        with open(os.path.join(main_nm, ".modules.yaml"), "w") as f:
            f.write("hoistedDependencies: {}\n\nvirtualStoreDir: ../../worktrees/fix/store-owner/boards/node_modules/.pnpm\n")
        res = wt_gc.gc_branch(self.repo, "fix/store-owner", cwds=set(), refs={})
        self.assertEqual([r["removed"] for r in res], [False])
        self.assertIn("TB-262", res[0]["reason"])
        # Своя раскладка (.pnpm внутри себя) удалению не мешает.
        with open(os.path.join(main_nm, ".modules.yaml"), "w") as f:
            f.write("virtualStoreDir: .pnpm\n")
        res = wt_gc.gc_branch(self.repo, "fix/store-owner", cwds=set(), refs={})
        self.assertEqual([r["removed"] for r in res], [True])

    def test_dirty_unpushed_busy_are_kept_with_reason(self):
        dirty = self.wt("fix/dirty")
        open(os.path.join(dirty, "a.txt"), "w").write("правка\n")
        self.wt("fix/local", push=False)
        self.wt("fix/after", extra_commit=True)
        busy = self.wt("fix/busy")
        reasons = {}
        for b in ("fix/dirty", "fix/local", "fix/after", "fix/busy"):
            (r,) = wt_gc.gc_branch(self.repo, b, cwds={os.path.join(busy, "apps")}, refs={})
            self.assertFalse(r["removed"], b)
            reasons[b] = r["reason"]
        self.assertIn("незакоммиченные", reasons["fix/dirty"])
        self.assertIn("нет на remote", reasons["fix/local"])
        self.assertIn("нет на remote", reasons["fix/after"])
        self.assertIn("процесс", reasons["fix/busy"])
        self.assertTrue(os.path.isdir(dirty) and os.path.isdir(busy))

    def test_branch_without_worktree_and_untracked_file(self):
        self.assertEqual(wt_gc.gc_branch(self.repo, "fix/none", cwds=set(), refs={}), [])
        path = self.wt("fix/untracked")
        open(os.path.join(path, "notes.md"), "w").write("черновик\n")
        (r,) = wt_gc.gc_branch(self.repo, "fix/untracked", cwds=set(), refs={})
        self.assertFalse(r["removed"])
        self.assertIn("незакоммиченные изменения: 1", r["reason"])
        self.assertTrue(os.path.exists(os.path.join(path, "notes.md")))

    def test_worktree_with_external_consumer_is_kept(self):
        """13.11: ссылки агентов opencode вели в влитой worktree — после его удаления ревью встало."""
        path = self.wt("feature/agents")
        os.makedirs(os.path.join(path, "agents"))
        open(os.path.join(path, "agents", "a.md"), "w").write("x\n")
        git(path, "add", ".")
        git(path, "commit", "-q", "-m", "agents")
        git(path, "push", "-q", "origin", "feature/agents")
        home = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, home, ignore_errors=True)
        os.makedirs(os.path.join(home, "cfg", "opencode", "agents"))
        os.symlink(os.path.join(path, "agents", "a.md"), os.path.join(home, "cfg", "opencode", "agents", "a.md"))
        old = wt_gc.CONSUMER_LINK_DIRS, wt_gc.CONSUMER_FILE_GLOBS
        self.addCleanup(lambda: (setattr(wt_gc, "CONSUMER_LINK_DIRS", old[0]), setattr(wt_gc, "CONSUMER_FILE_GLOBS", old[1])))
        wt_gc.CONSUMER_LINK_DIRS = (os.path.join(home, "cfg"),)
        plist = os.path.join(home, "job.plist")
        wt_gc.CONSUMER_FILE_GLOBS = (plist,)
        (r,) = wt_gc.gc_branch(self.repo, "feature/agents", cwds=set())
        self.assertFalse(r["removed"])
        self.assertIn("ссылается", r["reason"])
        # Задача launchd с путём внутрь worktree — тоже потребитель.
        os.remove(os.path.join(home, "cfg", "opencode", "agents", "a.md"))
        # Путь через ссылку (/var/… вместо /private/var/…) — сравнение по realpath всё равно его узнаёт.
        with open(plist, "wb") as fh:
            plistlib.dump({"Label": "job", "ProgramArguments": ["python3", f"{path}/eval/run.py"]}, fh)
        (r,) = wt_gc.gc_branch(self.repo, "feature/agents", cwds=set())
        self.assertIn("job.plist", r["reason"])
        os.remove(plist)
        self.assertTrue(wt_gc.gc_branch(self.repo, "feature/agents", cwds=set())[0]["removed"])

    def test_branch_cli_json_is_the_contract_nerve_reads(self):
        """Ревью #178: Нерв разбирает stdout `branch --json` — проверяем настоящий вывод, а не рукописный JSON."""
        self.wt("fix/cli")
        old = wt_gc.busy_paths, wt_gc.external_refs
        self.addCleanup(lambda: (setattr(wt_gc, "busy_paths", old[0]), setattr(wt_gc, "external_refs", old[1])))
        wt_gc.busy_paths, wt_gc.external_refs = (lambda: set()), (lambda: {})
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(wt_gc.main(["wt_gc.py", "branch", self.repo, "fix/cli", "--json"]), 0)
        (r,) = json.loads(out.getvalue())
        self.assertEqual((r["branch"], r["removed"]), ("fix/cli", True))
        self.assertTrue(r["path"].endswith("worktrees/fix/cli"))
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            wt_gc.main(["wt_gc.py", "branch", self.repo, "fix/cli"])
        self.assertIn("нет worktree", out.getvalue())

    def test_sweep_removes_only_merged_branches(self):
        """Ревью #178: чистая и запушенная, но не влитая ветка остаётся — влитость решает sweep по списку gh."""
        merged, open_ = self.wt("fix/merged"), self.wt("fix/open")
        old = wt_gc.merged_prs, wt_gc.busy_paths, wt_gc.external_refs
        self.addCleanup(lambda: (setattr(wt_gc, "merged_prs", old[0]), setattr(wt_gc, "busy_paths", old[1]),
                                 setattr(wt_gc, "external_refs", old[2])))
        heads = {b: subprocess.run(["git", "rev-parse", "HEAD"], cwd=p, capture_output=True, text=True).stdout.strip()
                 for b, p in (("fix/merged", merged), ("fix/open", open_))}
        wt_gc.merged_prs = lambda repo: {"fix/merged": (heads["fix/merged"], "main"), "fix/gone": ("0" * 40, "main")}
        wt_gc.busy_paths, wt_gc.external_refs = (lambda: set()), (lambda: {})
        dry = wt_gc.sweep(self.repo, dry_run=True)
        self.assertEqual([(r["branch"], r["removed"]) for r in dry], [("fix/merged", False)])
        self.assertTrue(os.path.isdir(merged))
        res = wt_gc.sweep(self.repo)
        self.assertEqual([(r["branch"], r["removed"]) for r in res], [("fix/merged", True)])
        self.assertFalse(os.path.exists(merged))
        self.assertTrue(os.path.isdir(open_))

    def test_sweep_skips_open_branches_keeps_budget_and_names_the_pr(self):
        """OPS-81: ветка открытого PR (--skip) не трогается; после срока новое удаление не начинается; в ответе — номер
        влитого PR (по нему Нерв ставит ключ события, общий с отказом после мёржа)."""
        a, b = self.wt("fix/a"), self.wt("fix/b")
        heads = {br: subprocess.run(["git", "rev-parse", "HEAD"], cwd=p, capture_output=True, text=True).stdout.strip()
                 for br, p in (("fix/a", a), ("fix/b", b))}
        old = wt_gc.merged_prs, wt_gc.busy_paths, wt_gc.external_refs
        self.addCleanup(lambda: (setattr(wt_gc, "merged_prs", old[0]), setattr(wt_gc, "busy_paths", old[1]),
                                 setattr(wt_gc, "external_refs", old[2])))
        asked = []
        wt_gc.merged_prs = lambda repo, limit=2000: asked.append(limit) or {
            "fix/a": (heads["fix/a"], "main", 11), "fix/b": (heads["fix/b"], "main", 12)}
        wt_gc.busy_paths, wt_gc.external_refs = (lambda: set()), (lambda: {})
        self.assertEqual(wt_gc.sweep(self.repo, budget=-1, limit=50), [], "срок вышел до первого удаления")
        self.assertEqual(asked, [50])
        res = wt_gc.sweep(self.repo, skip={"fix/b"})
        self.assertEqual([(r["branch"], r["removed"], r["pr"]) for r in res], [("fix/a", True, 11)])
        self.assertTrue(os.path.isdir(b))
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = wt_gc.main(["wt_gc.py", "sweep", self.repo, "--json", "--skip", "fix/b", "--budget", "30", "--limit", "7"])
        self.assertEqual((code, json.loads(out.getvalue()), asked[-1]), (0, [], 7))
        self.assertTrue(os.path.isdir(b), "--skip из командной строки")
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(wt_gc.main(["wt_gc.py", "sweep", self.repo, "--budget", "x"]), 1)

    def test_extras_remove_idle_worktree_not_under_open_pr(self):
        """OPS-81 (владелец 25.12): --extras убирает лишний worktree (ветка не под открытым PR и не влита) после
        EXTRAS_S простоя; свежий, грязный, с неотправленным коммитом и ветка открытого PR (--skip) остаются.
        Без --skip ручной запуск отказывает: без списка открытых PR лишним стал бы любой worktree."""
        idle, fresh, dirty, listed = (self.wt(b) for b in ("fix/idle", "fix/fresh", "fix/dirty", "fix/listed"))
        ahead = self.wt("fix/ahead", extra_commit=True)
        open(os.path.join(dirty, "dirty.txt"), "w").write("x\n")
        old_t = time.time() - wt_gc.EXTRAS_S - 60
        for p in (idle, dirty, ahead):   # работали давно: единственная причина — dirty/ahead
            gd = wt_gc._git_dir(p)
            for f in (os.path.join(gd, "index"), os.path.join(gd, "logs", "HEAD")):
                os.utime(f, (old_t, old_t))
        keep = wt_gc.merged_prs, wt_gc.busy_paths, wt_gc.external_refs
        self.addCleanup(lambda: (setattr(wt_gc, "merged_prs", keep[0]), setattr(wt_gc, "busy_paths", keep[1]),
                                 setattr(wt_gc, "external_refs", keep[2])))
        wt_gc.merged_prs = lambda repo, limit=2000: {}
        wt_gc.busy_paths, wt_gc.external_refs = (lambda: set()), (lambda: {})
        wt_gc.ACTIVE_S = 3600
        dry = wt_gc.sweep(self.repo, dry_run=True, skip={"fix/listed"}, extras=True)
        self.assertEqual(sorted(r["branch"] for r in dry), ["fix/ahead", "fix/dirty", "fix/fresh", "fix/idle"])
        self.assertIn("dry-run", next(r["reason"] for r in dry if r["branch"] == "fix/idle"))
        res = wt_gc.sweep(self.repo, skip={"fix/listed"}, extras=True)
        got = {r["branch"]: r for r in res}
        self.assertEqual(sorted(got), ["fix/ahead", "fix/dirty", "fix/fresh", "fix/idle"])
        self.assertTrue(got["fix/idle"]["removed"] and got["fix/idle"]["extra"])
        self.assertFalse(os.path.exists(idle))
        self.assertIn("работали", got["fix/fresh"]["reason"])
        self.assertIn("незакоммиченные", got["fix/dirty"]["reason"])
        self.assertIn("нет на remote", got["fix/ahead"]["reason"])
        self.assertTrue(all(os.path.isdir(p) for p in (fresh, dirty, ahead, listed)))
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(wt_gc.main(["wt_gc.py", "sweep", self.repo, "--extras"]), 2)
            self.assertEqual(wt_gc.main(["wt_gc.py", "sweep", self.repo, "--extras", "--skip"]), 2, "висячий --skip")
            self.assertEqual(wt_gc.main(["wt_gc.py", "sweep", self.repo, "--extras", "--skip", "--budget", "30"]), 2)

    def test_session_state_head_base_lsof_and_activity_keep_the_worktree(self):
        """Ревью #178 (две линзы, major): игнорируемое состояние сессии, чужая голова или база, сбой lsof, работа
        в последний час — worktree остаётся. Копии файлов основного checkout и сборка — не мешают."""
        open(os.path.join(self.repo, ".git", "info", "exclude"), "a").write(".ai/\n.env\nnode_modules/\n")
        open(os.path.join(self.repo, ".env"), "w").write("A=1\n")
        path = self.wt("fix/state")
        head = subprocess.run(["git", "rev-parse", "HEAD"], cwd=path, capture_output=True, text=True).stdout.strip()
        os.makedirs(os.path.join(path, "node_modules", "x"))
        open(os.path.join(path, ".env"), "w").write("A=1\n")  # копия основного checkout
        os.makedirs(os.path.join(path, ".ai", "task", "T-1"))
        open(os.path.join(path, ".ai", "task", "T-1", "brief.md"), "w").write("дело\n")
        (r,) = wt_gc.gc_branch(self.repo, "fix/state", cwds=set(), refs={}, head=head, base="main")
        self.assertIn("игнорируемые файлы не из сборки: .ai/", r["reason"])
        shutil.rmtree(os.path.join(path, ".ai"))
        open(os.path.join(path, ".env"), "w").write("A=2\n")  # правленый .env — не копия
        (r,) = wt_gc.gc_branch(self.repo, "fix/state", cwds=set(), refs={}, head=head, base="main")
        self.assertIn(".env", r["reason"])
        open(os.path.join(path, ".env"), "w").write("A=1\n")
        self.assertIn("не голова влитого PR", wt_gc.gc_branch(self.repo, "fix/state", cwds=set(), refs={}, head="1" * 40)[0]["reason"])
        self.assertIn("не в основную ветку main", wt_gc.gc_branch(self.repo, "fix/state", cwds=set(), refs={}, head=head, base="feature/x")[0]["reason"])
        self.assertIn("lsof не ответил", wt_gc.gc_branch(self.repo, "fix/state", cwds=None, refs={}, head=head)[0]["reason"])
        wt_gc.ACTIVE_S = 3600
        self.assertIn("работали", wt_gc.gc_branch(self.repo, "fix/state", cwds=set(), refs={}, head=head)[0]["reason"])
        wt_gc.ACTIVE_S = 0
        self.assertTrue(wt_gc.gc_branch(self.repo, "fix/state", cwds=set(), refs={}, head=head, base="main")[0]["removed"])

    def test_empty_branch_and_git_failure_are_errors(self):
        with self.assertRaises(ValueError):
            wt_gc.gc_branch(self.repo, "", cwds=set(), refs={})
        self.assertEqual(wt_gc.main(["wt_gc.py", "branch", self.repo, ""]), 2)
        self.assertEqual(wt_gc.main(["wt_gc.py", "branch", os.path.join(self.tmp, "нет"), "fix/x"]), 1)

    def _limit(self, n):
        old = wt_gc.LIMIT
        self.addCleanup(setattr, wt_gc, "LIMIT", old)
        wt_gc.LIMIT = n
        self.addCleanup(os.environ.pop, "WT_LIMIT_ENFORCE_FROM", None)
        os.environ.pop("WT_LIMIT_ENFORCE_FROM", None)
        return os.path.join(self.repo, ".git", wt_gc.ARMED_FILE)

    def test_limit_blocks_once_armed(self):
        """Ниже предела метка взводится; дальше предел останавливает и до ENFORCE_FROM."""
        armed = self._limit(2)
        self.wt("f/1")
        self.assertEqual(wt_gc.limit_text(self.repo, today="2026-11-14"), (None, None))
        self.assertTrue(os.path.exists(armed))
        self.wt("f/2")
        self.assertEqual(wt_gc.count(self.repo), 2)
        mode, text = wt_gc.limit_text(self.repo, today="2026-11-14")
        self.assertEqual(mode, "block")
        self.assertIn("Предел worktree продукта — 2", text)
        self.assertEqual(wt_gc.main(["wt_gc.py", "check-limit", self.repo]), 3)

    def test_limit_warns_until_date_or_drop(self):
        """Решение владельца 14.11 (B): продукт выше предела — предупреждение до ENFORCE_FROM или до спуска к пределу."""
        armed = self._limit(1)
        self.wt("f/1")
        self.wt("f/2")
        self.assertFalse(os.path.exists(armed))  # проверок не было: продукт сразу выше предела
        mode, text = wt_gc.limit_text(self.repo, today="2026-11-14")
        self.assertEqual(mode, "warn")
        self.assertIn("Предупреждение", text)
        self.assertIn("20.11", text)
        self.assertFalse(os.path.exists(armed))
        self.assertEqual(wt_gc.limit_text(self.repo, today=wt_gc.ENFORCE_FROM)[0], "block")
        # Переменная окружения только приближает дату остановки.
        os.environ["WT_LIMIT_ENFORCE_FROM"] = "2026-12-31"
        self.assertEqual(wt_gc.limit_text(self.repo, today="2026-11-14")[0], "warn")
        os.environ["WT_LIMIT_ENFORCE_FROM"] = "2026-11-01"
        self.assertEqual(wt_gc.main(["wt_gc.py", "check-limit", self.repo]), 3)
        del os.environ["WT_LIMIT_ENFORCE_FROM"]
        # Продукт спустился до предела — метка взведена, после роста — остановка.
        git(self.repo, "worktree", "remove", os.path.join(self.repo, "worktrees", "f/2"))
        self.assertEqual(wt_gc.limit_text(self.repo, today="2026-11-14")[0], "block")
        self.assertTrue(os.path.exists(armed))


if __name__ == "__main__":
    unittest.main()
