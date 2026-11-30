"""Run actual retrieval and generation using an isolated fresh index."""
import argparse
import json
import math
import re
from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic

from answers_adapter import MANIFEST, make_index, make_workflow

CASES = json.loads(Path(__file__).with_name("cases.json").read_text(encoding="utf-8"))


def score(case, state):
    required = set(case["sources"])
    found = {p["id"] for p in state["passages"]}
    result = state["result"]
    text = " ".join(c["text"] for c in result["claims"])
    cited = {c["source"]["id"] for c in result["claims"]}
    if not required:
        return {"abstention": result["status"] == "insufficient"}
    return {
        "retrieval": required <= found,
        "cited_answer": result["status"] == "answered" and required <= cited
                        and all(re.search(pattern, text, re.IGNORECASE) for pattern in case["checks"]),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, help="Optional JSON with individual answers for human review.")
    parser.add_argument("--manifest", type=Path, default=MANIFEST, help="Knowledge snapshot to evaluate.")
    parser.add_argument("--cases", type=Path, help="JSON acceptance questions for the selected manifest.")
    args = parser.parse_args()
    cases = CASES
    if args.cases:
        try:
            cases = json.loads(args.cases.read_text(encoding="utf-8-sig"))
            if not isinstance(cases, list) or not cases:
                raise ValueError("Provide a nonempty list of questions.")
            ids = set()
            for case in cases:
                if not isinstance(case, dict) or not all(isinstance(case.get(k), str) and case[k].strip()
                                                        for k in ("id", "scope", "question")):
                    raise ValueError("Every case needs a text id, scope and question.")
                if case["id"] in ids:
                    raise ValueError(f"Duplicate case id: {case['id']}")
                ids.add(case["id"])
                for field in ("sources", "checks"):
                    if not isinstance(case.get(field), list) or not all(isinstance(v, str) and v.strip() for v in case[field]):
                        raise ValueError(f"{case['id']}: {field} must be a list of nonempty strings.")
                if bool(case["sources"]) != bool(case["checks"]):
                    raise ValueError(f"{case['id']}: supply both sources and checks, or leave both empty for abstention.")
                for pattern in case["checks"]:
                    re.compile(pattern, re.IGNORECASE)
        except (OSError, ValueError, re.error) as error:
            parser.error(str(error))
    rows = []
    with TemporaryDirectory() as tmp:
        path = Path(tmp) / "eval.db"
        make_index(path).import_manifest(args.manifest)
        graph = make_workflow(path)
        for case in cases:
            start = monotonic()
            state = graph.invoke({"scope": case["scope"], "question": case["question"]})
            metrics = score(case, state)
            rows.append({"id": case["id"], "question": case["question"], "expected_sources": case["sources"], "scores": metrics, "seconds": round(monotonic()-start, 2),
                         "result": state["result"], "tokens": state.get("tokens", {})})
            print(case["id"], metrics, flush=True)
    failed = False
    for name in ("retrieval", "cited_answer", "abstention"):
        scores = [r["scores"][name] for r in rows if name in r["scores"]]
        print(f"{name} {sum(scores)}/{len(scores)}")
        failed |= not all(scores)
    times = sorted(row["seconds"] for row in rows)
    print(f"p50 {times[(len(times)-1)//2]}s, p95 {times[math.ceil(.95*len(times))-1]}s")
    if args.report:
        args.report.write_text(json.dumps(rows, indent=2, ensure_ascii=False), encoding="utf-8")
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
