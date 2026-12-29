# What pytest does with each switch-off form (CORE-53)

**These outcomes come from pytest's documentation (and, where a section says so, from the Python language reference);
they were not run in this PR.** pytest was not installed on the machine that made this change, and nothing was
downloaded to run it. Each row names the documentation section the outcome is taken from. The pytest documentation is
at <https://docs.pytest.org/en/stable/>; the Python language reference at <https://docs.python.org/3/reference/>.

pytest collects a test module by importing it and then looking at the names the module (or a test class) defines: a
function or method whose name starts with `test`, inside a class whose name starts with `Test` (pytest documentation,
"Good Integration Practices", section "Conventions for Python test discovery"). A name that no longer binds the test
function when the import ends is not collected.

| # | Form (the case under this directory) | What pytest does | Where the outcome comes from |
| --- | --- | --- | --- |
| 1 | A test `def` under an `if` (`warn-if-guard`) | Collected and run where the condition holds at import; not collected where it does not (the `def` never runs, so the name is never bound) | pytest: "Conventions for Python test discovery"; Python reference: "The `if` statement" (8.1) and "Function definitions" (8.7) |
| 2 | A later `def` with the same name (`block-duplicate-def`) | The earlier test is not collected: the later `def` rebinds the name, so only the last one is in the module when collection looks | pytest: "Conventions for Python test discovery"; Python reference: "Function definitions" (8.7), a `def` binds the function name in the current namespace |
| 3 | `del test_x` (`block-del-test`) | Not collected: the name is removed from the module before collection looks | pytest: "Conventions for Python test discovery"; Python reference: "The `del` statement" (7.5) |
| 4 | `test_x.__test__ = False` (`block-test-attr-false`) | Not collected | pytest: "Changing standard (Python) test discovery", section "Customizing test collection" documents `__test__ = False` for a class; for a function, pytest's own collection hook (`pytest_pycollect_makeitem` in `_pytest/python.py`) makes no test item from a function whose `__test__` is false — that part is from pytest's source, not a documentation page |
| 5 | `@pytest.mark.parametrize("c", [])` (`block-parametrize-empty`) | Skipped (the default); with the ini option `empty_parameter_set_mark = xfail` it is an xfail, with `fail_at_collect` a collection error. It never runs as a passing test | pytest: "API Reference", configuration option `empty_parameter_set_mark` (its default, `skip`, skips a test with an empty parameter set); "How to parametrize fixtures and test functions" |
| 6 | Module-level `pytest.importorskip("numpy")` (`warn-importorskip`) | Every test of the module is skipped where the import fails; collected and run where it succeeds | pytest: "How to use skip and xfail to deal with tests that cannot succeed", section "Skipping on a missing import dependency"; "API Reference", `pytest.importorskip` |
| 7 | Module-level `pytest.skip("…", allow_module_level=True)` (`warn-skip-module-level`) | Every test of the module is skipped where that line runs (here, under `if sys.platform == "win32":`) | pytest: "How to use skip and xfail to deal with tests that cannot succeed", section "Skipping test functions" (calling `pytest.skip(reason, allow_module_level=True)` at module level skips the whole module); "API Reference", `pytest.skip` |
| 8 | `raise unittest.SkipTest("…")` in a test body (`block-raise-skiptest`) | Skipped: pytest reports a raised `unittest.SkipTest` as a skip | pytest: "How to use `unittest`-based tests with pytest" lists unittest skips among the supported features; for a plain test function, pytest's unittest plugin (`pytest_runtest_makereport` in `_pytest/unittest.py`) turns a raised `unittest.SkipTest` into a skip — that part is from pytest's source, not a documentation page |
| 9 | `__test__ = False` at module level (`block-module-test-false`) | Nothing of the module is collected | pytest's own source, not a documentation page: `PyCollector.collect` in `_pytest/python.py`, which a module and a class share, returns nothing when the object's `__test__` is false |
| 10 | An `__init__` or `__new__` in a test class (`block-class-init`, `block-class-new`) | Nothing of the class is collected, and pytest warns `cannot collect test class … because it has a __init__ constructor` | pytest: "Conventions for Python test discovery" ("`Test` prefixed test classes (without an `__init__` method)"); `__new__` from pytest's source, `Class.collect` in `_pytest/python.py`. A `unittest.TestCase` is collected by another collector, which has no such rule |

