"""
mcp_bridge.server_mcp  (FastMCP 4.x)
~~~~~~~~~~~~~~~~~~~~
Espone tutti i tool MCP aggregati come **server MCP Streamable HTTP** (/mcp),
accessibile da qualsiasi client MCP sulla LAN (Claude Desktop, altri bridge, ecc.).

    LAN client (MCP) ──Streamable HTTP──► questo server ──stdio──► [blender, mnheme, ...]

Endpoint
--------
POST/GET/DELETE /mcp   MCP Streamable HTTP (risposte in streaming SSE)
GET   /health          Health check (200 = ok, 503 = degraded)
GET   /metrics         Metriche JSON
GET   /v1/status       Stato runtime
GET   /v1/models       Modello fittizio (compatibilità console)
POST  /v1/llm/models   Elenco modelli del backend LLM ({base_url, api_key} opzionali)
GET   /v1/tools        Tool in formato OpenAI
GET   /v1/tools/state  Tool disabilitati (PATCH {"disabled": [...]} per cambiarli)
GET   /v1/skills       Lista skill (cartella EPISTYLION_SKILLS_DIR o ./skills)
GET   /v1/chats        Chat salvate su disco (JSON): elenco
GET/POST/DELETE /v1/chats/{id}  Legge / salva (upsert) / elimina una chat
PATCH /v1/config       No-op di compatibilità

Variabili d'ambiente
--------------------
EPISTYLION_API_KEY       Se impostata, richiede Authorization: Bearer <key> o X-Api-Key: <key>
EPISTYLION_LOG_LEVEL     DEBUG / INFO / WARNING / ERROR  (default: INFO)
EPISTYLION_LOG_FORMAT    json / text                     (default: json)
EPISTYLION_CORS_ORIGINS  Origini CORS separate da virgola (default: *)
EPISTYLION_RATE_LIMIT    Richieste/minuto per IP, 0=disabilitato (default: 0)
EPISTYLION_HOST          Host di ascolto (default: 0.0.0.0)
EPISTYLION_PORT          Porta di ascolto (default: 9000)
EPISTYLION_CHATS_DIR     Cartella delle chat JSON (default: ./chats accanto a questo file)
"""

from __future__ import annotations

import json
import logging
import math
import os
import re
import statistics
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
import uvicorn
from fastmcp import FastMCP
from fastmcp.exceptions import ToolError
from fastmcp.tools import Tool, ToolResult
from starlette.middleware import Middleware
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse, Response, StreamingResponse

from epistylion import MCPBridge
from config import BridgeConfig, load_config
from registry import mcp_result_to_string

try:  # pacchetto epistylion (skills.py vive lì) oppure file accanto al server
    from epistylion.skills import SkillRegistry
except ImportError:  # pragma: no cover
    from skills import SkillRegistry

# ── logging strutturato ───────────────────────────────────────────────────────

_LOG_FORMAT = os.getenv("EPISTYLION_LOG_FORMAT", "json").lower()
_LOG_LEVEL = os.getenv("EPISTYLION_LOG_LEVEL", "INFO").upper()


class _JsonFormatter(logging.Formatter):
    """Serializza ogni LogRecord come riga JSON (Loki / ELK / Datadog ready)."""

    def format(self, record: logging.LogRecord) -> str:
        record.message = record.getMessage()
        doc: dict[str, Any] = {
            "ts": self.formatTime(record, "%Y-%m-%dT%H:%M:%S"),
            "level": record.levelname,
            "logger": record.name,
            "msg": record.message,
        }
        for k, v in record.__dict__.items():
            if k not in logging.LogRecord.__dict__ and not k.startswith("_") \
                    and k not in doc and k not in ("message", "asctime"):
                doc[k] = v
        if record.exc_info:
            doc["exc"] = self.formatException(record.exc_info)
        return json.dumps(doc, ensure_ascii=False, default=str)


def _setup_logging() -> None:
    handler = logging.StreamHandler()
    if _LOG_FORMAT == "json":
        handler.setFormatter(_JsonFormatter())
    else:
        handler.setFormatter(logging.Formatter(
            "%(asctime)s %(levelname)-8s %(name)s  %(message)s"
        ))
    root = logging.getLogger()
    root.setLevel(getattr(logging, _LOG_LEVEL, logging.INFO))
    root.handlers = [handler]


_setup_logging()
logger = logging.getLogger("epistylion.server_mcp")

# ── metriche in memoria ───────────────────────────────────────────────────────


