"""Тесты mcp-hub-stale.py (OPS-82): замки 1mcp прошлой загрузки — в сторону только по чужому bootId.

python3 -I infra/scripts/dev-ai/tests/test_mcp_hub_stale.py
"""
import importlib.util
import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("mcp_hub_stale", HERE.parent / "mcp-hub-stale.py")
mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(mod)

NOW = "BOOT-NOW"
OLD = "BOOT-OLD"


def dump(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(data if isinstance(data, str) else json.dumps(data), encoding="utf-8")


def owner(pid, boot):
    return {"pid": pid, "processIdentity": {"bootId": boot}}


def lock(pid):
    return {"schemaVersion": 2, "pid": pid}


class StaleOwnerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cfg = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_current_boot_is_not_stale(self):
        dump(self.cfg / "server.pid", owner(10, NOW))
        self.assertEqual(mod.stale_owner(self.cfg, NOW), (False, None))

    def test_old_boot_without_pid_is_still_stale(self):
        # Замок с чужим bootId — прошлый и без pid: 1mcp с ним не стартует, поэтому его надо убрать.
        dump(self.cfg / "runtime.owner" / "owner.json", {"processIdentity": {"bootId": OLD}})
        self.assertEqual(mod.stale_owner(self.cfg, NOW), (True, None))

    def test_second_file_is_checked_when_first_is_current(self):
        dump(self.cfg / "server.pid", owner(10, NOW))
        dump(self.cfg / "runtime.owner" / "owner.json", owner(11, OLD))
        self.assertEqual(mod.stale_owner(self.cfg, NOW), (True, 11))

    def test_without_now_boot_nothing_is_stale(self):
        dump(self.cfg / "server.pid", owner(10, OLD))
        self.assertEqual(mod.stale_owner(self.cfg, ""), (False, None))

    def test_garbage_is_not_stale(self):
        dump(self.cfg / "server.pid", "not json")
        dump(self.cfg / "runtime.owner" / "owner.json", '"just a string"')
        self.assertEqual(mod.stale_owner(self.cfg, NOW), (False, None))


class MainTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cfg = Path(self.tmp.name)
        self._boot = mod.boot_id
        mod.boot_id = lambda: NOW

    def tearDown(self):
        mod.boot_id = self._boot
        self.tmp.cleanup()

    def run_main(self) -> str:
        out = io.StringIO()
        with redirect_stdout(out):
            self.assertEqual(mod.main(["mcp-hub-stale.py", str(self.cfg)]), 0)
        return out.getvalue()

    def assert_moved(self, path: Path) -> None:
        self.assertFalse(path.exists(), f"{path.name} остался на месте")
        copies = list(path.parent.glob(path.name + ".stale-boot-*"))
        self.assertEqual(len(copies), 1, f"нет переименованной копии {path.name}")

    def test_stale_locks_of_old_boot_are_moved(self):
        dump(self.cfg / "server.pid", owner(2321, OLD))
        dump(self.cfg / "runtime.owner" / "owner.json", owner(2321, OLD))
        dump(self.cfg / "admin" / "runtime-scope-admin-abc.lock", lock(2321))
        dump(self.cfg / "admin" / "runtime-scope-admin-other.lock", lock(999))
        out = self.run_main()
        self.assertIn("pid 2321", out)
        self.assert_moved(self.cfg / "server.pid")
        self.assert_moved(self.cfg / "runtime.owner")
        self.assert_moved(self.cfg / "admin" / "runtime-scope-admin-abc.lock")
        # Чужой admin-замок не трогаем: он не от прошлого владельца.
        self.assertTrue((self.cfg / "admin" / "runtime-scope-admin-other.lock").exists())

    def test_stale_lock_without_pid_is_moved_and_admin_locks_left_alone(self):
        dump(self.cfg / "server.pid", {"processIdentity": {"bootId": OLD}})
        dump(self.cfg / "admin" / "runtime-scope-admin-abc.lock", lock(2321))
        out = self.run_main()
        self.assertIn("pid неизвестен", out)
        self.assert_moved(self.cfg / "server.pid")
        self.assertTrue((self.cfg / "admin" / "runtime-scope-admin-abc.lock").exists())

    def test_current_boot_leaves_everything(self):
        dump(self.cfg / "server.pid", owner(2321, NOW))
        dump(self.cfg / "runtime.owner" / "owner.json", owner(2321, NOW))
        dump(self.cfg / "admin" / "runtime-scope-admin-abc.lock", lock(2321))
        self.assertEqual(self.run_main(), "")
        self.assertTrue((self.cfg / "server.pid").exists())
        self.assertTrue((self.cfg / "runtime.owner" / "owner.json").exists())
        self.assertTrue((self.cfg / "admin" / "runtime-scope-admin-abc.lock").exists())
        self.assertEqual(list(self.cfg.rglob("*.stale-boot-*")), [])

    def test_missing_config_dir_is_silent(self):
        out = io.StringIO()
        with redirect_stdout(out):
            self.assertEqual(mod.main(["mcp-hub-stale.py", str(self.cfg / "nope")]), 0)
        self.assertEqual(out.getvalue(), "")

    def test_missing_admin_dir_is_not_a_failure(self):
        dump(self.cfg / "server.pid", owner(7, OLD))
        self.assertIn("pid 7", self.run_main())
        self.assert_moved(self.cfg / "server.pid")


if __name__ == "__main__":
    unittest.main()
