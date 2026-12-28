#!/usr/bin/env python3
"""egress.py: secrets and PII stop a packet, ordinary code passes. Run: python3 -I infra/local-leaves/test_egress.py"""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import egress  # noqa: E402

# Fake values built from parts, so that the repository secret scan does not see a key in this file.
FAKE_GH = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"


class EgressTest(unittest.TestCase):
    def test_plain_code_passes(self):
        code = ("def total(u):\n    return u.get('input_tokens', 0) * 1_000_000 + 1796199225371004400\n"
                "PRICES = {'opus-5-5': (4, 20, 0.2)}  # see https://example.com/x\n")
        self.assertEqual(egress.scan(code), [])

    def test_secret_stops_even_with_allow_marker(self):
        self.assertEqual(egress.scan(f"token = '{FAKE_GH}'  # checks: allow-secret\n")[:1],
                         ["line 1: secret " + egress.secrets_scan.scan_line(f"token = '{FAKE_GH}'")[0][0]])

    def test_email(self):
        self.assertEqual(egress.scan("a\ncontact: ivan.petrov@mail.ru\n"), ["line 2: e-mail"])
        self.assertEqual(egress.scan("user@example.com and x@sub.example.org\n"), [])

    def test_phone_forms(self):
        self.assertEqual(egress.scan("+7 (912) 345-67-89\n"), ["line 1: phone"])
        self.assertEqual(egress.scan("8 912 345 67 89\n"), ["line 1: phone"])
        self.assertEqual(egress.scan("ts = 79123456789\n"), [])

    def test_passport_snils_card(self):
        self.assertEqual(egress.scan("45 01 123456\n"), ["line 1: passport"])
        self.assertEqual(egress.scan("112-233-445 95\n"), ["line 1: snils"])
        self.assertEqual(egress.scan("4111 1111 1111 1111\n"), ["line 1: bank card"])
        self.assertEqual(egress.scan("4111 1111 1111 1112\n"), [])

    def test_full_name(self):
        self.assertEqual(egress.scan("ответственный: Иванов Иван Иванович\n"), ["line 1: full name"])
        self.assertEqual(egress.scan("Петров Пётр Петрович\n"), ["line 1: full name"])
        self.assertEqual(egress.scan("Иван Иванович Иванов\n"), ["line 1: full name"])
        self.assertEqual(egress.scan("Иванов Иван\n"), [])
        self.assertEqual(egress.scan("Новая версия релиза\n"), [])

    def test_address(self):
        self.assertEqual(egress.scan("г. Москва, ул. Ленина, д. 5, кв. 12\n"), ["line 1: address"])
        self.assertEqual(egress.scan("проспект Мира, дом 12\n"), ["line 1: address"])
        self.assertEqual(egress.scan("г. Москва, Улица Ленина, д. 5\n"), ["line 1: address"])
        self.assertEqual(egress.scan("Микрорайон Северный\n"), [])
        self.assertEqual(egress.scan("улица в коде не адрес\n"), [])

    def test_date_of_birth(self):
        self.assertEqual(egress.scan("дата рождения: 12.05.1990\n"), ["line 1: date of birth"])
        self.assertEqual(egress.scan("родился 1990-05-12\n"), ["line 1: date of birth"])
        self.assertEqual(egress.scan("12.05.1990 г.р.\n"), ["line 1: date of birth"])
        self.assertEqual(egress.scan("12.05.1990\n"), [])
        self.assertEqual(egress.scan("реквизиты 2026-12-28\n"), [])

    def test_inn(self):
        self.assertEqual(egress.scan("ИНН 500100732259\n"), ["line 1: inn"])
        self.assertEqual(egress.scan("500100732258\n"), [])

    def test_long_line_is_scanned(self):
        self.assertEqual(egress.scan("x" * 9000 + " ivan@mail.ru\n"), ["line 1: e-mail"])

    def test_finding_has_no_value(self):
        for f in egress.scan(f"ivan@mail.ru {FAKE_GH}\n"):
            self.assertNotIn("ivan", f)
            self.assertNotIn(FAKE_GH[:8], f)


if __name__ == '__main__':
    unittest.main()