class _Metrics:
    """Contatori e percentili leggeri, esportati come JSON da /metrics."""

    def __init__(self) -> None:
        self.started_at: float = time.time()
        self.requests_total = 0
        self.requests_ok = 0
        self.requests_error = 0
        self.requests_auth_fail = 0
        self.requests_rate_limit = 0
        self.tool_calls_total = 0
        self.tool_calls_error = 0
        self.stream_requests = 0
        self._latencies: list[float] = []
        self._tool_latencies: list[float] = []
        self.by_path: dict[str, int] = {}
        self.by_tool: dict[str, int] = {}
        self._rate_windows: dict[str, list[float]] = {}

    @staticmethod
    def _append(buf: list[float], value: float) -> None:
        buf.append(value)
        if len(buf) > 1000:
            del buf[0]

    def record_request(self, path: str, status: int, latency_ms: float) -> None:
        self.requests_total += 1
        self.by_path[path] = self.by_path.get(path, 0) + 1
        self._append(self._latencies, latency_ms)
        if status < 400:
            self.requests_ok += 1
        else:
            self.requests_error += 1

    def record_tool(self, tool_name: str, latency_ms: float, error: bool = False) -> None:
        self.tool_calls_total += 1
        self.by_tool[tool_name] = self.by_tool.get(tool_name, 0) + 1
        self._append(self._tool_latencies, latency_ms)
        if error:
            self.tool_calls_error += 1

    @staticmethod
    def _percentiles(data: list[float]) -> dict[str, float]:
        if not data:
            return {"p50": 0, "p95": 0, "p99": 0, "min": 0, "max": 0, "mean": 0}
        s = sorted(data)

        def p(pct: float) -> float:
            return s[min(int(len(s) * pct / 100), len(s) - 1)]

        return {
            "p50": round(p(50), 2), "p95": round(p(95), 2), "p99": round(p(99), 2),
            "min": round(s[0], 2), "max": round(s[-1], 2),
            "mean": round(statistics.mean(s), 2),
        }

    def snapshot(self) -> dict[str, Any]:
        return {
            "uptime_s": round(time.time() - self.started_at, 1),
            "requests_total": self.requests_total,
            "requests_ok": self.requests_ok,
            "requests_error": self.requests_error,
            "requests_auth_fail": self.requests_auth_fail,
            "requests_rate_limit": self.requests_rate_limit,
            "stream_requests": self.stream_requests,
            "tool_calls_total": self.tool_calls_total,
            "tool_calls_error": self.tool_calls_error,
            "latency_ms": self._percentiles(self._latencies),
            "tool_latency_ms": self._percentiles(self._tool_latencies),
            "by_path": dict(self.by_path),
            "by_tool": dict(self.by_tool),
        }


_metrics = _Metrics()

# ── middleware (Starlette) ────────────────────────────────────────────────────

_API_KEY = os.getenv("EPISTYLION_API_KEY", "")
_CORS_ORIGINS = [o.strip() for o in os.getenv(
    "EPISTYLION_CORS_ORIGINS", "*").split(",")]
_RATE_LIMIT = int(os.getenv("EPISTYLION_RATE_LIMIT", "0"))
# Header richiesti dai client MCP browser-based (vedi docs: HTTP Deployment > CORS)
_CORS_HEADERS = "Content-Type, Authorization, X-Api-Key, Mcp-Session-Id, Mcp-Protocol-Version"
_CORS_EXPOSE = "Mcp-Session-Id, X-Request-Id"


class RequestLoggingMiddleware(BaseHTTPMiddleware):
    """Aggiunge X-Request-Id e log strutturato a ogni richiesta."""

    async def dispatch(self, request: Request, call_next):
        req_id = str(uuid.uuid4())
        started = time.perf_counter()
        client_ip = (request.headers.get("X-Forwarded-For") or
                     (request.client.host if request.client else "unknown"))

        request.state.request_id = req_id
        request.state.client_ip = client_ip

        if request.url.path == "/mcp":
            _metrics.stream_requests += 1

        logger.info("request_in", extra={
            "req_id": req_id, "method": request.method, "path": request.url.path,
            "client_ip": client_ip, "ua": request.headers.get("user-agent", ""),
        })

        response = await call_next(request)

        latency_ms = (time.perf_counter() - started) * 1000
        _metrics.record_request(
            request.url.path, response.status_code, latency_ms)
        logger.info("request_out", extra={
            "req_id": req_id, "method": request.method, "path": request.url.path,
            "status": response.status_code, "latency_ms": round(latency_ms, 2),
            "client_ip": client_ip,
        })

        response.headers["X-Request-Id"] = req_id
        return response


class AuthMiddleware(BaseHTTPMiddleware):
    """Valida l'API key se EPISTYLION_API_KEY è impostata. Bypassa /health e /metrics."""

    SKIP = {"/health", "/metrics"}

    async def dispatch(self, request: Request, call_next):
        if not _API_KEY or request.url.path in self.SKIP:
            return await call_next(request)

        auth = request.headers.get("Authorization", "")
        x_key = request.headers.get("X-Api-Key", "")
        token = auth.removeprefix("Bearer ").strip(
        ) if auth.startswith("Bearer ") else ""

        if token != _API_KEY and x_key != _API_KEY:
            _metrics.requests_auth_fail += 1
            logger.warning("auth_fail", extra={
                "req_id": getattr(request.state, "request_id", "-"),
                "path": request.url.path,
                "client_ip": getattr(request.state, "client_ip", "?"),
            })
            return JSONResponse(
                {"error": {"message": "Unauthorized",
                           "type": "auth_error", "code": 401}},
                status_code=401,
            )
        return await call_next(request)


