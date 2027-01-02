#!/usr/bin/env python3
"""Package only the installable skill files into reproducible release ZIPs."""

import argparse
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


ROOT = Path(__file__).resolve().parent
BUNDLES = {
    "card-to-vcf": ("SKILL.md", "agents/openai.yaml"),
    "my-network": ("SKILL.md", "agents/openai.yaml", "references/connect.md"),
}


def package(out):
    out.mkdir(parents=True, exist_ok=True)
    for name, members in BUNDLES.items():
        target = out / f"{name}.zip"
        with ZipFile(target, "w") as archive:
            files = {member: ROOT / name / member for member in members}
            # Both bundles install independently and use the same offline exporter.
            files["scripts/write_contacts.py"] = ROOT / "card-to-vcf/scripts/write_contacts.py"
            files["LICENSE"] = ROOT.parent / "LICENSE"
            for member, source in files.items():
                info = ZipInfo(f"{name}/{member}")
                info.create_system = 3
                info.external_attr = 0o100644 << 16
                archive.writestr(info, source.read_bytes(), compress_type=ZIP_DEFLATED)
        print(target)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=ROOT.parent / "dist" / "skills")
    package(parser.parse_args().out)
