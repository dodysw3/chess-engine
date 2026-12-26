import importlib.util
from pathlib import Path
import unittest
from unittest import mock

import contestant

spec = importlib.util.spec_from_file_location('diagnostics', contestant.ROOT/'tools/season4-diagnostics.py')
d = importlib.util.module_from_spec(spec)
spec.loader.exec_module(d)


class DiagnosticsTests(unittest.TestCase):
    def test_balanced_positions_and_repeat(self):
        probes = list(d.probes())
        self.assertEqual(len(probes), 12)
        for i in range(0, 12, 4):
            orders = [item[-1]['legal_moves'] for item in probes[i:i+4]]
            self.assertEqual(orders[0], orders[3])
            self.assertEqual(len(set(order[0] for order in orders)), 3)
            self.assertTrue(all(sorted(o) == sorted(orders[0]) for o in orders))
            self.assertFalse(any(o[0].endswith('#') for o in orders))

    def test_fallback_and_mate_detection(self):
        rows = []
        for _, _, _, req in d.probes():
            first = req['legal_moves'][0]
            rows.append(dict(first=first, move=first, ms=1))
        report = d.summarize('test', rows)
        self.assertEqual(report['flags'], ['always-first', 'no-mates'])
        self.assertEqual(report['changed'], 0)
        for row, probe in zip(rows, d.probes()):
            row['move'] = next((s for s in probe[-1]['legal_moves'] if s.endswith('#')), row['first'])
        report = d.summarize('test', rows)
        self.assertEqual(report['mates'], 8)
        self.assertEqual(report['flags'], [])

    def test_errors_only_logged(self):
        audit = mock.Mock()
        with mock.patch.object(contestant.subprocess, 'run', side_effect=OSError('unavailable')):
            contestant.record_diagnostics('test', audit, 10, 0)
        audit.log.assert_called_once_with('diagnostics', turn=10, report={'error': 'unavailable'})