class RateLimitMiddleware(BaseHTTPMiddleware):
    """Sliding window per IP. Disabilitato se EPISTYLION_RATE_LIMIT=0."""

    SKIP = {"/health", "/metrics"}

    async def dispatch(self, request: Request, call_next):
        if not _RATE_LIMIT or request.url.path in self.SKIP:
            return await call_next(request)

        ip = getattr(request.state, "client_ip",
                     request.client.host if request.client else "?")
        now = time.time()
        win = _metrics._rate_windows.setdefault(ip, [])
        while win and now - win[0] > 60:
            win.pop(0)

        if len(win) >= _RATE_LIMIT:
            _metrics.requests_rate_limit += 1
            retry_after = math.ceil(60 - (now - win[0]))
            logger.warning("rate_limit", extra={
                "client_ip": ip, "path": request.url.path,
                "req_id": getattr(request.state, "request_id", "-"),
            })
            return JSONResponse(
                {"error": {"message": "Too Many Requests",
                           "type": "rate_limit_error", "code": 429}},
                status_code=429,
                headers={"Retry-After": str(retry_after)},
            )

        win.append(now)
        return await call_next(request)


class CORSMiddleware(BaseHTTPMiddleware):
    """CORS con origini configurabili tramite EPISTYLION_CORS_ORIGINS."""

    async def dispatch(self, request: Request, call_next):
        origin = request.headers.get("origin", "")
        allowed = "*" in _CORS_ORIGINS or origin in _CORS_ORIGINS
        origin_hdr = origin if allowed and origin else "*"

        if request.method == "OPTIONS":
            return Response(status_code=204, headers={
                "Access-Control-Allow-Origin": origin_hdr,
                "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
                "Access-Control-Allow-Headers": _CORS_HEADERS,
                "Access-Control-Expose-Headers": _CORS_EXPOSE,
                "Access-Control-Max-Age": "86400",
            })

        response = await call_next(request)
        response.headers["Access-Control-Allow-Origin"] = origin_hdr
        response.headers["Access-Control-Allow-Headers"] = _CORS_HEADERS
        response.headers["Access-Control-Expose-Headers"] = _CORS_EXPOSE
        return response


# ── stato globale ─────────────────────────────────────────────────────────────

_bridge: MCPBridge | None = None
_config: BridgeConfig | None = None
_use_qualified_names: bool = True
_disabled_tools: set[str] = set()
# nome esposto -> nome originale nel server stdio
_backend_names: dict[str, str] = {}
# runtime LLM (sovrascrivibile dalla webapp via /v1/config e body richieste)
_llm_base_url: str = ""
_llm_api_key: str = ""
_llm_model: str = ""

# ── tool proxy ────────────────────────────────────────────────────────────────


class ProxyTool(Tool):
    """Tool che inoltra la chiamata al server MCP sottostante tramite il bridge.

    Docs (fastmcp.tools.base): Tool.run(arguments) -> ToolResult.
    """

    async def run(self, arguments: dict[str, Any]) -> ToolResult:
        assert _bridge is not None, "bridge non inizializzato"
        backend = _backend_names.get(self.name, self.name)
        t0 = time.perf_counter()
        try:
            raw = await _bridge.client.call_tool(backend, arguments)
            text = mcp_result_to_string(raw)
        except Exception as exc:
            _metrics.record_tool(
                self.name, (time.perf_counter() - t0) * 1000, error=True)
            logger.error("Errore tool '%s': %s", self.name, exc)
            # ToolError: il messaggio arriva sempre al client (docs: Error Handling)
            raise ToolError(f"[ERRORE] {exc}") from exc

        _metrics.record_tool(self.name, (time.perf_counter() - t0) * 1000)
        return ToolResult(content=text)


def _register_tools(server: FastMCP) -> int:
    """Registra sul server FastMCP tutti i tool del registry del bridge."""
    assert _bridge is not None
    _backend_names.clear()
    count = 0
    for entry in _bridge.registry.all_entries():
        tool = entry.tool
        exposed = entry.qualified_name if _use_qualified_names else tool.name
        _backend_names[exposed] = tool.name
        server.add_tool(ProxyTool(
            name=exposed,
            description=tool.description or f"Tool dal server '{entry.server_name}'",
            parameters=tool.input_schema or {
                "type": "object", "properties": {}},
        ))
        count += 1
    return count


def _apply_disabled(server: FastMCP, new: set[str]) -> None:
    """Allinea la visibilità usando enable()/disable() (docs: Component Visibility).

    Le chiamate successive sovrascrivono le precedenti, quindi basta
    riabilitare i tool tolti dalla lista e disabilitare quelli nuovi.
    """
    global _disabled_tools
    to_enable = _disabled_tools - new
    to_disable = new - _disabled_tools
    if to_enable:
        server.enable(names=to_enable, components={"tool"})
    if to_disable:
        server.disable(names=to_disable, components={"tool"})
    _disabled_tools = set(new)


# ── lifespan ──────────────────────────────────────────────────────────────────


