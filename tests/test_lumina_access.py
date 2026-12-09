"""Tests for resource scoping of the Lumina-managed application."""
import pytest
from fastapi import HTTPException

import lumina_access as access


def identity(tenant, user, tabs):
    return access.gateway_identity({
        "x-wealth-advisor-proxy-key": "secret",
        "x-tenant-id": tenant,
        "x-user-id": user,
        "x-wealth-advisor-tabs": tabs,
    })


def test_identity_requires_proxy_key(monkeypatch):
    monkeypatch.setattr(access, "PROXY_KEY", "a-different-secret")
    assert identity("5", "8", "research") is None


def test_conversation_scopes_by_tenant_account_and_tab(monkeypatch):
    monkeypatch.setattr(access, "PROXY_KEY", "secret")
    first = identity("5", "8", "research,fund-qa")
    token = access.current_identity.set(first)
    try:
        research = access.conversation_id("research", "same-thread")
        fund_qa = access.conversation_id("fund-qa", "same-thread")
        assert research != fund_qa
        assert access.conversation_id("research", research) == research
        assert access.can_access_conversation(research)

        restricted = identity("5", "8", "fund-qa")
        access.current_identity.set(restricted)
        assert not access.can_access_conversation(research)
        assert access.can_access_conversation(fund_qa)

        for other in (identity("6", "8", "research"), identity("5", "9", "research")):
            access.current_identity.set(other)
            assert not access.can_access_conversation(research)
            assert access.conversation_id("research", "same-thread") != research
            with pytest.raises(HTTPException) as exc:
                access.conversation_id("research", research)
            assert exc.value.status_code == 404

        access.current_identity.set(None)
        assert not access.can_access_conversation(research)
        assert access.can_access_conversation("an-old-unassigned-thread")
    finally:
        access.current_identity.reset(token)


def test_managed_sse_uses_the_gateway_identity(monkeypatch, tmp_path):
    from fastapi.testclient import TestClient

    monkeypatch.setenv("PYTHON_DOTENV_DISABLED", "1")
    monkeypatch.setenv("OB_HOST", "127.0.0.1")
    monkeypatch.setenv("OB_PORT", "1")
    monkeypatch.setenv("LOG_FILE", str(tmp_path / "advisor.log"))
    import web_api

    monkeypatch.setattr(web_api, "PROXY_KEY", "secret")
    monkeypatch.setattr(access, "PROXY_KEY", "secret")

    class KnowledgeAssistant:
        def run(self, query, thread_id):
            assert access.current_identity.get().tabs == {"wealth-kb"}
            assert access.can_access_conversation(thread_id)
            return {"answer": "authorized answer"}

    saved = []
    monkeypatch.setattr(web_api, "get_wealth_kb_assistant", lambda **_: KnowledgeAssistant())
    monkeypatch.setattr(web_api.db, "get_conversation_history", lambda _: [])
    monkeypatch.setattr(web_api.db, "save_conversation", lambda **row: saved.append(row))
    client = TestClient(web_api.app)
    headers = {"X-User-Id": "8", "X-Tenant-Id": "5", "X-Wealth-Advisor-Tabs": "wealth-kb"}
    stream = "/api/v1/wealth-kb/stream?query=question&thread_id=shared"
    assert client.get(stream, headers=headers).status_code == 403
    headers["X-Wealth-Advisor-Proxy-Key"] = "secret"

    response = client.get(stream, headers=headers)
    assert response.status_code == 200
    assert "authorized answer" in response.text
    assert len(saved) == 2
    assert saved[0]["thread_id"].startswith(identity("5", "8", "wealth-kb").prefix + "wealth-kb.")
