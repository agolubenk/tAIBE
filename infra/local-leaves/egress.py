"""Egress filter: a leaf packet leaves the Mac only without secrets and without personal data.

Spec: docs/specs/local-leaves.md (§Безопасность и данные). Runs before any network call with the packet text.
Secrets: the rules of `infra/checks/secrets_scan.py` line by line, without its allow marker (a fixture line with a
fake key is still not sent). PII: e-mail, phone, Russian full name (ФИО), street address, date of birth, Russian
passport and SNILS, INN and bank card (Luhn). A finding never shows the value: only the line number and the kind.
"""
import os
import re
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "checks"))
import secrets_scan  # noqa: E402

CHUNK = 4000
EXAMPLE_DOMAINS = ("example.com", "example.org", "example.net", "localhost", "test", "invalid")
EMAIL = re.compile(r"(?<![\w.+-])[\w.+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)")
PHONE = re.compile(r"(?<![\w+])(?:\+\d{1,3}[\s(-]*\d{3}[\s)-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}"
                   r"|\b8[\s(-]+\d{3}[\s)-]+\d{3}[\s-]+\d{2}[\s-]+\d{2})(?!\d)")
PASSPORT = re.compile(r"(?<!\d)\d{2}\s\d{2}\s\d{6}(?!\d)")
SNILS = re.compile(r"(?<!\d)\d{3}-\d{3}-\d{3}[\s-]\d{2}(?!\d)")
CARD = re.compile(r"(?<!\d)(?:\d[ -]?){15,18}\d(?!\d)")
NAME = r"[А-ЯЁ][а-яё]+(?:-[А-ЯЁ][а-яё]+)?"
PATRONYMIC = r"[А-ЯЁ][а-яё]+(?:вич|вна|ична|инична)"
FIO = re.compile(
    rf"\b(?:{NAME}\s+{NAME}\s+{PATRONYMIC}|{NAME}\s+{PATRONYMIC}\s+{NAME})\b"
)
STREET = (r"(?:ул\.|улица|пр-т|проспект|пер\.|переулок|наб\.|набережная|бул\.|бульвар|"
          r"ш\.|шоссе|пл\.|площадь|проезд|аллея|мкр\.|микрорайон)")
ADDRESS = re.compile(
    rf"(?<![\wА-Яа-яЁё]){STREET}\s+[А-ЯЁA-Z0-9][\wА-Яа-яЁё.-]*"
    r"(?:\s+[А-ЯЁA-Z][\wА-Яа-яЁё.-]*){0,4}"
    r"\s*,?\s*(?:д\.?\s*|дом\s+)?\d+(?:[/-]\d+)?",
    re.IGNORECASE,
)
DOB = re.compile(
    r"(?:дата\s+рождени[яе]|день\s+рождени[яе]|родил(?:ся|ась)|д\.\s*р\.|born)"
    r"[\s:—–-]{0,4}"
    r"(?:\d{1,2}[./-]\d{1,2}[./-](?:\d{4}|\d{2})|\d{4}-\d{2}-\d{2})\b"
    r"|\b\d{1,2}\.\d{1,2}\.(?:19|20)\d{2}\s*г\.?\s*р\.",
    re.IGNORECASE,
)
INN = re.compile(r"(?<!\d)\d{12}(?!\d)")


def _luhn(digits: str) -> bool:
    total = 0
    for i, ch in enumerate(reversed(digits)):
        d = int(ch)
        if i % 2:
            d = d * 2 - 9 if d > 4 else d * 2
        total += d
    return total % 10 == 0


def _inn_ok(digits: str) -> bool:
    w1 = (7, 2, 4, 10, 3, 5, 9, 4, 6, 8)
    w2 = (3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8)
    n11 = sum(int(ch) * w for ch, w in zip(digits, w1)) % 11 % 10
    n12 = sum(int(ch) * w for ch, w in zip(digits, w2)) % 11 % 10
    return int(digits[10]) == n11 and int(digits[11]) == n12


def _pii(line: str) -> list:
    kinds = []
    for m in EMAIL.finditer(line):
        domain = m.group(1).lower()
        if not any(domain == d or domain.endswith("." + d) for d in EXAMPLE_DOMAINS):
            kinds.append("e-mail")
    if PHONE.search(line):
        kinds.append("phone")
    if FIO.search(line):
        kinds.append("full name")
    if ADDRESS.search(line):
        kinds.append("address")
    if DOB.search(line):
        kinds.append("date of birth")
    if PASSPORT.search(line):
        kinds.append("passport")
    if SNILS.search(line):
        kinds.append("snils")
    for m in INN.finditer(line):
        if _inn_ok(m.group(0)):
            kinds.append("inn")
            break
    for m in CARD.finditer(line):
        digits = re.sub(r"\D", "", m.group(0))
        if 16 <= len(digits) <= 19 and _luhn(digits):
            kinds.append("bank card")
            break
    return kinds


def scan(text: str) -> list:
    """Return findings as "line <n>: <kind>"; an empty list means the text can leave the Mac."""
    found = []
    for n, line in enumerate(text.splitlines(), 1):
        for i in range(0, max(len(line), 1), CHUNK):
            part = line[i:i + CHUNK]
            found += [f"line {n}: secret {name}" for name, _value in secrets_scan.scan_line(part)]
            found += [f"line {n}: {kind}" for kind in _pii(part)]
    return found