@asynccontextmanager
async def _lifespan(server: FastMCP):
    global _bridge
    assert _config is not None, "config non impostata: usa build_server()"

    _bridge = MCPBridge(_config)
    errors = await _bridge.connect()
    if errors:
        logger.warning("Server MCP non connessi: %s", list(errors.keys()))

    n = _register_tools(server)
    logger.info("MCP Proxy pronto: %d tool registrati", n)
    try:
        yield {}
    finally:
        await _bridge.disconnect()


# ── server + rotte REST ───────────────────────────────────────────────────────


# ── chat salvate su disco (un file JSON per chat) ────────────────────────────
_CHATS_DIR = Path(os.getenv("EPISTYLION_CHATS_DIR")
                  or (Path(__file__).resolve().parent / "chats"))
_CHAT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_CHAT_MAX_BYTES = 20 * 1024 * 1024


def _chat_file(chat_id: str) -> Path | None:
    """Percorso sicuro del file di una chat (None se l'id non è valido)."""
    if not _CHAT_ID_RE.match(chat_id or ""):
        return None
    return _CHATS_DIR / f"{chat_id}.json"


def _skills_registry() -> SkillRegistry:
    """Registry skill, riletto a ogni richiesta (nuove skill senza riavvio).

    Cartella: EPISTYLION_SKILLS_DIR, altrimenti ./skills (cwd) o skills/
    accanto a questo file.
    """
    env = os.getenv("EPISTYLION_SKILLS_DIR")
    candidates = [Path(env)] if env else [
        Path("skills"), Path(__file__).resolve().parent / "skills"]
    for c in candidates:
        if c.is_dir():
            return SkillRegistry(c)
    return SkillRegistry(candidates[0])


async def _exec_tool(name: str, args: dict[str, Any]) -> str:
    """Esegue un tool MCP e registra le metriche. Non solleva mai."""
    t0 = time.perf_counter()
    try:
        raw = await _bridge.client.call_tool(_backend_names.get(name, name), args)
        result = mcp_result_to_string(raw)
        _metrics.record_tool(name, (time.perf_counter() - t0) * 1000)
        return result
    except Exception as exc:
        _metrics.record_tool(name, (time.perf_counter() - t0) * 1000, error=True)
        return f"[ERRORE] {exc}"


async def _stream_agent_loop(url: str, headers: dict, body: dict, max_steps: int):
    """Loop agentico in STREAMING vero: thought e testo vengono inoltrati
    token per token; i tool_calls vengono accumulati, eseguiti, e si riparte."""
    messages = list(body["messages"])

    def sse(delta: dict | None = None, **extra: Any) -> bytes:
        payload = {"choices": [{"delta": delta or {}, "index": 0}], **extra}
        return f"data: {json.dumps(payload)}\n\n".encode()

    def err(msg: str) -> bytes:
        return f"data: {json.dumps({'error': {'message': msg}})}\n\n".encode()

    try:
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(300.0, connect=10.0)
        ) as client:
            for step in range(max_steps + 1):
                last = step == max_steps
                req = {**body, "messages": messages, "stream": True}
                if last:  # ultimo giro: niente tool, forza una risposta
                    req.pop("tools", None)
                    req.pop("tool_choice", None)

                content = ""
                calls: dict[int, dict[str, str]] = {}

                async with client.stream(
                    "POST", url, json=req, headers=headers
                ) as up:
                    if up.status_code != 200:
                        raw = (await up.aread()).decode("utf-8", "replace")[:300]
                        yield err(f"LLM backend {up.status_code}: {raw}")
                        return
                    async for line in up.aiter_lines():
                        if not line.startswith("data:"):
                            continue
                        data = line[5:].strip()
                        if data == "[DONE]":
                            break
                        try:
                            ch = json.loads(data)
                        except json.JSONDecodeError:
                            continue
                        if ch.get("error"):
                            e = ch["error"]
                            yield err(str(e.get("message") if isinstance(e, dict) else e))
                            return
                        choices = ch.get("choices") or []
                        if not choices:
                            continue
                        d = choices[0].get("delta") or {}

                        r = d.get("reasoning_content") or d.get("reasoning")
                        if r:
                            yield sse({"reasoning_content": r})
                        c = d.get("content")
                        if c:
                            content += c
                            yield sse({"content": c})
                        for tc in d.get("tool_calls") or []:
                            slot = calls.setdefault(
                                tc.get("index", 0),
                                {"id": "", "name": "", "arguments": ""})
                            if tc.get("id"):
                                slot["id"] = tc["id"]
                            fn = tc.get("function") or {}
                            if fn.get("name"):
                                slot["name"] += fn["name"]
                            if fn.get("arguments"):
                                slot["arguments"] += fn["arguments"]

                if not calls or last:
                    yield b"data: [DONE]\n\n"
                    return

                tool_calls = [{
                    "id": calls[i]["id"] or f"call_{uuid.uuid4().hex[:12]}",
                    "type": "function",
                    "function": {"name": calls[i]["name"],
                                 "arguments": calls[i]["arguments"] or "{}"},
                } for i in sorted(calls)]
                messages.append({"role": "assistant",
                                 "content": content or None,
                                 "tool_calls": tool_calls})

                for tc in tool_calls:
                    name = tc["function"]["name"]
                    try:
                        args = json.loads(tc["function"]["arguments"])
                    except json.JSONDecodeError:
                        args = {}
                    result = await _exec_tool(name, args)
                    yield sse(_mcp_tool={"tool": name, "args": args,
                                         "result": result})
                    messages.append({"role": "tool",
                                     "tool_call_id": tc["id"],
                                     "content": result})
    except Exception as exc:
        logger.error("llm_stream_error", extra={"error": str(exc)})
        yield err(f"LLM backend unreachable: {exc}")


