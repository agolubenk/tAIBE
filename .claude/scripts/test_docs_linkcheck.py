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
D = "docs"
A, B, NEW = D + "/a.md", D + "/b.md", D + "/new.md"
GHOST = D + "/specs/ghost.md"
PROCESS_GHOST = "process/" + "prompts/ghost.md"
HOST, HOST_X = D + "/host-only", D + "/host-only/x.md"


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
        self.write(B, "# B\n")
        self.write(A, "# A heading\n\n## Sub title\n\n[b](b.md) [anchor](#sub-title) [b-anchor](b.md#b)\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_dangling_file_and_anchor_fail(self):
        self.write(A, "# A\n\n[gone](missing.md)\n[bad-anchor](#nope)\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 1)
        self.assertIn("missing.md", result.stdout)
        self.assertIn("#nope", result.stdout)

    def test_path_mention_is_checked(self):
        self.write(A, f"# A\n\nСм. `{GHOST}`.\n")
        self.commit()
        self.assertEqual(self.run_linkcheck().returncode, 1)

    def test_path_mention_anchor_is_checked(self):
        self.write(B, "# B\n")
        self.write(A, f"# A\n\nРаздел — `{D}/b.md#нет-такого`.\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 1)
        self.assertIn(f"{D}/b.md#нет-такого", result.stdout)

    def test_path_mention_with_valid_anchor_passes(self):
        self.write(B, "# B\n\n## Sub title\n")
        self.write(A, f"# A\n\nРаздел — `{D}/b.md#sub-title`.\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_history_line_is_skipped(self):
        self.write(A, f"# A\n\nФайл удалён: `{GHOST}`.\n")
        self.commit()
        self.assertEqual(self.run_linkcheck().returncode, 0)

    def test_untracked_target_is_dangling_until_allowed(self):
        self.write(A, "# A\n\n[new](new.md)\n")
        self.write(NEW, "# New\n", add=False)
        self.commit()
        self.assertEqual(self.run_linkcheck().returncode, 1)
        self.assertEqual(self.run_linkcheck("--include-untracked").returncode, 0)

    def test_host_only_mentions_do_not_fail(self):
        with open(self.host_only, "a", encoding="utf-8") as f:
            f.write(HOST + "/\n")
        self.write(A, f"# A\n\nСм. `{HOST_X}`.\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("host-only", result.stderr)

    def test_reference_style_links_are_checked(self):
        self.write(B, "# B\n")
        self.write(A, "# A\n\nСм. [b][ref] и [gone][ref2].\n\n[ref]: b.md\n[ref2]: missing.md\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 1)
        self.assertIn("missing.md", result.stdout)
        self.assertNotIn("b.md", result.stdout)

    def test_valid_reference_style_link_passes(self):
        self.write(B, "# B\n")
        self.write(A, "# A\n\nСм. [b][ref].\n\n[ref]: b.md\n")
        self.commit()
        self.assertEqual(self.run_linkcheck().returncode, 0)

    def test_process_layer_is_checked(self):
        self.write(os.path.join("process", "prompts", "p.md"), f"# P\n\nСм. `{GHOST}`.\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 1)
        self.assertIn(GHOST, result.stdout)

    def test_process_path_mention_is_checked(self):
        self.write(A, f"# A\n\nСм. `{PROCESS_GHOST}`.\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 1)
        self.assertIn(PROCESS_GHOST, result.stdout)

    def test_markdown_link_inside_inline_code_is_an_example(self):
        self.write(A, "# A\n\nПример: `[x](missing.md)`.\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_link_with_code_span_in_its_text_is_still_checked(self):
        self.write(A, "# A\n\nСм. [`b`](missing.md).\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 1)
        self.assertIn("missing.md", result.stdout)

    def test_single_backtick_does_not_hide_links_after_it(self):
        self.write(A, "# A\n\nКлавиша ` слева.\n\nСм. `a` и [x](missing.md) и `b`.\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 1)
        self.assertIn("missing.md", result.stdout)

    def test_escaped_backtick_does_not_hide_links_after_it(self):
        self.write(A, "# A\n\nКлавиша \\` слева.\n\nСм. `a` и [x](missing.md) и `b`.\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 1)
        self.assertIn("missing.md", result.stdout)

    def test_escaped_backticks_are_not_an_inline_code_span(self):
        self.write(A, "# A\n\nСм. \\`a\\` и [x](missing.md).\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 1)
        self.assertIn("missing.md", result.stdout)

    def test_links_and_paths_inside_code_fences_are_examples(self):
        self.write(A, f"# A\n\nПример:\n\n```md\n[пример](missing.md) и `{GHOST}`\n```\n\n~~~\n[ещё](missing2.md)\n~~~\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_links_after_a_code_fence_are_still_checked(self):
        self.write(A, "# A\n\n```md\nпример\n```\n\n[gone](missing.md)\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 1)
        self.assertIn(f"{A}:7", result.stdout)

    def test_heading_inside_a_tilde_fence_is_not_an_anchor(self):
        self.write(A, "# A\n\n~~~\n## Пример заголовка\n~~~\n\n[self](#пример-заголовка)\n")
        self.commit()
        self.assertEqual(self.run_linkcheck().returncode, 1)

    def test_duplicate_heading_anchor_gets_a_numeric_suffix(self):
        self.write(A, "# A\n\n## Повтор\n\n## Повтор\n\n[first](#повтор) [second](#повтор-1)\n")
        self.commit()
        self.assertEqual(self.run_linkcheck().returncode, 0)
        self.write(A, "# A\n\n## Повтор\n\n## Повтор\n\n[third](#повтор-2)\n")
        self.commit()
        self.assertEqual(self.run_linkcheck().returncode, 1)

    def test_explicit_html_anchor_is_valid(self):
        self.write(A, '# A\n\n<a id="custom"></a>\n\n[here](#custom)\n')
        self.commit()
        self.assertEqual(self.run_linkcheck().returncode, 0)

    def test_html_href_and_src_links_are_checked(self):
        self.write(A, '# A\n\n<a href="missing.md">x</a>\n\n<img src="gone.png">\n')
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 1)
        self.assertIn("missing.md", result.stdout)
        self.assertIn("gone.png", result.stdout)

    def test_html_anchor_link_is_checked(self):
        self.write(A, '# A\n\n## Sub title\n\n<a href="#sub-title">ok</a>\n<a href="#nope">bad</a>\n')
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 1)
        self.assertIn("#nope", result.stdout)
        self.assertNotIn("#sub-title", result.stdout)

    def test_html_file_links_are_checked(self):
        self.write(os.path.join(D, "page.html"), '<a href="missing.md">x</a>\n')
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 1)
        self.assertIn("missing.md", result.stdout)

    def test_mdc_file_links_are_checked(self):
        self.write(os.path.join(D, "rule.mdc"), "# R\n\n[x](missing.md)\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 1)
        self.assertIn("missing.md", result.stdout)

    def test_image_links_are_checked(self):
        self.write(A, "# A\n\n![pic](missing.png)\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 1)
        self.assertIn("missing.png", result.stdout)

    def test_extensionless_link_target_is_checked(self):
        self.write(A, "# A\n\n[gone](LICENSE)\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 1)
        self.assertIn("LICENSE", result.stdout)

    def test_existing_extensionless_target_passes(self):
        self.write(os.path.join(D, "LICENSE"), "text\n")
        self.write(A, "# A\n\n[license](LICENSE)\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_percent_encoded_link_target_is_decoded(self):
        self.write(B, "# B\n")
        self.write(A, "# A\n\n[b](b%2Emd)\n")
        self.commit()
        self.assertEqual(self.run_linkcheck().returncode, 0)

    def test_relative_link_to_a_directory_with_tracked_file_passes(self):
        self.write(os.path.join(D, "sub", "c.md"), "# C\n")
        self.write(A, "# A\n\n[sub](sub/)\n")
        self.commit()
        self.assertEqual(self.run_linkcheck().returncode, 0)

    def test_all_flag_reaches_files_outside_the_doc_layer(self):
        self.write(os.path.join("src", "note.md"), f"# Note\n\nСм. `{GHOST}`.\n")
        self.commit()
        self.assertEqual(self.run_linkcheck().returncode, 0)
        result = self.run_linkcheck("--all")
        self.assertEqual(result.returncode, 1)
        self.assertIn(GHOST, result.stdout)

    def test_escaped_link_is_plain_text(self):
        self.write(A, "# A\n\nЭкранированная скобка: \\[x](missing.md).\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_link_text_with_nested_brackets_is_checked(self):
        self.write(A, "# A\n\nСм. [a [b]](missing.md).\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 1)
        self.assertIn("missing.md", result.stdout)

    def test_link_with_single_quoted_title_is_checked(self):
        self.write(A, "# A\n\nСм. [x](missing.md 'title').\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 1)
        self.assertIn("missing.md", result.stdout)

    def test_image_inside_a_link_is_checked(self):
        self.write(B, "# B\n")
        self.write(A, "# A\n\n[![alt](missing.png)](b.md)\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 1)
        self.assertIn("missing.png", result.stdout)

    def test_link_text_with_two_levels_of_brackets_is_checked(self):
        self.write(A, "# A\n\nСм. [a [b [c]]](missing.md).\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 1)
        self.assertIn("missing.md", result.stdout)

    def test_escaped_backslash_before_a_bracket_keeps_the_link(self):
        self.write(A, "# A\n\nСм. \\\\[x](missing.md).\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 1)
        self.assertIn("missing.md", result.stdout)

    def test_html_like_text_in_a_link_title_is_not_a_link(self):
        self.write(B, "# B\n")
        self.write(A, "# A\n\nСм. [x](b.md 'Example href=\"missing.md\"').\n")
        self.commit()
        result = self.run_linkcheck()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_many_open_brackets_parse_fast(self):
        import importlib.util
        import time

        spec = importlib.util.spec_from_file_location("docs_linkcheck_under_test", SCRIPT)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        start = time.monotonic()
        self.assertEqual(module.markdown_links("[" * 20000), [])
        self.assertEqual(module.markdown_links("[a](" * 10000), [])
        self.assertLess(time.monotonic() - start, 1.0)


if __name__ == "__main__":
    unittest.main()
