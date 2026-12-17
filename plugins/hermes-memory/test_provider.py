"""End-to-end test for the CarrierWave native Hermes MemoryProvider plugin."""

from __future__ import annotations

import json
import sys
import tempfile
import time
import unittest
from pathlib import Path

PLUGIN_PARENT = Path(__file__).resolve().parent
REPO_ROOT = PLUGIN_PARENT.parents[1]
CLI_JS = REPO_ROOT / "server" / "dist" / "cli.js"

sys.path.insert(0, str(PLUGIN_PARENT))
from carrierwave import CarrierWaveMemoryProvider, register  # noqa: E402


class _DummyCtx:
    def __init__(self) -> None:
        self.provider = None

    def register_memory_provider(self, provider: object) -> None:
        self.provider = provider


class TestCarrierWaveHermesPlugin(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.vault = self.root / "vault"
        self.archive = self.root / "archive"
        self.index = self.root / "index.db"
        self.hermes_home = self.root / "hermes-profile"
        self.hermes_home.mkdir(parents=True, exist_ok=True)
        (self.hermes_home / "carrierwave.json").write_text(
            json.dumps({
                "vault_path": str(self.vault),
                "archive_path": str(self.archive),
                "index_path": str(self.index),
                "cli_path": str(CLI_JS),
                "host": "test-host",
                "sync_turns": True,
            }),
            encoding="utf-8",
        )

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_register_returns_fresh_instances(self) -> None:
        c1, c2 = _DummyCtx(), _DummyCtx()
        register(c1)
        register(c2)
        self.assertIsInstance(c1.provider, CarrierWaveMemoryProvider)
        self.assertIsNot(c1.provider, c2.provider)

    def test_full_lifecycle_and_subagent_readonly(self) -> None:
        provider = CarrierWaveMemoryProvider()
        self.assertTrue(provider.is_available(), provider.unavailable_reason())
        provider.initialize("sess-1", hermes_home=str(self.hermes_home), platform="cli", agent_context="primary")
        try:
            schemas = provider.get_tool_schemas()
            names = {s["name"] for s in schemas}
            self.assertIn("carrier_directory", names)
            self.assertIn("carrier_open", names)
            self.assertIn("carrier_lock", names)
            self.assertIn("carrier_query_log", names)

            # Create channel, lock a signal, verify directory + open + search
            provider.handle_tool_call(
                "carrier_channel_new",
                {"title": "Acme App", "domain": "projects", "partition": "acme-app"},
            )
            provider.handle_tool_call(
                "carrier_lock",
                {
                    "channel": "acme-app",
                    "signals": [
                        {
                            "key": "acme-app/storage/engine",
                            "kind": "decision",
                            "body": "SQLite WAL mode is the canonical local store.",
                            "sourceRef": "chat://test",
                        }
                    ],
                },
            )
            boot = provider.system_prompt_block()
            self.assertIn("Acme App", boot)

            opened = provider.handle_tool_call("carrier_open", {"channel": "acme-app"})
            self.assertIn("SQLite WAL mode", opened)

            # sync_turn writes Layer 0 JSONL asynchronously
            provider.sync_turn("Drop Postgres?", "Locked SQLite WAL.", session_id="sess-1")
            deadline = time.time() + 3.0
            jsonl_files: list[Path] = []
            while time.time() < deadline:
                jsonl_files = list((self.archive / "test-host" / "hermes-plugin").glob("*.jsonl"))
                if jsonl_files and jsonl_files[0].read_text(encoding="utf-8").strip():
                    break
                time.sleep(0.05)
            self.assertEqual(len(jsonl_files), 1)
            lines = jsonl_files[0].read_text(encoding="utf-8").strip().splitlines()
            self.assertEqual(len(lines), 2)

            # Pre-compress captures explicit rule/decision directives
            hint = provider.on_pre_compress([
                {"role": "user", "content": "Lesson learned: never run migrations on Friday."},
                {"role": "assistant", "content": "Got it."},
            ])
            self.assertIn("Lesson learned", hint)
        finally:
            provider.shutdown()

        # Subagent context must be read-only
        sub = CarrierWaveMemoryProvider()
        sub.initialize("sess-sub", hermes_home=str(self.hermes_home), agent_context="subagent")
        try:
            sub_names = {s["name"] for s in sub.get_tool_schemas()}
            self.assertIn("carrier_open", sub_names)
            self.assertNotIn("carrier_lock", sub_names)
            denied = json.loads(sub.handle_tool_call("carrier_lock", {"channel": "acme-app"}))
            self.assertIn("error", denied)
        finally:
            sub.shutdown()

    def test_scoped_profile_allowlist(self) -> None:
        # First create two channels as owner
        owner = CarrierWaveMemoryProvider()
        owner.initialize("sess-owner", hermes_home=str(self.hermes_home))
        try:
            owner.handle_tool_call("carrier_channel_new", {"title": "Alex Health", "domain": "health", "partition": "alex"})
            owner.handle_tool_call("carrier_channel_new", {"title": "Sam Health", "domain": "health", "partition": "sam"})
        finally:
            owner.shutdown()

        # Scoped guest profile only sees sam-health
        guest_home = self.root / "hermes-guest"
        guest_home.mkdir(parents=True, exist_ok=True)
        (guest_home / "carrierwave.json").write_text(
            json.dumps({
                "vault_path": str(self.vault),
                "archive_path": str(self.archive),
                "index_path": str(self.index),
                "cli_path": str(CLI_JS),
                "allowed_channels": "sam-health",
                "write_channels": "sam-health",
            }),
            encoding="utf-8",
        )
        guest = CarrierWaveMemoryProvider()
        guest.initialize("sess-guest", hermes_home=str(guest_home))
        try:
            boot = guest.system_prompt_block()
            self.assertIn("sam-health", boot)
            self.assertNotIn("alex-health", boot)
        finally:
            guest.shutdown()


if __name__ == "__main__":
    unittest.main()