async def _run_agent_loop(
    client: httpx.AsyncClient, url: str, headers: dict, body: dict, max_steps: int
) -> dict[str, Any]:
    """Chiama l'LLM ripetutamente finché non smette di chiedere tool."""
    messages = list(body["messages"])
    executed: list[dict[str, Any]] = []
    thoughts: list[str] = []
    data: dict[str, Any] = {}

    for step in range(max_steps):
        req = {**body, "messages": messages, "stream": False}
        resp = await client.post(url, json=req, headers=headers)
        data = resp.json()
        if resp.status_code != 200 or "error" in data:
            return data

        msg = data["choices"][0]["message"]
        th = msg.get("reasoning_content") or msg.get("reasoning")
        if th:
            thoughts.append(str(th))
        tool_calls = msg.get("tool_calls") or []
        if not tool_calls:
            break  # risposta finale

        messages.append(msg)
        for tc in tool_calls:
            name = tc["function"]["name"]
            try:
                args = json.loads(tc["function"].get("arguments") or "{}")
            except json.JSONDecodeError:
                args = {}
            result = await _exec_tool(name, args)
            executed.append({"tool": name, "args": args, "result": result})
            messages.append({
                "role": "tool",
                "tool_call_id": tc["id"],
                "content": result,
            })
    else:
        # max_steps esaurito: ultimo giro senza tool per forzare una risposta
        req = {**body, "messages": messages, "stream": False}
        req.pop("tools", None)
        req.pop("tool_choice", None)
        data = (await client.post(url, json=req, headers=headers)).json()

    data["_mcp_tool_calls"] = executed
    data["_reasoning"] = "\n\n".join(thoughts)
    return data


