"""Tests for build.py: every role keeps the tools its work needs and loads the team law."""

import json
import os
import re
import shlex
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import build  # noqa: E402

with open(build.TABLE, encoding='utf-8') as f:
    TABLE = json.load(f)
GENOMES = build.build(TABLE)

# Tools without which a role cannot do its job (or the transition to t-boards stalls).
NEEDED = {
    'coord': ['mcp__owner-queue__oq_put', 'mcp__hub__t-boards_1mcp_forest_list_work_state', 'CronCreate'],
    'plan': ['mcp__hub__t-boards_1mcp_create_task', 'mcp__ai-council__council_plan'],
    'frontend': ['mcp__plugin_playwright_playwright__browser_navigate', 'mcp__serena__find_symbol'],
    'backend': ['mcp__postgres-readonly__execute_sql', 'mcp__serena__find_symbol'],
    'release': ['mcp__github__pull_request_read', 'mcp__docker__list_containers', 'mcp__hub__sentry_1mcp_search_issues'],
    'boards': ['mcp__hub__t-boards_1mcp_forest_set_card_meta', 'mcp__plugin_playwright_playwright__browser_navigate'],
}
EVERY_ROLE = ['mcp__hub__t-boards_1mcp_forest_set_work_state', 'mcp__plugin_claude-mem_mcp-search__work_state_write',
              'SendMessage', 'Bash']


def denied(genome, tool):
    for rule in genome['permissions']['deny']:
        pattern = '^' + re.escape(rule).replace(r'\*', '.*') + '($|__)'
        if re.match(pattern, tool):
            return rule
    return None


class GenomeTest(unittest.TestCase):
    def test_six_roles(self):
        self.assertEqual(sorted(GENOMES), sorted(NEEDED))

    def test_role_keeps_its_tools(self):
        for role, tools in NEEDED.items():
            for tool in tools + EVERY_ROLE:
                with self.subTest(role=role, tool=tool):
                    self.assertIsNone(denied(GENOMES[role], tool))

    def test_one_notion_only(self):
        for role, g in GENOMES.items():
            with self.subTest(role=role):
                self.assertEqual(denied(g, 'mcp__notion__notion-fetch'), 'mcp__notion')

    def test_team_law_loads(self):
        main_rule = os.path.join(build.ROOT, '.claude/rules/90-team-t3.md')
        for role, g in GENOMES.items():
            with self.subTest(role=role):
                self.assertFalse(any(x == main_rule or x.startswith(build.ROOT + '/**')
                                     for x in g['claudeMdExcludes']))

    def test_instance_paths_from_config(self):
        """roles.json carries no instance path: excludes are rendered from repo_root of eval/nerve/config.json."""
        with open(build.TABLE, encoding='utf-8') as f:
            self.assertNotIn('/Users/', f.read())
        for g in GENOMES.values():
            self.assertFalse(any('{root}' in x for x in g['claudeMdExcludes']))
            self.assertTrue(any(x.startswith(build.ROOT + '/worktrees/') for x in g['claudeMdExcludes']))

    def test_hook_commands_exist(self):
        """Reflex scripts exist in this tree (the instance path maps onto it); the interpreter is the instance's own."""
        for g in GENOMES.values():
            for group in g['hooks'].values():
                for entry in group:
                    for hook in entry['hooks']:
                        scripts = [p for p in shlex.split(hook['command']) if p.endswith(('.sh', '.py'))]
                        self.assertTrue(scripts, hook['command'])
                        for part in scripts:
                            self.assertTrue(part.startswith(build.REFLEX + os.sep), part)
                            local = os.path.join(build.LOCAL_REFLEX, os.path.relpath(part, build.REFLEX))
                            self.assertTrue(os.path.exists(local), local)

    def test_peer_messages_pass_the_gate(self):
        """SE-41: every role sends SendMessage through peer_gate.py (a budget of peer wakes by the nerve's share5)."""
        for role, g in GENOMES.items():
            with self.subTest(role=role):
                gates = [hook['command'] for entry in g['hooks']['PreToolUse'] if entry.get('matcher') == 'SendMessage'
                         for hook in entry['hooks']]
                self.assertEqual(len(gates), 1)
                self.assertTrue(gates[0].endswith(os.path.join(build.REFLEX, 'peer_gate.py')), gates[0])

    def test_hooks_point_to_main_checkout(self):
        for role, g in GENOMES.items():
            for group in g['hooks'].values():
                for entry in group:
                    for hook in entry['hooks']:
                        with self.subTest(role=role):
                            self.assertNotIn('/worktrees/', hook['command'])

    def test_skills_on_are_not_off(self):
        for role, spec in TABLE['roles'].items():
            for skill in spec.get('skills_on', []):
                with self.subTest(role=role, skill=skill):
                    self.assertNotIn(skill, GENOMES[role]['skillOverrides'])
                    self.assertIn(skill, TABLE['base']['skills_off'])

    def test_effort_medium_only_for_coord(self):
        for role, g in GENOMES.items():
            with self.subTest(role=role):
                self.assertEqual(g['env'].get('CLAUDE_CODE_EFFORT_LEVEL') == 'medium', role == 'coord')

    def test_every_role_compacts_at_300k_on_1m_model(self):
        """SE-62 + SE-55 (owner 13.11): the 1M model keeps one session alive, auto-compaction at 300K keeps a turn
        cheap. env and autoCompactWindow must agree: the host settings.local.json sets both to 250K, and --settings
        overrides each key on its own. SUCCESSOR_AUTO=off: else the context-threshold hook asks for a successor at
        85 % of W_eff, before the compaction."""
        for role, g in GENOMES.items():
            with self.subTest(role=role):
                self.assertIn('[1m]', g['model'])
                self.assertEqual(g['autoCompactWindow'], 300_000)
                self.assertEqual(g['env']['CLAUDE_CODE_AUTO_COMPACT_WINDOW'], str(g['autoCompactWindow']))
                self.assertEqual(g['env']['SUCCESSOR_AUTO'], 'off')


