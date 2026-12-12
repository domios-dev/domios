from pathlib import Path
import re
import unittest


SETUP_COMPLETE = '<!-- bootstrap:setup-complete -->'
PROMPT = Path(__file__).resolve().parents[2] / 'src-tauri/prompts/bootstrap_instructions.md'


class BootstrapStructureTests(unittest.TestCase):
    def test_completion_marker_follows_last_cleanup_action(self):
        source = PROMPT.read_text(encoding='utf-8')
        self.assertEqual(source.count(SETUP_COMPLETE), 1)
        setup_start = source.index('### Step 4:')
        setup = source[setup_start:]
        actions = list(re.finditer(r'^(\d+)\. ', setup, re.MULTILINE))
        self.assertTrue(actions)
        self.assertLess(actions[-1].start(), setup.index(SETUP_COMPLETE))


if __name__ == '__main__':
    unittest.main()
