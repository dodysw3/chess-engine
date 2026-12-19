"""Engine protocol and registry.

An engine is any object with:

    choose(fen, turn, legal_moves, ply) -> move dict

where move dict is {"san": ...} or {"from", "to", "promotion"}. It receives
the position and the full list of legal moves (SAN strings), so legality is
guaranteed by construction; the verifier still re-checks on commit.

Register with @register("name") or drop a module in engines/ that calls it.
100 engines = 100 modules; nothing else changes.
"""


class Engine:
    name = "engine"

    def choose(self, fen, turn, legal_moves, ply):
        raise NotImplementedError


_REGISTRY = {}


def register(name):
    """Register an engine under a unique name. Raises ValueError on collision."""
    def deco(cls):
        if name in _REGISTRY:
            raise ValueError(f"engine name {name!r} already taken by {_REGISTRY[name].__name__}")
        cls.name = name
        _REGISTRY[name] = cls
        return cls
    return deco


def get(name, **opts):
    if name not in _REGISTRY:
        raise KeyError(f"unknown engine {name!r}; have {sorted(_REGISTRY)}")
    return _REGISTRY[name](**opts)


def names():
    return sorted(_REGISTRY)


def discover():
    """Import every engine in a subdirectory of this package.

    Layout: engines/<name>/engine.py. Each engine is sealed in its own
    directory so a coding agent working there cannot see other engines.
    """
    import importlib, importlib.util, os, sys
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    if root not in sys.path:
        sys.path.insert(0, root)
    pkg = __name__.rsplit(".", 1)[0]  # "engines.base" -> "engines"
    here = os.path.dirname(__file__)
    for d in sorted(os.listdir(here)):
        path = os.path.join(here, d, "engine.py")
        if os.path.isfile(path):
            load_engine_file(path, f"{pkg}.{d}.engine")
    # external engines (any language) from <repo>/external.json
    from .sandboxed import load_external
    load_external()


def load_engine_file(path, mod_name):
    """Import an engine file by path (used by discover and --dir)."""
    import importlib.util, os, sys
    root = os.path.dirname(os.path.dirname(os.path.abspath(path)))
    if root not in sys.path:
        sys.path.insert(0, root)
    spec = importlib.util.spec_from_file_location(mod_name, path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = mod
    spec.loader.exec_module(mod)
    return mod
