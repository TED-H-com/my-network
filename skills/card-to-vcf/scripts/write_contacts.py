#!/usr/bin/env python3
"""Write vCard 3.0, Google Contacts CSV or a phone list from JSON on stdin."""

import argparse
import csv
import io
import json
import os
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit


SINGLE = ("name", "organization", "department", "title", "note")
PHONES = {"mobile": "CELL", "phone": "WORK,VOICE", "fax": "WORK,FAX"}
MULTIPLE = (*PHONES, "email", "address", "url")
PHONE_LABELS = {"mobile": "Mobile", "phone": "Work", "fax": "Work Fax"}
# Same template as src/server/export/csv.ts. No runtime dependency on My Network.
GOOGLE_HEADERS = (
    "First Name", "Middle Name", "Last Name", "Phonetic First Name",
    "Phonetic Middle Name", "Phonetic Last Name", "Name Prefix", "Name Suffix",
    "Nickname", "File As", "Organization Name", "Organization Title",
    "Organization Department", "Birthday", "Notes", "Photo", "Labels",
)
GOOGLE_GROUPS = {
    "E-mail": ("Label", "Value"),
    "Phone": ("Label", "Value"),
    "Address": ("Label", "Formatted", "Street", "City", "PO Box", "Region",
                "Postal Code", "Country", "Extended Address"),
    "Website": ("Label", "Value"),
}


def clean(value, field):
    if not isinstance(value, str):
        raise ValueError(f"{field} expects text")
    text = value.replace("\r\n", "\n").replace("\r", "\n").strip()
    if re.search(r"[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029]", text):
        raise ValueError(f"Unexpected control character in {field}")
    if not text:
        return ""
    if field in PHONES and not re.fullmatch(r"\+?[0-9 ().-]*[0-9][0-9 ().-]*", text):
        raise ValueError(f"Check {field} and keep extensions separate")
    if field == "email" and not re.fullmatch(r"[^@\s]+@[^@\s]+", text):
        raise ValueError("Check email address")
    if field == "url":
        url = urlsplit(text)
        if (url.scheme not in ("http", "https") or not url.hostname
                or url.username is not None or re.search(r'[\s\\"]', text)):
            raise ValueError("Use a complete HTTP(S) URL, or put the printed text in note")
    return text


def normalize(card):
    if not isinstance(card, dict) or set(card).difference(SINGLE, MULTIPLE):
        raise ValueError("Expected a card object containing only supported fields")
    result = {key: clean(card.get(key, ""), key) for key in SINGLE}
    result["name"] = result["name"] or result["organization"]
    if not result["name"]:
        raise ValueError("Give a name or organization")
    for key in MULTIPLE:
        values = card.get(key, [])
        if not isinstance(values, list):
            values = [values]
        result[key] = list(filter(None, (clean(value, key) for value in values)))
    return result


def escape(text):
    return (text.replace("\\", "\\\\").replace("\n", "\\n")
            .replace(";", "\\;").replace(",", "\\,"))


def fold(line):
    """Keep physical lines within 75 octets, including the continuation space."""
    output = bytearray()
    width = 0
    for char in line:
        data = char.encode("utf-8")
        if width + len(data) > 75:
            output.extend(b"\r\n ")
            width = 1
        output.extend(data)
        width += len(data)
    output.extend(b"\r\n")
    return output


def card_lines(card):
    name = escape(card["name"])
    org = escape(card["organization"])
    yield "BEGIN:VCARD"
    yield "VERSION:3.0"
    yield f"N:;{name};;;"
    yield f"FN:{name}"
    if card["department"]:
        org += ";" + escape(card["department"])
    if org:
        yield "ORG:" + org
    if card["title"]:
        yield "TITLE:" + escape(card["title"])
    for key, kind in PHONES.items():
        for phone in card[key]:
            yield f"TEL;TYPE={kind}:{phone}"
    for email in card["email"]:
        yield "EMAIL;TYPE=INTERNET,WORK:" + escape(email)
    for address in card["address"]:
        yield "ADR;TYPE=WORK:;;" + escape(address) + ";;;;"
    for url in card["url"]:
        yield "URL;TYPE=WORK:" + url
    if card["note"]:
        yield "NOTE:" + escape(card["note"])
    yield "END:VCARD"


