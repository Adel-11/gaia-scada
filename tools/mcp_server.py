"""Local MCP bridge for the Gaia SCADA project API."""

import os
from urllib.parse import urlsplit

import httpx
from mcp.server.fastmcp import FastMCP


mcp = FastMCP("Gaia SCADA")
PROJECT_COLLECTIONS = ("shapes", "instances", "variables")
OPTIONAL_COLLECTIONS = ("views", "alarm_rules")
session_cookie = None


def api(method, path, **kwargs):
    url = os.environ.get("SCADA_URL", "http://127.0.0.1:8080").rstrip("/")
    parsed = urlsplit(url)
    local_http = parsed.scheme == "http" and parsed.hostname in {
        "127.0.0.1", "::1", "localhost"
    }
    if not (parsed.scheme == "https" or local_http) or not parsed.hostname:
        raise ValueError("SCADA_URL doit utiliser HTTPS ou un hôte local.")
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValueError("SCADA_URL doit contenir uniquement l'adresse du serveur.")
    password = os.environ.get("SCADA_PASSWORD")
    global session_cookie
    with httpx.Client(base_url=url, timeout=15, follow_redirects=False) as client:
        if password and session_cookie is None:
            session_cookie = login(client, password)
        headers = {"Cookie": f"scada_session={session_cookie}"} if session_cookie else {}
        response = client.request(method, path, headers=headers, **kwargs)
        if response.status_code == 401 and session_cookie:
            session_cookie = login(client, password)
            response = client.request(method, path, headers={"Cookie": f"scada_session={session_cookie}"}, **kwargs)
    if not response.is_success:
        try:
            details = response.json().get("error", "")
        except (ValueError, AttributeError):
            details = ""
        raise RuntimeError(f"Gaia SCADA HTTP {response.status_code}. {details}")
    return response.json()


def login(client, password):
    response = client.post("/api/auth/login", json={"username": os.environ.get("SCADA_USERNAME", "admin"), "password": password})
    cookie = response.cookies.get("scada_session")
    if not response.is_success or not cookie:
        raise RuntimeError(f"Connexion à Gaia refusée (HTTP {response.status_code}).")
    return cookie


def need_write():
    if os.environ.get("SCADA_MCP_WRITE") != "1":
        raise PermissionError("Ce pont MCP est en lecture seule. Activer SCADA_MCP_WRITE=1.")


def check_project(project):
    for name in PROJECT_COLLECTIONS:
        records = project.get(name)
        if not isinstance(records, list) or len(records) > 256:
            raise ValueError(f"Collection {name} manquante ou invalide.")


@mcp.tool()
def export_project(active: bool = False) -> dict:
    """Exporter le brouillon de projet, ou la configuration active si demandé."""
    snapshot = api("GET", "/api/state")
    if not active:
        return snapshot["project"]
    for version in snapshot["versions"]:
        if version["id"] == snapshot["active_version"]:
            return version["project"]
    raise ValueError("Aucune version active.")


@mcp.tool()
def preview_import(project: dict) -> dict:
    """Comparer les collections à importer au brouillon actuel."""
    check_project(project)
    snapshot = api("GET", "/api/state")
    existing = snapshot["project"]
    collections = {
        name: {
            "before": len(existing.get(name, [])),
            "after": len(project.get(name, [])),
            "changed": existing.get(name, []) != project.get(name, []),
        }
        for name in (*PROJECT_COLLECTIONS, *OPTIONAL_COLLECTIONS)
    }
    return {"project_revision": snapshot["project_revision"], "collections": collections}


@mcp.tool()
def import_draft(project: dict, expected_revision: int | None = None) -> dict:
    """Valider et remplacer le brouillon de configuration."""
    need_write()
    check_project(project)
    if expected_revision is None:
        expected_revision = api("GET", "/api/state")["project_revision"]
    snapshot = api("PUT", "/api/project", json={"project": project, "expected_revision": expected_revision})
    return {"revision": snapshot["project_revision"], "active_version": snapshot["active_version"]}


@mcp.tool()
def list_versions() -> dict:
    """Lister les versions et identifier celle qui est active."""
    state = api("GET", "/api/state")
    return {
        "active_version": state["active_version"],
        "versions": [
            {key: value for key, value in version.items() if key != "project"}
            for version in state["versions"]
        ],
    }


@mcp.tool()
def deploy_hot(expected_revision: int | None = None) -> dict:
    """Créer une version du brouillon et l'activer à chaud."""
    need_write()
    body = {"mode": "hot"}
    if expected_revision is not None:
        body["expected_revision"] = expected_revision
    snapshot = api("POST", "/api/versions", json=body)
    return {"active_version": snapshot["active_version"]}


if __name__ == "__main__":
    mcp.run(transport="stdio")
