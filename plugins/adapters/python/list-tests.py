# The python adapter's test list (maison run --shards): the file of every test that pytest collects, asked from pytest
# itself. Its printed list has another form for each -q and -v in the project's own options.
import os
import sys

sys.path[0] = os.getcwd()  # as "python -m pytest" has it
import pytest


class Collected:
    files = {}

    def pytest_collection_finish(self, session):
        self.settings = getattr(session.config, "inipath", None) or session.config.inifile
        for item in session.items:
            self.files.setdefault(str(getattr(item, "path", None) or item.fspath), item.nodeid)


def own_settings(folder):
    """Whether pytest, given only files below this folder, would take its settings from here."""
    for name, section in [("pytest.toml", ""), (".pytest.toml", ""), ("pytest.ini", ""), (".pytest.ini", ""), ("pyproject.toml", "[tool.pytest"), ("tox.ini", "[pytest]"), ("setup.cfg", "[tool:pytest]")]:
        file = os.path.join(folder, name)
        if os.path.isfile(file) and str(collected.settings) != file:
            with open(file, encoding="utf-8", errors="replace") as f:
                if section in f.read():
                    return file


collected = Collected()
code = pytest.main(["--collect-only", "-q", *sys.argv[1:]], plugins=[collected])
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
print()
for file, test in collected.files.items():
    try:
        name = os.path.relpath(file).replace(os.sep, "/") if os.path.isfile(file) else None
    except ValueError:  # another drive
        name = None
    print("maison-file " + name if name else "maison-lost " + test)
    folder = os.path.dirname(name or "")
    while folder:
        settings = own_settings(os.path.abspath(folder))
        if settings:
            print("maison-lost %s: a piece would use the settings in %s" % (name, settings))
        folder = os.path.dirname(folder)
sys.stdout.flush()
sys.exit(int(code))
