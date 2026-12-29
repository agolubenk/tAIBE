#!/usr/bin/env python3
"""TB-170: находки CI и ревью → карточки. Отпечаток, базовая линия, предел и отчёт — без сети."""
import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import findings_to_cards as ftc  # noqa: E402


RUN_URL = ("--run-url", "https://github.com/o/r/actions/runs/5")


def doctor(*items):
    return {"source": "react-doctor", "findings": [
        {"source": "react-doctor", "rule": rule, "severity": "warn", "file": path, "line": line, "message": msg}
        for rule, path, line, msg in items]}


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        (self.root / "boards").mkdir()
        for path in ("a.tsx", "boards/a.tsx"):  # review paths start at the repo root, react-doctor paths at boards/
            (self.root / path).write_text("const x = 1;\n  items.map((v, i) => <li key={i} />)\n", encoding="utf-8")
        self.baseline = self.root / "baseline.json"

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, name, data):
        path = self.root / name
        path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        return str(path)

    def run_main(self, *argv, post=None):
        out = io.StringIO()
        factory = (lambda: post) if post else None
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            code = ftc.main(["--root", str(self.root), "--baseline", str(self.baseline), *argv],
                            post_factory=factory)
        text = out.getvalue().strip().splitlines()
        return code, json.loads(text[-1]) if text else {}


class Fingerprint(Base):
    def test_line_shift_keeps_the_fingerprint(self):
        before = ftc.from_react_doctor(doctor(("no-array-index-key", "a.tsx", 2, "m")), self.root)
        (self.root / "boards/a.tsx").write_text("// new\nconst x = 1;\n items.map((v, i) =>   <li key={i} />)\n",
                                         encoding="utf-8")
        after = ftc.from_react_doctor(doctor(("no-array-index-key", "a.tsx", 3, "m")), self.root)
        self.assertEqual(before[0]["fingerprint"], after[0]["fingerprint"])
        self.assertRegex(before[0]["fingerprint"], r"^[0-9a-f]{64}$")

    def test_tool_rule_and_path_split_findings(self):
        one = ftc.fingerprint("react-doctor", "r1", "a.tsx", "x")
        self.assertNotEqual(one, ftc.fingerprint("review-chain", "r1", "a.tsx", "x"))
        self.assertNotEqual(one, ftc.fingerprint("react-doctor", "r2", "a.tsx", "x"))
        self.assertNotEqual(one, ftc.fingerprint("react-doctor", "r1", "b.tsx", "x"))

    def test_path_outside_the_root_reads_no_file(self):
        self.assertEqual(ftc.source_line(self.root, "../etc/passwd", 1), "")

    def test_unreadable_line_is_skipped_not_fingerprinted_by_model_text(self):
        report = {"findings": [{"rule": "r", "severity": "warn", "file": "missing.tsx", "line": 1,
                                "message": "текст модели"}]}
        self.assertEqual(ftc.from_react_doctor(report, self.root), [])
        review = {"L": {"findings": [{"severity": "minor", "scenario": "нет where"}]}}
        self.assertEqual(ftc.from_review(review, self.root), [])
        past_eof = {"findings": [{"rule": "r", "severity": "warn", "file": "a.tsx", "line": 99,
                                  "message": "текст модели"}]}
        self.assertEqual(ftc.from_react_doctor(past_eof, self.root), [])

    def test_review_finding_uses_the_code_line_not_the_model_text(self):
        report = {"_meta": {"repo": "o/r", "pr": 7},
                  "Корректность": {"findings": [{"severity": "major", "where": "a.tsx:2", "scenario": "s1",
                                                 "fix": "f"}]}}
        again = {"_meta": {"repo": "o/r", "pr": 8},
                 "Корректность": {"findings": [{"severity": "major", "where": "a.tsx:2", "scenario": "другой текст",
                                                "fix": "f"}]}}
        first, second = ftc.from_review(report, self.root), ftc.from_review(again, self.root)
        self.assertEqual(first[0]["fingerprint"], second[0]["fingerprint"])
        self.assertEqual(first[0]["runUrl"], "https://github.com/o/r/pull/7")
        self.assertEqual(first[0]["severity"], "medium")
        self.assertEqual(first[0]["tool"], "review-chain")

    def test_title_and_description_are_truncated_in_utf16_units(self):
        emoji = "🔥" * 101  # 101 кодовая точка = 202 UTF-16 юнита; срез [:200] в Python пропускал бы все
        self.assertEqual(ftc.u16_trunc(emoji, 200), "🔥" * 100)  # суррогатная пара не режется
        report = {"findings": [{"rule": emoji, "severity": "warn", "file": "a.tsx", "line": 1,
                                "message": emoji}]}
        card = ftc.from_react_doctor(report, self.root)[0]
        self.assertLessEqual(len(card["title"].encode("utf-16-le")), 400)     # Zod text(200) — юниты
        self.assertLessEqual(len(card["description"].encode("utf-16-le")), 8000)


