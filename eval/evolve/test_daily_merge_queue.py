#!/usr/bin/env python3
"""SE-220: the run's auto-merge defers while the owner queue holds open `taibe-m-*` merge items, and when the queue
cannot be read (closed on doubt, like the switch).

Run: python3 -I -m unittest discover -s eval/evolve -p 'test_daily_merge_queue.py'
"""
import argparse
import os
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import daily  # noqa: E402
import daily_steps as steps  # noqa: E402


class OpenMergeItemsTest(unittest.TestCase):
    DOCS = [
        {'id': 'taibe-m-1', 'product': 'taibe', 'data': {'kind': 'merge', 'title': 'Влить #1'}},
        {'id': 'taibe-m-2', 'product': 'taibe', 'data': {'kind': 'merge', 'done': True}},
        {'id': 'taibe-m-3', 'product': 'taibe', 'data': {'kind': 'merge', 'archived': True}},
        {'id': 'taibe-d-4', 'product': 'taibe', 'data': {'kind': 'decision'}},
        {'id': 'm-5', 'product': 'taibe', 'data': {'kind': 'merge'}},
        {'id': 'taibe-m-6', 'product': 'taibe', 'data': {'kind': 'merge'}},
    ]

    def test_only_open_product_merge_items(self):
        asked = []

        def get(path):
            asked.append(path)
            return {'docs': self.DOCS}
        self.assertEqual(steps.open_merge_items(get=get), ['taibe-m-1', 'taibe-m-6'])
        self.assertEqual(asked, ['items?open=1&product=taibe'])

    def test_unavailable_queue_is_none(self):
        for why, reply in (('error', None), ('truncated', {'docs': [], 'truncated': True}),
                           ('no docs', {}), ('alien product', {'docs': [{'id': 'taibe-m-1', 'product': 'hr-helper',
                                                                         'data': {'kind': 'merge'}}]}),
                           ('not a list', {'docs': 'x'})):
            with self.subTest(why):
                def get(path):
                    if reply is None:
                        raise RuntimeError('console down')
                    return reply
                self.assertIsNone(steps.open_merge_items(get=get))


class MergeDeferralTest(unittest.TestCase):
    def run_merge(self, pending, dry=False, switch=True):
        self.calls, self.emitted, self.logged = [], [], []
        with tempfile.TemporaryDirectory() as d, \
                mock.patch.object(daily.g, 'main_repo', lambda *a: d), \
                mock.patch.object(daily.steps, 'STATE_DIR', d), \
                mock.patch.object(daily, 'merge_switch', lambda *a: switch), \
                mock.patch.object(daily.steps, 'open_merge_items', lambda *a: pending), \
                mock.patch.object(daily.g, 'merge_ready', lambda *a: self.calls.append(a) or []), \
                mock.patch.object(daily.steps, 'nerve_emit', lambda *a: self.emitted.append(a) or 'emitted'), \
                mock.patch.object(daily, 'log', lambda *a: self.logged.append(' '.join(str(x) for x in a))), \
                mock.patch('builtins.print'):
            daily.cmd_merge(argparse.Namespace(verdicts=os.path.join(d, 'verdicts.jsonl'), dry_run=dry))
        return self.calls[0]

    def test_merge_items_defer_the_night(self):
        line = 'автомёрж отложен: поданы пункты мёржа 2'
        call = self.run_merge(['taibe-m-1', 'taibe-m-2'])
        self.assertFalse(call[3])  # enabled
        self.assertEqual(call[6], line)  # disabled_why
        self.assertIn(line, self.logged)
        self.assertEqual(self.emitted, [(call[0], line)])

    def test_unavailable_queue_defers_the_night(self):
        line = 'автомёрж отложен: очередь владельца недоступна'
        call = self.run_merge(None)
        self.assertFalse(call[3])
        self.assertEqual(call[6], line)
        self.assertIn(line, self.logged)
        self.assertEqual(self.emitted, [(call[0], line)])

    def test_no_merge_items_merges(self):
        call = self.run_merge([])
        self.assertTrue(call[3])
        self.assertIsNone(call[6])
        self.assertEqual(self.logged, [])
        self.assertEqual(self.emitted, [])

    def test_switch_off_does_not_ask_the_queue(self):
        with mock.patch.object(daily.steps, 'open_merge_items', side_effect=AssertionError('asked')):
            call = self.run_merge([], switch=False)
        self.assertFalse(call[3])

    def test_dry_run_does_not_emit(self):
        call = self.run_merge(['taibe-m-1'], dry=True)
        self.assertFalse(call[3])
        self.assertEqual(self.logged, ['автомёрж отложен: поданы пункты мёржа 1'])
        self.assertEqual(self.emitted, [])


if __name__ == '__main__':
    unittest.main()