def build_server(config: BridgeConfig, use_qualified_names: bool = True) -> FastMCP:
    global _config, _use_qualified_names, _llm_base_url, _llm_api_key, _llm_model
    _config = config
    _use_qualified_names = use_qualified_names
    _llm_base_url = (config.llm.base_url or "").rstrip("/")
    _llm_api_key = config.llm.api_key or ""
    _llm_model = config.llm.model or "local-model"

    server = FastMCP("mcp-bridge-proxy", lifespan=_lifespan)

    # Le custom route di FastMCP vanno nella stessa app di /mcp (docs: Health Checks)

    @server.custom_route("/health", methods=["GET"])
    async def handle_health(request: Request) -> JSONResponse:
        if not _bridge:
            return JSONResponse({"status": "starting"}, status_code=503)
        connections = _bridge.client.get_connections()
        total = len(_config.servers)
        connected = sum(1 for c in connections.values() if c.is_connected)
        degraded = total > 0 and connected < total
        return JSONResponse(
            {
                "status": "degraded" if degraded else "ok",
                "servers_total": total,
                "servers_connected": connected,
                "total_tools": len(_bridge.registry.all_entries()),
                "uptime_s": round(time.time() - _metrics.started_at, 1),
            },
            status_code=503 if degraded else 200,
        )

    @server.custom_route("/metrics", methods=["GET"])
    async def handle_metrics(request: Request) -> JSONResponse:
        return JSONResponse(_metrics.snapshot())

    @server.custom_route("/v1/status", methods=["GET"])
    async def handle_status(request: Request) -> JSONResponse:
        if not _bridge:
            return JSONResponse({"status": "starting"}, status_code=503)
        servers_detail = {
            name: {
                "connected": conn.is_connected,
                "tools": [t.name for t in conn.tools],
                "tool_count": len(conn.tools),
            }
            for name, conn in _bridge.client.get_connections().items()
        }
        return JSONResponse({
            "status": "ok",
            "uptime_s": round(time.time() - _metrics.started_at, 1),
            "llm_backend": _llm_base_url or "—",
            "llm_model": _llm_model or "—",
            "max_steps": 0,
            "auth_enabled": bool(_API_KEY),
            "rate_limit_rpm": _RATE_LIMIT,
            "transport": "streamable-http",
            "servers": servers_detail,
            "total_tools": len(_bridge.registry.all_entries()),
            "skills": _skills_registry().list(),
        })

    @server.custom_route("/v1/models", methods=["GET"])
    async def handle_models(request: Request) -> JSONResponse:
        tool_count = len(_bridge.registry.all_entries()) if _bridge else 0
        return JSONResponse({
            "object": "list",
            "data": [{
                "id": "epistylion-mcp-proxy",
                "object": "model",
                "created": int(time.time()),
                "owned_by": "epistylion",
                "description": f"MCP aggregation proxy — {tool_count} tool MCP",
            }],
        })

    @server.custom_route("/v1/tools", methods=["GET"])
    async def handle_tools(request: Request) -> JSONResponse:
        if not _bridge:
            return JSONResponse({"object": "list", "count": 0, "by_server": {}, "tools": []})
        qualified = request.query_params.get(
            "qualified", "false").lower() == "true"
        tools = _bridge.get_openai_tools(use_qualified_names=qualified)
        return JSONResponse({
            "object": "list",
            "count": len(tools),
            "by_server": _bridge.registry.summary(),
            "tools": tools,
        })

    @server.custom_route("/v1/skills", methods=["GET"])
    async def handle_skills(request: Request) -> JSONResponse:
        reg = _skills_registry()
        return JSONResponse({"skills": reg.list(), "dir": str(reg.skills_dir)})

    @server.custom_route("/v1/config", methods=["PATCH", "OPTIONS"])
    async def handle_config(request: Request) -> Response:
        if request.method == "OPTIONS":
            return Response(status_code=204)
        global _llm_base_url, _llm_api_key, _llm_model
        try:
            body: dict[str, Any] = await request.json()
        except Exception:
            body = {}
        updated: dict[str, Any] = {}
        if body.get("base_url"):
            _llm_base_url = str(body["base_url"]).rstrip("/")
            updated["base_url"] = _llm_base_url
        if body.get("llm_api_key"):
            _llm_api_key = str(body["llm_api_key"])
            updated["llm_api_key"] = "***"
        if body.get("model"):
            _llm_model = str(body["model"])
            updated["model"] = _llm_model
        logger.info("llm_config_updated", extra={"updated": list(updated.keys())})
        return JSONResponse({"updated": updated})

    @server.custom_route("/v1/chat/completions", methods=["POST", "OPTIONS"])
    async def handle_chat_completions(request: Request) -> Response:
        """Proxy OpenAI-compatible verso l'LLM backend configurato.

        Forwarda il body così com'è (stream incluso) al backend LLM
        (base_url da config/env, sovrascrivibile via /v1/config o body).
        """
        if request.method == "OPTIONS":
            return Response(status_code=204)

        global _llm_base_url, _llm_api_key, _llm_model

        try:
            body: dict[str, Any] = await request.json()
        except Exception:
            return JSONResponse(
                {"error": {"message": "Body JSON non valido",
                           "type": "invalid_request_error", "code": 400}},
                status_code=400,
            )

        # il client può sovrascrivere il backend al volo
        if body.get("base_url"):
            _llm_base_url = str(body["base_url"]).rstrip("/")
        if body.get("model"):
            _llm_model = str(body["model"])

        base = _llm_base_url or (_config.llm.base_url if _config else "")
        if not base:
            return JSONResponse(
                {"error": {"message": "Nessun LLM backend configurato "
                                      "(imposta LLM_BASE_URL o usa Settings)",
                           "type": "configuration_error", "code": 503}},
                status_code=503,
            )

        url = base.rstrip("/") + "/chat/completions"
        headers = {"Content-Type": "application/json"}
        key = _llm_api_key or (_config.llm.api_key if _config else "")
        if key and key != "none":
            headers["Authorization"] = f"Bearer {key}"

        # ── Inietta i tool MCP nel body della richiesta ──────────────────────
        # Il proxy MCP ha i tool aggregati: li passiamo all'LLM così può
        # chiamarli. I tool disabilitati dalla webapp vengono esclusi.
        if _bridge and not body.get("tools"):
            try:
                openai_tools = _bridge.get_openai_tools(
                    use_qualified_names=_use_qualified_names,
                )
                req_disabled = body.get("disabled_tools")
                if isinstance(req_disabled, list) and req_disabled:
                    dis = set(str(t) for t in req_disabled)
                    openai_tools = [
                        t for t in openai_tools
                        if t.get("function", {}).get("name") not in dis
                    ]
                if openai_tools:
                    body["tools"] = openai_tools
                    body.setdefault("tool_choice", "auto")
                    logger.info("llm_tools_injected",
                                extra={"tool_count": len(openai_tools)})
            except Exception as exc:
                logger.warning("llm_tools_inject_failed",
                               extra={"error": str(exc)})

        stream = bool(body.get("stream", False))
        if stream:
            _metrics.stream_requests += 1
        raw_skills = body.get("skills")
        if raw_skills is None and body.get("skill"):
            raw_skills = [body["skill"]]  # retrocompatibilità: singola skill
        skill_names: list[str] = []
        for x in raw_skills or []:
            n = str(x).strip()
            if n and n not in skill_names:
                skill_names.append(n)
        if skill_names:
            try:
                reg = _skills_registry()
                msgs = list(body.get("messages") or [])
                has_sys = bool(msgs) and msgs[0].get("role") == "system"
                system = str(msgs[0].get("content") or "") if has_sys else None
                # dall'ultima alla prima: il risultato è  s1 --- s2 --- ... --- base
                for n in reversed(skill_names):
                    system = (reg.apply(n) if system is None
                              else reg.apply(n, base_system=system))
                if has_sys:
                    msgs[0] = {**msgs[0], "content": system}
                else:
                    msgs.insert(0, {"role": "system", "content": system})
                body["messages"] = msgs
                logger.info("skills_applied", extra={"skills": skill_names})
            except FileNotFoundError as exc:
                return JSONResponse(
                    {"error": {"message": str(exc),
                               "type": "invalid_request_error", "code": 404}},
                    status_code=404)
        max_steps = int(body.pop("max_steps", 0) or 20)
        for k in ("disabled_tools", "base_url", "skill", "skills"):
            body.pop(k, None)

        logger.info("llm_proxy_start", extra={
            "url": url, "model": _llm_model, "stream": stream,
            "req_id": getattr(request.state, "request_id", "-"),
        })

        if stream:
            return StreamingResponse(
                _stream_agent_loop(url, headers, body, max_steps),
                media_type="text/event-stream",
                headers={"Cache-Control": "no-cache",
                         "X-Accel-Buffering": "no"},
            )

        try:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(300.0, connect=10.0)
            ) as client:
                if body.get("tools"):
                    data = await _run_agent_loop(
                        client, url, headers, body, max_steps)
                else:
                    body["stream"] = False
                    data = (await client.post(
                        url, json=body, headers=headers)).json()
        except Exception as exc:
            logger.error("llm_proxy_error", extra={"error": str(exc)})
            return JSONResponse(
                {"error": {"message": f"LLM backend unreachable: {exc}",
                           "type": "upstream_error", "code": 502}},
                status_code=502,
            )
        return JSONResponse(data)

    @server.custom_route("/v1/chats", methods=["GET", "OPTIONS"])
    async def handle_chats_list(request: Request) -> Response:
        """Elenco delle chat salvate (più recenti prima)."""
        if request.method == "OPTIONS":
            return Response(status_code=204)
        items: list[dict[str, Any]] = []
        if _CHATS_DIR.is_dir():
            for f in _CHATS_DIR.glob("*.json"):
                try:
                    d = json.loads(f.read_text(encoding="utf-8"))
                    items.append({
                        "id": f.stem,
                        "title": d.get("title") or f.stem,
                        "created": d.get("created"),
                        "updated": float(d.get("updated") or f.stat().st_mtime),
                        "messages": len(d.get("log") or []),
                    })
                except Exception:
                    continue  # file corrotto o non-chat: ignorato
        items.sort(key=lambda x: x["updated"], reverse=True)
        return JSONResponse({"chats": items, "dir": str(_CHATS_DIR)})

    @server.custom_route("/v1/chats/{chat_id}", methods=["GET", "POST", "DELETE", "OPTIONS"])
    async def handle_chat_item(request: Request) -> Response:
        """GET legge, POST salva (upsert), DELETE elimina una chat."""
        if request.method == "OPTIONS":
            return Response(status_code=204)
        chat_id = str(request.path_params.get("chat_id", ""))
        path = _chat_file(chat_id)
        if path is None:
            return JSONResponse({"error": {"message": "id chat non valido"}},
                                status_code=400)

        if request.method == "GET":
            if not path.is_file():
                return JSONResponse({"error": {"message": "chat non trovata"}},
                                    status_code=404)
            try:
                return JSONResponse(json.loads(path.read_text(encoding="utf-8")))
            except Exception as exc:
                return JSONResponse(
                    {"error": {"message": f"file chat illeggibile: {exc}"}},
                    status_code=500)

        if request.method == "DELETE":
            try:
                path.unlink(missing_ok=True)
            except OSError as exc:
                return JSONResponse({"error": {"message": str(exc)}},
                                    status_code=500)
            return JSONResponse({"deleted": chat_id})

        # POST = upsert
        raw = await request.body()
        if len(raw) > _CHAT_MAX_BYTES:
            return JSONResponse({"error": {"message": "chat troppo grande"}},
                                status_code=413)
        try:
            data = json.loads(raw)
        except Exception:
            data = None
        if not isinstance(data, dict):
            return JSONResponse({"error": {"message": "body JSON non valido"}},
                                status_code=400)
        data["id"] = chat_id
        data["updated"] = time.time()
        data.setdefault("created", data["updated"])
        try:
            _CHATS_DIR.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2),
                           encoding="utf-8")
            tmp.replace(path)  # scrittura atomica
        except OSError as exc:
            return JSONResponse({"error": {"message": f"scrittura fallita: {exc}"}},
                                status_code=500)
        return JSONResponse({"saved": chat_id, "updated": data["updated"]})

    @server.custom_route("/v1/llm/models", methods=["POST", "OPTIONS"])
    async def handle_llm_models(request: Request) -> Response:
        """Elenca i modelli del backend LLM (GET {base_url}/models)."""
        if request.method == "OPTIONS":
            return Response(status_code=204)
        try:
            body = await request.json()
        except Exception:
            body = {}
        if not isinstance(body, dict):
            body = {}

        base = (str(body.get("base_url") or "").rstrip("/")
                or _llm_base_url
                or (_config.llm.base_url if _config else ""))
        if not base:
            return JSONResponse(
                {"error": {"message": "Nessun LLM backend configurato "
                                      "(imposta la Base URL in Settings)"}},
                status_code=503)
        key = (body.get("api_key") or _llm_api_key
               or (_config.llm.api_key if _config else ""))
        headers = {}
        if key and key != "none":
            headers["Authorization"] = f"Bearer {key}"

        try:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(20.0, connect=8.0)
            ) as client:
                r = await client.get(base.rstrip("/") + "/models", headers=headers)
            if r.status_code != 200:
                return JSONResponse(
                    {"error": {"message": f"LLM backend {r.status_code}: "
                                          f"{r.text[:200]}"}},
                    status_code=502)
            raw = r.json()
        except Exception as exc:
            return JSONResponse(
                {"error": {"message": f"LLM backend unreachable: {exc}"}},
                status_code=502)

        items = raw.get("data") if isinstance(raw, dict) else raw
        if items is None and isinstance(raw, dict):
            items = raw.get("models")
        models: list[dict[str, Any]] = []
        for it in items or []:
            if isinstance(it, str):
                models.append({"id": it})
                continue
            if not isinstance(it, dict):
                continue
            mid = it.get("id") or it.get("name") or it.get("model")
            if not mid:
                continue
            entry: dict[str, Any] = {"id": str(mid)}
            if it.get("name") and it["name"] != mid:
                entry["name"] = str(it["name"])
            if it.get("context_length"):
                entry["context_length"] = it["context_length"]
            models.append(entry)
        models.sort(key=lambda m: m["id"].lower())
        return JSONResponse({"count": len(models), "models": models})

    @server.custom_route("/v1/tools/state", methods=["GET", "PATCH", "OPTIONS"])
    async def handle_tools_state(request: Request) -> Response:
        """GET → tool disabilitati. PATCH {"disabled": [...]} → aggiorna la visibilità."""
        if request.method == "OPTIONS":
            return Response(status_code=204)
        if request.method == "PATCH":
            try:
                body: dict[str, Any] = await request.json()
            except Exception:
                return JSONResponse(
                    {"error": {"message": "Body JSON non valido",
                               "type": "invalid_request_error", "code": 400}},
                    status_code=400,
                )
            disabled = body.get("disabled", [])
            if not isinstance(disabled, list):
                return JSONResponse(
                    {"error": {"message": "'disabled' deve essere una lista",
                               "type": "invalid_request_error", "code": 400}},
                    status_code=400,
                )
            _apply_disabled(server, {str(t) for t in disabled})
            logger.info("mcp_tools_state_updated",
                        extra={"disabled_count": len(_disabled_tools)})
        return JSONResponse({
            "disabled": sorted(_disabled_tools),
            "disabled_count": len(_disabled_tools),
        })

    return server


