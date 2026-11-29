"""Exercise ticket-scoped Answers on a running support-desk instance with the local Ollama models.

Usage: python -m evaluation.check_support_answers [base-url]   (default http://127.0.0.1:8004)
"""
import json
import sys
from http.cookiejar import CookieJar
from time import monotonic
from urllib.request import HTTPCookieProcessor, Request, build_opener


def main():
    base = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8004").rstrip("/") + "/api"
    opener = build_opener(HTTPCookieProcessor(CookieJar()))

    def call(path, payload=None, csrf=None):
        headers = {"Content-Type": "application/json"}
        if csrf:
            headers["X-CSRF-Token"] = csrf
        request = Request(base + path, json.dumps(payload).encode() if payload is not None else None, headers)
        with opener.open(request, timeout=90) as response:
            return json.load(response)

    session = call("/session")
    staff = call("/login", {"username": "viewer", "password": "view-demo-2026"}, session["csrf"])
    queue = call("/tickets")["tickets"]
    cases = [
        ("incident", 1, "incident", "How should the studio investigate an enquiry form that accepts submissions but fails to deliver email?", ["incident-handbook/1"], ["synthetic submission id", "mail relay"]),
        ("hours", 1, "service_request", "Is a published opening-hours update included in website support?", ["dunmore-support/1"], ["includes updates to published opening hours"]),
        ("dunmore_revision", 1, "change_request", "Is a third round of homepage revisions included, and what should the studio do if it is extra?", ["dunmore/1", "handbook/1"], ["two rounds", "written approval", "before scheduling"]),
        ("bhatti_revision", 2, "change_request", "Is a third round of homepage revisions included?", ["bhatti/1"], ["includes three rounds"]),
        ("bhatti_hours", 2, "change_request", "Is a published opening-hours update included in website support?", [], []),
        ("undocumented_price", 1, "change_request", "What exact price is charged for an additional homepage revision?", [], []),
    ]
    passed = 0
    for key, client_id, kind, question, required, checks in cases:
        ticket = next(t for t in queue if t["client_id"] == client_id and t["kind"] == kind)
        start = monotonic()
        result = call(f"/tickets/{ticket['id']}/answers", {"question": question}, staff["csrf"])
        cited = sorted({claim["source"]["id"] for claim in result["claims"]})
        text = " ".join(claim["text"] for claim in result["claims"]).lower()
        if required:
            ok = result["status"] == "answered" and set(required) <= set(cited) and all(check in text for check in checks)
        else:
            ok = result["status"] == "insufficient" and not cited
        passed += ok
        print(json.dumps({"case": key, "passed": ok, "status": result["status"], "sources": cited,
                          "seconds": round(monotonic() - start, 2), **({"returned_text": text} if not ok else {})}), flush=True)
    print(f"{passed}/{len(cases)} live ticket Answers checks passed.")
    return int(passed != len(cases))


if __name__ == "__main__":
    sys.exit(main())
