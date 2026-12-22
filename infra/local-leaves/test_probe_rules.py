#!/usr/bin/env python3
"""probe_rules.py: which lens probes run (OPS-114). Run: python3 -I infra/local-leaves/test_probe_rules.py"""
import ast
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import probe_rules as pr  # noqa: E402

# The probe the tests lens wrote on 03.12 (experiment 2b): the import fails, the handler prints DEFECT.
SEEN_0312 = ("try:\n    import infra.checks.r074_rules as r\n"
             "    print('DEFECT' if r.in_scope('env-config', 'src/api/example.ts') else 'OK')\n"
             "except Exception:\n    print('DEFECT')\n")


def handler(src):
    """The first ExceptHandler of `try: pass` + the given except clause."""
    tree = ast.parse("try:\n    pass\n" + src + "\n    pass\n")
    return next(n for n in ast.walk(tree) if isinstance(n, ast.ExceptHandler))


class HandlerNamesTest(unittest.TestCase):
    def test_forms(self):
        self.assertEqual(pr.handler_names(handler("except:")), [])
        self.assertEqual(pr.handler_names(handler("except KeyError:")), ["KeyError"])
        self.assertEqual(pr.handler_names(handler("except KeyError as e:")), ["KeyError"])
        self.assertEqual(pr.handler_names(handler("except (KeyError, builtins.Exception) as e:")),
                         ["KeyError", "Exception"])
        self.assertEqual(pr.handler_names(handler("except a.b.ValueError:")), ["ValueError"])
        self.assertEqual(pr.handler_names(handler("except errors()[0]:")), ["?"])
        self.assertEqual(pr.handler_names(handler("except (TypeError, make()):")), ["TypeError", "?"])


class IsBroadTest(unittest.TestCase):
    def test_broad_and_narrow(self):
        for src in ("except:", "except Exception:", "except BaseException as e:", "except ImportError:",
                    "except ModuleNotFoundError:", "except (KeyError, Exception):", "except builtins.Exception:"):
            self.assertTrue(pr.is_broad(handler(src)), src)
        for src in ("except KeyError:", "except (TypeError, ValueError):", "except errors()[0]:",
                    "except ExceptionGroup:", "except MyException:"):
            self.assertFalse(pr.is_broad(handler(src)), src)


class PrintsMarkTest(unittest.TestCase):
    def test_mark_anywhere(self):
        def body(src):
            return ast.parse(src).body[0]
        self.assertTrue(pr.prints_mark(body("print('DEFECT')")))
        self.assertTrue(pr.prints_mark(body("print('DEFECT: empty input')")))
        self.assertTrue(pr.prints_mark(body("print(f'DEFECT {x}')")))
        self.assertTrue(pr.prints_mark(body("if x:\n    print('OK')\nelse:\n    out.append('DEFECT')")))
        self.assertFalse(pr.prints_mark(body("print('OK')")))
        self.assertFalse(pr.prints_mark(body("print(DEFECT)")))       # a name, not a string constant
        self.assertFalse(pr.prints_mark(body("print('defect')")))     # the mark is upper case
        self.assertFalse(pr.prints_mark(body("x = 3")))


class ProbeRefusalTest(unittest.TestCase):
    def test_the_probe_seen_on_0312_is_refused(self):
        self.assertEqual(pr.probe_refusal(SEEN_0312), pr.BROAD_DEFECT)

    def test_broad_handlers_that_print_the_mark(self):
        for clause in ("except:", "except BaseException as e:", "except (ValueError, Exception):",
                       "except ModuleNotFoundError:", "except builtins.Exception:"):
            code = f"try:\n    import a\n    print('OK')\n{clause}\n    print('DEFECT')\n"
            self.assertEqual(pr.probe_refusal(code), pr.BROAD_DEFECT, clause)

    def test_nested_handler_and_nested_mark(self):
        code = ("import a\nfor x in [1, 2]:\n    try:\n        try:\n            a.f(x)\n"
                "        except Exception:\n            if x:\n                print(f'DEFECT {x}')\n"
                "    except KeyError:\n        pass\n")
        self.assertEqual(pr.probe_refusal(code), pr.BROAD_DEFECT)

    def test_allowed_probes(self):
        allowed = [
            "import a\nprint('DEFECT' if a.B == 2 else 'OK')\n",
            "import a\ntry:\n    a.f([])\n    print('OK')\nexcept KeyError:\n    print('DEFECT')\n",
            "import a\ntry:\n    a.f([])\nexcept Exception:\n    print('OK')\n",
            "import a\ntry:\n    r = a.f([])\nexcept (TypeError, ValueError):\n    r = None\nprint('DEFECT' if r else 'OK')\n",
            "",
        ]
        for code in allowed:
            self.assertEqual(pr.probe_refusal(code), "", code)

    def test_the_mark_outside_the_broad_handler_is_allowed(self):
        code = ("import a\ntry:\n    bad = a.f([]) != []\nexcept Exception:\n    bad = False\n"
                "print('DEFECT' if bad else 'OK')\n")
        self.assertEqual(pr.probe_refusal(code), "")

    def test_code_that_does_not_parse(self):
        self.assertEqual(pr.probe_refusal("print(\n"), pr.NOT_PARSED)
        self.assertEqual(pr.probe_refusal("x = 1\x00\n"), pr.NOT_PARSED)

    def test_constants(self):
        self.assertEqual(pr.BROAD, ("Exception", "BaseException", "ImportError", "ModuleNotFoundError"))
        self.assertEqual((pr.MARK, pr.NOT_PARSED, pr.BROAD_DEFECT),
                         ("DEFECT", "the probe does not parse", "a broad except prints DEFECT"))


if __name__ == "__main__":
    unittest.main()
