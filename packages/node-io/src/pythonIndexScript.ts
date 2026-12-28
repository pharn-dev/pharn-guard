// The Python source the test index runs, as two constants. Each is an untagged template literal with no substitution,
// no backtick and no backslash (the Python code writes line feeds with chr(10) and so on), so esbuild sees a pure
// constant and drops it from a bundle that does not import it.

/**
 * The first program, valid Python 2 and 3. It reports an interpreter older than 3.8 (exit code 3, one line on stderr)
 * and otherwise compiles and runs the main script, which arrives on stdin ahead of the files (`pythonProgramInput`): on a
 * command line it would be past the 32,767 characters Windows allows.
 */
export const PYTHON_BOOTSTRAP = `import sys
if sys.version_info < (3, 8):
    sys.stderr.write("pharn-guard-python-too-old " + ".".join([str(part) for part in sys.version_info[:3]]) + chr(10))
    sys.exit(3)
script = sys.stdin.buffer.read(int(sys.stdin.buffer.readline()))
exec(compile(script, "<pharn-guard-python-index>", "exec"), {"__name__": "__pharn_guard__"})
`;

/**
 * What the bootstrap reads from stdin: the length of `script` in UTF-8 bytes on a line of its own, the script, then
 * `items` (core's `pythonIndexStdin`), which the script reads to the end. The length comes first and counts the script
 * alone, so no text of a file can become part of the program.
 */
export function pythonProgramInput(script: string, items: string): string {
  return `${Buffer.byteLength(script, "utf8")}\n${script}${items}`;
}

/**
 * The main script, Python 3.8 and later, standard library only (ast, json, sys, time, warnings). It reads
 * [{"id": n, "text": ...}] from the rest of stdin and writes one JSON array to stdout: per file either a refusal or the
 * normalized text with its test blocks and mock calls, and, when the file has any, the module names it imports
 * (`imports`, at most 1000) and the top-level import bindings into pytest or unittest whose local name differs from the
 * target (`aliases`, [local, target] pairs; TI03 resolves aliased skip spellings with them). A file with more than 1000
 * such bindings, or one whose name or target is longer than 500, is refused as too-large rather than cut. A test under
 * literal parametrize tables carries the product of their counted rows (`tableRows`, for TI02's row rule). It only
 * parses (ast.parse); nothing in a file is run.
 *
 * An item flagged "source": true (a changed Python source file, after every test item) gets a source entry instead: its
 * top-level definitions with their class members (`defs`, each starting at its first decorator line; a class entry also
 * carries `hasBases`, whether the class statement has a base, a keyword or a decorator, and `rebound`, the names its body
 * binds by a statement other than a direct def or class), its top-level import bindings (`binds`), whether it has a star
 * import at any module-scope depth (`star`), the other names it binds at module scope (`rebound`: assignment, loop, with,
 * except and del targets, walrus targets, match captures, every import, def and class under an if, try, with, for or
 * while, and every name a global statement declares anywhere) and the dotted attribute paths a module-scope assignment
 * target binds (`reboundAttrs`, as `Client.get`), or a refusal. A source name longer than 500 UTF-16 units, or any of
 * these lists longer than 65,536 names, is refused as too-large, never cut.
 * Two budgets, both best effort, turn a source into a too-large refusal without parsing it: the output budget (in UTF-8
 * bytes, as core's cap and the parent's output buffer are) and a start deadline. A test entry is never refused for
 * either.
 */
