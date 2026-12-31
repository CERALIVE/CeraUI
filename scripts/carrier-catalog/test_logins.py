"""The generator and device count Unicode code points in each login field."""

import unittest

from adapters import Row


class PublishedLogins(unittest.TestCase):
    def test_login_limits_apply_to_username_and_password_separately(self) -> None:
        mixed = "a🚀" * 64
        for value, reasons in (
            ("🚀" * 65, ()),
            ("🚀" * 128, ()),
            (mixed, ()),
            (mixed + "a", ("invalid-login",)),
            ("🚀" * 129, ("invalid-login",)),
            ("\ud800", ("invalid-login",)),
            ("\udfff", ("invalid-login",)),
        ):
            for user, password in ((value, ""), ("", value)):
                with self.subTest(user=user, password=password):
                    row = Row("debian", "23217", "internet", ("web", user, password))
                    self.assertEqual(row.reasons, reasons)
