"""Test bootstrap: make yandex-telemost importable as ``yandex_telemost_plugin``."""

from __future__ import annotations

import importlib.abc
import importlib.util
import sys
from pathlib import Path

import pytest

PACKAGE = "yandex_telemost_plugin"
_ROOT = Path(__file__).resolve().parents[1]

sys.path[:] = [p for p in sys.path if Path(p or ".").resolve() != _ROOT]


class _PluginFinder(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path=None, target=None):
        if fullname != PACKAGE:
            return None
        return importlib.util.spec_from_file_location(
            PACKAGE, _ROOT / "__init__.py", submodule_search_locations=[str(_ROOT)]
        )


if not any(isinstance(f, _PluginFinder) for f in sys.meta_path):
    sys.meta_path.insert(0, _PluginFinder())


@pytest.fixture(autouse=True)
def _hermes_home(tmp_path, monkeypatch):
    home = tmp_path / "hermes"
    home.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(home))
    return home


class _RepoRootIsNotATestPackage:
    @pytest.hookimpl(tryfirst=True)
    def pytest_collect_directory(self, path, parent):
        if Path(path).resolve() == _ROOT:
            return pytest.Dir.from_parent(parent, path=path)
        return None


def pytest_configure(config):
    if not config.pluginmanager.has_plugin("yandex-telemost-repo-root"):
        config.pluginmanager.register(_RepoRootIsNotATestPackage(), "yandex-telemost-repo-root")