No form is dropped: according to these sources pytest runs none of the ten as a normal passing test where the form
takes effect. Forms 1, 6 and 7 depend on a condition at import (the `if`, the import, the condition around the skip),
which is why the index reports form 1 as a conditional skip and forms 6 and 7 at `warn` only.

`block-module-test-empty-list`, `block-module-test-in-try` and `warn-module-test-imported` are form 9 in other spellings, and
`block-class-init-assigned` and `block-class-init-empty-base` form 10: pytest reads the truth of `__test__` and whether the class has
a constructor other than `object`'s, not how either was bound. The same holds for
`block-class-test-false-undone-in-try` (the import fails, so `__test__` stays false), `block-class-init-set-later` and
`block-class-builtin-base` (`dict` has its own `__init__`). In `warn-class-base-test-false` and `block-del-in-uncollected-class`
`__init_subclass__` turns the class back on, so pytest runs its tests; in the second the `del` (form 3) has taken `test_full_name` away, and
only `test_empty_names` runs. In `warn-class-init-mixin`, `warn-class-init-mixin-own-test` and `warn-class-init-mixin-flagged` (when `HAS_DB` is true) pytest does not collect the mixin itself, but
runs its tests in the `unittest.TestCase` that inherits it.

`block-class-test-replaced-later`, `block-class-test-deleted-later`, `block-test-redefined-in-if` and `warn-test-imported-over` need no
rule of pytest: when it collects the file, the name no longer holds the test. `block-metaclass-test-false`, `block-module-getattr`,
`block-base-test-false-later` are form 9: pytest asks `getattr(obj, "__test__", True)`, which a metaclass, a module `__getattr__` or a
base answers. The `__getattr__` of `block-module-getattr` raises for every other name: one that answered `False` for `pytest_plugins` too
would stop pytest before it asks for `__test__`. `block-test-mark-attribute` sets the attribute in which pytest keeps the marks of a function (`_pytest/mark/structures.py`).
In `block-testcase-run-override` pytest calls the `TestCase` with the result, which is its `run`. `warn-base-name-bound-again` is form
10 with a base that is only guessed. `pass-test-wrapped-again` and `pass-testcase-run-super` run as before.
`block-base-test-false-name-used-again` and `block-class-test-false-imported-setattr` are form 9 too: a class keeps the base it was made from, whatever its
name stands for later, and `builtins.setattr` is `setattr`. `pass-base-constructor-put-back` leaves the class with `object`'s constructor.
In `warn-base-chosen-under-condition` pytest runs the tests when the class is made from `Modern`, and none when it is made from `Legacy`.

In `block-test-skip-inside-mark` the name holds what `unittest.skip` returns, which raises `SkipTest`, and the mark around it does not change that. In
`block-skip-name-used-again` the name is pytest's mark, which marks the function it is given. `block-base-test-false-in-with` is form 9, and
`pass-run-swapped-and-put-back` runs as before: the right side of an assignment is read before anything is bound.

Forms 9 and 10 were written later, also without running pytest. `pass-class-init-with-base`,
`pass-module-test-false-at-base` and `pass-module-test-true` are their must-not-trigger cases.

The other must-not-trigger cases (`pass-if-guard-unchanged`, `pass-importorskip-at-base`, `pass-parametrize-non-empty`,
`pass-two-names`) hold a form that is already at the merge base, or no switch-off at all: a non-empty parametrize list
runs one case per value, and two defs with different names are two collected tests.