def build_app(config: BridgeConfig, use_qualified_names: bool = True):
    """App ASGI: /mcp (Streamable HTTP) + rotte REST + middleware."""
    server = build_server(config, use_qualified_names)
    # Con la lista, il primo è il più esterno: CORS → Logging → Auth → RateLimit
    middleware = [
        Middleware(CORSMiddleware),
        Middleware(RequestLoggingMiddleware),
        Middleware(AuthMiddleware),
        Middleware(RateLimitMiddleware),
    ]
    return server.http_app(path="/mcp", middleware=middleware)


# ── entrypoint ────────────────────────────────────────────────────────────────


# def main() -> None:

#     host = os.getenv("EPISTYLION_HOST", "0.0.0.0")
#     port = int(os.getenv("EPISTYLION_PORT", "9000"))
#     mcp_config_path = os.getenv("EPISTYLION_CONFIG_PATH", "mcp_servers.json")
#     env_path = os.getenv("EPISTYLION_ENV_PATH", ".env")
#     config = load_config(mcp_config_path, env_path)
#     app = build_app(config)
#     logger.info(
#         "MCP Proxy (Streamable HTTP) in ascolto su http://%s:%d/mcp", host, port)
#     uvicorn.run(app, host=host, port=port, log_level="info")
def main() -> None:
    import argparse

    ap = argparse.ArgumentParser(description="Epistylion MCP proxy")
    ap.add_argument(
        "--transport", choices=["stdio", "http"],
        default=os.getenv("EPISTYLION_TRANSPORT", "http"),
        help="stdio (per LM Studio con command/args) oppure http (Streamable HTTP, default)",
    )
    ap.add_argument("--host", default=os.getenv("EPISTYLION_HOST", "0.0.0.0"))
    ap.add_argument("--port", type=int, default=int(os.getenv("EPISTYLION_PORT", "9000")))
    args = ap.parse_args()

    mcp_config_path = os.getenv("EPISTYLION_CONFIG_PATH", "mcp_servers.json")
    env_path = os.getenv("EPISTYLION_ENV_PATH", ".env")
    config = load_config(mcp_config_path, env_path)

    if args.transport == "stdio":
        # stdout è riservato al protocollo MCP; i log vanno già su stderr (StreamHandler di default)
        logger.info("MCP Proxy in modalità stdio")
        build_server(config).run(show_banner=False)
    else:
        app = build_app(config)
        logger.info("MCP Proxy (Streamable HTTP) in ascolto su http://%s:%d/mcp", args.host, args.port)
        uvicorn.run(app, host=args.host, port=args.port, log_level="info")

if __name__ == "__main__":
    main()
