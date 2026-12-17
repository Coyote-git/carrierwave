"""Native Hermes MemoryProvider plugin for CarrierWave (v3).

Install into ``$HERMES_HOME/plugins/carrierwave/`` and activate in ``config.yaml``::

    memory:
      provider: carrierwave

Zero external Python dependencies: communicates with CarrierWave's Node 22 stdio MCP
server over a per-instance JSON-RPC 2.0 pipe so all vault compilation, SQLite FTS5,
``log_rows`` SQL queries, and partition checks stay single-source-of-truth.
"""

from __future__ import annotations

import datetime as _dt
import json
import logging
import os
import re
import shutil
import socket
import subprocess
import threading
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

logger = logging.getLogger(__name__)

# Import Hermes's live MemoryProvider contract when loaded inside Hermes, with a clean
# minimal fallback so unit tests can exercise the provider standalone.
try:
    from agent.memory_provider import (  # type: ignore[import-not-found]
        MemoryProvider,
        RecallStatus,
        is_trivial_prompt,
        spawn_context_thread,
    )
except ImportError:  # pragma: no cover - standalone test shim
    from abc import ABC, abstractmethod
    from dataclasses import dataclass

    @dataclass(frozen=True)
    class RecallStatus:  # type: ignore[no-redef]
        provider_label: str
        count: int
        glyph: str = "〰️"

    _TRIVIAL_RE = re.compile(
        r"^(yes|no|ok|okay|sure|thanks|thank you|hi|hey|hello|done|cool|nice|great)[\s!?.]*$",
        re.IGNORECASE,
    )

    def is_trivial_prompt(text: Optional[str]) -> bool:  # type: ignore[no-redef]
        s = (text or "").strip()
        return not s or s.startswith("/") or bool(_TRIVIAL_RE.match(s))

    def spawn_context_thread(  # type: ignore[no-redef]
        target: Callable[..., Any],
        *,
        name: str,
        daemon: bool = True,
        args: tuple = (),
        kwargs: Optional[dict[str, Any]] = None,
    ) -> threading.Thread:
        return threading.Thread(target=target, name=name, daemon=daemon, args=args, kwargs=kwargs or {})

    class MemoryProvider(ABC):  # type: ignore[no-redef]
        pre_compress_checkpoint_api_version = 1

        @property
        @abstractmethod
        def name(self) -> str: ...

        @abstractmethod
        def is_available(self) -> bool: ...

        @abstractmethod
        def initialize(self, session_id: str, **kwargs: Any) -> None: ...

        @abstractmethod
        def get_tool_schemas(self) -> list[dict[str, Any]]: ...

        def unavailable_reason(self) -> str:
            return ""

        def system_prompt_block(self) -> str:
            return ""

        def prefetch(self, query: str, *, session_id: str = "") -> str:
            return ""

        def queue_prefetch(self, query: str, *, session_id: str = "") -> None:
            pass

        def recall_status(self) -> Optional[RecallStatus]:
            return None

        def sync_turn(
            self,
            user_content: str,
            assistant_content: str,
            *,
            session_id: str = "",
            messages: Optional[list[dict[str, Any]]] = None,
            turn_author: Optional[dict[str, Any]] = None,
        ) -> None:
            pass

        def handle_tool_call(self, tool_name: str, args: dict[str, Any], **kwargs: Any) -> str:
            raise NotImplementedError(tool_name)

        def shutdown(self) -> None:
            pass


_WRITE_TOOLS = frozenset({
    "carrier_log",
    "carrier_capture",
    "carrier_lock",
    "carrier_close",
    "carrier_reject",
    "carrier_channel_new",
    "carrier_align",
    "carrier_ingest",
})

_TRIGGER_RE = re.compile(
    r"\b(lesson learned|how we work|rule:|do not|don't|never |always |locked |decision:)\b",
    re.IGNORECASE,
)


def _find_node_bin() -> Optional[str]:
    for candidate in (
        os.environ.get("CARRIER_NODE_BIN"),
        shutil.which("node"),
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
    ):
        if candidate and Path(candidate).is_file():
            return candidate
    return None