class Baseline(Base):
    def test_no_baseline_refuses_to_report(self):
        path = self.write("rd.json", doctor(("r", "a.tsx", 2, "m")))
        code, _ = self.run_main("--react-doctor", path, "--project", "p1", *RUN_URL)
        self.assertEqual(code, 2)

    def test_first_run_with_the_baseline_makes_no_cards_and_a_new_finding_one(self):
        today = self.write("rd.json", doctor(("r", "a.tsx", 2, "m"), ("r", "a.tsx", 1, "m")))
        self.assertEqual(self.run_main("--react-doctor", today, "--write-baseline")[0], 0)
        calls = []
        post = lambda body: calls.append(body) or (200, {"action": "created"})  # noqa: E731
        code, summary = self.run_main("--react-doctor", today, "--project", "p1", *RUN_URL, post=post)
        self.assertEqual((code, summary["new"], calls), (0, 0, []))

        (self.root / "boards/b.tsx").write_text("bad()\n", encoding="utf-8")
        tomorrow = self.write("rd2.json", doctor(("r", "a.tsx", 2, "m"), ("r", "b.tsx", 1, "m")))
        code, summary = self.run_main("--react-doctor", tomorrow, "--project", "p1", *RUN_URL, post=post)
        self.assertEqual((code, summary["new"], summary["created"]), (0, 1, 1))
        self.assertEqual(calls[0]["source"], "react-doctor")
        self.assertEqual(calls[0]["files"], ["boards/b.tsx:1"])
        self.assertEqual(calls[0]["runUrl"], "https://github.com/o/r/actions/runs/5")

    def test_prune_drops_fixed_findings_of_this_tool_only(self):
        today = self.write("rd.json", doctor(("r", "a.tsx", 2, "m"), ("r", "a.tsx", 1, "m")))
        self.run_main("--react-doctor", today, "--write-baseline")
        review = self.write("rv.json", {"L": {"findings": [{"severity": "minor", "where": "a.tsx:1",
                                                             "scenario": "s"}]}})
        self.run_main("--review", review, "--write-baseline")
        self.assertEqual(len(ftc.load_baseline(self.baseline)), 3)

        fixed = self.write("rd2.json", doctor(("r", "a.tsx", 2, "m")))
        code, summary = self.run_main("--react-doctor", fixed, "--prune", "--dry-run")
        self.assertEqual((code, summary["new"], summary["pruned"]), (0, 0, 1))
        self.assertEqual(len(ftc.load_baseline(self.baseline)), 3)  # dry-run файл не трогает

        code, summary = self.run_main("--react-doctor", fixed, "--prune")
        self.assertEqual((code, summary["pruned"]), (0, 1))
        self.assertEqual(len(ftc.load_baseline(self.baseline)), 2)
        tools = sorted(v.split(" ", 1)[0] for v in ftc.load_baseline(self.baseline).values())
        self.assertEqual(tools, ["react-doctor", "review-chain"])

    def test_empty_report_prunes_its_tool_from_the_baseline(self):
        today = self.write("rd.json", doctor(("r", "a.tsx", 2, "m"), ("r", "a.tsx", 1, "m")))
        self.run_main("--react-doctor", today, "--write-baseline")
        empty = self.write("rd0.json", doctor())
        code, summary = self.run_main("--react-doctor", empty, "--prune")
        self.assertEqual((code, summary["findings"], summary["pruned"]), (0, 0, 2))
        self.assertEqual(len(ftc.load_baseline(self.baseline)), 0)

    def test_unreadable_code_leaves_the_baseline_intact(self):
        today = self.write("rd.json", doctor(("r", "a.tsx", 2, "m"), ("r", "a.tsx", 1, "m")))
        self.run_main("--react-doctor", today, "--write-baseline")
        before = self.baseline.read_text(encoding="utf-8")
        review = self.write("rv.json", {"L": {"findings": [{"severity": "minor", "where": "gone.tsx:1",
                                                             "scenario": "s"}]}})
        with tempfile.TemporaryDirectory() as other:  # another checkout: the code of the report is not there
            for argv in (["--react-doctor", today, "--root", other], ["--review", review]):
                for mode in ("--prune", "--write-baseline"):
                    for dry in ([], ["--dry-run"]):
                        with self.subTest(argv=argv[0], mode=mode, dry=dry):
                            self.assertEqual(self.run_main(*argv, mode, *dry), (2, {}))
                            self.assertEqual(self.baseline.read_text(encoding="utf-8"), before)
        code, summary = self.run_main("--react-doctor", today, "--prune")
        self.assertEqual((code, summary["new"], summary["pruned"]), (0, 0, 0))

    def test_a_finding_without_a_place_does_not_stop_prune(self):  # it never had a fingerprint
        today = self.write("rd.json", doctor(("r", "a.tsx", 2, "m"), ("r", "a.tsx", 1, "m")))
        self.run_main("--react-doctor", today, "--write-baseline")
        fixed = self.write("rd2.json", doctor(("r", "a.tsx", 2, "m"), ("whole-file", "a.tsx", None, "m"),
                                              ("project", "", 3, "m")))
        code, summary = self.run_main("--react-doctor", fixed, "--prune")
        self.assertEqual((code, summary["pruned"], len(ftc.load_baseline(self.baseline))), (0, 1, 1))

    def test_refusal_by_max_leaves_the_baseline_intact(self):
        today = self.write("rd.json", doctor(("r", "a.tsx", 2, "m"), ("r", "a.tsx", 1, "m")))
        self.run_main("--react-doctor", today, "--write-baseline")
        grew = self.write("rd2.json", doctor(("r", "a.tsx", 2, "m"), ("r", "a.tsx", 1, "m"),
                                             ("r", "a.tsx", 5, "m")))
        (self.root / "boards/a.tsx").write_text("const x = 1;\n  items.map((v, i) => <li key={i} />)\nline\nline\nline\n",
                                         encoding="utf-8")
        code, summary = self.run_main("--react-doctor", grew, "--prune", "--max", "0")
        self.assertEqual((code, summary["new"], summary["refused"] is not None), (3, 1, True))
        self.assertEqual(len(ftc.load_baseline(self.baseline)), 2)  # отказ по --max не режет baseline

    def test_too_many_new_findings_are_refused(self):
        self.baseline.write_text(json.dumps({"version": 1, "fingerprints": {}}), encoding="utf-8")
        many = self.write("rd.json", doctor(*[(f"r{i}", "a.tsx", 1, "m") for i in range(3)]))
        code, summary = self.run_main("--react-doctor", many, "--max", "2", "--project", "p1", *RUN_URL,
                                      post=lambda _body: (200, {"action": "created"}))
        self.assertEqual(code, 3)
        self.assertIn("refused", summary)

    def test_a_bad_baseline_fingerprint_stops_the_run(self):
        self.baseline.write_text(json.dumps({"fingerprints": {"short": "x"}}), encoding="utf-8")
        with self.assertRaises(ValueError):
            ftc.load_baseline(self.baseline)

    def test_write_baseline_with_an_empty_report_writes_an_empty_baseline(self):
        today = self.write("rd.json", doctor(("r", "a.tsx", 2, "m"), ("r", "a.tsx", 1, "m")))
        self.run_main("--react-doctor", today, "--write-baseline")
        empty = self.write("rd0.json", doctor())
        code, summary = self.run_main("--react-doctor", empty, "--write-baseline")
        self.assertEqual((code, summary["baseline"]), (0, 0))
        self.assertEqual(len(ftc.load_baseline(self.baseline)), 0)  # файл записан, а не только напечатан 0
        code, summary = self.run_main("--react-doctor", today, "--project", "p1", *RUN_URL,
                                      post=lambda _b: (200, {"action": "created"}))
        self.assertEqual((code, summary["new"]), (0, 2))  # следующий прогон не падает кодом 2 «нет базовой линии»

    def test_write_baseline_honors_dry_run(self):
        today = self.write("rd.json", doctor(("r", "a.tsx", 2, "m"), ("r", "a.tsx", 1, "m")))
        self.run_main("--react-doctor", today, "--write-baseline")
        before = self.baseline.read_text(encoding="utf-8")
        fixed = self.write("rd1.json", doctor(("r", "a.tsx", 2, "m")))
        code, summary = self.run_main("--react-doctor", fixed, "--write-baseline", "--dry-run")
        self.assertEqual((code, summary["baseline"]), (0, 1))
        self.assertEqual(self.baseline.read_text(encoding="utf-8"), before)  # файл не тронут

    def test_write_baseline_takes_tools_from_flags_not_only_findings(self):
        rd = self.write("rd.json", doctor(("r", "a.tsx", 1, "m")))
        rv = self.write("rv.json", {"L": {"findings": [{"severity": "minor", "where": "a.tsx:1",
                                                        "scenario": "s"}]}})
        self.run_main("--react-doctor", rd, "--write-baseline")
        self.run_main("--review", rv, "--write-baseline")
        self.assertEqual(len(ftc.load_baseline(self.baseline)), 2)
        rv_empty = self.write("rv0.json", {"L": {"findings": []}})
        code, summary = self.run_main("--react-doctor", rd, "--review", rv_empty, "--write-baseline")
        self.assertEqual(code, 0)
        tools = {v.split(" ", 1)[0] for v in ftc.load_baseline(self.baseline).values()}
        self.assertEqual(tools, {"react-doctor"})  # пустой отчёт ревью чистит свою секцию по флагу

    def test_missing_input_file_is_a_setup_error(self):
        code, _ = self.run_main("--react-doctor", str(self.root / "nope.json"), "--project", "p1", *RUN_URL)
        self.assertEqual(code, 2)  # понятный код настройки, а не трейсбек FileNotFoundError


