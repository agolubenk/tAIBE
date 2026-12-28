#!/usr/bin/env python3
"""docs_linkcheck.py: relative links, anchors, path mentions, history lines, host-only prefixes, untracked files,
and the process/ layer. Run: python3 -I .claude/scripts/test_docs_linkcheck.py"""
import os
import shutil
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "docs_linkcheck.py")


def git(cwd, *args):
    subprocess.run(
        ["git", *args],
        cwd=cwd,
        check=True,
        capture_output=True,
        env={**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t",
             "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"},
    )


class DocsLinkcheckTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp()
        os.makedirs(os.path.join(self.root, ".claude", "scripts"))
        os.makedirs(os.path.join(self.root, "docs"))
        shutil.copy(SCRIPT, os.path.join(self.root, ".claude", "scripts", "docs_linkcheck.py"))
        self.host_only = os.path.join(self.root, ".claude", "scripts", "docs_linkcheck.host-only.txt")
        shutil.copy(os.path.join(HERE, "docs_linkcheck.host-only.txt"), self.host_only)
        git(self.root, "init", "-q")
        git(self.root, "add", ".claude/scripts")
        git(self.root, "commit", "-q", "-m", "init")

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def write(self, rel, text, add=True):
        path = os.path.join(self.root, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
        if add:
            git(self.root, "add", rel)

    def run_linkcheck(self, *args):
        return subprocess.run(
            ["python3", "-I", os.path.join(self.root, ".claude", "scripts", "docs_linkcheck.py"), *args],
            cwd=self.root,
            capture_output=True,
            text=True,
        )

    def commit(self):
        git(self.root, "commit", "-q", "-m", "init")

    def test_valid_links_and_anchors_pass(self):
        self.write("docs/b.md", "# B\n")
        self.write("docs/a.md", "# A heading\n\n## Sub title\n\n[b](b.md) [anchor](#sub-title) [b-anchor](b.md#b)\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_dangling_file_and_anchor_fail(self):
        self.write("docs/a.md", "# A\n\n[gone](missing.md)\n[bad-anchor](#nope)\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 1)
        self.assertIn("missing.md", result.stdout)
        self.assertIn("#nope", result.stdout)

    def test_path_mention_is_checked(self):
        self.write("docs/a.md", "# A\n\nСм. `docs/specs/ghost.md`.\n")
        self.commit()
        self.assertEqual(self.run_linkcheck().returncode, 1)

    def test_history_line_is_skipped(self):
        self.write("docs/a.md", "# A\n\nФайл удалён: `docs/specs/ghost.md`.\n")
        self.commit()
        self.assertEqual(self.run_linkcheck().returncode, 0)

    def test_untracked_target_is_dangling_until_allowed(self):
        self.write("docs/a.md", "# A\n\n[new](new.md)\n")
        self.write("docs/new.md", "# New\n", add=False)
        self.commit()
        self.assertEqual(self.run_linkcheck().returncode, 1)
        self.assertEqual(self.run_linkcheck("--include-untracked").returncode, 0)

    def test_host_only_mentions_do_not_fail(self):
        with open(self.host_only, "a", encoding="utf-8") as f:
            f.write("docs/host-only/\n")
        self.write("docs/a.md", "# A\n\nСм. `docs/host-only/x.md`.\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("host-only", result.stderr)

    def test_process_layer_is_checked(self):
        self.write("process/prompts/p.md", "# P\n\nСм. `docs/specs/ghost.md`.\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 1)
        self.assertIn("docs/specs/ghost.md", result.stdout)


if __name__ == "__main__":
    unittest.main()