def _find_cli_script(explicit_path: Optional[str] = None) -> Optional[Path]:
    candidates: list[Path] = []
    if explicit_path:
        candidates.append(Path(explicit_path).expanduser())
    if os.environ.get("CARRIER_CLI_PATH"):
        candidates.append(Path(os.environ["CARRIER_CLI_PATH"]).expanduser())

    # Sibling repo checkout (when installed via symlink from plugins/hermes-memory/carrierwave)
    here = Path(__file__).resolve()
    candidates.append(here.parents[3] / "server" / "dist" / "cli.js")

    # Standard install locations
    home = Path.home()
    candidates.append(home / ".local" / "share" / "carrierwave" / "server" / "dist" / "cli.js")
    candidates.append(home / "Side_Project" / "carrierwave" / "server" / "dist" / "cli.js")

    # Global bin symlink (`carrier` -> .../server/dist/cli.js)
    which_bin = shutil.which("carrier") or shutil.which("carrierwave")
    if which_bin:
        candidates.append(Path(which_bin).resolve())

    for path in candidates:
        try:
            if path.is_file():
                return path
        except OSError:
            continue
    return None


class _McpPipeClient:
    """Thread-safe persistent stdio JSON-RPC 2.0 client bound to one provider instance."""

    def __init__(self, node_bin: str, cli_path: Path, env: dict[str, str]) -> None:
        self._node_bin = node_bin
        self._cli_path = cli_path
        self._env = env
        self._proc: Optional[subprocess.Popen[str]] = None
        self._lock = threading.Lock()
        self._next_id = 1
        self._initialized = False

    def _ensure_started(self) -> subprocess.Popen[str]:
        if self._proc is not None and self._proc.poll() is None:
            return self._proc
        self._initialized = False
        self._proc = subprocess.Popen(
            [self._node_bin, "--no-warnings", str(self._cli_path), "mcp"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
            bufsize=1,
            env=self._env,
        )
        self._send_unlocked("initialize", {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": {"name": "hermes-carrierwave", "version": "3.1.0"},
        })
        self._initialized = True
        return self._proc

    def _send_unlocked(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        proc = self._proc
        if proc is None or proc.stdin is None or proc.stdout is None:
            raise RuntimeError("CarrierWave MCP process is not running")
        req_id = self._next_id
        self._next_id += 1
        payload = json.dumps({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params})
        proc.stdin.write(payload + "\n")
        proc.stdin.flush()
        line = proc.stdout.readline()
        if not line:
            raise RuntimeError("CarrierWave MCP server closed stdout unexpectedly")
        resp = json.loads(line)
        if "error" in resp:
            err = resp["error"]
            raise RuntimeError(f"MCP error {err.get('code')}: {err.get('message')}")
        return resp.get("result", {})

    def request(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            self._ensure_started()
            try:
                return self._send_unlocked(method, params)
            except Exception:
                self._close_unlocked()
                self._ensure_started()
                return self._send_unlocked(method, params)

    def call_tool(self, name: str, arguments: dict[str, Any]) -> str:
        result = self.request("tools/call", {"name": name, "arguments": arguments})
        blocks = result.get("content", [])
        texts = [b.get("text", "") for b in blocks if isinstance(b, dict) and b.get("type") == "text"]
        text = "\n".join(t for t in texts if t)
        if result.get("isError"):
            return json.dumps({"error": text or "CarrierWave tool call failed"})
        return text

    def list_tools(self) -> list[dict[str, Any]]:
        result = self.request("tools/list", {})
        return list(result.get("tools", []))

    def _close_unlocked(self) -> None:
        proc = self._proc
        self._proc = None
        self._initialized = False
        if proc is None:
            return
        try:
            if proc.stdin:
                proc.stdin.close()
        except OSError:
            pass
        try:
            if proc.stdout:
                proc.stdout.close()
        except OSError:
            pass
        try:
            proc.terminate()
            proc.wait(timeout=2)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass

    def close(self) -> None:
        with self._lock:
            self._close_unlocked()


class CarrierWaveMemoryProvider(MemoryProvider):
    """Hermes MemoryProvider backed by a local CarrierWave Markdown + SQLite vault.

    Strict Hermes multiplexing compliance: all state (config, MCP subprocess, prefetch cache,
    archive lock) is bound per instance inside ``initialize()`` — zero module-level mutable state.
    """

    pre_compress_checkpoint_api_version = 1

    def __init__(self) -> None:
        self._hermes_home: Optional[Path] = None
        self._session_id: str = ""
        self._platform: str = ""
        self._agent_context: str = "primary"
        self._profile_name: str = "default"
        self._config: dict[str, Any] = {}
        self._client: Optional[_McpPipeClient] = None
        self._schemas_cache: Optional[list[dict[str, Any]]] = None
        self._prefetch_lock = threading.Lock()
        self._prefetch_results: dict[str, tuple[str, int]] = {}
        self._last_recall: Optional[RecallStatus] = None
        self._archive_lock = threading.Lock()
        self._sync_turns: bool = True
        self._archive_root: Path = Path.home() / "CarrierWaveRaw"
        self._host_slug: str = re.sub(r"[^a-zA-Z0-9._-]+", "-", socket.gethostname()).strip("-") or "host"

    @property
    def name(self) -> str:
        return "carrierwave"

    def _load_profile_config(self, hermes_home: Optional[Path]) -> dict[str, Any]:
        if hermes_home is None:
            return {}
        cfg_file = hermes_home / "carrierwave.json"
        if not cfg_file.is_file():
            return {}
        try:
            data = json.loads(cfg_file.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except Exception as exc:
            logger.warning("CarrierWave: failed to parse %s: %s", cfg_file, exc)
            return {}

    def is_available(self) -> bool:
        return _find_node_bin() is not None and _find_cli_script() is not None

    def unavailable_reason(self) -> str:
        if _find_node_bin() is None:
            return "Node.js 22+ not found on PATH (set CARRIER_NODE_BIN or install Node 22+)."
        if _find_cli_script() is None:
            return (
                "CarrierWave CLI not found. Install CarrierWave (npm run build) or set "
                "CARRIER_CLI_PATH=/path/to/carrierwave/server/dist/cli.js."
            )
        return ""

    def initialize(self, session_id: str, **kwargs: Any) -> None:
        self._session_id = session_id or ""
        hermes_home_raw = kwargs.get("hermes_home")
        self._hermes_home = Path(hermes_home_raw).expanduser() if hermes_home_raw else None
        self._platform = str(kwargs.get("platform") or "")
        self._agent_context = str(kwargs.get("agent_context") or "primary")
        self._profile_name = (
            str(kwargs.get("agent_identity") or "")
            or (self._hermes_home.name if self._hermes_home else "default")
        )
        self._config = self._load_profile_config(self._hermes_home)
        self._sync_turns = bool(self._config.get("sync_turns", True))

        env = os.environ.copy()
        if self._config.get("vault_path"):
            env["CARRIER_VAULT"] = str(Path(self._config["vault_path"]).expanduser())
        if self._config.get("archive_path"):
            env["CARRIER_ARCHIVE"] = str(Path(self._config["archive_path"]).expanduser())
        if self._config.get("index_path"):
            env["CARRIER_INDEX"] = str(Path(self._config["index_path"]).expanduser())
        if self._config.get("allowed_channels"):
            env["CARRIER_ALLOWED_CHANNELS"] = str(self._config["allowed_channels"])
        if self._config.get("write_channels"):
            env["CARRIER_WRITE_CHANNELS"] = str(self._config["write_channels"])
        if self._config.get("host"):
            env["CARRIER_HOST"] = str(self._config["host"])

        self._archive_root = Path(env.get("CARRIER_ARCHIVE", str(Path.home() / "CarrierWaveRaw"))).expanduser()
        self._host_slug = (
            re.sub(r"[^a-zA-Z0-9._-]+", "-", env.get("CARRIER_HOST") or socket.gethostname()).strip("-")
            or "host"
        )

        node_bin = _find_node_bin()
        cli_path = _find_cli_script(self._config.get("cli_path"))
        if node_bin and cli_path:
            self._client = _McpPipeClient(node_bin, cli_path, env)
        self._schemas_cache = None

    def system_prompt_block(self) -> str:
        if self._client is None:
            return ""
        try:
            directory = self._client.call_tool("carrier_directory", {}).strip()
        except Exception as exc:
            logger.debug("CarrierWave directory read failed: %s", exc)
            return ""
        if not directory:
            return ""
        return (
            "## CarrierWave Memory (Tier 0 Directory)\n"
            "Use `carrier_open` on the relevant channel before answering stateful questions; "
            "expand `→ signals/<id>.md` pointers when relevant, use `carrier_query_log` for numeric "
            "log tables, and `carrier_search` for cold archive lookup. Never cross partitions.\n\n"
            f"{directory[:6000]}"
        )

    def get_tool_schemas(self) -> list[dict[str, Any]]:
        if self._client is None:
            return []
        if self._schemas_cache is not None:
            return self._schemas_cache
        try:
            mcp_tools = self._client.list_tools()
        except Exception as exc:
            logger.warning("CarrierWave tools/list failed: %s", exc)
            return []

        read_only = self._agent_context == "subagent"
        schemas: list[dict[str, Any]] = []
        for tool in mcp_tools:
            tname = tool.get("name", "")
            if not tname:
                continue
            if read_only and tname in _WRITE_TOOLS:
                continue
            schemas.append({
                "name": tname,
                "description": tool.get("description", ""),
                "parameters": tool.get("inputSchema", {"type": "object", "properties": {}}),
            })
        self._schemas_cache = schemas
        return schemas

    def handle_tool_call(self, tool_name: str, args: dict[str, Any], **kwargs: Any) -> str:
        if self._client is None:
            return json.dumps({"error": "CarrierWave provider is not initialized"})
        if self._agent_context == "subagent" and tool_name in _WRITE_TOOLS:
            return json.dumps({"error": f"Subagents are read-only on CarrierWave; refused `{tool_name}`."})
        try:
            text = self._client.call_tool(tool_name, args or {})
            try:
                json.loads(text)
                return text
            except ValueError:
                return json.dumps({"result": text})
        except Exception as exc:
            return json.dumps({"error": str(exc)})

    def queue_prefetch(self, query: str, *, session_id: str = "") -> None:
        if self._client is None or is_trivial_prompt(query):
            return
        sid = session_id or self._session_id or "default"
        cleaned = " ".join(query.strip().split())[:220]
        if len(cleaned) < 4:
            return

        def _worker() -> None:
            if self._client is None:
                return
            try:
                raw = self._client.call_tool("carrier_search", {"query": cleaned, "limit": 5})
                lines = [ln for ln in raw.splitlines() if ln.strip()]
                if not lines or "no matches" in raw.lower():
                    with self._prefetch_lock:
                        self._prefetch_results.pop(sid, None)
                    return
                hit_count = sum(1 for ln in lines if ln.lstrip().startswith(("-", "[", "1.", "2.", "3.", "4.", "5.")))
                snippet = raw.strip()[:2400]
                with self._prefetch_lock:
                    self._prefetch_results[sid] = (snippet, max(1, hit_count))
            except Exception as exc:
                logger.debug("CarrierWave prefetch failed: %s", exc)

        spawn_context_thread(_worker, name=f"carrierwave-prefetch-{sid[:12]}").start()

    def prefetch(self, query: str, *, session_id: str = "") -> str:
        sid = session_id or self._session_id or "default"
        if is_trivial_prompt(query):
            self._last_recall = None
            return ""
        with self._prefetch_lock:
            entry = self._prefetch_results.pop(sid, None)
        if not entry:
            self._last_recall = None
            return ""
        text, count = entry
        self._last_recall = RecallStatus(provider_label="CarrierWave", count=count, glyph="〰️")
        return f"<carrierwave-recall>\n{text}\n</carrierwave-recall>"

    def recall_status(self) -> Optional[RecallStatus]:
        return self._last_recall

    def sync_turn(
        self,
        user_content: str,
        assistant_content: str,
        *,
        session_id: str = "",
        messages: Optional[list[dict[str, Any]]] = None,
        turn_author: Optional[dict[str, Any]] = None,
    ) -> None:
        if not self._sync_turns or self._agent_context != "primary":
            return
        sid = session_id or self._session_id or "unknown"
        now = _dt.datetime.now(_dt.timezone.utc).isoformat().replace("+00:00", "Z")
        date_str = now[:10]
        profile_slug = re.sub(r"[^a-zA-Z0-9._-]+", "-", self._profile_name).strip("-") or "default"

        def _write() -> None:
            try:
                out_dir = self._archive_root / self._host_slug / "hermes-plugin"
                out_dir.mkdir(parents=True, exist_ok=True)
                out_file = out_dir / f"{profile_slug}-{date_str}.jsonl"
                records = []
                if user_content:
                    records.append({
                        "ts": now,
                        "sessionId": sid,
                        "source": "hermes-plugin",
                        "profile": profile_slug,
                        "platform": self._platform,
                        "role": "user",
                        "author": (turn_author or {}).get("name") if isinstance(turn_author, dict) else None,
                        "text": user_content,
                    })
                if assistant_content:
                    records.append({
                        "ts": now,
                        "sessionId": sid,
                        "source": "hermes-plugin",
                        "profile": profile_slug,
                        "platform": self._platform,
                        "role": "assistant",
                        "text": assistant_content,
                    })
                if not records:
                    return
                with self._archive_lock:
                    with out_file.open("a", encoding="utf-8") as fh:
                        for rec in records:
                            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")
            except Exception as exc:
                logger.debug("CarrierWave sync_turn archive append failed: %s", exc)

        spawn_context_thread(_write, name=f"carrierwave-sync-{sid[:12]}").start()

    def on_pre_compress(self, messages: list[dict[str, Any]]) -> str:
        """Surface directive/decision lines about to be compacted so they aren't lost."""
        flagged: list[str] = []
        for msg in messages:
            if not isinstance(msg, dict) or msg.get("role") not in ("user", "assistant"):
                continue
            content = msg.get("content")
            if not isinstance(content, str):
                continue
            for line in content.splitlines():
                stripped = line.strip()
                if len(stripped) < 12:
                    continue
                if _TRIGGER_RE.search(stripped):
                    flagged.append(f"- [{msg['role']}] {stripped[:200]}")
                    if len(flagged) >= 8:
                        break
            if len(flagged) >= 8:
                break
        if not flagged:
            return ""
        return (
            "CarrierWave pre-compaction note: preserve these directives/decisions and consider "
            "recording durable ones with `carrier_capture` (status: provisional):\n"
            + "\n".join(flagged)
        )

    def on_session_switch(
        self,
        new_session_id: str,
        *,
        parent_session_id: str = "",
        reset: bool = False,
        rewound: bool = False,
        **kwargs: Any,
    ) -> None:
        if reset:
            with self._prefetch_lock:
                self._prefetch_results.pop(self._session_id, None)
            self._last_recall = None
        self._session_id = new_session_id or self._session_id

    def get_config_schema(self) -> list[dict[str, Any]]:
        return [
            {
                "key": "vault_path",
                "type": "text",
                "description": "Path to your CarrierWave Obsidian Markdown vault (default: ~/CarrierWave — avoid ~/Documents on macOS to prevent TCC EPERM lockouts)",
                "default": "~/CarrierWave",
            },
            {
                "key": "archive_path",
                "type": "text",
                "description": "Path to immutable Layer 0 raw Archive (default: ~/CarrierWaveRaw)",
                "default": "~/CarrierWaveRaw",
            },
            {
                "key": "cli_path",
                "type": "text",
                "description": "Path to CarrierWave server/dist/cli.js (auto-detected if installed globally)",
                "default": "",
            },
            {
                "key": "allowed_channels",
                "type": "text",
                "description": "Optional comma-separated read allowlist (CARRIER_ALLOWED_CHANNELS)",
                "default": "",
            },
            {
                "key": "write_channels",
                "type": "text",
                "description": "Optional comma-separated write allowlist (CARRIER_WRITE_CHANNELS)",
                "default": "",
            },
            {
                "key": "sync_turns",
                "type": "boolean",
                "description": "Append completed turns to Layer 0 JSONL Archive automatically",
                "default": True,
            },
        ]

    def save_config(self, values: dict[str, Any], hermes_home: str) -> None:
        target = Path(hermes_home).expanduser() / "carrierwave.json"
        target.parent.mkdir(parents=True, exist_ok=True)
        clean = {k: v for k, v in values.items() if v != "" and v is not None}
        target.write_text(json.dumps(clean, indent=2) + "\n", encoding="utf-8")

    def shutdown(self) -> None:
        if self._client is not None:
            self._client.close()
            self._client = None
        self._schemas_cache = None


def register(ctx: Any) -> None:
    """Hermes plugin entry point: construct a fresh provider instance per load."""
    ctx.register_memory_provider(CarrierWaveMemoryProvider())