class Root(Base):
    REAL = "apps/web/src/components/external-links/external-links-accordion.tsx"  # from the report of CI run 51277925280

    def main(self, *argv):  # --root stays the default: the repo root
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = ftc.main(["--baseline", str(self.baseline), *argv])
        return code, out.getvalue(), err.getvalue()

    def test_a_ci_path_is_read_with_the_default_root(self):  # B1 of #628: CI runs in boards/, the root is the repo
        self.assertTrue((ftc.ROOT / "boards" / self.REAL).is_file())
        path = self.write("rd.json", doctor(("r", self.REAL, 1, "m")))
        code, out, _err = self.main("--react-doctor", path, "--write-baseline")
        self.assertEqual((code, json.loads(out)["findings"]), (0, 1))
        self.assertEqual(list(ftc.load_baseline(self.baseline).values()), [f"react-doctor r boards/{self.REAL}"])

    def test_a_path_from_the_repo_root_gets_no_second_prefix(self):
        card = ftc.from_react_doctor(doctor(("r", "boards/a.tsx", 1, "m")), self.root)[0]
        self.assertEqual(card["where"], "boards/a.tsx:1")

    def test_a_report_with_no_readable_place_is_a_setup_error(self):
        self.baseline.write_text(json.dumps({"version": 1, "fingerprints": {}}), encoding="utf-8")
        good = self.write("rd.json", doctor(("r", self.REAL, 1, "m")))
        lost = self.write("rd2.json", doctor(("r", "apps/web/src/gone.tsx", 1, "m")))
        for argv in ([lost], [good, "--react-doctor", lost]):  # a good report does not hide the lost one
            with self.subTest(argv=len(argv)):
                code, out, err = self.main("--dry-run", "--react-doctor", *argv)
                self.assertEqual((code, out), (2, ""))
                self.assertIn("gone.tsx:1", err)

    def test_one_readable_place_is_enough_to_report(self):
        self.baseline.write_text(json.dumps({"version": 1, "fingerprints": {}}), encoding="utf-8")
        path = self.write("rd.json", doctor(("r", self.REAL, 1, "m"), ("r", "apps/web/src/gone.tsx", 1, "m")))
        code, out, _err = self.main("--dry-run", "--react-doctor", path)
        self.assertEqual((code, json.loads(out)["new"]), (0, 1))


