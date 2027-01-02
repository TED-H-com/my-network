"""Exercise downloaded skill bundles, UTF-8 imports, and the real local MCP CLI."""

import csv
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from zipfile import ZipFile


SKILLS = Path(__file__).resolve().parents[1]
ROOT = SKILLS.parent


def run(*args, stdin=b"", **options):
    return subprocess.run(args, input=stdin, capture_output=True, timeout=30, **options)


class Bundles(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        self.writer = self.folder / "card-to-vcf/scripts/write_contacts.py"
        self.destination = self.folder / "contacts.vcf"
        self.package()
        with ZipFile(self.folder / "card-to-vcf.zip") as archive:
            archive.extractall(self.folder)

    def package(self):
        result = run(sys.executable, SKILLS / "package.py", "--out", self.folder)
        self.assertEqual(result.returncode, 0, result.stderr)

    def export(self, records):
        return run(sys.executable, self.writer, self.destination,
                   stdin=json.dumps(records, ensure_ascii=False).encode())

    def test_minimal_reproducible_bundles(self):
        for name in ("my-network", "card-to-vcf"):
            path = self.folder / f"{name}.zip"
            before = path.read_bytes()
            self.package()
            self.assertEqual(before, path.read_bytes())
            with ZipFile(path) as archive:
                self.assertIsNone(archive.testzip())
                expected = {"SKILL.md", "agents/openai.yaml", "scripts/write_contacts.py", "LICENSE"}
                if name == "my-network":
                    expected.add("references/connect.md")
                self.assertEqual(set(archive.namelist()), {f"{name}/{member}" for member in expected})

    def test_phone_import_with_project_vcard_parser(self):
        address = "台北市範例路三號" * 6 + "𠮷"
        result = self.export([{
            "name": "林青 / Qing Lin", "organization": "山海, Inc.", "department": "A;B",
            "title": "工程師", "address": [address, "1 Example Rd, Taipei"],
            "phone": "+886 2 5555 0100", "mobile": ["0912 345 678", "0900 000 000"],
            "email": "test@example.org", "url": "https://example.org/?q=1&n=2",
            "note": "分機 205\\8\r\nEND:VCARD\nBEGIN:VCARD",
        }, {"organization": "山海"}])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("林青".encode(), result.stdout + result.stderr)
        if os.name == "posix":
            self.assertEqual(self.destination.stat().st_mode & 0o077, 0)
        data = self.destination.read_bytes()
        self.assertTrue(data.endswith(b"END:VCARD\r\n"))
        for line in data.split(b"\r\n"):
            self.assertLessEqual(len(line), 75)
            self.assertNotIn("\n", line.decode("utf-8"))
        parsed = run("node", "--input-type=module", "-e", """
            import { readFileSync } from 'node:fs';
            import { parseVCards } from './src/server/export/parse-vcard.ts';
            console.log(JSON.stringify(parseVCards(readFileSync(0, 'utf8'))));
        """, cwd=ROOT, stdin=data)
        self.assertEqual(parsed.returncode, 0, parsed.stderr)
        person, company = json.loads(parsed.stdout)
        self.assertEqual(person["formattedName"], "林青 / Qing Lin")
        self.assertEqual(person["orgs"][0]["name"], "山海, Inc.")
        self.assertEqual(person["orgs"][0]["department"], "A;B")
        self.assertEqual([a["street"] for a in person["addresses"]], [address, "1 Example Rd, Taipei"])
        self.assertEqual(len(person["phones"]), 3)
        self.assertEqual(person["phones"][0]["value"], "0912 345 678")
        self.assertEqual(person["emails"][0]["value"], "test@example.org")
        self.assertEqual(company["formattedName"], "山海")

    def test_google_csv_matches_project_and_roundtrips(self):
        self.destination = self.folder / "contacts.csv"
        result = self.export([{
            "name": "林青 Qing Lin", "organization": 'Company, "Ltd"',
            "mobile": "0912 345 678", "phone": "+886 2 5555 0100", "fax": "02 5555 1234",
            "address": ["台北市範例路三號", "1 Example Rd, Taipei"],
            "email": ["one@example.org", "two@example.org"],
            "note": "First line\nSecond line",
        }, {"name": "Kai"}])
        self.assertEqual(result.returncode, 0, result.stderr)
        data = self.destination.read_bytes()
        self.assertTrue(data.startswith(b"\xef\xbb\xbf"))
        self.assertTrue(data.endswith(b"\r\n"))
        records = csv.DictReader(io.StringIO(data.decode("utf-8-sig")))
        person, other = list(records)
        self.assertEqual(person["Organization Name"], 'Company, "Ltd"')
        self.assertEqual(person["First Name"], person["File As"])
        self.assertEqual(person["Phone 1 - Value"], "0912 345 678")
        self.assertEqual(person["Phone 2 - Value"], "+886 2 5555 0100")
        self.assertEqual(person["Phone 3 - Label"], "Work Fax")
        self.assertEqual(person["Address 2 - Street"], "1 Example Rd, Taipei")
        self.assertEqual(person["Address 2 - Formatted"], person["Address 2 - Street"])
        self.assertEqual(other["Address 2 - Formatted"], "")
        parsed = run("node", "--input-type=module", "-e", """
            import { readFileSync } from 'node:fs';
            import { parseImportFile } from './src/server/import/index.ts';
            import { toGoogleCsv } from './src/server/export/csv.ts';
            const file = parseImportFile(readFileSync(0));
            const template = toGoogleCsv([], { prefer: 'local' }).trim().split(',');
            console.log(JSON.stringify({ file, template }));
        """, cwd=ROOT, stdin=data)
        self.assertEqual(parsed.returncode, 0, parsed.stderr)
        payload = json.loads(parsed.stdout)
        self.assertEqual([k for k in records.fieldnames if " 2 - " not in k and " 3 - " not in k],
                         payload["template"])
        self.assertEqual(payload["file"]["format"], "google-csv")
        self.assertEqual(payload["file"]["unmappedColumns"], [])
        first, second = payload["file"]["contacts"]
        self.assertEqual(first["draft"]["person"]["name"], {"local": "林青", "latin": "Qing Lin"})
        self.assertEqual(second["draft"]["person"]["name"]["latin"], "Kai")

    def test_csv_quotes_formula_prefixes(self):
        self.destination = self.folder / "contacts.csv"
        result = self.export({"name": "  =1+2", "organization": "-1", "title": "@SUM(1)",
                              "department": "+1+1", "note": '\ufeff  =SUM("1",2)'})
        self.assertEqual(result.returncode, 0, result.stderr)
        row, = csv.DictReader(io.StringIO(self.destination.read_text(encoding="utf-8-sig")))
        self.assertEqual(row["First Name"], "'=1+2")
        self.assertEqual(row["Organization Name"], "'-1")
        self.assertEqual(row["Organization Title"], "'@SUM(1)")
        self.assertEqual(row["Organization Department"], "'+1+1")
        self.assertTrue(row["Notes"].startswith("'"))

    def test_phone_list_uses_my_network_bundle_and_omits_other_data(self):
        with ZipFile(self.folder / "my-network.zip") as archive:
            archive.extractall(self.folder)
        writer = self.folder / "my-network/scripts/write_contacts.py"
        out = self.folder / "phones.csv"
        records = [{"name": "=Example", "phone": "+15555550100", "mobile": "0912345678",
                    "fax": "5551234", "email": "private@example.org", "note": "Private"},
                   {"name": "No number"}]
        result = run(sys.executable, writer, "--phone-list", out, stdin=json.dumps(records).encode())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(list(csv.reader(io.StringIO(out.read_text(encoding="utf-8-sig")))), [
            ["Name", "Type", "Phone"], ["'=Example", "Mobile", "0912345678"],
            ["'=Example", "Phone", "+15555550100"],
        ])

    def test_bad_inputs_do_not_leave_partial_files(self):
        for invalid in ({}, {"name": " "}, {"name": 1}, {"name": "A", "mobile": 1234},
                        {"name": "A", "unknown": "B"}, {"name": "A", "url": "file:///private"},
                        {"name": "A", "phone": "123\r\nEND:VCARD"},
                        {"name": "A", "email": "a@example.org\nITEM:other"}):
            result = self.export([{"name": "Valid first"}, invalid])
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(self.destination.exists())

    def test_preserves_existing_output(self):
        first = self.export({"name": "First"})
        self.assertEqual(first.returncode, 0, first.stderr)
        before = self.destination.read_bytes()
        self.assertNotEqual(self.export({"name": "Second"}).returncode, 0)
        self.assertEqual(self.destination.read_bytes(), before)


class LocalConnection(unittest.TestCase):
    def test_lookup_and_scope_with_real_stdio(self):
        with tempfile.TemporaryDirectory() as data_dir:
            def call(scope, tool, **arguments):
                request = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                           "params": {"name": tool, "arguments": arguments}}
                proc = run(
                    "node", "src/cli/main.ts", "mcp", "--scope", scope, "--data-dir", data_dir,
                    stdin=(json.dumps(request) + "\n").encode(), cwd=ROOT,
                    env={"PATH": os.environ["PATH"], "MYNETWORK_BACKEND": "local",
                         "MYNETWORK_FACE_MODELS": "off"},
                )
                self.assertEqual(proc.returncode, 0, proc.stderr)
                result = json.loads(proc.stdout)["result"]
                return result.get("isError", False), json.loads(result["content"][0]["text"])

            error, person = call("write", "create_contact", name={"local": "林青", "latin": "Qing Lin"})
            self.assertFalse(error, person)
            update = {"personId": person["id"], "date": "2001-01-01"}
            error, denial = call("read", "set_followup", **update)
            self.assertTrue(error, denial)
            error, saved = call("write", "set_followup", **update)
            self.assertFalse(error, saved)
            error, page = call("read", "search_contacts", query="林青", followup="due")
            self.assertFalse(error, page)
            self.assertEqual([p["id"] for p in page["items"]], [person["id"]])
            self.assertEqual(page["items"][0]["nextFollowupDate"], update["date"])


if __name__ == "__main__":
    unittest.main()