export const PYTHON_INDEX_SCRIPT = `import ast
import bisect
import json
import sys
import time
import warnings

warnings.simplefilter("ignore")

LF = chr(10)
CR = chr(13)
BOM = chr(0xFEFF)

# The deepest syntax tree node the index walks, as core's MAX_TEST_INDEX_DEPTH for the TS index: the module is at
# depth 0 and every child one deeper. A deeper tree is refused as too-deep whether or not this Python's parser
# accepted it, so every version from 3.8 gives the same answer.
MAX_DEPTH = 1000

DECORATOR_MODIFIERS = {
    "pytest.mark.skip": "skip",
    "mark.skip": "skip",
    "unittest.skip": "skip",
    "skip": "skip",
    "pytest.mark.skipif": "skipIf",
    "unittest.skipIf": "skipIf",
    "skipIf": "skipIf",
    "unittest.skipUnless": "runIf",
    "skipUnless": "runIf",
    "pytest.mark.xfail": "fails",
    "unittest.expectedFailure": "fails",
    "expectedFailure": "fails",
    "pytest.mark.parametrize": "each",
}
FIXTURES = ("pytest.fixture", "fixture")
APPROX = ("pytest.approx", "approx")
BODY_CALLS = ("pytest.skip", "pytest.xfail")
# A raise of one of these in a test body skips the test (pytest reports unittest.SkipTest as a skip).
SKIP_EXCEPTIONS = ("unittest.SkipTest", "unittest.case.SkipTest", "pytest.skip.Exception")
# Called at module level, these skip the whole module: importorskip always, skip with allow_module_level=True.
MODULE_SKIPS = ("pytest.importorskip", "pytest.skip")
SKIP_MODIFIERS = ("skip", "skipIf", "runIf", "fails")
# The longest name and path entry the index writes, in characters, as core's MAX_TEST_NAME_CHARS.
MAX_NAME = 500
# The most distinct module names the index writes per file, as core's MAX_TEST_IMPORTS for the TS index's imports.
MAX_IMPORTS = 1000
# The most AST nodes read per operand expression of a self-comparison, and the most records kept per file.
MAX_SELF_COMPARISON_NODES = 256
MAX_SELF_COMPARISON_RECORDS = 1000
UNITTEST_EQUAL_METHODS = (
    "assertEqual", "assertEquals", "assertIs",
    "assertListEqual", "assertDictEqual", "assertTupleEqual",
    "assertSetEqual", "assertSequenceEqual", "assertMultiLineEqual",
    "assertCountEqual", "assertAlmostEqual",
)
# The most bytes of output the script means to write, counted in UTF-8 bytes as core's cap (utf8ByteLength in
# pythonOutcome.ts) and the spawn's maxBuffer are, as core's PYTHON_INDEX_MAX_STDOUT_BYTES. Best effort: it only turns a
# source into a too-large refusal; a test entry is never refused for it.
MAX_OUTPUT_BYTES = 67108864
# The most definitions, and the most bindings, a source entry may hold, as core's MAX_PYTHON_RAW_ARRAY.
MAX_SOURCE_ENTRIES = 524288
# The most names a source entry may hold in each of its rebound lists (the module's, its attribute paths and each
# class's), as core's MAX_PYTHON_REBOUND_NAMES.
MAX_REBOUND = 65536
# Of the parent's 30 s (PYTHON_INDEX_TIMEOUT_MS) the 20 s from the start of main bound when a source parse may start; the
# 10 s left cover the stdin decode, the test items, the last source parse started, serialization and the write. A
# parent timeout change should move it. Best effort: nothing guaranteed rests on it.
SOURCE_SECONDS = 20
CLOCK = time.monotonic
CLASS_HOOKS = (
    "setup_method", "teardown_method", "setup_class", "teardown_class",
    "setUp", "tearDown", "setUpClass", "tearDownClass", "asyncSetUp", "asyncTearDown",
)
MODULE_HOOKS = ("setUpModule", "tearDownModule")
MOCK_CALLEES = (
    "patch", "mock.patch", "unittest.mock.patch", "mocker.patch",
    "patch.object", "mock.patch.object", "unittest.mock.patch.object", "mocker.patch.object",
    "monkeypatch.setattr",
)
RAISING_CALLEES = ("pytest.raises", "pytest.warns", "pytest.fail")
OPERATORS = {
    ast.Eq: "==", ast.NotEq: "!=", ast.Lt: "<", ast.LtE: "<=", ast.Gt: ">", ast.GtE: ">=",
    ast.Is: "is", ast.IsNot: "is not", ast.In: "in", ast.NotIn: "not in",
}

FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
TRIES = (ast.Try,) + ((ast.TryStar,) if getattr(ast, "TryStar", None) is not None else ())
CONDITIONALS = (ast.If, ast.IfExp, ast.While, ast.ExceptHandler, ast.BoolOp) + (
    (ast.Match,) if getattr(ast, "Match", None) is not None else ()
)
FSTRINGS = (ast.JoinedStr,) + ((ast.TemplateStr,) if getattr(ast, "TemplateStr", None) is not None else ())

# A walk context is a tuple: (block, scope, chain, fn, in_try, conditional, nested, in_fstring, in_if, in_false_if).
# scope: 0 module level, 1 directly in a test class, 2 anywhere else. in_if: inside an if statement since the module
# or the test class whose body holds the node. in_false_if: in the body of an if whose test is a literal falsy value,
# since the test function whose body holds the node (a helper nested in the test inherits it).
BLOCK, SCOPE, CHAIN, FN, TRY, COND, NESTED, FSTR, IF, FALSE = range(10)


def dotted(node):
    parts = []
    while isinstance(node, ast.Attribute):
        parts.append(node.attr)
        node = node.value
    if isinstance(node, ast.Name):
        parts.append(node.id)
        parts.reverse()
        return ".".join(parts)
    return None


def is_string(node):
    return isinstance(node, ast.Constant) and isinstance(node.value, (str, bytes))


def fnv1a32_hex(text):
    h = 0x811C9DC5
    for ch in text:
        h = ((h ^ ord(ch)) * 0x01000193) & 0xFFFFFFFF
    return "{:08x}".format(h)


def self_cmp_key(kind, canonical):
    payload = kind + chr(0) + canonical
    return fnv1a32_hex(payload) + fnv1a32_hex("#" + payload)


def is_bare_scalar_py(node):
    if isinstance(node, ast.Constant):
        return True
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.UAdd, ast.USub)):
        return isinstance(node.operand, ast.Constant)
    return False


def canonical_py_expr(root):
    """Iterative bounded structural serialization of a Python expression; None for bare literals, top-level lambdas,
    mutating/stateful expressions (walrus, yield), or expressions past MAX_SELF_COMPARISON_NODES."""
    if is_bare_scalar_py(root) or isinstance(root, ast.Lambda):
        return None
    parts = []
    stack = [root]
    nodes = 0
    while stack:
        item = stack.pop()
        if isinstance(item, str):
            parts.append(item)
            continue
        if isinstance(item, ast.expr_context):
            continue
        if isinstance(item, (ast.NamedExpr, ast.Yield, ast.YieldFrom)):
            return None
        nodes += 1
        if nodes > MAX_SELF_COMPARISON_NODES:
            return None
        if isinstance(item, ast.Constant):
            parts.append("Const:" + type(item.value).__name__ + ":" + repr(item.value))
            continue
        parts.append(type(item).__name__ + "(")
        stack.append(")")
        fields = item._fields
        for i in range(len(fields) - 1, -1, -1):
            field = fields[i]
            if field in ("ctx", "type_comment"):
                continue
            value = getattr(item, field)
            if isinstance(value, ast.AST):
                if isinstance(value, ast.expr_context):
                    continue
                stack.append(",")
                stack.append(value)
                stack.append(field + "=")
            elif isinstance(value, list):
                stack.append("],")
                for j in range(len(value) - 1, -1, -1):
                    elem = value[j]
                    if j < len(value) - 1:
                        stack.append(",")
                    if isinstance(elem, ast.AST):
                        stack.append(elem)
                    else:
                        stack.append(repr(elem))
                stack.append(field + "=[")
            else:
                stack.append(field + "=" + repr(value) + ",")
    return "".join(parts)


_INDEX = getattr(ast, "Index", None)


def is_reference_py(node):
    """True for a name, an attribute chain, or a subscript keyed by a constant or a name (a, a.b, a["k"], a[i]): the
    operands an identity form (is, assertIs) is read with. Anything computed (a call, an operator, a literal, a
    comprehension, an f-string) can make a fresh object each time, so f(x) is f(x) is an honest identity test, not an
    always-true one (CORE-1245). Iterative."""
    while True:
        if isinstance(node, ast.Name):
            return True
        if isinstance(node, ast.Attribute):
            node = node.value
            continue
        if isinstance(node, ast.Subscript):
            key = node.slice
            if _INDEX is not None and isinstance(key, _INDEX):
                key = key.value
            if not isinstance(key, (ast.Constant, ast.Name)):
                return False
            node = node.value
            continue
        return False


def assert_self_comparison(node, aliases):
    test = node.test
    if not isinstance(test, ast.Compare) or len(test.ops) != 1:
        return None
    if not isinstance(test.ops[0], (ast.Eq, ast.Is)):
        return None
    left = test.left
    right = test.comparators[0]
    if isinstance(test.ops[0], ast.Is):
        if not (is_reference_py(left) and is_reference_py(right)):
            return None
    elif (
        isinstance(right, ast.Call)
        and canonical(dotted(right.func), APPROX, aliases) is not None
        and len(right.args) == 1
        and not isinstance(right.args[0], ast.Starred)
        and not right.keywords
    ):
        right = right.args[0]
    a = canonical_py_expr(left)
    if a is None:
        return None
    b = canonical_py_expr(right)
    if b is None or a != b:
        return None
    return self_cmp_key("assert", a)


def call_self_comparison(node):
    func = node.func
    if isinstance(func, ast.Attribute):
        method = func.attr
    elif isinstance(func, ast.Name):
        method = func.id
    else:
        return None
    if method not in UNITTEST_EQUAL_METHODS:
        return None
    if any(isinstance(arg, ast.Starred) for arg in node.args[:2]):
        return None
    first = node.args[0] if len(node.args) >= 1 else None
    second = node.args[1] if len(node.args) >= 2 else None
    if first is None or second is None:
        for kw in node.keywords:
            if kw.arg == "first" and first is None:
                first = kw.value
            elif kw.arg == "second" and second is None:
                second = kw.value
    if first is None or second is None:
        return None
    if method == "assertIs" and not (is_reference_py(first) and is_reference_py(second)):
        return None
    a = canonical_py_expr(first)
    if a is None:
        return None
    b = canonical_py_expr(second)
    if b is None or a != b:
        return None
    return self_cmp_key("unittest", a)


def import_aliases(tree):
    """Local name to dotted name for the module's top-level imports, in order; a later binding replaces an earlier one."""
    aliases = {}
    for node in tree.body:
        if isinstance(node, ast.Import):
            for item in node.names:
                if item.asname:
                    aliases[item.asname] = item.name
                else:
                    first = item.name.split(".")[0]
                    aliases[first] = first
        elif isinstance(node, ast.ImportFrom):
            for item in node.names:
                if item.name == "*":
                    continue
                if node.level > 0 or node.module is None:
                    target = "." + item.name
                else:
                    target = node.module + "." + item.name
                aliases[item.asname or item.name] = target
    return aliases


def in_skip_namespace(target):
    """Whether a dotted target is pytest or unittest, or a name under one of them: only these can resolve to a skip form."""
    for root in ("pytest", "unittest"):
        if target == root or target.startswith(root + "."):
            return True
    return False


def alias_pairs(aliases):
    """The import_aliases entries TI03 can use, as [local, target] pairs in the dict's order: the target is pytest or
    unittest or a name under one, and the local name differs from it (an identity binding such as import pytest adds
    nothing: TI03 tries the literal spelling first). None when more than MAX_IMPORTS such pairs remain or a kept name
    or target is longer than MAX_NAME UTF-16 code units: the caller refuses the file as too-large, so no binding is ever
    dropped silently (CORE-356)."""
    pairs = []
    for local, target in aliases.items():
        if local == target or not in_skip_namespace(target):
            continue
        if utf16_length(local) > MAX_NAME or utf16_length(target) > MAX_NAME or len(pairs) >= MAX_IMPORTS:
            return None
        pairs.append([local, target])
    return pairs


def module_imports(tree):
    """The module names of every import and from-import statement anywhere in the module (ast.walk order), each once,
    at most MAX_IMPORTS; a name longer than MAX_NAME UTF-16 code units is left out. import a.b gives a.b; from a.b
    import c gives a.b and a.b.c; a relative import keeps its dots (from . import c gives .c); a star adds nothing."""
    names = []
    seen = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            found = [item.name for item in node.names]
        elif isinstance(node, ast.ImportFrom):
            prefix = "." * (node.level or 0)
            members = [item.name for item in node.names if item.name != "*"]
            if node.module:
                found = [prefix + node.module] + [prefix + node.module + "." + member for member in members]
            else:
                found = [prefix + member for member in members]
        else:
            continue
        for name in found:
            if name in seen or utf16_length(name) > MAX_NAME:
                continue
            if len(names) >= MAX_IMPORTS:
                return names
            seen.add(name)
            names.append(name)
    return names


def canonical(name, table, aliases):
    """The table's own name for a dotted name: as written when it is in the table, else with its first segment resolved."""
    if name is None:
        return None
    if name in table:
        return name
    head, dot, rest = name.partition(".")
    target = aliases.get(head)
    if target is None:
        return None
    resolved = target + dot + rest
    return resolved if resolved in table else None


def decorator_modifiers(decorators, aliases):
    mods = []
    for decorator in decorators:
        call = decorator if isinstance(decorator, ast.Call) else None
        name = canonical(dotted(call.func if call is not None else decorator), DECORATOR_MODIFIERS, aliases)
        mod = DECORATOR_MODIFIERS.get(name)
        if mod is None:
            continue
        mods.append(mod)
        if name == "pytest.mark.xfail" and call is not None:
            first = call.args[0] if call.args else None
            conditional = first is not None and not isinstance(first, ast.Starred) and not is_string(first)
            if conditional or any(keyword.arg == "condition" for keyword in call.keywords):
                mods.append("skipIf")
    return mods


def pytestmark_modifiers(body, aliases):
    """The skip modifiers of the last pytestmark assignment directly in a module or class body: one mark, or a list or
    tuple of marks, each read as a decorator is; [] when there is none."""
    value = None
    for node in body:
        if isinstance(node, ast.Assign):
            if any(isinstance(target, ast.Name) and target.id == "pytestmark" for target in node.targets):
                value = node.value
        elif isinstance(node, ast.AnnAssign):
            if isinstance(node.target, ast.Name) and node.target.id == "pytestmark" and node.value is not None:
                value = node.value
    if value is None:
        return []
    marks = list(value.elts) if isinstance(value, (ast.List, ast.Tuple)) else [value]
    return [mod for mod in decorator_modifiers(marks, aliases) if mod in SKIP_MODIFIERS]


def empty_table(decorators, aliases):
    """Whether a parametrize decorator gives an empty list or tuple literal as its argument values (pytest then runs
    no case of the test: it skips it by default)."""
    for decorator in decorators:
        if not isinstance(decorator, ast.Call):
            continue
        if canonical(dotted(decorator.func), DECORATOR_MODIFIERS, aliases) != "pytest.mark.parametrize":
            continue
        values = decorator.args[1] if len(decorator.args) > 1 else None
        for keyword in decorator.keywords:
            if keyword.arg == "argvalues":
                values = keyword.value
        if isinstance(values, (ast.List, ast.Tuple)) and not values.elts:
            return True
    return False


# TI02's row rule. A pytest.param row is left out of the count when its marks= value holds one of these marks, written
# in full or through an import alias of pytest or pytest.mark, as such, called, or in a list or tuple. The table is
# narrower than DECORATOR_MODIFIERS on purpose: a bare name such as skip, skipIf or expectedFailure in marks= is a
# variable here, which is not followed, so that row counts.
PARAM_CALLS = ("pytest.param",)
ROW_SKIP_MARKS = ("pytest.mark.skip", "pytest.mark.skipif", "pytest.mark.xfail")
# The largest row count written. A product of several tables can grow without bound, while a file within the size
# cap holds far fewer tests than this, so the clamp never changes a comparison and keeps the value a small integer.
MAX_TABLE_ROWS = 1000000


def row_skipped(row, aliases):
    """Whether a table row is a pytest.param call whose marks= value holds a skip, skipif or xfail mark."""
    if not isinstance(row, ast.Call) or canonical(dotted(row.func), PARAM_CALLS, aliases) is None:
        return False
    for keyword in row.keywords:
        if keyword.arg != "marks":
            continue
        value = keyword.value
        marks = list(value.elts) if isinstance(value, (ast.List, ast.Tuple)) else [value]
        for mark in marks:
            target = mark.func if isinstance(mark, ast.Call) else mark
            if canonical(dotted(target), ROW_SKIP_MARKS, aliases) is not None:
                return True
    return False


def table_rows(decorators, aliases):
    """The product of the counted rows of the parametrize decorators on a def, clamped to MAX_TABLE_ROWS. None when
    the def has no parametrize decorator, when one is not called, when a table (the second positional argument or
    argvalues=) is not a list or tuple literal or holds a starred element, and when the product is 0."""
    product = None
    for decorator in decorators:
        call = decorator if isinstance(decorator, ast.Call) else None
        name = canonical(dotted(call.func if call is not None else decorator), DECORATOR_MODIFIERS, aliases)
        if name != "pytest.mark.parametrize":
            continue
        if call is None:
            return None
        values = call.args[1] if len(call.args) > 1 else None
        for keyword in call.keywords:
            if keyword.arg == "argvalues":
                values = keyword.value
        if not isinstance(values, (ast.List, ast.Tuple)):
            return None
        if any(isinstance(row, ast.Starred) for row in values.elts):
            return None
        rows = sum(1 for row in values.elts if not row_skipped(row, aliases))
        product = min((1 if product is None else product) * rows, MAX_TABLE_ROWS)
    if product is None or product < 1:
        return None
    return product


def is_falsy_literal(node):
    """None, False, the int 0 (not 0.0, b"" or 0j) and the empty str: the literals an if test counts as always false."""
    if not isinstance(node, ast.Constant):
        return False
    value = node.value
    if value is None or value is False:
        return True
    if type(value) is int:
        return value == 0
    return type(value) is str and value == ""


MAX_HOPS = 20
# The most subclasses looked at for one class.
MAX_CHILDREN = 200
# The most classes that a base may stand for which are each read as the base.
MAX_SLOTS = 4
ON = ("on", None)
EMPTY_CALLS = ("bool", "bytes", "dict", "float", "frozenset", "int", "list", "set", "str", "tuple")
# Bases that a class pytest collects by name can have without being a unittest.TestCase, and builtin ones among them that
# have a constructor other than object's.
PLAIN_BASES = ("object", "abc.ABC", "typing.Generic", "typing.Protocol")
BUILT_BASES = (
    "BaseException", "Exception", "ValueError", "RuntimeError", "bytearray", "bytes", "complex", "dict", "float",
    "frozenset", "int", "list", "set", "str", "tuple",
)
TEST_CASES = ("unittest.TestCase", "unittest.IsolatedAsyncioTestCase")
CONSTRUCTORS = ("__init__", "__new__")


def assigned(target, value):
    """The (target, value) pairs of one assignment target, a tuple or list taken apart; value None where it is not known
    which part of the value a target gets."""
    pairs = []
    stack = [(target, value)]
    while stack:
        target, value = stack.pop()
        if isinstance(target, ast.Starred):
            stack.append((target.value, None))
        elif isinstance(target, (ast.Tuple, ast.List)):
            parts = target.elts
            values = value.elts if isinstance(value, (ast.Tuple, ast.List)) else ()
            if len(values) != len(parts) or any(isinstance(part, ast.Starred) for part in list(parts) + list(values)):
                values = [None] * len(parts)
            stack.extend(reversed(list(zip(parts, values))))
        else:
            pairs.append((target, value))
    return pairs


def assignments(node):
    """The (target, value) pairs an assignment statement binds when it runs, a walrus standing alone included."""
    if isinstance(node, ast.Assign):
        return [pair for target in node.targets for pair in assigned(target, node.value)]
    if isinstance(node, ast.AnnAssign) and node.value is not None:
        return [(node.target, node.value)]
    if isinstance(node, ast.AugAssign):
        return [(node.target, None)]
    if isinstance(node, ast.Expr) and isinstance(node.value, ast.NamedExpr):
        return [(node.value.target, node.value.value)]
    return []


# Builtins that reach the names of the scope they are called in, and those that set an attribute.
NAMESPACES = ("vars", "locals", "globals")
SETTERS = ("setattr", "delattr")


def named_by(node):
    """The name a string gives, else None: one with a dot in it, or bytes, is a key that no name of the file reads."""
    return node.value if is_string(node) and isinstance(node.value, str) and node.value.isidentifier() else None


# Other names of SETTERS, which work on a class or a function too.
SETTER_NAMES = {
    "type.__setattr__": "setattr", "object.__setattr__": "setattr", "type.__delattr__": "delattr",
    "object.__delattr__": "delattr",
}


def builtin_of(call):
    """The name of NAMESPACES or SETTERS a call calls, and whether it surely does; None when it calls something else."""
    if not isinstance(call, ast.Call):
        return None
    if hasattr(call, "builtin"):
        return call.builtin
    name = dotted(call.func)
    return (name, True) if name in NAMESPACES + SETTERS else None


def namespace_key(target, outward=False):
    """The name that vars()["x"], locals()["x"] or globals()["x"] stands for in its scope, and whether it surely does, else
    None. With outward only globals() in the body of a class is read, which stands for a name of the module."""
    if not isinstance(target, ast.Subscript) or not isinstance(target.value, ast.Call) or target.value.args:
        return None
    if hasattr(target.value, "outward") != outward:
        return None
    found = builtin_of(target.value)
    if found is None or found[0] not in NAMESPACES:
        return None
    index = target.slice
    name = named_by(getattr(index, "value", index) if type(index).__name__ == "Index" else index)
    return None if name is None else (name, found[1])


def place(node):
    return (node.lineno, node.col_offset)


def moment(node, value, called):
    """When a statement does something with a value, to compare: its expressions run in the order of the source, and only then
    does it bind anything."""
    return place(node) + ((0,) + (place(value) if isinstance(value, ast.AST) else (0, 0)) if called else (1,))


def live_blocks(node, main=True):
    """The (block, sure) pairs of the statement lists of a statement that may run, in source order: one under a condition that
    is known to be false is left out, and with main the one under a test for the file being run as a program."""
    if isinstance(node, ast.If):
        runs = False if main and is_main(node.test) else value_truth(node.test)
        blocks = [(node.body, runs is True)] if runs is not False else []
        return blocks + ([(node.orelse, runs is False)] if runs is not True and node.orelse else [])
    blocks = [(block, False) for block in inner_blocks(node)]
    return sorted(blocks, key=lambda pair: place(pair[0][0])) if len(blocks) > 1 else blocks


def walruses(node):
    """Each := in the expressions of a statement, its body left out, that may run as a part of it."""
    found = []
    stack = [value for field, value in ast.iter_fields(node) if field not in BODY_FIELDS]
    while stack:
        inner = stack.pop()
        if isinstance(inner, list):
            stack.extend(inner)
            continue
        if not isinstance(inner, ast.AST) or isinstance(inner, ast.Lambda):
            continue
        if isinstance(inner, ast.NamedExpr):
            found.append(inner)
        if isinstance(inner, ast.BoolOp):
            for value in inner.values:
                stack.append(value)
                if value_truth(value) is isinstance(inner.op, ast.Or):
                    # It decides, and the rest never runs.
                    break
        elif isinstance(inner, ast.IfExp) and value_truth(inner.test) is not None:
            stack.extend((inner.test, inner.body if value_truth(inner.test) else inner.orelse))
        else:
            stack.extend(ast.iter_child_nodes(inner))
    return found


def read_builtins(tree):
    """Notes on each call in the module and in the bodies of its classes which of NAMESPACES and SETTERS it calls (builtin_of):
    the file may give the name another value above the call, or give the builtin another name. One that cannot be read
    may still be the builtin. What globals() in the body of a class binds is kept on the class (bindings)."""
    whole = NAMESPACES + SETTERS + ("type", "object")

    def read(value, layers):
        name = dotted(value)
        if name is None:
            return None
        head, _, rest = name.partition(".")
        found = next((layer[head] for layer in reversed(layers) if head in layer), None)
        if found is None or not rest or found[0] is None:
            return found
        full = found[0] + "." + rest
        if found[0] == "builtins":
            return (rest, found[1]) if rest in whole else None
        return (SETTER_NAMES[full], found[1]) if full in SETTER_NAMES else None

    # Each entry: a statement, the names known in its scopes, whether it surely runs in its scope, the class at the top of the
    # file it is in, and whether it surely runs when that one is made.
    module = [{name: (name, True) for name in whole}]
    stack = [(node, module, True, None, True) for node in reversed(tree.body)]
    while stack:
        node, layers, plain, top, certain = stack.pop()
        calls = []
        named = False
        for field, value in ast.iter_fields(node):
            if field in BODY_FIELDS:
                continue
            for child in value if isinstance(value, list) else [value]:
                for inner in ast.walk(child) if isinstance(child, ast.AST) else ():
                    if isinstance(inner, ast.Call):
                        calls.append(inner)
                    elif isinstance(inner, ast.NamedExpr):
                        named = True
        # Where a := in the statement first gives a name something else than it has.
        walrus = {}
        for inner in walruses(node) if named and calls else ():
            if read(inner.value, layers) != read(inner.target, layers):
                walrus[inner.target.id] = min(walrus.get(inner.target.id, place(inner)), place(inner))
        for inner in calls:
            found = read(inner.func, layers)
            if found is None and dotted(inner.func) not in whole:
                continue
            if found is not None and walrus:
                head = dotted(inner.func).partition(".")[0]
                if head in walrus and walrus[head] < place(inner):
                    found = (found[0], False)
            inner.builtin = found if found is not None and found[0] is not None else None
            if top is not None and inner.builtin is not None and found[0] == "globals":
                inner.outward = True
        if top is not None:
            pairs = assignments(node)
            if isinstance(node, ast.Delete):
                pairs = [(target, "deleted") for item in node.targets for target, _ in assigned(item, None)]
            for target, value in pairs:
                key = namespace_key(target, True)
                if key is not None:
                    if not hasattr(top, "outer"):
                        top.outer = []
                    top.outer.append((key[0], value, key[1] and certain))
        names = layers[-1]
        given = {}
        if isinstance(node, ast.ImportFrom) and node.module == "builtins" and not node.level:
            given = {item.asname or item.name: item.name for item in node.names if item.name in whole}
        elif isinstance(node, ast.Import):
            given = {item.asname or item.name: item.name for item in node.names if item.name == "builtins"}
        for key, value, sure in bindings(node):
            found = None
            if key in given:
                found = (given[key], True)
            elif isinstance(value, (ast.Name, ast.Attribute)):
                found = read(value, layers)
            old = next((layer[key] for layer in reversed(layers) if key in layer), None)
            if found is None and old is None:
                continue
            if value == "deleted":
                # The name of the scope around it, or the builtin, shows again.
                found = next((layer[key] for layer in reversed(layers[:-1]) if key in layer), (key, True))
                found = found if key in whole else (None, True)
            elif found is None:
                known = isinstance(value, ast.AST) and value_truth(value) is not None
                found = (None, True) if known else (old[0] or (key if key in whole else None), False)
            if not (plain and sure) and found != old:
                found = (found[0] or (old[0] if old is not None else None), False)
            names[key] = found
        if isinstance(node, FUNCTIONS):
            # A function may bind a name of the module when it is called.
            for inner in ast.walk(node):
                for key in inner.names if isinstance(inner, ast.Global) else ():
                    if key in layers[0]:
                        layers[0][key] = (layers[0][key][0], False)
        elif isinstance(node, ast.ClassDef):
            # The body of a class does not see the names of a class around it.
            inside = [layers[0], {}]
            stack.extend((inner, inside, True, top or node, top is None or certain) for inner in reversed(node.body))
        else:
            for block, runs in reversed(live_blocks(node)):
                stack.extend((inner, layers, plain and runs, top, certain and runs) for inner in reversed(block))


# What stores may set on a test, behind the key of the test.
KEY_ENDS = ("", ".__code__", ".pytestmark", ".__unittest_skip__", ".<marked>", ".__test__")
# The last part of a key of stores for a mark put on a test beside the ones it has.
MARKED = "<marked>"


def calls_in(node, caught):
    """The (call, sure) pairs of the calls in the expressions of a statement, its body left out, in the order Python runs them;
    sure is false for one that may not run when the statement does, and with caught, when an error in the statement may be
    caught, for one behind something that may fail. A lambda runs later, if at all."""
    calls = []
    stack = []
    for field, value in ast.iter_fields(node):
        if field not in BODY_FIELDS:
            stack.extend((child, field != "msg", None) for child in (value if isinstance(value, list) else [value]))
    stack.reverse()
    # How many things that may fail came before.
    risks = 0
    while stack:
        inner, sure, ends = stack.pop()
        if ends is not None:
            # The arguments of a call are done, or what it calls is: then ends holds the count from before the call.
            if len(ends) == 1:
                ends.append(risks)
                continue
            calls.append((inner, sure and not (caught and (ends[0] > 0 or risks > ends[1]))))
            risks += 1
            continue
        if not isinstance(inner, ast.AST) or isinstance(inner, ast.Lambda):
            continue
        if isinstance(inner, ast.Call):
            ends = [risks]
            parts = [(inner.func, sure, None), (inner, sure, ends)]
            parts += [(child, sure, None) for child in inner.args + inner.keywords] + [(inner, sure, ends)]
        elif isinstance(inner, ast.BoolOp):
            parts = []
            for value in inner.values:
                parts.append((value, sure, None))
                known = value_truth(value)
                if known is isinstance(inner.op, ast.Or):
                    # It decides, and the rest never runs.
                    break
                sure = sure and known is not None
        elif isinstance(inner, ast.IfExp):
            runs = value_truth(inner.test)
            parts = [(inner.test, sure, None)]
            parts += [(inner.body, sure and runs is True, None)] if runs is not False else []
            parts += [(inner.orelse, sure and runs is False, None)] if runs is not True else []
        else:
            risks += isinstance(inner, (ast.Subscript, ast.BinOp))
            sure = sure and not isinstance(inner, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp))
            parts = [(child, sure, None) for child in ast.iter_child_nodes(inner)]
        stack.extend(reversed(parts))
    return calls


def stores(node, caught=False):
    """The (key, value, sure) triples of what one statement binds, attributes included: bindings with its names as keys, and
    "TestUser.test_a" for an attribute of a name, bound by an assignment, a del, a loop, a with, setattr or delattr. With caught
    an error in the statement may be caught, and the file goes on."""
    found = bindings(node)
    pairs = [(target, value, True) for target, value in assignments(node)]
    if isinstance(node, ast.Delete):
        pairs = [(target, "deleted", True) for whole in node.targets for target, _ in assigned(whole, None)]
    elif isinstance(node, (ast.For, ast.AsyncFor)):
        pairs = [(target, None, False) for target, _ in assigned(node.target, None)]
    elif isinstance(node, (ast.With, ast.AsyncWith)):
        wholes = [item.optional_vars for item in node.items if item.optional_vars is not None]
        pairs = [(target, None, False) for whole in wholes for target, _ in assigned(whole, None)]
    found.extend((dotted(target), value, sure) for target, value, sure in pairs if isinstance(target, ast.Attribute))
    if isinstance(node, ast.AugAssign) and (dotted(node.target) or "").endswith(".pytestmark"):
        # It adds to the marks there are.
        found = [item for item in found if item[0] != dotted(node.target)]
        found.append((dotted(node.target)[:-len("pytestmark")] + MARKED, node.value, True))
    called = []
    for call, sure in calls_in(node, caught):
        owner = dotted(call.args[0]) if call.args and not call.keywords else None
        if owner is None:
            continue
        if len(call.args) == 1:
            # pytest.mark.skip(test_a) marks the test it is given, whatever takes the result.
            called.append((owner + "." + MARKED, call.func, sure))
            continue
        setter = builtin_of(call)
        attribute = named_by(call.args[1])
        if setter is not None and attribute is not None and (setter[0], len(call.args)) in (("setattr", 3), ("delattr", 2)):
            value = call.args[2] if setter[0] == "setattr" else "deleted"
            called.append((owner + "." + attribute, value, sure and setter[1]))
    # The calls of a statement run before it binds anything.
    return called + [item for item in found if item[0] is not None]


def bindings(node):
    """The (name, value, sure) triples one statement binds, its body left out: value is the bound expression, the def or
    class itself, "deleted" for a del, or None when it is not known; sure is false for a binding that may not happen
    when the statement runs (a loop target, a walrus inside a larger expression, a match capture)."""
    if isinstance(node, (ast.Import, ast.ImportFrom)):
        return [(item.asname or item.name.split(".")[0], None, True) for item in node.names]
    found = []
    for target, value in assignments(node):
        key = (target.id, True) if isinstance(target, ast.Name) else namespace_key(target)
        if key is not None:
            found.append((key[0], value, key[1]))
    loose = []
    if isinstance(node, FUNCTIONS + (ast.ClassDef,)):
        found.append((node.name, node, True))
        # What the body of the class binds in the module (read_builtins).
        found.extend(getattr(node, "outer", ()))
    elif isinstance(node, ast.Delete):
        for whole in node.targets:
            for target, _ in assigned(whole, None):
                key = (target.id, True) if isinstance(target, ast.Name) else namespace_key(target)
                if key is not None:
                    found.append((key[0], "deleted", key[1]))
    elif isinstance(node, (ast.For, ast.AsyncFor)):
        loose = [node.target]
    elif isinstance(node, (ast.With, ast.AsyncWith)):
        loose = [item.optional_vars for item in node.items if item.optional_vars is not None]
    for whole in loose:
        found.extend((target.id, None, False) for target, _ in assigned(whole, None) if isinstance(target, ast.Name))
    # A handler that runs unbinds its name when it ends.
    found.extend((part.name, None, False) for part in getattr(node, "handlers", None) or () if part.name)
    alone = node.value if isinstance(node, ast.Expr) else None
    for field, value in ast.iter_fields(node):
        if field in BODY_FIELDS:
            continue
        for child in value if isinstance(value, list) else [value]:
            if isinstance(child, ast.AST):
                for inner in ast.walk(child):
                    if isinstance(inner, ast.NamedExpr) and inner is not alone:
                        found.append((inner.target.id, inner.value, False))
    for case in getattr(node, "cases", None) or ():
        for inner in ast.walk(case.pattern):
            for name in (getattr(inner, "name", None), getattr(inner, "rest", None)):
                if isinstance(name, str):
                    found.append((name, None, False))
    return found


def inner_blocks(node):
    """The statement lists of a statement that run in its own scope."""
    if isinstance(node, FUNCTIONS + (ast.ClassDef,)):
        return []
    blocks = [getattr(node, field, None) for field in ("body", "orelse", "finalbody")]
    blocks.extend(part.body for field in ("handlers", "cases") for part in getattr(node, field, None) or ())
    return [block for block in blocks if isinstance(block, list) and block]


class Names:
    """What the names of a scope are bound to, with the module's names behind a class's. Read once, on first use."""

    def __init__(self, body, outer=None):
        self.body = body
        self.outer = outer
        self.bound = None
        # For each name (place of the line, value, whether the line surely runs), in source order; and the names that a function
        # may bind.
        self.placed = {}
        self.loose = set()
        # The places of the lines that run unless entering a with or an error that is caught stops them.
        self.likely = set()
        self.kinds = {}
        # The (start, end) of each loop of the scope that is in no other, in source order.
        self.loops = []
        self.tidy = {}

    def own(self, name):
        """Every value the scope itself binds the name to, in source order, but for lines that never run."""
        if self.bound is None and self.read(True) and (self.own("__name__") or (self.outer and self.outer.own("__name__"))):
            # The file gives __name__ a value, so the lines under a test of it may run.
            self.read(False)
        return self.bound.get(name) or []

    def read(self, main):
        """Reads the scope; whether it left out lines that run only when the file is run as a program."""
        self.bound = {}
        self.placed = {}
        self.loose = set()
        self.likely = set()
        self.loops = []
        # The ids of the lists that += adds to a name.
        self.adds = set()
        self.ends = {}
        left = False
        # Each entry: a statement, whether it surely runs, whether it is likely, and whether an error in it may be caught.
        stack = [(node, True, True, False) for node in reversed(self.body)]
        while stack:
            node, plain, likely, caught = stack.pop()
            if likely and not plain:
                self.likely.add(place(node))
            if isinstance(node, (ast.For, ast.AsyncFor, ast.While)) and (not self.loops or place(node) >= self.loops[-1][1]):
                self.loops.append((place(node), (node.end_lineno, node.end_col_offset)))
            if not inner_blocks(node):
                # Before that place a statement has bound nothing.
                self.ends[place(node)] = (node.end_lineno, node.end_col_offset)
            # What the body of a class binds in the module is bound at the line in it (read_builtins).
            outer = len(getattr(node, "outer", ()))
            for i, (key, value, sure) in enumerate(bindings(node)):
                self.bound.setdefault(key, []).append(value)
                lines = self.placed.setdefault(key, [])
                where = place(value) if 0 < i <= outer and isinstance(value, ast.AST) else place(node)
                sure = plain and sure
                if isinstance(node, ast.AugAssign):
                    # marks += [...] keeps what there was.
                    sure = False
                    if isinstance(node.value, (ast.List, ast.Tuple)):
                        value = node.value
                        self.adds.add(id(value))
                lines.append((max(where, lines[-1][0]) if lines else where, value, sure))
            if self.outer is None and isinstance(node, FUNCTIONS + (ast.ClassDef,)):
                # A function may bind the module's names when it is called.
                for inner in ast.walk(node):
                    if isinstance(inner, ast.Global):
                        for key in inner.names:
                            self.bound.setdefault(key, []).append(None)
                            self.loose.add(key)
            left = left or (main and isinstance(node, ast.If) and is_main(node.test))
            for block, runs in reversed(live_blocks(node, main)):
                first = near = runs
                if isinstance(node, (ast.With, ast.AsyncWith)) or hasattr(node, "handlers"):
                    # As patch reads them.
                    first = starts(node, caught) if block is node.body else block is getattr(node, "finalbody", None)
                    near = first and not (block is node.body and may_stop(node))
                stack.extend(
                    (inner, plain and runs, likely and (near if i else first), caught or may_stop(node))
                    for i, inner in reversed(list(enumerate(block)))
                )
        return left

    def lines(self, name):
        """The (place, value, sure) of each line of the scope that binds the name."""
        self.own(name)
        return self.placed.get(name, [])

    def tidied(self, name):
        """The (place, value, sure) of the lines that bind a name, but for constants that may not be bound; their places; and for
        each line the one before its statement. Read once for each name."""
        if name not in self.tidy:
            lines = [line for line in self.lines(name) if line[2] or not isinstance(line[1], ast.Constant)]
            before = []
            for i, line in enumerate(lines):
                before.append(before[-1] if i and lines[i - 1][0] == line[0] else i - 1)
            self.tidy[name] = (lines, [line[0] for line in lines], before)
        return self.tidy[name]

    def above(self, name, node):
        """What the name may stand for where an expression runs, as the values it may have by then, the last one first: what the
        lines above bind, back to one that surely runs, what += adds to it below, and in a loop what the lines below in it bind. A
        binding of the statement that holds the expression comes later, unless it is a := in it. None is for an import, a del, and
        what is not looked at."""
        found = []
        at = place(node)
        scope = self
        while scope is not None:
            if scope.own(name):
                if name in scope.loose:
                    # A function may bind it at any time.
                    return found + [value if isinstance(value, ast.AST) else None for value in scope.own(name)[:MAX_HOPS]] + [None]
                lines, places, before = scope.tidied(name)
                last = bisect.bisect_left(places, at)
                loop = bisect.bisect_right(scope.loops, (at, (0, 0))) - 1
                wanted = []
                if loop >= 0 and at < scope.loops[loop][1]:
                    end = bisect.bisect_left(places, scope.loops[loop][1])
                    first = last if last == 0 or at >= scope.ends.get(places[last - 1], at) else before[last - 1] + 1
                    wanted = [(value, False) for _, value, _ in lines[first:min(end, first + MAX_HOPS + 1)]]
                for where, value, sure in lines[last:last + MAX_HOPS]:
                    if sure:
                        break
                    if id(value) in scope.adds:
                        # The list the expression gave away grows too.
                        wanted.append((value, False))
                i = last - 1
                while i >= 0 or wanted:
                    if wanted:
                        value, sure = wanted.pop()
                    else:
                        where, value, sure = lines[i]
                        if sure and at < scope.ends.get(where, at):
                            i = before[i]
                            continue
                        i -= 1
                    if len(found) >= MAX_HOPS:
                        return found + [None]
                    if not isinstance(value, ast.Constant):
                        found.append(value if isinstance(value, ast.AST) else None)
                    if sure:
                        return found
            scope = scope.outer
        return found

    def values(self, name):
        return self.own(name) or (self.outer.values(name) if self.outer is not None else [])


def truth(node, hops=0):
    """Whether a literal expression is true or false; None when it holds anything else. A name or a call is never read
    here: what it stands for may change before the line runs."""
    if hops > MAX_HOPS:
        return None
    hops += 1
    if isinstance(node, ast.Constant):
        return bool(node.value)
    if isinstance(node, FUNCTIONS + (ast.ClassDef,)):
        # A decorator may put anything in its place, and a metaclass may make a class false.
        return None if node.decorator_list or getattr(node, "keywords", None) else True
    if isinstance(node, ast.Lambda):
        return True
    if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
        if any(not isinstance(item, ast.Starred) for item in node.elts):
            return True
        return None if node.elts else False
    if isinstance(node, ast.Dict):
        if any(key is not None for key in node.keys):
            return True
        return None if node.keys else False
    if isinstance(node, ast.NamedExpr):
        return truth(node.value, hops)
    if isinstance(node, ast.UnaryOp):
        inner = truth(node.operand, hops)
        if isinstance(node.op, ast.Not):
            return None if inner is None else not inner
        return None if isinstance(node.op, ast.Invert) else inner
    if isinstance(node, ast.BoolOp):
        parts = [truth(value, hops) for value in node.values]
        decides = isinstance(node.op, ast.Or)
        if decides in parts:
            return decides
        return None if None in parts else not decides
    if isinstance(node, ast.IfExp):
        test = truth(node.test, hops)
        return None if test is None else truth(node.body if test else node.orelse, hops)
    return None


def once(value, name, read):
    """read(value), worked out once: one long value may be bound to thousands of targets (a = b = ... = value)."""
    if not hasattr(value, name):
        setattr(value, name, read(value))
    return getattr(value, name)


def value_truth(value):
    """truth of a bound value, read once."""
    return once(value, "known_truth", truth)


def test_effect(value, names, hops=0):
    """What binding __test__ to this value does to collection: "on", "off", or "maybe" when that is not known. A name is
    read only to say "off", when nothing but false values are bound to it and no star import may bind it too: that it is
    true cannot be told."""
    if value is None or value == "deleted" or hops > MAX_HOPS:
        return "maybe"
    known = value_truth(value)
    if known is not None:
        return "on" if known else "off"
    kind = "maybe"
    if isinstance(value, ast.Call) and isinstance(value.func, ast.Name) and value.func.id in EMPTY_CALLS:
        if not value.keywords and not names.values(value.func.id):
            if not value.args:
                kind = "off"
            elif value.func.id == "bool" and len(value.args) == 1:
                kind = test_effect(value.args[0], names, hops + 1)
    elif isinstance(value, ast.Name):
        while names.outer is not None and not names.own(value.id):
            names = names.outer
        if value.id not in names.kinds:
            # Not known while it is being read, and read once, so names that name each other cost no more than their number.
            names.kinds[value.id] = "maybe"
            bound = names.values(value.id)
            if bound and not names.own("*") and all(test_effect(item, names, hops + 1) == "off" for item in bound):
                names.kinds[value.id] = "off"
        kind = names.kinds[value.id]
    return "off" if kind == "off" else "maybe"


def constructor_effect(value, names):
    """What binding __init__ or __new__ to this value in a class does to collection: anything but object's own stops it."""
    if isinstance(value, ast.AST):
        if value_truth(value) is False:
            return "on"
        if dotted(value) in ("object.__init__", "object.__new__") and not names.values("object"):
            return "on"
    return "off"


def stronger(first, second):
    """Of two states the one that says more against collection, the first when they say the same."""
    order = {"on": 0, "maybe": 1, "off": 2}
    if second is None or (first is not None and order[first[0]] >= order[second[0]]):
        return first
    return second


def stronger_kind(first, second):
    """Of two answers "off", "maybe" and None the one that says more."""
    return "off" if "off" in (first, second) else first or second


def weakened(state):
    return ("maybe", state[1]) if state is not None and state[0] == "off" else state


def catches_all(case):
    return case.guard is None and type(case.pattern).__name__ == "MatchAs" and case.pattern.pattern is None


def flow(statements, name, effect, names, hops=0):
    """What a statement list leaves the name bound to: None when it does not say, ON, or ("off", line) or ("maybe", line)
    for a binding that takes the scope out of collection, always or perhaps. Only a plain statement of the scope's own
    list (hops 0) can turn collection back on or undo an earlier line: one inside a try, with, loop, if or match, or in
    a larger expression, may never run. Such a block still turns it off, perhaps only when its condition is not known."""
    state = None
    for node in statements:
        for key, value, sure in bindings(node):
            if key != name:
                continue
            plain = sure and hops == 0
            if value == "deleted":
                state = None if plain else state
                continue
            kind = effect(value, names)
            if kind == "on":
                state = ON if plain else state
            else:
                found = (kind if sure else "maybe", node.lineno)
                state = found if plain else stronger(state, found)
        if not inner_blocks(node):
            continue
        if hops > MAX_HOPS:
            for inner in ast.walk(node):
                if inner is not node and isinstance(inner, ast.stmt) and any(key == name for key, _, _ in bindings(inner)):
                    state = stronger(state, ("maybe", inner.lineno))
                    break
            continue

        def within(block):
            return flow(block, name, effect, names, hops + 1)

        kind = type(node).__name__
        if kind == "If":
            runs = truth(node.test)
            if runs is None:
                body, other = within(node.body), within(node.orelse)
                both = body is not None and other is not None and body[0] == other[0] == "off"
                state = stronger(state, body if both else stronger(weakened(body), weakened(other)))
            else:
                state = stronger(state, within(node.body if runs else node.orelse))
        elif kind in ("While", "For", "AsyncFor"):
            runs = truth(node.test if kind == "While" else node.iter)
            if runs is not False:
                state = stronger(state, within(node.body) if runs else weakened(within(node.body)))
            state = stronger(state, weakened(within(node.orelse)) if runs is not False else within(node.orelse))
        elif kind == "Match":
            only = len(node.cases) == 1 and catches_all(node.cases[0])
            for case in node.cases:
                state = stronger(state, within(case.body) if only else weakened(within(case.body)))
        else:
            for field in ("body", "orelse", "finalbody"):
                state = stronger(state, within(getattr(node, field, None) or ()))
            for handler in getattr(node, "handlers", None) or ():
                state = stronger(state, weakened(within(handler.body)))
    return state


def may_stop(node):
    """Whether the body of a with or a try may end early and the file go on: after an error that is caught."""
    return bool(getattr(node, "handlers", None)) or isinstance(node, (ast.With, ast.AsyncWith))


def starts(node, caught):
    """Whether the first line of the body of a with or a try runs: entering a with may fail, and caught says that something
    around it may catch that."""
    return not (caught and isinstance(node, (ast.With, ast.AsyncWith)))


def is_main(test):
    """Whether a test asks if the file is run as a program, which it is not when pytest imports it."""
    if not isinstance(test, ast.Compare) or dotted(test.left) != "__name__" or len(test.ops) != 1:
        return False
    asked = test.comparators[0]
    return isinstance(test.ops[0], ast.Eq) and is_string(asked) and asked.value == "__main__"


def settle(statements, effect, branch, renews, hops=0, caught=False):
    """What a statement list leaves each key of stores at: ON, or a state as flow gives. effect(key, value, plain) says what one
    store does: "on", "off", "maybe", or None when it says nothing. Read once for all keys. As in flow, only a plain statement
    of the list itself can undo an earlier one. branch(test) gives the truth of an if test, renews(key, value) what is
    left of the marks of a test that gets another list of them; caught says that something around the list may catch an error in it."""
    states = {}
    # The keys of states that say something of an attribute, by the name they start with.
    held = {}
    # The strongest state each list of marks ever had: a name may have kept it.
    ever = {}
    for node in statements:
        for key, value, sure in stores(node, caught):
            plain = sure and hops == 0
            owner, _, last = key.partition(".")
            if plain and not last and isinstance(value, FUNCTIONS + (ast.ClassDef,)):
                # A new def or class has nothing of what was set on the one before.
                for old in held.pop(owner, ()):
                    states.pop(old, None)
            adds = key.endswith("." + MARKED)
            if plain and key.endswith(".pytestmark"):
                # Another list takes the place of the marks put on the test before, unless it is made from them.
                beside = key[:-len("pytestmark")] + MARKED
                left = renews(key, value)
                adds = left != "none"
                if left == "kept" and stronger(ever.get(key), ever.get(beside)) is not None:
                    states[key] = stronger(states.get(key), weakened(stronger(ever.get(key), ever.get(beside))))
                for old in (beside, key) if left in ("none", "some") else ():
                    if old in states:
                        states[old] = weakened(states[old]) if adds else ON
            kind = effect(key, value, plain)
            if last and kind is not None:
                held.setdefault(owner, set()).add(key)
            if kind == "on":
                if plain:
                    states[key] = ON
            elif kind is not None:
                found = (kind if sure else "maybe", node.lineno)
                if key.rpartition(".")[2].startswith("test") and isinstance(value, ast.expr):
                    # test_a = skipIf(...)(test_a) is made from the test as it was.
                    parts = once(value, "known_parts", parts_of)
                    adds = parts is not None and key in parts[0]
                # A mark beside others takes none of them away.
                states[key] = found if plain and not adds else stronger(states.get(key), found)
                if adds or key.endswith(".pytestmark"):
                    ever[key] = stronger(ever.get(key), found)
        if not inner_blocks(node):
            continue
        if hops > MAX_HOPS:
            for inner in ast.walk(node):
                if inner is not node and isinstance(inner, ast.stmt):
                    for key, value, _ in stores(inner):
                        if effect(key, value, False) not in (None, "on"):
                            states[key] = stronger(states.get(key), ("maybe", inner.lineno))
            continue
        kind = type(node).__name__
        parts = []
        if kind == "If":
            runs = branch(node.test)
            if runs is not False:
                parts.append((node.body, runs is True))
            if runs is not True:
                parts.append((node.orelse, runs is False))
        elif kind in ("While", "For", "AsyncFor", "Match"):
            parts = [(block, False) for block in inner_blocks(node)]
        else:
            parts = [(node.body[:1], starts(node, caught)), (node.body[1:], not may_stop(node))]
            # An else runs only when nothing was caught.
            parts.append((getattr(node, "orelse", None) or (), not may_stop(node)))
            parts.append((getattr(node, "finalbody", None) or (), True))
            parts.extend((handler.body, False) for handler in getattr(node, "handlers", None) or ())
        for block, runs in parts:
            for key, state in settle(block, effect, branch, renews, hops + 1, caught or may_stop(node)).items():
                states[key] = stronger(states.get(key), state if runs else weakened(state))
                if "." in key:
                    held.setdefault(key.partition(".")[0], set()).add(key)
    return states


# The most nodes read of a value bound to a test. One with more is not known.
MAX_VALUE_NODES = 500


def parts_of(value):
    """The dotted names an expression holds, up to four parts of each, and whether it holds a call; None for a long one."""
    names = set()
    call = False
    stack = [value]
    left = MAX_VALUE_NODES
    while stack:
        node = stack.pop()
        left -= 1
        attributes = []
        while isinstance(node, ast.Attribute):
            attributes.append(node.attr)
            node = node.value
            left -= 1
        if left < 0:
            return None
        if isinstance(node, ast.Name):
            name = node.id
            names.add(name)
            for attribute in attributes[:-4:-1]:
                name += "." + attribute
                names.add(name)
            continue
        call = call or isinstance(node, ast.Call)
        stack.extend(ast.iter_child_nodes(node))
    return (names, call)


def chain_of(value):
    """The calls an expression goes through that are each given one thing, the next call or in the end a name, and that name."""
    calls = []
    while True:
        if isinstance(value, ast.Call) and len(value.args) == 1:
            calls.append(value)
            value = value.args[0]
        elif isinstance(value, ast.NamedExpr):
            value = value.value
        elif isinstance(value, ast.IfExp) and value_truth(value.test) is not None:
            value = value.body if value_truth(value.test) else value.orelse
        else:
            return calls, dotted(value)


def calls_with_one(value):
    """The calls in an expression that are given one name and nothing else, by that name, the first few of each."""
    made = {}
    left = MAX_VALUE_NODES
    for node in ast.walk(value):
        left -= 1
        if left < 0:
            break
        name = dotted(node.args[0]) if isinstance(node, ast.Call) and len(node.args) == 1 else None
        if name is not None and len(made.setdefault(name, [])) < MAX_HOPS:
            made[name].append(node)
    return made


def replaced(value, key):
    """What binding a test's name to another value does to the test: "off", "maybe" when a call or an import may still give
    it, None when the value is made from the test."""
    if value == "deleted":
        return "off"
    if not isinstance(value, ast.AST):
        return "maybe"
    if isinstance(value, FUNCTIONS + (ast.ClassDef,)):
        return "off"
    parts = once(value, "known_parts", parts_of)
    if parts is None:
        return "maybe"
    if key in parts[0]:
        # test_a = slow(test_a): the test may still run.
        return None
    return "maybe" if parts[1] else "off"


# Methods of unittest.TestCase that run its tests.
CASE_RUNNERS = ("run", "__call__")


def run_effect(value, names):
    """What a run or a __call__ of a unittest.TestCase does to its tests: "off" when it runs nothing, "maybe" when it hands
    itself or the result to something else, "on" when it goes on to the one it replaces or is not read."""
    if isinstance(value, ast.Name):
        # run = noop
        values = names.values(value.id)
        value = values[0] if len(values) == 1 else value
    if not isinstance(value, FUNCTIONS + (ast.Lambda,)) or getattr(value, "decorator_list", None):
        return "on"
    return once(value, "known_run", read_run)


# The most rounds in which passes_run follows names of a function.
MAX_WAYS = 6


def passes_run(value, classes):
    """Whether a __call__ of a unittest.TestCase may run its tests without the run of the class, as super().run(result) does:
    it takes run or debug from super(), from a class of the file (classes) or from one that is named as a TestCase."""
    if not isinstance(value, FUNCTIONS + (ast.Lambda,)):
        return not (isinstance(value, ast.AST) and (dotted(value) or "").endswith(".__call__"))
    given = getattr(value.args, "posonlyargs", []) + value.args.args
    own = given[0].arg if given else None
    # Parents before their children.
    nodes = list(ast.walk(value))
    ways = {"super", "type"}
    for _ in range(MAX_WAYS):
        leads = set()
        for inner in reversed(nodes):
            if isinstance(inner, ast.Name):
                found = inner.id in ways or inner.id in classes or inner.id.endswith("TestCase")
            else:
                found = isinstance(inner, ast.Attribute) and (inner.attr.endswith("TestCase") or inner.attr == "__class__")
            if found or any(id(child) in leads for child in ast.iter_child_nodes(inner)):
                leads.add(id(inner))
        # base = super()
        more = {
            target.id for inner in nodes if isinstance(inner, (ast.Assign, ast.AnnAssign, ast.NamedExpr))
            if inner.value is not None and id(inner.value) in leads
            for target in (inner.targets if isinstance(inner, ast.Assign) else [inner.target]) if isinstance(target, ast.Name)
        }
        if more <= ways:
            break
        ways |= more
    else:
        # Too many names to follow.
        return True
    for inner in nodes:
        if isinstance(inner, ast.Attribute) and inner.attr in ("run", "debug"):
            at, name = inner.value, inner.attr
        elif isinstance(inner, ast.Call) and dotted(inner.func) == "getattr" and len(inner.args) > 1:
            at, name = inner.args[0], inner.args[1].value if is_string(inner.args[1]) else None
            if name not in ("run", "debug", None):
                continue
        else:
            continue
        # self.run is the run of the class; self.debug is not, and a name that is not known may be a test.
        if id(at) in leads or (name != "run" and isinstance(at, ast.Name) and at.id == own):
            return True
    return False


def handed_names(nodes, given):
    """The names in a function that stand for one of the given ones, and those bound to a value made from one, as args is by
    args = (self, result); what a call answers is not. Then the ids of the nodes that hold one outside a call; None when it takes
    too many rounds."""
    same = set(given)
    made = set(given)
    for _ in range(MAX_WAYS):
        holds = set()
        for inner in reversed(nodes):
            if isinstance(inner, ast.Name):
                found = inner.id in made
            else:
                found = not isinstance(inner, (ast.Call, ast.Lambda)) and any(id(child) in holds for child in ast.iter_child_nodes(inner))
            if found:
                holds.add(id(inner))
        size = len(same) + len(made)
        for inner in nodes:
            loops = isinstance(inner, (ast.For, ast.AsyncFor, ast.comprehension))
            value = inner.iter if loops else getattr(inner, "value", None)
            if not loops and not isinstance(inner, (ast.Assign, ast.AnnAssign, ast.AugAssign, ast.NamedExpr)) or id(value) not in holds:
                continue
            for target in inner.targets if isinstance(inner, ast.Assign) else [inner.target]:
                for part, whole in assigned(target, value):
                    while isinstance(part, (ast.Attribute, ast.Subscript)):
                        # box["test"] = self
                        part = part.value
                        whole = inner
                    if isinstance(part, ast.Name):
                        made.add(part.id)
                        # self, *rest = args
                        if isinstance(whole if whole is not None else value, ast.Name):
                            same.add(part.id)
        if len(same) + len(made) == size:
            return same, made, holds
    return None


def read_run(function):
    args = function.args
    given = {arg.arg for arg in getattr(args, "posonlyargs", []) + args.args + args.kwonlyargs + [args.vararg, args.kwarg] if arg}
    known = handed_names(list(ast.walk(function)), given)
    if known is None:
        return "maybe"
    same, made, holds = known
    handed = False
    stack = [(child, False) for child in ast.iter_child_nodes(function)]
    while stack:
        inner, called = stack.pop()
        # logging.debug("...") and subprocess.run([...]) run no test: it goes on through the test, a TestCase, or a run that is
        # given the test or the result.
        if isinstance(inner, ast.Attribute) and inner.attr in CASE_RUNNERS + ("debug",):
            last = inner.value.attr if isinstance(inner.value, ast.Attribute) else getattr(inner.value, "id", "")
            if last.endswith("TestCase") or (isinstance(inner.value, ast.Name) and last in same):
                return "on"
        if isinstance(inner, ast.Call) and isinstance(inner.func, ast.Attribute) and inner.func.attr in CASE_RUNNERS:
            if any(id(arg) in holds for arg in inner.args + inner.keywords):
                return "on"
        if isinstance(inner, ast.Name):
            if inner.id in ("super", "getattr"):
                return "on"
            handed = handed or (called and inner.id in made)
        called = called or isinstance(inner, ast.Call)
        stack.extend((child, called) for child in ast.iter_child_nodes(inner))
    return "maybe" if handed else "off"


def answers_later(function):
    """Whether calling a function gives a coroutine or a generator, whatever its body returns."""
    if isinstance(function, ast.AsyncFunctionDef):
        return True
    stack = list(function.body)
    while stack:
        node = stack.pop()
        if isinstance(node, (ast.Yield, ast.YieldFrom)):
            return True
        if not isinstance(node, FUNCTIONS + (ast.Lambda, ast.ClassDef)):
            stack.extend(ast.iter_child_nodes(node))
    return False


def getattr_effect(value, names):
    """What a module __getattr__ answers when pytest asks the module for __test__."""
    if isinstance(value, ast.Lambda):
        known = value_truth(value.body)
        return "maybe" if known is None else "on" if known else "off"
    if not isinstance(value, FUNCTIONS) or value.decorator_list or answers_later(value):
        return "maybe"
    first = next((line for line in value.body if not (isinstance(line, ast.Expr) and is_string(line.value))), None)
    if isinstance(first, ast.If) and isinstance(first.body[0], ast.Return) and value.args.args:
        # if name == "__test__": return False
        test = first.test
        if isinstance(test, ast.Compare) and len(test.ops) == 1 and dotted(test.left) == value.args.args[0].arg:
            asked = test.comparators[0]
            if isinstance(test.ops[0], ast.Eq) and is_string(asked) and asked.value == "__test__":
                answer = first.body[0].value
                known = False if answer is None else value_truth(answer)
                return "maybe" if known is None else "on" if known else "off"
    nodes = list(ast.walk(value))
    raises = any(isinstance(inner, ast.Raise) for inner in nodes)
    values = [inner.value for inner in nodes if isinstance(inner, ast.Return)]
    named = any(is_string(inner) and inner.value == "__test__" for inner in nodes)
    if raises and not named and not any(value is None or value_truth(value) is False for value in values):
        # It answers for names of its own and raises for the rest.
        return "on"
    if raises or len(value.body) > 1 or len(values) > 1:
        return "maybe"
    known = value_truth(values[0]) if values and values[0] is not None else False
    return "maybe" if known is None else "on" if known else "off"


class Collection:
    """What the module and the classes of one file do to their own collection, read from their statements only."""

    def __init__(self, tree, aliases):
        self.names = Names(tree.body)
        self.aliases = aliases
        self.module = flow(tree.body, "__test__", test_effect, self.names)
        if self.module is None:
            self.module = flow(tree.body, "__getattr__", getattr_effect, self.names)
            rest = tree.body
            for i, node in enumerate(tree.body):
                if any(key == "__test__" and value == "deleted" and sure for key, value, sure in bindings(node)):
                    rest = tree.body[i + 1:]
            if any(value != "deleted" and test_effect(value, self.names) != "off" for value in Names(rest, self.names).own("__test__")):
                # A line that may run binds the name, and the module is then not asked.
                self.module = weakened(self.module)
        removed, perhaps = removals(tree.body, self.names)
        self.removed = set(removed)
        # The last def or class of each name at the top of the file, and what later lines do to it from outside.
        self.tops = {
            node.name: node for node in tree.body
            if isinstance(node, FUNCTIONS + (ast.ClassDef,)) and len(node.name) <= MAX_NAME
        }
        self.later = {}
        self.outside = settle(tree.body, self.outside_effect, self.branch, lambda key, value: self.renews(key, value, self.names))
        for name, node in self.tops.items():
            self.note(node, [self.outside.get(name + end) for end in KEY_ENDS])
            if isinstance(node, ast.ClassDef):
                for inner in node.body:
                    if isinstance(inner, FUNCTIONS) and inner.name.startswith("test"):
                        self.note(inner, [self.outside.get(name + "." + inner.name + end) for end in KEY_ENDS])
        self.gone = set(removed) | {key for key, state in perhaps.items() if state[0] == "off"}
        self.stands = {}
        self.places = {}
        self.histories = {}
        self.nested = 0
        self.picks = {}
        self.mains = {}
        self.stood = {}
        # What later lines at the top of the file set on a class: its __test__, a constructor or a runner, as (value, line, how)
        # in order by the id of the class, with how "plain", "sure" (in a block that runs) or "perhaps", and its moment.
        self.patched = {}
        self.patch(tree.body, True)
        self.replaced = {}
        for key, state in self.outside.items():
            owner, _, name = key.rpartition(".")
            if name.startswith("test") and state is not ON:
                self.replaced.setdefault(owner, set()).add(name)
        # The names that may stand for a TestCase or a class of the file.
        self.classes = {name for name, node in self.tops.items() if isinstance(node, ast.ClassDef)}
        self.classes.update(name for name, target in aliases.items() if target.endswith("TestCase"))
        self.names.own("")
        for name, lines in self.names.placed.items():
            for _, value, _ in lines:
                given = value.attr if isinstance(value, ast.Attribute) else value.id if isinstance(value, ast.Name) else ""
                if given.endswith("TestCase") or given in self.classes:
                    self.classes.add(name)
        self.passing = {}
        self.reached = {}
        self.turning = {}
        self.metas = {}
        self.cases = {}
        self.offs = {}
        self.orders = {}
        self.elsewhere = {}
        self.known = {}
        self.states = {}
        self.runners = {}
        self.children = {}
        tops = [node for node in tree.body if isinstance(node, ast.ClassDef)]
        for node in tops:
            for parent in self.parents(node)[0] + self.parents(node)[3]:
                self.children.setdefault(id(parent), []).append(node)

    def branch(self, test):
        """The truth of an if test as pytest imports the file."""
        return False if is_main(test) and not self.names.own("__name__") else value_truth(test)

    def patch(self, statements, sure, hops=0, caught=False):
        """Collects what the lines of a list set on the classes of the file (patched)."""
        for node in statements:
            bound = {id(value) for _, value in assignments(node)}
            for key, value, certain in stores(node, caught):
                owner, _, name = key.rpartition(".")
                if isinstance(value, ast.AST) and once(value, "known_dotted", dotted) == key:
                    # Set to itself.
                    continue
                if owner and "." not in owner and (name == "__test__" or name in CONSTRUCTORS + CASE_RUNNERS):
                    # The class the name stands for at this line, or each of those it may stand for.
                    first, others = self.stand(ast.Name(id=owner), node)[:2]
                    found = ([first] if first is not None else []) + others
                    near = len(found) == 1 or self.follow(ast.Name(id=owner), node)[2]
                    when = moment(node, value, id(value) not in bound and not isinstance(node, ast.Delete))
                    for one in found:
                        # The likely class is only a base where the name does stand for it here.
                        how = "perhaps" if not (sure and certain and near and one is found[0]) else "sure" if hops else "plain"
                        self.patched.setdefault((id(one), name), []).append((value, node.lineno, how, when))
            if hops > MAX_HOPS or isinstance(node, FUNCTIONS + (ast.ClassDef,)):
                continue
            if isinstance(node, ast.If):
                runs = self.branch(node.test)
                blocks = [(node.body, runs is True)] if runs is not False else []
                blocks += [(node.orelse, runs is False)] if runs is not True else []
            elif isinstance(node, (ast.With, ast.AsyncWith)) or hasattr(node, "handlers"):
                blocks = [(node.body[:1], starts(node, caught)), (node.body[1:], not may_stop(node))]
                last = getattr(node, "finalbody", None)
                blocks += [(block, block is last) for block, _ in live_blocks(node) if block is not node.body]
            else:
                blocks = live_blocks(node)
            for block, runs in blocks:
                self.patch(block, sure and runs, hops + 1, caught or may_stop(node))

    def base_elsewhere(self, node):
        """Whether a class has a base that is neither of this file nor one known to say nothing about __test__."""
        if id(node) not in self.elsewhere:
            found = False
            for base in node.bases:
                name = dotted(base.value if isinstance(base, ast.Subscript) else base)
                if self.local(base, node) is None and name not in BUILT_BASES + ("object",):
                    found = found or canonical(name, PLAIN_BASES[1:] + TEST_CASES, self.aliases) is None
            self.elsewhere[id(node)] = found
        return self.elsewhere[id(node)]

    def patched_state(self, node, name, effect, state):
        """The state the body of a class leaves a name at, after what later lines set on the class."""
        # What a value that cannot be read never makes less of: the body, or a plain line that says more surely what is set.
        kept = state
        # The strongest state it ever had.
        ever = state
        # The lines that set it, and what it was before each.
        lines = []
        past = []
        self.histories[(id(node), name)] = (lines, past)
        for value, line, how, where in self.patched.get((id(node), name), ()):
            if not lines or where > lines[-1]:
                lines.append(where)
                past.append(state)
            ever = stronger(ever, state)
            saved = self.saved(value, node, name, where)
            if saved == "unknown":
                # What a getattr of the file answers may be any of them.
                had = stronger(ever, self.given(node, name, effect, where))
                if had is not None and had is not ON:
                    state = kept = weakened(had) if how != "perhaps" else stronger(state, weakened(had))
                continue
            if saved is not None:
                # Base.run = kept, below kept = Base.run: what it was at that line comes back.
                if how != "perhaps":
                    before = bisect.bisect_left(lines, saved)
                    state = past[before] if before < len(past) else state
                    if state is None:
                        # The name kept what a base gave the class.
                        state = self.given(node, name, effect, saved)
                    kept = state
                continue
            if value == "deleted":
                # The class gets the value of its bases back, which one from another file does not show.
                if how == "plain":
                    known = state is None or not self.base_elsewhere(node)
                    state = None if known else ("maybe", line if state is ON else state[1])
                    kept = state
                continue
            kind = effect(value, self.names)
            if kind == "on":
                if how == "plain":
                    state = kept = ON
                continue
            found = ("maybe" if how == "perhaps" else kind, line)
            if how == "plain":
                # It takes the place of what the lines before it set.
                state = found if kind == "off" else stronger(kept, found)
            else:
                state = stronger(state, found)
        return state

    def saved(self, value, node, name, where):
        """The moment this attribute of the class was read for the name that value is at another moment, "unknown" when it was with a
        getattr that the file may bind, else None."""
        lines = self.names.lines(value.id) if isinstance(value, ast.Name) and value.id not in self.names.loose else ()
        if not lines:
            return None
        if value.id not in self.places:
            self.places[value.id] = [line[0] for line in lines]
        last = bisect.bisect_left(self.places[value.id], where[:2])
        at, kept, sure = lines[last - 1] if last else (None, None, False)
        if not sure:
            return None
        if isinstance(kept, ast.Attribute):
            owner, attribute = kept.value, kept.attr
        elif isinstance(kept, ast.Call) and dotted(kept.func) == "getattr" and len(kept.args) == 2:
            owner, attribute = kept.args[0], named_by(kept.args[1])
            if attribute == name and self.names.above("getattr", kept):
                return "unknown" if self.local(owner, at) is node else None
        else:
            return None
        return at + (0,) + place(kept) if attribute == name and self.local(owner, at) is node else None

    def given(self, node, name, effect, where):
        """The state of an attribute that a class had from its bases at a moment; None when it does not say."""
        family = self.family(node)
        if family is None or self.nested > MAX_HOPS:
            return ("maybe", node.lineno)
        self.nested += 1
        states = []
        for at in family[1:]:
            state = self.state(at, name, effect)
            lines, past = self.histories.get((id(at), name), ((), ()))
            before = bisect.bisect_left(lines, where)
            states.append(past[before] if before < len(past) else state)
        self.nested -= 1
        states = [state for state in states if state is not None]
        found = None
        for state in states:
            found = stronger(found, state)
        guessed = any(self.parents(at)[3] for at in family)
        if found is None or found is ON:
            # What it kept was there before any line of this file changed it.
            return None if guessed or any(self.base_elsewhere(at) for at in family) else ON
        single = all(len(self.parents(at)[0]) < 2 for at in family)
        if not guessed and (all(state[0] == "off" for state in states) or (single and states[0] is not ON)):
            return states[0]
        return ON if single and not guessed else weakened(found)

    def note(self, node, states):
        """Keeps what later lines do to a test or a class."""
        for state in states:
            if state is not None and state is not ON:
                self.later[id(node)] = stronger(self.later.get(id(node)), state)

    def outside_effect(self, key, value, plain):
        """What a line at the top of the file does to a test, a test class or one of its tests (settle)."""
        parts = key.split(".")
        top = self.tops.get(parts[0])
        if top is None:
            return None
        last = parts[-1]
        if len(parts) == 1:
            if value is top or (plain and (isinstance(value, FUNCTIONS + (ast.ClassDef,)) or value == "deleted")):
                # The def itself; a later one, or a del, is read by removals.
                return "on"
            tested = isinstance(top, ast.ClassDef) or top.name.startswith("test")
            return self.rebound(value, key, self.names) if tested else None
        if last == "__test__":
            if isinstance(top, ast.ClassDef) and len(parts) == 2:
                # Read with the body of the class (state).
                return None
            if plain and isinstance(value, ast.AST) and is_false(value):
                # On a def of the file, "test_a.__test__ = False" is a skip already (removals).
                return "on" if len(parts) == 2 and id(top) in self.removed else "off"
            return "on" if value == "deleted" else test_effect(value, self.names)
        if last == MARKED and not (len(parts) == 2 and isinstance(top, ast.ClassDef)) and self.wraps(value, self.names):
            return None
        kind = self.attribute_effect(last, value, key, self.names)
        if kind is not None:
            return kind
        if len(parts) == 2 and isinstance(top, ast.ClassDef) and last.startswith("test"):
            return self.rebound(value, key, self.names)
        return None

    def attribute_effect(self, last, value, key, names):
        """What setting an attribute of a test does to it, its __test__ left out."""
        if last in ("pytestmark", MARKED):
            state = self.marks(value, names)
            # Only a list of marks that are all known surely takes the place of the first one.
            return state or ("on" if last == "pytestmark" and self.renews(key, value, names) == "none" else None)
        if last == "__unittest_skip__":
            kind = "off" if value == "deleted" else test_effect(value, names)
            return {"on": "off", "off": "on", "maybe": "maybe"}[kind]
        return replaced(value, key) if last == "__code__" else None

    def marks(self, value, names):
        """The state of a test with these marks: one, a list of them, or a name of either."""
        mods = self.read_marks(value, names)[0] if isinstance(value, ast.AST) else ()
        return "off" if "skip" in mods else "maybe" if "skipIf" in mods else None

    def wraps(self, value, names, hops=0):
        """Whether a mark is one of unittest, which leaves the function it is given as it is and returns another."""
        value = value.func if isinstance(value, ast.Call) else value
        if hasattr(value, "known_wraps"):
            return value.known_wraps
        # Not known while it is being read, as in read_marks.
        value.known_wraps = False
        head, dot, rest = (dotted(value) or "").partition(".")
        ours = (self.aliases.get(head, head) + dot + rest).startswith("unittest.")
        # The file may give the name another value above the mark.
        found = names.above(head, value) if isinstance(value, ast.Name) and hops <= MAX_HOPS else ()
        value.known_wraps = all(ours if one is None else self.wraps(one, names, hops + 1) for one in found) if found else ours
        return value.known_wraps

    def read_marks(self, value, names, hops=0):
        """The skip modifiers of a mark or a list of marks, names followed, and whether every mark in it is known."""
        if hasattr(value, "known_marks"):
            return value.known_marks
        # Not known while it is being read: a name may lead back to itself.
        value.known_marks = ((), False)
        called = dotted(value.func if isinstance(value, ast.Call) else value) or ""
        head, dot, rest = called.partition(".")
        mods = decorator_modifiers([value], self.aliases)
        # A name that the file binds above the mark is read by what it is bound to there.
        bound = names.above(head, value) if head and not dot and hops <= MAX_HOPS else ()
        if any(one is not None for one in bound):
            # Whether the import of the name gives a mark that skips.
            named = bool(mods)
            parts = [(mods, False) if one is None else self.read_marks(one, names, hops + 1) for one in bound]
            skips = ["skip" in part[0] for part in parts]
            mods = ("skip",) if all(skips) else ("skipIf",) if any(skips) or any("skipIf" in part[0] for part in parts) else ()
            known = all(part[1] or part[0] for part in parts)
            if not mods and not known and (named or any(
                "skip" in part[0] or "skipIf" in part[0]
                for one in names.values(head)[:MAX_HOPS] if isinstance(one, ast.AST) for part in [self.read_marks(one, names, hops + 1)]
            )):
                # skip = partial(skip, "slow"): what cannot be read may still be the mark that the name also stands for.
                mods = ("skipIf",)
            value.known_marks = (mods, all(part[1] for part in parts))
            return value.known_marks
        called = self.aliases.get(head, head) + dot + rest
        # xfail(run=False) and an empty parametrize run nothing either.
        known = called.startswith("pytest.mark.") and called not in ("pytest.mark.xfail", "pytest.mark.parametrize")
        if not mods and not known and hops <= MAX_HOPS:
            if isinstance(value, (ast.List, ast.Tuple)):
                parts = [self.read_marks(item, names, hops + 1) for item in value.elts]
            elif isinstance(value, ast.Starred):
                parts = [self.read_marks(value.value, names, hops + 1)]
            elif isinstance(value, ast.BinOp):
                parts = [self.read_marks(side, names, hops + 1) for side in (value.left, value.right)]
            else:
                parts = None
            if parts is not None:
                mods = [mod for part in parts for mod in part[0]]
                known = all(part[1] for part in parts)
        value.known_marks = (tuple(sorted(set(mods))), known)
        return value.known_marks

    def renews(self, key, value, names):
        """What is left of the marks of a test when its pytestmark is set to this value: "none" for a list of marks that are all
        known, "all" when the list is made from the one it had, "kept" when it is through a name that kept one, else "some"."""
        if value == "deleted":
            return "none"
        if not isinstance(value, ast.AST):
            return "some"
        if self.read_marks(value, names)[1]:
            return "none"
        if not hasattr(value, "known_names"):
            # Every name the value is made from, the names it goes through too.
            found = set()
            queue = [value]
            seen = {id(value)}
            for item in queue:
                parts = once(item, "known_parts", parts_of)
                found.update(parts[0] if parts is not None else ())
                for name in sorted(parts[0]) if parts is not None else ():
                    for kept in names.values(name)[:MAX_HOPS] if "." not in name else ():
                        if isinstance(kept, ast.expr) and id(kept) not in seen and len(queue) <= MAX_HOPS:
                            seen.add(id(kept))
                            queue.append(kept)
            value.known_names = found
        parts = once(value, "known_parts", parts_of)
        if parts is not None and key in parts[0]:
            return "all"
        return "kept" if key in value.known_names else "some"

    def rebound(self, value, key, names):
        """replaced, which also knows a skip mark called with the test and a name that stands for the test."""
        if isinstance(value, (ast.Call, ast.IfExp, ast.NamedExpr)):
            # test_a = slow(unittest.skip("r")(test_a)) too.
            calls, name = once(value, "known_chain", chain_of)
            if calls and name == key:
                if not hasattr(value, "known_result"):
                    found = [self.made_by(call, names) for call in calls]
                    value.known_result = "off" if "off" in found else "maybe" if "maybe" in found else None
                return value.known_result
        if isinstance(value, ast.Name) and any(
            isinstance(kept, ast.AST) and once(kept, "known_dotted", dotted) == key for kept in names.values(value.id)[:MAX_HOPS]
        ):
            return None
        kind = replaced(value, key)
        if kind is None and isinstance(value, ast.expr) and any(
            self.made_by(call, names) is not None and self.wraps(call.func, names)
            for call in once(value, "known_calls", calls_with_one).get(key, ())
        ):
            # test_a = unittest.skip("r")(test_a) if x else test_a
            return "maybe"
        return kind

    def made_by(self, call, names):
        """The state of what a call makes of the test it is given."""
        return stronger_kind(self.fixture(call.func, names), self.marks(call.func, names))

    def fixture(self, value, names, hops=0):
        """Whether calling a value with a test makes a fixture of it: "off" when it does, "maybe" when it may, else None."""
        value = value.func if isinstance(value, ast.Call) else value
        if hasattr(value, "known_fixture"):
            return value.known_fixture
        # Not known while it is being read, as in read_marks.
        value.known_fixture = "maybe" if canonical(dotted(value), FIXTURES, self.aliases) is not None else None
        named = "off" if value.known_fixture is not None else None
        bound = names.above(value.id, value) if isinstance(value, ast.Name) and hops <= MAX_HOPS else ()
        found = []
        for one in bound:
            if one is None:
                found.append(named)
            elif isinstance(one, FUNCTIONS + (ast.Lambda, ast.ClassDef)):
                found.append(None)
            else:
                known = self.fixture(one, names, hops + 1)
                # What cannot be read may still be the fixture that the name also stands for.
                found.append("maybe" if known is None and named and not isinstance(one, ast.Name) else known)
        if any(one is not None for one in bound):
            named = "off" if all(one == "off" for one in found) else "maybe" if any(found) else None
        value.known_fixture = named
        return named

    def inside(self, node):
        """What the body of a class does to its tests after their def: a name bound again by something else than a def of the
        same list, which removals reads."""
        own = {inner.name: inner for inner in node.body if isinstance(inner, FUNCTIONS)}

        scope = self.scope(node)

        def effect(key, value, plain):
            name, _, last = key.partition(".")
            if name not in own or not name.startswith("test"):
                return None
            if last == "__test__":
                kind = "on" if value == "deleted" else test_effect(value, scope)
                # A plain line of the body is read by removals.
                return None if plain and kind != "on" else kind
            if last:
                return None if last == MARKED and self.wraps(value, scope) else self.attribute_effect(last, value, key, scope)
            if plain and (isinstance(value, FUNCTIONS) or value == "deleted"):
                return "on"
            return self.rebound(value, key, scope)

        for key, state in settle(node.body, effect, self.branch, lambda key, value: self.renews(key, value, scope)).items():
            self.note(own[key.partition(".")[0]], [state])

    def runner_replaced(self, node, hops=0):
        """The state of a unittest.TestCase that gets a run or a __call__, its own or of a base of this file."""
        call, by = self.first_runner(node, "__call__")
        found, _ = self.first_runner(node, "run")
        if by is not None and found is not ON:
            # A test is called, and the __call__ of TestCase goes on to run. One of this file may go on to that of its base.
            if call[0] == "maybe" or self.above(by, "passes", self.passes) is not None:
                found = weakened(found)
        found = stronger(found, call)
        if (found is None or found[0] != "off") and self.state(node, "run", run_effect) is None:
            found = stronger(found, self.guessed_runner(node, hops))
        if found is None or found is ON:
            return None
        case = self.above(node, "case", self.case_bases)
        return None if case is None else found if case[0] == "off" else weakened(found)

    def guessed_runner(self, node, hops):
        """What the run or __call__ of a base that is only guessed does: "off" when each class it may be replaces them."""
        line = self.order(node) or ["?"]
        line = line[:line.index(TEST_CASES[0])] if TEST_CASES[0] in line else line
        if not any(isinstance(one, str) and one.startswith("?") for one in line):
            return None
        if hops < MAX_SLOTS and self.state(node, "__call__", run_effect) is None and len(line) == 2:
            for slot in self.parents(node)[4]:
                states = [self.runner_replaced(one, hops + 1) for one in slot[:MAX_SLOTS + 1]]
                if len(slot) <= MAX_SLOTS and all(state is not None and state[0] == "off" for state in states):
                    return states[0]
        found = None
        for name in CASE_RUNNERS:
            found = stronger(found, weakened(self.above(node, name, lambda at: self.state(at, name, run_effect))))
        return found

    def above(self, node, name, read):
        """What read(class) says most strongly of a class and all its bases of this file, the guessed ones too, however many."""
        stack = [node]
        opened = set()
        while stack:
            at = stack[-1]
            known = self.parents(at)
            wanted = [one for one in known[0] + known[3] if (id(one), name) not in self.reached and id(one) not in opened]
            if wanted and id(at) not in opened:
                opened.add(id(at))
                stack.extend(wanted)
                continue
            stack.pop()
            if (id(at), name) not in self.reached:
                found = read(at)
                for one in known[0] + known[3]:
                    found = stronger(found, self.reached.get((id(one), name)))
                self.reached[(id(at), name)] = found
        return self.reached[(id(node), name)]

    def passes(self, node):
        """A state when a __call__ that the class itself has may go past its run, else None. Read once for each class."""
        if id(node) not in self.passing:
            values = [line[0] for line in self.patched.get((id(node), "__call__"), ())]
            self.passing[id(node)] = ("maybe", node.lineno) if any(
                not isinstance(value, ast.AST) or once(value, "known_pass", lambda one: passes_run(one, self.classes))
                for value in self.scope(node).own("__call__") + values
            ) else None
        return self.passing[id(node)]

    def order(self, node, hops=0):
        """The class and its bases in the order Python looks at them (C3), a base from elsewhere by its name; None when there is
        no such order or it is long."""
        if id(node) in self.orders:
            return self.orders[id(node)]
        if hops > MAX_HOPS or len(node.bases) > MAX_HOPS:
            return None
        self.orders[id(node)] = None
        lists = []
        direct = []
        for base in node.bases:
            parent, others, sure, _ = self.stand(base, node)
            if not sure and (parent is not None or others):
                # A name that may stand for several classes.
                line = ["?" + base.id if isinstance(base, ast.Name) else "?"]
                if not any(one[0] == TEST_CASES[0] for one in lists) and any(
                    self.above(one, "case", self.case_bases) is not None for one in others + ([parent] if parent is not None else [])
                ):
                    line.append(TEST_CASES[0])
            elif parent is None:
                name = dotted(base.value if isinstance(base, ast.Subscript) else base) or "?"
                if canonical(name, PLAIN_BASES, self.aliases) is not None:
                    continue
                name = canonical(name, TEST_CASES, self.aliases) or name
                line = [name]
                if name == TEST_CASES[1] or (
                    name != TEST_CASES[0] and name.endswith("TestCase") and not any(one[0] == TEST_CASES[0] for one in lists)
                ):
                    # It has TestCase as a base, which comes after every class of this file made from TestCase.
                    line.append(TEST_CASES[0])
            else:
                line = self.order(parent, hops + 1)
                if line is None:
                    # A class nearer to the end of a long chain may still have one.
                    del self.orders[id(node)]
                    return None
            lists.append(line)
            direct.append(line[0])
        lists = [line for line in lists + [direct] if line]
        found = [node]
        while lists:
            behind = {one for line in lists for one in line[1:]}
            head = next((line[0] for line in lists if line[0] not in behind), None)
            if head is None or len(found) > 2 * MAX_HOPS:
                return None
            found.append(head)
            lists = [line[1:] if line[0] == head else line for line in lists]
            lists = [line for line in lists if line]
        self.orders[id(node)] = found
        return found

    def first_runner(self, node, name):
        """What the run or __call__ does that Python finds first on a class, and the class it is of: ON for the one of TestCase, None
        when no class of this file has one before it. A base from another file may have one, so what comes after such a base is not sure."""
        own = self.state(node, name, run_effect)
        family = self.family(node)
        if own is None and family is None:
            # Too many bases to put in order: any of them may be first.
            found = self.above(node, name, lambda at: self.state(at, name, run_effect))
            return (found, None) if found is None or found is ON else (weakened(found), node)
        if own is not None or all(self.state(at, name, run_effect) is None for at in family):
            return own, node if own is not None else None
        line = self.order(node)
        sure = line is not None
        for one in line or family:
            if isinstance(one, str):
                if one == TEST_CASES[0]:
                    return ON, None
                # The run of IsolatedAsyncioTestCase goes on to the next one.
                sure = sure and one == TEST_CASES[1]
                continue
            state = self.state(one, name, run_effect)
            if state is not None:
                return state if sure else weakened(state), one
        return None, None

    def case_bases(self, node):
        """A state that says whether a class has unittest.TestCase as a base ("off": surely) or one from elsewhere that is named so."""
        if id(node) not in self.cases:
            names = [dotted(base) or "" for base in node.bases if self.local(base, node) is None]
            sure = any(canonical(name, TEST_CASES, self.aliases) is not None for name in names)
            named = any(name.endswith("TestCase") for name in names)
            self.cases[id(node)] = ("off" if sure else "maybe", node.lineno) if sure or named else None
        return self.cases[id(node)]

    def metaclass(self, family):
        """The state of a __test__ that a metaclass of this file gives the class, when the class and its bases have none."""
        for at in family:
            if id(at) not in self.metas:
                given = [keyword.value for keyword in at.keywords if keyword.arg == "metaclass"]
                self.metas[id(at)] = self.stand(given[0], at)[:3] if given else (None, [], False)
            first, others, sure = self.metas[id(at)]
            found = None
            for meta in ([first] if first is not None else []) + others:
                states = [self.state(one, "__test__", test_effect) for one in self.family(meta) or [meta]]
                found = stronger(found, next((one for one in states if one is not None), None))
            if first is not None or others:
                found = found if sure else weakened(found)
                return None if found is None or found is ON else (found[0], at.lineno)
        return None

    def decorated(self, node):
        """A decorator of this file that sets __test__ on what it is given may switch the class off."""
        for decorator in node.decorator_list:
            maker = self.tops.get(dotted(decorator.func if isinstance(decorator, ast.Call) else decorator) or "")
            if isinstance(maker, FUNCTIONS):
                if not hasattr(maker, "sets_test"):
                    maker.sets_test = any(
                        key.endswith(".__test__") and value != "deleted" and test_effect(value, self.names) != "on"
                        for inner in ast.walk(maker) if isinstance(inner, ast.stmt)
                        for key, value, _ in stores(inner)
                    )
                if maker.sets_test:
                    return ("maybe", node.lineno)
        return None

    def pick(self, name, at):
        """What a name of the module stands for at a node or a place: a class or another name, bound by the last line before it, else
        None; the (value, place) pairs of the classes and names it may stand for beside that; whether the first is sure; whether it
        surely is one of them all; a key of the answer; and whether the first is likely (Names)."""
        if name not in self.stands:
            lines = self.names.lines(name)
            # For each line the last one up to it that gives a class or a name.
            near = []
            for i, line in enumerate(lines):
                named = isinstance(line[1], (ast.ClassDef, ast.Name, ast.Subscript))
                near.append(i if named else near[-1] if near else -1)
            self.stands[name] = (lines, [line[0] for line in lines], near)
        lines, places, near = self.stands[name]
        last = bisect.bisect_left(places, at if isinstance(at, tuple) else place(at))
        if last == 0:
            return None, (), False, False, None, False
        key = (name, last)
        if key not in self.picks:
            i = last - 1
            closed = near[i] == i and name not in self.names.loose
            first = (lines[i][1], places[i]) if closed else None
            # The only line that binds it ran, or the file would have stopped here.
            sure = closed and (lines[i][2] or i == 0)
            likely = sure or (closed and places[i] in self.names.likely)
            rest = []
            if closed:
                i -= 1
            while not sure and i >= 0:
                closed = closed and near[i] == i
                i = near[i]
                if i < 0:
                    break
                rest.append((lines[i][1], places[i]))
                if lines[i][2]:
                    break
                i -= 1
                if len(rest) >= MAX_HOPS:
                    closed = False
                    break
            self.picks[key] = (first, rest, sure, closed, key, likely)
        return self.picks[key]

    def follow(self, base, at):
        """The class of this file that a base names at a node or a place, through other names of the file, by the last line before
        each that binds it; whether that is sure; and whether it is likely (Names)."""
        # Kept for each name on the way, so that a long chain of names is walked once. Each line is above the one before.
        way = []
        found = (None, False, False)
        while True:
            if isinstance(base, ast.Subscript):
                base = base.value
            if not isinstance(base, ast.Name):
                break
            first, _, sure, _, key, likely = self.pick(base.id, at)
            if key in self.mains:
                found = self.mains[key]
                break
            if first is None:
                break
            way.append((key, sure, likely))
            base, at = first
            if isinstance(base, ast.ClassDef):
                found = (base, True, True)
                break
        for key, sure, likely in reversed(way):
            found = (found[0], found[1] and sure, found[2] and likely)
            self.mains[key] = found
        return found

    def local(self, base, at):
        return self.follow(base, at)[0]

    def stand(self, base, at):
        """The class of local; the other classes of this file that the name may stand for, as it is bound to something else too, or
        by a line that may not run; whether the first is sure; and whether it surely is one of them all."""
        main, sure, _ = self.follow(base, at)
        way = []
        known = ([], True)
        while True:
            if isinstance(base, ast.Subscript):
                base = base.value
            if not isinstance(base, ast.Name):
                break
            first, rest, _, closed, key, _ = self.pick(base.id, at)
            if key in self.stood:
                known = self.stood[key]
                break
            if key is None:
                break
            way.append((key, rest, closed))
            if first is None or isinstance(first[0], ast.ClassDef):
                break
            base, at = first
        for key, rest, closed in reversed(way):
            others, whole = known
            found = {id(one): one for one in others}
            for one, where in rest:
                one, known_one = (one, True) if isinstance(one, ast.ClassDef) else self.follow(one, where)[:2]
                closed = closed and known_one
                if one is not None and one is not main:
                    if len(found) < MAX_HOPS:
                        found[id(one)] = one
                    else:
                        closed = closed and id(one) in found
            # The same list again for a name that adds nothing.
            known = (list(found.values()) if len(found) > len(others) else others, whole and closed)
            self.stood[key] = known
        closed = main is not None and (sure or known[1])
        return main, known[0], sure or (closed and not known[0]), closed

    def sure_base(self, base, at):
        """The class of this file that a base surely names, else None."""
        main, _, sure, _ = self.stand(base, at)
        return main if sure else None

    def parents(self, node):
        """The bases of a class that are classes of this file, each once; whether its other bases are all known not to be a
        unittest.TestCase; whether one of those brings a constructor; the classes of this file a base may only stand for, as its
        name is bound to something else too, or by a line that may not run; lists of those, each of which holds one base; whether a
        base may be none of them; the classes of the first list with the likely ones (Names) among the guessed, in order; and the
        guessed classes beside those."""
        if id(node) not in self.known:
            found = {}
            plain = True
            built = False
            guessed = {}
            slots = []
            loose = False
            likely = {}
            doubts = {}
            for base in node.bases:
                parent, others, sure, closed = self.stand(base, node)
                if sure:
                    found[id(parent)] = likely[id(parent)] = parent
                    continue
                others = ([parent] if parent is not None else []) + others
                if others:
                    guessed.update((id(other), other) for other in others)
                    if parent is not None and self.follow(base, node)[2]:
                        likely[id(parent)] = parent
                        slots.append([parent])
                    else:
                        doubts.update((id(other), other) for other in others)
                        if closed:
                            slots.append(others)
                    loose = loose or not closed
                    continue
                name = dotted(base.value if isinstance(base, ast.Subscript) else base)
                if name in BUILT_BASES and not self.names.values(name):
                    built = True
                elif name == "object" and not self.names.values(name):
                    continue
                elif canonical(name, PLAIN_BASES[1:], self.aliases) is None:
                    plain = False
            self.known[id(node)] = (
                list(found.values()), plain, built, list(guessed.values()), slots, loose, list(likely.values()), list(doubts.values()),
            )
        return self.known[id(node)]

    def family(self, node, wide=False, likely=False):
        """The class and its bases of this file, nearest first; None when there are more than MAX_HOPS beside those the
        class names itself. With wide the bases that are only guessed are in it, with likely those of them that are likely."""
        found = [node]
        seen = {id(node)}
        for at in found:
            known = self.parents(at)
            for parent in known[0] + known[3] if wide else known[6] if likely else known[0]:
                if id(parent) not in seen:
                    if len(found) > MAX_HOPS + len(node.bases):
                        return None
                    seen.add(id(parent))
                    found.append(parent)
        return found

    def state(self, node, name, effect):
        """What the body of one class leaves the name bound to."""
        key = (id(node), name)
        if key not in self.states:
            state = flow(node.body, name, effect, self.scope(node))
            if name in ("__test__",) + CASE_RUNNERS + CONSTRUCTORS:
                state = self.patched_state(node, name, effect, state)
            self.states[key] = state
        return self.states[key]

    def scope(self, node):
        key = (id(node), "")
        if key not in self.states:
            self.states[key] = Names(node.body, self.names)
        return self.states[key]

    def runner(self, node):
        """How a class at the top of this file can run the tests it inherits: None when it has a decorator, or is taken out
        by a later line or by its own __test__ (one that only may be false leaves the tests a way to run); else the names
        of its own tests, and whether it has a unittest.TestCase base, or one from elsewhere that is named so."""
        if id(node) not in self.runners:
            own = self.state(node, "__test__", test_effect)
            if id(node) in self.gone or node.decorator_list or (own is not None and own[0] == "off"):
                self.runners[id(node)] = None
            else:
                case = any(
                    self.local(base, node) is None
                    and (
                        canonical(dotted(base), TEST_CASES, self.aliases) is not None
                        or (dotted(base) or "").split(".")[-1].endswith("TestCase")
                    )
                    for base in node.bases
                )
                self.runners[id(node)] = (self.tests(node) | self.replaced.get(node.name, set()), case)
        return self.runners[id(node)]

    def tests(self, node):
        self.scope(node).own("")
        return {name for name in self.scope(node).bound if name.startswith("test")}

    def runs_as_unittest(self, node):
        """Whether a class at the top of this file inherits the tests of this one, none replaced, as a unittest.TestCase:
        they are then collected there, whatever the constructor."""
        tests = self.tests(node)
        seen = {id(node)}
        queue = [node]
        for at in queue:
            for child in self.children.get(id(at), ()):
                if id(child) in seen:
                    continue
                if len(seen) > MAX_CHILDREN:
                    return False
                seen.add(id(child))
                runs = self.runner(child)
                if runs is None or not tests.isdisjoint(runs[0]):
                    continue
                if runs[1]:
                    return True
                queue.append(child)
        return False

    def only_off(self, node):
        """Whether everything the class itself may set __test__ to is false."""
        if id(node) not in self.offs:
            read = [value == "deleted" or test_effect(value, self.scope(node)) == "off" for value in self.scope(node).own("__test__")]
            later = self.patched.get((id(node), "__test__"), ())
            read.extend(line[0] == "deleted" or test_effect(line[0], self.names) == "off" for line in later)
            self.offs[id(node)] = all(read)
        return self.offs[id(node)]

    def may_turn_on(self, node):
        """Whether a class or a base of it has a __test__ that is not surely false. Read once for each class."""
        if id(node) not in self.turning:
            states = [self.state(one, "__test__", test_effect) for one in self.family(node) or [node]]
            self.turning[id(node)] = any(state is not None and state[0] != "off" for state in states)
        return self.turning[id(node)]

    def inherited_test(self, node, family, likely=False):
        """The state of the __test__ a class gets from its bases of this file. It is only "maybe" when which base comes
        first is not worked out (one has several, and not all are false), when the class may set its own, or when a base, a decorator, a metaclass
        or a later line may set it for the class. With likely the family is the likely one."""
        # The bases of a class that are in the family, and the ones that are only guessed.
        near, far = (6, 7) if likely else (0, 3)
        states = [self.state(at, "__test__", test_effect) for at in family[1:]]
        states = [state for state in states if state is not None]
        if all(state is ON for state in states):
            return None
        single = all(len(self.parents(at)[near]) + len(self.parents(at)[far]) < 2 for at in family)
        if single and states[0] is ON:
            return None
        found = None
        for state in states:
            found = stronger(found, state)
        # With one base each the first state counts; when all are false it does not matter which.
        sure = all(state[0] == "off" for state in states) or (states[0][0] == "off" and single)
        inside = {id(at) for at in family}
        if sure and any(self.may_turn_on(one) for at in family for one in self.parents(at)[far] if id(one) not in inside):
            # A base that is only guessed may turn it on.
            sure = False
        later = self.patched.get((id(node), "__test__"), ())
        undone = bool(later) and later[-1][0] == "deleted" and later[-1][2] == "plain"
        if not undone and not self.only_off(node):
            sure = False
        for at in family:
            if at.decorator_list or at.keywords or self.scope(at).own("__init_subclass__"):
                sure = False
        return found if sure else weakened(found)

    def of_class(self, node):
        """The state of a test class: its __test__, else a constructor of its own, set on it later, or of a base. pytest
        collects nothing from a class with one, unless it is a unittest.TestCase, which only a base elsewhere can make it."""
        own = self.state(node, "__test__", test_effect)
        if id(node) in self.removed:
            # A later "TestUser.__test__ = False" is a skip already (removals).
            own = flow(node.body, "__test__", test_effect, self.scope(node))
        if own is not None and own[0] == "off":
            return own
        family = self.family(node)
        wide = self.family(node, True)
        if family is None:
            return self.crowded(node, None if own is ON else own, own is None)
        # Whether no base can make the class a unittest.TestCase, whichever a guessed one is.
        plain = all(self.parents(at)[1] and (not self.parents(at)[3] if wide is None else not self.parents(at)[5]) for at in wide or family)
        state = self.made_state(node, own, family, plain)
        near = self.family(node, likely=True)
        if near is not None and len(near) > len(family) and (state is None or state[0] != "off"):
            # The bases as they are unless an error is caught: only a class that is off so is taken for it.
            likely = self.made_state(node, own, near, plain, True)
            state = likely if likely is not None and likely[0] == "off" else state
        # A slot of one class is a likely base, read above.
        slots = [slot for slot in self.parents(node)[4] if len(slot) > 1]
        for slot in slots if len(slots) <= MAX_SLOTS else ():
            if (state is None or state[0] != "off") and len(slot) <= MAX_SLOTS:
                # The base is one of these: it is sure when each of them switches the class off.
                states = []
                for one in slot:
                    more = [kin for kin in self.family(one) or [one] if kin not in family]
                    states.append(self.made_state(node, own, family + more, plain))
                if all(one is not None and one[0] == "off" for one in states):
                    state = states[0]
        if wide is not None and len(wide) > len(family):
            # Another class or value may stand for a base by the time the class is made.
            state = stronger(state, weakened(self.made_state(node, own, wide, all(self.parents(at)[1] for at in wide))))
        elif wide is None:
            state = self.crowded(node, state, own is None)
        return state

    def crowded(self, node, state, asks):
        """The state of a class with more bases than are put in order: any of them may bring a false __test__, when asks says that
        the class has none, or a constructor."""
        if asks:
            state = stronger(state, weakened(self.above(node, "__test__", lambda at: self.state(at, "__test__", test_effect))))
        if state is not None and state[0] == "off":
            return state

        def built(at):
            if not self.parents(at)[1]:
                # A base from elsewhere may be a unittest.TestCase.
                return ("off", "")
            if self.parents(at)[2]:
                return ("maybe", at.lineno)
            found = None
            for name in CONSTRUCTORS:
                found = stronger(found, weakened(self.state(at, name, constructor_effect)))
            return found

        found = self.above(node, "built", built)
        return state if found is None or found is ON or found[1] == "" else stronger(state, found)

    def made_state(self, node, own, family, plain, likely=False):
        """of_class for one reading of the bases; plain says that no other base can make the class a unittest.TestCase."""
        state = None if own is ON else own
        if own is None or (own is not ON and self.only_off(node)):
            if len(family) > 1:
                state = stronger(state, self.inherited_test(node, family, likely))
            if own is None and all(self.state(at, "__test__", test_effect) is None for at in family):
                state = self.metaclass(family)
        if state is not None and state[0] == "off":
            return state
        if not plain:
            return state
        built = None
        for name in CONSTRUCTORS:
            for at in family:
                found = self.state(at, name, constructor_effect)
                if found is not None:
                    built = stronger(built, found if found is not ON else None)
                    break
        if any(self.parents(at)[2] for at in family):
            built = stronger(built, ("off", node.lineno))
        if built is not None and built[0] == "off" and self.runs_as_unittest(node):
            built = weakened(built)
        return stronger(state, built)


def is_false(node):
    return isinstance(node, ast.Constant) and not node.value


def class_test_off(body):
    """The line of the last __test__ = ... assignment directly in a class body when it assigns a false constant."""
    line = None
    for statement in body:
        if isinstance(statement, ast.Assign):
            if any(isinstance(target, ast.Name) and target.id == "__test__" for target in statement.targets):
                line = statement.lineno if is_false(statement.value) else None
    return line


def removals(statements, names):
    """The defs and classes of one statement list that a later statement of the same list takes out of collection: a
    def or class of the same name (the name now binds the later one), a del of the name, or name.__test__ = a false
    constant. Maps id(node) to the line of that statement. The second map holds the state of the ones whose __test__ is set
    in another spelling, until a del of it: it goes with uncollected, since a skip read from a guess could hide another
    finding."""
    removed = {}
    perhaps = {}
    bound = {}
    for statement in statements:
        gone = []
        if isinstance(statement, FUNCTIONS + (ast.ClassDef,)):
            gone = [statement.name]
            # del globals()["test_a"] in the body of a class.
            gone.extend(name for name, value, sure in getattr(statement, "outer", ()) if value == "deleted" and sure)
        elif isinstance(statement, ast.Delete):
            for whole in statement.targets:
                for target, _ in assigned(whole, None):
                    if isinstance(target, ast.Name):
                        gone.append(target.id)
                    elif (namespace_key(target) or (None, False))[1]:
                        gone.append(namespace_key(target)[0])
                    elif isinstance(target, ast.Attribute) and target.attr == "__test__":
                        node = bound.get(target.value.id) if isinstance(target.value, ast.Name) else None
                        perhaps.pop(id(node), None)
        plain = isinstance(statement, ast.Assign) and is_false(statement.value)
        for target in statement.targets if plain else ():
            if isinstance(target, ast.Attribute) and target.attr == "__test__" and isinstance(target.value, ast.Name):
                gone.append(target.value.id)
        for key, value, sure in () if plain or isinstance(statement, ast.Delete) else stores(statement):
            # setattr(test_a, "__test__", ...) too.
            owner, _, last = key.partition(".")
            node = bound.get(owner) if last == "__test__" and sure else None
            if node is not None and value == "deleted":
                perhaps.pop(id(node), None)
            elif node is not None:
                effect = test_effect(value, names)
                perhaps[id(node)] = ON if effect == "on" else (effect, statement.lineno)
        for name in gone:
            node = bound.pop(name, None)
            if node is not None:
                removed[id(node)] = statement.lineno
        if isinstance(statement, FUNCTIONS + (ast.ClassDef,)):
            bound[statement.name] = statement
    return removed, perhaps


def allows_module_level(call):
    return any(
        keyword.arg == "allow_module_level" and isinstance(keyword.value, ast.Constant) and keyword.value.value
        for keyword in call.keywords
    )


def has_decorator(decorators, names, aliases):
    for decorator in decorators:
        name = dotted(decorator.func if isinstance(decorator, ast.Call) else decorator)
        if canonical(name, names, aliases) is not None:
            return True
    return False


def is_test_class(node):
    if node.name.startswith("Test"):
        return True
    for base in node.bases:
        name = dotted(base)
        if name is not None and name.split(".")[-1].endswith("TestCase"):
            return True
    return False


def block_kind(node, scope, aliases):
    """The block kind of a def at module level (scope 0) or in a test class (scope 1), else None."""
    name = node.name
    fixture = has_decorator(node.decorator_list, FIXTURES, aliases)
    if scope == 0:
        if fixture:
            return "hook"
        if name.startswith("test"):
            return "test"
        if name.startswith("setup_") or name.startswith("teardown_") or name in MODULE_HOOKS:
            return "hook"
        return None
    if fixture or name in CLASS_HOOKS:
        return "hook"
    if name.startswith("test"):
        return "test"
    return None


def assert_chain(test, aliases):
    if isinstance(test, ast.Compare):
        for operand in [test.left] + list(test.comparators):
            if isinstance(operand, ast.Call) and canonical(dotted(operand.func), APPROX, aliases) is not None:
                return "assert approx"
        if len(test.ops) == 1 and isinstance(test.ops[0], (ast.Is, ast.IsNot)):
            for operand in (test.left, test.comparators[0]):
                if isinstance(operand, ast.Constant) and operand.value is None:
                    return "assert is None" if isinstance(test.ops[0], ast.Is) else "assert is not None"
        return "assert " + " ".join([OPERATORS[type(op)] for op in test.ops])
    if isinstance(test, ast.Call) and isinstance(test.func, ast.Name) and test.func.id == "isinstance":
        return "assert isinstance"
    if isinstance(test, ast.UnaryOp) and isinstance(test.op, ast.Not):
        return "assert not"
    return "assert truthy"


def call_assertion(callee, node, aliases):
    raising = canonical(callee, RAISING_CALLEES, aliases)
    if raising is not None:
        return raising + "()"
    func = node.func
    if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name) and func.value.id == "self":
        if func.attr.startswith("assert") or func.attr == "fail":
            return "self." + func.attr + "()"
    return None


def mock_specifier(callee, node):
    args = node.args
    first = args[0] if args else None
    if first is not None and isinstance(first, ast.Starred):
        first = None
    if callee.endswith(".object") or (callee == "monkeypatch.setattr" and not (
        isinstance(first, ast.Constant) and isinstance(first.value, str)
    )):
        target = dotted(first) if first is not None else None
        second = args[1] if len(args) > 1 else None
        if (
            target is not None
            and isinstance(second, ast.Constant)
            and isinstance(second.value, str)
        ):
            return target + "." + second.value
        return None
    if isinstance(first, ast.Constant) and isinstance(first.value, str):
        return first.value
    return None


class Source:
    """Line starts and the byte-to-character conversion of ast columns, built once per file."""

    def __init__(self, text):
        self.text = text
        self.lines = text.split(LF)
        self.starts = []
        position = 0
        for line in self.lines:
            self.starts.append(position)
            position += len(line) + 1
        self.tables = {}

    def offset(self, lineno, col):
        index = lineno - 1
        line = self.lines[index]
        if line.isascii():
            return self.starts[index] + col
        table = self.tables.get(index)
        if table is None:
            table = []
            for i, ch in enumerate(line):
                code = ord(ch)
                size = 1 if code < 0x80 else 2 if code < 0x800 else 3 if code < 0x10000 else 4
                table.extend([i] * size)
            table.append(len(line))
            self.tables[index] = table
        return self.starts[index] + table[col]

    def start(self, node):
        return self.offset(node.lineno, node.col_offset)

    def end(self, node):
        return self.offset(node.end_lineno, node.end_col_offset)

    def at_sign(self, decorator):
        """The offset of a decorator's at-sign, which the decorator expression does not include."""
        start = self.start(decorator)
        at = start
        while at > 0 and self.text[at - 1] in " " + chr(9):
            at -= 1
        return at - 1 if at > 0 and self.text[at - 1] == "@" else start


def utf16_length(piece):
    if piece.isascii():
        return len(piece)
    return len(piece.encode("utf-16-le", "surrogatepass")) // 2


WHITESPACE = str.maketrans({9: 32, 10: 32, 11: 32, 12: 32})


def code_piece(piece, after_space):
    """A stretch outside literals: comments become one space and runs of ASCII whitespace collapse to one."""
    if "#" in piece:
        parts = []
        position = 0
        while True:
            hash_at = piece.find("#", position)
            if hash_at < 0:
                parts.append(piece[position:])
                break
            parts.append(piece[position:hash_at])
            parts.append(" ")
            line_end = piece.find(LF, hash_at)
            if line_end < 0:
                break
            position = line_end
        piece = "".join(parts)
    piece = piece.translate(WHITESPACE)
    while "  " in piece:
        piece = piece.replace("  ", " ")
    if after_space and piece.startswith(" "):
        piece = piece[1:]
    return piece


def normalize(text, ranges, points):
    """The text with comments out and whitespace collapsed outside literals; also where each point lands in it."""
    pieces = []
    length = 0
    after_space = False
    where = {}
    ordered = sorted(set(points))
    next_point = 0
    cursor = 0
    regions = []
    previous_end = 0
    for start, end in sorted(ranges):
        if start < previous_end or end <= start:
            continue
        if start > previous_end:
            regions.append((previous_end, start, False))
        regions.append((start, end, True))
        previous_end = end
    if previous_end < len(text):
        regions.append((previous_end, len(text), False))
    for start, end, literal in regions:
        cursor = start
        while True:
            while next_point < len(ordered) and ordered[next_point] <= cursor:
                where[ordered[next_point]] = length
                next_point += 1
            stop = end
            if next_point < len(ordered) and ordered[next_point] < end:
                stop = ordered[next_point]
            if stop > cursor:
                piece = text[cursor:stop]
                if literal:
                    after_space = False
                else:
                    piece = code_piece(piece, after_space)
                    if piece:
                        after_space = piece.endswith(" ")
                pieces.append(piece)
                length += utf16_length(piece)
                cursor = stop
            if cursor >= end:
                break
    while next_point < len(ordered):
        where[ordered[next_point]] = length
        next_point += 1
    return "".join(pieces), where


def deeper_than_cap(tree):
    """Whether any node of the tree sits deeper than MAX_DEPTH. Iterative: an explicit stack, never recursion."""
    stack = [(tree, 0)]
    while stack:
        node, depth = stack.pop()
        if depth > MAX_DEPTH:
            return True
        for child in ast.iter_child_nodes(node):
            stack.append((child, depth + 1))
    return False


def build(text):
    text = text.replace(CR + LF, LF).replace(CR, LF)
    if text.startswith(BOM):
        text = text[1:]
    tree = ast.parse(text, "<pharn-guard-python-index>")
    if deeper_than_cap(tree):
        return {"parsed": False, "reason": "too-deep"}
    source = Source(text)
    aliases = import_aliases(tree)
    pairs = alias_pairs(aliases)
    if pairs is None:
        return {"parsed": False, "reason": "too-large"}
    module_marks = pytestmark_modifiers(tree.body, aliases)

    blocks = []
    mocks = []
    assertions = []
    self_comparisons = []
    ranges = []
    awaited = set()
    removed = {}
    perhaps = {}
    module_skips = []
    if any(name in text for name in NAMESPACES + SETTERS):
        read_builtins(tree)
    collection = Collection(tree, aliases)
    stack = [(tree, (None, 0, (), None, False, False, False, False, False, False))]
    while stack:
        node, ctx = stack.pop()
        kind_of = type(node)

        if kind_of in FUNCTIONS:
            block = ctx[BLOCK]
            scope = ctx[SCOPE]
            kind = block_kind(node, scope, aliases) if scope < 2 else None
            record = [None]
            for field in ("decorator_list", "args", "returns", "type_params"):
                value = getattr(node, field, None)
                if isinstance(value, list):
                    stack.extend((child, ctx) for child in value)
                elif value is not None:
                    stack.append((value, ctx))
            if kind is not None:
                entry = new_block(
                    source,
                    node,
                    kind,
                    ctx[CHAIN] + (node.name[:MAX_NAME],),
                    decorator_modifiers(node.decorator_list, aliases),
                )
                switch_off(entry, ctx, removed.get(id(node)))
                later = stronger(perhaps.get(id(node)), collection.later.get(id(node)))
                if kind == "test":
                    later = stronger(later, collection.decorated(node))
                uncollected(entry, later, collection.module if scope == 0 else None)
                entry["empty_table"] = empty_table(node.decorator_list, aliases)
                entry["table_rows"] = table_rows(node.decorator_list, aliases)
                blocks.append(entry)
                inner = (entry, 2, ctx[CHAIN], record, False, False, False, ctx[FSTR], False, False)
            else:
                inner = (
                    block, 2, ctx[CHAIN], record, ctx[TRY], ctx[COND], block is not None, ctx[FSTR], False, ctx[FALSE]
                )
            stack.extend((child, inner) for child in node.body)
            continue

        if kind_of is ast.ClassDef:
            scope = ctx[SCOPE]
            for field in ("decorator_list", "bases", "keywords", "type_params"):
                stack.extend((child, ctx) for child in getattr(node, field, ()))
            if scope < 2 and is_test_class(node):
                chain = ctx[CHAIN] + (node.name[:MAX_NAME],)
                mods = decorator_modifiers(node.decorator_list, aliases) + pytestmark_modifiers(node.body, aliases)
                entry = new_block(source, node, "describe", chain, mods)
                switch_off(entry, ctx, removed.get(id(node)) or class_test_off(node.body))
                state = stronger(collection.of_class(node), collection.module if scope == 0 else None)
                later = collection.later.get(id(node))
                if collection.children.get(id(node)):
                    # A class made from this one before keeps its tests.
                    later = weakened(later)
                for more in (later, collection.runner_replaced(node), collection.decorated(node)):
                    state = stronger(state, more)
                collection.inside(node)
                uncollected(entry, perhaps.get(id(node)), state)
                entry["empty_table"] = empty_table(node.decorator_list, aliases)
                entry["table_rows"] = None
                blocks.append(entry)
                for found, more in zip((removed, perhaps), removals(node.body, collection.names)):
                    found.update(more)
                inner = (entry, 1, chain, None, False, False, False, ctx[FSTR], False, False)
            else:
                block = ctx[BLOCK]
                inner = (
                    block, 2, ctx[CHAIN], None, ctx[TRY], ctx[COND], block is not None, ctx[FSTR], False, ctx[FALSE]
                )
            stack.extend((child, inner) for child in node.body)
            continue

        if ctx[SCOPE] < 2:
            # Module or test-class code: a def or class of a statement list here may be taken out by a later statement.
            for value in ast.iter_fields(node):
                statements = value[1]
                if isinstance(statements, list) and statements and isinstance(statements[0], ast.stmt):
                    for found, more in zip((removed, perhaps), removals(statements, collection.names)):
                        found.update(more)

        if kind_of is ast.Lambda:
            stack.append((node.args, ctx))
            inner = ctx[:NESTED] + (True,) + ctx[NESTED + 1:]
            stack.append((node.body, inner))
            continue

        if kind_of in TRIES and node.handlers:
            inside = ctx[:TRY] + (True,) + ctx[TRY + 1:]
            for field, value in ast.iter_fields(node):
                if isinstance(value, list):
                    use = inside if field == "body" else ctx
                    stack.extend((child, use) for child in value if isinstance(child, ast.AST))
            continue

        child_ctx = ctx
        if kind_of in CONDITIONALS:
            child_ctx = ctx[:COND] + (True,) + ctx[COND + 1:]
            if kind_of is ast.If:
                child_ctx = child_ctx[:IF] + (True,) + child_ctx[IF + 1:]
                in_false = ctx[FALSE] or is_falsy_literal(node.test)
                false_ctx = child_ctx[:FALSE] + (in_false,)
                stack.append((node.test, child_ctx))
                stack.extend((child, false_ctx) for child in node.body)
                stack.extend((child, child_ctx) for child in node.orelse)
                continue
        elif kind_of in FSTRINGS:
            if not ctx[FSTR]:
                ranges.append((source.start(node), source.end(node)))
            child_ctx = ctx[:FSTR] + (True,) + ctx[FSTR + 1:]
        elif kind_of is ast.Constant:
            if not ctx[FSTR] and isinstance(node.value, (str, bytes)):
                ranges.append((source.start(node), source.end(node)))
            continue
        elif kind_of is ast.Return:
            function = ctx[FN]
            if function is not None:
                end = (node.end_lineno, node.end_col_offset)
                if function[0] is None or end < function[0]:
                    function[0] = end
        elif kind_of is ast.Await:
            if isinstance(node.value, ast.Call):
                awaited.add(id(node.value))
        elif kind_of is ast.Assert:
            block = ctx[BLOCK]
            if block is not None:
                assertions.append((block, node.lineno, node.col_offset, assert_chain(node.test, aliases), False, ctx))
            sc_key = assert_self_comparison(node, aliases)
            if sc_key is not None:
                if len(self_comparisons) >= MAX_SELF_COMPARISON_RECORDS:
                    return {"parsed": False, "reason": "too-large"}
                end_line = node.end_lineno if getattr(node, "end_lineno", None) is not None else node.lineno
                self_comparisons.append((node.lineno, max(end_line, node.lineno), sc_key))
        elif kind_of is ast.Raise:
            block = ctx[BLOCK]
            if block is not None and block["kind"] != "describe" and not ctx[NESTED] and node.exc is not None:
                raised = node.exc.func if isinstance(node.exc, ast.Call) else node.exc
                if canonical(dotted(raised), SKIP_EXCEPTIONS, aliases) is not None:
                    block["mods"].append("skipIf" if ctx[COND] else "skip")
        elif kind_of is ast.Call:
            callee = dotted(node.func)
            sc_key = call_self_comparison(node)
            if sc_key is not None:
                if len(self_comparisons) >= MAX_SELF_COMPARISON_RECORDS:
                    return {"parsed": False, "reason": "too-large"}
                end_line = node.end_lineno if getattr(node, "end_lineno", None) is not None else node.lineno
                self_comparisons.append((node.lineno, max(end_line, node.lineno), sc_key))
            block = ctx[BLOCK]
            if block is None and ctx[SCOPE] == 0 and not ctx[NESTED]:
                module_call = canonical(callee, MODULE_SKIPS, aliases)
                if module_call == "pytest.importorskip" or (module_call == "pytest.skip" and allows_module_level(node)):
                    module_skips.append(node.lineno)
            if callee in MOCK_CALLEES:
                mocks.append((node.lineno, node.col_offset, callee, mock_specifier(callee, node)))
            if block is not None and callee is not None:
                chain = call_assertion(callee, node, aliases)
                if chain is not None:
                    assertions.append((block, node.lineno, node.col_offset, chain, id(node) in awaited, ctx))
                elif block["kind"] != "describe" and not ctx[NESTED]:
                    body_call = canonical(callee, BODY_CALLS, aliases)
                    if body_call == "pytest.skip" or callee == "self.skipTest":
                        block["mods"].append("skipIf" if ctx[COND] else "skip")
                    elif body_call == "pytest.xfail":
                        block["mods"].append("fails")
                        if ctx[COND]:
                            block["mods"].append("skipIf")
        stack.extend((child, child_ctx) for child in ast.iter_child_nodes(node))

    if module_marks:
        for block in blocks:
            block["mods"].extend(module_marks)

    for block, line, col, chain, is_awaited, ctx in assertions:
        function = ctx[FN]
        early = function is not None and function[0] is not None and function[0] <= (line, col)
        block["assertions"].append((line, col, chain, is_awaited, ctx[TRY], early, ctx[FALSE]))

    blocks.sort(key=lambda b: (b["line"], b["col"]))
    mocks.sort(key=lambda m: (m[0], m[1]))
    if not blocks:
        normalized = ""
        where = {}
    else:
        points = []
        for block in blocks:
            points.append(block["body_start"])
            points.append(block["body_end"])
        normalized, where = normalize(text, ranges, points)
    module_skip = min(module_skips) if module_skips else None
    out_blocks = []
    for block in blocks:
        block["assertions"].sort(key=lambda a: (a[0], a[1]))
        out_blocks.append(switch_off_fields(block, module_skip, {
            "kind": block["kind"],
            "name": block["name"],
            "path": list(block["path"]),
            "line": block["line"],
            "endLine": block["end_line"],
            "modifiers": block["mods"],
            "bodyStart": where[block["body_start"]],
            "bodyEnd": where[block["body_end"]],
            "assertions": [
                dict(
                    {"chain": a[2], "line": a[0], "awaited": a[3], "inTryCatch": a[4], "afterEarlyReturn": a[5]},
                    **({"underFalseIf": True} if a[6] else {})
                )
                for a in block["assertions"]
            ],
        }))
    out = {
        "parsed": True,
        "normalized": normalized,
        "tests": out_blocks,
        "mocks": [{"callee": m[2], "specifier": m[3], "line": m[0]} for m in mocks],
    }
    imports = module_imports(tree)
    if imports:
        out["imports"] = imports
    if pairs:
        out["aliases"] = pairs
    if self_comparisons:
        self_comparisons.sort()
        out["selfComparisons"] = [
            {"line": r[0], "endLine": r[1], "key": r[2]} for r in self_comparisons
        ]
    return out


def switch_off(entry, ctx, removed_at):
    """Records on a new block whether it sits under an if, and the line of the statement that takes it out of
    collection (which makes it a skip)."""
    entry["guarded"] = ctx[IF]
    entry["removed_at"] = removed_at
    if removed_at is not None:
        entry["mods"].append("skip")


def uncollected(entry, later, state):
    """Records on a new block what its class or module does to its collection. Kept apart from the skip switch_off records:
    this reading guesses more, and must never hide what the other one finds."""
    state = stronger(state, later)
    entry["uncollected"] = None if state is None or state is ON else state


def switch_off_fields(block, module_skip, out):
    """The output block with the optional fields: written only when they hold, so a block without one is unchanged."""
    if block["guarded"]:
        out["guarded"] = "if"
    if block["empty_table"]:
        out["emptyTable"] = True
    if block["removed_at"] is not None:
        out["removedAt"] = block["removed_at"]
    if block["uncollected"] is not None:
        out["uncollected"], out["uncollectedAt"] = block["uncollected"]
    if module_skip is not None:
        out["moduleSkip"] = module_skip
    rows = block["table_rows"]
    if rows is not None and rows >= 1 and block["kind"] == "test":
        out["tableRows"] = rows
    return out


def new_block(source, node, kind, path, mods):
    first = node.body[0]
    last = node.body[-1]
    body_start = source.start(first)
    if isinstance(first, FUNCTIONS + (ast.ClassDef,)):
        for decorator in first.decorator_list:
            body_start = min(body_start, source.at_sign(decorator))
    body_end = source.end(last)
    return {
        "kind": kind,
        "name": node.name[:MAX_NAME],
        "path": path,
        "line": node.lineno,
        "col": node.col_offset,
        "end_line": node.end_lineno,
        "mods": mods,
        "body_start": body_start,
        "body_end": body_end,
        "assertions": [],
    }


def refusal(error):
    if isinstance(error, RecursionError):
        return "too-deep"
    if isinstance(error, SyntaxError):
        message = str(error)
        if "too many nested parentheses" in message or "too many levels of indentation" in message:
            return "too-deep"
        return "syntax-error"
    if isinstance(error, ValueError):
        return "syntax-error"
    if isinstance(error, MemoryError):
        return "too-deep" if "too complex" in str(error) else "too-large"
    return "parser-threw"


def index_file(text):
    try:
        return build(text)
    except BaseException as error:
        if isinstance(error, (KeyboardInterrupt, SystemExit)):
            raise
        return {"parsed": False, "reason": refusal(error)}


def too_long(*names):
    """Whether any of the names is over MAX_NAME UTF-16 units. A name is refused, never cut by slicing."""
    for name in names:
        if name is not None and utf16_length(name) > MAX_NAME:
            return True
    return False


def definition_start(node, lines):
    """The first line of a def or class statement: the line of its first decorator's at-sign, else its own line. The
    decorator expression starts after the at-sign, which may sit on an earlier line (a backslash continuation or an
    opening parenthesis), so the start moves up to the nearest line that begins with an at-sign."""
    if not node.decorator_list:
        return node.lineno
    start = node.decorator_list[0].lineno
    while start > 1 and not lines[start - 1].lstrip().startswith("@"):
        start -= 1
    return start


def source_definitions(tree, lines):
    """The top-level def, async def and class statements and the members of every class body, in source order. A
    definition's line is its first decorator line, so a changed decorator is a change to the definition. A class entry
    also gives hasBases (a base, a keyword such as a metaclass, or a decorator on the class statement: the class may
    inherit or be replaced) and rebound (the names its body binds other than by a direct def or class, see
    scope_rebound). None when a name is over MAX_NAME UTF-16 units or a class list is past MAX_REBOUND."""
    defs = []
    stack = [(statement, None) for statement in reversed(tree.body)]
    while stack:
        node, parent = stack.pop()
        is_class = isinstance(node, ast.ClassDef)
        if not (is_class or isinstance(node, FUNCTIONS)):
            continue
        if too_long(node.name):
            return None
        position = len(defs)
        entry = {
            "name": node.name,
            "kind": "class" if is_class else "def",
            "line": definition_start(node, lines),
            "endLine": node.end_lineno,
            "parent": parent,
        }
        if is_class:
            names, class_star, class_attrs = scope_rebound(node.body, True, False)
            if names is None:
                return None
            entry["hasBases"] = bool(node.bases or node.keywords or node.decorator_list)
            entry["rebound"] = names
        defs.append(entry)
        if len(defs) > MAX_SOURCE_ENTRIES:
            return None
        if is_class:
            for member in reversed(node.body):
                stack.append((member, position))
    return defs


def source_bindings(tree):
    """The names the module's top-level import statements bind, in source order, and whether one is a top-level star
    import (scope_rebound finds the nested ones)."""
    binds = []
    star = False
    for node in tree.body:
        if isinstance(node, ast.Import):
            for item in node.names:
                if item.asname:
                    entry = {"name": item.asname, "level": 0, "module": item.name, "attr": None, "plain": False}
                else:
                    first = item.name.split(".")[0]
                    entry = {"name": first, "level": 0, "module": item.name, "attr": None, "plain": True}
                binds.append(entry)
        elif isinstance(node, ast.ImportFrom):
            level = node.level or 0
            module = node.module or ""
            for item in node.names:
                if item.name == "*":
                    star = True
                    continue
                binds.append({
                    "name": item.asname or item.name,
                    "level": level,
                    "module": module,
                    "attr": item.name,
                    "plain": False,
                })
        else:
            continue
        if len(binds) > MAX_SOURCE_ENTRIES:
            return None, star
    for entry in binds:
        if entry["level"] > MAX_NAME or too_long(entry["name"], entry["module"], entry["attr"]):
            return None, star
    return binds, star


BODY_FIELDS = ("body", "orelse", "finalbody", "handlers", "cases")


def target_names(target, names):
    """Adds the plain names an assignment, loop, with or del target binds, through tuple, list and starred unpacking."""
    stack = [target]
    while stack:
        node = stack.pop()
        if isinstance(node, ast.Name):
            names[node.id] = None
        elif isinstance(node, (ast.Tuple, ast.List)):
            stack.extend(reversed(node.elts))
        elif isinstance(node, ast.Starred):
            stack.append(node.value)


def walrus_targets(node, names):
    """Adds the targets of every walrus in the expression fields of a statement (its body fields left out). A walrus
    inside a lambda is added too: a name reported as bound again that is not only makes the lookup report more."""
    for field, value in ast.iter_fields(node):
        if field in BODY_FIELDS:
            continue
        for child in value if isinstance(value, list) else [value]:
            if isinstance(child, ast.AST):
                for inner in ast.walk(child):
                    if isinstance(inner, ast.NamedExpr) and isinstance(inner.target, ast.Name):
                        names[inner.target.id] = None


def attr_paths(target, attrs):
    """Adds the dotted chain of every attribute target (A.b, A.b.c) whose innermost value is a plain name, through tuple,
    list and starred unpacking. A chain on a call or a subscript is not a path the lookup can name, and is left out."""
    stack = [target]
    while stack:
        node = stack.pop()
        if isinstance(node, ast.Attribute):
            parts = []
            inner = node
            while isinstance(inner, ast.Attribute):
                parts.append(inner.attr)
                inner = inner.value
            if isinstance(inner, ast.Name):
                parts.append(inner.id)
                parts.reverse()
                attrs[".".join(parts)] = None
        elif isinstance(node, (ast.Tuple, ast.List)):
            stack.extend(reversed(node.elts))
        elif isinstance(node, ast.Starred):
            stack.append(node.value)


def bound_targets(target, names, attrs):
    """Adds what one assignment, loop, with or del target binds: its plain names, and, when attrs is a dict, its
    attribute paths."""
    target_names(target, names)
    if attrs is not None:
        attr_paths(target, attrs)


def global_names(tree, names):
    """Adds the names of every global statement of the tree, in a function, a method, a class body or the module, at any
    depth: a function that declares a name global can rebind it at module scope when it runs. One ast.walk, which is
    iterative and is reached only after the depth cap; the names come in its breadth-first order."""
    for node in ast.walk(tree):
        if isinstance(node, ast.Global):
            for name in node.names:
                names[name] = None


def scope_rebound(statements, top_imports, collect_attrs):
    """The names a statement list binds other than by a direct def, async def or class, once each in source order, and
    whether a star import sits under an if, try, with, for or while. That is: assignment, loop, with, except and del
    targets, walrus targets, match captures, and every import, def and class nested under such a statement. The direct
    imports of the list are added too when top_imports is true (a class body: it has no binding table; the module's are
    its binds). An explicit stack walks the statements and their bodies; a def or class body is never entered. When
    collect_attrs is true the dotted attribute paths of the same targets are collected as well (a module-scope walk
    only). Returns (names, star, attrs): names is None when the names, or the attribute paths, are longer than
    MAX_REBOUND or one is over MAX_NAME UTF-16 units; attrs is None when collect_attrs is false."""
    names = {}
    attrs = {} if collect_attrs else None
    star = False
    stack = [(statement, False) for statement in reversed(statements)]
    while stack:
        node, nested = stack.pop()
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            if nested or top_imports:
                for item in node.names:
                    if item.name == "*":
                        star = True
                    elif item.asname:
                        names[item.asname] = None
                    elif isinstance(node, ast.ImportFrom):
                        names[item.name] = None
                    else:
                        names[item.name.split(".")[0]] = None
        else:
            walrus_targets(node, names)
            if isinstance(node, FUNCTIONS + (ast.ClassDef,)):
                if nested:
                    names[node.name] = None
            else:
                if isinstance(node, ast.Assign):
                    for target in node.targets:
                        bound_targets(target, names, attrs)
                elif isinstance(node, (ast.AugAssign, ast.AnnAssign, ast.For, ast.AsyncFor)):
                    bound_targets(node.target, names, attrs)
                elif isinstance(node, (ast.With, ast.AsyncWith)):
                    for item in node.items:
                        if item.optional_vars is not None:
                            bound_targets(item.optional_vars, names, attrs)
                elif isinstance(node, ast.Delete):
                    for target in node.targets:
                        bound_targets(target, names, attrs)
                elif type(node).__name__ == "TypeAlias":
                    target_names(node.name, names)
                children = []
                for field in ("body", "orelse", "finalbody"):
                    value = getattr(node, field, None)
                    if isinstance(value, list):
                        children.extend(value)
                for handler in getattr(node, "handlers", None) or ():
                    if handler.name:
                        names[handler.name] = None
                    walrus_targets(handler, names)
                    children.extend(handler.body)
                for case in getattr(node, "cases", None) or ():
                    walrus_targets(case, names)
                    for inner in ast.walk(case.pattern):
                        kind = type(inner).__name__
                        if kind in ("MatchAs", "MatchStar") and inner.name:
                            names[inner.name] = None
                        elif kind == "MatchMapping" and inner.rest:
                            names[inner.rest] = None
                    children.extend(case.body)
                stack.extend((child, True) for child in reversed(children))
        if len(names) > MAX_REBOUND or (attrs is not None and len(attrs) > MAX_REBOUND):
            return None, star, None
    if too_long(*names) or (attrs is not None and too_long(*attrs)):
        return None, star, None
    return list(names), star, (list(attrs) if attrs is not None else None)


def source_build(text):
    text = text.replace(CR + LF, LF).replace(CR, LF)
    if text.startswith(BOM):
        text = text[1:]
    tree = ast.parse(text, "<pharn-guard-python-index>")
    if deeper_than_cap(tree):
        return {"parsed": False, "reason": "too-deep"}
    defs = source_definitions(tree, text.split(LF))
    binds, star = source_bindings(tree)
    names, nested_star, attrs = scope_rebound(tree.body, False, True)
    if defs is None or binds is None or names is None:
        return {"parsed": False, "reason": "too-large"}
    # A global statement anywhere declares a name the module may bind when a function runs: it joins the list.
    declared = dict.fromkeys(names)
    global_names(tree, declared)
    if len(declared) > MAX_REBOUND or too_long(*declared):
        return {"parsed": False, "reason": "too-large"}
    return {
        "parsed": True,
        "defs": defs,
        "binds": binds,
        "star": star or nested_star,
        "rebound": list(declared),
        "reboundAttrs": attrs,
    }


def source_entry(text):
    try:
        return source_build(text)
    except BaseException as error:
        if isinstance(error, (KeyboardInterrupt, SystemExit)):
            raise
        return {"parsed": False, "reason": refusal(error)}


def encode(entry):
    """One output entry as the bytes the script writes: compact JSON, UTF-8, an unpaired surrogate replaced."""
    return json.dumps(entry, ensure_ascii=False, separators=(",", ":")).encode("utf-8", "replace")


def refused_piece(item):
    return encode({"id": item["id"], "parsed": False, "reason": "too-large"})


def main():
    started = CLOCK()
    items = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    # Every size is the length in bytes of a piece encoded as it is written, and one byte for each separator.
    pieces = []
    total = 1
    later = 0
    for item in items:
        if item.get("source") is True:
            later += len(refused_piece(item)) + 1
    tripped = False
    for item in items:
        if item.get("source") is True:
            # The refusal of this item and of every later one stays reserved, so the output budget can be kept.
            later -= len(refused_piece(item)) + 1
            late = CLOCK() - started >= SOURCE_SECONDS
            if tripped or late:
                piece = refused_piece(item)
            else:
                entry = {"id": item["id"]}
                entry.update(source_entry(item["text"]))
                piece = encode(entry)
                if total + len(piece) + 1 + later > MAX_OUTPUT_BYTES:
                    tripped = True
                    piece = refused_piece(item)
        else:
            result = index_file(item["text"])
            entry = {"id": item["id"]}
            entry.update(result)
            piece = encode(entry)
        pieces.append(piece)
        total += len(piece) + 1
    data = b"[" + b",".join(pieces) + b"]"
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()


main()
`;