class McpServersOffTest(unittest.TestCase):
    """SE-79: deny for a whole server also turns the .mcp.json server off, so its process does not start."""

    def test_coord_turns_off_docker_and_council_release_keeps_docker(self):
        self.assertTrue({'docker', 'ai-council'} <= set(GENOMES['coord']['disabledMcpjsonServers']))
        self.assertNotIn('docker', GENOMES['release']['disabledMcpjsonServers'])
        self.assertNotIn('ai-council', GENOMES['plan']['disabledMcpjsonServers'])  # plan HR keeps the council

    def test_tool_deny_does_not_turn_the_server_off(self):
        for role, g in GENOMES.items():
            with self.subTest(role=role):
                off = g['disabledMcpjsonServers']
                self.assertIn('notion', off)  # base deny mcp__notion
                self.assertNotIn('hub', off)  # mcp__hub__sentry*, mcp__hub__cloudflare* — tools, not the server
                self.assertNotIn('claude_ai_Claude_Docs', off)  # a claude.ai connector, not a .mcp.json server

    def test_servers_off_forms(self):
        deny = ['mcp__docker', 'mcp__x__*', 'mcp__hub__sentry*', 'mcp__hub__a_tool', 'mcp__claude_ai_Docs', 'Bash',
                'mcp__a_b', 'mcp__srv__*x']
        self.assertEqual(build.servers_off(deny, ('ai-council', 'docker')), ['a_b', 'ai-council', 'docker', 'x'])

    def test_product_list_is_checked(self):
        self.assertEqual(build.product_off({}, 's'), ())
        self.assertEqual(build.product_off({'genome': {'disabledMcpjsonServers': ['ai-council']}}, 's'),
                         ('ai-council',))
        for bad in ('ai-council', [1], ['a__b'], ['a*']):
            with self.subTest(bad=bad), self.assertRaises(SystemExit):
                build.product_off({'genome': {'disabledMcpjsonServers': bad}}, 's')

    def test_taibe_turns_the_council_off_in_every_role(self):
        """Until OPS-23 Ф3 the tAIBE host has no council data (CouncilDbMissing): no role starts it there."""
        for slug, out, _root, _reflex, off, _mode in build.products():
            if slug != 'taibe':
                continue
            self.assertEqual(off, ('ai-council',))
            for role in NEEDED:
                with self.subTest(role=role), open(os.path.join(out, f'{role}.json'), encoding='utf-8') as f:
                    self.assertIn('ai-council', json.load(f)['disabledMcpjsonServers'])
            return
        self.fail('instances/ has no taibe')