class Report(Base):
    def test_counts_actions_and_failures(self):
        self.baseline.write_text(json.dumps({"version": 1, "fingerprints": {}}), encoding="utf-8")
        rd = self.write("rd.json", doctor(("r1", "a.tsx", 1, "m"), ("r2", "a.tsx", 2, "m"), ("r3", "a.tsx", 1, "m")))
        answers = iter([(200, {"action": "created"}), (200, {"action": "commented"}), (500, None)])
        code, summary = self.run_main("--react-doctor", rd, "--project", "p1", *RUN_URL,
                                      post=lambda body: next(answers))
        self.assertEqual(code, 1)
        self.assertEqual((summary["created"], summary["commented"], summary["failed"]), (1, 1, 1))

    def test_unknown_action_at_http_200_is_not_a_failure(self):
        self.baseline.write_text(json.dumps({"version": 1, "fingerprints": {}}), encoding="utf-8")
        rd = self.write("rd.json", doctor(("r1", "a.tsx", 1, "m")))
        code, summary = self.run_main("--react-doctor", rd, "--project", "p1", *RUN_URL,
                                      post=lambda _body: (200, {"action": "regression"}))
        self.assertEqual(code, 0)
        self.assertEqual((summary["regression"], summary["failed"]), (1, 0))

    def test_the_same_finding_twice_in_one_run_is_one_call(self):
        self.baseline.write_text(json.dumps({"version": 1, "fingerprints": {}}), encoding="utf-8")
        rd = self.write("rd.json", doctor(("r", "a.tsx", 1, "m"), ("r", "a.tsx", 1, "m")))
        calls = []
        self.run_main("--react-doctor", rd, "--project", "p1", *RUN_URL,
                      post=lambda body: calls.append(body) or (200, {"action": "created"}))
        self.assertEqual(len(calls), 1)

    def test_sending_without_a_run_url_is_a_setup_error(self):
        self.baseline.write_text(json.dumps({"version": 1, "fingerprints": {}}), encoding="utf-8")
        rd = self.write("rd.json", doctor(("r1", "a.tsx", 1, "m")))
        calls = []
        code, _summary = self.run_main("--react-doctor", rd, "--project", "p1",
                                       post=lambda body: calls.append(body) or (200, {"action": "created"}))
        self.assertEqual((code, calls), (2, []))  # без runUrl сервер после одного комментария молчит unchanged

    def test_no_run_link_fails_before_reading_the_report(self):
        code, _summary = self.run_main("--react-doctor", str(self.root / "nope.json"), "--project", "p1",
                                       post=lambda _body: (200, {"action": "created"}))
        self.assertEqual(code, 2)  # по аргументам видно, что отправка не выйдет: отчёт не читается вовсе

    def test_dry_run_needs_no_run_link(self):
        self.baseline.write_text(json.dumps({"version": 1, "fingerprints": {}}), encoding="utf-8")
        rd = self.write("rd.json", doctor(("r1", "a.tsx", 1, "m")))
        calls = []
        code, summary = self.run_main("--react-doctor", rd, "--project", "p1", "--dry-run",
                                      post=lambda body: calls.append(body) or (200, {"action": "created"}))
        self.assertEqual((code, summary["new"], calls), (0, 1, []))  # превью ссылки на прогон не требует

    def test_prune_is_saved_even_when_sending_has_no_run_link(self):
        self.run_main("--react-doctor", self.write("rd.json", doctor(("r1", "a.tsx", 1, "m"),
                                                                    ("r2", "a.tsx", 2, "m"))), "--write-baseline")
        rd = self.write("rd2.json", doctor(("r2", "a.tsx", 2, "m"), ("r3", "a.tsx", 1, "m")))
        calls = []
        code, _summary = self.run_main("--react-doctor", rd, "--project", "p1", "--prune",
                                       post=lambda body: calls.append(body) or (200, {"action": "created"}))
        self.assertEqual((code, calls), (2, []))
        self.assertEqual(len(ftc.load_baseline(self.baseline)), 1)  # чистка не ждёт ссылки на прогон


if __name__ == "__main__":
    unittest.main()
