"""Identity and resource scope for requests authorized by Lumina Gateway."""
import hashlib
import os
import re
import secrets
from contextvars import ContextVar
from dataclasses import dataclass
from uuid import uuid4

from fastapi import HTTPException
from fastapi.routing import APIRoute
from starlette.routing import BaseRoute, Match
from starlette.types import Scope

PROXY_KEY = os.getenv("WEALTH_ADVISOR_PROXY_KEY", "").strip()
if PROXY_KEY and not re.fullmatch(r"[!-~]{32,}", PROXY_KEY):
    raise RuntimeError("WEALTH_ADVISOR_PROXY_KEY must contain at least 32 ASCII characters")

CHAT_TABS = frozenset({"fund-qa", "wealth-kb", "research", "wealth-advisor"})
MANAGED_PREFIX = "wa."
RESOURCE_ID = re.compile(r"[a-zA-Z0-9_.-]+", re.ASCII)


@dataclass(frozen=True)
class Identity:
    scope: str
    tabs: frozenset[str]
    administrator: bool

    @property
    def prefix(self) -> str:
        return MANAGED_PREFIX + self.scope + "."


current_identity: ContextVar[Identity | None] = ContextVar("lumina_identity", default=None)


def is_gateway(headers) -> bool:
    supplied = headers.get("x-wealth-advisor-proxy-key", "")
    return bool(PROXY_KEY and supplied.isascii() and secrets.compare_digest(PROXY_KEY, supplied))


def gateway_identity(headers) -> Identity | None:
    tenant = headers.get("x-tenant-id", "")
    user = headers.get("x-user-id", "")
    if not is_gateway(headers) or not tenant.isascii() or not tenant.isdecimal() or not user.isascii() or not user.isdecimal():
        return None
    if int(user) <= 0:
        return None
    scope = hashlib.sha256(f"{tenant}:{user}".encode()).hexdigest()[:32]
    return Identity(scope, frozenset(headers.get("x-wealth-advisor-tabs", "").split(",")),
                    headers.get("x-wealth-advisor-admin") == "true")


@dataclass(frozen=True)
class GatewayAccess:
    tabs: frozenset[str]
    administrator: bool


def gateway_access(*tabs: str, administrator: bool = False):
    """Mark a business endpoint as available through Lumina."""
    access = GatewayAccess(frozenset(tabs), administrator)

    def mark(endpoint):
        endpoint.gateway_access = access
        return endpoint

    return mark


_GATEWAY_PATH_PARAMETERS = {
    "name": RESOURCE_ID,
    "thread_id": RESOURCE_ID,
    "customer_id": RESOURCE_ID,
    "report_id": re.compile(r"[0-9]+"),
    "trade_date": re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}"),
}


def gateway_route_status(routes: list[BaseRoute], scope: Scope, identity: Identity) -> int | None:
    """Return the denial status, or None when the declared endpoint permits access."""
    raw_path = scope.get("raw_path")
    if raw_path is not None and raw_path != scope["path"].encode():
        return 404
    for route in routes:
        match, parameters = route.matches(scope)
        if match is not Match.FULL:
            continue
        access = getattr(route.endpoint, "gateway_access", None) if isinstance(route, APIRoute) else None
        if access is None:
            return 404
        for name, value in parameters.get("path_params", {}).items():
            pattern = _GATEWAY_PATH_PARAMETERS.get(name)
            if pattern is not None and not pattern.fullmatch(value):
                return 404
        if access.tabs.isdisjoint(identity.tabs) or (access.administrator and not identity.administrator):
            return 403
        return None
    return 404


def conversation_id(tab: str, value: str | None) -> str:
    identity = current_identity.get()
    if identity is None:
        if value and value.lower().startswith(MANAGED_PREFIX):
            raise HTTPException(404, "对话不存在")
        return value or f"{tab}-{uuid4().hex}"
    prefix = identity.prefix + tab + "."
    if value and not RESOURCE_ID.fullmatch(value):
        raise HTTPException(400, "无效的对话标识")
    if value and value.startswith(MANAGED_PREFIX):
        if value.startswith(prefix) and len(value) <= 128:
            return value
        raise HTTPException(404, "对话不存在")
    if value and len(value) > 128 - len(prefix):
        raise HTTPException(400, "对话标识过长")
    return prefix + (value or uuid4().hex)


def can_access_conversation(thread_id: str) -> bool:
    identity = current_identity.get()
    if identity is None:
        return not thread_id.lower().startswith(MANAGED_PREFIX)
    return any(thread_id.startswith(identity.prefix + tab + ".") for tab in CHAT_TABS & identity.tabs)


def scoped_customer_id(value: str) -> str:
    identity = current_identity.get()
    if identity is None:
        if value.lower().startswith(MANAGED_PREFIX):
            raise HTTPException(404, "客户不存在")
        return value
    if not RESOURCE_ID.fullmatch(value) or len(value) > 64 - len(identity.prefix):
        raise HTTPException(400, "无效的客户标识")
    return identity.prefix + value