class ProductGenomeTest(unittest.TestCase):
    """OPS-25 Ф3: геном каждого продукта несёт TAIBE_PRODUCT и пути своего checkout."""

    def test_every_product_has_six_roles_with_its_env_and_root(self):
        for slug, out, root, _reflex, _off, _mode in build.products():
            with self.subTest(product=slug):
                for role in NEEDED:
                    with open(os.path.join(out, f'{role}.json'), encoding='utf-8') as f:
                        g = json.load(f)
                    self.assertEqual(g['env'].get('TAIBE_PRODUCT'), slug)
                    rooted = [x for x in g['claudeMdExcludes'] if not x.startswith('/private/tmp/')]  # scratchpad — общий
                    self.assertTrue(rooted and all(x.startswith(root + '/') for x in rooted), rooted)

    def test_non_default_products_live_in_their_subfolder(self):
        rest = build.products()[1:]
        self.assertTrue(rest, 'instances/ has a second product')
        for slug, out, _root, _reflex, _off, _mode in rest:
            self.assertEqual(out, os.path.join(build.HERE, slug))


class ProductDefaultModeTest(unittest.TestCase):
    """SE-229: genome.defaultMode of a product lands in permissions.defaultMode of its role genomes.
    tAIBE sets bypassPermissions: roles ask no tool confirmations. The tests check the JSON; that Claude Code obeys
    the deny list and the hooks in this mode is the subject of a live smoke."""

    def test_taibe_genomes_carry_bypass(self):
        for slug, out, _root, _reflex, _off, mode in build.products():
            if slug != 'taibe':
                continue
            self.assertEqual(mode, 'bypassPermissions')
            for role in NEEDED:
                with open(os.path.join(out, f'{role}.json'), encoding='utf-8') as f:
                    g = json.load(f)
                with self.subTest(role=role):
                    self.assertEqual(g['permissions'].get('defaultMode'), 'bypassPermissions')
                    self.assertIn('NotebookEdit', g['permissions']['deny'])
                    text = json.dumps(g['hooks']['PreToolUse'])
                    for script in ('antigen.py', 'peer_gate.py'):
                        self.assertIn(script, text)
            return
        self.fail('instances/ has no taibe')

    def test_the_mode_adds_one_key_and_removes_nothing(self):
        with open(build.TABLE, encoding='utf-8') as f:
            table = json.load(f)
        plain = build.build(table, product='taibe')
        bypass = build.build(table, product='taibe', product_mode='bypassPermissions')
        for role in NEEDED:
            with self.subTest(role=role):
                self.assertEqual(bypass[role]['permissions'].pop('defaultMode'), 'bypassPermissions')
                self.assertEqual(bypass[role], plain[role])

    def test_merge_guard_is_a_project_hook(self):
        """merge-guard is not in the genome: it comes from .claude/settings.json of the checkout."""
        with open(os.path.join(build.HERE, '..', '..', '..', '.claude', 'settings.json'), encoding='utf-8') as f:
            groups = json.load(f)['hooks']['PreToolUse']
        guard = [g['matcher'].split('|') for g in groups if 'merge_guard_entry.py' in json.dumps(g['hooks'])]
        self.assertEqual(len(guard), 1)
        self.assertLessEqual({'Bash', 'Monitor', 'Edit', 'Write'}, set(guard[0]))

    def test_default_product_unchanged(self):
        first = build.products()[0]
        slug, out, _root, _reflex, _off, mode = first
        shared = os.path.join(build.HERE, '..', '..', '..', 'instances', '_shared.json')
        if os.path.exists(shared):
            with open(shared, encoding='utf-8') as f:  # инвариант: первый продукт — дефолтный
                self.assertEqual(json.load(f)['default_product'], slug)
        self.assertIsNone(mode)
        for role in NEEDED:
            with open(os.path.join(out, f'{role}.json'), encoding='utf-8') as f:
                self.assertNotIn('defaultMode', json.load(f)['permissions'])

    def test_mode_is_validated(self):
        for mode in build.PERMISSION_MODES:
            self.assertEqual(build.product_mode({'genome': {'defaultMode': mode}}, 's'), mode)
        self.assertIsNone(build.product_mode({}, 's'))
        self.assertIsNone(build.product_mode({'genome': {'disabledMcpjsonServers': ['x']}}, 's'))
        self.assertIsNone(build.product_mode({'genome': {'defaultMode': None}}, 's'))  # откат без удаления ключа
        for bad in ('yolo', 'plan', 1, 'BYPASS', '', ['bypassPermissions']):
            with self.subTest(bad=bad), self.assertRaises(SystemExit) as cm:
                build.product_mode({'genome': {'defaultMode': bad}}, 's')
            self.assertNotIn(cm.exception.code, (None, 0))
            self.assertIn('instances/s.json', str(cm.exception))
            self.assertIn('defaultMode', str(cm.exception))
        with self.assertRaises(SystemExit) as cm:
            build.product_mode({'genome': 'off'}, 's')
        self.assertIn('genome', str(cm.exception))


if __name__ == '__main__':
    unittest.main()