def safe_cell(text):
    # Keep ordinary international numbers usable. Escape potential formulas
    # even after whitespace, a repeated BOM or a zero-width space.
    if (re.fullmatch(r"\+[0-9][0-9 ().-]{5,26}[0-9]", text)
            and "--" not in text and 7 <= sum(c.isdigit() for c in text) <= 15):
        return text
    if re.match(r"^[\s\ufeff\u200b]*[=+@\-＝＋＠－]", text):
        return "'" + text
    return text


def google_record(card):
    row = {
        "First Name": card["name"], "File As": card["name"],
        "Organization Name": card["organization"], "Organization Title": card["title"],
        "Organization Department": card["department"], "Notes": card["note"],
    }
    groups = {
        "E-mail": [("Work", value) for value in card["email"]],
        "Phone": [(label, value) for key, label in PHONE_LABELS.items() for value in card[key]],
        "Address": [("Work", value) for value in card["address"]],
        "Website": [("Work", value) for value in card["url"]],
    }
    for group, items in groups.items():
        for index, (label, value) in enumerate(items, 1):
            prefix = f"{group} {index} - "
            row[prefix + "Label"] = label
            if group == "Address":
                row[prefix + "Formatted"] = row[prefix + "Street"] = value
            else:
                row[prefix + "Value"] = value
    return row


def csv_file(cards, phones_only):
    output = io.StringIO(newline="")
    writer = csv.writer(output, lineterminator="\r\n")
    if phones_only:
        # Deliberately omit fax, notes, addresses and other unrelated fields.
        writer.writerow(["Name", "Type", "Phone"])
        for card in cards:
            for key in ("mobile", "phone"):
                for value in card[key]:
                    writer.writerow([safe_cell(card["name"]), key.title(), safe_cell(value)])
    else:
        records = [google_record(card) for card in cards]
        headers = list(GOOGLE_HEADERS)
        for group, fields in GOOGLE_GROUPS.items():
            number = 1
            while number == 1 or any(f"{group} {number} - Label" in row for row in records):
                headers.extend(f"{group} {number} - {field}" for field in fields)
                number += 1
        writer.writerow(headers)
        for row in records:
            writer.writerow([safe_cell(row.get(key, "")) for key in headers])
    return output.getvalue().encode("utf-8-sig")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="new .vcf file or .csv for Google Contacts")
    parser.add_argument("--phone-list", action="store_true", help="CSV with only name, type and number")
    args = parser.parse_args()
    suffix = args.output.suffix.lower()
    if suffix not in (".vcf", ".csv") or (args.phone_list and suffix != ".csv"):
        parser.error("Choose a .vcf or .csv file. Phone lists require .csv")
    try:
        data = json.load(sys.stdin.buffer)
        cards = [normalize(card) for card in (data if isinstance(data, list) else [data])]
        if not cards:
            raise ValueError("At least one card is required")
        # Validate the whole batch before opening the destination.
        if suffix == ".csv":
            payload = csv_file(cards, args.phone_list)
        else:
            payload = b"".join(fold(line) for card in cards for line in card_lines(card))
        with open(args.output, "xb", opener=lambda p, flags: os.open(p, flags, 0o600)) as out:
            out.write(payload)
    except FileExistsError:
        parser.error("Destination exists. Choose a new filename")
    except OSError:
        parser.error("Cannot write to the requested location")
    except (json.JSONDecodeError, UnicodeError):
        parser.error("Expected UTF-8 JSON on standard input")
    except ValueError as error:
        parser.error(str(error))
    if args.phone_list:
        numbers = sum(len(card["mobile"]) + len(card["phone"]) for card in cards)
        skipped = sum(not (card["mobile"] or card["phone"]) for card in cards)
        print(f"Numbers written: {numbers}. Contacts without a number: {skipped}")
    else:
        print(f"Contacts written: {len(cards)}")


if __name__ == "__main__":
    main()
