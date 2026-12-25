import importlib.util
import pathlib
import unittest

spec = importlib.util.spec_from_file_location("done_index", pathlib.Path(__file__).with_name("done-index.py"))
done_index = importlib.util.module_from_spec(spec)
spec.loader.exec_module(done_index)


class TagTest(unittest.TestCase):
    def test_brand_inside_word_is_not_a_tag(self):
        self.assertEqual(done_index.TAG.findall("Lav[A]eon"), [])

    def test_real_tags_still_found(self):
        self.assertEqual(done_index.TAG.findall("[FAB] и [ONB-WS]"), ["FAB", "ONB-WS"])


if __name__ == "__main__":
    unittest.main()
