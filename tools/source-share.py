"""Count handwritten production code in this checkout. Requires Git and Tokei."""
import json
from pathlib import Path
import re
import subprocess


ROOT = Path(__file__).resolve().parents[1]
HOSTS = ("android/src/", "android/core/", "android/panel/", "desktop/src/",
         "desktop/panel/", "server/web/", "server/worker/")
EXTENSIONS = {".c", ".cpp", ".h", ".java", ".kt", ".xml", ".js", ".css", ".ts", ".html"}


def blood_lines(path):
    # Blood tests in this tree end with a closing brace in column one.
    text = (ROOT / path).read_text(encoding="utf-8")
    production = re.sub(r"^test [^\n]*?{[^\n]*}\s*$", "", text, flags=re.MULTILINE)
    production = re.sub(r"^test .*?^}", "", production, flags=re.MULTILINE | re.DOTALL)
    return sum(1 for line in production.splitlines() if line.strip() and not line.lstrip().startswith("//"))


def main():
    files = subprocess.check_output(
        ["git", "ls-files", "-co", "--exclude-standard", "-z"], cwd=ROOT, text=True
    ).split("\0")
    blood = 0
    hosts = []
    for path in files:
        source = Path(path)
        if not (ROOT / source).is_file() or {"tests", "lab"}.intersection(source.parts):
            continue
        if source.stem.endswith(("_test", "_tests", ".test")):
            continue
        if source.suffix == ".blood" and source.name not in {"package.blood", "workspace.blood"}:
            blood += blood_lines(source)
        elif path == "brp/channel.h" or (path.startswith(HOSTS) and source.suffix in EXTENSIONS):
            hosts.append(path)
    counts = json.loads(subprocess.check_output(["tokei", "-o", "json", *hosts], cwd=ROOT))
    total = blood + counts["Total"]["code"]
    print(f"Blood: {blood:,} / {total:,} production lines ({blood / total:.3%})")


if __name__ == "__main__":
    main()
