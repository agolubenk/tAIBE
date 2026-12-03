"""Which lens probes the dispatcher runs (OPS-114).

A lens finding blocks a leaf only if its probe prints DEFECT in the sandbox (`sandbox.probe`, `review.decide`). A crash
of the probe itself (a wrong import, a typo in a name) is not a defect. A handler that catches every error and prints
DEFECT turns such a crash into a false defect: the measurement of 03.12 gave 3 "confirmed" defects on correct code
(`docs/ai/local-leaves-eval-2026-12-03.md`, experiment 2b). The dispatcher does not run such a probe.
"""
import ast  # noqa: F401 — leaf OPS-114 uses it

# Exception types whose handler catches a crash of the probe itself, not a defect of the code.
BROAD = ("Exception", "BaseException", "ImportError", "ModuleNotFoundError")
MARK = "DEFECT"
NOT_PARSED = "the probe does not parse"
BROAD_DEFECT = "a broad except prints DEFECT"


def handler_names(handler) -> list:
    """The names of the exception types of one `ast.ExceptHandler`, in source order.

    `except:` -> []. `except KeyError:` -> ["KeyError"]. `except (KeyError, builtins.Exception) as e:` ->
    ["KeyError", "Exception"]: a dotted type gives its last part. A type that is not a name, a dotted name or a tuple
    of them (a call, a subscript) gives "?".
    """
    raise NotImplementedError


def is_broad(handler) -> bool:
    """True if the handler has no type, or one of its type names is in BROAD."""
    raise NotImplementedError


def prints_mark(node) -> bool:
    """True if a string constant that contains MARK is anywhere inside the node (also nested, also an f-string part)."""
    raise NotImplementedError


def probe_refusal(code: str) -> str:
    """Why the dispatcher does not run this probe, or "" to run it.

    - The code does not parse (SyntaxError, ValueError) -> NOT_PARSED.
    - A broad handler (`is_broad`) anywhere in the code, also nested, whose body prints MARK (`prints_mark` on each
      statement of the body) -> BROAD_DEFECT.
    - Else "". A narrow handler that prints MARK (`except KeyError: print("DEFECT")`) is allowed: the contract can
      name an exception as the defect. A broad handler that prints only OK is allowed.
    """
    raise NotImplementedError
